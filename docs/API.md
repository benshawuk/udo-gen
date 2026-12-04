# UDO type reference

<!-- Generated from src/types.ts by `pnpm docs:api`. Do not edit by hand. -->

The TypeScript types that mirror the UDO v1 JSON schema
(`schema/udo-v1.schema.json`). The schema is the validation authority; these
types are what the generators read. See `docs/SPEC.md` for the meaning of each
construct and what every generator does with it.

## `PrimitiveType`

```ts
type PrimitiveType = | 'string'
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
```

## `ControllerConfig`

```ts
type ControllerConfig = | 'auto'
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
```

## `WritesPolicy`

Which write endpoints the generated resource offers.
 - 'open'     (default): full CRUD - index, show, store, update, destroy.
 - 'readonly': index + show only. Nothing writes through the generated stack.
 - 'custom':   index + show only, and the writes live in the scaffolded
               extension controller under whatever URLs it registers.

```ts
type WritesPolicy = 'open' | 'readonly' | 'custom';
```

## `UdoField`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `PrimitiveType` | yes |  |
| `format` | `string` | no |  |
| `required` | `boolean` | no |  |
| `nullable` | `boolean` | no |  |
| `unique` | `boolean` | no |  |
| `index` | `boolean` | no | Add a single-column non-unique index on this field. |
| `default` | `string \| number \| boolean \| null` | no | Default value. Type depends on field type. Use null for explicit nullable default. |
| `max` | `number` | no | For strings: max length. For numbers: max value. |
| `min` | `number` | no | For strings: min length. For numbers: min value. |
| `length` | `number` | no | Exact length (e.g. for char(N) or string(N)). |
| `precision` | `number` | no | decimal/numeric precision. |
| `scale` | `number` | no | decimal/numeric scale. |
| `values` | `(string \| number)[]` | no | For enum fields: allowed values. |
| `references` | `string` | no | For foreignId: 'table.column' the FK points at. Implies belongsTo relationship. |
| `onDelete` | `'cascade' \| 'restrict' \| 'set null' \| 'no action'` | no | FK onDelete behavior. Only applies to foreignId. |
| `displayField` | `string` | no | For foreignId: the related row's field shown in pickers and option labels. e.g. 'name'. |
| `label` | `string` | no | Translation key override. If omitted, convention is '{resource}.fields.{field_name}'. |
| `hidden` | `boolean` | no | Exclude from API serialisation (Laravel $hidden) + the read Shape. Still writable. |
| `cast` | `string` | no | Override the inferred Eloquent cast, e.g. 'hashed', 'encrypted', 'encrypted:array'. |
| `belongsTo` | `string \| false` | no | foreignId only. The name of the belongsTo relation this key implies, for a key whose name does not give it (`created_by` -> 'creator'), or false for no relation at all. Default: the field name without `_id`, in camelCase; a foreignId not ending in `_id` implies none. |
| `inResource` | `boolean` | no | false: the API resource leaves this column out, though it still appears where the row is serialised whole (a loaded relation, WIRE 5.3). Unlike `hidden`, it is not in Laravel's $hidden. Default true. |
| `renamedFrom` | `string` | no | The field's previous name. `udo migrate` emits a renameColumn instead of a drop plus add when the snapshot still has the old name and not the new one. Harmless to leave in place once the rename has been migrated. |
| `validation` | `{ backend?: string[]; frontend?: string[]; skip?: { backend?: string[]; frontend?: string[] }; }` | no | Escape hatches for FE/BE validation divergence. Use only when semantic facets aren't enough. |
| `ui` | `{ widget?: string; help?: string; placeholder?: string; format?: string; }` | no | Per-field UI hints. All optional; widget defaults are inferred from type+format. |

## `UdoRelationship`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `'hasOne' \| 'hasMany' \| 'belongsToMany' \| 'morphTo' \| 'morphMany'` | yes | Cardinality. belongsTo is NOT here - declare via foreignId field instead. |
| `model` | `string` | yes | Target resource's PascalCase name. |
| `foreignKey` | `string` | no | FK column name override. Defaults to Laravel convention. |
| `localKey` | `string` | no | Local key override. Defaults to 'id'. |
| `pivot` | `string \| UdoPivot` | no | belongsToMany only: the pivot (join) table. A string names the table; the object form also declares the pivot's own columns and timestamps, which the relation loads, the frontend types and the pivot migration carry. `"project_tag"` is exactly `{ "table": "project_tag" }`. |
| `morphName` | `string` | no | For morphMany/morphTo: the morph name (e.g. 'commentable'). |
| `models` | `string[]` | no | morphTo only: every model that can be the parent, for the frontend type. |

## `UdoPivot`

The object form of a belongsToMany's `pivot`: the join table and the
columns its rows carry beyond the two keys (docs/specs/01-pivot-tables.md).

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `table` | `string` | no | The join table. Default: Laravel's, the two models' snake_case names in alphabetical order (`project_tag`). |
| `columns` | `Record<string, UdoField>` | no | The join row's own columns, in the order they are sent, each a field definition (any type but foreignId). Loaded with the relation and typed on its `pivot` object. |
| `timestamps` | `boolean` | no | The join row has `created_at` and `updated_at`, set on attach. Default false. |
| `migration` | `boolean` | no | false: the table is created elsewhere (a hand-written migration), so udo gen writes none. Default true. |
| `foreignPivotKey` | `string` | no | The pivot column holding the declaring model's id. Default: its snake_case name with `_id`. |
| `relatedPivotKey` | `string` | no | The pivot column holding the related model's id. Default: its snake_case name with `_id`. |
| `sync` | `PivotSync[]` | no | How the API writes the relation (docs/WIRE.md section 5.4). `payload`: the declaring resource's store and update bodies carry the relation and sync it in the same transaction, under `{singular}_ids` as a list of related ids (`author_ids` for `authors`), or, when the pivot declares columns, under the relation in snake_case as a list of `{id, ...pivot columns}` items (`labels`). `endpoint`: PUT, POST and DELETE on `/api/{table}/{key}/{relation}`, the table and the relation in kebab-case (`/api/team-members/{key}/project-roles`), sync, attach and detach; they are offered even under `writes: "readonly"`, since `sync` opts into them explicitly. Every related id must be a row the caller may see: under the related resource's `ownedBy`, one the caller owns, and the caller then sees and syncs only their own rows through the relation; from a resource outside tenancy, a tenant-scoped related model's rows only in the current tenant, so a sync keeps the links another tenant made. Default `[]`: no write path, since writing a relation is an authorisation decision. |

## `PivotSync`

A belongsToMany write path (docs/specs/01-pivot-tables.md, "Writing the relation").

```ts
type PivotSync = 'payload' | 'endpoint';
```

## `UdoIndex`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `columns` | `string[]` | yes |  |
| `unique` | `boolean` | no |  |
| `name` | `string` | no | Custom index name; auto-derived if omitted. |

## `UdoExclusiveGroup`

A group of nullable columns of which at most one holds a value, or exactly
one when `required`. The factories fill the first and leave the rest null.

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `columns` | `string[]` | yes |  |
| `required` | `boolean` | no |  |

## `UdoFormView`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `fields` | `string[]` | no | Field names in the order they appear in the form. Omitted fields are excluded. |
| `layout` | `'single-column' \| 'two-column'` | no |  |

## `UdoTableColumn`

```ts
type UdoTableColumn = | string
  | {
      field: string;
      label?: string;
      sortable?: boolean;
      align?: 'left' | 'center' | 'right';
      badge?: boolean;
      format?: string;
    };
```

## `UdoTableView`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `columns` | `UdoTableColumn[]` | no |  |
| `search` | `string[]` | no | Fields included in full-text search. |
| `defaultSort` | `string` | no | Default sort. Prefix '-' for descending. e.g. '-created_at'. |
| `pageSize` | `number` | no |  |

## `UdoCardView`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | no | Field shown as card title. |
| `subtitle` | `string` | no | Field shown as card subtitle. Supports dotted paths. |
| `body` | `string[]` | no | Fields shown in the card body. |

## `UdoNav`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `section` | `string` | no | Sidebar section name (translation key). |
| `icon` | `string` | no | Lucide icon name. |
| `order` | `number` | no |  |

## `UdoTenant`

The object form of a UDO's `tenant` fact: a per-resource override.

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | `string` | no | Tenant key for this resource. Omit to inherit the project's tenant.key. |
| `parentValidation` | `boolean` | no | Overrides the project's tenant.parentValidation for this resource. |

## `UdoReference`

The `reference` fact: how a non-tenant resource's issued references begin.
A tenant-scoped resource takes its tenant's code instead and must not
declare it.

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `prefix` | `string` | yes | Fixed lowercase prefix of every issued reference, e.g. 'inv' gives `inv-2026-0001`. |

## `UdoValue`

The type of a value the API sends that is not a column: a resource field,
or any part of one. Canonical form is always the object; the authoring
formats accept shorthands and normalise to this.

```ts
type UdoValue = UdoScalarValue | UdoListValue | UdoObjectValue;
```

## `UdoScalarValue`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `Exclude<PrimitiveType, 'foreignId'>` | yes | Any primitive type but foreignId, which is a column, never a computed value. |
| `nullable` | `boolean` | no | The value may be null as well. Default false. |
| `values` | `(string \| number)[]` | no | An enum: the value is always one of these. |

## `UdoListValue`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `'list'` | yes |  |
| `of` | `UdoValue` | yes | The type of every item. |
| `nullable` | `boolean` | no | The list may be null as well (an empty list is not null). Default false. |

## `UdoObjectValue`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `'object'` | yes |  |
| `fields` | `Record<string, UdoValue>` | yes | Keys in the order they are sent. At least one. |
| `nullable` | `boolean` | no | The object may be null as well. Default false. |

## `UdoAppend`

One `appends` entry. Existing documents ({type, nullable}) stay valid.

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | `PrimitiveType` | yes | The type the accessor returns. |
| `nullable` | `boolean` | no | The accessor may return null. Default false. |
| `values` | `(string \| number)[]` | no | An enum: the accessor always returns one of these. |
| `inResource` | `boolean` | no | false: the resource leaves it out; it still appears in the related form. Default true. |

## `UdoDocument`

| Property | Type | Required | Description |
| --- | --- | --- | --- |
| `$schema` | `string` | no | Reference to this schema. Enables editor autocomplete and validation. |
| `udoVersion` | `1` | yes | UDO schema version. Required so generators can branch on schema evolution. |
| `resource` | `string` | yes | PascalCase resource name. e.g. 'Product', 'VerificationCode'. Drives class names, file names, and translation keys. |
| `typeOnly` | `boolean` | no | A type-only description: a model udo-gen does not generate (a framework package or the app owns its table, model and endpoints). Yields the frontend types and nothing else. Default false. |
| `table` | `string` | no | DB table name. If omitted, defaults to snake_case_plural of the resource. |
| `softDeletes` | `boolean` | no | Adds Laravel SoftDeletes trait + deleted_at column. |
| `timestamps` | `boolean` | no | Adds created_at and updated_at columns. Default true. |
| `indexes` | `UdoIndex[]` | no | Composite indexes. Single-column indexes come from field-level `unique: true` (unique) or `index: true` (non-unique). |
| `exclusive` | `UdoExclusiveGroup[]` | no | Groups of nullable columns of which at most one holds a value. |
| `controller` | `ControllerConfig` | no | How the controller is generated. Default 'auto' produces a stock RESTful controller. |
| `transformer` | `'auto' \| 'custom'` | no | How the API Resource transformer is generated. |
| `request` | `'auto' \| 'custom'` | no | How the FormRequest is generated. 'custom' keeps a hand-written request (skip regeneration) when validation carries logic the schema can't express (conditional rules, injected fields, auth). |
| `factory` | `'auto' \| false` | no | Whether to emit a Laravel factory. |
| `tenant` | `string \| false \| UdoTenant` | no | Tenant key: the column tying every row to its tenant. Omit to inherit the project config's `tenant.key` (which applies whenever this resource declares a field of that name); `false` opts the resource out. The object form names the key and/or overrides the project's `parentValidation`. |
| `writes` | `WritesPolicy` | no | Which write endpoints the generated resource offers. Default 'open'. |
| `routeKey` | `string` | no | The field member URLs address a row by, instead of its numeric id: `/api/{table}/{routeKey value}`, so an id in the URL answers 404. It must name a declared `unique`, non-nullable string field, which is immutable after create. With `format: "reference"` on that field the server issues it on store as `{tenant code or prefix}-{year}-{NNNN}`. Omit to keep addressing rows by id. Recommended for every new resource. |
| `reference` | `UdoReference` | no | Issued-reference settings for a resource that is not tenant-scoped. |
| `nav` | `UdoNav` | no | Optional sidebar entry. If omitted, the resource isn't auto-added to nav. |
| `fields` | `Record<string, UdoField>` | yes | Map of field name (snake_case) to field declaration. |
| `relationships` | `Record<string, UdoRelationship>` | no | Non-belongsTo relationships. belongsTo is inferred from foreignId fields. |
| `appends` | `Record<string, UdoAppend>` | no | Computed accessor attributes appended to serialisation (Laravel $appends). Accessor bodies live in the model extension; the declared read-only type flows to the API Resource and the frontend Shape. |
| `resourceFields` | `Record<string, UdoValue>` | no | Values the API resource adds that are neither columns nor accessors, in the order it sends them (after the appends). Each backend's generated resource gets them from a hook the developer writes. Not in the related form. |
| `views` | `{ form?: UdoFormView; table?: UdoTableView; card?: UdoCardView; }` | no | Optional UI structure for form/table/card views. All optional with sensible defaults. |
