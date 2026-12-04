# 11 - Named scopes on the index

Status: built on the recommended default of R11.1 (always applied, as hand-written
functions), with an unwritten scope passing through rather than throwing: every backend, all
four authoring formats, docs/WIRE.md section 10.2, WIRE-42.

## Problem

`controller.scopes` has been accepted by the schema and by every authoring
format (PUDO `->scopes(...)`, GUDO `.Scopes(...)`, RUDO `.scopes(...)`) since
the first schema, and no generator reads it. Search, its sibling, is built
(docs/WIRE.md section 10.1). Scopes are not, because the schema says only
"named scopes applied to the index query", and that leaves two decisions a
generator cannot make:

1. **Who chooses a scope.** Either every scope is always applied to the index
   (a `published` scope hides drafts from every list), or the client picks
   one with a query parameter (`GET /api/articles?scope=published`).
2. **Where a scope's body lives.** A scope is logic, which a UDO never holds.
   On `laravel` it is an Eloquent local scope (`scopePublished`) in the model
   extension. Go and Rust have no local scopes: the body would be a hook in
   the scaffold-once handler file (`udogen/hooks` on Go, the model extension
   on Rust), one function per name.

## Recommended default (R11.1)

**Always applied, as hooks.** Each named scope is applied to the index query
(and only the index: show, update and destroy stay as they are, so a row a
scope hides is still addressable, as it is today with a custom controller).

- `laravel`: `$query->{name}()` in `index()`, calling the model extension's
  `scope{Name}`; the model extension scaffold gains a stub per scope that
  throws `LogicException` until written, like the resource-field hooks.
- `laravel-go`: `query = hooks.{Name}Scope(r, query)` in `udoIndex`, with a
  stub written once into `udogen/hooks`.
- `laravel-rust`: `query = {Model}::{name}_scope(&request, query)` in
  `index`, with a stub in the model extension.
- No wire contract change beyond "the index lists the rows the scopes keep",
  checked by a live exchange per backend with a scope that filters on a
  column.

Why not client-chosen: a client-picked scope is a filter, which belongs with
filtering in general (`?status=`), a separate design; and an always-applied
scope covers the common case (`active`, `published`, `visible`) that today
pushes resources into `controller: "custom"`.

## As built

R11.1's default, with one change the review of this spec asked for: a scope
whose body is not written keeps every row instead of throwing. A thrown stub
would turn every existing index that declares `scopes` (the Article example
among them) into a 500 on regeneration, and an existing model extension never
receives a scaffold-once stub, so a plain call would fail with an undefined
method. Passing through is exactly what `scopes` did before it was generated.

- `laravel`: `index()` calls `$this->udoApplyScopes($query, [...])` after the
  ownership scope. It applies each scope the model has (`hasNamedScope` sees
  a `scope{Name}` method or a `#[Scope]` one) and that takes the builder
  alone, through `$query->scopes([$scope])`, which reaches the model's scope
  directly and groups its conditions. A new model extension gets a
  `scope{Name}(Builder $query): void` stub with an empty body.
- `laravel-go`: the handlers file declares an interface per scope,
  `udo{Name}Scope`, and `udoScopes` calls the method on the model when the
  model has it (`any(&models.X{}).(udo{Name}Scope)`), in `udoIndex` before
  the search, through the builder's `Scope`, which brackets the conditions
  the method adds. A new model extension gets `func (X) {Name}Scope(r
  *web.Request, query *model.Builder[X]) (*model.Builder[X], error)`
  returning the query.
- `laravel-rust`: the handlers file declares a private trait,
  `UnwrittenScopes`, whose `{name}_scope` functions return the query, and
  implements it for the model. The index calls `X::{name}_scope(&request,
  query)`; Rust resolves a path to an inherent function before a trait's, so
  a function of that name in an `impl X` block in `src/models/{x}.rs` takes
  over without touching generated code. A new model extension gets that
  function as a stub. `{name}` is the scope's name in snake case.

The functions take the request (Go and Rust), so a scope can read the
signed-in user or a header; the Go method can fail with an error, which the
index answers as a 500.

A scope's conditions are grouped in parentheses and ANDed (the second
review's C1): a body written as `where(...)->orWhere(...)`, the ordinary
local-scope idiom, narrows the list and never widens the tenant, soft-delete
and ownership filters. Eloquent groups a local scope's wheres; Go applies the
method through `query.Scope`; the Rust builder has no top-level OR.

A scope that passes through is never silent (the second review's I1). Each
backend logs a warning once per process naming the scope and what to write
(`Log::warning` in `udoApplyScopes`, `udogen.UnwrittenScope` with `slog.Warn`,
`wire::unwritten_scope` with `tracing::warn!` in the trait's bodies). That
covers an unwritten scope, a misspelt one, a Go method of another signature
(the interface assertion fails) and a PHP scope that needs arguments the index
cannot give, which would otherwise be a 500 (`ArgumentCountError`). `udo
check` reads the model extension and lists the same cases as warnings.

A name that Laravel's Eloquent or query builder already has as a method
(`latest`, `oldest`, `with`, `withTrashed`, ...) is accepted. The `laravel`
index calls `$query->scopes([$scope])`, which goes straight to the model's
scope (checked on Laravel 13.35: `scopes(['latest'])` runs `scopeLatest`,
grouped, where `->latest()` would add an `order by`), and the Go and Rust
methods (`LatestScope`, `latest_scope`) never shared a namespace with the
builder, so no name breaks on any backend. An earlier draft refused these
names; the third review's M2 found the reason no longer held. Elsewhere in a
Laravel app `Post::latest()` still reaches the builder's method, which WIRE
10.2 mentions.

## Authoring syntax

```jsonc
"controller": { "mode": "auto", "scopes": ["published", "notArchived"] }
```

PUDO `Controller::auto()->scopes('published', 'notArchived')`, GUDO
`gudo.AutoController().Scopes("published", "notArchived")`, RUDO
`Controller::auto().scopes(["published", "notArchived"])`, each giving the
JSON above. A name is a method name, `^[a-z][A-Za-z0-9]*$`, and appears once
(the schema says so); `notArchived` is `scopeNotArchived` on `laravel`,
`NotArchivedScope` on `laravel-go` and `not_archived_scope` on
`laravel-rust`.

## Backwards compatibility

- A UDO that already declares `scopes` keeps working on regeneration: its
  index behaves as before until a scope's body is written, because the
  existing model extension (scaffold-once) has none and every backend passes
  an unwritten scope through.
- To get the stubs into an existing extension, add them by hand (the
  signatures are in docs/WIRE.md section 10.2), or delete the extension and
  run `udo gen` to scaffold a fresh one (it holds nothing else on Go and
  Rust unless appends were written there).
- A name that is not a method name (`not_archived`, `Published`) or appears
  twice was accepted, and ignored, before; validation now refuses it.
- An existing PHP scope of a declared name that takes arguments is not
  called: the index keeps every row and logs it rather than fail.

## Tests

- `tests/generate/index-scopes.test.ts`: each backend applies every scope on
  index only and before the search, grouped (Go through `query.Scope`), logs
  an unwritten one, stubs one per scope in a new extension, and validation
  refuses a bad, repeated or builder-method name; `udo check`'s scope report
  on each backend.
- `tests/wire.test.ts`: the Supplier fixture's `listed` scope keeps every row
  but is written with an OR, and two seeded rows (another tenant's, a
  soft-deleted one) are exactly what an ungrouped OR would let in.
- `tests/authoring/reads-knobs.test.ts`: the Booking twins declare a scope in
  all four formats and give byte-identical JSON.
- Live, on PostgreSQL and MariaDB: the Berth wire fixture's `charted` scope is
  written by hand in each suite (PHP model extension, Go method, Rust
  inherent function) and the Berth index exchanges list the charted berths
  only, while show still answers the uncharted one; the Booking fixture's
  `upcoming` scope is left unwritten under an extension that predates it, and
  the Go and Rust apps still build (`gofmt`, `go vet`, `cargo clippy -D
  warnings`) and list every row. The Supplier fixture's `listed` scope is
  written with an OR in each suite, and the exchange `scopes: a scope written
  with an OR keeps other tenants' and soft-deleted rows out` holds on every
  backend. Go logs Booking's unwritten scope once over two requests
  (`TestUdoUnwrittenScope`); the PHP suite's Mooring fixture misspells one
  scope and gives another an argument, and the index keeps every row, logs
  each once, and `udo check` names both.
