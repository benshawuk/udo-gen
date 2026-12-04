import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Replays tests/fixtures/wire/exchanges.json against a running backend and compares every
 * status and body with the Laravel answers (docs/WIRE.md section 12). Used by the live
 * laravel-rust check; nothing here knows it is Rust.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const wireDir = join(here, '..', '..', 'fixtures', 'wire');

export interface Exchange {
  name: string;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; body?: unknown; bodyShape?: 'message' };
}

export interface Scenario {
  baseUrl: string;
  clock: string;
  authUserId: number;
  tenantId: number;
  rows: Record<string, unknown>[];
  clients: { id: number; organisation_id: number }[];
  organisations: { id: number; code: string }[];
  matters: Record<string, unknown>[];
  invoices: Record<string, unknown>[];
  suppliers: Record<string, unknown>[];
  berths: Record<string, unknown>[];
}

export const exchanges = (): Exchange[] =>
  JSON.parse(readFileSync(join(wireDir, 'exchanges.json'), 'utf8')) as Exchange[];

export const scenario = (): Scenario =>
  JSON.parse(readFileSync(join(wireDir, 'scenario.json'), 'utf8')) as Scenario;

export type Driver = 'postgres' | 'mariadb';

function sqlValue(value: unknown, driver: Driver): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return driver === 'postgres' ? String(value) : value ? '1' : '0';
  if (typeof value === 'number') return String(value);
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  // MariaDB reads a backslash in a string literal as an escape; PostgreSQL does not.
  const escaped = driver === 'mariadb' ? text.replace(/\\/g, '\\\\') : text;
  return `'${escaped.replace(/'/g, "''")}'`;
}

/** A column name quoted for the database, so one named after a reserved word (`group`) inserts. */
function quoted(column: string, driver: Driver): string {
  return driver === 'postgres' ? `"${column}"` : `\`${column}\``;
}

function insert(table: string, rows: Record<string, unknown>[], driver: Driver): string {
  if (rows.length === 0) return '';
  const columns = Object.keys(rows[0]!);
  const values = rows.map((row) => `(${columns.map((c) => sqlValue(row[c], driver)).join(', ')})`);
  return `INSERT INTO ${table} (${columns.map((c) => quoted(c, driver)).join(', ')}) VALUES ${values.join(', ')};`;
}

/** The SQL that resets the scenario tables and seeds them (users, organisations, clients, projects). */
export function seedSql(driver: Driver): string {
  const s = scenario();
  const stamp = '2026-01-01 00:00:00';
  const users = [7, 8].map((id) => ({
    id,
    name: `User ${id}`,
    email: `user${id}@example.test`,
    password: 'not-a-hash',
    created_at: stamp,
    updated_at: stamp,
  }));
  const organisations = s.organisations.map((o) => ({ ...o, name: `Organisation ${o.id}`, created_at: stamp, updated_at: stamp }));
  const clients = s.clients.map((c) => ({ ...c, name: `Client ${c.id}`, created_at: stamp, updated_at: stamp }));
  const tables = ['projects', 'matters', 'invoices', 'suppliers', 'berths', 'clients', 'organisations', 'users'];
  const reset =
    driver === 'postgres'
      ? [`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE;`]
      : ['SET FOREIGN_KEY_CHECKS = 0;', ...tables.map((t) => `TRUNCATE TABLE ${t};`), 'SET FOREIGN_KEY_CHECKS = 1;'];
  const tail =
    driver === 'postgres'
      ? ['users', 'organisations', 'clients', 'projects', 'matters', 'invoices', 'suppliers', 'berths'].map(
          (t) => `SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT MAX(id) FROM ${t}));`,
        )
      : [];
  return [
    ...reset,
    insert('users', users, driver),
    insert('organisations', organisations, driver),
    insert('clients', clients, driver),
    insert('projects', s.rows, driver),
    insert('matters', s.matters, driver),
    insert('invoices', s.invoices, driver),
    insert('suppliers', s.suppliers, driver),
    insert('berths', s.berths, driver),
    ...tail,
  ].join('\n');
}

/** Run SQL through the database's own client. `env` carries any password (never logged). */
export function runSql(driver: Driver, database: string, sql: string, env: NodeJS.ProcessEnv = process.env): void {
  if (driver === 'postgres') {
    execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-d', database, '-c', sql], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } else {
    execFileSync(
      'mariadb',
      ['-h', '127.0.0.1', '-P', '3306', '-u', 'udo_verify', ...(database ? [database] : []), '-e', sql],
      { env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
  }
}

export interface Answer {
  status: number;
  body: unknown;
  text: string;
}

/**
 * Headers every request carries, e.g. the live check's `X-Udo-User`, which its request guard
 * reads. `send` callers can drop them for one request with `{ headers: {} }`.
 */
export const defaultHeaders: Record<string, string> = {};

/** One HTTP request with the scenario's headers. `Host` names the scenario's base URL. */
export function send(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  options: { headers?: Record<string, string> } = {},
): Promise<Answer> {
  const host = new URL(scenario().baseUrl).host;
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
          ...(options.headers ?? defaultHeaders),
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = undefined;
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

/**
 * Differences between an expected and an actual JSON value, keys in order. The scenario's frozen
 * clock cannot be frozen in a running server, so an expected instant equal to the clock matches
 * any instant in the WIRE format that lies within `clockWindowMs` of the moment of the request.
 */
export function differences(
  expected: unknown,
  actual: unknown,
  clock: string,
  requestedAt: number,
  path = '$',
  clockWindowMs = 10 * 60 * 1000,
): string[] {
  if (typeof expected === 'string' && expected === clock) {
    if (typeof actual === 'string' && INSTANT.test(actual)) {
      const delta = Math.abs(Date.parse(actual) - requestedAt);
      return delta <= clockWindowMs ? [] : [`${path}: instant ${actual} is not near the request time`];
    }
    return [`${path}: expected an instant near now, got ${JSON.stringify(actual)}`];
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected an array, got ${JSON.stringify(actual)}`];
    if (expected.length !== actual.length) {
      return [`${path}: expected ${expected.length} items, got ${actual.length}: ${JSON.stringify(actual)}`];
    }
    return expected.flatMap((e, i) => differences(e, actual[i], clock, requestedAt, `${path}[${i}]`, clockWindowMs));
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      return [`${path}: expected an object, got ${JSON.stringify(actual)}`];
    }
    const ek = Object.keys(expected);
    const ak = Object.keys(actual);
    if (ek.join(',') !== ak.join(',')) return [`${path}: keys ${JSON.stringify(ak)} != ${JSON.stringify(ek)}`];
    return ek.flatMap((k) =>
      differences(
        (expected as Record<string, unknown>)[k],
        (actual as Record<string, unknown>)[k],
        clock,
        requestedAt,
        `${path}.${k}`,
        clockWindowMs,
      ),
    );
  }
  return Object.is(expected, actual) || expected === actual
    ? []
    : [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

export interface ReplayResult {
  name: string;
  ok: boolean;
  problems: string[];
}

/** Reseed, send, compare: every exchange against a freshly seeded database. */
export async function replay(
  port: number,
  reseed: () => void,
  only?: (e: Exchange) => boolean,
): Promise<ReplayResult[]> {
  const s = scenario();
  const clock = s.clock.replace(/Z$/, '.000000Z');
  const results: ReplayResult[] = [];
  for (const exchange of exchanges().filter(only ?? (() => true))) {
    reseed();
    const requestedAt = Date.now();
    const answer = await send(port, exchange.request.method, exchange.request.path, exchange.request.body);
    const problems: string[] = [];
    if (answer.status !== exchange.response.status) {
      problems.push(`status ${answer.status}, expected ${exchange.response.status}: ${answer.text.slice(0, 400)}`);
    }
    if (exchange.response.bodyShape === 'message') {
      const b = answer.body as Record<string, unknown> | undefined;
      if (!b || typeof b !== 'object' || typeof b.message !== 'string') {
        problems.push(`body is not {message: string}: ${answer.text.slice(0, 200)}`);
      }
    } else if (exchange.response.body !== undefined) {
      problems.push(...differences(exchange.response.body, answer.body, clock, requestedAt));
    }
    results.push({ name: exchange.name, ok: problems.length === 0, problems });
  }
  return results;
}
