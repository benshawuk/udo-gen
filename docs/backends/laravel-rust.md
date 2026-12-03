# The `laravel-rust` backend

Generates a Laravel Rust API (crate `laravel-rust` 0.1.5, imported as `laravel`, built on Axum
and Tokio) from a UDO. Select it with `udo gen <path> --backend laravel-rust` or
`"backend": "laravel-rust"` in `udo/config.json`.

The generated API answers the HTTP contract in [`docs/WIRE.md`](../WIRE.md), so the TS module,
the URPC client and the `react` and `autoform` frontends work against it unchanged. It was
checked live on PostgreSQL 17 and MariaDB 11.8 (see [Verification](#verification)).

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
| `rust-input` | `src/http/handlers/generated/{table}_input.rs` | regenerate (`request: "custom"` opts out) |
| `rust-resource` | `src/http/handlers/generated/{table}_resource.rs` | regenerate (`transformer: "custom"` opts out) |
| `rust-handlers-base` | `src/http/handlers/generated/{table}.rs` | regenerate (`controller: "custom"` opts out) |
| `rust-handlers` | `src/http/handlers/{table}.rs` | scaffold-once (`controller: "custom"` opts out) |
| `rust-modules` | `src/lib.rs`, `src/udo/mod.rs`, `src/models/mod.rs`, `src/http/handlers/mod.rs` | idempotent patch |
| `rust-modules` | `src/models/generated/mod.rs`, `src/http/handlers/generated/mod.rs` | regenerate: a manifest of the directory |
| `rust-routes` | `src/routes/udo.rs` | udo-gen's own file, one sentinel-delimited entry per resource |
| `rust-routes` | `src/routes/mod.rs`, `src/routes/api.rs` | idempotent patch (`pub mod udo;`, and a first-line call to `crate::routes::udo::routes`) |
| `rust-migration-alter` | `database/migrations/{stamp}_{change}.rs` | written by `udo migrate` |

The frontend files are the shared TS layer's, exactly as with the PHP backend.

### How the developer extends the generated code

- **Model.** `src/models/{snake}.rs` does `pub use super::generated::{snake}::*;` and is the
  place for `impl {R} { ... }` blocks: methods, query scopes, and the accessors for `appends`
  (the scaffold writes a stub per append, returning `Default::default()`). Inherent impls may live
  in any module of the crate, so nothing needs editing in the generated file.
- **Handlers.** `src/http/handlers/{table}.rs` does `pub use super::generated::{table}::*;`. A
  function of the same name defined there (`pub async fn store(request: Request) ...`) shadows
  the glob re-export, so the route uses it. That is how to override any one action.
- **Factory states.** Add an `impl {R}Factory { pub fn ... }` block in the model's own file.
- **Inputs and resource.** With `request: "custom"` or `transformer: "custom"` the generated
  handlers import `Store{R}`/`Update{R}` or `resource` from `src/http/handlers/{table}.rs`
  instead, where the developer writes them.
- **Tenancy and the user.** `src/udo/hooks.rs` (below).

Module declarations are kept sorted the way `rustfmt` sorts them, so `cargo fmt --check` stays
clean after a patch, and every patch is keyed by a sentinel or the exact line, so a second run
changes nothing.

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

The resource (`resource(&R) -> Map`) writes `id`, the non-hidden fields in UDO order, the appends
(calling the accessor), `created_at`/`updated_at`, then each relation whose `try_loaded()` is
`Some`, keyed by its camelCase name. `serde_json` keeps insertion order (the framework enables
`preserve_order`). A related object is the related model's own `Serialize`: its columns minus
hidden ones, with `serialize_with` helpers that print dates and instants in the WIRE instant
format, decimals at scale and JSON as PHP decodes it.

Relations: every `foreignId` ending in `_id` gives `#[belongs_to] {name}: BelongsTo<M>`
(`BelongsTo<Option<M>>` when nullable); `hasOne`, `hasMany` and `belongsToMany` map to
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
  `FILTER_VALIDATE_INT`), sorts by `defaultSort`, eager-loads `eagerLoad`, and builds Laravel's
  `JsonResource::collection` envelope with absolute URLs from the request and the `UrlWindow`
  link window (`wire::page_envelope`).
- **show**, **update**, **destroy** find the row among the visible ones (not soft-deleted, in the
  current tenant) or answer 404 `{"message": "Not Found."}`, then 404 again when `ownedBy` does
  not match. Update validates between the two, as Laravel binds the row, then runs the
  FormRequest, then checks ownership.
- **store** sets the tenant key and the `ownedBy` column through the create builder after
  filling the input, and answers 201 with the row re-read.
- **destroy** sets `deleted_at` with `softDeletes` (the framework has no soft-delete scope, so
  every generated query filters `deleted_at IS NULL`), else deletes; it answers
  `{"message": "{R} deleted."}`.

Middleware: `rust.middleware` in `udo/config.json` (Rust expressions) wraps the generated routes
in `route.middleware(...).group(...)`. Without it, `routes.middleware` entries starting with
`auth` map to `laravel::auth::Authenticate`; any other entry is reported as a warning.

## Tenancy and `ownedBy`

The PHP backend applies a configured trait. The Rust equivalent is two async functions the
handlers call:

| Config key | Signature | Default |
| --- | --- | --- |
| `rust.tenant` | `async fn(&Request) -> laravel::Result<u64>` | `crate::udo::hooks::current_tenant` |
| `rust.user` | `async fn(&Request) -> laravel::Result<Option<u64>>` | `crate::udo::hooks::current_user_id` |

`src/udo/hooks.rs` is scaffolded once: `current_user_id` reads `request.user::<User>()`, and
`current_tenant` answers 500 until the developer says how the tenant is found. `rust` is an
optional object in the project config (added to `schema/udo-config.schema.json`); other backends
ignore it.

A tenant-scoped resource (SPEC section 5.2) filters every query by its tenant key, sets it on
store, and leaves it out of the inputs. With parent validation on (the default), each
`foreignId` with `references` is checked by a generated rule (`{Field}InTenant`) that looks the
parent up through `runtime::TenantScope::in_tenant`, which udo-gen implements for every model it
generates (filtering by the parent's own tenant key, or not at all). A parent model udo-gen did
not generate implements `TenantScope` by hand. The current tenant reaches the rule through a
Tokio task-local set around validation. With `parentValidation: false` the plain
`exists("table", "column")` rule applies.

`controller.ownedBy` scopes index to the user's rows (401 without a user), stamps the column on
store and answers 404 for another user's row.

## `udo migrate`

`laravelRustAdapter.migrate` writes forward-only migrations (the framework has no down step and
no rollback). Each table change is its own file, because MySQL and MariaDB commit every DDL
statement at once and a failed second statement would leave the first applied:

1. each `renamedFrom` rename: `table.rename_column(from, to)`;
2. each added field: the same column statement as the create migration;
3. each removed field: `table.drop_column(name)`;
4. each changed field: a migration whose body is a TODO comment listing the changes and a
   `todo!()`, so `migrate` stops there until the ALTER is written, plus a warning, as the PHP
   backend warns.

Migrations need no registry: the skeleton's `migrations!("database/migrations")` macro compiles
every file in the directory (and `build.rs` reruns when it changes). A new migration's stamp is
the run clock, or one second after the newest migration in the directory, so files written in
the same second still run in the order they were written. Afterwards run `udo gen` to bring the
model, inputs and resource up to date, rebuild, and run `laravel migrate` (or
`cargo run -- migrate`).

## Database compatibility

The generated code uses only the framework's schema builder and typed queries, and never emits
partial indexes, `jsonb`, `RETURNING`, concurrent index builds (`.online()`), or raw SQL. Index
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
| New row's key | read back by the framework's `create`; the generated code issues no `RETURNING` | the same | the same |

Timestamps compared with Laravel PHP: PHP's `timestamps()` makes `timestamp(0)` columns and
writes the app timezone's wall clock (UTC by default; Implex writes local app time into MariaDB
`TIMESTAMP` columns with the server zone pinned). The Rust framework makes `datetime(6)` on
MySQL and MariaDB and always writes UTC. Sharing a database with a PHP app is safe for PHP's
`TIMESTAMP` columns (MariaDB converts through the session zone, which sqlx pins to UTC), but a
`DATETIME` column written by a PHP app whose timezone is not UTC reads back shifted by the
offset. The JSON is the WIRE instant in UTC either way; with precision 6 it carries microseconds
(`.123456Z`), still six digits.

Other notes the generator raises as warnings: a `text`-family column marked `unique` or `index`
cannot be indexed on MySQL or MariaDB without a prefix length (the index is left out), and a
composite index over strings needing more than 3072 bytes in utf8mb4 is flagged.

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
- A related object carries no appends of the related model (Laravel's `toArray()` includes them).
- `binary` columns are not writable through the API; `morphTo` and `morphMany` relations are not
  generated.
- 404 messages are `Not Found.` and never name a model.
- A route group with more than one middleware is written as `route.middleware((a, b))`; only the
  single-middleware form follows the framework docs, and neither was exercised live.

## Verification

Fast tests, in CI, without Rust or a database: `pnpm test` runs
`tests/generate/laravel-rust.test.ts` (rendering of the wire fixture and every corpus UDO, rustfmt
layout, name lengths, patch idempotence, scaffold-once, the migrate hook).

The live check, `UDO_LIVE_RUST=1 pnpm vitest run tests/backends/rust` (or
`tsx tests/backends/rust/live.ts`), needs the private toolchain and skeleton under
`~/.cache/udo-gen-dev` (`UDO_GEN_DEV_HOME` overrides it): Rust 1.99 with `rustfmt` and `clippy`,
the pristine `laravel-rust` skeleton, PostgreSQL on 127.0.0.1 for role `benshaw`, and MariaDB on
127.0.0.1:3306 for user `udo_verify`, whose password it reads from
`mariadb-udo-verify.pw`. It:

1. copies the skeleton (with `target/`) to `work/rust-live-<pid>/app`, adds the
   `database-mysql` feature, and writes `udo/config.json` with `tenant.key = organisation_id`;
2. runs `udo gen --backend laravel-rust` through the CLI for 14 UDOs: the wire fixture, every
   corpus UDO, and four test-only parents in `tests/backends/rust/fixtures/`; then once more to
   prove no Rust file changes;
3. writes the scenario's hooks (user 7, tenant 3) and `display_name` accessor where a developer
   would;
4. runs `cargo fmt --check`, `cargo build`, `cargo clippy --all-targets -- -D warnings` and
   `cargo test --lib`;
5. on each database (`udo_rust_live_<pid>`): `migrate`, starts the server, replays every exchange
   of `tests/fixtures/wire/exchanges.json` on a freshly seeded database comparing status and body
   (keys in order), runs the extra probes and the URPC proof;
6. runs `udo migrate` for an added `priority` and a `hours` to `effort_hours` rename, `udo gen`,
   rebuilds, migrates both databases again and reads a row back;
7. stops the servers, drops both databases and removes the work directory.
