# The `laravel-go` backend

Status: placeholder. The adapter is registered (`src/generate/adapters/laravel-go.ts`)
with no artifacts yet.

Generates a Laravel Go API (go.laravel.com) from a UDO. Select it with
`udo gen <path> --backend laravel-go` or `"backend": "laravel-go"` in
`udo/config.json`.

## Contract

The generated API must answer exactly the HTTP contract in
[`docs/WIRE.md`](../WIRE.md), and pass its checklist, so that the TS module,
the URPC client and the `react` and `autoform` frontends work unchanged.

## To be written

- Artifact table: name (prefixed `go-`), path and write mode, as in
  `docs/SPEC.md` section 6.2.
- How each UDO construct maps onto Laravel Go: models, casts, validation,
  resources, controllers, routes, tenancy and `ownedBy`.
- `udo migrate`: the `migrate` hook writes a forward-only migration (no down
  step) and patches database/migrations/migrations.go, a `var All = []db.Migration{...}` list.
- How to run the generated code and its tests.
