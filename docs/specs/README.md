# udo-gen specs

Build-ready specs for the open items from the Paperclip field notes
(`docs/field-notes-2026-09-27-paperclip.md`, 27 September 2026) plus the
input-reader registry. Written against `feat/urpc-and-gaps` at `0f3d10d`.
Every claim of "fixed" below was checked against the code and its tests, not
taken from commit messages.

Each spec states the problem (quoting the field note), the UDO syntax in JSON
and PUDO, what every generator emits, the regenerate versus scaffold-once
rules it touches, backwards compatibility for Paperclip, Implex and
laravel/api, the tests to write, and open questions. Points marked
**Ben's ruling needed** carry a recommended default; an implementer may build
the recommended default unless Ben has ruled otherwise.

## Status

| # | Item | Field note | Status | Spec |
| --- | --- | --- | --- | --- |
| 01 | Pivot tables for `belongsToMany` (migration, ordering, columns, sync, TS) | friction 3 | built bar `onDelete`: inline pivot columns and timestamps (all four formats), their types, loading on every backend, and the create-once pivot migration (unique index on the pair rather than R1.1's composite primary key; R1.2's dating rule; R1.4 yes, guarded in an existing app by `migration: true`/`false`), custom pivot keys, relation writes (`sync`, WIRE 5.4) and `udo migrate` for pivots on all three backends. Still specced: `onDelete` on the pivot keys | [01-pivot-tables.md](01-pivot-tables.md) |
| 02 | Nested resources, multipart uploads, custom actions | friction 2 | specced, needs rulings R2.1, R2.2 (docs half done in `221401a`) | [02-nested-multipart-actions.md](02-nested-multipart-actions.md) |
| 03 | `paginate: false` and the 200 cap | friction 1 | built on R3.1 (cap kept, `paginate: false` added) and R3.2 (no ceiling): every backend, all four formats, the TS module (`paginated`, `collectionSchema`) and the URPC client (no `listPage`, `listAll` is one request); WIRE 7.4, WIRE-37 | [03-unpaginated-reads.md](03-unpaginated-reads.md) |
| 04 | URPC transport: `configureUrpcForLaravel`, regenerated runtime | friction 8 | specced, needs rulings R4.1, R4.2 | [04-urpc-laravel-transport.md](04-urpc-laravel-transport.md) |
| 05 | Input readers as registered adapters; PHP only for PUDO | (Ben) | specced, needs ruling R5.1 | [05-input-readers.md](05-input-readers.md) |
| 06 | `controller: custom` versus `writes: custom` | small thing 2 | built on R6.1 (knobs kept independent, the pair documented): PUDO `$controller` property, `udo validate` notes, the matrix in SPEC 3.5 | [06-controller-and-writes-knobs.md](06-controller-and-writes-knobs.md) |
| 07 | Factories: nullable `date`/`time`, exclusive column groups | friction 5 (residual) | built on R7.1 (no `CHECK`) and R7.2 (`exclusive` added): nullable temporal columns null and exclusive groups in the PHP, Go and Rust factories, the `exclusive` key in all four formats with its validation, store and update validation on every backend (WIRE 8.7, WIRE-41) and the Zod refine. Not built: the autoform mirror | [07-factory-and-exclusive-columns.md](07-factory-and-exclusive-columns.md) |
| 08 | `udo gen <dir>` in foreign-key order | "went well" workaround | built on R8.1's recommended default (top level only): `gen`, `validate`, `migrate` and `check` take a directory, a glob or several paths; `gen` and `migrate` run in foreign-key order with one clock second per new migration, manifests once | [08-batch-gen.md](08-batch-gen.md) |
| 09 | Frontend defaults in `udo/config.json` | friction 6 (residual) | built: `frontend.target`, `root`, `reactPage`, `resourcePageRuntime`, flag over config over default, on every backend | [09-frontend-config-defaults.md](09-frontend-config-defaults.md) |
| 10 | `created_at`/`updated_at` typed `InstantString` | friction 4 (residual) | absorbed by model-types; done in its chunk 1 | [10-timestamp-shape-types.md](10-timestamp-shape-types.md) |
| 11 | Named scopes on the index | (noticed) | built on R11.1 (always applied, bodies written by hand), an unwritten scope keeping every row: every backend, all four formats, WIRE 10.2, WIRE-42 | [11-index-scopes.md](11-index-scopes.md) |
| - | Model types: relations, related form, resource fields, type-only descriptions, `udo check` | (Ben) | built: all five chunks (schema, authoring, TS generator, `udo check`, golden; PHP, Go and Rust resources with live contracts; acceptance) on the recommended defaults of R-MT.1 to R-MT.6, and pivot columns with their migration (spec 01), so the pivot gap is closed | [model-types.md](model-types.md) |

## Already fixed (no spec)

| Field note item | Verified fix | Commit |
| --- | --- | --- |
| Friction 4: `date` Shape is a plain string | `date` is `DayString` + `z.string().date()`; `dateTime`/`timestamp` are `InstantString` + `z.string().datetime({ offset: true })`; module comment; README "Dates on the wire". Tested in `tests/generate/ts-module.test.ts`. (Residual: item 10.) | `221401a` |
| Friction 5: nullable timestamp filled, defaults ignored | Nullable `dateTime`/`timestamp` give `null`; a declared `default` is used. Test "uses explicit defaults and leaves nullable instants empty". (Residual: item 07.) | `221401a` |
| Friction 5: `min()`/`max()` ignored | Not reproduced: integer, decimal and float factories have honoured `min`/`max` since the first commit; Paperclip's `LabelFactory` has `numberBetween(0, 359)`. Paperclip's `EventFactory` is stale from before `221401a`. | `2de1960` |
| Friction 6: no way to skip the page scaffold | `--no-react-page` skips the page and the ResourcePage runtime; integration test. (Residual: item 09.) | `221401a` |
| Friction 7: `urpc.ts` logged `WRITE` every run | `writeIfNeeded` compares contents; identical files report `SKIP-UNCHANGED` (printed `UNCHANGED`) and keep their mtime; integration test asserts it for `urpc-manifest`, `manifest`, `model-base` and the snapshot. | `221401a` |
| Small thing 1: redundant `oneOf` line in `validate` | `validateDocument` drops a `oneOf` error when a more specific error exists under the same path; `tests/parse.test.ts` asserts the `pageSize` message appears without the `oneOf` line. | `221401a` |
| Small thing 3: no `unsignedSmallInteger` | `smallInteger`, `unsignedSmallInteger`, `unsignedBigInteger` in the schema, types, PUDO `Blueprint` and every generator, with tests. | `0f3d10d` |
| Friction 2 (docs half): say custom controllers are expected | `docs/SPEC.md` 3.4 and README "Custom controllers and relationships" say so. | `221401a` |

## Suggested build order

1. **04** first: the regenerated URPC runtime is what lets 01, 02 and 03 add
   client methods without touching project-owned files.
2. **05** any time (input side only, touches no emitter).
3. **08**, then **01** (batch mode makes pivot ordering trivial on fresh
   projects; 01's pending-pivot rule covers single-file runs).
4. **03**, **02** (02 shares the multi-line routes block entries with 01).
5. **06**, **07**, **09**, **10**: small and independent.

## Rulings needed, with recommended defaults

| Id | Question | Recommended default |
| --- | --- | --- |
| R1.1 | Pivot primary key | Composite primary key on the two keys, no `id` column (`pivot.id: true` as an opt-in) |
| R1.2 | Pivot migration timestamp | One second after the later endpoint's create migration |
| R1.3 | Default write path for a pivot | None (`sync: []`); `payload` and `endpoint` are opt-in |
| R1.4 | Emit pivot migrations for existing string-form `pivot` declarations | Yes, guarded by the skip rules (every consumer's existing pivot is skipped) |
| R2.1 | Unimplemented action stub | Throw `LogicException` (500) with a clear message; not abstract |
| R2.2 | Who stores an upload | The generated base when `columns.path` is mapped; a hook otherwise |
| R3.1 | The 200 `pageSize` cap | Keep it; add `paginate: false` |
| R3.2 | Ceiling on `paginate: false` | None |
| R4.1 | Where the URPC runtime lives | Regenerated `lib/urpc/runtime.ts` in the project; `client.ts` becomes project wiring |
| R4.2 | Default transport | Laravel-shaped `fetch` (unwrap `{ data }`, XSRF cookie, throw on non-2xx), v2 only |
| R5.1 | Paths no reader claims | Keep falling back to JSONC |
| R6.1 | `controller: custom` also drops TS write schemas? | No; keep the knobs independent and document the pair |
| R7.1 | `CHECK` constraint for exclusive columns | No |
| R7.2 | Add `exclusive` groups at all | Yes |
| R8.1 | `udo gen <dir>` recurses | No, top level only |
| R11.1 | What a named scope means | Always applied to the index, its body a hook on each backend |

## Noticed while verifying, not specced

- `controller.search` is now built: `?q=` over the declared text columns on
  every backend (docs/WIRE.md section 10.1, WIRE-38 and WIRE-39), with `q` on
  the URPC list calls. `controller.scopes` is built too (item 11,
  [11-index-scopes.md](11-index-scopes.md)).
- The ResourcePage runtime (`lib/udo-ui/resource-page.tsx`) calls `fetch`
  directly rather than URPC, so it does not benefit from item 04's transport.
