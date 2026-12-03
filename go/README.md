# GUDO runtime (Go)

Reserved for the Go module that lets a UDO be written in Go as
`{Resource}.gudo.go`, the Go twin of PUDO (`php/`). A GUDO file declares one
resource with a fluent builder, and the module's evaluator prints the same
UDO v1 JSON document that `.udo.json` and `.pudo.php` produce, so the
generators never know which format was used.

`src/authoring/gudo.ts` runs the evaluator and validates its output with
`validateDocument`. The format is described in `docs/authoring/gudo.md`.

Not implemented yet.
