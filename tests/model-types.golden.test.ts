import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUdoFile } from '../src/parse.js';
import { planAndGenerate } from '../src/generate/index.js';
import type { ProjectConfig } from '../src/config.js';
import type { UdoDocument } from '../src/types.js';
import { formatDiagnostic, strictOptions, typecheckFiles } from './support/typecheck.js';

/**
 * Model types are the same whichever backend serves them (docs/specs/model-types.md
 * D10). The corpus in tests/fixtures/model-types is generated into one fresh
 * project per backend, in two different resource orders each, and every
 * file under the frontend root must come out byte-identical, and equal to the
 * checked-in golden (`-u` to update, as the other goldens). The tree is then
 * compiled under strict mode with fixtures that prove what the types accept
 * and, with `@ts-expect-error`, what they reject.
 */

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = join(here, 'fixtures', 'model-types');
const FRONTEND_ROOT = 'frontend';
const FIXED_NOW = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5));

function corpus(): UdoDocument[] {
  return readdirSync(corpusDir)
    .filter((name) => name.endsWith('.udo.json'))
    .sort()
    .map((name) => {
      const parsed = parseUdoFile(join(corpusDir, name));
      if (!parsed.ok) throw new Error(`${name}: ${parsed.errors.join('; ')}`);
      return parsed.document;
    });
}

/** The least each backend needs of a project to generate into it. */
function skeleton(backend: string): string {
  const root = mkdtempSync(join(tmpdir(), `udo-mt-${backend}-`));
  const write = (rel: string, contents: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), contents);
  };
  if (backend === 'laravel-go') {
    write('go.mod', 'module app\n\ngo 1.27\n');
    write(
      'routes/api.go',
      'package routes\n\nimport (\n\t"go.laravel.com/config"\n\t"go.laravel.com/routing"\n)\n\nfunc API(route *routing.Router, cfg *config.Config) {\n}\n',
    );
    write('database/migrations/migrations.go', 'package migrations\n\nimport "go.laravel.com/db"\n\nvar All = []db.Migration{\n}\n');
    write('models/user.go', 'package models\n\ntype User struct {\n\tID int64 `json:"id"`\n}\n');
  }
  if (backend === 'laravel-rust') {
    write('Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n');
    write('src/lib.rs', 'pub mod models;\npub mod routes;\n');
    write('src/routes/mod.rs', 'pub mod api;\n');
    write('src/routes/api.rs', 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n    route.fallback(async || laravel::abort(404));\n}\n');
    write('src/models/mod.rs', 'mod user;\n\npub use user::{User, UserFactory};\n');
    write('src/http/handlers/mod.rs', 'pub mod welcome;\n');
  }
  return root;
}

function walk(dir: string, root = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path, root));
    else out.push(relative(root, path));
  }
  return out;
}

function frontendTree(root: string): Map<string, string> {
  const dir = join(root, FRONTEND_ROOT);
  return new Map(walk(dir).map((rel) => [rel, readFileSync(join(dir, rel), 'utf8')]));
}

function dump(tree: Map<string, string>): string {
  return [...tree].map(([rel, contents]) => `===== ${rel} =====\n${contents}`).join('\n');
}

async function generate(backend: string, docs: UdoDocument[], config: ProjectConfig = {}): Promise<string> {
  const root = skeleton(backend);
  for (const doc of docs) {
    await planAndGenerate(doc, { out: root, backend, frontendRoot: FRONTEND_ROOT, now: FIXED_NOW, config, reactPage: false });
  }
  return root;
}

const BACKENDS = ['laravel', 'laravel-go', 'laravel-rust'];

describe('model types: frontend output is the same on every backend', () => {
  it('generates byte-identical frontend trees under laravel, laravel-go and laravel-rust, in any order', async () => {
    const docs = corpus();
    const orders = [docs, [...docs].reverse()];
    const trees: { label: string; tree: Map<string, string> }[] = [];
    for (const backend of BACKENDS) {
      for (const [i, order] of orders.entries()) {
        trees.push({ label: `${backend} order ${i + 1}`, tree: frontendTree(await generate(backend, order)) });
      }
    }
    const reference = dump(trees[0]!.tree);
    for (const { label, tree } of trees.slice(1)) {
      expect(dump(tree), label).toBe(reference);
    }
    // Every module, both type-only and full, and the shared files.
    expect([...trees[0]!.tree.keys()].filter((f) => !f.includes('.urpc.')).sort()).toEqual([
      'lib/urpc/client.ts',
      'udo/Company.ts',
      'udo/Note.ts',
      'udo/Project.ts',
      'udo/Tag.ts',
      'udo/User.ts',
      'udo/index.ts',
      'udo/model-types.ts',
      'udo/urpc.ts',
      'udo/wire-types.ts',
    ]);
    await expect(reference).toMatchFileSnapshot(join(here, '__golden__', 'model-types.golden.txt'));
  }, 120_000);

  it('writes nothing backend-side for a type-only description', async () => {
    const user = corpus().find((d) => d.resource === 'User')!;
    for (const backend of BACKENDS) {
      const root = skeleton(backend);
      const before = new Set(walk(root));
      const plan = await planAndGenerate(user, { out: root, backend, frontendRoot: FRONTEND_ROOT, now: FIXED_NOW, config: {} });
      expect(plan.map((a) => a.artifact)).toEqual(['ts-module', 'wire-types', 'manifest', 'urpc-manifest', 'model-types']);
      const added = walk(root).filter((f) => !before.has(f));
      expect(added.every((f) => f.startsWith(`${FRONTEND_ROOT}/udo/`)), added.join(', ')).toBe(true);
    }
  });
});

/** Compile the generated tree plus `fixture` (a file beside udo/) under strict mode. */
function compile(root: string, fixture: string): string[] {
  const dir = join(root, FRONTEND_ROOT);
  const path = join(dir, 'fixture.ts');
  writeFileSync(path, fixture);
  const roots = [path, ...walk(dir).filter((f) => f.endsWith('.ts')).map((f) => join(dir, f))];
  // The URPC clients import their runtime through the app's `@/` alias.
  const options = { ...strictOptions, paths: { ...strictOptions.paths, '@/*': [join(dir, '*')] } };
  return typecheckFiles([...new Set(roots)], new Map(), options).map(formatDiagnostic);
}

const IMPORTS = `import type { Loaded, Project, ProjectRelated, UserRelated, User, Company, CompanyRelations, Note, Tag } from './udo/model-types';
import { readSchema, relatedSchema } from './udo/Project';
`;

const STRICT_FIXTURE = `${IMPORTS}
const user = {
  id: 1, name: 'Ada', email: null, email_verified_at: '2026-01-02T03:04:05.000000Z', last_seen_at: null,
  created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z', avatar_url: null,
} satisfies UserRelated;

export const p = {
  id: 1, reference: 'prj-2026-0001', company_id: 2, owner_id: 1, reviewed_by: null, name: 'Bridge',
  status: 'live', starts_on: '2026-03-01', due_at: null, budget: '1200.50', settings: { a: {} },
  display_name: 'Bridge', renews_on: '2027-03-01', estimate: '1500.63', can_edit: true, next_review_on: null,
  watchers: [{ id: 1, name: 'Ada', since_on: '2026-02-01' }],
  created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
  owner: user, reviewer: null,
  tags: [{
    id: 3, name: 'red', colour: 'red', created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
    pivot: {
      project_id: 1, tag_id: 3, role: 'lead', added_on: '2026-03-01', pinned: true,
      created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
    },
  }],
} satisfies Project;

// The pivot carries its declared columns, typed as fields are.
export const tagRole = (project: Loaded<Project, 'tags'>): 'lead' | 'member' => project.tags[0]!.pivot.role;
export const tagAddedOn = (project: Loaded<Project, 'tags'>): Project['starts_on'] => project.tags[0]!.pivot.added_on;
// @ts-expect-error - a pivot day is never an instant
export const wrongPivotDay = { ...p, tags: [{ ...p.tags[0]!, pivot: { ...p.tags[0]!.pivot, added_on: '2026-03-01T00:00:00.000000Z' } }] } satisfies Project;
// @ts-expect-error - not one of the pivot enum's values
export const wrongPivotRole = { ...p, tags: [{ ...p.tags[0]!, pivot: { ...p.tags[0]!.pivot, role: 'owner' } }] } satisfies Project;
// @ts-expect-error - a pivot boolean is never 0 or 1
export const wrongPivotFlag = { ...p, tags: [{ ...p.tags[0]!, pivot: { ...p.tags[0]!.pivot, pinned: 1 } }] } satisfies Project;
// @ts-expect-error - a declared pivot column is required
export const missingPivotColumn = { ...p, tags: [{ ...p.tags[0]!, pivot: { project_id: 1, tag_id: 3 } }] } satisfies Project;

export const u = {
  id: 1, name: 'Ada', email: null, email_verified_at: null, avatar_url: null, is_admin: false, roles: ['admin'],
  plan: 'team', created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
} satisfies User;

// A Loaded relation is present, not optional.
export function tagNames(project: Loaded<Project, 'tags'>): string[] {
  return project.tags.map((t) => t.name);
}
// @ts-expect-error - tags is optional on a plain Project
export const unloaded = (project: Project): number => project.tags.length;

// The related form carries what the resource leaves out, and no resource fields.
export const internal = (row: ProjectRelated): string | null => row.internal_note;
// @ts-expect-error - a resource field is not part of the related form
export const noResourceField = (row: UserRelated): boolean => row.is_admin;
// @ts-expect-error - inResource: false keeps a column out of the resource form
export const noInternal = (row: Project): string | null => row.internal_note;

// @ts-expect-error - an instant is not a day
export const wrongDay = { ...p, starts_on: '2026-03-01T00:00:00.000000Z' } satisfies Project;
// @ts-expect-error - a date append is a day too, never an instant
export const wrongAppendDay = { ...p, renews_on: '2027-02-28T23:00:00.000000Z' } satisfies Project;
// @ts-expect-error - a decimal append is text, never a number
export const wrongAppendDecimal = { ...p, estimate: 1500.63 } satisfies Project;
// @ts-expect-error - a key the type requires is missing
export const missing = { id: 1, name: 'Ada' } satisfies User;
export const unknownKey = {
  id: 1, name: 'Ada', email: null, email_verified_at: null, avatar_url: null, is_admin: false, roles: [],
  plan: null, created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
  // @ts-expect-error - a key the type does not know
  nickname: 'A',
} satisfies User;
// @ts-expect-error - not one of the enum values
export const wrongEnum = { ...p, status: 'archived' } satisfies Project;

// Relation keys are camelCase, typed as the target's related form; a morphTo lists its parents.
export type Reviewer = Project['reviewer'];
export const reviewerName = (project: Loaded<Project, 'reviewer'>): string => project.reviewer?.name ?? 'Unassigned';
export const parent = (note: Loaded<Note, 'notable'>): number | undefined => note.notable?.id;
export const projects = (company: Company): CompanyRelations['projects'] | undefined => company.projects;
export const tagProjects = (tag: Loaded<Tag, 'projects'>): number => tag.projects[0]!.pivot.tag_id;

// The read schemas parse what the types describe.
export const parsed = readSchema.parse(p);
export const parsedRelated = relatedSchema.safeParse(p).success;
`;

const OPTIONAL_FIXTURE = `${IMPORTS}
// nullable: "optional": a nullable key may be left out, as laravel-typegen wrote it.
export const p: Project = {
  id: 1, reference: 'prj-2026-0001', company_id: 2, owner_id: 1, name: 'Bridge', status: 'live',
  starts_on: '2026-03-01', display_name: 'Bridge', renews_on: '2027-03-01', can_edit: true, next_review_on: null,
  watchers: [], created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z',
};
export const reviewed: number | undefined = p.reviewed_by;
// A resource field keeps its truthful type: the typegen never wrote one, and apps typed them \`T | null\`.
export const nextReview: Project['next_review_on'] = null;
// @ts-expect-error - a nullable resource field is still required
export const missingField: Project = { ...p, next_review_on: undefined };
// The related form keeps the truthful type.
// @ts-expect-error - email is still required (and may be null) on UserRelated
export const related: UserRelated = { id: 1, name: 'Ada', email_verified_at: null, last_seen_at: null, created_at: '2026-01-02T03:04:05.000000Z', updated_at: '2026-01-02T03:04:05.000000Z', avatar_url: null };
`;

const LOOSE_FIXTURE = `${IMPORTS}
// dates: "loose": a plain string is accepted where a day or an instant goes.
const someString: string = String(Date.now());
export const p = {
  id: 1, reference: 'prj-2026-0001', company_id: 2, owner_id: 1, reviewed_by: null, name: 'Bridge',
  status: 'live', starts_on: someString, due_at: someString, budget: null, settings: null,
  display_name: 'Bridge', renews_on: someString, estimate: null, can_edit: true, next_review_on: null, watchers: [],
  created_at: someString, updated_at: someString,
} satisfies Project;
`;

describe('model types: the generated tree compiles under strict mode', () => {
  it('accepts truthful bodies and rejects every wrong one', async () => {
    const root = await generate('laravel', corpus());
    expect(compile(root, STRICT_FIXTURE)).toEqual([]);
    // The same fixture against the loose dates proves nothing; the strict one must reject a plain string.
    const plain = `${IMPORTS}\nconst s: string = String(Date.now());\n// @ts-expect-error - a plain string is not a DayString\nexport const day: Project['starts_on'] = s;\n`;
    expect(compile(root, plain)).toEqual([]);
  }, 60_000);

  it('nullable: "optional" types nullable keys as optional in the combined file only', async () => {
    const config: ProjectConfig = { frontend: { modelTypes: { nullable: 'optional' } } };
    const root = await generate('laravel', corpus(), config);
    expect(compile(root, OPTIONAL_FIXTURE)).toEqual([]);
    const strict = frontendTree(await generate('laravel', corpus()));
    const optional = frontendTree(root);
    // Only the combined file differs.
    expect([...optional].filter(([rel, contents]) => rel !== 'fixture.ts' && strict.get(rel) !== contents).map(([rel]) => rel)).toEqual([
      'udo/model-types.ts',
    ]);
  }, 60_000);

  it('dates: "loose" makes both aliases plain strings in wire-types.ts only', async () => {
    const config: ProjectConfig = { frontend: { dates: 'loose' } };
    const root = await generate('laravel', corpus(), config);
    expect(compile(root, LOOSE_FIXTURE)).toEqual([]);
    const strict = frontendTree(await generate('laravel', corpus()));
    const loose = frontendTree(root);
    expect([...loose].filter(([rel, contents]) => rel !== 'fixture.ts' && strict.get(rel) !== contents).map(([rel]) => rel)).toEqual([
      'udo/wire-types.ts',
    ]);
  }, 60_000);

  it('puts the combined file where frontend.modelTypes.path says, importing relative to it', async () => {
    const root = await generate('laravel', corpus(), { frontend: { modelTypes: { path: 'types/model.ts' } } });
    const tree = frontendTree(root);
    expect(tree.has('udo/model-types.ts')).toBe(false);
    const combined = tree.get('types/model.ts')!;
    expect(combined).toContain("export type { DayString, InstantString, Loaded } from '../udo/wire-types';");
    expect(combined).toContain(
      "export type { Model as Project, Related as ProjectRelated, Relations as ProjectRelations } from '../udo/Project';",
    );
    const fixture = `import type { Project } from './types/model';\nexport const name = (p: Project): string => p.name;\n`;
    expect(compile(root, fixture)).toEqual([]);
    const off = frontendTree(await generate('laravel', corpus(), { frontend: { modelTypes: false } }));
    expect([...off.keys()].some((f) => f.includes('model-types') || f.startsWith('types/'))).toBe(false);
  }, 60_000);
});
