import { existsSync, readdirSync } from 'node:fs';
import type { UdoDocument, UdoField } from '../../types.js';
import { defaultTable } from '../../utils/naming.js';
import type { UdoDiff } from '../migration-alter.js';
import { STRING_TYPES } from './describe.js';
import { chain, constraintName, indexName, str } from './syntax.js';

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

export function renderCreateMigration(doc: UdoDocument): CreateMigration {
  const table = doc.table ?? defaultTable(doc.resource);
  const indent = '            ';
  const warnings: string[] = [];
  const lines = [`${indent}table.id();`];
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
  const notes = warnings.map((w) => `// NOTE: ${w}`);
  const contents = [
    `//! Generated once by udo-gen from the ${doc.resource} UDO. Change the table with \`udo migrate\`,`,
    '//! which writes a new forward migration; edit this file only before it has run anywhere.',
    '',
    'use laravel::db::AnyTransaction;',
    '',
    ...notes,
    ...(notes.length > 0 ? [''] : []),
    "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
    '    tx.schema()',
    `        .create(${str(table)}, |table| {`,
    ...lines,
    '        })',
    '        .await',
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

function alterFile(doc: UdoDocument, summary: string, body: string[], todo = false): string {
  const table = doc.table ?? defaultTable(doc.resource);
  const head = [
    `//! Generated by \`udo migrate\` from the ${doc.resource} UDO: ${summary}.`,
    '//! Forward-only, one table change per file: MySQL and MariaDB commit each DDL statement at once.',
    '',
    'use laravel::db::AnyTransaction;',
    '',
  ];
  if (todo) {
    return [
      ...head,
      "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
      ...body.map((l) => `    // ${l}`),
      `    let _ = (tx, ${str(table)});`,
      `    todo!(${str(`write the ALTER for ${summary}, then delete this line`)})`,
      '}',
      '',
    ].join('\n');
  }
  return [
    ...head,
    "pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {",
    '    tx.schema()',
    `        .alter(${str(table)}, |table| {`,
    ...body,
    '        })',
    '        .await',
    '}',
    '',
  ].join('\n');
}

/** The forward migrations for a diff, in order: renames, additions, drops, then changed fields. */
export function alterSteps(doc: UdoDocument, diff: UdoDiff): AlterStep[] {
  const table = doc.table ?? defaultTable(doc.resource);
  const indent = '            ';
  const steps: AlterStep[] = [];
  for (const { from, to } of diff.renamed) {
    steps.push({
      slug: `rename_${from}_to_${to}_on_${table}`,
      contents: alterFile(doc, `rename ${table}.${from} to ${to}`, [`${indent}table.rename_column(${str(from)}, ${str(to)});`]),
    });
  }
  for (const { name, field } of diff.added) {
    const plan = columnPlan(table, name, field, indent);
    steps.push({
      slug: `add_${name}_to_${table}`,
      contents: alterFile(doc, `add ${table}.${name}`, plan.lines),
      warning: plan.warnings.join(' ') || undefined,
    });
  }
  for (const { name } of diff.removed) {
    steps.push({
      slug: `drop_${name}_from_${table}`,
      contents: alterFile(doc, `drop ${table}.${name}`, [`${indent}table.drop_column(${str(name)});`]),
    });
  }
  for (const c of diff.changed) {
    const props = c.changes.map((x) => `${x.property}: ${JSON.stringify(x.before)} -> ${JSON.stringify(x.after)}`);
    steps.push({
      slug: `change_${c.name}_on_${table}`,
      contents: alterFile(doc, `change ${table}.${c.name}`, ['TODO: udo-gen does not write type or constraint changes.', ...props], true),
      warning: `Field '${c.name}' changed (${c.changes.map((x) => x.property).join(', ')}). The migration is a TODO that stops \`migrate\` until you write the ALTER.`,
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
