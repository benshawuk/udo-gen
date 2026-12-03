# GUDO runtime (Go)

The Go module that lets a UDO be written in Go as `{Resource}.gudo.go`, the
Go twin of PUDO (`php/`). A GUDO file declares one resource with a fluent
builder, and evaluating it prints the same UDO v1 JSON document that
`.udo.json` and `.pudo.php` produce, so the generators never know which
format was used.

- Module path: `github.com/benshawuk/udo-gen/go/gudo` (package `gudo`).
- Standard library only; `go 1.22`.
- Not published: reach it with a `replace` to this directory (shipped in the
  npm package as `node_modules/udo-gen/go`).

`src/authoring/gudo.ts` builds a throwaway main package around the user's file
and this module, runs it and validates its output with `validateDocument`.
The format, the API and editor setup are described in
`docs/authoring/gudo.md`.
