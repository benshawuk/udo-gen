import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patchRegistry } from '../../../src/generate/go/migration.js';
import { parseUdoFile } from '../../../src/parse.js';
import type { UdoDocument } from '../../../src/types.js';
import { checkBodies, type ContractBody } from '../../support/model-contract.js';

/**
 * The model-types live contract on the laravel-go backend (UDO_LIVE_GO=1;
 * docs/specs/model-types.md section 11). It generates a Laravel Go app from
 * the tests/fixtures/model-types corpus on the pristine skeleton, with the
 * hand-written User model, table and endpoint a real app would have for the
 * type-only User, and the resource-field hooks written over the scaffold
 * (tests/backends/go/harness/model-types). Then, on PostgreSQL and MariaDB in
 * turn, it migrates, seeds, serves the app and checks every body it sends,
 * relations loaded in both forms, against the generated frontend types with
 * checkBodies; and checks that a wrong body fails.
 *
 * Needs what tests/backends/go/live.test.ts needs. Its databases are named
 * udo_go_mt_* and dropped afterwards.
 */

const LIVE = process.env.UDO_LIVE_GO === '1';
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const cache = join(homedir(), '.cache', 'udo-gen-dev');
const skeleton = join(cache, 'laravel-go');
const app = join(cache, 'work', `go-model-types-${process.pid}`);
const harness = join(here, 'harness', 'model-types');
const corpusDir = join(repo, 'tests/fixtures/model-types');
const frontendDir = join(app, 'resources/js');
const pgName = `udo_go_mt_pg_${process.pid}`;
const myName = `udo_go_mt_my_${process.pid}`;
const goEnv = { ...process.env, GOTOOLCHAIN: 'auto', GOFLAGS: '-mod=mod' };
const servers: ChildProcess[] = [];

let secret = '';
const redact = (text: string) => (secret ? text.split(secret).join('***') : text);

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd ?? app,
    env: opts.env ?? goEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    throw new Error(redact(`${cmd} ${args.join(' ')} failed (${result.status ?? result.signal}):\n${output}${result.error?.message ?? ''}`));
  }
  return output;
}

const udo = (...args: string[]) => run('npx', ['tsx', join(repo, 'src/cli.ts'), ...args], { cwd: repo, env: process.env });

const password = () => readFileSync(join(cache, 'mariadb-udo-verify.pw'), 'utf8').trim();

function mariadb(sql: string): void {
  run('mariadb', ['-h127.0.0.1', '-P3306', '-uudo_verify', '-e', sql], { env: { ...process.env, MYSQL_PWD: password() } });
}

function mariadbURL(): string {
  secret = encodeURIComponent(password());
  return `mariadb://udo_verify:${secret}@127.0.0.1:3306/${myName}`;
}

const appEnv = (url: string) => ({
  ...goEnv,
  DATABASE_URL: url,
  APP_ENV: 'local',
  APP_KEY: 'base64:dWRvLWdlbi1saXZlLWdvLXRlc3Qta2V5LTMyLWJ5dGU=',
});

function docs(): UdoDocument[] {
  return readdirSync(corpusDir)
    .filter((f) => f.endsWith('.udo.json'))
    .sort()
    .map((f) => {
      const parsed = parseUdoFile(join(corpusDir, f));
      if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
      return parsed.document;
    });
}

const gen = (name: string) => udo('gen', join(corpusDir, `${name}.udo.json`), '--backend', 'laravel-go', '-o', app, '--no-react-page');

/** The generated app: harness model and table first, so the relations to User are declared. */
function buildApp(): void {
  rmSync(app, { recursive: true, force: true });
  mkdirSync(dirname(app), { recursive: true });
  cpSync(skeleton, app, { recursive: true, filter: (src) => !/[/\\](\.git|node_modules)$/.test(src) });
  cpSync(join(harness, 'models/user.go'), join(app, 'models/user.go'));
  cpSync(join(harness, 'database/migrations'), join(app, 'database/migrations'), { recursive: true });
  const registry = join(app, 'database/migrations/migrations.go');
  writeFileSync(
    registry,
    patchRegistry(readFileSync(registry, 'utf8'), [
      { name: '0001_01_01_000100_create_model_types_harness_tables', func: 'createModelTypesHarnessTables' },
    ]).contents,
  );
  const bootstrap = join(app, 'bootstrap/app.go');
  writeFileSync(
    bootstrap,
    readFileSync(bootstrap, 'utf8')
      .replace('"go.laravel.com/db/postgres"', '"go.laravel.com/db/mysql"\n\t"go.laravel.com/db/postgres"')
      .replace('[]db.Driver{postgres.Driver}', '[]db.Driver{postgres.Driver, mysql.Driver}'),
  );
  // Each model before the UDOs that relate to it, then again so every relation is declared.
  for (const name of ['Company', 'Tag', 'Note', 'Project', 'User', 'Company', 'Tag', 'Project']) gen(name);
}

/** The developer's part: the hooks over the scaffold, the append, the user endpoint and its route. */
function writeHarness(): void {
  cpSync(join(harness, 'handlers/projects/fields.go'), join(app, 'handlers/projects/fields.go'));
  cpSync(join(harness, 'models/project.go'), join(app, 'models/project.go'));
  cpSync(join(harness, 'handlers/contractusers'), join(app, 'handlers/contractusers'), { recursive: true });
  cpSync(join(harness, 'tests/feature/udo_model_types_test.go'), join(app, 'tests/feature/udo_model_types_test.go'));
  const routes = join(app, 'routes/api.go');
  const text = readFileSync(routes, 'utf8');
  const patched = text
    .replace('import (\n', 'import (\n\t"app/handlers/contractusers"\n')
    .replace('\troute.Get("/version", version)\n', '\troute.Get("/version", version)\n\troute.Get("/user", contractusers.Show)\n');
  if (patched === text || !patched.includes('contractusers.Show')) throw new Error('routes/api.go: could not add the user route');
  writeFileSync(routes, patched);
  run('gofmt', ['-w', 'routes/api.go']);
}

async function serve(url: string, port: number, bin = 'udo-mt-app'): Promise<ChildProcess> {
  const child = spawn(join(app, bin), ['serve', '--port', String(port)], { cwd: app, env: appEnv(url), stdio: 'ignore' });
  servers.push(child);
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/up`);
      return child;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error('the app did not start serving');
}

async function call(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

const PROJECT_LOADS = ['company', 'owner', 'reviewer', 'tags'];

/** Every body the scenario captures, with the form each must satisfy. */
async function capture(port: number): Promise<ContractBody[]> {
  const bodies: ContractBody[] = [];
  const get = async (path: string, status = 200) => {
    const res = await call(port, 'GET', path);
    expect(res.status, `GET ${path}: ${JSON.stringify(res.json)}`).toBe(status);
    return res.json;
  };

  for (const reference of ['prj-2026-0001', 'prj-2026-0002']) {
    const label = `GET /api/projects/${reference}`;
    const show = (await get(`/api/projects/${reference}`)).data;
    bodies.push({ label, resource: 'Project', form: 'model', json: show, loads: PROJECT_LOADS });
    bodies.push({ label: `${label} .owner`, resource: 'User', form: 'related', json: show.owner });
    bodies.push({ label: `${label} .company`, resource: 'Company', form: 'related', json: show.company });
  }

  const index = await get('/api/projects');
  expect(index.data).toHaveLength(2);
  index.data.forEach((row: unknown, i: number) =>
    bodies.push({ label: `GET /api/projects data[${i}]`, resource: 'Project', form: 'model', json: row, loads: PROJECT_LOADS }),
  );

  const stored = await call(port, 'POST', '/api/projects', {
    company_id: 1,
    owner_id: 2,
    name: 'Harbour wall',
    status: 'draft',
    starts_on: '2026-05-04',
    budget: '99.5',
  });
  expect(stored.status, JSON.stringify(stored.json)).toBe(201);
  expect(stored.json.data.reference).toBe('prj-2026-0003');
  bodies.push({ label: 'POST /api/projects', resource: 'Project', form: 'model', json: stored.json.data });

  const company = (await get('/api/companies/acme')).data;
  bodies.push({ label: 'GET /api/companies/acme', resource: 'Company', form: 'model', json: company, loads: ['projects'] });
  company.projects.forEach((p: unknown, i: number) =>
    bodies.push({ label: `GET /api/companies/acme .projects[${i}]`, resource: 'Project', form: 'related', json: p }),
  );

  bodies.push({ label: 'GET /api/user', resource: 'User', form: 'model', json: (await get('/api/user')).data });
  return bodies;
}

const databases = [
  { label: 'PostgreSQL', url: () => `postgres://${process.env.USER ?? 'postgres'}@127.0.0.1/${pgName}`, port: 18781 },
  { label: 'MariaDB', url: mariadbURL, port: 18782 },
];

describe.skipIf(!LIVE)('laravel-go live: model types contract (UDO_LIVE_GO=1)', () => {
  let binary = '';

  beforeAll(() => {
    buildApp();
    run('go', ['mod', 'tidy']);
    run('createdb', ['-h', '127.0.0.1', pgName], { cwd: repo });
    mariadb(`create database ${myName} character set utf8mb4 collate utf8mb4_unicode_ci`);
  }, 900_000);

  afterAll(() => {
    for (const s of servers) s.kill('SIGKILL');
    try {
      run('dropdb', ['-h', '127.0.0.1', '--if-exists', pgName], { cwd: repo });
    } finally {
      try {
        mariadb(`drop database if exists ${myName}`);
      } finally {
        rmSync(app, { recursive: true, force: true });
      }
    }
  }, 120_000);

  it('builds with the scaffolded hooks, then with the written ones, gofmt-clean and vetted', () => {
    const pivots = readdirSync(join(app, 'database/migrations')).filter((f) => f.endsWith('_create_project_tag_table.go'));
    expect(pivots, 'udo gen writes the project_tag pivot migration once').toHaveLength(1);
    expect(readFileSync(join(app, 'database/migrations/migrations.go'), 'utf8')).toContain(`Run: createProjectTagTable}`);
    const scaffold = readFileSync(join(app, 'handlers/projects/fields.go'), 'utf8');
    expect(scaffold).toContain('func fieldWatchers(r *web.Request, m *models.Project) ([]projectWatchers, error) {');
    expect(scaffold).toContain('errors.New("udo: Project.can_edit is not written yet")');
    expect(existsSync(join(app, 'models/user_udo.go')), 'a type-only User gets no Go model').toBe(false);
    expect(existsSync(join(app, 'handlers/users')), 'a type-only User gets no handlers').toBe(false);
    run('go', ['build', '-o', join(app, 'udo-mt-scaffold'), '.']);

    writeHarness();
    expect(run('gofmt', ['-l', '.']).trim()).toBe('');
    run('go', ['vet', './...']);
    binary = join(app, 'udo-mt-app');
    run('go', ['build', '-o', binary, '.']);
  }, 900_000);

  for (const database of databases) {
    it(`serves bodies that match the generated model types on ${database.label}`, async () => {
      expect(binary, 'the build step ran').not.toBe('');
      expect(run(binary, ['migrate'], { env: appEnv(database.url()) })).toMatch(/migrations ran/);
      run('go', ['test', './tests/feature', '-run', 'TestModelTypesSeed$', '-count=1'], {
        env: { ...appEnv(database.url()), UDO_MT_SEED: '1' },
      });

      // The scaffolded hooks fail the request rather than send a made-up value.
      const scaffold = await serve(database.url(), database.port + 10, 'udo-mt-scaffold');
      try {
        const res = await call(database.port + 10, 'GET', '/api/projects/prj-2026-0001');
        expect(res.status, database.label).toBe(500);
        expect(res.json, database.label).toHaveProperty('message');
        expect((await call(database.port + 10, 'GET', '/api/companies/acme')).status, database.label).toBe(200);
      } finally {
        scaffold.kill('SIGTERM');
      }

      const child = await serve(database.url(), database.port);
      let bodies: ContractBody[];
      try {
        bodies = await capture(database.port);
      } finally {
        child.kill('SIGTERM');
      }

      // What the bodies must hold, beyond their types: the values the hooks
      // and the seed decide, so a pass is not a vacuous one.
      const show = bodies[0]!.json as Record<string, any>;
      expect(show.can_edit, database.label).toBe(true);
      expect(show.next_review_on, database.label).toBe('2026-04-01');
      expect(show.watchers, database.label).toEqual([
        { id: 1, name: 'Ada Example', since_on: '2026-02-01' },
        { id: 2, name: 'Grace Example', since_on: '2026-02-15' },
      ]);
      expect(show.reviewer, database.label).toBeNull();
      expect(show).not.toHaveProperty('internal_note');
      expect(show).not.toHaveProperty('access_token');
      expect(show.display_name).toBe('Bridge survey (PRJ-2026-0001)');
      // Appends encoded as the UDO types them: a date.Date as a bare day, a decimal as text at two places.
      expect(show.renews_on, database.label).toBe('2027-03-01');
      expect(show.estimate, database.label).toBe('1500.63');
      // An empty object at depth reads back as PHP's json_decode gives it (WIRE 6.4).
      expect(show.settings, database.label).toEqual({ layers: { empty: [] }, tags: [] });
      // The pivot: its keys, the declared columns typed (a bare day, a real
      // boolean on MariaDB too), then the timestamps.
      const at = '2026-01-02T03:04:05.000000Z';
      expect(show.tags.map((t: any) => t.pivot), database.label).toEqual([
        { project_id: 1, tag_id: 1, role: 'lead', added_on: '2026-03-01', pinned: true, created_at: at, updated_at: at },
        { project_id: 1, tag_id: 2, role: 'member', added_on: '2026-03-02', pinned: false, created_at: at, updated_at: at },
      ]);
      const reviewed = bodies.find((b) => b.label === 'GET /api/projects/prj-2026-0002')!.json as Record<string, any>;
      expect(reviewed.reviewer?.name, database.label).toBe('Ada Example');
      expect(reviewed.can_edit).toBe(false);
      expect(reviewed.next_review_on).toBeNull();
      const related = bodies.find((b) => b.label === 'GET /api/companies/acme .projects[0]')!.json as Record<string, any>;
      expect(related.internal_note, database.label).toBe('Keep the survey notes short.');
      expect(related.deleted_at).toBeNull();
      expect(related).not.toHaveProperty('can_edit');
      expect(Object.keys(related).slice(-3)).toEqual(['display_name', 'renews_on', 'estimate']);
      expect(related).toMatchObject({ renews_on: '2027-03-01', estimate: '1500.63', settings: { layers: { empty: [] }, tags: [] } });
      const stored = bodies.find((b) => b.label === 'POST /api/projects')!.json as Record<string, any>;
      expect(stored).toMatchObject({ renews_on: '2027-05-04', estimate: '124.38' });
      expect(show.owner).toHaveProperty('last_seen_at');
      expect(show.owner).not.toHaveProperty('is_admin');

      const report = checkBodies(bodies, frontendDir, docs());
      expect(report.problems, database.label).toEqual([]);
      expect(report.skipped, database.label).toEqual([]);

      // A wrong body fails: a column the resource leaves out sent anyway, a
      // resource field of the wrong type, and an instant where a day goes.
      const wrong = structuredClone(bodies[0]!);
      const json = wrong.json as Record<string, unknown>;
      json.internal_note = 'leaked';
      json.can_edit = 'yes';
      (json.watchers as Record<string, unknown>[])[0]!.since_on = '2026-02-01T00:00:00.000000Z';
      json.renews_on = '2027-02-28T13:00:00.000000Z';
      json.estimate = 1500.63;
      const pivot = (json.tags as { pivot: Record<string, unknown> }[])[0]!.pivot;
      pivot.added_on = '2026-02-28T13:00:00.000000Z';
      pivot.pinned = 1;
      const caught = checkBodies([wrong], frontendDir, docs()).problems.join('\n');
      expect(caught).toMatch(/Zod: \(root\): Unrecognized key\(s\) in object: 'internal_note'/);
      expect(caught).toMatch(/Zod: can_edit: Expected boolean/);
      expect(caught).toMatch(/Zod: watchers\.0\.since_on/);
      expect(caught).toMatch(/Zod: renews_on/);
      expect(caught).toMatch(/Zod: estimate: Expected string/);
      expect(caught).toMatch(/Zod: tags\.0\.pivot\.added_on/);
      expect(caught).toMatch(/Zod: tags\.0\.pivot\.pinned: Expected boolean/);
      expect(caught).toMatch(/TypeScript: /);
    }, 900_000);
  }
});
