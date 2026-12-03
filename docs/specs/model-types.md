# Model types: udo-gen as the single source of frontend model types

Status: built. All five chunks (schema, authoring, TS generator, `udo check`
and golden; the PHP, Go and Rust resources with their live contracts; and
acceptance in a consuming app) are done on the recommended defaults of
R-MT.1 to R-MT.6. Pivot columns beyond the two keys, and the pivot
migration, are built too (section 4.2 and spec 01's inline declaration): the
last parity gap with a hand-patched `model.ts` is closed.
Written against `main` at `3a8ce75`. Absorbs spec 10 (timestamps as
`InstantString`).

## 1. Problem

A Laravel app that adopts udo-gen usually still runs a second type generator
for its frontend: `@7nohe/laravel-typegen`, fed by `artisan model:show` on a
throwaway database and then patched by hand. It writes one `model.ts` with a
type per Eloquent model, relations included. udo-gen already writes a typed
module per resource (`{frontendRoot}/udo/{R}.ts` with `Shape`, Zod and the
endpoint), so the app keeps two descriptions of the same rows, and they
disagree:

1. **Relations.** `model.ts` has them (`client?: Client`, `tags?: Tag[]`);
   `Shape` has none.
2. **Nullability.** `model.ts` writes a nullable column as an optional key
   (`reviewed_by?: number`); the API sends the key with `null`, which is what
   `Shape` says (`reviewed_by: number | null`).
3. **Accessors.** The typegen sees an `Attribute` accessor as `unknown` and
   the app patches each one by hand.
4. **Resource-only values.** Values an API Resource adds that are neither
   columns nor accessors (`can_edit`, `roles`) are patched in by hand, with
   nothing tying the patch to the Resource.
5. **Casts.** The typegen gets casts wrong (`boolean` and `decimal` come out
   `unknown`, `json` comes out `string`, enums come out `string`) and has no
   notion of a day-only value.
6. **Hidden columns** must never appear.
7. **Models udo-gen does not own.** Framework packages (authentication,
   passkeys, billing, tokens) own some models and their migrations. They
   appear in `model.ts` and are the targets of relations, but udo-gen must
   not write a migration, model, controller or route for them.

This spec makes udo-gen the single source: every model's frontend type,
relations included, comes from the UDOs plus a new **type-only description**
for models the app does not generate. The output is identical whichever
backend (`laravel`, `laravel-go`, `laravel-rust`) the project uses, a
`--check` mode keeps it honest in CI, and each backend's live suite proves
that real responses match the types.

### Non-goals

- Typing the inside of a `json` column (stays `unknown`; a later spec).
- Typing nested relations inside a related object (section 4.3).
- Anything in the `autoform` target, which is being rewritten. Its artifacts
  simply do not run for a type-only description.
- Writing pivot data (attach or sync with values from a request), which is
  spec 01's write path. Reading pivot columns is in scope (section 4.2).

## 2. Background: the two wire forms of a row

A row crosses the wire in two different forms, and a truthful type needs
both.

- **The resource form** (`docs/WIRE.md` 5.2): the body of the resource's own
  endpoints (show, each index row, store, update). `id`, the visible fields
  in UDO order, the appends, the timestamps, then the loaded relations. Today
  this is `Shape` (without relations).
- **The related form** (`docs/WIRE.md` 5.3): how the row appears when another
  resource loaded it as a relation. It is not run through the row's own
  resource: it is Eloquent's `toArray()`. Every column that is not hidden,
  the appends, the timestamps and `deleted_at`, with casts applied.

The two differ in practice: a resource can add values (section 5.4) and leave
columns out (section 5.5), and only the related form carries `deleted_at`.
`model.ts` blurs them into one type, which is why it claims resource-only
values on every nested object and claims columns the resource never sends.

Relation keys also differ by position. In a resource body the generated
resource keys a relation by its camelCase name (`requestOwner`, WIRE 5.2).
Inside a related object Eloquent snake-cases it. The typegen writes
snake_case everywhere, so its relation keys are wrong for every top-level
body udo-gen generates.

## 3. Decisions

| # | Decision |
| --- | --- |
| D1 | Each module gains `Related` (the related form), `Relations` (every relation under its resource key, typed as the target's `Related`) and `Model` (`Shape & Partial<Relations>`). `Shape` keeps its meaning: the resource body without relations. |
| D2 | Nullable values are typed truthfully: the key is always present and the value is `T \| null`. A compatibility mode (`frontend.modelTypes.nullable: "optional"`) writes the typegen's `key?: T` in the combined file only, through one mapped type. |
| D3 | `DayString` and `InstantString` move into one shared, regenerated `udo/wire-types.ts`; `created_at`, `updated_at` and `deleted_at` become `InstantString` (spec 10). A compatibility mode (`frontend.dates: "loose"`) makes both aliases plain `string` in that one file. |
| D4 | Resource-only values are declared as `resourceFields`, each with a typed value (`UdoValue`: a primitive, an enum, a list or an object). Every backend's generated resource emits them by calling a developer-written hook that the compiler or the class loader checks. |
| D5 | A field or append with `inResource: false` is left out of the resource form but kept in the related form. |
| D6 | A `foreignId` may name its implied `belongsTo` (`belongsTo: "reviewer"`) or drop it (`belongsTo: false`). A `morphTo` may list its possible parents (`models`). |
| D7 | `typeOnly: true` marks a type-only description: it yields a types-only module and nothing else, on every backend. No migration, model, request, resource, controller, factory, route, URPC client or snapshot. |
| D8 | The combined file (default `{frontendRoot}/udo/model-types.ts`, configurable, `false` to turn off) is a directory manifest of `export type` re-exports from the modules: no types are written twice, and it holds no runtime code. |
| D9 | Freshness is checked by a new read-only command, `udo check`, over every regenerated file (frontend and backend), not by a flag on `udo gen`. |
| D10 | Every frontend file depends only on the UDO, the project config and the frontend root, never on the backend; a golden test generates the corpus under all three backends and requires byte-identical frontend trees. |

Rationale for the non-obvious ones:

- **D1, why not put relations in `Shape`.** Apps intersect `Shape` with
  their own extra keys (`type Row = Project.Shape & { owners?: OwnerRef[] }`).
  If `Shape` gained `owners?: UserRelated[]`, that intersection would quietly
  become `UserRelated[] & OwnerRef[]`. A separate `Model` leaves every
  existing `Shape` use exactly as it is.
- **D2, why truthful by default.** The API sends `"reviewed_by": null`, never
  an absent key. `key?: T` lets `x.reviewed_by === undefined` compile while
  being false at run time, and hides nulls from code that hands the value to
  a `T | undefined` parameter. The per-model `Shape` has always been truthful,
  so most app code already handles `null`. Measured against a production app
  moving off the typegen, the truthful form broke three files, and every
  break was a genuine null-handling slip or a stale fixture. The compatibility
  mode exists so an app with heavier typegen use can switch generators first
  and tighten second.
- **D4, why a hook and not a template.** Resource-only values depend on app
  logic and often on the request (the signed-in user, the session). udo-gen
  declares their names and types and generates the call; the app writes the
  body. Each backend makes a missing body fail loudly, at compile time in Go
  and Rust and at class load in PHP.
- **D7, why types only on every backend.** A type-only model belongs to
  someone else: a framework package owns its table, its model and usually
  its endpoints. In Go and Rust udo-gen does not own the struct, so a
  generated resource would have to guess its field names. In PHP a resource
  could be generated, but the endpoints that serve these models are
  hand-written and compute app values, so a generated resource would sit
  unused. The parity target, the typegen's `model.ts`, is types only too. A
  type-only description can be promoted to a full UDO later by dropping
  `typeOnly`, and its module path does not change, so nothing that imports it
  moves.
- **D8, why a manifest of re-exports.** A module's output then depends only
  on its own UDO (relation targets are imported by path), so `udo gen` on one
  resource never has to parse the others, output does not depend on the
  order resources are generated in, and the combined file is rebuilt from the
  directory exactly as `index.ts` is today.
- **D9, why a new command.** Checking is project-wide and read-only: it must
  parse every UDO, regenerate in memory and compare. `udo gen` writes one
  resource. Making `udo gen <dir>` work for writes needs spec 08's
  foreign-key ordering and migration spacing, which checking does not; when
  spec 08 lands, `udo gen <dir> --check` can become an alias of `udo check`.

## 4. Types and relations in detail

### 4.1 The four types per module

For a full UDO `R`:

- `Shape`: `id`; every field that is not `hidden` and not `inResource: false`,
  in UDO order (the `routeKey` field `readonly`); every append that is not
  `inResource: false`; every resource field; `created_at` and `updated_at`
  (`InstantString`) unless `timestamps: false`. This is the resource body of
  WIRE 5.2 minus relations. (Resource fields go after the appends and before
  the timestamps, which is where every backend now writes them.)
- `Related`: `id`; every field that is not `hidden` (including
  `inResource: false` ones), in UDO order; `created_at`, `updated_at`; with
  `softDeletes`, `deleted_at: InstantString | null`; then every append. That
  is `toArray()`'s order. No resource fields.
- `Relations`: one key per relation, in WIRE 5.2 order (implied `belongsTo`
  in field order, then declared relationships in declaration order), every
  key required. Section 4.2 gives the value types.
- `Model = Shape & Partial<Relations>`: a body with whichever relations were
  loaded. `Loaded<Model, 'tags'>` (section 6.4) makes named relations
  present.

A type-only description has the same four types, with `Shape` describing
what the app's own resource sends.

`created_at` and `updated_at` are typed non-null (`InstantString`) although
the columns are nullable on every backend: they assume every row is written
through the model, which stamps both. A row inserted outside the app (raw
SQL, `DB::table()->insert()`, an import) with a null timestamp is sent with
`null`, which the type does not admit and the read schema rejects at run
time. Seed such rows with their timestamps, or backfill them.

### 4.2 Relation value types

| Relation | Key | Value |
| --- | --- | --- |
| implied `belongsTo` | `belongsTo` name, else the camelCase field name without `_id` | `TRelated \| null` |
| `hasOne` | camelCase relation name | `TRelated \| null` |
| `hasMany`, `morphMany` | camelCase relation name | `TRelated[]` |
| `belongsToMany` | camelCase relation name | `(TRelated & { pivot: { {r}_id: number; {t}_id: number; ...columns; ...timestamps } })[]` |
| `morphTo` with `models` | camelCase relation name | `ARelated \| BRelated \| null` |
| `morphTo` without `models` | camelCase relation name | `unknown` |

A to-one relation is `| null` even when its foreign key is required: a
soft-deleted or out-of-tenant parent loads as `null` (WIRE 5.3).

Pivot keys are each model's snake_case name with `_id` (`project_id`,
`tag_id`), as WIRE 5.3 and the Go backend already have them. When the two
coincide (a model related to itself), the pivot is typed
`{ [key: string]: number }`, and may declare no columns.

A `belongsToMany` whose `pivot` is the object form declares the pivot's own
columns and timestamps (spec 01):

```jsonc
"tags": {
  "type": "belongsToMany",
  "model": "Tag",
  "pivot": {
    "table": "project_tag",
    "columns": {
      "role": { "type": "string", "values": ["lead", "member"], "default": "member" },
      "added_on": { "type": "date" },
      "pinned": { "type": "boolean", "default": false }
    },
    "timestamps": true
  }
}
```

Each column is a field definition of any type but `foreignId`, typed exactly
as a field of that type is (WIRE 6): `role: 'lead' | 'member'`,
`added_on: DayString`, `pinned: boolean`, then `created_at` and
`updated_at` as `InstantString` when `timestamps` is true. The pivot object
lists the two keys, the columns in declared order, then the timestamps. A
column may not be named after a key, `id`, `created_at`, `updated_at`,
`deleted_at` or `pivot`, and may not carry `hidden`, `inResource`,
`belongsTo`, `references`, `onDelete`, `renamedFrom`, `format` or `cast`
(only Laravel's Pivot class could apply a cast, so the backends would
disagree).

Each side types what its own declaration loads: a side that names the table
bare (`"pivot": "project_tag"`) loads, and is typed with, the two keys only.
Declare the columns on the side whose frontend reads them, or on both.

Every backend loads and encodes the columns: PHP through a generated `Pivot`
class (`app/Models/Generated/{Owner}{Relation}Pivot.php`) whose casts the
relation uses (`->using(...)->withPivot(...)->withTimestamps()`), since
Eloquent casts no pivot column itself and MariaDB would send a boolean as
`0`/`1`; Go through a named join-row struct with its own `MarshalJSON`; Rust
through a `#[join_row]` struct the framework's eager loader fills, so the
pivot columns come from the same batched query as the related rows.

### 4.3 Nested relations are not typed

`Related` carries no relation keys. The generated controllers load one level
(`eagerLoad` names direct relations), so a related object from a generated
endpoint never holds relations; a custom endpoint that loads deeper types
that itself (`ProjectRelated & { tags: TagRelated[] }`). WIRE 11 gains a line
saying the keys of a nested relation inside a related object are not part of
the contract (PHP snake-cases them, Go camel-cases them).

### 4.4 How a relation target resolves

- Implied `belongsTo`: the model named by `references` (`users.id` gives
  `User`: the table singularised and PascalCased, as `model-base` does), else
  the field name without `_id`. `belongsTo` renames the relation, never the
  target.
- Declared relationships: `model`.
- `morphTo`: `models`; `model` is not used for types, because it can only
  name one of the possible parents.

The target's types are imported from `./{Model}` (type-only imports, erased
at compile time, so cycles are harmless). `udo gen` warns when
`{frontendRoot}/udo/{Model}.ts` does not exist yet ("relation `owner` targets
`User`, which has no module yet: generate its UDO or describe it type-only").
`udo check` turns that into an error when no checked UDO has that resource
name.

### 4.5 Value types

| UDO type | TS | read Zod |
| --- | --- | --- |
| `string`, `text`, `mediumText`, `longText`, `uuid`, `time`, `binary` | `string` | `z.string()` (`time`: the existing `HH:MM[:SS]` regex) |
| the integer types, `foreignId` | `number` | `z.number().int()` |
| `float`, `double` | `number` | `z.number()` |
| `decimal` | `string` | the existing decimal regex |
| `boolean` | `boolean` | `z.boolean()` |
| `date` | `DayString` | `z.string().date()` |
| `dateTime`, `timestamp` | `InstantString` | `z.string().datetime({ offset: true })` |
| `json` | `unknown` | `z.unknown()` |
| any with `values` | the literal union | `z.enum([...])` or a union of literals |
| `list` of V | `V[]` (parenthesised when V is a union) | `z.array(V)` |
| `object` with fields | `{ a: A; b: B }` on one line, keys in declaration order | `z.object({...})` |

`nullable` adds `| null` and `.nullable()`. The read schemas check type and
format only, never the write-side facets (`min`, `max`, `required`,
`length`, `format: email`): stored data may predate a facet, and a read check
that rejects it helps nobody.

## 5. Schema additions

### 5.1 `src/types.ts`

```ts
/**
 * The type of a value the API sends that is not a column: a resource field,
 * or any part of one. Canonical form is always the object; the authoring
 * formats accept shorthands and normalise to this.
 */
export type UdoValue = UdoScalarValue | UdoListValue | UdoObjectValue;

export interface UdoScalarValue {
  type: Exclude<PrimitiveType, 'foreignId'>;
  nullable?: boolean;
  /** An enum: the value is always one of these. */
  values?: (string | number)[];
}

export interface UdoListValue {
  type: 'list';
  of: UdoValue;
  nullable?: boolean;
}

export interface UdoObjectValue {
  type: 'object';
  /** Keys in the order they are sent. At least one. */
  fields: Record<string, UdoValue>;
  nullable?: boolean;
}

/** One `appends` entry. Existing documents ({type, nullable}) stay valid. */
export interface UdoAppend {
  type: PrimitiveType;
  nullable?: boolean;
  /** An enum: the accessor always returns one of these. */
  values?: (string | number)[];
  /** false: the resource leaves it out; it still appears in the related form. Default true. */
  inResource?: boolean;
}
```

`UdoField` gains:

```ts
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
```

`UdoRelationship` gains:

```ts
  /** morphTo only: every model that can be the parent, for the frontend type. */
  models?: string[];
```

`UdoDocument` gains, and `appends` changes to the named interface:

```ts
  /**
   * A type-only description: a model udo-gen does not generate (a framework
   * package or the app owns its table, model and endpoints). Yields the
   * frontend types and nothing else. Default false.
   */
  typeOnly?: boolean;
  appends?: Record<string, UdoAppend>;
  /**
   * Values the API resource adds that are neither columns nor accessors,
   * in the order it sends them (after the appends). Each backend's generated
   * resource gets them from a hook the developer writes. Not in the related
   * form.
   */
  resourceFields?: Record<string, UdoValue>;
```

### 5.2 `schema/udo-v1.schema.json`

- `$defs.value`: a `oneOf` of the three shapes. Scalar: `type` (the primitive
  types except `foreignId`), `nullable`, `values` (array of string or number,
  `minItems: 1`). List: `type: "list"`, `of: { $ref: value }`, `nullable`.
  Object: `type: "object"`, `fields` (pattern `^[a-z][a-z0-9_]*$`,
  `minProperties: 1`, values `$ref: value`), `nullable`. All with
  `additionalProperties: false`.
- `appends` entries: add `values` and `inResource`.
- `$defs.field`: add `belongsTo` (`string` matching `^[a-z][A-Za-z0-9]*$`, or
  `false`) and `inResource` (`boolean`).
- `$defs.relationship`: add `models` (array of PascalCase names,
  `minItems: 1`).
- Document: add `typeOnly` (`boolean`) and `resourceFields` (object, the same
  name pattern, values `$ref: value`).
- `if: { properties: { typeOnly: { const: true } }, required: ["typeOnly"] }`,
  `then`: `not: { anyOf: [ { required: ["controller"] }, ... ] }` over
  `controller`, `transformer`, `request`, `factory`, `writes`, `routeKey`,
  `reference`, `tenant`, `indexes`, `views`, `nav`. Each of those only drives
  a backend or scaffold artifact, so accepting and ignoring them would
  mislead. Field facets that only drive validation or migrations (`required`,
  `min`, `max`, `unique`, `index`, `default`, `onDelete`, ...) are accepted
  and ignored, so a description can be promoted to a full UDO without
  rewriting its fields. `references` still resolves relation targets.

### 5.3 Semantic checks (after the schema; `src/authoring/result.ts`)

1. `belongsTo` only on a `foreignId`; `models` only on a `morphTo`.
2. One key, one value: field names, append names, resource field names, the
   relation keys (implied and declared, after camelCasing) and `id`,
   `created_at`, `updated_at`, `deleted_at` must all differ. Today a
   collision silently writes one key twice.
3. A resource named `Index`, `Urpc`, `WireTypes` or `ModelTypes` would share
   a file with a manifest on a case-insensitive disk: rejected. A resource
   named `{Other}Related` or `{Other}Relations` would collide in the combined
   file: `udo check` reports it (it alone sees every name). A resource named
   after a shared export of the combined file (`Loaded`, `DayString`,
   `InstantString`, `NullAsOptional`) is rejected too.
4. A relation key (implied or declared, after camelCasing) may not name a
   public method of Eloquent's `Model` (`query`, `delete`, `save`, `fresh`,
   `refresh`, `update`, `push`, `touch`, `load`, `getKey` and the rest of
   `RESERVED_RELATION_NAMES`, compared case-insensitively): the relation
   method would override it in the model base.
5. The `routeKey` field must be sent by the resource: neither `hidden` nor
   `inResource: false`.
6. A `hashed` field must be `hidden`: the related form (`toArray()`) sends
   every column that is not, so `inResource: false` would still leak the
   hash. A visible `encrypted` field is allowed (a client may need the
   plaintext) but `udo gen` and `udo validate` warn about it.

### 5.4 `resourceFields`

A resource field is a value the resource sends that the model does not have:
it is not a column and not an accessor, and it never appears in the related
form. Typical ones read the request (`can_edit` for the signed-in user) or
summarise other rows (`open_count`). It is declared with its type; the
generated resource calls a hook for its value (section 8).

A resource with `transformer: "custom"` may declare resource fields too. They
then only describe what the hand-written resource must send: no backend
scaffolds or calls a hook for them (no PHP base method, Go `fields.go` or
Rust `{table}_fields.rs`).

### 5.5 `inResource: false`

The column or append is real and serialised by `toArray()`, but the resource
does not send it (a timestamp only the server reads, a long body the index
does not need). Generated resources leave it out on every backend; `Shape`
omits it; `Related` keeps it. On a type-only description it records what the
app's own resource leaves out.

### 5.6 Type-only descriptions

A type-only description is a UDO with `typeOnly: true`. Fields describe the
columns as the API sends them; `hidden` columns may be listed (and stay out of
every type) or omitted. `appends`, `resourceFields`, `relationships` and the
`belongsTo` and `inResource` facets work as on a full UDO.

`udo gen` on one writes `{frontendRoot}/udo/{R}.ts` (types only, section
6.2) and refreshes `model-types.ts`. It runs no backend artifact and no
backend `finalize` (so no route line), and no frontend artifact except the
module and the manifests. `udo migrate` on one fails: "User is a type-only
description: udo-gen writes no migrations for it."

The orchestrator decides with a new artifact property,
`appliesTo?: 'resource' | 'typeOnly' | 'both'` (default `'resource'`):
`ts-module`, `manifest`, `model-types` and `wire-types` are `'both'`;
`planAndGenerate` skips the backend stages entirely for a type-only document.

## 6. Generated output

### 6.1 Changes to a full module, `{frontendRoot}/udo/{R}.ts`

- `import { z } from 'zod'` is always present (the read schemas need it, even
  under `writes: "readonly"`).
- `DayString` and `InstantString` are imported from `./wire-types` (only the
  ones used) and re-exported, so `Project.DayString` keeps working.
- One `import type { Related as {T}Related } from './{T}'` per relation
  target other than itself, sorted by module name.
- `Shape` per section 4.1, with `InstantString` timestamps and resource
  fields.
- New: `Related`, `Relations`, `Model`, `readSchema`, `relatedSchema`.
- `fields`, `createSchema`, `updateSchema`, `Create`, `Update`, `endpoint`,
  `routeKey`, `displayReference`, `queryKey`, `labelKey`: unchanged.

The read schemas are not strict (an unknown key passes), so a server that
adds a key before the frontend regenerates does not break a running app.
Tests apply `.strict()` themselves. They check each type's own keys only;
relations are composed by the caller (section 11).

### 6.2 A type-only module

Header `// AUTO-GENERATED from the {R} type-only description by udo-gen.`,
then only `import type` and `export type` statements: `Shape`, `Related`,
`Relations`, `Model` and the `DayString`/`InstantString` re-export. No Zod,
no endpoint, no metadata, so nothing of it reaches a bundle. Its types are
used through `model-types.ts` or `import type`.

### 6.3 Manifests

- **Which files are modules.** A module is a `{frontendRoot}/udo` file whose
  name matches `^[A-Z][A-Za-z0-9]*\.ts$`. Lowercase files (`index.ts`,
  `urpc.ts`, `wire-types.ts`, `model-types.ts`) and `*.urpc.ts` never are.
  `buildManifest` switches from its exclusion list to this rule.
- **`index.ts`** lists full modules only. A type-only module (its first line
  says so) has no runtime members, and `export * as User` would put an empty
  namespace object, named, into the bundle.
- **`urpc.ts`**: unchanged (type-only descriptions have no `.urpc.ts`).
- **`wire-types.ts`** (new, regenerated, `appliesTo: 'both'`): section 6.4.
- **`model-types.ts`** (new, regenerated in the frontend `finalize`): section
  6.5.

### 6.4 `wire-types.ts`

```ts
// AUTO-GENERATED by udo-gen. DO NOT EDIT.
// The wire types every module in this directory shares (docs/WIRE.md section 6).

/** A day-only value: `YYYY-MM-DD`, never an instant (WIRE 6.2). */
export type DayString = `${number}-${number}-${number}`;

/** An instant, in UTC: `2026-03-01T09:30:00.000000Z` (WIRE 6.3). */
export type InstantString = `${number}-${number}-${number}T${string}`;

/** T with the relations K present, because they were loaded: `Loaded<Project, 'tags'>`. */
export type Loaded<T, K extends keyof T> = Omit<T, K> & { [P in K]-?: Exclude<T[P], undefined> };

/**
 * T with every key that may be null made optional and non-null instead: the
 * laravel-typegen convention, used by `frontend.modelTypes.nullable: "optional"`.
 * Keys in Keep keep their truthful types: the combined file passes the resource
 * fields, which the typegen never generated and apps typed as `T | null`.
 * Shallow: related objects keep their truthful types.
 */
export type NullAsOptional<T, Keep extends PropertyKey = never> = {
  [K in keyof T as K extends Keep ? K : null extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as K extends Keep ? never : null extends T[K] ? K : never]?: Exclude<T[K], null>;
};
```

Under `frontend.dates: "loose"` the two aliases are
`export type DayString = string;` and `export type InstantString = string;`
with a comment saying the strict form is the default. The names and every
other line are unchanged, so code written either way keeps compiling when
the switch flips, and the read schemas check the formats at run time in both
modes.

The template literal types are structural: the literal `'2026-03-01'` is a
`DayString` and `'2026-03-01T09:30:00.000000Z'` is not, so a fixture that
puts an instant in a day field is a compile error. That is the point, and it
is also why the strict form costs an app with loosely typed fixtures some
edits.

### 6.5 `model-types.ts`

Path: `frontend.modelTypes.path`, relative to the frontend root, default
`udo/model-types.ts`. An app replacing a typegen file sets it to the old
path (for example `types/model.ts`) so every existing import keeps working;
import specifiers are computed relative to it (`'../udo/Project'`).
`frontend.modelTypes: false` writes no combined file. The path must stay
inside the frontend root (no `.` or `..` segment) and must not name a file
udo-gen already owns: a module or URPC client in `udo/` (`udo/Types.ts`
would be exported by the index as a namespace), a manifest (`udo/index.ts`,
`udo/urpc.ts`, `udo/wire-types.ts`) or `lib/urpc/client.ts`, compared
case-insensitively; loading the config fails otherwise. In the optional mode
each module's `Model` is imported as `__udo_{R}`, a name no resource can
have, so no import collides with an export.

Contents, in the default mode: a header, the shared types, then one line per
module, ordered by resource name in UTF-16 code unit order (plain `<`, never
`localeCompare`, so every machine agrees):

```ts
// AUTO-GENERATED by udo-gen: the model types of every module in this directory.
// DO NOT EDIT. Refreshed on every `udo gen`; `udo check` fails when it is stale.
// Types only: every line is erased at compile time.

export type { DayString, InstantString, Loaded } from './wire-types';

export type { Model as Company, Related as CompanyRelated, Relations as CompanyRelations } from './Company';
export type { Model as Note, Related as NoteRelated, Relations as NoteRelations } from './Note';
export type { Model as Project, Related as ProjectRelated, Relations as ProjectRelations } from './Project';
export type { Model as Tag, Related as TagRelated, Relations as TagRelations } from './Tag';
export type { Model as User, Related as UserRelated, Relations as UserRelations } from './User';
```

Export names: `{R}` is the model with optional relations (what the typegen
called `{R}`), `{R}Related` the related form, `{R}Relations` the relation map.
Under `nullable: "optional"` the `{R}` line becomes an import plus
`export type Project = NullAsOptional<ProjectModel, Exclude<keyof import('./Project').Shape, keyof import('./Project').Related>>;`
(the second argument is the resource fields, the `Shape` keys the related
form lacks, which keep `T | null`: the typegen never wrote them, and apps
patched them in truthfully), and the other two names are re-exported as before.

### 6.6 Worked example

The corpus (it becomes `tests/fixtures/model-types/`): `Company` (routeKey
`code`, `hasMany projects`, eager-loads `projects`), `Tag` (`belongsToMany
projects`), `Note` (a `morphTo notable` with `models: ["Project"]`), the
`Project` below, and a type-only `User`.

`Project.udo.json`:

```jsonc
{
  "$schema": "../../../schema/udo-v1.schema.json",
  "udoVersion": 1,
  "resource": "Project",
  "softDeletes": true,
  "tenant": false,
  "routeKey": "reference",
  "reference": { "prefix": "prj" },
  "fields": {
    "reference": { "type": "string", "format": "reference", "unique": true },
    "company_id": { "type": "foreignId", "required": true, "references": "companies.id", "onDelete": "cascade" },
    "owner_id": { "type": "foreignId", "required": true, "references": "users.id" },
    "reviewed_by": { "type": "foreignId", "nullable": true, "references": "users.id", "onDelete": "set null", "belongsTo": "reviewer" },
    "name": { "type": "string", "required": true, "max": 200 },
    "status": { "type": "string", "values": ["draft", "live", "closed"], "required": true, "default": "draft" },
    "starts_on": { "type": "date", "required": true },
    "due_at": { "type": "dateTime", "nullable": true },
    "budget": { "type": "decimal", "precision": 12, "scale": 2, "nullable": true },
    "settings": { "type": "json", "nullable": true },
    "access_token": { "type": "string", "length": 64, "hidden": true },
    "internal_note": { "type": "text", "nullable": true, "inResource": false }
  },
  "appends": { "display_name": { "type": "string" } },
  "resourceFields": {
    "can_edit": { "type": "boolean" },
    "next_review_on": { "type": "date", "nullable": true },
    "watchers": {
      "type": "list",
      "of": { "type": "object", "fields": { "id": { "type": "integer" }, "name": { "type": "string" }, "since_on": { "type": "date" } } }
    }
  },
  "relationships": {
    "tags": {
      "type": "belongsToMany",
      "model": "Tag",
      "pivot": {
        "table": "project_tag",
        "columns": {
          "role": { "type": "string", "values": ["lead", "member"], "default": "member" },
          "added_on": { "type": "date" },
          "pinned": { "type": "boolean", "default": false }
        },
        "timestamps": true
      }
    },
    "notes": { "type": "morphMany", "model": "Note", "morphName": "notable" }
  },
  "controller": { "mode": "auto", "eagerLoad": ["company", "owner", "reviewer", "tags"] }
}
```

`User.udo.json` (type-only):

```jsonc
{
  "$schema": "../../../schema/udo-v1.schema.json",
  "udoVersion": 1,
  "resource": "User",
  "typeOnly": true,
  "fields": {
    "name": { "type": "string" },
    "email": { "type": "string", "nullable": true },
    "email_verified_at": { "type": "timestamp", "nullable": true },
    "password": { "type": "string", "hidden": true },
    "last_seen_at": { "type": "timestamp", "nullable": true, "inResource": false }
  },
  "appends": { "avatar_url": { "type": "string", "nullable": true } },
  "resourceFields": {
    "is_admin": { "type": "boolean" },
    "roles": { "type": "list", "of": { "type": "string" } },
    "plan": { "type": "string", "values": ["free", "team"], "nullable": true }
  }
}
```

Generated `Project.ts`, the parts this spec adds or changes (`fields`, the
write schemas, `endpoint`, `routeKey`, `displayReference`, `queryKey` and
`labelKey` are as today):

```ts
// AUTO-GENERATED from the Project UDO by udo-gen.
// DO NOT EDIT. Regenerate with `pnpm udo gen Project`.

import { z } from 'zod';
import type { DayString, InstantString } from './wire-types';
import type { Related as CompanyRelated } from './Company';
import type { Related as NoteRelated } from './Note';
import type { Related as TagRelated } from './Tag';
import type { Related as UserRelated } from './User';

export type { DayString, InstantString } from './wire-types';

// ... fields, createSchema, updateSchema, Create, Update as today ...

/** A Project as its API resource sends it (show, index rows, store, update), without relations. */
export type Shape = {
  id: number;
  readonly reference: string;
  company_id: number;
  owner_id: number;
  reviewed_by: number | null;
  name: string;
  status: 'draft' | 'live' | 'closed';
  starts_on: DayString;
  due_at: InstantString | null;
  budget: string | null;
  settings: unknown;
  display_name: string;
  can_edit: boolean;
  next_review_on: DayString | null;
  watchers: { id: number; name: string; since_on: DayString }[];
  created_at: InstantString;
  updated_at: InstantString;
};

/**
 * A Project inside another resource that loaded it (docs/WIRE.md 5.3): the row
 * as Eloquent's toArray() writes it. Columns the resource leaves out are here;
 * resource fields are not.
 */
export type Related = {
  id: number;
  readonly reference: string;
  company_id: number;
  owner_id: number;
  reviewed_by: number | null;
  name: string;
  status: 'draft' | 'live' | 'closed';
  starts_on: DayString;
  due_at: InstantString | null;
  budget: string | null;
  settings: unknown;
  internal_note: string | null;
  created_at: InstantString;
  updated_at: InstantString;
  deleted_at: InstantString | null;
  display_name: string;
};

/** Each relation a Project body can carry, under its key, as it arrives when loaded. */
export type Relations = {
  company: CompanyRelated | null;
  owner: UserRelated | null;
  reviewer: UserRelated | null;
  tags: (TagRelated & { pivot: { project_id: number; tag_id: number; role: 'lead' | 'member'; added_on: DayString; pinned: boolean; created_at: InstantString; updated_at: InstantString } })[];
  notes: NoteRelated[];
};

/** A Project with whichever relations were loaded. */
export type Model = Shape & Partial<Relations>;

/** Checks a Shape at run time. Not strict: a key the type does not know passes. */
export const readSchema = z.object({
  id: z.number().int(),
  reference: z.string(),
  company_id: z.number().int(),
  owner_id: z.number().int(),
  reviewed_by: z.number().int().nullable(),
  name: z.string(),
  status: z.enum(['draft', 'live', 'closed']),
  starts_on: z.string().date(),
  due_at: z.string().datetime({ offset: true }).nullable(),
  budget: z.string().regex(/^-?\d+(\.\d+)?$/, 'Must be a decimal').nullable(),
  settings: z.unknown(),
  display_name: z.string(),
  can_edit: z.boolean(),
  next_review_on: z.string().date().nullable(),
  watchers: z.array(z.object({ id: z.number().int(), name: z.string(), since_on: z.string().date() })),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
});

/** Checks a Related at run time. Not strict. */
export const relatedSchema = z.object({
  // the Related keys, in Related order, typed as above
});
```

Generated `User.ts`:

```ts
// AUTO-GENERATED from the User type-only description by udo-gen.
// DO NOT EDIT. Types only: the app's own code serves a User; udo-gen writes nothing else for it.

import type { InstantString } from './wire-types';

export type { DayString, InstantString } from './wire-types';

/** A User as the app's own resource sends it, as the description declares. */
export type Shape = {
  id: number;
  name: string;
  email: string | null;
  email_verified_at: InstantString | null;
  avatar_url: string | null;
  is_admin: boolean;
  roles: string[];
  plan: 'free' | 'team' | null;
  created_at: InstantString;
  updated_at: InstantString;
};

/** A User inside another resource that loaded it: the row as toArray() writes it. */
export type Related = {
  id: number;
  name: string;
  email: string | null;
  email_verified_at: InstantString | null;
  last_seen_at: InstantString | null;
  created_at: InstantString;
  updated_at: InstantString;
  avatar_url: string | null;
};

/** User declares no relations. */
export type Relations = Record<never, never>;

/** A User with whichever relations were loaded. */
export type Model = Shape & Partial<Relations>;
```

At a call site:

```ts
import type { Loaded, Project } from '@/udo/model-types';

function reviewerName(project: Loaded<Project, 'reviewer'>): string {
  return project.reviewer?.name ?? 'Unassigned';
}
```

## 7. Authoring syntax

The same two documents in each format. Shorthands normalise to the canonical
object form of section 5.1, so all four produce identical JSON.

### 7.1 JSONC

As in section 6.6. JSONC has no shorthands.

### 7.2 PUDO

`Pudo\Resource` gains `protected bool $typeOnly = false;` and
`protected array $resourceFields = [];` (a value is a type string, or an
array in canonical form whose `of` and `fields` entries may themselves be
type strings). `$appends` entries accept `values` and `inResource`.
`Pudo\Field` gains `belongsTo(string|false $name)` and
`inResource(bool $in = true)`. `Pudo\Relation` gains
`models(string ...$models)`. `toDocument()` validates and normalises value
shorthands and throws `LogicException` on a malformed one, as `$appends` does
today.

```php
<?php

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Project extends Resource
{
    protected bool $softDeletes = true;

    protected string|false|array|null $tenant = false;

    protected ?string $routeKey = 'reference';

    protected ?array $reference = ['prefix' => 'prj'];

    protected array $appends = ['display_name' => 'string'];

    protected array $resourceFields = [
        'can_edit' => 'boolean',
        'next_review_on' => ['type' => 'date', 'nullable' => true],
        'watchers' => ['type' => 'list', 'of' => ['type' => 'object', 'fields' => [
            'id' => 'integer',
            'name' => 'string',
            'since_on' => 'date',
        ]]],
    ];

    public function fields(Blueprint $table): void
    {
        $table->string('reference')->format('reference')->unique();
        $table->foreignId('company_id')->required()->references('companies.id')->cascadeOnDelete();
        $table->foreignId('owner_id')->required()->references('users.id');
        $table->foreignId('reviewed_by')->nullable()->references('users.id')->nullOnDelete()
            ->belongsTo('reviewer');
        $table->string('name')->required()->max(200);
        $table->enum('status', ['draft', 'live', 'closed'])->required()->default('draft');
        $table->date('starts_on')->required();
        $table->dateTime('due_at')->nullable();
        $table->decimal('budget', 12, 2)->nullable();
        $table->json('settings')->nullable();
        $table->string('access_token', 64)->hidden();
        $table->text('internal_note')->nullable()->inResource(false);
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('tags', 'Tag')
            ->pivot('project_tag')
            ->pivotColumns(function (Blueprint $t) {
                $t->enum('role', ['lead', 'member'])->default('member');
                $t->date('added_on');
                $t->boolean('pinned')->default(false);
            })
            ->pivotTimestamps();
        $relations->morphMany('notes', 'Note', 'notable');
    }

    public function controller(): Controller
    {
        return Controller::auto()->eagerLoad('company', 'owner', 'reviewer', 'tags');
    }
}
```

```php
<?php

use Pudo\Blueprint;
use Pudo\Resource;

class User extends Resource
{
    protected bool $typeOnly = true;

    protected array $appends = ['avatar_url' => ['type' => 'string', 'nullable' => true]];

    protected array $resourceFields = [
        'is_admin' => 'boolean',
        'roles' => ['type' => 'list', 'of' => 'string'],
        'plan' => ['type' => 'string', 'values' => ['free', 'team'], 'nullable' => true],
    ];

    public function fields(Blueprint $table): void
    {
        $table->string('name');
        $table->string('email')->nullable();
        $table->timestamp('email_verified_at')->nullable();
        $table->string('password')->hidden();
        $table->timestamp('last_seen_at')->nullable()->inResource(false);
    }
}
```

`Note`'s parent: `$relations->morphTo('notable', 'Project', 'notable')->models('Project');`.

### 7.3 GUDO

`gudo.Value` is a new interface satisfied by `gudo.Type`, `gudo.ListOf(v
Value) Value` and `gudo.ObjectOf(func(o *gudo.ValueFields)) Value`
(`o.Field(name, v) *ValueField`, with `.Nullable()` and `.Values(...)`).
`r.ResourceField(name, v Value) *ResourceField` (`.Nullable()`, `.Values(...)`;
`.Values` on a list or object fails at evaluation, like every GUDO misuse).
`r.TypeOnly()`. `(*Field).BelongsTo(name)`, `(*Field).NoBelongsTo()`,
`(*Field).NotInResource()`. `(*Appended).Values(...)`,
`(*Appended).NotInResource()`. `(*Relation).Models(names...)`.

```go
func Project(r *gudo.Resource) {
	r.SoftDeletes().NoTenant().RouteKey("reference").ReferencePrefix("prj")

	t := r.Fields()
	t.String("reference").Format("reference").Unique()
	t.ForeignID("company_id").Required().References("companies.id").CascadeOnDelete()
	t.ForeignID("owner_id").Required().References("users.id")
	t.ForeignID("reviewed_by").Nullable().References("users.id").NullOnDelete().BelongsTo("reviewer")
	t.String("name").Required().Max(200)
	t.Enum("status", "draft", "live", "closed").Required().Default("draft")
	t.Date("starts_on").Required()
	t.DateTime("due_at").Nullable()
	t.Decimal("budget", 12, 2).Nullable()
	t.JSON("settings").Nullable()
	t.String("access_token").Length(64).Hidden()
	t.Text("internal_note").Nullable().NotInResource()

	r.Append("display_name", gudo.TypeString)

	r.ResourceField("can_edit", gudo.TypeBoolean)
	r.ResourceField("next_review_on", gudo.TypeDate).Nullable()
	r.ResourceField("watchers", gudo.ListOf(gudo.ObjectOf(func(o *gudo.ValueFields) {
		o.Field("id", gudo.TypeInteger)
		o.Field("name", gudo.TypeString)
		o.Field("since_on", gudo.TypeDate)
	})))

	rel := r.Relations()
	rel.BelongsToMany("tags", "Tag").Pivot("project_tag").PivotColumns(func(t *gudo.Blueprint) {
		t.Enum("role", "lead", "member").Default("member")
		t.Date("added_on")
		t.Boolean("pinned").Default(false)
	}).PivotTimestamps()
	rel.MorphMany("notes", "Note").MorphName("notable")

	r.Controller(gudo.AutoController().EagerLoad("company", "owner", "reviewer", "tags"))
}

func User(r *gudo.Resource) {
	r.TypeOnly()

	t := r.Fields()
	t.String("name")
	t.String("email").Nullable()
	t.Timestamp("email_verified_at").Nullable()
	t.String("password").Hidden()
	t.Timestamp("last_seen_at").Nullable().NotInResource()

	r.Append("avatar_url", gudo.TypeString).Nullable()

	r.ResourceField("is_admin", gudo.TypeBoolean)
	r.ResourceField("roles", gudo.ListOf(gudo.TypeString))
	r.ResourceField("plan", gudo.TypeString).Values("free", "team").Nullable()
}
```

### 7.4 RUDO

`rudo::Value` with `Value::list(impl Into<Value>)`,
`Value::object(|o| { o.field(name, v); })`,
`Value::enumeration([...])` and `.nullable()`; `Type` is `Into<Value>`.
`Resource::type_only()`, `Resource::resource_field(name, impl Into<Value>)`.
`Field::belongs_to(name)`, `Field::no_belongs_to()`,
`Field::not_in_resource()`. The append builder gains `values` and
`not_in_resource` variants in the style of `append_nullable`.
`Relation::models([...])`.

```rust
pub fn define() -> Resource {
    Resource::new()
        .type_only()
        .fields(|t| {
            t.string("name");
            t.string("email").nullable();
            t.timestamp("email_verified_at").nullable();
            t.string("password").hidden();
            t.timestamp("last_seen_at").nullable().not_in_resource();
        })
        .append_nullable("avatar_url", Type::String)
        .resource_field("is_admin", Type::Boolean)
        .resource_field("roles", Value::list(Type::String))
        .resource_field("plan", Value::enumeration(["free", "team"]).nullable())
}
```

`Project` follows the same pattern; its `watchers` field is
`Value::list(Value::object(|o| { o.field("id", Type::Integer); o.field("name", Type::String); o.field("since_on", Type::Date); }))`.

## 8. Per-backend changes

Every backend: resource fields are written after the appends and before the
timestamps; `inResource: false` fields and appends are skipped in the
resource and kept in the related form; `belongsTo` renames or removes the
implied relation everywhere (model, resource key, eager loads); a type-only
document produces nothing.

### 8.1 `laravel` (PHP)

- **`model-base`**: an implied `belongsTo` takes its method name from
  `belongsTo` and passes the foreign key whenever Laravel would not infer it
  (`$this->belongsTo(\App\Models\User::class, 'reviewed_by')`).
  `belongsTo: false` writes no method. The model's `$appends` keeps every
  append, `inResource` or not. An append typed `date`, `dateTime`,
  `timestamp`, `decimal` or an enum is encoded by type in the related form
  too: the base overrides `mutateAttributeForArray()` for those keys, reads
  the accessor as Eloquent does (a missing one still throws) and sends a day
  as `Y-m-d`, an instant in UTC, a decimal as text at two places and an enum
  as its value, whatever the accessor returned.
- **Resource without resource fields**: as today, minus `inResource: false`
  keys, with relation keys from `belongsTo`. Appends go through the same
  encoders as resource fields (`day()`, `instant()`, `enumValue()`, and
  `decimal()` for a decimal).
- **Resource with resource fields** (and `transformer: "auto"`): a
  base/extension pair, as the model and controller already have:
  - `app/Http/Resources/Generated/{R}ResourceBase.php` (regenerated):
    `abstract class {R}ResourceBase extends JsonResource`, whose `toArray`
    writes the WIRE 5.2 keys and, for each resource field,
    `'can_edit' => $this->fieldCanEdit($request)` passed through the encoder
    its type needs, plus one
    `abstract protected function field{Pascal}(Request $request): {type};`
    per field. The `field` prefix cannot collide with a `JsonResource`
    method.
  - `app/Http/Resources/{R}Resource.php` (scaffold-once):
    `class {R}Resource extends {R}ResourceBase` with a stub per field that
    throws `\LogicException('{R}Resource::field{Pascal}() is not written yet: return the {name} value here.')`.
  - When a UDO first gains resource fields, `{R}Resource.php` still holds the
    regenerated resource. The artifact recognises it by its generated header
    (`Auto-generated from the {R} UDO by udo-gen.` and `DO NOT EDIT`), treats
    it as machine-owned and replaces it with the scaffold, reporting `WRITE`
    with that reason. Any other content is the developer's and is left alone
    (`SKIP-EXISTS`).
  - A field added later: PHP refuses to load the extension until it
    implements the new abstract method, and `udo gen` warns with the missing
    signatures, found by scanning the extension for `function field`.
    A field removed: the extension's surplus method is harmless; `udo gen`
    warns that it is no longer called.
  - Every field removed: while `{R}Resource.php` is the developer's and
    still `extends {R}ResourceBase`, the base keeps being regenerated (with
    no hooks), so the resource keeps sending what the types say and `udo
    check` keeps comparing it; `udo gen` warns about the surplus hooks.
    Deleting both files returns to the single regenerated resource.
  - Return types: `bool`, `int`, `float`, `string` (string types, `uuid`,
    `time`, `decimal`), `\DateTimeInterface` (`date`, `dateTime`,
    `timestamp`), `string|int|\BackedEnum` for an enum, `array` for a list or
    object, `mixed` for `json`; `?` when nullable.
  - Encoding: a `date` goes through the existing `day()` helper (`Y-m-d`), an
    instant through a new `instant()` helper (UTC `toISOString()` format,
    WIRE 6.3), a `\BackedEnum` to its value. Lists and objects are rebuilt
    from their declaration, at any depth: object keys in declared order,
    undeclared keys dropped, a missing declared key a `\LogicException`
    (from an array, an `ArrayAccess` or an object alike), and the same
    encoders applied inside, with every scalar leaf checked against its
    declared type (`integer`, `float`, `boolean`, string types) and a
    mismatch a `\LogicException`. That keeps the body exactly as the types
    say.

### 8.2 `laravel-go`

- **Model**: an implied relation named by `belongsTo` gets that Go field and
  `belongs_to,foreign_key={field}`; `belongsTo: false` declares none.
  `MarshalJSON` (the related form) is unchanged apart from that.
- **Resource**: `inResource: false` fields and appends are skipped in
  `{x}Resource`. With resource fields, the function becomes
  `func {x}Resource(r *web.Request, m *models.{R}, relations bool) ([]byte, error)`
  and the generated handlers answer its error as any other server error (500,
  JSON `message`). Without resource fields its signature is unchanged, so no
  existing hand-written handler breaks.
- **Hooks**: a new scaffold-once file `{pkgDir}/fields.go` with one function
  per resource field,
  `func field{Pascal}(r *web.Request, m *models.{R}) ({type}, error)`,
  whose stub returns `errors.New("udo: {R}.{name} is not written yet")`. The
  generated resource calls each by name, so a field added later is a compile
  error (`undefined: fieldNextReviewOn`) and `udo gen` prints the signatures
  to add, as it does for a missing append method.
- **Types**: `bool`, `int64`, `float64`, `string` (string types, `decimal`,
  `uuid`, `time`, enums of strings), `time.Time` (`date`, instants), `any`
  (`json`), `[]T` for a list, and for an object a generated struct
  `{x}{Pascal}` in `resource_udo.go` whose `MarshalJSON` writes the declared
  keys in order through the `udogen` encoders. Nullable scalars are pointers;
  a nullable list or object is a nil slice or pointer.

### 8.3 `laravel-rust`

- **Model**: as Go for `belongsTo`. **Fix**: a related object (`json!(loaded)`)
  must carry the appends (WIRE 5.3 already says so; today the serde
  `Serialize` writes columns only). The model gains a hand-rolled
  `Serialize` (or a generated `to_related` used wherever a relation is
  written) that appends the accessor values after the columns. The contract
  test of section 11 catches this.
- **Resource**: `inResource: false` keys skipped. With resource fields,
  `resource` becomes
  `pub async fn resource(record: &{R}, request: &Request) -> laravel::Result<Map<String, Value>>`
  (the request type the generated handlers already take), and the handlers
  await it per row.
- **Hooks**: a new scaffold-once `src/http/handlers/{module}_fields.rs` with
  `pub async fn field_{snake}(record: &{R}, request: &Request) -> laravel::Result<{type}>`
  per field, whose stub returns an error from a new runtime helper
  (`wire::not_written("{R}", "{name}")`). `rust-modules` registers the
  module. A field added later is a compile error.
- **Types**: `bool`, `i64`, `f64`, `String`, `Date` and `Timestamp` with the
  runtime's day and instant serialisers, `serde_json::Value` (`json`),
  `Vec<T>`, and for an object a generated `#[derive(Serialize)]` struct
  `{R}{Pascal}` in the resource file, fields in declared order. Nullable is
  `Option<T>`.

### 8.4 Wire contract additions (`docs/WIRE.md`)

- 5.2: resource fields after the appends, before `created_at`;
  `inResource: false` keys absent.
- 5.3: the related form includes `inResource: false` fields and every
  append, never resource fields; nested relation keys inside a related
  object are not part of the contract.
- 11: add the nested-relations line.
- 13: **WIRE-32** resource fields present, in order, encoded by type at any
  depth (days bare, instants WIRE 6.3); **WIRE-33** `inResource: false` keys
  absent from resource bodies and present in related objects; **WIRE-34** a
  related object carries its appends and `deleted_at`, and no resource
  fields; **WIRE-35** a `belongsTo`-named relation loads under its name.

## 9. `udo check`

```
udo check <paths...> [-o <root>] [--frontend-root <dir>] [--target <t>]
                     [--backend <name>] [--no-react-page] [--frontend-only]
```

- Paths are UDO files or directories (top level only, skipping `.snapshots`,
  `config.json` and files no reader claims, as spec 08 describes). Every file
  is parsed first; any failure exits 2 listing them all, before comparing
  anything.
- Each document is planned exactly as `udo gen` would, dry, with a fixed
  clock, and the backend chosen as `gen` chooses it. Then the frontend and
  backend `finalize` artifacts are planned once.
- **What is compared**: every artifact with `check` true. `ArtifactBase`
  gains `check?: boolean`, defaulting to true for `regenerate` and false for
  `scaffold-once`. Custom artifacts opt in: the manifests, `model-types`, the
  routes block and the Go and Rust registries do; create-once migrations and
  the snapshot do not (they are history, not a function of the UDO), except
  the pivot migrations, which appear when either endpoint is generated.
  `--frontend-only` compares the frontend stages alone, for an app that
  checks its backend some other way.
- **Stale** is any compared action that would `WRITE`, `PATCH` or `DELETE`.
  Also stale: a module in the udo directory that no checked UDO describes,
  when a directory was given ("no UDO describes it: delete it"), and a
  `{R}.urpc.ts` client that no full UDO describes (none at all, or a
  type-only one: `udo gen` deletes the client of a type-only document, and
  `urpc.ts` lists only clients whose module is full). Each stale
  path is printed with a unified diff of what is there against what would be
  written.
- **Unresolved** relation targets (section 4.4) are errors, as are the
  combined-file name collisions of section 5.3.
- **Warnings**, printed with `!` and leaving the exit code alone: a pivot
  migration waiting for a table (`SKIP-PIVOT-PENDING`), one `udo gen` will not
  write until the UDO says `migration: true` or `false`
  (`SKIP-PIVOT-UNCONFIRMED`, SPEC 3.3), a declared pivot column no migration
  adds, and a Pivot class no relation calls for any more. A pivot migration
  `udo gen` would write is stale like any other file.
- Exit 0 when everything is fresh, 1 when anything is stale or unresolved,
  2 on bad input (unreadable config, unparsable UDO, unknown backend or
  target). Nothing is ever written.

An app's CI runs `udo check udo/` (plus `--frontend-root` until spec 09 gives
it a config default).

## 10. Golden test plan

1. **`tests/model-types.golden.test.ts`** (new): generate
   `tests/fixtures/model-types/` into three fresh projects, one per backend
   (each with the minimal scaffolding its backend needs: `go.mod`,
   `Cargo.toml`), with the same config and frontend root. Collect every file
   under the frontend root. Assert the three trees are byte-identical, and
   equal to `tests/__golden__/model-types.golden.txt` (`-u` to update, as the
   existing goldens). Run twice per backend, in two different resource
   orders: the output must not change.
2. **Typecheck the golden tree** (TypeScript API, `strict`, the
   `ts-typecheck.test.ts` host): it compiles; a positive fixture
   (`const p = {...} satisfies Project`) compiles; `@ts-expect-error` lines
   prove an instant in a day field, a missing non-optional key, an unknown
   key, a resource field on a `UserRelated` and a wrong enum value all fail;
   `Loaded<Project, 'tags'>` makes `tags` required; under
   `nullable: "optional"` a fixture with absent nullable keys compiles; under
   `dates: "loose"` a plain `string` is accepted.
3. **Existing goldens** (`tests/golden.test.ts`) change once: every module
   gains the read schemas and `InstantString` timestamps, and `wire-types.ts`
   and `model-types.ts` appear. Reviewed and updated deliberately.
4. **Authoring parity** (`tests/authoring`): `Project` and `User` written in
   all four formats normalise to identical documents (GUDO and RUDO cases
   skip when their toolchain is absent, as today), and every shorthand
   normalises to its canonical form.
5. **Unit tests**: schema accepts and rejects each new property (including
   the type-only exclusions and semantic checks); `buildManifest` lists full
   modules only; `model-types` ordering and relative specifiers for a path
   outside the udo directory; `udo check` exit codes 0, 1 and 2, the orphan
   rule, `--frontend-only`, and that it never writes (directory mtimes
   unchanged).

## 11. Live contract test plan

Each backend's live suite (`tests/backends/php`, `go`, `rust`, on PostgreSQL
and MariaDB, under the existing `UDO_LIVE_PHP`, `UDO_LIVE_GO` and
`UDO_LIVE_RUST` switches) gains one contract step over the
`tests/fixtures/model-types` corpus.

**Shared harness** `tests/support/model-contract.ts` (chunk 1):

- `contractZod(doc, form)`: the read schema of a document built by the same
  internal function the generator uses (so type-only documents, whose modules
  carry no Zod, are checked too), `.strict()`, with relation keys composed
  from the targets' related schemas (and the pivot object). Used for `Model`
  bodies (relations optional) and `Related` bodies.
- `checkBodies(bodies, frontendDir)`: for each captured body
  `{ label, resource, form, json }`:
  1. Zod: parse with `contractZod`; any issue fails with the label and path.
  2. TypeScript: write `contract.check.ts` beside the generated `udo/`
     directory with one `export const b{n} = <json> satisfies {Type};` per
     body (`Project`, `UserRelated`, ...; `satisfies` keeps literals literal,
     so template literal types and excess keys are checked), typecheck it
     with the strict host, and require zero diagnostics.
  3. Negative controls: for one body of each form, three corrupted copies (an
     instant written into a day field, a required key deleted, an unknown key
     added) must each fail both checks. This proves the check can fail.
  4. Presence: every relation the scenario loads must be present in the body
     that loaded it, so a relation cannot pass by being absent.

**Scenario** (identical on every backend): two users (the type-only `User`;
each harness supplies the hand-written model and table, as a real app
would), a company, a project with two tags (each pivot row with a `role`,
an `added_on` day, a `pinned` flag and timestamps), a null reviewer, a null
`due_at`, a `settings` value holding an empty object at depth, a budget, a
start day and an `internal_note`. The harness writes the resource-field
hooks (`can_edit` true for the owner, two `watchers` with `since_on` days,
`next_review_on` one day or null) over the scaffold before building.

**Bodies captured**:

| Body | Form | Proves |
| --- | --- | --- |
| `GET /api/projects/{reference}` | `Project` with `company`, `owner`, `reviewer` (`null`), `tags` with pivots | resource fields, `inResource` absent, relation keys and related forms, `UserRelated` without resource fields, pivot columns typed (a bare day, a real boolean on MariaDB, an enum, the timestamps) |
| `GET /api/projects` page 1, each row | `Project` | the same per index row |
| `POST /api/projects` | `Project` (no relations) | store body, issued reference |
| `GET /api/companies/{code}` | `Company` with `projects` | `ProjectRelated`: `internal_note`, `deleted_at` and `display_name` present, no resource fields |
| the harness's own user endpoint | `User` | a type-only description against a hand-written resource |

URLs address rows by their route keys (`reference`, `code`), never an id.
Morph relations stay out of the live scenario (Go and Rust do not generate
them); the golden typecheck covers their types.

Per backend: PHP extends `verify.php` with a `contract` mode that seeds
through Capsule, runs the generated resources (base and extension) with a
request, and prints the bodies as JSON lines; Go and Rust capture the bodies
over HTTP from the built harness apps. Each suite then calls `checkBodies`.

## 12. Docs plan

- `docs/SPEC.md`: 3.1 (`typeOnly`, `resourceFields`), 3.2 (`belongsTo`,
  `inResource`), 3.3 (`models`, implied relation naming), new 3.8 "Type-only
  descriptions" and 3.9 "Resource fields", 5 (the `frontend` config object:
  `modelTypes`, `dates`), 6.3 (the module's new types and schemas,
  `wire-types.ts`, `model-types.ts`, the manifest rule), 6.6 (`appliesTo`,
  `check`), 9 (`udo check`).
- `docs/WIRE.md`: section 8.4 of this spec.
- `docs/authoring/gudo.md`, `docs/authoring/rudo.md`: the new builders.
- `docs/backends/laravel-go.md`, `docs/backends/laravel-rust.md`: resource
  field hooks, the changed resource signature, the related-form appends fix.
- `README.md`: "Frontend model types" (relations, `Loaded`, the two forms),
  "Declaring what the API adds" (appends versus resource fields versus
  `inResource`), "Models udo-gen does not own" (type-only descriptions).
- New `docs/migrating-from-laravel-typegen.md`: what maps to what (`{R}` is
  `Model`; relations camelCase at the top level; nullable keys present;
  booleans, enums, decimals and json typed for real; patch scripts become
  `appends` and `resourceFields`); describing framework-owned models as
  type-only; pointing `frontend.modelTypes.path` at the old file; the two
  compatibility modes and how to leave them; replacing the typegen's check
  with `udo check`; deleting the typegen scripts and dependency.
- `docs/API.md`: regenerated (`pnpm docs:api`).
- `docs/specs/README.md`: this spec in the status table; spec 10 marked as
  absorbed.

## 13. Work breakdown

Five chunks. Chunk 1 first; chunks 2, 3 and 4 then run in parallel, each in
its own worktree; chunk 5 last.

### Chunk 1: schema, authoring, TypeScript generator, check, golden

Everything backend-independent. Internally ordered 1a then 1b, and can be
split across two agents in that order.

- 1a, schema and authoring: `src/types.ts`, `schema/udo-v1.schema.json`,
  `schema/udo-config.schema.json`, `src/config.ts` (`FrontendConfig`),
  `src/authoring/result.ts` (semantic checks), `src/authoring/pudo.ts`,
  `jsonc.ts`, `gudo.ts`, `rudo.ts` (if they post-process),
  `php/src/Resource.php`, `php/src/Field.php`, `php/src/Relation.php`,
  `go/resource.go`, `go/field.go`, `go/relations.go` (and a new
  `go/value.go`), `rust/src/resource.rs`, `rust/src/field.rs`,
  `rust/src/relations.rs` (and a new `rust/src/value.rs`),
  `src/utils/naming.ts` (`deriveBelongsTo` honours `belongsTo`),
  `src/utils/doc.ts` (relation list helper shared by every generator),
  fixtures `tests/fixtures/model-types/*` in four formats, authoring tests.
- 1b, generator: `src/generate/ts-module.ts`, `templates/ts-module.eta`, new
  `templates/ts-types-only.eta`, new `templates/wire-types.eta`,
  `src/generate/manifest.ts` (module rule, type-only exclusion, the
  `model-types` builder), `src/generate/adapters/typescript.ts` (new
  artifacts, `appliesTo`), `src/generate/adapter.ts` (`appliesTo`,
  `check`), `src/generate/index.ts` (skip backend stages for type-only;
  check planning), `src/cli.ts` (`udo check`; `udo migrate` refuses
  type-only), `tests/support/model-contract.ts`,
  `tests/model-types.golden.test.ts`, `tests/__golden__/*`,
  `tests/ts-typecheck.test.ts`, docs: SPEC, README, migration guide, API.md,
  specs README.
- Done when: the golden test passes under all three backends with
  byte-identical frontend trees; the typecheck test passes; the existing
  suite passes with deliberately updated goldens. The backend artifacts are
  untouched apart from honouring `belongsTo` naming in the shared helper and
  skipping type-only documents.

### Chunk 2: PHP resource and live contract (after chunk 1)

- `src/generate/resource-transformer.ts`, `templates/resource-transformer.eta`,
  new `templates/resource-base.eta` and `templates/resource-extension.eta`,
  `src/generate/model-base.ts` (`belongsTo`), `src/generate/adapters/laravel.ts`
  (the resource pair and the takeover rule, warnings), `docs/WIRE.md`,
  `tests/backends/php/verify.php`, `tests/backends/php/live.test.ts`, unit
  tests for the templates, the laravel goldens.

### Chunk 3: Go resource and live contract (after chunk 1)

- `src/generate/go/resource.ts`, `src/generate/go/render.ts`,
  `src/generate/go/types.ts`, `src/generate/adapters/laravel-go.ts`
  (`go-fields` scaffold artifact, warnings), `templates/go/*` as needed,
  `docs/backends/laravel-go.md`, `tests/backends/go/harness/*` (the
  hand-written `User` model and table, the hooks), `tests/backends/go/live.test.ts`.

### Chunk 4: Rust resource, related-form appends and live contract (after chunk 1)

- `src/generate/rust/describe.ts`, `src/generate/rust/render.ts`,
  `templates/rust/*`, `templates/rust/runtime.rs` (`not_written`),
  `src/generate/adapters/laravel-rust.ts` (`rust-fields` scaffold artifact,
  module registration), `docs/backends/laravel-rust.md`,
  `tests/backends/rust/fixtures/*`, `tests/backends/rust/live.ts`,
  `tests/backends/rust/live.test.ts`.

Chunks 2 to 4 touch disjoint files except `docs/WIRE.md` (chunk 2 owns it;
3 and 4 only tick their checklist lines) and the generated goldens of their
own backend.

### Chunk 5: acceptance in a consuming app (after 2, 3 and 4)

Run against a private application that uses the typegen today, in its own
worktree, with a checklist kept outside this repository. In outline: install
the new build; describe every model udo-gen does not generate as type-only;
declare the relations, appends, resource fields and `inResource` omissions
its patch scripts and model methods supply; point
`frontend.modelTypes.path` at the old file; regenerate; compare the old and
new files type by type and explain every difference as a fix or a truth the
old file hid; resolve the type errors or enable a compatibility mode
deliberately; swap the typegen check for `udo check` in the app's checks and
CI; delete the typegen scripts and dependency. Findings that need generator
changes come back here as issues.

## 14. Rulings needed, with recommended defaults

| Id | Question | Recommended default |
| --- | --- | --- |
| R-MT.1 | Default form of a nullable value in the combined file | Truthful `T \| null`; `nullable: "optional"` as an opt-in compatibility mode |
| R-MT.2 | Write `model-types.ts` by default | Yes, at `udo/model-types.ts`; `frontend.modelTypes: false` turns it off |
| R-MT.3 | Should a type-only description generate a resource on any backend | No, types only everywhere (section 3, D7) |
| R-MT.4 | PHP layout for resource fields | Base/extension only when a UDO declares resource fields; the plain regenerated resource otherwise |
| R-MT.5 | Fold spec 10 (`InstantString` timestamps) into this work | Yes, with `frontend.dates: "loose"` as the escape |
| R-MT.6 | `udo check` as a new command rather than `udo gen --check` | Yes, until spec 08 makes `udo gen <dir>` possible, then alias |
