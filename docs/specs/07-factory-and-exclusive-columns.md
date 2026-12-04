# 07 - Factories: nullable dates, and mutually exclusive columns

Status: built (rulings R7.1 and R7.2 as recommended, and R7.3 below): (a) on every backend's factory, and (b) the `exclusive` key in all four formats with its validation (no default other than `null` on a group's column, and no column the client never writes, nor a `binary`, `hashed` or encrypted one), the factory rows of every backend, the FormRequest `prohibits` and `required_without_all` rules on store, the stored-row check on update, their laravel-go and laravel-rust twins and their 422 messages (docs/WIRE.md section 8.7, WIRE-41), and the Zod refine. Not built: the autoform `generated.ts` mirror (autoform is being rewritten, so its output is left alone).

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
| ts-module | `createSchema` gains a `.superRefine` that reports "only one of starts_at, starts_on" on the second column, and "one of ... is required" when `required`. `updateSchema` stays `createSchema.partial()`; the refine runs on present keys only. (As built: the server's messages, and see R7.3 for update.) |
| migration | Nothing by default. **Ben's ruling needed (R7.1):** also emit a database `CHECK` constraint? Recommended: no (Laravel's schema builder has no portable check constraint API, and SQLite in tests would need raw SQL). |
| autoform | `generated.ts` mirrors the Zod refine. |
| model-base, transformer, controller-base, routes, urpc | Unchanged. |

**Ben's ruling needed (R7.2): add `exclusive` at all?** It is a fact ("never
both"), so it passes the "facts, not code" test, and it serves three
generators. Recommended: yes. Alternative: leave (b) to a factory state in the
project and document that.

### R7.3: update is judged against the stored row (ruling, second review I2)

The first build checked an update's body alone, as Laravel's rules read a
request. That let the generated API's own happy path break the fact the UDO
declares: a form that PATCHes only its dirty fields sends `{"buoy": "B9"}` to
a berth holding `pontoon: "P1"`, which passed and stored both; and
`{"pontoon": null}` emptied a required group. The ruling: the UDO says "at
most one" (or "exactly one"), so update enforces it against the stored row.

- Each column the request sends counts with the value it sends; each column
  of the group it leaves out counts with the value the row holds. Only the
  columns the request sends are checked, as only they change: a request that
  sends none of a group passes, so a row that already breaks a group (written
  around the API) does not block an unrelated update.
- A sent, filled column fails with `prohibits` when another column would hold
  a value; in a required group a sent column that is not filled fails with
  `required_without_all` when no other would. The messages are Laravel's.
- To move the value, the request sends the old column as `null` with the new
  one in the same body.
- `laravel`: the FormRequest's update rule is `exclusiveOnUpdate(others,
  prohibits, required)`, an implicit rule that reads the bound model
  (`$this->route(...)`), and not another user's row on an `ownedBy` resource.
- `laravel-go`: `udoUpdate` validates into `Update{X}{stored: &row}` with
  `r.ValidateInto`, and the rules read the others through `udogen.Kept(sent,
  stored)`.
- `laravel-rust`: `update` builds `wire::Stored` from the row (empty for
  another user's) and validates with `wire::validate_update`; the field rule
  is `KeptExclusive { others, prohibits, required }`.
- The Zod `updateSchema` can only see the body: it refuses two filled columns
  and leaves the rest to the server, which is authoritative on update.
- The check is not atomic (third review M1). Every backend reads the row,
  validates and writes with no lock or transaction, and the database has no
  `CHECK` (R7.1), so two concurrent updates of one row can each pass against
  the same stored values and together leave two columns filled, or a required
  group empty. WIRE 8.7 says so and gives the `CHECK` an app can add. Locking
  the row for the update, or emitting the `CHECK`, is left for a later change.
- Another user's row on an `ownedBy` resource is judged as empty, never read.
  PHP and Rust still validate before their ownership 404, so a failing body
  there answers 422 where Go answers 404 (third review M5); the ordering
  predates this spec and is recorded in WIRE 8.7.

Exchanges every live suite replays: `exclusive: an update that fills the other
column while the row holds one fails on it`, `... that empties the only filled
column of a required group fails on it`, `... that changes the column the row
holds passes`, beside the existing move and two-column cases.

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
   `required`; partial update with one key present passes; an empty JSON
   object or list is no value.
6. PHP syntax test for the request.
7. Update against the stored row (R7.3): the FormRequest, Go and Rust update
   rules, and the wire exchanges for a partial update on every backend and
   database.
