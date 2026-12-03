import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { buildModelTypes, type ReadKey } from '../../src/generate/model-types.js';
import type { UdoDocument } from '../../src/types.js';
import { formatDiagnostic, strictOptions, typecheckFiles } from './typecheck.js';

/**
 * The model-types contract check every backend's live suite runs over the
 * bodies its generated app really sends (docs/specs/model-types.md section 11).
 *
 * A body passes when it satisfies both the run-time read schema and the
 * compile-time type of its form, and every check proves it can fail: one body
 * of each form is corrupted three ways (an instant in a day field, a required
 * key deleted, an unknown key added) and each copy must fail both checks.
 *
 *   const report = checkBodies(bodies, frontendDir, docs);
 *   expect(report.problems).toEqual([]);
 *
 * `docs` are the parsed UDOs of every model the bodies mention (type-only
 * descriptions included); `frontendDir` is the frontend root `udo gen` wrote
 * them into, holding `udo/` and the combined model-types file.
 */

/** `model`: a resource body (`{R}`, relations optional). `related`: a loaded relation (`{R}Related`). */
export type ContractForm = 'model' | 'related';

export interface ContractBody {
  /** Where it came from, for messages: `GET /api/projects/prj-2026-0001`. */
  label: string;
  /** The resource it is a body of. */
  resource: string;
  form: ContractForm;
  json: unknown;
  /** Relations the endpoint loaded: each must be present in the body, so none passes by being absent. */
  loads?: string[];
}

export interface ContractReport {
  problems: string[];
  /** Negative controls that could not be built, e.g. no day field in any body of a form. */
  skipped: string[];
}

export interface ContractOptions {
  /** The combined model-types file, relative to the frontend root. Default 'udo/model-types.ts'. */
  modelTypesPath?: string;
}

/** Evaluate the read Zod text the generator writes, so the check is exactly what the modules ship. */
function zodOf(text: string): z.ZodTypeAny {
  return new Function('z', `return ${text};`)(z) as z.ZodTypeAny;
}

function objectOf(keys: ReadKey[]): z.ZodObject<z.ZodRawShape> {
  return z.object(Object.fromEntries(keys.map((k) => [k.name, zodOf(k.zod)]))).strict();
}

function docNamed(docs: UdoDocument[], resource: string): UdoDocument {
  const doc = docs.find((d) => d.resource === resource);
  if (!doc) throw new Error(`model contract: no UDO for ${resource}; pass every model the bodies mention`);
  return doc;
}

/**
 * The strict read schema of a document's form, built from the same key list
 * the generator renders. `model` adds each relation as an optional key,
 * composed from the targets' related schemas (and the pivot object of a
 * belongsToMany); `related` has no relation keys (nested relations are not
 * part of the contract, WIRE 11).
 */
export function contractZod(doc: UdoDocument, form: ContractForm, docs: UdoDocument[]): z.ZodTypeAny {
  const types = buildModelTypes(doc);
  if (form === 'related') return objectOf(types.related);
  const related = (target: string) => objectOf(buildModelTypes(docNamed(docs, target)).related);
  const relations: z.ZodRawShape = {};
  for (const rel of types.relations) {
    let schema: z.ZodTypeAny;
    switch (rel.kind) {
      case 'belongsTo':
      case 'hasOne':
        schema = related(rel.targets[0]!).nullable();
        break;
      case 'hasMany':
      case 'morphMany':
        schema = z.array(related(rel.targets[0]!));
        break;
      case 'belongsToMany': {
        const pivot =
          rel.pivot && 'keys' in rel.pivot
            ? z.object({ [rel.pivot.keys[0]]: z.number().int(), [rel.pivot.keys[1]]: z.number().int() }).strict()
            : z.record(z.number().int());
        schema = z.array(related(rel.targets[0]!).extend({ pivot }));
        break;
      }
      case 'morphTo': {
        const options = rel.targets.map(related);
        schema =
          options.length === 0
            ? z.unknown()
            : (options.length === 1 ? options[0]! : z.union(options as unknown as [z.ZodTypeAny, z.ZodTypeAny])).nullable();
        break;
      }
    }
    relations[rel.key] = schema.optional();
  }
  return objectOf(types.shape).extend(relations).strict();
}

function typeName(body: ContractBody): string {
  return body.form === 'related' ? `${body.resource}Related` : body.resource;
}

function zodProblems(body: ContractBody, docs: UdoDocument[]): string[] {
  const result = contractZod(docNamed(docs, body.resource), body.form, docs).safeParse(body.json);
  if (result.success) return [];
  return result.error.issues.map((issue) => `${body.label}: Zod: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

/**
 * Typecheck each group of bodies as its own file beside `udo/`, in one
 * program. Returns the diagnostics per group, in order.
 */
function tsDiagnostics(groups: ContractBody[][], frontendDir: string, modelTypesPath: string): string[][] {
  const files: string[] = [];
  groups.forEach((group, g) => {
    const path = join(frontendDir, g === 0 ? 'contract.check.ts' : `contract.control${g}.check.ts`);
    let spec = relative(dirname(path), join(frontendDir, modelTypesPath)).split('\\').join('/').replace(/\.ts$/, '');
    if (!spec.startsWith('.')) spec = `./${spec}`;
    const names = [...new Set(group.map(typeName))].sort();
    const lines = [
      '// Written by the model-types contract check: each body must satisfy its type.',
      `import type { ${names.join(', ')} } from '${spec}';`,
      '',
      ...group.map((body, n) => `export const b${n} = ${JSON.stringify(body.json, null, 2)} satisfies ${typeName(body)};`),
      '',
    ];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, lines.join('\n'));
    files.push(path);
  });
  const diagnostics = typecheckFiles(files, new Map(), strictOptions);
  return files.map((file) => diagnostics.filter((d) => d.file?.fileName === file).map(formatDiagnostic));
}

/** The three corrupted copies of a body, or fewer when one cannot be built. */
function corruptions(body: ContractBody, docs: UdoDocument[]): { what: string; body: ContractBody }[] {
  const json = body.json as Record<string, unknown>;
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return [];
  const types = buildModelTypes(docNamed(docs, body.resource));
  const keys = body.form === 'related' ? types.related : types.shape;
  const copy = (change: (j: Record<string, unknown>) => void, what: string) => {
    const j = structuredClone(json);
    change(j);
    return { what, body: { ...body, label: `${body.label} [${what}]`, json: j } };
  };
  const out: { what: string; body: ContractBody }[] = [];
  const day = keys.find((k) => k.zod.startsWith('z.string().date()'));
  if (day) out.push(copy((j) => (j[day.name] = '2026-03-01T09:30:00.000000Z'), `an instant in the day field ${day.name}`));
  const required = keys.find((k) => k.name in json);
  if (required) out.push(copy((j) => delete j[required.name], `the required key ${required.name} deleted`));
  out.push(copy((j) => (j.contract_unknown_key = 1), 'an unknown key added'));
  return out;
}

export function checkBodies(
  bodies: ContractBody[],
  frontendDir: string,
  docs: UdoDocument[],
  options: ContractOptions = {},
): ContractReport {
  const modelTypesPath = options.modelTypesPath ?? 'udo/model-types.ts';
  const problems: string[] = [];
  const skipped: string[] = [];

  // 1. Zod, and 4. presence of every loaded relation.
  for (const body of bodies) {
    problems.push(...zodProblems(body, docs));
    const json = body.json as Record<string, unknown> | null;
    for (const key of body.loads ?? []) {
      if (json === null || typeof json !== 'object' || !(key in json)) {
        problems.push(`${body.label}: the endpoint loads ${key}, but the body has no ${key} key`);
      }
    }
  }

  // 3. Negative controls: one body of each form, corrupted three ways.
  const controls: { what: string; body: ContractBody }[] = [];
  for (const form of ['model', 'related'] as const) {
    const ofForm = bodies.filter((b) => b.form === form);
    if (ofForm.length === 0) continue;
    const withDay = ofForm.find((b) => corruptions(b, docs).length === 3) ?? ofForm[0]!;
    const made = corruptions(withDay, docs);
    if (made.length < 3) skipped.push(`${form}: no body has a day field, so the instant-in-a-day control was not run`);
    controls.push(...made);
  }
  for (const control of controls) {
    if (zodProblems(control.body, docs).length === 0) {
      problems.push(`negative control passed Zod, so the check cannot fail: ${control.body.label}`);
    }
  }

  // 2. TypeScript: the real bodies in one file, each control in its own.
  const [real, ...controlDiagnostics] = tsDiagnostics(
    [bodies, ...controls.map((c) => [c.body])],
    frontendDir,
    modelTypesPath,
  );
  problems.push(...real!.map((d) => `TypeScript: ${d}`));
  controls.forEach((control, i) => {
    if (controlDiagnostics[i]!.length === 0) {
      problems.push(`negative control passed TypeScript, so the check cannot fail: ${control.body.label}`);
    }
  });

  return { problems, skipped };
}
