import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  renderHandlers,
  renderInput,
  renderModel,
  renderModelExtension,
  renderResource,
  renderRuntime,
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

const gen = (doc: UdoDocument, root: string, now = new Date(2026, 4, 2, 10, 0, 0)) =>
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
    expect(model).toContain('query.filter(Project::organisation_id.eq(tenant))');
    expect(model).toContain('serialize_with = "crate::udo::runtime::ser::decimal::<2, _>"');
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
    expect(handlers).toContain('query = query.filter(Project::deleted_at.is_null());');
    expect(handlers).toContain('query = query.filter(Project::organisation_id.eq(tenant));');
    expect(handlers).toContain('query = query.filter(Project::owner_id.eq(user));');
    expect(handlers).toContain('query = query.order_by(Project::starts_on.desc());');
    expect(handlers).toContain('query = query.with(Project::client);');
    expect(handlers).toContain('create = create.organisation_id(tenant);');
    expect(handlers).toContain('create = create.owner_id(user);');
    expect(handlers).toContain('record.update().deleted_at(Some(now)).await?;');
    expect(handlers).toContain('"Project deleted."');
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

  it('maps routes.middleware auth entries and warns about the rest; rust.middleware wins', () => {
    expect(rustMiddleware({ routes: { middleware: ['auth:sanctum', 'throttle:api'] } })).toEqual({
      list: ['laravel::auth::Authenticate'],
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

    const again = await gen(project(), root, new Date(2026, 4, 2, 11, 0, 0));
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
    const now = new Date(2026, 4, 2, 10, 0, 0);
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
    expect(steps[3]!.contents).toContain('todo!(');
    expect(steps[3]!.warning).toMatch(/Field 'name' changed \(nullable, max\)/);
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
    const now = () => new Date(2026, 4, 2, 10, 0, 0);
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
