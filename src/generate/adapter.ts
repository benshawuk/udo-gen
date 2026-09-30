import type { ProjectConfig } from '../config.js';
import type { UdoDocument } from '../types.js';

/**
 * The adapter interface: how a target stack plugs into `udo gen`.
 *
 * An adapter is an ordered list of artifacts. Each artifact renders one output
 * file from the parsed UDO (usually through an Eta template in `templates/`)
 * and declares how it is written. The orchestrator in `index.ts` owns every
 * filesystem decision (idempotence, scaffold-once, --force, --dry-run), so an
 * adapter never touches the disk itself unless it is a `custom` artifact.
 *
 * A generation run is:
 *
 *   backend.artifacts
 *   frontend.base.artifacts      (the shared TS layer, when the target has one)
 *   frontend.artifacts
 *   frontend.base.finalize       (manifests built from what was just written)
 *   backend.finalize             (e.g. route registration)
 *
 * Register a new stack with `registerBackend()` / `registerFrontend()`; the
 * CLI's `--target` and `gen-preview --artifact` read the registry.
 */

export type ActionKind =
  | 'WRITE'
  | 'SKIP-EXISTS'
  | 'SKIP-UNCHANGED'
  | 'SKIP-OPTED-OUT'
  | 'SKIP-MIGRATION-PRESENT'
  | 'PATCH'
  | 'SKIP-PATCH-PRESENT';

export interface PlannedAction {
  artifact: string;
  kind: ActionKind;
  path: string;
  contents?: string;
  reason?: string;
  /** Something the caller should be told even though the action succeeded. */
  warning?: string;
}

/** Everything an artifact may read. Paths are absolute. */
export interface ArtifactContext {
  doc: UdoDocument;
  config: ProjectConfig;
  /** Project root. */
  root: string;
  /** Absolute frontend root (`<root>/<frontendRoot>`). */
  frontendDir: string;
  /** The generation clock, fixed for the whole run. */
  now: Date;
  force: boolean;
  forceScaffold: boolean;
  dryRun: boolean;
  /** Target-specific switches, e.g. `reactPage: false`. */
  options: Readonly<Record<string, unknown>>;
}

/** Filesystem helpers the orchestrator lends to `custom` artifacts. */
export interface EmitHelpers {
  /** Write unless the file already holds exactly these contents. Returns true when it (would have) changed. */
  writeIfNeeded(path: string, contents: string): boolean;
}

interface ArtifactBase {
  /** Stable artifact name, shown in plans and accepted by `gen-preview -a`. */
  name: string;
  /** Rendered contents for `gen-preview`, and for regenerate/scaffold-once writes. */
  render?(ctx: ArtifactContext): string | Promise<string>;
  /**
   * False leaves the artifact out of the plan entirely (e.g. `--no-react-page`).
   * Defaults to true.
   */
  enabled?(ctx: ArtifactContext): boolean;
}

/** Rewritten on every run; identical contents are reported SKIP-UNCHANGED. */
export interface RegeneratedArtifact extends ArtifactBase {
  mode: 'regenerate';
  path(ctx: ArtifactContext): string;
  render(ctx: ArtifactContext): string | Promise<string>;
  /** A reason string opts the artifact out (reported SKIP-OPTED-OUT at `path`). */
  optOut?(ctx: ArtifactContext): string | null;
}

/** Written once, then owned by the developer. Overwritten only by --force-scaffold. */
export interface ScaffoldArtifact extends ArtifactBase {
  mode: 'scaffold-once';
  path(ctx: ArtifactContext): string;
  render(ctx: ArtifactContext): string | Promise<string>;
  optOut?(ctx: ArtifactContext): string | null;
}

/**
 * Anything that is not a plain file write: create-once migrations, manifests
 * built from a directory, patches into a shared file. The artifact plans its
 * own actions, using `helpers` for writes so --dry-run keeps working.
 */
export interface CustomArtifact extends ArtifactBase {
  mode: 'custom';
  emit(ctx: ArtifactContext, helpers: EmitHelpers): PlannedAction[] | Promise<PlannedAction[]>;
}

export type Artifact = RegeneratedArtifact | ScaffoldArtifact | CustomArtifact;

export interface Adapter {
  /** Registry key, e.g. 'laravel', 'react'. */
  name: string;
  description?: string;
  artifacts: Artifact[];
  /** Run after every frontend artifact of the run (manifests, route patches). */
  finalize?: Artifact[];
}

export interface FrontendAdapter extends Adapter {
  /** A shared layer run before this adapter's own artifacts, e.g. the TS module + URPC core. */
  base?: Adapter;
}

const backends = new Map<string, Adapter>();
const frontends = new Map<string, FrontendAdapter>();

export function registerBackend(adapter: Adapter): void {
  backends.set(adapter.name, adapter);
}

export function registerFrontend(adapter: FrontendAdapter): void {
  frontends.set(adapter.name, adapter);
}

export function getBackend(name: string): Adapter | undefined {
  return backends.get(name);
}

export function getFrontend(name: string): FrontendAdapter | undefined {
  return frontends.get(name);
}

export function backendNames(): string[] {
  return [...backends.keys()];
}

export function frontendNames(): string[] {
  return [...frontends.keys()];
}

/**
 * Every artifact that can render on its own, by name, across all registered
 * adapters, for `gen-preview`. Shared base layers are listed once.
 */
export function previewableArtifacts(): Map<string, Artifact> {
  const seen = new Map<string, Artifact>();
  const add = (adapter: Adapter | undefined) => {
    if (!adapter) return;
    for (const a of [...adapter.artifacts, ...(adapter.finalize ?? [])]) {
      if (a.render && !seen.has(a.name)) seen.set(a.name, a);
    }
  };
  for (const b of backends.values()) add(b);
  for (const f of frontends.values()) {
    add(f.base);
    add(f);
  }
  return seen;
}
