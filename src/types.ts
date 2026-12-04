// TypeScript types mirroring the UDO v1 JSON Schema.
// Kept in sync by hand for now; a future task will codegen these from the schema.
// docs/API.md is generated from this file (`pnpm docs:api`).

export type PrimitiveType =
  | 'string'
  | 'text'
  | 'longText'
  | 'mediumText'
  | 'integer'
  | 'bigInteger'
  | 'tinyInteger'
  | 'unsignedInteger'
  | 'unsignedTinyInteger'
  | 'smallInteger'
  | 'unsignedSmallInteger'
  | 'unsignedBigInteger'
  | 'decimal'
  | 'float'
  | 'double'
  | 'boolean'
  | 'date'
  | 'dateTime'
  | 'timestamp'
  | 'time'
  | 'json'
  | 'uuid'
  | 'foreignId'
  | 'binary';

export type ControllerConfig =
  | 'auto'
  | 'custom'
  | {
      mode: 'auto';
      eagerLoad?: string[];
      /**
       * Named scopes the index always applies (docs/WIRE.md section 10.2),
       * each written by hand on its backend, its conditions grouped and ANDed;
       * one not written yet keeps every row and is logged once.
       */
      scopes?: string[];
      defaultSort?: string;
      /**
       * Text columns index() searches with `?q=`: a row matches when any of
       * them contains the term, ignoring case (docs/WIRE.md section 10.1).
       */
      search?: string[];
      pageSize?: number;
      /**
       * false: index() answers the whole collection as `{ data: [...] }`, with
       * no links or meta. For collections bounded by the product, never ones
       * that grow with time. Cannot be combined with pageSize. Default true.
       */
      paginate?: boolean;
      /**
       * FK column tying each row to auth()->id(). The generated controller
       * scopes index() to the owner, forces the column on store(), and 404s
       * show/update/destroy for non-owners. The column is excluded from the
       * FormRequest and from the TS Create/Update payloads.
       */
      ownedBy?: string;
    };

/**
 * Which write endpoints the generated resource offers.
 *  - 'open'     (default): full CRUD - index, show, store, update, destroy.
 *  - 'readonly': index + show only. Nothing writes through the generated stack.
 *  - 'custom':   index + show only, and the writes live in the scaffolded
 *                extension controller under whatever URLs it registers.
 */
export type WritesPolicy = 'open' | 'readonly' | 'custom';

export interface UdoField {
  type: PrimitiveType;
  format?: string;
  required?: boolean;
  nullable?: boolean;
  unique?: boolean;
  index?: boolean;
  default?: string | number | boolean | null;
  max?: number;
  min?: number;
  length?: number;
  precision?: number;
  scale?: number;
  values?: (string | number)[];
  references?: string;
  onDelete?: 'cascade' | 'restrict' | 'set null' | 'no action';
  displayField?: string;
  label?: string;
  /** Exclude from API serialisation (Laravel $hidden) + the read Shape. Still writable. */
  hidden?: boolean;
  /** Override the inferred Eloquent cast, e.g. 'hashed', 'encrypted', 'encrypted:array'. */
  cast?: string;
  /**
   * foreignId only. The name of the belongsTo relation this key implies, for
   * a key whose name does not give it (`created_by` -> 'creator'), or false
   * for no relation at all. Default: the field name without `_id`, in
   * camelCase; a foreignId not ending in `_id` implies none.
   */
  belongsTo?: string | false;
  /**
   * false: the API resource leaves this column out, though it still appears
   * where the row is serialised whole (a loaded relation, WIRE 5.3). Unlike
   * `hidden`, it is not in Laravel's $hidden. Default true.
   */
  inResource?: boolean;
  /**
   * The field's previous name. `udo migrate` emits a renameColumn instead of a
   * drop plus add when the snapshot still has the old name and not the new
   * one. Harmless to leave in place once the rename has been migrated.
   */
  renamedFrom?: string;
  validation?: {
    backend?: string[];
    frontend?: string[];
    skip?: { backend?: string[]; frontend?: string[] };
  };
  ui?: {
    widget?: string;
    help?: string;
    placeholder?: string;
    format?: string;
  };
}

export interface UdoRelationship {
  type: 'hasOne' | 'hasMany' | 'belongsToMany' | 'morphTo' | 'morphMany';
  model: string;
  foreignKey?: string;
  localKey?: string;
  /**
   * belongsToMany only: the pivot (join) table. A string names the table;
   * the object form also declares the pivot's own columns and timestamps,
   * which the relation loads, the frontend types and the pivot migration
   * carry. `"project_tag"` is exactly `{ "table": "project_tag" }`.
   */
  pivot?: string | UdoPivot;
  morphName?: string;
  /** morphTo only: every model that can be the parent, for the frontend type. */
  models?: string[];
}

/**
 * The object form of a belongsToMany's `pivot`: the join table and the
 * columns its rows carry beyond the two keys (docs/specs/01-pivot-tables.md).
 */
export interface UdoPivot {
  /** The join table. Default: Laravel's, the two models' snake_case names in alphabetical order (`project_tag`). */
  table?: string;
  /**
   * The join row's own columns, in the order they are sent, each a field
   * definition (any type but foreignId). Loaded with the relation and typed
   * on its `pivot` object.
   */
  columns?: Record<string, UdoField>;
  /** The join row has `created_at` and `updated_at`, set on attach. Default false. */
  timestamps?: boolean;
  /** false: the table is created elsewhere (a hand-written migration), so udo gen writes none. Default true. */
  migration?: boolean;
  /** The pivot column holding the declaring model's id. Default: its snake_case name with `_id`. */
  foreignPivotKey?: string;
  /** The pivot column holding the related model's id. Default: its snake_case name with `_id`. */
  relatedPivotKey?: string;
  /**
   * How the API writes the relation (docs/WIRE.md section 5.4). `payload`: the
   * declaring resource's store and update bodies carry the relation and sync
   * it in the same transaction, under `{singular}_ids` as a list of related
   * ids (`author_ids` for `authors`), or, when the pivot declares columns,
   * under the relation in snake_case as a list of `{id, ...pivot columns}`
   * items (`labels`). `endpoint`: PUT, POST and DELETE on
   * `/api/{table}/{key}/{relation}`, the table and the relation in kebab-case
   * (`/api/team-members/{key}/project-roles`), sync, attach and detach; they
   * are offered even under `writes: "readonly"`, since `sync` opts into them
   * explicitly. Every related id must be a row the caller may see: under the
   * related resource's `ownedBy`, one the caller owns, and the caller then
   * sees and syncs only their own rows through the relation; from a resource
   * outside tenancy, a tenant-scoped related model's rows only in the
   * current tenant, so a sync keeps the links another tenant made. Default `[]`:
   * no write path, since writing a relation is an authorisation decision.
   */
  sync?: PivotSync[];
}

/** A belongsToMany write path (docs/specs/01-pivot-tables.md, "Writing the relation"). */
export type PivotSync = 'payload' | 'endpoint';

export interface UdoIndex {
  columns: string[];
  unique?: boolean;
  name?: string;
}

/**
 * A group of nullable columns of which at most one holds a value, or exactly
 * one when `required`. The factories fill the first and leave the rest null.
 */
export interface UdoExclusiveGroup {
  columns: string[];
  required?: boolean;
}

export interface UdoFormView {
  fields?: string[];
  layout?: 'single-column' | 'two-column';
}

export type UdoTableColumn =
  | string
  | {
      field: string;
      label?: string;
      sortable?: boolean;
      align?: 'left' | 'center' | 'right';
      badge?: boolean;
      format?: string;
    };

export interface UdoTableView {
  columns?: UdoTableColumn[];
  search?: string[];
  defaultSort?: string;
  pageSize?: number;
}

export interface UdoCardView {
  title?: string;
  subtitle?: string;
  body?: string[];
}

export interface UdoNav {
  section?: string;
  icon?: string;
  order?: number;
}

/** The object form of a UDO's `tenant` fact: a per-resource override. */
export interface UdoTenant {
  /** Tenant key for this resource. Omit to inherit the project's tenant.key. */
  key?: string;
  /** Overrides the project's tenant.parentValidation for this resource. */
  parentValidation?: boolean;
}

/**
 * The `reference` fact: how a non-tenant resource's issued references begin.
 * A tenant-scoped resource takes its tenant's code instead and must not
 * declare it.
 */
export interface UdoReference {
  /** Fixed lowercase prefix of every issued reference, e.g. 'inv' gives `inv-2026-0001`. */
  prefix: string;
}

/**
 * The type of a value the API sends that is not a column: a resource field,
 * or any part of one. Canonical form is always the object; the authoring
 * formats accept shorthands and normalise to this.
 */
export type UdoValue = UdoScalarValue | UdoListValue | UdoObjectValue;

export interface UdoScalarValue {
  /** Any primitive type but foreignId, which is a column, never a computed value. */
  type: Exclude<PrimitiveType, 'foreignId'>;
  /** The value may be null as well. Default false. */
  nullable?: boolean;
  /** An enum: the value is always one of these. */
  values?: (string | number)[];
}

export interface UdoListValue {
  type: 'list';
  /** The type of every item. */
  of: UdoValue;
  /** The list may be null as well (an empty list is not null). Default false. */
  nullable?: boolean;
}

export interface UdoObjectValue {
  type: 'object';
  /** Keys in the order they are sent. At least one. */
  fields: Record<string, UdoValue>;
  /** The object may be null as well. Default false. */
  nullable?: boolean;
}

/** One `appends` entry. Existing documents ({type, nullable}) stay valid. */
export interface UdoAppend {
  /** The type the accessor returns. */
  type: PrimitiveType;
  /** The accessor may return null. Default false. */
  nullable?: boolean;
  /** An enum: the accessor always returns one of these. */
  values?: (string | number)[];
  /** false: the resource leaves it out; it still appears in the related form. Default true. */
  inResource?: boolean;
}

export interface UdoDocument {
  $schema?: string;
  udoVersion: 1;
  resource: string;
  /**
   * A type-only description: a model udo-gen does not generate (a framework
   * package or the app owns its table, model and endpoints). Yields the
   * frontend types and nothing else. Default false.
   */
  typeOnly?: boolean;
  table?: string;
  softDeletes?: boolean;
  timestamps?: boolean;
  indexes?: UdoIndex[];
  /** Groups of nullable columns of which at most one holds a value. */
  exclusive?: UdoExclusiveGroup[];
  controller?: ControllerConfig;
  transformer?: 'auto' | 'custom';
  request?: 'auto' | 'custom';
  factory?: 'auto' | false;
  /**
   * Tenant key: the column tying every row to its tenant. Omit to inherit the
   * project config's `tenant.key` (which applies whenever this resource
   * declares a field of that name); `false` opts the resource out. The object
   * form names the key and/or overrides the project's `parentValidation`.
   */
  tenant?: string | false | UdoTenant;
  /** Which write endpoints the generated resource offers. Default 'open'. */
  writes?: WritesPolicy;
  /**
   * The field member URLs address a row by, instead of its numeric id:
   * `/api/{table}/{routeKey value}`, so an id in the URL answers 404. It must
   * name a declared `unique`, non-nullable string field, which is immutable
   * after create. With `format: "reference"` on that field the server issues
   * it on store as `{tenant code or prefix}-{year}-{NNNN}`. Omit to keep
   * addressing rows by id. Recommended for every new resource.
   */
  routeKey?: string;
  /** Issued-reference settings for a resource that is not tenant-scoped. */
  reference?: UdoReference;
  nav?: UdoNav;
  fields: Record<string, UdoField>;
  relationships?: Record<string, UdoRelationship>;
  /**
   * Computed accessor attributes appended to serialisation (Laravel $appends).
   * Accessor bodies live in the model extension; the declared read-only type
   * flows to the API Resource and the frontend Shape.
   */
  appends?: Record<string, UdoAppend>;
  /**
   * Values the API resource adds that are neither columns nor accessors,
   * in the order it sends them (after the appends). Each backend's generated
   * resource gets them from a hook the developer writes. Not in the related
   * form.
   */
  resourceFields?: Record<string, UdoValue>;
  views?: {
    form?: UdoFormView;
    table?: UdoTableView;
    card?: UdoCardView;
  };
}
