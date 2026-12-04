import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadProjectConfig } from '../config.js';
import { isUdoFile, parseUdoFile } from '../parse.js';
import type { UdoDocument } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import { parseFailureDiagnostics, plainDiagnostic, type Diagnostic } from '../diagnostics.js';
import { diffUdo, type UdoDiff } from './migration-alter.js';
import { readSnapshot } from './snapshot.js';
import {
  createEmitHelpers,
  planStages,
  resolveRun,
  type GenOptions,
  type PlannedAction,
} from './index.js';

/**
 * Spec 08: `udo gen` (and `validate`, `migrate`) over a directory, a glob or
 * several paths. Every file is parsed first; the resources are put in
 * foreign-key order (parents first); each is generated with its own clock
 * second, so the create migrations run in that order; and the frontend
 * manifests are written once, after the last resource.
 */

/** A parsed UDO and the file it came from. */
export interface LoadedUdo {
  /** Absolute path of the UDO file; null for a document handed over in code. */
  path: string | null;
  doc: UdoDocument;
}

/** Bad input for a batch: nothing was written. */
export class BatchInputError extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) => (d.file ? `${d.file}: ` : '') + (d.path ? `${d.path}: ` : '') + d.message).join('\n'));
    this.name = 'BatchInputError';
  }
}

const GLOB_CHARS = /[*?[]/;

function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) out += '\\[';
      else {
        out += `[${pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else out += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** The UDO files at the top level of a directory: every file a reader claims, minus snapshots and config. */
export function udoFilesInDirectory(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name !== '.snapshots' && name !== 'config.json' && isUdoFile(name))
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
    .sort();
}

/**
 * The UDO files a list of paths names: a file as it is, a directory's top
 * level (R8.1: no recursion), and a glob whose wildcards are in the last
 * segment (`udo/*.udo.json`, for a shell that did not expand it). Each file
 * once, in the order first named.
 */
export function expandUdoPaths(paths: string[]): { files: string[]; directory: boolean; problems: Diagnostic[] } {
  const files: string[] = [];
  const problems: Diagnostic[] = [];
  let directory = false;
  const add = (file: string) => {
    if (!files.includes(file)) files.push(file);
  };
  for (const given of paths) {
    const absolute = resolve(given);
    if (existsSync(absolute)) {
      if (statSync(absolute).isDirectory()) {
        directory = true;
        const found = udoFilesInDirectory(absolute);
        if (found.length === 0) {
          problems.push(
            plainDiagnostic('read', `${given}: no UDO files (*.udo.json, *.pudo.php, *.gudo.go, *.rudo.rs) at its top level`, {
              hint: 'Write a UDO there first, e.g. udo/Product.udo.json.',
            }),
          );
        }
        found.forEach(add);
      } else add(absolute);
      continue;
    }
    if (GLOB_CHARS.test(basename(absolute)) && !GLOB_CHARS.test(dirname(absolute))) {
      const dir = dirname(absolute);
      const re = globToRegExp(basename(absolute));
      const found = existsSync(dir)
        ? readdirSync(dir)
            .filter((name) => re.test(name) && isUdoFile(name))
            .map((name) => join(dir, name))
            .filter((file) => statSync(file).isFile())
            .sort()
        : [];
      if (found.length === 0) problems.push(plainDiagnostic('read', `${given}: no UDO file matches`, { hint: 'Check the pattern.' }));
      found.forEach(add);
      continue;
    }
    problems.push(plainDiagnostic('read', `${given}: no such file or directory`));
  }
  return { files, directory, problems };
}

/**
 * Parse every file a list of paths names. Any failure (an unreadable path,
 * an invalid UDO, two files describing one resource) is collected, so a
 * caller can report all of them before writing anything.
 */
export function loadUdos(paths: string[]): { docs: LoadedUdo[]; directory: boolean; problems: Diagnostic[] } {
  const { files, directory, problems } = expandUdoPaths(paths);
  const docs: LoadedUdo[] = [];
  for (const file of files) {
    const result = parseUdoFile(file);
    if (result.ok) docs.push({ path: file, doc: result.document });
    else problems.push(...parseFailureDiagnostics(result));
  }
  const seen = new Map<string, string>();
  for (const { path, doc } of docs) {
    const other = seen.get(doc.resource);
    if (other !== undefined) {
      problems.push(
        plainDiagnostic('schema', `${doc.resource} is also described by ${other}`, {
          file: path,
          path: '/resource',
          hint: 'Keep one UDO per resource: delete one file or rename its resource.',
        }),
      );
    }
    seen.set(doc.resource, path ?? doc.resource);
  }
  return { docs, directory, problems };
}

/** The table a document's rows live in. */
export function tableOf(doc: UdoDocument): string {
  return doc.table ?? defaultTable(doc.resource);
}

/**
 * The resources each one depends on: those whose table one of its
 * `foreignId ... references` points at. References outside the batch
 * (`users` with no User UDO) and to its own table are ignored.
 */
export function dependencies(docs: UdoDocument[]): Map<string, Set<string>> {
  const byTable = new Map<string, string>();
  for (const doc of docs) byTable.set(tableOf(doc), doc.resource);
  const deps = new Map<string, Set<string>>();
  for (const doc of docs) {
    const mine = new Set<string>();
    for (const field of Object.values(doc.fields)) {
      if (field.type !== 'foreignId' || !field.references) continue;
      const table = field.references.split('.')[0]!;
      const target = byTable.get(table);
      if (target !== undefined && target !== doc.resource) mine.add(target);
    }
    deps.set(doc.resource, mine);
  }
  return deps;
}

/** A foreign-key cycle: no create-migration order can satisfy it. */
export class DependencyCycleError extends Error {
  constructor(readonly cycle: string[]) {
    super(
      `Foreign keys form a cycle: ${cycle.join(' -> ')}. A cycle cannot be created in one pass of create migrations: ` +
        `make one of those foreign keys nullable, leave it out of the UDO for now, and add it in a later \`udo migrate\`.`,
    );
    this.name = 'DependencyCycleError';
  }
}

/**
 * Put the documents in foreign-key order: every resource after the ones it
 * references, ties broken by resource name, so the order is stable.
 */
export function dependencyOrder<T extends { doc: UdoDocument }>(items: T[]): T[] {
  const deps = dependencies(items.map((i) => i.doc));
  const byName = new Map(items.map((i) => [i.doc.resource, i]));
  const remaining = new Set(byName.keys());
  const done = new Set<string>();
  const out: T[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter((name) => [...deps.get(name)!].every((d) => done.has(d))).sort();
    if (ready.length === 0) throw new DependencyCycleError(findCycle([...remaining].sort(), deps));
    const next = ready[0]!;
    remaining.delete(next);
    done.add(next);
    out.push(byName.get(next)!);
  }
  return out;
}

function findCycle(nodes: string[], deps: Map<string, Set<string>>): string[] {
  const inSet = new Set(nodes);
  for (const start of nodes) {
    const stack: string[] = [];
    const onStack = new Set<string>();
    const visit = (node: string): string[] | null => {
      stack.push(node);
      onStack.add(node);
      for (const next of [...deps.get(node)!].filter((d) => inSet.has(d)).sort()) {
        if (onStack.has(next)) return [...stack.slice(stack.indexOf(next)), next];
        const found = visit(next);
        if (found) return found;
      }
      stack.pop();
      onStack.delete(node);
      return null;
    };
    const cycle = visit(start);
    if (cycle) return cycle;
  }
  return nodes;
}

/** One resource's part of a batch plan. */
export interface ResourcePlan {
  resource: string;
  path: string | null;
  actions: PlannedAction[];
}

export interface BatchPlan {
  /** Each resource's actions, in the order they ran (foreign-key order). */
  resources: ResourcePlan[];
  /** The frontend manifests, planned once after every resource. */
  finalize: PlannedAction[];
}

const MIGRATION_STAMP = /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_/;

/** A migration file name's stamp as a local time, as Laravel and the Go and Rust skeletons write it. */
export function migrationStampTime(name: string): number | null {
  const m = MIGRATION_STAMP.exec(name);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

/**
 * Plan (and, unless dry-run, write) every document of a batch: in foreign-key
 * order, through one set of emit helpers (so each resource sees what the ones
 * before it wrote), each resource on its own clock second, and the frontend
 * manifests once at the end.
 *
 * The clock: a resource runs at `next`, which starts at the run's `now`.
 * When a resource writes new migrations (its create migration, a pivot), the
 * next resource runs a second after the latest of them, so the create
 * migrations come out a second apart in dependency order, and a resource
 * whose create migration already exists consumes no second.
 */
export async function planAndGenerateMany(
  items: (LoadedUdo | UdoDocument)[],
  options: GenOptions,
): Promise<BatchPlan> {
  const loaded: LoadedUdo[] = items.map((i) => ('doc' in i && 'path' in i ? i : { path: null, doc: i as UdoDocument }));
  const ordered = dependencyOrder(loaded);
  const config = options.config ?? loadProjectConfig(resolve(options.out));
  const base = (options.now ?? (() => new Date()))().getTime();
  const helpers = createEmitHelpers(options.dryRun ?? false);
  const migrationsDir = join(resolve(options.out), 'database/migrations');

  const resources: ResourcePlan[] = [];
  const setups: ReturnType<typeof resolveRun>[] = [];
  let next = base;
  let last: ReturnType<typeof resolveRun> | null = null;
  let backendWarned = false;
  for (const { path, doc } of ordered) {
    const before = new Set(helpers.list(migrationsDir));
    const at = next;
    const setup = resolveRun(doc, { ...options, config, now: () => new Date(at) });
    last = setup;
    setups.push(setup);
    const planned = await planStages(setup, helpers, { frontendFinalize: false });
    backendWarned ||= planned.some((p) => p.side === 'backend' && p.actions.some((a) => a.warning));
    resources.push({ resource: doc.resource, path, actions: planned.flatMap((p) => p.actions) });
    const stamps = helpers
      .list(migrationsDir)
      .filter((name) => !before.has(name))
      .map(migrationStampTime)
      .filter((t): t is number => t !== null);
    if (stamps.length > 0) next = Math.max(next + 1000, Math.max(...stamps) + 1000);
  }

  // A backend that reads the app for other models (Laravel Go declares a
  // relation only once its model exists) leaves out, with a warning, each
  // relation to a resource later in the batch. Once every resource has been
  // written, one more pass over the backend settles them: its writes and
  // warnings replace the first pass's, and its skips keep what the first
  // pass did. Under --dry-run nothing was written, so there is nothing to settle.
  if (backendWarned && !(options.dryRun ?? false)) {
    for (let i = 0; i < setups.length; i++) {
      const planned = await planStages(setups[i]!, helpers, { frontendArtifacts: false, frontendFinalize: false });
      const again = planned.flatMap((p) => p.actions);
      const changed = new Map(
        again.filter((a) => a.kind === 'WRITE' || a.kind === 'PATCH' || a.kind === 'DELETE').map((a) => [a.path, a]),
      );
      const warnings = new Map(again.map((a) => [`${a.artifact}\0${a.path}`, a.warning]));
      resources[i]!.actions = resources[i]!.actions.map((a) => {
        const now = changed.get(a.path) ?? a;
        const key = `${a.artifact}\0${a.path}`;
        if (!warnings.has(key)) return now;
        const warning = warnings.get(key);
        const { warning: _old, ...rest } = now;
        return warning ? { ...rest, warning } : rest;
      });
    }
  }

  // A relation to a resource later in the batch has its module by the end
  // of the run: the "no module yet" warning is moot.
  const inBatch = new Set(ordered.map((o) => o.doc.resource));
  for (const r of resources) {
    r.actions = r.actions.map((a) => {
      if (!a.warning) return a;
      const kept = a.warning
        .split('\n')
        .map((line) => line.replace(/^! /, ''))
        .filter((line) => {
          const target = /targets `([A-Za-z0-9]+)`, which has no module yet/.exec(line)?.[1];
          return !(target && inBatch.has(target));
        })
        .join('\n! ');
      if (kept === a.warning) return a;
      const { warning: _dropped, ...rest } = a;
      return kept ? { ...rest, warning: kept } : rest;
    });
  }

  // A pivot one resource found waiting for its other table, and a later
  // resource of the batch then wrote, is not pending: drop the notice.
  const written = new Set(
    resources.flatMap((r) => r.actions.filter((a) => a.kind === 'WRITE').map((a) => basename(a.path))),
  );
  for (const r of resources) {
    r.actions = r.actions.filter((a) => {
      if (a.kind !== 'SKIP-PIVOT-PENDING') return true;
      const table = /^pivot (\S+):/.exec(a.reason ?? '')?.[1];
      return !(table && [...written].some((name) => new RegExp(`^\\d{4}_\\d{2}_\\d{2}_\\d{6}_create_${table}_table\\.`).test(name)));
    });
  }

  const finalize: PlannedAction[] = [];
  if (last) {
    const planned = await planStages(last, helpers, { backend: false, frontendArtifacts: false });
    finalize.push(...planned.flatMap((p) => p.actions));
  }
  return { resources, finalize };
}

const COLUMN_PROPS = new Set(['type', 'nullable', 'unique', 'index', 'default', 'length', 'precision', 'scale', 'references', 'onDelete']);

/**
 * A warning when a resource's columns differ from its snapshot, so its table
 * will not match the UDO until `udo migrate` writes the change: `udo gen`
 * never alters a table that already has a create migration. Null when there
 * is no snapshot (the create migration is still to come), nothing changed,
 * or only validation changed.
 */
export function pendingSchemaChange(root: string, doc: UdoDocument, udoArg = 'udo/'): string | null {
  if (doc.typeOnly === true) return null;
  const snapshot = readSnapshot(root, doc.resource);
  if (!snapshot) return null;
  let diff: UdoDiff;
  try {
    diff = diffUdo(snapshot, doc);
  } catch (e) {
    return `${doc.resource}: ${e instanceof Error ? e.message : String(e)}`;
  }
  const parts = [
    ...diff.added.map((a) => `add ${a.name}`),
    ...diff.renamed.map((r) => `rename ${r.from} to ${r.to}`),
    ...diff.removed.map((r) => `drop ${r.name}`),
    ...diff.changed
      .filter((c) => c.changes.some((ch) => COLUMN_PROPS.has(ch.property)))
      .map((c) => `change ${c.name} (${c.changes.filter((ch) => COLUMN_PROPS.has(ch.property)).map((ch) => ch.property).join(', ')})`),
  ];
  if (parts.length === 0) return null;
  return (
    `${doc.resource}: the UDO's columns differ from its snapshot (${parts.join('; ')}), and udo gen never alters an existing table. ` +
    `Run \`udo migrate ${udoArg}\` to write the migration, then run it.`
  );
}
