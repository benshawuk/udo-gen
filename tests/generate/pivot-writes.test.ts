import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { createEmitHelpers, planAndGenerate, planPivotMigrations, type PlannedAction } from '../../src/generate/index.js';import { checkGoRegistry, orderProblems, readMigrations } from '../../src/generate/migration-order.js';
import { planPivotBatch, planPivotChanges, snapshotAfter, snapshotWithoutMigration } from '../../src/generate/pivot-migrate.js';
import { readSnapshot, writeSnapshot } from '../../src/generate/snapshot.js';
import { renderControllerBase } from '../../src/generate/controller-base.js';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { injectRoutes, parseEntries } from '../../src/generate/routes.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument, UdoPivot } from '../../src/types.js';
import { formatDiagnostic, projectRoot, typecheckFiles, strictOptions } from '../support/typecheck.js';
import { pivotDir } from '../support/pivot-replay.js';

/**
 * Relation writes (docs/specs/01-pivot-tables.md, "Writing the relation";
 * docs/WIRE.md section 5.4): what each backend generates for `sync:
 * ["payload"]` and `sync: ["endpoint"]`, custom pivot keys, the frontend
 * schemas and URPC methods (byte-identical whichever backend), and the
 * routes block. The live suites replay tests/fixtures/wire/pivot on every
 * backend and database.
 */

const NOW = () => new Date(2026, 0, 2, 3, 4, 5);
const CONFIG: ProjectConfig = { tenant: { key: 'organisation_id' } };

function load(name: string): UdoDocument {
  const result = parseUdoFile(join(pivotDir, `${name}.udo.json`));
  if (!result.ok) throw new Error(result.errors.join('\n'));
  return result.document;
}

function problems(doc: unknown): string[] {
  const result = validateDocument('/x/Widget.udo.json', doc);
  return result.ok ? [] : result.errors;
}

function skeleton(backend: string): string {
  const root = mkdtempSync(join(tmpdir(), `udo-pivot-writes-${backend}-`));
  const write = (rel: string, contents: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), contents);
  };
  write('udo/config.json', JSON.stringify(CONFIG));
  if (backend === 'laravel') write('routes/api.php', '<?php\n');
  if (backend === 'laravel-go') {
    write('go.mod', 'module app\n\ngo 1.27\n');
    write(
      'routes/api.go',
      'package routes\n\nimport (\n\t"go.laravel.com/config"\n\t"go.laravel.com/routing"\n)\n\nfunc API(route *routing.Router, cfg *config.Config) {\n}\n',
    );
    write('database/migrations/migrations.go', 'package migrations\n\nimport "go.laravel.com/db"\n\nvar All = []db.Migration{\n}\n');
  }
  if (backend === 'laravel-rust') {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n');
    write('src/routes/api.rs', 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n    route.fallback(async || laravel::abort(404));\n}\n');
    write('src/models/mod.rs', '');
    write('src/http/handlers/mod.rs', '');
  }
  return root;
}

async function generateAll(backend: string, root = skeleton(backend)): Promise<{ root: string; plans: PlannedAction[][] }> {
  const plans: PlannedAction[][] = [];
  // Note again last, so its shelves relation finds the Shelf model (laravel-go).
  for (const name of ['Note', 'Author', 'Label', 'Board', 'Shelf', 'Note']) {
    plans.push(await planAndGenerate(load(name), { out: root, backend, now: NOW, reactPage: false }));
  }
  return { root, plans };
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('relation writes: the semantic checks', () => {
  const widget = (pivot: object, extra: object = {}) => ({
    udoVersion: 1,
    resource: 'Widget',
    fields: { name: { type: 'string', required: true } },
    relationships: { tags: { type: 'belongsToMany', model: 'Tag', pivot } },
    ...extra,
  });

  it('accepts payload and endpoint, and refuses payload where store and update are not generated', () => {
    expect(problems(widget({ sync: ['payload', 'endpoint'] }))).toEqual([]);
    expect(problems(widget({ sync: ['endpoint'] }, { writes: 'readonly' }))).toEqual([]);
    expect(problems(widget({ sync: ['payload'] }, { writes: 'readonly' }))[0]).toMatch(/payload writes the relation through store and update/);
    expect(problems(widget({ sync: ['payload'] }, { request: 'custom' }))[0]).toMatch(/payload needs the generated request/);
    expect(problems(widget({ sync: ['endpoint'] }, { controller: 'custom' }))[0]).toMatch(/endpoint routes go through the generated controller/);
    expect(problems(widget({ sync: ['payload', 'payload'] })).join('\n')).toMatch(/sync/);
  });

  it('refuses a unique pivot column, and a backend rule that reads a table, on a written relation', () => {
    const columns = {
      slot: { type: 'integer', nullable: true, unique: true },
      code: { type: 'string', nullable: true, validation: { backend: ['exists:codes,code', 'alpha_dash'] } },
    };
    expect(problems(widget({ columns, sync: ['endpoint'] }))).toEqual([
      '/relationships/tags/pivot/columns/slot/unique: a pivot column written through sync cannot be unique (its rule would check the widgets table, not tag_widget); drop unique, or drop sync and write the relation by hand',
      "/relationships/tags/pivot/columns/code/validation/backend: 'exists:codes,code' reads a table, which a pivot column written through sync cannot check; drop the rule, or drop sync and write the relation by hand",
    ]);
    // Without sync nothing validates an item, so the facets are the table's alone.
    expect(problems(widget({ columns }))).toEqual([]);
  });

  it('refuses a payload key that is already a field', () => {
    const doc = widget({ sync: ['payload'] });
    (doc.fields as Record<string, object>).tag_ids = { type: 'json' };
    expect(problems(doc)).toEqual(["/relationships/tags/pivot/sync: the payload key 'tag_ids' is already a field"]);
  });
});

describe('relation writes: Laravel', () => {
  it('adds the payload rules after the fields: a list when sent, each id checked through the related model under tenancy', async () => {
    const php = await renderFormRequest(load('Board'), CONFIG);
    expect(php).toContain(
      [
        "            'name' => [$isUpdate ? 'sometimes' : 'required', 'string', 'max:100'],",
        "            'labels' => ['sometimes', 'array'],",
        "            'labels.*.id' => ['bail', 'required', 'integer', $this->existsRelatedItem(\\App\\Models\\Label::class, true)],",
        "            'labels.*.position' => ['required', 'integer', 'max:99'],",
        "            'labels.*.note' => ['nullable', 'string', 'max:20'],",
        "            'labels.*.pinned_on' => ['nullable', 'date'],",
        "            'author_ids' => ['sometimes', 'array'],",
        "            'author_ids.*' => ['bail', 'integer', $this->existsRelatedItem(\\App\\Models\\Author::class, true)],",
        "            'note_ids' => ['sometimes', 'array'],",
        "            'note_ids.*' => ['bail', 'integer', $this->existsRelatedItem(\\App\\Models\\Note::class, true)],",
      ].join('\n'),
    );
    expect(php).toContain('protected function existsRelatedItem(string $model, bool $scoped, ?string $tenantKey = null): \\Closure');
    expect(php).toContain("$fail('validation.exists')->translate(['attribute' => $attribute]);");
    // A related model whose resource is ownedBy has only the current user's rows, and a guest none,
    // not even one whose owner is null.
    expect(php).toContain(
      [
        "            if (method_exists($model, 'udoOwnedBy')) {",
        '                $user = auth()->id();',
        '                if ($user === null) {',
        "                    $fail('validation.exists')->translate(['attribute' => $attribute]);",
        '',
        '                    return;',
        '                }',
        '                $query->where($model::udoOwnedBy(), $user);',
      ].join('\n'),
    );
    // Without tenancy the related id is read from the related model's table directly.
    const plain = await renderFormRequest(load('Board'));
    expect(plain).toContain("'author_ids.*' => ['bail', 'integer', $this->existsRelatedItem(\\App\\Models\\Author::class, false)],");
    expect(plain).toContain('(new $model())->newQueryWithoutScopes()');
  });

  it('syncs the body\'s relations in the transaction that stores or updates the row', async () => {
    const php = await renderControllerBase(load('Board'), CONFIG);
    // Fully qualified, so a resource named after one of these classes still compiles.
    expect(php).not.toContain('use Illuminate\\Support\\Facades\\DB;');
    expect(php).toContain(
      [
        '        $data = $request->validated();',
        '        $writes = $this->pullRelationWrites($data);',
        '',
        '        $record = \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($data, $writes): Board {',
        '            $record = Board::create($data);',
        '            $this->writeRelations($record, $writes);',
      ].join('\n'),
    );
    expect(php).toContain("            $writes['labels'] = $this->pivotRecords($data['labels']);");
    expect(php).toContain("            $writes['authors'] = array_fill_keys($data['author_ids'], []);");
    // Each attempt of the retried transaction updates a fresh copy: a retry of the model itself would save nothing.
    expect(php).toContain(
      '        \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($board, $data, $writes): void {\n' +
        '            // A fresh copy each attempt: after a deadlock rolls an attempt back, the model\n' +
        '            // itself would already hold the values sent, so its retry would save nothing.\n' +
        '            $fresh = clone $board;\n            $fresh->update($data);\n            $this->writeRelations($fresh, $writes);\n        }, 5);',
    );
    expect(php).not.toContain('$board->update($data)');
    // The row is locked, then each relation synced, an owned related model's links the user's own only.
    expect(php).toContain(
      [
        '        $this->udoLockForRelations($board);',
        '        foreach ($writes as $relation => $records) {',
        '            $this->udoSyncRelation($board->{$relation}(), $records);',
      ].join('\n'),
    );
    expect(php).toContain('public function syncLabels(\\Illuminate\\Http\\Request $request, Board $board): \\Illuminate\\Http\\JsonResponse');
    expect(php).toContain(
      [
        '        \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($board, $data): void {',
        '            $this->udoLockForRelations($board);',
        "            $this->udoSyncRelation($board->labels(), $this->pivotRecords($data['items']));",
        '        }, 5);',
      ].join('\n'),
    );
    expect(php).toContain("            $board->labels()->syncWithoutDetaching($this->pivotRecords($data['items']));");
    // A detach is locked and transacted as every relation write is (WIRE 5.4).
    expect(php).toContain(
      [
        '        \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($board, $data): void {',
        '            $this->udoLockForRelations($board);',
        "            $board->labels()->detach($data['ids']);",
        '        }, 5);',
      ].join('\n'),
    );
    // FOR NO KEY UPDATE on PostgreSQL, so inserts that reference the row are not blocked.
    expect(php).toContain(
      [
        '        $query = $board->newQueryWithoutScopes()->whereKey($board->getKey());',
        "        $query->lock($query->getConnection()->getDriverName() === 'pgsql' ? 'for no key update' : true)",
        '            ->value($board->getKeyName());',
      ].join('\n'),
    );
    expect(php).not.toContain('syncAuthors');
  });

  it('answers, eager-loads and syncs only the user\'s own rows of an owned related model', async () => {
    const php = await renderControllerBase(load('Board'), CONFIG);
    // Show and index load every written relation through udoOwnRelated.
    const loads = [
      "            'labels' => fn ($query) => $this->udoOwnRelated($query),",
      "            'authors' => fn ($query) => $this->udoOwnRelated($query),",
      "            'notes' => fn ($query) => $this->udoOwnRelated($query),",
    ].join('\n');
    expect(php).toContain(`        $query->with([\n${loads}\n        ]);`);
    expect(php).toContain(`        $board->load([\n${loads}\n        ]);`);
    // The answer reads through it too.
    expect(php).toContain('        $relation = $this->udoOwnRelated($board->notes());');
    // A guest sees none; a user their own.
    expect(php).toContain("                $relation->whereRaw('1 = 0');");
    expect(php).toContain('                $relation->where($related->qualifyColumn($related::udoOwnedBy()), $user);');
    // A sync of an owned related model detaches only the user's linked rows it does not list,
    // read in one query through the pivot table rather than a list of every linked id.
    expect(php).toContain(
      "                ->join($related->getTable(), $related->getQualifiedKeyName(), '=', $relation->getQualifiedRelatedPivotKeyName())",
    );
    expect(php).not.toContain('->whereKey($linked)');
    expect(php).toContain('        $gone = array_values(array_diff($seen, array_keys($records)));');
    expect(php).toContain('        $relation->syncWithoutDetaching($records);');
    // Under tenancy every link is to the member's tenant's rows: no tenant key is passed.
    expect(php).toContain('$this->udoSyncRelation($board->notes(), array_fill_keys($data[\'ids\'], []))');
    expect(php).toContain('$this->udoSyncRelation($board->{$relation}(), $records);');
    // Outside tenancy a sync replaces only the links to the current tenant's rows, read through
    // the related model's tenant scope (soft-deleted rows included).
    const note = await renderControllerBase(load('Note'), CONFIG);
    expect(note).toContain("$this->udoSyncRelation($note->shelves(), array_fill_keys($data['ids'], []), 'organisation_id')");
    expect(note).toContain('->withoutGlobalScope(\\Illuminate\\Database\\Eloquent\\SoftDeletingScope::class)');
    // A UDO whose eager loads write nothing keeps the one-line list.
    const author = await renderControllerBase(load('Author'), CONFIG);
    expect(author).toContain("        $author->load([\n            'follows' => fn ($query) => $this->udoOwnRelated($query),\n        ]);");
    // Undeclared in the UDO, 'follows' is the model extension's own and may be a belongsToMany.
    const byHand = await renderControllerBase({ ...load('Author'), relationships: {} }, CONFIG);
    expect(byHand).toContain("        $author->load([\n            'follows' => fn ($query) => $this->udoOwnRelated($query),\n        ]);");
    // A relation the UDO declares as another kind keeps the one-line list.
    const plain = await renderControllerBase({ ...load('Author'), relationships: { follows: { type: 'hasMany', model: 'Note' } } }, CONFIG);
    expect(plain).toContain("$author->load(['follows']);");
  });

  it('loads an owned related model\'s rows through every belongsToMany it eager-loads, whichever side writes the pivot', async () => {
    // Shelf declares the pivot Note.shelves writes, without sync, and eager-loads it.
    const shelf = load('Shelf');
    const php = await renderControllerBase(shelf, CONFIG);
    const loads = "[\n            'notes' => fn ($query) => $this->udoOwnRelated($query),\n        ]";
    expect(php).toContain(`        $query->with(${loads});`);
    expect(php).toContain(`        $shelf->load(${loads});`);
    expect(php).toContain('    protected function udoOwnRelated(');
    // Only a belongsToMany is narrowed: any other kind on a dotted path is left as it is.
    expect(php).toContain(
      "        if ($relation instanceof \\Illuminate\\Database\\Eloquent\\Relations\\BelongsToMany && method_exists($related, 'udoOwnedBy')) {",
    );
    // A dotted entry loads every relation on its path, each listed through udoOwnRelated.
    const dotted = await renderControllerBase({ ...shelf, controller: { mode: 'auto', eagerLoad: ['notes.shelves'] } }, CONFIG);
    expect(dotted).toContain(
      "        $shelf->load([\n            'notes' => fn ($query) => $this->udoOwnRelated($query),\n            'notes.shelves' => fn ($query) => $this->udoOwnRelated($query),\n        ]);",
    );
    // A path through a relation of another kind lists that one as it is, and the rest narrowed.
    const board = load('Board');
    const through = await renderControllerBase(
      { ...board, relationships: { ...board.relationships, owner: { type: 'hasOne', model: 'Author' } }, controller: { mode: 'auto', eagerLoad: ['owner.notes', 'notes', 'notes.shelves'] } },
      CONFIG,
    );
    expect(through).toContain(
      "        $board->load([\n            'owner.notes' => fn ($query) => $this->udoOwnRelated($query),\n            'notes' => fn ($query) => $this->udoOwnRelated($query),\n            'notes.shelves' => fn ($query) => $this->udoOwnRelated($query),\n        ]);",
    );
    // A relation the model extension declares by hand may be a belongsToMany to an owned model.
    const byHand = await renderControllerBase({ ...board, controller: { mode: 'auto', eagerLoad: ['favourites', 'notes'] } }, CONFIG);
    expect(byHand).toContain(
      "        $board->load([\n            'favourites' => fn ($query) => $this->udoOwnRelated($query),\n            'notes' => fn ($query) => $this->udoOwnRelated($query),\n        ]);",
    );
    // No belongsToMany and no dotted path: the one-line list as before.
    const plain = await renderControllerBase({ ...board, controller: { mode: 'auto', eagerLoad: ['owner'] }, relationships: { owner: { type: 'hasOne', model: 'Author' } } }, CONFIG);
    expect(plain).toContain("$board->load(['owner']);");
    expect(plain).not.toContain('udoOwnRelated');
  });

  it('reads a related id in the tenant from outside tenancy when the related model is tenant-scoped', async () => {
    const php = await renderControllerBase(load('Note'), CONFIG);
    expect(php).toContain("'ids.*' => ['bail', 'integer', $this->existsRelatedItem(\\App\\Models\\Shelf::class, false, 'organisation_id')],");
    expect(php).toContain('            $scoped = $scoped || ($tenantKey !== null && $this->udoTenantScoped($model, $tenantKey));');
    expect(php).toContain(
      '        return $known[$model] ??= $related->getConnection()->getSchemaBuilder()->hasColumn($related->getTable(), $tenantKey);',
    );
    // Without project tenancy, or with parent validation off, the related table is read directly.
    expect(await renderControllerBase(load('Note'))).toContain('$this->existsRelatedItem(\\App\\Models\\Shelf::class, false)],');
    const off = { tenant: { key: 'organisation_id', parentValidation: false } };
    expect(await renderControllerBase(load('Note'), off)).toContain('$this->existsRelatedItem(\\App\\Models\\Shelf::class, false)],');
  });

  it('leaves a UDO without relation writes byte-identical', async () => {
    const doc = load('Label');
    const php = await renderControllerBase({ ...doc, controller: 'auto' }, CONFIG);
    expect(php).not.toContain('DB::');
    expect(php).not.toContain('\\Illuminate\\Http\\Request $request,');
  });

  it('writes a resource\'s relation routes under its apiResource line, and reads old one-line entries the same', () => {
    const doc = load('Board');
    const once = injectRoutes('<?php\n', doc, { ...CONFIG, routes: { middleware: ['auth:sanctum'] } });
    expect(once.contents).toContain(
      [
        '    // >>> udo-gen:Board',
        "    Route::apiResource('boards', BoardController::class);",
        "    Route::put('boards/{board}/labels', [BoardController::class, 'syncLabels']);",
        "    Route::post('boards/{board}/labels', [BoardController::class, 'attachLabels']);",
        "    Route::delete('boards/{board}/labels', [BoardController::class, 'detachLabels']);",
        "    Route::put('boards/{board}/notes', [BoardController::class, 'syncNotes']);",
        "    Route::post('boards/{board}/notes', [BoardController::class, 'attachNotes']);",
        "    Route::delete('boards/{board}/notes', [BoardController::class, 'detachNotes']);",
        '});',
      ].join('\n'),
    );
    const twice = injectRoutes(once.contents, doc, { ...CONFIG, routes: { middleware: ['auth:sanctum'] } });
    expect(twice.changed).toBe(false);
    expect(parseEntries(once.contents).map((e) => e.lines.length)).toEqual([7]);
    const old = '// >>> udo-gen:routes\n// >>> udo-gen:Tag\nRoute::apiResource(\'tags\', TagController::class);\n\n// >>> udo-gen:Note\nRoute::apiResource(\'notes\', NoteController::class);\n// <<< udo-gen:routes\n';
    expect(parseEntries(old)).toEqual([
      { resource: 'Tag', lines: ["Route::apiResource('tags', TagController::class);"] },
      { resource: 'Note', lines: ["Route::apiResource('notes', NoteController::class);"] },
    ]);
  });

  it('adds the relation routes of a sync added later in append mode, after the apiResource line as it stands', () => {
    const doc = load('Board');
    const bare = { ...doc, relationships: { authors: doc.relationships!.authors! } };
    const first = injectRoutes('<?php\n', bare, CONFIG);
    expect(first.contents).toContain("// >>> udo-gen:Board\nRoute::apiResource('boards', BoardController::class);\n");
    // The developer has changed the line since; it is kept as it is.
    const edited = first.contents.replace("BoardController::class);", "BoardController::class)->except(['destroy']);") + "\nRoute::get('health', fn () => 'ok');\n";
    const later = injectRoutes(edited, doc, CONFIG);
    expect(later.changed).toBe(true);
    expect(later.contents).toContain(
      [
        '// >>> udo-gen:Board',
        "Route::apiResource('boards', BoardController::class)->except(['destroy']);",
        "Route::put('boards/{board}/labels', [BoardController::class, 'syncLabels']);",
        "Route::post('boards/{board}/labels', [BoardController::class, 'attachLabels']);",
        "Route::delete('boards/{board}/labels', [BoardController::class, 'detachLabels']);",
        "Route::put('boards/{board}/notes', [BoardController::class, 'syncNotes']);",
        "Route::post('boards/{board}/notes', [BoardController::class, 'attachNotes']);",
        "Route::delete('boards/{board}/notes', [BoardController::class, 'detachNotes']);",
        '',
        "Route::get('health', fn () => 'ok');",
      ].join('\n'),
    );
    expect(injectRoutes(later.contents, doc, CONFIG).changed).toBe(false);
    // Dropping sync again takes the routes away.
    expect(injectRoutes(later.contents, bare, CONFIG).contents).toBe(edited);
  });

  it('keeps the developer\'s own routes under the apiResource line in append mode, on every udo gen, with and without sync', () => {
    const doc = load('Board');
    const bare: UdoDocument = { ...doc, relationships: { authors: doc.relationships!.authors! } };
    const mine = [
      "Route::post('boards/{board}/publish', [BoardController::class, 'publish']);",
      "Route::delete('boards/{board}/cover', [BoardCoverController::class, 'destroy']);",
      // Look like relation routes, but are not udo-gen's: another controller, an action of the developer's own.
      "Route::put('boards/{board}/labels', [BoardLabelController::class, 'syncLabels']);",
      "Route::post('boards/{board}/notes', [BoardController::class, 'pinNotes']);",
    ];
    const first = injectRoutes('<?php\n', bare, CONFIG);
    const edited = first.contents.replace(
      "Route::apiResource('boards', BoardController::class);\n",
      `Route::apiResource('boards', BoardController::class);\n${mine.join('\n')}\n`,
    );
    for (const lines of mine) expect(edited).toContain(lines);

    // No sync: nothing to add, and nothing of the developer's is removed.
    const again = injectRoutes(edited, bare, CONFIG);
    expect(again.contents).toBe(edited);
    expect(again.changed).toBe(false);

    // Sync added: the relation routes go in under the apiResource line, the developer's stay after them.
    const synced = injectRoutes(edited, doc, CONFIG);
    expect(synced.changed).toBe(true);
    expect(synced.contents).toContain(
      [
        "Route::apiResource('boards', BoardController::class);",
        "Route::put('boards/{board}/labels', [BoardController::class, 'syncLabels']);",
        "Route::post('boards/{board}/labels', [BoardController::class, 'attachLabels']);",
        "Route::delete('boards/{board}/labels', [BoardController::class, 'detachLabels']);",
        "Route::put('boards/{board}/notes', [BoardController::class, 'syncNotes']);",
        "Route::post('boards/{board}/notes', [BoardController::class, 'attachNotes']);",
        "Route::delete('boards/{board}/notes', [BoardController::class, 'detachNotes']);",
        ...mine,
      ].join('\n'),
    );
    // Every later run keeps both.
    const rerun = injectRoutes(synced.contents, doc, CONFIG);
    expect(rerun.changed).toBe(false);
    expect(rerun.contents).toBe(synced.contents);
    // Sync dropped again: udo-gen's routes go, the developer's stay.
    expect(injectRoutes(synced.contents, bare, CONFIG).contents).toBe(edited);
  });

  it('recognises its own relation routes whatever the relation is called, so a later udo gen adds no duplicates', () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Widget',
      fields: { name: { type: 'string', required: true } },
      relationships: {
        tags_2: { type: 'belongsToMany', model: 'Tag', pivot: { table: 'tag_widget', sync: ['endpoint'] } },
        aBTest: { type: 'belongsToMany', model: 'Variant', pivot: { table: 'variant_widget', sync: ['endpoint'] } },
      },
    };
    // The developer's own route on another path, with an action udo-gen could have named.
    const mine = "Route::put('widgets/{widget}/covers', [WidgetController::class, 'syncTags2']);";
    const first = injectRoutes('<?php\n', doc, CONFIG);
    expect(first.contents).toContain("Route::put('widgets/{widget}/tags-2', [WidgetController::class, 'syncTags2']);");
    expect(first.contents).toContain("Route::delete('widgets/{widget}/a-btest', [WidgetController::class, 'detachABTest']);");
    const edited = first.contents.replace(
      "Route::apiResource('widgets', WidgetController::class);\n",
      `Route::apiResource('widgets', WidgetController::class);\n${mine}\n`,
    );
    let contents = injectRoutes(edited, doc, CONFIG).contents;
    for (let run = 0; run < 3; run++) {
      const again = injectRoutes(contents, doc, CONFIG);
      expect(again.changed, `run ${run}`).toBe(false);
      contents = again.contents;
    }
    expect(contents.split('\n').filter((l) => l.startsWith('Route::'))).toHaveLength(8);
    expect(contents).toContain(mine);
  });

  it('names the relation routes to add by hand when the route line is the developer\'s own', () => {
    const doc = load('Board');
    const mine = "<?php\n\nRoute::middleware('auth')->group(function () {\n    Route::apiResource('boards', BoardController::class);\n});\n";
    for (const config of [CONFIG, { ...CONFIG, routes: { middleware: ['auth:sanctum'] } }]) {
      const result = injectRoutes(mine, doc, config);
      expect(result.changed).toBe(false);
      expect(result.contents).toBe(mine);
      expect(result.warning).toContain("Board's route is registered by hand outside udo-gen's routes, so its relation routes were not added.");
      expect(result.warning).toContain("    Route::put('boards/{board}/labels', [BoardController::class, 'syncLabels']);");
    }
  });

  it('marks an owned model, so a relation write elsewhere links only the current user\'s rows', async () => {
    const { root } = await generateAll('laravel');
    const base = readFileSync(join(root, 'app/Models/Generated/NoteBase.php'), 'utf8');
    expect(base).toContain("    public static function udoOwnedBy(): string\n    {\n        return 'user_id';\n    }");
    expect(readFileSync(join(root, 'app/Models/Generated/AuthorBase.php'), 'utf8')).not.toContain('udoOwnedBy');
    const controller = readFileSync(join(root, 'app/Http/Controllers/Generated/AuthorControllerBase.php'), 'utf8');
    // Outside tenancy, with the project's tenant key: read through the model when its table has the key.
    expect(controller).toContain("'ids.*' => ['bail', 'integer', $this->existsRelatedItem(\\App\\Models\\Note::class, false, 'organisation_id')],");
    expect(controller).toContain('protected function existsRelatedItem(string $model, bool $scoped, ?string $tenantKey = null): \\Closure');
  });

  it('passes the pivot keys a self relation names to belongsToMany', async () => {
    const { root } = await generateAll('laravel');
    const base = readFileSync(join(root, 'app/Models/Generated/AuthorBase.php'), 'utf8');
    expect(base).toContain("return $this->belongsToMany(\\App\\Models\\Author::class, 'author_follows', 'follower_id', 'followed_id')");
    const migration = readdirSync(join(root, 'database/migrations')).find((f) => f.endsWith('_create_author_follows_table.php'))!;
    const contents = readFileSync(join(root, 'database/migrations', migration), 'utf8');
    expect(contents).toContain("$table->foreignId('follower_id')->constrained('authors')->onDelete('cascade');");
    expect(contents).toContain("$table->foreignId('followed_id')->constrained('authors')->onDelete('cascade');");
    expect(contents).toContain("$table->unique(['follower_id', 'followed_id'], 'author_follows_follower_id_followed_id_unique');");
  });

  const php = spawnSync('php', ['-v']).status === 0;
  (php ? it : it.skip)('writes PHP that parses', async () => {
    const { root } = await generateAll('laravel');
    for (const file of files(join(root, 'app')).filter((f) => f.endsWith('.php'))) {
      const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
      expect(lint.status, `${file}: ${lint.stdout}${lint.stderr}`).toBe(0);
    }
    const lint = spawnSync('php', ['-l', join(root, 'routes/api.php')], { encoding: 'utf8' });
    expect(lint.status).toBe(0);
  });
});

describe('relation writes: an owned related model generated before its marker', () => {
  for (const [backend, file, marker] of [
    ['laravel', 'app/Models/Generated/NoteBase.php', /\n    \/\*\*\n     \* The column holding the id of the user who owns each row[\s\S]*?return 'user_id';\n    \}\n/],
    ['laravel-go', 'models/note_udo.go', /\/\/ UdoOwnedBy names[\s\S]*?return "user_id"\n\}\n\n/],
    ['laravel-rust', 'src/models/generated/note.rs', /    const OWNED: bool = true;\n/],
  ] as const) {
    it(`refuses to generate a UDO that writes it until it is regenerated (${backend})`, async () => {
      const root = skeleton(backend);
      for (const name of ['Note', 'Author', 'Label']) {
        await planAndGenerate(load(name), { out: root, backend, now: NOW, reactPage: false });
      }
      // Note as an older udo-gen wrote it: no owner marker, though its snapshot says ownedBy.
      const path = join(root, file);
      const current = readFileSync(path, 'utf8');
      const older = current.replace(marker, '');
      expect(older).not.toBe(current);
      writeFileSync(path, older);
      const refused = planAndGenerate(load('Board'), { out: root, backend, now: NOW, reactPage: false });
      await expect(refused).rejects.toThrow(
        `Board.notes writes Note, whose resource is private to each user (controller.ownedBy: user_id), but ${file} has no `,
      );
      await expect(refused).rejects.toThrow("Run `udo gen` on Note's UDO first, then on Board's");
      // Nothing of Board's was written.
      expect(existsSync(join(root, 'udo/.snapshots/Board.snapshot.json'))).toBe(false);
      // Regenerating Note puts the marker back, and Board generates.
      await planAndGenerate(load('Note'), { out: root, backend, now: NOW, reactPage: false });
      expect(readFileSync(path, 'utf8')).toBe(current);
      await expect(planAndGenerate(load('Board'), { out: root, backend, now: NOW, reactPage: false })).resolves.toBeDefined();
    });
  }
});

describe('relation writes: a related model whose markers its generated code lacks', () => {
  const owned = { laravel: 'app/Models/Generated/NoteBase.php', 'laravel-go': 'models/note_udo.go', 'laravel-rust': 'src/models/generated/note.rs' } as const;

  for (const backend of ['laravel', 'laravel-go', 'laravel-rust'] as const) {
    it(`reads ownership from the related UDO as it stands, so an ownedBy added since its generation is seen (${backend})`, async () => {
      const root = skeleton(backend);
      // Note first generated without ownedBy: no marker, and a snapshot that says not owned.
      const unowned: UdoDocument = { ...load('Note'), controller: 'auto' };
      for (const doc of [unowned, load('Author'), load('Label')]) {
        await planAndGenerate(doc, { out: root, backend, now: NOW, reactPage: false });
      }
      expect(readFileSync(join(root, owned[backend]), 'utf8')).not.toMatch(/udoOwnedBy|UdoOwnedBy|OWNED/);
      // ownedBy added to Note's UDO since: read beside the UDO being generated...
      const beside = planAndGenerate(load('Board'), { out: root, backend, now: NOW, reactPage: false, source: join(pivotDir, 'Board.udo.json') });
      await expect(beside).rejects.toThrow(`Board.notes writes Note, whose resource is private to each user (controller.ownedBy: user_id), but ${owned[backend]} has no `);
      // ...or in the project's udo/ directory.
      mkdirSync(join(root, 'udo'), { recursive: true });
      writeFileSync(join(root, 'udo/Note.udo.json'), readFileSync(join(pivotDir, 'Note.udo.json'), 'utf8'));
      await expect(planAndGenerate(load('Board'), { out: root, backend, now: NOW, reactPage: false })).rejects.toThrow("Run `udo gen` on Note's UDO first, then on Board's");
      // A belongsToMany that is only eager-loaded needs the marker too: its rows are answered.
      await expect(planAndGenerate(load('Shelf'), { out: root, backend, now: NOW, reactPage: false })).rejects.toThrow(
        'Shelf.notes loads Note, whose resource is private to each user',
      );
      await planAndGenerate(load('Note'), { out: root, backend, now: NOW, reactPage: false });
      await expect(planAndGenerate(load('Board'), { out: root, backend, now: NOW, reactPage: false })).resolves.toBeDefined();
    });
  }

  it('refuses a write from outside tenancy to a tenant-scoped model generated before its tenancy marker (laravel-rust)', async () => {
    const root = skeleton('laravel-rust');
    for (const name of ['Note', 'Shelf']) await planAndGenerate(load(name), { out: root, backend: 'laravel-rust', now: NOW, reactPage: false });
    const path = join(root, 'src/models/generated/shelf.rs');
    const current = readFileSync(path, 'utf8');
    writeFileSync(path, current.replace('    const TENANTED: bool = true;\n\n', ''));
    await expect(planAndGenerate(load('Note'), { out: root, backend: 'laravel-rust', now: NOW, reactPage: false })).rejects.toThrow(
      'Note.shelves writes Shelf, which is tenant-scoped (organisation_id), from outside tenancy, but src/models/generated/shelf.rs has no `const TENANTED: bool = true`',
    );
    await planAndGenerate(load('Shelf'), { out: root, backend: 'laravel-rust', now: NOW, reactPage: false });
    expect(readFileSync(path, 'utf8')).toBe(current);
    await expect(planAndGenerate(load('Note'), { out: root, backend: 'laravel-rust', now: NOW, reactPage: false })).resolves.toBeDefined();
  });
});

describe('relation writes: the frontend', () => {
  it('adds the payload keys to the write schemas and an item schema per relation written as items', async () => {
    const ts = await renderTsModule(load('Board'), CONFIG);
    expect(ts).toContain(
      [
        "/** One item of a labels write: a Label's id and the pivot values to store with it. */",
        'export const labelsItemSchema = z.object({',
        '  id: z.number().int(),',
        '  position: z.number().int().nonnegative().max(99),',
        '  note: z.string().max(20).nullable().optional(),',
        '  pinned_on: z.string().date().nullable().optional(),',
        '});',
        '',
        '/** Type derived from labelsItemSchema. */',
        'export type LabelsItem = z.infer<typeof labelsItemSchema>;',
      ].join('\n'),
    );
    expect(ts).toContain(
      '  labels: z.array(labelsItemSchema).optional(),\n  author_ids: z.array(z.number().int()).optional(),\n  note_ids: z.array(z.number().int()).optional(),\n});',
    );
    const author = await renderTsModule(load('Author'), CONFIG);
    expect(author).toContain('export const followsItemSchema = z.object({\n  id: z.number().int(),\n  muted: z.boolean().optional(),\n});');
    expect(author).not.toContain('follows: z.array');
    expect(author).toContain('follows: (Related & { pivot: { follower_id: number; followed_id: number; muted: boolean } })[];');
  });

  const backends = ['laravel', 'laravel-go', 'laravel-rust'] as const;
  const frontends = new Map<string, Map<string, string>>();
  beforeAll(async () => {
    for (const backend of backends) {
      const { root } = await generateAll(backend);
      const fe = join(root, 'resources/js');
      frontends.set(backend, new Map(files(fe).map((f) => [relative(fe, f), readFileSync(f, 'utf8')])));
    }
  }, 120_000);

  it('is byte-identical whichever backend generates it', () => {
    const php = frontends.get('laravel')!;
    expect([...php.keys()].sort()).toContain('udo/Board.urpc.ts');
    for (const backend of ['laravel-go', 'laravel-rust']) {
      const other = frontends.get(backend)!;
      expect([...other.keys()].sort()).toEqual([...php.keys()].sort());
      for (const [file, contents] of php) expect(other.get(file), `${backend}: ${file}`).toBe(contents);
    }
  });

  it('gives the client sync, attach and detach per endpoint relation, by route key, and compiles', () => {
    const fe = frontends.get('laravel')!;
    const urpc = fe.get('udo/Board.urpc.ts')!;
    expect(urpc).toContain("import { defineResource, relationWrite, type UrpcResource } from '@/lib/urpc/client';");
    expect(urpc).toContain(
      "  syncLabels: (key: Shape['reference'], items: LabelsItem[]): Promise<Relations['labels']> =>\n" +
        "    relationWrite<Relations['labels']>('PUT', `${endpoint}/${encodeURIComponent(key)}/labels`, { items: labelsItemSchema.array().parse(items) }),",
    );
    expect(urpc).toContain(
      "  detachLabels: (key: Shape['reference'], ids: number[]): Promise<Relations['labels']> =>\n" +
        "    relationWrite<Relations['labels']>('DELETE', `${endpoint}/${encodeURIComponent(key)}/labels`, { ids }),",
    );
    expect(urpc).not.toContain('Authors');
    expect(fe.get('lib/urpc/client.ts')).toContain('export function relationWrite<T>(');

    const root = resolve(projectRoot, '__vfe_pivot__');
    const virtual = new Map([...fe].map(([file, contents]) => [join(root, file), contents]));
    virtual.set(
      join(root, 'use.ts'),
      [
        "import { board } from './udo/Board.urpc';",
        "import { author } from './udo/Author.urpc';",
        "import type { Create } from './udo/Board';",
        "const create: Create = { name: 'x', labels: [{ id: 1, position: 2, note: null }], author_ids: [1] };",
        "export async function use(): Promise<number> {",
        "  const labels = await board.syncLabels('scc-2026-0001', [{ id: 1, position: 1 }]);",
        "  const kept = await board.detachLabels('scc-2026-0001', [1]);",
        "  const follows = await author.attachFollows('aut-2026-0001', [{ id: 2, muted: true }]);",
        "  await board.create(create);",
        '  return labels[0]!.pivot.position + kept.length + (follows[0]!.pivot.muted ? 1 : 0) + follows[0]!.pivot.follower_id;',
        '}',
        '// @ts-expect-error position is required on a labels item',
        "board.syncLabels('scc-2026-0001', [{ id: 1 }]);",
        '// @ts-expect-error an author is addressed by its reference',
        'author.syncFollows(1, []);',
      ].join('\n'),
    );
    const diagnostics = typecheckFiles([join(root, 'use.ts')], virtual, {
      ...strictOptions,
      paths: { ...strictOptions.paths, '@/*': [`${relative(projectRoot, root)}/*`] },
    });
    expect(diagnostics.map(formatDiagnostic)).toEqual([]);
  });

  it('leaves the methods out, and says so, when the project\'s URPC runtime predates relation writes', async () => {
    const root = skeleton('laravel');
    mkdirSync(join(root, 'resources/js/lib/urpc'), { recursive: true });
    writeFileSync(join(root, 'resources/js/lib/urpc/client.ts'), '// an older runtime\nexport function defineResource() {}\n');
    const { plans } = await generateAll('laravel', root);
    const urpc = readFileSync(join(root, 'resources/js/udo/Board.urpc.ts'), 'utf8');
    expect(urpc).not.toContain('relationWrite');
    expect(urpc).toContain('export const board');
    const warnings = plans.flat().map((a) => a.warning).filter(Boolean).join('\n');
    expect(warnings).toMatch(/Board: its relation endpoints have no URPC methods, because lib\/urpc\/client.ts predates relationWrite/);
  });
});

describe('relation writes: laravel-go', () => {
  it('declares the custom pivot keys on a self relation', async () => {
    const { root } = await generateAll('laravel-go');
    const model = readFileSync(join(root, 'models/author_udo.go'), 'utf8');
    expect(model).toContain(
      'model:"belongs_to_many,table=author_follows,parent_column=follower_id,related_column=followed_id"',
    );
    expect(model).toContain('FollowerID int64');
    expect(model).toContain('FollowedID int64');
  });

  it('binds the payload, validates each item, and syncs in the store and update transactions', async () => {
    const { root } = await generateAll('laravel-go');
    const forms = readFileSync(join(root, 'handlers/boards/forms_udo.go'), 'utf8');
    expect(forms).toContain('\tLabels    validation.Sometimes[[]LabelsItem] `json:"labels"`');
    expect(forms).toContain('\tAuthorIDs validation.Sometimes[[]int64]      `json:"author_ids"`');
    expect(forms).toContain(
      '\t\trule.Field(&f.AuthorIDs, udogen.NotNull("array"), rule.Each(udogen.ExistsRelated[models.Author]("authors", user).InTenant("organisation_id", tenant)).Invalid("The :attribute field must be an integer.")).Invalid("The :attribute field must be an array."),',
    );
    expect(forms).toContain('\t\trule.Field(&f.ID, rule.Required, udogen.ExistsRelated[models.Label]("labels", user).InTenant("organisation_id", tenant)),');
    // The user is a function the runtime calls only for an owned related model (gap: no auth middleware).
    expect(forms).toContain('\tuser := func() (int64, bool) { return hooks.CurrentUser(r) }');
    expect(forms).not.toContain('hooks.CurrentUser(r)\n\tif');
    expect(forms).not.toContain('signedIn');
    expect(forms).toContain(
      '\t\tif err := udogen.Sync[models.Label](ctx, m, udoLabelsPivot, m.ID, "labels", labelsLinks(list), user); err != nil {',
    );
    expect(forms).toContain('\tif err := udogen.LockForRelations(ctx, "boards", m.ID); err != nil {');
    const handlers = readFileSync(join(root, 'handlers/boards/boards_udo.go'), 'utf8');
    expect(handlers).toContain('\t\tif err := form.writeRelations(ctx, r, &attempt); err != nil {');
    expect(handlers).toContain(
      'var udoLabelsPivot = udogen.Pivot{Relation: "labels", Table: "board_label", ParentColumn: "board_id", RelatedColumn: "label_id"}',
    );
    expect(handlers).toContain(
      '\t\treturn udogen.InvalidIn(err, "name", "labels", "labels.*.id", "labels.*.position", "labels.*.note", "labels.*.pinned_on", "author_ids", "author_ids.*", "note_ids", "note_ids.*")',
    );
    expect(handlers).toContain('func Routes(route *routing.Router) {');
    expect(handlers).toContain('\troute.Put("/boards/{board}/labels", udoAction(&Override.SyncLabels, udoSyncLabels))');
    expect(handlers).toContain('\t\treturn q.OrderBy("labels.id")');
    expect(handlers).toContain('\t\treturn udogen.Attach(ctx, &row, udoLabelsPivot, row.ID, labelsLinks(form.Items))');
    expect(handlers).toContain(
      '\t\treturn udogen.Sync[models.Note](ctx, &row, udoNotesPivot, row.ID, "notes", udogen.Links(form.IDs), user)',
    );
    // The answer and the eager loads read an owned related model's rows through OwnRowsOf,
    // which reads the user only for an owned model.
    expect(handlers).toContain('\t\tq = udogen.OwnRowsOf(q, "notes", user)\n\n\t\treturn q.OrderBy("notes.id")');
    expect(handlers).toContain('\t\tq = udogen.OwnRowsOf(q, "labels", user)\n');
    expect(handlers).not.toContain('signedIn');
    expect(handlers).toContain('\t\tWithQuery("notes", func(q *model.Builder[models.Note]) *model.Builder[models.Note] {\n\t\t\tq = udogen.OwnRowsOf(q, "notes", user)');
    expect(readFileSync(join(root, 'routes/api.go'), 'utf8')).toContain('\tboards.Routes(route)\n');
  });

  it('marks an owned model, checks related ids through it, and attaches without detaching', async () => {
    const { root } = await generateAll('laravel-go');
    expect(readFileSync(join(root, 'models/note_udo.go'), 'utf8')).toContain('func (Note) UdoOwnedBy() string {\n\treturn "user_id"\n}');
    expect(readFileSync(join(root, 'models/author_udo.go'), 'utf8')).not.toContain('UdoOwnedBy');
    const forms = readFileSync(join(root, 'handlers/authors/forms_udo.go'), 'utf8');
    // Outside tenancy the table is read directly: a soft-deleted row counts, as Laravel's exists rule counts it.
    expect(forms).toContain('rule.Each(udogen.ExistsRelated[models.Note]("notes", user)).Invalid(');
    expect(forms).not.toContain('deleted_at');
    const runtime = readFileSync(join(root, 'udogen/udogen_udo.go'), 'utf8');
    expect(runtime).toContain('if owned, ok := any(&m).(interface{ UdoOwnedBy() string }); ok {');
    // The rule asks for the user only for an owned model, so a project without auth checks any other.
    const rule = runtime.slice(runtime.indexOf('func ExistsRelated['), runtime.indexOf('var uuidText'));
    expect(rule).toContain('\tif e.owner != "" {\n\t\tid, signedIn := e.user()\n\t\tif !signedIn {\n\t\t\treturn &validation.Failure{Rule: "exists"}');
    const attach = runtime.slice(runtime.indexOf('func Attach['), runtime.indexOf('// Boolean is'));
    expect(attach).toContain('model.UpdateJoinRow(ctx, m, p.Relation, key, values)');
    expect(attach).toContain('model.AttachWith(ctx, m, p.Relation, fresh)');
    expect(attach).not.toContain('SyncWith');
    // A guest sees none of an owned model's rows; a sync of one replaces only the user's links.
    const own = runtime.slice(runtime.indexOf('func OwnRowsOf['), runtime.indexOf('func LockForRelations('));
    expect(own).toContain('\tif owner == "" {\n\t\treturn q\n\t}\n\tid, signedIn := user()\n\tif !signedIn {\n\t\treturn q.WhereRaw("1 = 0")\n\t}');
    const sync = runtime.slice(runtime.indexOf('func Sync['), runtime.indexOf('// Attach is'));
    // The user's linked rows in one query through the join table, not a list of every linked id.
    expect(sync).toContain(
      '\t\tquery := db.Table(p.Table).\n\t\t\tJoin(relatedTable, relatedTable+".id", "=", p.Table+"."+p.RelatedColumn).\n\t\t\tWhereEq(p.Table+"."+p.ParentColumn, parentID)\n\t\tif owner != "" {\n\t\t\tquery = query.WhereEq(relatedTable+"."+owner, userID)\n\t\t}',
    );
    expect(sync).not.toContain('WhereIn("id"');
    // Neither owned nor read in a tenant: Laravel Go's own sync, and the user is never read.
    expect(sync).toContain('\tif owner == "" && tenantColumn == "" {\n\t\t_, err := model.SyncWith(ctx, m, p.Relation, links)\n\n\t\treturn err\n\t}');
    expect(sync).toContain('\tif owner != "" {\n\t\tuserID, signedIn = user()\n\t}');
    // Outside tenancy, only the current tenant's links; none without a tenant.
    expect(sync).toContain('\tif signedIn && (tenantColumn == "" || hasTenant) {');
    expect(sync).toContain('\t\t\tquery = query.WhereEq(relatedTable+"."+tenantColumn, tenant)');
    expect(sync).toContain('return Attach(ctx, m, p, parentID, links)');
  });

  it('loads the user\'s own notes through a pivot written from the other side, and reads a tenant-scoped related id in the tenant', async () => {
    const { root } = await generateAll('laravel-go');
    const shelves = readFileSync(join(root, 'handlers/shelves/shelves_udo.go'), 'utf8');
    expect(shelves).toContain(
      '\tuser := func() (int64, bool) { return hooks.CurrentUser(r) }\n\n\treturn query.\n\t\tWithQuery("notes", func(q *model.Builder[models.Note]) *model.Builder[models.Note] {\n\t\t\tq = udogen.OwnRowsOf(q, "notes", user)',
    );
    // Note is outside tenancy; Shelf is tenant-scoped, so its ids are read in the tenant.
    const notes = readFileSync(join(root, 'handlers/notes/forms_udo.go'), 'utf8');
    expect(notes).toContain(
      '\ttenant, _ := hooks.CurrentTenant(r)\n\tuser := func() (int64, bool) { return hooks.CurrentUser(r) }\n\n\treturn validation.For(f,\n\t\trule.Field(&f.IDs, rule.Present, rule.Each(udogen.ExistsRelated[models.Shelf]("shelves", user).InTenant("organisation_id", tenant)).',
    );
    // Author is outside tenancy too, but its related models are not tenant-scoped.
    expect(readFileSync(join(root, 'handlers/authors/forms_udo.go'), 'utf8')).not.toContain('InTenant');
    // Outside tenancy the answer and the eager load read a tenant-scoped model in the tenant, as PHP's scope does.
    const noteHandlers = readFileSync(join(root, 'handlers/notes/notes_udo.go'), 'utf8');
    const tenanted = '\t\tif !hasTenant {\n\t\t\treturn q.WhereRaw("1 = 0")\n\t\t}\n\t\tq = q.WhereEq("shelves.organisation_id", tenant)\n\n\t\treturn q.OrderBy("shelves.id")';
    expect(noteHandlers).toContain(tenanted);
    expect(noteHandlers).toContain('\t\t\treturn q.WhereEq("shelves.organisation_id", tenant)\n\t\t})\n}');
    // Outside tenancy a sync replaces only the links to the current tenant's shelves.
    expect(noteHandlers).toContain(
      '\tuser := func() (int64, bool) { return hooks.CurrentUser(r) }\n\ttenant, hasTenant := hooks.CurrentTenant(r)\n\tform, err := r.Validate[ShelvesIDs]()',
    );
    expect(noteHandlers).toContain(
      'return udogen.SyncInTenant[models.Shelf](ctx, &row, udoShelvesPivot, row.ID, "shelves", "organisation_id", tenant, hasTenant, udogen.Links(form.IDs), user)',
    );
    // Under tenancy every link is the member's tenant's: the plain sync.
    expect(readFileSync(join(root, 'handlers/boards/boards_udo.go'), 'utf8')).not.toContain('SyncInTenant');
    expect(readFileSync(join(root, 'handlers/authors/authors_udo.go'), 'utf8')).not.toContain('CurrentTenant');
    // Without auth middleware no guard runs and auth.User panics: the scaffolded hook answers a guest instead.
    expect(readFileSync(join(root, 'udogen/hooks/hooks.go'), 'utf8')).toContain('\tif auth.ID(r) == "" {\n\t\treturn 0, false\n\t}\n\tuser := models.CurrentUser(r)');
  });

  it('retries a relation write on a deadlock, locks a detach too, and locks for no key update on PostgreSQL', async () => {
    const { root } = await generateAll('laravel-go');
    const handlers = readFileSync(join(root, 'handlers/boards/boards_udo.go'), 'utf8');
    expect(handlers).not.toContain('db.Transaction(r,');
    expect(handlers).toContain(
      '\tif err := db.TransactionWithAttempts(r, 5, func(ctx context.Context) error {\n\t\tif err := udogen.LockForRelations(ctx, "boards", row.ID); err != nil {\n\t\t\treturn err\n\t\t}\n\n\t\t_, err := model.Detach(ctx, &row, "labels", form.IDs...)',
    );
    // The update with relations retries, each attempt on a copy of the row.
    expect(handlers).toContain(
      '\terr = db.TransactionWithAttempts(r, 5, func(ctx context.Context) error {\n\t\tattempt := row\n\t\tif err := model.Update(ctx, &attempt, values); err != nil {',
    );
    const runtime = readFileSync(join(root, 'udogen/udogen_udo.go'), 'utf8');
    const lock = runtime.slice(runtime.indexOf('func LockForRelations('), runtime.indexOf('// Sync is'));
    expect(lock).toContain('\tcase db.Postgres:\n\t\tlock = " for no key update"');
    expect(lock).toContain('\tcase db.MySQL, db.MariaDB:\n\t\tlock = " for update"');
  });

  it('keeps the relation bodies generated under request: "custom"', async () => {
    const { root } = await generateAll('laravel-go');
    const custom = { ...load('Author'), request: 'custom' as const, writes: 'readonly' as const };
    await planAndGenerate(custom, { out: root, backend: 'laravel-go', now: NOW, reactPage: false });
    const forms = readFileSync(join(root, 'handlers/authors/forms_udo.go'), 'utf8');
    expect(forms).toContain('type NotesIDs struct {');
    expect(forms).toContain('type FollowsItems struct {');
    expect(forms).not.toContain('StoreAuthor');
  });

  it('keeps a resource without relation writes on route.Resource', async () => {
    const { root } = await generateAll('laravel-go');
    const doc = load('Label');
    const plan = await planAndGenerate({ ...doc, controller: 'auto' }, { out: root, backend: 'laravel-go', now: NOW, reactPage: false });
    expect(plan.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, 'routes/api.go'), 'utf8')).toContain('\troute.Resource("labels", labels.Resource())\n');
    expect(readFileSync(join(root, 'handlers/labels/labels_udo.go'), 'utf8')).not.toContain('Routes(');
  });

  const gofmt = spawnSync('gofmt', ['-h']).status !== null && spawnSync('which', ['gofmt']).status === 0;
  (gofmt ? it : it.skip)('is gofmt clean', async () => {
    const { root } = await generateAll('laravel-go');
    const out = spawnSync('gofmt', ['-l', 'handlers', 'models', 'udogen', 'routes'], { cwd: root, encoding: 'utf8' });
    expect(out.stdout.trim()).toBe('');
  });
});

describe('relation writes: laravel-rust', () => {
  it('names the join keys of a self relation, on its join row\'s relation', async () => {
    const { root } = await generateAll('laravel-rust');
    const model = readFileSync(join(root, 'src/models/generated/author.rs'), 'utf8');
    expect(model).toContain('#[belongs_to_many(foreign_join_key = "follower_id", related_join_key = "followed_id")]');
    expect(model).toContain('pub follows: BelongsToMany<Author, AuthorFollowsPivot>,');
  });

  it('takes the payload\'s relations out of the input and writes them in the row\'s transaction', async () => {
    const { root } = await generateAll('laravel-rust');
    const input = readFileSync(join(root, 'src/http/handlers/generated/boards_input.rs'), 'utf8');
    expect(input).toContain('    #[fill(skip)]\n    #[validate(invalid = "The :attribute field must be an array.")]\n    pub labels: Sometimes<Vec<LabelsItem>>,');
    expect(input).toContain('#[laravel::input(fills = BoardLabelsPivot)]');
    expect(input).toContain('pub struct AuthorsIdExists;');
    expect(input).toContain('        runtime::exists_related(field, find, true).await');
    expect(input).toContain('            let links = labels_links(list);');
    expect(input).toContain('            } else {\n                record.labels().sync(links).await?;\n            }');
    expect(input).toContain('        runtime::lock_for_relations(tx, "boards", record.id).await?;');
    expect(input).toContain("    pub async fn write(self, tx: &mut AnyTransaction<'_>, record: &Board, user: Option<u64>) -> laravel::Result<()> {");
    expect(input).toContain('runtime::rule_position(');
    const handlers = readFileSync(join(root, 'src/http/handlers/generated/boards.rs'), 'utf8');
    expect(handlers).toContain('    let relations = input.take_relations();');
    expect(handlers).toContain('        relations.write(tx, &created, user).await?;');
    expect(handlers).toContain('pub async fn sync_labels(request: Request) -> laravel::Result<Json<Value>> {');
    expect(handlers).toContain('record.labels().update_join_row(id, values).await?;');
    const routes = readFileSync(join(root, 'src/routes/udo.rs'), 'utf8');
    expect(routes).toContain('route.put("/boards/{board}/labels", boards::sync_labels);');
    expect(routes).toContain('route.delete("/authors/{author}/follows", authors::detach_follows);');
  });

  it('marks an owned model, checks every related id through it, and attaches a repeated id once', async () => {
    const { root } = await generateAll('laravel-rust');
    const note = readFileSync(join(root, 'src/models/generated/note.rs'), 'utf8');
    expect(note).toContain(
      [
        '    const OWNED: bool = true;',
        '',
        '    fn owned_by(query: Builder<Self>, user: Option<u64>) -> Builder<Self> {',
        '        match user {',
        '            Some(user) => query.filter(Self::user_id.eq(user)),',
        '            None => query.filter(Self::id.is_in(Vec::<u64>::new())),',
        '        }',
        '    }',
      ].join('\n'),
    );
    const input = readFileSync(join(root, 'src/http/handlers/generated/authors_input.rs'), 'utf8');
    expect(input).toContain('pub struct NotesIdExists;');
    // Outside tenancy, in the tenant only when the related model is tenant-scoped (Note is not).
    expect(input).toContain('        runtime::exists_related(field, find, Note::TENANTED).await');
    const handlers = readFileSync(join(root, 'src/http/handlers/generated/boards.rs'), 'utf8');
    expect(handlers).toContain('wire::validate_as(&request, Some(tenant), user).await?');
    expect(handlers).toContain('        let mut linked: Vec<u64> = rows.iter().map(|row| row.id).collect();');
    expect(handlers).toContain('            if !linked.contains(&link) {\n                record.notes().attach(link).await?;\n                linked.push(link);');
    // An owned related model: only the user's linked rows not sent are detached, and the answer
    // and eager loads read the user's rows only.
    expect(handlers).toContain(
      [
        '        if Note::OWNED {',
        '            let own = wire::own(record.notes().query(), user).get().await?;',
        '            let gone: Vec<u64> = own.iter().map(|row| row.id).filter(|id| !links.contains(id)).collect();',
        '            record.notes().detach(gone).await?;',
      ].join('\n'),
    );
    expect(handlers).toContain('    let constraint = wire::related_own(Some(tenant), user);');
    expect(handlers).toContain('    query = query.with(Board::notes.query(wire::related_own(Some(tenant), user)));');
    expect(handlers).toContain('use crate::udo::runtime::TenantScope;');
    const runtime = readFileSync(join(root, 'src/udo/runtime.rs'), 'utf8');
    expect(runtime).toContain('pub async fn exists_related<M, F>(');
  });

  it('loads the user\'s own notes through a pivot written from the other side, and reads a tenant-scoped related id in the tenant', async () => {
    const { root } = await generateAll('laravel-rust');
    const shelves = readFileSync(join(root, 'src/http/handlers/generated/shelves.rs'), 'utf8');
    expect(shelves).toContain('    query = query.with(Shelf::notes.query(wire::related_own(Some(tenant), user)));');
    // The user is read only when an eager-loaded related model is owned.
    expect(shelves).toContain(
      ['    let user = if Note::OWNED {', '        crate::udo::hooks::current_user_id(&request).await?', '    } else {', '        None', '    };'].join('\n'),
    );
    expect(shelves).not.toContain('    let user = crate::udo::hooks::current_user_id(&request).await?;');
    // The model whose constant it reads is imported, an eager-loaded one too.
    expect(shelves).toContain('use crate::models::{Note, Shelf};');
    expect(readFileSync(join(root, 'src/http/handlers/generated/boards.rs'), 'utf8')).toContain('use crate::models::{Author, Board, Label, Note};');
    expect(readFileSync(join(root, 'src/models/generated/shelf.rs'), 'utf8')).toContain(
      '    const TENANTED: bool = true;\n\n    fn in_tenant(query: Builder<Self>, tenant: u64) -> Builder<Self> {',
    );
    expect(readFileSync(join(root, 'src/models/generated/note.rs'), 'utf8')).not.toContain('TENANTED');
    // Note is outside tenancy: a Shelf id is read in the tenant, which is read only for a tenant-scoped related model.
    expect(readFileSync(join(root, 'src/http/handlers/generated/notes_input.rs'), 'utf8')).toContain(
      '        runtime::exists_related(field, find, Shelf::TENANTED).await',
    );
    const notes = readFileSync(join(root, 'src/http/handlers/generated/notes.rs'), 'utf8');
    expect(notes).toContain(
      [
        '    let tenant = if Shelf::TENANTED {',
        '        Some(crate::udo::hooks::current_tenant(&request).await?)',
        '    } else {',
        '        None',
        '    };',
        '    let input: ShelvesIds = wire::validate_as(&request, tenant, user).await?;',
      ].join('\n'),
    );
    // Outside tenancy the answer and the eager loads read a tenant-scoped model in the tenant too, as PHP's scope does.
    expect(notes).toContain('    shelves_answer(record.id, tenant, user).await');
    expect(notes).toContain(
      'async fn shelves_answer(id: u64, tenant: Option<u64>, user: Option<u64>) -> laravel::Result<Json<Value>> {\n' +
        '    let mut query = Note::query().filter(Note::id.eq(id));\n    let constraint = wire::related_own(tenant, user);',
    );
    expect(notes).toContain(
      [
        '    let user = wire::require_user(crate::udo::hooks::current_user_id(&request).await?)?;',
        '    let tenant = if Shelf::TENANTED {',
        '        Some(crate::udo::hooks::current_tenant(&request).await?)',
        '    } else {',
        '        None',
        '    };',
      ].join('\n'),
    );
    expect(notes).toContain('    query = query.with(Note::shelves.query(wire::related_own(tenant, Some(user))));');
    expect(notes).toContain('    query = query.with(Note::shelves.query(wire::related_own(tenant, user)));');
    // Author is outside tenancy too: its notes and follows are read without a tenant, and its
    // user only for an owned model.
    const authors = readFileSync(join(root, 'src/http/handlers/generated/authors.rs'), 'utf8');
    expect(authors).toContain('    query = query.with(Author::follows.query(wire::related_own(tenant, user)));');
    expect(authors).toContain('    let user = if Author::OWNED {');
    expect(authors).toContain('    let user = if Note::OWNED {');
    expect(readFileSync(join(root, 'src/udo/runtime.rs'), 'utf8')).toContain('    const TENANTED: bool = false;');
  });

  it('retries a relation write on a deadlock, locks a detach too, and locks for no key update on PostgreSQL', async () => {
    const { root } = await generateAll('laravel-rust');
    const handlers = readFileSync(join(root, 'src/http/handlers/generated/boards.rs'), 'utf8');
    expect(handlers).toContain(
      [
        '    let list = input.items;',
        '    laravel::db::transaction_with_attempts(5, async |tx| {',
        '        let links = labels_links(list.clone());',
        '        wire::lock_for_relations(tx, "boards", record.id).await?;',
      ].join('\n'),
    );
    expect(handlers).toContain(
      [
        '    let ids = input.ids;',
        '    laravel::db::transaction_with_attempts(5, async |tx| {',
        '        wire::lock_for_relations(tx, "boards", record.id).await?;',
        '        record.labels().detach(ids.clone()).await?;',
      ].join('\n'),
    );
    expect(handlers).not.toContain('laravel::db::transaction(');
    // The update with relations retries too, each attempt from a clone of the body.
    expect(handlers).toContain(
      [
        '    laravel::db::transaction_with_attempts(5, async |tx| {',
        '        let mut row = record.clone();',
        '        row.update().fill(input.clone()).await?;',
        '        relations.clone().write(tx, &row, user).await',
      ].join('\n'),
    );
    expect(readFileSync(join(root, 'src/http/handlers/generated/boards_input.rs'), 'utf8')).toContain(
      '#[derive(Clone)]\n#[laravel::input(fills = Board)]\n#[validate(anyone)]\npub struct UpdateBoard {',
    );
    const runtime = readFileSync(join(root, 'src/udo/runtime.rs'), 'utf8');
    expect(runtime).toContain('Driver::Postgres => format!("SELECT \\"id\\" FROM \\"{table}\\" WHERE \\"id\\" = $1 FOR NO KEY UPDATE"),');
    expect(runtime).toContain('Driver::MySql | Driver::MariaDb => format!("SELECT `id` FROM `{table}` WHERE `id` = ? FOR UPDATE"),');
  });

  it('keeps the relation bodies generated under request: "custom"', async () => {
    const root = skeleton('laravel-rust');
    await generateAll('laravel-rust', root);
    const custom = { ...load('Author'), request: 'custom' as const, writes: 'readonly' as const };
    await planAndGenerate(custom, { out: root, backend: 'laravel-rust', now: NOW, reactPage: false });
    const input = readFileSync(join(root, 'src/http/handlers/generated/authors_input.rs'), 'utf8');
    expect(input).toContain('pub struct NotesIds {');
    expect(input).toContain('pub struct FollowsItems {');
    expect(input).not.toContain('StoreAuthor');
    expect(readFileSync(join(root, 'src/http/handlers/generated/authors.rs'), 'utf8')).toContain('use super::authors_input::{');
    expect(readFileSync(join(root, 'src/http/handlers/generated/mod.rs'), 'utf8')).toContain('authors_input');
    // Without an endpoint relation the module goes, as before.
    const bare = { ...custom, relationships: {}, controller: { mode: 'auto' as const } };
    await planAndGenerate(bare, { out: root, backend: 'laravel-rust', now: NOW, reactPage: false });
    expect(existsSync(join(root, 'src/http/handlers/generated/authors_input.rs'))).toBe(false);
  });

  const rustfmt = (() => {
    const devHome = process.env.UDO_GEN_DEV_HOME ?? join(homedir(), '.cache', 'udo-gen-dev');
    const env = { ...process.env, RUSTUP_HOME: join(devHome, 'rustup'), CARGO_HOME: join(devHome, 'cargo') };
    for (const [cmd, e] of [[join(devHome, 'cargo', 'bin', 'rustfmt'), env], ['rustfmt', process.env]] as const) {
      if (spawnSync(cmd, ['--version'], { env: e }).status === 0) return { cmd, env: e };
    }
    return null;
  })();
  it('outside tenancy, syncs only the links to the current tenant\'s rows, from the endpoint and from a body', async () => {
    const { root } = await generateAll('laravel-rust');
    const handlers = readFileSync(join(root, 'src/http/handlers/generated/notes.rs'), 'utf8');
    expect(handlers).toContain(
      '        if Shelf::OWNED || Shelf::TENANTED {\n            let rows = wire::tenant_rows(record.shelves().query(), tenant);\n            let own = wire::own(rows, user).get().await?;',
    );
    // Under tenancy the member's links are all its tenant's: only an owned model's are narrowed.
    expect(readFileSync(join(root, 'src/http/handlers/generated/boards.rs'), 'utf8')).not.toContain('tenant_rows');
    // A body that syncs the relation from outside tenancy hands the tenant to the write.
    const note = load('Note');
    (note.relationships!.shelves!.pivot as UdoPivot).sync = ['payload', 'endpoint'];
    await planAndGenerate(note, { out: root, backend: 'laravel-rust', now: NOW, reactPage: false });
    const input = readFileSync(join(root, 'src/http/handlers/generated/notes_input.rs'), 'utf8');
    expect(input).toContain('        tenant: Option<u64>,\n    ) -> laravel::Result<()> {');
    expect(input).toContain('        let rows = runtime::tenant_rows(record.shelves().query(), tenant);');
    const store = readFileSync(join(root, 'src/http/handlers/generated/notes.rs'), 'utf8');
    expect(store).toContain('        relations.write(tx, &created, Some(user), tenant).await?;');
    expect(store).toContain('        relations.clone().write(tx, &row, user, tenant).await');
    if (rustfmt !== null) {
      for (const file of [input, store]) {
        const res = spawnSync(rustfmt.cmd, ['--edition', '2024', '--config', 'max_width=120'], { input: file, env: rustfmt.env, encoding: 'utf8' });
        expect(res.status, res.stderr).toBe(0);
        expect(res.stdout).toBe(file);
      }
    }
  });

  it.runIf(rustfmt !== null)('writes Rust exactly as rustfmt would', async () => {
    const { root } = await generateAll('laravel-rust');
    const rust = files(join(root, 'src')).filter((f) => f.endsWith('.rs') && /generated|routes/.test(f));
    expect(rust.length).toBeGreaterThan(5);
    for (const file of rust) {
      const source = readFileSync(file, 'utf8');
      const res = spawnSync(rustfmt!.cmd, ['--edition', '2024', '--config', 'max_width=120'], { input: source, env: rustfmt!.env, encoding: 'utf8' });
      expect(res.status, `${file}: ${res.stderr}`).toBe(0);
      expect(res.stdout, file).toBe(source);
    }
  });
});

describe('udo migrate for pivots', () => {
  const changed = (): UdoDocument => {
    const board = load('Board');
    const pivot = board.relationships!.labels!.pivot as UdoPivot;
    const columns = pivot.columns!;
    delete columns.pinned_on;
    columns.remark = { ...columns.note!, renamedFrom: 'note' };
    delete columns.note;
    columns.colour = { type: 'string', nullable: true, max: 10 };
    pivot.timestamps = false;
    return board;
  };

  for (const backend of ['laravel', 'laravel-go', 'laravel-rust'] as const) {
    it(`alters the pivot table for an added, dropped and renamed column and timestamps turned off (${backend})`, async () => {
      const { root } = await generateAll(backend);
      const plan = planPivotChanges(readSnapshot(root, 'Board')!, changed(), root);
      expect(plan.warnings).toEqual([]);
      expect(plan.changes.map((c) => c.spec.table)).toEqual(['board_label']);
      const diff = plan.changes[0]!.diff;
      expect(diff.added.map((a) => a.name)).toEqual(['colour']);
      expect(diff.removed.map((a) => a.name)).toEqual(['pinned_on', 'created_at', 'updated_at']);
      expect(diff.renamed.map((r) => `${r.from}->${r.to}`)).toEqual(['note->remark']);
      const actions = await planPivotMigrations(plan.changes, { out: root, backend, now: () => new Date(2026, 0, 3, 3, 4, 5) });
      const written = actions.filter((a) => a.kind === 'WRITE').map((a) => a.contents!).join('\n');
      if (backend === 'laravel') {
        expect(written).toContain("Schema::table('board_label', function (Blueprint $table) {\n            $table->renameColumn('note', 'remark');");
        expect(written).toContain("$table->string('colour')->nullable();");
        expect(written).toContain("$table->dropColumn('created_at');");
        expect(written).toContain("$table->timestamp('created_at')->nullable();");
      } else if (backend === 'laravel-go') {
        expect(written).toContain('table.RenameColumn("note", "remark")');
        expect(written).toContain('table.String("colour").Nullable()');
        expect(written).toContain('table.DropColumn("updated_at")');
        expect(actions.some((a) => a.kind === 'PATCH' && a.path.endsWith('migrations.go'))).toBe(true);
      } else {
        expect(written).toContain('table.rename_column("note", "remark");');
        expect(written).toContain('table.string("colour").nullable();');
        expect(written).toContain('table.drop_column("pinned_on");');
      }
      expect(written).toContain('Board');
      expect(written).not.toContain('BoardLabelsPivot');
      // The order rule reads the pivot's create and alter migrations as any other: the create
      // after both its tables, the alter after the create, and `udo check` finds nothing out of order.
      const dir = join(root, 'database/migrations');
      const ext = backend === 'laravel' ? '.php' : backend === 'laravel-go' ? '.go' : '.rs';
      const migrations = readMigrations(dir, ext, createEmitHelpers(true));
      const create = migrations.find((m) => m.creates.includes('board_label'))!;
      expect([...create.references].sort()).toEqual(['boards', 'labels']);
      const alter = migrations.find((m) => m.alters.includes('board_label'))!;
      expect(alter.creates).toEqual([]);
      expect(alter.unreadable).toEqual([]);
      expect(alter.stem > create.stem).toBe(true);
      for (const parent of ['boards', 'labels']) {
        expect(migrations.find((m) => m.creates.includes(parent))!.stem < create.stem).toBe(true);
      }
      expect(orderProblems(migrations)).toEqual([]);
      if (backend === 'laravel-go') expect(checkGoRegistry(dir, createEmitHelpers(true)).problems).toEqual([]);
    });
  }

  for (const backend of ['laravel', 'laravel-go', 'laravel-rust'] as const) {
    it(`re-emits the pivot's create under --force without a column udo migrate added, and not after a drop (${backend})`, async () => {
      const { root } = await generateAll(backend);
      const at = (n: number) => () => new Date(Date.UTC(2026, 5, 1, 0, 0, n));
      const pivotAction = (plan: PlannedAction[]) => plan.find((a) => a.artifact.endsWith('pivot-migration') && /create_board_label_table/.test(a.path))!;
      // A column added: the alter adds it, so the re-emitted create leaves it out.
      const coloured = load('Board');
      const pivot = coloured.relationships!.labels!.pivot as UdoPivot;
      pivot.columns = { ...pivot.columns, colour: { type: 'string', nullable: true, max: 10 } };
      const added = planPivotChanges(readSnapshot(root, 'Board')!, coloured, root);
      await planPivotMigrations(added.changes, { out: root, backend, now: at(1) });
      writeSnapshot(root, coloured);
      const forced = pivotAction(await planAndGenerate(coloured, { out: root, backend, now: at(2), reactPage: false, force: true }));
      expect(forced.reason).toContain('without colour, which a later migration adds');
      expect(forced.contents).not.toContain('colour');
      // A column dropped: a create rendered from the UDO would make that alter fail.
      const dropped = structuredClone(coloured);
      delete (dropped.relationships!.labels!.pivot as UdoPivot).columns!.note;
      const drop = planPivotChanges(readSnapshot(root, 'Board')!, dropped, root);
      await planPivotMigrations(drop.changes, { out: root, backend, now: at(3) });
      writeSnapshot(root, dropped);
      const skipped = pivotAction(await planAndGenerate(dropped, { out: root, backend, now: at(4), reactPage: false, force: true }));
      expect(skipped.kind).toBe('SKIP-MIGRATION-PRESENT');
      expect(skipped.reason).toContain('Not re-emitted (--force)');
    });
  }

  it('adds the timestamps of a pivot that turns them on, and leaves an unchanged pivot alone', async () => {
    const { root } = await generateAll('laravel');
    const author = load('Author');
    expect(planPivotChanges(readSnapshot(root, 'Author')!, author, root).changes).toEqual([]);
    (author.relationships!.follows!.pivot as UdoPivot).timestamps = true;
    const plan = planPivotChanges(readSnapshot(root, 'Author')!, author, root);
    expect(plan.changes[0]!.diff.added.map((a) => `${a.name} ${a.field.type}`)).toEqual(['created_at timestamp', 'updated_at timestamp']);
  });

  /** Label declaring Board's board_label pivot too, as its snapshot holds it, with Board's columns. */
  const twoSided = async (): Promise<{ root: string; label: UdoDocument }> => {
    const { root } = await generateAll('laravel');
    const board = load('Board');
    const pivot = structuredClone(board.relationships!.labels!.pivot as UdoPivot);
    const label: UdoDocument = { ...load('Label'), relationships: { boards: { type: 'belongsToMany', model: 'Board', pivot } } };
    writeSnapshot(root, label);
    return { root, label };
  };
  const withColour = (doc: UdoDocument, relation: string): UdoDocument => {
    const next = structuredClone(doc);
    const pivot = next.relationships![relation]!.pivot as UdoPivot;
    pivot.columns = { ...pivot.columns, colour: { type: 'string', nullable: true, max: 10 } };
    return next;
  };

  it('writes one alter when both sides declare the pivot, from the side first by name', async () => {
    const { root, label } = await twoSided();
    const board = planPivotChanges(readSnapshot(root, 'Board')!, withColour(load('Board'), 'labels'), root);
    expect(board.changes.map((c) => c.spec.table)).toEqual(['board_label']);
    expect(board.warnings).toEqual([]);
    expect(board.held).toEqual([]);
    // udo migrate on Board writes the alter and its snapshot with the change; Label's then defers to it.
    await planPivotMigrations(board.changes, { out: root, backend: 'laravel', now: () => new Date(2026, 0, 3, 3, 4, 5) });
    writeSnapshot(root, withColour(load('Board'), 'labels'));
    const other = planPivotChanges(label, withColour(label, 'boards'), root);
    expect(other.changes).toEqual([]);
    expect(other.held).toEqual([]);
    expect(other.warnings).toEqual([
      'Label.boards: pivot board_label adds colour; Board declares the table too, so its alter is written by `udo migrate` on Board (altered through Board), not here.',
    ]);
  });

  it('in a batch, plans both sides of a pivot by name, so the second defers to the first\'s alter in the same run', async () => {
    const { root, label } = await twoSided();
    const board = withColour(load('Board'), 'labels');
    const labelNow = withColour(label, 'boards');
    const none = { added: [], renamed: [], removed: [], changed: [] };
    // Label is handed over first (as foreign-key order might), and still defers to Board.
    const { plans, errors } = planPivotBatch(
      [
        { doc: labelNow, snapshot: label, diff: none },
        { doc: board, snapshot: readSnapshot(root, 'Board')!, diff: none },
      ],
      root,
    );
    expect(errors).toEqual([]);
    expect(plans.get('Board')!.changes.map((c) => c.spec.table)).toEqual(['board_label']);
    expect(plans.get('Label')!.changes).toEqual([]);
    expect(plans.get('Label')!.held).toEqual([]);
    expect(plans.get('Label')!.warnings).toEqual([
      'Label.boards: pivot board_label adds colour; Board declares the table too, so its alter is written by `udo migrate` on Board (altered through Board), not here.',
    ]);
    // Alone, Label's change is held until Board's snapshot has it.
    expect(planPivotChanges(label, labelNow, root).held).toEqual([{ relation: 'boards', previous: 'boards' }]);
  });

  it('holds a pivot change the side that writes its alters has not made, and keeps it out of the snapshot', async () => {
    // Only Label adds colour; Board, which writes board_label's alters, does not.
    const { root, label } = await twoSided();
    const next = withColour(label, 'boards');
    const plan = planPivotChanges(label, next, root);
    expect(plan.changes).toEqual([]);
    expect(plan.held).toEqual([{ relation: 'boards', previous: 'boards' }]);
    expect(plan.warnings).toEqual([
      'Label.boards: pivot board_label adds colour, but this is not migrated: Board declares the table too and writes its alters, and Board\'s snapshot does not have this change. ' +
        'If Board\'s UDO makes the same change, run `udo migrate` on Board first and then on Label again; if not, make both sides declare the same pivot columns (`udo gen` names where they differ). ' +
        "Label's snapshot keeps the pivot as it was until then.",
    ]);
    // The snapshot written after the run keeps the pivot as it was, so the change is planned again.
    const after = snapshotAfter({ ...next, softDeletes: true }, label, plan);
    expect(after.relationships).toEqual(label.relationships);
    expect(after.softDeletes).toBe(true);
    expect(planPivotChanges(after, next, root).held).toHaveLength(1);
    // Board's run, which does not have the change, writes nothing for it either.
    expect(planPivotChanges(readSnapshot(root, 'Board')!, load('Board'), root).changes).toEqual([]);
    // Once Board makes and migrates the same change, Label's run defers to it.
    const board = planPivotChanges(readSnapshot(root, 'Board')!, withColour(load('Board'), 'labels'), root);
    await planPivotMigrations(board.changes, { out: root, backend: 'laravel', now: () => new Date(2026, 0, 3, 3, 4, 5) });
    writeSnapshot(root, withColour(load('Board'), 'labels'));
    const agreed = planPivotChanges(after, next, root);
    expect(agreed.held).toEqual([]);
    expect(agreed.warnings[0]).toContain('(altered through Board)');
  });

  it('holds a change the owning side declared from its first generation on a table the other side created, until a migration makes it', async () => {
    // Board's snapshot has had colour from the start, but board_label was created without it,
    // so Board's udo migrate will never alter it: Label's change is not deferred to Board.
    const { root, label } = await twoSided();
    writeSnapshot(root, withColour(load('Board'), 'labels'));
    const next = withColour(label, 'boards');
    const plan = planPivotChanges(label, next, root);
    expect(plan.changes).toEqual([]);
    expect(plan.held).toEqual([{ relation: 'boards', previous: 'boards' }]);
    expect(plan.warnings).toEqual([
      "Label.boards: pivot board_label adds colour, but this is not migrated: Board declares the table too and writes its alters, and no migration of board_label has this change, while Board's snapshot already does (declared from its first generation), so its `udo migrate` will not write it. " +
        "Write that migration yourself; Label's snapshot keeps the pivot as it was until a migration has the change.",
    ]);
    // A migration of the developer's own that adds the column: Label's change is then done with.
    writeFileSync(
      join(root, 'database/migrations/2026_01_09_000000_add_colour_to_board_label.php'),
      "<?php\n\nSchema::table('board_label', function (Blueprint $table) {\n    $table->string('colour')->nullable();\n});\n",
    );
    const migrated = planPivotChanges(label, next, root);
    expect(migrated.held).toEqual([]);
    expect(migrated.warnings[0]).toContain('(altered through Board)');
  });

  it('writes the snapshot after any warning, keeping a held pivot as it was, so no other warning is reported twice', async () => {
    const { root, label } = await twoSided();
    // Label holds a colour Board has not made, and drops a relation whose table stays.
    const withNotes: UdoDocument = {
      ...label,
      relationships: { ...label.relationships, notes: { type: 'belongsToMany', model: 'Note', pivot: { table: 'board_note' } } },
    };
    const next = withColour(label, 'boards');
    const plan = planPivotChanges(withNotes, next, root);
    expect(plan.held).toHaveLength(1);
    expect(plan.warnings).toHaveLength(2);
    expect(plan.warnings[1]).toContain('Label.notes: the relation is gone from the UDO');
    const written = snapshotWithoutMigration(next, withNotes, plan)!;
    expect(written.relationships).toEqual(label.relationships);
    // The next run holds the colour again, but the dropped relation is done with.
    const again = planPivotChanges(written, next, root);
    expect(again.held).toHaveLength(1);
    expect(again.warnings).toHaveLength(1);
    expect(snapshotWithoutMigration(next, next, { changes: [], warnings: [], held: [] })).toBeNull();
  });

  it('matches a pivot by its table, so a renamed relation keeps its column changes, and reports a dropped one', async () => {
    const { root } = await generateAll('laravel');
    const board = withColour(load('Board'), 'labels');
    const { labels, ...rest } = board.relationships!;
    const renamed = { ...board, relationships: { ...rest, tags: labels! }, controller: { mode: 'auto' as const } };
    const plan = planPivotChanges(readSnapshot(root, 'Board')!, renamed, root);
    expect(plan.changes.map((c) => `${c.spec.relation} ${c.spec.table} +${c.diff.added.map((a) => a.name).join(',')}`)).toEqual([
      'tags board_label +colour',
    ]);
    const dropped = planPivotChanges(readSnapshot(root, 'Board')!, { ...board, relationships: rest, controller: { mode: 'auto' as const } }, root);
    expect(dropped.changes).toEqual([]);
    expect(dropped.warnings).toEqual([
      'Board.labels: the relation is gone from the UDO, and udo migrate does not drop its pivot table board_label; drop it with a migration of your own once nothing uses it.',
    ]);
  });

  it('names the column changes made with a key change, which it leaves to the hand-written migration', async () => {
    const { root } = await generateAll('laravel');
    const author = load('Author');
    const pivot = author.relationships!.follows!.pivot as UdoPivot;
    pivot.relatedPivotKey = 'author_followed_id';
    pivot.columns = { ...pivot.columns, since: { type: 'date', nullable: true } };
    const plan = planPivotChanges(readSnapshot(root, 'Author')!, author, root);
    expect(plan.changes).toEqual([]);
    expect(plan.warnings[0]).toMatch(/write that migration by hand\. The same edit adds since, which udo migrate leaves to that migration too\.$/);
  });

  it('warns when the two sides of a pivot do not name its keys as each other\'s mirror image', async () => {
    const { root } = await generateAll('laravel');
    const label: UdoDocument = {
      ...load('Label'),
      relationships: { boards: { type: 'belongsToMany', model: 'Board', pivot: { table: 'board_label', foreignPivotKey: 'tag_id' } } },
    };
    const plan = await planAndGenerate(label, { out: root, backend: 'laravel', now: NOW, reactPage: false });
    expect(plan.map((a) => a.warning).filter(Boolean).join('\n')).toContain(
      'board_label: Label.boards names its keys tag_id, board_id and Board.labels names them board_id, label_id, but each side names its own key first, so the two must be the same pair swapped',
    );
    const mirrored: UdoDocument = { ...load('Label'), relationships: { boards: { type: 'belongsToMany', model: 'Board', pivot: 'board_label' } } };
    const fine = await planAndGenerate(mirrored, { out: root, backend: 'laravel', now: NOW, reactPage: false });
    expect(fine.map((a) => a.warning ?? '').join('\n')).not.toContain('names its keys');
  });

  it('reports a renamed pivot table or key instead of migrating it, and skips a pivot not yet created', async () => {
    const { root } = await generateAll('laravel');
    const author = load('Author');
    (author.relationships!.follows!.pivot as UdoPivot).relatedPivotKey = 'author_followed_id';
    const plan = planPivotChanges(readSnapshot(root, 'Author')!, author, root);
    expect(plan.changes).toEqual([]);
    expect(plan.warnings[0]).toMatch(/Author\.follows: the pivot's table or keys changed .*write that migration by hand/);
    // Before the pivot's create migration exists there is nothing to alter.
    const fresh = skeleton('laravel');
    await planAndGenerate(load('Board'), { out: fresh, backend: 'laravel', now: NOW, reactPage: false });
    expect(planPivotChanges(readSnapshot(fresh, 'Board')!, changed(), fresh).changes).toEqual([]);
  });
});

describe('relation writes beside the reads work (paginate, search, exclusive groups, scopes, route parameters)', () => {
  /** Board with a custom table whose singular Laravel irregularises, searched, scoped and with an exclusive group. */
  const board = (): UdoDocument => {
    const doc = load('Board');
    return {
      ...doc,
      table: 'media',
      fields: {
        ...doc.fields,
        colour: { type: 'string', nullable: true, max: 20 },
        pattern: { type: 'string', nullable: true, max: 20 },
      },
      exclusive: [{ columns: ['colour', 'pattern'] }],
      controller: { mode: 'auto', eagerLoad: ['labels', 'authors', 'notes'], search: ['name'], scopes: ['pinned'] },
    } as UdoDocument;
  };

  async function generateBoard(backend: string): Promise<string> {
    const root = skeleton(backend);
    for (const doc of [load('Note'), load('Author'), load('Label'), board(), load('Shelf'), load('Note')]) {
      await planAndGenerate(doc, { out: root, backend, now: NOW, reactPage: false });
    }
    return root;
  }

  it('PHP: names the bound model and the relation routes by Laravel\'s singular, and keeps scopes and search beside the owned eager loads', async () => {
    const php = await renderControllerBase(board(), CONFIG);
    expect(php).toContain('public function syncLabels(\\Illuminate\\Http\\Request $request, Board $medium): \\Illuminate\\Http\\JsonResponse');
    expect(php).toContain('            $fresh = clone $medium;');
    expect(php).toContain("        $this->udoApplyScopes($query, ['pinned']);\n        $query->with([\n            'labels' => fn ($query) => $this->udoOwnRelated($query),");
    expect(php).toContain("$search = request()->query('q');");
    const routes = injectRoutes('<?php\n', board(), CONFIG).contents;
    expect(routes).toContain("Route::put('media/{medium}/labels', [BoardController::class, 'syncLabels']);");
    // Lines an earlier version wrote with its own singular are recognised and replaced, not repeated.
    const old = routes.replace(/\{medium\}/g, '{media}');
    const again = injectRoutes(old, board(), CONFIG).contents;
    expect(again).not.toContain('{media}');
    expect(again.match(/syncLabels/g)).toHaveLength(1);
    const request = await renderFormRequest(board(), CONFIG);
    expect(request).toContain('protected function existsRelatedItem(');
    expect(request).toContain('protected function exclusiveOnUpdate(');
    expect(request).toContain("$stored = $this->route('medium');");
  });

  it('laravel-go: validates an update into a form that holds the stored row and the relation fields', async () => {
    const root = await generateBoard('laravel-go');
    const forms = readFileSync(join(root, 'handlers/media/forms_udo.go'), 'utf8');
    expect(forms).toMatch(/\tNoteIDs +validation\.Sometimes\[\[\]int64\]/);
    expect(forms).toContain('\tstored *models.Board');
    const handlers = readFileSync(join(root, 'handlers/media/media_udo.go'), 'utf8');
    expect(handlers).toContain('\tform := UpdateBoard{stored: &row}\n\tif err := r.ValidateInto(&form); err != nil {\n\t\treturn udogen.InvalidIn(err,');
    expect(handlers).toContain('\troute.Put("/media/{medium}/labels", udoAction(&Override.SyncLabels, udoSyncLabels))');
  });

  it('laravel-rust: validates an update against the stored row with the user in scope, and reads the eager loads\' user beside the search term', async () => {
    const root = await generateBoard('laravel-rust');
    const handlers = readFileSync(join(root, 'src/http/handlers/generated/media.rs'), 'utf8');
    expect(handlers).toContain('wire::validate_update_as(&request, Some(tenant), stored, user).await?');
    expect(handlers).toContain('    let term = wire::search_term(&request);');
    expect(handlers).toContain('    query = query.with(Board::notes.query(wire::related_own(Some(tenant), user)));');
    expect(readFileSync(join(root, 'src/udo/runtime.rs'), 'utf8')).toContain('pub async fn validate_update_as<T>(');
  });
});
