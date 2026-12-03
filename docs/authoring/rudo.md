# RUDO: writing a UDO in Rust

Status: placeholder. `src/authoring/rudo.ts` returns a stage `rust` failure
("not implemented yet").

RUDO is the Rust-native authoring format, `{Resource}.rudo.rs`, the Rust twin
of PUDO (`{Resource}.pudo.php`, `docs/SPEC.md` section 2). Its runtime is
a crate in `rust/`. Evaluating a RUDO file yields the same UDO v1 document as
the equivalent `.udo.json`, validated by the same schema.

## To be written

- The runtime API: the resource type, the field builder, relationships,
  views and controller knobs, one per schema construct, as PUDO has.
- How `udo` evaluates a file (toolchain needed on PATH, caching).
- A worked example: `examples/Product.rudo.rs`, kept in step with
  `examples/Product.udo.json` by a test.
- Error reporting: the `rust` stage, then `schema`.
