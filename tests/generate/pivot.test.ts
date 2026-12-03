import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planAndGenerate, type PlannedAction } from '../../src/generate/index.js';
import { buildModelTypes } from '../../src/generate/model-types.js';
import { renderModelBase, renderPivotClass } from '../../src/generate/model-base.js';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import type { UdoDocument, UdoRelationship } from '../../src/types.js';
import { pivotDocument, pivotSpec, pivotUniqueName } from '../../src/utils/pivot.js';

/**
 * Pivot columns on a belongsToMany (docs/specs/01-pivot-tables.md): what the
 * schema and the semantic checks accept, the pivot type, the Laravel model
 * base and Pivot class, and the create-once pivot migration on every backend,
 * written once both of its tables exist whatever order the UDOs are
 * generated in. The live suites (tests/backends/*) run the result on
 * PostgreSQL and MariaDB.
 */

const NOW = () => new Date(2026, 0, 2, 3, 4, 5);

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
    expect(problems(project(rel({}, { sync: ['payload'] }))).join('\n')).toMatch(/unknown property: 'sync'/);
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

  it('refuses pivot columns on a model related to itself, and the object form off a belongsToMany', () => {
    const self: UdoDocument = {
      udoVersion: 1,
      resource: 'User',
      fields: { name: { type: 'string' } },
      relationships: { friends: { type: 'belongsToMany', model: 'User', pivot: { timestamps: true } } },
    };
    expect(problems(self)[0]).toMatch(/a model related to itself has two pivot keys named user_id/);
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
      expect(pivotActions(first).map((a) => [a.kind, a.reason])).toEqual([
        ['SKIP-PIVOT-PENDING', 'pivot project_tag: no create migration for tags yet; the first udo gen run that finds both writes it'],
      ]);
      // Tag declares the relation bare; the pivot's columns come from Project's declaration.
      const second = await gen(tag({ type: 'belongsToMany', model: 'Project', pivot: 'project_tag' }), root, backend, () => new Date(2026, 0, 2, 3, 9, 0));
      const written = pivotActions(second).find((a) => a.kind === 'WRITE')!;
      expect(written.path.endsWith(`2026_01_02_030901_create_project_tag_table${ext}`)).toBe(true);
      expect(written.contents).toMatch(/role/);
      expect(written.contents).toMatch(/added_on/);
      expect(written.contents).toMatch(/project_tag_project_id_tag_id_unique/);
      expect(written.contents).not.toMatch(/table\.id\(\)|table->id\(\)|table\.ID\(\)/);
      expect(written.contents).not.toMatch(/[\u2013\u2014]/);
      // A third run finds it there.
      const again = await gen(project(), root, backend, () => new Date(2026, 0, 2, 3, 10, 0));
      expect(pivotActions(again).map((a) => a.kind)).toEqual(['SKIP-MIGRATION-PRESENT']);
      expect(migrations(root).filter((f) => f.includes('project_tag'))).toHaveLength(1);
    });

    it(`${backend}: gives the same file whichever endpoint is generated first`, async () => {
      const root = skeleton(backend);
      await gen(tag(), root, backend);
      const plan = await gen(project(), root, backend, () => new Date(2026, 0, 2, 3, 9, 0));
      const written = pivotActions(plan).find((a) => a.kind === 'WRITE')!;
      expect(written.path.endsWith(`2026_01_02_030901_create_project_tag_table${ext}`)).toBe(true);
    });
  }

  it('laravel-go: registers the pivot in migrations.All', async () => {
    const root = skeleton('laravel-go');
    await gen(tag(), root, 'laravel-go');
    await gen(project(), root, 'laravel-go', () => new Date(2026, 0, 2, 3, 9, 0));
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
    await gen(project({ type: 'belongsToMany', model: 'Tag', pivot: 'project_tag' }), root, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0));
    expect(migrations(root)).toContain('2026_01_02_030901_create_project_tag_table.php');

    const other = skeleton('laravel');
    await gen(tag(), other, 'laravel');
    writeFileSync(join(other, 'database/migrations/2026_01_02_030901_add_colour_to_tags_table.php'), '<?php\n');
    await gen(project(), other, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0));
    expect(migrations(other)).toContain('2026_01_02_030902_create_project_tag_table.php');
  });

  it('writes nothing for a table made by hand, inside another migration, owned by a resource, or opted out', async () => {
    const cases: [string, (root: string) => void, UdoRelationship, RegExp][] = [
      ['a create migration by name', (root) => writeFileSync(join(root, 'database/migrations/2020_01_01_000000_create_project_tag_table.php'), '<?php\n'), tags, /existing create migration found/],
      [
        'a Schema::create inside another migration',
        (root) => writeFileSync(join(root, 'database/migrations/2020_01_01_000000_create_lookup_tables.php'), "<?php\nSchema::create('project_tag', fn () => null);\n"),
        tags,
        /created by 2020_01_01_000000_create_lookup_tables\.php/,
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
      const plan = await gen(project(rel), root, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0));
      const actions = pivotActions(plan);
      expect(actions.map((a) => a.kind), what).not.toContain('WRITE');
      expect(actions[0]?.reason, what).toMatch(reason);
    }
  });

  it('--force re-emits its own pivot migration in place, never a hand-written one', async () => {
    const root = skeleton('laravel');
    await gen(tag(), root, 'laravel');
    await gen(project(), root, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0));
    const forced = await gen(project(), root, 'laravel', () => new Date(2026, 0, 2, 3, 20, 0), true);
    expect(pivotActions(forced)[0]?.reason).toMatch(/Re-emitted in place/);

    const hand = skeleton('laravel');
    await gen(tag(), hand, 'laravel');
    writeFileSync(join(hand, 'database/migrations/2020_01_01_000000_create_project_tag_table.php'), '<?php // mine\n');
    const plan = await gen(project(), hand, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0), true);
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
    const plan = await gen(long, root, 'laravel', () => new Date(2026, 0, 2, 3, 9, 0));
    const php = pivotActions(plan).find((a) => a.kind === 'WRITE')!.contents!;
    for (const name of php.matchAll(/'([a-z0-9_]+_(?:unique|foreign|[0-9a-f]{8}))'/g)) expect(name[1]!.length).toBeLessThanOrEqual(63);
    expect(php).toMatch(/\$table->foreign\('project_id', '[a-z0-9_]+'\)->references\('id'\)->on\('projects'\)->onDelete\('cascade'\);/);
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
    });
  });
});
