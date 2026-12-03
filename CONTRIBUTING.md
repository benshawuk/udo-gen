# Contributing to udo-gen

Thanks for taking an interest. udo-gen is pre-alpha, so the schema and the
generators still move; open an issue before starting anything large.

## Setup

You need Node 20 or later, pnpm (the version is pinned in `package.json` under
`packageManager`; `corepack enable` picks it up) and, for the PUDO and PHP
syntax tests, a PHP 8.1+ CLI on your `PATH`. Without PHP those tests skip
rather than fail.

```bash
pnpm install
pnpm build       # tsc -> dist/
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
```

CI runs the same `install`, `build` and `test` steps on every push and pull
request (`.github/workflows/ci.yml`).

## Where things live

- `schema/udo-v1.schema.json` is the source of truth for the UDO format, and
  `src/types.ts` mirrors it in TypeScript. Change both together, then run
  `pnpm docs:api` to refresh `docs/API.md` (a test fails if you forget).
- `php/src/` is the PUDO runtime. `tests/pudo.test.ts` derives its expectations
  from the JSON schema, so a new schema property without matching PUDO support
  fails the suite on purpose.
- `src/generate/` holds one `render*` module per artifact, and `templates/`
  holds the Eta template each one renders.
- `docs/SPEC.md` describes the v1 design: constructs, generators, the
  regenerated versus scaffold-once rules, and URPC.
- `src/authoring/` holds one parser per authoring format (JSONC, PUDO, and
  the planned GUDO and RUDO), all ending in the shared `validateDocument`.
- `docs/WIRE.md` is the HTTP contract every backend adapter answers, and
  `tests/fixtures/wire/` its machine-readable form.

## Making a change

- Add or update a test for any behaviour change. Generator tests assert on the
  rendered output, and `tests/php-syntax.test.ts` runs `php -l` over generated
  PHP.
- Generated output should stay stable: if a change alters the output for an
  existing UDO, say so in the pull request and explain why.
  `tests/golden.test.ts` pins every file the `laravel` backend and both
  frontend targets write for the corpus and the examples; after a deliberate
  change, refresh it with `pnpm vitest run tests/golden.test.ts -u` and review
  the diff of `tests/__golden__/`.
- Keep the UDO declarative. If expressing something needs an `if`, a loop or a
  function call, it belongs in the extension class, not the schema.
- Use British English and plain hyphens (no em or en dashes) in code, docs and
  commit messages.
- Commit messages are plain descriptive sentences.

## Licence

By contributing you agree that your contributions are licensed under the MIT
licence in `LICENSE`.
