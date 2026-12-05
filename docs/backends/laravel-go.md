# The `laravel-go` backend

Generates a Laravel Go API (go.laravel.com v0.1.1, `laravel/go-framework`)
from a UDO. Select it with `udo gen <path> --backend laravel-go` or
`"backend": "laravel-go"` in `udo/config.json`.

The generated API answers the HTTP contract in [`docs/WIRE.md`](../WIRE.md)
exactly, so the TS module, its Zod schemas, the URPC client and the `react`
and `autoform` frontends work against it unchanged. The checklist at the end
says how each item was verified.

## Project setup

Before the first `udo gen`, add the GUDO runtime to the app's `go.mod`. A
`.gudo.go` file is kept out of the build by `//go:build udo`, but `go mod
tidy` reads every build tag and fails on it without these two lines:

```
require github.com/benshawuk/udo-gen/go/gudo v0.0.0

replace github.com/benshawuk/udo-gen/go/gudo => ./node_modules/udo-gen/go
```

(`go mod edit -require=github.com/benshawuk/udo-gen/go/gudo@v0.0.0
-replace=github.com/benshawuk/udo-gen/go/gudo=./node_modules/udo-gen/go` writes
them.) `udo gen --backend laravel-go` prints a one-line hint while the app
holds `.gudo.go` files and `go.mod` lacks the `replace` (or an `ignore ./udo`).
See [`docs/authoring/gudo.md`](../authoring/gudo.md). `udo init` makes both
changes, and adds the MySQL driver below when the app's database is MySQL or MariaDB.

## Generate, then own

udo-gen keeps the machine-owned and developer-owned halves of every artifact
in separate files. Go has no inheritance, so the split is by file within one
package: a `*_udo.go` file is rewritten on every run and starts with the
standard `// Code generated ... DO NOT EDIT.` line; its sibling without the
suffix is written once and is the developer's. Developer code extends the
generated code from that file:

- a model's methods, its model hooks (`Creating`, `Updating`, ...) and the
  appended values live in `models/{model}.go`, beside the generated struct in
  `models/{model}_udo.go`. The generated code calls an appended value's
  method directly and encodes the result as the UDO types it (a `date` append
  returns a `date.Date` sent as a bare day, an instant a `time.Time`, a
  `decimal` a `numeric.Decimal` sent as a string at two places), so an append added to the UDO after the
  first run is a compile error until `models/{model}.go` declares the method;
  `udo gen` warns, printing the method to add;
- the routes and actions belong to the generated `{pkg}_udo.go`: it exports
  `Resource()`, the `routing.Resource` that `routes/api.go` registers, with
  the actions the UDO's `writes` policy routes. The developer overrides an
  action by setting a field of its `Override` variable from an `init`
  function in `handlers/{pkg}/{pkg}.go` (`Override.Store = func(r) {...;
  return udoStore(r) }`). Every action has an `Override` field and a
  generated `udo{Action}` function whatever `writes` says, so changing
  `writes` never breaks the build; only the routes follow the policy. The
  generated helpers (`udoQuery`, `udoFind`, the resource encoder) stay
  available to an override. A handler scaffold written before this design
  (exported `Index`, `Show`, ... calling `udoIndex`, ...) still builds, but
  its functions are no longer routed; `udo gen` warns, naming them, until
  they are moved into `Override` or deleted;
- a resource field's value comes from a hook in `handlers/{pkg}/fields.go`
  (see "Resource fields" below);
- `udogen/hooks/hooks.go` connects the API to the application: who is signed
  in, which tenant is current, how an API client authenticates.

A struct cannot be split across files, so fields and relationships are
declared in the UDO, not by hand.

## File map

`{model}` is the resource in snake_case (`project`), `{pkg}` the table with
its underscores removed (`projects`, `orderitems`).

| Artifact | Path | Write mode | PHP counterpart |
| --- | --- | --- | --- |
| `go-runtime` | `udogen/udogen_udo.go` | regenerate (same for every resource) | Laravel itself |
| `go-hooks` | `udogen/hooks/hooks.go` | scaffold-once | the tenancy trait, `auth()->id()`, the guard |
| `go-model` | `models/{model}_udo.go` | regenerate (plans its warnings) | `model-base` |
| `go-model-extension` | `models/{model}.go` | scaffold-once | `model-extension` |
| `go-migration` | `database/migrations/{ts}_create_{table}_table.go`, plus `migrations.go` and the UDO snapshot | create-once (custom), registry patched | `migration` |
| `go-forms` | `handlers/{pkg}/forms_udo.go` | regenerate; `request: "custom"` keeps only the relation endpoints' bodies, and opts out when there are none | `form-request` |
| `go-resource` | `handlers/{pkg}/resource_udo.go` | regenerate; `transformer: "custom"` opts out | `transformer` |
| `go-factory` | `database/factories/{model}_udo.go` | regenerate; `factory: false` opts out | `factory` |
| `go-handlers` | `handlers/{pkg}/{pkg}_udo.go` | regenerate; `controller: "custom"` opts out and removes a stale one (`DELETE`) unless `{pkg}.go` still uses it | `controller-base` |
| `go-handlers-extension` | `handlers/{pkg}/{pkg}.go` | scaffold-once; `controller: "custom"` opts out | `controller-extension` |
| `go-fields` | `handlers/{pkg}/fields.go` | scaffold-once, only with `resourceFields`; `transformer: "custom"` opts out; warns with the hooks to add | `{R}Resource` over `{R}ResourceBase` |
| `go-routes` | `routes/api.go` | idempotent sentinel-delimited patch (finalize) | `routes` |
| `go-pivot-migration` | `database/migrations/{ts}_create_{pivot}_table.go`, plus `migrations.go` | create-once (custom), once both tables have a create migration; see docs/SPEC.md 3.3 | `pivot-migration` |
| `go-migration-change` | `database/migrations/{ts}_{change}.go`, plus `migrations.go` | written by `udo migrate` | `migration-alter` |

There is no `lang` artifact: Laravel Go ships Laravel's English validation
lines, which are the 422 messages of WIRE section 8.4. The one message it
words differently (`date_format`, which would name the Go layout) is set on
the rule.

Opting out of `go-forms` or `go-resource` means writing the same names by
hand in the handler package: `Store{R}`/`Update{R}` with `Rules`, `fill` and
`values`, and `{model}Resource(m *models.{R}, relations bool) []byte`. A
custom resource keeps that signature even when the UDO declares
`resourceFields`: they then only describe what it must send.

A type-only description (`typeOnly: true`) writes no Go at all: the app owns
that model, its table and its endpoints. A relation to it is declared once
`models/` holds a struct of that name, as for any model udo gen did not
write, and its related form is whatever that model encodes (give it a
`MarshalJSON` that writes the columns, then the appended values). The
skeleton's auth `User` (models/user.go, its table made by the skeleton's
users migration) is such a model: a `User` UDO that is not type-only is
refused, since udo gen would declare the struct a second time.

### Resource fields

A UDO's `resourceFields` are values the API resource sends that are neither
columns nor appended values (`can_edit`, `watchers`). With any, the
generated resource takes the request and can fail:

```go
func projectResource(r *web.Request, m *models.Project, relations bool) ([]byte, error)
```

It writes them after the appended values and before the timestamps, each
from a hook the developer writes in `handlers/{pkg}/fields.go`, which udo gen
scaffolds once with a stub per field:

```go
func fieldCanEdit(r *web.Request, m *models.Project) (bool, error) {
	var value bool

	return value, errors.New("udo: Project.can_edit is not written yet")
}
```

A hook's error fails the request as any server error does (500, JSON
`message`), so an unwritten stub cannot pass for a value. The resource calls
each hook by name, so a field the UDO gains after the scaffold is a compile
error (`undefined: fieldNextReviewOn`), and `udo gen` prints the stub to add;
a hook whose field was removed is named as no longer called. Without
resource fields the resource keeps its old signature, so no hand-written
caller breaks.

| Value | Go type |
| --- | --- |
| `boolean` | `bool` |
| integer types | `int64` |
| `float`, `double` | `float64` |
| string types, `uuid`, `time`, `binary`, `decimal` (its text), an enum of strings | `string` |
| `date` | `date.Date`: a civil day, encoded bare (`2026-04-01`) |
| `dateTime`, `timestamp` | `time.Time`, encoded as a WIRE instant |
| `json` | `any`, through `encoding/json` |
| `list` of V | `[]V`, `[]` when empty; nullable: a nil slice is `null` |
| `object` | a struct `{model}{Field}` in `resource_udo.go` (`projectWatchers`), whose `MarshalJSON` writes the declared keys in order; a nested object is `{model}{Field}{Key}` |

A nullable scalar or object is a pointer. A `date` is a `date.Date` rather
than the spec's `time.Time`: a day-only value must never pass through an
instant, which a time zone can move to the day before.

### `inResource` and `belongsTo`

A field or append with `inResource: false` is left out of
`{model}Resource` and kept in the model's `MarshalJSON`, the related form a
loaded relation is written in. When some appends are left out, the model
gains `UdoResourceAppends`, which the resource calls instead of
`UdoAppends`.

A `foreignId` with `belongsTo: "reviewer"` declares its relation under that
name (`Reviewer *User` with `belongs_to,foreign_key=reviewed_by`), keyed
`reviewer` in the resource and loaded by `eagerLoad: ["reviewer"]`;
`belongsTo: false` declares none.

### The runtime (`udogen`)

The generated code depends on one small package udo gen copies into the app,
`udogen`. It holds what the contract needs and Laravel Go does not do the
Laravel PHP way by itself:

- the resource value encoders (`Day`, `Instant`, `Decimal`, `JSONValue`, ...)
  and an `Object` writer that keeps key order;
- `JSON` and `TimeOfDay` column types, so a json column keeps its text (and
  key order) and a time column reads as `HH:MM:SS` on every database;
- `Related`, `One`, `Many` and `WithPivot`, which encode a related row as
  Eloquent's `toArray()` does whether or not udo gen wrote its model;
- `Paginate`, the `JsonResource::collection($paginator)` envelope with
  `meta.links` and Laravel's `UrlWindow`, and `Page`, PHP's
  `FILTER_VALIDATE_INT` reading of `?page=`;
- `SearchTerm`, `SearchPattern`, `SearchMatch` and `PaginateSearch`, the
  `?q=` search of a UDO's `controller.search` columns (docs/WIRE.md section
  10.1): the term trimmed as Laravel's middleware leaves it, the LIKE pattern
  with `\`, `%` and `_` escaped, `lower(column) like lower(?)` (with
  `collate utf8mb4_bin` on MySQL and MariaDB), and the page links carrying
  the term. Under `paginate: false` the generated `udoIndex` answers
  `{"data": [...]}` and declares no `udoPerPage`;
- `Ptr`, which a factory uses to fill the first, nullable column of an
  `exclusive` group (the others stay nil);
- `Invalid`, the 422 body with `message` before `errors`;
- the rules Laravel has and Laravel Go lacks or words differently:
  `NotNull` (a present `null` on update fails the field's type rule),
  `Boolean` (Laravel's six values only), `Date` (a day, a date and time, or an
  instant), `Array`, `ExistsInTenant` and `WhenUUID`, and `ExistsRelated`,
  a relation write's check of a related id, which keeps an `ownedBy` model
  (its `UdoOwnedBy` method) to the current user's rows, and `OwnRows`, which
  does the same for every belongsToMany's eager load and a relation write's
  answer;
- `Attach`, a relation write's attach, which never detaches;
- `Hash`, Laravel's `hashed` cast on write;
- `NotFound`, `Message`, `RouteKey`, `Now`.

## Type mapping

| UDO type | Model field (nullable: pointer) | Schema column | Input type and type rule | JSON (resource) |
| --- | --- | --- | --- | --- |
| `string` | `string` | `table.String(c)` (`.Length(n)` from `length`) | `*string`, binder `string` | string |
| `text`, `mediumText`, `longText` | `string` | `Text`, `MediumText`, `LongText` | `*string`, binder `string` | string |
| `integer`, `bigInteger`, `tinyInteger`, `smallInteger` | `int64` | `Integer`, `BigInteger`, `TinyInteger`, `SmallInteger` | `*int64`, binder `integer` | number |
| `unsigned*` | `int64` | the same with `.Unsigned()` | `*int64`, binder `integer` | number |
| `foreignId` | `int64` | `ForeignID(c)`, `.References(t)` and `onDelete` when `references` | `*int64`, binder `integer`; `rule.Exists` or `udogen.ExistsInTenant` | number |
| `decimal` | `numeric.Decimal` | `Decimal(c, precision ?? 8, scale ?? 2)` | `*numeric.Decimal`, binder `numeric` | `udogen.Decimal`: string at `scale`, half away from zero |
| `float`, `double` | `float64` | `Float`, `Double` | `*float64`, binder `numeric` | number |
| `boolean` | `bool` | `Boolean` (tinyint(1) on MySQL/MariaDB) | untyped, `udogen.Boolean` | `true`/`false` |
| `date` | `date.Date` | `Date` | untyped, `udogen.Date` | `"YYYY-MM-DD"` |
| `dateTime`, `timestamp` | `time.Time` | `DateTime`, `Timestamp` | untyped, `udogen.Date` | `udogen.Instant`: UTC, six fraction digits, `Z` |
| `time` | `udogen.TimeOfDay` | `Time` | untyped, `rule.DateFormat("15:04:05")` worded `H:i:s` | `"HH:MM:SS"` |
| `json` | `udogen.JSON` (raw text; nil is NULL) | `JSON` (`json` on PostgreSQL) | untyped, `udogen.Array`; stored from the raw request text | PHP's `json_decode`/`json_encode`: `{}` becomes `[]` |
| `uuid` | `string` | `UUID` (`uuid` on PostgreSQL, `char(36)` on MySQL/MariaDB) | untyped, `rule.UUID` | string as stored |
| `binary` | `[]byte` | `Binary` | `*string`, binder `string` | string (mark it `hidden`) |

A field with a database `default` is a pointer tagged `db:"{column},default"`,
so an omitted value takes the database default on create. Every field
carries an explicit `db` tag. `created_at`, `updated_at` and `deleted_at`
are `*time.Time`, as `Timestamps()` and `SoftDeletes()` make the columns
nullable: a row inserted raw, by a seeder or by a PHP app sharing the
database answers `null` there, as PHP does. Laravel Go stamps them.

`cast`: `hashed` (on a string or text field) stores a bcrypt hash made with
the app's `BCRYPT_ROUNDS` on store and update, keeping a value that already
is a bcrypt hash, as Laravel's cast does; factories fill it with the hash of
`password`. `encrypted` (string or text) makes the model field a
`crypt.Encrypted[string]`, encrypted with `APP_KEY` at rest and read back in
plain text; give it a `text` column, as Laravel advises, since the
ciphertext outgrows a short string. The cast a type already has (`boolean`,
`datetime`, `array`, `decimal:N`, ...) is accepted. Any other cast stops
generation with an error naming the field: ignoring it would store or answer
something other than PHP does.

Rules follow the generated FormRequest's order (WIRE 8.1): lead
(`rule.Required` on create; `validation.Sometimes[*T]` plus `udogen.NotNull`
on update), type, format (`rule.Email`, `rule.URL`, `rule.UUID`, `rule.IP`,
`rule.Regex` for a slug), `rule.Size`/`Max`/`Min`, `rule.In(values...)`,
`rule.Exists` (with `.Where("deleted_at", nil)` when the parent model
soft-deletes; PHP's bare `exists:` does not, so this is stricter), the
`validation.backend` extras, the tenant-scoped existence check, and
`rule.Unique(table, column)`, with `.Ignore(id)` on update. On a uuid field
`unique` and `exists` are wrapped in `udogen.WhenUUID`, so they run only once
the uuid rule passes: PostgreSQL's `uuid` type answers any other text with an
error. Extras
with a Laravel Go twin (`email`, `url`, `uuid`, `ulid`, `ip`, `ipv4`, `ipv6`,
`alpha`, `alpha_num`, `alpha_dash`, `ascii`, `lowercase`, `uppercase`,
`hex_color`, `json`, `min`, `max`, `size`, `in`, `not_in`, `regex`, `exists`,
`unique`, `starts_with`, `ends_with`, `digits`) are translated; any other is
written as a comment in the form, to be added by hand. `unique:{own
table},{column}` becomes the ignoring `rule.Unique`, as in PHP.

Relations: an implied `belongsTo` for each `foreignId` that `references` a
table, and the declared `hasOne`, `hasMany`, `belongsToMany` (`table=` from
`pivot`) and `morphMany` (`name=` from `morphName`), as `model:"..."` tagged
fields. A relation is declared only when its model exists under `models/`
when udo gen runs (or is the resource itself), so the app always builds.
Every relation and `eagerLoad` entry it leaves out is a plan warning
(printed by the CLI) and a line in the model's comment, saying to generate
the related UDO and run `udo gen` on this one again; until then index and
show answer without that key. Generating UDOs in dependency order (parents
first) avoids the second run. udo gen does not read sibling UDO files to
resolve a model that does not exist yet: the adapter is handed one UDO, and
a relation to a model that is not in `models/` would not compile.

- `morphTo` is never generated: Laravel Go models it as an interface.
- `morphMany` is generated only when the related model, hand-written, has a
  matching `morph_to` field (Laravel Go panics on any query of a
  `morph_many` without one). udo gen never writes `morph_to`, so for a
  generated child the relation is left out with a warning, and naming it in
  `eagerLoad` warns too.
- A dotted (nested) `eagerLoad` entry (`members.badges`) is not supported
  yet: it is left out with a warning that says so. Load `members` and read
  `badges` from the related resource's own API.
- Related rows are filtered as the related model's PHP global scopes filter
  them. A soft-deleting udo-gen model declares a `WithoutTrashed` scope
  method, and every relation to it carries `scope=WithoutTrashed`, so a
  soft-deleted child is left out and a soft-deleted `belongsTo` parent loads
  as `null`. The generated index and show load `eagerLoad` through
  `udoWith`, which also keeps a related model with the tenant column to the
  current tenant's rows (none when there is no current tenant), and leaves
  out soft-deleted rows of a hand-written model with a `deleted_at` column.
- A `belongsToMany` relation's element type is a generated
  `{Resource}{Relation}Row`, the related model plus its join row, so each
  related row carries the WIRE 5.3 `pivot` object with the two pivot keys
  (`{parent}_id`, `{related}_id`). When the UDO declares pivot columns or
  timestamps, the join row is a named `{Resource}{Relation}Pivot` struct
  holding them too, typed as model fields of their type are, with a
  `MarshalJSON` that encodes each by type (a `date.Date` bare, a `*bool`
  as `true`/`false`, the timestamps as instants), after the two keys.
- A related object is encoded by `udogen.Related`: a udo-gen model's own
  `MarshalJSON`, written as Eloquent's `toArray()` (every column but the
  hidden ones, a `date` as a bare day, other dates as instants, appended
  values, loaded relations); any
  other model (the skeleton's `User`, a hand-written one) field by field the
  same way, so its `time.Time` values are WIRE instants with six digits, not
  Go's default format.

## Tenancy and `ownedBy`

The PHP adapter applies a configured trait; the Go equivalent is the
developer-owned `udogen/hooks` package, scaffolded once:

```go
func User(r *web.Request) (*models.User, error)   // the API request guard
func CurrentUser(r *web.Request) (int64, bool)     // the ownedBy key
func CurrentTenant(r *web.Request) (int64, bool)   // the tenant key
```

- A tenant-scoped resource (the tenant key resolves as in SPEC section 5.2)
  filters every query by `CurrentTenant`, stamps it on store, and leaves the
  key out of the forms. With `tenant.parentValidation` on (the default),
  each `foreignId` that `references` a table is checked by
  `udogen.ExistsInTenant`, which looks the parent up in its table, leaving
  out a soft-deleted row when the table has `deleted_at`, and, when that
  table has the tenant column, in the current tenant only: a parent in
  another tenant or soft-deleted fails with `The selected {attribute} is
  invalid.`, as PHP's query through the parent model does. Off, the
  plain `rule.Exists` applies.
- An `ownedBy` resource filters by `CurrentUser`, stamps it on store, leaves
  the column out of the forms, and answers 404 for another user's row.
- With no current tenant a tenant-scoped resource answers 403; with no
  signed-in user an `ownedBy` resource answers 401. WIRE leaves both open.
- The tenant key and the `ownedBy` column must be integer keys
  (`foreignId`); udo gen refuses anything else.

`CurrentUser` defaults to `models.CurrentUser(r)`, the user Laravel Go
authenticated, and to a guest on a route no guard runs on (no
`routes.middleware`), where Laravel Go's `auth.User` would panic. The
relation writes and eager loads call it only for a relation to an owned
model (`udogen.OwnRowsOf`, `ExistsRelated`, `Sync` take it as a function),
so a project without authentication serves every other relation. The guest
check lives in the hook, not the generated code, since a hook may know the
user another way: a `hooks.go` scaffolded before it had the check calls
`models.CurrentUser(r)` straight away, which panics on an unguarded route, so
add `if auth.ID(r) == "" { return 0, false }` to it by hand. `CurrentTenant` defaults to none, so a tenant-scoped project
fills it in. No `udo/config.json` key was needed: `tenant.key` and
`tenant.parentValidation` work as for PHP, and `tenant.trait` is ignored.

### `routes.middleware`

The routes go in one sentinel-delimited block at the end of `func API` in
`routes/api.go`, one `route.Resource("{path}", {pkg}.Resource())` call per
resource. The handler package's `Resource()` holds the actions and the route
parameter, so the line never changes with `writes`. Switching a resource to
`controller: "custom"` takes its line out of the block. The block records
the imports udo gen added to the file (`// udo-gen imports: ...`), and one
it added is removed once nothing in the file uses it (a change of
`routes.middleware`, a resource gone custom); a block written before that
record is treated the same for the handler, hooks and framework middleware
imports udo gen could have added. The block is placed by comment- and
string-aware brace matching, so a one-line `func API(...) {}` works. With `routes.middleware` the block is wrapped in
`route.Middleware(...).Group(...)`:

- `auth`, `auth:sanctum`, `auth:api` (any `auth:*`) become
  `auth.Via(hooks.User)`. Laravel Go API routes have no session and the
  framework has no built-in token guard, so `hooks.User` is where the app
  says how an API client signs in; a request it can't sign in gets
  `401 {"message": "Unauthenticated."}`. (`auth.Authenticate{}` alone panics
  on an API route without a guard.)
- An entry holding `{` or `(` is a Go expression, used verbatim
  (`"middleware.Throttle{...}"`); a framework package it names is imported.
- Any other entry is an error naming it.

Without `routes.middleware` the block is unwrapped and udo gen warns, as the
PHP adapter does. A route already registered outside the block is left where
it is.

## Route keys and issued references

With `routeKey` (SPEC section 3.7, docs/WIRE.md sections 2.3 and 8.6) the
generated model declares `RouteKeyName()`, so `urls.Route` builds member
URLs from the key, and `udoFind` and `udoShow` look the row up by
`r.PathValue(param)` on that column through `udoQuery`, so a numeric id, or
a key outside the tenant, owner or soft-delete scope, answers 404. The
update form has no field for the key, and a `unique` rule on update ignores
the row by its key (`.WhereGroup(... q.Where(key, "<>", key))`) instead of
`.Ignore(id)`.

An issued reference (`format: "reference"`) is absent from both forms.
`udoStore` fills the row, then inserts it inside
`db.TransactionWithAttempts(r, 5, ...)`, calling the generated
`udoIssueReference(ctx[, tenant])` first:

- tenant-scoped: `select {codeColumn} from {tenant table} where {key} = ?`
  with `for no key update` on PostgreSQL (so inserts into the tenant's other
  child tables, which take a key-share lock on the tenant row, are not
  blocked) or `for update` on MySQL and MariaDB (which have no weaker
  exclusive row lock, so a concurrent foreign-key insert under the same
  tenant waits for the issue to commit) locks the tenant's row and reads its
  code (project config `tenant.codeColumn`, default `code`; `udogen/hooks` is
  not involved, so an existing `hooks.go` needs no change); then
  `select max(...)` over the tenant's rows, soft-deleted ones included, with
  `for update` on MySQL and MariaDB: a locking read sees the latest committed
  rows, where a plain read in a REPEATABLE READ transaction that has already
  read would see its older snapshot;
- otherwise: `lock table ... in share row exclusive mode` on PostgreSQL, or
  `select max(...) ... for update` on MySQL and MariaDB, over the whole table.

When the store opens the outermost transaction (`db.From(r).InTransaction()`
is false) on PostgreSQL, its first statement is `set transaction isolation
level read committed`, so the max is read after the lock is granted whatever
the server's default isolation. Nested in a caller's REPEATABLE READ or
SERIALIZABLE transaction it keeps the caller's snapshot (WIRE 8.6).

The year is the UTC year of `date.Now(ctx)`, so a test's frozen clock
applies. The live suite replays the route-key exchanges and fires 8 parallel
stores at a served app for one tenant and for the table-locked resource, on
both databases.

## `udo migrate` on Go

Laravel Go migrations are forward-only functions registered in
`database/migrations/migrations.go`'s `var All = []db.Migration{...}`. The
`migrate` hook writes one migration per table change, because MySQL and
MariaDB commit each DDL statement as it runs and a file that failed half way
could not be rolled back:

1. each rename (`renamedFrom`) as `table.RenameColumn(from, to)`; for a
   constrained `foreignId` the old foreign key is dropped first and re-added
   under the new column's conventional name, so a later drop finds it,
2. each added field, with its index and foreign key,
3. each removed field (`DropForeign` first for a constrained key, then
   `DropColumn`),
4. each changed field as a stop-the-line migration: a `TODO(udo-gen)` comment
   with the suggested `.Change()` call, and a body that returns an error, so
   `migrate` stops until the ALTER is written by hand rather than recording
   a change it never made. The CLI prints the same warning as the PHP
   adapter.

Files are timestamped by the run clock, a second apart in that order, and
always after the newest migration already in `database/migrations` (Laravel
Go runs migrations in name order). A create migration is stamped the same
way, except that when an existing create migration has a foreign key to the
new table (its UDO was generated first), the new one is stamped a second
before the earliest such dependant, so the referenced table is created
first. Each is appended to `migrations.All` once. There is no down step. The CLI
writes the snapshot after the hook. Run `udo gen` afterwards to regenerate
the model, forms and resource.

## Running the generated code

The app needs the MySQL driver for MariaDB/MySQL: add `mysql.Driver`
(`go.laravel.com/db/mysql`) to `Drivers` in `bootstrap/app.go` and run
`go mod tidy` (`udo init --database mariadb` adds the driver). Then `laravel migrate` (or `go run . migrate`) and `go run .
serve`.

Point `DATABASE_URL` at MariaDB with the `mariadb://` scheme
(`mariadb://user:password@host:3306/db`): `mysql://` selects the MySQL
dialect, whose SQL differs from MariaDB's.

## Database compatibility

**Live-verified** (`tests/backends/go/live.test.ts`, `UDO_LIVE_GO=1`) on
PostgreSQL 17 and on MariaDB 11.8.2, the same app and code on both: the
create migrations of the wire fixture and all nine corpus UDOs; every one of
the 18 exchanges in `tests/fixtures/wire/exchanges.json`, status and body
compared as JSON values with keys in order, the clock frozen and the database
reseeded per exchange; the extra checklist checks below; the generated URPC
client against the served app; and `udo migrate` for an added and a renamed
field, migrated again, the renamed column read back.

**MySQL is not live-verified** (no server was available). The MySQL rules are
handled in code:

- no `RETURNING` in generated code: writes go through `model.Create` and
  `model.Update`, which Laravel Go reads back per driver (PostgreSQL returns
  rows; MariaDB and MySQL re-read by key);
- no partial indexes, `jsonb`, concurrent index builds or native UUID binding:
  UUIDs are bound as strings (`char(36)` on MySQL/MariaDB);
- every index and foreign key name is at most 63 characters (PostgreSQL's
  limit, inside MySQL's 64): a longer conventional name is cut and suffixed
  with eight hex digits of its SHA-1, so it is deterministic and distinct; a
  hand-chosen index `name` over 64 characters is refused;
- utf8mb4 key length: an index whose columns need more than InnoDB's 3072
  bytes (four bytes a character, a `string` column counted at its `length`,
  255 by default) stops generation with an error;
- a `default` on a `text`, `json` or `binary` column is always emitted:
  Laravel Go writes it as the expression default `DEFAULT ('x')` on MySQL
  and MariaDB, which MySQL 8.0.13 and later accept;
- booleans are `tinyint(1)` and are scanned into Go `bool`, so they encode as
  `true`/`false`;
- enums are validation only (`rule.In`): no database `ENUM` or check
  constraint is generated, so the databases' differences there do not arise.

### Time zones and precision

What Laravel Go does, read from `db/mysql` and the schema grammar:

- it writes every `time.Time` in UTC and reads times back in UTC. The MySQL
  driver opens each connection with `parseTime=true`, `loc=UTC` and session
  `time_zone='+00:00'`, whatever the server's zone (the MariaDB here runs at
  -03);
- `Timestamp` and `DateTime` columns are `datetime(6)` on MySQL/MariaDB (never
  `TIMESTAMP`) and `timestamp(6) without time zone` on PostgreSQL;
- times are truncated, not rounded, to the connection's precision,
  microseconds by default (`DB_TIME_PRECISION`).

The JSON is always the WIRE instant, in UTC with six digits. Laravel PHP
writes whole seconds, into `TIMESTAMP` columns for `timestamps()`, in the app
timezone. To match it byte for byte set `DB_TIME_PRECISION=0`. Sharing a
database with a PHP app that writes local app time into
`TIMESTAMP` columns under a pinned server zone: Laravel Go's `+00:00` session
reads those `TIMESTAMP` values correctly as UTC, because MySQL/MariaDB store
`TIMESTAMP` in UTC and convert by session zone. A `DATETIME` column that PHP
filled with local wall-clock time would be read as UTC and be off by the
offset, so keep such columns UTC or convert them first.

### Known differences

- The 404 body is `{"message": "Not Found."}` for every cause (WIRE leaves the
  text open and asks not to leak class names).
- PATCH or PUT on a row the API can't see answers 404 before validating; PHP
  validates the body first for an `ownedBy` row.
- An instant sent with a non-zero offset is converted to UTC, as WIRE section
  11 recommends; PHP keeps the wall-clock time.
- On create, a field that is nullable and has a database default, sent as an
  explicit `null`, takes the default: Laravel Go's `model.Create` leaves out
  a `,default` field holding nil. PHP stores `NULL`.
- On create, an omitted field that is neither required nor nullable and has
  no default is written as Go's zero value; PHP fails with 500 (outside the
  contract).
- MySQL's native `JSON` type re-orders object keys, on PHP too; PostgreSQL
  (`json`) and MariaDB keep them.
- PostgreSQL's `uuid` lower-cases a UUID, on PHP too.

## WIRE checklist

All verified live on PostgreSQL 17 and MariaDB 11.8.2 unless marked unit.

| Item | Status | How |
| --- | --- | --- |
| WIRE-01 | passed | every route answers; `/api/projects/` reads as `/api/projects` (checklist test) |
| WIRE-02 | passed | `PUT` replays both PATCH exchanges with the same bodies |
| WIRE-03 | passed | `POST`, `PATCH`, `PUT`, `DELETE` on the readonly `ledgers` answer 405 with a JSON `message`; `writes: "custom"` takes the same path (unit) |
| WIRE-04 | passed (unit) | `controller: "custom"` writes no route and no handlers |
| WIRE-05 | passed | `show` |
| WIRE-06 | passed | `show`; the unit test also checks the encoder's key order against the fixture |
| WIRE-07 | passed (unit) | `timestamps: false` leaves out `created_at`/`updated_at`; no corpus UDO turns them off, so not live |
| WIRE-08 | passed | `show`, `index page 1`, `index page 2` |
| WIRE-09 | passed | `show` (`settings.limits`), `index page 2` (`settings`) |
| WIRE-10 | passed | `"client": null` on index and show, none on store and update; live in `TestUdoReviewFixes`: a non-null hand-written `Client` (instants with six digits), a soft-deleted or other tenant's client as `null`, the skeleton `User` as an order's customer, and a `belongsToMany` row with its `pivot` |
| WIRE-11 | passed | `index page 1` |
| WIRE-12 | passed | `index page 1`, `index page 2`, and a 20-page result: `1 .. 10, ..., 19, 20` on page 1, `1, 2, ..., 7 .. 13, ..., 19, 20` on page 10 |
| WIRE-13 | passed | `index past the last page`, `index with an invalid page reads page 1`, and an empty table (`last_page: 1`, `total: 0`) |
| WIRE-14 | passed | `index page 1` (`-starts_on`, page size 2) |
| WIRE-15 | passed | `store` (id 7, defaults filled, frozen clock) |
| WIRE-16 | passed | `store` (`"  New wharf  "`); trimming and empty-to-null are Laravel Go's own global middleware; json values are re-normalised from the raw body |
| WIRE-17 | passed | `store` (`unknown_key`, `organisation_id`, `owner_id` dropped; `secret_token` written, not read back) |
| WIRE-18 | passed | both PATCH exchanges (unchanged row keeps `updated_at`) |
| WIRE-19 | passed | `destroy`; the destroyed row then answers 404 |
| WIRE-20 | passed | `store with nothing`, `update with null for a required field` |
| WIRE-21 | passed | `store with bad values`, plus a day and an instant accepted for date and dateTime, and numbers failing the uuid, date and time type rules with their messages |
| WIRE-22 | passed | `store with nothing`, `store with bad values` |
| WIRE-23 | passed | update ignores its own row; a name held by a soft-deleted row or another tenant's row is taken; `exists` is `rule.Exists` on the table (unit) |
| WIRE-24 | passed | the six 404 exchanges and the index `total` |
| WIRE-25 | passed | `store` |
| WIRE-26 | passed | `store with bad values` (`client_id` 11 in tenant 4) |
| WIRE-28 | passed | `route key: show by reference`, `route key: destroy by reference`, `route key: index lists rows with their reference` (the route-key exchanges on PostgreSQL and MariaDB) |
| WIRE-29 | passed | `route key: a numeric id answers 404`, `route key: update by numeric id answers 404`, `route key: another tenant's reference answers 404`, `route key: a soft-deleted reference answers 404`, `issued prefix: a numeric id answers 404` |
| WIRE-30 | passed | `route key: store issues the next reference`, `issued prefix: store numbers across the table`, `route key: update ignores a sent reference` |
| WIRE-31 | passed | 8 parallel stores for one tenant and 8 for the table-locked `Invoice`, on PostgreSQL and MariaDB, issue unique, consecutive numbers |
| WIRE-32 | passed | model-types contract: `can_edit`, `next_review_on` (a bare day or `null`) and `watchers` (objects with a bare `since_on`) after `display_name`, before `created_at`, on show, every index row and store |
| WIRE-33 | passed | model-types contract: `internal_note` absent from every `Project` resource body and present in the related `Project` under `GET /api/companies/acme`; `last_seen_at` likewise for the type-only `User` |
| WIRE-34 | passed | model-types contract: a related `Project` carries `deleted_at` and ends with `display_name`; a related `User` carries `avatar_url` and no `is_admin` |
| WIRE-35 | passed | model-types contract: `reviewer` (`belongsTo` on `reviewed_by`) loads under its name, `null` and set |
| WIRE-43 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: payload: `pivot: store writes the labels and authors its body names`, `pivot: update syncs the labels it names and leaves the authors alone`, `pivot: an empty list detaches every author` |
| WIRE-44 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: endpoints: `pivot: sync makes the labels exactly the ones sent`, `pivot: attach adds labels and updates the pivot values of the ones it names`, `pivot: detach removes the labels whose ids are sent`, `pivot: detach can empty a relation` |
| WIRE-45 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another tenant's label is invalid`, `pivot: an unknown author and a non-integer id are invalid`, `pivot: an item's id that is not an integer is invalid`, `pivot: under tenancy a soft-deleted note is invalid`, `pivot: a relation that is not a list is invalid`, `pivot: a write without its list is invalid`, `pivot: an unknown related id is invalid`, `pivot: outside tenancy a soft-deleted note is read from its table, so it is linked but not answered` |
| WIRE-46 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: pivot columns are validated by their rules, in rule order` |
| WIRE-47 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another tenant's board answers 404, before its body is validated`, `pivot: a numeric id in the path answers 404, before the body is validated` |
| WIRE-48 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a model related to itself syncs through its own pivot keys`, `pivot: show loads a self relation through its own pivot keys` |
| WIRE-49 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another user's note is invalid, and is neither linked nor answered`, `pivot: an update body cannot link another user's note`, `pivot: an update body links the user's own notes, and keeps another user's`, `pivot: outside tenancy another user's note is invalid` |
| WIRE-50 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: attach with bare ids adds each id once, a repeated one too`, `pivot: sync with bare ids makes the user's notes exactly the ones sent, and keeps another user's`, `pivot: a repeated item counts once, its last values kept`, `pivot: keys an item carries beyond its pivot columns are dropped` |
| WIRE-51 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a relation write that fails after its row is written leaves neither` |
| WIRE-52 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: show loads each label's pivot values, each author's keys and only the user's own notes`, `pivot: index loads only the user's own notes`, `pivot: another user sees only their own notes on the shared board`, `pivot: a guest sees none of the notes`, `pivot: a guest links no note, and its empty sync removes none`, `pivot: a detach cannot remove another user's note`, `pivot: an empty sync removes only the user's own notes` |
| WIRE-53 | passed | `concurrentAttach` (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: eight attaches of one new note and eight of one new label at once, each 200, each linked once |
| WIRE-54 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a note's user files it on a shared shelf from the note's side, and only they see it there`, `pivot: index loads only the user's own notes through a relation the resource does not write`, `pivot: outside tenancy another tenant's shelf is invalid, and is not linked` |
| WIRE-55 | passed | `forcedRetry` (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: a trigger fails the first pivot insert of an update as a deadlock does; the retry renames the board and links its author, and the trigger fired twice |
| WIRE-56 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: outside tenancy a relation write's answer and the eager load hold only the current tenant's shelves` |
| WIRE-57 | passed | relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB, the pivot table read back through the database's own client: `pivot: outside tenancy a sync replaces only the current tenant's shelves, and keeps the link another tenant made` |
| WIRE-27 | passed | `tests/backends/go/urpc-smoke.ts`: the generated `Project.urpc.ts`, with only `configureUrpc` (base URL, `data` unwrapped), completes `list`, `listPage`, `listAll`, `get`, `create`, `update` and `remove` against the served app, and every body has `DayString`, `InstantString` and decimal-string values |

## Tests

- `tests/generate/laravel-go.test.ts` (CI, no Go or database): every corpus
  UDO and the wire fixture, key order against the fixture, the rules, scoping,
  idempotence of every patch, scaffold-once, opt-outs, `routes.middleware`,
  the registry, the migrate hook and the 63-character rule.
- `tests/backends/go/live.test.ts` (`UDO_LIVE_GO=1`): copies the pristine
  skeleton from `~/.cache/udo-gen-dev/laravel-go`, generates through the CLI,
  (with the review-fix UDOs in `tests/backends/go/harness/udo`), checks
  `gofmt -l`, `go vet` and `go build`, then migrates, replays, runs the
  review-fix regressions (`TestUdoReviewFixes`: NULL timestamps, related soft
  deletes and tenancy, pivots, foreign models, TEXT defaults, uuid
  uniqueness, the hashed and encrypted casts read raw), URPC and
  `udo migrate` on PostgreSQL (`udo_go_live_pg_*`) and MariaDB
  (`udo_go_live_my_*`, user `udo_verify`, password read from
  `~/.cache/udo-gen-dev/mariadb-udo-verify.pw`), dropping both databases and
  the app afterwards. `tests/backends/go/harness/` holds the files it adds:
  the scenario's parent tables and models, hooks returning user 7 and tenant
  3, the `display_name` append, the review-fix UDOs, and the Go tests. A
  further check generates every `examples/*.udo.json` with the corpus UDOs
  they relate to, dependants first and then in dependency order, building
  after every step and checking the warnings, then changes `writes` and adds
  an append and builds again.
- `tests/backends/go/model-types.test.ts` (`UDO_LIVE_GO=1`): the model-types
  contract (docs/specs/model-types.md section 11). It generates the
  `tests/fixtures/model-types` corpus on the skeleton with the app's own
  `User` model, table column and `GET /api/user` endpoint, builds with the
  scaffolded hooks, writes the hooks, the append and the endpoint
  (`tests/backends/go/harness/model-types/`), then on PostgreSQL
  (`udo_go_mt_pg_*`) and MariaDB (`udo_go_mt_my_*`) migrates, seeds two
  users, a company, two tags and two projects, serves the app and checks
  every body (project show and index with their relations, store, the
  company with its projects, the user, and the related users, companies and
  projects inside them) with `checkBodies` against the generated frontend
  types, in Zod and TypeScript, and checks that a wrong body fails.
