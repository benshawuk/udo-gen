# RUDO runtime (Rust)

Reserved for the crate that lets a UDO be written in Rust as
`{Resource}.rudo.rs`, the Rust twin of PUDO (`php/`). A RUDO file declares one
resource with a builder, and the crate's evaluator prints the same UDO v1
JSON document that `.udo.json` and `.pudo.php` produce, so the generators
never know which format was used.

`src/authoring/rudo.ts` runs the evaluator and validates its output with
`validateDocument`. The format is described in `docs/authoring/rudo.md`.

Not implemented yet.
