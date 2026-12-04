import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parseUdoFile } from '../../../src/parse.js';
import type { UdoDocument } from '../../../src/types.js';
import { checkBodies, type ContractBody } from '../../support/model-contract.js';
import {
  MIGRATED_BOARD_LABEL_COLUMNS,
  boardLabelColumns,
  checkMigratedPivot,
  concurrentAttach,
  forcedRetry,
  migratedPivotSeedSql,
  pivotDir,
  pivotExchanges,
  pivotScenario,
  pivotSeedSql,
  pivotUdos,
  replayPivots,
  runPivotSql,
  writeMigratedBoard,
  type Driver,
} from '../../support/pivot-replay.js';

/**
 * Live check of the laravel (PHP) backend's route keys, issued references and bare-day dates
 * (UDO_LIVE_PHP=1; CI skips it). It generates the route-key wire fixtures, then runs the emitted
 * model bases and Resource on the real Laravel framework (verify.php, through Capsule) against
 * PostgreSQL and MariaDB, firing 8 parallel stores per database.
 *
 * Needs: PHP 8.3 with pdo_pgsql and pdo_mysql, UDO_LARAVEL_VENDOR naming the vendor directory of
 * any Laravel 13 app (read only), and the databases the Go and Rust live suites use. Every
 * database it makes is named udo_php_live_* and dropped afterwards.
 */

const LIVE = process.env.UDO_LIVE_PHP === '1';

/** The wire scenario's charted scope on Berth (docs/WIRE.md section 10.2), as a developer writes it. */
const BERTH_EXTENSION = `<?php

declare(strict_types=1);

namespace App\\Models;

use App\\Models\\Generated\\BerthBase;
use Illuminate\\Database\\Eloquent\\Builder;

class Berth extends BerthBase
{
    /** A charted berth has its length on record. */
    public function scopeCharted(Builder $query): void
    {
        $query->whereNotNull('length_m');
    }
}
`;
/**
 * The wire scenario's listed scope on Supplier: it keeps every row, written with an OR, which
 * Eloquent groups, so other tenants' and soft-deleted rows stay out.
 */
const SUPPLIER_EXTENSION = `<?php

declare(strict_types=1);

namespace App\\Models;

use App\\Models\\Generated\\SupplierBase;
use Illuminate\\Database\\Eloquent\\Builder;

class Supplier extends SupplierBase
{
    /** A listed supplier has a name or, failing that, an email. */
    public function scopeListed(Builder $query): void
    {
        $query->where('name', '<>', '')->orWhereNotNull('email');
    }
}
`;
/** Mooring's scopes as a developer might get them wrong: one misspelt, one taking an argument. */
const MOORING_EXTENSION = `<?php

declare(strict_types=1);

namespace App\\Models;

use App\\Models\\Generated\\MooringBase;
use Illuminate\\Database\\Eloquent\\Builder;

class Mooring extends MooringBase
{
    public function scopeVisable(Builder $query): void
    {
        $query->whereRaw('1 = 0');
    }

    public function scopeSince(Builder $query, string $name): void
    {
        $query->where('name', '>=', $name);
    }
}
`;
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const pw = join(homedir(), '.cache', 'udo-gen-dev', 'mariadb-udo-verify.pw');
const app = mkdtempSync(join(tmpdir(), 'udo-php-live-'));
const pg = `udo_php_live_pg_${process.pid}`;
const my = `udo_php_live_my_${process.pid}`;
const mariaEnv = () => ({ ...process.env, MYSQL_PWD: readFileSync(pw, 'utf8').trim() });

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const res = spawnSync(cmd, args, { cwd: repo, env, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')}:\n${res.stdout}${res.stderr}`);
  return res.stdout;
}

const verify = (...args: string[]) => run('php', [join(here, 'verify.php'), app, ...args]);

function parallel(driver: string, database: string, count: number): Promise<string[]> {
  const at = String(Date.now() / 1000 + 1.5);
  return Promise.all(
    [...Array(count).keys()].map(
      () =>
        new Promise<string>((done, fail) => {
          const child = spawn('php', [join(here, 'verify.php'), app, driver, database, 'issue', at]);
          let out = '';
          child.stdout.on('data', (d: Buffer) => (out += d.toString()));
          child.stderr.on('data', (d: Buffer) => (out += d.toString()));
          child.on('close', (code) => (code === 0 ? done(out.trim()) : fail(new Error(out))));
        }),
    ),
  );
}

describe.skipIf(!LIVE)('laravel (PHP) route keys live (UDO_LIVE_PHP=1)', () => {
  afterAll(() => {
    spawnSync('dropdb', ['-h', '127.0.0.1', '--if-exists', pg]);
    spawnSync('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `drop database if exists ${my}`], { env: mariaEnv() });
    rmSync(app, { recursive: true, force: true });
  });

  it('generates the route-key fixtures', () => {
    mkdirSync(join(app, 'udo'), { recursive: true });
    mkdirSync(join(app, 'routes'), { recursive: true });
    writeFileSync(join(app, 'udo/config.json'), JSON.stringify({ tenant: { key: 'organisation_id' } }));
    writeFileSync(join(app, 'routes/api.php'), '<?php\n');
    for (const name of ['Matter', 'Invoice']) {
      run('npx', ['tsx', 'src/cli.ts', 'gen', `tests/fixtures/wire/route-key/${name}.udo.json`, '-o', app, '--no-react-page']);
    }
    run('npx', ['tsx', 'src/cli.ts', 'gen', join(here, 'fixtures/Hearing.udo.json'), '-o', app, '--no-react-page']);
    run('npx', ['tsx', 'src/cli.ts', 'gen', join(here, 'fixtures/Mooring.udo.json'), '-o', app, '--no-react-page']);
    for (const name of ['Supplier', 'Berth']) {
      run('npx', ['tsx', 'src/cli.ts', 'gen', `tests/fixtures/wire/reads/${name}.udo.json`, '-o', app, '--no-react-page']);
    }
    // The scaffolded Berth extension stubs its charted scope; the scenario's is written here.
    expect(readFileSync(join(app, 'app/Models/Berth.php'), 'utf8')).toContain('public function scopeCharted(Builder $query): void');
    writeFileSync(join(app, 'app/Models/Berth.php'), BERTH_EXTENSION);
    expect(readFileSync(join(app, 'app/Models/Supplier.php'), 'utf8')).toContain('public function scopeListed(Builder $query): void');
    writeFileSync(join(app, 'app/Models/Supplier.php'), SUPPLIER_EXTENSION);
    writeFileSync(join(app, 'app/Models/Mooring.php'), MOORING_EXTENSION);
    // udo check names both of Mooring's scopes: one misspelt, one needing an argument.
    const check = spawnSync('npx', ['tsx', 'src/cli.ts', 'check', join(here, 'fixtures/Mooring.udo.json'), '-o', app, '--no-react-page'], {
      cwd: repo,
      encoding: 'utf8',
    });
    expect(check.stdout).toMatch(/Mooring: the named scope 'visible' has no scopeVisible method/);
    expect(check.stdout).toMatch(/Mooring: the named scope 'since' needs arguments the index cannot give/);
    run('createdb', ['-h', '127.0.0.1', pg]);
    run('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `create database ${my}`], mariaEnv());
  }, 120_000);

  for (const [label, driver, database] of [
    ['PostgreSQL', 'pgsql', pg],
    ['MariaDB', 'mariadb', my],
  ] as const) {
    it(`binds by key, issues under the lock and writes bare days on ${label}`, async () => {
      verify(driver, database, 'setup');
      const checks = verify(driver, database, 'resource');
      expect(checks).not.toMatch(/FAIL/);
      expect(checks.match(/PASS/g)?.length).toBe(6);
      verify(driver, database, 'setup');
      const issued = await parallel(driver, database, 8);
      expect(new Set(issued).size).toBe(8);
      expect(verify(driver, database, 'check', '8')).toMatch(/PASS.*\n.*PASS/);
    }, 120_000);

    it(`answers the search and unpaginated exchanges through the generated controllers on ${label}`, () => {
      const wire = join(repo, 'tests/fixtures/wire');
      const answers = run('php', [join(here, 'verify.php'), app, driver, database, 'reads'], { ...process.env, UDO_WIRE_DIR: wire })
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { name: string; status: number; body: unknown });
      const expected = (JSON.parse(readFileSync(join(wire, 'exchanges.json'), 'utf8')) as {
        name: string;
        request: { path: string };
        response: { status: number; body: unknown };
      }[]).filter((x) => /^\/api\/(suppliers|berths)\?/.test(x.request.path));
      expect(answers.map((a) => a.name)).toEqual(expected.map((x) => x.name));
      for (const [i, x] of expected.entries()) {
        expect(answers[i]!.status, x.name).toBe(x.response.status);
        expect(answers[i]!.body, x.name).toEqual(x.response.body);
        // Key order too: the bodies must be the same JSON text once parsed.
        expect(JSON.stringify(answers[i]!.body), x.name).toBe(JSON.stringify(x.response.body));
      }
    }, 120_000);

    it(`keeps every row for a scope not written or needing arguments, and logs each once, on ${label}`, () => {
      const out = JSON.parse(verify(driver, database, 'scopes').trim()) as {
        rows: number[];
        logged: { level: string; message: string; context: { resource: string; scope: string } }[];
      };
      expect(out.rows).toEqual([2, 2]);
      expect(out.logged.map((l) => [l.level, l.message, l.context.resource, l.context.scope])).toEqual([
        ['warning', 'udo: a named scope is not written, or needs arguments, so the index keeps every row', 'Mooring', 'visible'],
        ['warning', 'udo: a named scope is not written, or needs arguments, so the index keeps every row', 'Mooring', 'since'],
      ]);
    }, 120_000);

    it(`validates the exclusive-group exchanges through the generated FormRequest on ${label}`, () => {
      const wire = join(repo, 'tests/fixtures/wire');
      const answers = run('php', [join(here, 'verify.php'), app, driver, database, 'writes'], { ...process.env, UDO_WIRE_DIR: wire })
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { name: string; status: number | 'passes'; body: unknown });
      const expected = (JSON.parse(readFileSync(join(wire, 'exchanges.json'), 'utf8')) as {
        name: string;
        response: { status: number; body: unknown };
      }[]).filter((x) => x.name.startsWith('exclusive: '));
      expect(answers.map((a) => a.name)).toEqual(expected.map((x) => x.name));
      for (const [i, x] of expected.entries()) {
        if (x.response.status === 422) {
          expect(answers[i]!.status, x.name).toBe(422);
          expect(JSON.stringify(answers[i]!.body), x.name).toBe(JSON.stringify(x.response.body));
        } else {
          expect(answers[i]!.status, x.name).toBe('passes');
        }
      }
    }, 120_000);

    it(`names the group's columns by the app's attribute names on store and update alike on ${label}`, () => {
      const wire = join(repo, 'tests/fixtures/wire');
      const names = { pontoon: 'pontoon number', buoy: 'buoy tag' };
      const answers = run('php', [join(here, 'verify.php'), app, driver, database, 'writes'], {
        ...process.env,
        UDO_WIRE_DIR: wire,
        UDO_WRITE_ATTRIBUTES: JSON.stringify(names),
      })
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { name: string; status: number | 'passes'; body: { message: string; errors: Record<string, string[]> } | null });
      const rename = (text: string) => text.replace(/\b(pontoon|buoy)\b/g, (column) => names[column as keyof typeof names]);
      const expected = (JSON.parse(readFileSync(join(wire, 'exchanges.json'), 'utf8')) as {
        name: string;
        response: { status: number; body: { message: string; errors: Record<string, string[]> } };
      }[]).filter((x) => x.name.startsWith('exclusive: ') && x.response.status === 422);
      expect(expected.some((x) => x.name.startsWith('exclusive: an update'))).toBe(true);
      for (const x of expected) {
        const answer = answers.find((a) => a.name === x.name)!;
        expect(answer.status, x.name).toBe(422);
        expect(answer.body, x.name).toEqual({
          message: rename(x.response.body.message),
          errors: Object.fromEntries(Object.entries(x.response.body.errors).map(([k, v]) => [k, v.map(rename)])),
        });
      }
    }, 120_000);

    it(`issues the next number inside a transaction that has already read, and after a lock wait, on ${label}`, () => {
      verify(driver, database, 'setup');
      const out = verify(driver, database, 'stale');
      expect(out).not.toMatch(/FAIL/);
      expect(out.match(/PASS/g)?.length).toBe(7);
    }, 120_000);

    it(`retries a deadlocked insert as an insert, and leaves a failed save unsaved, on ${label}`, () => {
      verify(driver, database, 'setup');
      const out = verify(driver, database, 'retry');
      expect(out).not.toMatch(/FAIL/);
      expect(out.match(/PASS/g)?.length).toBe(6);
    }, 120_000);

    it(`writes every date as a bare day in a non-UTC timezone, cast or not, related or not, on ${label}`, () => {
      verify(driver, database, 'setup');
      const out = verify(driver, database, 'days');
      expect(out).not.toMatch(/FAIL/);
      expect(out.match(/PASS/g)?.length).toBe(11);
    }, 120_000);
  }
});

/**
 * The model-types contract (docs/specs/model-types.md section 11): the
 * tests/fixtures/model-types corpus generated into a fresh app, its hooks and
 * accessors written as a developer would, real rows seeded on each database,
 * and every body the generated resources send (show, index rows, store, the
 * company with its projects, the hand-written user endpoint, and the rows'
 * own toArray()) checked against the generated types and read schemas.
 */
describe.skipIf(!LIVE)('laravel (PHP) model-types contract live (UDO_LIVE_PHP=1)', () => {
  const corpus = join(repo, 'tests/fixtures/model-types');
  const harness = join(here, 'fixtures/model-types');
  const mtApp = mkdtempSync(join(tmpdir(), 'udo-php-mt-'));
  const mtPg = `udo_php_mt_pg_${process.pid}`;
  const mtMy = `udo_php_mt_my_${process.pid}`;
  const frontendDir = join(mtApp, 'resources/js');
  const names = ['User', 'Company', 'Tag', 'Project', 'Note'];
  const docs: UdoDocument[] = names.map((name) => {
    const parsed = parseUdoFile(join(corpus, `${name}.udo.json`));
    if (!parsed.ok) throw new Error(`${name}: ${JSON.stringify(parsed.errors)}`);
    return parsed.document;
  });
  const mtVerify = (...args: string[]) => run('php', [join(here, 'verify.php'), mtApp, ...args]);

  afterAll(() => {
    spawnSync('dropdb', ['-h', '127.0.0.1', '--if-exists', mtPg]);
    spawnSync('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `drop database if exists ${mtMy}`], { env: mariaEnv() });
    rmSync(mtApp, { recursive: true, force: true });
  });

  it('generates the corpus, with a scaffolded resource extension that stubs every hook', () => {
    mkdirSync(join(mtApp, 'udo'), { recursive: true });
    mkdirSync(join(mtApp, 'routes'), { recursive: true });
    writeFileSync(join(mtApp, 'udo/config.json'), '{}\n');
    writeFileSync(join(mtApp, 'routes/api.php'), '<?php\n');
    for (const name of names) {
      run('npx', ['tsx', 'src/cli.ts', 'gen', join(corpus, `${name}.udo.json`), '-o', mtApp, '--no-react-page']);
    }
    const extension = readFileSync(join(mtApp, 'app/Http/Resources/ProjectResource.php'), 'utf8');
    expect(extension).toContain('class ProjectResource extends ProjectResourceBase');
    expect(extension).toContain("ProjectResource::fieldCanEdit() is not written yet");
    // The hand-written User side (a model udo-gen does not own), the accessor
    // the UDO's appends names, and the hooks, over the scaffolds.
    copyFileSync(join(harness, 'User.php'), join(mtApp, 'app/Models/User.php'));
    copyFileSync(join(harness, 'UserResource.php'), join(mtApp, 'app/Http/Resources/UserResource.php'));
    copyFileSync(join(harness, 'Project.php'), join(mtApp, 'app/Models/Project.php'));
    copyFileSync(join(harness, 'ProjectResource.php'), join(mtApp, 'app/Http/Resources/ProjectResource.php'));
    run('createdb', ['-h', '127.0.0.1', mtPg]);
    run('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `create database ${mtMy}`], mariaEnv());
  }, 180_000);

  it('refuses to load an extension that lacks a hook, and rebuilds list and object fields from their declaration', () => {
    const unfinished = spawnSync('php', [join(here, 'verify.php'), mtApp, 'pgsql', mtPg, 'unfinished'], { encoding: 'utf8' });
    expect(unfinished.status).not.toBe(0);
    expect(`${unfinished.stdout}${unfinished.stderr}`).toMatch(/abstract method/);
    const out = mtVerify('pgsql', mtPg, 'encoders');
    expect(out).not.toMatch(/FAIL/);
    expect(out.match(/PASS/g)?.length).toBe(8);
  }, 60_000);

  for (const [label, driver, database] of [
    ['PostgreSQL', 'pgsql', mtPg],
    ['MariaDB', 'mariadb', mtMy],
  ] as const) {
    it(`sends bodies that satisfy the generated types and read schemas on ${label}`, () => {
      const bodies: ContractBody[] = mtVerify(driver, database, 'contract')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ContractBody);
      // Each loaded relation's object is the target's related form too.
      const show = bodies[0]!.json as Record<string, unknown>;
      const company = bodies.find((b) => b.resource === 'Company')!.json as { projects: unknown[] };
      bodies.push(
        { label: `${bodies[0]!.label} .company`, resource: 'Company', form: 'related', json: show.company },
        { label: `${bodies[0]!.label} .owner`, resource: 'User', form: 'related', json: show.owner },
        ...company.projects.map((json, i): ContractBody => ({
          label: `GET /api/companies/acme .projects[${i}]`,
          resource: 'Project',
          form: 'related',
          json,
        })),
      );

      expect(bodies.map((b) => `${b.form} ${b.label}`)).toEqual([
        expect.stringMatching(/^model GET \/api\/projects\/prj-\d{4}-0001$/),
        'model GET /api/projects row 0',
        'model POST /api/projects',
        'model GET /api/companies/acme',
        'model GET /api/me as Ada Example (hand-written)',
        'related User Ada Example toArray()',
        'model GET /api/me as Grace Example (hand-written)',
        'related User Grace Example toArray()',
        expect.stringMatching(/^related Project prj-\d{4}-0001 toArray\(\)$/),
        expect.stringMatching(/ \.company$/),
        expect.stringMatching(/ \.owner$/),
        'related GET /api/companies/acme .projects[0]',
        'related GET /api/companies/acme .projects[1]',
      ]);
      // The scenario's facts, so a body cannot pass by being emptier than it should be.
      expect(bodies[0]!.loads).toEqual(['company', 'owner', 'reviewer', 'tags']);
      expect(show).toMatchObject({
        reviewed_by: null,
        reviewer: null,
        due_at: null,
        starts_on: '2026-03-01',
        budget: '1200.50',
        // An empty object at depth reads back as PHP's json_decode gives it (WIRE 6.4).
        settings: { layers: { empty: [] }, zoom: 3 },
        // Appends encoded as the UDO types them, whatever the accessor returned.
        display_name: expect.stringMatching(/^Bridge survey \(PRJ-\d{4}-0001\)$/),
        renews_on: '2027-03-01',
        estimate: '1500.63',
        can_edit: true,
        next_review_on: '2026-04-01',
        watchers: [
          { id: 1, name: 'Ada Example', since_on: '2026-02-01' },
          { id: 2, name: 'Grace Example', since_on: '2026-02-01' },
        ],
      });
      expect(show).not.toHaveProperty('internal_note');
      expect(show).not.toHaveProperty('access_token');
      // The pivot: its keys, the declared columns cast as the UDO types them
      // (a bare day, a real boolean on MariaDB too), then the timestamps.
      const instant = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000000Z$/);
      expect((show.tags as { pivot: unknown }[]).map((t) => t.pivot)).toEqual([
        { project_id: 1, tag_id: 1, role: 'lead', added_on: '2026-03-01', pinned: true, created_at: instant, updated_at: instant },
        { project_id: 1, tag_id: 2, role: 'member', added_on: '2026-03-02', pinned: false, created_at: instant, updated_at: instant },
      ]);
      const pivotMigrations = readdirSync(join(mtApp, 'database/migrations')).filter((f) => f.endsWith('_create_project_tag_table.php'));
      expect(pivotMigrations).toHaveLength(1);
      expect(show.owner).not.toHaveProperty('is_admin');
      expect(bodies[1]!.json).toMatchObject({ can_edit: false });
      expect(bodies[2]!.json).toMatchObject({ renews_on: '2027-04-15', estimate: null });
      const related = company.projects[0] as Record<string, unknown>;
      expect(related).toMatchObject({
        internal_note: 'Only the server reads this.',
        deleted_at: null,
        renews_on: '2027-03-01',
        estimate: '1500.63',
        settings: { layers: { empty: [] }, zoom: 3 },
      });
      expect(bodies[8]!.json).toMatchObject({ renews_on: '2027-03-01', estimate: '1500.63' });
      expect(related).not.toHaveProperty('can_edit');

      const report = checkBodies(bodies, frontendDir, docs);
      expect(report.problems).toEqual([]);
      expect(report.skipped).toEqual([]);

      // And the check fails a body that is wrong: a resource field leaking
      // into a related object, an inResource: false column in a resource
      // body, and a day sent as an instant.
      const wrong: ContractBody[] = [
        { ...bodies[0]!, label: 'wrong: owner with a resource field', json: { ...show, owner: { ...(show.owner as object), is_admin: true } } },
        { ...bodies[0]!, label: 'wrong: internal_note in the resource', json: { ...show, internal_note: 'x' } },
        { ...bodies[0]!, label: 'wrong: a day as an instant', json: { ...show, next_review_on: '2026-03-31T13:00:00.000000Z' } },
        { ...bodies[0]!, label: 'wrong: a date append as an instant', json: { ...show, renews_on: '2027-02-28T13:00:00.000000Z' } },
        { ...bodies[0]!, label: 'wrong: a decimal append as a number', json: { ...show, estimate: 1500.63 } },
        ...[
          ['a pivot day as an instant', { added_on: '2026-02-28T13:00:00.000000Z' }],
          ['a pivot boolean as 1', { pinned: 1 }],
          ['a pivot enum outside its values', { role: 'owner' }],
        ].map(([what, over]): ContractBody => {
          const tags = structuredClone(show.tags) as { pivot: Record<string, unknown> }[];
          Object.assign(tags[0]!.pivot, over);
          return { ...bodies[0]!, label: `wrong: ${what as string}`, json: { ...show, tags } };
        }),
      ];
      const failed = checkBodies(wrong, frontendDir, docs).problems;
      for (const body of wrong) {
        expect(failed.some((p) => p.startsWith(`${body.label}: Zod`))).toBe(true);
      }
      expect(failed.filter((p) => p.startsWith('TypeScript:')).length).toBeGreaterThanOrEqual(wrong.length);
    }, 180_000);
  }
});

/**
 * The relation writes (docs/WIRE.md section 5.4) over HTTP: the pivot-write
 * fixtures (tests/fixtures/wire/pivot) generated into a bare Laravel app
 * (tests/backends/php/harness: the framework's defaults, the generated
 * routes, a tenancy trait for organisation 3), migrated with the generated
 * migrations, served by `php -S` with the scenario's clock frozen, and every
 * exchange replayed on a freshly seeded database (tests/support/pivot-replay.ts,
 * the same replay the Go and Rust suites run).
 */
describe.skipIf(!LIVE)('laravel (PHP) relation writes live (UDO_LIVE_PHP=1)', () => {
  const pvApp = mkdtempSync(join(tmpdir(), 'udo-php-pivot-'));
  const pvPg = `udo_php_pivot_pg_${process.pid}`;
  const pvMy = `udo_php_pivot_my_${process.pid}`;
  const servers: ReturnType<typeof spawn>[] = [];
  /**
   * `php -S` in its own process group, so stopping it stops its workers too
   * (PHP_CLI_SERVER_WORKERS forks them, and they outlive a parent killed alone,
   * holding the port).
   */
  const serve = (port: number, env: NodeJS.ProcessEnv) => {
    const server = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', 'public', 'public/index.php'], { cwd: pvApp, env, stdio: 'ignore', detached: true });
    servers.push(server);
    return server;
  };
  const stop = (server: ReturnType<typeof spawn>) => {
    try {
      if (server.pid !== undefined) process.kill(-server.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  };

  afterAll(() => {
    for (const server of servers) stop(server);
    spawnSync('dropdb', ['-h', '127.0.0.1', '--if-exists', pvPg]);
    spawnSync('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `drop database if exists ${pvMy}`], { env: mariaEnv() });
    rmSync(pvApp, { recursive: true, force: true });
  });

  const appEnv = (driver: Driver, database: string): NodeJS.ProcessEnv => ({
    ...process.env,
    DB_CONNECTION: driver === 'postgres' ? 'pgsql' : 'mariadb',
    DB_HOST: '127.0.0.1',
    DB_PORT: driver === 'postgres' ? '5432' : '3306',
    DB_DATABASE: database,
    DB_USERNAME: driver === 'postgres' ? (process.env.USER ?? '') : 'udo_verify',
    DB_PASSWORD: driver === 'postgres' ? '' : readFileSync(pw, 'utf8').trim(),
    APP_KEY: 'base64:dWRvLWdlbi1saXZlLXBocC10ZXN0LWtleS0zMi1ieXQ=',
    CACHE_STORE: 'array',
    SESSION_DRIVER: 'array',
    LOG_CHANNEL: 'stderr',
    UDO_CLOCK: '2026-05-02T10:00:00Z',
    UDO_AUTH_USER: String(pivotScenario().authUserId),
  });

  it('generates the fixtures into a bare Laravel app, with each resource\'s relation routes after its apiResource line', () => {
    cpSync(join(here, 'harness'), pvApp, { recursive: true });
    for (const dir of ['udo', 'routes', 'bootstrap/cache', 'storage/framework/views', 'storage/framework/cache', 'storage/logs']) {
      mkdirSync(join(pvApp, dir), { recursive: true });
    }
    writeFileSync(
      join(pvApp, 'udo/config.json'),
      JSON.stringify({ tenant: { key: 'organisation_id', trait: 'App\\Models\\Concerns\\BelongsToOrganisation' } }),
    );
    writeFileSync(join(pvApp, 'routes/api.php'), '<?php\n\nuse Illuminate\\Support\\Facades\\Route;\n');
    for (const udo of pivotUdos()) run('npx', ['tsx', 'src/cli.ts', 'gen', udo, '-o', pvApp, '--no-react-page']);
    const routes = readFileSync(join(pvApp, 'routes/api.php'), 'utf8');
    expect(routes).toContain(
      "Route::apiResource('boards', BoardController::class);\n" +
        "Route::put('boards/{board}/labels', [BoardController::class, 'syncLabels']);\n" +
        "Route::post('boards/{board}/labels', [BoardController::class, 'attachLabels']);\n" +
        "Route::delete('boards/{board}/labels', [BoardController::class, 'detachLabels']);\n",
    );
    expect(
      readdirSync(join(pvApp, 'database/migrations')).filter((f) => /_create_(board_label|board_author|board_note|author_follows|author_note|note_shelf)_table\.php$/.test(f)),
    ).toHaveLength(6);
    run('createdb', ['-h', '127.0.0.1', pvPg]);
    run('mariadb', ['-h127.0.0.1', '-uudo_verify', '-e', `create database ${pvMy}`], mariaEnv());
  }, 180_000);

  for (const [label, driver, database, port] of [
    ['PostgreSQL', 'postgres', pvPg, 18731 + (process.pid % 500) * 2],
    ['MariaDB', 'mariadb', pvMy, 18732 + (process.pid % 500) * 2],
  ] as const) {
    it(`answers every relation write exchange as the fixture says on ${label}`, async () => {
      const env = appEnv(driver, database);
      const migrated = spawnSync('php', ['migrate.php'], { cwd: pvApp, env, encoding: 'utf8' });
      expect(migrated.status, `${migrated.stdout}${migrated.stderr}`).toBe(0);
      // Several workers, so the concurrent attaches below really run at once.
      const server = serve(port, { ...env, PHP_CLI_SERVER_WORKERS: '8' });
      await new Promise((done) => setTimeout(done, 1500));
      const sqlEnv = driver === 'mariadb' ? mariaEnv() : process.env;
      const results = await replayPivots(port, () => runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv), {}, { driver, name: database, env: sqlEnv });
      runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv);
      const concurrent = await concurrentAttach(port);
      runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv);
      const retried = await forcedRetry(port, driver, database, sqlEnv);
      stop(server);
      expect(results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.problems.join('; ')}`)).toEqual([]);
      expect(results.length).toBe(pivotExchanges().length);
      expect(concurrent, 'concurrent attaches of the same new id').toEqual([]);
      expect(retried, 'an update retried on a deadlock writes its row and relations').toEqual([]);
    }, 180_000);
  }

  it('loads only the user\'s own rows through every relation on a dotted eager-load path', async () => {
    // Laravel loads a dotted entry's every relation; the other backends load one level (WIRE 5.3).
    const text = readFileSync(join(pivotDir, 'Shelf.udo.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const doc = JSON.parse(text) as Record<string, unknown>;
    delete doc.$schema;
    doc.controller = { mode: 'auto', eagerLoad: ['notes.shelves'] };
    const udoFile = join(pvApp, 'udo', 'Shelf.udo.json');
    writeFileSync(udoFile, `${JSON.stringify(doc, null, 2)}\n`);
    run('npx', ['tsx', 'src/cli.ts', 'gen', udoFile, '-o', pvApp, '--no-react-page']);
    try {
      for (const [driver, database, port] of [
        ['postgres', pvPg, 18751 + (process.pid % 500) * 2],
        ['mariadb', pvMy, 18752 + (process.pid % 500) * 2],
      ] as const) {
        const server = serve(port, appEnv(driver, database));
        await new Promise((done) => setTimeout(done, 1500));
        runPivotSql(driver, database, pivotSeedSql(driver), driver === 'mariadb' ? mariaEnv() : process.env);
        const call = async (as: string, method: string, path: string, body?: unknown) => {
          const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Udo-User': as },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return { status: res.status, body: (await res.json()) as { data: { notes?: { id: number; shelves?: { id: number }[] }[] } } };
        };
        // User 8 files their note on the shared shelf from the note's side.
        expect((await call('8', 'PUT', '/api/notes/nte-2026-0002/shelves', { ids: [1] })).status, driver).toBe(200);
        const seen = async (as: string) => {
          const shown = await call(as, 'GET', '/api/shelves/scc-2026-0001');
          expect(shown.status, driver).toBe(200);
          return (shown.body.data.notes ?? []).map((n) => [n.id, (n.shelves ?? []).map((s) => s.id)]);
        };
        expect(await seen('7'), `${driver}: user 7`).toEqual([[1, [1]]]);
        expect(await seen('8'), `${driver}: user 8`).toEqual([[2, [1]]]);
        expect(await seen('guest'), `${driver}: a guest`).toEqual([]);
        stop(server);
      }
    } finally {
      writeFileSync(udoFile, readFileSync(join(pivotDir, 'Shelf.udo.json'), 'utf8'));
      run('npx', ['tsx', 'src/cli.ts', 'gen', udoFile, '-o', pvApp, '--no-react-page']);
    }
  }, 180_000);

  it('runs `udo migrate` for a changed pivot table, migrates both databases again and writes the new columns', async () => {
    const udoFile = writeMigratedBoard(join(pvApp, 'udo'));
    const plan = run('npx', ['tsx', 'src/cli.ts', 'migrate', udoFile, '-o', pvApp]);
    expect(plan).toMatch(/Board\.labels \(pivot board_label\)/);
    run('npx', ['tsx', 'src/cli.ts', 'gen', udoFile, '-o', pvApp, '--no-react-page']);
    for (const [driver, database, port] of [
      ['postgres', pvPg, 18741 + (process.pid % 500) * 2],
      ['mariadb', pvMy, 18742 + (process.pid % 500) * 2],
    ] as const) {
      const env = appEnv(driver, database);
      const migrated = spawnSync('php', ['migrate.php'], { cwd: pvApp, env, encoding: 'utf8' });
      expect(migrated.status, `${migrated.stdout}${migrated.stderr}`).toBe(0);
      const sqlEnv = driver === 'mariadb' ? mariaEnv() : process.env;
      expect(boardLabelColumns(driver, database, sqlEnv), driver).toEqual(MIGRATED_BOARD_LABEL_COLUMNS);
      const server = serve(port, env);
      await new Promise((done) => setTimeout(done, 1500));
      runPivotSql(driver, database, migratedPivotSeedSql(driver), sqlEnv);
      const problems = await checkMigratedPivot(port);
      stop(server);
      expect(problems, driver).toEqual([]);
    }
  }, 240_000);
});
