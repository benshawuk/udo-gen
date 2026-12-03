# The `laravel-rust` backend

Status: placeholder. The adapter is registered (`src/generate/adapters/laravel-rust.ts`)
with no artifacts yet.

Generates a Laravel Rust API (the `laravel-rust` crate) from a UDO. Select it with
`udo gen <path> --backend laravel-rust` or `"backend": "laravel-rust"` in
`udo/config.json`.

## Contract

The generated API must answer exactly the HTTP contract in
[`docs/WIRE.md`](../WIRE.md), and pass its checklist, so that the TS module,
the URPC client and the `react` and `autoform` frontends work unchanged.

## To be written

- Artifact table: name (prefixed `rust-`), path and write mode, as in
  `docs/SPEC.md` section 6.2.
- How each UDO construct maps onto Laravel Rust: models, casts, validation,
  resources, controllers, routes, tenancy and `ownedBy`.
- `udo migrate`: the `migrate` hook writes a forward-only migration (no down
  step) and patches a `mod.rs` (or the crate's equivalent) listing every migration module.
- How to run the generated code and its tests.
