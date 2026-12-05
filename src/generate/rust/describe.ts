import type { ProjectConfig } from '../../config.js';
import type { PrimitiveType, UdoDocument, UdoField, UdoValue } from '../../types.js';
import {
  ownedByColumn,
  referenceIssue,
  routeKeyColumn,
  serverManagedColumns,
  tenantColumn,
  tenantParentValidation,
  writesPolicy,
  type ReferenceIssue,
} from '../../utils/doc.js';
import {
  defaultTable,
  deriveBelongsTo,
  pascalToSnake,
  snakeToCamel,
  snakeToPascal,
} from '../../utils/naming.js';
import { routeWildcard } from '../../utils/laravel-singular.js';
import { attribute, fieldIdent } from './syntax.js';
import { pivotSpec, pivotTypeName, type PivotSpec } from '../../utils/pivot.js';
import { relatedTenantKey, syncTenantKey } from '../pivot-writes.js';
import { dottedEagerLoadMessage } from '../../utils/eager-load.js';

/**
 * Everything the laravel-rust renderers need to know about one UDO, worked out once: Rust names
 * and types for every column, the wire encoding of each, the relations, and the facts that steer
 * the handlers (tenancy, ownership, soft deletes, sorting, paging, write policy).
 */

export interface RustEnum {
  name: string;
  variants: { ident: string; value: string }[];
}

export interface RustColumn {
  /** Column name, JSON key. */
  name: string;
  /** Rust field identifier (the column name unless it clashes with a keyword or model method). */
  ident: string;
  udo: UdoField;
  /** Rust type of the model field, without `Option` (`PasswordHash` for a `hashed` cast). */
  base: string;
  nullable: boolean;
  /** `Option<base>` or `base`. */
  rust: string;
  /**
   * The plain type a request carries for the column, without `Option`: `base`, or for a
   * `hashed` or `encrypted` cast the value before hashing or encryption (`String`, `Value`).
   */
  inputBase: string;
  /** `Option<inputBase>` or `inputBase`. */
  inputRust: string;
  /** The supported Eloquent cast that changes how the column is stored, if any. */
  cast?: 'hashed' | 'encrypted';
  enumType?: RustEnum;
  /** Laravel's message for the field's type rule, worded as the framework's `invalid`. */
  invalid: string;
  hidden: boolean;
  /** Sent by the resource: not hidden and not `inResource: false` (the related form keeps it). */
  inResource: boolean;
  serverManaged: boolean;
  /** Imports the model's base type needs. */
  imports: string[];
  /** Imports the input's type needs. */
  inputImports: string[];
}

export interface RustRelation {
  /** Rust field name (snake case). */
  field: string;
  /** JSON key (camelCase, WIRE section 5.2). */
  key: string;
  kind: 'belongsTo' | 'hasOne' | 'hasMany' | 'belongsToMany';
  model: string;
  /** Wrapper type, e.g. `BelongsTo<Option<Client>>`. */
  wrapper: string;
  /** The attribute, e.g. `#[belongs_to]` or `#[has_many(foreign_key = "parent_id")]`. */
  attribute: string;
  /** A `belongsTo`'s key field. */
  foreignKey?: string;
  /**
   * A `belongsTo` on a non-null key (`BelongsTo<M>`, as the framework insists). The framework
   * fails such a load when the parent row is filtered out, so the handlers eager-load it by hand.
   */
  required?: boolean;
  /** A `belongsToMany`'s pivot keys, own then the target's (`project_id`, `tag_id`), WIRE 5.3. */
  pivot?: [string, string];
  /**
   * A `belongsToMany` whose pivot declares its own columns or timestamps: the `#[join_row]`
   * struct the relation loads them into (`BelongsToMany<Tag, ProjectTagsPivot>`).
   */
  joinRow?: RustJoinRow;
}

/** A pivot's `#[join_row]` struct: the declared pivot columns, then the timestamps. */
export interface RustJoinRow {
  name: string;
  table: string;
  columns: { name: string; ident: string; type: PrimitiveType; scale?: number; rust: string; imports: string[]; hasDefault: boolean; nullable: boolean }[];
  timestamps: boolean;
}

export interface RustAppend {
  name: string;
  ident: string;
  type: PrimitiveType;
  nullable: boolean;
  /** Sent by the resource (`inResource` not false); the related form always carries it. */
  inResource: boolean;
  rust: string;
  imports: string[];
}

/** A struct the resource declares for an `object` resource field, at any depth. */
export interface RustValueStruct {
  name: string;
  /** Where it sits in the resource field: `watchers[]`, `owner.address`. */
  path: string;
  fields: { name: string; ident: string; rust: string }[];
}

/** A resource field: a value the resource sends from a hook the developer writes. */
export interface RustResourceField {
  name: string;
  /** The hook, `field_{snake}`, in `src/http/handlers/{module}_fields.rs`. */
  hook: string;
  /** The hook's value type (`bool`, `Option<Date>`, `Vec<ProjectWatchers>`). */
  rust: string;
  /** Imports the type needs (structs aside). */
  imports: string[];
  /** The structs the type names, innermost first. */
  structs: RustValueStruct[];
}

export interface RustResource {
  doc: UdoDocument;
  resource: string;
  /** snake_case of the resource: the model's module name. */
  snake: string;
  table: string;
  /** The handler module name: the table name. */
  module: string;
  /** Collection path under `/api`, e.g. `/order-items`. */
  path: string;
  /** Route parameter, e.g. `order_item`. */
  param: string;
  columns: RustColumn[];
  relations: RustRelation[];
  /** Relations declared in the UDO that the Rust model cannot carry (morphs), with the reason. */
  skippedRelations: { name: string; reason: string }[];
  appends: RustAppend[];
  resourceFields: RustResourceField[];
  timestamps: boolean;
  softDeletes: boolean;
  tenant: string | null;
  scopeParents: boolean;
  /** The project's tenant key when this resource is outside tenancy (see relatedTenantKey), else null. */
  relatedTenantKey: string | null;
  /** The project's tenant key when this resource is not tenant-scoped (see syncTenantKey), else null. */
  syncTenantKey: string | null;
  ownedBy: string | null;
  writes: 'open' | 'readonly' | 'custom';
  controllerCustom: boolean;
  requestCustom: boolean;
  transformerCustom: boolean;
  pageSize: number;
  /** False: index answers the whole collection (docs/WIRE.md section 7.4). */
  paginate: boolean;
  /** Text columns `?q=` searches (docs/WIRE.md section 10.1), in declared order. */
  search: string[];
  sort: { column: string; descending: boolean } | null;
  eagerLoad: RustRelation[];
  /** The routeKey column member URLs carry instead of the id, or null. */
  routeKey: RustColumn | null;
  /** How the routeKey is issued on store, when it is an issued reference. */
  issue: ReferenceIssue | null;
}

export const INTEGER_TYPES: Partial<Record<PrimitiveType, string>> = {
  integer: 'i32',
  bigInteger: 'i64',
  tinyInteger: 'i8',
  smallInteger: 'i16',
  unsignedInteger: 'u32',
  unsignedTinyInteger: 'u8',
  unsignedSmallInteger: 'u16',
  unsignedBigInteger: 'u64',
  foreignId: 'u64',
};

export const STRING_TYPES: PrimitiveType[] = ['string', 'text', 'mediumText', 'longText'];
export const NUMERIC_TYPES: PrimitiveType[] = [...Object.keys(INTEGER_TYPES), 'decimal', 'float', 'double'] as PrimitiveType[];

const IMPORT = {
  Decimal: 'laravel::numeric::Decimal',
  Uuid: 'laravel::str::Uuid',
  Timestamp: 'laravel::time::Timestamp',
  Date: 'laravel::time::civil::Date',
  Time: 'laravel::time::civil::Time',
};

/** The Rust type of a UDO primitive, and what it imports. */
export function rustType(type: PrimitiveType): { base: string; imports: string[] } {
  const integer = INTEGER_TYPES[type];
  if (integer) return { base: integer, imports: [] };
  switch (type) {
    case 'decimal':
      return { base: 'Decimal', imports: [IMPORT.Decimal] };
    case 'float':
    case 'double':
      return { base: 'f64', imports: [] };
    case 'boolean':
      return { base: 'bool', imports: [] };
    case 'date':
      return { base: 'Date', imports: [IMPORT.Date] };
    case 'dateTime':
    case 'timestamp':
      return { base: 'Timestamp', imports: [IMPORT.Timestamp] };
    case 'time':
      return { base: 'Time', imports: [IMPORT.Time] };
    case 'json':
      return { base: 'Value', imports: ['serde_json::Value'] };
    case 'uuid':
      return { base: 'Uuid', imports: [IMPORT.Uuid] };
    case 'binary':
      return { base: 'Vec<u8>', imports: [] };
    default:
      return { base: 'String', imports: [] };
  }
}

/** Laravel's message for a field's type rule (docs/WIRE.md section 8.4). */
export function typeMessage(field: UdoField): string {
  if (STRING_TYPES.includes(field.type) || field.type === 'binary') return 'The :attribute field must be a string.';
  if (INTEGER_TYPES[field.type]) return 'The :attribute field must be an integer.';
  switch (field.type) {
    case 'decimal':
    case 'float':
    case 'double':
      return 'The :attribute field must be a number.';
    case 'boolean':
      return 'The :attribute field must be true or false.';
    case 'date':
    case 'dateTime':
    case 'timestamp':
      return 'The :attribute field must be a valid date.';
    case 'time':
      return 'The :attribute field must match the format H:i:s.';
    case 'json':
      return 'The :attribute field must be an array.';
    case 'uuid':
      return 'The :attribute field must be a valid UUID.';
    default:
      return 'The :attribute field is invalid.';
  }
}

/** A variant identifier for an enum value: PascalCase, prefixed when it would not start with a letter. */
function variantIdent(value: string, taken: Set<string>): string {
  const words = value.split(/[^A-Za-z0-9]+/).filter(Boolean);
  let ident = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('') || 'Empty';
  if (!/^[A-Za-z]/.test(ident)) ident = `V${ident}`;
  let unique = ident;
  for (let n = 2; taken.has(unique); n++) unique = `${ident}${n}`;
  taken.add(unique);
  return unique;
}

/** Casts a column's type already stores and reads back as Laravel would: nothing to do. */
function castCovered(field: UdoField, cast: string): boolean {
  switch (cast) {
    case 'array':
    case 'json':
      return field.type === 'json';
    case 'boolean':
    case 'bool':
      return field.type === 'boolean';
    case 'date':
      return field.type === 'date';
    case 'datetime':
      return field.type === 'dateTime' || field.type === 'timestamp';
    case 'integer':
    case 'int':
      return INTEGER_TYPES[field.type] !== undefined;
    case 'float':
    case 'double':
      return field.type === 'float' || field.type === 'double';
    case 'string':
      return STRING_TYPES.includes(field.type);
    default:
      return field.type === 'decimal' && cast === `decimal:${field.scale ?? 2}`;
  }
}

const ENCRYPTED_JSON_CASTS = new Set(['encrypted:array', 'encrypted:json', 'encrypted:object', 'encrypted:collection']);

/**
 * The storage a field's `cast` asks for: `hashed` (a bcrypt hash, the framework's `PasswordHash`),
 * `encrypted` (the framework's `Encrypted<T>`), or nothing when the type already covers the cast.
 * Any other cast is an error: silently storing a value Laravel would hash or encrypt in plain text
 * is not an option.
 */
export function columnCast(resource: string, name: string, field: UdoField): 'hashed' | 'encrypted' | undefined {
  const cast = field.cast;
  if (cast === undefined) return undefined;
  const where = `${resource}.${name}`;
  const fail = (why: string): never => {
    throw new Error(`${where}: cast '${cast}' ${why}`);
  };
  if (cast === 'hashed' || cast === 'encrypted' || ENCRYPTED_JSON_CASTS.has(cast)) {
    const hashed = cast === 'hashed';
    if (hashed && !STRING_TYPES.includes(field.type)) fail('needs a string-family type (string, text, mediumText, longText).');
    if (cast === 'encrypted' && !STRING_TYPES.includes(field.type)) {
      fail("needs a string-family type; use 'encrypted:array' (or ':json', ':object', ':collection') on a json field.");
    }
    if (ENCRYPTED_JSON_CASTS.has(cast) && field.type !== 'json') fail("needs a json field; use 'encrypted' on a string field.");
    if (field.unique || field.index) fail('cannot be unique or indexed: the stored value differs from the value sent.');
    if (field.default !== undefined && field.default !== null) {
      fail('cannot have a default: the database would hold the default unhashed or unencrypted.');
    }
    if ((field.values ?? []).length > 0) fail('cannot be combined with values.');
    return hashed ? 'hashed' : 'encrypted';
  }
  if (castCovered(field, cast)) return undefined;
  return fail(
    `has no laravel-rust equivalent for a ${field.type} field. Supported: hashed and encrypted on string ` +
      'fields, encrypted:array/json/object/collection on json fields, and the cast the type already implies ' +
      '(array or json on json, boolean on boolean, ...). Remove the cast or change the type.',
  );
}

export function describeColumn(resource: string, name: string, field: UdoField, serverManaged: Set<string>): RustColumn {
  const nullable = field.nullable === true;
  let { base, imports } = rustType(field.type);
  let enumType: RustEnum | undefined;
  let invalid = typeMessage(field);
  const values = field.values ?? [];
  if (values.length > 0 && values.every((v) => typeof v === 'string') && field.type !== 'json') {
    const taken = new Set<string>();
    enumType = {
      name: `${resource}${snakeToPascal(name)}`,
      variants: values.map((v) => ({ ident: variantIdent(String(v), taken), value: String(v) })),
    };
    base = enumType.name;
    imports = [];
    invalid = 'The selected :attribute is invalid.';
  }
  const inputBase = base;
  const inputImports = imports;
  const cast = columnCast(resource, name, field);
  if (cast === 'hashed') {
    base = 'PasswordHash';
    imports = ['laravel::hash::PasswordHash'];
  } else if (cast === 'encrypted') {
    base = `Encrypted<${inputBase}>`;
    imports = ['laravel::crypt::Encrypted', ...inputImports];
  }
  return {
    name,
    ident: fieldIdent(name),
    udo: field,
    base,
    nullable,
    rust: nullable ? `Option<${base}>` : base,
    inputBase,
    inputRust: nullable ? `Option<${inputBase}>` : inputBase,
    cast,
    enumType,
    invalid,
    // The framework's own serde skips a hash or a ciphertext, but the generated resource and
    // related form (render.ts) write every column that is not hidden, as Laravel's toArray()
    // does: a visible encrypted column goes out decrypted, a hashed one as the hash. Validation
    // therefore requires hashed fields to be hidden and warns about visible encrypted ones.
    hidden: field.hidden === true,
    inResource: field.hidden !== true && field.inResource !== false,
    serverManaged: serverManaged.has(name),
    imports,
    inputImports,
  };
}

/**
 * The tenant key and the `ownedBy` column hold ids the hooks return as `u64`: they must be
 * integer columns. Anything else is a generation error, not a build error in generated code.
 */
function checkKeyColumn(resource: string, role: string, column: RustColumn | undefined, name: string): void {
  if (!column) {
    throw new Error(`${resource}: ${role} '${name}' is not a declared field; declare it as an integer column (foreignId, integer, ...).`);
  }
  if (!INTEGER_TYPES[column.udo.type] || column.enumType || column.cast) {
    throw new Error(
      `${resource}: ${role} '${name}' is a ${column.udo.type} column; laravel-rust needs an integer column ` +
        `(foreignId, unsignedBigInteger, bigInteger, integer, ...) because the tenant and user hooks return ids as u64.`,
    );
  }
}

/**
 * The Rust type of a resource field's value: `bool`, `i64`, `f64`, `String` (the string types,
 * `uuid`, `time`, `decimal` and string enums), `Date`, `Timestamp`, `Value` (`json`), `Vec<T>`,
 * a generated struct `{prefix}` for an object; `Option<T>` when nullable.
 */
function valueType(
  value: UdoValue,
  prefix: string,
  path: string,
  imports: Set<string>,
  structs: RustValueStruct[],
): string {
  let base: string;
  if (value.type === 'list') {
    base = `Vec<${valueType(value.of, prefix, `${path}[]`, imports, structs)}>`;
  } else if (value.type === 'object') {
    const fields = Object.entries(value.fields).map(([name, inner]) => ({
      name,
      ident: fieldIdent(name),
      rust: valueType(inner, `${prefix}${snakeToPascal(name)}`, `${path}.${name}`, imports, structs),
    }));
    structs.push({ name: prefix, path, fields });
    base = prefix;
  } else if (INTEGER_TYPES[value.type]) {
    base = (value.values ?? []).length > 0 && value.values!.every((v) => typeof v === 'string') ? 'String' : 'i64';
  } else {
    switch (value.type) {
      case 'float':
      case 'double':
        base = 'f64';
        break;
      case 'boolean':
        base = 'bool';
        break;
      case 'date':
        base = 'Date';
        imports.add(IMPORT.Date);
        break;
      case 'dateTime':
      case 'timestamp':
        base = 'Timestamp';
        imports.add(IMPORT.Timestamp);
        break;
      case 'json':
        base = 'Value';
        imports.add('serde_json::Value');
        break;
      default:
        base = 'String';
    }
  }
  return value.nullable ? `Option<${base}>` : base;
}

function describeResourceField(resource: string, name: string, value: UdoValue): RustResourceField {
  const imports = new Set<string>();
  const structs: RustValueStruct[] = [];
  const rust = valueType(value, `${resource}${snakeToPascal(name)}`, name, imports, structs);
  return { name, hook: `field_${name}`, rust, imports: [...imports], structs };
}

/**
 * `#[belongs_to_many(...)]`: the table when the UDO names it and no join row does (a join row
 * names its own), and both join keys when either differs from the framework's default.
 */
function belongsToManyAttribute(spec: PivotSpec, joinRow: boolean): string {
  const args: string[] = [];
  if (!joinRow && (spec.tableDeclared || spec.keysDeclared)) args.push(`table = "${spec.table}"`);
  if (spec.keysDeclared) args.push(`foreign_join_key = "${spec.ownKey}"`, `related_join_key = "${spec.relatedKey}"`);
  // Laid out as rustfmt would at a struct field's indent; the model renderer adds the first indent.
  return args.length === 0 ? '#[belongs_to_many]' : attribute('    ', 'belongs_to_many', args).join('\n').slice(4);
}

function relationField(name: string): string {
  return fieldIdent(pascalToSnake(name.charAt(0).toUpperCase() + name.slice(1)));
}

export function describe(doc: UdoDocument, config?: ProjectConfig): RustResource {
  const table = doc.table ?? defaultTable(doc.resource);
  const serverManaged = serverManagedColumns(doc, config);
  const columns = Object.entries(doc.fields).map(([name, field]) =>
    describeColumn(doc.resource, name, field, serverManaged),
  );
  const columnNames = new Set([...columns.map((c) => c.ident), 'id', 'created_at', 'updated_at', 'deleted_at']);

  const relations: RustRelation[] = [];
  const skippedRelations: { name: string; reason: string }[] = [];
  for (const column of columns) {
    if (column.udo.type !== 'foreignId') continue;
    const inferred = deriveBelongsTo(column.name, column.udo.references, column.udo.belongsTo);
    if (!inferred) continue;
    const field = fieldIdent(
      column.udo.belongsTo === undefined ? column.name.slice(0, -3) : pascalToSnake(inferred.relationName),
    );
    if (columnNames.has(field)) {
      skippedRelations.push({ name: inferred.relationName, reason: `a column is already named '${field}'` });
      continue;
    }
    relations.push({
      field,
      key: inferred.relationName,
      kind: 'belongsTo',
      model: inferred.model,
      wrapper: column.nullable ? `BelongsTo<Option<${inferred.model}>>` : `BelongsTo<${inferred.model}>`,
      foreignKey: column.ident,
      required: !column.nullable,
      // The framework reads the key from `{field}_id`; a renamed relation names its own.
      attribute:
        column.udo.belongsTo === undefined || `${field}_id` === column.ident
          ? '#[belongs_to]' : `#[belongs_to(foreign_key = ${JSON.stringify(column.ident)})]`,
    });
  }
  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    const field = relationField(name);
    const key = snakeToCamel(name);
    const keys: string[] = [];
    if (rel.foreignKey) keys.push(`foreign_key = "${rel.foreignKey}"`);
    if (rel.localKey) keys.push(`local_key = "${rel.localKey}"`);
    const attr = (macro: string, extra: string[] = []) => {
      const args = [...extra, ...keys];
      return args.length > 0 ? `#[${macro}(${args.join(', ')})]` : `#[${macro}]`;
    };
    if (columnNames.has(field)) {
      skippedRelations.push({ name, reason: `a column is already named '${field}'` });
      continue;
    }
    switch (rel.type) {
      case 'hasOne':
        relations.push({ field, key, kind: 'hasOne', model: rel.model, wrapper: `HasOne<Option<${rel.model}>>`, attribute: attr('has_one') });
        break;
      case 'hasMany':
        if (rel.model === doc.resource && !rel.foreignKey && !doc.fields[`${pascalToSnake(doc.resource)}_id`]) {
          skippedRelations.push({
            name,
            reason: `the default foreign key \`${pascalToSnake(doc.resource)}_id\` is not a column of \`${table}\`; give the relation a foreignKey`,
          });
          break;
        }
        relations.push({ field, key, kind: 'hasMany', model: rel.model, wrapper: `HasMany<${rel.model}>`, attribute: attr('has_many') });
        break;
      case 'belongsToMany': {
        const spec = pivotSpec(doc, name, rel);
        // A pivot with its own columns loads them into a `#[join_row]` struct, which names the
        // table itself.
        const joinRow: RustJoinRow | undefined = spec.extended
          ? {
              name: pivotTypeName(spec),
              table: spec.table,
              columns: spec.columns.map(([column, f]) => {
                const { base, imports } = rustType(f.type);
                const nullable = f.nullable === true;
                return {
                  name: column,
                  ident: fieldIdent(column),
                  type: f.type,
                  scale: f.scale,
                  rust: nullable ? `Option<${base}>` : base,
                  imports,
                  hasDefault: f.default !== undefined && f.default !== null,
                  nullable,
                };
              }),
              timestamps: spec.timestamps,
            }
          : undefined;
        relations.push({
          field,
          key,
          kind: 'belongsToMany',
          model: rel.model,
          wrapper: joinRow ? `BelongsToMany<${rel.model}, ${joinRow.name}>` : `BelongsToMany<${rel.model}>`,
          pivot: [spec.ownKey, spec.relatedKey],
          attribute: belongsToManyAttribute(spec, joinRow !== undefined),
          ...(joinRow ? { joinRow } : {}),
        });
        break;
      }
      default:
        skippedRelations.push({
          name,
          reason: `${rel.type} needs the morph columns and the set of parent models, which a UDO does not declare`,
        });
    }
  }

  const appends: RustAppend[] = Object.entries(doc.appends ?? {}).map(([name, a]) => {
    const { base, imports } = rustType(a.type);
    return {
      name,
      ident: fieldIdent(name),
      type: a.type,
      nullable: a.nullable === true,
      inResource: a.inResource !== false,
      rust: a.nullable ? `Option<${base}>` : base,
      imports,
    };
  });

  // A custom transformer is written by hand: the declared resource fields then only describe
  // what it must send (docs/specs/model-types.md 5.4), so no hook is scaffolded or called, as on
  // the other backends.
  const resourceFields =
    (doc.transformer ?? 'auto') === 'custom'
      ? []
      : Object.entries(doc.resourceFields ?? {}).map(([name, value]) => describeResourceField(doc.resource, name, value));

  const controller = doc.controller ?? 'auto';
  const options: Exclude<UdoDocument['controller'], string | undefined> | Record<string, never> =
    typeof controller === 'object' ? controller : {};
  const sortSpec = options.defaultSort;
  const sort = sortSpec
    ? { column: fieldIdent(sortSpec.replace(/^-/, '')), descending: sortSpec.startsWith('-') }
    : null;
  const eagerLoad = (options.eagerLoad ?? []).map((name: string) => {
    if (name.includes('.')) throw new Error(dottedEagerLoadMessage(doc.resource, name, 'laravel-rust'));
    const found = relations.find((r) => r.key === snakeToCamel(name) || r.field === relationField(name));
    if (!found) {
      throw new Error(
        `${doc.resource}: eagerLoad names '${name}', which is not a relation the laravel-rust model has ` +
          `(belongsTo from a foreignId, hasOne, hasMany or belongsToMany).`,
      );
    }
    return found;
  });

  const tenant = tenantColumn(doc, config);
  const ownedBy = ownedByColumn(doc);
  if (tenant) checkKeyColumn(doc.resource, 'tenant key', columns.find((c) => c.name === tenant), tenant);
  if (ownedBy) checkKeyColumn(doc.resource, 'ownedBy column', columns.find((c) => c.name === ownedBy), ownedBy);
  return {
    doc,
    resource: doc.resource,
    snake: pascalToSnake(doc.resource),
    table,
    module: table,
    path: `/${table.replace(/_/g, '-')}`,
    param: routeWildcard(table),
    columns,
    relations,
    skippedRelations,
    appends,
    resourceFields,
    timestamps: doc.timestamps ?? true,
    softDeletes: doc.softDeletes ?? false,
    tenant,
    scopeParents: tenant !== null && tenantParentValidation(doc, config),
    relatedTenantKey: relatedTenantKey(doc, config),
    syncTenantKey: syncTenantKey(doc, config),
    ownedBy,
    writes: writesPolicy(doc),
    controllerCustom: controller === 'custom',
    requestCustom: (doc.request ?? 'auto') === 'custom',
    transformerCustom: (doc.transformer ?? 'auto') === 'custom',
    pageSize: options.pageSize ?? 25,
    paginate: options.paginate !== false,
    search: options.search ?? [],
    sort,
    eagerLoad,
    routeKey: columns.find((c) => c.name === routeKeyColumn(doc)) ?? null,
    issue: referenceIssue(doc, config),
  };
}
