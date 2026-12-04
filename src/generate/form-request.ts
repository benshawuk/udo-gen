import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument, UdoField, PrimitiveType } from '../types.js';
import { exclusivePeers, ownedByColumn, routeKeyColumn, serverManagedColumns, tenantColumn, tenantParentValidation } from '../utils/doc.js';
import { defaultTable, deriveBelongsTo } from '../utils/naming.js';
import { routeWildcard } from '../utils/laravel-singular.js';
import { payloadWrites, phpExists, phpRuleRows } from './pivot-writes.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

const NUMERIC_TYPES: PrimitiveType[] = [
  'integer',
  'bigInteger',
  'tinyInteger',
  'unsignedInteger',
  'unsignedTinyInteger',
  'smallInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
  'foreignId',
];

const DATE_TYPES: PrimitiveType[] = ['date', 'dateTime', 'timestamp'];

const STRING_LIKE_TYPES: PrimitiveType[] = [
  'string',
  'text',
  'longText',
  'mediumText',
];

function typeRule(field: UdoField): string | null {
  if (STRING_LIKE_TYPES.includes(field.type)) return 'string';
  if (NUMERIC_TYPES.includes(field.type)) return 'integer';
  if (field.type === 'decimal' || field.type === 'float' || field.type === 'double')
    return 'numeric';
  if (field.type === 'boolean') return 'boolean';
  if (DATE_TYPES.includes(field.type)) return 'date';
  if (field.type === 'time') return 'date_format:H:i:s';
  if (field.type === 'json') return 'array';
  if (field.type === 'uuid') return 'uuid';
  if (field.type === 'binary') return 'string';
  return null;
}

function formatRule(field: UdoField): string | null {
  switch (field.format) {
    case 'email':
      return 'email';
    case 'url':
      return 'url';
    case 'uuid':
      return 'uuid';
    case 'ipAddress':
      return 'ip';
    case 'slug':
      // Slug is shape, not a Laravel rule; we use a regex.
      return 'regex:/^[a-z0-9]+(?:-[a-z0-9]+)*$/';
    default:
      return null;
  }
}

export interface FieldRule {
  field: string;
  rules: string[]; // The portion AFTER the required/sometimes prefix
}

export function buildFieldRules(name: string, field: UdoField): FieldRule {
  const rules: string[] = [];

  if (field.nullable) rules.push('nullable');

  const t = typeRule(field);
  if (t) rules.push(t);

  const fmt = formatRule(field);
  if (fmt) rules.push(fmt);

  // Length/size for strings
  if (STRING_LIKE_TYPES.includes(field.type)) {
    if (typeof field.length === 'number') rules.push(`size:${field.length}`);
    if (typeof field.max === 'number') rules.push(`max:${field.max}`);
    if (typeof field.min === 'number') rules.push(`min:${field.min}`);
  }

  // min/max for numeric
  if (
    NUMERIC_TYPES.includes(field.type) ||
    field.type === 'decimal' ||
    field.type === 'float' ||
    field.type === 'double'
  ) {
    if (typeof field.min === 'number') rules.push(`min:${field.min}`);
    if (typeof field.max === 'number') rules.push(`max:${field.max}`);
  }

  // Enum
  if (Array.isArray(field.values) && field.values.length > 0) {
    rules.push(`in:${field.values.join(',')}`);
  }

  // Foreign key existence (implied from references)
  if (field.type === 'foreignId' && typeof field.references === 'string') {
    const [table, col] = field.references.split('.');
    if (table && col) rules.push(`exists:${table},${col}`);
  }

  // User-supplied backend extras (overrides/additions)
  if (field.validation?.backend) {
    rules.push(...field.validation.backend);
  }

  // Skip rules listed in validation.skip.backend
  const skip = new Set(field.validation?.skip?.backend ?? []);
  // Deduplicate: type: uuid with format: uuid would otherwise say 'uuid' twice.
  const filtered = [...new Set(rules)].filter((r) => !skip.has(r.split(':')[0] ?? r));

  return { field: name, rules: filtered };
}

function phpArrayLiteral(rules: string[], leadOption: string, expressions: string[], tail: string[] = []): string {
  // Renders the inline ternary for required/sometimes, then the rest as PHP
  // strings, then any raw PHP expressions (closures) verbatim, then the tail
  // (the exclusive group's rules, which come last).
  const parts = [leadOption, ...rules.map((r) => `'${r}'`), ...expressions, ...tail];
  return `[${parts.join(', ')}]`;
}

/**
 * The rules an `exclusive` group adds to one of its columns, last
 * (docs/WIRE.md section 8.7). On create, Laravel's own: it prohibits the
 * others, and in a required group is required without all of them. On
 * update, `exclusiveOnUpdate` runs both against the row as it would be
 * stored, a column of the group the request leaves out keeping its stored
 * value. A validation.backend extra that repeats one of them is dropped from
 * `rules`, so it is not run twice.
 */
function exclusiveRules(doc: UdoDocument, name: string, skip: Set<string>, rules: string[]): { rules: string[]; tail: string[] } {
  const peers = exclusivePeers(doc, name);
  if (!peers) return { rules, tail: [] };
  const others = peers.others.join(',');
  const prohibits = !skip.has('prohibits');
  const required = peers.required && !skip.has('required_without_all');
  const create = [...(prohibits ? [`'prohibits:${others}'`] : []), ...(required ? [`'required_without_all:${others}'`] : [])];
  if (create.length === 0) return { rules, tail: [] };
  const list = peers.others.map((o) => `'${o}'`).join(', ');
  const update = `$this->exclusiveOnUpdate([${list}], ${prohibits}, ${required})`;
  return {
    rules: rules.filter((r) => r !== `prohibits:${others}` && r !== `required_without_all:${others}`),
    tail: [`...($isUpdate ? [${update}] : [${create.join(', ')}])`],
  };
}

export interface FormRequestContext {
  resource: string;
  rows: { field: string; expression: string }[];
  /** True when at least one rule is a tenant-scoped existence closure. */
  tenantScopedExists: boolean;
  /** True when at least one rule is a Rule::unique() object. */
  usesUniqueRule: boolean;
  /** True when the body writes a relation, whose ids existsRelatedItem checks. */
  relatedItems: boolean;
  /** True when the UDO declares an exclusive group, which update checks against the stored row. */
  usesExclusive: boolean;
  /** The route parameter the bound model is read from. */
  routeParameter: string;
  /** The ownedBy column, whose other users' rows an update's exclusive check does not read. */
  ownedBy: string | null;
}

/**
 * The route parameter Laravel's apiResource() binds for this resource: the
 * singular of the last URI segment, with hyphens turned into underscores.
 */
function routeParameter(table: string): string {
  return routeWildcard(table);
}

/**
 * A `unique: true` column needs a validation rule as well as its index, or a
 * duplicate reaches the database and answers 500 instead of 422. The rule
 * ignores the row being updated, so re-sending a record's own value is not a
 * clash. A hand-written `unique:` rule on another table or column, or
 * `unique` in validation.skip.backend, leaves the column to the author.
 */
function uniqueRule(name: string, field: UdoField, table: string): string | null {
  if ((field.validation?.skip?.backend ?? []).includes('unique')) return null;
  const backend = field.validation?.backend ?? [];
  const own = backend.some((r) => isOwnUniqueRule(r, name, table));
  if (!field.unique && !own) return null;
  if (!own && backend.some((r) => r.split(':')[0] === 'unique')) return null;
  return `Rule::unique('${table}', '${name}')->ignore($this->route('${routeParameter(table)}'))`;
}

/**
 * `unique:{table},{column}` naming this resource's own table and this very
 * column. Written as a string it cannot ignore the row being updated, so a
 * PATCH that re-sends a record's own value fails with "already taken". It is
 * upgraded to the Rule::unique form; any other unique: rule is left verbatim.
 */
function isOwnUniqueRule(rule: string, name: string, table: string): boolean {
  return rule === `unique:${table},${name}` || rule === `unique:${table}`;
}

export function buildFormRequestContext(
  doc: UdoDocument,
  config?: ProjectConfig,
): FormRequestContext {
  // Server-managed columns (the ownedBy column, the tenant key) are set from
  // the request context, never from its body, so the client may not send them.
  const serverManaged = serverManagedColumns(doc, config);
  // On a tenant-scoped resource a bare `exists:` rule is tenant-blind: it
  // queries the parent table directly and happily accepts another tenant's
  // row. Those checks go through the parent model instead - unless the project
  // turns parentValidation off, having chosen to catch a foreign parent at the
  // model layer instead, where it is a 404 rather than a 422.
  const scopeParents =
    tenantColumn(doc, config) !== null && tenantParentValidation(doc, config);
  let tenantScopedExists = false;
  let usesUniqueRule = false;
  const table = doc.table ?? defaultTable(doc.resource);
  const routeKey = routeKeyColumn(doc);

  const rows = Object.entries(doc.fields)
    .filter(([name]) => !serverManaged.has(name))
    .map(([name, field]) => {
      const fr = buildFieldRules(name, field);
      const lead = field.required
        ? `$isUpdate ? 'sometimes' : 'required'`
        : field.nullable
          ? `'nullable'`
          : `$isUpdate ? 'sometimes' : 'nullable'`;
      // Remove duplicates if lead already covers nullable
      let rules = fr.rules.filter((r) => r !== 'nullable' || !field.nullable);
      const expressions: string[] = [];

      const parent =
        scopeParents && field.type === 'foreignId' && typeof field.references === 'string'
          ? deriveBelongsTo(name, field.references)
          : null;
      if (parent) {
        rules = rules.filter((r) => !r.startsWith('exists:'));
        expressions.push(`$this->existsInTenant(\\App\\Models\\${parent.model}::class)`);
        tenantScopedExists = true;
      }

      const unique = uniqueRule(name, field, table);
      if (unique) {
        rules = rules.filter((r) => !isOwnUniqueRule(r, name, table));
        expressions.push(unique);
        usesUniqueRule = true;
      }

      const exclusive = exclusiveRules(doc, name, new Set(field.validation?.skip?.backend ?? []), rules);
      const literal = phpArrayLiteral(exclusive.rules, lead, expressions, exclusive.tail);
      // The route key is immutable after create: an update drops it unread.
      const expression = name === routeKey ? `$isUpdate ? ['exclude'] : ${literal}` : literal;
      return { field: name, expression };
    });

  // The relations the body carries (`sync: ["payload"]`, docs/WIRE.md 5.4),
  // after the fields: each optional, a list when sent, each id checked.
  const writes = payloadWrites(doc, config);
  for (const write of writes) {
    for (const row of phpRuleRows(write, write.payloadKey, 'sometimes', phpExists(write, '$this'), write.items)) {
      rows.push({ field: row.key, expression: row.expression });
    }
  }

  return {
    resource: doc.resource,
    rows,
    tenantScopedExists,
    usesUniqueRule,
    relatedItems: writes.length > 0,
    usesExclusive: rows.some((r) => r.expression.includes('$this->exclusiveOnUpdate(')),
    routeParameter: routeParameter(table),
    ownedBy: ownedByColumn(doc),
  };
}

export async function renderFormRequest(
  doc: UdoDocument,
  config?: ProjectConfig,
): Promise<string> {
  const ctx = buildFormRequestContext(doc, config);
  const rendered = await eta.renderAsync('form-request', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for form-request template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
