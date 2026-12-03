# udo-gen - TODO

Master task list. Near-term goal: open-source the repo on GitHub.

## Open-source / publish

- [ ] Make the GitHub repo (`benshawuk/udo-gen`) public.
- [x] Rewrite the README: short UDO concept + one fully annotated example that
      exercises all syntax and lists every generator ("adapter").
- [x] Add a `LICENSE` file (MIT).
- [x] Add `license`, `repository`, `author`, `homepage`, `bugs`, and `keywords`
      fields to `package.json`.
- [x] Confirm publish contents: add a `files` allowlist (or `.npmignore`) so only
      `dist/`, `schema/`, `templates/`, `bin/`, `README`, `LICENSE` ship. Also
      ships `php/`, which the CLI needs at runtime to evaluate `.pudo.php` files.
- [x] Add CI (GitHub Actions): install, `pnpm build`, `pnpm test` on push/PR.
      See `.github/workflows/ci.yml` (Node LTS, pnpm from `packageManager`, PHP 8.3).
- [x] Add `CONTRIBUTING.md` (optional, nice for OSS).

## Platform adapters (keep the UDO as the master resource)

- [x] Formalize the adapter interface so a target stack is a registered, pluggable
      set of `render*(doc)` modules + templates rather than hard-wired imports in
      `src/generate/index.ts`. See `src/generate/adapter.ts` and
      `src/generate/adapters/`; react and autoform output proven byte-identical.
- [x] Add a `--target` (or config) selector so `udo gen` can emit for a chosen
      stack instead of always Laravel + React. Done for the frontend:
      `udo gen <path> --target react|autoform` (default `react`). The `autoform`
      target emits `{feature}/validation/generated.ts` (regen) +
      `autoform-config.ts` (scaffold-once) instead of the ResourcePage scaffold;
      see `src/generate/autoform.ts`.
- [x] Prove agnosticism with a second adapter set (e.g. Django/DRF backend or a
      Vue/Svelte frontend) against the unchanged schema. (`autoform` is the first
      proof on the frontend side.)
- [x] Document "writing your own adapter" once the interface is stable.
      First cut in `docs/SPEC.md` section 6.6; expand with a worked example when
      a second backend exists.
- [x] `laravel-go` backend (Laravel Go, go.laravel.com 0.1): artifacts prefixed
      `go-`, templates in `templates/go/`, a forward-only `migrate` hook that
      also patches `database/migrations/migrations.go`. Passes the
      `docs/WIRE.md` exchanges live on PostgreSQL and MariaDB
      (`UDO_LIVE_GO=1`); see `docs/backends/laravel-go.md`.
- [x] `laravel-rust` backend (crate `laravel-rust` 0.1): artifacts prefixed
      `rust-`, templates in `templates/rust/`, a forward-only `migrate` hook
      (the framework compiles every migration file, so there is no registry).
      Passes the `docs/WIRE.md` exchanges live on PostgreSQL and MariaDB
      (`UDO_LIVE_RUST=1`); see `docs/backends/laravel-rust.md`.
- [x] GUDO, a UDO written in Go (`{Resource}.gudo.go`): the stdlib-only Go
      module in `go/` and `parseGudoFile` in `src/authoring/gudo.ts`. See
      `docs/authoring/gudo.md`.
- [x] RUDO, a UDO written in Rust (`{Resource}.rudo.rs`): the dependency-free
      crate in `rust/` and `parseRudoFile` in `src/authoring/rudo.ts`. See
      `docs/authoring/rudo.md`.
- [ ] Live-verify the Go and Rust backends on MySQL proper (only MariaDB was
      available); the MySQL rules are handled in code but not exercised.
- [x] Make the `laravel` adapter emit a `date` field as a bare `YYYY-MM-DD`
      on every path (`docs/WIRE.md` section 6.2): the generated
      `app/Casts/UdoDay.php` class cast on every `date` field (its own date
      cast included), so the Resource, `toArray()` and a related object all
      print the day; the Resource also formats any `DateTimeInterface`.
      Verified on Laravel 13.35 with an Australia/Sydney app timezone against
      PostgreSQL and MariaDB.
- [x] Public route keys (`routeKey`) and issued references
      (`format: "reference"`) on all three backends, the TS module and URPC
      (docs/SPEC.md section 3.7, docs/WIRE.md 2.3 and 8.6).
- [ ] autoform with a routeKey resource: autoform has no option for the
      field a member URL is built from, so its update and delete call
      `${endpoint}/${item.id}`, which answers 404. `udo gen --target autoform`
      warns and lists the issued key in `visibleFields`. autoform needs a key
      option (for example `crud.routeKey`) read in
      `src/hooks/use-crud-mutations.ts` (update and delete URLs, lines 75
      and 107), `src/hooks/use-delete-modal.ts` (line 117),
      `src/hooks/use-modal.ts` (line 35, which also coerces the id to a
      number), `src/components/autoform/use-autoform-setup.ts` (the edit
      URL, line 30) and `src/core/form/optimistic-updates/edit.ts` (the row
      match, lines 62 to 65); then emit it from `src/generate/autoform.ts`.
- [ ] Route-key polish in the React list page (`resource-page-runtime`,
      scaffold-once): show the route key instead of `id` in its first column.

## Generator / CLI

- [x] `udo gen` real-file generation is wired in `src/generate/index.ts`; the
      README quick-start still describes `gen-preview` as the proven path - verify
      `gen` end-to-end against a real Laravel project and update docs. Verified on
      a copy of `laravel/udo-test` (10 resources, fresh and upgrade runs,
      migrate/rollback, an API feature test per resource, tsc and vite build).
      Found and fixed: `unique: true` had no validation rule (duplicates were a
      500), own-column `unique:` strings rejected updates, slug factories ignored
      `max`.
- [x] Write the locked v1 design doc referenced by the README (`docs/SPEC.md`).
- [x] Field rename support in `udo migrate` (currently drop+add; flagged for
      manual data migration). Explicit `renamedFrom` marker on the field
      (JSON and PUDO); emits `renameColumn`, never guessed.
- [x] `morphTo` example in the README is mildly contrived - revisit once a real
      polymorphic resource exists in the examples. Moved out of the Article tour
      into a Comment snippet with the morph columns; a `morphName` that differs
      from the relation name is now passed to `morphTo()`.
- [x] Pivot columns on `belongsToMany` (the model-types pivot gap): declared
      inline in all four formats, typed on the `pivot` object, loaded and
      encoded by the PHP (generated Pivot class), Go (join-row struct) and Rust
      (`#[join_row]`) backends, with a create-once pivot migration on all three;
      live on PostgreSQL and MariaDB. See docs/SPEC.md 3.3.
- [ ] Spec 01's remainder: writing pivot rows (`sync` payload or endpoint),
      `udo migrate` for pivot tables, custom pivot keys (and so pivot columns
      on a model related to itself).

## Docs / examples

- [x] Add a third worked example to `examples/` matching the README tour resource
      (Article), or trim the README example to reference `examples/Product`.
      `examples/Article.udo.json` is the README block; `tests/examples.test.ts`
      keeps it, the README and `Article.pudo.php` in step.
- [x] Generate an API reference for the UDO types from `src/types.ts`.
      `pnpm docs:api` writes `docs/API.md`; a test fails when it drifts.

## Housekeeping

- [x] `.DS_Store` - confirmed none tracked and pattern is git-ignored.
- [x] `package.json` scripts - confirmed no duplicate keys.
