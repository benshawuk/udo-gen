import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planAndGenerate, type PlannedAction } from '../../src/generate/index.js';
import { checkProject } from '../../src/generate/check.js';
import { createsTable, mentionsTable } from '../../src/generate/pivot-migration.js';
import { buildModelTypes } from '../../src/generate/model-types.js';
import { renderModelBase, renderPivotClass } from '../../src/generate/model-base.js';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import type { UdoDocument, UdoPivot, UdoRelationship } from '../../src/types.js';
import { pivotDocument, pivotSpec, pivotUniqueName } from '../../src/utils/pivot.js';

/**
 * Pivot columns on a belongsToMany (docs/specs/01-pivot-tables.md): what the
 * schema and the semantic checks accept, the pivot type, the Laravel model
 * base and Pivot class, and the create-once pivot migration on every backend,
 * written once both of its tables exist whatever order the UDOs are
 * generated in. The live suites (tests/backends/*) run the result on
 * PostgreSQL and MariaDB.
 */

const NOW = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5));

const tags: UdoRelationship = {
  type: 'belongsToMany',
  model: 'Tag',
  pivot: {
    table: 'project_tag',
    columns: {
      role: { type: 'string', values: ['lead', 'member'], default: 'member' },
      added_on: { type: 'date' },
      pinned: { type: 'boolean', default: false },
    },
    timestamps: true,
  },
};

const project = (rel: UdoRelationship = tags): UdoDocument => ({
  udoVersion: 1,
  resource: 'Project',
  fields: { name: { type: 'string', required: true } },
  relationships: { tags: rel },
});

const tag = (rel?: UdoRelationship): UdoDocument => ({
  udoVersion: 1,
  resource: 'Tag',
  fields: { name: { type: 'string', required: true } },
  ...(rel ? { relationships: { projects: rel } } : {}),
});

function problems(doc: unknown): string[] {
  const result = validateDocument('/x/Project.udo.json', doc);
  return result.ok ? [] : result.errors;
}

function skeleton(backend: string): string {
  const root = mkdtempSync(join(tmpdir(), `udo-pivot-${backend}-`));
  const write = (rel: string, contents: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), contents);
  };
  write('udo/config.json', '{}\n');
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

const gen = (doc: UdoDocument, root: string, backend: string, at = NOW, force = false) =>
  planAndGenerate(doc, { out: root, backend, now: at, reactPage: false, force });

const pivotActions = (plan: PlannedAction[]) => plan.filter((a) => /pivot-migration$/.test(a.artifact));
const migrations = (root: string) => readdirSync(join(root, 'database/migrations')).sort();

describe('pivot columns: the schema and the semantic checks', () => {
  it('accepts the object form and keeps the string form', () => {
    expect(problems(project())).toEqual([]);
    expect(problems(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }))).toEqual([]);
    expect(problems(project({ type: 'belongsToMany', model: 'Tag', pivot: { migration: false } }))).toEqual([]);
  });

  it('refuses a foreignId column, an unknown key, a clash with a key and a reserved name', () => {
    const rel = (columns: object, extra: object = {}): UdoRelationship =>
      ({ type: 'belongsToMany', model: 'Tag', pivot: { columns, ...extra } }) as UdoRelationship;
    expect(problems(project(rel({ user_id: { type: 'foreignId' } }))).join('\n')).toMatch(/\/relationships\/tags\/pivot/);
    expect(problems(project(rel({}, { onDelete: 'cascade' }))).join('\n')).toMatch(/unknown property: 'onDelete'/);
    expect(problems(project(rel({}, { sync: ['upsert'] }))).join('\n')).toMatch(/\/relationships\/tags\/pivot\/sync\/0/);
    expect(problems(project(rel({ tag_id: { type: 'integer' } })))).toEqual([
      "/relationships/tags/pivot/columns/tag_id: 'tag_id' is already a key of the pivot",
    ]);
    expect(problems(project(rel({ created_at: { type: 'timestamp' } })))).toEqual([
      "/relationships/tags/pivot/columns/created_at: 'created_at' is reserved on a pivot row; declare timestamps: true instead",
    ]);
    expect(problems(project(rel({ id: { type: 'integer' } })))[0]).toMatch(/'id' is reserved/);
    expect(problems(project(rel({ secret: { type: 'string', hidden: true } })))).toEqual([
      '/relationships/tags/pivot/columns/secret/hidden: a pivot column cannot have hidden',
    ]);
  });

  it('refuses a cast on a pivot column, which only the Laravel backend could apply', () => {
    const rel: UdoRelationship = { type: 'belongsToMany', model: 'Tag', pivot: { columns: { note: { type: 'text', cast: 'encrypted' } } } };
    expect(problems(project(rel))).toEqual([
      '/relationships/tags/pivot/columns/note/cast: a pivot column cannot have cast: only the Laravel backend could apply it, so the Go and Rust backends would send and store a different value; give the column its type and nothing more',
    ]);
  });

  it('refuses pivot columns on a model related to itself, and the object form off a belongsToMany', () => {
    const self: UdoDocument = {
      udoVersion: 1,
      resource: 'User',
      fields: { name: { type: 'string' } },
      relationships: { friends: { type: 'belongsToMany', model: 'User', pivot: { timestamps: true } } },
    };
    expect(problems(self)[0]).toMatch(/a model related to itself needs both pivot keys named, and different/);
    const keyed = structuredClone(self);
    (keyed.relationships!.friends!.pivot as UdoPivot).foreignPivotKey = 'user_id';
    (keyed.relationships!.friends!.pivot as UdoPivot).relatedPivotKey = 'friend_id';
    expect(problems(keyed)).toEqual([]);
    const same = structuredClone(keyed);
    (same.relationships!.friends!.pivot as UdoPivot).relatedPivotKey = 'user_id';
    expect(problems(same)[0]).toMatch(/needs both pivot keys named, and different/);
    expect(problems(project({ type: 'hasMany', model: 'Tag', pivot: { table: 'x' } }))).toEqual([
      '/relationships/tags/pivot: only a belongsToMany has a pivot',
    ]);
  });
});

describe('pivot columns: the model types', () => {
  it('types the pivot object: keys, declared columns as fields are typed, then the timestamps', () => {
    const rel = buildModelTypes(project()).relations.find((r) => r.key === 'tags')!;
    expect(rel.ts).toBe(
      "(TagRelated & { pivot: { project_id: number; tag_id: number; role: 'lead' | 'member'; added_on: DayString; pinned: boolean; created_at: InstantString; updated_at: InstantString } })[]",
    );
    expect(buildModelTypes(project()).wireAliases).toEqual(['DayString', 'InstantString']);
  });

  it('keeps a bare pivot to its two keys', () => {
    const rel = buildModelTypes(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' })).relations[0]!;
    expect(rel.ts).toBe('(TagRelated & { pivot: { project_id: number; tag_id: number } })[]');
  });
});

describe('pivot columns: the Laravel model base and Pivot class', () => {
  it('loads the pivot through its Pivot class, with its columns and timestamps', async () => {
    const base = await renderModelBase(project());
    expect(base).toContain(
      "        return $this->belongsToMany(\\App\\Models\\Tag::class, 'project_tag')\n" +
        '            ->using(\\App\\Models\\Generated\\ProjectTagsPivot::class)\n' +
        "            ->withPivot('role', 'added_on', 'pinned')\n" +
        '            ->withTimestamps();\n',
    );
  });

  it('leaves a bare pivot as it was, and a pivot without a table to Laravel', async () => {
    expect(await renderModelBase(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }))).toContain(
      "return $this->belongsToMany(\\App\\Models\\Tag::class, 'project_tag');",
    );
    expect(await renderModelBase(project({ type: 'belongsToMany', model: 'Tag', pivot: { timestamps: true } }))).toContain(
      'return $this->belongsToMany(\\App\\Models\\Tag::class)\n            ->using(\\App\\Models\\Generated\\ProjectTagsPivot::class)\n            ->withTimestamps();',
    );
  });

  it('casts every pivot column as a model field of its type is cast', () => {
    const php = renderPivotClass(pivotSpec(project(), 'tags', tags));
    expect(php).toContain('class ProjectTagsPivot extends Pivot');
    expect(php).toContain("protected $table = 'project_tag';");
    expect(php).toContain(
      "        'project_id' => 'integer',\n        'tag_id' => 'integer',\n        'added_on' => 'App\\Casts\\UdoDay',\n" +
        "        'pinned' => 'boolean',\n        'created_at' => 'datetime',\n        'updated_at' => 'datetime',\n",
    );
    expect(php).not.toMatch(/[\u2013\u2014]/);
  });

  it('writes the Pivot class and the day cast with the model', async () => {
    const root = skeleton('laravel');
    const plan = await gen(project(), root, 'laravel');
    expect(plan.find((a) => a.artifact === 'pivot-class')?.path).toBe(join(root, 'app/Models/Generated/ProjectTagsPivot.php'));
    expect(plan.find((a) => a.artifact === 'day-cast')?.kind).toBe('WRITE');
  });
});

describe('pivot migrations: written once both tables exist, in any order', () => {
  for (const [backend, ext] of [
    ['laravel', '.php'],
    ['laravel-go', '.go'],
    ['laravel-rust', '.rs'],
  ] as const) {
    it(`${backend}: waits for the second table, then stamps the pivot a second after the later one`, async () => {
      const root = skeleton(backend);
      const first = await gen(project(), root, backend);
      expect(pivotActions(first).map((a) => a.kind)).toEqual(['SKIP-PIVOT-PENDING']);
      expect(pivotActions(first)[0]!.reason).toMatch(
        /^pivot project_tag: no create migration for tags yet; the first udo gen run that finds both writes it \(generate Tag\)\. .*"migration": false/,
      );
      // Tag declares the relation bare; the pivot's columns come from Project's declaration.
      const second = await gen(tag({ type: 'belongsToMany', model: 'Project', pivot: 'project_tag' }), root, backend, () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
      const written = pivotActions(second).find((a) => a.kind === 'WRITE')!;
      expect(written.path.endsWith(`2026_01_02_030901_create_project_tag_table${ext}`)).toBe(true);
      expect(written.contents).toMatch(/role/);
      expect(written.contents).toMatch(/added_on/);
      expect(written.contents).toMatch(/project_tag_project_id_tag_id_unique/);
      expect(written.contents).not.toMatch(/table\.id\(\)|table->id\(\)|table\.ID\(\)/);
      expect(written.contents).not.toMatch(/[\u2013\u2014]/);
      // A third run finds it there.
      const again = await gen(project(), root, backend, () => new Date(Date.UTC(2026, 0, 2, 3, 10, 0)));
      expect(pivotActions(again).map((a) => a.kind)).toEqual(['SKIP-MIGRATION-PRESENT']);
      expect(migrations(root).filter((f) => f.includes('project_tag'))).toHaveLength(1);
    });

    it(`${backend}: gives the same file whichever endpoint is generated first`, async () => {
      const root = skeleton(backend);
      await gen(tag(), root, backend);
      const plan = await gen(project(), root, backend, () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
      const written = pivotActions(plan).find((a) => a.kind === 'WRITE')!;
      expect(written.path.endsWith(`2026_01_02_030901_create_project_tag_table${ext}`)).toBe(true);
    });
  }

  it('laravel-go: registers the pivot in migrations.All', async () => {
    const root = skeleton('laravel-go');
    await gen(tag(), root, 'laravel-go');
    await gen(project(), root, 'laravel-go', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
    const registry = readFileSync(join(root, 'database/migrations/migrations.go'), 'utf8');
    expect(registry).toContain('{Name: "2026_01_02_030901_create_project_tag_table", Run: createProjectTagTable},');
    const model = readFileSync(join(root, 'models/project_udo.go'), 'utf8');
    expect(model).toContain('type ProjectTagsPivot struct {');
    expect(model).toContain('\tPivot ProjectTagsPivot `json:"pivot" model:"join"`');
    expect(model).toContain('\to.Raw("added_on", udogen.Day(m.AddedOn))');
  });

  it('laravel-rust: loads the pivot columns into a join row', async () => {
    const root = skeleton('laravel-rust');
    await gen(project(), root, 'laravel-rust');
    const model = readFileSync(join(root, 'src/models/generated/project.rs'), 'utf8');
    expect(model).toContain('pub tags: BelongsToMany<Tag, ProjectTagsPivot>,');
    expect(model).toContain('#[join_row(table = "project_tag")]\npub struct ProjectTagsPivot {\n    #[default]\n    pub role: String,');
    expect(model).toContain('        data.insert("added_on".into(), wire::day(&self.added_on));');
  });

  it('moves past a migration already at that second', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }), root, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
    expect(migrations(root)).toContain('2026_01_02_030901_create_project_tag_table.php');

    const other = skeleton('laravel');
    await gen(tag(), other, 'laravel');
    writeFileSync(join(other, 'database/migrations/2026_01_02_030901_add_colour_to_tags_table.php'), '<?php\n');
    await gen(project(), other, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
    // The create migration goes after the newest migration there, and the pivot after it.
    expect(migrations(other)).toContain('2026_01_02_030902_create_projects_table.php');
    expect(migrations(other)).toContain('2026_01_02_030903_create_project_tag_table.php');
  });

  it('writes nothing for a table made by hand, inside another migration, owned by a resource, or opted out', async () => {
    const cases: [string, (root: string) => void, UdoRelationship, RegExp][] = [
      ['a create migration by name', (root) => writeFileSync(join(root, 'database/migrations/2020_01_01_000000_create_project_tag_table.php'), '<?php\n'), tags, /existing create migration found/],
      [
        'a Schema::create inside another migration',
        (root) => writeFileSync(join(root, 'database/migrations/2020_01_01_000000_create_lookup_tables.php'), "<?php\nSchema::create('project_tag', fn () => null);\n"),
        tags,
        /created by database\/migrations\/2020_01_01_000000_create_lookup_tables\.php/,
      ],
      [
        'a resource UDO owning the table',
        (root) => writeFileSync(join(root, 'udo/.snapshots/ProjectTag.snapshot.json'), JSON.stringify({ udoVersion: 1, resource: 'ProjectTag', table: 'project_tag', fields: {} })),
        tags,
        /the ProjectTag UDO owns the table as a resource/,
      ],
      ['migration: false', () => undefined, { ...tags, pivot: { ...(tags.pivot as object), migration: false } }, /migration: false in UDO/],
    ];
    for (const [what, arrange, rel, reason] of cases) {
      const root = skeleton('laravel');
      mkdirSync(join(root, 'udo/.snapshots'), { recursive: true });
      await gen(tag(), root, 'laravel');
      arrange(root);
      const plan = await gen(project(rel), root, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
      const actions = pivotActions(plan);
      expect(actions.map((a) => a.kind), what).not.toContain('WRITE');
      expect(actions[0]?.reason, what).toMatch(reason);
    }
  });

  it('--force re-emits its own pivot migration in place, never a hand-written one', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project(), root, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
    const forced = await gen(project(), root, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 20, 0)), true);
    expect(pivotActions(forced)[0]?.reason).toMatch(/Re-emitted in place/);

    const hand = skeleton('laravel');
    await gen(tag(), hand, 'laravel');
    writeFileSync(join(hand, 'database/migrations/2020_01_01_000000_create_project_tag_table.php'), '<?php // mine\n');
    const plan = await gen(project(), hand, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)), true);
    expect(pivotActions(plan).map((a) => a.kind)).toEqual(['SKIP-MIGRATION-PRESENT']);
    expect(readFileSync(join(hand, 'database/migrations/2020_01_01_000000_create_project_tag_table.php'), 'utf8')).toBe('<?php // mine\n');
  });

  it('names the unique index and long foreign keys to fit 63 characters', async () => {
    const long = project({ ...tags, pivot: { ...(tags.pivot as object), table: 'project_tag_assignments_for_quarterly_planning_reviews' } });
    const spec = pivotSpec(long, 'tags', long.relationships!.tags!);
    expect(pivotUniqueName(spec).length).toBeLessThanOrEqual(63);
    expect(pivotDocument(spec).indexes![0]!.name).toBe(pivotUniqueName(spec));
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    const plan = await gen(long, root, 'laravel', () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0)));
    const php = pivotActions(plan).find((a) => a.kind === 'WRITE')!.contents!;
    for (const name of php.matchAll(/'([a-z0-9_]+_(?:unique|foreign|[0-9a-f]{8}))'/g)) expect(name[1]!.length).toBeLessThanOrEqual(63);
    expect(php).toMatch(/\$table->foreign\('project_id', '[a-z0-9_]+'\)->references\('id'\)->on\('projects'\)->onDelete\('cascade'\);/);
  });
});

const LATER = () => new Date(Date.UTC(2026, 0, 2, 3, 9, 0));
/** What udo gen would have written for the pivot, had nothing stopped it. */
const OURS = '2026_01_02_030901_create_project_tag_table';

function put(root: string, rel: string, contents: string): void {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), contents);
}

/** Tag generated, a hand-made file put in place, then Project with its pivot: the run that would write it. */
async function arrangeThenProject(backend: string, files: Record<string, string>, rel: UdoRelationship = tags) {
  const root = skeleton(backend);
  await gen(tag(), root, backend);
  for (const [path, contents] of Object.entries(files)) put(root, path, contents);
  const plan = await gen(project(rel), root, backend, LATER);
  return { root, actions: pivotActions(plan) };
}

const confirmed = (rel: UdoRelationship = tags): UdoRelationship => ({ ...rel, pivot: { ...(rel.pivot as object), migration: true } });

describe('pivot migrations: never a second create table in an existing app', () => {
  const made: Record<string, [string, Record<string, string>, 'SKIP-MIGRATION-PRESENT' | 'SKIP-PIVOT-UNCONFIRMED', RegExp][]> = {
    laravel: [
      [
        'Schema::connection()->create',
        { 'database/migrations/2020_01_01_000000_create_lookup_tables.php': "<?php\nSchema::connection('mysql')->create('project_tag', function (Blueprint $table) {});\n" },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/migrations\/2020_01_01_000000_create_lookup_tables\.php/,
      ],
      [
        'extra whitespace',
        { 'database/migrations/2020_01_01_000000_make_pivots.php': "<?php\nSchema::create(  'project_tag' , function (Blueprint $table) {});\n" },
        'SKIP-MIGRATION-PRESENT',
        /created by/,
      ],
      [
        'a constant table name',
        { 'database/migrations/2020_01_01_000000_make_pivots.php': "<?php\nreturn new class extends Migration {\n    private const TABLE = 'project_tag';\n    public function up(): void { Schema::create(self::TABLE, fn () => null); }\n};\n" },
        'SKIP-PIVOT-UNCONFIRMED',
        /make_pivots\.php mentions the table/,
      ],
      [
        'a table name in a property',
        { 'database/migrations/2020_01_01_000000_make_pivots.php': "<?php\nreturn new class extends Migration {\n    protected $table = \"project_tag\";\n    public function up(): void { Schema::create($this->table, fn () => null); }\n};\n" },
        'SKIP-PIVOT-UNCONFIRMED',
        /mentions the table/,
      ],
      [
        'a rename into the table',
        { 'database/migrations/2020_01_01_000000_rename_project_tags.php': "<?php\nSchema::rename('project_tags', 'project_tag');\n" },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/migrations\/2020_01_01_000000_rename_project_tags\.php/,
      ],
      [
        'raw SQL',
        { 'database/migrations/2020_01_01_000000_raw.php': "<?php\nDB::statement('CREATE TABLE IF NOT EXISTS `project_tag` (project_id bigint unsigned not null)');\n" },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/migrations\/2020_01_01_000000_raw\.php/,
      ],
      [
        'a subfolder of database/migrations',
        { 'database/migrations/legacy/2020_01_01_000000_create_project_tag_table.php': '<?php\n' },
        'SKIP-MIGRATION-PRESENT',
        /existing create migration found/,
      ],
      [
        'a directory loaded with loadMigrationsFrom',
        {
          'app/Providers/AppServiceProvider.php': "<?php\nclass AppServiceProvider extends ServiceProvider\n{\n    public function boot(): void\n    {\n        $this->loadMigrationsFrom(database_path('legacy'));\n    }\n}\n",
          'database/legacy/2020_01_01_000000_make_pivots.php': "<?php\nSchema::create('project_tag', fn () => null);\n",
        },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/legacy\/2020_01_01_000000_make_pivots\.php/,
      ],
    ],
    'laravel-go': [
      [
        'another receiver and extra whitespace',
        { 'database/migrations/2020_01_01_000000_make_pivots.go': 'package migrations\n\nfunc makePivots(ctx context.Context) error {\n\treturn s.Create(ctx,   "project_tag", func(table *schema.Blueprint) {})\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/migrations\/2020_01_01_000000_make_pivots\.go/,
      ],
      [
        'a constant table name',
        { 'database/migrations/2020_01_01_000000_make_pivots.go': 'package migrations\n\nconst pivotTable = "project_tag"\n\nfunc makePivots(ctx context.Context) error {\n\treturn schema.Create(ctx, pivotTable, func(table *schema.Blueprint) {})\n}\n' },
        'SKIP-PIVOT-UNCONFIRMED',
        /mentions the table/,
      ],
      [
        'a rename into the table',
        { 'database/migrations/2020_01_01_000000_rename_project_tags.go': 'package migrations\n\nfunc renameProjectTags(ctx context.Context) error {\n\treturn schema.Rename(ctx, "project_tags", "project_tag")\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by/,
      ],
      [
        'raw SQL',
        { 'database/migrations/2020_01_01_000000_raw.go': 'package migrations\n\nfunc raw(ctx context.Context) error {\n\t_, err := db.Exec(ctx, "CREATE TABLE project_tag (project_id BIGINT NOT NULL)")\n\treturn err\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by/,
      ],
      [
        'a subfolder of database/migrations',
        { 'database/migrations/legacy/2020_01_01_000000_create_project_tag_table.go': 'package legacy\n' },
        'SKIP-MIGRATION-PRESENT',
        /existing create migration found/,
      ],
    ],
    'laravel-rust': [
      [
        'extra whitespace across lines',
        { 'database/migrations/2020_01_01_000000_make_pivots.rs': 'pub async fn migrate(tx: &mut AnyTransaction<\'_>) -> laravel::Result<()> {\n    tx.schema()\n        .create(\n            "project_tag",\n            |table| {},\n        )\n        .await\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by database\/migrations\/2020_01_01_000000_make_pivots\.rs/,
      ],
      [
        'a constant table name',
        { 'database/migrations/2020_01_01_000000_make_pivots.rs': 'const TABLE: &str = "project_tag";\n\npub async fn migrate(tx: &mut AnyTransaction<\'_>) -> laravel::Result<()> {\n    tx.schema().create(TABLE, |table| {}).await\n}\n' },
        'SKIP-PIVOT-UNCONFIRMED',
        /mentions the table/,
      ],
      [
        'a rename into the table',
        { 'database/migrations/2020_01_01_000000_rename_project_tags.rs': 'pub async fn migrate(tx: &mut AnyTransaction<\'_>) -> laravel::Result<()> {\n    tx.schema().rename("project_tags", "project_tag").await\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by/,
      ],
      [
        'raw SQL',
        { 'database/migrations/2020_01_01_000000_raw.rs': 'pub async fn migrate(tx: &mut AnyTransaction<\'_>) -> laravel::Result<()> {\n    tx.execute("create table project_tag (project_id bigint not null)").await\n}\n' },
        'SKIP-MIGRATION-PRESENT',
        /created by/,
      ],
      [
        'a subfolder of database/migrations',
        { 'database/migrations/legacy/2020_01_01_000000_create_project_tag_table.rs': '' },
        'SKIP-MIGRATION-PRESENT',
        /existing create migration found/,
      ],
    ],
  };

  for (const [backend, cases] of Object.entries(made)) {
    it(`${backend}: finds a pivot table made by hand in every form a migration makes it`, async () => {
      for (const [what, files, kind, reason] of cases) {
        const { root, actions } = await arrangeThenProject(backend, files);
        expect(actions.map((a) => a.kind), what).toEqual([kind]);
        expect(actions[0]!.reason, what).toMatch(reason);
        expect(migrations(root).some((f) => f.startsWith(OURS)), what).toBe(false);
        if (kind === 'SKIP-PIVOT-UNCONFIRMED') {
          // Both ways out are named, in the plan the developer reads.
          expect(actions[0]!.warning, what).toMatch(/mentions 'project_tag'/);
          expect(actions[0]!.warning, what).toMatch(/"migration": false .*pivotOwnedElsewhere\(\)/);
          expect(actions[0]!.warning, what).toMatch(/"migration": true .*pivotMigration\(\)/);
          // Saying migration: true writes it.
          const plan = await gen(project(confirmed()), root, backend, LATER);
          expect(pivotActions(plan).map((a) => a.kind), what).toContain('WRITE');
          expect(migrations(root).some((f) => f.startsWith(OURS)), what).toBe(true);
        }
      }
    });

    it(`${backend}: waits for migration: true or false when the pivot would be dated before migrations the app has run`, async () => {
      const ext = { laravel: '.php', 'laravel-go': '.go', 'laravel-rust': '.rs' }[backend]!;
      const root = skeleton(backend);
      // An existing app: both tables made long ago, and the app has moved on since.
      await gen(tag(), root, backend);
      await gen({ ...project(), relationships: {} }, root, backend, LATER);
      put(root, `database/migrations/2026_03_01_000000_add_colour_to_tags_table${ext}`, ext === '.php' ? '<?php\n' : ext === '.go' ? 'package migrations\n' : '');
      const at = () => new Date(Date.UTC(2026, 3, 1, 9, 0, 0));
      const guarded = pivotActions(await gen(project(), root, backend, at));
      expect(guarded.map((a) => a.kind)).toEqual(['SKIP-PIVOT-UNCONFIRMED']);
      expect(guarded[0]!.warning).toMatch(/the project_tag pivot migration would be dated 2026_01_02_030901, after its two tables but before migrations this app has already run \(the newest is database\/migrations\/2026_03_01_000000_add_colour_to_tags_table/);
      expect(guarded[0]!.warning).toMatch(/If project_tag already exists, set "migration": false on the pivot of Project\.tags \(pivotOwnedElsewhere\(\) in a PUDO, GUDO or RUDO\); if it does not, set "migration": true \(pivotMigration\(\)\)/);
      expect(migrations(root).some((f) => f.includes('project_tag'))).toBe(false);
      // Generating any other UDO does not write it either.
      expect(pivotActions(await gen(tag(), root, backend, at)).map((a) => a.kind)).not.toContain('WRITE');
      expect(migrations(root).some((f) => f.includes('project_tag'))).toBe(false);

      const opted = pivotActions(await gen(project({ ...tags, pivot: { ...(tags.pivot as object), migration: false } }), root, backend, at));
      expect(opted.map((a) => a.kind)).toEqual(['SKIP-OPTED-OUT']);
      const written = pivotActions(await gen(project(confirmed()), root, backend, at));
      expect(written.find((a) => a.kind === 'WRITE')?.path.endsWith(`${OURS}${ext}`)).toBe(true);
    });

    it(`${backend}: --force re-emitting an old table's create migration in place does not make the table new (review 4, M5)`, async () => {
      const ext = { laravel: '.php', 'laravel-go': '.go', 'laravel-rust': '.rs' }[backend]!;
      const root = skeleton(backend);
      await gen(tag(), root, backend);
      await gen({ ...project(), relationships: {} }, root, backend, LATER);
      put(root, `database/migrations/2026_03_01_000000_add_colour_to_tags_table${ext}`, ext === '.php' ? '<?php\n' : ext === '.go' ? 'package migrations\n' : '');
      // The projects create migration differs from what udo gen renders now (an older template), so --force rewrites it in place.
      const dir = join(root, 'database/migrations');
      const projects = readdirSync(dir).find((f) => f.includes('_create_projects_table'))!;
      writeFileSync(join(dir, projects), `${readFileSync(join(dir, projects), 'utf8')}\n`);
      const at = () => new Date(Date.UTC(2026, 3, 1, 9, 0, 0));
      const plan = await gen(project(), root, backend, at, true);
      expect(plan.find((a) => a.path.endsWith(projects))!.kind).toBe('WRITE');
      expect(pivotActions(plan).map((a) => a.kind)).toEqual(['SKIP-PIVOT-UNCONFIRMED']);
      expect(migrations(root).some((f) => f.includes('project_tag'))).toBe(false);
    });
  }

  it('a fresh project still gets its pivot: written in the same run as its later table, or by the run that adds the relation', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    const plan = await gen(project(), root, 'laravel', LATER);
    expect(pivotActions(plan).map((a) => [a.kind, a.warning])).toEqual([['WRITE', undefined]]);

    // Both tables made, nothing since: adding the relation later still writes it.
    const later = skeleton('laravel');
    await gen(tag(), later, 'laravel');
    await gen({ ...project(), relationships: {} }, later, 'laravel', LATER);
    const added = await gen(project(), later, 'laravel', () => new Date(Date.UTC(2026, 5, 1, 0, 0, 0)));
    expect(pivotActions(added).map((a) => a.kind)).toEqual(['WRITE']);
    expect(migrations(later)).toContain(`${OURS}.php`);
  });

  it('reads each form of a create, a rename and raw SQL, and nothing that merely names a longer table', () => {
    expect(createsTable("Schema::connection('pgsql')->create('project_tag', fn () => null);", 'project_tag')).toBe(true);
    expect(createsTable('schema.Create(ctx, "project_tag", f)', 'project_tag', '.go')).toBe(true);
    expect(createsTable('tx.schema().create(\n  "project_tag",', 'project_tag', '.rs')).toBe(true);
    expect(createsTable("Schema::rename('old', 'project_tag');", 'project_tag')).toBe(true);
    // Raw SQL counts inside a string, as a migration runs it.
    expect(createsTable("DB::statement('RENAME TABLE old TO project_tag');", 'project_tag')).toBe(true);
    expect(createsTable(`DB::statement('ALTER TABLE old RENAME TO "project_tag"');`, 'project_tag')).toBe(true);
    expect(createsTable('_, err := db.Exec(ctx, `CREATE TABLE "project_tag" (id int)`)', 'project_tag', '.go')).toBe(true);
    expect(createsTable("Schema::create('project_tags', fn () => null);", 'project_tag')).toBe(false);
    expect(createsTable("DB::statement('CREATE TABLE project_tags (id int)');", 'project_tag')).toBe(false);
    // ... and never in a comment.
    expect(createsTable("// Schema::create('project_tag', fn () => null);\n/* CREATE TABLE project_tag */", 'project_tag')).toBe(false);
    expect(createsTable("Schema::rename('project_tag', 'project_tags');", 'project_tag')).toBe(false);
    expect(mentionsTable("const TABLE = 'project_tag';", 'project_tag')).toBe(true);
    expect(mentionsTable("$table->foreignId('project_tag_id');", 'project_tag')).toBe(false);
  });
});

describe('pivot migrations: the related table, as its UDO names it', () => {
  const labels = (): UdoDocument => ({ ...tag(), table: 'labels' });
  for (const [backend, foreign] of [
    ['laravel', "constrained('labels')"],
    ['laravel-go', 'References("labels")'],
    ['laravel-rust', 'references("labels")'],
  ] as const) {
    it(`${backend}: points the foreign key at the related UDO's table, in either order`, async () => {
      const root = skeleton(backend);
      await gen(labels(), root, backend);
      const plan = await gen(project(), root, backend, LATER);
      const written = pivotActions(plan).find((a) => a.kind === 'WRITE')!;
      expect(written.contents).toContain(foreign);

      const other = skeleton(backend);
      const first = pivotActions(await gen(project(), other, backend));
      expect(first.map((a) => a.kind)).toEqual(['SKIP-PIVOT-PENDING']);
      const second = pivotActions(await gen(labels(), other, backend, LATER));
      expect(second.find((a) => a.kind === 'WRITE')!.contents).toContain(foreign);
    });
  }

  it('ignores a legacy table that has the default name', async () => {
    const root = skeleton('laravel');
    put(root, 'database/migrations/2020_01_01_000000_create_tags_table.php', "<?php\nSchema::create('tags', fn () => null);\n");
    await gen(labels(), root, 'laravel');
    const plan = await gen(project(), root, 'laravel', LATER);
    const written = pivotActions(plan).find((a) => a.kind === 'WRITE')!;
    expect(written.contents).toContain("constrained('labels')");
    expect(written.contents).not.toContain("constrained('tags')");
  });
});

describe('pivot migrations: what the developer must be told', () => {
  it('warns when the table exists without a column the UDO now declares', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }), root, 'laravel', LATER);
    const plan = pivotActions(await gen(project(), root, 'laravel', LATER));
    expect(plan.map((a) => a.kind)).toEqual(['SKIP-MIGRATION-PRESENT']);
    expect(plan[0]!.warning).toBe(
      `Project.tags declares pivot columns role, added_on, pinned, timestamps, which no migration of project_tag adds (it is created by database/migrations/${OURS}.php), so loading the relation will fail. A column added to the UDO since its snapshot is added by \`udo migrate\` (when both sides declare the pivot, by the side first by name, once both declare the column; a change made on one side only is held and reported). A column the snapshot already holds is not migrated again: add them with a migration of your own.`,
    );
    // A migration of the developer's own that adds some of them is read too.
    put(root, 'database/migrations/2026_02_01_000000_add_role_to_project_tag_table.php', "<?php\nSchema::table('project_tag', function (Blueprint $table) {\n    $table->string('role')->default('member');\n    $table->date('added_on')->nullable();\n    $table->timestamps();\n});\n");
    const after = pivotActions(await gen(project(), root, 'laravel', LATER));
    expect(after[0]!.warning).toMatch(/declares pivot column pinned, which no migration of project_tag adds/);
  });

  it('warns when both sides declare different pivot columns', async () => {
    const root = skeleton('laravel');
    const other: UdoRelationship = { type: 'belongsToMany', model: 'Project', pivot: { table: 'project_tag', columns: { role: { type: 'string' }, weight: { type: 'integer' } } } };
    await gen(tag(other), root, 'laravel');
    const plan = pivotActions(await gen(project(), root, 'laravel', LATER));
    expect(plan.map((a) => a.kind)).toEqual(['WRITE']);
    expect(plan[0]!.warning).toBe(
      'project_tag: both sides of the relation declare pivot columns, and only Project.tags declares added_on, pinned, timestamps; only Tag.projects declares weight; they declare role differently. Declare the columns on one side and a bare pivot on the other; the migration holds one side\'s.',
    );
  });

  it('reports a Pivot class no longer generated, and leaves it in place', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project(), root, 'laravel', LATER);
    const file = join(root, 'app/Models/Generated/ProjectTagsPivot.php');
    expect(existsSync(file)).toBe(true);
    const plan = await gen(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }), root, 'laravel', LATER);
    const left = plan.filter((a) => a.artifact === 'pivot-class');
    expect(left.map((a) => [a.kind, a.path])).toEqual([['SKIP-EXISTS', file]]);
    expect(left[0]!.warning).toBe(
      'app/Models/Generated/ProjectTagsPivot.php is no longer generated: no belongsToMany of Project declares pivot columns or timestamps for it, and nothing references it. Delete it.',
    );
    expect(existsSync(file)).toBe(true);
    // Another UDO's Pivot class is not this one's to report.
    const tagPlan = await gen(tag(), root, 'laravel', LATER);
    expect(tagPlan.filter((a) => a.artifact === 'pivot-class')).toEqual([]);
  });
});

describe('pivot migrations: udo check', () => {
  const save = (root: string, doc: UdoDocument) => put(root, `udo/${doc.resource}.udo.json`, JSON.stringify(doc));
  const check = (root: string, backend = 'laravel') => checkProject([join(root, 'udo')], { out: root, backend, reactPage: false });

  it('fails on a pivot migration udo gen would write, and passes once it is written', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen({ ...project(), relationships: {} }, root, 'laravel', LATER);
    save(root, tag());
    save(root, project());
    // Project's other files change with the relation; only the pivot migration is asserted here.
    const report = await check(root);
    const pivot = report.stale.filter((s) => s.artifact === 'pivot-migration');
    expect(pivot.map((s) => [s.kind, s.path])).toEqual([['WRITE', join(root, 'database/migrations', `${OURS}.php`)]]);
    expect(pivot[0]!.diff).toContain("+        Schema::create('project_tag', function (Blueprint $table) {");
    expect(report.exitCode).toBe(1);

    await gen(project(), root, 'laravel', LATER);
    const fresh = await check(root);
    expect(fresh.stale).toEqual([]);
    expect(fresh.warnings).toEqual([]);
    expect(fresh.exitCode).toBe(0);
  });

  it('warns about a waiting pivot and one udo gen will not write unconfirmed, without failing', async () => {
    // A pivot to a model only described type-only, which has no create migration.
    const root = skeleton('laravel');
    const typeOnlyTag: UdoDocument = { ...tag(), typeOnly: true };
    await gen(typeOnlyTag, root, 'laravel');
    await gen(project(), root, 'laravel', LATER);
    save(root, typeOnlyTag);
    save(root, project());
    const waiting = await check(root);
    expect(waiting.exitCode).toBe(0);
    expect(waiting.warnings).toHaveLength(1);
    expect(waiting.warnings[0]).toMatch(/^pivot project_tag: no create migration for tags yet; .*"migration": false/);

    // An existing app: the pivot would be back-dated.
    const old = skeleton('laravel');
    await gen(tag(), old, 'laravel');
    await gen({ ...project(), relationships: {} }, old, 'laravel', LATER);
    put(old, 'database/migrations/2026_03_01_000000_add_colour_to_tags_table.php', '<?php\n');
    await gen(project(), old, 'laravel', () => new Date(Date.UTC(2026, 3, 1)));
    save(old, tag());
    save(old, project());
    const guarded = await check(old);
    expect(guarded.stale).toEqual([]);
    expect(guarded.exitCode).toBe(0);
    expect(guarded.warnings).toHaveLength(1);
    expect(guarded.warnings[0]).toMatch(/would be dated 2026_01_02_030901, .*"migration": false .*"migration": true/);
  });

  it('warns about a Pivot class no longer generated', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project(), root, 'laravel', LATER);
    const bare = project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' });
    await gen(bare, root, 'laravel', LATER);
    save(root, tag());
    save(root, bare);
    const report = await check(root);
    expect(report.warnings).toContain(
      'app/Models/Generated/ProjectTagsPivot.php is no longer generated: no belongsToMany of Project declares pivot columns or timestamps for it, and nothing references it. Delete it.',
    );
  });

  it('laravel-go: reports the pivot migration and its registry line', async () => {
    const root = skeleton('laravel-go');
    await gen(tag(), root, 'laravel-go');
    await gen({ ...project(), relationships: {} }, root, 'laravel-go', LATER);
    save(root, tag());
    save(root, project());
    const report = await check(root, 'laravel-go');
    const pivot = report.stale.filter((s) => s.artifact === 'go-pivot-migration');
    expect(pivot.map((s) => [s.kind, s.path.slice(root.length + 1)])).toEqual([
      ['WRITE', `database/migrations/${OURS}.go`],
      ['PATCH', 'database/migrations/migrations.go'],
    ]);
  });
});

const HAS_PHP = spawnSync('php', ['-v'], { stdio: 'pipe' }).status === 0;

describe('pivot columns: PUDO', () => {
  (HAS_PHP ? it : it.skip)('serialises the object form only when the pivot declares more than its table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-pivot-pudo-'));
    const file = join(dir, 'Widget.pudo.php');
    writeFileSync(
      file,
      `<?php
use Pudo\\Blueprint;
use Pudo\\Relations;
use Pudo\\Resource;

class Widget extends Resource
{
    public function fields(Blueprint $table): void
    {
        $table->string('name');
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('tags', 'Tag')->pivot('tag_widget');
        $relations->belongsToMany('owners', 'User')->pivot('user_widget')->pivotOwnedElsewhere();
        $relations->belongsToMany('labels', 'Label')->pivotMigration();
    }
}
`,
    );
    const parsed = parseUdoFile(file);
    expect(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n')).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.relationships).toEqual({
      tags: { type: 'belongsToMany', model: 'Tag', pivot: 'tag_widget' },
      owners: { type: 'belongsToMany', model: 'User', pivot: { table: 'user_widget', migration: false } },
      labels: { type: 'belongsToMany', model: 'Label', pivot: { migration: true } },
    });
  });
});

const HAS_GO = spawnSync('go', ['version'], { stdio: 'pipe' }).status === 0;
const HAS_CARGO = spawnSync(process.env.UDO_CARGO || 'cargo', ['--version'], { stdio: 'pipe' }).status === 0;
const SLOW = 300_000;

/** The relations a PUDO, GUDO and RUDO twin must all yield: a bare pivot, one owned elsewhere, one confirmed. */
const ownedElsewhere = {
  tags: { type: 'belongsToMany', model: 'Tag', pivot: 'tag_widget' },
  owners: { type: 'belongsToMany', model: 'User', pivot: { table: 'user_widget', migration: false } },
  labels: { type: 'belongsToMany', model: 'Label', pivot: { migration: true } },
};

function parsedRelations(name: string, contents: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'udo-pivot-twin-'));
  const file = join(dir, name);
  writeFileSync(file, contents);
  const parsed = parseUdoFile(file);
  expect(parsed.ok, parsed.ok ? '' : parsed.errors.join('\n')).toBe(true);
  return parsed.ok ? parsed.document.relationships : undefined;
}

describe('pivot columns: GUDO and RUDO', () => {
  (HAS_GO ? it : it.skip)('GUDO: PivotOwnedElsewhere and PivotMigration set migration false and true', { timeout: SLOW }, () => {
    const relations = parsedRelations(
      'Widget.gudo.go',
      `//go:build udo

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Widget(r *gudo.Resource) {
	r.Fields().String("name")
	rel := r.Relations()
	rel.BelongsToMany("tags", "Tag").Pivot("tag_widget")
	rel.BelongsToMany("owners", "User").Pivot("user_widget").PivotOwnedElsewhere()
	rel.BelongsToMany("labels", "Label").PivotMigration()
}
`,
    );
    expect(relations).toEqual(ownedElsewhere);
  });

  (HAS_CARGO ? it : it.skip)('RUDO: pivot_owned_elsewhere and pivot_migration set migration false and true', { timeout: SLOW }, () => {
    const relations = parsedRelations(
      'Widget.rudo.rs',
      `use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .fields(|t| {
            t.string("name");
        })
        .relationships(|r| {
            r.belongs_to_many("tags", "Tag").pivot("tag_widget");
            r.belongs_to_many("owners", "User").pivot("user_widget").pivot_owned_elsewhere();
            r.belongs_to_many("labels", "Label").pivot_migration();
        })
}
`,
    );
    expect(relations).toEqual(ownedElsewhere);
  });
});
