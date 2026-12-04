import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { patchRegistry } from '../../../src/generate/go/migration.js';
import {
  MIGRATED_BOARD_LABEL_COLUMNS,
  boardLabelColumns,
  checkMigratedPivot,
  concurrentAttach,
  forcedRetry,
  migratedPivotSeedSql,
  pivotExchanges,
  pivotSeedSql,
  pivotUdos,
  replayPivots,
  runPivotSql,
  writeMigratedBoard,
  type Driver,
} from '../../support/pivot-replay.js';

/**
 * Live end-to-end check of the laravel-go backend (UDO_LIVE_GO=1; CI skips
 * it). It copies the pristine Laravel Go skeleton, generates every corpus UDO
 * and the wire fixture through the CLI, and checks gofmt, go vet and go
 * build. Then, on PostgreSQL and on MariaDB in turn, it migrates, replays
 * tests/fixtures/wire/exchanges.json (tests/backends/go/harness), runs the
 * generated URPC client against the served app (WIRE-27), replays the
 * relation writes (tests/fixtures/wire/pivot, WIRE 5.4), and finally runs
 * `udo migrate` for an added and a renamed field, and for a changed pivot
 * table, and migrates again.
 *
 * Needs: Go (GOTOOLCHAIN=auto), the skeleton at ~/.cache/udo-gen-dev/laravel-go,
 * PostgreSQL on 127.0.0.1 as the current user, and MariaDB on 127.0.0.1:3306
 * as udo_verify, its password in ~/.cache/udo-gen-dev/mariadb-udo-verify.pw.
 * Every database it makes is named udo_go_live_* and dropped afterwards.
 */

const LIVE = process.env.UDO_LIVE_GO === '1';
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const cache = join(homedir(), '.cache', 'udo-gen-dev');
const skeleton = join(cache, 'laravel-go');
const app = join(cache, 'work', `go-live-${process.pid}`);
const harness = join(here, 'harness');
const wireDir = join(repo, 'tests/fixtures/wire');
const pgName = `udo_go_live_pg_${process.pid}`;
const myName = `udo_go_live_my_${process.pid}`;
const goEnv = { ...process.env, GOTOOLCHAIN: 'auto', GOFLAGS: '-mod=mod' };
const servers: ChildProcess[] = [];

let secret = '';
const redact = (text: string) => (secret ? text.split(secret).join('***') : text);

/** Runs a command, returning its stdout and stderr together; throws on failure. */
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

function mariadb(sql: string): void {
  run('mariadb', ['-h127.0.0.1', '-P3306', '-uudo_verify', '-e', sql], {
    env: { ...process.env, MYSQL_PWD: readFileSync(join(cache, 'mariadb-udo-verify.pw'), 'utf8').trim() },
  });
}

function mariadbURL(): string {
  const password = readFileSync(join(cache, 'mariadb-udo-verify.pw'), 'utf8').trim();
  secret = encodeURIComponent(password);
  return `mariadb://udo_verify:${secret}@127.0.0.1:3306/${myName}`;
}

const appEnv = (url: string) => ({
  ...goEnv,
  DATABASE_URL: url,
  APP_ENV: 'local',
  APP_KEY: 'base64:dWRvLWdlbi1saXZlLWdvLXRlc3Qta2V5LTMyLWJ5dGU=',
  UDO_WIRE_DIR: wireDir,
});

function corpus(): string[] {
  const dir = join(repo, 'tests/fixtures/corpus');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.udo.json'))
    .map((f) => join(dir, f));
}

/** The generated app, its harness files in place (see harness/). */
function buildApp(): void {
  rmSync(app, { recursive: true, force: true });
  mkdirSync(dirname(app), { recursive: true });
  cpSync(skeleton, app, {
    recursive: true,
    filter: (src) => !/[/\\](\.git|node_modules)$/.test(src),
  });
  mkdirSync(join(app, 'udo'), { recursive: true });
  writeFileSync(join(app, 'udo/config.json'), JSON.stringify({ tenant: { key: 'organisation_id' } }, null, 2));

  cpSync(join(harness, 'models/udo_harness.go'), join(app, 'models/udo_harness.go'));
  cpSync(join(harness, 'database/migrations'), join(app, 'database/migrations'), { recursive: true });
  const registry = join(app, 'database/migrations/migrations.go');
  writeFileSync(
    registry,
    patchRegistry(readFileSync(registry, 'utf8'), [
      { name: '0001_01_01_000100_create_udo_harness_tables', func: 'createUdoHarnessTables' },
    ]).contents,
  );
  const bootstrap = join(app, 'bootstrap/app.go');
  writeFileSync(
    bootstrap,
    readFileSync(bootstrap, 'utf8')
      .replace('"go.laravel.com/db/postgres"', '"go.laravel.com/db/mysql"\n\t"go.laravel.com/db/postgres"')
      .replace('[]db.Driver{postgres.Driver}', '[]db.Driver{postgres.Driver, mysql.Driver}'),
  );

  const routeKeyed = ['Matter', 'Invoice'].map((n) => join(wireDir, 'route-key', `${n}.udo.json`));
  const reads = [
    ...['Supplier', 'Berth'].map((n) => join(wireDir, 'reads', `${n}.udo.json`)),
    // Exclusive groups, one over foreign keys, whose factory TestUdoExclusiveFactory runs.
    join(repo, 'tests/fixtures/reads-knobs/Booking.udo.json'),
  ];
  for (const udoFile of [join(wireDir, 'Project.udo.json'), ...routeKeyed, ...reads, ...corpus()]) {
    udo('gen', udoFile, '--backend', 'laravel-go', '-o', app, '--no-react-page');
  }
  // The relation-write fixtures (docs/WIRE.md section 5.4).
  for (const udoFile of pivotUdos()) udo('gen', udoFile, '--backend', 'laravel-go', '-o', app, '--no-react-page');
  // The review-fix fixtures, Squad before the Member and Badge it relates to,
  // then again so its relations (and Member's belongsTo) are declared.
  for (const name of ['Squad', 'Member', 'Badge', 'Squad', 'Member']) {
    udo('gen', join(harness, 'udo', `${name}.udo.json`), '--backend', 'laravel-go', '-o', app, '--no-react-page');
  }

  // The hooks as udo gen scaffolds them, kept aside for the check without authentication.
  cpSync(join(app, 'udogen/hooks/hooks.go'), join(app, 'udogen/hooks/hooks.go.scaffolded'));
  cpSync(join(harness, 'udogen/hooks/hooks.go'), join(app, 'udogen/hooks/hooks.go'));
  cpSync(join(harness, 'models/project.go'), join(app, 'models/project.go'));
  // The Berth and Supplier scopes written by hand, and a Booking extension that predates its scope.
  cpSync(join(harness, 'models/berth.go'), join(app, 'models/berth.go'));
  cpSync(join(harness, 'models/supplier.go'), join(app, 'models/supplier.go'));
  cpSync(join(harness, 'models/booking.go'), join(app, 'models/booking.go'));
  cpSync(join(harness, 'tests/feature/udo_wire_test.go'), join(app, 'tests/feature/udo_wire_test.go'));
  cpSync(join(harness, 'tests/feature/udo_fixes_test.go'), join(app, 'tests/feature/udo_fixes_test.go'));
  if (!existsSync(join(app, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(app, 'node_modules'));
  run('go', ['mod', 'tidy']);
}

function replay(url: string): { passed: string[]; output: string } {
  const output = run('go', ['test', './tests/feature', '-run', 'Test(Wire(Exchanges|Checklist)|UdoReviewFixes|UdoExclusiveFactory|UdoUnwrittenScope|UdoFilledTrimsAsPHP)$', '-count=1', '-v'], {
    env: appEnv(url),
  });
  const passed = [...output.matchAll(/--- PASS: (Test(?:Wire|UdoReviewFixes|UdoExclusiveFactory|UdoUnwrittenScope|UdoFilledTrimsAsPHP)\S*)/g)].map((m) => m[1]!);
  return { passed, output: redact(output) };
}

async function serve(url: string, port: number): Promise<ChildProcess> {
  const child = spawn(join(app, 'udo-live-app'), ['serve', '--port', String(port)], {
    cwd: app,
    env: appEnv(url),
    stdio: 'ignore',
  });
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

function stop(child: ChildProcess): void {
  child.kill('SIGTERM');
}

async function urpc(url: string, port: number): Promise<string> {
  run('go', ['test', './tests/feature', '-run', 'TestWireSeed$', '-count=1'], { env: { ...appEnv(url), UDO_WIRE_SEED: '1' } });
  const child = await serve(url, port);
  try {
    return run('npx', ['tsx', '--tsconfig', join(app, 'tsconfig.json'), join(here, 'urpc-smoke.ts')], {
      cwd: repo,
      env: { ...process.env, UDO_GO_APP: app, UDO_BASE_URL: `http://127.0.0.1:${port}` },
    });
  } finally {
    stop(child);
  }
}

/**
 * Fires parallel stores at the served app, for the same tenant and for the
 * table-locked invoices, and returns the references issued, sorted.
 */
async function concurrentIssue(url: string, port: number, count: number): Promise<{ matters: string[]; invoices: string[] }> {
  run('go', ['test', './tests/feature', '-run', 'TestWireSeed$', '-count=1'], { env: { ...appEnv(url), UDO_WIRE_SEED: '1' } });
  const child = await serve(url, port);
  try {
    const post = async (path: string, body: unknown, key: string) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { data?: Record<string, string> };
      if (res.status !== 201) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
      return json.data![key]!;
    };
    const indexes = [...Array(count).keys()];
    const [matters, invoices] = await Promise.all([
      Promise.all(indexes.map((i) => post('/api/matters', { title: `Parallel ${i}` }, 'reference'))),
      Promise.all(indexes.map(() => post('/api/invoices', { amount: '1' }, 'number'))),
    ]);
    return { matters: matters.sort(), invoices: invoices.sort() };
  } finally {
    stop(child);
  }
}

const sequence = (prefix: string, from: number, count: number) =>
  [...Array(count).keys()].map((i) => `${prefix}-${new Date().getUTCFullYear()}-${String(from + i).padStart(4, '0')}`);

function binary(): string {
  const path = join(app, 'udo-live-app');
  run('go', ['build', '-o', path, '.']);
  return path;
}

const databases: { label: string; driver: Driver; name: string; url: () => string; port: number }[] = [
  { label: 'PostgreSQL', driver: 'postgres', name: pgName, url: () => `postgres://${process.env.USER ?? 'postgres'}@127.0.0.1/${pgName}`, port: 18761 },
  { label: 'MariaDB', driver: 'mariadb', name: myName, url: mariadbURL, port: 18762 },
];

const sqlEnv = (driver: Driver): NodeJS.ProcessEnv =>
  driver === 'mariadb' ? { ...process.env, MYSQL_PWD: readFileSync(join(cache, 'mariadb-udo-verify.pw'), 'utf8').trim() } : process.env;

describe.skipIf(!LIVE)('laravel-go live (UDO_LIVE_GO=1)', () => {
  beforeAll(() => {
    buildApp();
    run('createdb', ['-h', '127.0.0.1', pgName]);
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

  it('generates gofmt-clean Go that vets and builds', () => {
    expect(run('gofmt', ['-l', '.']).trim()).toBe('');
    run('go', ['vet', './...']);
    run('go', ['build', './...']);
  }, 900_000);

  for (const database of databases) {
    it(`migrates, answers every wire exchange and serves the URPC client on ${database.label}`, async () => {
      const migrated = run(binary(), ['migrate'], { env: appEnv(database.url()) });
      expect(migrated).toMatch(/migrations ran/);

      const { passed, output } = replay(database.url());
      const exchanges = JSON.parse(readFileSync(join(wireDir, 'exchanges.json'), 'utf8')) as unknown[];
      expect(passed.filter((p) => p.startsWith('TestWireExchanges/')).length, output).toBe(exchanges.length);
      expect(passed, output).toContain('TestWireExchanges');
      expect(passed, output).toContain('TestWireChecklist');
      expect(passed, output).toContain('TestUdoReviewFixes');
      expect(passed, output).toContain('TestUdoExclusiveFactory');
      expect(passed, output).toContain('TestUdoUnwrittenScope');
      expect(passed, output).toContain('TestUdoFilledTrimsAsPHP');
      expect(passed.filter((p) => p.startsWith('TestUdoReviewFixes/')).length, output).toBe(6);

      expect(await urpc(database.url(), database.port)).toMatch(/URPC OK/);

      // Parallel stores: each tenant's numbers and the table's stay unique and sequential.
      const issued = await concurrentIssue(database.url(), database.port, 8);
      expect(issued.matters, database.label).toEqual(sequence('scc', 13, 8));
      expect(issued.invoices, database.label).toEqual(sequence('inv', 3, 8));
    }, 900_000);

    it(`answers every relation write exchange as the fixture says on ${database.label}`, async () => {
      const child = await serve(database.url(), database.port + 20);
      try {
        const sql = pivotSeedSql(database.driver);
        const results = await replayPivots(database.port + 20, () => runPivotSql(database.driver, database.name, sql, sqlEnv(database.driver)), {}, {
          driver: database.driver,
          name: database.name,
          env: sqlEnv(database.driver),
        });
        expect(results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.problems.join('; ')}`)).toEqual([]);
        expect(results.length).toBe(pivotExchanges().length);
        runPivotSql(database.driver, database.name, sql, sqlEnv(database.driver));
        expect(await concurrentAttach(database.port + 20), 'concurrent attaches of the same new id').toEqual([]);
        runPivotSql(database.driver, database.name, sql, sqlEnv(database.driver));
        expect(await forcedRetry(database.port + 20, database.driver, database.name, sqlEnv(database.driver)), 'an update retried on a deadlock').toEqual([]);
      } finally {
        stop(child);
      }
    }, 900_000);
  }

  it('serves relation writes without auth middleware, reading the user only for an owned related model', async () => {
    // The scaffolded hooks: no auth middleware, so no guard runs, and no tenant.
    const hooks = join(app, 'udogen/hooks/hooks.go');
    const harnessHooks = readFileSync(hooks, 'utf8');
    writeFileSync(hooks, readFileSync(join(app, 'udogen/hooks/hooks.go.scaffolded'), 'utf8'));
    const database = databases[0]!;
    const port = database.port + 40;
    try {
      binary();
      runPivotSql(database.driver, database.name, pivotSeedSql(database.driver), sqlEnv(database.driver));
      const child = await serve(database.url(), port);
      try {
        const call = async (method: string, path: string, body?: unknown) => {
          const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { status: res.status, body: (await res.json()) as { data?: unknown; errors?: Record<string, string[]> } };
        };
        // Author is not owned, nor are the authors it follows: no user is read, so no 500.
        const followed = await call('PUT', '/api/authors/aut-2026-0001/follows', { items: [{ id: 2 }, { id: 3, muted: true }] });
        expect(followed.status, JSON.stringify(followed.body)).toBe(200);
        expect((followed.body.data as { id: number }[]).map((a) => a.id)).toEqual([2, 3]);
        expect((await call('GET', '/api/authors/aut-2026-0001')).status).toBe(200);
        // Note is owned: a guest links none of its rows (422), as with auth middleware.
        const notes = await call('PUT', '/api/authors/aut-2026-0001/notes', { ids: [1] });
        expect(notes.status, JSON.stringify(notes.body)).toBe(422);
        expect(notes.body.errors).toEqual({ 'ids.0': ['The selected ids.0 is invalid.'] });
        // And an empty sync of an owned related model removes none: still 200.
        expect((await call('PUT', '/api/authors/aut-2026-0001/notes', { ids: [] })).status).toBe(200);
      } finally {
        stop(child);
      }
    } finally {
      // The steps after this one build the binary again.
      writeFileSync(hooks, harnessHooks);
    }
  }, 900_000);

  it('keeps building whatever order the examples and their related UDOs are generated in, warning where relations wait', () => {
    const examples = join(cache, 'work', `go-live-examples-${process.pid}`);
    rmSync(examples, { recursive: true, force: true });
    cpSync(skeleton, examples, { recursive: true, filter: (src) => !/[/\\](\.git|node_modules)$/.test(src) });
    try {
      const gen = (file: string) => run('npx', ['tsx', join(repo, 'src/cli.ts'), 'gen', file, '--backend', 'laravel-go', '-o', examples, '--no-react-page'], { cwd: repo, env: process.env });
      const build = () => run('go', ['build', './...'], { cwd: examples });
      const ex = (n: string) => join(repo, 'examples', `${n}.udo.json`);
      const co = (n: string) => join(repo, 'tests/fixtures/corpus', `${n}.udo.json`);
      // Dependants first: every relation to Tag, Comment and Image waits.
      const bad = [ex('Article'), ex('Product'), ex('VerificationCode'), co('Tag'), co('Comment'), co('Image')];
      const warnings: string[] = [];
      for (const file of bad) {
        warnings.push(...gen(file).split('\n').filter((l) => l.startsWith('! ') && l.includes('left out')));
        build();
      }
      expect(warnings.join('\n')).toMatch(/Article: relation tags left out: no Go model Tag under models\/ yet; generate the Tag UDO, then run `udo gen` on Article again\./);
      expect(warnings.join('\n')).toMatch(/Article: eagerLoad 'tags' left out/);
      // The good order: the related UDOs first, then the dependants again.
      const after: string[] = [];
      for (const file of [co('Tag'), co('Comment'), co('Image'), ex('Product'), ex('Article'), ex('VerificationCode')]) {
        after.push(...gen(file).split('\n').filter((l) => l.startsWith('! ') && l.includes('left out')));
        build();
      }
      expect(after.join('\n')).not.toMatch(/Article: relation tags left out/);
      expect(after.join('\n')).toMatch(/Article: relation comments left out: a morphMany needs a morph_to field named Commentable on Comment/);
      expect(readFileSync(join(examples, 'models/article_udo.go'), 'utf8')).toContain('[]ArticleTagsRow');
      // A UDO change after the first run: writes closed and a new append.
      const article = readFileSync(ex('Article'), 'utf8').replace('"writes": "open"', '"writes": "readonly"');
      const changed = join(examples, 'Article.udo.json');
      writeFileSync(changed, article.replace('"fields": {', '"appends": { "shout": { "type": "string" } },\n  "fields": {'));
      expect(gen(changed)).toMatch(/the appended value shout is a compile error until models\/article\.go declares/);
      // A missing append method is a compile error, as a missing PHP accessor fails the request.
      const missing = spawnSync('go', ['build', './...'], { cwd: examples, encoding: 'utf8', env: process.env });
      expect(missing.status).not.toBe(0);
      expect(`${missing.stdout}${missing.stderr}`).toMatch(/Shout/);
      const own = join(examples, 'models/article.go');
      writeFileSync(own, `${readFileSync(own, 'utf8')}\n// Shout is the appended shout.\nfunc (m Article) Shout() string {\n\treturn \"!\"\n}\n`);
      build();
      expect(run('gofmt', ['-l', '.'], { cwd: examples }).trim()).toBe('');
      run('go', ['vet', './...'], { cwd: examples });
    } finally {
      rmSync(examples, { recursive: true, force: true });
    }
  }, 900_000);

  it('runs `udo migrate` for an added and a renamed field, then migrates again on both databases', async () => {
    const source = readFileSync(join(wireDir, 'Project.udo.json'), 'utf8');
    const changed = source
      .replace('"hours": { "type": "float", "nullable": true },', '"effort_hours": { "type": "float", "nullable": true, "renamedFrom": "hours" },')
      .replace('"secret_token":', '"risk_level": { "type": "string", "nullable": true, "max": 20 },\n    "secret_token":');
    expect(changed).not.toBe(source);
    const udoFile = join(app, 'udo/Project.udo.json');
    writeFileSync(udoFile, changed);

    const plan = udo('migrate', udoFile, '-o', app, '--backend', 'laravel-go');
    expect(plan).toMatch(/rename_hours_to_effort_hours_in_projects_table\.go/);
    expect(plan).toMatch(/add_risk_level_to_projects_table\.go/);
    const registry = readFileSync(join(app, 'database/migrations/migrations.go'), 'utf8');
    expect(registry).toMatch(/_rename_hours_to_effort_hours_in_projects_table", Run: renameProjectsHoursToEffortHours/);

    udo('gen', udoFile, '--backend', 'laravel-go', '-o', app, '--no-react-page');
    expect(run('gofmt', ['-l', '.']).trim()).toBe('');
    run('go', ['vet', './...']);
    const bin = binary();

    for (const database of databases) {
      const migrated = run(bin, ['migrate'], { env: appEnv(database.url()) });
      expect(migrated, database.label).toMatch(/rename_hours_to_effort_hours_in_projects_table/);
      expect(migrated, database.label).toMatch(/add_risk_level_to_projects_table/);

      run('go', ['test', './tests/feature', '-run', 'TestWireSeedRenamed$', '-count=1'], {
        env: { ...appEnv(database.url()), UDO_WIRE_SEED: '1' },
      });
      const child = await serve(database.url(), database.port + 10);
      try {
        const res = await fetch(`http://127.0.0.1:${database.port + 10}/api/projects/1`, { headers: { Accept: 'application/json' } });
        const body = (await res.json()) as { data: Record<string, unknown> };
        expect(res.status, database.label).toBe(200);
        expect(Object.keys(body.data), database.label).toContain('effort_hours');
        expect(Object.keys(body.data), database.label).toContain('risk_level');
        expect(Object.keys(body.data), database.label).not.toContain('hours');
        expect(body.data.effort_hours, database.label).toBe(7.5);
      } finally {
        stop(child);
      }
    }
  }, 900_000);

  it('runs `udo migrate` for a changed pivot table, migrates both databases again and writes the new columns', async () => {
    const udoFile = writeMigratedBoard(join(app, 'udo'));
    const plan = udo('migrate', udoFile, '-o', app, '--backend', 'laravel-go');
    expect(plan).toMatch(/Board\.labels \(pivot board_label\)/);
    udo('gen', udoFile, '--backend', 'laravel-go', '-o', app, '--no-react-page');
    expect(run('gofmt', ['-l', '.']).trim()).toBe('');
    run('go', ['vet', './...']);
    const bin = binary();

    for (const database of databases) {
      run(bin, ['migrate'], { env: appEnv(database.url()) });
      expect(boardLabelColumns(database.driver, database.name, sqlEnv(database.driver)), database.label).toEqual(MIGRATED_BOARD_LABEL_COLUMNS);
      const child = await serve(database.url(), database.port + 30);
      try {
        runPivotSql(database.driver, database.name, migratedPivotSeedSql(database.driver), sqlEnv(database.driver));
        expect(await checkMigratedPivot(database.port + 30), database.label).toEqual([]);
      } finally {
        stop(child);
      }
    }
  }, 900_000);
});
