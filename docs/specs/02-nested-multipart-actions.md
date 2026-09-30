# 02 - Nested resources, multipart uploads and custom actions

Status: specced. The URPC parts depend on the v2 runtime of
[04](04-urpc-laravel-transport.md); the server parts do not.

## Problem

Field note, friction 2:

> **Half the resources are `controller: custom`** because their shape is not
> flat CRUD: messages live under a channel (`POST /channels/{id}/messages`),
> files are multipart, a DM is found-or-created from its members, reactions
> are toggled. [...] "nested under a parent" and "multipart" are common enough
> to deserve a knob each (`Controller::auto()->nestedUnder('channel')` would
> cover a lot).

The "expected outcome, not a failure" half is **already documented**
(`docs/SPEC.md` 3.4, README "Custom controllers and relationships", commit
`221401a`). This item is the knobs.

### What actually forced `controller: custom` in Paperclip

Read from `laravel/paperclip/udo/*.pudo.php` and `routes/api/*.php`:

| Resource | Hand-written endpoints | Shape |
| --- | --- | --- |
| Message | `GET/POST /channels/{channel}/messages`, `PATCH/DELETE /messages/{message}` | nested index/store, shallow member routes; keyset paging (`before={id}`); side effects on store (attachments, broadcast, notifications) |
| Reaction | `POST /messages/{message}/reactions` (toggle) | nested store with toggle semantics |
| File | `GET/POST /files`, `PATCH/DELETE /files/{file}`, preview/download streams | multipart store; folder-or-channel scoping; streamed responses |
| Channel | full CRUD at `/channels` plus `read`, `mute`, `join`, `leave`, `members` | CRUD with a side effect on store, plus member actions |
| ChannelMember | none of its own (written by Channel's actions) | a rich pivot, see [01](01-pivot-tables.md) |
| EventAttendee | `POST /events/{event}/respond` | a pivot with a column plus a member action on the owner |
| CardLabel | none | a bare pivot, see [01](01-pivot-tables.md) |
| (DM) | `POST /dms` | find-or-create from members; not its own resource |

Even the `auto` resources grew hand routes: `cards/{card}/move`,
`cards/{card}/complete`, `cards/{card}/uncomplete`, `board-columns/{column}/move`,
`boards/{board}/move`, `events/{event}/respond`. Implex has 10 resources with
`writes: "custom"` whose writes are hand-routed actions of the same kind.

Three declarative additions cover most of this: **`nestedUnder`**,
**`uploads`**, and **`actions`**. Pivots are item 01.

## A. `nestedUnder`

### Syntax

JSON, on the controller object:

```jsonc
"controller": { "mode": "auto", "nestedUnder": "channel" }
// or, when the FK field is not {relation}_id:
"controller": { "mode": "auto", "nestedUnder": { "relation": "channel", "field": "room_id" } }
```

PUDO:

```php
return Controller::auto()->nestedUnder('channel');
return Controller::auto()->nestedUnder('channel', field: 'room_id');
```

`relation` names the belongsTo that udo-gen already derives from a `foreignId`
(`channel_id` gives `channel`). The field must exist, be a `foreignId`, be
`required`, and not be nullable; `udo validate` errors otherwise. One level
only: a parent that is itself nested is not modelled.

### Output

| Artifact | Output |
| --- | --- |
| routes | `Route::apiResource('channels.messages', MessageController::class)->shallow();` inside the managed block (with `->only([...])` under a closed write policy, as today). The parent path segment is the parent's route path, derived from `references` (`channels.id` gives `channels`, kebab-cased). |
| controller-base | `index(Channel $channel)` and `store(MessageRequest $request, Channel $channel)`; show/update/destroy keep the shallow single-model signature. `index` starts from `Message::query()->where('channel_id', $channel->getKey())` (no dependency on the parent declaring `hasMany`). `store` forces `channel_id` from the route model. Both call `$this->authorizeParent($channel)` first, a generated `protected function authorizeParent(Channel $channel): void {}` hook for the extension to override (Paperclip's `ensureCanSee`). Parent route-model binding goes through the parent model, so a tenant global scope on the parent already 404s a foreign parent. |
| form-request | The FK field is server-managed: dropped from the rules, like `ownedBy` and the tenant key (`serverManagedColumns` in `src/utils/doc.ts` gains it). |
| model-base | `$fillable` keeps the FK (the controller fills it). Unchanged otherwise. |
| transformer, factory, migration | Unchanged (the column still exists; the factory still builds a parent). |
| ts-module | The FK is removed from `createSchema`/`Create`/`Update` (server-managed) and stays in `Shape`. `endpoint` stays the shallow member path (`/api/messages`); new export `parentEndpoint = (parentId: number \| string) => \`/api/channels/${parentId}/messages\``; new export `nestedUnder = 'channel' as const`; `queryKey` stays, and `queryKeyFor = (parentId) => [...queryKey, parentId] as const` is added. |
| urpc (v2 only) | `defineNestedResource` returns `list(parentId, params?)`, `listPage(parentId, params?)`, `listAll(parentId, params?)`, `create(parentId, input)`, and the unchanged `get(id)`, `update(id, input)`, `remove(id)`. In legacy mode the server side is generated and the client is not (notice printed, see 04). |
| autoform | `generated.ts` drops the FK field from the form (server-managed). The scaffold-once config is not patched. |

`ownedBy` and `nestedUnder` compose: index scopes by both; store forces both.

## B. `uploads` (multipart)

### Syntax

A new top-level `uploads` map: request-only inputs that are files, not
columns, each optionally mapped onto columns the server fills.

```jsonc
"uploads": {
  "file": {
    "required": true,
    "maxKb": 51200,
    "mimes": ["pdf", "png", "jpg"],        // optional; Laravel `mimes:` rule
    "disk": "local",                        // default: the filesystem default disk
    "directory": "files",                   // default: the table name
    "columns": {                            // optional; each value a declared field
      "path": "disk_path",
      "originalName": "name",
      "mime": "mime",
      "size": "size"
    }
  }
}
```

PUDO, a new optional `uploads(Uploads $uploads)` method on `Resource`:

```php
public function uploads(Uploads $uploads): void
{
    $uploads->file('file')->required()->maxKb(51200)->mimes('pdf', 'png', 'jpg')
        ->disk('local')->directory('files')
        ->storesPathIn('disk_path')->storesNameIn('name')
        ->storesMimeIn('mime')->storesSizeIn('size');
}
```

Constraints (`udo validate`): an upload name must not collide with a field;
every mapped column must be a declared field of a compatible type (path and
name: string; mime: string; size: an integer type); `multiple` is not offered
in v1 of this feature.

### Output

| Artifact | Output |
| --- | --- |
| form-request | `'file' => ['required', 'file', 'max:51200', 'mimes:pdf,png,jpg']` on store; on update the upload rule is `sometimes`. Mapped columns are server-managed and leave the rules. |
| controller-base | `store` (and `update` when the file is present): `$upload = $request->file('file'); $data['disk_path'] = $upload->store('files', 'local'); $data['name'] = $upload->getClientOriginalName(); ...` then the ordinary create/update. `destroy` is unchanged (deleting the stored bytes is a policy decision; the extension overrides `destroy` or uses a model event). |
| model-base, migration, transformer, factory | Unchanged. Mapped columns are ordinary fields; `hidden` on `disk_path` keeps it out of the API as today. |
| ts-module | `Create` gains `file: File` (and `Update` `file?: File`), with Zod `z.instanceof(File)` guarded for non-browser runtimes (`typeof File === 'undefined' ? z.any() : z.instanceof(File)`). Mapped columns leave `Create`/`Update`. New export `multipart = true as const`. |
| urpc (v2 only) | `create`/`update` build a `FormData` from the parsed input (files appended as-is, `null` omitted, booleans as `1`/`0`, arrays as `key[]`) and send it with `transport.postForm`. `update` sends `POST` with `_method=PATCH`, because PHP does not parse multipart bodies on `PATCH`. |
| routes | Unchanged. |
| autoform | The upload appears in `generated.ts` as a file field; config scaffold untouched. |

## C. `actions`

### Syntax

Named extra endpoints on the resource, each routed and typed by the generator
and implemented by hand in the extension controller.

```jsonc
"actions": {
  "move":       { "on": "member", "method": "post",
                  "input": { "board_column_id": { "type": "foreignId", "required": true, "references": "board_columns.id" },
                             "position": { "type": "unsignedInteger", "required": true } } },
  "complete":   { "on": "member", "method": "post" },
  "uncomplete": { "on": "member", "method": "post" },
  "reorder":    { "on": "collection", "method": "post", "returns": "none",
                  "input": { "ids": { "type": "json", "required": true } } }
}
```

- `on`: `member` (`/cards/{card}/move`) or `collection` (`/cards/reorder`).
- `method`: `post` (default), `put`, `patch`, `delete`.
- `input`: a field map, same vocabulary as `fields` (no migration effect).
- `returns`: `resource` (default: the resource's own `Shape`), `collection`,
  or `none` (204).
- The path segment is the kebab-cased action name; no path override in v1.

PUDO, a new optional `actions(Actions $actions)` method:

```php
public function actions(Actions $actions): void
{
    $actions->member('move')->post()->input(function (Blueprint $t) {
        $t->foreignId('board_column_id')->required()->references('board_columns.id');
        $t->unsignedInteger('position')->required();
    });
    $actions->member('complete')->post();
    $actions->collection('reorder')->post()->returnsNothing()
        ->input(fn (Blueprint $t) => $t->json('ids')->required());
}
```

### Output

| Artifact | Output |
| --- | --- |
| routes | One line per action inside the resource's managed block entry, **before** the `apiResource` line so `/cards/reorder` is not captured by `/cards/{card}`: `Route::post('cards/{card}/move', [CardController::class, 'move']);`. Needs the multi-line block entries from item 01. |
| form-request | New regenerated `app/Http/Requests/{R}{Action}Request.php` when `input` is non-empty, rules derived exactly as for fields (tenant-aware `exists`). No request class when there is no input (the method takes `Request`). |
| controller-base | A concrete method per action that throws: `public function move(CardMoveRequest $request, Card $card): mixed { throw new \LogicException('Implement move() in App\\Http\\Controllers\\CardController.'); }`. Not abstract: an abstract method would fatally break every existing scaffold-once extension the moment an action is declared. With `ownedBy`, the generated stub documents that the override must call `$this->authorizeOwnership($card)`. |
| controller-extension | Scaffold-once, so existing files are not patched. New scaffolds include a commented stub per action. `udo gen` adds a `warning` to the controller-extension action when the file does not contain `function move(` for a declared action, so a missing implementation is reported at generation time rather than as a 500. |
| ts-module | Per action with input: `export const moveSchema = z.object({...})`, `export type MoveInput`. |
| urpc | Per action: `move(id, input): Promise<Shape>` (member) or `reorder(input): Promise<void>` (collection), input Zod-parsed. Actions use only `post`/`patch`/`del`, and `put` for `method: "put"`, so member and collection actions **with `post`, `patch` or `delete` work on the legacy runtime too**; `put` needs v2. |
| model-base, migration, transformer, factory, autoform | Unchanged. |

## What stays custom (the explicit line)

These remain `controller: "custom"` or hand-written overrides in the
extension, and the docs should say so:

- **Side effects**: broadcasting, notifications, denormalised counters
  (`last_message_at`). Override `store` in the extension and call
  `parent::store()`; the routes, request and TS stay generated.
- **Toggle semantics** (Reaction): nested store overridden in the extension.
- **Find-or-create under a different URL** (`POST /dms`): hand route.
- **Keyset / cursor pagination** (`before={id}`): see open question in
  [03](03-unpaginated-reads.md).
- **Exclusive multi-parent scoping** (File in a folder *or* a channel): the
  query shape is logic, not a fact. [07](07-factory-and-exclusive-columns.md)
  covers the validation half.
- **Streamed responses** (preview/download), search, aggregate bootstrap
  endpoints, authentication.
- **Nesting deeper than one level.**

Applied to Paperclip's seven custom resources: CardLabel, EventAttendee and
ChannelMember move to pivots (01) plus actions; Message becomes
`nestedUnder: channel` with a store override; Reaction becomes
`nestedUnder: message` with a store override; Channel becomes `auto` with a
store override and `read`/`mute`/`join`/`leave`/`members` actions; File
becomes `auto` with `uploads` plus a custom index scope. DMs stay a hand route.

## Write modes touched

- New regenerated `{R}{Action}Request.php` per action with input.
- `controller-base`, `form-request`, `ts-module`, `urpc-resource`: regenerated,
  change only when the new keys are present.
- `controller-extension`: scaffold-once, never patched; warnings only.
- `routes`: patched block; entries may span several lines (shared with 01).

## Backwards compatibility

- All three keys are new and optional; a UDO without them generates
  byte-identical output. `src/types.ts`, the JSON schema, `docs/API.md`
  (`pnpm docs:api`) and the PUDO runtime gain the new shapes together.
- **Paperclip / Implex:** nothing changes until a UDO opts in. Opting in a
  resource that today has `controller: "custom"` and hand routes means
  deleting the hand routes in the same change; the route injector never moves
  or removes a route outside its block, so leaving both would register two
  handlers for the same URL (the later one wins in Laravel). The upgrade note
  in the README must say this.
- **laravel/api:** no UDOs; nothing.

## Tests to write

1. Schema and PUDO round-trip for `nestedUnder` (both forms), `uploads`,
   `actions` (member/collection, every method, with and without input).
2. Validation errors: nestedUnder on a missing, nullable or non-foreignId
   field; upload name colliding with a field; mapped column of the wrong type;
   action name colliding with a CRUD verb (`index`, `store`, `show`,
   `update`, `destroy`) or with another action.
3. Controller base snapshots: nested index/store with `authorizeParent`;
   nested plus `ownedBy`; uploads store/update; action stubs with and without
   request classes. All through `tests/php-syntax.test.ts`.
4. Routes: nested `->shallow()` line (with `->only` under `writes: readonly`),
   action lines ordered before `apiResource`, idempotent re-run.
5. Form requests: FK dropped when nested; upload rules; action request rules
   including tenant-aware `exists`.
6. TS module: `parentEndpoint`, `queryKeyFor`, FK absent from `Create`;
   `File` in `Create` for uploads; action schemas. Typecheck test.
7. URPC v2: nested client paths; multipart FormData encoding including
   `_method=PATCH`; action methods. Legacy mode: actions with post/patch/delete
   generated, nested and uploads clients not generated, notice printed.
8. Extension warning when an action method is missing from an existing
   controller extension, none when present.

## Open questions

- **Ben's ruling needed (R2.1): action stubs throw, or return 501?**
  Recommended: throw `LogicException` (a 500 with a clear message in logs and
  in tests), because a declared-but-unimplemented action is a programming
  error, not a client-facing state. Alternative: `abort(501)`.
- **Ben's ruling needed (R2.2): `uploads` stores the file in the generated
  base, or only validates and hands it to a hook?** Recommended: store it when
  `columns.path` is mapped (covers the common case in one declaration) and
  call a `protected function storeUpload(string $name, UploadedFile $file, array $data): array`
  hook otherwise.
- Should `nestedUnder` also offer non-shallow member routes
  (`/channels/{channel}/messages/{message}`)? Recommended: no; shallow is
  Laravel's recommended default and what Paperclip wrote by hand.
