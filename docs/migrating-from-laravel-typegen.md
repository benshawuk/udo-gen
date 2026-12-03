# Moving a Laravel app off laravel-typegen

Many Laravel apps that adopt udo-gen still run `@7nohe/laravel-typegen` for
their frontend: it reads `artisan model:show` on a throwaway database and
writes one `model.ts` with a type per Eloquent model, which the app then
patches by hand. udo-gen already knows every column, cast, accessor and
relation from the UDOs, so it can write that file itself, truthfully, and
keep it fresh in CI. This guide is the route across.

## What maps to what

| laravel-typegen | udo-gen |
| --- | --- |
| `Project` in `model.ts` | `Project` in the combined file: the module's `Model`, `Shape & Partial<Relations>` |
| a nested `client?: Client` | `client?: ClientRelated \| null`: a loaded relation is the related form, and a to-one relation can load as `null` |
| relation keys in snake_case everywhere | camelCase in a resource body (`requestOwner`), as the generated resources send them; only inside a related object does Eloquent snake-case a nested relation, and nested relations are not typed |
| `reviewed_by?: number` | `reviewed_by: number \| null`: the API sends the key with `null`, never leaves it out |
| `boolean` and `decimal` casts as `unknown`, `json` as `string`, enums as `string` | `boolean`, decimal as `string`, json as `unknown`, enums as the literal union |
| a `date` as `string` | `DayString` (`YYYY-MM-DD`), and instants (`created_at` too) as `InstantString` |
| accessors as `unknown`, patched by hand | `appends` with their type (and `values` for an enum) |
| values the API Resource adds, patched by hand | `resourceFields`, declared with their type next to the model |
| columns the Resource leaves out, still in the type | `"inResource": false`: out of `Project`, still in `ProjectRelated` |
| hidden columns | `hidden: true`: in no type |
| models a framework package owns | a type-only description (`"typeOnly": true`) |
| `pivot` typed by hand (`role`, `created_at` on the join row) | the pivot's `columns` and `timestamps` on the `belongsToMany`, typed as fields are and loaded by every backend |

`Shape` and every module's own exports are unchanged by any of this, so code
that already imports `@/udo/Project` keeps compiling.

## Steps

1. **Describe every model udo-gen does not generate** as a type-only UDO:
   the user model of the authentication package, passkeys, tokens,
   subscriptions. List the columns the app's own resource sends (a `hidden`
   column may be listed or left out), its appends, and its resource fields.
   `udo gen` writes a types-only module and nothing backend-side for it.

   ```jsonc
   { "udoVersion": 1, "resource": "User", "typeOnly": true,
     "fields": { "name": { "type": "string" }, "email": { "type": "string" } },
     "resourceFields": { "is_admin": { "type": "boolean" }, "roles": { "type": "list", "of": { "type": "string" } } } }
   ```

2. **Declare what the patch scripts supplied.** Each hand patch becomes a
   fact in the UDO it belongs to: an accessor becomes an `appends` entry, a
   value the Resource adds becomes a `resourceFields` entry, a column the
   Resource leaves out gets `"inResource": false`, a relation the foreign key
   does not name gets `belongsTo` (`"created_by"` with `"belongsTo":
   "creator"`), and a polymorphic parent lists its `models`.

3. **Point the combined file at the old path** in `udo/config.json`, so every
   existing `import ... from '@/types/model'` keeps working:

   ```jsonc
   { "frontend": { "modelTypes": { "path": "types/model.ts" } } }
   ```

4. **Regenerate** every UDO (`udo gen` on each, type-only ones included) and
   compare the old file with the new one type by type. Every difference is
   either a fix (a relation key, a cast, a nullable that was always nullable)
   or a truth the old file hid; note which.

5. **Resolve the type errors.** Most are genuine: a `null` the code never
   handled, a fixture with a day where an instant belongs, a stale field. If
   there are more than you can fix in one go, switch generators first and
   tighten second with the compatibility modes:

   - `"frontend": { "modelTypes": { "nullable": "optional" } }` types each
     `{R}` in the combined file as the typegen did, `key?: T`. Resource
     fields keep `T | null`, as the patch scripts that added them wrote them;
     the related forms and the modules stay truthful.
   - `"frontend": { "dates": "loose" }` makes `DayString` and
     `InstantString` plain `string`. The read schemas still check the formats
     at run time.

   Leave each mode by removing the key and fixing what then fails; the type
   names never change, so nothing else has to move.

   One assumption to check before switching: `created_at` and `updated_at`
   are typed `InstantString`, never `null`, because the model stamps both on
   every write. A row written outside the app (raw SQL, `DB::table()->insert()`,
   an old import) may hold a null timestamp, which the API then sends as
   `null` and the read schema rejects. Find such rows
   (`whereNull('created_at')`) and backfill them before relying on the types.

6. **Replace the typegen's check with `udo check`** in the app's scripts and
   CI. It regenerates everything in memory, writes nothing, and exits 1 with a
   diff when any regenerated file (frontend or backend) is stale, or when a
   relation targets a model no UDO describes:

   ```bash
   udo check udo/ --frontend-root frontend
   ```

7. **Delete the typegen**: its package script, its throwaway database setup,
   the patch scripts, and the `@7nohe/laravel-typegen` dependency.
