# 01 - Pivot tables for belongsToMany

Status: built, bar `onDelete`. The inline object form (`table`, `columns`,
`timestamps`, `migration`) in all four authoring formats, the pivot types,
`withPivot`/`withTimestamps` through a generated Pivot class (PHP), Go's
join-row struct and Rust's `#[join_row]`, and the create-once pivot
migration on all three backends are done (docs/SPEC.md 3.3). Deviations from
this spec: the migration has a named unique index on the pair and no
primary key (not R1.1's composite primary key); pending pivots are found
from the UDO snapshots rather than `udo/.snapshots/pivots/`; the skip rules
are wider than below (every migration directory the backend loads, any
create, rename or raw SQL that makes the table), and a pivot that a
migration merely mentions, or that would be dated before migrations an
existing app has already run, waits for an explicit `migration: true` or
`false` (`SKIP-PIVOT-UNCONFIRMED`) instead of being written; the related
table is the related UDO's `table`; a declared column an existing pivot
migration lacks, and two sides that declare different columns, are warned
about; `udo check` reports pivot migrations; `cast` is refused on a pivot
column. Also built: `foreignPivotKey`/`relatedPivotKey` (both required, and
different, on a relation to the same model), `sync` (`payload` and
`endpoint`) on all three backends, typed on the frontend and called from
URPC, as docs/WIRE.md section 5.4 specifies (WIRE-37 to WIRE-57), and
`udo migrate` for pivots on all three backends, a batch run
(`udo migrate udo/`) planning the sides of a pivot by name so one run
writes one alter for a change both sides make; pivot alters are dated after
every migration and `udo check` reads them as any other, and `--force`
re-emits a pivot's create without the columns later alters add.
Deviations: the endpoint
path offers attach (POST) and detach (DELETE) beside sync (PUT), each
answering the relation; `udo migrate` diffs each pivot against the same
table in the UDO's own snapshot (no `udo/.snapshots/pivots/`), one side
writing the alters of a pivot both sides declare, and writes the
backend's ordinary alter migrations for the pivot table (one per change,
named as for any table), timestamps turned on or off being an add or a drop
of `created_at` and `updated_at`; a json or binary pivot column is refused in
a written relation. Still to build: `onDelete` on the pivot keys (always
cascade). Originally: specced. Depends on nothing; benefits from [08](08-batch-gen.md) (batch
generation) and [04](04-urpc-laravel-transport.md) (for the URPC relation
methods, see "URPC" below).

## Problem

Field note, friction 3:

> **Pivot tables need their own PUDO.** `belongsToMany('labels', 'Label')
> ->pivot('card_labels')` declares the relationship but nothing creates the
> `card_labels` table, so I wrote a `CardLabel` resource with
> `writes = 'readonly'`, `controller = 'custom'` and `timestamps = false`
> purely to get the migration. A pivot declared on a belongsToMany should
> emit its migration (and no model, resource or TS module) by default.

Today (`src/generate/model-base.ts`, `docs/SPEC.md` 3.3) a `belongsToMany`
emits only `belongsToMany(Model::class, 'pivot')` on the model base and a
`whenLoaded` collection in the API Resource. The pivot table, its columns, its
constraints and any way to write the relation are left to the app.

In the consumers today:

| Project | Pivot | How it exists now |
| --- | --- | --- |
| Paperclip | `card_labels` (bare) | `CardLabel` PUDO, readonly, controller custom, no timestamps |
| Paperclip | `channel_members` (`last_read_at`, `muted`) | `ChannelMember` PUDO, a real resource with its own lifecycle |
| Paperclip | `event_attendees` (`response`) | `EventAttendee` PUDO, writes custom |
| Implex | `organisation_user` | hand-written `2026_08_15_170016_create_organisation_user_table.php` |

## Decision: inline on the relation, with an escape to a resource

**Recommended: declare the pivot inline on the `belongsToMany`.** A pivot row
with no identity of its own (a card's labels, an organisation's users, an
event's attendees with a response) is a fact about the relation, not a
resource: it has no model, no controller, no TS module and no page. Making the
author declare a resource for it is exactly the ceremony the field note
complains about.

A pivot row that *is* addressed on its own (Paperclip's `ChannelMember`,
which carries read state and mute and is queried directly) stays its own
resource, and the relation says so with `migration: false`. Both forms are
supported; inline is the default because it is the common case and the one
that needs no extra file.

## Proposed UDO syntax

`pivot` keeps accepting a string (the table name, today's meaning) and gains
an object form. The string form `"card_labels"` is exactly equivalent to
`{ "table": "card_labels" }`.

### JSON

```jsonc
"relationships": {
  "labels": {
    "type": "belongsToMany",
    "model": "Label",
    "pivot": {
      "table": "card_labels",            // default: Laravel's convention, see below
      "relatedTable": "labels",          // default: defaultTable(model)
      "foreignPivotKey": "card_id",      // default: snake(resource) + "_id"
      "relatedPivotKey": "label_id",     // default: snake(model) + "_id"
      "onDelete": "cascade",             // both keys; default "cascade"
      "timestamps": false,               // default false
      "columns": {                       // default {}; any UdoField except foreignId
        "position": { "type": "unsignedInteger", "default": 0 }
      },
      "migration": true,                 // default true; false = table owned elsewhere
      "sync": ["payload"]                // default []; see "Writing the relation"
    }
  }
}
```

Owned-elsewhere form (Paperclip's `ChannelMember`):

```jsonc
"members": {
  "type": "belongsToMany",
  "model": "User",
  "pivot": {
    "table": "channel_members",
    "migration": false,
    "columns": { "last_read_at": { "type": "timestamp", "nullable": true },
                 "muted": { "type": "boolean" } }
  }
}
```

With `migration: false`, `columns` is still used for `withPivot()` and the TS
pivot type, but no migration is emitted.

### PUDO

```php
$relations->belongsToMany('labels', 'Label')
    ->pivot('card_labels')                       // unchanged, still valid
    ->pivotColumns(function (Blueprint $t) {     // new
        $t->unsignedInteger('position')->default(0);
    })
    ->pivotTimestamps()                          // new, default off
    ->pivotKeys('card_id', 'label_id')           // new, optional
    ->pivotOnDelete('cascade')                   // new, optional
    ->syncVia('payload');                        // new, optional: 'payload', 'endpoint'

$relations->belongsToMany('members', 'User')
    ->pivot('channel_members')
    ->pivotOwnedElsewhere()                      // new: migration false
    ->pivotColumns(fn (Blueprint $t) => [
        $t->timestamp('last_read_at')->nullable(),
        $t->boolean('muted'),
    ]);
```

`Relation::toArray()` emits the string form when only `pivot()` was called
(byte-identical to today), and the object form as soon as any new modifier is
used. `tests/pudo.test.ts` must keep deriving its expectations from the schema.

### Schema

`relationships.*.pivot` becomes `oneOf: [string, object]`, the object with
`additionalProperties: false`. `columns` reuses the field definition with
`foreignId` excluded (a pivot column pointing at a third table is a sign the
row is a resource). `pivot` on a non-`belongsToMany` relation stays accepted
and ignored, as today, but `udo validate` reports it as a warning.

Default table name when `pivot` is omitted or has no `table`: Laravel's own
convention, the two singular snake model names in alphabetical order joined by
`_` (`Card` + `Label` gives `card_label`). This matches what Eloquent already
uses today when no pivot is named, so existing relations keep resolving to the
same table.

## The pivot as a synthetic document

Implementation note that keeps this small: build a synthetic `UdoDocument` for
the pivot and reuse the existing migration renderer and `diffUdo`.

```ts
function pivotDocument(owner: UdoDocument, name: string, rel: UdoRelationship): UdoDocument
// resource: `${owner.resource}${Pascal(name)}Pivot` (never written anywhere, used for messages)
// table: pivot.table
// timestamps: pivot.timestamps ?? false
// fields: { [foreignPivotKey]: foreignId required references `${ownerTable}.id` onDelete,
//           [relatedPivotKey]: foreignId required references `${relatedTable}.id` onDelete,
//           ...pivot.columns }
// indexes: [] (the primary key covers the pair)
```

The migration renderer gains one context flag, `primary: 'id' | string[]`,
defaulting to `'id'` (today's output, byte-identical). A pivot passes
`[foreignPivotKey, relatedPivotKey]`, which renders no `$table->id()` and a
`$table->primary([...])` after the columns.

**Ben's ruling needed (R1.1): composite primary key or surrogate id.**
Recommended default: composite primary key on the two keys, no `id` column
(Laravel's documented pivot shape, and it makes a duplicate attach a database
error). Alternative: `$table->id()` plus a unique index on the pair, which is
what Paperclip's `CardLabel` resource produced. A `pivot.id: true` switch can
offer the alternative either way.

## Migration ordering (the hard part)

A pivot migration must run after the create migrations of **both** endpoint
tables. `udo gen` works one UDO at a time and stamps migrations with the run
clock, so when `Card` is generated `labels` may not exist yet.

### Rule

1. The pivot migration is written by whichever `udo gen` run first finds a
   create migration for **both** endpoint tables (its own included, since the
   backend `migration` artifact runs before the pivot artifact in the same
   run). "Has a create migration" means a file in `database/migrations` ending
   `_create_{table}_table.php`, the same test `existingMigrationForTable`
   already uses, so Laravel's own `0001_01_01_000000_create_users_table.php`
   counts for `users`.
2. Its timestamp is **one second after the later of the two endpoint
   migrations' timestamps** (parsed from their filenames), not the run clock.
   This is deterministic, independent of the order the author runs `udo gen`
   in, and keeps `migrate:fresh` correct. If that exact second already has a
   migration for a different table, keep adding one second until free. When
   either endpoint's create migration is new in the run (written or re-dated
   by it, which can date it before migrations that already exist), the pivot
   is dated after every migration instead, as any new migration: it has no
   dependents, so last is always safe, and the "dated before the app's newest
   migration" heuristic below does not apply (review 3, M1).
3. If an endpoint table has no create migration yet, nothing is written; the
   pivot declaration is recorded as pending in
   `udo/.snapshots/pivots/{table}.json` with `"pending": true`, and the plan
   reports a new action kind `SKIP-PIVOT-PENDING` whose reason names the
   missing table and the UDO to generate.
4. Every `udo gen` run ends (backend `finalize`, before `routes`) with a
   `pivots` step that scans `udo/.snapshots/pivots/*.json` for pending pivots
   whose endpoints now both exist and writes them by rule 2. This is what makes
   the order irrelevant: generating `Label` after `Card` emits `card_labels`
   even if `Label` does not declare the reverse relation.
5. A pivot dated in the past relative to already-applied migrations is still
   run by `php artisan migrate`, which runs every pending file whatever its
   date. Say so in the README next to the existing "generate in foreign-key
   order" paragraph, which this rule makes unnecessary for pivots.

**Ben's ruling needed (R1.2): dating rule.** Recommended: "later endpoint plus
one second" as above. Alternative: the run clock plus one second, which is
simpler but makes the file's position depend on when the author happened to
run the second `udo gen`. With batch generation ([08](08-batch-gen.md)) both
rules produce the same result for a fresh project, because batch mode writes
every create migration first and every pivot in a second pass.

### Skip conditions (never emit a duplicate table)

As built, these are wider: see docs/SPEC.md 3.3 for the detection on all
three backends and the `SKIP-PIVOT-UNCONFIRMED` rule for existing apps. As
specced:

The pivot artifact reports `SKIP-MIGRATION-PRESENT` and writes nothing when any
of these hold:

- `pivot.migration === false`;
- a file ending `_create_{pivotTable}_table.php` exists (Implex's
  `organisation_user`, Paperclip's `card_labels`);
- any file in `database/migrations` contains `Schema::create('{pivotTable}'`
  or `Schema::create("{pivotTable}"` (a pivot created inside another
  migration);
- any `udo/.snapshots/*.snapshot.json` has `table === pivotTable` (a resource
  UDO owns it, the `CardLabel` case).

When the relation is declared on both sides (`Card.labels` and `Label.cards`,
both naming `card_labels`), the first side to satisfy rule 1 writes it and the
second hits "file exists". If the two declarations differ (columns, keys,
timestamps), the second run compares its synthetic document with
`udo/.snapshots/pivots/card_labels.json` and adds a `warning` to the action
naming the differences; it never writes a second migration.
**Convention to document:** declare pivot columns on one side and a bare
`pivot: "card_labels"` on the other.

### `--force`

`--force` re-emits a pivot migration in place (same filename), exactly like a
create migration, and rewrites the pivot snapshot.

### `udo migrate`

`udo migrate <file>` additionally diffs every inline pivot of the file against
`udo/.snapshots/pivots/{table}.json` with the existing `diffUdo` on the two
synthetic documents, and writes `{ts}_alter_{pivotTable}_table.php` for
added/dropped/renamed (`renamedFrom`) pivot columns, then updates the pivot
snapshot. A changed `table`, key name or `primary` is reported as a TODO
warning (manual migration), the same treatment as a changed field type today.
A pending pivot is not diffed (nothing has been emitted yet); its snapshot is
simply rewritten.

## What each generator emits

| Artifact | Output |
| --- | --- |
| migration | New `pivot-migration` custom artifact in the Laravel adapter, after `migration`, emitting one `{ts}_create_{pivotTable}_table.php` per eligible pivot (rules above) plus its pivot snapshot. Uses `renderMigration(pivotDocument(...))` with `primary` set. |
| model-base | `belongsToMany(Label::class, 'card_labels', 'card_id', 'label_id')` - keys passed only when they differ from Laravel's defaults, so the string-form output is byte-identical to today - then `->withPivot(['position'])` when `columns` is non-empty and `->withTimestamps()` when `timestamps`. Owned-elsewhere pivots get `withPivot` too. |
| form-request | Only with `sync` including `"payload"`: a `{relation}_ids` rule set, `['sometimes', 'array']` and `'{relation}_ids.*' => ['integer', 'exists:{relatedTable},id']`, the latter swapped for `existsInTenant(Related::class)` under the same tenant rules as a foreignId field (`src/generate/form-request.ts` line 181 on). With pivot columns the payload is `{relation}` as a list of objects instead: `{relation}.*.id` plus one rule set per pivot column, derived exactly as for a field. |
| transformer | Unchanged: the owner's Resource keeps its `whenLoaded` collection of the related Resource. The related Resource is generated from the other UDO and lists only its own fields, so pivot columns are not serialised by default; see open questions. |
| factory | Unchanged for the owner. No pivot factory (a pivot has no model). Document `->hasAttached(Label::factory()->count(3), ['position' => 0])` in the README instead. |
| controller-base | See "Writing the relation". |
| routes | See "Writing the relation". |
| ts-module | New exported `{Relation}Pivot` type when `columns` or `timestamps` (e.g. `export type LabelsPivot = { position: number }`), using the same TS type derivation as fields. With `sync` `"payload"`: `Create` and `Update` gain `label_ids?: number[]` (or `labels?: { id: number; position?: number }[]` with pivot columns), and `createSchema` the matching Zod. `Shape` is unchanged (relations are not in `Shape` today; that is a separate decision). |
| urpc | With `sync` `"endpoint"`: see below. Otherwise unchanged. |
| autoform | With `sync` `"payload"`: the `{relation}_ids` field is emitted into `validation/generated.ts` as an array field and into the scaffold-once `autoform-config.ts` as a multi-select widget (only on first scaffold, never patched into an existing file). |
| react page | Nothing. |
| snapshot | New `udo/.snapshots/pivots/{table}.json` per inline pivot. |

No model, request, resource, TS module, URPC client or route is generated for
the pivot itself.

## Writing the relation

`pivot.sync` is a list, default empty (no write path is generated, exactly as
today).

- `"payload"`: the owner's own create/update payload carries the related ids.
  The controller base, after `create()` / `update()`, runs
  `$record->labels()->sync($ids)` when the key is present in the validated
  data (`array_key_exists`, so an omitted key leaves the relation alone and an
  empty array clears it), and removes the key before `create()` so it is not
  mass-assigned. With pivot columns the list is mapped to
  `[id => [columns...]]` first. Requires `writes: "open"`; validate rejects it
  otherwise.
- `"endpoint"`: a dedicated sync route on the owner, in the managed routes
  block directly under the resource's `apiResource` line:

  ```php
  Route::put('cards/{card}/labels', [CardController::class, 'syncLabels']);
  ```

  and in the controller base:

  ```php
  public function syncLabels(Request $request, Card $card): AnonymousResourceCollection
  {
      // + authorizeOwnership($card) when ownedBy is set
      $data = $request->validate([
          'ids' => ['present', 'array'],
          'ids.*' => ['integer', 'exists:labels,id'],   // tenant-aware as above
      ]);
      $card->labels()->sync($data['ids']);
      return LabelResource::collection($card->labels()->get());
  }
  ```

  With pivot columns the body is `{ items: [{ id, ...columns }] }`. The route
  parameter name follows `apiResource`'s singular of the route path with
  hyphens as underscores (`board-columns` gives `{board_column}`), and the
  method parameter is its camelCase (Laravel binds either).
  `LabelResource` is referenced by name; if the related resource opted out of
  its transformer or has none, the method returns `JsonResource::collection`.

Attach/detach single-row endpoints are deliberately not offered: `sync` covers
both and keeps one write path to authorise.

**Ben's ruling needed (R1.3): default for `sync`.** Recommended: empty (no
write path), because writing a relation is an authorisation decision the
author should make explicitly. Alternative: `["payload"]` by default whenever
`writes` is `"open"`.

### Routes block format

`parseEntries` in `src/generate/routes.ts` today takes exactly one line after
each `// >>> udo-gen:{Resource}` sentinel. It must take every consecutive
non-blank, non-comment line instead, so a resource entry can hold its
`apiResource` line plus its sync routes. Old single-line blocks parse the same.

### URPC

With `"endpoint"`, the per-resource client gains
`syncLabels(id, ids): Promise<Label.Shape[]>` (or `items` with pivot columns).
This needs a `put` verb, which the scaffold-once `lib/urpc/client.ts`
transport does not have; existing projects own that file and will never get
it. Therefore: emit the method only when the runtime supports it (the v2
runtime of [04](04-urpc-laravel-transport.md)); in a legacy project emit the
server side and print a one-line notice that the URPC method needs the v2
runtime. Do not patch the owned file.

## Write modes touched

- New create-once artifact `pivot-migration` (same semantics as `migration`,
  `--force` re-emits in place).
- New regenerated file per pivot: `udo/.snapshots/pivots/{table}.json`.
- `model-base`, `form-request`, `controller-base`, `ts-module`, `urpc-resource`,
  `autoform-generated`: regenerated, gain output only when the new keys are used.
- `routes`: patched block, entries may now span several lines.
- `autoform-config`: scaffold-once, only new files see the widget.

## Backwards compatibility

- **String `pivot` and omitted `pivot`:** model-base output unchanged, byte
  for byte. The only behavioural change is that a pivot migration may now be
  emitted.
- **Paperclip:** `card_labels`, `channel_members` and `event_attendees` each
  already have a `_create_..._table.php` and a resource snapshot, so every
  pivot artifact reports `SKIP-MIGRATION-PRESENT`. Nothing changes on disk.
  Paperclip can later delete `CardLabel.pudo.php` and its generated files and
  declare the pivot inline; the migration stays (it is already applied) and
  the skip rule keeps it from being duplicated.
- **Implex:** `organisation_user` has a create migration, so skip. Nothing changes.
- **laravel/api:** no UDOs yet; nothing to migrate.
- **A project whose pivot table is created by a migration the skip rules do not
  recognise** (for example a raw `DB::statement`) would get a duplicate create
  that fails at `migrate` with "table already exists". This is loud, not
  silent, and `migration: false` fixes it. As built, raw SQL and any create
  or rename call are recognised, a migration that only mentions the table
  stops the write, and a pivot that would be back-dated among an existing
  app's migrations waits for `migration: true` or `false`, so this case
  needs a migration that neither names the table nor predates the app's
  newest one.

**Ben's ruling needed (R1.4): on by default for existing relations?**
Recommended: yes (the field note asks for exactly this, and the skip rules
cover every consumer on disk today). Alternative: emit only for the object
form, so the string form keeps meaning "name only". Choosing the alternative
means Paperclip-style bare pivots need `{ "table": "card_labels" }` to get a
migration.

## Tests to write

`tests/generate/pivot.test.ts` (new) plus additions:

1. Synthetic document: keys, `references`, `onDelete`, columns, timestamps,
   default table name `card_label` for `Card`/`Label`. A self-referential
   relation (`User.friends`) would default both keys to `user_id`, so
   `udo validate` must reject it unless `foreignPivotKey` and
   `relatedPivotKey` are given and differ; test both outcomes.
2. Migration render: no `$table->id()`, `$table->primary([...])`, FK lines,
   pivot columns, `timestamps()` only when asked. Snapshot the full file.
3. `renderMigration` of an ordinary document is byte-identical to before
   (`primary` defaults to `'id'`).
4. Ordering: in a temp project, gen `Card` first: `SKIP-PIVOT-PENDING` and a
   pending snapshot; gen `Label` (without the reverse relation): pivot written
   with timestamp = later endpoint + 1s. Repeat in the other order: same
   filename.
5. Collision: an unrelated migration at exactly that second pushes the pivot
   one second later.
6. Every skip condition, one test each, including `Schema::create('x'` inside
   another migration and a resource snapshot owning the table.
7. Both sides declaring different columns: second run warns, writes nothing.
8. Model base: string form byte-identical; `withPivot`, `withTimestamps`,
   non-default keys.
9. `sync: ["payload"]`: FormRequest rules (plain and tenant-scoped),
   controller store/update sync code, TS `Create` field and Zod, autoform field.
10. `sync: ["endpoint"]`: controller method, routes block entry with two
    lines, `parseEntries` round-trip of a multi-line entry and of an old
    single-line block, URPC method only under the v2 runtime.
11. `udo migrate`: added and dropped pivot column produce an alter migration
    for the pivot table and update the pivot snapshot.
12. PUDO: each new modifier round-trips; `pivot()` alone still serialises to
    the string form.
13. `tests/php-syntax.test.ts` covers the new migration and controller output.
14. Schema: `pivot` object rejects unknown keys, `foreignId` columns, and
    `sync: ["payload"]` with `writes` not `"open"`.

## Open questions

- Should the related model's API Resource expose `pivot` data (via
  `whenPivotLoaded`)? It lives in another UDO's generated file, so the
  generator would need cross-UDO knowledge. Recommended: not in this item; a
  project that needs it adds `'pivot' => $this->whenPivotLoaded(...)` in a
  custom transformer, and the owner's `{Relation}Pivot` type documents the
  shape.
- Relations in `Shape` (typed `labels?: Label.Shape[]`) are still absent for
  every relation type. Worth its own item.
- `morphToMany` / `morphedByMany` (polymorphic pivots) are out of scope; the
  relationship type enum does not have them.
