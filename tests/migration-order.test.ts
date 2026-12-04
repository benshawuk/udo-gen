import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UdoDocument } from '../src/types.js';
import { createEmitHelpers, planAndGenerate } from '../src/generate/index.js';
import { pendingSchemaChange, planAndGenerateMany } from '../src/generate/batch.js';
import { describeMigration, laterChanges, MigrationOrderError, moveMigrations, orderProblems, readMigrations, redateCaveat, redateGoFunctions } from '../src/generate/migration-order.js';
import { patchRegistry } from '../src/generate/go/migration.js';
import { formatStamp, stampTime } from '../src/generate/migration-stamp.js';
import { readSnapshot } from '../src/generate/snapshot.js';

/**
 * The order rule (src/generate/migration-order.ts) on all three backends: a
 * migration runs after the migrations that create the tables it references
 * or changes, whatever order the UDOs were generated in, under --force, and
 * for single-file runs. Each scenario is one the agent-layer review found
 * breaking it.
 */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');

function cli(args: string[], cwd: string) {
  return spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
}

const doc = (resource: string, fields: UdoDocument['fields'] = {}, extra: Partial<UdoDocument> = {}): UdoDocument => ({
  udoVersion: 1,
  resource,
  fields: { name: { type: 'string', required: true, max: 100 }, ...fields },
  ...extra,
});
const fk = (table: string, nullable = false) => ({
  type: 'foreignId' as const,
  references: `${table}.id`,
  ...(nullable ? { nullable: true, onDelete: 'set null' as const } : { required: true, onDelete: 'cascade' as const }),
});

const BACKENDS = [
  ['laravel', '.php'],
  ['laravel-go', '.go'],
  ['laravel-rust', '.rs'],
] as const;

/** A project the three backends can all generate into (Rust needs its skeleton files), set to one backend. */
function project(backend: string): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-order-'));
  mkdirSync(join(root, 'src/routes'), { recursive: true });
  mkdirSync(join(root, 'src/models'), { recursive: true });
  mkdirSync(join(root, 'src/http/handlers'), { recursive: true });
  writeFileSync(join(root, 'src/lib.rs'), 'pub mod models;\npub mod routes;\n');
  writeFileSync(join(root, 'src/routes/mod.rs'), 'pub mod api;\n');
  writeFileSync(join(root, 'src/routes/api.rs'), 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n}\n');
  writeFileSync(join(root, 'src/models/mod.rs'), 'mod user;\n\npub use user::User;\n');
  writeFileSync(join(root, 'src/http/handlers/mod.rs'), 'pub mod welcome;\n');
  mkdirSync(join(root, 'udo'), { recursive: true });
  writeFileSync(join(root, 'udo/config.json'), JSON.stringify({ backend }));
  return root;
}

function writeUdos(root: string, docs: UdoDocument[]): void {
  for (const d of docs) writeFileSync(join(root, 'udo', `${d.resource}.udo.json`), JSON.stringify(d, null, 2));
}

const dir = (root: string) => join(root, 'database/migrations');

/** The migrations of a format, in the order the framework runs them, without stamp or extension. */
const order = (root: string, ext: string) =>
  readdirSync(dir(root))
    .filter((f) => f.endsWith(ext) && /^\d{4}_/.test(f))
    .sort()
    .map((f) => f.slice(18, -ext.length));

/** Every breach of the order rule in the folder. */
const problems = (root: string, ext: string) => orderProblems(readMigrations(dir(root), ext, createEmitHelpers(true)));

/** On Go, every migration file is registered under its own name and nothing else is. */
function expectRegistryMatches(root: string, ext: string): void {
  if (ext !== '.go') return;
  const registry = readFileSync(join(dir(root), 'migrations.go'), 'utf8');
  const names = [...registry.matchAll(/Name: "([^"]+)"/g)].map((m) => m[1]).sort();
  const files = readdirSync(dir(root))
    .filter((f) => /^\d{4}_.*\.go$/.test(f))
    .map((f) => f.slice(0, -3))
    .sort();
  expect(names).toEqual(files);
}

const T0 = new Date(Date.UTC(2026, 3, 1, 9, 0, 0));
const at = (seconds: number) => () => new Date(T0.getTime() + seconds * 1000);

describe('a new parent of an existing child, itself the child of another new table (review N1)', () => {
  const order_ = doc('Order', { customer_id: fk('customers') });
  const region = doc('Region');
  const customer = doc('Customer', { region_id: fk('regions') });

  it.each(BACKENDS)('%s: Order then Region in one run, then Customer: every table before its dependents', async (backend, ext) => {
    const root = project(backend);
    // Order (the child) first, with Region: no edge between them, so name order.
    await planAndGenerateMany([order_, region], { out: root, now: at(0), backend });
    expect(order(root, ext)).toEqual(['create_orders_table', 'create_regions_table']);
    // Then Customer, which Order needs and which needs Region: there is no second
    // before Order and after Region, so Order (which cannot have run) is re-dated.
    const plan = await planAndGenerateMany([order_, region, customer], { out: root, now: at(0), backend });
    expect(order(root, ext)).toEqual(['create_regions_table', 'create_customers_table', 'create_orders_table']);
    expect(problems(root, ext)).toEqual([]);
    expectRegistryMatches(root, ext);
    const moved = plan.resources.flatMap((r) => r.actions).filter((a) => /re-dated/.test(a.reason ?? ''));
    expect(moved.map((a) => a.kind).sort()).toEqual(['DELETE', 'WRITE']);
    // And a run after that writes nothing.
    const again = await planAndGenerateMany([order_, region, customer], { out: root, now: at(0), backend });
    expect(again.resources.flatMap((r) => r.actions).filter((a) => a.kind === 'WRITE' || a.kind === 'DELETE')).toEqual([]);
  });

  it.each(BACKENDS)('%s: Region, Order and Customer one at a time in the same second', async (backend, ext) => {
    const root = project(backend);
    for (const d of [region, order_, customer]) await planAndGenerate(d, { out: root, now: at(0), backend });
    expect(order(root, ext)).toEqual(['create_regions_table', 'create_customers_table', 'create_orders_table']);
    expect(problems(root, ext)).toEqual([]);
    expectRegistryMatches(root, ext);
  });

  it.each(BACKENDS)('%s: a parent with a free second before its child takes it and moves nothing', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerate(order_, { out: root, now: at(10), backend });
    const before = readdirSync(dir(root)).find((f) => f.includes('create_orders_table'));
    await planAndGenerate(customer, { out: root, now: at(20), backend });
    expect(order(root, ext)).toEqual(['create_customers_table', 'create_orders_table']);
    expect(readdirSync(dir(root))).toContain(before);
    expect(problems(root, ext)).toEqual([]);
  });

  it('the CLI walks the sequence and `udo check` passes', () => {
    const root = project('laravel');
    writeUdos(root, [order_, region]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    writeUdos(root, [customer]);
    const gen = cli(['gen', 'udo/'], root);
    expect(gen.status, gen.stderr).toBe(0);
    expect(gen.stdout).toContain('re-dated');
    const check = cli(['check', 'udo/'], root);
    expect(check.status, check.stdout).toBe(0);
  }, 60_000);
});

describe('udo gen --force after a cycle (review N2, N3)', () => {
  const team = doc('Team', { owner_id: fk('members', true) });
  const member = doc('Member', { team_id: fk('teams') });
  // An appended value with no accessor (PHP) warns, and so runs the batch's second backend pass.
  const memberWarned = doc('Member', { team_id: fk('teams') }, { appends: { is_new: { type: 'boolean' } } });

  const expectCycleIntact = (root: string, ext: string) => {
    const files = readdirSync(dir(root)).filter((f) => f.endsWith(ext) && /^\d{4}_/.test(f));
    const create = readFileSync(join(dir(root), files.find((f) => f.includes('create_teams_table'))!), 'utf8');
    expect(create).not.toContain('owner_id');
    const adds = files.filter((f) => !f.includes('create_') && readFileSync(join(dir(root), f), 'utf8').includes('owner_id'));
    expect(adds).toHaveLength(1);
    expect(order(root, ext).slice(-1)[0]).toMatch(/owner_id|alter_teams/);
    expect(readSnapshot(root, 'Team')?.fields.owner_id).toBeDefined();
    expect(pendingSchemaChange(root, team)).toBeNull();
    expect(problems(root, ext)).toEqual([]);
    expectRegistryMatches(root, ext);
  };

  it.each(BACKENDS)('%s: a --force run after the cycle leaves the deferred key out of the create migration', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerateMany([team, member], { out: root, now: at(0), backend });
    expectCycleIntact(root, ext);
    const forced = await planAndGenerateMany([team, member], { out: root, now: at(30), backend, force: true });
    expectCycleIntact(root, ext);
    const teams = forced.resources.find((r) => r.resource === 'Team')!.actions.find((a) => /create_teams_table/.test(a.path))!;
    expect(teams.reason).toContain('without owner_id, which a later migration adds');
    // A single-file --force of the cycle member too.
    await planAndGenerate(team, { out: root, now: at(40), backend, force: true });
    expectCycleIntact(root, ext);
  });

  it.each(BACKENDS)('%s: --force on the first run keeps the whole snapshot through the second pass', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerateMany([team, memberWarned], { out: root, now: at(0), backend, force: true });
    expectCycleIntact(root, ext);
    expect(readSnapshot(root, 'Member')?.fields.team_id).toBeDefined();
  });

  it.each(BACKENDS)('%s: udo migrate after --force writes nothing more', (backend, ext) => {
    const root = project(backend);
    writeUdos(root, [team, memberWarned]);
    expect(cli(['gen', 'udo/', '--force'], root).status).toBe(0);
    expect(cli(['gen', 'udo/', '--force'], root).status).toBe(0);
    const before = readdirSync(dir(root)).sort();
    const migrate = cli(['migrate', 'udo/'], root);
    expect(migrate.status, migrate.stderr).toBe(0);
    expect(readdirSync(dir(root)).sort()).toEqual(before);
    expectCycleIntact(root, ext);
    const check = cli(['check', 'udo/', '--json'], root);
    expect(JSON.parse(check.stdout).errors).toEqual([]);
  }, 120_000);

  it.each(BACKENDS)('%s: --force leaves a create migration alone when a later migration does more than add', async (backend) => {
    const root = project(backend);
    const tag = doc('Tag', { note: { type: 'string', nullable: true, max: 50 } });
    await planAndGenerate(tag, { out: root, now: at(0), backend });
    writeUdos(root, [doc('Tag')]);
    expect(cli(['migrate', 'udo/Tag.udo.json'], root).status).toBe(0);
    const before = readdirSync(dir(root)).map((f) => [f, readFileSync(join(dir(root), f), 'utf8')]);
    const plan = await planAndGenerate(doc('Tag'), { out: root, now: at(60), backend, force: true });
    const create = plan.find((a) => /create_tags_table/.test(a.path))!;
    expect(create.kind).toBe('SKIP-MIGRATION-PRESENT');
    expect(create.reason).toMatch(/Not re-emitted \(--force\): .* does more to tags than add columns/);
    expect(readdirSync(dir(root)).map((f) => [f, readFileSync(join(dir(root), f), 'utf8')])).toEqual(before);
  }, 60_000);
});

describe('single-file gen of each member of a cycle (review N4)', () => {
  const team = doc('Team', { owner_id: fk('members', true) });
  const member = doc('Member', { team_id: fk('teams') });

  it.each(BACKENDS)('%s: the first member is refused with the fix, and the directory then generates', (backend, ext) => {
    const root = project(backend);
    writeUdos(root, [team, member]);
    for (const file of ['udo/Team.udo.json', 'udo/Member.udo.json']) {
      const result = cli(['gen', file, '--json'], root);
      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout);
      expect(report.errors[0].message).toMatch(/is in a foreign-key cycle with (Member|Team)/);
      expect(report.errors[0].message).toContain('`udo gen udo/`');
      expect(existsSync(dir(root))).toBe(false);
    }
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    expect(problems(root, ext)).toEqual([]);
  }, 90_000);

  it.each(BACKENDS)('%s: a second member whose partner was generated alone is refused, naming the file to delete', async (backend) => {
    const root = project(backend);
    // Team alone, before the Member UDO existed (the API does not read siblings).
    await planAndGenerate(team, { out: root, now: at(0), backend });
    const before = readdirSync(dir(root)).sort();
    await expect(planAndGenerate(member, { out: root, now: at(1), backend })).rejects.toThrow(MigrationOrderError);
    await expect(planAndGenerate(member, { out: root, now: at(1), backend })).rejects.toThrow(
      /form a foreign-key cycle.*create_teams_table.*Delete it.*Team\.snapshot\.json.*`udo gen udo\/`/,
    );
    expect(readdirSync(dir(root)).sort()).toEqual(before);
  });
});

describe('udo check verifies the order rule over the whole folder', () => {
  it.each(BACKENDS)('%s: a migration dated before a table it needs is an error', (backend, ext) => {
    const root = project(backend);
    writeUdos(root, [doc('Customer'), doc('Order', { customer_id: fk('customers') })]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    expect(JSON.parse(cli(['check', 'udo/', '--json'], root).stdout).errors).toEqual([]);
    // Date the child before its parent by hand (on Go, its Name in migrations.All too: that is what Laravel Go orders by).
    const child = readdirSync(dir(root)).find((f) => f.endsWith(`_create_orders_table${ext}`))!;
    const early = `2001_01_01_000000${child.slice(17)}`;
    renameSync(join(dir(root), child), join(dir(root), early));
    if (ext === '.go') {
      const registry = join(dir(root), 'migrations.go');
      writeFileSync(registry, readFileSync(registry, 'utf8').replace(child.slice(0, -3), early.slice(0, -3)));
    }
    const check = cli(['check', 'udo/', '--json'], root);
    expect(check.status).toBe(1);
    const errors = JSON.parse(check.stdout).errors as { message: string; file: string; hint: string }[];
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain(`${early} has a foreign key to customers, which database/migrations/`);
    expect(errors[0]!.file).toBe(`database/migrations/${early}`);
    expect(errors[0]!.hint).toContain('Rename');
  }, 90_000);

  it('reads the three formats alike', () => {
    const php = describeMigration(
      '2026_01_01_000000_x.php',
      "<?php\nreturn new class extends Migration {\n public function up(): void {\n Schema::create('orders', function (Blueprint $table) {\n $table->foreignId('customer_id')->constrained('customers');\n $table->foreignId('order_line_id')->constrained();\n $table->foreign('tag_id')->references('id')->on('tags');\n });\n Schema::table('regions', fn ($t) => null);\n }\n public function down(): void { Schema::create('gone', fn () => null); }\n};",
    );
    expect(php).toMatchObject({ creates: ['orders'], alters: ['regions'], references: ['customers', 'order_lines', 'tags'] });
    const go = describeMigration(
      '2026_01_01_000000_x.go',
      'func f(ctx context.Context) error {\n\treturn schema.Create(ctx, "orders", func(table *schema.Blueprint) {\n\t\ttable.ForeignID("customer_id").References("customers")\n\t})\n}\nfunc g(ctx context.Context) error { return schema.Alter(ctx, "regions", nil) }',
    );
    expect(go).toMatchObject({ creates: ['orders'], alters: ['regions'], references: ['customers'] });
    const rs = describeMigration(
      '2026_01_01_000000_x.rs',
      '//! Generated once by udo-gen from the Order UDO.\ntx.schema()\n  .create("orders", |table| {\n    table.foreign_id("customer_id").references("customers");\n  })\n  .await?;\ntx.schema().alter("regions", |t| {}).await',
    );
    expect(rs).toMatchObject({ creates: ['orders'], alters: ['regions'], references: ['customers'], generated: true, resource: 'Order' });
  });
});

describe('the order rule refuses to re-date a migration udo-gen did not write', () => {
  it('names the file to re-date by hand', async () => {
    const root = project('laravel');
    await planAndGenerate(doc('Region'), { out: root, now: at(5), backend: 'laravel' });
    // A hand-written migration that needs customers, dated before regions.
    writeFileSync(
      join(dir(root), '2026_04_01_090000_create_orders_table.php'),
      "<?php\nreturn new class extends Migration {\n public function up(): void {\n Schema::create('orders', function ($table) {\n $table->foreignId('customer_id')->constrained('customers');\n });\n }\n};\n",
    );
    await expect(
      planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(10), backend: 'laravel' }),
    ).rejects.toThrow(/udo gen re-dates only its own migrations: give that file a later stamp by hand/);
  });
});

/*
 * Review 3. Each block names the finding it pins down; each scenario failed on
 * 8ede1eb.
 */

/** Every stamped migration file of a format, with its contents. */
const filesOf = (root: string, ext: string) =>
  Object.fromEntries(
    readdirSync(dir(root))
      .filter((f) => f.endsWith(ext) && /^\d{4}_/.test(f))
      .sort()
      .map((f) => [f, readFileSync(join(dir(root), f), 'utf8')]),
  );

/** A hand-written migration in a backend's own format, around a body of Schema / schema / tx.schema() calls. */
function handWritten(ext: string, body: { php: string; go: string; rs: string }, fn = 'handWritten'): string {
  if (ext === '.php') {
    return `<?php\n\nuse Illuminate\\Database\\Migrations\\Migration;\nuse Illuminate\\Database\\Schema\\Blueprint;\nuse Illuminate\\Support\\Facades\\Schema;\n\nreturn new class extends Migration\n{\n    public function up(): void\n    {\n${body.php}\n    }\n};\n`;
  }
  if (ext === '.go') {
    return `package migrations\n\nimport (\n\t"context"\n\n\t"go.laravel.com/schema"\n)\n\nfunc ${fn}(ctx context.Context) error {\n${body.go}\n}\n`;
  }
  return `use laravel::db::AnyTransaction;\n\npub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {\n${body.rs}\n}\n`;
}

describe('re-dating never loses or overwrites a migration (review 3, C1)', () => {
  const order_ = doc('Order', { customer_id: fk('customers') });
  const region = doc('Region');
  const shipment = doc('Shipment', { order_id: fk('orders') });
  const customer = doc('Customer', { region_id: fk('regions') });

  it.each(BACKENDS)('%s: migrations a teammate dated ahead of this clock, with a gap, all survive the move', async (backend, ext) => {
    const root = project(backend);
    // A teammate whose clock runs ahead writes Order and Region, then Shipment 4 s later.
    await planAndGenerateMany([order_, region], { out: root, now: at(0), backend });
    await planAndGenerate(shipment, { out: root, now: at(4), backend });
    const before = filesOf(root, ext);
    expect(Object.keys(before).map((f) => f.slice(11, 17))).toEqual(['090000', '090001', '090004']);
    // Here the clock reads T0 again: no second is free before orders, so orders and shipments move.
    const plan = await planAndGenerate(customer, { out: root, now: at(0), backend });
    expect(order(root, ext)).toEqual(['create_regions_table', 'create_customers_table', 'create_orders_table', 'create_shipments_table']);
    const after = filesOf(root, ext);
    // Every moved file is there under a new name, with its contents, and every new name sorts after every old one.
    const contents = (files: Record<string, string>, table: string) => Object.entries(files).find(([f]) => f.includes(`_create_${table}_table`))![1];
    for (const table of ['orders', 'shipments', 'regions']) expect(contents(after, table)).toBe(contents(before, table));
    const newest = Object.keys(before).sort().slice(-1)[0]!;
    for (const name of Object.keys(after).filter((f) => !(f in before))) expect(name > newest).toBe(true);
    expect(problems(root, ext)).toEqual([]);
    expectRegistryMatches(root, ext);
    const writes = plan.filter((a) => a.kind === 'WRITE' && /re-dated/.test(a.reason ?? ''));
    expect(writes).toHaveLength(2);
    expect(writes[0]!.reason).toContain('MySQL and MariaDB');
  });

  it('PHP: two alters of one table, with a gap, keep their own contents', async () => {
    const root = project('laravel');
    await planAndGenerateMany([order_, region], { out: root, now: at(0), backend: 'laravel' });
    const alter = (column: string) =>
      "<?php\n\n// Auto-generated ALTER migration from the Order UDO diff by udo-gen (`udo migrate`).\n\nuse Illuminate\\Database\\Migrations\\Migration;\nuse Illuminate\\Database\\Schema\\Blueprint;\nuse Illuminate\\Support\\Facades\\Schema;\n\n" +
      `return new class extends Migration\n{\n    public function up(): void\n    {\n        Schema::table('orders', function (Blueprint $table) {\n            $table->string('${column}')->nullable();\n        });\n    }\n};\n`;
    // Two seconds and four after create_orders: a gap, and one suffix.
    const orders = stampTime(readdirSync(dir(root)).find((f) => f.includes('_create_orders_table'))!)!;
    writeFileSync(join(dir(root), `${formatStamp(orders + 2000)}_alter_orders_table.php`), alter('note'));
    writeFileSync(join(dir(root), `${formatStamp(orders + 4000)}_alter_orders_table.php`), alter('total'));
    await planAndGenerate(customer, { out: root, now: at(0), backend: 'laravel' });
    const alters = Object.entries(filesOf(root, '.php')).filter(([f]) => f.includes('_alter_orders_table'));
    expect(alters.map(([, c]) => /\$table->string\('(\w+)'\)/.exec(c)![1])).toEqual(['note', 'total']);
    expect(order(root, '.php')).toEqual(['create_regions_table', 'create_customers_table', 'create_orders_table', 'alter_orders_table', 'alter_orders_table']);
    expect(problems(root, '.php')).toEqual([]);
  });

  it('moveMigrations refuses a move onto a name being removed, or its own, and writes nothing', () => {
    const root = project('laravel');
    mkdirSync(dir(root), { recursive: true });
    writeFileSync(join(dir(root), '2026_04_01_090000_a.php'), 'a');
    writeFileSync(join(dir(root), '2026_04_01_090001_b.php'), 'b');
    const helpers = createEmitHelpers(true);
    expect(() => moveMigrations(dir(root), 't', [{ from: '2026_04_01_090000_a.php', to: '2026_04_01_090000_a.php' }], helpers, 'migration')).toThrow(/new name is its old one/);
    expect(() =>
      moveMigrations(
        dir(root),
        't',
        [
          { from: '2026_04_01_090000_a.php', to: '2026_04_01_090001_b.php' },
          { from: '2026_04_01_090001_b.php', to: '2026_04_01_090002_b.php' },
        ],
        helpers,
        'migration',
      ),
    ).toThrow(/onto a migration that is being re-dated/);
    expect(helpers.planned.size).toBe(0);
  });

  it('the Go registry renames every entry once, even along a chain', () => {
    const before = 'package migrations\n\nimport "go.laravel.com/db"\n\nvar All = []db.Migration{\n\t{Name: "a", Run: fa},\n\t{Name: "b", Run: fb},\n}\n';
    const { contents } = patchRegistry(before, [], [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ]);
    expect([...contents.matchAll(/Name: "(\w)", Run: (\w+)/g)].map((m) => `${m[1]}=${m[2]}`)).toEqual(['b=fa', 'c=fb']);
  });
});

describe('--force reads what a later migration adds from its column calls (review 3, I1)', () => {
  const post = doc('Post', { draft: { type: 'text', nullable: true } });
  const withStatus = doc('Post', { draft: { type: 'text', nullable: true }, status: { type: 'string', max: 20, default: 'draft' } });

  it.each(BACKENDS)('%s: a later default equal to a column name leaves that column in the create migration', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerate(post, { out: root, now: at(0), backend });
    writeUdos(root, [withStatus]);
    const migrate = cli(['migrate', 'udo/Post.udo.json'], root);
    expect(migrate.status, migrate.stderr).toBe(0);
    const plan = await planAndGenerate(withStatus, { out: root, now: at(60), backend, force: true });
    const create = plan.find((a) => /create_posts_table/.test(a.path))!;
    expect(create.reason).toContain('without status, which a later migration adds');
    expect(create.reason).not.toMatch(/without[^.]*draft/);
    const source = readFileSync(create.path, 'utf8');
    expect(source).toMatch(/text\(\s*['"]draft['"]/i);
    expect(source).not.toMatch(/['"]status['"]/);
  }, 60_000);

  it('laterChanges takes the column, never the default, the referenced table or the table', () => {
    const root = project('laravel');
    mkdirSync(dir(root), { recursive: true });
    writeFileSync(join(dir(root), '2026_04_01_090000_create_posts_table.php'), handWritten('.php', { php: "Schema::create('posts', fn ($t) => $t->id());", go: '', rs: '' }));
    writeFileSync(
      join(dir(root), '2026_04_01_090001_alter_posts_table.php'),
      "<?php\n// udo-gen (`udo migrate`)\nreturn new class extends Migration {\n public function up(): void {\n  Schema::table('posts', function (Blueprint $table) {\n   $table->string('status')->default('draft');\n   $table->foreignId('member_id')->nullable()->constrained('members');\n   $table->morphs('subject');\n   $table->timestamps();\n  });\n }\n};\n",
    );
    const later = laterChanges(dir(root), '.php', 'posts', '2026_04_01_090000_create_posts_table.php', createEmitHelpers(true));
    expect(later.blocked).toBeNull();
    expect([...later.names].sort()).toEqual(['created_at', 'member_id', 'status', 'subject_id', 'subject_type', 'updated_at']);
  });
});

describe('placement refuses when the table is already created under another name (review 3, I2)', () => {
  const crm = {
    php: "        Schema::create('customers', function (Blueprint $table) {\n            $table->id();\n        });",
    go: '\treturn schema.Create(ctx, "customers", func(table *schema.Blueprint) {\n\t\ttable.ID()\n\t})',
    rs: '    tx.schema()\n        .create("customers", |table| {\n            table.id();\n        })\n        .await',
  };

  it.each(BACKENDS)('%s: a hand-written migration creating the table: nothing is re-dated or written', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerateMany([doc('Order', { customer_id: fk('customers') }), doc('Region')], { out: root, now: at(0), backend });
    writeFileSync(join(dir(root), `2026_04_01_085900_make_crm_tables${ext}`), handWritten(ext, crm, 'makeCrmTables'));
    const before = filesOf(root, ext);
    const run = planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend });
    await expect(run).rejects.toThrow(MigrationOrderError);
    await expect(planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend })).rejects.toThrow(
      /make_crm_tables.* already creates customers.*nothing that needs the table is re-dated.*"typeOnly": true/,
    );
    expect(filesOf(root, ext)).toEqual(before);
  });

  it('PHP: raw SQL that creates the table counts, with no dependent waiting', async () => {
    const root = project('laravel');
    mkdirSync(dir(root), { recursive: true });
    writeFileSync(
      join(dir(root), '2026_04_01_085900_make_crm_tables.php'),
      handWritten('.php', { php: "        DB::statement('CREATE TABLE IF NOT EXISTS customers (id bigint primary key)');", go: '', rs: '' }),
    );
    await expect(planAndGenerate(doc('Customer'), { out: root, now: at(0), backend: 'laravel' })).rejects.toThrow(/already creates customers/);
  });

  it('PHP: a dependent dated after a create since dropped may have run, so it is not re-dated', async () => {
    const root = project('laravel');
    await planAndGenerateMany([doc('Order', { customer_id: fk('customers') }), doc('Region')], { out: root, now: at(0), backend: 'laravel' });
    writeFileSync(join(dir(root), '2026_04_01_085900_make_crm_tables.php'), handWritten('.php', crm));
    writeFileSync(join(dir(root), '2026_04_01_090002_drop_crm_tables.php'), handWritten('.php', { php: "        Schema::dropIfExists('customers');", go: '', rs: '' }));
    const before = filesOf(root, '.php');
    await expect(planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend: 'laravel' })).rejects.toThrow(
      /make_crm_tables\.php creates customers before it, so it may well have run/,
    );
    expect(filesOf(root, '.php')).toEqual(before);
  });

  it('PHP: a table created then dropped by the folder is created again', async () => {
    const root = project('laravel');
    mkdirSync(dir(root), { recursive: true });
    writeFileSync(join(dir(root), '2026_04_01_085900_make_crm_tables.php'), handWritten('.php', crm));
    writeFileSync(join(dir(root), '2026_04_01_085901_drop_crm_tables.php'), handWritten('.php', { php: "        Schema::dropIfExists('customers');", go: '', rs: '' }));
    await planAndGenerate(doc('Customer'), { out: root, now: at(0), backend: 'laravel' });
    expect(order(root, '.php')).toContain('create_customers_table');
    expect(problems(root, '.php')).toEqual([]);
  });
});

describe('the parser reads the usual hand-written idioms, and says what it cannot (review 3, I3 and M3)', () => {
  const php = (body: string) => describeMigration('2026_01_01_000000_x.php', handWritten('.php', { php: body, go: '', rs: '' }));

  it('PHP: foreignIdFor, a bare constrained(), named arguments, foreignUuid', () => {
    expect(php("Schema::create('invoices', function (Blueprint $table) {\n $table->foreignIdFor(Order::class)->constrained();\n $table->foreignIdFor(\\App\\Models\\TeamMember::class, 'owner_id')->constrained()->cascadeOnDelete();\n $table->foreignIdFor(Tag::class);\n});").references).toEqual(['orders', 'team_members']);
    expect(php("Schema::create('x', function (Blueprint $table) {\n $table->foreignId('order_id')->constrained(column: 'id');\n $table->foreignId('buyer_id')->constrained(table: 'customers', column: 'id');\n $table->foreignUuid('region_uuid')->constrained(column: 'uuid');\n $table->foreignUlid('line_item_id')->constrained();\n});").references).toEqual(['orders', 'customers', 'regions', 'line_items']);
  });

  it('Go and Rust: a bare Constrained() / constrained()', () => {
    const go = describeMigration('2026_01_01_000000_x.go', handWritten('.go', { php: '', go: '\treturn schema.Create(ctx, "invoices", func(table *schema.Blueprint) {\n\t\ttable.ForeignID("order_id").\n\t\t\tConstrained().CascadeOnDelete()\n\t\ttable.ForeignID("team_member_id").Constrained()\n\t})', rs: '' }));
    expect(go).toMatchObject({ creates: ['invoices'], references: ['orders', 'team_members'], unreadable: [] });
    const rs = describeMigration('2026_01_01_000000_x.rs', handWritten('.rs', { php: '', go: '', rs: '    tx.schema()\n        .create("invoices", |table| {\n            table\n                .foreign_id("order_id")\n                .constrained()\n                .cascade_on_delete();\n        })\n        .await' }));
    expect(rs).toMatchObject({ creates: ['invoices'], references: ['orders'], unreadable: [] });
  });

  it('raw SQL creates and foreign keys, in each format', () => {
    const sql = 'CREATE TABLE invoices (id bigint primary key, order_id bigint REFERENCES orders(id))';
    expect(php(`DB::statement('${sql}');\nDB::statement(<<<'SQL'\nALTER TABLE "public"."lines" ADD CONSTRAINT fk FOREIGN KEY (tag_id) REFERENCES "tags" (id)\nSQL);`)).toMatchObject({
      creates: ['invoices'],
      alters: ['lines'],
      references: ['orders', 'tags'],
      unreadable: [],
    });
    expect(describeMigration('2026_01_01_000000_x.go', handWritten('.go', { php: '', go: `\t_, err := db.Exec(ctx, \`${sql}\`)\n\treturn err`, rs: '' }))).toMatchObject({ creates: ['invoices'], references: ['orders'], unreadable: [] });
    expect(describeMigration('2026_01_01_000000_x.rs', handWritten('.rs', { php: '', go: '', rs: `    tx.query(r#"${sql}"#).execute().await?;\n    Ok(())` }))).toMatchObject({ creates: ['invoices'], references: ['orders'], unreadable: [] });
  });

  it('a table named by a variable, a constant or SQL built at run time is reported as unreadable', () => {
    expect(php("Schema::create(self::TABLE, function (Blueprint $table) {\n $table->id();\n});").unreadable).toEqual(['Schema::create(self::TABLE, function (Blueprint $table) {']);
    expect(php("$tableNames = config('permission.table_names');\nSchema::create($tableNames['roles'], function (Blueprint $table) {\n $table->id();\n});").unreadable).toHaveLength(1);
    expect(php("DB::statement(\"CREATE TABLE {$this->table} (id int)\");").unreadable).toHaveLength(1);
    expect(php("DB::statement('CREATE TABLE ' . $name . ' (id int)');").unreadable).toHaveLength(1);
    expect(php("$table->foreignId('order_id')->constrained($this->orders);").unreadable).toHaveLength(1);
    expect(describeMigration('2026_01_01_000000_x.go', handWritten('.go', { php: '', go: '\treturn schema.Create(ctx, tableName, func(table *schema.Blueprint) {})', rs: '' })).unreadable).toHaveLength(1);
    expect(describeMigration('2026_01_01_000000_x.rs', handWritten('.rs', { php: '', go: '', rs: '    tx.schema().create(TABLE, |table| { table.id(); }).await' })).unreadable).toHaveLength(1);
    // Eloquent's create() and a literal table are not.
    expect(php("Schema::create('orders', fn ($t) => $t->id());\nOrder::query()->create(['name' => 'x']);").unreadable).toEqual([]);
  });

  it('a comment opener inside a string hides nothing (M3)', () => {
    // Each format: a string holding `/*`, then a call, then a real comment.
    const m = php("Schema::create('notes', function (Blueprint $table) {\n $table->string('pattern')->default('/*');\n});\nSchema::table('orders', function (Blueprint $table) {\n $table->string('x');\n});\n/** A docblock. */\nSchema::table('regions', fn ($t) => $t->string('y'));");
    expect(m).toMatchObject({ creates: ['notes'], alters: ['orders', 'regions'] });
    const go = describeMigration('2026_01_01_000000_x.go', 'func f(ctx context.Context) error {\n\tschema.Alter(ctx, "a", func(t *schema.Blueprint) { t.String("u").Default("/*") })\n\tschema.Alter(ctx, "orders", nil)\n\t/* a comment */\n\treturn schema.Alter(ctx, "regions", nil)\n}\n');
    expect(go.alters).toEqual(['a', 'orders', 'regions']);
    const rs = describeMigration('2026_01_01_000000_x.rs', "fn x<'a>(t: &'a str) { let c = '\"'; }\ntx.schema().alter(\"a\", |t| { t.string(\"/*\"); });\ntx.schema().alter(\"orders\", |t| { t.string(\"x\"); });\n/* a comment */\n// .create(\"ghost\"\ntx.schema().alter(\"regions\", |t| {})");
    expect(rs).toMatchObject({ creates: [], alters: ['a', 'orders', 'regions'] });
  });

  it('PHP: placement refuses to move a migration past a hand-written one that needs it through foreignIdFor', async () => {
    const root = project('laravel');
    await planAndGenerateMany([doc('Order', { customer_id: fk('customers') }), doc('Region')], { out: root, now: at(0), backend: 'laravel' });
    writeFileSync(
      join(dir(root), '2026_04_01_090002_create_invoices_table.php'),
      handWritten('.php', { php: "        Schema::create('invoices', function (Blueprint $table) {\n            $table->id();\n            $table->foreignIdFor(Order::class)->constrained();\n        });", go: '', rs: '' }),
    );
    const before = filesOf(root, '.php');
    await expect(planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend: 'laravel' })).rejects.toThrow(
      /create_invoices_table.*udo gen re-dates only its own migrations/,
    );
    expect(filesOf(root, '.php')).toEqual(before);
  });

  const unreadable = {
    php: "        Schema::create(self::TABLE, function (Blueprint $table) {\n            $table->id();\n        });",
    go: '\treturn schema.Create(ctx, invoicesTable, func(table *schema.Blueprint) {\n\t\ttable.ID()\n\t})',
    rs: '    tx.schema().create(INVOICES, |table| { table.id(); }).await',
  };

  it.each(BACKENDS)('%s: placement will not re-date past a migration it cannot read, and check says it could not verify it', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerateMany([doc('Order', { customer_id: fk('customers') }), doc('Region')], { out: root, now: at(0), backend });
    writeFileSync(join(dir(root), `2026_04_01_090002_create_invoices${ext}`), handWritten(ext, unreadable, 'createInvoices'));
    const before = filesOf(root, ext);
    await expect(planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend })).rejects.toThrow(
      /create_invoices.* names a table udo gen cannot read.*may need a table the re-dated migrations create/,
    );
    expect(filesOf(root, ext)).toEqual(before);
    // udo check does not pass the file silently.
    writeUdos(root, [doc('Order', { customer_id: fk('customers') }), doc('Region')]);
    const check = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout);
    expect(check.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(/create_invoices\.(php|go|rs): could not verify its order/);
  }, 60_000);
});

describe('a pivot whose table is new in the run is dated last (review 3, M1)', () => {
  it.each(BACKENDS)('%s: a parent dated before its child still gets its pivot', async (backend, ext) => {
    const root = project(backend);
    await planAndGenerate(doc('Region'), { out: root, now: at(0), backend });
    await planAndGenerate(doc('Order', { customer_id: fk('customers') }), { out: root, now: at(10), backend });
    await planAndGenerate(doc('Tag'), { out: root, now: at(20), backend });
    const customer = doc('Customer', {}, { relationships: { regions: { type: 'belongsToMany', model: 'Region' } } });
    const plan = await planAndGenerate(customer, { out: root, now: at(30), backend });
    const pivot = plan.find((a) => /pivot/.test(a.artifact) && /customer_region/.test(a.path));
    expect(pivot?.kind, pivot?.warning).toBe('WRITE');
    expect(order(root, ext)).toEqual(['create_regions_table', 'create_customers_table', 'create_orders_table', 'create_tags_table', 'create_customer_region_table']);
    expect(problems(root, ext)).toEqual([]);
    expectRegistryMatches(root, ext);
  });
});

describe('udo check sees the migrations folder as the framework runs it (review 3, M2 and M6)', () => {
  const customer = doc('Customer');
  const order_ = doc('Order', { customer_id: fk('customers') });

  it.each(BACKENDS)('%s: a resource with no create migration is an error', (backend, ext) => {
    const root = project(backend);
    writeUdos(root, [customer, order_]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    const gone = readdirSync(dir(root)).find((f) => f.endsWith(`_create_customers_table${ext}`))!;
    rmSync(join(dir(root), gone));
    if (ext === '.go') {
      const registry = join(dir(root), 'migrations.go');
      writeFileSync(registry, readFileSync(registry, 'utf8').replace(new RegExp(`.*${gone.slice(0, -3)}.*\\n`), ''));
    }
    const check = cli(['check', 'udo/', '--json'], root);
    expect(check.status).toBe(1);
    const errors = JSON.parse(check.stdout).errors as { message: string }[];
    expect(errors.map((e) => e.message)).toContainEqual(expect.stringMatching(/Customer: no migration in database\/migrations creates its table customers/));
  }, 60_000);

  it('Go: migrations.All out of step with the files is an error, and the order is read by Name', () => {
    const root = project('laravel-go');
    writeUdos(root, [customer, order_]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    const registry = join(dir(root), 'migrations.go');
    const original = readFileSync(registry, 'utf8');
    const orders = readdirSync(dir(root)).find((f) => f.endsWith('_create_orders_table.go'))!;
    const messages = () => (JSON.parse(cli(['check', 'udo/', '--json'], root).stdout).errors as { message: string }[]).map((e) => e.message);
    // An entry whose file is gone (the build fails).
    const kept = readFileSync(join(dir(root), orders), 'utf8');
    rmSync(join(dir(root), orders));
    expect(messages()).toContainEqual(expect.stringMatching(/migrations\.go lists .*create_orders_table, whose function createOrdersTable no stamped migration file defines/));
    writeFileSync(join(dir(root), orders), kept);
    // A file no entry lists (it never runs).
    writeFileSync(registry, original.replace(/.*create_orders_table.*\n/, ''));
    expect(messages()).toContainEqual(expect.stringMatching(/create_orders_table\.go is not listed in migrations\.All/));
    // An entry renamed without its file: the Name decides the order, so the child now runs first.
    writeFileSync(registry, original.replace(orders.slice(0, -3), `2001_01_01_000000_create_orders_table`));
    const out = messages();
    expect(out).toContainEqual(expect.stringMatching(/lists createOrdersTable as 2001_01_01_000000_create_orders_table, but it is defined in/));
    expect(out).toContainEqual(expect.stringMatching(/2001_01_01_000000_create_orders_table\.go has a foreign key to customers/));
  }, 90_000);

  it('PHP: a directory registered with loadMigrationsFrom is checked with the rest, and one it cannot read is a warning', () => {
    const root = project('laravel');
    writeUdos(root, [customer]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    mkdirSync(join(root, 'app/Providers'), { recursive: true });
    mkdirSync(join(root, 'database/migrations/tenant'), { recursive: true });
    writeFileSync(
      join(root, 'app/Providers/TenantServiceProvider.php'),
      "<?php\nnamespace App\\Providers;\nclass TenantServiceProvider extends ServiceProvider {\n public function boot(): void {\n  $this->loadMigrationsFrom(database_path('migrations/tenant'));\n  $this->loadMigrationsFrom($this->app->basePath(config('tenancy.path')));\n }\n}\n",
    );
    writeFileSync(
      join(root, 'database/migrations/tenant/2001_01_01_000000_create_visits_table.php'),
      handWritten('.php', { php: "        Schema::create('visits', function (Blueprint $table) {\n            $table->foreignId('customer_id')->constrained();\n        });", go: '', rs: '' }),
    );
    const check = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout);
    expect(check.errors.map((e: { message: string }) => e.message)).toContainEqual(
      expect.stringMatching(/^database\/migrations\/tenant\/2001_01_01_000000_create_visits_table\.php has a foreign key to customers/),
    );
    expect(check.warnings.map((w: { message: string }) => w.message).join('\n')).toMatch(/app\/Providers\/TenantServiceProvider\.php loads migrations from a directory udo check cannot read/);
  }, 60_000);

  it('PHP: a table created twice with no drop between is an error', () => {
    const root = project('laravel');
    writeUdos(root, [customer]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    writeFileSync(
      join(dir(root), '2099_01_01_000000_make_customers.php'),
      handWritten('.php', { php: "        Schema::create('customers', fn (Blueprint $table) => $table->id());", go: '', rs: '' }),
    );
    const errors = JSON.parse(cli(['check', 'udo/', '--json'], root).stdout).errors as { message: string }[];
    expect(errors.map((e) => e.message)).toContainEqual(expect.stringMatching(/2099_01_01_000000_make_customers\.php creates customers, which .*create_customers_table\.php already creates/));
  }, 60_000);
});

describe('what a re-dating says, by kind and by database (review 4, I1)', () => {
  const order_ = doc('Order', { customer_id: fk('customers') });
  const region = doc('Region');
  const customer = doc('Customer', { region_id: fk('regions') });
  const alter = {
    php: "        Schema::table('products', function (Blueprint $table) {\n            $table->foreignId('category_id')->nullable()->constrained('categories')->nullOnDelete();\n        });",
    go: '\treturn schema.Alter(ctx, "products", func(table *schema.Blueprint) {\n\t\ttable.ForeignID("category_id").Nullable().Constrained("categories").NullOnDelete()\n\t})',
    rs: '    tx.schema()\n        .alter("products", |table| {\n            table.foreign_id("category_id").nullable().constrained("categories").null_on_delete();\n        })\n        .await',
  };

  it.each(BACKENDS)('%s: a re-dated alter is told to drop the columns it added, never the table', (backend, ext) => {
    const name = `2026_04_01_090000_add_category_id_to_products_table${ext}`;
    const source = handWritten(ext, alter);
    const said = redateCaveat(describeMigration(name, source), source, backend);
    expect(said).toMatch(/can have left the column it adds \(products\.category_id\) behind: drop that column before migrating again, never the table products itself/);
    expect(said).not.toMatch(/half made|drop that table|half-made/);
    const create = handWritten(ext, {
      php: "        Schema::create('orders', fn (Blueprint $table) => $table->foreignId('customer_id')->constrained());",
      go: '\treturn schema.Create(ctx, "orders", func(table *schema.Blueprint) {\n\t\ttable.ForeignID("customer_id").Constrained()\n\t})',
      rs: '    tx.schema().create("orders", |table| { table.foreign_id("customer_id").constrained(); }).await',
    });
    expect(redateCaveat(describeMigration(`2026_04_01_090000_create_orders_table${ext}`, create), create, backend)).toMatch(/can have left orders behind, half made and empty: drop that table/);
  });

  it.each(BACKENDS)('%s: a `udo migrate` alter re-dated after a new parent carries the alter caveat, and check passes', (backend, ext) => {
    const root = project(backend);
    const product = doc('Product');
    writeUdos(root, [product]);
    expect(cli(['gen', 'udo/'], root).status).toBe(0);
    writeUdos(root, [doc('Product', { category_id: fk('categories', true) })]);
    const migrate = cli(['migrate', 'udo/Product.udo.json'], root);
    expect(migrate.status, migrate.stdout + migrate.stderr).toBe(0);
    writeUdos(root, [doc('Group')]);
    expect(cli(['gen', 'udo/Group.udo.json'], root).status).toBe(0);
    writeUdos(root, [doc('Category', { group_id: fk('groups') })]);
    const gen = cli(['gen', 'udo/Category.udo.json'], root);
    expect(gen.status, gen.stdout + gen.stderr).toBe(0);
    // Its name differs by backend (PHP and Rust: alter_products_table).
    const alterName = { '.php': 'alter_products_table', '.go': 'add_category_id_to_products_table', '.rs': 'add_category_id_to_products' }[ext];
    expect(gen.stdout).toMatch(new RegExp(`re-dated from \\S+_${alterName}\\${ext}( \\(its function renamed with the new stamp\\))? to run after the create migration of categories`));
    expect(gen.stdout).toMatch(/products\.category_id/);
    expect(gen.stdout).not.toMatch(/half made|half-made/);
    expect(order(root, ext).slice(-2)).toEqual(['create_categories_table', alterName]);
    // Go: the alter's function took its new stamp, in the file and in migrations.All (M4).
    if (ext === '.go') {
      const file = readdirSync(dir(root)).find((f) => f.includes(`_${alterName}`))!;
      const fn = /func (\w+)\(/.exec(readFileSync(join(dir(root), file), 'utf8'))![1]!;
      expect(fn.endsWith(file.slice(0, 17).replace(/_/g, ''))).toBe(true);
      expect(readFileSync(join(dir(root), 'migrations.go'), 'utf8')).toContain(`{Name: "${file.slice(0, -3)}", Run: ${fn}}`);
    }
    const check = cli(['check', 'udo/', '--json'], root);
    expect(JSON.parse(check.stdout).errors).toEqual([]);
  }, 120_000);

  const sqliteRefusal = /It will not: the app's database is SQLite \((.*)\), which accepts a foreign key to a table that does not exist yet/;

  it.each([
    ['laravel', '.env', 'DB_CONNECTION=sqlite\n', 'DB_CONNECTION=sqlite in .env'],
    ['laravel', 'artisan', '#!/usr/bin/env php\n', "Laravel's default connection"],
    ['laravel', 'config/database.php', "<?php\nreturn ['default' => env('DB_CONNECTION', 'sqlite')];\n", "config/database.php's default connection (sqlite)"],
    ['laravel-go', '.env', 'DATABASE_URL=sqlite://storage/app.sqlite\n', 'DATABASE_URL=sqlite:'],
    ['laravel-rust', '.env', 'DB_CONNECTION=sqlite\n', 'DB_CONNECTION=sqlite in .env'],
  ])('%s: on SQLite (%s) a child that may have run is not re-dated', async (backend, file, contents, said) => {
    const root = project(backend);
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), contents);
    const ext = BACKENDS.find(([b]) => b === backend)![1];
    await planAndGenerateMany([order_, region], { out: root, now: at(0), backend });
    const before = filesOf(root, ext);
    const message = await planAndGenerate(customer, { out: root, now: at(0), backend }).catch((e: Error) => e.message);
    expect(message).toMatch(sqliteRefusal);
    expect(message).toContain(said);
    expect(message).toMatch(/Give \S+create_orders_table\S* a stamp at least two seconds after \S+create_regions_table\S* by hand .* then run udo gen again: it dates the customers create migration between them/);
    expect(filesOf(root, ext)).toEqual(before);
  });

  it('a Postgres app is re-dated without the SQLite note; an app whose database is unknown gets it', async () => {
    const pg = project('laravel-go');
    writeFileSync(join(pg, '.env'), 'DATABASE_URL=postgres://postgres@127.0.0.1/app\n');
    await planAndGenerateMany([order_, region], { out: pg, now: at(0), backend: 'laravel-go' });
    const plan = await planAndGenerate(customer, { out: pg, now: at(0), backend: 'laravel-go' });
    const moved = plan.find((a) => a.kind === 'WRITE' && /re-dated/.test(a.reason ?? ''))!;
    expect(moved.reason).toMatch(/so on PostgreSQL, MySQL and MariaDB it cannot have run/);
    expect(moved.reason).not.toMatch(/SQLite/);
    const unknown = project('laravel');
    await planAndGenerateMany([order_, region], { out: unknown, now: at(0), backend: 'laravel' });
    const said = (await planAndGenerate(customer, { out: unknown, now: at(0), backend: 'laravel' })).find((a) => a.kind === 'WRITE' && /re-dated/.test(a.reason ?? ''))!.reason;
    expect(said).toMatch(/On SQLite, which accepts a foreign key to a table that does not exist yet, it can have run: .*`php artisan migrate:fresh`/);
  });
});

describe('review 4 minors', () => {
  const php = (body: string, extra = '') =>
    describeMigration('2026_01_01_000000_x.php', handWritten('.php', { php: body, go: '', rs: '' }).replace(/\n};\n$/, `\n${extra}\n};\n`));

  it('M1: the cannot-read refusal asks for what can be done: the waiting migrations after the parents', async () => {
    const root = project('laravel');
    await planAndGenerateMany([doc('Order', { customer_id: fk('customers') }), doc('Region')], { out: root, now: at(0), backend: 'laravel' });
    writeFileSync(join(dir(root), '2026_04_01_090002_create_invoices.php'), handWritten('.php', { php: "        Schema::create(self::TABLE, fn (Blueprint $table) => $table->id());", go: '', rs: '' }));
    const message = await planAndGenerate(doc('Customer', { region_id: fk('regions') }), { out: root, now: at(0), backend: 'laravel' }).catch((e: Error) => e.message);
    expect(message).not.toMatch(/after the new customers create migration/);
    expect(message).toMatch(/give database\/migrations\/\S+_create_orders_table\.php a stamp at least two seconds after database\/migrations\/\S+_create_regions_table\.php by hand .*then run udo gen again: it dates the customers create migration between them/);
  });

  it('M2: a PHP up() that calls its own methods is read through them; one it cannot see is unreadable', () => {
    const through = php('        $this->createTables();', "    private function createTables(): void\n    {\n        Schema::create('invoices', fn (Blueprint $table) => $table->foreignId('order_id')->constrained());\n        self::more();\n    }\n\n    private static function more(): void\n    {\n        Schema::table('orders', fn (Blueprint $table) => $table->string('x'));\n    }\n\n    public function down(): void\n    {\n        Schema::dropIfExists('invoices');\n    }");
    expect(through).toMatchObject({ creates: ['invoices'], references: ['orders'], alters: ['orders'], drops: [], unreadable: [] });
    expect(php('        $this->inherited();').unreadable).toEqual(['$this->inherited();']);
    expect(php("        $this->getConnection();\n        Schema::create('x', fn ($t) => $t->id());").unreadable).toEqual([]);
  });

  it('M3: a string outside a raw-SQL call is not SQL', () => {
    const m = php("        Schema::create('notes', function (Blueprint $table) {\n            $table->string('kind')->comment('references orders');\n        });\n        Log::info('create table foo, drop table bar');");
    expect(m).toMatchObject({ creates: ['notes'], references: [], drops: [], unreadable: [] });
    expect(describeMigration('2026_01_01_000000_x.go', handWritten('.go', { php: '', go: '\tlog.Println("alter table orders")\n\t_, err := db.Exec(ctx, "ALTER TABLE lines ADD FOREIGN KEY (tag_id) REFERENCES tags (id)")\n\treturn err', rs: '' }))).toMatchObject({ alters: ['lines'], references: ['tags'] });
    expect(describeMigration('2026_01_01_000000_x.rs', handWritten('.rs', { php: '', go: '', rs: '    tracing::info!("create table ghosts");\n    Ok(())' })).creates).toEqual([]);
  });

  it('M4: redateGoFunctions and the registry rename a stamped function with its file', () => {
    const from = '2026_04_01_090000_add_category_id_to_products_table.go';
    const to = '2026_04_01_090105_add_category_id_to_products_table.go';
    const source = 'package migrations\n\nfunc addProductsCategoryID20260401090000(ctx context.Context) error {\n\treturn nil\n}\n\nfunc helper20260401090000x() {}\n';
    expect(redateGoFunctions(source, from, to)).toContain('func addProductsCategoryID20260401090105(ctx');
    expect(redateGoFunctions(source, from, to)).toContain('func helper20260401090000x()');
    const registry = 'package migrations\n\nimport "go.laravel.com/db"\n\nvar All = []db.Migration{\n\t{Name: "2026_04_01_090000_add_category_id_to_products_table", Run: addProductsCategoryID20260401090000},\n\t{Name: "2026_04_01_080000_create_products_table", Run: createProductsTable},\n}\n';
    const { contents } = patchRegistry(registry, [], [{ from: from.slice(0, -3), to: to.slice(0, -3) }]);
    expect(contents).toContain('{Name: "2026_04_01_090105_add_category_id_to_products_table", Run: addProductsCategoryID20260401090105}');
    expect(contents).toContain('Run: createProductsTable}');
  });
});
