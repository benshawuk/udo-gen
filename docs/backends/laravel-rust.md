# The `laravel-rust` backend

Generates a Laravel Rust API (crate `laravel-rust` 0.1.5, imported as `laravel`, built on Axum
and Tokio) from a UDO. Select it with `udo gen <path> --backend laravel-rust` or
`"backend": "laravel-rust"` in `udo/config.json`.

The generated API answers the HTTP contract in [`docs/WIRE.md`](../WIRE.md), so the TS module,
the URPC client and the `react` and `autoform` frontends work against it unchanged. It was
checked live on PostgreSQL 17 and MariaDB 11.8 (see [Verification](#verification)).

## Project setup

`udo init` sets an app up (`udo/config.json`, the agent instructions and skill).
PostgreSQL needs nothing more; MySQL and MariaDB need laravel-rust's
`database-mysql` feature in `Cargo.toml`, which `udo init --database mariadb`
(or a `mysql://`/`mariadb://` `DATABASE_URL` in `.env`) adds. RUDO files need
nothing in the app: the evaluator builds them on its own (see
[`docs/authoring/rudo.md`](../authoring/rudo.md)).

## What it writes

Machine-owned files are rewritten on every `udo gen`; the developer owns the scaffold-once files,
which re-export the generated items and add to them. The two never share a file.

| Artifact | Path | Write mode |
| --- | --- | --- |
| `rust-runtime` | `src/udo/runtime.rs` | regenerate (the same file for every UDO) |
| `rust-hooks` | `src/udo/hooks.rs` | scaffold-once |
| `rust-model` | `src/models/generated/{snake}.rs` | regenerate |
| `rust-model-extension` | `src/models/{snake}.rs` | scaffold-once |
| `rust-factory` | `src/models/generated/{snake}_factory.rs` | regenerate (`factory: false` opts out) |
| `rust-migration` | `database/migrations/{stamp}_create_{table}_table.rs` | create-once (`--force` re-emits in place), plus `udo/.snapshots/{R}.snapshot.json` |
| `rust-input` | `src/http/handlers/generated/{table}_input.rs` | regenerate (`request: "custom"` keeps only the relation endpoints' bodies, and opts out when there are none) |
| `rust-resource` | `src/http/handlers/generated/{table}_resource.rs` | regenerate (`transformer: "custom"` opts out) |
| `rust-fields` | `src/http/handlers/{table}_fields.rs` | scaffold-once, only when the UDO declares `resourceFields` (`transformer: "custom"` opts out) |
| `rust-handlers-base` | `src/http/handlers/generated/{table}.rs` | regenerate (`controller: "custom"` opts out) |
| `rust-handlers` | `src/http/handlers/{table}.rs` | scaffold-once (`controller: "custom"` opts out) |
| `rust-modules` | `src/lib.rs`, `src/udo/mod.rs`, `src/models/mod.rs`, `src/http/handlers/mod.rs` | idempotent patch |
| `rust-modules` | `src/models/generated/mod.rs`, `src/http/handlers/generated/mod.rs` | regenerate: a manifest of the directory |
| `rust-routes` | `src/routes/udo.rs` | udo-gen's own file, one sentinel-delimited entry per resource |
| `rust-routes` | `src/routes/mod.rs`, `src/routes/api.rs` | idempotent patch (`pub mod udo;`, and a first-line call to `crate::routes::udo::routes`) |
| `rust-pivot-migration` | `database/migrations/{stamp}_create_{pivot}_table.rs` | create-once, once both tables have a create migration; see docs/SPEC.md 3.3 |
| `rust-migration-alter` | `database/migrations/{stamp}_{change}.rs` | written by `udo migrate` |

The frontend files are the shared TS layer's, exactly as with the PHP backend.

A type-only description (`typeOnly: true`, docs/specs/model-types.md) writes no Rust at all: no
model, migration, resource, handlers or routes, and no module lines. Its model is the app's own
(the skeleton's auth `User`, say). A generated relation that targets it needs two things from
that hand-written model: `impl TenantScope for {Model} {}` (the scaffolded hooks already have it
for the skeleton's `User`), and, for the related form the types promise, a
`#[serde(into = "crate::udo::runtime::RelatedForm")]` with its own `From<{Model}> for RelatedForm`
(below). Without the second, a loaded relation is the model's derived `Serialize`.

Before it writes anything, the first artifact (`rust-preflight`) checks what would stop the run
part-way and fails with a message instead: an unsupported `cast`, a tenant key or `ownedBy`
column that is not an integer, an `eagerLoad` the model cannot carry (a dotted, nested entry such as
`members.badges` is not supported yet: load `members` and read `badges` from its own API), a missing
`src/routes/api.rs`, a udo-gen module block whose end marker is gone, and a module the app already
declares for something else (the skeleton's `User`, below).

A piece the UDO opts out of later (`factory: false`, `request: "custom"`, `transformer: "custom"`)
leaves its regenerated file behind; the next `udo gen` deletes it and drops it from the
`generated/mod.rs` manifest, with a warning naming the file. Only a file that starts with
udo-gen's `DO NOT EDIT` header is ever deleted. With `controller: "custom"` the generated handlers
file stays (the developer's handler module may still re-export it) and the warning says so.

### How the developer extends the generated code

- **Model.** `src/models/{snake}.rs` does `pub use super::generated::{snake}::*;` and is the
  place for `impl {R} { ... }` blocks: methods, query scopes, and the accessors for `appends`
  (the scaffold writes a stub per append returning `Default::default()`, or `None` when nullable:
  every append type has a default, so the stub compiles and answers until the value is computed;
  a date stub reads `0000-01-01`, an instant the Unix epoch, a uuid the nil uuid). Inherent impls
  may live in any module of the crate, so nothing needs editing in the generated file.
- **Handlers.** `src/http/handlers/{table}.rs` does `pub use super::generated::{table}::*;`. A
  function of the same name defined there (`pub async fn store(request: Request) ...`) shadows
  the glob re-export, so the route uses it. That is how to override any one action. An override
  that validates the request must call `crate::udo::runtime::validate(&request, Some(tenant))`,
  not `request.validate()`: only `validate` hands the tenant to the tenant-scoped parent rules
  (which otherwise refuse with a 500, below) and lists the errors in UDO order.
- **Resource fields.** A UDO with `resourceFields` gets `src/http/handlers/{table}_fields.rs`,
  written once, with one `pub async fn field_{name}(record: &{R}, request: &Request) ->
  laravel::Result<{type}>` per field, each answering a 500 through `wire::not_written` until you
  return the value. The generated resource calls each by name and binds the result to its type,
  so a hook of the wrong type, or a field added to the UDO later without its hook, is a compile
  error; `udo gen` also warns with the signature of every hook the file lacks. The module is
  declared in `src/http/handlers/mod.rs` by `rust-modules`.
- **Factory states.** Add an `impl {R}Factory { pub fn ... }` block in the model's own file.
- **Inputs and resource.** With `request: "custom"` or `transformer: "custom"` the generated
  handlers import `Store{R}`/`Update{R}` or `resource` from `src/http/handlers/{table}.rs`
  instead. The scaffold of that file starts them as copies of what udo-gen would generate, so the
  app compiles and answers the contract until the developer changes them. A UDO switched to
  `"custom"` after the file was scaffolded gets no copy (the file is the developer's); write them
  there before building. The bodies of the relation endpoints (`sync: ["endpoint"]`) are not
  the developer's: they stay in the generated `{table}_input.rs`.
- **Owned related models.** A model whose UDO declares `controller.ownedBy` sets `OWNED` and
  `owned_by` in its `TenantScope`, so a relation write elsewhere links only the current user's
  rows (`runtime::exists_related`, validated with `runtime::validate_as`), and every
  belongsToMany to it loads only theirs. A model of your own that is owned sets them by hand.
- **Tenant-scoped related models.** A tenant-scoped model sets `TENANTED` in its `TenantScope`,
  so a relation write from a resource outside tenancy reads its ids in the current tenant (the
  handler reads the tenant hook only then). A model of your own with a tenant key sets it by
  hand alongside `in_tenant`.
- **Tenancy and the user.** `src/udo/hooks.rs` (below).

Module declarations are kept sorted the way `rustfmt` sorts them, so `cargo fmt --check` stays
clean after a patch, and every patch is keyed by a sentinel or the exact line, so a second run
changes nothing. An attribute line in the block (`#[cfg(...)]`) stays with the declaration below
it. A start marker without its end marker (`// <<< udo-gen:modules`) is an error, not a second
block. Every generated file is laid out exactly as `rustfmt` would write it, also for names at the
identifier limits (64-character columns, a 63-character resource); a unit test holds the output
to rustfmt where the toolchain is installed.

The call from `src/routes/api.rs` is added once. To route the generated resources from somewhere
else, delete the call and leave a `// udo-gen:no-routes` comment in `api.rs`; udo-gen then leaves
the file alone. A missing `src/routes/api.rs` is an error, not a new empty file.

A module line the file already declares outside the block is adopted, not declared twice. For a
model module that is only right when the developer's `src/models/{snake}.rs` re-exports
`super::generated::{snake}`; otherwise generation stops before writing anything. That is the case
of a `User` UDO against the skeleton: the skeleton's `src/models/user.rs` is the auth model
(`#[derive(Authenticatable)]`, a `PasswordHash` password, the remember token), which a generated
struct cannot carry. Keep it hand-written and describe the UDO `"typeOnly": true`; or give the
UDO another resource name over the same table (`"resource": "Member", "table": "users"`) and run
`udo gen --force`, since the skeleton's users migration is not udo-gen's (plain `udo gen` refuses
it, `--force` leaves it as it is); or replace `user.rs` with
`pub use super::generated::user::*;` once the UDO carries every column the auth model needs and
you derive `Authenticatable` elsewhere. The scaffolded `src/udo/hooks.rs` implements
`TenantScope` for the skeleton's `User`; delete that impl if `User` becomes a generated model.

## Type mapping

| UDO type | Rust field type (`Option<T>` when nullable) | Column method | Input type rule (`invalid` message) | JSON |
| --- | --- | --- | --- | --- |
| `id` | `u64` | `table.id()` | - | number |
| `string` | `String` | `string` (+ `.length(len)`) | `string` | string |
| `text`, `mediumText`, `longText` | `String` | `text`, `medium_text`, `long_text` | `string` | string |
| `integer`, `tinyInteger`, `smallInteger`, `bigInteger` | `i32`, `i8`, `i16`, `i64` | `integer`, `tiny_integer`, `small_integer`, `big_integer` | `integer` | number |
| `unsigned*` | `u32`, `u8`, `u16`, `u64` | the same `.unsigned()` | `integer` | number |
| `foreignId` | `u64` | `foreign_id(..).references(table)` + on-delete action | `integer` | number |
| `decimal` | `laravel::numeric::Decimal` | `decimal(name, precision, scale)` | `numeric` | string at `scale` places, half away from zero (`wire::decimal`) |
| `float`, `double` | `f64` | `float` (`float(53)`), `double` | `numeric` | number |
| `boolean` | `bool` | `boolean` | `boolean` via `StrictBoolean` (Laravel's six accepted values) | `true`/`false` |
| `date` | `laravel::time::civil::Date` | `date` | `date` | `"YYYY-MM-DD"` (`wire::day`) |
| `dateTime`, `timestamp` | `laravel::time::Timestamp` | `date_time`, `timestamp` | `date` | `"YYYY-MM-DDTHH:MM:SS.ffffffZ"` (`wire::instant`) |
| `time` | `laravel::time::civil::Time` | `time` | `date_format:H:i:s` via `TimeOfDay` | `"HH:MM:SS"` |
| `json` | `serde_json::Value` | `json` | `array` via `JsonArray` | the stored value, `{}` as `[]` and `"0".."n"` objects as lists (`wire::json`) |
| `uuid` | `laravel::str::Uuid` | `uuid` | `uuid` | string |
| `binary` | `Vec<u8>` | `binary` | not writable through the API | `null` (mark it `hidden`) |
| string `values` | a generated `#[derive(Enum)]` enum, one variant per value (`#[serde(rename = "...")]`) | `string` | `in` (`The selected :attribute is invalid.`) | the stored string |
| numeric `values` | the integer type | the integer column | `one_of(...)` | number |

`cast` (SPEC's Eloquent cast override) is honoured or refused, never ignored:

| `cast` | Allowed on | Model field | Input field | Column | JSON |
| --- | --- | --- | --- | --- | --- |
| `hashed` | string-family types | `laravel::hash::PasswordHash` | `String` (the framework fills the hash; a nullable one is hashed by the handlers, `#[fill(skip)]`) | the type's own (`string`) | the stored hash when not `hidden` (as Laravel); normally `hidden` |
| `encrypted` | string-family types | `laravel::crypt::Encrypted<String>` | `String` | `text` (ciphertext is longer than the value) | the decrypted value when not `hidden` |
| `encrypted:array`, `:json`, `:object`, `:collection` | `json` | `Encrypted<serde_json::Value>` | `Value` | `text` | the decrypted value, as `wire::json` reads it |
| `array`, `json`, `boolean`, `date`, `datetime`, `integer`, `float`, `decimal:{scale}`, ... | the type that already implies it | unchanged | unchanged | unchanged | unchanged |

Any other cast, a hashed or encrypted field that is `unique`, indexed, has a `default` or
`values`, and a cast on the wrong type, is a generation error. The framework never serialises a
`PasswordHash` or an `Encrypted` (the model field is `#[serde(skip)]`), so such a column is absent
from the model's derived `Serialize`; the related form (below) writes a visible one as the
resource does, the hash or the decrypted value. Encryption uses `APP_KEY`
(and `APP_PREVIOUS_KEYS` to read), hashing the configured bcrypt rounds (`BCRYPT_ROUNDS`).

Further rules, in Laravel's order (WIRE section 8.1): `format` (`email`, `url`, `uuid`, `ip`,
slug as `regex`), `length` as `min_length`+`max_length` with Laravel's `size` message, `max`/`min`
as `max_length`/`min_length` on strings and `min_value`/`max_value` on numbers, `exists("table",
"column")` for a `foreignId` with `references`, the supported `validation.backend` extras, the
tenant-scoped existence rule, then `unique(Model::column)` (on update `unique(Model::column,
ignore = route("{param}"))`). A `validation.backend` rule with no Laravel Rust equivalent is
reported as a warning and left out.

Store and update inputs (`#[laravel::input(fills = R)]`, `#[validate(anyone)]`, the
FormRequest's `authorize(): true`):

- create: a `required` field is `T` with `required`; any other field is `Sometimes<T>` (or
  `Sometimes<Option<T>>` when nullable), so an omitted field takes its database default;
- update: every field is `Sometimes<...>`; a field that is required or not nullable carries
  `required.message("<type message>")`, so a present `null` fails with Laravel's type message
  (`The name field must be a string.`), not "is required".

Each field sets `invalid = "<Laravel's type message>"`, so a value its Rust type rejects reads as
Laravel words it. The generated `position` function puts the 422 `errors` in UDO order. Server
managed columns (the tenant key, `ownedBy`) are not fields at all, so the framework drops them
with every other unknown key. The framework's `TrimStrings` and `ConvertEmptyStringsToNull` run
on JSON bodies too.

The resource (`resource(&R) -> Map`) writes `id`, the fields in UDO order that are neither
`hidden` nor `inResource: false`, the appends that are not `inResource: false` (calling the
accessor), the resource fields, `created_at`/`updated_at`, then each relation whose
`try_loaded()` is `Some`, keyed by its camelCase name. `serde_json` keeps insertion order (the
framework enables `preserve_order`).

With `resourceFields` the resource is
`pub async fn resource(record: &{R}, request: &Request) -> laravel::Result<Map<String, Value>>`
and the handlers await it per row. Each value comes from its hook (above) and is written through
the runtime's `ToWire`: `bool`, `i64` (integers, numeric enums), `f64`, `String` (the string
types, `uuid`, `time`, `decimal`, string enums), `Date` as a bare day, `Timestamp` in the WIRE
instant format, `serde_json::Value` (`json`), `Vec<T>` and `Option<T>`. An `object` value is a
struct the resource file declares, `{R}{Field}` (`ProjectWatchers`, nested objects append their
own names), whose `ToWire` writes its keys in declared order. Without resource fields the
resource keeps its synchronous `resource(&R) -> Map` signature.

A related object (WIRE 5.3) is the related model's related form, Eloquent's `toArray()`: `id`,
every column but the hidden ones (`inResource: false` ones included), the timestamps,
`deleted_at` with soft deletes, then every append; never resource fields. The generated model
carries `#[serde(into = "crate::udo::runtime::RelatedForm")]` and a generated
`impl From<{R}> for RelatedForm` that writes those keys with the same encoders as the resource, so
`json!(model)` and every loaded relation are the related form. A `belongsToMany` row also carries
its `pivot` object, `{"{own}_id": parent id, "{target}_id": row id}` (`wire::with_pivot`). When
the UDO declares pivot columns or timestamps, the relation is `BelongsToMany<M, {R}{Relation}Pivot>`
over a generated `#[join_row(table = "...")]` struct holding them, so the framework's eager
loader reads them in the same batched query as the related rows; its generated `PivotColumns`
impl writes each by type after the two keys (`wire::with_join_pivot`).

Relations: every `foreignId` ending in `_id` gives `#[belongs_to] {name}: BelongsTo<M>`
(`BelongsTo<Option<M>>` when nullable; the framework insists on the match). A `belongsTo` facet
renames the relation (`"belongsTo": "reviewer"` on `reviewed_by` gives
`#[belongs_to(foreign_key = "reviewed_by")] reviewer`, keyed `reviewer` in the resource and named
so in `eagerLoad`), and `belongsTo: false` declares none; `hasOne`, `hasMany` and `belongsToMany` map to
`#[has_one]`, `#[has_many]` and `#[belongs_to_many(table = "pivot")]`. `morphTo` and `morphMany`
are not generated (a UDO does not declare the morph columns or the parent models the framework
needs); the model says so in its doc comment. A self `hasMany` whose default key column is
missing is skipped the same way, since the framework checks keys at compile time.

## Handlers and routes

Routes are explicit, under the `api` group's `/api` prefix: `GET`/`POST` on `/{table-kebab}`,
`GET`/`PUT`/`PATCH`/`DELETE` on `/{table-kebab}/{param}`, `{param}` the singular of the table
(`people` gives `person`). `writes: "readonly"` and `"custom"` route index and show only; the
framework answers the other verbs 405 with a JSON `message`. `controller: "custom"` routes
nothing.

- **index** counts and pages the visible rows itself (`?page=` parsed as PHP's
  `FILTER_VALIDATE_INT`; a page past the largest `bigint` offset is simply empty), sorts by
  `defaultSort`, eager-loads `eagerLoad`, and builds Laravel's `JsonResource::collection`
  envelope with absolute URLs from the request and the `UrlWindow` link window
  (`wire::page_envelope`).
- **eager loads** see the related rows Laravel's scoped models would: not soft-deleted, and in
  the current tenant when the related model is tenant-scoped (`TenantScope`, below), so a
  trashed or foreign parent reads as `null`. An optional relation is loaded with a constrained
  `with(R::rel.query(wire::related(..)))`; a `belongsTo` on a non-null key (`BelongsTo<M>`, which
  the framework fails to load when its row is filtered out) is loaded by hand with one query per
  request and written in its WIRE place among the relations.
- **show**, **update**, **destroy** find the row among the visible ones (not soft-deleted, in the
  current tenant: `wire::scoped(R::query(), ..)`, the model's own `TenantScope`) or answer 404
  `{"message": "Not Found."}`, then 404 again when `ownedBy` does not match (a NULL owner matches
  nobody). A key past `i64::MAX` is a 404, not a database error. Update validates between the two, as Laravel binds the row, then runs the
  FormRequest, then checks ownership.
- **store** sets the tenant key and the `ownedBy` column through the create builder after
  filling the input, and answers 201 with the row re-read.
- **destroy** sets `deleted_at` with `softDeletes` (the framework has no soft-delete scope, so
  every generated query filters `deleted_at IS NULL`), else deletes; it answers
  `{"message": "{R} deleted."}`.

Middleware: `rust.middleware` in `udo/config.json` (Rust expressions) wraps the generated routes
in `route.middleware(...).group(...)` (several as a tuple, `route.middleware((a, b))`, which the
framework takes up to six of). Without it, a `routes.middleware` entry starting with `auth` maps
to `laravel::auth::Authenticate::via::<G>()` for the request guard `G` that `rust.guard` names (a
type implementing `laravel::auth::RequestGuard`, registered as a service, e.g. with
`#[singleton]`); a guest then gets the framework's 401. Without `rust.guard`, the run warns and the
entry maps to `crate::udo::runtime::MissingGuard`, which refuses every request with a 500 that
says to set it: the routes never run unauthenticated. Any other entry is reported as a warning.
(Bare `laravel::auth::Authenticate` is not used: outside the session-backed `web` group it fails
every request with "no request guard".)

## Tenancy and `ownedBy`

The PHP backend applies a configured trait. The Rust equivalent is two async functions the
handlers call:

| Config key | Signature | Default |
| --- | --- | --- |
| `rust.tenant` | `async fn(&Request) -> laravel::Result<u64>` | `crate::udo::hooks::current_tenant` |
| `rust.user` | `async fn(&Request) -> laravel::Result<Option<u64>>` | `crate::udo::hooks::current_user_id` |
| `rust.guard` | a `RequestGuard` type, for `auth` middleware | none (`MissingGuard`, above) |

`src/udo/hooks.rs` is scaffolded once: `current_user_id` answers `None` (a guest, as Laravel's
`$request->user()` is `null`) when no guard authenticated the request, else reads
`request.user::<User>()`; `current_tenant` answers 500 until the developer says how the tenant is
found. The live check runs the scaffolded `current_user_id` unchanged behind a request guard.

The tenant key and the `ownedBy` column may be any integer type, nullable or not (the hooks'
`u64` is converted with `wire::column_key`, a 500 if it does not fit); any other type is a
generation error. `rust` is an
optional object in the project config (added to `schema/udo-config.schema.json`); other backends
ignore it.

A tenant-scoped resource (SPEC section 5.2) filters every query by its tenant key, sets it on
store, and leaves it out of the inputs. With parent validation on (the default), each
`foreignId` with `references` is checked by a generated rule (`{Field}InTenant`) that looks the
parent up as Laravel's model query does: through `runtime::TenantScope`, in the current tenant
(`in_tenant`) and not soft-deleted (`without_trashed`). udo-gen implements `TenantScope` for
every model it generates; both methods default to no filter, so a model of your own that a
generated resource references or eager-loads needs only `impl TenantScope for Model {}` (the
scaffolded hooks do this for the skeleton's `User`), plus the methods it has a reason for. The
current tenant reaches the rule through a Tokio task-local set by `runtime::validate`; the rule
fails closed, answering a 500, when it runs without one (an override that called
`request.validate()`). With `parentValidation: false` the plain `exists("table", "column")` rule
applies, which, as WIRE section 8.1 says, sees soft-deleted and other tenants' rows.

`controller.ownedBy` scopes index to the user's rows (401 without a user), stamps the column on
store and answers 404 for another user's row.

`controller.search` filters index by `?q=` (docs/WIRE.md section 10.1): `wire::search_term` reads
the term as Laravel's middleware leaves it, and each column becomes
`wire::search_match(laravel::db::raw!("lower(column)"), term)`, a case-sensitive `like` of the
lower-cased column against the lower-cased, escaped pattern (the framework adds `collate
utf8mb4_bin` on MySQL and MariaDB), ORed with `laravel::db::any`. `wire::searched_page` carries the
term into the page links. Under `controller.paginate: false` index answers `wire::collection(data)`,
`{"data": [...]}`, and the handlers file declares no `PER_PAGE`.

The factory fills the first column of each `exclusive` group with `Some(...)` and leaves the
others, like every nullable column, unset.

## Route keys and issued references

With `routeKey` (SPEC section 3.7, docs/WIRE.md sections 2.3 and 8.6) the
model is `#[model(table = "...", route_key = "...")]`, so the framework's
route model binding, and the `unique(..., ignore = route("param"))` rule on
update, resolve the row by its key; the handlers look the row up by
`request.route(PARAMETER)` on the key column through `visible()`, so a
numeric id, or a key outside the tenant, owner or soft-delete scope, answers
404. The `Update` input has no field for the key, and update re-reads the row
by `record.id`.

An issued reference (`format: "reference"`) is absent from both inputs; the
`Store` input derives `Clone`, because `store` runs
`laravel::db::transaction_with_attempts(5, ...)`, which may call its closure
again. Inside it the generated `issue_reference(tx[, tenant])` runs per
driver SQL on the transaction:

- first, on PostgreSQL when the transaction is the root one (`tx.level() ==
  1`), `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, so the max below is
  read after the lock is granted whatever the server's default isolation;
- tenant-scoped: `SELECT {codeColumn} FROM {tenant table} WHERE {key} = ...`
  with `FOR NO KEY UPDATE` on PostgreSQL (inserts into the tenant's other
  child tables take a key-share lock on the tenant row and are not blocked)
  or `FOR UPDATE` on MySQL and MariaDB (no weaker exclusive row lock exists
  there, so a concurrent foreign-key insert under the same tenant waits for
  the issue to commit) locks the tenant's row and reads its code (project
  config `tenant.codeColumn`, default `code`; `src/udo/hooks.rs` is not
  involved, so an existing hooks file needs no change); then `SELECT MAX(...)`
  over the tenant's rows, soft-deleted ones included, `FOR UPDATE` on MySQL
  and MariaDB so it reads the latest committed rows, not a snapshot;
- otherwise: `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` on PostgreSQL, or
  `SELECT MAX(...) ... FOR UPDATE` on MySQL and MariaDB, over the whole table.

The create then sets the reference and the server-managed columns. The year
is the year of `laravel::now()`, which is always UTC (the framework has no
application timezone). The live check replays the route-key exchanges and
fires 8 parallel stores for one tenant and for the table-locked resource, on
both databases.

## `udo migrate`

`laravelRustAdapter.migrate` writes forward-only migrations (the framework has no down step and
no rollback). Each table change is its own file, because MySQL and MariaDB commit every DDL
statement at once and a failed second statement would leave the first applied:

1. each `renamedFrom` rename: `table.rename_column(from, to)`; a renamed `foreignId` with a
   foreign key gets `table.drop_foreign(old name)` before it and the key added back under the new
   conventional name (`{table}_{column}_foreign`, hashed when long) after it, so a later drop
   finds it;
2. each added field: the same column statement as the create migration;
3. each removed field: `table.drop_column(name)`, after `table.drop_foreign(name)` for a
   `foreignId` with a foreign key (MySQL and MariaDB refuse to drop a column a key uses);
4. each field whose column changed (`type`, `nullable`, `default`, `length`, `precision`,
   `scale`, `unique`, `index`, `references` or `onDelete`): a migration whose body is a TODO
   comment listing the changes and a guard (`let pending = true; if pending { return Err(..) }`)
   that stops `migrate` there, then `Ok(())`. Write the ALTER and delete the guard; the file
   compiles as it stands and once resolved. A warning says so, as the PHP backend warns. A
   change to validation alone (`required`, `max`, `min`, `values`, `format`, ...) writes no
   migration: `udo gen` regenerates the inputs.

Migrations need no registry: the skeleton's `migrations!("database/migrations")` macro compiles
every file in the directory (and `build.rs` reruns when it changes). A new migration's stamp is
the run clock, or one second after the newest migration in the directory, so files written in
the same second still run in the order they were written. Afterwards run `udo gen` to bring the
model, inputs and resource up to date, rebuild, and run `laravel migrate` (or
`cargo run -- migrate`).

## Database compatibility

The generated code uses only the framework's schema builder and typed queries, and never emits
partial indexes, `jsonb`, concurrent index builds (`.online()`), or raw SQL. The framework's
`create` reads the new row back with `INSERT ... RETURNING *` on PostgreSQL and MariaDB, so
MariaDB must be 10.5 or later; on MySQL it reads it back by the last insert id. Index
and constraint names keep the framework's `{table}_{columns}_{suffix}`; a longer name than 63
characters (PostgreSQL's limit, which also keeps MySQL's 64) gets an explicit name ending in an
8-character hash of the full name.

**Live-verified on PostgreSQL 17** (`postgres://`) and **MariaDB 11.8.2** (`mariadb://`), each
from an empty database: every create migration of the 14 UDOs below, the 18 wire exchanges, the
extra WIRE probes, the URPC proof, and `udo migrate` for an added column and a rename followed by
`migrate` again.

**MySQL was not live-verified**: no MySQL server was available. Everything MySQL-specific is left
to the framework, which compiles `mysql://` connections apart from `mariadb://` ones; the
differences below come from its source, not from a run.

| Topic | PostgreSQL | MariaDB | MySQL (not live-verified) |
| --- | --- | --- | --- |
| Timestamps (`timestamp`, `dateTime`, timestamps, `deleted_at`) | `timestamp(6) without time zone` | `datetime(6)` | `datetime(6)` |
| Zone written | UTC wall clock | UTC wall clock (sqlx sets the session `time_zone` to `+00:00`) | the same |
| Precision | the connection's `time_precision`, default 6; set `DB_TIME_PRECISION=0` for PHP's whole seconds | the same | the same |
| Booleans | `boolean` | `tinyint(1)`, read back as `true`/`false` (verified) | `tinyint(1)` |
| `json` | `json` (not `jsonb`, so key order is kept) | `longtext` with a `json_valid` check | `json` |
| `uuid` | native `uuid` | native `uuid` | `char(36)` |
| Enums (`values`) | `varchar(255)` | `varchar(255)` | `varchar(255)` |
| Literal defaults on text, JSON | as written | as written | parenthesised as expressions by the framework |
| New row's key | `INSERT ... RETURNING *` (the framework's `create`) | `INSERT ... RETURNING *`: MariaDB 10.5 or later | the framework's `create` inserts, then reads the row back by its last insert id |

Timestamps compared with Laravel PHP: PHP's `timestamps()` makes `timestamp(0)` columns and
writes the app timezone's wall clock (UTC by default; some apps write local app time into MariaDB
`TIMESTAMP` columns with the server zone pinned). The Rust framework makes `datetime(6)` on
MySQL and MariaDB and always writes UTC. Sharing a database with a PHP app is safe for PHP's
`TIMESTAMP` columns (MariaDB converts through the session zone, which sqlx pins to UTC), but a
`DATETIME` column written by a PHP app whose timezone is not UTC reads back shifted by the
offset. The JSON is the WIRE instant in UTC either way; with precision 6 it carries microseconds
(`.123456Z`), still six digits.

Other notes the generator raises as warnings: a `text`-family column marked `unique` or `index`
cannot be indexed on MySQL or MariaDB without a prefix length (the index is left out), and a
unique or indexed string, alone or in a composite index, needing more than 3072 bytes in utf8mb4
(a single `length` over 768) is flagged.

## WIRE checklist

Live means the generated server, on both PostgreSQL and MariaDB. Unit means
`tests/generate/laravel-rust.test.ts` only.

| Item | Status | Evidence and notes |
| --- | --- | --- |
| WIRE-01 | Passed | Live: `/api/projects`, `/api/projects/{id}`, `/api/people` |
| WIRE-02 | Passed | Live: `POST`, `PATCH`, `DELETE` exchanges; `PUT` probe updates one field like `PATCH` |
| WIRE-03 | Passed | Live: `PATCH`/`POST` on the readonly `ledgers` and `POST` on a member answer 405 with a JSON `message` |
| WIRE-04 | Passed | Unit: `controller: "custom"` writes no handlers and no routes |
| WIRE-05 | Passed | Live: `show` |
| WIRE-06 | Passed | Live: `show` (keys in order, `secret_token` and `deleted_at` absent) |
| WIRE-07 | Passed (unit) | No live resource has `timestamps: false`; unit test checks model, resource and migration |
| WIRE-08 | Passed | Live: `show`, `index page 1`, `index page 2` (bare day, instants, `"100.00"` from `99.999`, float, time, uuid, enum, null) |
| WIRE-09 | Passed | Live: `settings.limits` and `settings` as `[]` |
| WIRE-10 | Passed | Live: `"client": null` on show and index, no relation keys on store and update. A loaded non-null relation was not exercised by the fixture |
| WIRE-11 | Passed | Live: `index page 1` |
| WIRE-12 | Passed | Live: page 1 and 2 links; Rust unit tests (`cargo test --lib` in the live run) check the 20-page windows |
| WIRE-13 | Passed | Live: past the last page, `?page=0`, and an empty table (`events`: `last_page` 1, `total` 0) |
| WIRE-14 | Passed | Live: descending `starts_on`, page size 2, `per_page`/`sort` ignored |
| WIRE-15 | Passed | Live: `store` (201, defaults filled). The server clock cannot be frozen, so the replay accepts any WIRE instant within 10 minutes of the request where the fixture has the frozen clock |
| WIRE-16 | Passed | Live: `"  New wharf  "` stored as `New wharf` |
| WIRE-17 | Passed | Live: `unknown_key`, `organisation_id`, `owner_id` dropped; `secret_token` written, not read back |
| WIRE-18 | Passed | Live: partial update; re-sending its own unique name keeps `updated_at` |
| WIRE-19 | Passed | Live: `destroy` answers the message; the soft-deleted row then reads as missing (`show a soft-deleted row`) |
| WIRE-20 | Passed | Live: `store with nothing`, `update with null for a required field` |
| WIRE-21 | Passed for the fixture | Live: `store with bad values`. Known gaps below (date input forms) |
| WIRE-22 | Passed | Live: field and message order, `(and N more errors)` |
| WIRE-23 | Passed | Live: unique ignores the row being updated. Unique and exists query the table directly (no tenant or soft-delete scope), by construction |
| WIRE-24 | Passed | Live: all six 404 exchanges and the index `total` |
| WIRE-25 | Passed | Live: `store` stamps tenant 3 and user 7 over the body's values |
| WIRE-26 | Passed | Live: `client_id` 11 of tenant 4 fails with `The selected client id is invalid.` |
| WIRE-28 | Passed | Live: `route key: show by reference`, `route key: destroy by reference`, `route key: index lists rows with their reference` |
| WIRE-29 | Passed | Live: `route key: a numeric id answers 404`, `route key: update by numeric id answers 404`, `route key: another tenant's reference answers 404`, `route key: a soft-deleted reference answers 404`, `issued prefix: a numeric id answers 404` |
| WIRE-30 | Passed | Live: `route key: store issues the next reference`, `issued prefix: store numbers across the table`, `route key: update ignores a sent reference` |
| WIRE-31 | Passed | Live: 8 parallel stores for one tenant and 8 for the table-locked `Invoice`, on PostgreSQL and MariaDB, issue unique, consecutive numbers |
| WIRE-32 | Passed | Live (model-types contract): `can_edit`, `next_review_on` and `watchers` (objects with bare `since_on` days) after the appends, before `created_at`, on show, index, store |
| WIRE-33 | Passed | Live (model-types contract): `internal_note` absent from every `Project` body and present in the related projects of `GET /api/companies/acme` |
| WIRE-34 | Passed | Live (model-types contract): related projects carry `display_name` and `deleted_at`, no resource fields; the strict related schemas reject an extra key |
| WIRE-35 | Passed | Live (model-types contract): `reviewed_by` with `"belongsTo": "reviewer"` loads as `reviewer` (`null`) |
| WIRE-43 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: payload: `pivot: store writes the labels and authors its body names`, `pivot: update syncs the labels it names and leaves the authors alone`, `pivot: an empty list detaches every author` |
| WIRE-44 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: endpoints: `pivot: sync makes the labels exactly the ones sent`, `pivot: attach adds labels and updates the pivot values of the ones it names`, `pivot: detach removes the labels whose ids are sent`, `pivot: detach can empty a relation` |
| WIRE-45 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another tenant's label is invalid`, `pivot: an unknown author and a non-integer id are invalid`, `pivot: an item's id that is not an integer is invalid`, `pivot: under tenancy a soft-deleted note is invalid`, `pivot: a relation that is not a list is invalid`, `pivot: a write without its list is invalid`, `pivot: an unknown related id is invalid`, `pivot: outside tenancy a soft-deleted note is read from its table, so it is linked but not answered` |
| WIRE-46 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: pivot columns are validated by their rules, in rule order` |
| WIRE-47 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another tenant's board answers 404, before its body is validated`, `pivot: a numeric id in the path answers 404, before the body is validated` |
| WIRE-48 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a model related to itself syncs through its own pivot keys`, `pivot: show loads a self relation through its own pivot keys` |
| WIRE-49 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: another user's note is invalid, and is neither linked nor answered`, `pivot: an update body cannot link another user's note`, `pivot: an update body links the user's own notes, and keeps another user's`, `pivot: outside tenancy another user's note is invalid` |
| WIRE-50 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: attach with bare ids adds each id once, a repeated one too`, `pivot: sync with bare ids makes the user's notes exactly the ones sent, and keeps another user's`, `pivot: a repeated item counts once, its last values kept`, `pivot: keys an item carries beyond its pivot columns are dropped` |
| WIRE-51 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a relation write that fails after its row is written leaves neither` |
| WIRE-52 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: show loads each label's pivot values, each author's keys and only the user's own notes`, `pivot: index loads only the user's own notes`, `pivot: another user sees only their own notes on the shared board`, `pivot: a guest sees none of the notes`, `pivot: a guest links no note, and its empty sync removes none`, `pivot: a detach cannot remove another user's note`, `pivot: an empty sync removes only the user's own notes` |
| WIRE-53 | Passed | Live, `concurrentAttach` (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: eight attaches of one new note and eight of one new label at once, each 200, each linked once |
| WIRE-54 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: a note's user files it on a shared shelf from the note's side, and only they see it there`, `pivot: index loads only the user's own notes through a relation the resource does not write`, `pivot: outside tenancy another tenant's shelf is invalid, and is not linked` |
| WIRE-55 | Passed | Live, `forcedRetry` (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: a trigger fails the first pivot insert of an update as a deadlock does; the retry renames the board and links its author, and the trigger fired twice |
| WIRE-56 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB: `pivot: outside tenancy a relation write's answer and the eager load hold only the current tenant's shelves` |
| WIRE-57 | Passed | Live, the relation-write replay (tests/support/pivot-replay.ts) on PostgreSQL and MariaDB, the pivot table read back through the database's own client: `pivot: outside tenancy a sync replaces only the current tenant's shelves, and keeps the link another tenant made` |
| WIRE-27 | Passed | Live: the generated `Project.urpc.ts` and `lib/urpc/client.ts`, unchanged, run `list`, `listPage`, `listAll`, `get`, `create`, `update`, `remove`; every read body has a `DayString` `starts_on` and `InstantString` timestamps. The transport is set with `configureUrpc` to an absolute base URL that unwraps `data`, as an app wires it |

### Known differences from the PHP backend

- A `date` field's input accepts `YYYY-MM-DD` only; an RFC 3339 instant is rejected (WIRE 8.1
  asks a backend to accept it). A `dateTime`/`timestamp` input accepts RFC 3339 with an offset
  (what the URPC client sends), not a bare date or `Y-m-d H:i:s`. An offset other than `Z` is
  converted to UTC, as WIRE section 11 recommends.
- On create, a present `null` for a field that is neither required nor nullable is a 422 with the
  type message; Laravel lets it through to a database error (500). Outside the contract.
- `null` sent for an enum field on update gives one message (the type's); Laravel gives two
  (`string` and `in`).
- UUIDs read back lower case (PostgreSQL and MariaDB store them natively); Laravel on MySQL keeps
  the case sent.
- Keys of a nested relation inside a related object are not written (the related form has no
  relation keys); WIRE 11 leaves them outside the contract.
- `binary` columns are not writable through the API; `morphTo` and `morphMany` relations are not
  generated.
- 404 messages are `Not Found.` and never name a model.
- `auth` middleware needs a request guard named in `rust.guard` (above); Laravel's `auth:sanctum`
  has no direct equivalent.

## Verification

Fast tests, in CI, without Rust or a database: `pnpm test` runs
`tests/generate/laravel-rust.test.ts` (rendering of the wire fixture and every corpus UDO, rustfmt
layout, name lengths, patch idempotence and robustness, scaffold-once, stale-file removal, casts,
key types, the migrate hook). Where the private toolchain is installed, the same run holds every
file generated for a UDO with names at the identifier limits to `rustfmt`.

The live check, `UDO_LIVE_RUST=1 pnpm vitest run tests/backends/rust` (or
`tsx tests/backends/rust/live.ts`), needs the private toolchain and skeleton under
`~/.cache/udo-gen-dev` (`UDO_GEN_DEV_HOME` overrides it): Rust 1.99 with `rustfmt` and `clippy`,
the pristine `laravel-rust` skeleton, PostgreSQL on 127.0.0.1 for role `benshaw`, and MariaDB on
127.0.0.1:3306 for user `udo_verify`, whose password it reads from
`mariadb-udo-verify.pw`. It:

1. copies the skeleton (with `target/`) to `work/rust-live-<pid>/app`, adds the
   `database-mysql` feature, and writes `udo/config.json` with `tenant.key = organisation_id`,
   `routes.middleware: ["auth:sanctum"]` and `rust.guard` naming a test request guard (the user
   whose id the `X-Udo-User` header names; every request sends user 7);
2. runs `udo gen --backend laravel-rust` through the CLI for 18 UDOs: the wire fixture, every
   corpus UDO, and the test-only UDOs in `tests/backends/rust/fixtures/` (parents, `Account` with
   hashed and encrypted casts, a `u32` tenant key and a nullable `i32` `ownedBy`, a soft-deleting
   `Folder` without a factory, its child `Document`, and `Gadget` with a custom transformer and
   request); then once more to prove no Rust file changes;
3. writes what a developer would: the tenant (3) in the scaffolded hooks (the user hook stays as
   scaffolded), the request guard, the `display_name` accessor, and a `Document` `store` override
   that calls `request.validate()`;
4. runs `cargo fmt --check`, `cargo build`, `cargo clippy --all-targets -- -D warnings` and
   `cargo test --lib`;
5. on each database (`udo_rust_live_<pid>`): `migrate`, starts the server, replays every exchange
   of `tests/fixtures/wire/exchanges.json` on a freshly seeded database comparing status and body
   (keys in order), runs the extra probes, the review regression probes (401 for a guest, keys
   and pages past `i64::MAX`, hashed and encrypted columns read raw from the database and never
   returned when hidden, the nullable owner, soft-deleted and other-tenant parents in eager loads
   and the tenant rule, the fail-closed rule in the override, the custom scaffolds) and the URPC
   proof;
6. runs `udo migrate` for an added `priority`, a `hours` to `effort_hours` rename, a schema change
   (a guarded TODO that is built, then resolved) next to a validation-only change (no file), and
   a `foreignId` renamed and then dropped (foreign keys dropped first); `udo gen`, rebuilds,
   migrates both databases again and reads a row back;
7. stops the servers, drops both databases and removes the work directory.

The same run then checks the model types (docs/specs/model-types.md section 11,
`tests/backends/rust/model-types-live.ts`): it generates `tests/fixtures/model-types/` (four UDOs
and the type-only `User`) into a second copy of the skeleton, proves a second `udo gen` changes
nothing and the generated code is `cargo fmt` clean, then writes what the app would: its own
`User` (the skeleton's, plus `last_seen_at`, the `avatar_url` append and its `RelatedForm`), a
`GET /api/me` endpoint, the `display_name` append and the resource field hooks (the
`project_tag` pivot table is udo-gen's own migration). After `cargo build` and `cargo clippy --all-targets -- -D warnings`, on
each database (`udo_rust_mt_<pid>`) it seeds two users, a company, two tags, a live project and a
soft-deleted one, and captures the project's show (with `company`, `owner`, a `null` `reviewer`
and `tags` with pivots), each index row, a store, the company's show (with `projects`) and the
user endpoint, plus the related objects inside them. `checkBodies`
(`tests/support/model-contract.ts`) holds each to the strict read schema and to the generated
TypeScript type, with its negative controls; a body corrupted on purpose (a tag without its pivot,
a pivot day as an instant, a pivot boolean as `1`, a resource field on a related user) must fail.
Each tag's pivot must carry its `role`, `added_on` day, `pinned` boolean and timestamps.
