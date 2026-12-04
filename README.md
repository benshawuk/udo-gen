# udo-gen

> Schema-first, platform-agnostic code generator. One **Unified Data Object** (UDO)
> file describes a resource; adapters emit every artifact you would otherwise
> hand-maintain. The first adapter set targets Laravel + React (~13 files), but the
> UDO schema is the master resource - any backend or frontend can be added behind a
> new adapter.

## What is a UDO?

A **Unified Data Object** is a single declarative file that states the *facts* about
a resource: its fields, their types and validation, its relationships, and a few UI
hints. It never contains logic. It comes in two interchangeable authoring formats:
`{Resource}.udo.json` (JSONC) and `{Resource}.pudo.php` (**PUDO** - the same facts
written as a Laravel-style PHP class; see [PUDO](#pudo-authoring-the-udo-in-php)).

From that one file, `udo gen` produces the Eloquent model, migration, FormRequest,
API Resource, factory, controller, route entry, TypeScript module (with Zod schemas),
translation starter, and a React scaffold page - all kept consistent with each other.

The UDO itself knows nothing about Laravel or React. It is a neutral description of a
resource; the framework-specific output comes entirely from **adapters**. Laravel and
React are simply the first adapters that ship in this repo.

Two rules capture the whole philosophy:

- **Facts, not code.** If you would need an `if`, a loop, or a function call to express
  it, it does not belong in the UDO. Logic lives in PHP/TS.
- **Generate, then own.** Base classes and machine artifacts are regenerated on every
  run. Extension files (`Product.php`, `ProductController.php`, the React page) are
  scaffolded once and never touched again - they are yours.

```
Product.udo.json ──▶ udo gen ──▶ Model + Migration + FormRequest + Resource
   (one file)                     + Factory + Controller + routes + TS + Zod
                                  + lang + React page   (≈13 artifacts)
```

## Platform-agnostic by design

The UDO schema is the **master resource**. Everything downstream is an adapter, and
an adapter is just a function from a parsed UDO to one output artifact. Today's
adapters emit Laravel (PHP) and React (TypeScript), but nothing in the schema is
tied to either.

```
                          ┌─ Laravel adapters ─▶ Model, Migration, FormRequest, ...
                          │
  Product.udo.json ──────▶┼─ React adapters ───▶ TS module, Zod, scaffold page, ...
   (single source         │
    of truth)             ├─ (Django / Rails / Spring) ─▶ models, serializers, ...   ← future
                          │
                          └─ (Vue / Svelte / Angular) ──▶ components, forms, ...      ← future
```

Adding support for another stack means writing new adapters against the same UDO -
the schema, your `.udo.json` files, and the `udo` CLI stay exactly as they are. A new
backend or frontend never requires changing the source of truth. Concretely, an
adapter is a registered, ordered list of artifacts, each a small `render*(doc)`
module (see `src/generate/`) plus an Eta template (see `templates/`), declared in
`src/generate/adapters/`. A Django or Vue target is a sibling adapter registered
with `registerBackend()` / `registerFrontend()`; see
[the adapter interface](docs/SPEC.md#66-the-adapter-interface).

Two more backends ship alongside it: `laravel-go`
([Laravel Go](docs/backends/laravel-go.md)) and `laravel-rust`
([Laravel Rust](docs/backends/laravel-rust.md)), chosen with
`udo gen --backend <name>` or `"backend"` in `udo/config.json`. Both must
answer the same HTTP contract as the Laravel adapter, written down in
[`docs/WIRE.md`](docs/WIRE.md), so the generated frontends work unchanged; both are
verified live on PostgreSQL and MariaDB. A UDO can also be written in Go
(`{Resource}.gudo.go`, [GUDO](docs/authoring/gudo.md)) or Rust
(`{Resource}.rudo.rs`, [RUDO](docs/authoring/rudo.md)), as well as JSON and PHP.

## Install

```bash
git clone https://github.com/benshawuk/udo-gen.git
cd udo-gen
pnpm install
pnpm build

# Use it inside a Laravel project:
cd /path/to/laravel-project
pnpm link /path/to/udo-gen
```

## Quick start

From the Laravel project root, with the UDO files in `udo/`:

```bash
udo validate udo/Product.udo.json     # parse + validate against the v1 schema
udo gen      udo/Product.udo.json     # write every artifact into the project
php artisan migrate                   # run the generated create migration

# later, after editing the UDO:
udo gen      udo/Product.udo.json     # refresh the regenerated files
udo migrate  udo/Product.udo.json     # diff vs snapshot, emit an ALTER migration (add, drop, renamedFrom)

# in CI:
udo check    udo/                     # exit 1 if any regenerated file is stale; writes nothing
```

`udo gen --dry-run` prints the plan without writing, and
`udo gen-preview udo/Product.udo.json -a <artifact>` renders a single artifact to
stdout when you want to inspect one template's output.

Generate resources in foreign-key order (parents first): each create migration
is timestamped when it is generated, and that is the order `php artisan migrate`
runs them in.

`udo gen` is idempotent: scaffold-once files are preserved and migrations are never
duplicated.

Two flags control that idempotence, and they are deliberately different things:

| Flag | Re-emits | Touches your code |
| --- | --- | --- |
| `--force` | every generated-tier file, **including** the create migration and the snapshot | never |
| `--force-scaffold` | the scaffold-once files too (`Model.php`, `Controller.php`, the page, the lang file) | **yes - overwrites hand-written code** |

Use `--no-react-page` when a React app already has its own page architecture.
The default still emits the page and its ResourcePage runtime. Files whose
generated contents are identical are reported as `UNCHANGED` and keep their
modification time.

Use `--force` after changing a template or upgrading udo-gen: it re-emits the
create migration over the same filename, so the migration keeps its place in the
run order (re-run it only if it has not been applied yet). Reach for
`--force-scaffold` only when you genuinely want a fresh scaffold.

#### Upgrading: what regeneration now changes

- `search` is live and validated. It was accepted and ignored; now the index
  filters on `?q=`, and validation refuses an empty list, a non-text, unknown,
  dotted or repeated column, and one the API never sends (`hidden`,
  `inResource: false`, `hashed`, encrypted).
- `scopes` is live: each named scope narrows the index once you write it
  (above). An existing model extension has no stub, so the index keeps every
  row until you add the method, logging a warning once, and `udo check` lists
  it; names must be camelCase and listed once. An existing PHP scope of that name that
  takes arguments (`scopePublished(Builder $query, string $since)`) is not
  called, as the index has none to give: the index keeps every row and logs
  it, rather than fail with a 500. Give it defaults, or name another scope.
- `exclusive` groups are validated on store and update, update against the
  stored row, and a column in a group may no longer declare a non-null
  `default`, nor be `ownedBy`, the tenant key, `binary`, `hashed` or
  encrypted.
- Every TS module exports `createFields`, the writable fields as a plain
  `z.object`, on every resource; `createSchema` is refined (no `.shape`) on a
  resource with `exclusive` groups.
- Factories leave nullable `date` and `time` columns null, fill the first
  column of each exclusive group, and draw `unique` columns from the unique
  set.
- PUDO's `$controller` is a typed property (`protected string $controller`):
  a PUDO class that declares it untyped or with another type is now a PHP
  fatal error, so declare it `protected string $controller = 'custom';`.

---

## Project config (`udo/config.json`)

Facts that are true of every resource in a project live next to the UDO files, in
`udo/config.json`. It is optional - a project without one behaves exactly as
udo-gen always has.

```jsonc
{
  "$schema": "../node_modules/udo-gen/schema/udo-config.schema.json",

  // Every generated apiResource line is maintained inside ONE block wrapped in
  // this middleware. Without this key, lines are appended at the end of
  // routes/api.php, outside every group, and `udo gen` warns that they are.
  "routes": { "middleware": ["auth:sanctum"] },

  // Multi-tenancy. A resource is tenant-scoped when it declares this column.
  "tenant": {
    "key": "organisation_id",
    "trait": "App\\Models\\Concerns\\BelongsToOrganisation",
    // Optional, default true. False keeps plain `exists:` rules for parent
    // keys - see "Tenancy" below for when that is the right call.
    "parentValidation": true
  }
}
```

### Routes: one guarded block

With `routes.middleware` declared, `udo gen` maintains a single sentinel-delimited
block and puts every new resource inside it:

```php
// >>> udo-gen:routes
//
// Managed block: `udo gen` maintains the apiResource lines below, inside the
// middleware declared in udo/config.json. ...
Route::middleware(['auth:sanctum'])->group(function () {
    // >>> udo-gen:Product
    Route::apiResource('products', ProductController::class);
});
// <<< udo-gen:routes
```

Rules the generator holds to:

- A route already registered **outside** the block is left exactly where it is,
  untouched. Projects move lines behind their own middleware and add
  `->except(...)` and comments; silently relocating that is not the generator's
  business. Adopt an old line by moving it inside the markers yourself - keep its
  `// >>> udo-gen:{Resource}` sentinel, which is what stops re-injection.
- Inside the block, udo-gen owns the text: it rewrites its own entry when the
  resource's write policy changes.
- `"middleware": []` is a valid declaration - you get the block with no group
  wrapper.
- Declaring no `routes` key at all keeps the historical append behaviour, byte for
  byte, and prints a warning on every run.

### Tenancy

`tenant.key` names the column that ties a row to its tenant. It applies to every
resource that declares a field of that name, so the tenant table itself and
reference data opt out by construction; `"tenant": false` in a UDO opts out
explicitly, and `"tenant": "column"` names a key without any project config.

For a tenant-scoped resource, udo-gen:

- drops the tenant key from `$fillable` and from the FormRequest, so a client
  cannot post it and plant a row in another tenant (the column, its index and its
  `belongsTo` are still generated, and it stays readable in the API Resource and
  the TS `Shape`);
- applies `tenant.trait` to the generated model base, so the global scope and the
  fill-on-create behaviour arrive without anyone remembering to add them;
- validates parent keys **through the parent model** rather than its table:

```php
'request_case_id' => [$isUpdate ? 'sometimes' : 'required', 'integer',
    $this->existsInTenant(\App\Models\RequestCase::class)],
```

A bare `exists:request_cases,id` queries the table and knows nothing about
tenants, so it accepts another tenant's parent. The generated closure runs
`RequestCase::query()->whereKey($value)->exists()`, which applies every global
scope the model declares. **What it does not guarantee:** it is only as strong as
the model's own scopes - with no tenant context (console, queue, a deliberately
unscoped path) it degrades to an ordinary existence check, it also excludes
soft-deleted parents, and it is not a database constraint. The trait owns
tenancy; udo-gen only stops generating code that undermines it.

#### Opting out of the parent check: `tenant.parentValidation`

```jsonc
"tenant": { "key": "organisation_id", "trait": "...", "parentValidation": false }
```

The flag defaults to `true`, so leaving it out is the behaviour described above.
Setting it to `false` turns off **only** the parent-key half: the tenant key is
still dropped from `$fillable`, the FormRequest and the TS write payloads, the
trait is still applied, and parent keys go back to the plain
`exists:request_cases,id` rule, byte for byte as before the tenant fact existed.

It exists because the scoped check is not always an addition - in some projects
it is a change. A project that already enforces tenancy at the model layer (route
model binding through the global scope, a saving hook that refuses a foreign
parent) answers **404** for a parent belonging to another tenant, which is the
right answer: from that client's side the row does not exist, and saying so
reveals nothing. `existsInTenant` fires earlier, at validation, and turns the
same request into a **422**. That is a contract change on every endpoint with a
parent key, and if the project's tests pin the 404 - as they should - the
generator would be rewriting a decision the project has already made and covered.
So `parentValidation: false` says "tenancy is enforced below me, leave the
request layer alone", and the generated FormRequest stops competing with it.

Use it only when that enforcement genuinely exists. With no model-layer scoping,
turning the check off leaves a bare `exists:` rule that accepts another tenant's
parent, which is the hole the fact was added to close.

A single resource can override the project either way, with the object form of
its own `tenant` fact:

```jsonc
"tenant": { "parentValidation": false }   // key still inherited from the project
```

### Write policy

`writes` is a per-resource fact, for pipeline-owned resources whose state must not
be POSTed into existence:

| `writes` | Routes | Generated controller | TS module | URPC client |
| --- | --- | --- | --- | --- |
| `"open"` (default) | full apiResource | index/show/store/update/destroy | schemas + types | full CRUD |
| `"readonly"` | `->only(['index', 'show'])` | index/show | no create/update schemas | `list`/`get` only |
| `"custom"` | `->only(['index', 'show'])` | index/show | schemas kept | `list`/`get` only |

The FormRequest is generated either way, so bespoke endpoints in the extension
controller can reuse it. `readonly` means nothing writes through this resource;
`custom` means the writes exist but are yours - written in the extension
controller, registered under your own routes, with their own payloads. In both
cases the generated client never advertises a call the server does not answer.

`writes` and `controller` are separate knobs: `controller: "custom"` routes and
generates nothing server side, while `writes` shapes the TS and URPC surface.
To route nothing and advertise no writes, set both (`controller: "custom"`,
`writes: "custom"`; in PUDO `protected string $controller = 'custom';`).
`writes: "custom"` alone still routes the generated index and show, which
`udo validate` points out. The full matrix is in docs/SPEC.md section 3.5.

### Index reads: search, scopes and unpaginated collections

```jsonc
"controller": { "mode": "auto", "search": ["name", "email"], "defaultSort": "name" }
```

`search` lists text columns that `GET /api/{table}?q=term` searches: a row
matches when any of them contains the term, ignoring case (accents count),
inside the usual tenant, ownership and soft-delete scopes, and the term is
kept in the page links. The URPC client takes it: `supplier.listPage({ q:
'harbour', page: 2 })`. PostgreSQL and MariaDB give the same rows on every
backend, and SQLite searches too (docs/WIRE.md section 10.1). Validation
refuses a column the API never sends (`hidden`, `inResource: false`, `hashed`
or encrypted): a substring search would let a reader recover it one character
at a time.

`"scopes": ["published"]` narrows every index (and only the index) through a
scope you write once per backend: `scopePublished` on the Laravel model,
`PublishedScope` on the Go model, `published_scope` in an `impl` block of the
Rust model. Its conditions are grouped and ANDed, so an `orWhere` in it never
reaches past the tenant, soft-delete and ownership filters. A fresh model
extension is scaffolded with a stub that keeps every row, and a scope with no
body keeps every row too, logs a warning once at run time, and is listed by
`udo check` (docs/WIRE.md section 10.2).

`"paginate": false` answers the whole collection as `{ "data": [...] }`, with
no links or meta. Use it for collections bounded by the product (a team's
boards, its labels), never ones that grow with time (messages); it cannot be
combined with `pageSize`, which stays capped at 200. The URPC client then has
no `listPage`, and `listAll` is a single request.

### Exclusive columns

```jsonc
"exclusive": [{ "columns": ["starts_at", "starts_on"], "required": true }]
```

Nullable columns of which at most one holds a value (exactly one with
`required`). Store and update enforce it on every backend with Laravel's
`prohibits` and `required_without_all` (docs/WIRE.md section 8.7). Update
judges each column it sends against the row as it would be stored, so to move
the value to another column, send the old one as `null` with the new one. The
TS `createSchema` gives the server's messages; `updateSchema` sees only the
body, so the server has the last word on update. Every column of a group is
one the client writes: not `ownedBy`, the tenant key or an issued reference,
not `binary`, `hashed` or encrypted. The generated factories on every backend
fill the first column of each group and leave the others null. Factories also
leave every nullable `date`, `dateTime`, `timestamp` and `time` column null
unless it has a default, and draw a `unique` column from Faker's unique set.

### Custom controllers and relationships

Set `controller: "custom"` for endpoints whose URL or payload is not flat CRUD.
The generator then skips the controller base and extension and does not inject
resource routes. Write the controller and routes in the app; `request: "custom"`
and `transformer: "custom"` independently opt out of those artifacts when the
endpoint also needs custom validation or response shape. `writes: "custom"`
has a different role: it keeps generated read routes and the extension
controller, while leaving write routes to the app.

Nested endpoints and multipart payloads need explicit routing, authorization,
validation, and upload rules. A UDO field list does not specify those rules, so
they are not inferred. A many-to-many relationship declares its pivot inline:
`"pivot": { "table": "project_tag", "columns": {...}, "timestamps": true }`
loads and types the pivot columns, and every backend writes the pivot table's
migration once both of its tables exist and no migration already makes it
(docs/SPEC.md section 3.3; an existing app is asked to confirm with
`"migration": true` or `false`), and `udo migrate` alters it when its columns
or timestamps change. Writing pivot rows is opt-in per relation with
`"sync"`: `["payload"]` lets the store and update bodies carry the relation
(`author_ids: [2, 3]`, or `labels: [{ "id": 3, "position": 1 }]` with pivot
columns), synced in the row's transaction; `["endpoint"]` adds `PUT`, `POST`
and `DELETE` on `/api/boards/{board}/labels` (sync, attach, detach) and the
matching URPC methods, even on a `writes: "readonly"` resource. A related
id must name a row the caller may see: when the related resource declares
`controller.ownedBy`, only one the caller owns, and through the relation
each caller then sees, syncs and detaches only their own rows (another
user's links to a shared parent stay, unseen; a guest sees none). That holds
for every `belongsToMany` to an owned model, even one declared without
`sync` on the side that only eager-loads it. From a resource outside
tenancy, a related id of a tenant-scoped model must be in the current
tenant, and its answers and eager loads carry only that tenant's rows. The
user is read only for a relation to an owned model, so a project without
auth middleware writes every other relation. Name the pivot keys with
`foreignPivotKey` and `relatedPivotKey` when they are not the conventional
`{model}_id` (a model related to itself must); when both sides declare the
relation, the other side names the same two keys swapped. The wire contract
is docs/WIRE.md section 5.4.

Upgrading: the ownership check reads a marker that the related model's
generated code carries, so regenerate an `ownedBy` model before a UDO that
writes or eager-loads a relation to it; `udo gen` refuses that UDO, naming
the model to regenerate first, while the related model's generated file
predates the marker. It reads whether the model is owned from its UDO as it
stands (beside the UDO being generated, or in `udo/`), so an `ownedBy` added
later is seen. A model related to itself through a pivot whose keys are not
named (`"pivot": "friendships"`, both keys `user_id`) used to validate but
never worked at runtime; it is now refused. Name both keys
(`"foreignPivotKey": "user_id", "relatedPivotKey": "friend_id"`, PUDO
`->pivotKeys('user_id', 'friend_id')`) to match the table you have.

### Dates on the wire

Generated Zod schemas accept `YYYY-MM-DD` for `date` and an offset ISO instant
for `dateTime` and `timestamp`. Generated response shapes expose `DayString`
and `InstantString` template literal types. Every backend writes a `date`
field as a bare day: the generated Laravel API Resource formats it with
`?->toDateString()`, since Laravel's own `date` cast would hand it a Carbon
that JSON-encodes as an instant (the day before, east of UTC). Datetime and
timestamp casts serialise as ISO instants. A related object loaded through a
relation keeps Laravel's own serialisation (docs/WIRE.md section 5.3).

### Route keys

Never put a database id in a URL. Declare `"routeKey": "reference"` on every
new resource and give the field `format: "reference"` to have the server issue
`{tenant code}-{year}-{NNNN}` on store (`scc-2026-0042`, printed
`SCC-2026-0042`); member URLs, the URPC client and route binding then use it,
and a numeric id answers 404. See docs/SPEC.md section 3.7.

### Frontend model types

Every module `{frontendRoot}/udo/{R}.ts` types a row in both of the forms it
crosses the wire in, with its relations:

- `Shape`: the resource body (show, each index row, store, update) without
  relations.
- `Related`: the row inside another resource that loaded it, Eloquent's
  `toArray()`: it keeps the columns the resource leaves out, carries
  `deleted_at`, and has no resource fields.
- `Relations`: each relation under its camelCase key, typed as the target's
  `Related` (`company: CompanyRelated | null`, `tags: (TagRelated & { pivot:
  ... })[]`).
- `Model = Shape & Partial<Relations>`: a body with whichever relations were
  loaded.

`udo/model-types.ts` re-exports them all by name, so a component imports one
file, and `Loaded` makes the relations an endpoint loads present:

```ts
import type { Loaded, Project } from '@/udo/model-types';

function reviewerName(project: Loaded<Project, 'reviewer'>): string {
  return project.reviewer?.name ?? 'Unassigned';
}
```

Nullable values are typed as the API sends them: the key is always there,
the value is `T | null`. `readSchema` and `relatedSchema` check a body at run
time. A relation is named after its foreign key without `_id`; a key whose
name does not give the relation says it with `belongsTo`
(`"reviewed_by": { "type": "foreignId", "references": "users.id",
"belongsTo": "reviewer" }`), and `"belongsTo": false` drops it. A `morphTo`
lists its possible parents in `models`. The output is identical whichever
backend the project uses, and `udo check udo/` fails CI when a regenerated
file is stale. Moving off `@7nohe/laravel-typegen`? See
[`docs/migrating-from-laravel-typegen.md`](docs/migrating-from-laravel-typegen.md).

### Declaring what the API adds

Three facts cover every value a body carries beyond its columns:

| Declare | When | Resource body | Related form |
| --- | --- | --- | --- |
| `appends` | an Eloquent accessor (`display_name`), in `$appends` | yes | yes |
| `resourceFields` | a value only the resource computes, often from the request (`can_edit`, `roles`) | yes | no |
| `"inResource": false` on a field or append | a real column or accessor the resource leaves out (a long body, a server-only timestamp) | no | yes |

```jsonc
"appends": { "display_name": { "type": "string" }, "tier": { "type": "string", "values": ["a", "b"] } },
"resourceFields": {
  "can_edit": { "type": "boolean" },
  "roles": { "type": "list", "of": { "type": "string" } },
  "watchers": { "type": "list", "of": { "type": "object", "fields": { "id": { "type": "integer" }, "since_on": { "type": "date" } } } }
}
```

A resource field's value comes from a hook you write in each backend's
generated resource; the frontend types and read schemas include it in `Shape`
only.

### Models udo-gen does not own

A framework package (authentication, passkeys, billing, tokens) owns some
models, their migrations and their endpoints, yet they are relation targets
and appear in the frontend. Describe one with `"typeOnly": true`: `udo gen`
writes its types-only module and nothing else, on any backend, and
`udo migrate` refuses it.

```jsonc
{
  "udoVersion": 1,
  "resource": "User",
  "typeOnly": true,
  "fields": {
    "name": { "type": "string" },
    "email": { "type": "string", "nullable": true },
    "password": { "type": "string", "hidden": true }
  },
  "appends": { "avatar_url": { "type": "string", "nullable": true } },
  "resourceFields": { "is_admin": { "type": "boolean" } }
}
```

Fields describe what the app's own resource sends. Drop `typeOnly` later to
generate the model in full; the module path stays the same.

---

## A complete, annotated example

The UDO below intentionally exercises **every part of the v1 syntax** - all the
document-level knobs, the full field vocabulary, formats, validation escape hatches,
UI hints, every relationship kind, composite indexes, and all three view types.
Most real UDOs are a fraction of this size; this one is a tour.

```jsonc
{
  // Points editors at the schema for autocomplete + inline validation.
  "$schema": "../node_modules/udo-gen/schema/udo-v1.schema.json",
  "udoVersion": 1,

  // --- Document-level facts -------------------------------------------------
  "resource": "Article",          // PascalCase. Required.
  "table": "articles",            // Optional; defaults to snake_case plural.
  "timestamps": true,             // created_at / updated_at. Default true.
  "softDeletes": true,            // deleted_at + SoftDeletes trait. Default false.

  // Controller as an object unlocks the "auto" knobs. Can also be the string
  // "auto" (stock CRUD) or "custom" (you write the controller; routes skipped).
  "controller": {
    "mode": "auto",
    "eagerLoad": ["author", "tags"], // ->with([...]) on index() and show()
    "scopes": ["published"],          // $query->published() on index(), once you write scopePublished
    "search": ["title", "body"],      // ?q= searches these text columns, ignoring case
    "defaultSort": "-published_at",   // leading - = descending
    "pageSize": 25                    // paginate(N), 1 to 200; or "paginate": false for the whole set
  },
  "transformer": "auto",          // "auto" | "custom" (skip the API Resource)
  "factory": "auto",              // "auto" | false (skip the factory)

  // Which write endpoints the generated resource offers. Default "open".
  // "readonly" / "custom" register index + show only - see Write policy above.
  "writes": "open",

  // Tenant key. Omit to inherit the project config's tenant.key; false opts
  // this resource out; a string names the column outright. The object form,
  // { "key": "...", "parentValidation": false }, names the key and/or
  // overrides the project's parent-key check for this resource alone.
  "tenant": false,

  // Sidebar/navigation hint consumed by the React scaffold.
  "nav": { "section": "Content", "icon": "newspaper", "order": 20 },

  // --- Fields: the core of the UDO -----------------------------------------
  "fields": {
    "title": {
      "type": "string",
      "required": true,
      "max": 255
    },

    "slug": {
      "type": "string",
      "required": true,
      "format": "slug",            // semantic flavour -> widget + validation default
      "max": 255,
      "unique": true               // unique index + a backend Rule::unique that
                                   // ignores the row being updated
    },

    "body": {
      "type": "longText",
      "format": "markdown",
      "nullable": true,
      "ui": {                      // all ui strings are TRANSLATION KEYS, never English
        "widget": "markdown-editor",
        "help": "articles.fields.body.help",
        "placeholder": "articles.fields.body.placeholder"
      },
      "validation": {
        "skip": { "frontend": ["max"] }  // drop a shared facet on one side only
      }
    },

    "excerpt": {
      "type": "text",
      "nullable": true,
      "max": 500,
      "label": "articles.fields.summary"  // override the convention-derived label key
    },

    "status": {
      "type": "string",
      "required": true,
      "values": ["draft", "review", "published", "archived"], // enum
      "default": "draft"
    },

    "reading_minutes": {
      "type": "unsignedTinyInteger",
      "default": 1,
      "min": 1,
      "max": 240
    },

    "rating": {
      "type": "decimal",
      "format": "percent",
      "precision": 5,              // total digits
      "scale": 2,                  // digits after the point
      "nullable": true
    },

    "is_featured": {
      "type": "boolean",
      "default": false,
      "index": true                // single-column non-unique index
    },

    "metadata": {
      "type": "json",
      "nullable": true             // free-form structured data
    },

    "external_id": {
      "type": "uuid",
      "format": "uuid",
      "nullable": true,
      "unique": true
    },

    "author_id": {
      "type": "foreignId",
      "required": true,
      "references": "users.id",    // implies belongsTo(User) + exists: rule
      "onDelete": "cascade",       // cascade | restrict | set null | no action
      "displayField": "name"       // which related field to show in pickers
    },

    "published_at": {
      "type": "dateTime",
      "nullable": true,
      "index": true
    }
  },

  // --- Relationships (only the ones NOT implied by a foreignId) -------------
  // belongsTo(User) is already inferred from author_id, so it is NOT repeated here.
  "relationships": {
    "featuredImage": { "type": "hasOne",  "model": "Image",  "foreignKey": "article_id" },
    "revisions":     { "type": "hasMany", "model": "Revision" },
    "tags":          { "type": "belongsToMany", "model": "Tag", "pivot": "article_tag" },
    "comments":      { "type": "morphMany", "model": "Comment", "morphName": "commentable" }
    // morphTo is the other side of a morphMany and lives on the child
    // (Comment here) - see "Relationship types" below.
  },

  // --- Composite indexes (single-column indexes use field-level flags) ------
  "indexes": [
    { "columns": ["status", "published_at"] },
    { "columns": ["author_id", "created_at"], "unique": true, "name": "articles_author_recent" }
  ],

  // --- Views: only when overriding the default "all fields, declared order" -
  "views": {
    "form": {
      "fields": ["title", "slug", "status", "body", "excerpt", "published_at"],
      "layout": "two-column"
    },
    "table": {
      "columns": [
        { "field": "title", "sortable": true },
        "author.name",                              // dotted path = relation
        { "field": "status", "badge": true },
        { "field": "rating", "align": "right", "format": "percent" }
      ],
      "search": ["title", "body"],
      "defaultSort": "-published_at",
      "pageSize": 25
    },
    "card": {
      "title": "title",
      "subtitle": "author.name",
      "body": ["excerpt", "status"]
    }
  }
}
```

### What this generates (the Laravel + React adapter set)

Each adapter turns the single UDO into one artifact. `udo gen` runs the whole set
below; a different target stack would supply its own equivalent set:

| Generator              | Output                                                      | Write mode      |
| ---------------------- | ---------------------------------------------------------- | --------------- |
| model-base             | `app/Models/Generated/ArticleBase.php`                     | regenerated     |
| model-extension        | `app/Models/Article.php`                                   | scaffold-once   |
| migration              | `database/migrations/..._create_articles_table.php`        | create-once     |
| form-request           | `app/Http/Requests/ArticleRequest.php`                     | regenerated     |
| resource-transformer   | `app/Http/Resources/ArticleResource.php`                  | regen (unless `custom`) |
| factory                | `database/factories/ArticleFactory.php`                    | regen (unless `false`)  |
| controller-base        | `app/Http/Controllers/Generated/ArticleControllerBase.php` | regen (unless `custom`) |
| controller-extension   | `app/Http/Controllers/ArticleController.php`               | scaffold-once   |
| routes                 | `routes/api.php` (apiResource line in the managed block)  | patched         |
| lang-starter           | `lang/en/articles.php`                                     | scaffold-once   |
| ts-module              | `resources/js/udo/Article.ts` (types + Zod + endpoint)    | regenerated     |
| manifest               | `resources/js/udo/index.ts`                               | regenerated     |
| react-page             | `resources/js/features/articles/article-page.tsx`         | scaffold-once   |
| resource-page-runtime  | `resources/js/lib/udo-ui/resource-page.tsx`               | install-once    |

- **Regenerated** files are overwritten every run - never edit them by hand.
- **Scaffold-once** files are created once and never touched again - they are yours.

---

## PUDO: authoring the UDO in PHP

If your team lives in Laravel, the same UDO can be written as a PHP class instead of
JSONC - a **PUDO** (`{Resource}.pudo.php`). It is not a different schema: a PUDO
serializes to the identical UDO v1 document, validates against the same JSON Schema,
and feeds the same adapters. Field declarations read like a Laravel migration:

```php
<?php

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Product extends Resource
{
    protected ?string $table = 'products';   // optional; defaults to snake_case plural
    protected bool $softDeletes = true;
    protected string $writes = 'open';       // 'open' | 'readonly' | 'custom'
    // protected string|false|array|null $tenant = false;   // opt out of the project tenant key

    public function fields(Blueprint $table): void
    {
        $table->string('title')->required()->max(255);

        $table->string('slug')->required()->format('slug')->max(255)->unique();

        $table->decimal('price', precision: 10, scale: 2)
            ->format('currency')->required()->min(0);

        $table->enum('status', ['draft', 'published', 'archived'])
            ->required()->default('draft');

        $table->foreignId('category_id')->required()
            ->references('categories.id')->cascadeOnDelete()
            ->displayField('name');

        $table->dateTime('published_at')->nullable()->index();

        $table->index(['status', 'published_at']);   // composite index
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('tags', 'Tag')->pivot('product_tag');
        $relations->hasMany('reviews', 'Review');
    }

    public function controller(): string|Controller
    {
        return Controller::auto()
            ->eagerLoad('category')
            ->defaultSort('-created_at')
            ->pageSize(50);
    }
}
```

Every CLI command accepts either format:

```bash
udo validate udo/Product.pudo.php
udo gen      udo/Product.pudo.php
udo migrate  udo/Product.pudo.php
```

How it works: the CLI evaluates the file with your `php` binary (PHP 8.1+ required on
PATH), the class serializes itself to the canonical JSON document, and everything
downstream is shared with the JSONC path. The "facts, not code" rule still applies -
the class body is a declaration, not a place for logic.

The full vocabulary maps 1:1 onto the JSONC syntax:

- Document knobs are properties: `$resource` (defaults to the class name), `$table`,
  `$timestamps`, `$softDeletes`, `$transformer`, `$request`, `$factory`, `$tenant`,
  `$writes`, `$controller` (`'auto'` or `'custom'`; a `controller()` method wins), `$nav`, and `$appends` (computed accessors: `['has_password' => 'boolean', 'display_name' =>
  ['type' => 'string', 'nullable' => true]]` - the accessor bodies live in your model
  extension; the declared type flows to the API Resource and the frontend Shape; an
  array entry may add `'values'` and `'inResource' => false`), `$resourceFields`
  (values the resource adds: a type string, or `['type' => 'list', 'of' => 'string']`
  and `['type' => 'object', 'fields' => [...]]` at any depth) and `$typeOnly`.
- One `Blueprint` method per primitive type (`string`, `text`, `decimal`,
  `foreignId`, ...) plus the `enum($name, [...])` convenience. Field modifiers mirror
  the JSON properties: `required()`, `nullable()`, `unique()`, `index()`,
  `default()`, `max()`, `min()`, `length()`, `precision()`, `scale()`, `values()`,
  `references()`, `onDelete()` (or `cascadeOnDelete()` etc.), `displayField()`,
  `label()`, `hidden()` (kept out of API output and the read Shape, still writable,
  for secrets), `cast()` (override the inferred Eloquent cast, e.g. `'hashed'`,
  `'encrypted'`), `belongsTo('reviewer')` or `belongsTo(false)` (name or drop the
  relation a foreign key implies), `inResource(false)`, `rules()`, `skipRules()`,
  `widget()`, `help()`, `placeholder()`, `displayFormat()`.
- Composite indexes: `$table->index([...])` / `$table->unique([...], name: ...)`.
- Relationships: `$relations->hasOne(...)`, `hasMany`, `belongsToMany`, `morphMany`,
  `morphTo`, with `foreignKey()`, `localKey()`, `pivot()`, `morphName()` modifiers,
  and `models('Article', 'Video')` on a `morphTo`. A `belongsToMany` also takes
  `pivotColumns(fn (Blueprint $t) => ...)`, `pivotTimestamps()`,
  `pivotOwnedElsewhere()` (`migration: false`), `pivotMigration()`
  (`migration: true`), `pivotKeys('follower_id', 'followed_id')` and
  `syncVia('payload', 'endpoint')` (the write paths).
- Views: override `views(Views $views)` and call `$views->form(...)`,
  `$views->table(...)`, `$views->card(...)` with named arguments.

See [`examples/Article.pudo.php`](examples/Article.pudo.php) for a full-surface tour
(the PHP twin of the annotated JSONC example above) and
[`examples/Product.pudo.php`](examples/Product.pudo.php) for the PHP twin of
[`examples/Product.udo.json`](examples/Product.udo.json).

For IDE autocomplete inside a Laravel project, point composer's dev autoload at the
runtime that ships with udo-gen (the classes are only needed while authoring; nothing
PUDO-related runs in your app):

```jsonc
// composer.json
"autoload-dev": {
  "psr-4": { "Pudo\\": "node_modules/udo-gen/php/src/" }
}
```

---

## Syntax reference

### Field types

```
string  text  longText  mediumText
integer  bigInteger  tinyInteger  smallInteger
unsignedInteger  unsignedTinyInteger  unsignedSmallInteger  unsignedBigInteger
decimal  float  double
boolean
date  dateTime  timestamp  time
json  uuid  foreignId  binary
```

### Formats (semantic flavour -> UI widget + validation defaults)

`email`, `url`, `slug`, `uuid`, `ipAddress`, `password`, `phone`, `currency`,
`percent`, `richText`, `markdown`, `color`.

### Document properties

`udoVersion` (required), `resource` (required), `fields` (required), `typeOnly`,
`table`, `timestamps`, `softDeletes`, `indexes`, `controller`, `transformer`,
`request`, `factory`, `tenant`, `writes`, `routeKey`, `reference`, `nav`,
`relationships`, `appends`, `resourceFields`, `views`.

### Field properties

`type` (required), `format`, `required`, `nullable`, `unique`, `index`, `default`,
`max`, `min`, `length`, `precision`, `scale`, `values` (enum), `references`,
`onDelete`, `displayField`, `label`, `hidden`, `cast`, `belongsTo`, `inResource`, `renamedFrom`, `validation` (`backend` / `frontend` / `skip`),
`ui` (`widget` / `help` / `placeholder` / `format`).

### Relationship types

`hasOne`, `hasMany`, `belongsToMany`, `morphTo`, `morphMany`. `belongsTo` is
inferred from any `foreignId` field - never declare it.

`morphTo` is the child side of a `morphMany`. Declare the two morph columns as
fields; Laravel reads `{morphName}_type` and `{morphName}_id`:

```jsonc
// Comment.udo.json - comments that can belong to an Article, a Video, ...
"fields": {
  "body":             { "type": "text", "required": true },
  "commentable_type": { "type": "string", "required": true },
  "commentable_id":   { "type": "unsignedBigInteger", "required": true }
},
"relationships": {
  "commentable": { "type": "morphTo", "model": "Comment", "morphName": "commentable" }
},
"indexes": [{ "columns": ["commentable_type", "commentable_id"] }]
```

For the full authoring guide (conventions, validation escape hatches, anti-patterns),
see [`skills/udo-author/SKILL.md`](skills/udo-author/SKILL.md). The locked v1 design
(every construct, every generator, the write modes and URPC) is in
[`docs/SPEC.md`](docs/SPEC.md).

## Repo layout

```
src/         TypeScript source for the CLI and generators
schema/      JSON Schema for the UDO format (udo-v1.schema.json) and the
             project config (udo-config.schema.json)
php/         PUDO runtime (Pudo\* classes) + evaluator for .pudo.php files
templates/   Eta templates, one per artifact
examples/    Worked example UDOs (both .udo.json and .pudo.php)
skills/      The udo-author skill (full authoring guide)
tests/       Vitest suite
bin/         Shell entry point (udo -> dist/cli.js)
```

## Development

```bash
pnpm install
pnpm build       # tsc -> dist/
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
pnpm docs:api    # regenerate docs/API.md from src/types.ts
```

## Status

**Pre-alpha.** The v1 schema and generators exist and are tested; ergonomics and docs
are still settling. See the [roadmap](TODO.md).

## License

[MIT](LICENSE)
