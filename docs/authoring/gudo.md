# GUDO: writing a UDO in Go

Status: placeholder. `src/authoring/gudo.ts` returns a stage `go` failure
("not implemented yet").

GUDO is the Go-native authoring format, `{Resource}.gudo.go`, the Go twin
of PUDO (`{Resource}.pudo.php`, `docs/SPEC.md` section 2). Its runtime is
a Go module in `go/`. Evaluating a GUDO file yields the same UDO v1 document as
the equivalent `.udo.json`, validated by the same schema.

## To be written

- The runtime API: the resource type, the field builder, relationships,
  views and controller knobs, one per schema construct, as PUDO has.
- How `udo` evaluates a file (toolchain needed on PATH, caching).
- A worked example: `examples/Product.gudo.go`, kept in step with
  `examples/Product.udo.json` by a test.
- Error reporting: the `go` stage, then `schema`.
