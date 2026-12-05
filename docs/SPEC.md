# udo-gen v1 specification

This is the locked v1 design of the UDO format and the generators that consume
it. It is derived from the source of truth in this repository:

- `schema/udo-v1.schema.json` - the UDO document schema (validation authority)
- `schema/udo-config.schema.json` - the per-project config schema
- `src/types.ts` - the TypeScript mirror of the UDO schema
- `src/generate/*` and `templates/*` - the generators and their templates
- `php/src/*` - the PUDO authoring runtime
- `src/authoring/*` - one parser per authoring format
- `docs/WIRE.md` - the HTTP contract every backend answers

Where this document and the code disagree, the code wins and this document is
the bug.

## 1. Principles

1. **Facts, not code.** A UDO states what a resource *is*: its fields, their
   types and constraints, its relationships and some UI hints. Anything that
   needs an `if`, a loop or a function call belongs in a hand-written extension
   class, never in the UDO.
2. **Generate, then own.** Every artifact is either machine-owned (rewritten on
   every run) or developer-owned (written once, then never touched). The two
   never share a file; developer code extends or wraps machine code.
3. **Platform-neutral source of truth.** The UDO names no framework. All
   framework knowledge lives in the generators ("adapters"). v1 ships a Laravel
   backend adapter set, its Laravel Go and Laravel Rust siblings
   (`laravel-go`, `laravel-rust`), and two frontend adapter sets (`react`,
   `autoform`).
4. **No raw human strings.** Labels, help and placeholders are translation
   keys. The default key convention is `{table}.fields.{field}`.

## 2. Authoring formats

A UDO document can be written in any of these formats. All produce the same
in-memory document, which is then validated against `udo-v1.schema.json`.

| Format | File name | Status | How it is read |
| --- | --- | --- | --- |
| JSONC | `{Resource}.udo.json` | shipped | parsed with comments and trailing commas allowed (`src/authoring/jsonc.ts`) |
| PUDO | `{Resource}.pudo.php` | shipped | evaluated by `php/eval-pudo.php` (PHP 8.1+ CLI on `PATH`), whose `Pudo\Resource::toDocument()` serialises to the same UDO v1 document (`src/authoring/pudo.ts`) |
| GUDO | `{Resource}.gudo.go` | shipped | the Go runtime in `go/` (`src/authoring/gudo.ts`); see [`docs/authoring/gudo.md`](authoring/gudo.md) |
| RUDO | `{Resource}.rudo.rs` | shipped | the Rust runtime in `rust/` (`src/authoring/rudo.ts`); see [`docs/authoring/rudo.md`](authoring/rudo.md) |

`parseUdoFile` routes by extension (`.php`, `.go`, `.rs`, anything else is
JSONC). Each authoring module turns its file into a plain object and passes
it to the shared `validateDocument`, so the schema stage is identical for
every format. `UDO_FILE_SUFFIXES` and `isUdoFile()` in `src/parse.ts` list the
suffixes for code that discovers UDO files.

A PUDO is a class extending `Pudo\Resource` with a `fields(Blueprint $table)`
method and optional `relationships()`, `views()` and `controller()` methods,
plus public properties for the document-level facts. The PUDO runtime is kept
in lock-step with the JSON schema by `tests/pudo.test.ts`, which derives its
expectations from the schema itself.

Parsing happens in stages (`read`, then the format's own stage, `jsonc`,
`php`, `go` or `rust`, then `schema`), and a failure reports the stage and a
path-qualified message for each error. GUDO and RUDO need a Go or Cargo
toolchain on `PATH`; without one they fail at the `go` or `rust` stage with a
message saying so, as PUDO does without `php`.

## 3. The UDO document

### 3.1 Document properties

| Property | Type | Default | Meaning |
| --- | --- | --- | --- |
| `$schema` | string | - | Schema reference, for editor support only |
| `udoVersion` | `1` | required | Schema version; generators branch on it |
| `resource` | `^[A-Z][A-Za-z0-9]*$` | required | PascalCase name; drives class, file and translation names. `Index`, `Urpc`, `WireTypes` and `ModelTypes` are reserved (they would share a file with a manifest) |
| `typeOnly` | boolean | `false` | A type-only description: frontend types and nothing else (section 3.8) |
| `table` | `^[a-z][a-z0-9_]*$` | snake_case plural of `resource` | Database table |
| `fields` | map of name to field | required | Columns, keyed by snake_case name (section 3.2) |
| `timestamps` | boolean | `true` | Adds `created_at` and `updated_at` |
| `softDeletes` | boolean | `false` | Adds `deleted_at` and the `SoftDeletes` trait |
| `indexes` | array | `[]` | Composite indexes: `{ columns (2 or more), unique?, name? }` |
| `exclusive` | array | `[]` | Groups of nullable columns of which at most one holds a value: `{ columns (2 or more), required? }` (section 3.10) |
| `relationships` | map | `{}` | Non-belongsTo relationships (section 3.3) |
| `appends` | map of name to `{ type, nullable?, values?, inResource? }` | `{}` | Computed accessors serialised through Laravel `$appends`; bodies live in the model extension. `values` makes one an enum; `inResource: false` keeps it out of the resource body (it stays in the related form) |
| `resourceFields` | map of name to a value type | `{}` | Values the API resource adds that are neither columns nor accessors (section 3.9) |
| `controller` | `"auto"`, `"custom"` or object | `"auto"` | Controller generation (section 3.4) |
| `transformer` | `"auto"`, `"custom"` | `"auto"` | `custom` skips the API Resource |
| `request` | `"auto"`, `"custom"` | `"auto"` | `custom` skips the FormRequest |
| `factory` | `"auto"`, `false` | `"auto"` | `false` skips the factory |
| `writes` | `"open"`, `"readonly"`, `"custom"` | `"open"` | Which write endpoints exist (section 3.5) |
| `tenant` | string, `false` or `{ key?, parentValidation? }` | inherit project config | Tenant scoping (section 5.2) |
| `routeKey` | field name | - (rows addressed by id) | The field member URLs address a row by (section 3.7). Recommended for every new resource |
| `reference` | `{ prefix }` | - | Fixed prefix of issued references on a resource that is not tenant-scoped (section 3.7) |
| `nav` | `{ section?, icon?, order? }` | - | Optional sidebar entry hint |
| `views` | `{ form?, table?, card? }` | - | UI structure hints (section 3.6) |

### 3.2 Fields

Field types (`PrimitiveType`):

```
string  text  longText  mediumText
integer  bigInteger  tinyInteger  smallInteger
unsignedInteger  unsignedTinyInteger  unsignedSmallInteger  unsignedBigInteger
decimal  float  double
boolean
date  dateTime  timestamp  time
json  uuid  foreignId  binary
```

Field properties:

| Property | Meaning |
| --- | --- |
| `type` | Required. One of the types above |
| `format` | Semantic flavour: `email`, `url`, `slug`, `uuid`, `ipAddress`, `password`, `phone`, `currency`, `percent`, `richText`, `markdown`, `color`. Drives validation and widget defaults |
| `required` | Required on create; `sometimes` on update. Default `false` |
| `nullable` | Column and payload accept null |
| `unique` | Single-column unique index, plus a backend `Rule::unique(table, column)->ignore($this->route(param))` so an update may re-send its own value. A `unique:{table},{column}` string in `validation.backend` naming the resource's own table and column is upgraded to the same rule |
| `index` | Single-column non-unique index (skipped for a constrained `foreignId`, which is already indexed) |
| `default` | Column default; string, number, boolean or null |
| `max`, `min` | Length bounds for strings, value bounds for numbers |
| `length` | Exact length: `string(N)` column, `size:N` rule |
| `precision`, `scale` | For `decimal`; default 8 and 2 |
| `values` | Enum values (all strings or all numbers) |
| `references` | For `foreignId`: `table.column`. Emits a constrained FK and implies a `belongsTo` |
| `onDelete` | `cascade`, `restrict`, `set null`, `no action` |
| `displayField` | For `foreignId`: the related field shown in pickers |
| `label` | Translation key override |
| `hidden` | Excluded from serialisation (`$hidden`) and from the read `Shape`, still writable |
| `cast` | Overrides the inferred Eloquent cast, for example `hashed` or `encrypted` |
| `belongsTo` | For `foreignId`: the name of the implied `belongsTo` relation (`reviewed_by` with `"belongsTo": "reviewer"`), or `false` for none (section 3.3) |
| `inResource` | `false` leaves the column out of the API resource body and the read `Shape`; it stays in the related form (a loaded relation) and, unlike `hidden`, is not in `$hidden` |
| `renamedFrom` | The field's previous name; read only by `udo migrate` (section 8) |
| `validation` | Escape hatches: `backend` and `frontend` extra rules, and `skip.backend` / `skip.frontend` to drop a derived rule |
| `ui` | `widget`, `help`, `placeholder`, `format` hints |

### 3.3 Relationships

`belongsTo` is never declared: it is inferred from every `foreignId` field
whose name ends in `_id`. The method name is the camelCase field name without
`_id` (`storage_connection_id` becomes `storageConnection`), and the related
model comes from the singular of the `references` table, or from the field
name when `references` is absent. Declared relationship names are camelCased
the same way.

A field's `belongsTo` facet names the implied relation when the key does not
give it (`"created_by": { "type": "foreignId", "references": "users.id",
"belongsTo": "creator" }`, which a key not ending in `_id` needs to imply a
relation at all), or drops it (`"belongsTo": false`). It renames the
relation, never the target, which still comes from `references`. Every
generator reads the one relation list (`modelRelations` in
`src/utils/doc.ts`): implied relations in field order, then declared ones in
declaration order. A relation key may not repeat a field, append, resource
field or `id`/timestamp key.

A `morphTo` may list every model that can be its parent in `models`
(`"models": ["Article", "Video"]`), which types it on the frontend as
`ArticleRelated | VideoRelated | null`; without `models` it is `unknown`.

Declared relationships (`relationships.{name}`):

| `type` | Uses | Emits |
| --- | --- | --- |
| `hasOne` | `model`, `foreignKey?` | `hasOne(Model::class, 'foreignKey')` |
| `hasMany` | `model`, `foreignKey?` | `hasMany(Model::class, 'foreignKey')` |
| `belongsToMany` | `model`, `pivot?` | `belongsToMany(Model::class, 'pivot')`, plus `->using(...)->withPivot(...)->withTimestamps()` for pivot columns |
| `morphTo` | `morphName?` | `morphTo()` |
| `morphMany` | `model`, `morphName?` | `morphMany(Model::class, 'morphName')` |

`localKey` is accepted by the schema and reserved; v1 does not emit it.

`pivot` is the join table's name, or an object that also declares what each
join row carries beyond its two keys (`docs/specs/01-pivot-tables.md`):

```jsonc
"tags": {
  "type": "belongsToMany",
  "model": "Tag",
  "pivot": {
    "table": "project_tag",                    // default: both models, snake_case, alphabetical
    "columns": {                               // field definitions, any type but foreignId
      "role": { "type": "string", "values": ["lead", "member"], "default": "member" },
      "added_on": { "type": "date" }
    },
    "timestamps": true,                        // created_at and updated_at; default false
    "migration": false                         // the table is created elsewhere; default true
  }
}
```

`"pivot": "project_tag"` is exactly `{ "table": "project_tag" }`. The keys
are each model's snake_case name with `_id` (`project_id`, `tag_id`), unless
`foreignPivotKey` (the owner's) and `relatedPivotKey` name others. The
relation loads the declared columns and timestamps, each typed and encoded
as a field of its type (section 5, WIRE 6), on the `pivot` object of every
related row. A column may not be named after a key, `id`, `created_at`,
`updated_at`, `deleted_at` or `pivot`, and may not carry `hidden`,
`inResource`, `belongsTo`, `references`, `onDelete`, `format` or `cast`
(only the Laravel backend could apply a cast, so an encrypted pivot column
would differ between backends); `renamedFrom` is read by `udo migrate`, as
on a field. A model related to
itself names both keys, and they must differ
(`"foreignPivotKey": "follower_id", "relatedPivotKey": "followed_id"`). PUDO:
`->pivot('project_tag')->pivotColumns(fn (Blueprint $t) =>
...)->pivotTimestamps()`, `->pivotOwnedElsewhere()` (`migration: false`),
`->pivotMigration()` (`migration: true`); GUDO:
`.PivotColumns(func(t *gudo.Blueprint) {...}).PivotTimestamps()`,
`.PivotOwnedElsewhere()`, `.PivotMigration()`; RUDO:
`.pivot_columns(|t| {...}).pivot_timestamps()`, `.pivot_owned_elsewhere()`,
`.pivot_migration()`. The keys and write paths: PUDO `->pivotKeys('follower_id',
'followed_id')` and `->syncVia('payload', 'endpoint')`, GUDO
`.PivotKeys(...)` and `.SyncVia("payload", "endpoint")`, RUDO `.pivot_keys(...)` and
`.sync_via(["payload", "endpoint"])`.

**Writing the relation.** `"sync"` lists the write paths a relation opts
into, none by default (writing a relation is an authorisation decision):
`"payload"` adds the relation to the store and update bodies (`author_ids`,
a list of ids, or, when the pivot declares columns, `labels`, a list of
`{"id": 3, ...pivot columns}`), synced in the row's transaction; it needs
`writes: "open"`. `"endpoint"` adds sync (`PUT`), attach (`POST`) and detach
(`DELETE`) on `{member}/{relation}`, each answering the relation, and a
`sync`, `attach` and `detach` method per relation on the resource's URPC
client; it needs the generated controller, and it is offered whatever
`writes` says: `writes: "readonly"` or `"custom"` withholds the row's own
store, update and destroy, but a relation that says `"endpoint"` has opted
into its own writes. A related id must name a row the caller may see: in
the current tenant and not soft-deleted when the resource is tenant-scoped
with parent validation on, or when it is outside tenancy and the related
model is tenant-scoped, and, whenever the related resource declares
`controller.ownedBy`, a row the caller owns (the related model carries its
owner column, so this holds whichever UDO is generated first; `udo gen`
refuses while that model's generated code predates the marker). Through
such a relation each caller sees and touches only their own rows: the
answers and the show and index eager loads carry only theirs (a guest's
none), and a sync replaces only their links, keeping another user's. The
eager loads are filtered so for every `belongsToMany` to an owned model,
including one declared without `sync` on the side that only reads it. From
a resource outside tenancy, a tenant-scoped related model is held to the
same rule by tenant: the answers and eager loads carry the current tenant's
rows, and a sync replaces only the links to them, keeping the links another
tenant made. Every backend gives the same answers (docs/WIRE.md section 5.4,
WIRE-43 to WIRE-57); the frontend types the payload keys in the write schemas. A json
or binary pivot column is refused on a written relation, and so are
`unique` and a `validation.backend` rule that reads a table (`unique:...`,
`exists:...`) on its columns: those would check the owner's table rather
than the pivot.

**The pivot migration.** Every backend writes the pivot table's create
migration once (the `pivot-migration`, `go-pivot-migration` and
`rust-pivot-migration` artifacts): the two keys as foreign ids that cascade
on delete, the declared columns, the timestamps when declared, and a unique
index on the pair named `{table}_{own}_{related}_unique` (cut with a hash to
63 characters when longer, as is any long foreign key name, for MySQL's and
MariaDB's 64-character limit). It has no `id` column. It is written by the
first `udo gen` run that finds a create migration for both tables (its own
UDO's included), stamped one second after the later of the two, so it runs
after both whatever order the UDOs were generated in; until then the plan
reports `SKIP-PIVOT-PENDING`. A table "has a create migration" when a file
is named `_create_{table}_table` or creates it as below; the related table
is the one the related model's UDO names (its `table`), the default only for
a model no UDO describes. Each run considers its own UDO's relations and
those of every UDO snapshot, so generating the second table writes the pivot
even when only the first declares the relation; when both declare it, the
side that declares columns decides what the table holds, and two sides that
both declare columns and differ get a warning.

A second `create table` for a pivot an app already has stops its next
deploy, so every migration the backend loads is read: `database/migrations`
and its subfolders, and for Laravel every directory a service provider or
`bootstrap/app.php` passes to `loadMigrationsFrom` (`database_path(...)`,
`base_path(...)`, `__DIR__ . '...'`). Nothing is written, reported
`SKIP-MIGRATION-PRESENT`, when a UDO owns the table as a resource, with
`migration: false`, or when a migration makes the table: a file named
`_create_{table}_table`, any `create(` call whose first argument (after Go's
`ctx`) is the quoted table whatever its receiver or spacing
(`Schema::connection('x')->create( 'project_tag'`, `schema.Create(ctx,
"project_tag"`, `.create("project_tag"`), a `rename(..., 'project_tag')`, or
raw SQL (`CREATE TABLE project_tag`, `RENAME ... TO project_tag`). When the
table is found and lacks a column the UDO declares, the plan warns: add it
with a migration of your own.

Two more cases are reported `SKIP-PIVOT-UNCONFIRMED`, with a warning, and
written only once the UDO says `"migration": true`:

- a migration mentions the quoted table without visibly creating it (a name
  held in a variable or constant, `Schema::create(self::TABLE, ...)`);
- the pivot would be dated before the newest migration the app already has,
  which happens only when both tables were made before the app moved on (an
  app that predates udo-gen's pivot migrations, or a relation added between
  two old tables). A fresh project never sees this: its pivot is written in
  the same run as its later table, or by the run that adds the relation
  before anything newer exists.

Either way the answer is one word in the UDO: `"migration": false` when the
table already exists (or is made by a package), `"migration": true` when it
does not, which writes it with the usual stamp. `--force` re-emits
udo-gen's own pivot migration in place and never a hand-written one. Change
a pivot table that has run with `udo migrate` (section 8), like any table.

### 3.4 Controller

- `"auto"`: a stock RESTful controller base plus a scaffold-once extension.
- `"custom"`: no controller files and no route line; the project writes both.
- `{ mode: "auto", ... }`: `auto` plus knobs:
  - `eagerLoad` - relations passed to `with()` on index. A dotted (nested)
    entry (`members.badges`) loads on `laravel` only: `laravel-go` leaves it
    out with a warning and `laravel-rust` refuses it, each saying it is not
    supported there yet; `udo validate` warns when the project's backend (or
    `--backend`) is one of them. On those backends load the first segment
    and read the rest from the related resource's own API.
  - `defaultSort` - column, `-` prefix for descending.
  - `pageSize` - 1 to 200, default 25. The cap stays: a page of more than
    200 rows almost always means the whole set is wanted, which `paginate:
    false` says honestly.
  - `paginate` - `false` makes index answer the whole collection,
    `{"data": [...]}` with no `links` or `meta` (WIRE section 7.4), on every
    backend. It cannot be combined with `pageSize` (validation says so), and
    has no ceiling: use it for collections bounded by the product (a team's
    boards, its labels), never ones that grow with time (messages, audit
    rows). The TS module exports `paginated` (`true` or `false`) and, when
    false, `collectionSchema`; the URPC client then has no `listPage`, and its
    `listAll` is the one `list` request. PUDO `Controller::auto()->unpaginated()`,
    GUDO `.Unpaginated()`, RUDO `.unpaginated()`.
  - `search` - text columns (`string`, `text`, `mediumText`, `longText`) that
    index searches with `?q=`: a row matches when any of them contains the
    term, ignoring case, inside the usual tenant, ownership and soft-delete
    scopes, sorted and paged as ever, with the term carried into the page
    links (WIRE section 10.1). The TS module exports `searchColumns` and a
    `ListParams` type, which the URPC client's list calls take. Validation
    refuses a column that is not a text field, is named twice, or is one the
    API never sends (`hidden`, `inResource: false`, cast `hashed` or
    `encrypted*`): a substring search lets a reader recover such a value one
    character at a time. Columns are quoted, so `key` or `group` are fine.
    Search also works on SQLite, the default database of a Laravel app's own
    tests, though only ASCII letters fold case there.
  - `ownedBy` - a FK column tied to `auth()->id()`: index is scoped to the
    owner, store forces the column, show/update/destroy 404 for non-owners, and
    the column is excluded from the FormRequest and the TS write payloads.
  - `scopes` - named scopes (camelCase, each once) the index always applies,
    and only the index: show, update and destroy still find a row a scope
    hides. Each scope's body is written by hand on the model extension: a
    local scope `scopePublished` on `laravel`, a `PublishedScope` method on
    `laravel-go`, a `published_scope` function in an `impl` block on
    `laravel-rust`. A scope's conditions are grouped and ANDed, so an OR in
    its body cannot widen the tenant, soft-delete and ownership filters. A
    new extension is scaffolded with a stub per scope that keeps every row,
    and a scope with no body as the index calls it (unwritten, misspelt, of
    another Go signature, or a PHP scope needing arguments) keeps every row
    too and is logged once at run time, and `udo check` lists it, so naming
    one never breaks a running app nor fails silently. A name Laravel's
    builder also has (`latest`, `with`, `withTrashed`, ...) is accepted, as
    the index calls the scope through `scopes()` (WIRE section 10.2,
    docs/specs/11-index-scopes.md). PUDO
    `->scopes('published')`, GUDO `.Scopes("published")`, RUDO
    `.scopes(["published"])`.

PUDO has a one-line form of the two plain values: `protected string
$controller = 'custom';` (or `'auto'`) instead of a `controller()` method. A
`controller()` method in the class wins over the property.

In practice a real product ends up with a share of `controller: "custom"`
resources: anything nested under a parent (`POST /channels/{id}/messages`),
multipart uploads, find-or-create endpoints and toggles. That is the expected
outcome, not a failure: the UDO still generates the model base, migration,
factory, TS module and URPC client, and the controller and routes are yours.

### 3.5 Write policy

| `writes` | Routes registered | Write payloads |
| --- | --- | --- |
| `open` | full `apiResource` | `createSchema`, `updateSchema`, `Create`, `Update` |
| `readonly` | `->only(['index', 'show'])` | none; URPC client exposes reads only |
| `custom` | `->only(['index', 'show'])`; the extension controller registers its own writes | none from the generated stack |

A relation with `pivot.sync: ["endpoint"]` keeps its sync, attach and
detach routes under every policy (section 3.3): they write the relation,
never the row.

`writes` and `controller` are two knobs on purpose: `controller` decides
whether anything is routed or generated server side, and `writes` shapes the
TS and URPC surface (and trims the generated base). Every backend reads them
alike:

| | `controller: "auto"` (default) | `controller: "custom"` |
| --- | --- | --- |
| `writes: "open"` (default) | full CRUD routes, CRUD base and extension, TS write schemas | nothing routed or generated server side; TS write schemas still emitted |
| `writes: "readonly"` | index and show routed, read-only base; no TS write schemas | nothing routed; no TS write schemas |
| `writes: "custom"` | index and show routed, read-only base, the extension routes its own writes; no TS write schemas | nothing routed; no TS write schemas |

"Route nothing and advertise no writes" is the pair `controller: "custom"`
with `writes: "custom"`. A custom controller with `writes: "open"` keeps the
generated `Create` and `Update` types, which it can accept as its payloads.
`udo validate` prints a note for the two pairs whose effect the UDO does not
show: `writes: "custom"` under the generated controller (index and show are
still routed), and `writes: "readonly"` under a custom one (it only trims the
TS write schemas).

### 3.6 Views

- `form`: `fields` (order; omitted fields are excluded) and `layout`
  (`single-column` or `two-column`).
- `table`: `columns` (a field name, a dotted path, or
  `{ field, label?, sortable?, align?, badge?, format? }`), `search`,
  `defaultSort`, `pageSize` (1 to 200).
- `card`: `title`, `subtitle`, `body`.

### 3.7 Route keys and issued references

Never put a database id in a URL. An auto-increment id leaks volume across
tenants (`/cases/412` tells a new customer how busy the platform is), can be
counted through, and means nothing to a person. Address a record by a public
reference instead: lowercase, readable, unique across tenants, and never
changing once issued. Declare `routeKey` on every new resource.

`routeKey` names the field member URLs carry:
`/api/{table-kebab}/{value}` instead of `/api/{table-kebab}/{id}`. It must
name a declared field that is `unique`, of a string type (`string`, `text`,
`mediumText`, `longText`), not `nullable` and not `hidden`; the parser rejects
anything else. Every backend route-binds by it (Laravel `getRouteKeyName()`,
Laravel Go `RouteKeyName()` and a lookup on the column, Laravel Rust
`#[model(route_key = ...)]` and a lookup on the column), so a numeric id in
the URL answers 404. The ownership, tenant and soft-delete 404 rules are
unchanged. Numeric ids stay internal: they remain the primary key, foreign
keys and the `id` of every resource body. The key is immutable after create:
it is excluded from the update rules and payload on every backend and from
the TS `Update` type, so a sent value is dropped unread. Never use a slug made
from a title as the key: titles carry personal data.

With `format: "reference"` on the routeKey field the server issues it on
store, and a client never sends it: it is excluded from the create rules,
`$fillable`, the factory and the TS `Create` type, and is read-only in the
`Shape`. An issued reference is `{scope}-{year}-{number}`, lowercase, the
number padded to four digits and growing past 9999 (`scc-2026-0042`,
`scc-2027-10000`). People read it uppercased (`SCC-2026-0042`); the TS module
exports `displayReference()` for that.

- The scope of a tenant-scoped resource is its tenant, and the reference
  starts with the tenant's code: the project config's `tenant.codeColumn`
  (default `code`) of the tenant's row, lowercased. Issuing locks that row
  (`FOR NO KEY UPDATE` on PostgreSQL, `FOR UPDATE` on MySQL and MariaDB)
  inside the insert's transaction, which serialises issuing per tenant and
  reads the code in the same statement. Tenant codes must be unique across
  tenants and must never change or be reused: references share one unique
  index across tenants, so two tenants with one code would collide on it.
- A resource that is not tenant-scoped declares a fixed prefix,
  `"reference": { "prefix": "inv" }` (lowercase letters and digits), and its
  scope is the whole table, locked as a table: `LOCK TABLE ... IN SHARE ROW
  EXCLUSIVE MODE` on PostgreSQL, a locking read of every row (`SELECT ...
  FOR UPDATE`) on MySQL and MariaDB. A tenant-scoped resource must not
  declare a prefix.
- The number is one more than the highest number among the scope's
  references, soft-deleted rows included, read after the lock from the
  latest committed rows (WIRE section 8.6 for isolation levels). It never
  resets with the year. The year is the UTC year of issue, stamped once.
- The insert and the issue share one transaction, retried on a deadlock or a
  lock timeout (5 attempts), so the lock lasts until the numbered row commits.
- A `max` on the field, if set, must be at least 40 (a code or prefix of up
  to 28 characters, `-YYYY-` and a number of up to 6 digits), or 12 more than
  the prefix's length if that is larger; the parser rejects a smaller one.

```jsonc
{
  "resource": "Matter",
  "routeKey": "reference",
  "fields": {
    "organisation_id": { "type": "foreignId", "required": true, "references": "organisations.id" },
    "reference": { "type": "string", "format": "reference", "unique": true, "max": 40 },
    "title": { "type": "string", "required": true }
  }
}
```

A client-chosen key (no `format: "reference"`) must be `required: true`
(the parser rejects it otherwise): it is sent on create and fixed
afterwards, for example a `handle` with `format: "slug"`.

`date` fields under the `laravel` backend take the generated class cast
`app/Casts/UdoDay.php` (regenerated, not the developer's), so the day leaves
as a bare `YYYY-MM-DD` on every serialisation path (WIRE section 6.2).

### 3.8 Type-only descriptions

Some models belong to someone else: a framework package (authentication,
billing, tokens) or the app owns the table, the model and usually the
endpoints. They still appear in the frontend, as relation targets above all.
Describe one with `"typeOnly": true`:

```jsonc
{
  "udoVersion": 1,
  "resource": "User",
  "typeOnly": true,
  "fields": {
    "name": { "type": "string" },
    "email_verified_at": { "type": "timestamp", "nullable": true },
    "password": { "type": "string", "hidden": true }
  },
  "resourceFields": { "is_admin": { "type": "boolean" } }
}
```

`udo gen` on it writes `{fe}/udo/{R}.ts` (types only: `Shape`, `Related`,
`Relations`, `Model`, nothing that reaches a bundle) and refreshes the
manifests, and nothing else on any backend: no migration, model, request,
resource, controller, factory, route, URPC client or snapshot. `udo migrate`
refuses it. Fields describe the columns as the API sends them; `hidden`
columns may be listed (they stay out of every type) or left out. `appends`,
`resourceFields`, `relationships`, `belongsTo` and `inResource` work as on a
full UDO. It may not declare `controller`, `transformer`, `request`,
`factory`, `writes`, `routeKey`, `reference`, `tenant`, `indexes`, `exclusive`, `views` or
`nav`, which only drive backend or scaffold artifacts; facets that only drive
validation or migrations (`required`, `max`, `unique`, `onDelete`, ...) are
accepted and ignored, so dropping `typeOnly` later promotes it to a full UDO
without rewriting its fields, and its module path does not change.

Demoting a full UDO to type-only works the other way for the frontend only:
`udo gen` deletes its generated `{R}.urpc.ts` (the type-only module exports
no endpoint, so the client would no longer compile) and drops it from
`urpc.ts`, and `udo check` reports a client left behind as stale. The
backend files it generated before (model, resource, controller, routes,
migrations) are left in place for the developer to remove or keep.

### 3.9 Resource fields

A resource field is a value the API resource sends that the model does not
have: not a column and not an accessor, and never in the related form.
Typical ones read the request (`can_edit` for the signed-in user) or summarise
other rows (`open_count`). Each is declared with a value type
(`UdoValue`), sent after the appends and before the timestamps:

| Value | Form |
| --- | --- |
| scalar | `{ "type": "<any primitive but foreignId>", "values"?: [...], "nullable"?: true }` |
| list | `{ "type": "list", "of": <value>, "nullable"?: true }` |
| object | `{ "type": "object", "fields": { "<key>": <value>, ... }, "nullable"?: true }`, keys in the order sent |

```jsonc
"resourceFields": {
  "can_edit": { "type": "boolean" },
  "next_review_on": { "type": "date", "nullable": true },
  "watchers": {
    "type": "list",
    "of": { "type": "object", "fields": { "id": { "type": "integer" }, "since_on": { "type": "date" } } }
  }
}
```

The frontend types and read schemas include them in `Shape`. Each backend's
generated resource gets their values from a hook the developer writes (being
built per backend); with `transformer: "custom"` they describe what the
hand-written resource must send. PUDO, GUDO and RUDO accept shorthands (a bare
type) that normalise to this form.

### 3.10 Exclusive columns

`exclusive` lists groups of nullable columns of which at most one holds a
value, or exactly one with `required: true`: a start that is an instant or a
day, a file in a folder or a channel, never both.

```jsonc
"exclusive": [
  { "columns": ["starts_at", "starts_on"], "required": true },
  { "columns": ["folder_id", "channel_id"] }
]
```

PUDO `$table->exclusive(['starts_at', 'starts_on'], required: true);`, GUDO
`t.Exclusive("starts_at", "starts_on").Required()`, RUDO
`t.exclusive(["starts_at", "starts_on"]).required();`. Every column must be a
declared `nullable` field with no default other than `null` (a default would
fill a second column of the group), a group has two columns or more, and a
column belongs to one group at most.

Store and update enforce the group on every backend (WIRE section 8.7) with
Laravel's `prohibits` and, in a required group, `required_without_all`. Store
checks the body: two filled columns, or none of a required group, is a 422
with a message on each column. Update checks each column it sends against the
row as it would be stored, a column it leaves out keeping its stored value, so
`{"buoy": "B9"}` on a row holding a pontoon is a 422, and `{"pontoon": null,
"buoy": "B9"}` moves the value. The TS module's `createSchema` runs the store
check with the same messages (`exclusiveGroups`); `updateSchema` sees only the
body, so the server is authoritative on update. A group may not hold a column
the client never writes (`ownedBy`, the tenant key, an issued reference), a
`binary` column, or a `hashed` or encrypted one. The database has no `CHECK`
constraint (ruling R7.1).

The factories of every backend fill the first column of each group (even
though it is nullable, and with a `default: null`) and leave the others null,
so a factory row is always a valid one
(docs/specs/07-factory-and-exclusive-columns.md).

Separately, a factory leaves every nullable `date`, `dateTime`, `timestamp`
and `time` column null unless it declares a `default`: such a column usually
means "not yet" (`completed_at`, `starts_on`).

## 4. Derivations

These mappings are shared by the backend and frontend adapters so that both
sides agree on every field.

| UDO type | Migration column | Eloquent cast | Laravel rule | Zod | TS read type |
| --- | --- | --- | --- | --- | --- |
| string, text, longText, mediumText | same-named column (`string(N)` with `length`) | - | `string` | `z.string()` | `string` |
| integer, bigInteger, tinyInteger, smallInteger | same | `integer` | `integer` | `z.number().int()` | `number` |
| unsignedInteger, unsignedTinyInteger, unsignedSmallInteger, unsignedBigInteger | same | `integer` | `integer` | `.int().nonnegative()` | `number` |
| foreignId | `foreignId()->constrained()` | `integer` | `integer`, `exists:` | `.int().nonnegative()` | `number` |
| decimal | `decimal(p, s)` | `decimal:s` | `numeric` | string matching a decimal regex | `string` |
| float, double | same | `float` | `numeric` | `z.number()` | `number` |
| boolean | same | `boolean` | `boolean` | `z.boolean()` | `boolean` |
| date | same | `App\Casts\UdoDay` (section 3.7) | `date` | `z.string().date()` | `DayString` |
| dateTime, timestamp | same | `datetime` | `date` | `z.string().datetime({ offset: true })` | `InstantString` |
| time | same | - | `date_format:H:i:s` | `HH:MM(:SS)` regex | `string` |
| json | same | `array` | `array` | `z.unknown()` | `unknown` |
| uuid | same | - | `uuid` | `z.string().uuid()` | `string` |
| binary | same | - | `string` | `z.string()` | `string` |

`values` overrides the type on the frontend (`z.enum` or a union of literals)
and adds `in:` on the backend. `nullable` adds `nullable` and `.nullable()`;
a field that is not `required` is `.optional()` and `sometimes`/`nullable` on
the backend. `format` adds `email`, `url`, `uuid`, `ip` or a slug regex.
`validation.skip` removes a derived rule by name on one side only.

`DayString` is a bare `YYYY-MM-DD`; `InstantString` is a full ISO instant. They
are separate types so that a day-only value is never parsed as an instant on
the client. `created_at`, `updated_at` and `deleted_at` are `InstantString`.

The read side (`Shape`, `Related`, `readSchema`, `relatedSchema`) types a
value truthfully: a nullable key is always present with `T | null`, `json` is
`unknown`, and a read schema checks type and format only, never the
write-side facets (`min`, `max`, `required`, `length`, `format: email`), since
stored data may predate a facet.

## 5. Project config

`<project>/udo/config.json` (JSONC) holds facts true of every resource in a
project. It is optional; its absence reproduces the pre-config behaviour
exactly. An invalid config is a hard error.

### 5.1 `routes.middleware`

Declaring `routes.middleware` (even `[]`) switches route injection from
appending loose lines at the end of `routes/api.php` to maintaining one
sentinel-delimited block (`// >>> udo-gen:routes` to `// <<< udo-gen:routes`)
wrapped in that middleware. A route already registered outside the block is
never moved.

### 5.2 `tenant`

- `key`: the tenant column. A resource is tenant-scoped when it declares a
  field of that name, or names a key itself through the UDO's `tenant`.
  `tenant: false` opts a resource out.
- `trait`: a fully qualified trait applied to every tenant-scoped model base.
- `parentValidation` (default `true`): parent keys on a tenant-scoped resource
  are validated through the parent model (`existsInTenant`) instead of a bare
  `exists:` rule. A UDO may override it with `tenant: { parentValidation }`.
- `codeColumn` (default `code`): the column of the tenant table (the table
  the tenant key references) holding each tenant's short code, which an
  issued reference starts with (section 3.7). It is the developer's hook for
  the code on every backend: a plain column, or a generated column computing
  it.

The tenant key and the `ownedBy` column are server-managed: readable in the
`Shape`, excluded from the FormRequest, the fillable list (tenant key) and the
TS write payloads.

### 5.3 `backend`

The backend adapter for every UDO in the project: `laravel` (the default),
`laravel-go` or `laravel-rust`. The `--backend` flag on `udo gen`,
`udo gen-preview` and `udo migrate` overrides it. The value is checked
against the registered backends when it is used; an unknown name is an error
that lists the known ones.

### 5.4 `frontend`

Settings every frontend target shares.

- `modelTypes`: the combined model-types file (section 6.3). `{ path?,
  nullable? }`, or `false` to write none. `path` is relative to the frontend
  root, default `udo/model-types.ts`; an app replacing a laravel-typegen file
  sets it to the old path (`types/model.ts`) so every import keeps working.
  `nullable: "optional"` is a compatibility mode: each `{R}` export types a
  nullable column, append or relation as the typegen did, `key?: T`, through
  `NullAsOptional`; its resource fields (which the typegen never wrote, so
  apps typed them `T | null` by hand), `{R}Related`, `{R}Relations` and the
  modules stay truthful.
- `dates`: `"strict"` (default) or `"loose"`. Loose makes `DayString` and
  `InstantString` plain `string` in `wire-types.ts` and nowhere else, for an
  app whose fixtures are loosely typed; the read schemas still check the
  formats at run time.

```jsonc
{ "frontend": { "modelTypes": { "path": "types/model.ts" }, "dates": "strict" } }
```

## 6. Generators ("adapters")

`udo gen <path>` runs every generator below for one UDO: the chosen backend
(`--backend`, else the config's `backend`, else `laravel`) and the chosen
frontend target (`--target`, default `react`). The frontend root defaults to
`resources/js` and is set with `--frontend-root`.

Backends:

| Backend | Stack | Status |
| --- | --- | --- |
| `laravel` | Laravel (PHP) | shipped; section 6.2 |
| `laravel-go` | Laravel Go (go.laravel.com) | implemented, passes the WIRE checklist on PostgreSQL and MariaDB; [`docs/backends/laravel-go.md`](backends/laravel-go.md) |
| `laravel-rust` | Laravel Rust (crate `laravel-rust`) | registered placeholder, no artifacts yet; [`docs/backends/laravel-rust.md`](backends/laravel-rust.md) |

Every backend answers the same HTTP contract, [`docs/WIRE.md`](WIRE.md), so
the frontend artifacts (sections 6.3 to 6.5) are identical whichever backend
is chosen.

### 6.1 Write modes

| Mode | Behaviour |
| --- | --- |
| regenerated | Rewritten every run. Identical content is reported `UNCHANGED` and the file is not touched. Never edit by hand |
| scaffold-once | Written only when absent (`SKIP-EXISTS` otherwise). Yours from then on. `--force-scaffold` overwrites it and destroys hand-written code |
| create-once | The create migration and the snapshot: written only when no `*_create_{table}_table.php` exists (a migration under another name that creates the table refuses the run). `--force` re-emits them in place, keeping the original timestamp |
| patched | `routes/api.php`: one line (or block entry) is inserted idempotently |
| opted out | Reported `SKIP-OPTED-OUT` when the UDO says `custom` or `false` |

`--force` re-emits every generated-tier file, including the create migration
and snapshot, and never touches scaffold-once files. `--dry-run` returns the
plan without writing.

### 6.2 Backend `laravel`, shared by every frontend target

| Artifact | Path | Mode |
| --- | --- | --- |
| model-base | `app/Models/Generated/{R}Base.php` | regenerated |
| model-extension | `app/Models/{R}.php` | scaffold-once |
| pivot-class | `app/Models/Generated/{R}{Relation}Pivot.php` | regenerated, one per `belongsToMany` whose pivot declares columns or timestamps; one no longer called for is reported (`SKIP-EXISTS` with a warning), never deleted |
| migration | `database/migrations/{ts}_create_{table}_table.php` | create-once |
| pivot-migration | `database/migrations/{ts}_create_{pivot}_table.php` | create-once, once both tables have a create migration and nothing else makes the table (section 3.3) |
| snapshot | `udo/.snapshots/{R}.snapshot.json` | create-once (updated by `udo migrate`) |
| form-request | `app/Http/Requests/{R}Request.php` | regenerated, unless `request: "custom"` |
| transformer | `app/Http/Resources/{R}Resource.php` | regenerated, unless `transformer: "custom"` or the UDO declares `resourceFields` |
| transformer-base | `app/Http/Resources/Generated/{R}ResourceBase.php` | regenerated, only with `resourceFields` (and `transformer: "auto"`) |
| transformer-extension | `app/Http/Resources/{R}Resource.php` | scaffold-once, only with `resourceFields`; replaces a file that is still the regenerated resource |
| factory | `database/factories/{R}Factory.php` | regenerated, unless `factory: false` |
| controller-base | `app/Http/Controllers/Generated/{R}ControllerBase.php` | regenerated, unless `controller: "custom"` |
| controller-extension | `app/Http/Controllers/{R}Controller.php` | scaffold-once, unless `controller: "custom"` |
| lang-starter | `lang/en/{table}.php` | scaffold-once |
| routes | `routes/api.php` | patched, unless `controller: "custom"` |

The model base carries `$table`, `$fillable`, `$hidden`, `$appends`, `$casts`,
`SoftDeletes`, the tenant trait and every relationship method; with a
`routeKey`, `getRouteKeyName()`; with an issued reference, a `creating`
listener (registered after the traits boot, so the tenant trait has filled the
tenant key) that issues it, and a `save()` that wraps a new row's insert in a
transaction retried 5 times. A reference set before the insert (a seeder's) is
kept. The Resource writes every `date` field as a bare `Y-m-d` day
(`?->toDateString()`), so it never JSON-encodes as an instant; related objects
keep Laravel's own serialisation (docs/WIRE.md section 5.3). The extension
`extends {R}Base` and is where accessors, scopes and project traits live.

The Resource leaves `inResource: false` fields and appends out (the model's
`$appends` keeps them all, for the related form) and keys each relation, and
the controller's eager loads, by the shared relation name, so `belongsTo`
renames or drops an implied relation everywhere. With `resourceFields` it
becomes a pair: the regenerated `{R}ResourceBase` writes every key and calls
one `abstract protected function field{Pascal}(Request $request): {type}` per
resource field through the encoder its type needs (`day()`, `instant()`, an
enum's value, and for a list or object `rebuild()`, which keeps exactly the
declared keys in order at any depth and throws `\LogicException` on a missing
key or a disallowed null); the scaffold-once `{R}Resource` extends it with a
stub per hook that throws until it is written. `udo gen` warns when the
extension lacks a hook (PHP refuses to load it) or keeps one no field calls.

### 6.3 Frontend, shared by every target

| Artifact | Path | Mode |
| --- | --- | --- |
| ts-module | `{fe}/udo/{R}.ts` | regenerated (also for a type-only description) |
| wire-types | `{fe}/udo/wire-types.ts` | regenerated (also for a type-only description) |
| urpc-runtime | `{fe}/lib/urpc/client.ts` | scaffold-once |
| urpc-resource | `{fe}/udo/{R}.urpc.ts` | regenerated |
| manifest | `{fe}/udo/index.ts` | regenerated from the directory contents |
| urpc-manifest | `{fe}/udo/urpc.ts` | regenerated from the directory contents |
| model-types | `{fe}/udo/model-types.ts` (`frontend.modelTypes.path`) | regenerated from the directory contents |

The TS module exports `fields` (metadata), `createSchema`, `updateSchema`
(`createSchema.partial()`), `Create`, `Update`, the read types, the read
schemas, `DayString` and `InstantString` (re-exported from `wire-types.ts`),
`endpoint` (`/api/{table-kebab}`), `queryKey` and `labelKey`. A row crosses the
wire in two forms (docs/WIRE.md 5.2 and 5.3), and the read types give both:

- `Shape`: the resource body without relations: `id`, every field that is not
  `hidden` and not `inResource: false` in UDO order, every append that is not
  `inResource: false`, every resource field, then `created_at` and
  `updated_at` (`InstantString`).
- `Related`: the row as another resource loads it, Eloquent's `toArray()`:
  `id`, every field that is not `hidden` (`inResource: false` ones included),
  the timestamps, `deleted_at` with `softDeletes`, then every append. No
  resource fields.
- `Relations`: one required key per relation (section 3.3), typed as the
  target's `Related`: `T | null` for a `belongsTo` or `hasOne` (a filtered
  parent loads as null), `T[]` for `hasMany` and `morphMany`,
  `(T & { pivot: { {r}_id: number; {t}_id: number } })[]` for
  `belongsToMany`, its pivot also carrying the declared pivot columns and
  timestamps (section 3.3). Targets are imported by path (`import type`), so a module
  depends on its own UDO alone; `udo gen` warns when a target has no module
  yet. A related object carries no relation keys of its own.
- `Model = Shape & Partial<Relations>`: a body with whichever relations were
  loaded. `Loaded<Model, 'tags'>` makes named relations present.
- `readSchema` and `relatedSchema`: Zod checks of `Shape` and `Related`, not
  strict (a key the type does not know passes).

`wire-types.ts` holds `DayString`, `InstantString`, `Loaded` and
`NullAsOptional` once for the directory. A module is a file named after its
resource (`^[A-Z][A-Za-z0-9]*\.ts$`); `index.ts` lists full modules only, and
the model-types file re-exports every module's `Model` as `{R}`, `Related` as
`{R}Related` and `Relations` as `{R}Relations`, in UTF-16 order, types only.
Under a closed write policy the write schemas and types are omitted. With a
`routeKey` it also exports `routeKey`, the key is `readonly` in `Shape`, and
`updateSchema` omits it (`createSchema.omit({ key: true }).partial()`); an
issued reference is absent from `createSchema` and adds `displayReference()`.
The URPC client's `get`, `update` and `remove` then take the key value
(`Shape[routeKey]`) and build the member URL from it, URL-encoded. Without a
`routeKey` all of this output is byte-identical to before.

### 6.4 Frontend target `react` (default)

| Artifact | Path | Mode |
| --- | --- | --- |
| react-page | `{fe}/features/{table-kebab}/{resource-kebab}-page.tsx` | scaffold-once |
| resource-page-runtime | `{fe}/lib/udo-ui/resource-page.tsx` | scaffold-once (one per project) |

`--no-react-page` skips both.

### 6.5 Frontend target `autoform`

| Artifact | Path | Mode |
| --- | --- | --- |
| autoform-generated | `{fe}/features/{table-kebab}/validation/generated.ts` | regenerated |
| autoform-config | `{fe}/features/{table-kebab}/validation/autoform-config.ts` | scaffold-once |
| autoform-form | `{fe}/features/{table-kebab}/{resource-kebab}-form.tsx` | scaffold-once |

### 6.6 The adapter interface

A target stack is a registered set of artifacts, not code in the orchestrator
(`src/generate/adapter.ts`). An `Adapter` has a `name`, an ordered
`artifacts` list and an optional `finalize` list; a `FrontendAdapter` may also
name a `base` layer it builds on (both built-in targets use the shared
`typescript` layer from section 6.3). Each artifact is one of:

- `regenerate` or `scaffold-once`: `path(ctx)` and `render(ctx)`, plus
  optional `optOut(ctx)` (a reason string reports `SKIP-OPTED-OUT`) and
  `enabled(ctx)` (false leaves it out of the plan);
- `custom`: `emit(ctx, helpers)` plans its own actions, for create-once
  files, directory manifests and patches. `helpers.writeIfNeeded` keeps
  `--dry-run` and `UNCHANGED` reporting consistent; `helpers.read` and
  `helpers.list` see a file or directory as the run leaves it (planned writes
  included), which is how a directory manifest stays right under `--dry-run`
  and `udo check`.

Any artifact may also say:

- `appliesTo`: `'resource'` (default), `'typeOnly'` or `'both'`, the
  documents it runs for. A type-only description skips both backend stages;
  `ts-module`, `wire-types` and the manifests are `'both'`.
- `check`: whether `udo check` compares its output. Default true for
  `regenerate`, false for `scaffold-once` and `custom`; a custom artifact whose
  output is a function of the UDOs (a manifest, a routes block, a registry)
  opts in. Create-once migrations and snapshots are history and stay out,
  except the pivot migrations, which can appear when another UDO is
  generated and so opt in.

`ctx` carries the UDO, the project config, the project root, the frontend
directory, the run clock and the force/dry-run flags. The orchestrator owns
every filesystem rule in section 6.1, so an adapter only says what to write
and where. A run executes, in order: backend artifacts, the frontend base
layer, the frontend target, the base layer's `finalize`, the target's
`finalize`, and the backend's `finalize` (route registration comes last).

A backend may also implement `migrate(ctx, snapshot, diff, helpers)`, the
hook behind `udo migrate` (section 8):

```ts
migrate?(
  ctx: ArtifactContext,   // ctx.doc is the current UDO, ctx.now the clock
  snapshot: UdoDocument,  // the last migrated UDO
  diff: UdoDiff,          // diffUdo(snapshot, ctx.doc), never empty
  helpers: EmitHelpers,   // writeIfNeeded honours --dry-run
): PlannedAction[] | Promise<PlannedAction[]>;
```

It returns every file the change touches (a migration plus any registry the
framework needs patched), not a single file, and must not assume a reversible
migration: Laravel's has a `down()`, the Go and Rust frameworks' are forward
only. A `warning` on an action is printed after a real run. The snapshot is
shared and written by the CLI, never by the hook. A backend without the hook
makes `udo migrate` fail with a clear error.

Built-in adapters are registered in `src/generate/adapters/index.ts`
(`laravel`, `laravel-go`, `laravel-rust`, `react`, `autoform`). A new stack
calls `registerBackend()` or `registerFrontend()` and is then selectable with
`--backend` or `config.backend` (backends; `resolveBackendName()` applies the
precedence and `requireBackend()` the check) or `--target` (frontends).
`gen-preview -a` resolves an artifact by name across every registered
adapter, the chosen backend's first, so artifact names are globally unique:
`laravel` and the frontend layers own the bare names (`model-base`,
`ts-module`), and every other backend prefixes its own (`go-model`,
`rust-model`).

## 7. URPC

URPC ("UDO RPC") is a typed client over the generated REST API, so the API is
called like local functions:

```ts
import { urpc } from '@/udo/urpc';
const rows = await urpc.product.list();
const made = await urpc.product.create(input); // Zod-validated before send
```

- `lib/urpc/client.ts` (scaffold-once) exports `defineResource()`,
  `configureUrpc(transport)` and the `UrpcTransport`, `UrpcResource` and
  `UrpcPage` types. It ships a `fetch` default; the project wires it to its
  HTTP client, auth, CSRF and response envelope once.
- `udo/{R}.urpc.ts` (regenerated) calls `defineResource<Shape, Create,
  Update>()` with the TS module's `endpoint`, `queryKey` and schemas. It
  imports only the runtime and the TS module, never the app's HTTP client.
- `udo/urpc.ts` (regenerated) assembles one `urpc` object over every
  `*.urpc.ts` file.

| Method | Verb and path | Input | Returns |
| --- | --- | --- | --- |
| `list` | GET `endpoint` | `params?` | `Shape[]` (one page when paginated) |
| `listPage` | GET `endpoint` | `params?` | `UrpcPage<Shape>` (data plus Laravel `meta`) |
| `listAll` | GET `endpoint`, every page | `params?` | `Shape[]` |
| `get` | GET `endpoint/:id` | `id` | `Shape` |
| `create` | POST `endpoint` | `Create`, parsed by `createSchema` | `Shape` |
| `update` | PATCH `endpoint/:id` | `id`, `Update`, parsed by `updateSchema` | `Shape` |
| `remove` | DELETE `endpoint/:id` | `id` | `void` |

A resource under `writes: "readonly"` or `"custom"` gets a client typed as
`Pick<..., 'endpoint' | 'queryKey' | 'list' | 'listPage' | 'listAll' | 'get'>`,
so the missing writes are compile errors rather than 405s. See `docs/URPC.md`
for the design notes.

## 8. Schema evolution: `udo migrate`

`udo gen` snapshots the UDO when it writes the create migration, at
`udo/.snapshots/{R}.snapshot.json` for every backend.
`udo migrate <path>` parses the UDO, reads the snapshot, diffs the two with
the backend-neutral `diffUdo`, prints the summary, hands the diff to the
backend's `migrate` hook (section 6.6) and, unless `--dry-run`, writes the new
snapshot. The diff:

- renamed field (explicit `renamedFrom: "old_name"` on the new key, and the
  snapshot has `old_name` but not the new key): `renameColumn(old, new)` in its
  own `Schema::table` call ahead of the other changes, reversed last in
  `down()`. Any property changes are compared against the old declaration.
  Renames are never inferred: without the marker a vanished field and a new
  one are a drop plus an add. A marker is inert once the snapshot has the new
  name. A marker naming a field the snapshot lacks, a field still declared, or
  a column claimed by two markers is an error;
- added field: `ADD` column, reversed by a drop in `down()`;
- removed field: `DROP` column, reversed by re-adding it in `down()`;
- changed field (any of `type`, `format`, `required`, `nullable`, `unique`,
  `index`, `default`, `max`, `min`, `length`, `precision`, `scale`,
  `references`, `onDelete`, `values`): no automatic change; the migration
  carries a TODO warning for a manual ALTER.

The rename, add and drop lines above describe the `laravel` hook, which
writes one reversible `database/migrations/{ts}_alter_{table}_table.php`.
Other backends write their framework's forward-only migration and patch its
registry. `--dry-run` prints the diff and the files that would be written,
and writes nothing.

Each inline pivot the UDO declares is diffed too, against the same table in
the snapshot (whatever the relation is now called; a renamed table falls
back to the relation's name), once its create migration exists: an added,
dropped or renamed (`renamedFrom`) pivot column, or the pivot's `timestamps`
turned on or off (an add or a drop of `created_at` and `updated_at`), gives
the same backend's alter migration for the pivot table. A pivot whose create
migration has not been written yet is left to `udo gen`. A changed pivot
table name or key name is reported for a migration of your own, naming any
column changes made in the same edit, and so is a relation dropped from the
UDO (its table stays). When both sides of a relation declare the pivot's
columns, the alter is written once: by `udo migrate` on the side first by
name, among the sides that declare columns (the other side's as its
snapshot holds it), while the other side says it is altered through that
one once that side's snapshot holds the same change and a migration of the
table makes it. A change the side that writes the alters has not made (a
pivot column added on one side only, or the other side not migrated yet),
or one that side declared from its first generation on a table the other
side created without it, so that no migration makes it, is held: no alter
is written, the warning names the columns, and the snapshot keeps the pivot
as it was, so the next `udo migrate` plans it again. Any other warning is
reported once: the snapshot moves on past it.

## 9. CLI

| Command | Purpose |
| --- | --- |
| `udo validate <path>` | Parse and validate a UDO |
| `udo gen <path>` | Generate every artifact (`--out`, `--dry-run`, `--force`, `--force-scaffold`, `--backend <name>`, `--target react\|autoform`, `--no-react-page`, `--frontend-root`) |
| `udo gen-preview <path> -a <artifact>` | Render one artifact to stdout (`--out`, `--backend <name>`) |
| `udo migrate <path>` | Emit the backend's schema-change migration from the snapshot diff (`--out`, `--dry-run`, `--backend <name>`). Refuses a type-only description |
| `udo check <paths...>` | Check every regenerated file is fresh; writes nothing (`--out`, `--frontend-root`, `--target`, `--backend <name>`, `--no-react-page`, `--frontend-only`) |

`--backend` defaults to the project config's `backend` (section 5.3), else
`laravel`.

`udo check` takes UDO files or directories (top level only, skipping
`.snapshots`, `config.json` and files no reader claims). It parses every file
first, plans each exactly as `udo gen` would (dry, with a fixed clock), then
the directory manifests once, and compares every artifact whose `check` is
on (section 6.6) with the disk. A file that would be written, patched or
deleted is stale and is printed with a unified diff; so is a module in the
udo directory that no checked UDO describes, when a directory was given. A
relation to a model no checked UDO describes, and a resource name that
collides in the combined file (`{Other}Related`), are errors. A pivot
migration `udo gen` would write is stale ("would be written"); a pivot still
waiting for a table, one `udo gen` will not write until the UDO says
`migration: true` or `false`, a declared pivot column no migration adds and
a Pivot class no longer generated are printed as warnings (`!`) and do not
change the exit code. Exit 0 when
everything is fresh, 1 when anything is stale or unresolved, 2 on bad input
(unreadable config, unparsable UDO, unknown backend or target).
`--frontend-only` compares the frontend files alone. In CI:
`udo check udo/ --frontend-root frontend`.
