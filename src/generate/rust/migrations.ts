import { existsSync, readdirSync } from 'node:fs';
import type { UdoDocument, UdoField } from '../../types.js';
import { defaultTable } from '../../utils/naming.js';
import type { UdoDiff } from '../migration-alter.js';
import { STRING_TYPES } from './describe.js';
import { CALL_WIDTH, call, chain, constraintName, indexName, str } from './syntax.js';

/**
 * Laravel Rust migrations (`database/migrations/*.rs`, each a forward-only `migrate` function the
 * framework's `migrations!` macro compiles in; no registry to patch). Built from the schema
 * builder calls the framework documents, so the framework compiles each for PostgreSQL, MySQL and
 * MariaDB.
 */

const INTEGER_METHODS: Record<string, [string, boolean]> = {
  integer: ['integer', false],
  bigInteger: ['big_integer', false],
  tinyInteger: ['tiny_integer', false],
  smallInteger: ['small_integer', false],
  unsignedInteger: ['integer', true],
  unsignedBigInteger: ['big_integer', true],
  unsignedTinyInteger: ['tiny_integer', true],
  unsignedSmallInteger: ['small_integer', true],
};

/** The longest key InnoDB takes with utf8mb4 (3072 bytes, 4 bytes a character). */
const INNODB_KEY_BYTES = 3072;

export interface ColumnPlan {
  /** Statements inside the `|table| { ... }` closure, already indented. */
  lines: string[];
  /** Notes for the developer (MySQL key length, text indexes). */
  warnings: string[];
}

function literal(value: string | number | boolean): string {
  return typeof value === 'string' ? str(value) : String(value);
}

function baseCall(name: string, field: UdoField): string[] {
  // A hash fits a string, but a ciphertext is longer than the value and is not JSON: Laravel
  // stores encrypted casts in text columns.
  if (field.cast && field.cast.startsWith('encrypted')) {
    return [field.type === 'mediumText' || field.type === 'longText' ? baseCall(name, { ...field, cast: undefined })[0]! : `text(${str(name)})`];
  }
  const integer = INTEGER_METHODS[field.type];
  if (integer) return [`${integer[0]}(${str(name)})`, ...(integer[1] ? ['unsigned()'] : [])];
  switch (field.type) {
    case 'string':
      return [`string(${str(name)})`, ...(typeof field.length === 'number' ? [`length(${field.length})`] : [])];
    case 'text':
      return [`text(${str(name)})`];
    case 'mediumText':
      return [`medium_text(${str(name)})`];
    case 'longText':
      return [`long_text(${str(name)})`];
    case 'decimal':
      return [`decimal(${str(name)}, ${field.precision ?? 8}, ${field.scale ?? 2})`];
    case 'dateTime':
      return [`date_time(${str(name)})`];
    case 'foreignId':
      return [`foreign_id(${str(name)})`];
    default:
      return [`${field.type}(${str(name)})`];
  }
}

const ON_DELETE: Record<string, string> = {
  cascade: 'cascade_on_delete()',
  'set null': 'null_on_delete()',
  restrict: 'restrict_on_delete()',
  'no action': 'no_action_on_delete()',
};

/**
 * `tx.schema().{method}(table, |table| { body })`, laid out as rustfmt lays it out. The closure
 * stays beside the table name while both fit `fn_call_width`; else each argument goes on its own
 * line and the body four spaces deeper. `body` receives the statement indent to use.
 */
export function schemaCall(method: string, table: string, body: (indent: string) => string[]): string[] {
  const inline = `${str(table)}, |table| {`.length <= CALL_WIDTH;
  if (inline) {
    return ['    tx.schema()', `        .${method}(${str(table)}, |table| {`, ...body('            '), '        })', '        .await'];
  }
  return [
    '    tx.schema()',
    `        .${method}(`,
    `            ${str(table)},`,
    '            |table| {',
    ...body('                '),
    '            },',
    '        )',
    '        .await',
  ];
}

/** The statements that add one column, with its default, unique index, index and foreign key. */
export function columnPlan(table: string, name: string, field: UdoField, indent = '            '): ColumnPlan {
  const warnings: string[] = [];
  const lines: string[] = [];
  const calls = baseCall(name, field);
  if (field.nullable) calls.push('nullable()');
  if (field.default !== undefined && field.default !== null) calls.push(`default(${literal(field.default)})`);
  const textLike = STRING_TYPES.includes(field.type) && field.type !== 'string';
  if ((field.unique || field.index) && textLike) {
    warnings.push(
      `${table}.${name}: a ${field.type} column cannot be indexed on MySQL or MariaDB without a prefix length; index skipped, add one by hand.`,
    );
  }
  if ((field.unique || field.index) && field.type === 'string' && (field.length ?? 255) * 4 > INNODB_KEY_BYTES) {
    warnings.push(
      `${table}.${name}: a ${field.unique ? 'unique' : 'index'} key on string(${field.length}) needs more than ${INNODB_KEY_BYTES} bytes in utf8mb4; shorten the column (length) for MySQL and MariaDB.`,
    );
  }
  const unique = field.unique && !textLike;
  const references = field.type === 'foreignId' && typeof field.references === 'string';
  const index = field.index && !textLike && !references;
  const uniqueName = indexName(table, [name], 'unique');
  const indexNameFull = indexName(table, [name], 'index');
  if (unique && constraintName(uniqueName) === uniqueName) calls.push('unique()');
  if (index && constraintName(indexNameFull) === indexNameFull) calls.push('index()');

  const [refTable, refColumn] = references ? field.references!.split('.') : [];
  const fkName = indexName(table, [name], 'foreign');
  const inlineFk = references && refColumn === 'id' && constraintName(fkName) === fkName;
  if (inlineFk) {
    calls.push(`references(${str(refTable!)})`);
    if (field.onDelete) calls.push(ON_DELETE[field.onDelete]!);
  }
  lines.push(...chain(indent, 'table', calls));
  if (unique && constraintName(uniqueName) !== uniqueName) {
    lines.push(...chain(indent, 'table', [`unique(${str(name)})`, `name(${str(constraintName(uniqueName))})`]));
  }
  if (index && constraintName(indexNameFull) !== indexNameFull) {
    lines.push(...chain(indent, 'table', [`index(${str(name)})`, `name(${str(constraintName(indexNameFull))})`]));
  }
  if (references && !inlineFk) {
    const fk = [`foreign(${str(name)})`, `references(${str(refTable!)}, ${str(refColumn ?? 'id')})`];
    if (constraintName(fkName) !== fkName) fk.push(`name(${str(constraintName(fkName))})`);
    if (field.onDelete) fk.push(ON_DELETE[field.onDelete]!);
    lines.push(...chain(indent, 'table', fk));
  }
  return { lines, warnings };
}

/** Bytes a utf8mb4 key on these columns would need, or 0 when a column is not a short string. */
function keyBytes(doc: UdoDocument, columns: string[]): number {
  return columns.reduce((sum, c) => {
    const field = doc.fields[c];
    if (!field || field.type !== 'string') return sum;
    return sum + (field.length ?? 255) * 4;
  }, 0);
}

export interface CreateMigration {
  contents: string;
  warnings: string[];
}

export interface CreateMigrationOptions {
  /** False for a table without an `id` column (a pivot). Default true. */
  id?: boolean;
  /** A pivot's migration: the relation it serves, for the header. */
  pivotOf?: { owner: string; relation: string };
}

export function renderCreateMigration(doc: UdoDocument, options: CreateMigrationOptions = {}): CreateMigration {
  const table = doc.table ?? defaultTable(doc.resource);
  const warnings: string[] = [];
  const body = (indent: string): string[] => {
  const lines = options.id === false ? [] : [`${indent}table.id();`];
  for (const [name, field] of Object.entries(doc.fields)) {
    const plan = columnPlan(table, name, field, indent);
    lines.push(...plan.lines);
    warnings.push(...plan.warnings);
  }
  if (doc.timestamps ?? true) lines.push(`${indent}table.timestamps();`);
  if (doc.softDeletes) lines.push(`${indent}table.soft_deletes();`);
  const composites: string[] = [];
  for (const idx of doc.indexes ?? []) {
    const suffix = idx.unique ? 'unique' : 'index';
    const method = idx.unique ? 'unique' : 'index';
    const columns = idx.columns.length === 1 ? str(idx.columns[0]!) : `[${idx.columns.map(str).join(', ')}]`;
    const full = idx.name ?? indexName(table, idx.columns, suffix);
    const name = constraintName(full);
    const calls = [`${method}(${columns})`];
    if (idx.name !== undefined || name !== full) calls.push(`name(${str(name)})`);
    composites.push(...chain(indent, 'table', calls));
    if (keyBytes(doc, idx.columns) > INNODB_KEY_BYTES) {
      warnings.push(
        `${table}: index on (${idx.columns.join(', ')}) needs more than ${INNODB_KEY_BYTES} bytes in utf8mb4; shorten the columns (length) for MySQL and MariaDB.`,
      );
    }
  }
  if (composites.length > 0) lines.push('', ...composites);
  return lines;
  };
  const statement = schemaCall('create', table, body);
  const notes = warnings.map((w) => `// NOTE: ${w}`);
  const contents = [
    ...(options.pivotOf
      ? docLines(
          `Generated once by udo-gen: the ${table} pivot of the ${options.pivotOf.owner} UDO's ${options.pivotOf.relation} relation. ` +
            'Change the table with a migration of your own; edit this file only before it has run anywhere.',
        )
      : [
          `//! Generated once by udo-gen from the ${doc.resource} UDO. Change the table with \`udo migrate\`,`,
          '//! which writes a new forward migration; edit this file only before it has run anywhere.',
        ]),
    '',
    'use laravel::db::AnyTransaction;',
    '',
    ...notes,
    ...(notes.length > 0 ? [''] : []),
    "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
    ...statement,
    '}',
    '',
  ].join('\n');
  return { contents, warnings };
}

/** One forward migration of a `udo migrate` diff: one table change per file (MySQL DDL commits). */
export interface AlterStep {
  /** File name slug, e.g. `add_priority_to_projects`. */
  slug: string;
  contents: string;
  warning?: string;
}

/** `//! text` in lines of at most 100 characters. */
function docLines(text: string): string[] {
  const lines: string[] = [];
  let line = '//!';
  for (const word of text.split(' ')) {
    if (line !== '//!' && line.length + 1 + word.length > 100) {
      lines.push(line);
      line = '//!';
    }
    line = `${line} ${word}`;
  }
  return [...lines, line];
}

type Body = string[] | ((indent: string) => string[]);

function alterFile(doc: UdoDocument, summary: string, body: Body, todo = false): string {
  const table = doc.table ?? defaultTable(doc.resource);
  const head = [
    ...docLines(`Generated by \`udo migrate\` from the ${doc.resource} UDO: ${summary}.`),
    '//! Forward-only, one table change per file: MySQL and MariaDB commit each DDL statement at once.',
    '',
    'use laravel::db::AnyTransaction;',
    '',
  ];
  if (todo) {
    // Compiles as written: the guard stops `migrate` here until the ALTER is written and the
    // guard deleted, and the function then returns `Ok(())`.
    return [
      ...head,
      "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
      ...(typeof body === 'function' ? body('') : body).map((l) => `    // ${l}`),
      '    //',
      '    // Write the ALTER here, for example:',
      `    // tx.schema().alter(${str(table)}, |table| { ... }).await?;`,
      '    //',
      '    // Then delete this guard, which stops `migrate` until you do.',
      '    let pending = true;',
      '    if pending {',
      '        let _ = tx;',
      `        let message = ${str(`Write the ALTER for ${summary}, then delete the guard.`)};`,
      '        return Err(laravel::abort_with(500, message));',
      '    }',
      '    Ok(())',
      '}',
      '',
    ].join('\n');
  }
  return [
    ...head,
    "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
    ...schemaCall('alter', table, typeof body === 'function' ? body : () => body),
    '}',
    '',
  ].join('\n');
}

/**
 * Field properties that change the column itself. A change to any other property (`required`,
 * `max`, `min`, `values`, `format`, ...) is validation only: `udo gen` regenerates the inputs and
 * no migration is written.
 */
export const SCHEMA_PROPERTIES = new Set([
  'type', 'nullable', 'default', 'length', 'precision', 'scale', 'unique', 'index', 'references', 'onDelete',
]);

/** The name of a column's foreign key, as the create migration gave it (hashed when long). */
export function foreignKeyName(table: string, column: string): string {
  return constraintName(indexName(table, [column], 'foreign'));
}

const hasForeignKey = (field: UdoField | undefined): boolean =>
  field?.type === 'foreignId' && typeof field.references === 'string';

/**
 * The forward migrations for a diff, in order: renames, additions, drops, then changed fields.
 * `snapshot` is the UDO as last migrated; it tells whether a renamed column had a foreign key.
 */
export function alterSteps(doc: UdoDocument, diff: UdoDiff, snapshot?: UdoDocument): AlterStep[] {
  const table = doc.table ?? defaultTable(doc.resource);
  const steps: AlterStep[] = [];
  for (const { from, to, field } of diff.renamed) {
    // A foreign key keeps the name it was created under, so a later drop of the renamed column
    // would not find it: drop it, rename, and add it back under the new conventional name.
    const fk = hasForeignKey(snapshot?.fields[from]) || (snapshot === undefined && hasForeignKey(field));
    if (fk) {
      steps.push({
        slug: `drop_foreign_${from}_on_${table}`,
        contents: alterFile(doc, `drop the foreign key of ${table}.${from} before renaming it`, (indent) =>
          call(indent, 'table.drop_foreign', [str(foreignKeyName(table, from))], ';'),
        ),
      });
    }
    steps.push({
      slug: `rename_${from}_to_${to}_on_${table}`,
      contents: alterFile(doc, `rename ${table}.${from} to ${to}`, (indent) =>
        call(indent, 'table.rename_column', [str(from), str(to)], ';'),
      ),
    });
    if (fk && hasForeignKey(field)) {
      const [refTable, refColumn] = field.references!.split('.');
      const calls = [`foreign(${str(to)})`, `references(${str(refTable!)}, ${str(refColumn ?? 'id')})`];
      if (foreignKeyName(table, to) !== indexName(table, [to], 'foreign')) calls.push(`name(${str(foreignKeyName(table, to))})`);
      if (field.onDelete) calls.push(ON_DELETE[field.onDelete]!);
      steps.push({
        slug: `add_foreign_${to}_on_${table}`,
        contents: alterFile(doc, `add the foreign key of ${table}.${to}`, (indent) => chain(indent, 'table', calls)),
      });
    }
  }
  for (const { name, field } of diff.added) {
    const plan = columnPlan(table, name, field);
    steps.push({
      slug: `add_${name}_to_${table}`,
      contents: alterFile(doc, `add ${table}.${name}`, (indent) => columnPlan(table, name, field, indent).lines),
      warning: plan.warnings.join(' ') || undefined,
    });
  }
  for (const { name, field } of diff.removed) {
    // MySQL and MariaDB refuse to drop a column a foreign key still uses.
    if (hasForeignKey(field)) {
      steps.push({
        slug: `drop_foreign_${name}_on_${table}`,
        contents: alterFile(doc, `drop the foreign key of ${table}.${name}`, (indent) =>
          call(indent, 'table.drop_foreign', [str(foreignKeyName(table, name))], ';'),
        ),
      });
    }
    steps.push({
      slug: `drop_${name}_from_${table}`,
      contents: alterFile(doc, `drop ${table}.${name}`, (indent) => call(indent, 'table.drop_column', [str(name)], ';')),
    });
  }
  for (const c of diff.changed) {
    const schema = c.changes.filter((x) => SCHEMA_PROPERTIES.has(x.property));
    if (schema.length === 0) continue;
    const props = schema.map((x) => `${x.property}: ${JSON.stringify(x.before)} -> ${JSON.stringify(x.after)}`);
    steps.push({
      slug: `change_${c.name}_on_${table}`,
      contents: alterFile(doc, `change ${table}.${c.name}`, ['TODO: udo-gen does not write type or constraint changes.', ...props], true),
      warning: `Field '${c.name}' changed (${schema.map((x) => x.property).join(', ')}). The migration stops \`migrate\` until you write the ALTER and delete its guard.`,
    });
  }
  return steps;
}

/** `YYYY_MM_DD_HHMMSS` for a moment, in local time like the PHP adapter. */
export function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}_${p(at.getMonth() + 1)}_${p(at.getDate())}_${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

/**
 * The timestamp for a new migration: the run clock, or one second after the newest migration in
 * the directory when that is later, so migrations written in one second still run in the order
 * they were written (a parent table before its children).
 */
export function nextStamp(dir: string, now: Date, offset = 0): string {
  let at = new Date(Math.floor(now.getTime() / 1000) * 1000);
  if (existsSync(dir)) {
    const latest = readdirSync(dir)
      .map((f) => /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_/.exec(f))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!).getTime())
      .reduce((a, b) => Math.max(a, b), 0);
    if (latest >= at.getTime()) at = new Date(latest + 1000);
  }
  return stamp(new Date(at.getTime() + offset * 1000));
}

export function existingCreateMigration(dir: string, table: string): string | null {
  if (!existsSync(dir)) return null;
  return readdirSync(dir).find((f) => f.endsWith(`_create_${table}_table.rs`)) ?? null;
}
