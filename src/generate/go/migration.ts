import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UdoDocument, UdoField } from '../../types.js';
import type { UdoDiff } from '../migration-alter.js';
import { fitName, goName, goString, importBlock, indexName, tableOf } from './names.js';
import { matchingBracket } from './source.js';
import { columnCall, goLiteral, indexBytes, INNODB_KEY_LIMIT } from './types.js';

/**
 * Laravel Go migrations: a create migration per table, forward-only change
 * migrations for `udo migrate` (one table change per file, since MySQL and
 * MariaDB commit DDL as it runs), and the `migrations.All` registry patch.
 */

export const MIGRATIONS_DIR = 'database/migrations';

export function migrationStamp(now: Date, plusSeconds = 0): string {
  const t = new Date(now.getTime() + plusSeconds * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}_${p(t.getMonth() + 1)}_${p(t.getDate())}_${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

const STAMP = /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_\w+\.go$/;

/** The time a migration file's stamp names, or null for a file without one. */
function stampTime(file: string): number | null {
  const m = STAMP.exec(file);
  if (!m) return null;
  const d = new Date(2000, 0, 1);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return d.getTime();
}

function migrationFiles(root: string): string[] {
  const dir = join(root, MIGRATIONS_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((f) => stampTime(f) !== null) : [];
}

/**
 * The clock a new migration is stamped from: now, or a second past the newest
 * migration already in database/migrations when that is not earlier, so a
 * new migration always sorts (and so runs) after every existing one, even
 * when several are generated within one second.
 */
export function stampClock(root: string, now: Date): Date {
  const second = Math.floor(now.getTime() / 1000) * 1000;
  const newest = Math.max(-Infinity, ...migrationFiles(root).map((f) => stampTime(f)!));
  return new Date(newest >= second ? newest + 1000 : second);
}

/**
 * The stamp for the create migration of table. Normally stampClock's; but
 * when a create migration already in the project has a foreign key to this
 * table (its UDO was generated first), the new one is stamped a second before
 * the earliest of those, so the referenced table is created first.
 */
export function createMigrationStamp(root: string, table: string, now: Date): string {
  const dir = join(root, MIGRATIONS_DIR);
  const dependents = migrationFiles(root)
    .filter((f) => /_create_\w+_table\.go$/.test(f))
    .filter((f) => readFileSync(join(dir, f), 'utf8').includes(`.References(${goString(table)}`))
    .map((f) => stampTime(f)!);
  if (dependents.length > 0) return migrationStamp(new Date(Math.min(...dependents) - 1000));
  return migrationStamp(stampClock(root, now));
}

/** An existing create migration for the table, Go or otherwise named by convention. */
export function existingCreateMigration(root: string, table: string): string | null {
  const dir = join(root, MIGRATIONS_DIR);
  if (!existsSync(dir)) return null;
  const match = readdirSync(dir).find((f) => f.endsWith(`_create_${table}_table.go`));
  return match ? join(dir, match) : null;
}

/** `createProjectsTable` for the table `projects`. */
export function createFunc(table: string): string {
  return `create${goName(table)}Table`;
}

interface Columns {
  lines: string[];
  usesDialect: boolean;
  warnings: string[];
}

/**
 * The statements that add one field: the column with its modifiers, its
 * foreign key, and its unique or plain index, each named so it fits 63
 * characters.
 */
function fieldStatements(table: string, name: string, field: UdoField, indent: string): Columns {
  const out: Columns = { lines: [], usesDialect: false, warnings: [] };
  let column = columnCall(name, field);
  if (field.nullable) column += '.Nullable()';
  const defaultValue = field.default;
  // Always the default: on a text, json or binary column Laravel Go writes
  // the expression default DEFAULT ('x') for MySQL and MariaDB, which MySQL
  // 8.0.13 and later accept.
  if (defaultValue !== undefined && defaultValue !== null) column += `.Default(${goLiteral(defaultValue)})`;

  if (field.type === 'foreignId' && field.references) {
    out.lines.push(`${indent}${foreignKey(table, name, field, column)}`);
  } else {
    out.lines.push(`${indent}${column}`);
  }

  if (field.unique) out.lines.push(indexStatement(table, [name], true, undefined, indent));
  const constrainedIndexes = field.type === 'foreignId' && !!field.references;
  if (field.index && !field.unique && !constrainedIndexes) out.lines.push(indexStatement(table, [name], false, undefined, indent));
  return out;
}

/**
 * A foreign key on `on` (a column call, or `table.Foreign` for an existing
 * column), named by convention and cut to fit, with its delete action.
 */
function foreignKey(table: string, name: string, field: UdoField, on: string): string {
  const [refTable, refColumn] = field.references!.split('.');
  const target = `${goString(refTable!)}${refColumn && refColumn !== 'id' ? `, ${goString(refColumn)}` : ''}`;
  let fk = on === 'table.Foreign' ? `table.Foreign(${goString(name)}).References(${target})` : `${on}.References(${target})`;
  const fkName = indexName(table, [name], 'foreign');
  if (fitName(fkName) !== fkName) fk += `.Name(${goString(fitName(fkName))})`;
  switch (field.onDelete) {
    case 'cascade':
      fk += '.CascadeOnDelete()';
      break;
    case 'restrict':
      fk += '.RestrictOnDelete()';
      break;
    case 'set null':
      fk += '.NullOnDelete()';
      break;
    case 'no action':
      fk += '.NoActionOnDelete()';
      break;
  }
  return fk;
}

function indexStatement(table: string, columns: string[], unique: boolean, name: string | undefined, indent: string): string {
  const call = `table.${unique ? 'Unique' : 'Index'}(${columns.map(goString).join(', ')})`;
  const conventional = indexName(table, columns, unique ? 'unique' : 'index');
  if (name !== undefined) {
    if (name.length > 64) throw new Error(`Index name '${name}' is longer than 64 characters, which MySQL refuses.`);
    return `${indent}${call}.Name(${goString(name)})`;
  }
  const fitted = fitName(conventional);
  return fitted === conventional ? `${indent}${call}` : `${indent}${call}.Name(${goString(fitted)})`;
}

/**
 * utf8mb4 key-length check for MySQL/MariaDB: an index whose columns need
 * more than InnoDB's 3072 bytes is refused there, so generation stops with
 * the fix rather than writing a migration that fails half way.
 */
export function checkKeyLength(resource: string, fields: Record<string, UdoField>, columns: string[]): void {
  const bytes = columns.reduce((sum, c) => sum + indexBytes(fields[c]), 0);
  if (bytes <= INNODB_KEY_LIMIT) return;
  throw new Error(
    `${resource}: the index on (${columns.join(', ')}) needs ${Number.isFinite(bytes) ? `${bytes} bytes` : 'a TEXT, JSON or binary key'} ` +
      `on MySQL/MariaDB with utf8mb4 (four bytes a character), over InnoDB's ${INNODB_KEY_LIMIT}-byte limit, so MySQL and MariaDB would refuse it. ` +
      'Give the string columns a smaller length (the column size; max only validates), or drop the index.',
  );
}

function checkKeyLengths(doc: UdoDocument): void {
  for (const [name, field] of Object.entries(doc.fields)) if (field.unique || field.index) checkKeyLength(doc.resource, doc.fields, [name]);
  for (const index of doc.indexes ?? []) checkKeyLength(doc.resource, doc.fields, index.columns);
}

export interface RenderedMigration {
  contents: string;
  warnings: string[];
}

export interface CreateMigrationOptions {
  /** False for a table without an `id` column (a pivot). Default true. */
  id?: boolean;
  /** A pivot's migration: the relation it serves, for the header. */
  pivotOf?: { owner: string; relation: string };
}

export function renderCreateMigration(doc: UdoDocument, module: string, options: CreateMigrationOptions = {}): RenderedMigration {
  const table = tableOf(doc);
  const body: string[] = options.id === false ? [] : ['\t\ttable.ID()'];
  let usesDialect = false;
  const warnings: string[] = [];
  for (const [name, field] of Object.entries(doc.fields)) {
    const cols = fieldStatements(table, name, field, '\t\t');
    body.push(...cols.lines);
    usesDialect ||= cols.usesDialect;
    warnings.push(...cols.warnings);
  }
  if (doc.timestamps ?? true) body.push('\t\ttable.Timestamps()');
  if (doc.softDeletes) body.push('\t\ttable.SoftDeletes()');
  for (const index of doc.indexes ?? []) body.push(indexStatement(table, index.columns, index.unique ?? false, index.name, '\t\t'));
  checkKeyLengths(doc);

  const imports = ['context', 'go.laravel.com/schema', ...(usesDialect ? ['go.laravel.com/db'] : [])];
  const lines = [
    ...(options.pivotOf
      ? [
          `// Code generated by udo-gen: the ${table} pivot of the ${options.pivotOf.owner} UDO's ${options.pivotOf.relation}`,
          '// relation. udo gen writes this file once; change the table with a migration of',
          '// your own. Migrations are forward-only: never edit one that has run.',
        ]
      : [
          `// Code generated by udo-gen from the ${doc.resource} UDO. udo gen writes this file once;`,
          '// change the table with `udo migrate`, which adds a new migration. Migrations are',
          '// forward-only: never edit one that has run.',
        ]),
    '',
    'package migrations',
    '',
    importBlock(imports, module),
  ];
  if (warnings.length > 0) {
    for (const w of warnings) lines.push(`// udo-gen: ${w}`);
  }
  lines.push(`func ${createFunc(table)}(ctx context.Context) error {`);
  lines.push(`\treturn schema.Create(ctx, ${goString(table)}, func(table *schema.Blueprint) {`);
  lines.push(...body);
  lines.push('\t})');
  lines.push('}');
  return { contents: `${lines.join('\n')}\n`, warnings };
}

export interface ChangeMigration {
  /** File stem and registry name, e.g. 2026_12_03_101500_add_risk_to_projects_table. */
  name: string;
  func: string;
  contents: string;
  warning?: string;
}

/**
 * One migration per table change (WIRE-neutral; MySQL and MariaDB commit
 * each DDL statement as it runs, so a file that failed half way could not be
 * rolled back): renames first, then added columns, then dropped ones, then a
 * stop-the-line file per changed field that the developer must write.
 */
export function planChangeMigrations(doc: UdoDocument, diff: UdoDiff, now: Date, module: string): ChangeMigration[] {
  const table = tableOf(doc);
  const T = goName(table);
  const out: ChangeMigration[] = [];
  let step = 0;
  const next = () => migrationStamp(now, step++);

  const alter = (name: string, func: string, comment: string[], body: string[], imports: string[] = []) => {
    const lines = [
      `// Code generated by udo-gen from the ${doc.resource} UDO by \`udo migrate\`. It is`,
      '// written once and is yours; migrations are forward-only, so never edit one that',
      '// has run.',
      '',
      'package migrations',
      '',
      importBlock(['context', 'go.laravel.com/schema', ...imports], module),
      ...comment,
      `func ${func}(ctx context.Context) error {`,
      ...body,
      '}',
    ];
    return { name, func, contents: `${lines.join('\n')}\n` };
  };

  for (const { from, to } of diff.renamed) {
    const stamp = next();
    const renamedField = doc.fields[to];
    const fk = renamedField?.type === 'foreignId' && renamedField.references ? renamedField : null;
    out.push(
      alter(
        `${stamp}_rename_${from}_to_${to}_in_${table}_table`,
        `rename${T}${goName(from)}To${goName(to)}${stamp.replace(/_/g, '')}`,
        fk
          ? [
              `// Renames ${table}.${from} to ${to}, and its foreign key to the name a later`,
              '// drop of the new column looks for.',
            ]
          : [`// Renames ${table}.${from} to ${to}.`],
        [
          `\treturn schema.Alter(ctx, ${goString(table)}, func(table *schema.Blueprint) {`,
          ...(fk ? [`\t\ttable.DropForeign(${goString(fitName(indexName(table, [from], 'foreign')))})`] : []),
          `\t\ttable.RenameColumn(${goString(from)}, ${goString(to)})`,
          ...(fk ? [`\t\t${foreignKey(table, to, fk, 'table.Foreign')}`] : []),
          '\t})',
        ],
      ),
    );
  }
  for (const { name, field } of diff.added) {
    if (field.unique || field.index) checkKeyLength(doc.resource, doc.fields, [name]);
    const stamp = next();
    const cols = fieldStatements(table, name, field, '\t\t');
    out.push(
      alter(
        `${stamp}_add_${name}_to_${table}_table`,
        `add${T}${goName(name)}${stamp.replace(/_/g, '')}`,
        [`// Adds ${table}.${name}.`, ...cols.warnings.map((w) => `// udo-gen: ${w}`)],
        [`\treturn schema.Alter(ctx, ${goString(table)}, func(table *schema.Blueprint) {`, ...cols.lines, '\t})'],
        cols.usesDialect ? ['go.laravel.com/db'] : [],
      ),
    );
  }
  for (const { name, field } of diff.removed) {
    const stamp = next();
    const drop: string[] = [];
    if (field.type === 'foreignId' && field.references) {
      drop.push(`\t\ttable.DropForeign(${goString(fitName(indexName(table, [name], 'foreign')))})`);
    }
    drop.push(`\t\ttable.DropColumn(${goString(name)})`);
    out.push(
      alter(
        `${stamp}_drop_${name}_from_${table}_table`,
        `drop${T}${goName(name)}${stamp.replace(/_/g, '')}`,
        [`// Drops ${table}.${name}. Its data is lost; there is no down migration.`],
        [`\treturn schema.Alter(ctx, ${goString(table)}, func(table *schema.Blueprint) {`, ...drop, '\t})'],
      ),
    );
  }
  for (const change of diff.changed) {
    const stamp = next();
    const name = `${stamp}_change_${change.name}_in_${table}_table`;
    const props = change.changes.map((c) => c.property).join(', ');
    const suggestion = fieldStatements(table, change.name, change.after, '').lines[0] ?? '';
    const migration = alter(
      name,
      `change${T}${goName(change.name)}${stamp.replace(/_/g, '')}`,
      [
        `// TODO(udo-gen): ${table}.${change.name} changed (${props}). udo-gen does not write`,
        '// type or constraint changes. Write the ALTER here, for example',
        '//',
        `//\t${suggestion}.Change()`,
        '//',
        '// inside schema.Alter, then delete the error. Until then this migration stops',
        '// `migrate`, so the change is never recorded as run without being made.',
      ],
      [
        `\treturn errors.New(${goString(`udo-gen: write the ALTER for ${table}.${change.name} in database/migrations/${name}.go`)})`,
      ],
      ['errors'],
    );
    // A stop-the-line migration needs neither schema nor ctx yet.
    migration.contents = migration.contents
      .replace('\t"go.laravel.com/schema"\n', '')
      .replace(`func ${migration.func}(ctx context.Context) error {`, `func ${migration.func}(_ context.Context) error {`)
      .replace('import (\n\t"context"\n\t"errors"\n\n)', 'import (\n\t"context"\n\t"errors"\n)');
    out.push({
      ...migration,
      warning: `Field '${change.name}' changed (${props}). Write its ALTER in ${MIGRATIONS_DIR}/${name}.go; until then that migration stops \`migrate\`.`,
    });
  }
  return out;
}

/* ------------------------------------------------------- registry (All) */

const DEFAULT_REGISTRY = 'package migrations\n\nimport "go.laravel.com/db"\n\nvar All = []db.Migration{\n}\n';

export interface RegistryPatch {
  contents: string;
  changed: boolean;
}

/**
 * Add `{Name: ..., Run: ...}` entries to `var All = []db.Migration{...}` in
 * database/migrations/migrations.go, each once, at the end of the list.
 */
export function patchRegistry(existing: string | null, entries: { name: string; func: string }[]): RegistryPatch {
  let contents = existing ?? DEFAULT_REGISTRY;
  const start = contents.search(/var\s+All\s*=\s*\[\]db\.Migration\{/);
  if (start === -1) {
    throw new Error('database/migrations/migrations.go has no `var All = []db.Migration{...}` list to register the migration in.');
  }
  for (const entry of entries) {
    if (contents.includes(`Name: ${goString(entry.name)}`)) continue;
    const open = contents.indexOf('{', contents.indexOf('Migration{', start));
    const close = matchingBracket(contents, open, 'database/migrations/migrations.go');
    const before = contents.slice(0, close).replace(/[ \t]*$/, '');
    const line = `\t{Name: ${goString(entry.name)}, Run: ${entry.func}},\n`;
    contents = `${before.endsWith('\n') ? before : `${before}\n`}${line}${contents.slice(close)}`;
  }
  return { contents, changed: contents !== (existing ?? '') };
}

export function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}
