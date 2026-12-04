import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Replays tests/fixtures/wire/pivot (docs/WIRE.md section 5.4, the relation
 * writes) against a served backend over HTTP, reseeding the database through
 * its own client before each exchange. The same code drives the PHP, Go and
 * Rust live suites, so all three are held to the one set of answers.
 *
 * An exchange may carry `then`, a request or a list of requests sent in turn
 * without reseeding (to read back what a write did), and `relationOrder:
 * "any"`, which compares the related rows of a loaded relation as a set (WIRE
 * leaves their order open; a relation endpoint's answer is in related id order
 * and is compared as is). A `then` step may instead read rows from the
 * database itself (`rows`), for a link no request may see. Keys inside a
 * related object are compared in any order (WIRE section 11); everything
 * else keeps its key order.
 *
 * Every request names its user in `X-Udo-User`: the scenario's `authUserId`,
 * or the step's `as`, another user's id or `null` for a guest (sent as
 * `guest`). Each backend's harness signs that user in (the PHP front
 * controller, the Go hooks, the Rust request guard).
 */

const here = dirname(fileURLToPath(import.meta.url));
export const pivotDir = join(here, '..', 'fixtures', 'wire', 'pivot');

interface Step {
  /** The user the request is sent as: another user's id, or `null` for a guest. Default: the scenario's `authUserId`. */
  as?: number | null;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; body?: unknown; bodyShape?: 'message' };
  relationOrder?: 'any';
}

/**
 * A read of the database itself, for what no request may see (a link another
 * tenant made): the rows `sql` selects, each a list of its column values in
 * order, compared as text.
 */
interface RowsStep {
  rows: { sql: string; expect: (string | number | null)[][] };
}

export interface PivotExchange extends Step {
  name: string;
  then?: Step | RowsStep | (Step | RowsStep)[];
}

/** Where a replay reads rows from (a RowsStep): the database the backend serves. */
export interface PivotDatabase {
  driver: Driver;
  name: string;
  env?: NodeJS.ProcessEnv;
}

/** The rows `sql` selects, each a list of its column values as text (NULL as null). */
export function selectRows(db: PivotDatabase, sql: string): (string | null)[][] {
  const out = runScript(db.driver, db.name, `${sql.replace(/;?\s*$/, ';')}\n`, db.env ?? process.env);
  return out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.split(db.driver === 'postgres' ? '|' : '\t').map((v) => (v === '' || v === 'NULL' ? null : v)));
}

function rowsStep(db: PivotDatabase | undefined, s: RowsStep, label: string): string[] {
  if (!db) return [`${label}a database read needs the database: pass it to replayPivots`];
  const actual = selectRows(db, s.rows.sql);
  const expected = s.rows.expect.map((row) => row.map((v) => (v === null ? null : String(v))));
  return JSON.stringify(actual) === JSON.stringify(expected)
    ? []
    : [`${label}${s.rows.sql}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

export interface PivotScenario {
  udos: string[];
  baseUrl: string;
  config: Record<string, unknown>;
  authUserId: number;
  tenantId: number;
  clock: string;
  tables: [string, Record<string, unknown>[]][];
  /**
   * Check constraints the rules cannot see, `[table, name, condition]`, made
   * on every reseed, so a relation write can fail after its row is written
   * (the atomicity exchange: author 4 is never a board's).
   */
  checks?: [string, string, string][];
}

export const pivotScenario = (): PivotScenario =>
  JSON.parse(readFileSync(join(pivotDir, 'scenario.json'), 'utf8')) as PivotScenario;

export const pivotExchanges = (): PivotExchange[] =>
  JSON.parse(readFileSync(join(pivotDir, 'exchanges.json'), 'utf8')) as PivotExchange[];

/** The fixture UDOs in the order they are generated (each pivot's tables first). */
export const pivotUdos = (): string[] => pivotScenario().udos.map((f) => join(pivotDir, f));

export type Driver = 'postgres' | 'mariadb';

function sqlValue(value: unknown, driver: Driver): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return driver === 'postgres' ? String(value) : value ? '1' : '0';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** The SQL that empties the scenario's tables and seeds them, ids restarted after the seeded ones. */
export function pivotSeedSql(
  driver: Driver,
  extra: [string, Record<string, unknown>[]][] = [],
  base: [string, Record<string, unknown>[]][] = pivotScenario().tables,
): string {
  const tables = [...base, ...extra];
  const names = tables.map(([t]) => t);
  const reset =
    driver === 'postgres'
      ? [`TRUNCATE ${names.join(', ')} RESTART IDENTITY CASCADE;`]
      : ['SET FOREIGN_KEY_CHECKS = 0;', ...names.map((t) => `TRUNCATE TABLE ${t};`), 'SET FOREIGN_KEY_CHECKS = 1;'];
  const inserts = tables
    .filter(([, rows]) => rows.length > 0)
    .map(([table, rows]) => {
      const columns = Object.keys(rows[0]!);
      const values = rows.map((row) => `(${columns.map((c) => sqlValue(row[c], driver)).join(', ')})`);
      return `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${values.join(', ')};`;
    });
  const sequences =
    driver === 'postgres'
      ? tables
          .filter(([, rows]) => rows.length > 0 && 'id' in rows[0]!)
          .map(([t]) => `SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT MAX(id) FROM ${t}));`)
      : [];
  const checks = (pivotScenario().checks ?? [])
    .filter(([table]) => names.includes(table))
    .flatMap(([table, name, condition]) => [
      `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name};`,
      `ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${condition});`,
    ]);
  return [...reset, ...inserts, ...sequences, ...checks].join('\n');
}

/** Runs SQL through the database's own client; `env` carries any password (never logged). */
export function runPivotSql(driver: Driver, database: string, sql: string, env: NodeJS.ProcessEnv = process.env): void {
  if (driver === 'postgres') {
    execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-d', database, '-c', sql], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } else {
    execFileSync('mariadb', ['-h', '127.0.0.1', '-P', '3306', '-u', 'udo_verify', database, '-e', sql], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  }
}

interface Answer {
  status: number;
  body: unknown;
  text: string;
}

function send(port: number, method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Answer> {
  const host = new URL(pivotScenario().baseUrl).host;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: host,
          Accept: 'application/json',
          ...headers,
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown;
          try {
            parsed = text === '' ? undefined : JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** Sorts the related rows of every loaded relation (arrays of objects carrying a pivot) by id. */
function sortRelations(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(sortRelations);
    const related = items.every((i) => i !== null && typeof i === 'object' && 'pivot' in (i as object) && 'id' in (i as object));
    return related ? [...items].sort((a, b) => Number((a as { id: number }).id) - Number((b as { id: number }).id)) : items;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortRelations(v)]));
  }
  return value;
}

/**
 * Differences between an expected and an actual body. An expected instant equal to the
 * scenario's clock matches the clock itself (a backend that freezes it) or any instant within
 * ten minutes of the request (one that cannot). Objects inside arrays compare their keys in any
 * order; every other object in order.
 */
export function pivotDifferences(expected: unknown, actual: unknown, clock: string, requestedAt: number, path = '$', inArray = false): string[] {
  if (typeof expected === 'string' && expected === clock) {
    if (actual === clock) return [];
    if (typeof actual === 'string' && INSTANT.test(actual) && Math.abs(Date.parse(actual) - requestedAt) <= 10 * 60 * 1000) return [];
    return [`${path}: expected the clock or an instant near now, got ${JSON.stringify(actual)}`];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected an array, got ${JSON.stringify(actual)}`];
    if (expected.length !== actual.length) return [`${path}: expected ${expected.length} items, got ${actual.length}: ${JSON.stringify(actual)}`];
    return expected.flatMap((e, i) => pivotDifferences(e, actual[i], clock, requestedAt, `${path}[${i}]`, true));
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return [`${path}: expected an object, got ${JSON.stringify(actual)}`];
    const ek = Object.keys(expected);
    const ak = Object.keys(actual);
    const same = inArray ? [...ek].sort().join(',') === [...ak].sort().join(',') : ek.join(',') === ak.join(',');
    if (!same) return [`${path}: keys ${JSON.stringify(ak)} != ${JSON.stringify(ek)}`];
    return ek.flatMap((k) =>
      pivotDifferences((expected as Record<string, unknown>)[k], (actual as Record<string, unknown>)[k], clock, requestedAt, `${path}.${k}`, inArray),
    );
  }
  return Object.is(expected, actual) ? [] : [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

export interface PivotResult {
  name: string;
  ok: boolean;
  problems: string[];
}

/** The `X-Udo-User` header a step is sent with. */
function userHeader(s: Step): Record<string, string> {
  const user = s.as === undefined ? pivotScenario().authUserId : s.as;
  return { 'X-Udo-User': user === null ? 'guest' : String(user) };
}

async function step(port: number, s: Step, clock: string, headers: Record<string, string>, label: string): Promise<string[]> {
  const requestedAt = Date.now();
  const answer = await send(port, s.request.method, s.request.path, s.request.body, { ...headers, ...userHeader(s) });
  const problems: string[] = [];
  if (answer.status !== s.response.status) {
    problems.push(`${label}status ${answer.status}, expected ${s.response.status}: ${answer.text.slice(0, 600)}`);
    return problems;
  }
  if (s.response.bodyShape === 'message') {
    const b = answer.body as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || typeof b.message !== 'string') problems.push(`${label}body is not {message: string}: ${answer.text.slice(0, 200)}`);
  } else if (s.response.body !== undefined) {
    const any = s.relationOrder === 'any';
    const expected = any ? sortRelations(s.response.body) : s.response.body;
    const actual = any ? sortRelations(answer.body) : answer.body;
    problems.push(...pivotDifferences(expected, actual, clock, requestedAt).map((p) => `${label}${p}`));
  }
  return problems;
}

/** Reseed, send, compare (and send `then`): every pivot exchange on a freshly seeded database. */
export async function replayPivots(
  port: number,
  reseed: () => void,
  headers: Record<string, string> = {},
  db?: PivotDatabase,
): Promise<PivotResult[]> {
  const clock = pivotScenario().clock.replace(/Z$/, '.000000Z');
  const results: PivotResult[] = [];
  for (const exchange of pivotExchanges()) {
    reseed();
    const problems = await step(port, exchange, clock, headers, '');
    const then = exchange.then === undefined ? [] : Array.isArray(exchange.then) ? exchange.then : [exchange.then];
    for (const [i, next] of then.entries()) {
      if (problems.length > 0) break;
      const label = then.length > 1 ? `then[${i}]: ` : 'then: ';
      problems.push(...('rows' in next ? rowsStep(db, next, label) : await step(port, next, clock, headers, label)));
    }
    results.push({ name: exchange.name, ok: problems.length === 0, problems });
  }
  return results;
}

/**
 * `udo migrate` for a pivot table, live: the Board fixture with its board_label
 * pivot changed (pinned_on dropped, note renamed to remark, colour added, the
 * timestamps turned off), the columns the table should then have, and a sync
 * through the relation endpoint that writes the new columns.
 */
export function migratedBoard(): Record<string, unknown> {
  const text = readFileSync(join(pivotDir, 'Board.udo.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const doc = JSON.parse(text) as Record<string, unknown>;
  delete doc.$schema;
  const labels = (doc.relationships as Record<string, { pivot: Record<string, unknown> }>).labels!.pivot;
  const columns = labels.columns as Record<string, Record<string, unknown>>;
  labels.columns = {
    position: columns.position,
    remark: { ...columns.note, renamedFrom: 'note' },
    colour: { type: 'string', nullable: true, max: 10 },
  };
  labels.timestamps = false;
  return doc;
}

/** Writes the migrated Board UDO into `dir` and returns its path. */
export function writeMigratedBoard(dir: string): string {
  const path = join(dir, 'Board.udo.json');
  writeFileSync(path, `${JSON.stringify(migratedBoard(), null, 2)}\n`);
  return path;
}

export const MIGRATED_BOARD_LABEL_COLUMNS = ['board_id', 'colour', 'label_id', 'position', 'remark'];

/** The columns of board_label, sorted, read through the database's own client. */
export function boardLabelColumns(driver: Driver, database: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out =
    driver === 'postgres'
      ? execFileSync('psql', ['-h', '127.0.0.1', '-d', database, '-Atc', "SELECT column_name FROM information_schema.columns WHERE table_name = 'board_label' AND table_schema = 'public'"], { env, encoding: 'utf8' })
      : execFileSync('mariadb', ['-h', '127.0.0.1', '-P', '3306', '-u', 'udo_verify', database, '-N', '-e', "SELECT column_name FROM information_schema.columns WHERE table_name = 'board_label' AND table_schema = DATABASE()"], { env, encoding: 'utf8' });
  return out.split('\n').map((l) => l.trim()).filter(Boolean).sort();
}

/** The scenario's seed with board_label as the migrated table holds it. */
export function migratedPivotSeedSql(driver: Driver): string {
  const tables = pivotScenario().tables.map(([table, rows]): [string, Record<string, unknown>[]] =>
    table === 'board_label'
      ? [table, rows.map((r) => ({ board_id: r.board_id, label_id: r.label_id, position: r.position, remark: r.note, colour: null }))]
      : [table, rows],
  );
  return pivotSeedSql(driver, [], tables);
}

/**
 * On a database seeded with `migratedPivotSeedSql`: sync the board's labels
 * through the endpoint with the renamed and added columns, and compare the
 * answer. Returns the differences (none when the write and its read agree).
 */
export async function checkMigratedPivot(port: number, headers: Record<string, string> = {}): Promise<string[]> {
  const clock = pivotScenario().clock.replace(/Z$/, '.000000Z');
  const label = (id: number, name: string) => ({
    id,
    organisation_id: 3,
    name,
    created_at: '2026-04-01T09:00:00.000000Z',
    updated_at: '2026-04-01T09:00:00.000000Z',
  });
  return step(
    port,
    {
      request: { method: 'PUT', path: '/api/boards/scc-2026-0001/labels', body: { items: [{ id: 1, position: 4, remark: 'kept', colour: 'red' }, { id: 3, position: 5 }] } },
      response: {
        status: 200,
        body: {
          data: [
            { ...label(1, 'Urgent'), pivot: { board_id: 1, label_id: 1, position: 4, remark: 'kept', colour: 'red' } },
            { ...label(3, 'Review'), pivot: { board_id: 1, label_id: 3, position: 5, remark: null, colour: null } },
          ],
        },
      },
    },
    clock,
    headers,
    '',
  );
}

/**
 * Concurrent relation writes (docs/WIRE.md section 5.4): on a freshly seeded
 * database, `count` attaches of the same new note and `count` of the same new
 * label, all at once. Each must answer 200 (never a 500 from the pivot's
 * unique index), and the board must then link each once. Returns the
 * problems found.
 */
export async function concurrentAttach(port: number, count = 8, headers: Record<string, string> = {}): Promise<string[]> {
  const as7 = { ...headers, 'X-Udo-User': String(pivotScenario().authUserId) };
  const fire = (path: string, body: unknown) =>
    Promise.all(Array.from({ length: count }, () => send(port, 'POST', path, body, as7)));
  const [notes, labels] = await Promise.all([
    fire('/api/boards/scc-2026-0001/notes', { ids: [4] }),
    fire('/api/boards/scc-2026-0001/labels', { items: [{ id: 3, position: 7 }] }),
  ]);
  const problems: string[] = [];
  for (const [what, answers] of [['note 4', notes], ['label 3', labels]] as const) {
    const failed = answers.filter((a) => a.status !== 200);
    if (failed.length > 0) problems.push(`${failed.length} of ${count} attaches of ${what} failed: ${failed.map((a) => `${a.status} ${a.text.slice(0, 200)}`).join(' | ')}`);
  }
  const read = await send(port, 'POST', '/api/boards/scc-2026-0001/notes', { ids: [] }, as7);
  const noteIds = ((read.body as { data?: { id: number }[] } | undefined)?.data ?? []).map((n) => n.id);
  if (JSON.stringify(noteIds) !== JSON.stringify([1, 4])) problems.push(`the board's notes are ${JSON.stringify(noteIds)}, expected [1, 4]`);
  const shown = await send(port, 'GET', '/api/boards/scc-2026-0001', undefined, as7);
  const labelIds = ((shown.body as { data?: { labels?: { id: number }[] } } | undefined)?.data?.labels ?? []).map((l) => l.id).sort();
  if (JSON.stringify(labelIds) !== JSON.stringify([1, 2, 3])) problems.push(`the board's labels are ${JSON.stringify(labelIds)}, expected [1, 2, 3]`);
  return problems;
}

/** Runs a script through the database's own client, read from stdin so a MariaDB trigger body can carry its own delimiter. */
function runScript(driver: Driver, database: string, sql: string, env: NodeJS.ProcessEnv): string {
  return driver === 'postgres'
    ? execFileSync('psql', ['-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-d', database], { env, input: sql, encoding: 'utf8' })
    : execFileSync('mariadb', ['-h', '127.0.0.1', '-P', '3306', '-u', 'udo_verify', '-N', database], { env, input: sql, encoding: 'utf8' });
}

/**
 * A relation write retried on a deadlock (docs/WIRE.md section 5.4), on a
 * freshly seeded database: a trigger fails the first insert into board_author
 * as a deadlock does (SQLSTATE 40P01 on PostgreSQL, error 1213 on MariaDB),
 * counting its firings in a sequence, which a rollback does not undo. An update
 * that renames the board and makes its author 2 then rolls back once and runs
 * again, and the retry must write the row's own fields as well as the relation
 * (a model that already holds the values sent saves nothing). Returns the
 * problems found; the trigger is dropped afterwards.
 */
export async function forcedRetry(
  port: number,
  driver: Driver,
  database: string,
  env: NodeJS.ProcessEnv = process.env,
  headers: Record<string, string> = {},
): Promise<string[]> {
  const install =
    driver === 'postgres'
      ? [
          'DROP SEQUENCE IF EXISTS udo_retry_attempts;',
          'CREATE SEQUENCE udo_retry_attempts;',
          'CREATE OR REPLACE FUNCTION udo_retry_once() RETURNS trigger AS $$',
          'BEGIN',
          "  IF nextval('udo_retry_attempts') = 1 THEN",
          "    RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';",
          '  END IF;',
          '  RETURN NEW;',
          'END $$ LANGUAGE plpgsql;',
          'DROP TRIGGER IF EXISTS udo_retry_once ON board_author;',
          'CREATE TRIGGER udo_retry_once BEFORE INSERT ON board_author FOR EACH ROW EXECUTE FUNCTION udo_retry_once();',
        ]
      : [
          'DROP SEQUENCE IF EXISTS udo_retry_attempts;',
          'CREATE SEQUENCE udo_retry_attempts NOCACHE;',
          'DROP TRIGGER IF EXISTS udo_retry_once;',
          'DELIMITER //',
          'CREATE TRIGGER udo_retry_once BEFORE INSERT ON board_author FOR EACH ROW',
          'BEGIN',
          '  IF NEXTVAL(udo_retry_attempts) = 1 THEN',
          "    SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'Deadlock found when trying to get lock; try restarting transaction';",
          '  END IF;',
          'END//',
          'DELIMITER ;',
        ];
  const attempts = driver === 'postgres' ? 'SELECT last_value FROM udo_retry_attempts;' : 'SELECT next_not_cached_value - 1 FROM udo_retry_attempts;';
  const remove =
    driver === 'postgres'
      ? 'DROP TRIGGER IF EXISTS udo_retry_once ON board_author; DROP FUNCTION IF EXISTS udo_retry_once(); DROP SEQUENCE IF EXISTS udo_retry_attempts;'
      : 'DROP TRIGGER IF EXISTS udo_retry_once; DROP SEQUENCE IF EXISTS udo_retry_attempts;';
  runScript(driver, database, `${install.join('\n')}\n`, env);
  const problems: string[] = [];
  try {
    const as7 = { ...headers, 'X-Udo-User': String(pivotScenario().authUserId) };
    const written = await send(port, 'PATCH', '/api/boards/scc-2026-0001', { name: 'Renamed', author_ids: [2] }, as7);
    const name = (written.body as { data?: { name?: string } } | undefined)?.data?.name;
    if (written.status !== 200) problems.push(`the update answered ${written.status}: ${written.text.slice(0, 300)}`);
    else if (name !== 'Renamed') problems.push(`the update answered the name ${JSON.stringify(name)}, expected "Renamed"`);
    const fired = runScript(driver, database, attempts, env).trim();
    if (fired !== '2') problems.push(`the trigger fired ${fired} times, expected 2 (one failed attempt, then its retry)`);
    const shown = await send(port, 'GET', '/api/boards/scc-2026-0001', undefined, as7);
    const data = (shown.body as { data?: { name?: string; authors?: { id: number }[] } } | undefined)?.data;
    if (data?.name !== 'Renamed') problems.push(`the board reads back named ${JSON.stringify(data?.name)}, expected "Renamed"`);
    const authors = (data?.authors ?? []).map((a) => a.id);
    if (JSON.stringify(authors) !== '[2]') problems.push(`the board's authors read back as ${JSON.stringify(authors)}, expected [2]`);
  } finally {
    runScript(driver, database, remove, env);
  }
  return problems;
}
