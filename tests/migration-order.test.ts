import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UdoDocument } from '../src/types.js';
import { createEmitHelpers, planAndGenerate } from '../src/generate/index.js';
import { pendingSchemaChange, planAndGenerateMany } from '../src/generate/batch.js';
import { describeMigration, MigrationOrderError, orderProblems, readMigrations } from '../src/generate/migration-order.js';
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
    // Date the child before its parent by hand.
    const child = readdirSync(dir(root)).find((f) => f.endsWith(`_create_orders_table${ext}`))!;
    const early = `2001_01_01_000000${child.slice(17)}`;
    renameSync(join(dir(root), child), join(dir(root), early));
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
