import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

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
