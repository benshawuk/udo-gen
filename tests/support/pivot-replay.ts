import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Replays tests/fixtures/wire/pivot (docs/WIRE.md section 5.4, the relation
 * writes) against a served backend over HTTP, reseeding the database through
 * its own client before each exchange. The same code drives the PHP, Go and
 * Rust live suites, so all three are held to the one set of answers.
 *
 * An exchange may carry `then`, a second request sent without reseeding (to
 * read back what a write did), and `relationOrder: "any"`, which compares the
 * related rows of a loaded relation as a set (WIRE leaves their order open; a
 * relation endpoint's answer is in related id order and is compared as is).
 * Keys inside a related object are compared in any order (WIRE section 11);
 * everything else keeps its key order.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const pivotDir = join(here, '..', 'fixtures', 'wire', 'pivot');

interface Step {
  request: { method: string; path: string; body?: unknown };
  response: { status: number; body?: unknown; bodyShape?: 'message' };
  relationOrder?: 'any';
}

export interface PivotExchange extends Step {
  name: string;
  then?: Step;
}

export interface PivotScenario {
  udos: string[];
  baseUrl: string;
  config: Record<string, unknown>;
  authUserId: number;
  tenantId: number;
  clock: string;
  tables: [string, Record<string, unknown>[]][];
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
export function pivotSeedSql(driver: Driver, extra: [string, Record<string, unknown>[]][] = []): string {
  const tables = [...pivotScenario().tables, ...extra];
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
  return [...reset, ...inserts, ...sequences].join('\n');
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

async function step(port: number, s: Step, clock: string, headers: Record<string, string>, label: string): Promise<string[]> {
  const requestedAt = Date.now();
  const answer = await send(port, s.request.method, s.request.path, s.request.body, headers);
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
): Promise<PivotResult[]> {
  const clock = pivotScenario().clock.replace(/Z$/, '.000000Z');
  const results: PivotResult[] = [];
  for (const exchange of pivotExchanges()) {
    reseed();
    const problems = await step(port, exchange, clock, headers, '');
    if (problems.length === 0 && exchange.then) problems.push(...(await step(port, exchange.then, clock, headers, 'then: ')));
    results.push({ name: exchange.name, ok: problems.length === 0, problems });
  }
  return results;
}
