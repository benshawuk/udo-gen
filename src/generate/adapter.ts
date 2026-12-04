import type { ProjectConfig } from '../config.js';
import type { UdoDocument } from '../types.js';
import type { UdoDiff } from './migration-alter.js';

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
 * A type-only description (`typeOnly: true`) skips both backend stages, and
 * runs only the frontend artifacts whose `appliesTo` admits it (the module,
 * the wire types and the manifests).
 *
 * `udo check` plans the same stages dry, over a whole directory of UDOs, and
 * compares every artifact whose `check` is true against the disk.
 *
 * `udo migrate` is separate from a generation run: the CLI diffs the UDO
 * against its snapshot (backend-neutral, `diffUdo`) and hands the diff to the
 * backend's optional `migrate` hook, which plans the schema-change files.
 *
 * Register a new stack with `registerBackend()` / `registerFrontend()`; the
 * CLI's `--backend`, `--target` and `gen-preview --artifact` read the registry.
 *
 * Artifact names must be unique across every registered adapter, because
 * `gen-preview -a <name>` looks an artifact up by name alone. The `laravel`
 * backend and the frontend layers own the unprefixed names (`model-base`,
 * `ts-module`, ...). Every other backend prefixes its artifact names with its
 * language: `go-model`, `go-migration`, `rust-model`, `rust-routes`, and so on.
 */

export type ActionKind =
  | 'WRITE'
  | 'SKIP-EXISTS'
  | 'SKIP-UNCHANGED'
  | 'SKIP-OPTED-OUT'
  | 'SKIP-MIGRATION-PRESENT'
  /** A pivot migration waiting for a create migration of one of its two tables. */
  | 'SKIP-PIVOT-PENDING'
  /**
   * A pivot migration udo gen will not write until the UDO says `migration:
   * true` or `false`: a migration it cannot read mentions the table, or the
   * pivot would be dated before migrations an existing app has already run.
   */
  | 'SKIP-PIVOT-UNCONFIRMED'
  | 'PATCH'
  | 'SKIP-PATCH-PRESENT'
  /** A machine-owned file the UDO no longer calls for, removed (custom artifacts only). */
  | 'DELETE';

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
  /**
   * The document the create migration (and the snapshot written with it)
   * describes, when it is not `doc`: a batch leaves out a nullable foreign
   * key that closes a cycle, and adds it in a migration of its own once
   * every table of the cycle exists.
   */
  migrationDoc?: UdoDocument;
  /**
   * Plan without refusing over a create migration udo gen leaves alone (the
   * framework's or hand-written): it is reported as a skip. A batch's
   * settling pass (the migrations are settled by then) and `udo check`
   * (which warns about it) plan this way.
   */
  reportOnly?: boolean;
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
  /**
   * A file's contents as this run sees it: what an earlier artifact of the
   * run wrote (or would have written, under --dry-run and `udo check`), else
   * the disk; null when there is none.
   */
  read(path: string): string | null;
  /** The file names in a directory as this run sees it (planned writes included), sorted. */
  list(dir: string): string[];
  /**
   * Remove a file unless it is already absent (as this run sees it). Later
   * reads and listings of the run no longer see it; under --dry-run and
   * `udo check` the disk is left alone. Returns true when it (would have) removed one.
   */
  remove(path: string): boolean;
  /** Whether this run wrote (or, under --dry-run and `udo check`, would have written) the file. */
  wrote?(path: string): boolean;
  /** Whether this run made the file new (or would have): wrote it where there was none, a re-dated name included, never a rewrite in place. */
  created?(path: string): boolean;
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
  /** A warning the plan carries for this artifact whether it is written or skipped. */
  warning?(ctx: ArtifactContext): string | undefined;
  /**
   * Which documents the artifact runs for: 'resource' (a full UDO, the
   * default), 'typeOnly' (a type-only description) or 'both'. Backend stages
   * never run for a type-only description, whatever this says.
   */
  appliesTo?: 'resource' | 'typeOnly' | 'both';
  /**
   * Whether `udo check` compares this artifact's output with the disk.
   * Defaults to true for `regenerate`, false for `scaffold-once` and
   * `custom`. A custom artifact whose output is a function of the UDOs (a
   * manifest, a routes block, a registry) opts in; create-once migrations and
   * snapshots are history, not a function of the UDO, and stay out. The
   * pivot migrations opt in: one can appear without its UDO changing (when
   * another UDO is generated), so CI must hear of it.
   */
  check?: boolean;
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
  /**
   * Backends only: plan the schema change for `udo migrate`.
   *
   * Called once the CLI has parsed the UDO (`ctx.doc` is the current
   * document), read its snapshot and found a non-empty `diff`
   * (`diffUdo(snapshot, ctx.doc)`). Returns every file the change touches:
   * usually one new migration, plus any registry the framework needs patched
   * (a Go `migrations.go` list, a Rust `mod.rs`). Writes go through
   * `helpers.writeIfNeeded` so `--dry-run` writes nothing.
   *
   * The hook must not assume a reversible migration; a framework with
   * forward-only migrations simply emits no down step. A `warning` on an
   * action is printed after a real (non-dry) run, e.g. to flag changed fields
   * that need a hand-written ALTER. The shared snapshot
   * (`udo/.snapshots/{R}.snapshot.json`) is written by the CLI after the hook
   * succeeds, never by the hook. A backend without this hook makes
   * `udo migrate` fail with a clear error.
   */
  migrate?(
    ctx: ArtifactContext,
    snapshot: UdoDocument,
    diff: UdoDiff,
    helpers: EmitHelpers,
  ): PlannedAction[] | Promise<PlannedAction[]>;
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

/** The backend used when neither `--backend` nor `config.backend` names one. */
export const DEFAULT_BACKEND = 'laravel';

/**
 * Which backend a run uses: the explicit choice (`--backend`, or the
 * `backend` option of planAndGenerate), else the project config's `backend`,
 * else 'laravel'.
 */
export function resolveBackendName(explicit: string | undefined, config?: ProjectConfig): string {
  return explicit ?? config?.backend ?? DEFAULT_BACKEND;
}

/** The registered backend of that name, or an error that lists the known ones. */
export function requireBackend(name: string): Adapter {
  const backend = backends.get(name);
  if (!backend) {
    throw new Error(`Unknown backend '${name}'. Known backends: ${backendNames().join(', ')}`);
  }
  return backend;
}

export function frontendNames(): string[] {
  return [...frontends.keys()];
}

/**
 * Every artifact that can render on its own, by name, across all registered
 * adapters, for `gen-preview`. Shared base layers are listed once. Names are
 * globally unique (see the note at the top), so the order only matters for
 * listing; `preferBackend` puts that backend's artifacts first.
 */
export function previewableArtifacts(preferBackend?: string): Map<string, Artifact> {
  const seen = new Map<string, Artifact>();
  const add = (adapter: Adapter | undefined) => {
    if (!adapter) return;
    for (const a of [...adapter.artifacts, ...(adapter.finalize ?? [])]) {
      if (a.render && !seen.has(a.name)) seen.set(a.name, a);
    }
  };
  if (preferBackend !== undefined) add(backends.get(preferBackend));
  for (const b of backends.values()) add(b);
  for (const f of frontends.values()) {
    add(f.base);
    add(f);
  }
  return seen;
}

/** Whether an artifact runs for a document, by its `appliesTo` and the document's `typeOnly`. */
export function appliesToDoc(artifact: Artifact, doc: UdoDocument): boolean {
  const applies = artifact.appliesTo ?? 'resource';
  if (applies === 'both') return true;
  return doc.typeOnly === true ? applies === 'typeOnly' : applies === 'resource';
}

/** Whether `udo check` compares an artifact: its `check`, else true only for `regenerate`. */
export function checkedArtifact(artifact: Artifact): boolean {
  return artifact.check ?? artifact.mode === 'regenerate';
}

/**
 * The warning for resource-field hooks still as udo gen scaffolded them:
 * each stub fails the request until it returns a value, so every endpoint
 * that sends the resource answers 500 meanwhile (it builds, so nothing else
 * says so). `file` is the hooks file, relative to the project root.
 */
export function unwrittenHooksWarning(resource: string, file: string, hooks: string[]): string | undefined {
  if (hooks.length === 0) return undefined;
  const one = hooks.length === 1;
  return (
    `${resource}: ${file}: ${hooks.join(', ')} ${one ? 'is' : 'are'} not written yet, so every ${resource} endpoint ` +
    `fails (500) until ${one ? 'it returns its value' : 'each returns its value'}. Write ${one ? 'it' : 'them'} before testing the API.`
  );
}
