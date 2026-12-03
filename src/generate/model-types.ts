import type { PrimitiveType, UdoDocument, UdoValue } from '../types.js';
import { inResourceForm, isTypeOnly, modelRelations, routeKeyColumn, type ModelRelation } from '../utils/doc.js';
import { pivotSpec } from '../utils/pivot.js';

/**
 * The read-side types of a model (docs/specs/model-types.md section 4): the
 * resource form (`Shape`), the related form (`Related`), the relation map
 * (`Relations`) and the read Zod schemas, as TypeScript and Zod source text.
 *
 * Everything here depends on the one UDO alone: a relation target's types are
 * imported by path, never read, so a module's output never depends on which
 * other resources exist or the order they were generated in. The contract
 * test helper (tests/support/model-contract.ts) evaluates the same Zod text,
 * so what the tests check is exactly what the modules ship.
 */

const STRING_TYPES = new Set<string>(['string', 'text', 'longText', 'mediumText', 'uuid', 'binary']);
const INT_TYPES = new Set<string>([
  'integer',
  'bigInteger',
  'tinyInteger',
  'unsignedInteger',
  'unsignedTinyInteger',
  'smallInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
  'foreignId',
]);

/** The wire type aliases a module may need from `./wire-types`. */
export type WireAlias = 'DayString' | 'InstantString';

/** A scalar as it is typed on the read side: a column, an append or a scalar value. */
interface ReadScalar {
  type: PrimitiveType | 'list' | 'object';
  nullable?: boolean;
  values?: (string | number)[];
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function literal(value: string | number): string {
  return typeof value === 'string' ? quote(value) : String(value);
}

/** Whether a TS type text is a union at its top level, so `[]` needs parentheses around it. */
function isUnion(ts: string): boolean {
  let depth = 0;
  for (let i = 0; i < ts.length; i++) {
    const c = ts[i];
    if (c === '(' || c === '{' || c === '[' || c === '<') depth++;
    else if (c === ')' || c === '}' || c === ']' || c === '>') depth--;
    else if (c === "'") {
      for (i++; i < ts.length && ts[i] !== "'"; i++) if (ts[i] === '\\') i++;
    } else if (c === '|' && depth === 0) return true;
  }
  return false;
}

function scalarTs(value: ReadScalar, used: Set<WireAlias>): string {
  if (value.values && value.values.length > 0) return value.values.map(literal).join(' | ');
  const type = value.type;
  if (STRING_TYPES.has(type) || type === 'time' || type === 'decimal') return 'string';
  if (INT_TYPES.has(type) || type === 'float' || type === 'double') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'date') {
    used.add('DayString');
    return 'DayString';
  }
  if (type === 'dateTime' || type === 'timestamp') {
    used.add('InstantString');
    return 'InstantString';
  }
  return 'unknown';
}

function scalarZod(value: ReadScalar): string {
  if (value.values && value.values.length > 0) {
    if (value.values.every((v) => typeof v === 'string')) {
      return `z.enum([${value.values.map(literal).join(', ')}])`;
    }
    const literals = value.values.map((v) => `z.literal(${literal(v)})`);
    return literals.length === 1 ? literals[0]! : `z.union([${literals.join(', ')}])`;
  }
  const type = value.type;
  if (type === 'time') return "z.string().regex(/^\\d{2}:\\d{2}(:\\d{2})?$/)";
  if (type === 'decimal') return "z.string().regex(/^-?\\d+(\\.\\d+)?$/, 'Must be a decimal')";
  if (STRING_TYPES.has(type)) return 'z.string()';
  if (INT_TYPES.has(type)) return 'z.number().int()';
  if (type === 'float' || type === 'double') return 'z.number()';
  if (type === 'boolean') return 'z.boolean()';
  if (type === 'date') return 'z.string().date()';
  if (type === 'dateTime' || type === 'timestamp') return 'z.string().datetime({ offset: true })';
  return 'z.unknown()';
}

/** The TS type of a read value, `| null` added when nullable (json stays `unknown`). */
export function readTs(value: ReadScalar | UdoValue, used: Set<WireAlias>): string {
  let base: string;
  if (value.type === 'list') {
    const item = readTs((value as { of: UdoValue }).of, used);
    base = `${isUnion(item) ? `(${item})` : item}[]`;
  } else if (value.type === 'object') {
    const fields = Object.entries((value as { fields: Record<string, UdoValue> }).fields);
    base = `{ ${fields.map(([name, v]) => `${name}: ${readTs(v, used)}`).join('; ')} }`;
  } else {
    base = scalarTs(value as ReadScalar, used);
  }
  if (base === 'unknown') return base;
  return value.nullable ? `${base} | null` : base;
}

/** The Zod read schema of a value: type and format only, never the write-side facets. */
export function readZod(value: ReadScalar | UdoValue): string {
  let base: string;
  if (value.type === 'list') {
    base = `z.array(${readZod((value as { of: UdoValue }).of)})`;
  } else if (value.type === 'object') {
    const fields = Object.entries((value as { fields: Record<string, UdoValue> }).fields);
    base = `z.object({ ${fields.map(([name, v]) => `${name}: ${readZod(v)}`).join(', ')} })`;
  } else {
    base = scalarZod(value as ReadScalar);
  }
  if (base === 'z.unknown()') return base;
  return value.nullable ? `${base}.nullable()` : base;
}

/** One key of a read type. */
export interface ReadKey {
  name: string;
  ts: string;
  zod: string;
  readonly: boolean;
}

/** One relation of a model, typed. */
export interface TypedRelation extends ModelRelation {
  /** The value's TS type, e.g. `UserRelated | null`. */
  ts: string;
  /**
   * The pivot object of a belongsToMany: its keys (own key then the
   * target's) and every key after them, the declared columns then the
   * timestamps; or one index signature when the two keys coincide.
   */
  pivot?: { keys: ReadKey[] } | { indexed: true };
}

export interface ModelTypes {
  resource: string;
  typeOnly: boolean;
  /** The resource form, WIRE 5.2 minus relations. */
  shape: ReadKey[];
  /** The related form, WIRE 5.3: `toArray()`'s keys and order. */
  related: ReadKey[];
  relations: TypedRelation[];
  /** Relation target modules other than this one, sorted by name (UTF-16 order). */
  imports: string[];
  /** The wire aliases Shape, Related and Relations use. */
  wireAliases: WireAlias[];
}

/** The name a module uses for another model's related form: `Related` for itself, else `{T}Related`. */
export function relatedName(target: string, self: string): string {
  return target === self ? 'Related' : `${target}Related`;
}

const INSTANT: ReadScalar = { type: 'timestamp' };

/** The read types of one model, built from its UDO alone. */
export function buildModelTypes(doc: UdoDocument): ModelTypes {
  const used = new Set<WireAlias>();
  const key = (name: string, value: ReadScalar | UdoValue, readonly = false): ReadKey => ({
    name,
    ts: readTs(value, used),
    zod: readZod(value),
    readonly,
  });
  const routeKey = routeKeyColumn(doc);
  const timestamps = doc.timestamps !== false;
  const id: ReadScalar = { type: 'unsignedBigInteger' };
  const appends = Object.entries(doc.appends ?? {});

  const shape: ReadKey[] = [key('id', id)];
  for (const [name, field] of Object.entries(doc.fields)) {
    if (inResourceForm(field)) shape.push(key(name, field, name === routeKey));
  }
  for (const [name, append] of appends) {
    if (append.inResource !== false) shape.push(key(name, append));
  }
  for (const [name, value] of Object.entries(doc.resourceFields ?? {})) shape.push(key(name, value));
  if (timestamps) shape.push(key('created_at', INSTANT), key('updated_at', INSTANT));

  const related: ReadKey[] = [key('id', id)];
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.hidden !== true) related.push(key(name, field, name === routeKey));
  }
  if (timestamps) related.push(key('created_at', INSTANT), key('updated_at', INSTANT));
  if (doc.softDeletes === true) related.push(key('deleted_at', { type: 'timestamp', nullable: true }));
  for (const [name, append] of appends) related.push(key(name, append));

  const self = doc.resource;
  const relations: TypedRelation[] = modelRelations(doc).map((rel) => {
    const names = rel.targets.map((t) => relatedName(t, self));
    switch (rel.kind) {
      case 'belongsTo':
      case 'hasOne':
        return { ...rel, ts: `${names[0]} | null` };
      case 'hasMany':
      case 'morphMany':
        return { ...rel, ts: `${names[0]}[]` };
      case 'belongsToMany': {
        const spec = pivotSpec(doc, rel.declaredAs, doc.relationships![rel.declaredAs]!);
        if (spec.selfReferential) {
          return { ...rel, ts: `(${names[0]} & { pivot: { [key: string]: number } })[]`, pivot: { indexed: true } };
        }
        // The pivot's own keys, in the order Laravel loads them: the two keys,
        // the declared columns, then the timestamps.
        const keys: ReadKey[] = [key(spec.ownKey, id), key(spec.relatedKey, id)];
        for (const [name, field] of spec.columns) keys.push(key(name, field));
        if (spec.timestamps) keys.push(key('created_at', INSTANT), key('updated_at', INSTANT));
        const body = keys.map((k) => `${k.name}: ${k.ts}`).join('; ');
        return { ...rel, ts: `(${names[0]} & { pivot: { ${body} } })[]`, pivot: { keys } };
      }
      case 'morphTo':
        return { ...rel, ts: names.length === 0 ? 'unknown' : `${names.join(' | ')} | null` };
    }
  });

  const imports = [...new Set(relations.flatMap((r) => r.targets).filter((t) => t !== self))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const wireAliases = (['DayString', 'InstantString'] as const).filter((alias) => used.has(alias));
  return { resource: self, typeOnly: isTypeOnly(doc), shape, related, relations, imports, wireAliases };
}

/** The lines of a TS object type body, one key per line, two-space indent. */
export function typeBody(keys: ReadKey[]): string {
  return keys.map((k) => `  ${k.readonly ? 'readonly ' : ''}${k.name}: ${k.ts};\n`).join('');
}

/** The lines of a Zod object body, one key per line, two-space indent. */
export function zodBody(keys: ReadKey[]): string {
  return keys.map((k) => `  ${k.name}: ${k.zod},\n`).join('');
}
