# 03 - Page size cap and unpaginated reads

Status: built (rulings R3.1 and R3.2 as recommended). Every backend answers `paginate: false` with `{"data": [...]}` (docs/WIRE.md section 7.4, WIRE-37); the URPC change is made in the per-resource file, so it works on any runtime.

## Problem

Field note, friction 1:

> **`pageSize` is capped at 200.** For a small-team product that preloads
> everything at sign-in (every card, every folder, every event) the cap is
> the wrong shape: I want "all of it" and had to accept 200 and plan a
> `fetch-all-pages` helper. Suggest either raising the cap, or a
> `Controller::auto()->unpaginated()` knob that returns the whole set.

Partly addressed in commit `221401a`: URPC gained `listPage` and `listAll`, so
the "fetch-all-pages helper" now exists (`listAll` walks every page and checks
`meta`). What is still open is the server shape: a resource that is always
read whole still pays one request per 200 rows, and the author cannot say
"this collection is small by nature". The cap itself lives in two places in
`schema/udo-v1.schema.json` (`controller.pageSize` and `views.table.pageSize`,
both `maximum: 200`) and the controller template always calls `paginate(N)`.

Paperclip sets `pageSize(200)` on BoardColumn, Card, Event, Folder and Label,
which is this problem written five times.

## Proposal

Add an explicit `paginate` knob to the controller object. Keep the 200 cap on
`pageSize`.

### JSON

```jsonc
"controller": { "mode": "auto", "paginate": false, "defaultSort": "position" }
```

`paginate`: `true` (default, today's behaviour) or `false`. When `false`,
`pageSize` is forbidden (schema `not` / `dependentSchemas`), so there is one
way to say each thing.

### PUDO

```php
return Controller::auto()->unpaginated()->defaultSort('position');
```

`Controller::toArray()` emits `'paginate' => false` only when `unpaginated()`
was called. Calling both `unpaginated()` and `pageSize()` throws a
`LogicException` in the PUDO runtime, mirroring the schema.

## What each generator emits

| Artifact | Output |
| --- | --- |
| controller-base | `index()` ends `return {R}Resource::collection($query->get());` instead of `->paginate(N)`. Owner, tenant, eager-load and sort lines unchanged. The response is `{ "data": [...] }` with no `meta` or `links`. |
| routes | Unchanged. |
| ts-module | New export `paginated = false as const` (and `paginated = true as const` otherwise, so every module exports it; additive). |
| urpc-resource | For an unpaginated resource the client is typed without `listPage` (there is no `meta` to return), and `listAll` is the same single request as `list`. This is done **in the generated per-resource file**, so it works on both the legacy and v2 runtimes: `const base = defineResource<...>({...}); export const card = { ...base, listAll: base.list } as Omit<typeof base, 'listPage'>;` (and the matching `Pick` for closed write policies). |
| urpc runtime (v2, see [04](04-urpc-laravel-transport.md)) | `defineResource` accepts `paginated?: boolean`; when false the returned object has no `listPage` and `listAll` delegates to `list`. The per-resource file then uses that instead of the spread. |
| react page runtime | Unchanged: it reads `data`, which both shapes have. |
| migration, model-base, form-request, transformer, factory, autoform | Unchanged. |

## The cap

**Ben's ruling needed (R3.1): keep 200, raise it, or make it configurable?**

- **Recommended: keep `pageSize` at 1 to 200 and add `paginate: false`.** A
  paginated page of more than 200 rows is almost always a sign the author wants
  the whole set, and `paginate: false` says that honestly. The cap keeps
  protecting resources that genuinely grow (messages, audit rows).
- Alternative: move the cap to project config (`udo/config.json`,
  `controller.maxPageSize`, default 200). This makes the schema depend on the
  config (validation then needs the project root), which `udo validate` does
  not currently need. Not recommended.

**Ben's ruling needed (R3.2): a safety ceiling on `paginate: false`?**
Recommended: none. It is an explicit, reviewed declaration on a resource the
author knows is small; a silent truncation would be worse than a slow
response. Document "use it for collections bounded by the product (a team's
boards), never for ones bounded by time (messages)".

## URPC `listAll` semantics, stated

| Resource | `list` | `listPage` | `listAll` |
| --- | --- | --- | --- |
| paginated (default) | one page, `data` only | one page with `meta` | every page, sequential, checks `meta.current_page` |
| `paginate: false` | the whole set | absent (compile error) | same as `list`, one request |

## Backwards compatibility

- Default is `true`; every existing UDO generates byte-identical PHP. The TS
  module gains one export line (`paginated`), which changes every generated
  `{R}.ts` once (reported `WRITE` on the first run after upgrading, then
  `UNCHANGED`). Consumers only see a new export.
- **Paperclip:** can replace `pageSize(200)` with `unpaginated()` on its five
  preloaded resources; its frontend `listAll` calls keep working (one request
  instead of several).
- **Implex:** uses `pageSize` values from 25 to 200; unaffected.
- **laravel/api:** no UDOs; nothing.

## Tests to write

1. Schema: `paginate: false` accepted; `paginate: false` with `pageSize`
   rejected with a single clear message (the oneOf noise filter from
   `221401a` must still hide the `oneOf` line); `pageSize: 201` still rejected.
2. PUDO: `unpaginated()` round-trip; `unpaginated()->pageSize()` throws.
3. Controller base snapshot for `paginate: false`, with and without `ownedBy`,
   tenant and eager-load. PHP syntax test.
4. TS module exports `paginated` in both cases.
5. URPC per-resource file for an unpaginated open resource and an unpaginated
   readonly resource: typecheck proves `listPage` is absent and `listAll`
   returns `Shape[]`; a runtime test with a stub transport proves `listAll`
   makes exactly one `get` call and does not call `requirePage`.
6. Integration: a fresh gen of an unpaginated resource, then a second run
   reports `UNCHANGED` for everything.

## Open questions

- **Cursor pagination** (`paginate: "cursor"`, Laravel `cursorPaginate`) would
  cover Paperclip's message history (`before={id}`). It changes the envelope
  (`meta.next_cursor`) and needs a `listCursor` URPC method. Recommended as a
  follow-up item once 02's `nestedUnder` exists, since its main use is nested
  feeds.
- Client-chosen page size (`?per_page=`, clamped to the cap) is not offered
  today. Recommended: leave out; the UDO is the place that decides.
