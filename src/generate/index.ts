import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '../config.js';
import { loadProjectConfig, resolveFrontendSettings } from '../config.js';
import type { UdoDocument } from '../types.js';
import { tenantColumn } from '../utils/doc.js';
import {
  appliesToDoc,
  getFrontend,
  frontendNames,
  requireBackend,
  resolveBackendName,
  type Adapter,
  type Artifact,
  type ArtifactContext,
  type EmitHelpers,
  type FrontendAdapter,
  type PlannedAction,
} from './adapter.js';
import type { UdoDiff } from './migration-alter.js';
import type { PivotChange } from './pivot-migrate.js';
import { StaleOwnershipError, staleOwnershipMarkers } from './ownership.js';
import './adapters/index.js';

export type { ActionKind, PlannedAction } from './adapter.js';

export type WriteMode = 'regenerate' | 'scaffold-once' | 'create-once-by-pattern';

/**
 * Frontend target adapter, by registry name. The backend artifacts are
 * identical across targets; only the frontend output differs. Built in:
 *  - 'react'    (default): Zod TS module + a ResourcePage scaffold (udo-gen's own runtime).
 *  - 'autoform': Zod TS module + autoform `generated.ts` (regen) + `autoform-config.ts` (scaffold-once).
 * Further targets are added with registerFrontend() (see ./adapter.ts).
 */
export type FrontendTarget = 'react' | 'autoform' | (string & {});

export interface GenOptions {
  /** Laravel project root. Defaults to process.cwd(). */
  out: string;
  /**
   * Re-emit every generated-tier file, including the create migration and the
   * snapshot, which are otherwise written once. Scaffold-once files are never
   * touched by this - that is what makes it safe to run.
   */
  force?: boolean;
  /**
   * Overwrite scaffold-once files (Model.php, Controller.php, the page, the
   * lang file) with fresh scaffolds. Destroys hand-written code, so it is
   * deliberately separate from --force.
   */
  forceScaffold?: boolean;
  /** Report, never refuse, a create migration udo gen leaves alone (`udo check`; ArtifactContext.reportOnly). */
  reportOnly?: boolean;
  /** When true, do not write - just return the plan. */
  dryRun?: boolean;
  /** Used to make migration filenames deterministic in tests. */
  now?: () => Date;
  /** Frontend target adapter. Defaults to the config's `frontend.target`, else 'react'. */
  target?: FrontendTarget;
  /** Backend adapter. Defaults to the project config's `backend`, else 'laravel'. */
  backend?: string;
  /** Emit the React page. Defaults to the config's `frontend.reactPage`, else true. */
  reactPage?: boolean;
  /**
   * Emit the ResourcePage runtime (lib/udo-ui/resource-page.tsx). Defaults to
   * the config's `frontend.resourcePageRuntime`, else the resolved `reactPage`.
   */
  resourcePageRuntime?: boolean;
  /**
   * Root dir (relative to the project root) where frontend files are written.
   * Defaults to the config's `frontend.root`, else 'resources/js'. Set this to
   * match your stack's layout, e.g. 'frontend' or 'src'.
   */
  frontendRoot?: string;
  /**
   * Project-wide facts (route middleware, tenancy). Defaults to reading
   * `<out>/udo/config.json`; pass one explicitly to override.
   */
  config?: ProjectConfig;
  /**
   * The path of the UDO file being generated. A related model's UDO is looked
   * for beside it (and in `<out>/udo`), so `udo gen` sees an `ownedBy` added
   * to it since it was generated (see staleOwnershipMarkers).
   */
  source?: string;
}

/**
 * The filesystem helpers lent to artifacts and migrate hooks. Every write the
 * run makes (or would make, under dry-run) is remembered, so a later artifact
 * of the same run, a directory manifest above all, sees the directory as the
 * run leaves it, and a dry run plans exactly what a real one writes.
 */
export function createEmitHelpers(dryRun: boolean): EmitHelpers & { planned: ReadonlyMap<string, string> } {
  const planned = new Map<string, string>();
  const removed = new Set<string>();
  const made = new Set<string>();
  const read = (path: string): string | null => {
    const mine = planned.get(path);
    if (mine !== undefined) return mine;
    if (removed.has(path)) return null;
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  };
  return {
    planned,
    read,
    writeIfNeeded(path, contents) {
      const before = read(path);
      if (before === contents) return false;
      if (before === null) made.add(path);
      planned.set(path, contents);
      removed.delete(path);
      if (dryRun) return true;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, 'utf8');
      return true;
    },
    list(dir) {
      const names = new Set(existsSync(dir) ? readdirSync(dir) : []);
      for (const path of removed) if (dirname(path) === dir) names.delete(basename(path));
      for (const path of planned.keys()) if (dirname(path) === dir) names.add(basename(path));
      return [...names].sort();
    },
    wrote(path) {
      return planned.has(path);
    },
    created(path) {
      return made.has(path);
    },
    remove(path) {
      if (read(path) === null) return false;
      planned.delete(path);
      made.delete(path);
      removed.add(path);
      if (!dryRun) rmSync(path, { force: true });
      return true;
    },
  };
}

/** One artifact's actions in a plan, kept with the artifact that planned them. */
export interface ArtifactActions {
  artifact: Artifact;
  /** Which stage it ran in: the backend's or the frontend's. */
  side: 'backend' | 'frontend';
  actions: PlannedAction[];
}

/** Which stages of a run to plan; every one by default. */
export interface StageSelection {
  backend?: boolean;
  /** The frontend base and target artifacts (the per-document files). */
  frontendArtifacts?: boolean;
  /** The frontend finalize stage (the directory manifests). */
  frontendFinalize?: boolean;
}

/** The resolved adapters and context of a run, shared by `udo gen` and `udo check`. */
export interface RunSetup {
  backend: Adapter;
  frontend: FrontendAdapter;
  ctx: ArtifactContext;
}

/**
 * A UDO that is valid on its own but cannot be generated in this project (it
 * clashes with udo/config.json): reported against the UDO's file and a JSON
 * pointer into it, like a schema error.
 */
export class UdoDocumentError extends Error {
  constructor(
    readonly resource: string,
    readonly pointer: string,
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'UdoDocumentError';
  }
}

export function resolveRun(doc: UdoDocument, options: GenOptions): RunSetup {
  const root = resolve(options.out);
  const config = options.config ?? loadProjectConfig(root);
  const backend = requireBackend(resolveBackendName(options.backend, config));
  const settings = resolveFrontendSettings(options, config);
  const targetName = settings.target;
  const frontend = getFrontend(targetName);
  if (!frontend) {
    throw new Error(
      `Unknown frontend target '${targetName}'. Known: ${frontendNames().join(', ')}`,
    );
  }
  // The tenant key is the server's (WIRE 9.1), which only the config can say.
  const tenant = (doc.exclusive ?? []).length > 0 ? tenantColumn(doc, config) : null;
  if (tenant !== null) {
    (doc.exclusive ?? []).forEach((group, g) => {
      const i = group.columns.indexOf(tenant);
      if (i === -1) return;
      throw new UdoDocumentError(
        doc.resource,
        `/exclusive/${g}/columns/${i}`,
        `${doc.resource}: the tenant key '${tenant}' is set by the server, never by the client, so it cannot be in an exclusive group.`,
        `Take '${tenant}' out of the group.`,
      );
    });
  }
  const ctx: ArtifactContext = {
    doc,
    config,
    root,
    frontendDir: join(root, settings.frontendRoot),
    now: (options.now ?? (() => new Date()))(),
    force: options.force ?? false,
    forceScaffold: options.forceScaffold ?? false,
    ...(options.reportOnly ? { reportOnly: true } : {}),
    dryRun: options.dryRun ?? false,
    options: { reactPage: settings.reactPage, resourcePageRuntime: settings.resourcePageRuntime },
  };
  return { backend, frontend, ctx };
}

/**
 * Plan every stage of a run for one document, in order, through `helpers`.
 * A type-only description skips both backend stages, and each frontend
 * artifact runs only when its `appliesTo` admits the document.
 */
export async function planStages(
  setup: RunSetup,
  helpers: EmitHelpers,
  select: StageSelection = {},
): Promise<ArtifactActions[]> {
  const { backend, frontend, ctx } = setup;
  const withBackend = select.backend !== false && ctx.doc.typeOnly !== true;
  const stages: { side: 'backend' | 'frontend'; artifacts: Artifact[] | undefined; run: boolean }[] = [
    { side: 'backend', artifacts: backend.artifacts, run: withBackend },
    { side: 'frontend', artifacts: frontend.base?.artifacts, run: select.frontendArtifacts !== false },
    { side: 'frontend', artifacts: frontend.artifacts, run: select.frontendArtifacts !== false },
    { side: 'frontend', artifacts: frontend.base?.finalize, run: select.frontendFinalize !== false },
    { side: 'frontend', artifacts: frontend.finalize, run: select.frontendFinalize !== false },
    { side: 'backend', artifacts: backend.finalize, run: withBackend },
  ];

  const out: ArtifactActions[] = [];
  for (const stage of stages) {
    if (!stage.run) continue;
    for (const artifact of stage.artifacts ?? []) {
      if (stage.side === 'frontend' && !appliesToDoc(artifact, ctx.doc)) continue;
      out.push({ artifact, side: stage.side, actions: await emitArtifact(artifact, ctx, helpers) });
    }
  }
  return out;
}

/**
 * Plan (and, unless dry-run, write) every artifact of one document. All or
 * nothing: a real run first plans dry, and writes only when that planned
 * without an error.
 */
export async function planAndGenerate(
  doc: UdoDocument,
  options: GenOptions,
): Promise<PlannedAction[]> {
  if (!(options.dryRun ?? false)) {
    const dry = resolveRun(doc, { ...options, dryRun: true });
    await planStages(dry, createEmitHelpers(true));
  }
  const setup = resolveRun(doc, options);
  // Refused before anything is written: an owned related model whose generated code predates
  // the ownership marker would let another user's rows through (see staleOwnershipMarkers).
  const stale =
    doc.typeOnly === true
      ? []
      : staleOwnershipMarkers(doc, setup.ctx.root, setup.backend.name, undefined, { config: setup.ctx.config, source: options.source });
  if (stale.length > 0) throw new StaleOwnershipError(stale);
  const planned = await planStages(setup, createEmitHelpers(setup.ctx.dryRun));
  return planned.flatMap((p) => p.actions);
}

export interface MigrateOptions {
  /** Project root. */
  out: string;
  dryRun?: boolean;
  /** The migration clock. Defaults to now. */
  now?: () => Date;
  /** Backend adapter. Defaults to the project config's `backend`, else 'laravel'. */
  backend?: string;
  /** Defaults to reading `<out>/udo/config.json`. */
  config?: ProjectConfig;
  /**
   * The helpers to plan through. Share one set across the resources of a
   * batch so each sees the migrations the ones before it planned (under
   * --dry-run above all, when none reaches the disk).
   */
  helpers?: EmitHelpers;
}

/**
 * Plan (and, unless dry-run, write) the schema change for `udo migrate` by
 * handing the snapshot diff to the backend's `migrate` hook. The snapshot
 * itself is not written here; the caller writes it once this succeeds.
 */
export async function planMigration(
  current: UdoDocument,
  snapshot: UdoDocument,
  diff: UdoDiff,
  options: MigrateOptions,
): Promise<PlannedAction[]> {
  const root = resolve(options.out);
  const dryRun = options.dryRun ?? false;
  const config = options.config ?? loadProjectConfig(root);
  const backend = requireBackend(resolveBackendName(options.backend, config));
  if (!backend.migrate) {
    throw new Error(`The '${backend.name}' backend does not support \`udo migrate\` yet.`);
  }
  const ctx: ArtifactContext = {
    doc: current,
    config,
    root,
    frontendDir: join(root, 'resources/js'),
    now: (options.now ?? (() => new Date()))(),
    force: false,
    forceScaffold: false,
    dryRun,
    options: {},
  };
  return backend.migrate(ctx, snapshot, diff, options.helpers ?? createEmitHelpers(dryRun));
}

/**
 * Plan (and, unless dry-run, write) the alter migrations of a UDO's pivot
 * tables for `udo migrate` (docs/specs/01-pivot-tables.md): each changed
 * pivot is handed to the backend's `migrate` hook as a table of its own.
 */
export async function planPivotMigrations(
  changes: PivotChange[],
  options: MigrateOptions,
): Promise<PlannedAction[]> {
  const actions: PlannedAction[] = [];
  for (const change of changes) {
    actions.push(...(await planMigration(change.after, change.before, change.diff, options)));
  }
  return actions;
}

async function emitArtifact(
  artifact: Artifact,
  ctx: ArtifactContext,
  helpers: EmitHelpers,
): Promise<PlannedAction[]> {
  if (artifact.enabled && !artifact.enabled(ctx)) return [];
  if (artifact.mode === 'custom') return artifact.emit(ctx, helpers);

  const path = artifact.path(ctx);
  const optedOut = artifact.optOut?.(ctx) ?? null;
  if (optedOut !== null) {
    return [{ artifact: artifact.name, kind: 'SKIP-OPTED-OUT', path, reason: optedOut }];
  }

  const warned = artifact.warning?.(ctx);
  const warning = warned ? { warning: warned } : {};
  if (artifact.mode === 'scaffold-once' && existsSync(path) && !ctx.forceScaffold) {
    return [
      {
        artifact: artifact.name,
        kind: 'SKIP-EXISTS',
        path,
        reason: 'Scaffold-once file already exists. Pass --force-scaffold to overwrite.',
        ...warning,
      },
    ];
  }

  const contents = await artifact.render(ctx);
  const changed = helpers.writeIfNeeded(path, contents);
  return [{ artifact: artifact.name, kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path, contents, ...warning }];
}
