# 05 - Input readers as adapters (the hourglass)

Status: specced. Not from the field note; requested by Ben alongside it.

## Problem

The output side of udo-gen is a registry (`src/generate/adapter.ts`:
`registerBackend`, `registerFrontend`, artifacts with write modes). The input
side is hard-wired. `src/parse.ts` has one function, `parseUdoFile`, that
branches on `filePath.endsWith('.php')`: PUDO files go to `parsePudoFile`
(spawns `php php/eval-pudo.php <file>`), and **everything else** goes to
`parseJsoncUdoFile`. Both end in the shared `validateDocument` against
`schema/udo-v1.schema.json`.

So the neutral JSON UDO is already the waist of an hourglass in fact, but not
in shape:

- A third format (YAML, a TypeScript builder, an import from an existing
  Laravel migration or an OpenAPI component) means editing `parse.ts`.
- What needs PHP is implicit. `spawnSync('php', ...)` only runs for `.php`
  files, so today PHP is in practice only needed for PUDO files, but nothing
  states or enforces that, and the README's only statement is inside the PUDO
  section ("the CLI evaluates the file with your `php` binary (PHP 8.1+
  required on PATH)"). `TODO.md` and `package.json` ship `php/` unconditionally.
- `ParseFailure.stage` is the closed union `'read' | 'jsonc' | 'php' | 'schema'`,
  so a new reader cannot report its own stage.

## Proposal

A reader registry that mirrors the adapter registry, and one pipeline:

```
  readers (in)              waist                       emitters (out)
  jsonc  ─┐                                          ┌─ laravel (backend)
  pudo   ─┼─> unknown ─> validateDocument ─> UdoDocument ─┼─ react / autoform (frontend)
  (yours)─┘   document     (udo-v1 schema)               └─ (yours)
```

### Interface (`src/read/reader.ts`, new)

```ts
export interface ReaderRequirement {
  /** Executable looked up on PATH, e.g. 'php'. */
  command: string;
  /** Human-readable minimum, e.g. '8.1'. */
  minVersion?: string;
  /** Shown when the command is missing. */
  hint: string;
}

export type ReadResult =
  | { ok: true; document: unknown }                        // not yet validated
  | { ok: false; stage: string; errors: string[] };        // stage is the reader's own name

export interface UdoReader {
  /** Registry key and default failure stage, e.g. 'jsonc', 'pudo'. */
  name: string;
  description?: string;
  /** Filename suffixes this reader claims, most specific first, e.g. ['.pudo.php', '.php']. */
  extensions: string[];
  /** External tools needed to read. Probed lazily, never at import time. */
  requires?: ReaderRequirement[];
  read(filePath: string): ReadResult | Promise<ReadResult>;
}

export function registerReader(reader: UdoReader): void;
export function getReader(name: string): UdoReader | undefined;
export function readerNames(): string[];
/** Longest matching suffix wins; ties go to the reader registered first. */
export function readerFor(filePath: string): UdoReader | undefined;
```

### Built-in readers (`src/read/readers/`)

| Name | Extensions | Requires | Failure stage (unchanged strings) |
| --- | --- | --- | --- |
| `jsonc` | `.udo.json`, `.udo.jsonc`, `.json`, `.jsonc` | nothing | `read`, `jsonc` |
| `pudo` | `.pudo.php`, `.php` | `php` >= 8.1 | `read`, `php` |

Registered from `src/read/readers/index.ts`, imported for its side effect by
`src/parse.ts`, exactly as `src/generate/adapters/index.ts` is by
`src/generate/index.ts`.

### Pipeline (`src/parse.ts`, same exports)

```ts
export function parseUdoFile(filePath: string): ParseResult;         // sync, kept
export async function parseUdoFileAsync(filePath: string): Promise<ParseResult>; // new
```

1. `readerFor(filePath)`; when none matches, **fall back to `jsonc`** (today's
   behaviour for any non-`.php` path).
2. `reader.read()`; a failure passes through with the reader's stage.
3. `validateDocument()` as today (schema, then the oneOf-noise filter).

`parseUdoFile` stays synchronous for the CLI and existing callers; it throws a
clear error if the chosen reader returns a Promise ("reader X is async; use
parseUdoFileAsync"). The built-ins stay synchronous.

`ParseFailure.stage` widens to `string`. The built-ins keep emitting the
exact strings they emit today, so the CLI output is unchanged.

### PHP only when a PUDO file is actually read

- The `pudo` reader module must not spawn, probe or resolve anything at import
  time. The existing `spawnSync` inside `read()` already satisfies this; the
  spec makes it a rule with a test.
- When `php` is missing, the error comes from the requirement's `hint`:
  `Reading .pudo.php files needs a PHP 8.1+ CLI on PATH ('php' not found). JSON UDOs (.udo.json) need no PHP.`
  (today's message minus nothing, plus the JSON pointer). A version below
  8.1 is caught by `eval-pudo.php` itself, which prints a one-line version
  error and exits 1 (today it would fail on syntax with a less clear message).
- Nothing else in udo-gen runs PHP. Generation, `udo migrate`, and every
  emitter are pure Node. (`tests/php-syntax.test.ts` uses `php -l` in the
  repo's own test suite only; it is not a runtime requirement.)

### `udo export` (the waist, made visible)

New command: `udo export <path> [-o file]` reads with the matching reader,
validates, and prints the canonical JSON document (2-space indent, keys in
the order the reader produced them, trailing newline). Uses:

- Produce a `.udo.json` from a PUDO on a machine with PHP, then generate on a
  CI box or container without it.
- Show a newcomer that a PUDO is just a way to write the JSON.

### Third-party readers

Registered programmatically, like adapters today:

```ts
import { registerReader, parseUdoFileAsync, planAndGenerate } from 'udo-gen';
registerReader(yamlReader);
```

No CLI plugin loading in this item, to stay symmetric with adapters (which
have none either). See open questions.

## README wording for the PHP requirement

Replace the Install section's silence and the PUDO section's sentence with
one precise statement, in the Install section:

> **Requirements.** Node 18+ (`engines` in `package.json`). PHP is needed only to read PUDO files:
> when `udo validate`, `udo gen`, `udo migrate` or `udo export` is given a
> `.pudo.php` file, udo-gen runs your `php` binary (PHP 8.1+ CLI on `PATH`)
> once to turn that file into the JSON UDO. JSON UDOs (`.udo.json`) need no
> PHP at all, and neither does anything after reading: generation and every
> emitter run in Node. To generate on a machine without PHP, run
> `udo export udo/Card.pudo.php > udo/Card.udo.json` where PHP is available
> and generate from the JSON.

and in the PUDO section, replace "How it works: the CLI evaluates the file
with your `php` binary (PHP 8.1+ required on PATH)" with a link back to that
paragraph. `docs/SPEC.md` section 2 gains the sentence: "Readers
are registered (section 6.7); the table lists the built-ins." (a new
section 6.7 describes the reader interface next to 6.6's adapter interface).

## What each generator emits

Nothing changes in any emitter (migration, model base, request, resource,
factory, controller base, routes, ts-module, urpc, autoform). This item is
entirely on the input side of the waist; that is the point of it.

## Write modes touched

None. `udo export` writes only where `-o` says (or stdout) and is not part of
`udo gen`.

## Backwards compatibility

- Same exports from `src/parse.ts` with the same behaviour for every path:
  `.php` still means PUDO, everything else still means JSONC.
- Stage strings unchanged. The one type-level change is
  `ParseFailure['stage']` widening from a union to `string`; a consumer
  switching exhaustively on it would need a default branch. No known consumer
  does (Paperclip, Implex and laravel/api only use the CLI).
- `package.json` `files` still ships `php/` (the PUDO reader needs it).
- `docs/API.md` regenerates from `src/types.ts`; the reader types live in
  `src/read/reader.ts`, so the API doc script's input list may need the new
  file added (decide when implementing; if added, the drift test covers it).

## Tests to write

1. `readerFor`: longest suffix wins (`x.pudo.php` over `.php`), ties by
   registration order, unknown extension falls back to `jsonc`.
2. A registered fake reader (`.udo.yaml`) produces a document that validates
   and generates identically to the equivalent JSON (compare plans).
3. Reader failure stage passes through verbatim; built-ins still report
   `jsonc` and `php`.
4. Importing `src/parse.ts` and parsing a `.udo.json` with `PATH` stripped of
   `php` succeeds, and `child_process.spawnSync` is never called (spy).
5. Parsing a `.pudo.php` with `php` absent returns the new hint text.
6. `parseUdoFile` with an async reader throws the "use parseUdoFileAsync"
   error; `parseUdoFileAsync` works for sync and async readers.
7. `udo export` on `examples/Article.pudo.php` prints JSON equal to
   `examples/Article.udo.json` parsed (the existing examples test already
   asserts the two are equivalent; reuse it).
8. `eval-pudo.php` under a PHP 8.0 binary (skipped when unavailable) prints
   the version error.

## Open questions

- **Ben's ruling needed (R5.1): unknown extensions.** Recommended: keep the
  JSONC fallback (no behaviour change). Alternative: error "no reader for
  `.txt`; known: ..." which is clearer but could break a script that feeds a
  `.json5` or extension-less path today.
- A project-level plugin list (`udo/config.json` `plugins: ["./udo/yaml-reader.mjs"]`)
  would let the CLI load third-party readers and adapters. Recommended as one
  follow-up covering both sides, not in this item.
- A reader could also report source positions for schema errors (PUDO line
  numbers). Out of scope.
