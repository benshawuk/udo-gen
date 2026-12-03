# rudo: the RUDO runtime (Rust)

The crate that lets a UDO be written in Rust as `{Resource}.rudo.rs`, the
Rust twin of PUDO (`php/`). A RUDO file declares `pub fn define() -> Resource`
with this crate's builder, and evaluating it prints the same UDO v1 JSON
document that `.udo.json` and `.pudo.php` produce, so the generators never
know which format was used.

```rust
use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .soft_deletes()
        .fields(|t| {
            t.string("title").required().max(255);
        })
}
```

Zero dependencies (the JSON writer is hand-written in `src/json.rs`),
edition 2021, MSRV 1.75.

`src/authoring/rudo.ts` builds and runs the evaluator and validates its
output with `validateDocument`. The format, the API, editor setup and
evaluation are described in `docs/authoring/rudo.md`.

`cargo test` here runs the writer's unit tests and the doc examples.
