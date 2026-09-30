import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '../config.js';
import { loadProjectConfig } from '../config.js';
import type { UdoDocument } from '../types.js';
import {
  getBackend,
  getFrontend,
  frontendNames,
  type Artifact,
  type ArtifactContext,
  type EmitHelpers,
  type PlannedAction,
} from './adapter.js';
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
  /** When true, do not write - just return the plan. */
  dryRun?: boolean;
  /** Used to make migration filenames deterministic in tests. */
  now?: () => Date;
  /** Frontend target adapter. Defaults to 'react'. */
  target?: FrontendTarget;
  /** Backend adapter. Defaults to 'laravel'. */
  backend?: string;
  /** Emit the React page and its runtime. Defaults to true for compatibility. */
  reactPage?: boolean;
  /**
   * Root dir (relative to the project root) where frontend files are written.
   * Defaults to 'resources/js'. Set this to match your stack's layout, e.g.
   * 'frontend' or 'src'.
   */
  frontendRoot?: string;
  /**
   * Project-wide facts (route middleware, tenancy). Defaults to reading
   * `<out>/udo/config.json`; pass one explicitly to override.
   */
  config?: ProjectConfig;
}

function writeIfNeeded(path: string, contents: string, dryRun: boolean): boolean {
  if (existsSync(path) && readFileSync(path, 'utf8') === contents) return false;
  if (dryRun) return true;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf8');
  return true;
}

export async function planAndGenerate(
  doc: UdoDocument,
  options: GenOptions,
): Promise<PlannedAction[]> {
  const root = resolve(options.out);
  const dryRun = options.dryRun ?? false;
  const config = options.config ?? loadProjectConfig(root);

  const backendName = options.backend ?? 'laravel';
  const backend = getBackend(backendName);
  if (!backend) throw new Error(`Unknown backend adapter '${backendName}'.`);
  const targetName = options.target ?? 'react';
  const frontend = getFrontend(targetName);
  if (!frontend) {
    throw new Error(
      `Unknown frontend target '${targetName}'. Known: ${frontendNames().join(', ')}`,
    );
  }

  const ctx: ArtifactContext = {
    doc,
    config,
    root,
    frontendDir: join(root, options.frontendRoot ?? 'resources/js'),
    now: (options.now ?? (() => new Date()))(),
    force: options.force ?? false,
    forceScaffold: options.forceScaffold ?? false,
    dryRun,
    options: { reactPage: options.reactPage },
  };
  const helpers: EmitHelpers = {
    writeIfNeeded: (path, contents) => writeIfNeeded(path, contents, dryRun),
  };

  const stages: (Artifact[] | undefined)[] = [
    backend.artifacts,
    frontend.base?.artifacts,
    frontend.artifacts,
    frontend.base?.finalize,
    frontend.finalize,
    backend.finalize,
  ];

  const plan: PlannedAction[] = [];
  for (const stage of stages) {
    for (const artifact of stage ?? []) {
      plan.push(...(await emitArtifact(artifact, ctx, helpers)));
    }
  }
  return plan;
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

  if (artifact.mode === 'scaffold-once' && existsSync(path) && !ctx.forceScaffold) {
    return [
      {
        artifact: artifact.name,
        kind: 'SKIP-EXISTS',
        path,
        reason: 'Scaffold-once file already exists. Pass --force to overwrite.',
      },
    ];
  }

  const contents = await artifact.render(ctx);
  const changed = helpers.writeIfNeeded(path, contents);
  return [{ artifact: artifact.name, kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path, contents }];
}
