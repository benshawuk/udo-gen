import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadProjectConfig, resolveFrontendSettings, type ProjectConfig } from '../config.js';
import { formatDiagnostic, plainDiagnostic, type Diagnostic } from '../diagnostics.js';
import { dependencyOrder, DependencyCycleError, loadUdos, pendingSchemaChange, udoFilesInDirectory } from './batch.js';
import type { UdoDocument } from '../types.js';
import { checkedArtifact, type PlannedAction } from './adapter.js';
import { createEmitHelpers, planStages, resolveRun, UdoDocumentError, type ArtifactActions, type GenOptions } from './index.js';
import { moduleNames } from './manifest.js';
import { urpcClientNames } from './urpc.js';
import { buildModelTypes } from './model-types.js';
import { unifiedDiff } from './diff.js';
import {
  checkGoRegistry,
  describeOrderProblem,
  migrationExtension,
  changedByHandHint,
  notOwnCreate,
  ownChangedByHand,
  notOwnHint,
  MIGRATIONS_DIR,
  orderProblemHint,
  orderProblems,
  readMigrations,
  tablesCreated,
  type MigrationInfo,
} from './migration-order.js';
import { laravelMigrationPaths } from './pivot-migration.js';
import { tableOf } from './batch.js';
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
  /** `errors` again, each with its UDO file, JSON path and fix. */
  errorDiagnostics: Diagnostic[];
  /**
   * What `udo gen` would say about the pivots without failing the check: a
   * pivot migration waiting for a table, one it will not write until the
   * UDO says `migration: true` or `false`, a declared pivot column no
   * migration adds, a Pivot class no longer generated. And each named scope
   * the model extension does not implement as the index calls it, which
   * keeps every row (docs/WIRE.md section 10.2).
   */
  warnings: string[];
  /** 0 fresh, 1 stale or unresolved. (Bad input throws a CheckInputError, which carries its own exit code.) */
  exitCode: 0 | 1;
  /** What decides whether the checked UDOs generate routes: each one's `typeOnly` and `controller`. */
  routed: { typeOnly?: boolean; controller?: unknown }[];
}

/**
 * Bad input: an unreadable or invalid UDO, or a cycle that cannot be broken
 * (exit 1, as `udo gen` and `udo validate`); an invalid config, or a run that
 * cannot be planned (exit 2).
 */
export class CheckInputError extends Error {
  readonly diagnostics: Diagnostic[];
  constructor(
    readonly problems: string[],
    diagnostics?: Diagnostic[],
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(problems.join('\n'));
    this.name = 'CheckInputError';
    this.diagnostics = diagnostics ?? problems.map((p) => plainDiagnostic('check', p));
  }
}

/** The UDO files a path names: the file itself, or every claimed file at the top of a directory. */
export function udoPathsIn(path: string): { files: string[]; directory: boolean } {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new CheckInputError([`${path}: no such file or directory`]);
  if (!statSync(absolute).isDirectory()) return { files: [absolute], directory: false };
  return { files: udoFilesInDirectory(absolute), directory: true };
}

/** The clock `udo check` plans with: fixed, so nothing it compares can depend on the time. */
const CHECK_CLOCK = () => new Date(Date.UTC(2000, 0, 1, 0, 0, 0));

const diagnosticText = (d: Diagnostic): string => formatDiagnostic(d);

const relativeTo = (root: string, path: string) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);

export async function checkProject(paths: string[], options: CheckOptions): Promise<CheckReport> {
  // Every file is parsed first, and any failure is reported before anything is compared.
  const loaded = loadUdos(paths);
  const directoryGiven = loaded.directory;
  const inputDiagnostics: Diagnostic[] = [...loaded.problems];
  let docs: { path: string; doc: UdoDocument }[] = loaded.docs.map((d) => ({ path: d.path!, doc: d.doc }));
  try {
    docs = dependencyOrder(docs, { root: resolve(options.out) });
  } catch (e) {
    if (!(e instanceof DependencyCycleError)) throw e;
    inputDiagnostics.push(plainDiagnostic('order', e.message, { hint: e.hint }));
  }

  let config: ProjectConfig;
  try {
    config = options.config ?? loadProjectConfig(resolve(options.out));
  } catch (e) {
    inputDiagnostics.push(plainDiagnostic('config', e instanceof Error ? e.message : String(e)));
    throw new CheckInputError(inputDiagnostics.map(diagnosticText), inputDiagnostics, 2);
  }
  if (inputDiagnostics.length > 0) throw new CheckInputError(inputDiagnostics.map(diagnosticText), inputDiagnostics, 1);

  const genOptions: GenOptions = { ...options, config, dryRun: true, reportOnly: true, now: CHECK_CLOCK };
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
    if (e instanceof UdoDocumentError) {
      const file = docs.find((d) => d.doc.resource === e.resource)?.path ?? null;
      const d = plainDiagnostic('schema', e.message, { file, path: e.pointer, hint: e.hint });
      throw new CheckInputError([diagnosticText(d)], [d], 1);
    }
    throw new CheckInputError([e instanceof Error ? e.message : String(e)]);
  }

  const stale: StaleFile[] = [];
  const reported = new Set<string>();
  const warnings: string[] = [];
  // What gen would say about the pivots, and resource-field hooks that are
  // missing (the build fails) or still the scaffold's stubs (the API answers 500).
  const HOOK_ARTIFACTS = new Set(['transformer-extension', 'go-fields', 'rust-fields', 'model-extension']);
  for (const { artifact, actions } of planned) {
    if (!/pivot/.test(artifact.name) && !HOOK_ARTIFACTS.has(artifact.name)) continue;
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
  const udoDir = join(root, resolveFrontendSettings(options, config).frontendRoot, 'udo');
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

  const errors: string[] = [];
  const errorDiagnostics: Diagnostic[] = [];
  const fail = (message: string, file: string | null, path: string | null, hint: string) => {
    errors.push(message);
    errorDiagnostics.push(plainDiagnostic('check', message, { file, path, hint }));
  };
  const fileOf = new Map(docs.map((d) => [d.doc.resource, d.path]));
  for (const { path, doc } of docs) {
    for (const rel of buildModelTypes(doc).relations) {
      for (const target of rel.targets) {
        if (!described.has(target)) {
          const where =
            rel.kind === 'belongsTo' && doc.fields[rel.declaredAs] ? `/fields/${rel.declaredAs}` : `/relationships/${rel.declaredAs}`;
          fail(
            `${doc.resource}: relation \`${rel.key}\` targets \`${target}\`, which no checked UDO describes: generate its UDO or describe it type-only.`,
            path,
            where,
            `Add a UDO for ${target} (or a type-only one, \`"typeOnly": true\`, for a model the app owns) and check the whole directory.`,
          );
        }
      }
    }
  }
  for (const name of described) {
    for (const suffix of ['Related', 'Relations']) {
      const base = name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
      if (base && described.has(base)) {
        fail(
          `${name}: its name collides with ${base}'s \`${name}\` in the combined model-types file; rename one.`,
          fileOf.get(name) ?? null,
          '/resource',
          `Rename ${name} or ${base}.`,
        );
      }
    }
  }
  if (options.frontendOnly !== true) {
    const backend = resolveRun(docs[0]?.doc ?? { udoVersion: 1, resource: 'Check', fields: {} }, genOptions).backend.name;
    for (const { doc } of docs) {
      const pending = pendingSchemaChange(root, doc);
      if (pending && !warnings.includes(pending)) warnings.push(pending);
      // A named scope the model does not implement keeps every row (WIRE 10.2).
      if (doc.typeOnly === true || doc.controller === 'custom') continue;
      for (const said of scopeProblems(doc, backend, root)) if (!warnings.includes(said)) warnings.push(said);
    }
    // The order rule, over the whole migrations folder: every migration runs
    // after the migrations creating the tables it references or changes.
    const ext = migrationExtension(backend);
    if (ext) {
      const dir = join(root, MIGRATIONS_DIR);
      const disk = createEmitHelpers(true);
      const relDir = (m: MigrationInfo) => (m.dir === dir ? MIGRATIONS_DIR : m.dir.startsWith(`${root}/`) ? m.dir.slice(root.length + 1) : m.dir);
      // Laravel sorts the migrations of every directory it loads together.
      const extra = ext === '.php' ? laravelMigrationPaths(root, disk) : { dirs: [], undetermined: [] };
      for (const call of extra.undetermined) {
        const said = `${call.split(':')[0]} loads migrations from a directory udo check cannot read (${call.slice(call.indexOf(':') + 2)}), so it could not check their order: spell the path out with database_path('...'), base_path('...') or __DIR__ . '/...'.`;
        if (!warnings.includes(said)) warnings.push(said);
      }
      const files = readMigrations([dir, ...extra.dirs], ext, disk);
      let ordered: MigrationInfo[] = files;
      if (ext === '.go') {
        // Laravel Go runs what migrations.All lists, by Name.
        const registry = checkGoRegistry(dir, disk);
        for (const p of registry.problems) fail(p.message, p.file, null, p.hint);
        if (registry.migrations) ordered = registry.migrations;
      }
      for (const problem of orderProblems(ordered)) {
        const where = ordered.find((m) => m.name === problem.migration);
        const at = where ? relDir(where) : MIGRATIONS_DIR;
        fail(describeOrderProblem(problem, at), `${at}/${problem.migration}`, null, orderProblemHint(problem, backend));
      }
      // What udo check could not read, it says it did not verify.
      for (const m of files) {
        if (m.unreadable.length === 0) continue;
        const said =
          `${relDir(m)}/${m.name}: could not verify its order: it names a table by something other than a literal (\`${m.unreadable[0]}\`${m.unreadable.length > 1 ? `, and ${m.unreadable.length - 1} more` : ''}), ` +
          'so udo check cannot tell which tables it creates, changes or references, and udo gen will not re-date a migration past it. Spell the table names out to have it checked.';
        if (!warnings.includes(said)) warnings.push(said);
      }
      // Every resource's table is created by some migration.
      const created = tablesCreated(files);
      for (const { path, doc } of docs) {
        if (doc.typeOnly === true) continue;
        const table = tableOf(doc);
        const creator = created.get(table);
        if (creator) {
          // Made by a migration udo gen did not write for this UDO (the
          // framework's, a hand-written one): gen leaves it as it is.
          const why = notOwnCreate(creator, doc.resource, table);
          if (why === null) continue;
          const file = `${relDir(creator)}/${creator.name}`;
          const udoFile = path ? relativeTo(root, path) : undefined;
          const said = ownChangedByHand(creator, doc.resource)
            ? `${doc.resource}: its create migration ${file} has been changed by hand since udo gen wrote it (${why}). ${changedByHandHint(table, file)}`
            : `${doc.resource}: its table ${table} is created by ${file}, which is not its create migration from udo gen (${why}), ` +
              `so udo gen leaves that migration as it is and the table has the columns it makes, which need not be the UDO's. ` +
              `If ${doc.resource} is meant to serve ${table} through an API of its own, make sure ${file} (or a migration of yours that alters ${table}) ` +
              `makes every column ${udoFile ?? 'the UDO'} lists; this warning then stays as a reminder. Otherwise, i${notOwnHint(table, file, backend, udoFile).slice(1)}`;
          if (!warnings.includes(said)) warnings.push(said);
          continue;
        }
        fail(
          `${doc.resource}: no migration in ${MIGRATIONS_DIR} creates its table ${table}, so a fresh migrate leaves the API without it.`,
          path,
          '/resource',
          `If the create migration was deleted by mistake, restore it (a database that ran it records its name); otherwise run \`udo gen ${path ? relativeTo(root, path) : 'udo/'}\` to write it.`,
        );
      }
    }
  }

  return {
    documents: docs.map((d) => ({ path: d.path, resource: d.doc.resource })),
    stale,
    errors,
    errorDiagnostics,
    warnings,
    exitCode: stale.length > 0 || errors.length > 0 ? 1 : 0,
    routed: docs.map((d) => ({ typeOnly: d.doc.typeOnly, controller: d.doc.controller })),
  };
}
