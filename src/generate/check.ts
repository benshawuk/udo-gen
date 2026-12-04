import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadProjectConfig, type ProjectConfig } from '../config.js';
import { isUdoFile, parseUdoFile } from '../parse.js';
import type { UdoDocument } from '../types.js';
import { checkedArtifact, type PlannedAction } from './adapter.js';
import { createEmitHelpers, planStages, resolveRun, type ArtifactActions, type GenOptions } from './index.js';
import { moduleNames } from './manifest.js';
import { urpcClientNames } from './urpc.js';
import { buildModelTypes } from './model-types.js';
import { unifiedDiff } from './diff.js';
import { scopeProblems } from './scope-check.js';

/**
 * `udo check`: is every regenerated file what `udo gen` would write now?
 *
 * Every UDO is planned exactly as `udo gen` plans it, dry, with a fixed
 * clock, through one set of helpers that remembers each planned write, so the
 * directory manifests (planned once, after every document) see the directory
 * as generation would leave it. Then every action of an artifact with `check`
 * on is compared with the disk. Nothing is ever written. What generation
 * would warn about the pivots is reported too, without failing the check.
 */

export interface CheckOptions extends Omit<GenOptions, 'dryRun' | 'force' | 'forceScaffold' | 'now'> {
  /** Compare the frontend stages alone (the backend is not planned at all). */
  frontendOnly?: boolean;
}

/** A file that is not what generation would leave there. */
export interface StaleFile {
  path: string;
  artifact: string;
  kind: PlannedAction['kind'] | 'ORPHAN';
  /** A unified diff of what is there against what would be written; empty for a deletion or an orphan. */
  diff: string;
  reason?: string;
}

export interface CheckReport {
  /** Every UDO checked, by path. */
  documents: { path: string; resource: string }[];
  stale: StaleFile[];
  /** Relations to a model no checked UDO describes, and names that collide in the combined file. */
  errors: string[];
  /**
   * What `udo gen` would say about the pivots without failing the check: a
   * pivot migration waiting for a table, one it will not write until the
   * UDO says `migration: true` or `false`, a declared pivot column no
   * migration adds, a Pivot class no longer generated. And each named scope
   * the model extension does not implement as the index calls it, which
   * keeps every row (docs/WIRE.md section 10.2).
   */
  warnings: string[];
  /** 0 fresh, 1 stale or unresolved. (Bad input throws a CheckInputError, which is exit 2.) */
  exitCode: 0 | 1;
}

/** Bad input: an unreadable config, an unparsable UDO, an unknown backend or target. Exit 2. */
export class CheckInputError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join('\n'));
    this.name = 'CheckInputError';
  }
}

/** The UDO files a path names: the file itself, or every claimed file at the top of a directory. */
export function udoPathsIn(path: string): { files: string[]; directory: boolean } {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new CheckInputError([`${path}: no such file or directory`]);
  if (!statSync(absolute).isDirectory()) return { files: [absolute], directory: false };
  const files = readdirSync(absolute)
    .filter((name) => name !== '.snapshots' && name !== 'config.json' && isUdoFile(name))
    .map((name) => join(absolute, name))
    .filter((file) => statSync(file).isFile())
    .sort();
  return { files, directory: true };
}

/** The clock `udo check` plans with: fixed, so nothing it compares can depend on the time. */
const CHECK_CLOCK = () => new Date(Date.UTC(2000, 0, 1, 0, 0, 0));

export async function checkProject(paths: string[], options: CheckOptions): Promise<CheckReport> {
  // Every file is parsed first, and any failure is reported before anything is compared.
  const files: string[] = [];
  let directoryGiven = false;
  const inputProblems: string[] = [];
  for (const path of paths) {
    try {
      const found = udoPathsIn(path);
      files.push(...found.files);
      directoryGiven ||= found.directory;
    } catch (e) {
      inputProblems.push(...(e instanceof CheckInputError ? e.problems : [String(e)]));
    }
  }
  const docs: { path: string; doc: UdoDocument }[] = [];
  for (const file of files) {
    const result = parseUdoFile(file);
    if (result.ok) docs.push({ path: file, doc: result.document });
    else inputProblems.push(...result.errors.map((error) => `${file} (${result.stage}): ${error}`));
  }
  const seen = new Map<string, string>();
  for (const { path, doc } of docs) {
    const other = seen.get(doc.resource);
    if (other !== undefined) inputProblems.push(`${path}: ${doc.resource} is also described by ${other}`);
    seen.set(doc.resource, path);
  }

  let config: ProjectConfig;
  try {
    config = options.config ?? loadProjectConfig(resolve(options.out));
  } catch (e) {
    inputProblems.push(e instanceof Error ? e.message : String(e));
    throw new CheckInputError(inputProblems);
  }
  if (inputProblems.length > 0) throw new CheckInputError(inputProblems);

  const genOptions: GenOptions = { ...options, config, dryRun: true, now: CHECK_CLOCK };
  const helpers = createEmitHelpers(true);
  const planned: ArtifactActions[] = [];
  try {
    for (const { doc } of docs) {
      const setup = resolveRun(doc, genOptions);
      planned.push(
        ...(await planStages(setup, helpers, { backend: options.frontendOnly !== true, frontendFinalize: false })),
      );
    }
    // The directory manifests, once, over what every document left.
    const first: UdoDocument = docs[0]?.doc ?? { udoVersion: 1, resource: 'Check', fields: {} };
    planned.push(
      ...(await planStages(resolveRun(first, genOptions), helpers, { backend: false, frontendArtifacts: false })),
    );
  } catch (e) {
    throw new CheckInputError([e instanceof Error ? e.message : String(e)]);
  }

  const stale: StaleFile[] = [];
  const reported = new Set<string>();
  const warnings: string[] = [];
  for (const { artifact, actions } of planned) {
    if (!/pivot/.test(artifact.name)) continue;
    for (const action of actions) {
      const said = action.warning ?? (action.kind === 'SKIP-PIVOT-PENDING' ? action.reason : undefined);
      if (said && !warnings.includes(said)) warnings.push(said);
    }
  }
  for (const { artifact, actions } of planned) {
    if (!checkedArtifact(artifact)) continue;
    for (const action of actions) {
      if (action.kind !== 'WRITE' && action.kind !== 'PATCH' && action.kind !== 'DELETE') continue;
      if (reported.has(action.path)) continue;
      reported.add(action.path);
      const before = existsSync(action.path) ? readFileSync(action.path, 'utf8') : '';
      const after = action.kind === 'DELETE' ? '' : (helpers.planned.get(action.path) ?? action.contents ?? '');
      stale.push({
        path: action.path,
        artifact: action.artifact,
        kind: action.kind,
        diff: action.kind === 'DELETE' ? '' : unifiedDiff(before, after, action.path),
        reason: action.reason,
      });
    }
  }

  const root = resolve(options.out);
  const udoDir = join(root, options.frontendRoot ?? 'resources/js', 'udo');
  const described = new Set(docs.map((d) => d.doc.resource));
  const full = new Set(docs.filter((d) => d.doc.typeOnly !== true).map((d) => d.doc.resource));
  if (directoryGiven) {
    for (const name of moduleNames(udoDir)) {
      if (described.has(name)) continue;
      stale.push({
        path: join(udoDir, `${name}.ts`),
        artifact: 'ts-module',
        kind: 'ORPHAN',
        diff: '',
        reason: 'no UDO describes it: delete it',
      });
    }
  }
  // A URPC client needs a full UDO; one left beside a type-only module (the
  // retire step plans its deletion, reported above) or with none at all
  // would no longer compile. A single-file check can still see the first case.
  for (const name of urpcClientNames(udoDir)) {
    const path = join(udoDir, `${name}.urpc.ts`);
    if (full.has(name) || reported.has(path)) continue;
    if (!directoryGiven && !described.has(name)) continue;
    stale.push({
      path,
      artifact: 'urpc-resource',
      kind: 'ORPHAN',
      diff: '',
      reason: described.has(name)
        ? `${name} is type-only, so it has no URPC client: delete it`
        : 'no UDO describes it: delete it',
    });
  }

  // A named scope the model does not implement keeps every row (WIRE 10.2).
  if (options.frontendOnly !== true) {
    const backend = resolveRun(docs[0]?.doc ?? { udoVersion: 1, resource: 'Check', fields: {} }, genOptions).backend.name;
    for (const { doc } of docs) {
      if (doc.typeOnly === true || doc.controller === 'custom') continue;
      warnings.push(...scopeProblems(doc, backend, root));
    }
  }

  const errors: string[] = [];
  for (const { doc } of docs) {
    for (const rel of buildModelTypes(doc).relations) {
      for (const target of rel.targets) {
        if (!described.has(target)) {
          errors.push(
            `${doc.resource}: relation \`${rel.key}\` targets \`${target}\`, which no checked UDO describes: generate its UDO or describe it type-only.`,
          );
        }
      }
    }
  }
  for (const name of described) {
    for (const suffix of ['Related', 'Relations']) {
      const base = name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
      if (base && described.has(base)) {
        errors.push(`${name}: its name collides with ${base}'s \`${name}\` in the combined model-types file; rename one.`);
      }
    }
  }

  return {
    documents: docs.map((d) => ({ path: d.path, resource: d.doc.resource })),
    stale,
    errors,
    warnings,
    exitCode: stale.length > 0 || errors.length > 0 ? 1 : 0,
  };
}
