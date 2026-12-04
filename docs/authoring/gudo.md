# GUDO: writing a UDO in Go

GUDO is the Go-native authoring format, `{Resource}.gudo.go`, the Go twin of
PUDO (`{Resource}.pudo.php`, `docs/SPEC.md` section 2). A GUDO file declares
one resource with a fluent builder. Evaluating it yields the same UDO v1
document as the equivalent `.udo.json` or `.pudo.php`, validated by the same
schema, so every generator is shared between the formats.

It is meant for Laravel Go apps: the file lives inside the app (for example
`<app>/udo/Product.gudo.go`), reads as ordinary Go with full editor support,
and stays out of the app's own build.

- Runtime: the Go module in `go/`, module path
  `github.com/benshawuk/udo-gen/go/gudo`, standard library only, `go 1.22`.
- Evaluator: `parseGudoFile` in `src/authoring/gudo.ts`.
- Needs: a Go toolchain (1.22 or newer, or any Go with `GOTOOLCHAIN=auto`) on
  `PATH`.

## Project setup: do this first

A `.gudo.go` file carries `//go:build udo`, which keeps it out of `go build`,
`go vet` and `go test`. `go mod tidy` is different: it reads files of every
build tag, so in a Laravel Go app it fails on the GUDO import until `go.mod`
points the runtime at the copy shipped in the npm package. Add these two
lines to the app's `go.mod`, once, before the first `.gudo.go` file:

```
require github.com/benshawuk/udo-gen/go/gudo v0.0.0

replace github.com/benshawuk/udo-gen/go/gudo => ./node_modules/udo-gen/go
```

or, from the app root:

```sh
go mod edit \
  -require=github.com/benshawuk/udo-gen/go/gudo@v0.0.0 \
  -replace=github.com/benshawuk/udo-gen/go/gudo=./node_modules/udo-gen/go
```

The runtime has no dependencies, so this adds nothing else to `go.mod` or
`go.sum`. `udo init` writes both lines (and leaves a `go.mod` that already has
the `replace` or `ignore ./udo` alone). `udo gen --backend laravel-go` prints a one-line hint with these
lines when the app holds `.gudo.go` files and `go.mod` has neither the
`replace` nor `ignore ./udo` (the alternative below).

## A complete, annotated example

`examples/Product.gudo.go`, which a test keeps identical in output to
`examples/Product.udo.json` and `examples/Product.pudo.php`:

```go
//go:build udo

// The constraint above is required, before the package clause and followed
// by a blank line. It keeps the file out of the app's `go build ./...`,
// `go vet ./...` and `go test ./...`.

package udo // any package name except main

import "github.com/benshawuk/udo-gen/go/gudo"

// The file is Product.gudo.go, so it declares func Product. The resource
// name comes from the file name; r.Name("...") overrides it.
func Product(r *gudo.Resource) {
	// Document-level facts. Anything not set keeps its schema default and is
	// left out of the document (timestamps on, factory auto, writes open...).
	r.Table("products").SoftDeletes()

	// Columns, in declaration order (the order drives the form layout).
	// Field names are exactly the snake_case column names.
	t := r.Fields()

	t.String("title").Required().Max(255)

	// Unique(): unique index plus a backend unique rule.
	t.String("slug").Required().Format("slug").Max(255).Unique()

	t.Text("description").Format("richText").Nullable()

	// Decimal(name, precision, scale), both optional.
	t.Decimal("price", 10, 2).Format("currency").Required().Min(0)

	// Enum is a string column constrained to its values.
	t.Enum("status", "draft", "published", "archived").Required().Default("draft")

	// A foreignId with References implies the belongsTo relationship.
	t.ForeignID("category_id").Required().
		References("categories.id").CascadeOnDelete().
		DisplayField("name")

	t.UnsignedInteger("stock_count").Default(0)

	// Single-column index on the field...
	t.DateTime("published_at").Nullable().Index()

	// ...composite indexes on the Blueprint.
	t.Index("status", "published_at")

	// Only the relationships NOT implied by a foreignId.
	rel := r.Relations()
	rel.BelongsToMany("tags", "Tag").Pivot("product_tag")
	rel.HasMany("reviews", "Review")

	// The "auto" controller with its knobs.
	r.Controller(gudo.AutoController().
		EagerLoad("category").
		DefaultSort("-created_at").
		PageSize(50))
}
```

Facts only, as with PUDO: a definition should read as a declaration. Loops
and helpers compile, but each file is evaluated on its own (see Limitations).

## The file convention

| Rule | Why |
| --- | --- |
| Named `{Resource}.gudo.go`, `{Resource}` PascalCase | the resource name comes from the file name |
| First line(s): `//go:build udo`, before `package` | normal builds of the host app skip the file; the evaluator builds with `-tags udo`. A file without it is rejected with a stage `go` error |
| Any package name except `main` (`udo` by convention) | the evaluator imports the file as a package |
| Declares `func {Resource}(r *gudo.Resource)` | the evaluator calls it with a resource named after the file |
| Imports only `gudo` and the standard library | the file is compiled alone, outside the app's module |

Several GUDO files can share one directory and package (`<app>/udo/`), since
each declares a differently named function.

## API reference

Everything lives in package `gudo`. Builders are pointers whose setters return
the receiver, so calls chain. Every setter mirrors a PUDO method; the JSON
property it writes is in the right-hand column.

### Resource (`r *gudo.Resource`)

| Go | PUDO | Document |
| --- | --- | --- |
| `r.Name("Widget")` | `$resource` | `resource` (defaults to the file name) |
| `r.TypeOnly()` | `$typeOnly = true` | `typeOnly: true` (a type-only description: frontend types only) |
| `r.Table("products")` | `$table` | `table` |
| `r.Timestamps(false)` | `$timestamps = false` | `timestamps: false` |
| `r.SoftDeletes()` | `$softDeletes = true` | `softDeletes: true` |
| `r.Controller(gudo.AutoController()...)` | `controller()` returning `Controller::auto()` | `controller: {mode: "auto", ...}` |
| `r.CustomController()` | `controller()` returning `'custom'` | `controller: "custom"` |
| `r.CustomTransformer()` | `$transformer = 'custom'` | `transformer: "custom"` |
| `r.CustomRequest()` | `$request = 'custom'` | `request: "custom"` |
| `r.NoFactory()` | `$factory = false` | `factory: false` |
| `r.Tenant("team_id")` | `$tenant = 'team_id'` | `tenant: "team_id"` |
| `r.NoTenant()` | `$tenant = false` | `tenant: false` |
| `r.TenantConfig().Key("team_id").ParentValidation(false)` | `$tenant = [...]` | `tenant: {key, parentValidation}` |
| `r.Writes(gudo.WritesReadonly)` / `gudo.WritesCustom` / `gudo.WritesOpen` | `$writes` | `writes` (omitted when open) |
| `r.Nav().Section("Content").Icon("newspaper").Order(20)` | `$nav` | `nav` |
| `r.Append("has_password", gudo.TypeBoolean)` | `$appends` | `appends.has_password: {type}` |
| `r.Append("display_name", gudo.TypeString).Nullable()` | `$appends` array form | `appends.display_name: {type, nullable: true}` |
| `r.Append("tier", gudo.TypeString).Values("a", "b").NotInResource()` | `$appends` array form | `appends.tier: {type, values, inResource: false}` |
| `r.ResourceField("can_edit", gudo.TypeBoolean)` | `$resourceFields` | `resourceFields.can_edit: {type}` |
| `r.ResourceField("plan", gudo.TypeString).Values("free", "team").Nullable()` | `$resourceFields` array form | `resourceFields.plan: {type, values, nullable: true}` |
| `r.Fields()` | `fields(Blueprint $table)` | `fields`, `indexes` |
| `r.Relations()` | `relationships(Relations $relations)` | `relationships` |
| `r.Views()` | `views(Views $views)` | `views` |

### Blueprint (`t := r.Fields()`)

One method per UDO primitive, each returning a `*gudo.Field`:

`String(name, length...)`, `Text`, `LongText`, `MediumText`, `Integer`,
`BigInteger`, `TinyInteger`, `UnsignedInteger`, `UnsignedTinyInteger`,
`SmallInteger`, `UnsignedSmallInteger`, `UnsignedBigInteger`,
`Decimal(name, precision, scale)` (both optional), `Float`, `Double`,
`Boolean`, `Date`, `DateTime`, `Timestamp`, `Time`, `JSON`, `UUID`,
`ForeignID`, `Binary`, plus:

- `Enum(name, values...)`: a `string` column with `values`.
- `Add(name, gudo.TypeX)`: any primitive by its `gudo.Type` constant.
- `Index(cols...)` and `Unique(cols...)`: composite indexes (two or more
  columns), each returning a builder with `.Name("custom_name")`.

Declaring a field twice is an error reported at the second declaration's line.

### Field

| Go | Document |
| --- | --- |
| `.Format("email")` | `format` |
| `.Required()`, `.Nullable()`, `.Unique()`, `.Index()` | `required`, `nullable`, `unique`, `index` |
| `.Default(v)` (string, any Go number, bool, or `nil` for NULL) | `default` |
| `.Max(n)`, `.Min(n)` (float64; untyped constants just work) | `max`, `min` |
| `.Length(n)`, `.Precision(n)`, `.Scale(n)` | `length`, `precision`, `scale` |
| `.Values(v...)` (strings or numbers) | `values` |
| `.References("users.id")` | `references` |
| `.OnDelete(gudo.Cascade / Restrict / SetNull / NoAction)`, or `.CascadeOnDelete()`, `.RestrictOnDelete()`, `.NullOnDelete()`, `.NoActionOnDelete()` | `onDelete` |
| `.DisplayField("name")` | `displayField` |
| `.Label("key")` | `label` |
| `.Hidden()` | `hidden` |
| `.Cast("encrypted")` | `cast` |
| `.BelongsTo("reviewer")`, `.NoBelongsTo()` (foreignId only) | `belongsTo: "reviewer"`, `belongsTo: false` |
| `.NotInResource()` | `inResource: false` |
| `.RenamedFrom("old_name")` | `renamedFrom` |
| `.BackendRules(r...)`, `.FrontendRules(r...)` | `validation.backend`, `validation.frontend` |
| `.SkipBackendRules(r...)`, `.SkipFrontendRules(r...)` | `validation.skip.backend`, `validation.skip.frontend` |
| `.Widget(w)`, `.Help(key)`, `.Placeholder(key)`, `.DisplayFormat(f)` | `ui.widget`, `ui.help`, `ui.placeholder`, `ui.format` |

### Relations (`rel := r.Relations()`)

`HasOne(name, model)`, `HasMany`, `BelongsToMany`, `MorphMany`, `MorphTo`,
each returning a `*gudo.Relation` with `.ForeignKey(col)`, `.LocalKey(col)`,
`.Pivot(table)`, `.PivotColumns(func(t *gudo.Blueprint) {...})` (the pivot's own columns,
declared as fields are), `.PivotTimestamps()`, `.PivotOwnedElsewhere()` (no pivot
migration), `.PivotMigration()` (write the pivot migration even in an existing app,
docs/SPEC.md 3.3), `.PivotKeys(own, related)` (the pivot's key columns, when not
`{model}_id`), `.SyncVia("payload", "endpoint")` (the write paths, docs/WIRE.md 5.4),
`.MorphName(name)` and, for a `MorphTo`, `.Models(names...)`
(every possible parent, for the frontend type). There is no `BelongsTo`: it
is inferred from `ForeignID(...).References(...)`, and named with
`.BelongsTo(name)` on the field.

### Values (`gudo.Value`)

A resource field's type is a `gudo.Value`: any `gudo.Type` except
`TypeForeignID`, `gudo.ListOf(v)` (a list of `v`), or
`gudo.ObjectOf(func(o *gudo.ValueFields) { ... })`, whose `o.Field(name, v)`
declares each key in the order it is sent and returns a builder with
`.Nullable()` and `.Values(...)`:

```go
r.ResourceField("watchers", gudo.ListOf(gudo.ObjectOf(func(o *gudo.ValueFields) {
	o.Field("id", gudo.TypeInteger)
	o.Field("since_on", gudo.TypeDate).Nullable()
})))
```

`.Values` on a list or an object, a foreign id as a value, and an object with
no fields are errors reported at the line that made them.

### Views (`v := r.Views()`)

```go
v.Form().Fields("title", "slug", "status").Layout(gudo.TwoColumn) // or gudo.SingleColumn
v.Table().
	Columns(
		gudo.Col("title").Sortable(),
		gudo.Col("author.name"), // no options: written as the bare string
		gudo.Col("rating").Align(gudo.AlignRight).Format("percent"),
		gudo.Col("status").Label("key").Badge(), // AlignLeft, AlignCenter, AlignRight
	).
	Search("title", "body").
	DefaultSort("-published_at").
	PageSize(25)
v.Card().Title("title").Subtitle("author.name").Body("excerpt", "status")
```

### Controller

`gudo.AutoController()` returns a `*gudo.ControllerConfig` with
`.EagerLoad(rel...)`, `.Scopes(s...)`, `.Search(col...)`, `.DefaultSort(s)`,
`.PageSize(n)` and `.OwnedBy(col)`.

### Programmatic use

`gudo.New("Product")` builds a resource without the evaluator and
`r.JSON()` returns the document, or an authoring error (`*gudo.Error`, with a
`file:line` position where one is known).

## Editor setup (optional)

The evaluator needs nothing from the app. For completion, hover and
diagnostics in the editor, keep the `require` and `replace` of "Project
setup" above, then tell gopls to build with the tag. VS Code
(`settings.json`):

```json
{ "gopls": { "buildFlags": ["-tags=udo"] } }
```

Neovim (`lspconfig`): `settings = { gopls = { buildFlags = { "-tags=udo" } } }`.
`go vet -tags udo ./udo/` checks the files from the command line.

An app that wants no `go.mod` change can instead add `ignore ./udo` to its
`go.mod` (Go 1.25+): `go build`, `go vet` and `go mod tidy` then skip the
directory entirely, at the cost of editor support for it.

Checked against a copy of the Laravel Go skeleton (module `app`, Go 1.27)
with `udo/Product.gudo.go` added: `go build ./...` and `go vet ./...` pass
with no setup; `go mod tidy` fails with no setup (it cannot find the module),
and passes with either the `require`/`replace` above or `ignore ./udo`; with
the `require`/`replace`, `go vet -tags udo ./udo/` passes too.

## How evaluation works

`parseGudoFile(path)`:

1. Checks the file name (`{Resource}.gudo.go`, PascalCase) and the
   `//go:build udo` constraint.
2. Looks up the JSON cache: a SHA-256 of the file's bytes, the runtime's
   sources and the evaluator version. A hit returns without starting Go.
3. Otherwise writes a throwaway module to a fresh temp directory:
   - `go.mod`: `module gudoeval`, `go 1.22`, `require` the runtime and
     `replace` it with the absolute path of the package's `go/` directory;
   - `def/{Resource}.gudo.go`: the user's file, unchanged;
   - `main.go`: `func main() { gudo.Run("Product", def.Product) }`.
4. Runs `go run -trimpath -tags udo .` there with `GOTOOLCHAIN=auto`,
   `GOFLAGS=-mod=mod`, `GOWORK=off` and `GOPRIVATE` set to the runtime's
   path. Nothing is fetched: the runtime is local and uses only the standard
   library. The temp directory is removed afterwards.
5. Parses stdout as JSON, caches it and returns
   `validateDocument(path, document)`.

`-trimpath` keeps Go's build-cache keys independent of the temp directory, so
the compiled runtime and even the linked executable (Go 1.24+ caches `go run`
binaries) are reused across runs.

Errors are stage `go`, one message per line, with paths mapped back to the
user's file:

- no `go` on `PATH`: `'go' binary not found on PATH. GUDO files (.gudo.go)
  need a Go 1.22+ toolchain to evaluate.`;
- compile errors: `/abs/path/Product.gudo.go:8:13: r.Fields().Strng undefined (...)`;
- a missing or misdeclared function: a line explaining the convention;
- authoring mistakes: `/abs/path/Product.gudo.go:12: Field 'name' is declared twice.`;
- a panic in the definition: the panic, then each `.gudo.go` frame;
- a timeout (default 180 s), or output that is not JSON.

A document that evaluates but breaks the schema fails at stage `schema`, as
for every format.

Environment knobs: `UDO_GUDO_CACHE_DIR` (default `$TMPDIR/udo-gen-gudo`),
`UDO_GUDO_NO_CACHE=1` (skip reading the JSON cache), `UDO_GUDO_TIMEOUT_MS`.

## Performance

Measured on an Apple Silicon Mac with go1.26.4, evaluating
`examples/Product.gudo.go` through `parseUdoFile`:

| Case | Time |
| --- | --- |
| Cold: empty Go build cache (compiles the standard library packages used, the runtime and the file) | 2.4 s |
| After editing the file (runtime cached; compile and link the file) | 0.5 to 0.8 s |
| Unchanged file, JSON cache bypassed (Go's executable cache hit) | 50 to 160 ms |
| Unchanged file, JSON cache hit | under 1 ms |

## Limitations

- **Single file, self-contained.** Each file is compiled alone with the
  runtime, so it may import only `gudo` and the standard library, and cannot
  call helpers defined in other files of its package or in the app.
- **A Go toolchain is needed** wherever GUDO files are evaluated (CI included).
  Without one, the parse fails at stage `go`.
- **Explicit defaults are not written**, exactly as in PUDO: `Required()` has
  no "false" form, `Writes(gudo.WritesOpen)` writes nothing, and a table
  column with no options is always the bare string shorthand. The documents
  mean the same; they are not byte-identical to a JSON file that spells the
  defaults out.
- **Not published.** The runtime is only reachable through the `replace` to
  the copy in `node_modules/udo-gen/go`, until the repository is public.
