import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { loadProjectConfig } from '../config.js';
import { isUdoFile, parseUdoFile } from '../parse.js';
import type { UdoDocument } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import { parseFailureDiagnostics, plainDiagnostic, type Diagnostic } from '../diagnostics.js';
import { diffUdo, type UdoDiff } from './migration-alter.js';
import { readSnapshot, snapshotPath } from './snapshot.js';
import { stampTime } from './migration-stamp.js';
import { resolveBackendName, type EmitHelpers } from './adapter.js';
import { readMigrations, tablesCreated } from './migration-order.js';
import { StaleOwnershipError, staleOwnershipMarkers, type StaleMarker } from './ownership.js';
import {
  createEmitHelpers,
  planStages,
  resolveRun,
  type GenOptions,
  type PlannedAction,
  type RunSetup,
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
  /** What the knobs do together where the UDO does not say (documentNotes); never an error. */
  notes?: string[];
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
            plainDiagnostic('read', 'no UDO files (*.udo.json, *.pudo.php, *.gudo.go, *.rudo.rs) at its top level', {
              file: given,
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
      if (found.length === 0) problems.push(plainDiagnostic('read', 'no UDO file matches', { file: given, hint: 'Check the pattern.' }));
      found.forEach(add);
      continue;
    }
    problems.push(plainDiagnostic('read', 'no such file or directory', { file: given, hint: 'Check the path; it is relative to the directory udo runs in.' }));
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
    if (result.ok) docs.push({ path: file, doc: result.document, ...(result.notes ? { notes: result.notes } : {}) });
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

/** Where a project keeps its migrations, relative to its root. */
const MIGRATIONS_DIR = 'database/migrations';

/** The tables the migrations under a root already create: by a `_create_{table}_table` name, or by what a migration's source does (migration-order.ts). */
function existingTables(root: string, names?: string[]): Set<string> {
  const dir = join(root, MIGRATIONS_DIR);
  const files = names ?? (existsSync(dir) ? readdirSync(dir) : []);
  const out = new Set<string>();
  for (const f of files) {
    const m = /^\d{4}_\d{2}_\d{2}_\d{6}_create_(\w+)_table\.(php|go|rs)$/.exec(f);
    if (m) out.add(m[1]!);
  }
  const helpers = createEmitHelpers(true);
  for (const ext of ['.php', '.go', '.rs']) {
    if (!files.some((f) => f.endsWith(ext))) continue;
    for (const table of tablesCreated(readMigrations(dir, ext, helpers)).keys()) out.add(table);
  }
  return out;
}

/**
 * Whether a resource still needs its create migration: it is not type-only
 * and no migration (PHP, Go or Rust) under the root creates its table, by a
 * `_create_{table}_table` name or by what it does. A resource whose table is
 * already created constrains no order.
 */
export function needsCreateMigration(root: string, doc: UdoDocument, names?: string[], existing?: Set<string>): boolean {
  if (doc.typeOnly === true) return false;
  return !(existing ?? existingTables(root, names)).has(tableOf(doc));
}

export interface OrderOptions {
  /**
   * The project root. When given, a resource whose create migration already
   * exists there is no part of the order: its table is created, so nothing
   * waits for it and it waits for nothing.
   */
  root?: string;
}

/** A foreign key between two resources of a batch: `from`'s `field` references `to`'s table. */
export interface DependencyEdge {
  from: string;
  to: string;
  field: string;
  /**
   * Whether the key can be added after both tables exist, in a migration of
   * its own: a nullable key that no composite index names. A cycle of keys
   * none of which can is a cycle no rows could ever be inserted into.
   */
  deferrable: boolean;
  /** Whether the key is nullable (deferrable unless a composite index names it). */
  nullable: boolean;
}

/**
 * The foreign keys that order a batch's create migrations: every
 * `foreignId ... references` from one resource to another's table, where
 * both still need their create migration. References outside the batch
 * (`users` with no User UDO), to a resource's own table, from or to a
 * type-only description (it writes no migration), and from or to a table
 * that already exists are left out.
 */
export function dependencyEdges(docs: UdoDocument[], options: OrderOptions = {}): DependencyEdge[] {
  const names =
    options.root !== undefined && existsSync(join(options.root, MIGRATIONS_DIR)) ? readdirSync(join(options.root, MIGRATIONS_DIR)) : [];
  const existing = options.root !== undefined ? existingTables(options.root, names) : new Set<string>();
  const pending = (doc: UdoDocument) =>
    doc.typeOnly !== true && (options.root === undefined || needsCreateMigration(options.root, doc, names, existing));
  const byTable = new Map<string, string>();
  for (const doc of docs) if (pending(doc)) byTable.set(tableOf(doc), doc.resource);
  const edges: DependencyEdge[] = [];
  for (const doc of docs) {
    if (!pending(doc)) continue;
    const indexed = new Set((doc.indexes ?? []).flatMap((i) => i.columns));
    for (const [name, field] of Object.entries(doc.fields)) {
      if (field.type !== 'foreignId' || !field.references) continue;
      const target = byTable.get(field.references.split('.')[0]!);
      if (target === undefined || target === doc.resource) continue;
      const nullable = field.nullable === true;
      edges.push({ from: doc.resource, to: target, field: name, deferrable: nullable && !indexed.has(name), nullable });
    }
  }
  return edges;
}

/** The resources each one depends on (see dependencyEdges). */
export function dependencies(docs: UdoDocument[], options: OrderOptions = {}): Map<string, Set<string>> {
  const deps = new Map<string, Set<string>>(docs.map((d) => [d.resource, new Set<string>()]));
  for (const edge of dependencyEdges(docs, options)) deps.get(edge.from)!.add(edge.to);
  return deps;
}

/**
 * Why one UDO cannot be generated on its own: it is in a foreign-key cycle
 * with other UDOs of its directory whose tables are not created yet. On its
 * own its create migration would have a key to a table that can only be
 * created after it, and the other's create migration a key back, so no order
 * of the two runs. A batch breaks the cycle at a nullable key; one file
 * cannot. Null when there is no such cycle (the sibling UDOs are read only
 * when the document references a table with no create migration yet).
 */
export function cycleWithSiblings(root: string, doc: UdoDocument, file: string): string | null {
  if (doc.typeOnly === true) return null;
  const dir = join(root, MIGRATIONS_DIR);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const existing = existingTables(root, names);
  if (!needsCreateMigration(root, doc, names, existing)) return null;
  const created = (table: string) => existing.has(table);
  const own = tableOf(doc);
  const waiting = Object.values(doc.fields).some(
    (f) => f.type === 'foreignId' && f.references && f.references.split('.')[0] !== own && !created(f.references.split('.')[0]!),
  );
  if (!waiting) return null;
  const others = loadUdos([dirname(file)]).docs.map((d) => d.doc).filter((d) => d.resource !== doc.resource);
  const edges = dependencyEdges([doc, ...others], { root });
  // A path from the document back to itself.
  const path = (from: string, seen: Set<string>): DependencyEdge[] | null => {
    for (const e of edges.filter((e) => e.from === from)) {
      if (e.to === doc.resource) return [e];
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      const rest = path(e.to, seen);
      if (rest) return [e, ...rest];
    }
    return null;
  };
  const cycle = path(doc.resource, new Set());
  if (!cycle) return null;
  const tables = new Map([doc, ...others].map((d) => [d.resource, tableOf(d)]));
  const members = [...new Set(cycle.map((e) => e.to))].filter((r) => r !== doc.resource);
  const keys = cycle.map((e) => `${e.from}.${e.field} -> ${tables.get(e.to)}`).join(', ');
  return (
    `${doc.resource} is in a foreign-key cycle with ${members.join(', ')} (${keys}), whose ${members.length === 1 ? 'table is' : 'tables are'} not created yet: ` +
    `generated on its own, its create migration would need a table that can only be created after it. ` +
    `Generate the cycle together: \`udo gen ${relativeDir(root, dirname(file))}\` creates the tables and adds a nullable key of the cycle in a migration of its own` +
    (cycle.some((e) => e.deferrable) ? '.' : ' (make one of those keys nullable first).')
  );
}

function relativeDir(root: string, dir: string): string {
  const rel = relative(root, dir);
  return rel === '' ? './' : rel.startsWith('..') ? `${dir}/` : `${rel}/`;
}

/** A foreign-key cycle that cannot be broken: every key in it is required, or nullable but in a composite index. */
export class DependencyCycleError extends Error {
  /** What to change: make a key nullable, or take a nullable one out of its composite index. */
  readonly hint: string;
  constructor(
    readonly cycle: string[],
    /** The keys of the cycle, when known: they say which advice fits. */
    readonly keys: DependencyEdge[] = [],
  ) {
    const indexed = keys.filter((k) => k.nullable);
    const advice =
      indexed.length > 0
        ? `${indexed.map((k) => `${k.from}.${k.field}`).join(' and ')} ${indexed.length === 1 ? 'is' : 'are'} nullable, but a composite index names ${indexed.length === 1 ? 'it' : 'them'}, ` +
          `so ${indexed.length === 1 ? 'it' : 'they'} cannot be added after the tables. Drop ${indexed.length === 1 ? 'it' : 'one'} from the composite index, or make another key of the cycle nullable: ` +
          `udo gen then creates the tables and adds that key in a migration of its own.`
        : `Make one of those foreign keys nullable: udo gen then creates the tables and adds that key in a migration of its own.`;
    super(
      `Foreign keys form a cycle: ${cycle.join(' -> ')}, and every key in it is required (or in a composite index), ` +
        `so no row of any of those tables could ever be inserted first. ${advice}`,
    );
    this.name = 'DependencyCycleError';
    this.hint = advice;
  }
}

/** A key a batch leaves out of its resource's create migration, and adds once every table of the cycle exists. */
export interface DeferredKey {
  resource: string;
  field: string;
  /** The resource whose table the key references. */
  references: string;
}

/**
 * Put the documents in foreign-key order: every resource after the ones it
 * references, type-only descriptions first, ties broken by resource name, so
 * the order is stable. A cycle is broken at a deferrable key (a nullable
 * one): that key is left out of the order and returned in `deferred`, to be
 * added after the create migrations. A cycle with no deferrable key throws
 * DependencyCycleError.
 */
export function planDependencies<T extends { doc: UdoDocument }>(
  items: T[],
  options: OrderOptions = {},
): { ordered: T[]; deferred: DeferredKey[] } {
  let edges = dependencyEdges(
    items.map((i) => i.doc),
    options,
  );
  const byName = new Map(items.map((i) => [i.doc.resource, i]));
  const remaining = new Set(byName.keys());
  const done = new Set<string>();
  const out: T[] = [];
  const deferred: DeferredKey[] = [];
  const rank = (name: string) => `${byName.get(name)!.doc.typeOnly === true ? 0 : 1}${name}`;
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((name) => edges.every((e) => e.from !== name || done.has(e.to)))
      .sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
    if (ready.length === 0) {
      const live = edges.filter((e) => remaining.has(e.from) && remaining.has(e.to));
      const cycle = findCycle([...remaining].sort(), live);
      const pairs = new Set(cycle.slice(1).map((to, i) => `${cycle[i]}\0${to}`));
      const breakable = live
        .filter((e) => e.deferrable && pairs.has(`${e.from}\0${e.to}`))
        .sort((a, b) => (a.from + '\0' + a.field < b.from + '\0' + b.field ? -1 : 1))[0];
      if (!breakable) throw new DependencyCycleError(cycle, live.filter((e) => pairs.has(`${e.from}\0${e.to}`)));
      deferred.push({ resource: breakable.from, field: breakable.field, references: breakable.to });
      edges = edges.filter((e) => e !== breakable);
      continue;
    }
    const next = ready[0]!;
    remaining.delete(next);
    done.add(next);
    out.push(byName.get(next)!);
  }
  return { ordered: out, deferred };
}

/** The documents in foreign-key order (planDependencies, without the deferred keys). */
export function dependencyOrder<T extends { doc: UdoDocument }>(items: T[], options: OrderOptions = {}): T[] {
  return planDependencies(items, options).ordered;
}

function findCycle(nodes: string[], edges: DependencyEdge[]): string[] {
  const inSet = new Set(nodes);
  const next = (node: string) => [...new Set(edges.filter((e) => e.from === node && inSet.has(e.to)).map((e) => e.to))].sort();
  for (const start of nodes) {
    const stack: string[] = [];
    const onStack = new Set<string>();
    const seen = new Set<string>();
    const visit = (node: string): string[] | null => {
      stack.push(node);
      onStack.add(node);
      seen.add(node);
      for (const to of next(node)) {
        if (onStack.has(to)) return [...stack.slice(stack.indexOf(to)), to];
        if (seen.has(to)) continue;
        const found = visit(to);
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

/** A document without some of its fields: the create migration of a resource whose keys are deferred. */
export function withoutFields(doc: UdoDocument, fields: string[]): UdoDocument {
  const drop = new Set(fields);
  return { ...doc, fields: Object.fromEntries(Object.entries(doc.fields).filter(([name]) => !drop.has(name))) };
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
  /** The keys left out of create migrations to break a cycle, each resource's added in a migration after every create. */
  deferred: ResourcePlan[];
  /** The frontend manifests, planned once after every resource. */
  finalize: PlannedAction[];
}

/** A migration file name's stamp as wall-clock milliseconds (UTC, migration-stamp.ts). */
export function migrationStampTime(name: string): number | null {
  return stampTime(name);
}

/**
 * A batch that failed while writing, after the dry pass found nothing wrong
 * (so something on disk changed under it). `written` holds what the
 * resources before the failing one wrote, so the report can name them.
 */
export class BatchWriteError extends Error {
  constructor(
    message: string,
    readonly resource: string,
    readonly written: ResourcePlan[],
  ) {
    super(message);
    this.name = 'BatchWriteError';
  }
}

/**
 * Plan (and, unless dry-run, write) every document of a batch: in foreign-key
 * order, through one set of emit helpers (so each resource sees what the ones
 * before it wrote), and the frontend manifests once at the end.
 *
 * All or nothing: a real run first plans the whole batch dry, and writes only
 * when every resource planned without an error.
 *
 * The clock: every resource runs at the run's `now`. Each new migration is
 * dated a second past the newest migration there (the ones the resources
 * before it wrote included), so the create migrations come out a second apart
 * in dependency order, and a resource whose create migration already exists
 * consumes no second. A create migration something already waits for is
 * placed before it by the order rule (migration-order.ts).
 *
 * A foreign-key cycle is broken at a nullable key (planDependencies): its
 * resource's create migration leaves the key out, and once every create
 * migration is written the backend's `udo migrate` step adds it, dated after
 * them all, and the snapshot then holds the whole document. Those steps are
 * reported in `deferred`, after every resource, in the order they run.
 */
export async function planAndGenerateMany(
  items: (LoadedUdo | UdoDocument)[],
  options: GenOptions,
): Promise<BatchPlan> {
  if (!(options.dryRun ?? false)) await runBatch(items, { ...options, dryRun: true });
  return runBatch(items, options);
}

async function runBatch(items: (LoadedUdo | UdoDocument)[], options: GenOptions): Promise<BatchPlan> {
  const loaded: LoadedUdo[] = items.map((i) => ('doc' in i && 'path' in i ? i : { path: null, doc: i as UdoDocument }));
  const root = resolve(options.out);
  const { ordered, deferred } = planDependencies(loaded, { root });
  const config = options.config ?? loadProjectConfig(root);
  const dryRun = options.dryRun ?? false;
  const helpers = createEmitHelpers(dryRun);
  const now = (options.now ?? (() => new Date()))();

  // Refused before anything is written: a related model outside the batch
  // whose generated code predates its ownership marker would let another
  // user's rows through (see staleOwnershipMarkers). One inside the batch is
  // regenerated by it, markers and all.
  const batch = ordered.map((o) => o.doc);
  const stale: StaleMarker[] = [];
  const backend = resolveBackendName(options.backend, config);
  for (const { path, doc } of ordered) {
    if (doc.typeOnly === true) continue;
    stale.push(...staleOwnershipMarkers(doc, root, backend, undefined, { config, ...(path ? { source: path } : {}), batch }));
  }
  if (stale.length > 0) throw new StaleOwnershipError(stale);

  const resources: ResourcePlan[] = [];
  const later: ResourcePlan[] = [];
  const setups: ReturnType<typeof resolveRun>[] = [];
  let last: ReturnType<typeof resolveRun> | null = null;
  let backendWarned = false;
  const failed = (resource: string, e: unknown): never => {
    if (dryRun) throw e;
    throw new BatchWriteError(e instanceof Error ? e.message : String(e), resource, [...resources, ...later]);
  };

  for (const { path, doc } of ordered) {
    try {
      const setup = resolveRun(doc, { ...options, config, now: () => now });
      const keys = deferred.filter((d) => d.resource === doc.resource).map((d) => d.field);
      if (keys.length > 0) setup.ctx.migrationDoc = withoutFields(doc, keys);
      last = setup;
      setups.push(setup);
      const planned = await planStages(setup, helpers, { frontendFinalize: false });
      backendWarned ||= planned.some((p) => p.side === 'backend' && p.actions.some((a) => a.warning));
      resources.push({ resource: doc.resource, path, actions: planned.flatMap((p) => p.actions) });
    } catch (e) {
      failed(doc.resource, e);
    }
  }

  // The keys left out to break a cycle, now every table of it exists: each
  // resource's keys in one `udo migrate` step, as if the UDO had gained them.
  for (const resource of [...new Set(deferred.map((d) => d.resource))]) {
    const index = ordered.findIndex((o) => o.doc.resource === resource);
    const setup = setups[index]!;
    const keys = deferred.filter((d) => d.resource === resource);
    try {
      later.push({ resource, path: ordered[index]!.path, actions: await addDeferredKeys(setup, keys, helpers, now) });
    } catch (e) {
      failed(resource, e);
    }
  }

  // A backend that reads the app for other models (Laravel Go declares a
  // relation only once its model exists) leaves out, with a warning, each
  // relation to a resource later in the batch. Once every resource has been
  // written, one more pass over the backend settles them: its writes and
  // warnings replace the first pass's, and its skips keep what the first
  // pass did. Under --dry-run nothing was written, so there is nothing to settle.
  // The migrations and snapshots are settled already (a second pass must not
  // re-emit them, under --force least of all: it would put a deferred key
  // back), so the pass runs without --force or a deferred document, and its
  // migration skips change nothing.
  if (backendWarned && !(options.dryRun ?? false)) {
    for (let i = 0; i < setups.length; i++) {
      const setup = setups[i]!;
      const settle = { ...setup, ctx: { ...setup.ctx, force: false, reportOnly: true, migrationDoc: undefined } };
      const planned = await planStages(settle, helpers, { frontendArtifacts: false, frontendFinalize: false });
      const again = planned.flatMap((p) => p.actions).filter((a) => a.kind !== 'SKIP-MIGRATION-PRESENT');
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

  // A file several resources share (the Go hooks file, the URPC client, the
  // runtime) is reported once: where it was first written or found.
  const seen = new Set<string>();
  for (const r of resources) {
    r.actions = r.actions.filter((a) => {
      const repeat = seen.has(a.path) && (a.kind === 'SKIP-EXISTS' || a.kind === 'SKIP-UNCHANGED') && !a.warning;
      seen.add(a.path);
      return !repeat;
    });
  }

  const finalize: PlannedAction[] = [];
  if (last) {
    const planned = await planStages(last, helpers, { backend: false, frontendArtifacts: false });
    finalize.push(...planned.flatMap((p) => p.actions));
  }
  return { resources, deferred: later, finalize };
}

/**
 * Add the foreign keys a batch deferred to break a cycle: the backend's
 * `udo migrate` step for the document without them against the whole
 * document, dated `at`, then the whole document as the snapshot.
 */
async function addDeferredKeys(setup: RunSetup, keys: DeferredKey[], helpers: EmitHelpers, now: Date): Promise<PlannedAction[]> {
  const { backend, ctx } = setup;
  const doc = ctx.doc;
  const fields = keys.map((k) => k.field);
  const without = withoutFields(doc, fields);
  if (!backend.migrate) {
    throw new Error(
      `${doc.resource}: ${fields.join(', ')} closes a foreign-key cycle, and the '${backend.name}' backend cannot add a key in a migration of its own.`,
    );
  }
  const migrateCtx = { ...ctx, now, migrationDoc: undefined };
  const reason = `adds ${keys.map((k) => `${k.field} (to ${k.references})`).join(', ')}, left out of the create migration to break a foreign-key cycle`;
  const actions = (await backend.migrate(migrateCtx, without, diffUdo(without, doc), helpers)).map((a) =>
    a.kind === 'WRITE' ? { ...a, reason: a.reason ?? reason } : a,
  );
  const snap = snapshotPath(ctx.root, doc.resource);
  const changed = helpers.writeIfNeeded(snap, JSON.stringify(doc, null, 2) + '\n');
  return [...actions, { artifact: 'snapshot', kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path: snap }];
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
