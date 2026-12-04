import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UdoDocument } from '../src/types.js';
import { planAndGenerate } from '../src/generate/index.js';
import {
  dependencyOrder,
  DependencyCycleError,
  expandUdoPaths,
  loadUdos,
  pendingSchemaChange,
  planAndGenerateMany,
  planDependencies,
} from '../src/generate/batch.js';
import { readSnapshot } from '../src/generate/snapshot.js';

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
  ...(nullable ? { nullable: true } : { required: true }),
});

/** Customer <- Order <- OrderLine, plus a Tag with a belongsToMany to Customer. */
const customer = doc('Customer', {}, { relationships: { tags: { type: 'belongsToMany', model: 'Tag', pivot: 'customer_tag' } } });
const order = doc('Order', { customer_id: fk('customers') });
const line = doc('OrderLine', { order_id: fk('orders'), parent_id: fk('order_lines', true) });
const tag = doc('Tag', {}, { relationships: { customers: { type: 'belongsToMany', model: 'Customer', pivot: 'customer_tag' } } });

function project(): string {
  return mkdtempSync(join(tmpdir(), 'udo-batch-'));
}

function writeUdos(root: string, docs: UdoDocument[]): void {
  mkdirSync(join(root, 'udo'), { recursive: true });
  for (const d of docs) writeFileSync(join(root, 'udo', `${d.resource}.udo.json`), JSON.stringify(d, null, 2));
}

const T0 = new Date(Date.UTC(2026, 3, 1, 9, 0, 0));
const stamp = (seconds: number) => {
  const t = new Date(T0.getTime() + seconds * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}_${p(t.getUTCMonth() + 1)}_${p(t.getUTCDate())}_${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
};

describe('dependencyOrder', () => {
  it('puts parents first, breaks ties by name, and ignores self and outside references', () => {
    const items = [line, tag, order, customer, doc('Audit', { user_id: fk('users') })].map((d) => ({ doc: d }));
    expect(dependencyOrder(items).map((i) => i.doc.resource)).toEqual(['Audit', 'Customer', 'Order', 'OrderLine', 'Tag']);
    // Stable whatever the input order.
    expect(dependencyOrder([...items].reverse()).map((i) => i.doc.resource)).toEqual([
      'Audit',
      'Customer',
      'Order',
      'OrderLine',
      'Tag',
    ]);
  });

  it('follows a declared table name and includes type-only descriptions as targets', () => {
    const user = doc('User', {}, { typeOnly: true, table: 'accounts' });
    const post = doc('Post', { author_id: fk('accounts') });
    expect(dependencyOrder([{ doc: post }, { doc: user }]).map((i) => i.doc.resource)).toEqual(['User', 'Post']);
  });

  it('names a cycle of required keys and says how to break it', () => {
    const a = doc('Alpha', { beta_id: fk('betas') });
    const b = doc('Beta', { gamma_id: fk('gammas') });
    const c = doc('Gamma', { alpha_id: fk('alphas') });
    let error: unknown;
    try {
      dependencyOrder([a, b, c, customer].map((d) => ({ doc: d })));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DependencyCycleError);
    expect((error as DependencyCycleError).cycle).toEqual(['Alpha', 'Beta', 'Gamma', 'Alpha']);
    expect((error as Error).message).toContain('Foreign keys form a cycle: Alpha -> Beta -> Gamma -> Alpha');
    expect((error as Error).message).toContain('every key in it is required');
    expect((error as Error).message).toContain('Make one of those foreign keys nullable');
  });

  it('names the nullable key a composite index keeps from breaking a cycle (review N11)', () => {
    const team = doc('Team', { owner_id: fk('members', true) }, { indexes: [{ columns: ['owner_id', 'name'] }] });
    const member = doc('Member', { team_id: fk('teams') });
    let error: unknown;
    try {
      dependencyOrder([team, member].map((d) => ({ doc: d })));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DependencyCycleError);
    const message = (error as Error).message;
    expect(message).toContain('Team.owner_id is nullable, but a composite index names it');
    expect(message).toContain('Drop it from the composite index, or make another key of the cycle nullable');
    expect(message).not.toContain('Make one of those foreign keys nullable');
  });

  it('breaks a cycle at a nullable key, deferring it', () => {
    const team = doc('Team', { owner_id: fk('members', true) });
    const member = doc('Member', { team_id: fk('teams', true) });
    const plan = planDependencies([team, member].map((d) => ({ doc: d })));
    expect(plan.deferred).toEqual([{ resource: 'Member', field: 'team_id', references: 'Team' }]);
    expect(plan.ordered.map((i) => i.doc.resource)).toEqual(['Member', 'Team']);
    // A required key and a nullable one: the nullable one is deferred.
    const strict = doc('Member', { team_id: fk('teams') });
    const mixed = planDependencies([team, strict].map((d) => ({ doc: d })));
    expect(mixed.deferred).toEqual([{ resource: 'Team', field: 'owner_id', references: 'Member' }]);
    expect(mixed.ordered.map((i) => i.doc.resource)).toEqual(['Team', 'Member']);
  });

  it('leaves type-only descriptions out of the graph: a type-only User makes no cycle', () => {
    const user = doc('User', { current_team_id: fk('teams', true) }, { typeOnly: true });
    const team = doc('Team', { owner_id: fk('users') });
    const plan = planDependencies([team, user].map((d) => ({ doc: d })));
    expect(plan.deferred).toEqual([]);
    expect(plan.ordered.map((i) => i.doc.resource)).toEqual(['User', 'Team']);
  });

  it('leaves out a table whose create migration exists: a cycle closed later is no cycle', () => {
    const root = project();
    mkdirSync(join(root, 'database/migrations'), { recursive: true });
    writeFileSync(join(root, 'database/migrations/2026_01_01_000000_create_alphas_table.php'), '');
    const a = doc('Alpha', { beta_id: fk('betas') });
    const b = doc('Beta', { alpha_id: fk('alphas') });
    expect(() => dependencyOrder([a, b].map((d) => ({ doc: d })))).toThrow(DependencyCycleError);
    expect(dependencyOrder([a, b].map((d) => ({ doc: d })), { root }).map((i) => i.doc.resource)).toEqual(['Alpha', 'Beta']);
  });
});

describe('planAndGenerateMany', () => {
  it('dates the create migrations a second apart in dependency order, and the pivot after both ends', async () => {
    const root = project();
    await planAndGenerateMany([tag, line, order, customer], { out: root, now: () => T0 });
    const migrations = readdirSync(join(root, 'database/migrations')).sort();
    expect(migrations).toEqual([
      `${stamp(0)}_create_customers_table.php`,
      `${stamp(1)}_create_orders_table.php`,
      `${stamp(2)}_create_order_lines_table.php`,
      `${stamp(3)}_create_tags_table.php`,
      `${stamp(4)}_create_customer_tag_table.php`,
    ]);
  });

  it('spends no second on a resource whose create migration already exists, or on one dated before its existing child', async () => {
    const root = project();
    await planAndGenerate(order, { out: root, now: () => new Date(Date.UTC(2025, 0, 1, 0, 0, 0)) });
    await planAndGenerateMany([customer, order, line].map((d) => ({ path: null, doc: d })), { out: root, now: () => T0 });
    const migrations = readdirSync(join(root, 'database/migrations')).sort();
    expect(migrations).toEqual([
      '2024_12_31_235959_create_customers_table.php',
      '2025_01_01_000000_create_orders_table.php',
      `${stamp(0)}_create_order_lines_table.php`,
    ]);
  });

  it('plans the frontend manifests once, after every resource', async () => {
    const root = project();
    const plan = await planAndGenerateMany([customer, order, line], { out: root, now: () => T0 });
    const all = [...plan.resources.flatMap((r) => r.actions), ...plan.finalize];
    for (const artifact of ['manifest', 'urpc-manifest', 'model-types']) {
      expect(all.filter((a) => a.artifact === artifact)).toHaveLength(1);
    }
    expect(plan.finalize.every((a) => a.kind === 'WRITE')).toBe(true);
    expect(readFileSync(join(root, 'resources/js/udo/index.ts'), 'utf8')).toContain('OrderLine');
  });

  it('drops the pending-pivot notice once a later resource of the batch writes the pivot', async () => {
    const root = project();
    const plan = await planAndGenerateMany([customer, tag], { out: root, now: () => T0 });
    expect(plan.resources.flatMap((r) => r.actions).some((a) => a.kind === 'SKIP-PIVOT-PENDING')).toBe(false);
  });

  it('settles a Laravel Go relation to a resource later in the batch with a second backend pass', async () => {
    const root = project();
    const plan = await planAndGenerateMany([customer, tag, order], { out: root, now: () => T0, backend: 'laravel-go' });
    const model = readFileSync(join(root, 'models/customer_udo.go'), 'utf8');
    expect(model).toContain("udogen.Many(m.Tags)");
    const warnings = plan.resources.flatMap((r) => r.actions.map((a) => a.warning).filter(Boolean));
    expect(warnings.join('\n')).not.toMatch(/Customer.*tags/i);
  });

  it('writes what the single-file runs write, apart from the migration stamps', async () => {
    const batchRoot = project();
    const singleRoot = project();
    await planAndGenerateMany([customer, order, line, tag], { out: batchRoot, now: () => T0 });
    let t = 0;
    for (const d of [customer, order, line, tag]) {
      await planAndGenerate(d, { out: singleRoot, now: () => new Date(T0.getTime() + t++ * 1000) });
    }
    const files = (root: string): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else out.set(relative(root, path).replace(/^(database\/migrations\/)\d{4}_\d{2}_\d{2}_\d{6}_/, '$1'), readFileSync(path, 'utf8'));
        }
      };
      walk(root);
      return out;
    };
    const batch = files(batchRoot);
    const single = files(singleRoot);
    expect([...batch.keys()].sort()).toEqual([...single.keys()].sort());
    for (const [path, contents] of batch) expect(contents, path).toBe(single.get(path));
  });
});

/** A project the three backends can all generate into (Rust needs its skeleton files). */
function anyBackendProject(): string {
  const root = project();
  mkdirSync(join(root, 'src/routes'), { recursive: true });
  mkdirSync(join(root, 'src/models'), { recursive: true });
  mkdirSync(join(root, 'src/http/handlers'), { recursive: true });
  writeFileSync(join(root, 'src/lib.rs'), 'pub mod models;\npub mod routes;\n');
  writeFileSync(join(root, 'src/routes/mod.rs'), 'pub mod api;\n');
  writeFileSync(join(root, 'src/routes/api.rs'), 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n}\n');
  writeFileSync(join(root, 'src/models/mod.rs'), 'mod user;\n\npub use user::User;\n');
  writeFileSync(join(root, 'src/http/handlers/mod.rs'), 'pub mod welcome;\n');
  return root;
}

const BACKENDS = [
  ['laravel', '.php'],
  ['laravel-go', '.go'],
  ['laravel-rust', '.rs'],
] as const;

/** The migration file names, in the order the framework runs them, without the extension. */
const migrationOrder = (root: string, ext: string) =>
  readdirSync(join(root, 'database/migrations'))
    .filter((f) => f.endsWith(ext) && /^\d{4}_/.test(f))
    .sort()
    .map((f) => f.slice(18, -ext.length));

describe('migration stamps run after the last run', () => {
  it.each(BACKENDS)('%s: a child generated straight after a batch sorts after its parent', async (backend, ext) => {
    const root = anyBackendProject();
    const now = () => T0;
    const alpha = doc('Alpha');
    const delta = doc('Delta');
    await planAndGenerateMany([alpha, doc('Beta'), doc('Gamma'), delta], { out: root, now, backend });
    // The batch dated its migrations T0..T0+3; a run at the same moment comes after them.
    await planAndGenerate(doc('Review', { delta_id: fk('deltas') }), { out: root, now, backend });
    const order = migrationOrder(root, ext);
    expect(order.indexOf('create_reviews_table')).toBeGreaterThan(order.indexOf('create_deltas_table'));
  });

  it.each(BACKENDS)('%s: an alter written while the newest migration is dated ahead of the clock sorts after it', async (backend, ext) => {
    const root = anyBackendProject();
    const team = doc('Team');
    const member = doc('Member', { team_id: fk('teams', true) });
    // A batch dated a day ahead of the real clock the CLI's `udo migrate` runs on,
    // so an alter stamped from the raw clock would sort before create_members.
    const ahead = new Date(Date.now() + 24 * 3600 * 1000);
    await planAndGenerateMany([team, member], { out: root, now: () => ahead, backend });
    writeUdos(root, [doc('Team', { owner_id: fk('members', true) }), member]);
    const result = cli(['migrate', 'udo/Team.udo.json', '--backend', backend], root);
    expect(result.status, result.stderr).toBe(0);
    const order = migrationOrder(root, ext);
    const alter = order.findIndex((name) => /^(alter_teams_table|add_owner_id_to_teams(_table)?)$/.test(name));
    expect(alter).toBeGreaterThan(order.indexOf('create_members_table'));
  }, 30_000);
});

describe('a foreign-key cycle with a nullable key', () => {
  const team = doc('Team', { owner_id: fk('members', true) });
  const member = doc('Member', { team_id: fk('teams', true) });

  it.each(BACKENDS)('%s: creates both tables, then adds the deferred key in a migration of its own', async (backend, ext) => {
    const root = anyBackendProject();
    const plan = await planAndGenerateMany([team, member], { out: root, now: () => T0, backend });
    const order = migrationOrder(root, ext);
    expect(order.slice(0, 2)).toEqual(['create_members_table', 'create_teams_table']);
    // The key closing the cycle (Member.team_id) comes after both create migrations.
    expect(order.length).toBeGreaterThan(2);
    const files = readdirSync(join(root, 'database/migrations')).filter((f) => f.endsWith(ext)).sort();
    const create = readFileSync(join(root, 'database/migrations', files.find((f) => f.includes('create_members_table'))!), 'utf8');
    expect(create).not.toContain('team_id');
    const later = files.slice(2).map((f) => readFileSync(join(root, 'database/migrations', f), 'utf8')).join('\n');
    expect(later).toContain('team_id');
    expect(later).toMatch(/teams/);
    // The snapshot holds the whole document, so nothing is pending.
    expect(readSnapshot(root, 'Member')?.fields.team_id).toBeDefined();
    expect(pendingSchemaChange(root, member)).toBeNull();
    // The key's migration is reported after every resource, and only its migration carries the reason.
    expect(plan.deferred.map((r) => r.resource)).toEqual(['Member']);
    const reasoned = plan.deferred.flatMap((r) => r.actions).filter((a) => a.reason);
    expect(reasoned.length).toBeGreaterThan(0);
    expect(reasoned.every((a) => /\.(php|go|rs)$/.test(a.path) && !a.path.endsWith('migrations.go'))).toBe(true);
    expect(reasoned[0]!.reason).toContain('left out of the create migration to break a foreign-key cycle');
    expect(plan.resources.flatMap((r) => r.actions).some((a) => /break a foreign-key cycle/.test(a.reason ?? ''))).toBe(false);
  });

  it('udo gen, check and migrate on the directory all pass, then and on the next run', () => {
    const root = project();
    writeUdos(root, [team, member]);
    const gen = cli(['gen', 'udo/'], root);
    expect(gen.status, gen.stderr).toBe(0);
    const check = cli(['check', 'udo/'], root);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(cli(['migrate', 'udo/'], root).status).toBe(0);
    const again = cli(['gen', 'udo/', '--json'], root);
    expect(again.status, again.stdout).toBe(0);
    expect(JSON.parse(again.stdout).summary.written).toBe(0);
    expect(cli(['validate', 'udo/'], root).status).toBe(0);
  }, 90_000);
});

describe('a failing batch writes nothing', () => {
  it('a resource that fails its preflight stops the batch before the first file', async () => {
    const root = anyBackendProject();
    // The skeleton declares `mod user;` and has its own src/models/user.rs: a full User UDO cannot be generated.
    writeFileSync(join(root, 'src/models/user.rs'), 'pub struct User;\n');
    const before = readdirSync(root, { recursive: true }).sort();
    await expect(
      planAndGenerateMany([doc('Customer'), doc('User')], { out: root, now: () => T0, backend: 'laravel-rust' }),
    ).rejects.toThrow(/already declares `mod user;`/);
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  it('the CLI says nothing was written', () => {
    const root = anyBackendProject();
    writeFileSync(join(root, 'src/models/user.rs'), 'pub struct User;\n');
    writeUdos(root, [doc('Customer'), doc('User')]);
    const result = cli(['gen', 'udo/', '--backend', 'laravel-rust', '--json'], root);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.files).toEqual([]);
    expect(report.errors[0].hint).toContain('Nothing was written');
    expect(existsSync(join(root, 'database'))).toBe(false);
  }, 30_000);
});

describe('resource-field hooks still as scaffolded', () => {
  const withField = doc('Order', {}, { resourceFields: { can_cancel: { type: 'boolean' } } });
  it.each([
    ['laravel-go', 'handlers/orders/fields.go', 'fieldCanCancel()', /return value, errors\.New\("udo: Order\.can_cancel is not written yet"\)/, 'return true, nil'],
    ['laravel-rust', 'src/http/handlers/orders_fields.rs', 'field_can_cancel()', /Err\(wire::not_written\("Order", "can_cancel"\)\)/, 'Ok(true)'],
  ] as const)('%s: gen and check warn until the hook is written', async (backend, file, hook, stub, body) => {
    const root = anyBackendProject();
    const warning = (actions: { warning?: string }[]) => actions.map((a) => a.warning ?? '').join('\n');
    const first = await planAndGenerate(withField, { out: root, now: () => T0, backend });
    expect(warning(first)).toContain(`Order: ${file}: ${hook} is not written yet, so every Order endpoint fails (500)`);
    writeUdos(root, [withField]);
    const check = cli(['check', 'udo/', '--backend', backend, '--json'], root);
    expect(JSON.parse(check.stdout).warnings.map((w: { message: string }) => w.message).join('\n')).toContain(`${hook} is not written yet`);
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8').replace(stub, body));
    expect(warning(await planAndGenerate(withField, { out: root, now: () => T0, backend }))).not.toContain('not written yet');
  }, 60_000);
});

describe('appended values with no accessor (laravel)', () => {
  it('gen and check say the API sends null until the accessor is written', async () => {
    const root = project();
    const withAppend = doc('Order', {}, { appends: { is_late: { type: 'boolean' } } });
    const warning = (actions: { warning?: string }[]) => actions.map((a) => a.warning ?? '').join('\n');
    const first = await planAndGenerate(withAppend, { out: root, now: () => T0 });
    expect(warning(first)).toContain(
      'Order: app/Models/Order.php (with its traits and parent classes) has no accessor for the appended value is_late, so the API sends null for it (or answers 500 under Model::shouldBeStrict())',
    );
    expect(warning(first)).toContain('protected function isLate(): \\Illuminate\\Database\\Eloquent\\Casts\\Attribute');
    writeUdos(root, [withAppend]);
    expect(JSON.parse(cli(['check', 'udo/', '--json'], root).stdout).warnings.map((w: { message: string }) => w.message).join('\n')).toContain(
      'no accessor for the appended value is_late',
    );
    const model = join(root, 'app/Models/Order.php');
    writeFileSync(model, readFileSync(model, 'utf8').replace('    //\n', '    protected function isLate(): Attribute\n    {\n        return Attribute::get(fn () => false);\n    }\n'));
    expect(warning(await planAndGenerate(withAppend, { out: root, now: () => T0 }))).not.toContain('no accessor');
  }, 60_000);

  it('finds an accessor in a trait the model uses or a class it extends', async () => {
    const root = project();
    const withAppends = doc('Order', {}, { appends: { is_late: { type: 'boolean' }, total_due: { type: 'integer' } } });
    const warning = (actions: { warning?: string }[]) => actions.map((a) => a.warning ?? '').join('\n');
    await planAndGenerate(withAppends, { out: root, now: () => T0 });
    const php = (namespace: string, decl: string, body: string) => `<?php\n\nnamespace ${namespace};\n\n${decl}\n{\n${body}}\n`;
    mkdirSync(join(root, 'app/Models/Concerns'), { recursive: true });
    writeFileSync(
      join(root, 'app/Models/Concerns/TracksLateness.php'),
      php('App\\Models\\Concerns', 'trait TracksLateness', '    protected function isLate(): Attribute\n    {\n        return Attribute::get(fn () => false);\n    }\n'),
    );
    const model = join(root, 'app/Models/Order.php');
    writeFileSync(
      model,
      readFileSync(model, 'utf8')
        .replace('use App\\Models\\Generated\\OrderBase;', 'use App\\Models\\Concerns\\TracksLateness;')
        .replace('class Order extends OrderBase\n{\n', 'class Order extends BilledModel\n{\n    use TracksLateness;\n'),
    );
    const between = warning(await planAndGenerate(withAppends, { out: root, now: () => T0 }));
    expect(between).toContain('appended value total_due,');
    expect(between).not.toContain('is_late');
    // A parent class in the model's namespace, itself extending the generated base.
    writeFileSync(
      join(root, 'app/Models/BilledModel.php'),
      php('App\\Models', 'abstract class BilledModel extends Generated\\OrderBase', '    public function getTotalDueAttribute(): int\n    {\n        return 0;\n    }\n'),
    );
    expect(warning(await planAndGenerate(withAppends, { out: root, now: () => T0 }))).not.toContain('no accessor');
  }, 60_000);
});

describe('shared files in a batch', () => {
  it('reports a scaffold-once file several resources share once', async () => {
    const root = project();
    await planAndGenerateMany([customer, order], { out: root, now: () => T0, backend: 'laravel-go' });
    const plan = await planAndGenerateMany([customer, order, tag], { out: root, now: () => T0, backend: 'laravel-go' });
    const hooks = plan.resources.flatMap((r) => r.actions).filter((a) => a.path.endsWith('udogen/hooks/hooks.go'));
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.reason).toContain('--force-scaffold');
  });
});

describe('expandUdoPaths and loadUdos', () => {
  it('reads only the top level of a directory, skipping snapshots, config and files no reader claims', () => {
    const root = project();
    writeUdos(root, [customer, order]);
    mkdirSync(join(root, 'udo/.snapshots'));
    writeFileSync(join(root, 'udo/.snapshots/Customer.snapshot.json'), '{}');
    writeFileSync(join(root, 'udo/config.json'), '{}');
    writeFileSync(join(root, 'udo/README.md'), '# not a UDO');
    mkdirSync(join(root, 'udo/nested'));
    writeFileSync(join(root, 'udo/nested/Tag.udo.json'), JSON.stringify(tag));
    const found = expandUdoPaths([join(root, 'udo')]);
    expect(found.problems).toEqual([]);
    expect(found.files.map((f) => relative(root, f))).toEqual(['udo/Customer.udo.json', 'udo/Order.udo.json']);
  });

  it('expands a glob in the last segment and takes several paths, each file once', () => {
    const root = project();
    writeUdos(root, [customer, order, tag]);
    const found = expandUdoPaths([join(root, 'udo/C*.udo.json'), join(root, 'udo/Tag.udo.json'), join(root, 'udo/Customer.udo.json')]);
    expect(found.files.map((f) => relative(root, f))).toEqual(['udo/Customer.udo.json', 'udo/Tag.udo.json']);
    expect(expandUdoPaths([join(root, 'udo/Z*.udo.json')]).problems[0]!.message).toContain('no UDO file matches');
  });

  it('collects every invalid file and duplicate resource before anything is generated', () => {
    const root = project();
    writeUdos(root, [customer]);
    writeFileSync(join(root, 'udo/Broken.udo.json'), '{ "udoVersion": 1, "resource": "Broken", "fields": { "x": { "type": "strng" } } }');
    writeFileSync(join(root, 'udo/Copy.udo.json'), JSON.stringify(customer));
    const loaded = loadUdos([join(root, 'udo')]);
    expect(loaded.problems.map((p) => [p.file?.endsWith('.udo.json'), p.path, p.stage])).toEqual([
      [true, '/fields/x/type', 'schema'],
      [true, '/resource', 'schema'],
    ]);
    expect(loaded.problems[0]!.hint).toBe('Use "string".');
  });
});

describe('udo gen <dir> (CLI)', () => {
  it('generates a directory in order, then aborts a batch with an invalid file without writing anything', () => {
    const root = project();
    writeUdos(root, [order, customer]);
    writeFileSync(join(root, 'udo/README.md'), 'notes');
    const ok = cli(['gen', 'udo/'], root);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/Customer \(udo\/Customer\.udo\.json\)[\s\S]*Order \(udo\/Order\.udo\.json\)/);
    expect(ok.stdout).toMatch(/2 resources: \d+ written, \d+ unchanged, \d+ skipped/);

    const fresh = project();
    writeUdos(fresh, [order, customer]);
    writeFileSync(join(fresh, 'udo/Bad.udo.json'), '{ "udoVersion": 1, "resource": "Bad", "fields": {}, "colour": 1 }');
    const bad = cli(['gen', 'udo'], fresh);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('nothing was written');
    expect(bad.stderr).toContain("udo/Bad.udo.json (schema): (root): must NOT have additional properties (unknown property: 'colour')");
    expect(existsSync(join(fresh, 'database'))).toBe(false);
    expect(existsSync(join(fresh, 'app'))).toBe(false);
  }, 60_000);

  it('validate orders against the UDO directory\'s project, not the directory it runs in (review N10)', () => {
    const root = project();
    // Both tables of a required cycle already exist: the order no longer matters.
    mkdirSync(join(root, 'database/migrations'), { recursive: true });
    writeFileSync(join(root, 'database/migrations/2026_01_01_000000_create_teams_table.php'), '<?php\n');
    writeFileSync(join(root, 'database/migrations/2026_01_01_000001_create_members_table.php'), '<?php\n');
    writeUdos(root, [doc('Team', { owner_id: fk('members') }), doc('Member', { team_id: fk('teams') })]);
    const elsewhere = project();
    const fromOutside = cli(['validate', join(root, 'udo')], elsewhere);
    expect(fromOutside.status, fromOutside.stdout + fromOutside.stderr).toBe(0);
    // -o names the project outright; an empty one has no tables, so the cycle is real.
    expect(cli(['validate', join(root, 'udo'), '-o', root], elsewhere).status).toBe(0);
    const empty = cli(['validate', join(root, 'udo'), '-o', elsewhere], elsewhere);
    expect(empty.status).toBe(1);
    expect(empty.stderr + empty.stdout).toContain('Foreign keys form a cycle');
  }, 60_000);

  it('a cycle stops the batch with the advice', () => {
    const root = project();
    writeUdos(root, [doc('Alpha', { beta_id: fk('betas') }), doc('Beta', { alpha_id: fk('alphas') })]);
    const result = cli(['gen', 'udo'], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Foreign keys form a cycle: Alpha -> Beta -> Alpha');
    expect(existsSync(join(root, 'database'))).toBe(false);
  }, 30_000);

  it('migrate over a directory diffs each resource and skips one with no snapshot yet', () => {
    const root = project();
    writeUdos(root, [customer, order]);
    expect(cli(['gen', 'udo'], root).status).toBe(0);
    writeUdos(root, [doc('Customer', { email: { type: 'string', nullable: true } }), order, line]);
    const gen = cli(['gen', 'udo/Customer.udo.json'], root);
    expect(gen.stdout).toContain("Customer: the UDO's columns differ from its snapshot (add email)");
    const result = cli(['migrate', 'udo', '--json'], root);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.command).toBe('migrate');
    expect(report.changes).toEqual([{ resource: 'Customer', added: [{ name: 'email', type: 'string' }], renamed: [], removed: [], changed: [] }]);
    expect(report.files.map((f: { artifact: string }) => f.artifact)).toEqual(['migration-alter', 'snapshot']);
    expect(report.warnings.map((w: { message: string }) => w.message)).toContain(
      'OrderLine: no snapshot yet, so nothing to diff; `udo gen` writes its create migration.',
    );
    expect(pendingSchemaChange(root, doc('Customer', { email: { type: 'string', nullable: true } }))).toBeNull();
  }, 60_000);
});
