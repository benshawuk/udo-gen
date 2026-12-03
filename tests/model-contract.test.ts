import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../src/parse.js';
import { planAndGenerate } from '../src/generate/index.js';
import type { UdoDocument } from '../src/types.js';
import { checkBodies, contractZod, type ContractBody } from './support/model-contract.js';

/**
 * The shared contract check (tests/support/model-contract.ts) the per-backend
 * live suites run over real bodies, proved here against a JSON fixture: the
 * truthful bodies pass both Zod and TypeScript, the built-in negative
 * controls fail, and a deliberately broken copy of the fixture is caught.
 */

const corpusDir = join(import.meta.dirname, 'fixtures', 'model-types');

function corpus(): UdoDocument[] {
  return readdirSync(corpusDir)
    .filter((name) => name.endsWith('.udo.json'))
    .sort()
    .map((name) => {
      const parsed = parseUdoFile(join(corpusDir, name));
      if (!parsed.ok) throw new Error(parsed.errors.join('; '));
      return parsed.document;
    });
}

const bodies = (): ContractBody[] => JSON.parse(readFileSync(join(corpusDir, 'bodies.json'), 'utf8'));

async function frontend(docs: UdoDocument[]): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'udo-contract-'));
  for (const doc of docs) {
    await planAndGenerate(doc, { out: root, frontendRoot: 'frontend', config: {}, reactPage: false });
  }
  return join(root, 'frontend');
}

describe('model contract check', () => {
  it('passes the truthful bodies, with every negative control failing both checks', async () => {
    const docs = corpus();
    const report = checkBodies(bodies(), await frontend(docs), docs);
    expect(report.problems).toEqual([]);
    expect(report.skipped).toEqual([]);
  }, 60_000);

  it('catches a deliberately broken copy, in Zod and in TypeScript', async () => {
    const docs = corpus();
    const broken = bodies();
    const project = broken[0]!.json as Record<string, any>;
    project.starts_on = '2026-03-01T00:00:00.000000Z';
    project.owner.is_admin = true; // a resource field on a related User
    delete project.tags; // the endpoint loads tags
    const company = broken[2]!.json as Record<string, any>;
    delete company.projects[0].deleted_at;
    const report = checkBodies(broken, await frontend(docs), docs);
    const text = report.problems.join('\n');
    expect(text).toContain('GET /api/projects/prj-2026-0001: Zod: starts_on');
    expect(text).toContain('GET /api/projects/prj-2026-0001: Zod: owner: Unrecognized key(s) in object');
    expect(text).toContain('GET /api/projects/prj-2026-0001: the endpoint loads tags, but the body has no tags key');
    expect(text).toContain('GET /api/companies/acme: Zod: projects.0.deleted_at');
    expect(report.problems.filter((p) => p.startsWith('TypeScript: ')).length).toBeGreaterThanOrEqual(3);
  }, 60_000);

  it('builds the strict schemas from the generator key lists', () => {
    const docs = corpus();
    const project = docs.find((d) => d.resource === 'Project')!;
    const user = docs.find((d) => d.resource === 'User')!;
    const related = contractZod(user, 'related', docs);
    expect(Object.keys((related as any).shape)).toEqual([
      'id', 'name', 'email', 'email_verified_at', 'last_seen_at', 'created_at', 'updated_at', 'avatar_url',
    ]);
    const model = contractZod(project, 'model', docs);
    const keys = Object.keys((model as any).shape);
    expect(keys.slice(-5)).toEqual(['company', 'owner', 'reviewer', 'tags', 'notes']);
    expect(keys).not.toContain('internal_note');
    expect(keys).not.toContain('access_token');
  });
});
