import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUdoFile } from '../../src/parse.js';
import { planAndGenerate, planMigration } from '../../src/generate/index.js';
import { diffUdo } from '../../src/generate/migration-alter.js';
import { getBackend } from '../../src/generate/adapter.js';
import '../../src/generate/adapters/index.js';
import { rustMiddleware } from '../../src/generate/adapters/laravel-rust.js';
import { describe as describeResource } from '../../src/generate/rust/describe.js';
import { renderFactory } from '../../src/generate/rust/factory.js';
import { alterSteps, columnPlan, renderCreateMigration } from '../../src/generate/rust/migrations.js';
import {
  ensureModDeclaration,
  ensureRoutesCall,
  generatedManifest,
  parseRouteEntries,
  renderRoutesFile,
  upsertModuleBlock,
} from '../../src/generate/rust/patch.js';
import {
  missingFieldHooks,
  renderFields,
  renderHandlers,
  renderHandlersExtension,
  renderInput,
  renderModel,
  renderModelExtension,
  renderResource,
  renderRuntime,
  routeLines,
} from '../../src/generate/rust/render.js';
import { attribute, call, chain, constraintName, useBlock } from '../../src/generate/rust/syntax.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * The laravel-rust backend (src/generate/adapters/laravel-rust.ts and src/generate/rust/). These
 * run without Rust or a database; the live check that builds the output and replays the wire
 * exchanges on PostgreSQL and MariaDB is tests/backends/rust/live.test.ts (UDO_LIVE_RUST=1).
 */

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const corpusDir = join(repo, 'tests/fixtures/corpus');
const wireConfig: ProjectConfig = { tenant: { key: 'organisation_id' } };

function load(path: string): UdoDocument {
  const parsed = parseUdoFile(path);
  if (!parsed.ok) throw new Error(`${path}: ${parsed.errors.join('; ')}`);
  return parsed.document;
}

const project = () => load(join(repo, 'tests/fixtures/wire/Project.udo.json'));
const corpus = readdirSync(corpusDir)
  .filter((f) => f.endsWith('.udo.json'))
  .map((f) => [f, load(join(corpusDir, f))] as const);

/** Every line of generated Rust: no tabs, no line over rustfmt's 120, no en or em dashes. */
function expectTidy(source: string): void {
  for (const line of source.split('\n')) {
    expect(line.length, line).toBeLessThanOrEqual(120);
    expect(line).not.toMatch(/\t/);
  }
  expect(source).not.toMatch(/[\u2013\u2014]/);
  expect(source.endsWith('\n')).toBe(true);
}

function freshProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-rust-'));
  mkdirSync(join(root, 'src/routes'), { recursive: true });
  mkdirSync(join(root, 'src/models'), { recursive: true });
  mkdirSync(join(root, 'src/http/handlers'), { recursive: true });
  writeFileSync(join(root, 'src/lib.rs'), 'mod app;\npub mod config;\npub mod models;\npub mod routes;\npub mod testing;\n\npub use app::{configure, create};\n');
  writeFileSync(join(root, 'src/routes/mod.rs'), 'pub mod api;\npub mod channels;\npub mod web;\n');
  writeFileSync(
    join(root, 'src/routes/api.rs'),
    'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n    route.fallback(async || laravel::abort(404));\n}\n',
  );
  writeFileSync(join(root, 'src/models/mod.rs'), 'mod user;\n\npub use user::{User, UserFactory};\n');
  writeFileSync(join(root, 'src/http/handlers/mod.rs'), 'pub mod welcome;\n');
  mkdirSync(join(root, 'udo'));
  writeFileSync(join(root, 'udo/config.json'), JSON.stringify(wireConfig));
  return root;
}

const gen = (doc: UdoDocument, root: string, now = new Date(Date.UTC(2026, 4, 2, 10, 0, 0))) =>
  planAndGenerate(doc, { out: root, backend: 'laravel-rust', now: () => now, reactPage: false });

describe('laravel-rust backend: registration', () => {
  it('prefixes every artifact with rust-', () => {
    const backend = getBackend('laravel-rust')!;
    const names = [...backend.artifacts, ...(backend.finalize ?? [])].map((a) => a.name);
    expect(names.length).toBeGreaterThan(8);
    for (const name of names) expect(name).toMatch(/^rust-/);
    expect(backend.migrate).toBeTypeOf('function');
  });
});

describe('laravel-rust backend: the wire fixture', () => {
  const doc = project();

  it('models every column with its Rust type, defaults, hidden field, enum and relations', () => {
    const model = renderModel(doc, wireConfig);
    expectTidy(model);
    expect(model).toContain('#[model(table = "projects")]');
    expect(model).toContain('pub client_id: Option<u64>,');
    expect(model).toContain('pub budget: Decimal,');
    expect(model).toContain('#[default]\n    pub seats: u32,');
    expect(model).toContain('pub starts_on: Date,');
    expect(model).toContain('pub kickoff_at: Option<Timestamp>,');
    expect(model).toContain('pub daily_standup: Option<Time>,');
    expect(model).toContain('pub settings: Option<Value>,');
    expect(model).toContain('pub code: Uuid,');
    expect(model).toContain('#[serde(skip)]\n    pub secret_token: Option<String>,');
    expect(model).toContain('pub enum ProjectStatus {\n    #[serde(rename = "draft")]\n    Draft,');
    expect(model).toContain('#[default]\n    pub status: ProjectStatus,');
    expect(model).toContain('pub deleted_at: Option<Timestamp>,');
    expect(model).toContain('#[belongs_to]\n    pub client: BelongsTo<Option<Client>>,');
    expect(model).toContain('#[belongs_to]\n    pub owner: BelongsTo<User>,');
    expect(model).toContain('query.filter(Self::organisation_id.eq(tenant))');
    // The model serialises through its related form, which encodes each column itself.
    expect(model).toContain('#[serde(into = "crate::udo::runtime::RelatedForm")]');
    expect(model).toContain('data.insert("budget".into(), wire::decimal(&record.budget, 2));');
    expect(model).not.toContain('serialize_with');
  });

  it('keeps the tenant key and ownedBy column out of both inputs, and orders rules as Laravel does', () => {
    const { contents, warnings } = renderInput(doc, wireConfig);
    expectTidy(contents);
    expect(warnings).toEqual([]);
    expect(contents).not.toMatch(/pub organisation_id|pub owner_id/);
    expect(contents).toContain('#[validate(anyone)]');
    expect(contents).toContain('#[laravel::input(fills = Project)]');
    // create: required, then type-implied rules, then unique; update: unique ignores the row.
    expect(contents).toMatch(/required,\n\s+max_length\(120\),\n\s+unique\(Project::name\),/);
    expect(contents).toContain('unique(Project::name, ignore = route("project"))');
    expect(contents).toContain('pub name: Sometimes<String>,');
    expect(contents).toContain('required.message("The :attribute field must be a string.")');
    expect(contents).toContain('pub client_id: Sometimes<Option<u64>>,');
    expect(contents).toContain('ClientIdInTenant');
    expect(contents).not.toContain('exists("clients", "id")');
    expect(contents).toContain('invalid = "The :attribute field must be a valid UUID."');
    expect(contents).toContain('StrictBoolean');
    expect(contents).toContain('TimeOfDay');
    expect(contents).toContain('JsonArray { nullable: true }');
    expect(contents).toContain('min_value(0)');
    expect(contents).toContain('"secret_token" => 12,');
  });

  it('uses a plain exists rule when parent validation is off', () => {
    const { contents } = renderInput(doc, { tenant: { key: 'organisation_id', parentValidation: false } });
    expect(contents).toContain('exists("clients", "id")');
    expect(contents).not.toContain('InTenant');
  });

  it('encodes the resource in WIRE key order with the wire encoders', () => {
    const resource = renderResource(doc, wireConfig);
    expectTidy(resource);
    const keys = [...resource.matchAll(/^\s+data\.insert\(\s*"([a-z_A-Z]+)"/gm)].map((m) => m[1]);
    expect(keys).toEqual([
      'id', 'organisation_id', 'owner_id', 'client_id', 'name', 'code', 'budget', 'hours', 'seats', 'active',
      'starts_on', 'kickoff_at', 'daily_standup', 'settings', 'status', 'display_name', 'created_at', 'updated_at',
      'organisation', 'owner', 'client',
    ]);
    expect(resource).not.toContain('secret_token');
    expect(resource).not.toContain('deleted_at');
    expect(resource).toContain('wire::decimal(&record.budget, 2)');
    expect(resource).toContain('wire::day(&record.starts_on)');
    expect(resource).toContain('wire::optional_instant(&record.kickoff_at)');
    expect(resource).toContain('wire::optional_json(&record.settings)');
    expect(resource).toContain('if let Some(loaded) = record.client.try_loaded() {');
  });

  it('scopes the handlers by tenant, soft deletes and owner, and sorts and pages as the UDO says', () => {
    const handlers = renderHandlers(doc, wireConfig);
    expectTidy(handlers);
    expect(handlers).toContain('const PER_PAGE: u64 = 2;');
    // Soft deletes and the tenant come from the model's TenantScope.
    expect(handlers).toContain('fn visible(tenant: u64) -> Builder<Project> {\n    wire::scoped(Project::query(), Some(tenant))\n}');
    expect(renderModel(doc, wireConfig)).toContain('query.filter(Self::deleted_at.is_null())');
    expect(handlers).toContain('query = query.filter(Project::owner_id.eq(user));');
    expect(handlers).toContain('query = query.order_by(Project::starts_on.desc());');
    expect(handlers).toContain('query = query.with(Project::client.query(wire::related(Some(tenant))));');
    expect(handlers).toContain('query = query.limit(PER_PAGE).offset(wire::page_offset(page, PER_PAGE));');
    expect(handlers).toContain('create = create.organisation_id(tenant);');
    expect(handlers).toContain('create = create.owner_id(user);');
    expect(handlers).toContain('record.update().deleted_at(Some(now)).await?;');
    expect(handlers).toContain('Ok(wire::message("Project deleted."))');
    expect(handlers).toContain('wire::ensure_owned(record.owner_id, user)?;');
    // Update validates after the row lookup and before the ownership check, as Laravel does.
    const update = handlers.slice(handlers.indexOf('pub async fn update'));
    expect(update.indexOf('ok_or_else(wire::not_found)')).toBeLessThan(update.indexOf('wire::validate'));
    expect(update.indexOf('wire::validate')).toBeLessThan(update.indexOf('ensure_owned'));
  });

  it('scaffolds the append accessor in the developer-owned model file', () => {
    const extension = renderModelExtension(doc, wireConfig);
    expect(extension).toContain('pub use super::generated::project::*;');
    expect(extension).toContain('pub fn display_name(&self) -> String {');
  });

  it('writes a create migration in UDO order with timestamps and soft deletes', () => {
    const { contents } = renderCreateMigration(doc);
    expectTidy(contents);
    expect(contents).toContain('.create("projects", |table| {');
    expect(contents).toContain('table.string("name").unique();');
    expect(contents).toContain('table.decimal("budget", 10, 2);');
    expect(contents).toContain('table.integer("seats").unsigned().default(1);');
    expect(contents).toContain('table.boolean("active").default(true);');
    expect(contents).toContain('table.string("status").default("draft");');
    expect(contents).toMatch(/\.nullable\(\)\n\s+\.references\("clients"\)\n\s+\.null_on_delete\(\);/);
    expect(contents).toContain('table.timestamps();\n            table.soft_deletes();');
  });

  it('gives the factory every column a row needs, parents through their own factories', () => {
    const factory = renderFactory(doc, wireConfig);
    expectTidy(factory);
    expect(factory).toContain('#[factory(Project)]');
    expect(factory).toContain('organisation: Organisation::factory(),');
    expect(factory).toContain('owner: User::factory(),');
    expect(factory).toContain('name: fake.unique().slug(),');
    expect(factory).not.toContain('client:');
  });
});

describe('laravel-rust backend: every corpus UDO renders', () => {
  for (const [file, doc] of corpus) {
    it(file, () => {
      expectTidy(renderModel(doc));
      expectTidy(renderInput(doc).contents);
      expectTidy(renderResource(doc));
      expectTidy(renderHandlers(doc));
      expectTidy(renderFactory(doc));
      expectTidy(renderCreateMigration(doc).contents);
    });
  }

  it('leaves the timestamps out of model, resource and migration with timestamps: false', () => {
    const doc: UdoDocument = { udoVersion: 1, resource: 'Note', timestamps: false, fields: { body: { type: 'text' } } };
    expect(renderModel(doc)).not.toContain('created_at');
    expect(renderResource(doc)).not.toContain('created_at');
    expect(renderCreateMigration(doc).contents).not.toContain('timestamps()');
  });

  it('routes only index and show for a readonly resource', () => {
    const ledger = corpus.find(([f]) => f === 'Ledger.udo.json')![1];
    const handlers = renderHandlers(ledger);
    expect(handlers).toContain('pub async fn index');
    expect(handlers).not.toContain('pub async fn store');
    expect(handlers).toContain('writes: "readonly"');
  });

  it('refuses a dotted eagerLoad as unsupported on laravel-rust, not as a missing relation', () => {
    const team: UdoDocument = {
      udoVersion: 1,
      resource: 'Team',
      fields: { name: { type: 'string' } },
      relationships: { members: { type: 'hasMany', model: 'Member' } },
      controller: { mode: 'auto', eagerLoad: ['members.badges'] },
    };
    expect(() => describeResource(team)).toThrow(
      "Team: eagerLoad 'members.badges' is a dotted (nested) eager load, which laravel-rust does not support yet (laravel does); eager-load 'members' and read 'badges' from the related resource's own API.",
    );
  });

  it('notes the morph relations it cannot generate instead of failing', () => {
    const image = corpus.find(([f]) => f === 'Image.udo.json')![1];
    expect(describeResource(image).skippedRelations.map((s) => s.name)).toEqual(['imageable']);
    expect(renderModel(image)).toContain('/// The `imageable` relation is not generated');
  });

  it('turns a validation.backend unique on its own column into a unique rule that ignores the row', () => {
    const company = corpus.find(([f]) => f === 'Company.udo.json')![1];
    const { contents } = renderInput(company);
    expect(contents).toContain('unique(Company::email, ignore = route("company"))');
  });

  it('uses the table for the path and the singular for the parameter (people, person)', () => {
    const person = corpus.find(([f]) => f === 'Person.udo.json')![1];
    const r = describeResource(person);
    expect(r.path).toBe('/people');
    expect(r.param).toBe('person');
  });
});

describe('laravel-rust backend: rustfmt layout helpers', () => {
  it('keeps short attributes on one line and breaks long ones without a trailing comma', () => {
    expect(attribute('    ', 'validate', ['required', 'max_length(5)'])).toEqual(['    #[validate(required, max_length(5))]']);
    const long = attribute('    ', 'validate', ['required', 'max_length(120)', 'unique(Project::name)', 'invalid = "The :attribute field must be a string."']);
    expect(long[0]).toBe('    #[validate(');
    expect(long.at(-2)).toBe('        invalid = "The :attribute field must be a string."');
    expect(long.at(-1)).toBe('    )]');
  });

  it('breaks a call whose arguments pass 72 characters, one argument a line', () => {
    expect(call('    ', 'data.insert', ['"kickoff_at".into()', 'wire::optional_instant(&record.kickoff_at)'], ';')).toHaveLength(1);
    const long = call('    ', 'data.insert', ['"daily_standup_window".into()', 'wire::optional_decimal(&record.daily_standup_window, 2)'], ';');
    expect(long).toEqual([
      '    data.insert(',
      '        "daily_standup_window".into(),',
      '        wire::optional_decimal(&record.daily_standup_window, 2),',
      '    );',
    ]);
  });

  it('breaks a long chain under a root wider than four characters', () => {
    expect(chain('    ', 'table', ['foreign_id("client_id")', 'nullable()', 'references("clients")', 'null_on_delete()'])).toEqual([
      '    table',
      '        .foreign_id("client_id")',
      '        .nullable()',
      '        .references("clients")',
      '        .null_on_delete();',
    ]);
  });

  it('sorts uses as rustfmt does: super and crate groups apart, names upper case first', () => {
    expect(useBlock(['laravel::model::model', 'laravel::model::BelongsTo', 'crate::models::User', 'super::x::y', 'serde_json::Value'])).toEqual([
      'use laravel::model::{BelongsTo, model};',
      'use serde_json::Value;',
      '',
      'use super::x::y;',
      'use crate::models::User;',
    ]);
  });
});

describe('laravel-rust backend: index and constraint names', () => {
  it('keeps names that fit and hashes longer ones to at most 63 characters, deterministically', () => {
    expect(constraintName('projects_name_unique')).toBe('projects_name_unique');
    const long = 'verification_code_requests_organisation_membership_identifier_foreign';
    const short = constraintName(long);
    expect(short.length).toBeLessThanOrEqual(63);
    expect(short.length).toBeLessThanOrEqual(64);
    expect(short).toBe(constraintName(long));
    expect(short).toMatch(/^verification_code_requests_organisation_membership_[a-z_]*[0-9a-f]{8}$/);
    expect(constraintName(`${long}_2`)).not.toBe(short);
  });

  it('names a long unique index and foreign key explicitly in the migration', () => {
    const table = 'verification_code_requests';
    const plan = columnPlan(table, 'organisation_membership_identifier_id', {
      type: 'foreignId',
      references: 'organisation_memberships.id',
      unique: true,
    });
    const text = plan.lines.join('\n');
    for (const m of text.matchAll(/\.name\("([^"]+)"\)/g)) expect(m[1]!.length).toBeLessThanOrEqual(63);
    expect(text).toContain('.unique(');
    expect(text).toContain('.foreign(');
  });

  it('warns about a composite string index too long for utf8mb4 keys and about indexed text', () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Wide',
      fields: {
        a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' }, d: { type: 'string' },
        body: { type: 'text', index: true },
      },
      indexes: [{ columns: ['a', 'b', 'c', 'd'] }],
    };
    const { warnings, contents } = renderCreateMigration(doc);
    expect(warnings.join(' ')).toMatch(/3072 bytes/);
    expect(warnings.join(' ')).toMatch(/prefix length/);
    expect(contents).toContain('// NOTE:');
  });
});

describe('laravel-rust backend: patches are idempotent', () => {
  it('declares a module once, in sorted place', () => {
    const lib = 'mod app;\npub mod config;\npub mod testing;\n\npub use app::create;\n';
    const once = ensureModDeclaration(lib, 'udo');
    expect(once).toBe('mod app;\npub mod config;\npub mod testing;\npub mod udo;\n\npub use app::create;\n');
    expect(ensureModDeclaration(once, 'udo')).toBe(once);
    expect(ensureModDeclaration('pub mod api;\npub mod web;\n', 'udo')).toBe('pub mod api;\npub mod udo;\npub mod web;\n');
  });

  it('merges a module block and renders it the same way twice', () => {
    const first = upsertModuleBlock('mod user;\n', ['pub mod generated;', 'mod project;', 'pub use project::*;']);
    const second = upsertModuleBlock(first, ['pub mod generated;', 'mod client;', 'pub use client::*;']);
    expect(second).toContain('mod client;\npub mod generated;\nmod project;\n\npub use client::*;\npub use project::*;');
    expect(upsertModuleBlock(second, ['mod client;', 'pub use client::*;'])).toBe(second);
  });

  it('calls the generated routes once from api.rs', () => {
    const api = 'pub fn routes(route: &mut Router) {\n    route.fallback(async || laravel::abort(404));\n}\n';
    const once = ensureRoutesCall(api);
    expect(once.changed).toBe(true);
    expect(once.contents).toContain('    crate::routes::udo::routes(route); // udo-gen:routes\n');
    expect(ensureRoutesCall(once.contents).changed).toBe(false);
  });

  it('round-trips the routes file through its sentinels, with the middleware group', () => {
    const entries = [
      { resource: 'Project', module: 'projects', lines: ['route.get("/projects", projects::index);'] },
      { resource: 'Client', module: 'clients', lines: ['route.get("/clients", clients::index);'] },
    ];
    const file = renderRoutesFile(entries, ['laravel::auth::Authenticate']);
    expect(file).toContain('route.middleware(laravel::auth::Authenticate).group(|route| {');
    const parsed = parseRouteEntries(file);
    expect(parsed.map((e) => e.resource)).toEqual(['Client', 'Project']);
    expect(renderRoutesFile(parsed, ['laravel::auth::Authenticate'])).toBe(file);
  });

  it('maps routes.middleware auth entries through rust.guard and warns about the rest; rust.middleware wins', () => {
    expect(
      rustMiddleware({ routes: { middleware: ['auth:sanctum', 'throttle:api'] }, rust: { guard: 'crate::http::guards::ApiTokens' } }),
    ).toEqual({
      list: ['laravel::auth::Authenticate::via::<crate::http::guards::ApiTokens>()'],
      warning: expect.stringContaining("'throttle:api'"),
    });
    expect(rustMiddleware({ routes: { middleware: ['auth'] }, rust: { middleware: ['crate::Guard'] } }).list).toEqual(['crate::Guard']);
  });

  it('lists the generated modules from the directory and this run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-rust-mod-'));
    writeFileSync(join(dir, 'client.rs'), '');
    expect(generatedManifest(dir, ['project'])).toContain('pub mod client;\npub mod project;\n');
  });
});

describe('laravel-rust backend: a project on disk', () => {
  it('writes the module tree, routes and migration, and a second run changes no Rust file', async () => {
    const root = freshProject();
    await gen(project(), root);
    expect(readFileSync(join(root, 'src/lib.rs'), 'utf8')).toContain('pub mod udo;');
    expect(readFileSync(join(root, 'src/routes/mod.rs'), 'utf8')).toContain('pub mod udo;');
    expect(readFileSync(join(root, 'src/routes/api.rs'), 'utf8')).toContain('crate::routes::udo::routes(route);');
    const routes = readFileSync(join(root, 'src/routes/udo.rs'), 'utf8');
    for (const line of [
      'route.get("/projects", projects::index);',
      'route.get("/projects/{project}", projects::show);',
      'route.post("/projects", projects::store);',
      'route.put("/projects/{project}", projects::update);',
      'route.patch("/projects/{project}", projects::update);',
      'route.delete("/projects/{project}", projects::destroy);',
    ]) {
      expect(routes).toContain(line);
    }
    expect(readFileSync(join(root, 'src/models/generated/mod.rs'), 'utf8')).toContain('pub mod project;\npub mod project_factory;');
    expect(readFileSync(join(root, 'src/http/handlers/generated/mod.rs'), 'utf8')).toContain(
      'pub mod projects;\npub mod projects_input;\npub mod projects_resource;',
    );
    const migrations = readdirSync(join(root, 'database/migrations'));
    expect(migrations).toEqual(['2026_05_02_100000_create_projects_table.rs']);
    expect(existsSync(join(root, 'udo/.snapshots/Project.snapshot.json'))).toBe(true);

    const again = await gen(project(), root, new Date(Date.UTC(2026, 4, 2, 11, 0, 0)));
    const rust = again.filter((a) => !a.path.includes('resources/js'));
    expect(rust.filter((a) => a.kind === 'WRITE' || a.kind === 'PATCH')).toEqual([]);
    expect(readdirSync(join(root, 'database/migrations'))).toHaveLength(1);
  });

  it('never overwrites a scaffold-once file', async () => {
    const root = freshProject();
    await gen(project(), root);
    const mine = '//! mine\npub use super::generated::project::*;\n';
    writeFileSync(join(root, 'src/models/project.rs'), mine);
    writeFileSync(join(root, 'src/http/handlers/projects.rs'), '//! mine\n');
    writeFileSync(join(root, 'src/udo/hooks.rs'), '//! mine\n');
    const again = await gen(project(), root);
    expect(readFileSync(join(root, 'src/models/project.rs'), 'utf8')).toBe(mine);
    expect(readFileSync(join(root, 'src/http/handlers/projects.rs'), 'utf8')).toBe('//! mine\n');
    expect(readFileSync(join(root, 'src/udo/hooks.rs'), 'utf8')).toBe('//! mine\n');
    expect(again.filter((a) => a.kind === 'SKIP-EXISTS').map((a) => a.artifact)).toEqual(
      expect.arrayContaining(['rust-model-extension', 'rust-handlers', 'rust-hooks']),
    );
  });

  it('orders create migrations written in one second by generation order', async () => {
    const root = freshProject();
    const now = new Date(Date.UTC(2026, 4, 2, 10, 0, 0));
    await gen(load(join(repo, 'tests/backends/rust/fixtures/Organisation.udo.json')), root, now);
    await gen(load(join(repo, 'tests/backends/rust/fixtures/Client.udo.json')), root, now);
    expect(readdirSync(join(root, 'database/migrations')).sort()).toEqual([
      '2026_05_02_100000_create_organisations_table.rs',
      '2026_05_02_100001_create_clients_table.rs',
    ]);
  });

  it('generates no routes or handlers for controller: "custom"', async () => {
    const root = freshProject();
    const doc = { ...project(), controller: 'custom' as const };
    await gen(doc, root);
    expect(existsSync(join(root, 'src/http/handlers/generated/projects.rs'))).toBe(false);
    expect(readFileSync(join(root, 'src/routes/udo.rs'), 'utf8')).not.toContain('projects::');
    expect(existsSync(join(root, 'src/http/handlers/generated/projects_input.rs'))).toBe(true);
  });
});

describe('laravel-rust backend: udo migrate', () => {
  it('writes one forward migration per table change: renames, additions, drops, then a TODO per changed field', () => {
    const before = project();
    const after = structuredClone(before);
    after.fields.priority = { type: 'integer', nullable: true };
    after.fields.effort_hours = { ...after.fields.hours!, renamedFrom: 'hours' };
    delete after.fields.hours;
    delete after.fields.secret_token;
    after.fields.name = { ...after.fields.name!, max: 200, nullable: true };
    const steps = alterSteps(after, diffUdo(before, after));
    expect(steps.map((s) => s.slug)).toEqual([
      'rename_hours_to_effort_hours_on_projects',
      'add_priority_to_projects',
      'drop_secret_token_from_projects',
      'change_name_on_projects',
    ]);
    expect(steps[0]!.contents).toContain('table.rename_column("hours", "effort_hours");');
    expect(steps[1]!.contents).toContain('.alter("projects", |table| {');
    expect(steps[1]!.contents).toContain('table.integer("priority").nullable();');
    expect(steps[2]!.contents).toContain('table.drop_column("secret_token");');
    // Only the schema-affecting property blocks; `max` is validation only.
    expect(steps[3]!.contents).not.toContain('todo!(');
    expect(steps[3]!.contents).toContain('    let pending = true;\n    if pending {');
    expect(steps[3]!.contents).toContain('        return Err(laravel::abort_with(500, message));\n    }\n    Ok(())\n}');
    expect(steps[3]!.contents).toContain('// nullable: undefined -> true');
    expect(steps[3]!.contents).not.toContain('// max:');
    expect(steps[3]!.warning).toMatch(/Field 'name' changed \(nullable\)/);
    for (const s of steps) {
      expectTidy(s.contents);
      expect(s.contents).not.toMatch(/fn down|rollback/);
      expect((s.contents.match(/tx\.schema\(\)/g) ?? []).length).toBeLessThanOrEqual(1);
    }
  });

  it('plans the files through the hook with increasing timestamps, and writes nothing on a dry run', async () => {
    const root = freshProject();
    await gen(project(), root);
    const before = project();
    const after = structuredClone(before);
    after.fields.priority = { type: 'integer', nullable: true };
    after.fields.effort_hours = { ...after.fields.hours!, renamedFrom: 'hours' };
    delete after.fields.hours;
    const now = () => new Date(Date.UTC(2026, 4, 2, 10, 0, 0));
    const dry = await planMigration(after, before, diffUdo(before, after), { out: root, backend: 'laravel-rust', dryRun: true, now });
    expect(dry.map((a) => a.path.split('/').pop())).toEqual([
      '2026_05_02_100001_rename_hours_to_effort_hours_on_projects.rs',
      '2026_05_02_100002_add_priority_to_projects.rs',
    ]);
    expect(readdirSync(join(root, 'database/migrations'))).toHaveLength(1);
    await planMigration(after, before, diffUdo(before, after), { out: root, backend: 'laravel-rust', now });
    expect(readdirSync(join(root, 'database/migrations'))).toHaveLength(3);
  });
});

describe('laravel-rust backend: the runtime', () => {
  it('ships the wire encoders and the rules Laravel words differently', () => {
    const runtime = renderRuntime();
    for (const name of ['pub fn instant', 'pub fn day', 'pub fn decimal_text', 'pub fn page_envelope', 'pub struct StrictBoolean', 'pub struct TimeOfDay', 'pub struct JsonArray', 'pub trait TenantScope']) {
      expect(runtime).toContain(name);
    }
    expect(runtime).toContain('"&laquo; Previous"');
    expect(runtime).toContain('"Next &raquo;"');
    expect(runtime).not.toMatch(/[\u2013\u2014]/);
  });
});

// ---------------------------------------------------------------------------
// Regression tests for the independent review of the laravel-rust backend.
// ---------------------------------------------------------------------------

const fixture = (name: string) => load(join(repo, 'tests/backends/rust/fixtures', `${name}.udo.json`));

describe('laravel-rust review: casts (hashed, encrypted)', () => {
  const account = fixture('Account');

  it('stores hashed fields as PasswordHash and encrypted ones as Encrypted, never serialised by the model', () => {
    const model = renderModel(account, wireConfig);
    expectTidy(model);
    expect(model).toContain('#[serde(skip)]\n    pub password: PasswordHash,');
    expect(model).toContain('#[serde(skip)]\n    pub pin: Option<PasswordHash>,');
    expect(model).toContain('#[serde(skip)]\n    pub api_token: Option<Encrypted<String>>,');
    expect(model).toContain('#[serde(skip)]\n    pub note: Option<Encrypted<String>>,');
    expect(model).toContain('#[serde(skip)]\n    pub preferences: Option<Encrypted<Value>>,');
    expect(model).toContain('use laravel::hash::PasswordHash;');
    expect(model).toContain('use laravel::crypt::Encrypted;');
  });

  it('takes the plain value in the inputs, and leaves a nullable hashed field to the handlers', () => {
    const { contents } = renderInput(account, wireConfig);
    expectTidy(contents);
    expect(contents).toContain('pub password: String,');
    expect(contents).toContain('#[fill(skip)]\n    #[validate(invalid = "The :attribute field must be a string.")]\n    pub pin: Sometimes<Option<String>>,');
    expect(contents).not.toMatch(/#\[fill\(skip\)\]\n[^\n]*\n\s+pub password/);
    expect(contents).toContain('pub preferences: Sometimes<Option<Value>>,');
    const handlers = renderHandlers(account, wireConfig);
    expectTidy(handlers);
    expect(handlers).toContain('let hash_0 = wire::hash_sometimes(&input.pin).await?;');
    expect(handlers).toContain('    if let Some(hash) = hash_0 {\n        create = create.pin(hash);\n    }');
    expect(handlers).toContain('    let mut changes = record.update().fill(input);\n    if let Some(hash) = hash_0 {\n        changes = changes.pin(hash);\n    }\n    changes.await?;');
  });

  it('never writes a hidden hashed field, and reads a visible encrypted one back decrypted', () => {
    const resource = renderResource(account, wireConfig);
    expectTidy(resource);
    expect(resource).not.toMatch(/"password"|"pin"|"api_token"/);
    expect(resource).toContain('json!(record.note.as_deref())');
    expect(resource).toContain('wire::optional_decrypted_json(&record.preferences)');
  });

  it('stores encrypted values in text columns', () => {
    const { contents } = renderCreateMigration(account);
    expect(contents).toContain('table.text("api_token").nullable();');
    expect(contents).toContain('table.text("preferences").nullable();');
    expect(contents).toContain('table.string("password");');
  });

  it('accepts casts the type already covers and refuses every other one', () => {
    const doc = (field: UdoDocument['fields'][string]): UdoDocument => ({ udoVersion: 1, resource: 'Thing', fields: { value: field } });
    expect(() => renderModel(doc({ type: 'json', cast: 'array' }))).not.toThrow();
    expect(() => renderModel(doc({ type: 'boolean', cast: 'boolean' }))).not.toThrow();
    expect(() => renderModel(doc({ type: 'decimal', scale: 2, cast: 'decimal:2' }))).not.toThrow();
    expect(() => renderModel(doc({ type: 'string', cast: 'array' }))).toThrow(/Thing\.value: cast 'array' has no laravel-rust equivalent/);
    expect(() => renderModel(doc({ type: 'string', cast: 'App\\Casts\\Money' }))).toThrow(/no laravel-rust equivalent/);
    expect(() => renderModel(doc({ type: 'integer', cast: 'hashed' }))).toThrow(/string-family type/);
    expect(() => renderModel(doc({ type: 'json', cast: 'encrypted' }))).toThrow(/encrypted:array/);
    expect(() => renderModel(doc({ type: 'string', cast: 'encrypted', unique: true }))).toThrow(/unique or indexed/);
    expect(() => renderModel(doc({ type: 'string', cast: 'hashed', default: 'x' }))).toThrow(/default/);
  });

  it('fails generation before writing a file when a cast is unsupported', async () => {
    const root = freshProject();
    const doc: UdoDocument = { udoVersion: 1, resource: 'Thing', fields: { value: { type: 'string', cast: 'collection' } } };
    await expect(gen(doc, root)).rejects.toThrow(/cast 'collection'/);
    expect(existsSync(join(root, 'src/udo/runtime.rs'))).toBe(false);
  });
});

describe('laravel-rust review: tenancy, ownership and keys', () => {
  it('fails the tenant-scoped parent rule closed when no tenant is in scope, and skips soft-deleted parents', () => {
    const runtime = renderRuntime();
    expect(runtime).toMatch(/let Some\(tenant\) = current_tenant\(\) else \{[\s\S]*?RuleError::Failed\(laravel::abort_with\(500, message\)\)/);
    expect(runtime).toContain('fn without_trashed(query: Builder<Self>) -> Builder<Self> {');
    expect(runtime).toContain('let found = key <= MAX_KEY && scoped(find(key), Some(tenant)).exists().await?;');
    expect(renderModel(project(), wireConfig)).toContain('    fn without_trashed(query: Builder<Self>) -> Builder<Self> {\n        query.filter(Self::deleted_at.is_null())\n    }');
    expect(renderModel(fixture('Post'))).toContain('impl crate::udo::runtime::TenantScope for Post {}');
  });

  it('handles a nullable ownedBy column and tenant keys of any integer type', () => {
    const handlers = renderHandlers(fixture('Account'), wireConfig);
    expect(handlers).toContain('create = create.organisation_id(wire::column_key::<u32>(tenant)?);');
    expect(handlers).toContain('create = create.user_id(wire::column_key::<i32>(user)?);');
    expect(handlers).toContain('wire::ensure_owned(record.user_id, user)?;');
    expect(renderRuntime()).toContain('impl<T: OwnerKey> OwnerKey for Option<T> {');
  });

  it('refuses a tenant key or ownedBy column that is not an integer', () => {
    const owned: UdoDocument = {
      udoVersion: 1,
      resource: 'Note',
      controller: { mode: 'auto', ownedBy: 'owner' },
      fields: { owner: { type: 'string' } },
    };
    expect(() => describeResource(owned)).toThrow(/ownedBy column 'owner' is a string column; laravel-rust needs an integer column/);
    const tenanted: UdoDocument = { udoVersion: 1, resource: 'Note', fields: { organisation_id: { type: 'uuid' } } };
    expect(() => describeResource(tenanted, wireConfig)).toThrow(/tenant key 'organisation_id' is a uuid column/);
  });

  it('keeps keys and offsets within bigint range (404 and an empty page, not a 500)', () => {
    const runtime = renderRuntime();
    expect(runtime).toContain('.filter(|key| *key <= MAX_KEY)');
    expect(runtime).toContain('page.saturating_sub(1).saturating_mul(per_page).min(MAX_KEY)');
  });
});

describe('laravel-rust review: auth middleware and the user hook', () => {
  it('fails closed without rust.guard: a stand-in that answers 500, and a warning', () => {
    const mapped = rustMiddleware({ routes: { middleware: ['auth'] } });
    expect(mapped.list).toEqual(['crate::udo::runtime::MissingGuard']);
    expect(mapped.warning).toMatch(/rust\.guard is not set/);
    expect(renderRuntime()).toContain('impl Middleware for MissingGuard {');
  });

  it('scaffolds a user hook that treats a route no guard authenticated as a guest', async () => {
    const root = freshProject();
    await gen(project(), root);
    const hooks = readFileSync(join(root, 'src/udo/hooks.rs'), 'utf8');
    expect(hooks).toContain('if !request.authenticated().await? {\n        return Ok(None);\n    }');
    expect(hooks).toContain('impl TenantScope for User {}');
  });

  it('breaks a long middleware group as rustfmt does and reads it back', () => {
    const entries = [{ resource: 'Project', module: 'projects', lines: ['route.get("/projects", projects::index);'] }];
    const middleware = ['laravel::auth::Authenticate::via::<crate::udo::test_guard::HeaderUser>()'];
    const file = renderRoutesFile(entries, middleware);
    expect(file).toContain('    route\n        .middleware(laravel::auth::Authenticate::via::<crate::udo::test_guard::HeaderUser>())\n        .group(|route| {\n            // >>> udo-gen:Project (projects)\n            route.get("/projects", projects::index);');
    expect(file).toContain('        });\n}');
    expect(renderRoutesFile(parseRouteEntries(file), middleware)).toBe(file);
  });
});

describe('laravel-rust review: eager loads', () => {
  it('constrains an optional relation and loads a required belongsTo by hand, both through TenantScope', () => {
    const handlers = renderHandlers(fixture('Document'), wireConfig);
    expectTidy(handlers);
    expect(handlers).not.toContain('query.with(Document::folder');
    expect(handlers).toContain('let parents_0 = wire::scoped(Folder::query(), Some(tenant))');
    expect(handlers).toContain('.filter(Folder::id.is_in(keys_0))');
    expect(handlers).toContain('item.insert("folder".into(), json!(parent_0));');
    expect(handlers).toContain('data.insert("folder".into(), json!(parent_0));');
    expect(renderModel(fixture('Document'), wireConfig)).toContain('pub folder: BelongsTo<Folder>,');
  });
});

describe('laravel-rust review: udo migrate', () => {
  const doc = (fields: UdoDocument['fields']): UdoDocument => ({ udoVersion: 1, resource: 'Document', fields });
  const folderKey = { type: 'foreignId' as const, required: true, references: 'folders.id', onDelete: 'cascade' as const };

  it('drops a foreign key before its column', () => {
    const before = doc({ title: { type: 'string' }, folder_id: folderKey });
    const after = doc({ title: { type: 'string' } });
    const steps = alterSteps(after, diffUdo(before, after), before);
    expect(steps.map((s) => s.slug)).toEqual(['drop_foreign_folder_id_on_documents', 'drop_folder_id_from_documents']);
    expect(steps[0]!.contents).toContain('table.drop_foreign("documents_folder_id_foreign");');
  });

  it('moves a renamed foreign key to the new conventional name, hashing a long one', () => {
    const before = doc({ folder_id: folderKey });
    const long = 'folder_of_the_document_with_a_name_long_enough_to_need_hashing_id';
    const after = doc({ [long]: { ...folderKey, renamedFrom: 'folder_id' } });
    const steps = alterSteps(after, diffUdo(before, after), before);
    expect(steps.map((s) => s.slug)).toEqual([
      'drop_foreign_folder_id_on_documents',
      `rename_folder_id_to_${long}_on_documents`,
      `add_foreign_${long}_on_documents`,
    ]);
    const add = steps[2]!.contents;
    expect(add).toMatch(/\.foreign\("folder_of_the_document[a-z_]*_id"\)/);
    expect(add).toContain('.references("folders", "id")');
    expect(add).toMatch(/\.name\("documents_folder_of_the_document_[a-z_]*[0-9a-f]{8}"\)/);
    expect(add).toContain('.cascade_on_delete();');
    for (const s of steps) expectTidy(s.contents);
  });

  it('writes nothing for a validation-only change', () => {
    const before = project();
    const after = structuredClone(before);
    after.fields.name = { ...after.fields.name!, max: 200, format: 'slug' };
    after.fields.status = { ...after.fields.status!, values: ['draft', 'live'] };
    after.fields.code = { ...after.fields.code!, required: false };
    expect(alterSteps(after, diffUdo(before, after), before)).toEqual([]);
  });
});

describe('laravel-rust review: the skeleton User and module declarations', () => {
  const userUdo: UdoDocument = { udoVersion: 1, resource: 'User', fields: { name: { type: 'string', required: true } } };
  const skeletonUser = 'use laravel::model::model;\n\n#[model]\npub struct User {\n    pub id: u64,\n}\n';

  it('refuses a User UDO over the skeleton auth model, before writing anything', async () => {
    const root = freshProject();
    writeFileSync(join(root, 'src/models/user.rs'), skeletonUser);
    await expect(gen(userUdo, root)).rejects.toThrow(/src\/models\/mod\.rs already declares `mod user;`[\s\S]*"table": "users"/);
    expect(existsSync(join(root, 'src/models/generated/user.rs'))).toBe(false);
    expect(readFileSync(join(root, 'src/models/user.rs'), 'utf8')).toBe(skeletonUser);
  });

  it('adopts the existing declaration once the model file re-exports the generated one', async () => {
    const root = freshProject();
    writeFileSync(join(root, 'src/models/user.rs'), 'pub use super::generated::user::*;\n');
    await gen(userUdo, root);
    const mod = readFileSync(join(root, 'src/models/mod.rs'), 'utf8');
    expect(mod.match(/mod user;/g)).toHaveLength(1);
    expect(mod).not.toContain('pub use user::*;');
    expect(mod).toContain('pub mod generated;');
  });
});

describe('laravel-rust review: factories', () => {
  it('writes float bounds as float literals', () => {
    const factory = renderFactory(fixture('Account'), wireConfig);
    expect(factory).toContain('ratio: fake.float(0.5..2.5),');
    expect(factory).not.toMatch(/\d\.\d+\.0/);
  });

  it('gives a parent with factory: false a plain key instead of calling its factory', async () => {
    const root = freshProject();
    await gen(fixture('Organisation'), root);
    await gen(fixture('Folder'), root);
    await gen(fixture('Document'), root);
    const factory = readFileSync(join(root, 'src/models/generated/document_factory.rs'), 'utf8');
    expect(factory).toContain('folder_id: 1,');
    expect(factory).not.toContain('Folder::factory()');
    expect(factory).toContain('organisation: Organisation::factory(),');
  });
});

describe('laravel-rust review: scaffolds that compile', () => {
  it('starts a custom resource and custom inputs as the generated ones', () => {
    const extension = renderHandlersExtension(fixture('Gadget'));
    expectTidy(extension);
    expect(extension).toContain('pub use super::generated::gadgets::*;');
    expect(extension).toContain('pub fn resource(record: &Gadget) -> Map<String, Value> {');
    expect(extension).toContain('pub struct StoreGadget {');
    expect(extension).toContain('impl runtime::WireInput for UpdateGadget {');
    expect(extension).not.toContain('todo!');
  });

  it('gives every append a compiling default', () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Trip',
      fields: { name: { type: 'string' } },
      appends: {
        starts_on: { type: 'date' },
        leaves_at: { type: 'dateTime' },
        alarm: { type: 'time' },
        ref: { type: 'uuid' },
      },
    };
    const extension = renderModelExtension(doc);
    expect(extension).not.toContain('todo!');
    expect(extension.match(/Default::default\(\)/g)).toHaveLength(4);
  });
});

describe('laravel-rust review: stale generated files', () => {
  it('removes a regenerated file the UDO opts out of, and its manifest entry, never a developer file', async () => {
    const root = freshProject();
    await gen(project(), root);
    expect(existsSync(join(root, 'src/models/generated/project_factory.rs'))).toBe(true);
    const actions = await gen({ ...project(), factory: false, transformer: 'custom' }, root);
    expect(existsSync(join(root, 'src/models/generated/project_factory.rs'))).toBe(false);
    expect(existsSync(join(root, 'src/http/handlers/generated/projects_resource.rs'))).toBe(false);
    expect(readFileSync(join(root, 'src/models/generated/mod.rs'), 'utf8')).not.toContain('project_factory');
    expect(readFileSync(join(root, 'src/http/handlers/generated/mod.rs'), 'utf8')).not.toContain('projects_resource');
    expect(actions.map((a) => a.warning ?? '').join(' ')).toMatch(/Removed src\/models\/generated\/project_factory\.rs/);
    // A file without udo-gen's header is the developer's, and stays.
    writeFileSync(join(root, 'src/models/generated/project_factory.rs'), '//! mine\n');
    await gen({ ...project(), factory: false, transformer: 'custom' }, root);
    expect(readFileSync(join(root, 'src/models/generated/project_factory.rs'), 'utf8')).toBe('//! mine\n');
  });
});

describe('laravel-rust review: MySQL key length', () => {
  it('warns about a single unique or indexed string longer than a utf8mb4 key allows', () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Page',
      fields: { url: { type: 'string', length: 1000, unique: true }, slug: { type: 'string', length: 191, index: true } },
    };
    const { warnings } = renderCreateMigration(doc);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/pages\.url: a unique key on string\(1000\) needs more than 3072 bytes/);
  });
});

describe('laravel-rust review: patch robustness', () => {
  it('refuses a module block whose end marker is missing instead of adding a second block', () => {
    const broken = 'mod user;\n\n// >>> udo-gen:modules\nmod project;\n';
    expect(() => upsertModuleBlock(broken, ['mod client;'], 'src/models/mod.rs')).toThrow(/src\/models\/mod\.rs has the udo-gen start marker/);
  });

  it('keeps an attribute line with the declaration below it', () => {
    const block = '// >>> udo-gen:modules\nmod project;\n#[cfg(feature = "audit")]\nmod audit;\n// <<< udo-gen:modules\n';
    const once = upsertModuleBlock(block, ['mod client;', 'mod zebra;']);
    expect(once).toContain('#[cfg(feature = "audit")]\nmod audit;\nmod client;\nmod project;\nmod zebra;');
    expect(upsertModuleBlock(once, ['mod client;'])).toBe(once);
  });

  it('respects a routes call the developer removed on purpose (udo-gen:no-routes)', () => {
    const api = 'pub fn routes(route: &mut Router) {\n    // udo-gen:no-routes (called from web.rs)\n}\n';
    expect(ensureRoutesCall(api)).toEqual({ contents: api, changed: false });
  });

  it('refuses to run without src/routes/api.rs instead of creating an empty one', async () => {
    const root = freshProject();
    rmSync(join(root, 'src/routes/api.rs'));
    await expect(gen(project(), root)).rejects.toThrow(/src\/routes\/api\.rs not found/);
    expect(existsSync(join(root, 'src/routes/api.rs'))).toBe(false);
  });
});

/**
 * rustfmt from the private toolchain (docs/backends/laravel-rust.md), or on PATH; the test that
 * needs it is skipped without it (as in CI).
 */
function findRustfmt(): { cmd: string; env: NodeJS.ProcessEnv } | null {
  const devHome = process.env.UDO_GEN_DEV_HOME ?? join(homedir(), '.cache', 'udo-gen-dev');
  const env = { ...process.env, RUSTUP_HOME: join(devHome, 'rustup'), CARGO_HOME: join(devHome, 'cargo') };
  for (const [cmd, e] of [[join(devHome, 'cargo', 'bin', 'rustfmt'), env], ['rustfmt', process.env]] as const) {
    if (spawnSync(cmd, ['--version'], { env: e }).status === 0) return { cmd, env: e };
  }
  return null;
}

const rustfmt = findRustfmt();

describe('laravel-rust review: rustfmt-clean output for very long names', () => {
  // Names at the identifier limits: a 63-character resource (its table 72), 64-character columns,
  // a long parent model, every value encoding, casts, tenancy, ownedBy, soft deletes and both
  // kinds of eager load.
  const R = 'ExtraordinarilyLongCustomerSubscriptionEntitlementRecordHistory';
  const doc: UdoDocument = {
    udoVersion: 1,
    resource: R,
    softDeletes: true,
    controller: {
      mode: 'auto',
      ownedBy: 'the_account_manager_responsible_for_this_entitlement_id',
      eagerLoad: ['thePrimaryBillingContactForThisSubscriptionEntitlement', 'theOptionalSecondaryContactForThisSubscriptionEntitlement'],
      defaultSort: '-a_remarkably_verbose_description_of_the_entitlement_terms',
    },
    fields: {
      organisation_id: { type: 'foreignId', required: true, references: 'organisations.id' },
      the_account_manager_responsible_for_this_entitlement_id: { type: 'unsignedInteger', nullable: true },
      the_primary_billing_contact_for_this_subscription_entitlement_id: {
        type: 'foreignId', required: true, references: 'customer_subscription_billing_contacts.id', onDelete: 'cascade',
      },
      the_optional_secondary_contact_for_this_subscription_entitlement_id: {
        type: 'foreignId', nullable: true, references: 'customer_subscription_billing_contacts.id', onDelete: 'set null',
      },
      a_remarkably_verbose_description_of_the_entitlement_terms: { type: 'string', required: true, unique: true, max: 200, format: 'slug' },
      an_optional_decimal_amount_with_a_very_long_descriptive_name: { type: 'decimal', nullable: true, precision: 12, scale: 4 },
      the_current_lifecycle_status_of_this_subscription_entitlement: { type: 'string', values: ['provisionally_reserved', 'active'], default: 'active' },
      a_free_form_json_document_of_entitlement_configuration: { type: 'json', nullable: true },
      the_calendar_day_on_which_the_entitlement_becomes_effective: { type: 'date', required: true },
      the_precise_instant_at_which_the_entitlement_was_last_audited: { type: 'timestamp', nullable: true },
      a_password_for_the_entitlement_portal_with_a_long_name: { type: 'string', nullable: true, hidden: true, cast: 'hashed' },
      an_encrypted_note_about_the_entitlement_with_a_long_name: { type: 'json', nullable: true, cast: 'encrypted:array' },
      a_boolean_flag_with_an_unreasonably_long_descriptive_name: { type: 'boolean', default: false },
      a_time_of_day_with_an_unreasonably_long_descriptive_name: { type: 'time', nullable: true },
      a_float_ratio_with_an_unreasonably_long_descriptive_name_here: { type: 'float', required: true, min: 0.25, max: 99.75 },
    },
    appends: {
      the_human_readable_summary_of_this_subscription_entitlement: { type: 'string' },
      an_appended_calendar_day_with_a_long_name: { type: 'date', nullable: true },
    },
    relationships: {
      theHistoricalEntitlementAdjustmentsForThisRecord: {
        type: 'hasMany', model: 'EntitlementAdjustmentHistoryRecord', foreignKey: 'the_parent_entitlement_record_identifier_column_id',
      },
    },
  };

  it.runIf(rustfmt !== null)('every generated file is exactly as rustfmt would write it', () => {
    const module = describeResource(doc, wireConfig).module;
    const after = structuredClone(doc);
    const fk = 'the_primary_billing_contact_for_this_subscription_entitlement_id';
    after.fields[`renamed_${fk}`] = { ...doc.fields[fk]!, renamedFrom: fk };
    delete after.fields[fk];
    delete after.fields.a_time_of_day_with_an_unreasonably_long_descriptive_name;
    after.fields.the_calendar_day_on_which_the_entitlement_becomes_effective!.nullable = true;
    const files: Record<string, string> = {
      model: renderModel(doc, wireConfig),
      extension: renderModelExtension(doc, wireConfig),
      input: renderInput(doc, wireConfig).contents,
      resource: renderResource(doc, wireConfig),
      handlers: renderHandlers(doc, wireConfig),
      custom: renderHandlersExtension({ ...doc, transformer: 'custom', request: 'custom' }, wireConfig),
      factory: renderFactory(doc, wireConfig),
      migration: renderCreateMigration(doc).contents,
      routes: renderRoutesFile(
        [{ resource: R, module, lines: routeLines(doc, wireConfig, '') }],
        ['laravel::auth::Authenticate::via::<crate::http::guards::ExtraordinarilyLongApiTokens>()', 'crate::http::middleware::Audit'],
      ),
      ...Object.fromEntries(alterSteps(after, diffUdo(doc, after), doc).map((step) => [step.slug, step.contents])),
    };
    expect(Object.keys(files).length).toBeGreaterThan(13);
    for (const [name, source] of Object.entries(files)) {
      const res = spawnSync(rustfmt!.cmd, ['--edition', '2024', '--config', 'max_width=120'], { input: source, env: rustfmt!.env, encoding: 'utf8' });
      expect(res.status, `${name}: ${res.stderr}`).toBe(0);
      expect(res.stdout, name).toBe(source);
    }
  });
});

describe('laravel-rust: model types (resource fields, inResource, related form, belongsTo)', () => {
  const mt = (name: string) => load(join(repo, 'tests/fixtures/model-types', `${name}.udo.json`));
  const keysOf = (source: string, indent: string) =>
    [...source.matchAll(new RegExp(`^${indent}data\\.insert\\(\\s*"([a-z_A-Z]+)"`, 'gm'))].map((m) => m[1]);

  it('names a renamed belongsTo by belongsTo, with its foreign key, and drops one set to false', () => {
    const model = renderModel(mt('Project'));
    expectTidy(model);
    expect(model).toContain('#[belongs_to]\n    pub owner: BelongsTo<User>,');
    expect(model).toContain('#[belongs_to(foreign_key = "reviewed_by")]\n    pub reviewer: BelongsTo<Option<User>>,');
    const dropped = renderModel({
      ...mt('Project'),
      fields: { ...mt('Project').fields, owner_id: { type: 'foreignId', references: 'users.id', belongsTo: false } },
      controller: { mode: 'auto', eagerLoad: ['company'] },
    });
    expect(dropped).not.toContain('pub owner:');
    const resource = renderResource(mt('Project'));
    expect(resource).toContain('if let Some(loaded) = record.reviewer.try_loaded() {');
    expect(renderHandlers(mt('Project'))).toContain('Project::reviewer.query(wire::related(None))');
  });

  it('serialises the model as its related form: hidden left out, inResource: false kept, deleted_at, then appends', () => {
    const model = renderModel(mt('Project'));
    expect(model).toContain('#[serde(into = "crate::udo::runtime::RelatedForm")]');
    expect(model).toContain('impl From<Project> for RelatedForm {');
    expect(keysOf(model.slice(model.indexOf('impl From<Project> for RelatedForm')), '        ')).toEqual([
      'id', 'reference', 'company_id', 'owner_id', 'reviewed_by', 'name', 'status', 'starts_on', 'due_at', 'budget',
      'settings', 'internal_note', 'created_at', 'updated_at', 'deleted_at', 'display_name', 'renews_on', 'estimate',
    ]);
    expect(model).toContain('data.insert("display_name".into(), json!(record.display_name()));');
  });

  it('writes the resource in WIRE order: fields, appends, resource fields, timestamps, relations with pivots', () => {
    const resource = renderResource(mt('Project'));
    expectTidy(resource);
    expect(keysOf(resource.slice(resource.indexOf('pub async fn resource')), '\\s+')).toEqual([
      'id', 'reference', 'company_id', 'owner_id', 'reviewed_by', 'name', 'status', 'starts_on', 'due_at', 'budget',
      'settings', 'display_name', 'renews_on', 'estimate', 'can_edit', 'next_review_on', 'watchers', 'created_at', 'updated_at',
      'company', 'owner', 'reviewer', 'tags',
    ]);
    expect(resource).not.toMatch(/internal_note|access_token|deleted_at/);
    expect(resource).toContain('pub async fn resource(record: &Project, request: &Request) -> laravel::Result<Map<String, Value>> {');
    expect(resource).toContain('let can_edit: bool = fields::field_can_edit(record, request).await?;');
    expect(resource).toContain('let next_review_on: Option<Date> = fields::field_next_review_on(record, request).await?;');
    expect(resource).toContain('let watchers: Vec<ProjectWatchers> = fields::field_watchers(record, request).await?;');
    expect(resource).toContain('use crate::http::handlers::projects_fields as fields;');
    expect(resource).toContain('pub struct ProjectWatchers {\n    pub id: i64,\n    pub name: String,\n    pub since_on: Date,\n}');
    expect(resource).toContain('wire::with_join_pivot(loaded, "project_id", record.id, "tag_id")');
    expect(resource).toContain('    Ok(data)\n}');
  });

  it('leaves an inResource: false append out of the resource and keeps it in the related form', () => {
    const doc: UdoDocument = { ...mt('Tag'), appends: { label: { type: 'string', inResource: false }, slug: { type: 'string' } } };
    expect(keysOf(renderResource(doc), '    ')).toEqual(['id', 'name', 'colour', 'slug', 'created_at', 'updated_at']);
    expect(keysOf(renderModel(doc), '        ')).toEqual(['id', 'name', 'colour', 'created_at', 'updated_at', 'label', 'slug']);
  });

  it('keeps a resource without resource fields synchronous, and awaits one with them in every handler', () => {
    expect(renderResource(mt('Company'))).toContain('pub fn resource(record: &Company) -> Map<String, Value> {');
    expect(renderHandlers(mt('Company'))).toContain('Ok(wire::wrap(resource(&record)))');
    const handlers = renderHandlers(mt('Project'));
    expect(handlers).toContain('let mut item = resource(row, &request).await?;');
    expect(handlers).toContain('let mut data = resource(&record, &request).await?;');
    expect(handlers).toContain('Ok((StatusCode::CREATED, wire::wrap(resource(&record, &request).await?)))');
    expect(handlers).toContain('Ok(wire::wrap(resource(&record, &request).await?))');
    expect(handlers).not.toMatch(/resource\((row|&record)\)/);
  });

  it('scaffolds no hook under transformer: "custom", where the hand-written resource sends the fields', async () => {
    const root = freshProject();
    const actions = await gen({ ...mt('Project'), transformer: 'custom' }, root);
    expect(actions.find((a) => a.artifact === 'rust-fields')?.kind).toBe('SKIP-OPTED-OUT');
    expect(existsSync(join(root, 'src/http/handlers/projects_fields.rs'))).toBe(false);
    expect(readFileSync(join(root, 'src/http/handlers/mod.rs'), 'utf8')).not.toContain('projects_fields');
    const custom = renderHandlersExtension({ ...mt('Project'), transformer: 'custom' });
    expect(custom).not.toContain('field_can_edit');
    expect(custom).not.toMatch(/async fn resource\b/);
  });

  it('scaffolds a hook per resource field that answers not_written, and lists the ones a file lacks', () => {
    const fields = renderFields(mt('Project'));
    expectTidy(fields);
    expect(fields).toContain('pub async fn field_can_edit(_record: &Project, _request: &Request) -> laravel::Result<bool> {');
    expect(fields).toContain('Err(wire::not_written("Project", "watchers"))');
    expect(fields).toContain('use crate::http::handlers::generated::projects_resource::ProjectWatchers;');
    // Date is in a signature; nothing only a struct uses is imported.
    expect(fields).toContain('use laravel::time::civil::Date;');
    expect(missingFieldHooks(mt('Project'), fields)).toEqual([]);
    const without = fields.replace(/pub async fn field_watchers[\s\S]*$/, '');
    expect(missingFieldHooks(mt('Project'), without)).toEqual([
      'pub async fn field_watchers(record: &Project, request: &Request) -> laravel::Result<Vec<ProjectWatchers>>',
    ]);
  });

  it('types resource fields at any depth: nested objects, lists, enums, nullables', () => {
    const doc: UdoDocument = {
      ...mt('Tag'),
      resourceFields: {
        meta: {
          type: 'object',
          fields: {
            seen_at: { type: 'timestamp', nullable: true },
            tags: { type: 'list', of: { type: 'string', values: ['a', 'b'] } },
            owner: { type: 'object', fields: { rank: { type: 'integer', values: [1, 2] } }, nullable: true },
          },
        },
        total: { type: 'decimal' },
        extra: { type: 'json', nullable: true },
      },
    };
    const r = describeResource(doc);
    expect(r.resourceFields.map((f) => f.rust)).toEqual(['TagMeta', 'String', 'Option<Value>']);
    expect(r.resourceFields[0]!.structs.map((s) => [s.name, s.path, s.fields.map((f) => f.rust)])).toEqual([
      ['TagMetaOwner', 'meta.owner', ['i64']],
      ['TagMeta', 'meta', ['Option<Timestamp>', 'Vec<String>', 'Option<TagMetaOwner>']],
    ]);
    const resource = renderResource(doc);
    expectTidy(resource);
    expect(resource).toContain('impl ToWire for TagMetaOwner {');
    expect(resource).toContain('data.insert("seen_at".into(), self.seen_at.to_wire());');
  });

  it('writes the hooks once, registers their module, and warns about a hook the file lacks', async () => {
    const root = freshProject();
    writeFileSync(join(root, 'udo/config.json'), '{}');
    for (const name of ['Company', 'Tag', 'Project']) await gen(mt(name), root);
    const path = join(root, 'src/http/handlers/projects_fields.rs');
    expect(readFileSync(path, 'utf8')).toBe(renderFields(mt('Project')));
    expect(existsSync(join(root, 'src/http/handlers/companies_fields.rs'))).toBe(false);
    const mod = readFileSync(join(root, 'src/http/handlers/mod.rs'), 'utf8');
    expect(mod).toContain('pub mod projects_fields;');
    expect(mod).not.toContain('pub mod companies_fields;');
    writeFileSync(path, '//! mine\n');
    const actions = await gen(mt('Project'), root);
    const fields = actions.find((a) => a.artifact === 'rust-fields')!;
    expect(fields.kind).toBe('SKIP-EXISTS');
    expect(readFileSync(path, 'utf8')).toBe('//! mine\n');
    expect(fields.warning).toContain('pub async fn field_can_edit(record: &Project, request: &Request) -> laravel::Result<bool>');
    // A type-only description writes no Rust at all.
    const before = readFileSync(join(root, 'src/models/mod.rs'), 'utf8');
    const user = await gen(mt('User'), root);
    expect(user.filter((a) => a.path.endsWith('.rs'))).toEqual([]);
    expect(readFileSync(join(root, 'src/models/mod.rs'), 'utf8')).toBe(before);
  });

  it('ships the related form, the pivot writer, the value encoder and not_written in the runtime', () => {
    const runtime = renderRuntime();
    expect(runtime).toContain('pub struct RelatedForm(pub Map<String, Value>);');
    expect(runtime).toContain('pub fn with_pivot<M: Serialize>(rows: &[M], own: &str, parent: u64, other: &str) -> Value {');
    expect(runtime).toContain('pub trait ToWire {');
    expect(runtime).toContain('pub fn not_written(resource: &str, field: &str) -> laravel::Error {');
  });

  it.runIf(rustfmt !== null)('writes every model-types file exactly as rustfmt would', () => {
    const files: Record<string, string> = {};
    for (const name of ['Company', 'Tag', 'Project', 'Note']) {
      const doc = mt(name);
      files[`${name} model`] = renderModel(doc);
      files[`${name} resource`] = renderResource(doc);
      files[`${name} handlers`] = renderHandlers(doc);
      files[`${name} custom`] = renderHandlersExtension({ ...doc, transformer: 'custom' });
    }
    files['Project fields'] = renderFields(mt('Project'));
    for (const [name, source] of Object.entries(files)) {
      const res = spawnSync(rustfmt!.cmd, ['--edition', '2024', '--config', 'max_width=120'], { input: source, env: rustfmt!.env, encoding: 'utf8' });
      expect(res.status, `${name}: ${res.stderr}`).toBe(0);
      expect(res.stdout, name).toBe(source);
    }
  });
});

describe('laravel-rust: an index that reads nothing of the request', () => {
  it('names the request _request, so rustc does not warn and clippy -D warnings passes', () => {
    const tag: UdoDocument = {
      udoVersion: 1,
      resource: 'Tag',
      routeKey: 'slug',
      fields: { name: { type: 'string', required: true }, slug: { type: 'string', required: true, unique: true } },
      controller: { mode: 'auto', defaultSort: 'name', paginate: false },
    };
    expect(renderHandlers(tag)).toContain('pub async fn index(_request: Request) -> laravel::Result<Json<Value>> {');
    // Paginated, the envelope reads the request.
    expect(renderHandlers({ ...tag, controller: { mode: 'auto' } })).toContain('pub async fn index(request: Request) -> laravel::Result<Json<Value>> {');
  });
});
