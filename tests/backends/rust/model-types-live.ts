import { type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUdoFile } from '../../../src/parse.js';
import type { UdoDocument } from '../../../src/types.js';
import { checkBodies, type ContractBody } from '../../support/model-contract.js';
import {
  appEnv,
  binary,
  createDatabase,
  devHome,
  dropDatabase,
  repoRoot,
  run,
  serve,
  skeleton,
  sqlEnv,
  toolchainEnv,
  udo,
  type Step,
} from './live.js';
import { runSql, send, type Answer, type Driver } from './wire-replay.js';

/**
 * The model-types contract on laravel-rust (docs/specs/model-types.md section 11): generate the
 * tests/fixtures/model-types corpus into a fresh copy of the laravel/rust skeleton, add what a
 * developer would (the hand-written `User` the type-only description stands for, its `/api/me`
 * endpoint, the `display_name` append and the resource field hooks), build it,
 * seed real rows on PostgreSQL and MariaDB, and hold every body the generated resources send
 * (loaded relations, appends, resource fields, `inResource: false` columns) to the generated
 * model types with `checkBodies`. Run by tests/backends/rust/live.test.ts when UDO_LIVE_RUST=1.
 */

const CORPUS = ['Company', 'Tag', 'Project', 'Note', 'User'].map((name) => `tests/fixtures/model-types/${name}.udo.json`);

/** The signed-in user every request names: Ada, the owner of the seeded project. */
const AS_ADA = { headers: { 'X-Udo-User': '1' } };

/**
 * The app's own User, as the type-only description says it is sent: the skeleton's auth model
 * plus `last_seen_at`, the `avatar_url` append, and a related form a loaded relation writes.
 */
const USER_MODEL = `use laravel::auth::{Authenticatable, RememberToken};
use laravel::hash::PasswordHash;
use laravel::model::{Faker, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use serde_json::{Map, json};

use crate::udo::runtime as wire;
use crate::udo::runtime::RelatedForm;

#[model]
#[derive(Authenticatable)]
#[serde(into = "crate::udo::runtime::RelatedForm")]
pub struct User {
    pub id: u64,
    pub name: String,
    pub email: String,
    pub email_verified_at: Option<Timestamp>,
    #[serde(skip)]
    pub password: PasswordHash,
    #[serde(skip)]
    pub remember_token: Option<RememberToken>,
    pub last_seen_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl User {
    /// The \`avatar_url\` append: none of the scenario's users has one.
    pub fn avatar_url(&self) -> Option<String> {
        None
    }
}

/// A User as a loaded relation reads it: the visible columns, the timestamps, then the append.
impl From<User> for RelatedForm {
    fn from(user: User) -> Self {
        let mut data = Map::new();
        data.insert("id".into(), json!(user.id));
        data.insert("name".into(), json!(user.name));
        data.insert("email".into(), json!(user.email));
        data.insert("email_verified_at".into(), wire::optional_instant(&user.email_verified_at));
        data.insert("last_seen_at".into(), wire::optional_instant(&user.last_seen_at));
        data.insert("created_at".into(), wire::instant(&user.created_at));
        data.insert("updated_at".into(), wire::instant(&user.updated_at));
        data.insert("avatar_url".into(), json!(user.avatar_url()));
        RelatedForm(data)
    }
}

#[factory(User)]
pub struct UserFactory;

impl UserFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<User> {
        create!(User {
            name: fake.name(),
            email: fake.unique().email(),
            email_verified_at: laravel::now(),
            password: "password",
        })
    }
}
`;

/** The app's own user endpoint: the signed-in user as its hand-written resource sends it. */
const ME_HANDLER = `//! \`GET /api/me\`: the signed-in user, as the app's own resource sends it.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::models::User;
use crate::udo::runtime as wire;

pub async fn show(request: Request) -> laravel::Result<Json<Value>> {
    let id = request.header("x-udo-user").and_then(|id| id.parse::<u64>().ok());
    let id = id.ok_or_else(wire::not_found)?;
    let user = User::query().filter(User::id.eq(id)).first().await?;
    let user = user.ok_or_else(wire::not_found)?;
    Ok(Json(json!({
        "data": {
            "id": user.id,
            "name": user.name,
            "email": user.email,
            "email_verified_at": wire::optional_instant(&user.email_verified_at),
            "avatar_url": user.avatar_url(),
            "is_admin": user.id == 1,
            "roles": ["editor"],
            "plan": "team",
            "created_at": wire::instant(&user.created_at),
            "updated_at": wire::instant(&user.updated_at),
        }
    })))
}
`;

/** The resource field hooks, written over the scaffold as a developer would. */
const PROJECT_FIELDS = `//! The Project resource fields, written for the model-types contract check.

use laravel::http::Request;
use laravel::time::civil::{Date, date};

use crate::http::handlers::generated::projects_resource::ProjectWatchers;
use crate::models::{Project, ProjectStatus, User};

/// The signed-in user, from the \`X-Udo-User\` header the check sends.
fn signed_in(request: &Request) -> Option<u64> {
    request.header("x-udo-user").and_then(|id| id.parse().ok())
}

/// The owner may edit.
pub async fn field_can_edit(record: &Project, request: &Request) -> laravel::Result<bool> {
    Ok(signed_in(request) == Some(record.owner_id))
}

/// A live project is reviewed on its start day; any other is not due a review.
pub async fn field_next_review_on(record: &Project, _request: &Request) -> laravel::Result<Option<Date>> {
    Ok((record.status == ProjectStatus::Live).then_some(record.starts_on))
}

/// The first two users, each watching since a day of their own.
pub async fn field_watchers(_record: &Project, _request: &Request) -> laravel::Result<Vec<ProjectWatchers>> {
    let users = User::query().order_by(User::id).limit(2).get().await?;
    let watchers = users.into_iter().map(|user| ProjectWatchers {
        id: i64::try_from(user.id).unwrap_or_default(),
        since_on: date(2026, 2, i8::try_from(user.id).unwrap_or(1)),
        name: user.name,
    });
    Ok(watchers.collect())
}
`;

/** The appends, written where a developer would write them. */
const PROJECT_EXTENSION = `//! The Project model: the \`display_name\`, \`renews_on\` and \`estimate\` appends.

use laravel::numeric::Decimal;
use laravel::time::civil::Date;

pub use super::generated::project::*;

impl Project {
    /// The name and the reference, as a heading shows them.
    pub fn display_name(&self) -> String {
        format!("{} ({})", self.name, self.reference.to_uppercase())
    }

    /// A year after the project starts.
    pub fn renews_on(&self) -> Date {
        self.starts_on.with().year(self.starts_on.year() + 1).build().expect("a year on is a valid day")
    }

    /// The budget with a quarter on top, left unrounded: the resource sends it at two places.
    pub fn estimate(&self) -> Option<Decimal> {
        let quarter_on: Decimal = "1.25".parse().expect("a decimal literal");
        self.budget.clone().map(|budget| budget * quarter_on)
    }
}
`;

/** The rows the bodies come from: two users, a company, two tags, a live and a trashed project. */
function seed(driver: Driver, year: number): string {
  const stamp = "'2026-01-02 03:04:05'";
  const tables = ['project_tag', 'notes', 'projects', 'tags', 'companies', 'users'];
  const reset =
    driver === 'postgres'
      ? [`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE;`]
      : ['SET FOREIGN_KEY_CHECKS = 0;', ...tables.map((t) => `TRUNCATE TABLE ${t};`), 'SET FOREIGN_KEY_CHECKS = 1;'];
  const tail =
    driver === 'postgres'
      ? tables
          .filter((t) => t !== 'project_tag')
          .map((t) => `SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${t}), false);`)
      : [];
  return [
    ...reset,
    `INSERT INTO users (id, name, email, email_verified_at, password, last_seen_at, created_at, updated_at) VALUES (1, 'Ada Example', 'ada@example.test', ${stamp}, 'not-a-hash', NULL, ${stamp}, ${stamp}), (2, 'Grace Example', 'grace@example.test', NULL, 'not-a-hash', ${stamp}, ${stamp}, ${stamp});`,
    `INSERT INTO companies (id, code, name, founded_on, created_at, updated_at) VALUES (1, 'acme', 'Acme Ltd', '1999-04-01', ${stamp}, ${stamp});`,
    `INSERT INTO tags (id, name, colour, created_at, updated_at) VALUES (1, 'survey', 'green', ${stamp}, ${stamp}), (2, 'urgent', NULL, ${stamp}, ${stamp});`,
    'INSERT INTO projects (id, reference, company_id, owner_id, reviewed_by, name, status, starts_on, due_at, budget, settings, access_token, internal_note, created_at, updated_at, deleted_at) VALUES ' +
      `(1, 'prj-${year}-0001', 1, 1, NULL, 'Bridge survey', 'live', '2026-03-01', NULL, 1200.5, '{"layers":{"empty":{}}}', 'token-one', 'Only the server reads this', ${stamp}, ${stamp}, NULL), ` +
      `(2, 'prj-${year}-0002', 1, 2, 1, 'Old survey', 'closed', '2025-03-01', ${stamp}, NULL, NULL, 'token-two', NULL, ${stamp}, ${stamp}, ${stamp});`,
    // The pivot columns the Project UDO declares: an enum, a day, a boolean (0/1 on MariaDB) and the timestamps.
    `INSERT INTO project_tag (project_id, tag_id, role, added_on, pinned, created_at, updated_at) VALUES (1, 1, 'lead', '2026-03-01', ${driver === 'postgres' ? 'TRUE' : '1'}, ${stamp}, ${stamp}), (1, 2, 'member', '2026-03-02', ${driver === 'postgres' ? 'FALSE' : '0'}, ${stamp}, ${stamp});`,
    ...tail,
  ].join('\n');
}

const data = (answer: Answer) => (answer.body as { data?: unknown } | undefined)?.data;

/** The bodies of one database run: every endpoint of section 11, and related objects from them. */
async function capture(port: number, year: number): Promise<{ bodies: ContractBody[]; steps: Step[] }> {
  const steps: Step[] = [];
  const bodies: ContractBody[] = [];
  const get = async (path: string, status = 200) => {
    const answer = await send(port, 'GET', path, undefined, AS_ADA);
    const ok = answer.status === status;
    steps.push({ name: `GET ${path} answers ${status}`, ok, detail: ok ? '' : `${answer.status} ${answer.text.slice(0, 400)}` });
    return answer;
  };
  const loads = ['company', 'owner', 'reviewer', 'tags'];

  const reference = `prj-${year}-0001`;
  const show = data(await get(`/api/projects/${reference}`)) as Record<string, unknown>;
  bodies.push({ label: `GET /api/projects/${reference}`, resource: 'Project', form: 'model', json: show, loads });
  bodies.push({ label: `GET /api/projects/${reference} company`, resource: 'Company', form: 'related', json: show?.company });
  bodies.push({ label: `GET /api/projects/${reference} owner`, resource: 'User', form: 'related', json: show?.owner });

  const index = (data(await get('/api/projects')) ?? []) as Record<string, unknown>[];
  steps.push({ name: 'the index lists the live project only', ok: index.length === 1, detail: index.length === 1 ? '' : JSON.stringify(index).slice(0, 400) });
  index.forEach((row, i) => bodies.push({ label: `GET /api/projects row ${i}`, resource: 'Project', form: 'model', json: row, loads }));

  const company = data(await get('/api/companies/acme')) as Record<string, unknown>;
  bodies.push({ label: 'GET /api/companies/acme', resource: 'Company', form: 'model', json: company, loads: ['projects'] });
  const projects = (company?.projects ?? []) as unknown[];
  projects.forEach((p, i) => bodies.push({ label: `GET /api/companies/acme projects ${i}`, resource: 'Project', form: 'related', json: p }));

  // access_token is hidden but not nullable and has no default, so a store must send one.
  const store = { company_id: 1, owner_id: 2, name: 'Store check', status: 'draft', starts_on: '2026-05-01', access_token: 'k'.repeat(64) };
  const created = await send(port, 'POST', '/api/projects', store, AS_ADA);
  steps.push({ name: 'POST /api/projects answers 201', ok: created.status === 201, detail: created.status === 201 ? '' : `${created.status} ${created.text.slice(0, 400)}` });
  bodies.push({ label: 'POST /api/projects', resource: 'Project', form: 'model', json: data(created) });

  bodies.push({ label: 'GET /api/me', resource: 'User', form: 'model', json: data(await get('/api/me')) });

  // What the bodies must show beyond their types: the values the scenario put there.
  const tags = (show?.tags ?? []) as { pivot?: unknown }[];
  const related = projects[0] as Record<string, unknown> | undefined;
  const expect = (name: string, ok: boolean, detail: unknown) => steps.push({ name, ok, detail: ok ? '' : String(JSON.stringify(detail)).slice(0, 600) });
  expect('resource fields come from the hooks, in order, days bare', show?.can_edit === true && show?.next_review_on === '2026-03-01' &&
    JSON.stringify(show?.watchers) === JSON.stringify([{ id: 1, name: 'Ada Example', since_on: '2026-02-01' }, { id: 2, name: 'Grace Example', since_on: '2026-02-02' }]), show);
  expect('inResource: false and hidden columns stay out of the resource', show !== undefined && !('internal_note' in show) && !('access_token' in show), show);
  expect('a null reviewer loads as null (belongsTo renamed to reviewer)', show?.reviewer === null && 'reviewer' in (show ?? {}), show);
  expect('each tag carries its pivot: the keys, then the declared columns typed (a bare day, a boolean), then the timestamps',
    tags.length === 2 &&
      JSON.stringify(tags.map((t) => t.pivot)) ===
        JSON.stringify([
          { project_id: 1, tag_id: 1, role: 'lead', added_on: '2026-03-01', pinned: true, created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z' },
          { project_id: 1, tag_id: 2, role: 'member', added_on: '2026-03-02', pinned: false, created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z' },
        ]),
    tags);
  expect('a related project carries internal_note, deleted_at and its append, never resource fields',
    projects.length === 1 && related?.internal_note === 'Only the server reads this' && related?.deleted_at === null &&
      related?.display_name === `Bridge survey (PRJ-${year}-0001)` && !('can_edit' in related), company);
  expect('appends go out as the UDO types them: a bare day and decimal text, in both forms',
    show?.renews_on === '2027-03-01' && show?.estimate === '1500.63' && related?.renews_on === '2027-03-01' && related?.estimate === '1500.63' &&
      (data(created) as Record<string, unknown> | undefined)?.renews_on === '2027-05-01' && (data(created) as Record<string, unknown> | undefined)?.estimate === null,
    { show, related, created: data(created) });
  expect('an empty object at depth reads back as PHP json_decode gives it (WIRE 6.4)',
    JSON.stringify(show?.settings) === '{"layers":{"empty":[]}}' && JSON.stringify(related?.settings) === '{"layers":{"empty":[]}}', { show: show?.settings, related: related?.settings });
  expect('the store issues the next reference and answers its resource fields', (data(created) as Record<string, unknown> | undefined)?.reference === `prj-${year}-0003` &&
    (data(created) as Record<string, unknown> | undefined)?.next_review_on === null, data(created));
  return { bodies, steps };
}

export async function runModelTypesLive(options: { keep?: boolean; drivers?: Driver[] } = {}): Promise<{ steps: Step[] }> {
  const drivers = options.drivers ?? ['postgres', 'mariadb'];
  const steps: Step[] = [];
  const tag = `${process.pid}`;
  const work = join(devHome, 'work', `rust-model-types-${tag}`);
  const app = join(work, 'app');
  const database = `udo_rust_mt_${tag}`;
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
    writeFileSync(join(app, 'udo', 'config.json'), '{}\n');

    for (const file of CORPUS) record(`udo gen ${file}`, udo(['gen', file, '--backend', 'laravel-rust', '-o', app]));
    const again = udo(['gen', CORPUS[2]!, '--backend', 'laravel-rust', '-o', app]);
    const rewrites = again.out.split('\n').filter((l) => /^\s+(WRITE|PATCH)\s/.test(l));
    steps.push({ name: 'a second udo gen Project changes nothing', ok: again.ok && rewrites.length === 0, detail: rewrites.join('\n') });
    const scaffold = join(app, 'src', 'http', 'handlers', 'projects_fields.rs');
    steps.push({
      name: 'the fields scaffold holds a not_written stub per resource field',
      ok: existsSync(scaffold) && (readFileSync(scaffold, 'utf8').match(/wire::not_written\("Project", "[a-z_]+"\)/g) ?? []).length === 3,
      detail: existsSync(scaffold) ? '' : 'missing',
    });

    const env = toolchainEnv();
    // The generated code as udo-gen wrote it, before the developer's files go in.
    record('cargo fmt --check (generated code)', run('cargo', ['fmt', '--check'], app, env));

    writeFileSync(join(app, 'src', 'models', 'user.rs'), USER_MODEL);
    writeFileSync(join(app, 'src', 'models', 'project.rs'), PROJECT_EXTENSION);
    writeFileSync(scaffold, PROJECT_FIELDS);
    writeFileSync(join(app, 'src', 'http', 'handlers', 'me.rs'), ME_HANDLER);
    const handlersMod = join(app, 'src', 'http', 'handlers', 'mod.rs');
    writeFileSync(handlersMod, `pub mod me;\n${readFileSync(handlersMod, 'utf8')}`);
    const api = join(app, 'src', 'routes', 'api.rs');
    const routes = readFileSync(api, 'utf8');
    const fallback = '    route.fallback(';
    steps.push({ name: 'api.rs has the fallback the user route goes before', ok: routes.includes(fallback), detail: routes.includes(fallback) ? '' : routes });
    writeFileSync(api, routes.replace(fallback, `    route.get("/me", crate::http::handlers::me::show);\n${fallback}`));
    const usersMigration = join(app, 'database', 'migrations', '0001_01_01_000000_create_users_table.rs');
    const users = readFileSync(usersMigration, 'utf8');
    const verified = '            table.timestamp("email_verified_at").nullable();\n';
    steps.push({ name: 'the users migration has the column last_seen_at goes after', ok: users.includes(verified), detail: users.includes(verified) ? '' : users });
    writeFileSync(usersMigration, users.replace(verified, `${verified}            table.timestamp("last_seen_at").nullable();\n`));
    const pivots = readdirSync(join(app, 'database', 'migrations')).filter((f) => f.endsWith('_create_project_tag_table.rs'));
    steps.push({ name: 'udo gen wrote the project_tag pivot migration once', ok: pivots.length === 1, detail: pivots.join(', ') });
    record('cargo fmt (the developer\'s files)', run('cargo', ['fmt'], app, env));

    rmSync(binary(app), { force: true });
    record('cargo build', run('cargo', ['build'], app, env));
    record('cargo clippy --all-targets -- -D warnings', run('cargo', ['clippy', '--all-targets', '--', '-D', 'warnings'], app, env));
    if (!existsSync(binary(app))) return { steps };

    const docs: UdoDocument[] = CORPUS.map((file) => {
      const parsed = parseUdoFile(join(repoRoot, file));
      if (!parsed.ok) throw new Error(`${file}: ${parsed.errors.join('; ')}`);
      return parsed.document;
    });
    const frontendDir = join(app, 'resources', 'js');
    const year = new Date().getUTCFullYear();
    let port = 18500 + (process.pid % 100) * 3;
    for (const driver of drivers) {
      createDatabase(driver, database);
      record(`migrate on ${driver}`, run(binary(app), ['migrate'], app, appEnv(driver, database)));
      if (!steps[steps.length - 1]!.ok) continue;
      const server = await serve(app, driver, database, port);
      servers.push(server);
      runSql(driver, database, seed(driver, year), sqlEnv(driver));
      const { bodies, steps: captured } = await capture(port, year);
      for (const s of captured) steps.push({ ...s, name: `${s.name} on ${driver}` });

      const report = checkBodies(bodies, frontendDir, docs);
      steps.push({
        name: `${bodies.length} bodies match the generated model types (Zod and TypeScript) on ${driver}`,
        ok: report.problems.length === 0 && bodies.length === 8,
        detail: report.problems.join('\n'),
      });
      steps.push({ name: `every negative control ran on ${driver}`, ok: report.skipped.length === 0, detail: report.skipped.join('\n') });

      // A wrong body must fail: a tag without its pivot, a pivot day as an instant and a pivot
      // boolean as MariaDB's 1, a resource field on a related user, a date append as an instant and
      // a decimal append as a number.
      const show = structuredClone(bodies[0]!);
      const json = show.json as { tags: { pivot?: Record<string, unknown> }[]; owner: Record<string, unknown>; renews_on: unknown; estimate: unknown };
      delete json.tags[0]!.pivot;
      json.tags[1]!.pivot!.added_on = '2026-03-01T13:00:00.000000Z';
      json.tags[1]!.pivot!.pinned = 1;
      json.owner.is_admin = true;
      json.renews_on = '2027-02-28T13:00:00.000000Z';
      json.estimate = 1500.63;
      const wrong = checkBodies([{ ...show, label: `${show.label} [corrupted]` }], frontendDir, docs);
      const caught = (what: string) => wrong.problems.some((p) => p.includes('corrupted') && p.includes(what));
      const all = ['tags.0.pivot', 'tags.1.pivot.added_on', 'tags.1.pivot.pinned', 'is_admin', 'renews_on', 'estimate'].every(caught);
      steps.push({
        name: `a body with a tag missing its pivot, mistyped pivot values, a resource field on a related user and mistyped appends fails on ${driver}`,
        ok: all,
        detail: all ? '' : wrong.problems.join('\n') || 'no problems reported',
      });
      server.kill();
      port += 1;
    }
    return { steps };
  } finally {
    for (const s of servers) s.kill();
    for (const driver of drivers) dropDatabase(driver, database);
    if (!options.keep) rmSync(work, { recursive: true, force: true });
  }
}

/** Run by hand: `tsx tests/backends/rust/model-types-live.ts [--keep]`. */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runModelTypesLive({ keep: process.argv.includes('--keep') });
  for (const s of report.steps) {
    console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.name}${s.detail ? `\n     ${s.detail.replace(/\n/g, '\n     ')}` : ''}`);
  }
  process.exit(report.steps.every((s) => s.ok) ? 0 : 1);
}
