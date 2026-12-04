# RUDO: writing a UDO in Rust

RUDO is the Rust-native authoring format, `{Resource}.rudo.rs`, the Rust twin
of PUDO (`{Resource}.pudo.php`, `docs/SPEC.md` section 2). A RUDO file declares
one resource with a builder; `udo` compiles and runs it, and the JSON it
prints is the same UDO v1 document the equivalent `.udo.json` or `.pudo.php`
yields, validated by the same schema. Generators never know which format was
used.

The runtime is the crate in `rust/` (`rudo`): zero dependencies, edition
2021, MSRV 1.75.

## A complete, annotated example

`examples/Article.rudo.rs` is the tour (every part of the syntax);
`examples/Product.rudo.rs` is the everyday size. Both are tested to equal
their `.udo.json` and `.pudo.php` twins exactly.

```rust
// udo/Article.rudo.rs. The resource name comes from the file name.
use rudo::prelude::*;

// The one thing the file must contain: a public `define` returning a Resource.
pub fn define() -> Resource {
    Resource::new()
        // Document-level facts. Leave out anything at its default.
        .table("articles")
        .soft_deletes()
        .tenant(false) // not tenant-scoped, whatever the project says
        .nav(Nav::new().section("Content").icon("newspaper").order(20))
        // Fields, in form order. Names are the snake_case column names.
        .fields(|t| {
            t.string("title").required().max(255);
            t.string("slug").required().format("slug").max(255).unique();

            t.long_text("body").format("markdown").nullable()
                // ui strings are translation keys, never English
                .widget("markdown-editor")
                .help("articles.fields.body.help")
                .placeholder("articles.fields.body.placeholder")
                .skip_frontend(["max"]); // drop a shared rule on one side only

            t.text("excerpt").nullable().max(500).label("articles.fields.summary");
            t.enumeration("status", ["draft", "review", "published", "archived"])
                .required().default("draft");
            t.unsigned_tiny_integer("reading_minutes").default(1).min(1).max(240);
            t.decimal("rating").precision(5).scale(2).format("percent").nullable();
            t.boolean("is_featured").default(false).index();
            t.json("metadata").nullable();
            t.uuid("external_id").format("uuid").nullable().unique();

            t.foreign_id("author_id").required()
                .references("users.id") // implies belongsTo(User)
                .cascade_on_delete()
                .display_field("name");

            t.date_time("published_at").nullable().index();

            // Composite indexes; single-column ones use .index() / .unique().
            t.index(["status", "published_at"]);
            t.unique(["author_id", "created_at"]).name("articles_author_recent");
        })
        // Only relationships NOT implied by a foreign id.
        .relationships(|r| {
            r.has_one("featuredImage", "Image").foreign_key("article_id");
            r.has_many("revisions", "Revision");
            r.belongs_to_many("tags", "Tag").pivot("article_tag");
            r.morph_many("comments", "Comment").morph_name("commentable");
        })
        .controller(
            Controller::auto()
                .eager_load(["author", "tags"])
                .scopes(["published"])
                .search(["title", "body"])
                .default_sort("-published_at")
                .page_size(25),
        )
        // Only when overriding the default (all fields, declared order).
        .views(|v| {
            v.form()
                .fields(["title", "slug", "status", "body", "excerpt", "published_at"])
                .layout(Layout::TwoColumn);
            v.table()
                .column(col("title").sortable())
                .column("author.name") // a plain string is the shorthand form
                .column(col("status").badge())
                .column(col("rating").align(Align::Right).format("percent"))
                .search(["title", "body"])
                .default_sort("-published_at")
                .page_size(25);
            v.card().title("title").subtitle("author.name").body(["excerpt", "status"]);
        })
}
```

Facts only, never logic: as with PUDO, anything needing an `if` or a loop
belongs in the generated extension files. The file is ordinary Rust, so a
helper function or constant is allowed, but the document must not depend on
anything outside the file.

## The file convention

- Name: `{Resource}.rudo.rs`, PascalCase resource name. `Product.rudo.rs`
  yields `"resource": "Product"`; `.resource("Other")` overrides it.
- Location: in a Laravel Rust app, `udo/` at the app root
  (`<app>/udo/Product.rudo.rs`), outside `src/`. Cargo only compiles what
  `src/` reaches through `mod`, so the app never builds these files.
- Contents: `use rudo::prelude::*;` and exactly one
  `pub fn define() -> Resource`. Other items are allowed. No `fn main`, no
  `mod` declarations that point at other files, no dependencies besides
  `rudo` and `std`.

## API reference

Rust identifiers are snake_case; the JSON keys are the schema's camelCase
(`renamed_from` emits `renamedFrom`). Every builder setter that has nothing
to say at its default emits nothing, so a RUDO document carries no more
keys than the equivalent PUDO one. Key order follows PUDO's.

### `Resource` (by value, chained)

| Call | Emits |
| --- | --- |
| `Resource::new()` | `udoVersion: 1`, `resource` from the file name |
| `.resource("Name")` | `resource` |
| `.type_only()` | `typeOnly: true` (a type-only description: frontend types only) |
| `.table("products")` | `table` |
| `.timestamps(false)` | `timestamps: false` |
| `.soft_deletes()` | `softDeletes: true` |
| `.controller(Controller::auto()...)` | `controller: {mode: "auto", ...}` |
| `.controller(Controller::custom())` | `controller: "custom"` |
| `.custom_transformer()` | `transformer: "custom"` |
| `.custom_request()` | `request: "custom"` |
| `.no_factory()` | `factory: false` |
| `.tenant("team_id")` | `tenant: "team_id"` |
| `.tenant(false)` | `tenant: false` (`true` means inherit, the same as leaving it out) |
| `.tenant(Tenant::options().key("team_id").parent_validation(false))` | `tenant: {key, parentValidation}` |
| `.writes(Writes::Readonly)` / `Writes::Custom` / `Writes::Open` | `writes` (`Open` is the default, left out) |
| `.nav(Nav::new().section(..).icon(..).order(..))` | `nav` |
| `.append("is_ready", Type::Boolean)` | `appends.is_ready: {type}` |
| `.append_nullable("display_name", Type::String)` | `appends.display_name: {type, nullable: true}` |
| `.append_values("tier", Type::String, ["a", "b"])` | `appends.tier: {type, values}` |
| `.append_not_in_resource("score", Type::Integer)` | `appends.score: {type, inResource: false}` |
| `.append_with("tier", Append::new(Type::String).values(["a"]).nullable().not_in_resource())` | any mix of the append facets |
| `.resource_field("can_edit", Type::Boolean)` | `resourceFields.can_edit: {type}` |
| `.resource_field("roles", Value::list(Type::String))` | `resourceFields.roles: {type: "list", of}` |
| `.fields(\|t\| { ... })` | `fields`, `indexes` |
| `.relationships(\|r\| { ... })` | `relationships` |
| `.views(\|v\| { ... })` | `views` |

`Controller::auto()` knobs (by value): `.eager_load([..])`, `.scopes([..])`,
`.search([..])`, `.default_sort("-col")`, `.page_size(n)`,
`.owned_by("user_id")`. `Controller::auto()` with no knobs emits
`{"mode": "auto"}`; not calling `.controller()` leaves the stock `"auto"`.

### `Blueprint` (`t` in `.fields`)

One method per schema primitive, the camelCase type in snake_case, each
returning `&mut Field`: `string`, `text`, `long_text`, `medium_text`,
`integer`, `big_integer`, `tiny_integer`, `unsigned_integer`,
`unsigned_tiny_integer`, `small_integer`, `unsigned_small_integer`,
`unsigned_big_integer`, `decimal`, `float`, `double`, `boolean`, `date`,
`date_time`, `timestamp`, `time`, `json`, `uuid`, `foreign_id`, `binary`.
Also:

- `t.field("name", Type::X)`: any type by value;
- `t.enumeration("status", ["a", "b"])`: a string field with `values`
  (`enum` is a Rust keyword);
- `t.index(["a", "b"])` and `t.unique(["a", "b"])`: composite indexes of two
  or more columns, returning `&mut Index` for `.name("..")`.

### `Field` (chained on `&mut Field`)

| Call | Emits |
| --- | --- |
| `.format("slug")` | `format` |
| `.required()` `.nullable()` `.unique()` `.index()` `.hidden()` | the flag, `true` |
| `.default("draft")` / `.default(0)` / `.default(1.5)` / `.default(false)` | `default` |
| `.default_null()` | `default: null` |
| `.max(n)` `.min(n)` | `max`, `min` (integer or float) |
| `.length(n)` `.precision(n)` `.scale(n)` | the integer |
| `.values(["a", "b"])` / `.values([1, 2])` | `values` |
| `.references("users.id")` | `references` |
| `.on_delete(OnDelete::SetNull)`, or `.cascade_on_delete()`, `.restrict_on_delete()`, `.null_on_delete()`, `.no_action_on_delete()` | `onDelete` |
| `.display_field("name")` | `displayField` |
| `.label("key")` | `label` |
| `.cast("encrypted")` | `cast` |
| `.belongs_to("reviewer")`, `.no_belongs_to()` (foreign id only) | `belongsTo: "reviewer"`, `belongsTo: false` |
| `.not_in_resource()` | `inResource: false` |
| `.renamed_from("old_name")` | `renamedFrom` |
| `.backend_rules([..])` `.frontend_rules([..])` | `validation.backend`, `validation.frontend` |
| `.skip_backend([..])` `.skip_frontend([..])` | `validation.skip.backend`, `validation.skip.frontend` |
| `.widget(..)` `.help(..)` `.placeholder(..)` `.display_format(..)` | `ui.widget`, `ui.help`, `ui.placeholder`, `ui.format` |

List arguments take anything iterable of string-likes: arrays, `Vec`s,
slices.

### `Relations` (`r` in `.relationships`)

`r.has_one(name, Model)`, `r.has_many`, `r.belongs_to_many`, `r.morph_many`,
`r.morph_to`, each returning `&mut Relation` with `.foreign_key(..)`,
`.local_key(..)`, `.pivot(..)`, `.pivot_columns(|t| {..})` (the pivot's own columns, declared as
fields are), `.pivot_timestamps()`, `.pivot_owned_elsewhere()` (no pivot migration),
`.pivot_migration()` (write the pivot migration even in an existing app, docs/SPEC.md 3.3),
`.pivot_keys(own, related)` (the pivot's key columns, when not `{model}_id`),
`.sync_via(["payload", "endpoint"])` (the write paths, docs/WIRE.md 5.4),
`.morph_name(..)` and, for a `morph_to`,
`.models([..])` (every possible parent, for the frontend type). There is no
`belongs_to` relation method: it is inferred from
`foreign_id(..).references(..)`, and named with `.belongs_to(..)` on the field.

### `Value` (resource field types)

A resource field takes anything `Into<Value>`: a `Type` (any but
`ForeignId`), `Value::list(v)`, `Value::object(|o| { o.field("id",
Type::Integer); })` (keys in the order sent), or `Value::enumeration(["free",
"team"])` (strings give a `string`, whole numbers an `integer`, others a
`float`). Chain `.nullable()` on any of them, and `.values([..])` on a scalar
(`Value::from(Type::Integer).values([1, 2])`). `rudo::Scalar` is the field
`default` value type, which was called `Value` before resource fields took
the name.

### `Views` (`v` in `.views`)

- `v.form()`: `.fields([..])`, `.layout(Layout::SingleColumn | Layout::TwoColumn)`.
- `v.table()`: `.column("author.name")` (string shorthand) or
  `.column(col("title").label(..).sortable().align(Align::Right).badge().format(..))`
  (object form), `.columns([..])` for several of one kind, `.search([..])`,
  `.default_sort(..)`, `.page_size(n)`.
- `v.card()`: `.title(..)`, `.subtitle(..)`, `.body([..])`.

### Errors raised by the runtime

A field, relationship or append declared twice, or a composite index with
fewer than two columns, panics with a message located at the offending line
of the RUDO file (`#[track_caller]`). A resource with no fields and
`Controller::custom()` given knobs are reported when the document is built.
Everything else (patterns, `pageSize` range, unknown formats) is left to the
schema stage, exactly as for JSON and PUDO.

## Editor setup (optional)

rust-analyzer only sees files reachable from a Cargo package, so a lone
`udo/Product.rudo.rs` gets no completion. To get it, add a tiny crate in
`udo/` that is never built into the app:

```toml
# udo/Cargo.toml: editor support only.
[package]
name = "udo-definitions"
version = "0.0.0"
edition = "2021"
publish = false

[lib]
path = "lib.rs"

[dependencies]
rudo = { path = "../node_modules/udo-gen/rust" }

# Its own workspace, so the app's Cargo.toml never needs to know about it.
[workspace]
```

```rust
// udo/lib.rs: one line pair per RUDO file.
#[path = "Product.rudo.rs"]
pub mod product;
```

Then tell rust-analyzer about both projects, e.g. in `.vscode/settings.json`:

```json
{ "rust-analyzer.linkedProjects": ["Cargo.toml", "udo/Cargo.toml"] }
```

`cargo check` in `udo/` also type-checks every definition without `udo`.
The stub is never needed for evaluation, and the app's own `cargo build`
ignores `udo/` entirely (it is outside `src/` and a separate workspace).

## How evaluation works

`parseUdoFile` routes `.rs` files to `parseRudoFile` (`src/authoring/rudo.ts`):

1. Toolchain: `UDO_CARGO` if set, else `cargo` on `PATH`. `cargo --version`
   is checked once per process; missing or older than 1.75 is a stage
   `rust` failure telling you to install Rust or set `UDO_CARGO`.
2. A small eval crate lives in a persistent cache,
   `<cache>/udo-gen/rudo-<runtime version>-<hash of runtime path>/`, where
   `<cache>` is `~/Library/Caches` on macOS, `$XDG_CACHE_HOME` or `~/.cache`
   on Linux, `%LOCALAPPDATA%` on Windows (override with
   `UDO_RUDO_CACHE_DIR`). Its `Cargo.toml` depends on the shipped `rust/`
   crate by path; its `src/main.rs` is rewritten for each file:

   ```rust
   #[path = "/abs/path/udo/Product.rudo.rs"]
   mod def;
   fn main() { rudo::__private::run("Product", def::define) }
   ```

3. `cargo build --offline` with the target dir inside the cache, then the
   binary runs and writes the document to a file in the cache (stdout is left
   free, so `println!` debugging in a definition is harmless). The JSON goes
   to `validateDocument` like every other format.
4. One eval crate per cache, so runs take a lock (an atomic `mkdir`, broken
   if its owner process has gone). Concurrent evaluations queue; they never
   share a half-built binary.

Errors:

- Compile errors come from rustc in short form. The file is included by its
  absolute path, so each line reads `/abs/udo/Product.rudo.rs:12:11: error[E0599]: ...`.
  Warnings are dropped. A missing or private `define` gets a one-line hint.
- Runtime panics are printed as `file:line:col: message`, pointing into the
  RUDO file for the runtime's own checks.
- A build or run that exceeds its limit (300 s build, 30 s run; both set by
  `UDO_RUDO_TIMEOUT_MS`) fails with "timed out"; a binary that writes no
  document fails as such. All of these are stage `rust`; a document that
  fails the schema is stage `schema`.

## Performance

Measured on an Apple Silicon Mac, Rust 1.99, `examples/Product.rudo.rs`,
through `parseUdoFile`:

| Run | Time |
| --- | --- |
| Cold (empty cache: builds the runtime crate and the eval binary) | about 0.5 s |
| Warm (recompiles only the definition) | 0.23 to 0.31 s |
| PUDO, for comparison | about 0.05 s |

The very first cargo invocation after installing a toolchain can take a few
seconds longer while rustup and the OS warm up. Rust 1.87 (Homebrew) gives
similar figures.

## Limitations

- Each evaluation compiles, so RUDO is several times slower than PUDO or
  JSON; batches of files are evaluated one after another under the lock.
  A single binary evaluating many files at once would be faster and is not
  done yet.
- The definition must be self-contained: no other crates, no `mod` that
  pulls in further files.
- Only `define` is called, so a file declares exactly one resource.
- `Writes::Open`, `.tenant(true)` and `Controller` left unset are the schema
  defaults and are left out of the document, as PUDO does.
- Editor support needs the optional stub crate above; it is not generated
  for you.
- Needs a Rust toolchain wherever `udo` runs, CI included.
