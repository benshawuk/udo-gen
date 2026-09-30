# 10 - Type `created_at` and `updated_at` as instants

Status: specced (tiny). The field note item itself is fixed.

## Problem

Field note, friction 4:

> **The generated `Shape` for a `date` column is `string | null`** with no way
> to say "bare Y-m-d, never an instant". A `Day` branded type, or at least a
> comment in the generated module, would stop the timezone bug this project's
> `AsDay` cast exists to prevent from reappearing on the client side.

Fixed in commit `221401a`: `date` is `DayString` with `z.string().date()`,
`dateTime`/`timestamp` are `InstantString` with
`z.string().datetime({ offset: true })`, the module carries a comment, and the
README "Dates on the wire" section explains that the Laravel side must emit a
bare day (Ben's `AsDay` cast).

Residual found while verifying: the implicit `created_at` and `updated_at`
in `templates/ts-module.eta` are still typed `string`, so the one pair of
instants every resource has is the one pair not marked as an instant.

## Proposal

Emit `created_at: InstantString;` and `updated_at: InstantString;` in `Shape`
when `timestamps` is on. When `softDeletes` is on, the transformer does not
serialise `deleted_at` today, so nothing to add there.

No UDO syntax. Only `ts-module` (regenerated) changes; every other generator
is untouched.

## Backwards compatibility

`InstantString` is a subtype of `string`, so reading these fields is
unaffected. Code that **assigns** a plain `string` to a `Shape`'s
`created_at` (typically a test fixture or mock) stops compiling and needs a
literal like `'2026-09-30T12:00:00Z'` or a cast. Every generated `{R}.ts`
changes once (`WRITE`, then `UNCHANGED`).

## Tests to write

1. ts-module snapshot: `InstantString` for both timestamps; none when
   `timestamps: false`.
2. `tests/ts-typecheck.test.ts`: assigning `'2026-09-30T12:00:00Z'` compiles,
   assigning `'2026-09-30'` to `created_at` does not.
