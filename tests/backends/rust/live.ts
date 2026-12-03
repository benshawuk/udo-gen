import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import { replay, runSql, seedSql, send, type Driver, type ReplayResult } from './wire-replay.js';

/**
 * The live laravel-rust check: generate the corpus and the wire fixture into a copy of the
 * laravel/rust skeleton through the CLI, hold the result to `cargo fmt --check`, `cargo clippy`
 * and `cargo build`, then migrate and replay the wire exchanges on PostgreSQL and MariaDB, prove
 * the generated URPC client against the server, and run `udo migrate` for an added and a renamed
 * column on both databases. Needs the private toolchain and databases described in
 * docs/backends/laravel-rust.md; tests/backends/rust/live.test.ts runs it when UDO_LIVE_RUST=1.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '..', '..', '..');
const devHome = process.env.UDO_GEN_DEV_HOME ?? join(homedir(), '.cache', 'udo-gen-dev');
const skeleton = join(devHome, 'laravel-rust');
const passwordFile = join(devHome, 'mariadb-udo-verify.pw');

export const toolchainEnv = (): NodeJS.ProcessEnv => {
  const cargoHome = join(devHome, 'cargo');
  return {
    ...process.env,
    RUSTUP_HOME: join(devHome, 'rustup'),
    CARGO_HOME: cargoHome,
    PATH: `${join(cargoHome, 'bin')}:${process.env.PATH ?? ''}`,
  };
};

/** Generation order: parents before children, so the create migrations run in FK order. */
export const UDOS = [
  'tests/backends/rust/fixtures/Organisation.udo.json',
  'tests/backends/rust/fixtures/Client.udo.json',
  'tests/fixtures/wire/Project.udo.json',
  'tests/backends/rust/fixtures/Post.udo.json',
  'tests/backends/rust/fixtures/Product.udo.json',
  'tests/fixtures/corpus/Company.udo.json',
  'tests/fixtures/corpus/Person.udo.json',
  'tests/fixtures/corpus/Comment.udo.json',
  'tests/fixtures/corpus/Event.udo.json',
  'tests/fixtures/corpus/Image.udo.json',
  'tests/fixtures/corpus/Ledger.udo.json',
  'tests/fixtures/corpus/Order.udo.json',
  'tests/fixtures/corpus/Profile.udo.json',
  'tests/fixtures/corpus/Tag.udo.json',
];

/** The scenario's hooks (docs/WIRE.md section 12: user 7, tenant 3), replacing the scaffold. */
const SCENARIO_HOOKS = `//! The wire scenario's hooks: user 7 in tenant 3 (udo-gen tests/fixtures/wire/scenario.json).

use laravel::prelude::*;

pub async fn current_tenant(request: &Request) -> laravel::Result<u64> {
    let _ = request;
    Ok(3)
}

pub async fn current_user_id(request: &Request) -> laravel::Result<Option<u64>> {
    let _ = request;
    Ok(Some(7))
}
`;

/** The scenario's \`display_name\` append, written where a developer would write it. */
const PROJECT_EXTENSION = `//! The Project model: the wire scenario's \`display_name\` append.

pub use super::generated::project::*;

impl Project {
    /// \`name (status)\`, as the scenario's accessor computes it.
    pub fn display_name(&self) -> String {
        let status = serde_json::to_value(self.status).unwrap_or_default();
        format!("{} ({})", self.name, status.as_str().unwrap_or_default())
    }
}
`;

export interface Step {
  name: string;
  ok: boolean;
  detail: string;
}

export interface LiveReport {
  steps: Step[];
  replays: Record<Driver, ReplayResult[]>;
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

function udo(args: string[]): { ok: boolean; out: string } {
  return run(join(repoRoot, 'node_modules', '.bin', 'tsx'), [join(repoRoot, 'src', 'cli.ts'), ...args], repoRoot, process.env);
}

const mariadbPassword = () => readFileSync(passwordFile, 'utf8').trim();

function databaseUrl(driver: Driver, database: string): string {
  return driver === 'postgres'
    ? `postgres://benshaw@127.0.0.1/${database}`
    : `mariadb://udo_verify:${encodeURIComponent(mariadbPassword())}@127.0.0.1:3306/${database}`;
}

function sqlEnv(driver: Driver): NodeJS.ProcessEnv {
  return driver === 'mariadb' ? { ...process.env, MYSQL_PWD: mariadbPassword() } : process.env;
}

function createDatabase(driver: Driver, database: string): void {
  if (driver === 'postgres') {
    execFileSync('dropdb', ['--if-exists', '-h', '127.0.0.1', database], { stdio: 'ignore' });
    execFileSync('createdb', ['-h', '127.0.0.1', database]);
  } else {
    runSql('mariadb', '', `DROP DATABASE IF EXISTS ${database}; CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`, sqlEnv(driver));
  }
}

export function dropDatabase(driver: Driver, database: string): void {
  try {
    if (driver === 'postgres') execFileSync('dropdb', ['--if-exists', '-h', '127.0.0.1', database], { stdio: 'ignore' });
    else runSql('mariadb', '', `DROP DATABASE IF EXISTS ${database};`, sqlEnv(driver));
  } catch {
    // reported by the caller's own checks
  }
}

function appEnv(driver: Driver, database: string): NodeJS.ProcessEnv {
  return {
    ...toolchainEnv(),
    APP_ENV: 'local',
    APP_DEBUG: 'false',
    APP_KEY: 'base64:dWRvLWdlbi1saXZlLWNoZWNrLWtleS0zMi1ieXRlcyE=',
    APP_URL: 'http://localhost',
    DB_CONNECTION: driver,
    DATABASE_URL: databaseUrl(driver, database),
    SESSION_DRIVER: 'memory',
    CACHE_STORE: 'memory',
    QUEUE_CONNECTION: 'sync',
    LOG_LEVEL: 'error',
  };
}

async function waitFor(port: number, ms = 20000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      await send(port, 'GET', '/api/version');
      return;
    } catch {
      if (Date.now() > until) throw new Error(`server on ${port} did not start`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function binary(app: string): string {
  return join(app, 'target', 'debug', 'laravel-rust-skeleton');
}

async function serve(app: string, driver: Driver, database: string, port: number): Promise<ChildProcess> {
  const child = spawn(binary(app), ['serve', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: app,
    env: appEnv(driver, database),
    stdio: 'ignore',
  });
  await waitFor(port);
  return child;
}

/** WIRE items the exchanges do not cover, checked against the running server. */
async function probes(port: number): Promise<Step[]> {
  const steps: Step[] = [];
  const check = async (name: string, method: string, path: string, status: number, body?: unknown) => {
    const a = await send(port, method, path, body);
    const msg = typeof (a.body as { message?: unknown } | undefined)?.message === 'string';
    steps.push({ name, ok: a.status === status && (status === 200 || msg), detail: `${a.status} ${a.text.slice(0, 120)}` });
  };
  await check('405 for POST on a member (WIRE-02/03)', 'POST', '/api/projects/1', 405);
  await check('405 for PATCH on a readonly resource (WIRE-03)', 'PATCH', '/api/ledgers/1', 405, {});
  await check('405 for POST on a readonly collection (WIRE-03)', 'POST', '/api/ledgers', 405, {});
  await check('404 for a non-numeric id (WIRE section 4)', 'GET', '/api/projects/abc', 404);
  await check('404 for an unrouted path', 'GET', '/api/nothing-here', 404);
  await check('trailing slash reads as the collection (WIRE 2.1)', 'GET', '/api/projects/', 200);
  const put = await send(port, 'PUT', '/api/projects/2', { hours: 3 });
  const hours = (put.body as { data?: { hours?: unknown } } | undefined)?.data?.hours;
  steps.push({ name: 'PUT is a partial update like PATCH (WIRE-02)', ok: put.status === 200 && hours === 3, detail: `${put.status} hours=${String(hours)}` });
  const kebab = await send(port, 'GET', '/api/people');
  steps.push({ name: 'collection path is the table name (WIRE-01: /api/people)', ok: kebab.status === 200, detail: String(kebab.status) });
  const empty = await send(port, 'GET', '/api/events');
  const meta = (empty.body as { meta?: { last_page?: unknown; total?: unknown } } | undefined)?.meta;
  steps.push({ name: 'empty table: last_page 1, total 0 (WIRE-13)', ok: meta?.last_page === 1 && meta?.total === 0, detail: JSON.stringify(meta ?? null).slice(0, 120) });
  const ignored = await send(port, 'GET', '/api/projects?per_page=1&sort=name&page=1');
  const count = (ignored.body as { data?: unknown[] } | undefined)?.data?.length;
  steps.push({ name: 'other query parameters are ignored (WIRE-14)', ok: count === 2, detail: `data.length=${String(count)}` });
  return steps;
}

/** WIRE-27: the generated URPC client, unchanged, against the running server. */
function urpcProof(app: string, port: number, work: string): Step {
  const proofDir = join(work, 'urpc-proof');
  mkdirSync(proofDir, { recursive: true });
  const js = join(app, 'resources', 'js');
  writeFileSync(
    join(proofDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        baseUrl: '.',
        paths: { '@/*': [`${js}/*`], zod: [join(repoRoot, 'node_modules', 'zod')] },
      },
    }),
  );
  const script = `
import { configureUrpc } from '@/lib/urpc/client';
import { project } from '@/udo/Project.urpc';
import type { Shape } from '@/udo/Project';

const base = 'http://127.0.0.1:${port}';
const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
const query = (params?: Record<string, unknown>) =>
  params && Object.keys(params).length > 0 ? '?' + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])) : '';
async function call(method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + url + ' -> ' + res.status + ' ' + text);
  return text === '' ? undefined : JSON.parse(text);
}
configureUrpc({
  get: async (url, params) => (await call('GET', url + query(params))).data,
  getPage: (url, params) => call('GET', url + query(params)),
  post: async (url, body) => (await call('POST', url, body)).data,
  patch: async (url, body) => (await call('PATCH', url, body)).data,
  del: (url) => call('DELETE', url),
});

// The read side of the TS module's types: DayString and InstantString, decimals as strings.
const day = /^\\d{4}-\\d{2}-\\d{2}$/;
const instant = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$/;
function parse(row: Shape): Shape {
  const bad = (what: string) => { throw new Error(what + ' does not fit the Shape: ' + JSON.stringify(row)); };
  if (!Number.isInteger(row.id)) bad('id');
  if (!day.test(row.starts_on)) bad('starts_on');
  if (row.kickoff_at !== null && !instant.test(row.kickoff_at)) bad('kickoff_at');
  if (!instant.test(row.created_at) || !instant.test(row.updated_at)) bad('timestamps');
  if (typeof row.budget !== 'string' || typeof row.active !== 'boolean') bad('budget/active');
  return row;
}

const out: string[] = [];
const list = await project.list();
list.forEach(parse);
out.push('list ' + list.length);
const page = await project.listPage({ page: 2 });
page.data.forEach(parse);
out.push('listPage ' + page.meta.current_page + '/' + page.meta.last_page);
const all = await project.listAll();
all.forEach(parse);
out.push('listAll ' + all.length);
const one = parse(await project.get(1));
out.push('get ' + one.name);
const created = parse(await project.create({ name: 'URPC wharf', code: 'c0ffee00-1234-4abc-8def-0123456789ab', budget: '12.5', starts_on: '2026-06-01', kickoff_at: new Date('2026-06-01T09:00:00Z').toISOString(), settings: { a: 1 } }));
out.push('create ' + created.id + ' budget ' + created.budget + ' kickoff ' + created.kickoff_at);
const updated = parse(await project.update(created.id, { hours: 4.5 }));
out.push('update hours ' + updated.hours);
await project.remove(created.id);
out.push('remove ok');
if (all.length !== 3 || created.budget !== '12.50' || updated.hours !== 4.5) throw new Error('unexpected values: ' + out.join('; '));
console.log(out.join('; '));
`;
  writeFileSync(join(proofDir, 'proof.mts'), script);
  const res = run(join(repoRoot, 'node_modules', '.bin', 'tsx'), ['--tsconfig', join(proofDir, 'tsconfig.json'), join(proofDir, 'proof.mts')], proofDir, process.env);
  return { name: 'URPC client, unchanged, against the server (WIRE-27)', ok: res.ok, detail: res.out.trim().slice(0, 600) };
}

/** The UDO as `udo migrate` would see it after an edit: `mutate` changes the parsed document. */
function editedUdo(work: string, source: string, name: string, mutate: (doc: Record<string, unknown>) => void): string {
  const doc = parseJsonc(readFileSync(join(repoRoot, source), 'utf8')) as Record<string, unknown>;
  delete doc.$schema;
  mutate(doc);
  const path = join(work, name);
  writeFileSync(path, JSON.stringify(doc, null, 2));
  return path;
}

export async function runLive(options: { keep?: boolean; drivers?: Driver[] } = {}): Promise<LiveReport> {
  const drivers = options.drivers ?? ['postgres', 'mariadb'];
  const steps: Step[] = [];
  const replays: Record<string, ReplayResult[]> = {};
  const tag = `${process.pid}`;
  const work = join(devHome, 'work', `rust-live-${tag}`);
  const app = join(work, 'app');
  const database = `udo_rust_live_${tag}`;
  const servers: ChildProcess[] = [];
  const record = (name: string, res: { ok: boolean; out: string }) => {
    steps.push({ name, ok: res.ok, detail: res.ok ? '' : res.out.trim().split('\n').slice(-25).join('\n') });
    if (process.env.UDO_LIVE_VERBOSE) console.error(`${res.ok ? 'PASS' : 'FAIL'} ${name}`);
  };
  try {
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    cpSync(skeleton, app, { recursive: true });
    const cargo = join(app, 'Cargo.toml');
    writeFileSync(
      cargo,
      readFileSync(cargo, 'utf8').replace('features = ["database-postgres", "redis", "sqs"]', 'features = ["database-postgres", "database-mysql", "redis", "sqs"]'),
    );
    mkdirSync(join(app, 'udo'), { recursive: true });
    writeFileSync(join(app, 'udo', 'config.json'), JSON.stringify({ tenant: { key: 'organisation_id' } }, null, 2));

    for (const file of UDOS) {
      const res = udo(['gen', file, '--backend', 'laravel-rust', '-o', app]);
      if (!res.ok) record(`udo gen ${file}`, res);
    }
    steps.push({ name: `udo gen (${UDOS.length} UDOs, --backend laravel-rust)`, ok: steps.every((s) => s.ok), detail: '' });
    const again = udo(['gen', 'tests/fixtures/wire/Project.udo.json', '--backend', 'laravel-rust', '-o', app]);
    const rewrites = again.out.split('\n').filter((l) => /^\s+(WRITE|PATCH)\s/.test(l) && !l.includes('resources/js'));
    steps.push({ name: 'a second udo gen changes no Rust file (idempotent)', ok: again.ok && rewrites.length === 0, detail: rewrites.join('\n') });

    writeFileSync(join(app, 'src', 'udo', 'hooks.rs'), SCENARIO_HOOKS);
    writeFileSync(join(app, 'src', 'models', 'project.rs'), PROJECT_EXTENSION);

    const env = toolchainEnv();
    // The copy carries the skeleton's own binary; only a build of the generated code may run.
    rmSync(binary(app), { force: true });
    record('cargo fmt --check', run('cargo', ['fmt', '--check'], app, env));
    record('cargo build', run('cargo', ['build'], app, env));
    record('cargo clippy --all-targets -- -D warnings', run('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings'], app, env));
    record('cargo test --lib (runtime unit tests)', run('cargo', ['test', '--lib'], app, env));
    if (!existsSync(binary(app))) return { steps, replays: replays as LiveReport['replays'] };

    let port = 18800 + (process.pid % 100) * 3;
    for (const driver of drivers) {
      createDatabase(driver, database);
      record(`migrate on ${driver}`, run(binary(app), ['migrate'], app, appEnv(driver, database)));
      if (!steps[steps.length - 1]!.ok) continue;
      const server = await serve(app, driver, database, port);
      servers.push(server);
      const sql = seedSql(driver);
      replays[driver] = await replay(port, () => runSql(driver, database, sql, sqlEnv(driver)));
      const failed = replays[driver]!.filter((r) => !r.ok);
      steps.push({
        name: `wire exchanges on ${driver}`,
        ok: failed.length === 0,
        detail: `${replays[driver]!.length - failed.length}/${replays[driver]!.length} passed${failed.map((f) => `\n${f.name}: ${f.problems.join('; ')}`).join('')}`,
      });
      runSql(driver, database, sql, sqlEnv(driver));
      for (const s of await probes(port)) steps.push({ ...s, name: `${s.name} on ${driver}` });
      runSql(driver, database, sql, sqlEnv(driver));
      const proof = urpcProof(app, port, work);
      steps.push({ ...proof, name: `${proof.name} on ${driver}` });
      server.kill();
      port += 1;
    }

    // `udo migrate`: an added column, then a rename, each its own forward migration.
    const added = editedUdo(work, 'tests/fixtures/wire/Project.udo.json', 'Project.udo.json', (doc) => {
      (doc.fields as Record<string, unknown>).priority = { type: 'integer', nullable: true };
    });
    record('udo migrate (add priority)', udo(['migrate', added, '--backend', 'laravel-rust', '-o', app]));
    const renamed = editedUdo(work, 'tests/fixtures/wire/Project.udo.json', 'Project.udo.json', (doc) => {
      const fields = doc.fields as Record<string, Record<string, unknown>>;
      fields.priority = { type: 'integer', nullable: true };
      fields.effort_hours = { ...fields.hours, renamedFrom: 'hours' };
      delete fields.hours;
    });
    record('udo migrate (rename hours to effort_hours)', udo(['migrate', renamed, '--backend', 'laravel-rust', '-o', app]));
    record('udo gen after the changes', udo(['gen', renamed, '--backend', 'laravel-rust', '-o', app]));
    record('cargo build after udo migrate', run('cargo', ['build'], app, env));
    const migrations = readdirSync(join(app, 'database', 'migrations')).filter((f) => /_(add|rename)_/.test(f));
    steps.push({ name: 'udo migrate wrote one file per table change', ok: migrations.length === 2, detail: migrations.join(', ') });
    for (const driver of drivers) {
      record(`migrate after udo migrate on ${driver}`, run(binary(app), ['migrate'], app, appEnv(driver, database)));
      const columns =
        driver === 'postgres'
          ? execFileSync('psql', ['-h', '127.0.0.1', '-d', database, '-Atc', "SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'"], { encoding: 'utf8' })
          : execFileSync('mariadb', ['-h', '127.0.0.1', '-u', 'udo_verify', database, '-N', '-e', 'SHOW COLUMNS FROM projects'], { encoding: 'utf8', env: sqlEnv(driver) });
      const ok = /\bpriority\b/.test(columns) && /\beffort_hours\b/.test(columns) && !/^hours\b/m.test(columns);
      steps.push({ name: `projects has priority and effort_hours, not hours, on ${driver}`, ok, detail: columns.replace(/\s+/g, ' ').slice(0, 300) });
      const server = await serve(app, driver, database, port);
      servers.push(server);
      runSql(driver, database, seedSql(driver).replace(/\bhours\b/g, 'effort_hours'), sqlEnv(driver));
      const show = await send(port, 'GET', '/api/projects/1');
      const data = (show.body as { data?: Record<string, unknown> } | undefined)?.data ?? {};
      steps.push({
        name: `show after the migration reads effort_hours and priority on ${driver}`,
        ok: show.status === 200 && data.effort_hours === 7.5 && data.priority === null && !('hours' in data),
        detail: show.text.slice(0, 200),
      });
      server.kill();
      port += 1;
    }
    return { steps, replays: replays as LiveReport['replays'] };
  } finally {
    for (const s of servers) s.kill();
    for (const driver of drivers) dropDatabase(driver, database);
    if (!options.keep) rmSync(work, { recursive: true, force: true });
  }
}

/** Run by hand: `tsx tests/backends/rust/live.ts [--keep]`. */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runLive({ keep: process.argv.includes('--keep') });
  for (const s of report.steps) {
    console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.name}${s.detail ? `\n     ${s.detail.replace(/\n/g, '\n     ')}` : ''}`);
  }
  process.exit(report.steps.every((s) => s.ok) ? 0 : 1);
}
