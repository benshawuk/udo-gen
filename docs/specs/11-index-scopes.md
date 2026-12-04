# 11 - Named scopes on the index

Status: specced, not built. Needs ruling R11.1.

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

Until R11.1 is ruled, `scopes` stays reserved: accepted, documented as
unused, and generating nothing.
