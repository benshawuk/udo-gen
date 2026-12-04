# 08 - Generate a directory in foreign-key order

Status: built, on R8.1's recommended default (top level only). Code:
`src/generate/batch.ts` (`expandUdoPaths`, `loadUdos`, `dependencyOrder`,
`planAndGenerateMany`); tests: `tests/batch.test.ts`. Beyond the proposal:
`udo validate` and `udo check` take the same paths, the batch drops a
pending-pivot notice and a "no module yet" warning that a later resource of the
batch resolves, and, when a backend's first pass warns (Laravel Go declares a
relation only once its model exists), one more backend pass settles relations
to resources later in the batch.

## Problem

Field note, "What went well":

> **Migration ordering by generation time works** if you generate in
> dependency order. Doing them in a loop with a one-second sleep gave a clean
> sequence (channels, channel_members, messages, ...).

It worked, but only because the author knew the dependency order and slept a
second between runs so the create migrations got distinct timestamps. The
README says "Generate resources in foreign-key order (parents first)". The
tool knows every `foreignId ... references` and could do this itself.
`udo gen <path>` takes exactly one file today (`src/cli.ts`).

## Proposal

`udo gen` and `udo migrate` accept a directory, a glob, or several paths:

```bash
udo gen udo/                 # every file a reader claims (see 05), top level only
udo gen udo/Card.pudo.php udo/Label.pudo.php
```

Batch run:

1. Parse every file (any failure aborts before writing anything, listing all
   failures).
2. Build the dependency graph: resource A depends on B when A has a
   `foreignId` whose `references` table is B's table (default or declared).
   References to tables outside the batch (`users`) are ignored. A
   self-reference is ignored.
3. Topologically sort, ties broken by resource name, so the order is stable.
4. A cycle is an error naming the cycle, with the advice "make one of the
   foreign keys nullable and add it in a later `udo migrate`" (a cycle cannot
   be created in one pass of create migrations).
5. One clock for the batch: the n-th resource that actually writes a new
   create migration gets `now + n` seconds. Resources whose create migration
   already exists keep it (create-once, unchanged) and do not consume a
   second.
6. Run each resource's artifacts in that order, then the item-01 pivot pass
   once (every pivot dated after its later endpoint), then every `finalize`
   artifact **once** at the end (manifests, `urpc.ts`, routes) instead of per
   resource.
7. Print one plan, grouped by resource, and a summary line
   (`13 resources: 41 written, 88 unchanged, 13 skipped`).

`--dry-run`, `--force`, `--force-scaffold`, `--target`, `--no-react-page` and
`--frontend-root` apply to the whole batch.

Directory mode reads only the top level of the directory and skips
`.snapshots`, `config.json` and files no reader claims (so `udo/README.md`
next to the UDOs is ignored, not a JSONC error).

## Syntax

None in the UDO.

## What each generator emits

The same files a sequence of single runs would emit, with migration
timestamps spaced one second apart in dependency order. Routes block entries
are appended in dependency order for newly added resources; existing entries
keep their place.

`planAndGenerate(doc, options)` stays as is; a new
`planAndGenerateMany(docs, options)` does steps 2 to 6 and is what the CLI
calls for more than one file. The per-artifact code is untouched; the only
orchestrator change is running `finalize` stages once per batch and passing a
per-resource `now`.

## Backwards compatibility

- A single path behaves exactly as today (same code path).
- Existing projects: batch mode over an existing `udo/` writes no new create
  migrations for resources that have one, so running it on Paperclip or Implex
  is a regen of every regenerated file plus any pending pivots.
- `udo migrate udo/` diffs every resource; alter migrations are spaced one
  second apart in the same dependency order.

## Tests to write

1. Topological order with ties by name; stable across runs.
2. Cycle detection message.
3. Timestamps: fresh project of three dependent resources gets `t`, `t+1`,
   `t+2`; with the middle one already present, the others get `t` and `t+1`.
4. `finalize` artifacts run once (manifest `WRITE` once, not three times).
5. One invalid file aborts the batch with nothing written.
6. Directory mode ignores `.snapshots`, `config.json` and `README.md`.
7. Plan equivalence: batch output equals the sequential single-file outputs
   apart from timestamps.

## Open questions

- **Ben's ruling needed (R8.1): recurse into subdirectories?** Recommended:
  no (top level only); projects keep UDOs flat in `udo/` today.
