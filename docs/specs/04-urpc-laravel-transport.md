# 04 - URPC transport wiring for Laravel

Status: specced. Other specs build on the "v2 runtime" defined here:
[01](01-pivot-tables.md) (sync), [02](02-nested-multipart-actions.md)
(nested, multipart, actions), [03](03-unpaginated-reads.md) (unpaginated).

## Problem

Field note, friction 8:

> **The URPC transport is unwired until you write `configureUrpc`** against
> your HTTP client. The README says so, but a Laravel project always wants
> the same three things (axios, CSRF, unwrap `{ data }`); shipping a
> `configureUrpcForLaravel(axiosInstance)` helper would make the first
> generated client work in one line.

and friction 7:

> **`urpc.ts` is rewritten on every gen** and logs as `WRITE` each time, which
> reads like drift when nothing changed. Idempotent output should log as
> unchanged.

Friction 7 is **fixed** (commit `221401a`): `writeIfNeeded` compares contents,
the manifest artifacts report `SKIP-UNCHANGED` (printed `UNCHANGED`), and
`tests/integration.test.ts` asserts `urpc-manifest` is `SKIP-UNCHANGED` on a
second run. Nothing to spec.

Friction 8 is open. What Paperclip wrote by hand
(`frontend/lib/urpc/configure.ts`) is 12 lines of exactly the predictable kind:
axios `get`/`post`/`patch`/`delete`, unwrap `body.data`, and a `getPage` that
keeps the paginator envelope. The shipped `fetch` default in
`templates/urpc-runtime.eta` does not unwrap `{ data }`, so with zero wiring
`get()` resolves to `{ data: Shape }` typed as `Shape`, and `list()` to the
paginator body typed as `Shape[]`: wrong at runtime, silent at compile time.

There is a structural problem underneath. `lib/urpc/client.ts` is
**scaffold-once**: it holds both the runtime (`defineResource`, `listAll`,
`requirePage`) and the project's wiring. Every improvement to the runtime
(`listPage`/`listAll` in `221401a`, and everything specs 01 to 03 need: `put`,
multipart, nested paths, unpaginated reads) never reaches an existing project,
because udo-gen never touches that file again. Paperclip's copy already
differs from what a fresh project gets.

## Proposal

Split machine-owned runtime from project-owned wiring, then ship the Laravel
wiring as a helper inside the runtime.

| File | Mode | Contents |
| --- | --- | --- |
| `{fe}/lib/urpc/runtime.ts` | **regenerated** (new) | `UrpcTransport` (now with `put` and `postForm`), `defineResource`, `defineNestedResource`, `UrpcPage`, `requirePage`, `configureUrpc`, `configureUrpcForLaravel`, `laravelFetchTransport`, `getTransport`. DO NOT EDIT header. Imports nothing but `zod` types. |
| `{fe}/lib/urpc/client.ts` | scaffold-once (existing path) | For new projects: `export * from './runtime';` plus a commented example of the one-line wiring. Yours to edit. |
| `{fe}/udo/{R}.urpc.ts` | regenerated | Imports from `@/lib/urpc/runtime` (v2) or `@/lib/urpc/client` (legacy), see "Detecting v2". |

Generated resource clients import the runtime, so one module holds the
transport singleton and every client sees the same `configureUrpc`.

### `configureUrpcForLaravel`

```ts
/** The part of an axios instance URPC uses. Structural, so axios is not imported. */
export interface AxiosLike {
  get(url: string, config?: { params?: Record<string, unknown> }): Promise<{ data: unknown; status: number }>;
  post(url: string, body?: unknown, config?: object): Promise<{ data: unknown; status: number }>;
  put(url: string, body?: unknown): Promise<{ data: unknown; status: number }>;
  patch(url: string, body?: unknown): Promise<{ data: unknown; status: number }>;
  delete(url: string): Promise<{ data: unknown; status: number }>;
}

export interface LaravelTransportOptions {
  /** GET this once before the first mutating call (Sanctum SPA auth). Default false. */
  csrfCookieUrl?: string | false;
}

/** Point URPC at a Laravel API through an axios instance. One line at boot. */
export function configureUrpcForLaravel(http: AxiosLike, options?: LaravelTransportOptions): void;
```

Behaviour, exactly Paperclip's hand-written adapter plus the new verbs:

- `get`, `post`, `put`, `patch`: return `body.data` when the body is an object
  with a `data` key, else the body (so a controller returning a bare array
  still works).
- `getPage`: return the whole body (paginator envelope intact).
- `del`: `undefined` for 204, else unwrap as above.
- `postForm(url, form: FormData)`: `http.post(url, form)` (axios sets the
  multipart boundary itself), unwrapped.
- CSRF: axios instances configured with `withCredentials` and
  `withXSRFToken` already send `X-XSRF-TOKEN`; the helper never mutates the
  instance. When `csrfCookieUrl` is set (typically `'/sanctum/csrf-cookie'`),
  the first `post`/`put`/`patch`/`del`/`postForm` awaits one shared GET of it.
- URLs are passed through untouched. Generated endpoints are absolute paths
  (`/api/cards`), so the axios instance must not also carry `/api` as its
  `baseURL`; say so in the JSDoc and the README (Paperclip uses `baseURL: ''`).

### The fetch default becomes Laravel-shaped

`laravelFetchTransport(options?: { baseUrl?: string; csrfCookieUrl?: string | false })`
implements the same contract with `fetch`: `credentials: 'include'`, JSON
headers, `X-XSRF-TOKEN` read from the `XSRF-TOKEN` cookie (URI-decoded) on
mutating calls, envelope unwrapping as above, and a thrown `UrpcHttpError`
(status, body) on a non-2xx response instead of resolving the error body as
data. The v2 runtime installs it as the initial transport, so a Laravel +
Sanctum SPA works with **zero** wiring and axios users write one line:

```ts
import { configureUrpcForLaravel } from '@/lib/urpc/runtime';
import { api } from '@/lib/config/axios-config';
configureUrpcForLaravel(api, { csrfCookieUrl: '/sanctum/csrf-cookie' });
```

**Ben's ruling needed (R4.1): runtime location.** Options:

- **A. Regenerated file in the project (recommended).** As above. No new
  runtime dependency for the frontend bundle; the runtime version always
  matches the generator that wrote the clients, because both are written by
  the same `udo gen`.
- **B. Published subpath export `udo-gen/urpc`.** Generated files import
  `udo-gen/urpc`. Cleaner in principle, but makes the CLI package (ajv,
  commander, eta, jsonc-parser) a production dependency of every frontend,
  couples the app's lockfile to the generator version, and breaks the
  `@/`-free portability for projects that consume udo-gen via `pnpm link`.
- **C. Keep one scaffold-once file and add a second scaffold-once
  `lib/urpc/laravel.ts` with the helper.** Smallest change, but does nothing
  for the structural problem and every later runtime feature hits it again.

**Ben's ruling needed (R4.2): make the fetch default Laravel-shaped.**
Recommended: yes, for v2 only (legacy projects keep their own file). udo-gen's
only backend adapter is Laravel, and the current default is wrong for it.

### Detecting v2 (no silent split-brain)

The danger in any migration is two transport singletons: generated clients
importing a new `runtime.ts` while the app still calls `configureUrpc` from an
old full-runtime `client.ts`. The new clients would then use the unconfigured
default. To rule that out:

- The v2 `client.ts` scaffold carries the marker line
  `// udo-gen:urpc-client v2`.
- `urpc-runtime` (the new regenerated artifact) and `urpc-resource` choose
  their mode per run:
  - `client.ts` absent (fresh project): write `runtime.ts` and the v2
    `client.ts`; resources import `@/lib/urpc/runtime`.
  - `client.ts` present **with** the marker: v2 as above.
  - `client.ts` present **without** the marker (every existing project):
    legacy mode. `runtime.ts` is not written; resources import
    `@/lib/urpc/client` exactly as today and use only the legacy surface
    (`defineResource` with `list`/`listPage`/`listAll`/`get`/`create`/`update`/
    `remove`). Features that need v2 (sync endpoints, nested, multipart,
    actions) emit their server side and print one notice per run:
    `urpc: lib/urpc/client.ts predates the v2 runtime; run \`udo urpc upgrade\``.
- New command `udo urpc upgrade [--frontend-root]`: writes `runtime.ts`,
  renames the existing `client.ts` to `client.legacy.ts` (never deletes
  hand-written code), writes the v2 `client.ts` whose header says to move any
  custom wiring across from `client.legacy.ts`, then regenerates nothing else
  (the next `udo gen` switches the imports). `--dry-run` prints the plan.

Legacy clients keep working unchanged forever; upgrading is a deliberate act.

## What each generator emits

| Artifact | Change |
| --- | --- |
| urpc-runtime (new, regenerated) | `{fe}/lib/urpc/runtime.ts` in v2 mode only. |
| urpc-client (renamed from today's `urpc-runtime`, scaffold-once) | Same path `{fe}/lib/urpc/client.ts`; new content is the v2 re-export stub. Artifact name kept as `urpc-runtime` alias for `gen-preview -a` compatibility. |
| urpc-resource | Import path chosen by mode. Otherwise unchanged in this item. |
| urpc-manifest | Unchanged. |
| ts-module, migration, model-base, request, transformer, factory, controller-base, routes, autoform, react page | Unchanged. |

The react ResourcePage runtime (`lib/udo-ui/resource-page.tsx`) calls `fetch`
directly and reads `data`; switching it to URPC is out of scope.

## Backwards compatibility

- **Paperclip:** owns a full-runtime `client.ts` (no marker) plus
  `configure.ts`. Stays in legacy mode; generated output identical to today.
  After `udo urpc upgrade`, `configure.ts` shrinks to one
  `configureUrpcForLaravel(api)` call.
- **Implex:** same as Paperclip if it has URPC files; legacy until upgraded.
- **laravel/api (starter kit):** has no generated frontend yet, so its first
  `udo gen` produces v2. Recommended: add the one-line
  `configureUrpcForLaravel(api)` to the kit's boot file as part of this work's
  follow-up (in the kit repo, not here).
- `docs/URPC.md` and `docs/SPEC.md` section 7 and 6.3 must be updated with
  the new file table.

## Tests to write

1. `renderUrpcRuntime` v2 output typechecks (`tests/ts-typecheck.test.ts`) with
   a fake `AxiosLike` and without axios installed.
2. Behaviour tests of the runtime (import the rendered file into vitest via a
   temp dir): unwrap rules for object-with-data, bare array, 204; `getPage`
   keeps the envelope; `csrfCookieUrl` fetched once across concurrent mutating
   calls and never for GETs; `postForm` passes the FormData through.
3. `laravelFetchTransport` with a stubbed `fetch` and `document.cookie`: header
   `X-XSRF-TOKEN` decoded, non-2xx throws `UrpcHttpError` with status and body.
4. Mode detection in `planAndGenerate`: fresh project gets v2 files and
   `@/lib/urpc/runtime` imports; a project with a marker-less `client.ts` gets
   byte-identical legacy output and no `runtime.ts`.
5. `udo urpc upgrade`: renames, writes, is idempotent (second run is a no-op
   with a message), `--dry-run` writes nothing.
6. Existing urpc tests keep passing in legacy mode unchanged.

## Open questions

- TanStack Query hooks (`useList`/`useCreate`) on top of `queryKey`, listed as
  a non-goal in `docs/URPC.md`, would also live in the regenerated runtime
  once it exists. Not in this item.
- Should `udo urpc upgrade` also try to port a recognisable `configureUrpc`
  call to `configureUrpcForLaravel`? Recommended: no, print advice only.
