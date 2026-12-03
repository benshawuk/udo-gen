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
      scopes?: string[];
      defaultSort?: string;
      search?: string[];
      pageSize?: number;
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
  /** Exclude from API serialization (Laravel $hidden) + the read Shape. Still writable. */
  hidden?: boolean;
  /** Override the inferred Eloquent cast, e.g. 'hashed', 'encrypted', 'encrypted:array'. */
  cast?: string;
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
  pivot?: string;
  morphName?: string;
}

export interface UdoIndex {
  columns: string[];
  unique?: boolean;
  name?: string;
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

export interface UdoDocument {
  $schema?: string;
  udoVersion: 1;
  resource: string;
  table?: string;
  softDeletes?: boolean;
  timestamps?: boolean;
  indexes?: UdoIndex[];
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
   * Computed accessor attributes appended to serialization (Laravel $appends).
   * Accessor bodies live in the model extension; the declared read-only type
   * flows to the API Resource and the frontend Shape.
   */
  appends?: Record<string, { type: PrimitiveType; nullable?: boolean }>;
  views?: {
    form?: UdoFormView;
    table?: UdoTableView;
    card?: UdoCardView;
  };
}
