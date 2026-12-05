# The udo-gen wire contract

This is the HTTP contract every backend adapter must answer for a UDO. The
`laravel` (PHP) adapter defines it; `laravel-go` and `laravel-rust` must
reproduce it exactly, so that the generated TS module, its Zod schemas, the
URPC client (`templates/urpc-runtime.eta`, `templates/urpc-resource.eta`) and
the `react` and `autoform` frontends work unchanged whichever backend is
behind them.

It is derived from the generators and templates (`controller-base`,
`resource-transformer`, `form-request`, `model-base`, `routes`, `ts-module`,
`urpc-*`) and from Laravel's own behaviour, checked against the source of
`laravel/framework` 13.35.0 and `nesbot/carbon` 3.14.2. Where this document
and the generated PHP disagree, the PHP wins and this document is the bug,
with one deliberate exception, the `date` encoding (section 6.2).

Examples use the fixture resource `tests/fixtures/wire/Project.udo.json`
(section 12). `{R}` is the resource name, `{table}` its table, `{param}` the
route parameter.

## 1. Preconditions

The Laravel behaviour described here assumes the stock framework set-up that
the generated code relies on:

1. The application timezone is `UTC` (`config('app.timezone')`, Laravel's
   default). Instants are stored as UTC wall-clock values.
2. The client sends `Accept: application/json`. Laravel renders errors as
   JSON only then (`$request->expectsJson()`); without it a validation
   failure is a 302 redirect. The URPC default transport always sends it. A
   new backend answers JSON whatever the `Accept` header says.
3. The default global middleware runs, including `TrimStrings` and
   `ConvertEmptyStringsToNull` (section 3.2).
4. No app code has changed the serialisation: no `Carbon::serializeUsing`, no
   `JsonResource::withoutWrapping()`, no published `pagination.php` or
   `validation.php` language lines that differ from the framework's English.
5. The default English locale.

## 2. Endpoints and verbs

### 2.1 Paths

- Collection: `/api/{table-kebab}`, the table name with `_` replaced by `-`
  (`order_items` becomes `/api/order-items`). This is the TS module's
  `endpoint`.
- Member: `/api/{table-kebab}/{id}`. `{id}` is the row's integer primary key
  in decimal, or, when the UDO declares a `routeKey`, that field's value
  (section 2.3). The route parameter is named after the singular of the last
  segment with `-` turned into `_` (`order_item`), the singular being
  Laravel's `Str::singular` (`media` gives `medium`, `data` stays `data`), so
  the `laravel` controller's bound model parameter matches it; the name is
  not visible on the wire.
- No trailing slash. Laravel answers `/api/projects/` exactly as
  `/api/projects` (its router trims the slash); a backend should do the same.

### 2.2 Verbs per write policy

| Action | Verb and path | `writes: "open"` | `"readonly"` | `"custom"` |
| --- | --- | --- | --- | --- |
| index | `GET` (and `HEAD`) collection | yes | yes | yes |
| show | `GET` (and `HEAD`) member | yes | yes | yes |
| store | `POST` collection | yes | 405 | 405, unless the app routes its own |
| update | `PUT` member and `PATCH` member | yes | 405 | 405, unless the app routes its own |
| destroy | `DELETE` member | yes | 405 | 405, unless the app routes its own |

`controller: "custom"` registers no routes at all; the app owns them and
this contract does not apply. `PUT` and `PATCH` are the same action with the
same partial-update semantics (section 8.2); the URPC client uses `PATCH`.

A verb the path does not register answers `405` with a JSON `message`. A
path that matches no route answers `404`.

### 2.3 Route keys

Never put a database id in a URL: an auto-increment id leaks volume across
tenants, can be counted through and means nothing to a person (SPEC section
3.7). A resource that declares `routeKey` is addressed by that field instead:
`GET /api/matters/scc-2025-0007`, never `GET /api/matters/1`. Every new
resource should declare one.

- The member segment is the routeKey value, matched exactly against the
  column. A numeric id there is just a value no row holds, so it answers 404
  like any missing row; so does a value that only another tenant's,
  another user's or a soft-deleted row holds.
- Resource bodies still carry `id` (section 5.2): numeric ids stay internal,
  in foreign keys, bodies and query keys, never in a path. List rows carry
  the routeKey field like any other, so a client builds member URLs from it.
- The routeKey field is immutable after create: update has no rule for it,
  so a sent value is dropped (section 3.3) and the stored one is read back.
- With `format: "reference"` the server issues it on store (section 8.6).

Without `routeKey` everything in this document reads as before.

## 3. Requests

### 3.1 Bodies

Write requests carry a JSON object body (`Content-Type: application/json`).
Laravel also accepts form-encoded bodies; a new backend must accept JSON and
may reject anything else with 415.

### 3.2 Input normalisation (before validation)

1. Every string value is trimmed of leading and trailing whitespace
   (`TrimStrings`; Laravel exempts only `current_password`, `password` and
   `password_confirmation`).
2. Every empty string, after trimming, becomes `null`
   (`ConvertEmptyStringsToNull`).

Both apply recursively inside arrays and objects.

### 3.3 Keys

- Only keys that have a validation rule survive (`$request->validated()`).
  Unknown keys are dropped silently, never a 422.
- Server-managed columns (the tenant key, the `ownedBy` column and an issued
  reference, sections 8.6 and 9) have no rule, so a client that sends one has
  it dropped silently. The routeKey field has no rule on update (section 2.3).
- Hidden fields (`hidden: true`) are writable: they have rules like any other
  field. They are never read back (section 5).
- Appends and relations are read-only and dropped on write.

### 3.4 Query parameters

The index reads at most two query parameters: `page` (section 7.3), on a
paginated index, and `q` (section 10.1), on a resource that declares
`search`. Every other parameter is ignored: there is no filtering, sorting,
`per_page` or `include`. Laravel reads `page` with `$request->input('page')`,
so a `page` key in a JSON body is honoured too; clients must not rely on
that.

## 4. Status codes and error bodies

| Situation | Status | Body |
| --- | --- | --- |
| index, show | 200 | section 7, section 5.1 |
| store | 201 | `{"data": {...}}`, the stored row re-read (section 5.1) |
| update | 200 | `{"data": {...}}`, the stored row re-read |
| destroy | 200 | `{"message": "{R} deleted."}`, for example `{"message": "Project deleted."}` |
| relation write (`PUT`, `POST`, `DELETE` on `{member}/{relation}`) | 200 | `{"data": [...]}`, the relation's related rows (section 5.4) |
| validation failure | 422 | `{"message": ..., "errors": {...}}` (section 8.5) |
| missing row, soft-deleted row, another tenant's row, a row the caller does not own (`ownedBy`), a non-numeric id, a numeric id on a `routeKey` resource | 404 | `{"message": string}` |
| verb not registered for the path | 405 | `{"message": string}` |
| unauthenticated, when the project's route middleware requires auth | 401 | `{"message": "Unauthenticated."}` |

The `message` of a 404 or 405 is not part of the contract. Laravel's texts
differ by cause: a missing row says `No query results for model
[App\Models\Project] 999`, an `ownedBy` refusal comes from `abort(404)` and
says `""` (empty string) when `app.debug` is off. Clients may only rely on the
status and on `message` being a string. A new backend should not leak model
class names.

Successful responses carry `Content-Type: application/json`. No `Location`
header is sent on 201. Destroy answers 200 with a body, not 204 (the URPC
client accepts both).

## 5. Resource bodies

### 5.1 Wrapping

A single resource is wrapped: `{"data": {...}}`. That holds for show, store
and update. A collection is the paginator envelope of section 7, or
`{"data": [...]}` alone for an unpaginated resource (section 7.4).

### 5.2 Keys and their order

A resource object has these keys, in this order:

1. `id` (integer).
2. Every declared field in UDO declaration order, except fields with
   `hidden: true` or `inResource: false`. This includes foreign keys, the
   tenant key and the `ownedBy` column.
3. Every `appends` entry, in declaration order, except those with
   `inResource: false`. The value is computed by the app (the model
   extension's accessor in Laravel); the key is always present.
4. Every `resourceFields` entry, in declaration order: values the resource
   adds that are neither columns nor accessors, each from a hook the app
   writes. Each is encoded by its declared type at any depth (a `date` a bare
   day, a `dateTime` or `timestamp` an instant in the section 6.3 format, an
   enum its value); an `object` has exactly its declared keys, in declared
   order.
5. `created_at` then `updated_at`, when `timestamps` is not `false`.
6. Relations, only when loaded (section 5.3): first the implied `belongsTo`
   of every `foreignId` field, in field order, then the declared
   `relationships`, in declaration order, keyed by their camelCase name. An
   implied `belongsTo` is keyed by the field's `belongsTo` name when it has
   one (`reviewed_by` with `belongsTo: "reviewer"` gives `reviewer`), else by
   the camelCase field name without `_id` (`client_id` gives `client`); a
   field with `belongsTo: false`, or a `foreignId` not ending in `_id` and
   naming none, implies no relation.

`deleted_at` is never serialised, even with `softDeletes`. Nothing else
appears: no `links`, no `meta`, no type tags.

Key order is part of the contract: JSON objects are unordered in theory, but
fixtures are compared byte for byte by some tests, and Laravel's order is
stable, so match it.

### 5.3 Relations

A relation key is present only when the relation was loaded for this
response (Laravel's `$this->whenLoaded(...)`, absent rather than `null` when
not loaded). The generated controller loads the `eagerLoad` relations on
index and show only, by relation name (an entry naming a `foreignId` field
loads the relation it implies). Store and update never load them, so their bodies never
carry relation keys, whatever `eagerLoad` says.

When loaded:

- a to-one relation (`belongsTo`, `hasOne`, `morphTo`) is the related object,
  or `null` when there is no related row (a `null` foreign key);
- a to-many relation (`hasMany`, `belongsToMany`, `morphMany`) is an array,
  `[]` when empty.

A related object is not run through the related resource's transformer: it
is the related model's own serialisation (Eloquent `toArray()`). That is
every column of the related row except its `$hidden` ones (so
`inResource: false` columns are there), `deleted_at` under `softDeletes`,
plus every one of its `$appends` (`inResource: false` ones included), with
its casts applied, and never its resource fields: a `date` column is a bare day (section
6.2), and every other date-cast column (`datetime`, `created_at`,
`updated_at`, `deleted_at`) is an instant in the section 6.3 format. A `belongsToMany` row
also carries a `pivot` object: the two pivot keys (each model's snake_case
name with `_id`, or the `foreignPivotKey` and `relatedPivotKey` the UDO
names, integers), then every pivot column the relation's UDO
declares, encoded by its type as section 6.1 says (a `date` bare, a
`boolean` `true`/`false` on every database, a `decimal` as text, an enum as
its value), then `created_at` and `updated_at` as section 6.3 instants when
the pivot declares timestamps. A pivot whose relation declares only its
table carries the two keys alone. The order of keys
inside a related object is not part of the contract, and nor are the keys of
a relation nested inside a related object (PHP snake-cases them, Go
camel-cases them; the generated controllers load one level).

Known Laravel quirk: a declared relationship whose name is snake_case
(`line_items`) is checked as `whenLoaded('line_items')` while its method is
`lineItems`, so it never appears. Declared relationship names should be
camelCase; a new backend should treat the camelCase key as authoritative.

### 5.4 Relation writes

A `belongsToMany` has no write path unless its UDO opts in with
`pivot.sync` (SPEC section 3.3): writing a relation is an authorisation
decision, so the default is none. Two forms, either or both:

**`payload`**: the resource's store and update bodies carry the relation.
Its key is `{singular}_ids`, a list of related ids (`author_ids` for
`authors`), or, when the pivot declares columns, the relation in snake_case,
a list of items `{"id": 3, ...pivot columns}` (`labels`). The key comes
after the fields in the rules (section 8.1).

- Absent, the relation is left alone; present, it becomes exactly the list
  sent (a sync): rows not listed are detached, rows not yet linked are
  attached, and a kept row's pivot columns are set to the values its item
  sends. `[]` detaches every row. A repeated id counts once (the last item
  wins).
- The row and its relations are written in one transaction: a failure
  leaves neither.
- The response is the ordinary store or update body (no relation keys,
  section 5.3).

**`endpoint`**: three routes on the member, `{member}/{relation}` with the
relation in kebab-case (`/api/boards/scc-2026-0001/labels`), addressed by
the route key like every member path:

| Verb | Action | Body |
| --- | --- | --- |
| `PUT` | sync: the relation becomes exactly the list sent | `{"items": [...]}` with pivot columns, else `{"ids": [...]}` |
| `POST` | attach: the rows sent are added; rows already linked are kept, their pivot columns set to the values sent | as `PUT` |
| `DELETE` | detach: the rows whose ids are sent are removed; an id not linked is ignored | `{"ids": [...]}` |

Each answers `200 {"data": [...]}`: the relation as the caller then sees
it (below, for an owned related model), every related row in its related
form with its `pivot` object (section 5.3), in ascending related id. A
member the API cannot see answers 404 (section 9), before the body is
validated. Each write (sync, attach and detach, and a store or update
body's relations) runs in one transaction, which first locks the member's
row (`select ... for no key update` on PostgreSQL, which does not block the
foreign key checks of inserts that reference the row; `for update` on MySQL
and MariaDB), so the relation writes of one member run one at a time:
concurrent attaches of the same new id each answer 200 and link it once. A
transaction the database aborts for a deadlock (two writes of one pivot from
its two sides) or a lock timeout is retried, up to five attempts in all, as
Laravel's `DB::transaction(..., 5)` does; each attempt applies the whole body
afresh, the row's own fields as well as its relations, so a retried update
answers and stores what was sent. The three routes exist whatever the resource's `writes`
says: `readonly` and `custom` withhold the row's own store, update and
destroy, but `sync: ["endpoint"]` opts the relation into its own writes.

**An owned related model.** When the related resource declares
`controller.ownedBy` (section 9.2), a caller only ever sees and touches
their own related rows through the relation, whatever the member's own
visibility (a tenant-shared `Board` whose `Note`s are private to each user).
This holds for every `belongsToMany` to such a model, whether or not its UDO
writes it: a pivot is often declared on both sides with `sync` on one, and
the side that only reads it is held to the same rule (a `Shelf` that
eager-loads the `notes` each user files on it from `PUT
/api/notes/{note}/shelves`):

- the endpoint answers, and the show and index eager loads of every
  `belongsToMany` (each relation on a dotted `eagerLoad` path too, on the
  backends that load one, and on `laravel` one the model extension declares
  by hand), carry only the authenticated user's related rows,
  and none for a guest;
- a sync (`PUT`, or a payload key) replaces only the user's own links: the
  user's linked rows it does not list are detached and the rows it lists
  attached, while a link another user made stays, unseen; a guest's sync
  removes none;
- an attach links only the user's own rows, and a detach removes only them,
  through the existence rule below (another user's id answers 422).

Another user's link is as invisible to the caller as that user's row is to
show (section 9.2): it is never answered, eager-loaded or removed.

**A tenant-scoped related model, from outside tenancy.** A resource outside
tenancy (`tenant: false`, or no tenant key) in a project with a tenant key
can be linked to the rows of several tenants, each linked by a caller in its
own tenant (a `Note` filed on shelves). Its relation answers and eager loads
carry only the current tenant's related rows (section 5.3), and the same rule
holds for its writes: a sync (`PUT`, or a payload key), an empty one too,
replaces only the links to the current tenant's rows, soft-deleted ones
included, while a link to another tenant's row stays, unseen. An attach and a
detach touch only the current tenant's rows through the existence rule below
when parent validation is on. With an owned related model both rules apply:
the caller's own rows in the current tenant. Under tenancy every link is to a
row of the member's own tenant already, so nothing more is needed there.

The authenticated user is read only for a relation to an owned model. A
project without authentication (no `routes.middleware`, the default for a
new project) writes, answers and eager-loads every other relation, and a
relation to an owned model treats its caller as a guest (none of its rows is
linked, answered or removed); neither answers 500.

Validation (section 8, the 422 body of 8.5):

| Key | Rules |
| --- | --- |
| the list (`ids`, `items`, a payload key) | endpoint: `present` (`The {attribute} field must be present.`), payload: `sometimes`; then `array` |
| each id (`ids.N`, a payload `{x}_ids.N`) | `bail`, `integer`, then existence |
| each item's id (`items.N.id`) | `bail`, `required`, `integer`, then existence |
| each item's pivot column (`items.N.{column}`) | `required` for a required column, `nullable` for a nullable one, else `sometimes` (a present `null` fails the type rule); then the column's rules as a field's (section 8.1, steps 2 to 5 and 7) |

- Existence: when the resource is tenant-scoped with parent validation on
  (section 9.1), the related row must exist in the current tenant and not be
  soft-deleted, read through the related model. A resource outside tenancy
  (`tenant: false`, or no tenant key) in a project with a tenant key and
  parent validation on reads it so too whenever the related model is
  tenant-scoped (its table has the tenant key), so a write from outside
  tenancy never links another tenant's row. Otherwise a row with that id
  exists in the related table, read directly (a soft-deleted row counts, as
  `exists` counts it, section 8.1, though the answer leaves it out as every
  relation load does). Either way, when the related resource declares
  `controller.ownedBy` (section 9.2), the row must be the authenticated
  user's (a guest's write finds none, not even a row whose owner column is
  null), so a write never links another user's row. The related model's
  generated code names its owner column, so this holds whichever UDO is
  generated first; `udo gen` refuses a UDO that writes or eager-loads an
  owned related model generated before that marker existed (owned as the
  related UDO now says), naming the UDO to regenerate first.
  The message is always `The selected {attribute} is invalid.`
- `bail` stops an id at its first failure, so a non-integer id has one
  message and is never looked up.
- A list item's attribute is its path as it is, never turned into words
  (`The selected labels.1.id is invalid.`, `The items.0.position field is
  required.`); a key without an index reads as section 8.4 says (`The author
  ids field must be an array.`).
- Messages are ordered by rule, then by item: every item's `id`, then every
  item's first pivot column, and so on, as Laravel expands `items.*.{key}`
  in rule order (`items.0.position`, `items.1.position`, `items.0.note`).
- Keys an item or body carries beyond these are dropped (section 3.3). An
  item that is not an object, or a body that is not one, is outside the
  contract.

A new pivot row gets its pivot columns' database defaults for the values its
item leaves out, and with pivot timestamps `created_at` and `updated_at` set
to now. A kept row whose item sends values that differ from the stored ones
has `updated_at` set to now. Whether a kept row whose item sends only the
values it already holds has `updated_at` touched is not part of the
contract (Laravel's Pivot class writes only changed values; other backends
may write the row).

## 6. Value encoding

### 6.1 Per type

| UDO type | JSON value | Example |
| --- | --- | --- |
| `id` | number (integer) | `1` |
| `string`, `text`, `mediumText`, `longText` | string, as stored | `"Harbour refit"` |
| `integer`, `bigInteger`, `tinyInteger`, `smallInteger`, the four `unsigned*` types, `foreignId` | number (integer) | `3` |
| `float`, `double` | number | `7.5` |
| `decimal` | string with exactly `scale` decimal places (default 2) | `"1200.50"` |
| `boolean` | `true` or `false` | `true` |
| `date` | string `YYYY-MM-DD` (section 6.2) | `"2026-03-01"` |
| `dateTime`, `timestamp`, `created_at`, `updated_at` | string, ISO instant (section 6.3) | `"2026-03-01T09:30:00.000000Z"` |
| `time` | string `HH:MM:SS` | `"09:15:00"` |
| `json` | the stored JSON value, raw (section 6.4) | `{"colour": "teal"}` |
| `uuid` | string, as stored (case preserved) | `"9b2f6c1e-4d3a-4f7b-8a1e-2c5d6e7f8a90"` |
| `binary` | not supported on the wire; mark it `hidden` | - |
| an enum (`values`) | the stored value, string or number as declared | `"live"` |
| any `null` column | `null` | `null` |

Details:

- Integers are 64-bit. Values above 2^53 lose precision in JavaScript
  clients; that is not the backend's concern, but it must not encode them as
  strings.
- Floats: PHP encodes a whole float as `8.0`; a backend may write `8`. Both
  parse to the same number and clients must not care.
- Decimals: Laravel's `decimal:N` cast is `BigDecimal::of($value)->toScale(N,
  HALF_UP)`, so rounding is half away from zero (`"99.999"` gives `"100.00"`,
  `"-2.345"` gives `"-2.35"`), there is never an exponent or a thousands
  separator, a negative zero is `"0.00"`, and `scale: 0` has no decimal point
  (`"7"`).
- A field's `cast` override (`hashed`, `encrypted`, ...) changes the stored
  value, not the wire type: a hashed value is read back as the hash string.
  A `hashed` field must be `hidden` (validation refuses one that is not), and
  a visible `encrypted` one draws a warning: only `hidden` keeps a value out
  of the related form as well as the resource.
- An appended value is encoded by its declared type exactly as a column of
  that type is, in the resource and in the related form alike: a `date`
  append as a bare day, an instant in UTC, a `decimal` append as text at two
  places (its default scale), an enum as its value.
- Strings: Laravel's `json_encode` escapes `/` as `\/` and non-ASCII
  characters as `\uXXXX`. The contract is about JSON values, not bytes; a
  backend may write them unescaped.

### 6.2 `date`: a bare day

A `date` is the string `YYYY-MM-DD`, with no time and no offset. The TS module
types it `DayString` and validates it with `z.string().date()`.

Every backend writes it so, in a resource body and inside a related object
(section 5.3) alike. Laravel's own `date` cast hands out a Carbon that
JSON-encodes as an instant (`"2026-03-01T00:00:00.000000Z"`, or the evening
before in UTC for an app timezone east of Greenwich), which a client reads as
the day before; a `date:Y-m-d` format cast fixes `toArray()` alone. So the
`laravel` adapter gives every `date` field, including one whose own `cast` is
`date`, `immutable_date` or `date:...`, the generated class cast
`app/Casts/UdoDay.php` (rewritten on each run): its Carbon carries a
`toJsonFormat` of `Y-m-d`, it never caches the object it was given, and it
serialises a bare day for `toArray()`. The Resource also formats any
`DateTimeInterface` a `date` field holds as `Y-m-d`. A field whose `cast` is
not a date cast keeps it, and the Resource passes a non-date value through.

### 6.3 Instants

`dateTime`, `timestamp`, `created_at` and `updated_at` are Carbon
`toISOString()`: the value converted to UTC and formatted
`YYYY-MM-DDTHH:mm:ss.SSSSSSZ`, exactly six fractional digits (zero-padded,
`.000000` when the column has no fractions) and a literal `Z`. A year outside
0 to 9999 uses a six-digit signed year. A `null` column is `null`.

The `datetime` cast and the explicit `?->toISOString()` on the timestamps
produce the same format.

The generated frontend types `created_at` and `updated_at` as non-null
instants: rows are assumed to be written through the model, which stamps
both. A backend still sends `null` for a row written elsewhere with a null
timestamp; the read schema rejects it (docs/specs/model-types.md section 4.1).

### 6.4 `json`

The stored JSON is decoded the way PHP's `json_decode($value, true)` does and
re-encoded. Consequences a backend must reproduce:

- a JSON object with no keys, `{}`, anywhere in the value, comes back as `[]`;
- an object whose keys are exactly `"0"`, `"1"`, ... in order comes back as
  an array;
- every other value round-trips unchanged.

On write the rule is `array` (section 8.1), so only a JSON object or array is
accepted; a scalar is a 422.

## 7. Collections and pagination

### 7.1 The envelope

The index body is Laravel's `JsonResource::collection($paginator)` for a
length-aware paginator, keys in this order:

```json
{
  "data": [ { "id": 2, ... }, { "id": 1, ... } ],
  "links": {
    "first": "http://localhost/api/projects?page=1",
    "last": "http://localhost/api/projects?page=2",
    "prev": null,
    "next": "http://localhost/api/projects?page=2"
  },
  "meta": {
    "current_page": 1,
    "from": 1,
    "last_page": 2,
    "links": [
      { "url": null, "label": "&laquo; Previous", "page": null, "active": false },
      { "url": "http://localhost/api/projects?page=1", "label": "1", "page": 1, "active": true },
      { "url": "http://localhost/api/projects?page=2", "label": "2", "page": 2, "active": false },
      { "url": "http://localhost/api/projects?page=2", "label": "Next &raquo;", "page": 2, "active": false }
    ],
    "path": "http://localhost/api/projects",
    "per_page": 2,
    "to": 2,
    "total": 3
  }
}
```

- `data`: the page's resources (section 5), each unwrapped.
- `path`: the absolute request URL without its query string and without a
  trailing slash (`$request->url()`): scheme, host, port if not default, path.
- Every page URL is `{path}?page={n}`. Other query parameters are not carried
  into the links.
- `links.first` is page 1, `links.last` is page `last_page`, `links.prev` is
  page `current_page - 1` when `current_page > 1` else `null`, `links.next` is
  page `current_page + 1` when `current_page < last_page` else `null`.
- `meta.current_page`: the requested page (section 7.3), even when it is
  past the last page.
- `meta.last_page`: `max(ceil(total / per_page), 1)`, so an empty table has
  one page.
- `meta.from` and `meta.to`: the 1-based positions of the first and last item
  on this page, both `null` when the page is empty.
- `meta.per_page`: the page size (section 10), an integer.
- `meta.total`: the number of rows the index query matches, an integer.

### 7.2 `meta.links`

An array of `{url, label, page, active}` objects, in order:

1. Previous: `url` is `links.prev`, `label` is the literal string
   `&laquo; Previous` (HTML entity, not decoded), `page` is
   `current_page - 1` or `null`, `active` is `false`.
2. The page window (below). A page entry is `{url, label: "{n}", page: n,
   active: n === current_page}`; a gap is `{url: null, label: "...", active:
   false}` with no `page` key.
3. Next: `url` is `links.next`, `label` is `Next &raquo;`, `page` is
   `current_page + 1` when there is a next page or `null`, `active` is
   `false`.

The window is Laravel's `UrlWindow` with `onEachSide = 3`, so `window = 7`,
for `L = last_page` and `c = current_page`:

- `L < 14`: every page, `1 .. L`;
- else `c <= 7`: `1 .. 10`, gap, `L-1, L`;
- else `c > L - 7`: `1, 2`, gap, `L-9 .. L`;
- else: `1, 2`, gap, `c-3 .. c+3`, gap, `L-1, L`.

Older Laravel releases sent link entries without the `page` key; it is part
of the contract because the version checked (13.35.0) sends it.

### 7.3 `?page=`

`page` is honoured when it is a decimal integer `>= 1` (PHP
`FILTER_VALIDATE_INT`, so `"2"` and `"+2"` pass, `"2.0"`, `"abc"`, `"0"` and
`"-1"` do not). Anything else, or no `page`, means page 1. A page past the
last answers 200 with `data: []`, `from` and `to` `null`, and `current_page`
as requested.

### 7.4 Unpaginated collections

A resource whose controller declares `paginate: false` answers index with the
whole collection, wrapped and nothing else:

```json
{ "data": [ { "id": 2, ... }, { "id": 1, ... } ] }
```

- No `links`, no `meta`, whatever the row count; there is no ceiling.
- `page` is ignored: `?page=2` answers the whole collection too.
- The rows are those of section 10 (tenancy, soft deletes, ownership, the
  search of section 10.1), in the `defaultSort` order, each with its
  eager-loaded relations, exactly as a page's `data` would carry them.
- An empty collection is `{"data": []}`.

## 8. Validation

### 8.1 Rules per field

Validation applies to store, update (`PUT` and `PATCH`) only. Each writable
field (every declared field except the server-managed ones, section 9) gets
a lead rule, then the derived rules in this order:

| Order | Rule | When |
| --- | --- | --- |
| lead | see section 8.2 | always |
| 1 | `nullable` | `nullable: true` (merged into the lead) |
| 2 | type rule | `string` for the string types and `binary`; `integer` for integer types and `foreignId`; `numeric` for `decimal`, `float`, `double`; `boolean`; `date` for `date`, `dateTime`, `timestamp`; `date_format:H:i:s` for `time`; `array` for `json`; `uuid` for `uuid` |
| 3 | format rule | `format`: `email`, `url`, `uuid`, `ip` (`ipAddress`), slug `regex:/^[a-z0-9]+(?:-[a-z0-9]+)*$/` |
| 4 | `size:N`, `max:N`, `min:N` | string types, in that order, from `length`, `max`, `min` |
| 4 | `min:N`, `max:N` | numeric types, in that order |
| 5 | `in:a,b,c` | `values` |
| 6 | `exists:{table},{column}` | `foreignId` with `references`, unless tenant-scoped (section 9.1) |
| 7 | `validation.backend` extras | verbatim, in order |
| 8 | tenant-scoped existence | section 9.1 |
| 9 | `unique` ignoring the current row | `unique: true`, or a `unique:{own table}[,{own column}]` extra |
| 10 | `prohibits:{others}`, then on create `required_without_all:{others}` | a column of an `exclusive` group; the second only in a `required` group (section 8.7) |

A rule named in `validation.skip.backend` is removed, and a duplicate rule is
kept once.

What each rule accepts:

- `string`: a JSON string.
- `integer`: a JSON integer, or a string of decimal digits with an optional
  sign (`"5"`).
- `numeric`: a JSON number, or a numeric string (`"12.5"`, `"1e3"`).
- `boolean`: exactly `true`, `false`, `0`, `1`, `"0"`, `"1"`. Not `"true"` or
  `"false"`.
- `date`: a string PHP's `strtotime` parses whose year, month and day form a
  real date: `"2026-03-01"` and `"2026-03-01T10:00:00Z"` pass, `"2026-02-30"`
  fails. A new backend must accept at least `YYYY-MM-DD` and RFC 3339
  instants, and reject impossible dates.
- `date_format:H:i:s`: exactly two-digit `HH:MM:SS` (`"9:15:00"` and
  `"09:15"` fail).
- `array`: a JSON object or array.
- `uuid`: `8-4-4-4-12` hexadecimal digits, either case, any version.
- `size`, `max`, `min` on strings count characters (UTF-8 code points); on
  numbers compare the value.
- `in`: the value's string form equals one of the listed values.
- `exists`: a row with that column value exists in the table, read directly
  (soft-deleted rows and other tenants' rows count).
- `unique`: no other row has this value in the column, read directly
  (soft-deleted rows and other tenants' rows count), ignoring the row being
  updated.

### 8.2 Create versus update

| Field | Lead on create (`POST`) | Lead on update (`PUT`, `PATCH`) |
| --- | --- | --- |
| `required: true` | `required`: must be present and not `null` | `sometimes`: when present, validated by the rest |
| not required, `nullable: true` | `nullable` | `nullable` |
| not required, not nullable | `nullable` | `sometimes` |

Semantics a backend must match:

- An absent key is never validated unless its lead is `required`.
- `nullable` lets `null` through and skips the field's other rules.
- On update, a present `null` for a field that is not nullable is validated
  by the type rule and fails it (`{"name": null}` gives "The name field must
  be a string.").
- After a failed `required`, the field's other rules do not run. After any
  other failed rule, the remaining rules still run, so a field can collect
  several messages.
- Update is partial: only the keys sent change. A request that changes
  nothing does not touch `updated_at`.

### 8.3 Defaults

A field omitted on create takes its database default (`default` in the UDO),
or `null`. The store response re-reads the row, so defaults appear in it.

### 8.4 Messages

Each message is Laravel's English line with `:attribute` replaced by the
field name with `_` turned into spaces (`starts_on` reads `starts on`):

| Rule | Message |
| --- | --- |
| `required` | `The {attribute} field is required.` |
| `string` | `The {attribute} field must be a string.` |
| `integer` | `The {attribute} field must be an integer.` |
| `numeric` | `The {attribute} field must be a number.` |
| `boolean` | `The {attribute} field must be true or false.` |
| `date` | `The {attribute} field must be a valid date.` |
| `date_format` | `The {attribute} field must match the format H:i:s.` |
| `array` | `The {attribute} field must be an array.` |
| `uuid` | `The {attribute} field must be a valid UUID.` |
| `email` | `The {attribute} field must be a valid email address.` |
| `url` | `The {attribute} field must be a valid URL.` |
| `ip` | `The {attribute} field must be a valid IP address.` |
| `regex` | `The {attribute} field format is invalid.` |
| `size` (string) | `The {attribute} field must be {n} characters.` |
| `max` (string) | `The {attribute} field must not be greater than {n} characters.` |
| `min` (string) | `The {attribute} field must be at least {n} characters.` |
| `max` (numeric) | `The {attribute} field must not be greater than {n}.` |
| `min` (numeric) | `The {attribute} field must be at least {n}.` |
| `in` | `The selected {attribute} is invalid.` |
| `exists`, tenant-scoped existence | `The selected {attribute} is invalid.` |
| `unique` | `The {attribute} has already been taken.` |
| `prohibits` | `The {attribute} field prohibits {others} from being present.` |
| `required_without_all` | `The {attribute} field is required when none of {others} are present.` |

`{others}` is the group's other columns, each named as `{attribute}` is,
joined with ` / ` (`starts on / ends on`), in declared order.

`size`, `min` and `max` use the numeric wording when the field has a
numeric type rule, else the string wording. Messages for
`validation.backend` extras are Laravel's lines for those rules.

### 8.5 The 422 body

```json
{
  "message": "The name field is required. (and 3 more errors)",
  "errors": {
    "name": ["The name field is required."],
    "code": ["The code field is required."],
    "budget": ["The budget field is required."],
    "starts_on": ["The starts on field is required."]
  }
}
```

- `errors` maps each failing field to its messages, fields in rule order
  (UDO declaration order, server-managed fields absent), messages in rule
  order.
- `message` is the first message of the first failing field. When there are
  N further messages in total (counting every message of every field, not
  fields), it is followed by a space and `(and N more error)` for N = 1 or
  `(and N more errors)` for N > 1.

### 8.6 Issued references

When the routeKey field has `format: "reference"`, store issues its value and
the client never sends it (a sent value is dropped, section 3.3):

- `{scope}-{year}-{number}`, lowercase. `scope` is the tenant's code for a
  tenant-scoped resource (the project config's `tenant.codeColumn`, default
  `code`, of the tenant's row, lowercased) or the UDO's `reference.prefix`
  otherwise. `year` is the four-digit UTC year of issue, stamped once (the Go
  and Rust frameworks have no application timezone, so every backend uses
  UTC: a reference issued in the first hours of 1 January east of Greenwich
  carries the old year). `number` is zero-padded to four digits and grows
  past 9999 (`scc-2026-0042`, `scc-2026-10000`).
- `number` is one more than the highest number among the scope's references,
  soft-deleted rows included, and never resets with the year. Other tenants'
  numbers do not count.
- Issuing takes a lock inside the insert's transaction: a row lock on the
  tenant's row for a tenant-scoped resource, a table lock otherwise. Parallel
  stores in one scope therefore issue unique, consecutive numbers. A
  deadlock or lock timeout retries the transaction, from the input as it
  was, so a retry inserts and issues afresh.
- On PostgreSQL the tenant row lock is `FOR NO KEY UPDATE`, which does not
  conflict with the key-share lock a foreign-key insert into another child
  table of the tenant takes, so issuing neither blocks nor deadlocks with
  those inserts. MySQL and MariaDB have no such lock and use `FOR UPDATE`:
  a foreign-key insert under the same tenant waits until the issuing
  transaction commits.
- The highest number must be read from the latest committed rows. On MySQL
  and MariaDB it is a locking read (`FOR UPDATE`), which does so in any
  isolation level, nested in a caller's transaction or not. One exception:
  MariaDB 11.6 and later (`innodb_snapshot_isolation`, on by default) refuse
  a locking read of a row newer than a REPEATABLE READ snapshot the caller's
  transaction has already taken, with error 1020. That is a concurrency
  error, so a caller's transaction given attempts (Laravel's
  `DB::transaction($callback, 3)`) retries from a fresh snapshot; with none
  the store fails. Either way no reference is issued twice. On PostgreSQL a
  store that opens the outermost transaction runs it at READ COMMITTED, so
  the read follows the lock. A store nested in a caller's REPEATABLE READ or
  SERIALIZABLE transaction on PostgreSQL keeps that snapshot: when another
  store issued concurrently, its insert fails on the unique index (a 500,
  never a duplicate reference). Nest stores of issued resources in READ
  COMMITTED transactions only.
- Tenant codes must be unique across tenants and never change or be reused:
  references are unique across tenants on one unique index, so two tenants
  sharing a code would collide on it, and a changed code would leave the
  tenant's earlier references under the old one.
- The store response carries the issued value; it never changes afterwards.
- A tenant without a usable code (empty, or not letters and digits once
  lowercased) cannot be issued a reference: store fails with a 500.
- People read a reference uppercased (`SCC-2026-0042`); the wire and the URL
  carry the lowercase form.

### 8.7 Exclusive column groups

A UDO's `exclusive` groups name nullable columns of which at most one holds a
value, or exactly one when the group is `required`. Every column of a group
is one the client writes: validation refuses the `ownedBy` column, an issued
reference, a `binary` column and a `hashed` or encrypted one, and generation
refuses the tenant key. Store and update check a group with Laravel's
`prohibits` and `required_without_all` rules and their messages:

- A column is filled when it holds a value that is not `null`, not a blank
  string and not an empty array or object (`{}` and `[]` are empty).
- On store, the group is the request body. Every filled column of a group
  that has another filled column fails with `prohibits`, so a body that
  fills two columns gets a message on each; and in a `required` group every
  column fails with `required_without_all` when none is filled, sent as
  `null` or left out alike.
- On update, the group is the row as it would be stored: each column the
  request sends counts with the value it sends, and each column it leaves
  out with the value the row holds. Only the columns the request sends are
  checked, as only they change, so a request that sends none of a group
  passes whatever the row holds. A sent column that is filled fails with
  `prohibits` when another column of the group would hold a value (sent, or
  stored and not sent); in a `required` group a sent column that is not
  filled fails with `required_without_all` when no other column would hold
  one. A row of another user (`ownedBy`, section 9.2) is not read: it is
  judged as holding no values. Its answer is still 404 on Go, which looks
  the row up by owner before validating, but PHP and Rust validate the body
  before their ownership check, so a body that fails validation answers 422
  there, not 404. This ordering predates the stored-row check (`{"title": 5}`
  behaves the same) and is a known gap against section 9.2.
- The rules come after the column's other rules (section 8.1, row 10), so
  their messages come last for the column.

So on a berth whose `pontoon` is `P1`:

| Update body | Answer |
| --- | --- |
| `{"buoy": "B9"}` | 422, `buoy`: `The buoy field prohibits pontoon from being present.` |
| `{"pontoon": null}` (a required group) | 422, `pontoon`: `The pontoon field is required when none of buoy are present.` |
| `{"pontoon": "P7"}` | 200 |
| `{"pontoon": null, "buoy": "B9"}` | 200: the value moves |
| `{"pontoon": "P1", "buoy": "B9"}` | 422, a `prohibits` message on each |
| `{"length_m": 125}` | 200: the group is not touched |

The database has no `CHECK` constraint, so a row written around the API can
still break a group. Nor is the update check atomic: each backend reads the
row, validates against it and then writes, with no row lock or transaction,
so two concurrent updates of one row can each pass against the same stored
values and together break a group. On a berth at `(P1, null)`,
`{"pontoon": null, "buoy": "B9"}` and `{"pontoon": "P2"}` sent at once can
leave it at `(P2, B9)`; `{"pontoon": null, "buoy": "B9"}` and `{"buoy":
null}` can leave a required group empty. This is the same race as Laravel's
`unique` rule, without the index that backs `unique`. An app that needs the
guarantee under concurrent writes adds a `CHECK` constraint in its own
migration (PostgreSQL `num_nonnulls(a, b) <= 1`; MariaDB and MySQL 8.0.16+
`CHECK ((a is not null) + (b is not null) <= 1)`).

The TS module's `createSchema` runs the store check (`exclusiveGroups`), with
the same messages on the same paths. Its `updateSchema` can only see the
body: it refuses two filled columns, and cannot know what the row holds, so
the server is authoritative on update (a body that fills one column while
the row holds another passes the schema and answers 422).

## 9. Tenancy and ownership

### 9.1 Tenant-scoped resources

A resource is tenant-scoped when its tenant key resolves (SPEC section 5.2).
Then:

- the tenant key is server-managed: it has no rule, any value a client sends
  is dropped, and store sets it from the current tenant (the project's tenant
  trait does this in Laravel);
- it is still read back in the resource body;
- rows of another tenant do not exist for this API: absent from the index
  and its `total`, 404 on show, update and destroy;
- they are not loaded through a relation either: an eager load (section 5.3)
  and a relation write's answer (section 5.4) carry only the current
  tenant's related rows, from any resource, one outside tenancy too, as the
  related model's tenant scope reads them in Laravel;
- when parent validation is on (the default; `tenant.parentValidation`), each
  `foreignId` with `references` is checked through the parent model's own
  scopes instead of `exists:`, so a parent row that exists in another tenant
  fails with `The selected {attribute} is invalid.` (422). With it off, the
  plain `exists:` rule applies.

The tenancy mechanism itself (how the current tenant is known, the global
scope) belongs to the project; a new backend must expose the same hook.

### 9.2 `ownedBy`

With `controller.ownedBy: "{column}"`:

- the column is server-managed: no rule, dropped from input, read back;
- index returns only rows whose column equals the authenticated user's id;
- show, update and destroy answer 404, never 403, for a row the user does not
  own, so a foreign id is indistinguishable from a missing one;
- store sets the column to the authenticated user's id.

The API is meant to sit behind authentication (`routes.middleware`). Without
an authenticated user Laravel compares against `null`; that case is not part
of the contract.

### 9.3 Soft deletes

With `softDeletes: true`, destroy sets `deleted_at` instead of deleting, and
a soft-deleted row behaves as missing everywhere (absent from index, 404 on
show, update, destroy). `unique` and `exists` still see it (section 8.1).

## 10. Index query

The index is: the resource's rows, filtered by tenancy (9.1), soft deletes
(9.3), ownership (9.2), the named scopes (10.2) and the search term (10.1),
sorted, paginated (or not, section 7.4), with relations loaded.

- `defaultSort`: one `ORDER BY` on that column, ascending, or descending with
  a leading `-`. Ties, and the order when no `defaultSort` is declared, are
  whatever the database returns and are not part of the contract.
- `pageSize`: the page size, default 25.
- `paginate: false`: no pages (section 7.4).
- `eagerLoad`: relations loaded on index and show (section 5.3).
- `search`: the columns `?q=` searches (section 10.1).
- `scopes`: named scopes applied to every index query (section 10.2).

### 10.1 Search, `?q=`

A resource whose controller declares `search` (a list of text columns) reads
`q` on index:

1. The term is `q` as PHP reads the query string and Laravel's input
   normalisation (section 3.2) leaves it:
   - Each key and value is decoded as PHP's `urldecode` does: a `+` is a
     space, `%` and two hex digits are that byte, and any other `%` stands
     for itself, so `?q=50%` searches for `50%`. Leading spaces of a key are
     dropped.
   - When `q` appears more than once the last one counts. A `q[...]` key
     makes `q` an array, which is no term, so `?q=a&q[]=b` searches nothing
     and `?q[]=b&q=a` searches for `a`.
   - A term that is not valid UTF-8 (`?q=%FF`) is no term.
   - A term with a NUL (U+0000) inside it once trimmed (`?q=a%00b`) is no
     term: PostgreSQL refuses a NUL in text, so every backend treats it so
     on every database rather than answer 500.
   - The term is trimmed as Laravel's `Str::trim` trims: whitespace and the
     invisible characters Laravel lists (U+0000, U+0009 to U+000D, U+0020,
     U+0085, U+00A0, U+00AD, U+034F, U+061C, U+115F, U+1160, U+1680, U+17B4,
     U+17B5, U+180E, U+2000 to U+200F, U+2028, U+2029, U+202F, U+205F, U+2060
     to U+2065, U+206A to U+206F, U+2800, U+3000, U+3164, U+FEFF, U+FFA0,
     U+1D159, U+1D173 to U+1D17A, U+E0020). So `?q=`, `?q=%20%20` and a lone
     zero width space (`?q=%E2%80%8B`) are no term at all.
2. With no term, the index is exactly what it is without search.
3. With a term, a row matches when any search column contains the term as a
   substring. Case is ignored by lower-casing both sides in the database
   (`lower(column) like lower(pattern)`); accents are significant on every
   database (`cafe` does not find `Café`, `café` does). The term's `\`, `%`
   and `_` match only themselves. A `null` column matches nothing.
4. The search is ANDed with the other filters: other tenants' rows,
   soft-deleted rows and rows another user owns never match, and `meta.total`
   counts the matching rows only. Sorting and paging are unchanged.
5. On a paginated index every page link carries the term before the page:
   `{path}?q={term}&page={n}`, the term encoded as PHP's `rawurlencode` does
   (RFC 3986: every byte but `A-Z a-z 0-9 - _ . ~` as `%XX`, uppercase hex,
   so a space is `%20` and `%` is `%25`). `meta.path` stays bare. With no term
   the links are those of section 7.

Backends get identical results on PostgreSQL and MariaDB by comparing with
the binary collation on MySQL and MariaDB (`... like lower(?) collate
utf8mb4_bin`), whose default case-insensitive collations would also fold
accents. The ASCII letters fold alike everywhere; how a database lower-cases
other letters (`É` to `é`) follows its own Unicode tables and, on PostgreSQL,
the database's locale, so terms and data outside ASCII should be compared in
the case they are stored in. Search columns are text types only (validation
refuses others, and also refuses a column that is `hidden`, not in the
resource, `hashed` or encrypted, whose value a reader could otherwise recover
one character at a time from which terms match), and a term is matched as
given: there is no splitting into words, no ranking and no full-text index.
Each search column is quoted as an identifier for the database, so a column
named `key`, `group` or `user` is searched like any other.

SQLite is outside the supported pair, but a Laravel app's own feature tests
run on it by default, so every backend searches there too: SQLite's `like`
has no escape character unless told, and every backend adds `escape '\'`
on SQLite only. SQLite's `lower` and `like` fold ASCII letters only.

### 10.2 Named scopes

A resource whose controller declares `scopes` (camelCase names, each once)
applies every one of them to the index query, after tenancy, soft deletes and
ownership and before the search, and to nothing else: show, update and
destroy still find a row a scope leaves out of the list (`scopes: a named
scope keeps a row out of the index, not out of show`).

A scope's conditions are grouped in parentheses and ANDed with the rest of
the query, so a scope written with an OR (`where(...)->orWhere(...)`) narrows
the list and can never widen the tenant, soft-delete and ownership filters
(`scopes: a scope written with an OR keeps other tenants' and soft-deleted
rows out`). Laravel's local scopes are grouped this way; the Go index applies
each scope through the builder's `Scope`, which brackets what it adds; the
Rust builder has no top-level OR.

A scope's body is application logic, which the UDO does not hold. The
developer writes it once per backend, and the generated index calls it:

| Backend | The scope `published` is | Where |
| --- | --- | --- |
| `laravel` | the local scope `scopePublished(Builder $query): void` (or a `#[Scope]` method `published`) | the model extension, `app/Models/{Model}.php` |
| `laravel-go` | the method `PublishedScope(r *web.Request, query *model.Builder[{Model}]) (*model.Builder[{Model}], error)` on `{Model}` | the model extension, `models/{model}.go` |
| `laravel-rust` | the function `published_scope(request: &Request, query: Builder<Self>) -> Builder<Self>` in an `impl {Model}` block | the model extension, `src/models/{model}.rs` |

Any name is accepted, including one Laravel's builder also has as a method
(`latest`, `oldest`, `with`, ...): the `laravel` index applies each scope
through `$query->scopes([...])`, which reaches the model's scope, never the
builder's method. Elsewhere in a Laravel app, though, `Post::latest()` still
calls the builder's own `latest`, so such a name is best avoided for clarity.

A new model extension is scaffolded with a stub per scope that keeps every
row. A scope with no body as the index calls it (an extension written before
the scope was named, a stub removed, a misspelt name, a Go method of another
signature, or a PHP scope that needs arguments) also keeps every row, and is
never a 500: the PHP index skips it, the Go index calls the method only when
the model has it with that signature, and the Rust index falls back to a
pass-through that a function of the same name in an `impl {Model}` block
replaces. Each backend logs a warning, once per process, naming the scope and
what to write (`Log::warning`, `slog.Warn`, `tracing::warn!`), and `udo check`
lists every scope the model extension does not implement. So naming a scope
never breaks a running app, and does not fail silently either; the list
narrows once the body is written. What a scope keeps is the developer's, so
the contract is only that the index lists the rows the written scopes keep.

## 11. Not part of the contract

Clients must not rely on, and backends need not reproduce:

- the `message` text of 401, 404 and 405 responses;
- byte-level JSON formatting (whitespace, `\/` escaping, `8.0` versus `8`);
- the order of keys inside an eager-loaded related object;
- the keys of a relation nested inside a related object;
- row order beyond the single `defaultSort` column;
- inputs outside the documented forms: lenient date strings such as
  `03/01/2026`, numeric strings in exponent form, form-encoded bodies;
- an instant sent with a non-zero offset. Laravel keeps the wall-clock time
  and drops the offset (`2026-03-01T10:00:00+02:00` is stored and read back
  as `10:00Z`). Clients send UTC (`Z`); a new backend should convert to UTC;
- a create that omits a non-required, non-nullable field with no default:
  validation passes and the database rejects the row, which Laravel answers
  with 500;
- behaviour without an authenticated user on an `ownedBy` resource.

## 12. Fixtures

`tests/fixtures/wire/` is the machine-readable form of this document for one
resource:

- `Project.udo.json`: a resource that exercises every encoding above (bare
  day, instant, decimal, float, unsigned integer, boolean, time, uuid, json,
  enum, hidden field, append, tenant key, `ownedBy`, a nullable eager-loaded
  `belongsTo`, a unique column, soft deletes, page size 2, a descending
  default sort).
- `scenario.json`: the preconditions and seed. Project config
  `tenant.key = organisation_id`, authenticated user 7, current tenant 3,
  frozen clock `2026-05-02T10:00:00Z`, base URL `http://localhost`, the
  `display_name` append rule, the `projects` rows (database-neutral stored
  values) and a `clients` row that belongs to another tenant.
- `exchanges.json`: an array of `{name, request: {method, path, body?},
  response: {status, body? | bodyShape: "message"}}`. Every exchange runs
  against a freshly seeded database. `body` must equal the response body
  as JSON values, keys in the same order; `bodyShape: "message"` means any
  JSON object with a string `message`.

- `route-key/Matter.udo.json` and `route-key/Invoice.udo.json`: the route-key
  resources (sections 2.3 and 8.6), a tenant-scoped, soft-deleting resource
  with an issued `reference`, and one issued with the fixed prefix `inv`.
  `scenario.json` seeds their rows (`matters`, `invoices`) and the
  `organisations` with their codes (`SCC` for tenant 3, `abc` for tenant 4);
  the exchanges named `route key: ...` and `issued prefix: ...` cover them.
  They sit in a subdirectory so the Laravel golden output, which sweeps
  `tests/fixtures/wire/*.udo.json`, does not include them.
- `reads/Supplier.udo.json` and `reads/Berth.udo.json`: the read knobs
  (sections 7.4 and 10.1), a tenant-scoped, soft-deleting resource searched
  over two columns with a page size of 2, and an unpaginated one searched
  over `name` and a column named `group`, an SQL reserved word, whose
  `pontoon` and `buoy` form a required exclusive group (section 8.7).
  `scenario.json` seeds `suppliers` (including a soft-deleted row and another
  tenant's, both matching the search term) and `berths`; the exchanges named
  `search: ...`, `unpaginated: ...` and `exclusive: ...` cover them. The PHP
  live suite answers the reads through the generated controller bases
  themselves, and checks the writes' 422 bodies through the generated
  BerthRequest's rules and Laravel's validator, on PostgreSQL and MariaDB.

- `pivot/`: the relation writes (section 5.4). `Board` (tenant-scoped,
  issued references) writes its `labels` (pivot columns, timestamps, a
  tenant-scoped related model) through its bodies and endpoints, its
  `authors` (bare ids) through its bodies, and its `notes` (bare ids) through
  both; `Author` follows other authors through `author_follows`, whose keys
  are `follower_id` and `followed_id`, and writes its `notes` outside
  tenancy through its endpoints. `Note` is private to its user
  (`controller.ownedBy`, user 7 signed in) and soft-deleted; the seed links
  user 8's note to the shared board, which user 7 must never see or remove.
  `Note` also writes its `shelves` through its endpoints, outside tenancy,
  to the tenant-scoped `Shelf`, which declares the same pivot (`note_shelf`)
  without `sync` and eager-loads it.
  `scenario.json`'s `checks` add a constraint the rules cannot see (author 4
  on no board), for a relation write that fails after its row is written.
  Its `scenario.json` seeds every table in order (`tables`), and its
  `exchanges.json` has the shape above plus `then`, a request or a list of
  requests sent without reseeding to read back what a write did, `as`, the
  user a request is sent as (another user's id, or `null` for a guest; every
  request names its user in `X-Udo-User`), and `relationOrder: "any"`, which
  compares a loaded relation's rows as a set. Keys inside a
  related object compare in any order (section 11). The PHP, Go and Rust
  live suites all replay it over HTTP (`tests/support/pivot-replay.ts`).

`tests/support/wire-reference.ts` is a reference encoder for the read side
(`encodeResource`, `encodePage`, `encodeValidationError`, `encodeValue`), and
`tests/wire.test.ts` proves the fixtures agree with it and with the Laravel
transformer's key order. A backend test can use the encoder to build the
expected body for any UDO and row.

## 13. Backend checklist

A backend adapter passes when its generated API, run against the
`tests/fixtures/wire` scenario (and, where a point needs another UDO, against
a corpus UDO that has the construct), satisfies every item. Each item names
the fixture exchange that tests it, where there is one.

**Routes**

- [ ] WIRE-01 `GET /api/projects` and `GET /api/projects/{id}` are routed;
  the collection path is `/api/` plus the table name with `_` turned into `-`.
- [ ] WIRE-02 Under `writes: "open"`, `POST` collection, `PUT` and `PATCH`
  member and `DELETE` member are routed, and `PUT` behaves exactly as `PATCH`.
- [ ] WIRE-03 Under `writes: "readonly"` and `"custom"`, only index and show
  are generated; `POST`, `PATCH`, `PUT` and `DELETE` answer 405 with a JSON
  `message`.
- [ ] WIRE-04 `controller: "custom"` generates no routes.

**Reads**

- [ ] WIRE-05 Show answers 200 `{"data": {...}}` (exchange `show`).
- [ ] WIRE-06 Resource keys are `id`, non-hidden fields in UDO order, appends,
  `created_at`, `updated_at`, then loaded relations, in that order; hidden
  fields and `deleted_at` never appear (`show`).
- [ ] WIRE-07 `timestamps: false` omits `created_at` and `updated_at`.
- [ ] WIRE-08 Every type encodes as section 6.1: `date` `"2026-03-01"`,
  instants `"2026-03-01T09:30:00.000000Z"`, decimal `"1200.50"` and
  `"100.00"` from `99.999`, float `7.5`, integer `3`, boolean `true`, time
  `"09:15:00"`, uuid as stored, enum as stored, null as `null` (`show`,
  `index page 1`, `index page 2`).
- [ ] WIRE-09 A json column round-trips with `{}` turned into `[]` at any
  depth (`show`: `settings.limits`; `index page 2`: `settings`).
- [ ] WIRE-10 Eager-loaded relations appear on index and show only; a to-one
  relation with no row is `null` (`show`: `"client": null`); store and update
  bodies carry no relation keys (`store`, `update (PATCH) ...`).
- [ ] WIRE-11 Index answers the section 7.1 envelope, keys in order, with
  absolute URLs built from the request URL (`index page 1`).
- [ ] WIRE-12 `meta.links` matches section 7.2, including the `&laquo;
  Previous` and `Next &raquo;` labels and the `page` keys (`index page 1`,
  `index page 2`); a 20-page result shows the window `1 .. 10, ..., 19, 20`
  on page 1 and `1, 2, ..., 7 .. 13, ..., 19, 20` on page 10.
- [ ] WIRE-13 `?page=` beyond the last page answers 200 with `data: []` and
  `from`/`to` `null` (`index past the last page`); an invalid `page` reads
  page 1 (`index with an invalid page reads page 1`); an empty table answers
  `last_page: 1`, `total: 0`.
- [ ] WIRE-14 The index sorts by `defaultSort` (descending with `-`), pages
  by `pageSize` (default 25), and ignores every other query parameter
  (`index page 1`).
- [ ] WIRE-37 Under `paginate: false` the index answers the whole collection
  as `{"data": [...]}`, sorted, with no `links` or `meta`, and ignores `page`
  (`unpaginated: index answers the whole collection with no links or meta`);
  `?q=` narrows it like any index (`unpaginated: search narrows the whole
  collection`).
- [ ] WIRE-38 `?q=` finds the term in any search column, ignoring ASCII case,
  within the tenant and soft-delete scopes, with `total` counting the matches
  (`search: ?q= matches any search column, ignoring case`), and carries the
  term into every page link before `page` (`search: the term is kept in every
  page link`).
- [ ] WIRE-39 A search term is trimmed (invisible characters too), `+` is a
  space, a `%` that starts no escape stands for itself, `\`, `%` and `_`
  match only themselves and are `%5C`, `%25` and `_` in the links, accents
  are significant on PostgreSQL and MariaDB alike, and a blank term, a term
  that is not UTF-8 and a `q` array search nothing (`search: % and _ in the
  term match only themselves`, `search: a backslash in the term matches only
  itself`, `search: a plus is a space and the term is trimmed`, `search:
  invisible characters around the term are trimmed`, `search: a percent sign
  that starts no escape stands for itself`, `search: accents are
  significant`, `search: a term with an accent matches it`, `search: a blank
  term lists everything`, `search: a term that is not UTF-8 lists
  everything`, `search: a q array after the term lists everything`). The
  seeded rows include ones only an unescaped pattern would match (`Dock 10
  Ltd`, `Pier 0x`, `Glass Works`), so an implementation that does not escape
  fails these exchanges.
- [ ] WIRE-40 Search columns are quoted as identifiers: a column named
  `group` searches like any other on PostgreSQL and MariaDB (`search: a
  column named after a reserved word is quoted`).
- [ ] WIRE-41 An exclusive group refuses a store or update that fills two of
  its columns, with `prohibits` on each, and a store that fills none of a
  required group, with `required_without_all` on each; one column passes, an
  update may leave the group out, and an update moves the value by sending
  the old column as `null` (the exchanges named `exclusive: ...`).
- [ ] WIRE-42 Each named scope narrows the index and only the index, once
  its body is written (`unpaginated: index answers the whole collection with
  no links or meta` lists the charted berths only; `scopes: a named scope
  keeps a row out of the index, not out of show`).

**Writes**

- [ ] WIRE-15 Store answers 201 with the row re-read from the database,
  defaults filled in, wrapped in `data` (`store`).
- [ ] WIRE-16 Strings are trimmed and empty strings become `null` before
  validation (`store`: `"  New wharf  "`).
- [ ] WIRE-17 Unknown keys and server-managed keys are dropped without error
  (`store`: `unknown_key`, `organisation_id`, `owner_id`); hidden fields are
  written but not read back (`store`: `secret_token`).
- [ ] WIRE-18 Update is partial and answers 200 with the re-read row
  (`update (PATCH) ...`); re-sending a row's own unique value passes and an
  unchanged row keeps its `updated_at` (`update keeps its own unique value`).
- [ ] WIRE-19 Destroy answers 200 `{"message": "{R} deleted."}`
  (`destroy`); with `softDeletes` the row then reads as missing.

**Validation**

- [ ] WIRE-20 Required fields are required on create and `sometimes` on
  update; a present `null` for a non-nullable field fails its type rule
  (`store with nothing`, `update with null for a required field`).
- [ ] WIRE-21 Every derived rule of section 8.1 accepts and rejects what
  Laravel does, with the section 8.4 message (`store with bad values`).
- [ ] WIRE-22 The 422 body is `{message, errors}`, fields and messages in
  rule order, with the `(and N more error[s])` summary (`store with nothing`,
  `store with bad values`).
- [ ] WIRE-23 `unique` ignores the row being updated and sees soft-deleted
  and other tenants' rows; `exists` reads the table directly.

**Scoping**

- [ ] WIRE-24 Missing, soft-deleted, other-tenant and not-owned rows all
  answer 404 with a JSON `message` on show, update and destroy (`show a
  missing row`, `show a soft-deleted row`, `show a row in another tenant`,
  `show a row another user owns`, `update another user's row`, `destroy
  another user's row`), and are absent from the index and its `total`
  (`index page 1`).
- [ ] WIRE-25 Store sets the tenant key from the current tenant and the
  `ownedBy` column from the authenticated user, whatever the body says
  (`store`).
- [ ] WIRE-26 With parent validation on, a parent key that exists only in
  another tenant fails with `The selected {attribute} is invalid.`
  (`store with bad values`: `client_id`).

**Route keys**

- [ ] WIRE-28 A `routeKey` resource is shown, updated and destroyed by its key
  (`route key: show by reference`, `route key: destroy by reference`), and
  index rows carry the key (`route key: index lists rows with their
  reference`).
- [ ] WIRE-29 A numeric id, another tenant's key and a soft-deleted row's key
  answer 404 (`route key: a numeric id answers 404`, `route key: update by
  numeric id answers 404`, `route key: another tenant's reference answers
  404`, `route key: a soft-deleted reference answers 404`, `issued prefix: a
  numeric id answers 404`).
- [ ] WIRE-30 Store issues `{tenant code}-{year}-{NNNN}` as max+1 over the
  tenant's rows, soft-deleted ones included, ignoring a sent value (`route
  key: store issues the next reference`), and `{prefix}-{year}-{NNNN}` over
  the table (`issued prefix: store numbers across the table`); an update
  drops a sent key (`route key: update ignores a sent reference`).
- [ ] WIRE-31 Parallel stores in one scope issue unique, consecutive numbers
  (the live suites' concurrent-issue checks, on PostgreSQL and MariaDB).

**Model types** (docs/specs/model-types.md; the `tests/fixtures/model-types`
corpus, checked by each live suite's model-types contract step)

- [ ] WIRE-32 Resource fields are present, after the appends and before
  `created_at`, in declaration order, and encoded by type at any depth: days
  bare, instants as section 6.3, enums as their values, objects with exactly
  their declared keys (`Project.can_edit`, `next_review_on`, `watchers`).
- [ ] WIRE-33 `inResource: false` keys are absent from resource bodies and
  present in related objects (`Project.internal_note`).
- [ ] WIRE-34 A related object carries its appends and, under `softDeletes`,
  `deleted_at`, and never a resource field (`Company.projects[]`,
  `Project.owner`).
- [ ] WIRE-35 A relation named by `belongsTo` loads and is sent under that
  name (`Project.reviewer`, from `reviewed_by`).
- [ ] WIRE-36 A `belongsToMany` row's `pivot` carries the two keys, the
  declared pivot columns encoded by type (a bare day, a real boolean on
  MariaDB too, an enum value) and, when declared, the timestamps as
  instants (`Project.tags[].pivot`: `role`, `added_on`, `pinned`,
  `created_at`, `updated_at`); the pivot table comes from the generated
  pivot migration.

**Relation writes** (section 5.4; the `tests/fixtures/wire/pivot` exchanges)

- [ ] WIRE-43 A store or update body's relation key syncs the relation in
  the same transaction, an absent key leaves it alone and `[]` empties it
  (`pivot: store writes the labels and authors its body names`, `pivot:
  update syncs the labels it names and leaves the authors alone`, `pivot: an
  empty list detaches every author`).
- [ ] WIRE-44 `PUT`, `POST` and `DELETE` on `{member}/{relation}` sync,
  attach and detach, answering the relation's related rows with their pivot
  values in related id order (`pivot: sync makes the labels exactly the ones
  sent`, `pivot: attach adds labels and updates the pivot values of the ones
  it names`, `pivot: detach removes the labels whose ids are sent`, `pivot:
  detach can empty a relation`).
- [ ] WIRE-45 A related id in another tenant, an unknown id, a non-integer id
  (a bare one or an item's), a soft-deleted related row under tenancy and a
  list that is not one answer 422 with the section 8.5 body, list items named
  by their path (`pivot: another tenant's label is invalid`, `pivot: an
  unknown author and a non-integer id are invalid`, `pivot: an item's id that
  is not an integer is invalid`, `pivot: under tenancy a soft-deleted note is
  invalid`, `pivot: a relation that is not a list is invalid`, `pivot: a
  write without its list is invalid`, `pivot: an unknown related id is
  invalid`); outside tenancy a soft-deleted related row is read from its
  table (`pivot: outside tenancy a soft-deleted note is read from its table,
  so it is linked but not answered`).
- [ ] WIRE-46 Pivot columns are validated by their rules, messages in rule
  then item order (`pivot: pivot columns are validated by their rules, in
  rule order`).
- [ ] WIRE-47 A member the API cannot see, or addressed by a numeric id on a
  `routeKey` resource, answers 404 before its body is validated (`pivot:
  another tenant's board answers 404, before its body is validated`, `pivot:
  a numeric id in the path answers 404, before the body is validated`).
- [ ] WIRE-48 A model related to itself reads and writes through its own
  pivot keys (`pivot: a model related to itself syncs through its own pivot
  keys`, `pivot: show loads a self relation through its own pivot keys`).
- [ ] WIRE-49 A related row of an `ownedBy` resource that another user owns
  answers 422 and is neither linked nor answered, through an endpoint and
  through an update body, under tenancy and outside it, while the user's own
  rows link; the seed links another user's note to the shared board, so an
  answer that is not filtered by owner fails (`pivot: another user's note is
  invalid, and is neither linked nor answered`, `pivot: an update body
  cannot link another user's note`, `pivot: an update body links the user's
  own notes, and keeps another user's`, `pivot: outside tenancy another
  user's note is invalid`).
- [ ] WIRE-50 A repeated id counts once, in a list of ids and in a list of
  items (whose last values are kept); `PUT` and `POST` take the bare
  `{"ids": [...]}` body of a relation without pivot columns; keys an item
  carries beyond its pivot columns are dropped (`pivot: attach with bare ids
  adds each id once, a repeated one too`, `pivot: sync with bare ids makes
  the user's notes exactly the ones sent, and keeps another user's`, `pivot:
  a repeated item counts once, its last values kept`, `pivot: keys an item
  carries beyond its pivot columns are dropped`).
- [ ] WIRE-51 A store whose relation write fails after the row is inserted
  leaves neither: the row is not there afterwards (`pivot: a relation write
  that fails after its row is written leaves neither`).
- [ ] WIRE-52 Through a relation to an `ownedBy` resource a caller sees and
  touches only their own rows: show and index eager-load only the user's
  rows, another user sees theirs, a guest none; a sync, an empty one too,
  replaces only the user's links and keeps another user's; a detach of
  another user's row answers 422 and removes nothing; a guest links none and
  removes none (`pivot: show loads each label's pivot values, each author's
  keys and only the user's own notes`, `pivot: index loads only the user's
  own notes`, `pivot: another user sees only their own notes on the shared
  board`, `pivot: a guest sees none of the notes`, `pivot: a guest links no
  note, and its empty sync removes none`, `pivot: a detach cannot remove
  another user's note`, `pivot: an empty sync removes only the user's own
  notes`, `pivot: sync with bare ids makes the user's notes exactly the ones
  sent, and keeps another user's`).
- [ ] WIRE-53 Concurrent attaches of the same new id to one member each
  answer 200 and link it once, for a bare id and for an item
  (`concurrentAttach` in `tests/support/pivot-replay.ts`, run by every live
  suite).
- [ ] WIRE-54 A `belongsToMany` to an `ownedBy` resource that its UDO does
  not write, whose pivot the owned side writes, eager-loads only the user's
  rows on show and index, and none for a guest; a write from outside tenancy
  to a tenant-scoped related model finds another tenant's row invalid
  (`pivot: a note's user files it on a shared shelf from the note's side,
  and only they see it there`, `pivot: index loads only the user's own notes
  through a relation the resource does not write`, `pivot: outside tenancy
  another tenant's shelf is invalid, and is not linked`).
- [ ] WIRE-55 A relation write retried after a deadlock stores what was sent:
  an update whose first attempt rolls back writes the row's own fields and
  its relations on the retry, and answers them (`forcedRetry` in
  `tests/support/pivot-replay.ts`, run by every live suite).
- [ ] WIRE-56 From a resource outside tenancy, a relation write's answer and
  the eager load of a tenant-scoped related model carry only the current
  tenant's rows, while a link to another tenant's row stays (`pivot: outside
  tenancy a relation write's answer and the eager load hold only the current
  tenant's shelves`).
- [ ] WIRE-57 From a resource outside tenancy, a sync of a tenant-scoped
  related model, an empty one too, replaces only the links to the current
  tenant's rows and keeps the link another tenant made, read from the pivot
  table itself (`pivot: outside tenancy a sync replaces only the current
  tenant's shelves, and keeps the link another tenant made`).

**Frontends**

- [ ] WIRE-27 The generated URPC client, unchanged, completes `list`,
  `listPage`, `listAll`, `get`, `create`, `update` and `remove` against the
  backend, and every read body parses with the TS module's types
  (`DayString`, `InstantString`). An unpaginated resource's client has no
  `listPage`, and its `listAll` is the one `list` request; a searchable
  resource's list calls take `{ q }`.
