# 07 - Factories: nullable dates, and mutually exclusive columns

Status: partly built (rulings R7.1 and R7.2 as recommended). Built: (a) on every backend's factory, and (b) the `exclusive` key in all four formats with its validation, and the factory rows of every backend. Still to build: the FormRequest `prohibits` and `required_without_all` rules with their laravel-go and laravel-rust twins (and their 422 messages in docs/WIRE.md), and the Zod refine. Note for that work: `required_without_all` is implicit in Laravel, so it must be a create-only rule, or a partial update that sends none of the group fails.

## Problem

Field note, friction 5:

> **Generated factories are cheerfully wrong for constrained columns:**
> `completed_at => fake()->dateTime()` on every card, `hue` ignoring `max(359)`,
> `starts_at` and `starts_on` both filled when the model means one or the
> other. Fine as a starting point, but a `min()`/`max()` fact should feed the
> factory, and a nullable timestamp should default to null.

Verified against `src/generate/factory.ts` and its tests:

- **Fixed:** a nullable `dateTime`/`timestamp` defaults to `null`, and a
  declared `default` is used as-is (commit `221401a`, test "uses explicit
  defaults and leaves nullable instants empty").
- **Already honoured before the field note:** `min`/`max` on every integer
  type, decimal and float feed `numberBetween`/`randomFloat` (since the first
  commit, `2de1960`). Paperclip's generated `LabelFactory` has
  `numberBetween(0, 359)` for `hue`. Its `EventFactory` still has
  `starts_at => fake()->dateTime()` only because it was generated before
  `221401a`; a regen fixes it.
- **Still open (a):** a nullable `date` or `time` is still filled
  (`starts_on => fake()->date()`), unlike a nullable `dateTime`. Inconsistent.
- **Still open (b):** "one or the other" columns. Nothing in the UDO says two
  columns are mutually exclusive, so no generator can know. The same fact
  appears in Paperclip's `File` (a folder **or** a channel, "Never both").

## Proposal

### (a) Every nullable temporal column defaults to null

`fakeForField`: extend the nullable short-circuit from
`dateTime | timestamp` to `date | dateTime | timestamp | time`. No syntax.

### (b) Exclusive column groups as a document fact

A new optional top-level `exclusive` list, each entry a group of columns of
which at most one (or exactly one) may be non-null:

```jsonc
"exclusive": [
  { "columns": ["starts_at", "starts_on"], "required": true },   // exactly one
  { "columns": ["folder_id", "channel_id"] }                      // at most one
]
```

PUDO, on the Blueprint next to `index()` and `unique()`:

```php
$table->exclusive(['starts_at', 'starts_on'], required: true);
$table->exclusive(['folder_id', 'channel_id']);
```

Validation: every column exists and is `nullable`; a group has at least two
columns; a column appears in at most one group.

| Artifact | Output |
| --- | --- |
| factory | The first column of each group is generated as usual (forcing a value even when nullable); the others are `null`. With `required: false` the first column is also generated, so the factory row is always valid. |
| form-request | Each column gains `prohibits:other1,other2`; with `required: true` each also gains `required_without_all:others`. Rules are merged with the existing derivation and deduped (the dedupe from `090e292`). |
| ts-module | `createSchema` gains a `.superRefine` that reports "only one of starts_at, starts_on" on the second column, and "one of ... is required" when `required`. `updateSchema` stays `createSchema.partial()`; the refine runs on present keys only. |
| migration | Nothing by default. **Ben's ruling needed (R7.1):** also emit a database `CHECK` constraint? Recommended: no (Laravel's schema builder has no portable check constraint API, and SQLite in tests would need raw SQL). |
| autoform | `generated.ts` mirrors the Zod refine. |
| model-base, transformer, controller-base, routes, urpc | Unchanged. |

**Ben's ruling needed (R7.2): add `exclusive` at all?** It is a fact ("never
both"), so it passes the "facts, not code" test, and it serves three
generators. Recommended: yes. Alternative: leave (b) to a factory state in the
project and document that.

## Regen / scaffold-once

Factory, FormRequest, TS module and autoform `generated.ts` are all
regenerated; nothing scaffold-once changes.

## Backwards compatibility

- (a) changes generated factories for any nullable `date`/`time` column from a
  random value to `null`. Tests in a consumer that relied on a factory-made
  `starts_on` being set would need `->state([...])`. Paperclip's Event is the
  only case on disk and the change is what its author asked for. Implex:
  check its factories-based tests for nullable `date` columns when this lands
  (a grep, not a design question).
- (b) is opt-in; nothing changes without the key.

## Tests to write

1. Factory: nullable `date` and `time` give `null`; non-nullable keep today's
   expressions; a `default` still wins.
2. Schema/PUDO round-trip for `exclusive`; validation errors for a missing
   column, a non-nullable column, a one-column group, a column in two groups.
3. Factory for an exclusive group (required and not): first column filled,
   rest `null`.
4. FormRequest rules for both group kinds, merged and deduped with a column
   that already has `nullable` and `date`.
5. Zod refine: valid with one, invalid with two, invalid with none when
   `required`; partial update with one key present passes.
6. PHP syntax test for the request.
