import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import {
  MIGRATED_BOARD_LABEL_COLUMNS,
  boardLabelColumns,
  checkMigratedPivot,
  concurrentAttach,
  forcedRetry,
  migratedPivotSeedSql,
  pivotExchanges,
  pivotSeedSql,
  replayPivots,
  runPivotSql,
  writeMigratedBoard,
} from '../../support/pivot-replay.js';
import { defaultHeaders, replay, runSql, seedSql, send, type Driver, type ReplayResult } from './wire-replay.js';

/**
 * The live laravel-rust check: generate the corpus and the wire fixture into a copy of the
 * laravel/rust skeleton through the CLI, hold the result to `cargo fmt --check`, `cargo clippy`
 * and `cargo build`, then migrate and replay the wire exchanges and the relation writes (WIRE 5.4)
 * on PostgreSQL and MariaDB, prove the generated URPC client against the server, and run
 * `udo migrate` for an added and a renamed column, and for a changed pivot table, on both
 * databases. Needs the private toolchain and databases described in
 * docs/backends/laravel-rust.md; tests/backends/rust/live.test.ts runs it when UDO_LIVE_RUST=1.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '..', '..', '..');
export const devHome = process.env.UDO_GEN_DEV_HOME ?? join(homedir(), '.cache', 'udo-gen-dev');
export const skeleton = join(devHome, 'laravel-rust');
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
  // The relation-write fixtures (docs/WIRE.md section 5.4), each pivot's tables first.
  'tests/fixtures/wire/pivot/Note.udo.json',
  'tests/fixtures/wire/pivot/Author.udo.json',
  'tests/fixtures/wire/pivot/Label.udo.json',
  'tests/fixtures/wire/pivot/Board.udo.json',
  'tests/fixtures/wire/pivot/Shelf.udo.json',
  'tests/fixtures/wire/Project.udo.json',
  'tests/fixtures/wire/route-key/Matter.udo.json',
  'tests/fixtures/wire/route-key/Invoice.udo.json',
  'tests/fixtures/wire/reads/Supplier.udo.json',
  'tests/fixtures/wire/reads/Berth.udo.json',
  'tests/fixtures/reads-knobs/Booking.udo.json',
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
  'tests/backends/rust/fixtures/Account.udo.json',
  'tests/backends/rust/fixtures/Folder.udo.json',
  'tests/backends/rust/fixtures/Document.udo.json',
  'tests/backends/rust/fixtures/Gadget.udo.json',
];

/** The live app's project config: tenancy, and `auth` routes through the test request guard. */
const PROJECT_CONFIG = {
  tenant: { key: 'organisation_id' },
  routes: { middleware: ['auth:sanctum'] },
  rust: { guard: 'crate::udo::test_guard::HeaderUser' },
};

/** The user every request names in `X-Udo-User` (docs/WIRE.md section 12: user 7). */
const USER_HEADER = { 'X-Udo-User': '7' };

/**
 * A request guard a developer would write: the user whose id `X-Udo-User` names. The relation
 * write replay's guest (`X-Udo-User: guest`, tests/support/pivot-replay.ts) is let through the
 * routes' auth middleware as user 7, and the user hook (USER_HOOK_GUEST) then reports no user,
 * so the handlers run as on an unguarded route, where PHP and Go replay the same exchanges.
 */
const TEST_GUARD = `//! The live check's request guard: the user whose id the \`X-Udo-User\` header names, and user 7
//! for the relation write replay's guest, whom the user hook then reports as no user.

use laravel::auth::RequestGuard;
use laravel::container::singleton;
use laravel::prelude::*;

use crate::models::User;

#[singleton]
pub struct HeaderUser;

impl RequestGuard for HeaderUser {
    type User = User;

    async fn user(&self, request: &Request) -> laravel::Result<Option<User>> {
        let header = request.header("x-udo-user");
        let id = if header == Some("guest") {
            Some(7)
        } else {
            header.and_then(|id| id.parse::<u64>().ok())
        };
        let Some(id) = id else {
            return Ok(None);
        };
        User::query().filter(User::id.eq(id)).first().await
    }
}
`;

/** The scaffolded user hook's first lines, and the guest check the live check puts before them (see TEST_GUARD). */
const USER_HOOK = 'pub async fn current_user_id(request: &Request) -> laravel::Result<Option<u64>> {\n';
const USER_HOOK_GUEST = `${USER_HOOK}    if request.header("x-udo-user") == Some("guest") {\n        return Ok(None);\n    }\n`;

/**
 * An override a developer might write: it validates with \`request.validate()\` instead of
 * \`wire::validate\`, so no tenant is in scope. The tenant-scoped parent rule must fail closed.
 */
const DOCUMENT_HANDLERS = `//! The Document handlers, with a store that skips \`wire::validate\` (live check).

pub use super::generated::documents::*;

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::http::handlers::generated::documents_input::StoreDocument;
use crate::models::Document;

pub async fn store(request: Request) -> laravel::Result<(StatusCode, Json<Value>)> {
    let input: StoreDocument = request.validate().await?;
    let created = Document::create().fill(input).organisation_id(3_u64).await?;
    Ok((StatusCode::CREATED, Json(json!({ "data": { "id": created.id } }))))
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

/**
 * A console command a developer might write, which creates three Bookings through the generated
 * factory (review I3 and M4: exclusive groups, one over nullable foreign keys).
 */
const FACTORY_COMMAND = `//! The live check's factory run: three Bookings from the generated factory.

use laravel::console::{Console, command};

use crate::models::Booking;

/// Create three Bookings through the generated factory.
#[command("udo:factory-bookings")]
async fn factory_bookings(console: &mut Console) -> laravel::Result<()> {
    let bookings = Booking::factory().count(3).create().await?;
    console.line(format!("{} bookings", bookings.len()));

    Ok(())
}
`;

/** The Booking factory's rows on `driver`: three, each with exactly the first column of each group. */
function factoryRows(app: string, driver: Driver, database: string): Step {
  const name = `the Booking factory keeps its exclusive groups on ${driver}`;
  try {
    runSql(driver, database, 'DELETE FROM bookings;', sqlEnv(driver));
    const made = run(binary(app), ['udo:factory-bookings'], app, appEnv(driver, database));
    if (!made.ok) return { name, ok: false, detail: made.out.slice(-1500) };
    const total = queryValue(driver, database, 'SELECT COUNT(*) FROM bookings');
    const broken = queryValue(
      driver,
      database,
      'SELECT COUNT(*) FROM bookings WHERE starts_at IS NULL OR starts_on IS NOT NULL OR berth_id IS NULL OR supplier_id IS NOT NULL',
    );
    return { name, ok: total === '3' && broken === '0', detail: `total ${total}, breaking a group ${broken}` };
  } catch (error) {
    return { name, ok: false, detail: String(error).slice(0, 1500) };
  }
}

/** The wire scenario's `charted` scope on Berth, written where a developer would write it. */
const BERTH_EXTENSION = `//! The Berth model: the wire scenario's \`charted\` scope.

use laravel::db::Builder;
use laravel::http::Request;

pub use super::generated::berth::*;

impl Berth {
    /// A charted berth has its length on record (docs/WIRE.md section 10.2).
    pub fn charted_scope(_request: &Request, query: Builder<Self>) -> Builder<Self> {
        query.filter(Berth::length_m.is_not_null())
    }
}
`;

/**
 * The wire scenario's `listed` scope on Supplier: it keeps every row, written as an OR, which the
 * builder ANDs onto the tenant and soft-delete filters as one condition.
 */
const SUPPLIER_EXTENSION = `//! The Supplier model: the wire scenario's \`listed\` scope.

use laravel::db::Builder;
use laravel::http::Request;

pub use super::generated::supplier::*;

impl Supplier {
    /// A listed supplier has a name or, failing that, an email (docs/WIRE.md section 10.2).
    pub fn listed_scope(_request: &Request, query: Builder<Self>) -> Builder<Self> {
        query.filter(laravel::db::any([Supplier::name.ne(""), Supplier::email.is_not_null()]))
    }
}
`;

/**
 * A Booking extension written before the UDO named its `upcoming` scope: the generated index
 * falls back to keeping every row, and the app still builds.
 */
const BOOKING_EXTENSION = `//! The Booking model, as an app written before the UDO named its scopes has it.

pub use super::generated::booking::*;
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

export function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

export function udo(args: string[]): { ok: boolean; out: string } {
  return run(join(repoRoot, 'node_modules', '.bin', 'tsx'), [join(repoRoot, 'src', 'cli.ts'), ...args], repoRoot, process.env);
}

export const mariadbPassword = () => readFileSync(passwordFile, 'utf8').trim();

export function databaseUrl(driver: Driver, database: string): string {
  return driver === 'postgres'
    ? `postgres://${process.env.USER ?? 'postgres'}@127.0.0.1/${database}`
    : `mariadb://udo_verify:${encodeURIComponent(mariadbPassword())}@127.0.0.1:3306/${database}`;
}

export function sqlEnv(driver: Driver): NodeJS.ProcessEnv {
  return driver === 'mariadb' ? { ...process.env, MYSQL_PWD: mariadbPassword() } : process.env;
}

export function createDatabase(driver: Driver, database: string): void {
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

export function appEnv(driver: Driver, database: string): NodeJS.ProcessEnv {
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
    // The framework's test cost: hashing is real bcrypt, only cheaper.
    BCRYPT_ROUNDS: '4',
  };
}

export async function waitFor(port: number, ms = 20000): Promise<void> {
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

export function binary(app: string): string {
  return join(app, 'target', 'debug', 'laravel-rust-skeleton');
}

export async function serve(app: string, driver: Driver, database: string, port: number): Promise<ChildProcess> {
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

/**
 * Parallel stores for the same tenant, and for the table-locked invoices: every reference issued
 * once, numbered on from the seeded highest without a gap.
 */
async function concurrentIssue(port: number, count: number): Promise<Step[]> {
  const year = new Date().getUTCFullYear();
  const sequence = (prefix: string, from: number) =>
    [...Array(count).keys()].map((i) => `${prefix}-${year}-${String(from + i).padStart(4, '0')}`);
  const post = async (path: string, body: unknown, key: string) => {
    const answer = await send(port, 'POST', path, body);
    const data = (answer.body as { data?: Record<string, unknown> } | undefined)?.data;
    return answer.status === 201 ? String(data?.[key]) : `${answer.status} ${answer.text.slice(0, 160)}`;
  };
  const indexes = [...Array(count).keys()];
  const [matters, invoices] = await Promise.all([
    Promise.all(indexes.map((i) => post('/api/matters', { title: `Parallel ${i}` }, 'reference'))),
    Promise.all(indexes.map(() => post('/api/invoices', { amount: '1' }, 'number'))),
  ]);
  const check = (name: string, got: string[], want: string[]) => ({
    name,
    ok: JSON.stringify([...got].sort()) === JSON.stringify(want),
    detail: [...got].sort().join(' '),
  });
  return [
    check(`${count} parallel stores in one tenant issue unique, sequential references`, matters, sequence('scc', 13)),
    check(`${count} parallel stores under a table lock issue unique, sequential numbers`, invoices, sequence('inv', 3)),
  ];
}

/** One value from the database, read directly: `<null>` for NULL. */
function queryValue(driver: Driver, database: string, sql: string): string {
  const out =
    driver === 'postgres'
      ? execFileSync('psql', ['-h', '127.0.0.1', '-d', database, '-Atc', sql], { encoding: 'utf8' })
      : execFileSync('mariadb', ['-h', '127.0.0.1', '-u', 'udo_verify', database, '-N', '-B', '-e', sql], {
          encoding: 'utf8',
          env: sqlEnv(driver),
        });
  return out.replace(/\n$/, '');
}

/** The rows the regression probes need: folders (one soft-deleted, one in tenant 4) and documents. */
function regressionSeed(driver: Driver): string {
  const stamp = "'2026-01-01 00:00:00'";
  const tables = ['documents', 'folders', 'accounts'];
  const reset =
    driver === 'postgres'
      ? [`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE;`]
      : ['SET FOREIGN_KEY_CHECKS = 0;', ...tables.map((t) => `TRUNCATE TABLE ${t};`), 'SET FOREIGN_KEY_CHECKS = 1;'];
  const tail =
    driver === 'postgres'
      ? tables.map((t) => `SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${t}), false);`)
      : [];
  return [
    ...reset,
    `INSERT INTO folders (id, organisation_id, name, created_at, updated_at, deleted_at) VALUES (1, 3, 'Live', ${stamp}, ${stamp}, NULL), (2, 3, 'Trashed', ${stamp}, ${stamp}, ${stamp}), (3, 4, 'Other tenant', ${stamp}, ${stamp}, NULL);`,
    `INSERT INTO documents (id, organisation_id, folder_id, title, created_at, updated_at) VALUES (1, 3, 2, 'In the trash', ${stamp}, ${stamp}), (2, 3, 1, 'Filed', ${stamp}, ${stamp});`,
    `INSERT INTO accounts (id, organisation_id, user_id, name, password, ratio, created_at, updated_at) VALUES (1, 3, NULL, 'Nobody''s', 'not-a-hash', 1, ${stamp}, ${stamp});`,
    ...tail,
  ].join('\n');
}

/** The regression checks of the review fixes, against the running server. */
async function regressionProbes(port: number, driver: Driver, database: string): Promise<Step[]> {
  const steps: Step[] = [];
  const step = (name: string, ok: boolean, detail: string) => steps.push({ name, ok, detail: ok ? '' : detail.slice(0, 400) });
  runSql(driver, database, regressionSeed(driver), sqlEnv(driver));
  const raw = (sql: string) => queryValue(driver, database, sql);
  type Body = { data?: Record<string, unknown> & { id?: number }; errors?: Record<string, string[]>; meta?: { total?: number } };
  const body = (a: { body: unknown }) => (a.body ?? {}) as Body;

  // Authentication: the auth middleware maps to the configured guard (finding 3).
  const guest = await send(port, 'GET', '/api/projects', undefined, { headers: {} });
  step('a request no guard authenticates is a 401, not a 500 (rust.guard)', guest.status === 401, `${guest.status} ${guest.text}`);

  // A named scope the model extension predates keeps every row (review 2, I1), and it never
  // breaks the index: the trait's fallback logs once and passes the query through.
  runSql(driver, database, "DELETE FROM bookings; INSERT INTO bookings (title, owner_id, starts_on) VALUES ('Early', 7, '2026-03-01'), ('Late', 7, '2026-03-02');", sqlEnv(driver));
  for (const round of [1, 2]) {
    const listed = await send(port, 'GET', '/api/bookings');
    const rows = (listed.body as { data?: unknown[] } | undefined)?.data;
    step(`an unwritten scope keeps every row (request ${round})`, listed.status === 200 && rows?.length === 2, `${listed.status} ${listed.text}`);
  }
  runSql(driver, database, 'DELETE FROM bookings;', sqlEnv(driver));

  // Keys and pages past i64::MAX (finding 12).
  const bigKey = await send(port, 'GET', '/api/projects/9223372036854775808');
  step('an id past i64::MAX is a 404', bigKey.status === 404, `${bigKey.status} ${bigKey.text}`);
  const bigPage = await send(port, 'GET', '/api/projects?page=9223372036854775807');
  const bigData = (bigPage.body as { data?: unknown[] } | undefined)?.data;
  step('a page past the last bigint offset is an empty page', bigPage.status === 200 && bigData?.length === 0, `${bigPage.status} ${bigPage.text}`);

  // hashed and encrypted casts (finding 1), a u32 tenant key and a nullable i32 ownedBy (finding 8).
  const created = await send(port, 'POST', '/api/accounts', {
    name: 'Main',
    password: 's3cret-pass',
    api_token: 'tok-123',
    note: 'plain note',
    preferences: { theme: 'dark' },
    ratio: 1.5,
  });
  const account = body(created).data ?? {};
  const id = Number(account.id);
  step(
    'store with hashed and encrypted fields answers 201 with no hidden field',
    created.status === 201 && !('password' in account) && !('pin' in account) && !('api_token' in account),
    `${created.status} ${created.text}`,
  );
  step(
    'an encrypted visible field reads back decrypted',
    account.note === 'plain note' && JSON.stringify(account.preferences) === '{"theme":"dark"}' && account.organisation_id === 3 && account.user_id === 7,
    created.text,
  );
  const password = raw(`SELECT password FROM accounts WHERE id = ${id}`);
  step('the hashed column holds a bcrypt hash, not the password', /^\$2[aby]\$/.test(password), password);
  const token = raw(`SELECT COALESCE(api_token, '<null>') FROM accounts WHERE id = ${id}`);
  const note = raw(`SELECT COALESCE(note, '<null>') FROM accounts WHERE id = ${id}`);
  const prefs = raw(`SELECT COALESCE(preferences, '<null>') FROM accounts WHERE id = ${id}`);
  step(
    'the encrypted columns hold ciphertext',
    !['<null>', 'tok-123'].includes(token) && !token.includes('tok-123') && !note.includes('plain note') && note !== '<null>' && !prefs.includes('dark'),
    `${token.slice(0, 40)} | ${note.slice(0, 40)} | ${prefs.slice(0, 40)}`,
  );
  const withPin = await send(port, 'PATCH', `/api/accounts/${id}`, { pin: '1234' });
  const pin = raw(`SELECT COALESCE(pin, '<null>') FROM accounts WHERE id = ${id}`);
  step(
    'update hashes a nullable hashed field, and leaves the other alone',
    withPin.status === 200 && /^\$2[aby]\$/.test(pin) && raw(`SELECT password FROM accounts WHERE id = ${id}`) === password && !('pin' in (body(withPin).data ?? {})),
    `${withPin.status} ${withPin.text} pin=${pin.slice(0, 10)}`,
  );
  const clearPin = await send(port, 'PATCH', `/api/accounts/${id}`, { pin: null, password: 'n3w-pass' });
  const newPassword = raw(`SELECT password FROM accounts WHERE id = ${id}`);
  step(
    'update clears a nullable hashed field with null and rehashes a changed one',
    clearPin.status === 200 && raw(`SELECT COALESCE(pin, '<null>') FROM accounts WHERE id = ${id}`) === '<null>' && newPassword !== password && /^\$2[aby]\$/.test(newPassword),
    `${clearPin.status} ${clearPin.text}`,
  );
  const listed = await send(port, 'GET', '/api/accounts');
  const rows = ((listed.body as { data?: Record<string, unknown>[] } | undefined)?.data ?? []);
  step(
    'index shows only the user\'s rows (nullable ownedBy) and never a hidden hashed field',
    listed.status === 200 && rows.length === 1 && rows.every((row) => !('password' in row) && !('pin' in row)),
    listed.text,
  );
  const unowned = await send(port, 'GET', '/api/accounts/1');
  step('a row with a NULL owner is a 404', unowned.status === 404, `${unowned.status} ${unowned.text}`);

  // Soft-deleted and other-tenant parents (finding 4), the fail-closed tenant rule (finding 2).
  const trashed = await send(port, 'GET', '/api/documents/1');
  step('an eager-loaded soft-deleted parent reads as null', trashed.status === 200 && body(trashed).data?.folder === null, trashed.text);
  const filed = await send(port, 'GET', '/api/documents/2');
  const folder = body(filed).data?.folder as Record<string, unknown> | null | undefined;
  // A related object is the model's own serialisation, as Laravel's toArray() (deleted_at included).
  step('an eager-loaded live parent reads back', filed.status === 200 && folder?.name === 'Live' && folder?.deleted_at === null, filed.text);
  const index = await send(port, 'GET', '/api/documents');
  const folders = ((index.body as { data?: { folder?: unknown }[] } | undefined)?.data ?? []).map((d) => (d.folder as { name?: string } | null)?.name ?? null);
  step('index eager-loads parents the same way', index.status === 200 && JSON.stringify(folders) === '[null,"Live"]', index.text);
  const empty = await send(port, 'GET', '/api/documents?page=50');
  step('an empty page eager-loads nothing and answers 200', empty.status === 200, `${empty.status} ${empty.text}`);
  const toTrash = await send(port, 'PATCH', '/api/documents/2', { folder_id: 2 });
  step('a soft-deleted parent fails the tenant rule (422)', toTrash.status === 422 && Boolean(body(toTrash).errors?.folder_id), `${toTrash.status} ${toTrash.text}`);
  const toOther = await send(port, 'PATCH', '/api/documents/2', { folder_id: 3 });
  step('another tenant\'s parent fails the tenant rule (422)', toOther.status === 422 && Boolean(body(toOther).errors?.folder_id), `${toOther.status} ${toOther.text}`);
  const toLive = await send(port, 'PATCH', '/api/documents/1', { folder_id: 1 });
  step('a live parent of the tenant passes', toLive.status === 200, `${toLive.status} ${toLive.text}`);
  const before = raw('SELECT COUNT(*) FROM documents');
  const sneaky = await send(port, 'POST', '/api/documents', { folder_id: 3, title: 'Sneaky' });
  step(
    'an override that skips wire::validate cannot use another tenant\'s parent (fails closed)',
    sneaky.status === 500 && raw('SELECT COUNT(*) FROM documents') === before,
    `${sneaky.status} ${sneaky.text}`,
  );

  // transformer and request "custom": the scaffold compiles and answers (finding 11).
  const gadget = await send(port, 'POST', '/api/gadgets', { name: 'Widget', price: '9.5', tags: ['a'] });
  step('a custom transformer and request scaffold answers as generated', gadget.status === 201 && body(gadget).data?.price === '9.50', `${gadget.status} ${gadget.text}`);
  const badGadget = await send(port, 'POST', '/api/gadgets', {});
  step('the scaffolded request validates', badGadget.status === 422 && Boolean(body(badGadget).errors?.name), `${badGadget.status} ${badGadget.text}`);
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
import { matter } from '@/udo/Matter.urpc';
import { displayReference } from '@/udo/Matter';
import type { Shape } from '@/udo/Project';

const base = 'http://127.0.0.1:${port}';
const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Udo-User': '7' };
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
// The route-key client: member calls by reference, never by id.
const issued = await matter.create({ title: 'URPC berth' });
if (!/^scc-\\d{4}-0013$/.test(issued.reference)) throw new Error('create issued ' + issued.reference);
if ((await matter.get(issued.reference)).id !== issued.id) throw new Error('get by reference');
if ((await matter.update(issued.reference, { title: 'URPC berth II' })).title !== 'URPC berth II') throw new Error('update by reference');
await matter.remove(issued.reference);
out.push('matter by reference ' + displayReference(issued.reference));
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
    writeFileSync(join(app, 'udo', 'config.json'), JSON.stringify(PROJECT_CONFIG, null, 2));
    Object.assign(defaultHeaders, USER_HEADER);

    for (const file of UDOS) {
      const res = udo(['gen', file, '--backend', 'laravel-rust', '-o', app]);
      if (!res.ok) record(`udo gen ${file}`, res);
    }
    steps.push({ name: `udo gen (${UDOS.length} UDOs, --backend laravel-rust)`, ok: steps.every((s) => s.ok), detail: '' });
    const again = udo(['gen', 'tests/fixtures/wire/Project.udo.json', '--backend', 'laravel-rust', '-o', app]);
    const rewrites = again.out.split('\n').filter((l) => /^\s+(WRITE|PATCH)\s/.test(l) && !l.includes('resources/js'));
    steps.push({ name: 'a second udo gen changes no Rust file (idempotent)', ok: again.ok && rewrites.length === 0, detail: rewrites.join('\n') });

    // What a developer adds: the tenant (3, the scenario's), a request guard, a model accessor
    // and an overriding handler. The user hook stays as udo-gen scaffolded it, but for the
    // relation write replay's guest (see TEST_GUARD).
    const hooksPath = join(app, 'src', 'udo', 'hooks.rs');
    const hooks = readFileSync(hooksPath, 'utf8');
    const tenantStub = '    let message = "Say how to find the current tenant in src/udo/hooks.rs.";\n    Err(laravel::abort_with(500, message))';
    steps.push({ name: 'the scaffolded hooks hold the tenant stub to replace', ok: hooks.includes(tenantStub), detail: '' });
    steps.push({ name: 'the scaffolded hooks hold the user hook', ok: hooks.includes(USER_HOOK), detail: '' });
    writeFileSync(hooksPath, hooks.replace(tenantStub, '    Ok(3)').replace(USER_HOOK, USER_HOOK_GUEST));
    writeFileSync(join(app, 'src', 'udo', 'test_guard.rs'), TEST_GUARD);
    const udoMod = join(app, 'src', 'udo', 'mod.rs');
    writeFileSync(udoMod, `pub mod test_guard;\n\n${readFileSync(udoMod, 'utf8')}`);
    writeFileSync(join(app, 'src', 'models', 'project.rs'), PROJECT_EXTENSION);
    writeFileSync(join(app, 'src', 'models', 'berth.rs'), BERTH_EXTENSION);
    writeFileSync(join(app, 'src', 'models', 'supplier.rs'), SUPPLIER_EXTENSION);
    writeFileSync(join(app, 'src', 'models', 'booking.rs'), BOOKING_EXTENSION);
    writeFileSync(join(app, 'src', 'http', 'handlers', 'documents.rs'), DOCUMENT_HANDLERS);
    writeFileSync(join(app, 'src', 'console', 'udo_factory.rs'), FACTORY_COMMAND);
    const consoleMod = join(app, 'src', 'console', 'mod.rs');
    writeFileSync(consoleMod, readFileSync(consoleMod, 'utf8').replace('mod inspire;', 'mod inspire;\nmod udo_factory;'));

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
      const pivots = await replayPivots(port, () => runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv(driver)), USER_HEADER, {
        driver,
        name: database,
        env: sqlEnv(driver),
      });
      const pivotFailed = pivots.filter((r) => !r.ok);
      steps.push({
        name: `relation write exchanges on ${driver}`,
        ok: pivotFailed.length === 0 && pivots.length === pivotExchanges().length,
        detail: `${pivots.length - pivotFailed.length}/${pivots.length} passed${pivotFailed.map((f) => `\n${f.name}: ${f.problems.join('; ')}`).join('')}`,
      });
      runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv(driver));
      const concurrent = await concurrentAttach(port);
      steps.push({ name: `concurrent attaches of the same new id on ${driver}`, ok: concurrent.length === 0, detail: concurrent.join('; ') });
      runPivotSql(driver, database, pivotSeedSql(driver), sqlEnv(driver));
      const retried = await forcedRetry(port, driver, database, sqlEnv(driver));
      steps.push({ name: `an update retried on a deadlock writes its row and relations on ${driver}`, ok: retried.length === 0, detail: retried.join('; ') });
      runSql(driver, database, sql, sqlEnv(driver));
      for (const s of await probes(port)) steps.push({ ...s, name: `${s.name} on ${driver}` });
      runSql(driver, database, sql, sqlEnv(driver));
      for (const s of await concurrentIssue(port, 8)) steps.push({ ...s, name: `${s.name} on ${driver}` });
      for (const s of await regressionProbes(port, driver, database)) steps.push({ ...s, name: `${s.name} on ${driver}` });
      runSql(driver, database, sql, sqlEnv(driver));
      steps.push(factoryRows(app, driver, database));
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
    // A schema change (seats' default) gets a guarded TODO; a validation-only change (name's max)
    // gets no migration at all.
    const changed = editedUdo(work, 'tests/fixtures/wire/Project.udo.json', 'Project.udo.json', (doc) => {
      const fields = doc.fields as Record<string, Record<string, unknown>>;
      fields.priority = { type: 'integer', nullable: true };
      fields.effort_hours = { ...fields.hours, renamedFrom: 'hours' };
      delete fields.hours;
      fields.seats = { ...fields.seats, default: 2 };
      fields.name = { ...fields.name, max: 150 };
    });
    record('udo migrate (seats default, name max)', udo(['migrate', changed, '--backend', 'laravel-rust', '-o', app]));
    // A foreignId renamed, then dropped: each needs its foreign key dropped first on MariaDB.
    const documentMoved = editedUdo(work, 'tests/backends/rust/fixtures/Document.udo.json', 'Document.udo.json', (doc) => {
      const fields = doc.fields as Record<string, Record<string, unknown>>;
      fields.folder_ref_id = { ...fields.folder_id, renamedFrom: 'folder_id' };
      delete fields.folder_id;
      (doc.controller as Record<string, unknown>).eagerLoad = ['folderRef'];
    });
    record('udo migrate (rename the foreignId folder_id)', udo(['migrate', documentMoved, '--backend', 'laravel-rust', '-o', app]));
    const documentDropped = editedUdo(work, 'tests/backends/rust/fixtures/Document.udo.json', 'Document.udo.json', (doc) => {
      delete (doc.fields as Record<string, unknown>).folder_id;
      delete (doc.controller as Record<string, unknown>).eagerLoad;
    });
    record('udo migrate (drop the foreignId folder_ref_id)', udo(['migrate', documentDropped, '--backend', 'laravel-rust', '-o', app]));
    const migrationsDir = join(app, 'database', 'migrations');
    const written = readdirSync(migrationsDir)
      .filter((f) => /_(add|rename|drop|change)_/.test(f) && !f.includes('_create_'))
      .sort()
      .map((f) => f.replace(/^\d{4}_\d{2}_\d{2}_\d{6}_/, '').replace(/\.rs$/, ''));
    const expected = [
      'add_priority_to_projects',
      'rename_hours_to_effort_hours_on_projects',
      'change_seats_on_projects',
      'drop_foreign_folder_id_on_documents',
      'rename_folder_id_to_folder_ref_id_on_documents',
      'add_foreign_folder_ref_id_on_documents',
      'drop_foreign_folder_ref_id_on_documents',
      'drop_folder_ref_id_from_documents',
    ];
    steps.push({
      name: 'udo migrate wrote one file per table change, none for a validation-only change',
      ok: JSON.stringify(written) === JSON.stringify(expected),
      detail: written.join(', '),
    });
    record('udo gen after the changes', udo(['gen', changed, '--backend', 'laravel-rust', '-o', app]));
    record('udo gen Document after the changes', udo(['gen', documentDropped, '--backend', 'laravel-rust', '-o', app]));
    record('cargo build with the guarded TODO migration', run('cargo', ['build'], app, env));
    // Resolve the TODO as a developer would: the column default is left as it is, the guard goes.
    const todoFile = readdirSync(migrationsDir).find((f) => f.endsWith('_change_seats_on_projects.rs'));
    if (todoFile) {
      const todo = readFileSync(join(migrationsDir, todoFile), 'utf8');
      const resolved = todo.replace(/\n {4}let pending = true;\n {4}if pending \{\n[\s\S]*?\n {4}\}\n/, '\n    let _ = tx;\n');
      steps.push({ name: 'the TODO migration has a guard to delete', ok: resolved !== todo && resolved.includes('    Ok(())\n}'), detail: todo });
      writeFileSync(join(migrationsDir, todoFile), resolved);
    }
    record('cargo build after udo migrate', run('cargo', ['build'], app, env));
    for (const driver of drivers) {
      record(`migrate after udo migrate on ${driver}`, run(binary(app), ['migrate'], app, appEnv(driver, database)));
      const columns =
        driver === 'postgres'
          ? execFileSync('psql', ['-h', '127.0.0.1', '-d', database, '-Atc', "SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'"], { encoding: 'utf8' })
          : execFileSync('mariadb', ['-h', '127.0.0.1', '-u', 'udo_verify', database, '-N', '-e', 'SHOW COLUMNS FROM projects'], { encoding: 'utf8', env: sqlEnv(driver) });
      const ok = /\bpriority\b/.test(columns) && /\beffort_hours\b/.test(columns) && !/^hours\b/m.test(columns);
      steps.push({ name: `projects has priority and effort_hours, not hours, on ${driver}`, ok, detail: columns.replace(/\s+/g, ' ').slice(0, 300) });
      const documentColumns =
        driver === 'postgres'
          ? execFileSync('psql', ['-h', '127.0.0.1', '-d', database, '-Atc', "SELECT column_name FROM information_schema.columns WHERE table_name = 'documents'"], { encoding: 'utf8' })
          : execFileSync('mariadb', ['-h', '127.0.0.1', '-u', 'udo_verify', database, '-N', '-e', 'SHOW COLUMNS FROM documents'], { encoding: 'utf8', env: sqlEnv(driver) });
      steps.push({
        name: `documents lost folder_id through a rename and a drop, foreign keys first, on ${driver}`,
        ok: /\btitle\b/.test(documentColumns) && !/folder/.test(documentColumns),
        detail: documentColumns.replace(/\s+/g, ' ').slice(0, 300),
      });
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

    // `udo migrate` for a pivot table: a column dropped, one renamed, one added, timestamps off.
    const board = writeMigratedBoard(work);
    const pivotPlan = udo(['migrate', board, '--backend', 'laravel-rust', '-o', app]);
    record('udo migrate (the board_label pivot)', { ok: pivotPlan.ok && /Board\.labels \(pivot board_label\)/.test(pivotPlan.out), out: pivotPlan.out });
    record('udo gen Board after the pivot change', udo(['gen', board, '--backend', 'laravel-rust', '-o', app]));
    record('cargo fmt --check after the pivot change', run('cargo', ['fmt', '--check'], app, env));
    record('cargo build after the pivot change', run('cargo', ['build'], app, env));
    for (const driver of drivers) {
      record(`migrate the pivot change on ${driver}`, run(binary(app), ['migrate'], app, appEnv(driver, database)));
      const columns = boardLabelColumns(driver, database, sqlEnv(driver));
      steps.push({
        name: `board_label has remark and colour, not note, pinned_on or timestamps, on ${driver}`,
        ok: JSON.stringify(columns) === JSON.stringify(MIGRATED_BOARD_LABEL_COLUMNS),
        detail: columns.join(', '),
      });
      const server = await serve(app, driver, database, port);
      servers.push(server);
      runPivotSql(driver, database, migratedPivotSeedSql(driver), sqlEnv(driver));
      const problems = await checkMigratedPivot(port, USER_HEADER);
      steps.push({ name: `a sync writes the migrated pivot's columns on ${driver}`, ok: problems.length === 0, detail: problems.join('; ') });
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
