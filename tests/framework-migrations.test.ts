import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UdoDocument } from '../src/types.js';
import { planAndGenerate } from '../src/generate/index.js';
import { checkGoRegistry, describeMigration, MigrationOrderError, placeCreateMigration, readMigrations } from '../src/generate/migration-order.js';
import { createEmitHelpers } from '../src/generate/index.js';

/**
 * A new project starts with its framework's own migrations (Laravel's
 * create_users_table, which also makes sessions and password_reset_tokens;
 * the jobs and cache migrations; Laravel Go's and Laravel Rust's helpers that
 * make the same tables). udo gen never takes one of them over: a resource
 * named like a framework table (User, Job, Session) is refused, with the way
 * out, and --force leaves the file byte for byte (review 4, C1 and I2).
 *
 * tests/fixtures/skeleton-migrations holds the migrations exactly as the
 * Laravel 13 skeleton (laravel/laravel), the Laravel Go skeleton and the
 * Laravel Rust skeleton ship them (all MIT).
 */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');
const SKELETONS = join(repo, 'tests', 'fixtures', 'skeleton-migrations');

function cli(args: string[], cwd: string) {
  return spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
}

const BACKENDS = [
  ['laravel', '.php'],
  ['laravel-go', '.go'],
  ['laravel-rust', '.rs'],
] as const;

const doc = (resource: string, fields: UdoDocument['fields'] = {}, extra: Partial<UdoDocument> = {}): UdoDocument => ({
  udoVersion: 1,
  resource,
  fields: { name: { type: 'string', required: true, max: 100 }, ...fields },
  ...extra,
});

/** A new project on a backend, holding its skeleton's migrations. */
function newProject(backend: string): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-skeleton-'));
  mkdirSync(join(root, 'src/routes'), { recursive: true });
  mkdirSync(join(root, 'src/models'), { recursive: true });
  mkdirSync(join(root, 'src/http/handlers'), { recursive: true });
  writeFileSync(join(root, 'src/lib.rs'), 'pub mod models;\npub mod routes;\n');
  writeFileSync(join(root, 'src/routes/mod.rs'), 'pub mod api;\n');
  writeFileSync(join(root, 'src/routes/api.rs'), 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n}\n');
  writeFileSync(join(root, 'src/models/mod.rs'), '');
  writeFileSync(join(root, 'src/http/handlers/mod.rs'), 'pub mod welcome;\n');
  mkdirSync(join(root, 'udo'), { recursive: true });
  writeFileSync(join(root, 'udo/config.json'), JSON.stringify({ backend }));
  cpSync(join(SKELETONS, backend), join(root, 'database/migrations'), { recursive: true });
  return root;
}

/** Every file under a root, with its contents. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = readFileSync(path, 'utf8');
    }
  };
  walk(root);
  return out;
}

const migrationsOf = (root: string) =>
  Object.fromEntries(
    readdirSync(join(root, 'database/migrations'))
      .sort()
      .map((f) => [f, readFileSync(join(root, 'database/migrations', f), 'utf8')]),
  );

const NOW = () => new Date(Date.UTC(2026, 3, 1, 9, 0, 0));

describe("a framework's create migration is never taken over (review 4, C1)", () => {
  const user = doc('User', { email: { type: 'string', required: true, max: 255 } });
  const job = doc('Job', { title: { type: 'string', required: true, max: 200 } });

  it.each(BACKENDS)('%s: a User UDO over the skeleton users migration is refused, and --force leaves it byte for byte', async (backend, ext) => {
    const root = newProject(backend);
    const before = tree(root);
    const run = planAndGenerate(user, { out: root, now: NOW, backend });
    await expect(run).rejects.toThrow(MigrationOrderError);
    const message = await planAndGenerate(user, { out: root, now: NOW, backend }).catch((e: Error) => e.message);
    expect(message).toMatch(new RegExp(`0001_01_01_000000_create_users_table\\${ext} creates users, but udo-gen did not write it \\(it is the framework's or hand-written, and it also creates [a-z_, ]*sessions`));
    expect(message).toMatch(/describe the UDO "typeOnly": true/);
    expect(message).toMatch(/alters the table, never a second create/);
    // Refused before anything is written.
    expect(tree(root)).toEqual(before);

    const forced = await planAndGenerate(user, { out: root, now: NOW, backend, force: true });
    const migration = forced.find((a) => a.path.endsWith(`create_users_table${ext}`))!;
    expect(migration.kind).toBe('SKIP-MIGRATION-PRESENT');
    expect(migration.reason).toMatch(/Not re-emitted \(--force\): udo-gen did not write it/);
    expect(migration.warning).toMatch(/--force leaves it exactly as it is/);
    expect(migrationsOf(root)).toEqual(Object.fromEntries(Object.entries(before).filter(([f]) => f.startsWith('database/migrations/')).map(([f, c]) => [f.slice(20), c])));
  });

  it.each(BACKENDS)('%s: a Job UDO over the skeleton jobs migration is refused, and --force leaves it byte for byte', async (backend, ext) => {
    const root = newProject(backend);
    const before = migrationsOf(root);
    const message = await planAndGenerate(job, { out: root, now: NOW, backend }).catch((e: Error) => e.message);
    expect(message).toMatch(new RegExp(`0001_01_01_000002_create_jobs_table\\${ext} creates jobs, but udo-gen did not write it`));
    expect(message).toMatch(/failed_jobs/);
    expect(message).toMatch(/set its "table" to another name/);
    const forced = await planAndGenerate(job, { out: root, now: NOW, backend, force: true });
    expect(forced.find((a) => a.path.endsWith(`create_jobs_table${ext}`))!.kind).toBe('SKIP-MIGRATION-PRESENT');
    expect(migrationsOf(root)).toEqual(before);
  });

  it.each(BACKENDS)('%s: a hand-written create_{table}_table of only that table is not taken over either', async (backend, ext) => {
    const root = newProject(backend);
    const body = {
      '.php': "<?php\n\nuse Illuminate\\Database\\Migrations\\Migration;\nuse Illuminate\\Database\\Schema\\Blueprint;\nuse Illuminate\\Support\\Facades\\Schema;\n\nreturn new class extends Migration\n{\n    public function up(): void\n    {\n        Schema::create('products', function (Blueprint $table) {\n            $table->id();\n            $table->string('name');\n            $table->string('legacy_code');\n        });\n    }\n};\n",
      '.go': 'package migrations\n\nimport (\n\t"context"\n\n\t"go.laravel.com/schema"\n)\n\nfunc createProductsTable(ctx context.Context) error {\n\treturn schema.Create(ctx, "products", func(table *schema.Blueprint) {\n\t\ttable.ID()\n\t\ttable.String("name")\n\t\ttable.String("legacy_code")\n\t})\n}\n',
      '.rs': 'use laravel::db::AnyTransaction;\n\npub async fn migrate(tx: &mut AnyTransaction<\'_>) -> laravel::Result<()> {\n    tx.schema()\n        .create("products", |table| {\n            table.id();\n            table.string("name");\n            table.string("legacy_code");\n        })\n        .await\n}\n',
    }[ext];
    writeFileSync(join(root, 'database/migrations', `2026_03_01_000000_create_products_table${ext}`), body);
    if (ext === '.go') {
      const registry = join(root, 'database/migrations/migrations.go');
      writeFileSync(registry, readFileSync(registry, 'utf8').replace(/\n}\n$/, '\n\t{Name: "2026_03_01_000000_create_products_table", Run: createProductsTable},\n}\n'));
    }
    const before = migrationsOf(root);
    await expect(planAndGenerate(doc('Product'), { out: root, now: NOW, backend })).rejects.toThrow(/create_products_table.* creates products, but udo-gen did not write it/);
    await planAndGenerate(doc('Product'), { out: root, now: NOW, backend, force: true });
    expect(migrationsOf(root)).toEqual(before);
  });

  it.each(BACKENDS)("%s: another UDO's create migration of the table is not this one's", async (backend, ext) => {
    const root = newProject(backend);
    await planAndGenerate(doc('Product'), { out: root, now: NOW, backend });
    const before = migrationsOf(root);
    const message = await planAndGenerate(doc('Item', {}, { table: 'products' }), { out: root, now: NOW, backend }).catch((e: Error) => e.message);
    expect(message).toMatch(new RegExp(`create_products_table\\${ext} creates products, but udo-gen wrote it for the Product UDO, not Item`));
    expect(migrationsOf(root)).toEqual(before);
  });

  it('the refusal for a table made under another name no longer promises a renamed file is left alone', async () => {
    const root = newProject('laravel');
    const message = await planAndGenerate(doc('Session'), { out: root, now: NOW, backend: 'laravel' }).catch((e: Error) => e.message);
    expect(message).toMatch(/create_users_table\.php already creates sessions/);
    expect(message).not.toMatch(/rename it|leaves it alone/);
    expect(message).toMatch(/"typeOnly": true/);
  });

  it.each(BACKENDS)('%s: the CLI refuses a User, --force keeps the skeleton, check warns, and a type-only User passes', (backend, ext) => {
    const root = newProject(backend);
    const users = readFileSync(join(root, 'database/migrations', `0001_01_01_000000_create_users_table${ext}`), 'utf8');
    writeFileSync(join(root, 'udo/User.udo.json'), JSON.stringify(user, null, 2));
    const refused = cli(['gen', 'udo/'], root);
    expect(refused.status).not.toBe(0);
    expect(refused.stdout + refused.stderr).toMatch(/udo-gen did not write it/);
    expect(cli(['gen', 'udo/', '--force'], root).status).toBe(0);
    expect(readFileSync(join(root, 'database/migrations', `0001_01_01_000000_create_users_table${ext}`), 'utf8')).toBe(users);
    const check = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout);
    expect(check.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(/User: its table users is created by .*create_users_table.*which is not its create migration from udo gen/);
    // Described type-only, as the hint says: nothing to refuse, nothing to warn about.
    writeFileSync(join(root, 'udo/User.udo.json'), JSON.stringify({ ...user, typeOnly: true }, null, 2));
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    const clean = cli(['check', 'udo/', '--json'], root);
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).warnings.map((w: { message: string }) => w.message).join('\n')).not.toMatch(/users/);
  }, 120_000);
});

describe("a model the app already declares is not declared again (the Go skeleton's User)", () => {
  it('laravel-go: a User UDO beside models/user.go is refused before anything is written, under --force too', async () => {
    const root = newProject('laravel-go');
    mkdirSync(join(root, 'models'), { recursive: true });
    writeFileSync(join(root, 'models/user.go'), 'package models\n\nimport "time"\n\ntype User struct {\n\tID        int64     `json:"id"`\n\tCreatedAt time.Time `json:"created_at"`\n}\n');
    const before = tree(root);
    for (const force of [false, true]) {
      const message = await planAndGenerate(doc('User'), { out: root, now: NOW, backend: 'laravel-go', force }).catch((e: Error) => e.message);
      expect(message).toMatch(/models\/user\.go already declares the User type, and udo gen would declare it again in models\/user_udo\.go/);
      expect(tree(root)).toEqual(before);
    }
    // Its scaffold (the struct lives in the _udo.go file) is not such a declaration.
    await planAndGenerate(doc('Order'), { out: root, now: NOW, backend: 'laravel-go' });
    await expect(planAndGenerate(doc('Order'), { out: root, now: NOW, backend: 'laravel-go' })).resolves.toBeDefined();
  });
});

describe('framework helpers make tables udo-gen can see (review 4, I2)', () => {
  const read = (backend: string, name: string) => describeMigration(name, readFileSync(join(SKELETONS, backend, name), 'utf8'));

  it('Go: session.CreateTable, cache.CreateTables and queue.CreateTables', () => {
    expect(read('laravel-go', '0001_01_01_000000_create_users_table.go').creates).toEqual(['users', 'sessions']);
    expect(read('laravel-go', '0001_01_01_000001_create_cache_table.go').creates).toEqual(['cache', 'cache_locks']);
    expect(read('laravel-go', '0001_01_01_000002_create_jobs_table.go').creates).toEqual(['jobs', 'failed_jobs', 'job_batches', 'job_batch_jobs']);
    // An aliased import, and the feature and workflow helpers.
    const aliased = describeMigration('2026_01_01_000000_x.go', 'package migrations\n\nimport (\n\t"context"\n\n\tq "go.laravel.com/queue"\n\t"go.laravel.com/feature"\n)\n\nfunc x(ctx context.Context) error {\n\tif err := feature.CreateTable(ctx); err != nil {\n\t\treturn err\n\t}\n\treturn q.CreateTables(ctx)\n}\n');
    expect(aliased.creates).toEqual(['features', 'jobs', 'failed_jobs', 'job_batches', 'job_batch_jobs']);
    // A string or comment naming one is not a call.
    expect(describeMigration('2026_01_01_000000_x.go', 'package migrations\n\n// session.CreateTable(ctx)\nvar s = "cache.CreateTables(ctx)"\n').creates).toEqual([]);
  });

  it('Rust: the tables! and table! macros', () => {
    expect(read('laravel-rust', '0001_01_01_000000_create_users_table.rs').creates).toEqual(['users', 'sessions']);
    expect(read('laravel-rust', '0001_01_01_000001_create_cache_table.rs').creates).toEqual(['cache', 'cache_locks']);
    expect(read('laravel-rust', '0001_01_01_000002_create_jobs_table.rs').creates).toEqual(['jobs', 'failed_jobs', 'job_batches', 'job_batch_jobs']);
    expect(describeMigration('2026_01_01_000000_x.rs', 'laravel::session::table!();').creates).toEqual(['sessions']);
    expect(describeMigration('2026_01_01_000000_x.rs', 'use laravel::workflow;\nworkflow::tables!();').creates).toHaveLength(5);
  });

  it('Go: a migrations.All entry that runs a helper itself counts, and check takes it as registered', () => {
    const root = newProject('laravel-go');
    const registry = join(root, 'database/migrations/migrations.go');
    writeFileSync(registry, readFileSync(registry, 'utf8').replace(/\n}\n$/, '\n\t{Name: "2026_01_01_000000_create_features_table", Run: feature.CreateTable},\n}\n'));
    const dir = join(root, 'database/migrations');
    const helpers = createEmitHelpers(true);
    expect(readMigrations(dir, '.go', helpers).flatMap((m) => m.creates)).toContain('features');
    const { problems, migrations } = checkGoRegistry(dir, helpers);
    expect(problems).toEqual([]);
    expect(migrations!.map((m) => m.creates)).toContainEqual(['features']);
    expect(() => placeCreateMigration({ dir, ext: '.go', table: 'features', references: [], now: NOW(), helpers, backend: 'laravel-go' })).toThrow(/already creates features/);
  });

  it.each([
    ['laravel-go', '.go'],
    ['laravel-rust', '.rs'],
  ] as const)('%s: Session, FailedJob and CacheLock are refused instead of written a second time', async (backend, ext) => {
    const root = newProject(backend);
    const before = migrationsOf(root);
    await expect(planAndGenerate(doc('Session'), { out: root, now: NOW, backend })).rejects.toThrow(new RegExp(`create_users_table\\${ext} already creates sessions`));
    await expect(planAndGenerate(doc('FailedJob'), { out: root, now: NOW, backend })).rejects.toThrow(new RegExp(`create_jobs_table\\${ext} already creates failed_jobs`));
    await expect(planAndGenerate(doc('CacheLock'), { out: root, now: NOW, backend })).rejects.toThrow(new RegExp(`create_cache_table\\${ext} already creates cache_locks`));
    expect(migrationsOf(root)).toEqual(before);
  });

  it.each([
    ['laravel-go', '.go'],
    ['laravel-rust', '.rs'],
  ] as const)('%s: check sees the helper tables: a Job forced over the queue table is a warning with a fix that works, not "no migration creates"', (backend) => {
    const root = newProject(backend);
    writeFileSync(join(root, 'udo/Job.udo.json'), JSON.stringify(doc('Job'), null, 2));
    expect(cli(['gen', 'udo/', '--force'], root).status).toBe(0);
    const check = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout);
    const errors = check.errors.map((e: { message: string }) => e.message).join('\n');
    expect(errors).not.toMatch(/no migration in database\/migrations creates its table jobs/);
    expect(check.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(/Job: its table jobs is created by .*create_jobs_table.*"table" to another name/);
  }, 90_000);
});

describe('review 5 follow-ups', () => {
  /** A drop of another table added to up() by hand, before the table's create, per backend. */
  const handEdit: Record<string, [RegExp, string]> = {
    '.php': [/(\n\s*)Schema::create\('tags'/, "$1Schema::dropIfExists('legacy_tags');$1Schema::create('tags'"],
    '.go': [/(\n\t)return schema\.Create\(ctx, "tags"/, '$1if err := schema.DropIfExists(ctx, "legacy_tags"); err != nil {$1\treturn err$1}$1return schema.Create(ctx, "tags"'],
    '.rs': [/(\n\s*)tx\.schema\(\)\n(\s*)\.create\("tags"/, '$1tx.schema().drop_if_exists("legacy_tags").await?;$1tx.schema()\n$2.create("tags"'],
  };
  const tag = doc('Tag');

  it.each(BACKENDS)("%s: I1, the resource's own create migration changed by hand is skipped with a warning, not refused, and --force leaves it", async (backend, ext) => {
    const root = newProject(backend);
    await planAndGenerate(tag, { out: root, now: NOW, backend });
    const name = Object.keys(migrationsOf(root)).find((f) => f.endsWith(`_create_tags_table${ext}`))!;
    const path = join(root, 'database/migrations', name);
    const [pattern, replacement] = handEdit[ext]!;
    const edited = readFileSync(path, 'utf8').replace(pattern, replacement);
    expect(edited).toMatch(/legacy_tags/);
    writeFileSync(path, edited);

    for (const force of [false, true]) {
      const actions = await planAndGenerate(tag, { out: root, now: NOW, backend, force });
      const migration = actions.find((a) => a.path === path)!;
      expect(migration.kind).toBe('SKIP-MIGRATION-PRESENT');
      expect(migration.warning).toContain(`database/migrations/${name}`);
      expect(migration.warning).toMatch(/changed by hand/);
      expect(migration.warning).toMatch(/will not re-emit it under --force/);
      expect(migration.warning).not.toMatch(/typeOnly/);
      expect(readFileSync(path, 'utf8')).toBe(edited);
    }
  });

  it('I1: on the CLI a batch with the hand-edited create migration generates, and check warns without the typeOnly hint', () => {
    const root = newProject('laravel');
    writeFileSync(join(root, 'udo/Tag.udo.json'), JSON.stringify(tag, null, 2));
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    const name = Object.keys(migrationsOf(root)).find((f) => f.endsWith('_create_tags_table.php'))!;
    const path = join(root, 'database/migrations', name);
    const [pattern, replacement] = handEdit['.php']!;
    writeFileSync(path, readFileSync(path, 'utf8').replace(pattern, replacement));
    writeFileSync(join(root, 'udo/Product.udo.json'), JSON.stringify(doc('Product'), null, 2));
    const gen = cli(['gen', 'udo/', '--json'], root);
    expect(gen.status).toBe(0);
    const report = JSON.parse(gen.stdout);
    expect(report.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(new RegExp(`${name}.*changed by hand`));
    expect(Object.keys(migrationsOf(root)).some((f) => f.endsWith('_create_products_table.php'))).toBe(true);
    const check = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout);
    const said = check.warnings.map((w: { message: string }) => w.message).join('\n');
    expect(said).toMatch(/Tag: its create migration .*changed by hand/);
    expect(said).not.toMatch(/typeOnly/);
  }, 120_000);

  it('M1: gen --json names the UDO file and gives the way out as the hint when a migration is refused', () => {
    const root = newProject('laravel');
    writeFileSync(join(root, 'udo/Job.udo.json'), JSON.stringify(doc('Job'), null, 2));
    writeFileSync(join(root, 'udo/Session.udo.json'), JSON.stringify(doc('Session'), null, 2));
    for (const [args, resource, says] of [
      [['gen', 'udo/Job.udo.json', '--json'], 'Job', /create_jobs_table\.php creates jobs, but udo-gen did not write it/],
      [['gen', 'udo/', '--json'], 'Job', /create_jobs_table\.php creates jobs/],
      [['gen', 'udo/Session.udo.json', '--json'], 'Session', /create_users_table\.php already creates sessions/],
    ] as const) {
      const run = cli([...args], root);
      expect(run.status).toBe(1);
      const error = JSON.parse(run.stdout).errors[0];
      expect(error.file).toBe(`udo/${resource}.udo.json`);
      expect(error.message).toMatch(says);
      expect(error.hint).toMatch(/"typeOnly": true/);
      expect(error.hint).toMatch(/Nothing was written\.$/);
      expect(error.message).not.toMatch(/typeOnly/);
    }
  }, 120_000);

  it.each(BACKENDS)('%s: M2, a table made under another file name: check warns instead of failing to run, and --force still refuses, saying so', async (backend, ext) => {
    const root = newProject(backend);
    writeFileSync(join(root, 'udo/Session.udo.json'), JSON.stringify(doc('Session'), null, 2));
    const forced = await planAndGenerate(doc('Session'), { out: root, now: NOW, backend, force: true }).catch((e: Error) => e.message);
    expect(forced).toMatch(new RegExp(`create_users_table\\${ext} already creates sessions`));
    expect(forced).toMatch(/--force does not change that/);
    const check = cli(['check', 'udo/', '--json'], root);
    expect(check.status).not.toBe(2);
    const report = JSON.parse(check.stdout);
    expect(report.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(
      new RegExp(`Session: its table sessions is created by .*create_users_table\\${ext}.*"typeOnly": true \\(frontend types only: set it in udo/Session\\.udo\\.json\\)`),
    );
  }, 120_000);

  it('M3: check on a full UDO over a framework table says what to change, in which file', () => {
    const root = newProject('laravel');
    writeFileSync(join(root, 'udo/Member.udo.json'), JSON.stringify(doc('Member', {}, { table: 'users' }), null, 2));
    expect(cli(['gen', 'udo/', '--force'], root).status).toBe(0);
    const check = cli(['check', 'udo/', '--json'], root);
    expect(check.status).toBe(0);
    const said = JSON.parse(check.stdout).warnings.map((w: { message: string }) => w.message).join('\n');
    expect(said).toMatch(/Member: its table users is created by .*create_users_table\.php/);
    expect(said).toMatch(/If Member is meant to serve users through an API of its own, make sure .*makes every column udo\/Member\.udo\.json lists/);
    expect(said).toMatch(/set it in udo\/Member\.udo\.json/);
  }, 120_000);
});
