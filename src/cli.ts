#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import kleur from 'kleur';
import { gudoSetupHint } from './generate/go/names.js';
import { NO_MIDDLEWARE_WARNING as GO_NO_MIDDLEWARE } from './generate/go/routes.js';
import { NO_MIDDLEWARE_WARNING as LARAVEL_NO_MIDDLEWARE } from './generate/routes.js';
import { parseUdoFile } from './parse.js';
import { documentWarnings } from './authoring/result.js';
import { dottedEagerLoadWarnings } from './utils/eager-load.js';
import { loadProjectConfig, publicApiWarning, resolveFrontendSettings, type ProjectConfig } from './config.js';
import { createEmitHelpers, planAndGenerate, planMigration, planPivotMigrations, UdoDocumentError, type PlannedAction } from './generate/index.js';
import {
  backendNames,
  frontendNames,
  previewableArtifacts,
  requireBackend,
  resolveBackendName,
  type Adapter,
  type ArtifactContext,
} from './generate/adapter.js';
import { diffUdo, type UdoDiff } from './generate/migration-alter.js';
import { MigrationOrderError } from './generate/migration-order.js';
import { planPivotBatch, snapshotAfter, snapshotWithoutMigration } from './generate/pivot-migrate.js';
import { StaleOwnershipError } from './generate/ownership.js';
import { readSnapshot, writeSnapshot } from './generate/snapshot.js';
import { CheckInputError, checkProject } from './generate/check.js';
import {
  BatchWriteError,
  dependencyOrder,
  DependencyCycleError,
  loadUdos,
  pendingSchemaChange,
  planAndGenerateMany,
  cycleWithSiblings,
  type LoadedUdo,
} from './generate/batch.js';
import {
  displayPath,
  formatDiagnostic,
  parseFailureDiagnostics,
  plainDiagnostic,
  type Diagnostic,
} from './diagnostics.js';
import { runInit, INIT_BACKENDS, type InitDatabase } from './init.js';
import { dirname, relative, join, resolve } from 'node:path';
import { existsSync, statSync, writeSync } from 'node:fs';

const program = new Command();

const BACKEND_HELP = () =>
  `Backend adapter: ${backendNames().join(', ')} (default: udo/config.json "backend", else laravel)`;

/**
 * Write all of `text` to stdout before returning. The JSON report is followed
 * by process.exit, and a write to a pipe is asynchronous on macOS, so a large
 * report could otherwise be cut short.
 */
function writeStdoutSync(text: string): void {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(1, buffer, offset);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
    }
  }
}

/** The version of the `--json` report shape. Bumped only on a breaking change. */
const REPORT_VERSION = 1;

/** One file a command wrote, would write, left alone, or found stale. */
interface FileReport {
  /** Relative to the project root. */
  path: string;
  /** WRITE, PATCH, DELETE, SKIP-*, or for check STALE, ORPHAN, MISSING; for init CREATE, UPDATE, UNCHANGED, SKIP. */
  action: string;
  artifact?: string;
  resource?: string;
  /** Why the action is what it is: why a file was skipped, re-emitted or is stale. */
  reason?: string;
  /** init only: what the file is for. */
  what?: string;
  diff?: string;
}

interface WarningReport {
  message: string;
  resource?: string;
  file?: string;
}

/** What `--json` prints: one object, the same top-level keys for every command. */
interface Report {
  udo: number;
  command: string;
  ok: boolean;
  exitCode: number;
  dryRun?: boolean;
  backend?: string;
  root?: string;
  /** The resources the command covered, in the order it handled them. */
  resources?: { resource: string; file: string | null; notes?: string[] }[];
  files: FileReport[];
  warnings: WarningReport[];
  errors: Diagnostic[];
  [extra: string]: unknown;
}

/**
 * Output for one command run. In text mode lines go straight to the terminal;
 * with `--json` nothing is printed until `finish`, which writes the report as
 * one JSON object on stdout.
 */
class Output {
  readonly report: Report;
  constructor(
    readonly json: boolean,
    command: string,
  ) {
    this.report = { udo: REPORT_VERSION, command, ok: true, exitCode: 0, files: [], warnings: [], errors: [] };
  }
  log(text: string): void {
    if (!this.json) console.log(text);
  }
  err(text: string): void {
    if (!this.json) console.error(text);
  }
  warn(message: string, extra: { resource?: string; file?: string } = {}): void {
    if (this.report.warnings.some((w) => w.message === message)) return;
    this.report.warnings.push({ message, ...extra });
    this.log(`${kleur.yellow('!')} ${message}`);
  }
  /** Record errors and print them (text mode: on stderr, each with its fix). */
  errors(diagnostics: Diagnostic[], heading?: string, headingNamesFile = false): void {
    this.report.errors.push(...diagnostics);
    if (this.json) return;
    if (heading) console.error(heading);
    for (const d of diagnostics) {
      console.error(`  ${kleur.red('•')} ${headingNamesFile ? formatDiagnostic({ ...d, file: null }) : formatDiagnostic(d)}`);
      if (d.hint) console.error(`    ${kleur.dim('fix:')} ${d.hint}`);
    }
  }
  /** Print the JSON report (with `--json`) and exit with the code. */
  finish(code: number): never {
    this.report.exitCode = code;
    this.report.ok = code === 0;
    if (this.json) {
      // A stable key order: the fixed keys first, the command's own after.
      const { udo, command, ok, exitCode, files, warnings, errors, ...rest } = this.report;
      const head = { udo, command, ok, exitCode };
      const ordered = { ...head, ...rest, files, warnings, errors };
      writeStdoutSync(`${JSON.stringify(ordered, null, 2)}\n`);
    }
    process.exit(code);
  }
  /** Stop with a single error (exit 2 for bad usage or config, 1 for an invalid UDO). */
  fail(code: number, stage: string, message: string, hint?: string): never {
    const d = plainDiagnostic(stage, message, { hint: hint ?? null });
    this.report.errors.push(d);
    if (!this.json) {
      console.error(`${kleur.red('✗')} ${message}`);
      if (d.hint) console.error(`  ${kleur.dim('fix:')} ${d.hint}`);
    }
    return this.finish(code);
  }
}

function loadConfigOrFail(out: Output, root: string): ProjectConfig {
  try {
    return loadProjectConfig(root);
  } catch (e) {
    return out.fail(2, 'config', e instanceof Error ? e.message : String(e));
  }
}

/** The backend for this run, or exit 2 with the list of known backends. */
function backendOrFail(out: Output, flag: string | undefined, config: ProjectConfig): Adapter {
  try {
    return requireBackend(resolveBackendName(flag, config));
  } catch (e) {
    return out.fail(2, 'config', e instanceof Error ? e.message : String(e));
  }
}

/**
 * The backend `udo validate` warns for: the flag, else udo/config.json's when it loads. A UDO is
 * valid whatever the config says, so a config that does not load only leaves the default.
 */
function validateBackend(out: Output, flag: string | undefined, root: string): string {
  if (flag !== undefined) return backendOrFail(out, flag, {}).name;
  try {
    return resolveBackendName(undefined, loadProjectConfig(root));
  } catch {
    return resolveBackendName(undefined);
  }
}

/** Whether a list of paths is the classic single-file run (exactly one existing file). */
function isSingleFile(paths: string[]): boolean {
  if (paths.length !== 1) return false;
  const p = resolve(paths[0]!);
  return existsSync(p) && statSync(p).isFile();
}

/** Parse every UDO the paths name, or stop with every problem (exit 1, nothing written). */
function loadOrFail(out: Output, paths: string[], what: string): { docs: LoadedUdo[]; directory: boolean } {
  const loaded = loadUdos(paths);
  if (loaded.problems.length > 0) {
    out.errors(loaded.problems, `${kleur.red('✗')} ${kleur.bold('Invalid input')}: fix these before ${what} (nothing was written).`);
    out.finish(1);
  }
  return loaded;
}

/** Whether this run reports as JSON: decided from argv, so a usage error commander raises reports as JSON too. */
const JSON_MODE = process.argv.includes('--json');

// Usage errors (a missing argument, an unknown option) come back here as a
// CommanderError instead of exiting, so they exit 2 and, with --json, report
// as one JSON object like every other failure.
program.exitOverride();
program.configureOutput({
  writeErr: (text) => {
    if (!JSON_MODE) process.stderr.write(text);
  },
});

program
  .name('udo')
  .description('Schema-first code generator for Laravel (PHP, Go, Rust) + React from a Unified Data Object.')
  .version('0.0.1');

program
  .command('validate <paths...>')
  .description(
    'Parse UDO files (.udo.json JSONC, .pudo.php PHP, .gudo.go Go or .rudo.rs Rust; a file, a directory, a glob or several) and validate them against the v1 schema.',
  )
  .option(
    '-o, --out <dir>',
    'Project root, read for the create migrations that already exist (default: the UDO directory\'s parent when it holds database/ or udo/config.json, else cwd)',
  )
  .option('--backend <name>', `${BACKEND_HELP()}; only warnings depend on it`)
  .option('--json', 'Print one JSON report on stdout instead of text', false)
  .action((paths: string[], options: { json: boolean; out?: string; backend?: string }) => {
    const out: Output = new Output(options.json, 'validate');
    const root = options.out !== undefined ? resolve(options.out) : projectRootOf(paths);
    const backend = validateBackend(out, options.backend, root);
    const loaded = loadUdos(paths);
    const docs: LoadedUdo[] = [];
    out.report.resources = [];
    // Each file is reported on its own, valid or not, so one run lists every problem.
    for (const problem of loaded.problems.filter((p) => p.file === null)) out.errors([problem]);
    const failedFiles = new Set(loaded.problems.filter((p) => p.file !== null).map((p) => p.file));
    for (const { path, doc, notes } of loaded.docs) {
      const file = path ? displayPath(path) : null;
      if (file !== null && failedFiles.has(file)) continue;
      docs.push({ path, doc });
      out.report.resources.push({ resource: doc.resource, file, ...(notes && notes.length > 0 ? { notes } : {}) });
      out.log(`${kleur.green('✓')} ${kleur.bold(doc.resource)} - valid (${path})`);
      const fieldCount = Object.keys(doc.fields).length;
      const relCount = Object.keys(doc.relationships ?? {}).length;
      out.log(`  ${kleur.dim(`${fieldCount} field(s), ${relCount} relationship(s)`)}`);
      for (const warning of [...documentWarnings(doc), ...dottedEagerLoadWarnings(doc, backend)]) {
        out.warn(warning, { resource: doc.resource, ...(file ? { file } : {}) });
      }
      for (const note of notes ?? []) out.log(`  ${kleur.dim(note)}`);
    }
    const byFile = new Map<string, Diagnostic[]>();
    for (const p of loaded.problems.filter((p) => p.file !== null)) {
      byFile.set(p.file!, [...(byFile.get(p.file!) ?? []), p]);
    }
    for (const [file, problems] of byFile) {
      out.errors(problems, `${kleur.red('✗')} ${kleur.bold('Invalid UDO')} (${kleur.dim(problems[0]!.stage)}): ${file}`, true);
    }
    if (docs.length > 1) {
      try {
        dependencyOrder(docs, { root });
      } catch (e) {
        if (!(e instanceof DependencyCycleError)) throw e;
        out.errors([plainDiagnostic('order', e.message)], `${kleur.red('✗')} ${kleur.bold('Cannot be generated in one run')}:`);
      }
    }
    out.finish(out.report.errors.length > 0 ? 1 : 0);
  });

program
  .command('gen-preview <path>')
  .description('Render one artifact to stdout for a validated UDO. Proves the template path end-to-end.')
  .option('-a, --artifact <name>', 'Artifact to render', 'model-base')
  .option('-o, --out <dir>', 'Project root, read for udo/config.json', process.cwd())
  .option('--backend <name>', BACKEND_HELP())
  .action(async (path: string, options: { artifact: string; out: string; backend?: string }) => {
    const out: Output = new Output(false, 'gen-preview');
    const result = parseUdoFile(path);
    if (!result.ok) {
      out.errors(parseFailureDiagnostics(result), `${kleur.red('✗')} UDO is invalid; fix errors before previewing: ${displayPath(result.filePath)}`, true);
      out.finish(1);
    }

    const config = loadConfigOrFail(out, options.out);
    const backend = backendOrFail(out, options.backend, config);
    const artifacts = previewableArtifacts(backend.name);
    const artifact = artifacts.get(options.artifact);
    if (!artifact?.render) {
      out.fail(2, 'usage', `Unknown artifact '${options.artifact}'. Known: ${[...artifacts.keys()].join(', ')}`);
    }
    const root = resolve(options.out);
    const ctx: ArtifactContext = {
      doc: result.document,
      config,
      root,
      frontendDir: join(root, resolveFrontendSettings({}, config).frontendRoot),
      now: new Date(),
      force: false,
      forceScaffold: false,
      dryRun: true,
      options: {},
    };
    process.stdout.write(await artifact!.render!(ctx));
  });

/**
 * The project a UDO path belongs to, for a command without `-o`: the parent
 * of the UDO directory when it looks like a project root (it holds database/
 * or udo/config.json), else the directory udo runs in.
 */
function projectRootOf(paths: string[]): string {
  const first = resolve(paths[0] ?? '.');
  const udoDir = existsSync(first) && statSync(first).isDirectory() ? first : dirname(first);
  const candidate = dirname(udoDir);
  return existsSync(join(candidate, 'database')) || existsSync(join(candidate, 'udo', 'config.json')) ? candidate : process.cwd();
}

interface GenFlags {
  out: string;
  dryRun: boolean;
  force: boolean;
  forceScaffold: boolean;
  target?: string;
  backend?: string;
  reactPage?: boolean;
  resourcePageRuntime?: boolean;
  frontendRoot?: string;
  json: boolean;
}

program
  .command('gen <paths...>')
  .description(
    'Generate every artifact for UDOs into the project. Takes a file, a directory (its top level), a glob or several paths; a batch runs in foreign-key order.',
  )
  .option('-o, --out <dir>', 'Project root (defaults to cwd)', process.cwd())
  .option('--dry-run', 'Print the plan without writing files', false)
  .option(
    '--force',
    'Re-emit every generated-tier file, including the create migration and snapshot. Never touches scaffold-once files.',
    false,
  )
  .option(
    '--force-scaffold',
    'Also overwrite scaffold-once files (Model.php, Controller.php, page, lang). DESTROYS hand-written code.',
    false,
  )
  .option('--target <target>', `Frontend target: ${frontendNames().join(', ')} (default: udo/config.json frontend.target, else react)`)
  .option('--backend <name>', BACKEND_HELP())
  .option('--react-page', 'Write the React page scaffold (default: udo/config.json frontend.reactPage, else on)')
  .option('--no-react-page', 'Skip the React page scaffold (and the ResourcePage runtime unless --resource-page-runtime)')
  .option('--resource-page-runtime', 'Write lib/udo-ui/resource-page.tsx (default: follows the page setting)')
  .option('--no-resource-page-runtime', 'Skip lib/udo-ui/resource-page.tsx')
  .option(
    '--frontend-root <dir>',
    "Root dir for frontend files, relative to project root (default: udo/config.json frontend.root, else 'resources/js')",
  )
  .option('--json', 'Print one JSON report on stdout instead of text', false)
  .action(async (paths: string[], options: GenFlags) => {
    const out: Output = new Output(options.json, 'gen');
    out.report.dryRun = options.dryRun;
    out.report.root = resolve(options.out);
    const config = loadConfigOrFail(out, options.out);
    const settings = resolveFrontendSettings(options, config);
    if (!frontendNames().includes(settings.target)) {
      out.fail(
        2,
        'config',
        `Unknown ${options.target !== undefined ? '--target' : 'frontend.target'} '${settings.target}'. Known: ${frontendNames().join(', ')}`,
      );
    }
    const backend = backendOrFail(out, options.backend, config);
    out.report.backend = backend.name;

    const genOptions = {
      out: options.out,
      dryRun: options.dryRun,
      force: options.force,
      forceScaffold: options.forceScaffold,
      target: settings.target,
      backend: backend.name,
      reactPage: settings.reactPage,
      resourcePageRuntime: settings.resourcePageRuntime,
      frontendRoot: settings.frontendRoot,
      config,
    };
    const header = options.dryRun
      ? `${kleur.yellow('●')} ${kleur.bold('Plan (no files written)')} - out=${kleur.dim(options.out)}`
      : `${kleur.green('●')} ${kleur.bold('Generated')} - out=${kleur.dim(options.out)}`;
    const record = (action: PlannedAction, resource: string | undefined, indent: string) => {
      const rel = relative(options.out, action.path);
      out.report.files.push({
        path: rel,
        action: action.kind,
        artifact: action.artifact,
        ...(resource ? { resource } : {}),
        ...(action.reason ? { reason: action.reason } : {}),
      });
      out.log(`${indent}${labelFor(action)}  ${rel}`);
      if (action.reason) out.log(`${indent}  ${kleur.dim(action.reason)}`);
    };
    const generationFailed = (e: unknown): never => {
      if (e instanceof UdoDocumentError) {
        const file = docs.find((d) => d.doc.resource === e.resource)?.path ?? null;
        out.errors(
          [plainDiagnostic('schema', e.message, { file, path: e.pointer, hint: `${e.hint} Nothing was written.` })],
          `${kleur.red('✗')} ${kleur.bold('Cannot generate')} (nothing was written):`,
        );
        return out.finish(1);
      }
      if (e instanceof StaleOwnershipError) {
        // A related model's generated code predates its ownership marker: each relation, with the model to regenerate first.
        out.errors(
          e.problems.map((p) =>
            plainDiagnostic('generate', p.message, {
              file: docs.find((d) => d.doc.resource === p.resource)?.path ?? null,
              path: `/relationships/${p.relation}`,
              hint: `${p.hint} Nothing was written.`,
            }),
          ),
          `${kleur.red('✗')} ${kleur.bold('Cannot generate')} (nothing was written):`,
        );
        return out.finish(1);
      }
      if (e instanceof MigrationOrderError && e.hint) {
        // About one UDO's create migration (the message names the migration): name the UDO, with the way out as the fix.
        const file = docs.find((d) => d.doc.resource === e.resource)?.path ?? null;
        out.errors(
          [plainDiagnostic('generate', e.problem, { file, hint: `${e.hint} Nothing was written.` })],
          `${kleur.red('✗')} ${kleur.bold('Cannot generate')} (nothing was written):`,
        );
        return out.finish(1);
      }
      return out.fail(1, 'generate', e instanceof Error ? e.message : String(e), 'Nothing was written; fix the cause and run udo gen again.');
    };
    /** One summary shape for every gen: WRITE, PATCH and DELETE are written; unchanged files and present patches are unchanged. */
    const summarise = (all: PlannedAction[], resources: number) => {
      const written = all.filter((p) => p.kind === 'WRITE' || p.kind === 'PATCH' || p.kind === 'DELETE').length;
      const unchanged = all.filter((p) => p.kind === 'SKIP-UNCHANGED' || p.kind === 'SKIP-PATCH-PRESENT').length;
      const skipped = all.length - written - unchanged;
      out.report.summary = { resources, written, unchanged, skipped };
      out.log(
        kleur.dim(`  ${resources} resource${resources === 1 ? '' : 's'}: ${written} written, ${unchanged} unchanged, ${skipped} skipped`) +
          (options.dryRun ? kleur.dim(' (dry-run)') : ''),
      );
    };

    let docs: LoadedUdo[] = [];
    const udoArg = paths.length === 1 ? paths[0]! : 'udo/';
    /** An action's warning, unless it is the routes' "no middleware group" one, which the public-API warning says better. */
    const warnAction = (action: PlannedAction, resource?: string) => {
      if (!action.warning) return;
      const routes = action.warning === LARAVEL_NO_MIDDLEWARE || action.warning === GO_NO_MIDDLEWARE;
      if (routes && publicApiWarning(config, backend.name, docs.map((d) => d.doc))) return;
      out.warn(action.warning, resource ? { resource } : undefined);
    };
    if (isSingleFile(paths)) {
      // One file: exactly the classic single run.
      const result = parseUdoFile(paths[0]!);
      if (!result.ok) {
        out.errors(parseFailureDiagnostics(result), `${kleur.red('✗')} UDO is invalid; fix errors before generating: ${displayPath(result.filePath)}`, true);
        out.finish(1);
      }
      docs = [{ path: result.filePath, doc: result.document }];
      const cycle = cycleWithSiblings(resolve(options.out), result.document, resolve(result.filePath));
      if (cycle) out.fail(1, 'order', cycle, 'Nothing was written. Run udo gen on the directory.');
      let plan: PlannedAction[];
      try {
        plan = await planAndGenerate(result.document, { ...genOptions, source: result.filePath });
      } catch (e) {
        return generationFailed(e);
      }
      out.report.resources = [{ resource: result.document.resource, file: displayPath(result.filePath) }];
      out.log(header);
      for (const action of plan) record(action, result.document.resource, '  ');
      summarise(plan, 1);
      for (const action of plan) warnAction(action, result.document.resource);
    } else {
      docs = loadOrFail(out, paths, 'generating').docs;
      let batch;
      try {
        batch = await planAndGenerateMany(docs, genOptions);
      } catch (e) {
        if (e instanceof DependencyCycleError) {
          out.errors([plainDiagnostic('order', e.message)], `${kleur.red('✗')} ${kleur.bold('Cannot generate')} (nothing was written):`);
          out.finish(1);
        }
        if (e instanceof BatchWriteError) {
          // The dry pass planned the batch without an error, so something
          // changed on disk while it was written: say exactly what was.
          const done = e.written.filter((r) => r.actions.some((a) => a.kind === 'WRITE' || a.kind === 'PATCH' || a.kind === 'DELETE'));
          for (const r of e.written) {
            for (const action of r.actions) if (action.kind === 'WRITE' || action.kind === 'PATCH' || action.kind === 'DELETE') record(action, r.resource, '  ');
          }
          return out.fail(
            1,
            'generate',
            `${e.resource}: ${e.message}`,
            done.length > 0
              ? `${done.map((r) => r.resource).join(', ')} ${done.length === 1 ? 'was' : 'were'} written before it failed (see files); the manifests were not. Fix the cause and run udo gen ${udoArg} again.`
              : `Nothing was written; fix the cause and run udo gen ${udoArg} again.`,
          );
        }
        return generationFailed(e);
      }
      out.report.resources = batch.resources.map((r) => ({ resource: r.resource, file: r.path ? displayPath(r.path) : null }));
      out.log(header);
      const all: PlannedAction[] = [];
      for (const r of batch.resources) {
        out.log(`  ${kleur.bold(r.resource)}${r.path ? kleur.dim(` (${displayPath(r.path)})`) : ''}`);
        for (const action of r.actions) record(action, r.resource, '    ');
        all.push(...r.actions);
      }
      for (const r of batch.deferred) {
        out.log(`  ${kleur.bold(r.resource)} ${kleur.dim('(the key left out to break a foreign-key cycle)')}`);
        for (const action of r.actions) record(action, r.resource, '    ');
        all.push(...r.actions);
      }
      if (batch.finalize.length > 0) {
        out.log(`  ${kleur.bold('Manifests')}`);
        for (const action of batch.finalize) record(action, undefined, '    ');
        all.push(...batch.finalize);
      }
      summarise(all, batch.resources.length);
      for (const r of [...batch.resources, ...batch.deferred]) {
        for (const action of r.actions) warnAction(action, r.resource);
      }
      for (const action of batch.finalize) warnAction(action);
    }

    for (const { path, doc } of docs) {
      for (const warning of documentWarnings(doc)) out.warn(warning, { resource: doc.resource, ...(path ? { file: displayPath(path) } : {}) });
      const pending = pendingSchemaChange(resolve(options.out), doc, udoArg);
      if (pending) out.warn(pending, { resource: doc.resource });
    }
    if (backend.name === 'laravel-go') {
      const hint = gudoSetupHint(options.out, docs[0]?.path ?? paths[0]!);
      if (hint) out.warn(`${hint} \`udo init\` adds them.`);
    }
    const open = publicApiWarning(config, backend.name, docs.map((d) => d.doc));
    if (open) out.warn(open);
    out.finish(0);
  });

function labelFor(action: PlannedAction): string {
  switch (action.kind) {
    case 'WRITE':
      return kleur.green('WRITE     ');
    case 'PATCH':
      return kleur.cyan('PATCH     ');
    case 'SKIP-EXISTS':
      return kleur.yellow('SKIP-EXIST');
    case 'SKIP-UNCHANGED':
      return kleur.dim('UNCHANGED ');
    case 'SKIP-OPTED-OUT':
      return kleur.dim('SKIP-OPT  ');
    case 'SKIP-MIGRATION-PRESENT':
      return kleur.dim('SKIP-MIGR ');
    case 'SKIP-PATCH-PRESENT':
      return kleur.dim('SKIP-PATCH');
    case 'SKIP-PIVOT-PENDING':
      return kleur.yellow('SKIP-PIVOT');
    case 'SKIP-PIVOT-UNCONFIRMED':
      return kleur.yellow('SKIP-PIVOT');
    case 'DELETE':
      return kleur.red('DELETE    ');
  }
}

/** One resource's pending schema change, as `udo migrate --json` reports it. */
function diffReport(resource: string, diff: UdoDiff) {
  return {
    resource,
    added: diff.added.map((a) => ({ name: a.name, type: a.field.type })),
    renamed: diff.renamed.map((r) => ({ from: r.from, to: r.to })),
    removed: diff.removed.map((r) => r.name),
    changed: diff.changed.map((c) => ({ name: c.name, properties: c.changes.map((cc) => cc.property) })),
  };
}

function printDiff(out: Output, resource: string, diff: UdoDiff): void {
  out.log(`${kleur.bold(resource)} - pending changes:`);
  for (const a of diff.added) out.log(`  ${kleur.green('+ ADD ')} ${a.name} (${a.field.type})`);
  for (const r of diff.renamed) out.log(`  ${kleur.cyan('~ MOVE')} ${r.from} -> ${r.to}`);
  for (const r of diff.removed) out.log(`  ${kleur.red('- DROP')} ${r.name}`);
  for (const c of diff.changed) {
    const props = c.changes.map((cc) => cc.property).join(', ');
    out.log(`  ${kleur.yellow('~ WARN')} ${c.name} (${props}) - manual ALTER required`);
  }
}

program
  .command('migrate <paths...>')
  .description(
    "Diff UDOs against their snapshots and emit the backend's schema-change migrations. Takes a file, a directory, a glob or several paths; a batch runs in foreign-key order.",
  )
  .option('-o, --out <dir>', 'Project root (defaults to cwd)', process.cwd())
  .option('--dry-run', 'Print the diff without writing the migration', false)
  .option('--backend <name>', BACKEND_HELP())
  .option('--json', 'Print one JSON report on stdout instead of text', false)
  .action(async (paths: string[], options: { out: string; dryRun: boolean; backend?: string; json: boolean }) => {
    const out: Output = new Output(options.json, 'migrate');
    out.report.dryRun = options.dryRun;
    out.report.root = resolve(options.out);
    const single = isSingleFile(paths);
    let docs: LoadedUdo[];
    if (single) {
      const result = parseUdoFile(paths[0]!);
      if (!result.ok) {
        out.errors(parseFailureDiagnostics(result), `${kleur.red('✗')} UDO is invalid; fix errors before migrating: ${displayPath(result.filePath)}`, true);
        out.finish(1);
      }
      if (result.document.typeOnly === true) {
        out.fail(
          1,
          'migrate',
          `${result.document.resource} is a type-only description: udo-gen writes no migrations for it.`,
          'The app owns that table: change it with a migration of your own.',
        );
      }
      docs = [{ path: result.filePath, doc: result.document }];
    } else {
      docs = loadOrFail(out, paths, 'migrating').docs;
      try {
        docs = dependencyOrder(docs, { root: resolve(options.out) });
      } catch (e) {
        if (!(e instanceof DependencyCycleError)) throw e;
        out.errors([plainDiagnostic('order', e.message)], `${kleur.red('✗')} ${kleur.bold('Cannot migrate')}:`);
        out.finish(1);
      }
    }

    const config = loadConfigOrFail(out, options.out);
    const backend = backendOrFail(out, options.backend, config);
    out.report.backend = backend.name;
    if (!backend.migrate) out.fail(2, 'config', `The '${backend.name}' backend does not support \`udo migrate\` yet.`);
    out.report.resources = [];
    out.report.changes = [];

    // Every diff first, so a bad rename stops the batch before anything is written.
    const pending: { doc: LoadedUdo['doc']; snapshot: LoadedUdo['doc']; diff: UdoDiff }[] = [];
    const diffErrors: Diagnostic[] = [];
    for (const { path, doc } of docs) {
      if (doc.typeOnly === true) continue;
      out.report.resources.push({ resource: doc.resource, file: path ? displayPath(path) : null });
      const snapshot = readSnapshot(options.out, doc.resource);
      if (!snapshot) {
        if (single) {
          out.fail(
            1,
            'migrate',
            `No snapshot found for ${doc.resource}. Run \`udo gen\` first to create the initial migration and snapshot.`,
            `Run \`udo gen ${paths[0]}\`: it writes the create migration.`,
          );
        }
        out.warn(`${doc.resource}: no snapshot yet, so nothing to diff; \`udo gen\` writes its create migration.`, {
          resource: doc.resource,
        });
        continue;
      }
      try {
        pending.push({ doc, snapshot, diff: diffUdo(snapshot, doc) });
      } catch (e) {
        diffErrors.push(plainDiagnostic('migrate', e instanceof Error ? e.message : String(e), { file: path }));
      }
    }
    if (diffErrors.length > 0) {
      out.errors(diffErrors, `${kleur.red('✗')} ${kleur.bold('Cannot migrate')} (nothing was written):`);
      out.finish(1);
    }

    // The pivot tables are diffed too, each against its relation in the
    // snapshot (pivot-migrate.ts), the batch's documents in name order so the
    // side that writes a shared pivot's alters is planned first.
    const { plans: pivotPlans, errors: pivotErrors } = planPivotBatch(pending, resolve(options.out));
    if (pivotErrors.length > 0) {
      out.errors(
        pivotErrors.map((p) => plainDiagnostic('migrate', p.message, { file: docs.find((d) => d.doc.resource === p.resource)?.path ?? null })),
        `${kleur.red('✗')} ${kleur.bold('Cannot migrate')} (nothing was written):`,
      );
      out.finish(1);
    }

    // One set of helpers for the run: each migration is dated a second past
    // the newest one there, the ones this run planned before it included.
    const helpers = createEmitHelpers(options.dryRun);
    const now = new Date();
    const migrateOptions = { out: options.out, dryRun: options.dryRun, backend: backend.name, config, now: () => now, helpers };
    const rel = (a: PlannedAction) => relative(options.out, a.path);
    const snapshotFile = (resource: string) => relative(options.out, join(options.out, 'udo', '.snapshots', `${resource}.snapshot.json`));
    let changedAny = false;
    for (const { doc, snapshot, diff } of pending) {
      const pivots = pivotPlans.get(doc.resource)!;
      const fieldChanges = diff.added.length + diff.renamed.length + diff.removed.length + diff.changed.length;
      if (fieldChanges === 0 && pivots.changes.length === 0) {
        for (const w of pivots.warnings) out.warn(w, { resource: doc.resource });
        // A warning moves the snapshot on (a deferred or reported change is
        // done with), except for a held pivot change, which nothing migrated:
        // that pivot stays as the snapshot had it, so it is planned again.
        const next = snapshotWithoutMigration(doc, snapshot, pivots);
        if (next && !options.dryRun) {
          writeSnapshot(options.out, next);
          out.report.files.push({ path: snapshotFile(doc.resource), action: 'WRITE', artifact: 'snapshot', resource: doc.resource });
        }
        out.log(`${kleur.dim('●')} No changes detected for ${doc.resource}.`);
        continue;
      }
      changedAny = true;
      if (fieldChanges > 0) {
        (out.report.changes as unknown[]).push(diffReport(doc.resource, diff));
        printDiff(out, doc.resource, diff);
      }
      for (const change of pivots.changes) {
        (out.report.changes as unknown[]).push({
          ...diffReport(doc.resource, change.diff),
          pivot: { relation: change.spec.relation, table: change.spec.table },
        });
        printDiff(out, `${doc.resource}.${change.spec.relation} (pivot ${change.spec.table})`, change.diff);
      }
      const plan = [
        ...(fieldChanges > 0 ? await planMigration(doc, snapshot, diff, migrateOptions) : []),
        ...(await planPivotMigrations(pivots.changes, migrateOptions)),
      ];
      for (const w of pivots.warnings) out.warn(w, { resource: doc.resource });
      for (const a of plan) {
        out.report.files.push({ path: rel(a), action: a.kind, artifact: a.artifact, resource: doc.resource });
      }
      if (options.dryRun) {
        const lines = plan.map((a) => `(dry-run) would ${a.kind === 'PATCH' ? 'patch' : 'write'}: ${rel(a)}`);
        out.log(`\n${lines.map((l) => kleur.dim(l)).join('\n')}`);
        continue;
      }
      // A held pivot change keeps its pivot as the snapshot had it.
      writeSnapshot(options.out, snapshotAfter(doc, snapshot, pivots));
      out.report.files.push({ path: snapshotFile(doc.resource), action: 'WRITE', artifact: 'snapshot', resource: doc.resource });
      const done = plan
        .filter((a) => a.kind === 'WRITE' || a.kind === 'PATCH')
        .map((a, i) => `${a.kind === 'PATCH' ? (i === 0 ? 'Patched' : 'patched') : i === 0 ? 'Wrote' : 'wrote'} ${kleur.bold(rel(a))}`);
      out.log(`\n${kleur.green('✓')} ${done.length > 0 ? `${done.join(', ')} and updated snapshot.` : 'Updated snapshot.'}`);
      for (const action of plan) if (action.warning) out.warn(action.warning, { resource: doc.resource });
    }
    if (!single && !changedAny) out.log(`${kleur.dim('●')} No schema changes in ${docs.length} UDO(s).`);
    out.finish(0);
  });

program
  .command('check <paths...>')
  .description(
    'Check that every regenerated file (frontend and backend) is what `udo gen` would write now. Writes nothing; exits 1 when anything is stale.',
  )
  .option('-o, --out <dir>', 'Project root (defaults to cwd)', process.cwd())
  .option(
    '--frontend-root <dir>',
    "Root dir for frontend files, relative to project root (default: udo/config.json frontend.root, else 'resources/js')",
  )
  .option('--target <target>', `Frontend target: ${frontendNames().join(', ')} (default: udo/config.json frontend.target, else react)`)
  .option('--backend <name>', BACKEND_HELP())
  .option('--react-page', 'The project keeps the React page scaffold')
  .option('--no-react-page', 'The project skips the React page scaffold and ResourcePage runtime')
  .option('--resource-page-runtime', 'The project keeps lib/udo-ui/resource-page.tsx')
  .option('--no-resource-page-runtime', 'The project skips lib/udo-ui/resource-page.tsx')
  .option('--frontend-only', 'Compare the frontend files alone', false)
  .option('--json', 'Print one JSON report on stdout instead of text', false)
  .action(
    async (
      paths: string[],
      options: {
        out: string;
        frontendRoot?: string;
        target?: string;
        backend?: string;
        reactPage?: boolean;
        resourcePageRuntime?: boolean;
        frontendOnly: boolean;
        json: boolean;
      },
    ) => {
      const out: Output = new Output(options.json, 'check');
      out.report.root = resolve(options.out);
      const config = loadConfigOrFail(out, options.out);
      const settings = resolveFrontendSettings(options, config);
      if (!frontendNames().includes(settings.target)) {
        out.fail(
          2,
          'config',
          `Unknown ${options.target !== undefined ? '--target' : 'frontend.target'} '${settings.target}'. Known: ${frontendNames().join(', ')}`,
        );
      }
      const backend = backendOrFail(out, options.backend, config);
      out.report.backend = backend.name;

      let report;
      try {
        report = await checkProject(paths, {
          out: options.out,
          frontendRoot: settings.frontendRoot,
          target: settings.target,
          backend: backend.name,
          reactPage: settings.reactPage,
          resourcePageRuntime: settings.resourcePageRuntime,
          frontendOnly: options.frontendOnly,
          config,
        });
      } catch (e) {
        const diagnostics =
          e instanceof CheckInputError ? e.diagnostics : [plainDiagnostic('check', e instanceof Error ? e.message : String(e))];
        out.errors(diagnostics, `${kleur.red('✗')} ${kleur.bold('Cannot check')}:`);
        out.finish(e instanceof CheckInputError ? e.exitCode : 2);
      }

      out.report.resources = report.documents.map((d) => ({ resource: d.resource, file: displayPath(d.path) }));
      for (const stale of report.stale) {
        const rel = relative(options.out, stale.path);
        const missing = stale.kind === 'WRITE' && !existsSync(stale.path);
        const what =
          stale.kind === 'ORPHAN'
            ? 'orphan'
            : stale.kind === 'DELETE'
              ? 'would be deleted'
              : missing && /pivot-migration$/.test(stale.artifact)
                ? 'would be written'
                : 'stale';
        out.report.files.push({
          path: rel,
          action: stale.kind === 'ORPHAN' ? 'ORPHAN' : stale.kind === 'DELETE' ? 'DELETE' : missing ? 'MISSING' : 'STALE',
          artifact: stale.artifact,
          ...(stale.reason ? { reason: stale.reason } : {}),
          ...(stale.diff ? { diff: stale.diff.replaceAll(stale.path, rel) } : {}),
        });
        out.log(`${kleur.red('STALE')}  ${rel}  ${kleur.dim(`(${stale.artifact}, ${what})`)}`);
        if (stale.reason) out.log(`    ${kleur.dim(stale.reason)}`);
        if (stale.diff && !out.json) process.stdout.write(stale.diff.replaceAll(stale.path, rel));
      }
      out.report.errors.push(...report.errorDiagnostics);
      for (const d of report.errorDiagnostics) {
        out.log(`${kleur.red('✗')} ${d.message}`);
        if (d.file) out.log(`    ${kleur.dim(`in ${d.file}${d.path ? ` at ${d.path}` : ''}`)}`);
        if (d.hint) out.log(`    ${kleur.dim(`fix: ${d.hint}`)}`);
      }
      for (const warning of report.warnings) out.warn(warning);
      if (!options.frontendOnly && report.documents.length > 0) {
        const open = publicApiWarning(config, backend.name, report.routed);
        if (open) out.warn(open);
      }

      const n = report.documents.length;
      out.report.summary = { resources: n, stale: report.stale.length, errors: report.errors.length };
      if (report.exitCode === 0) {
        out.log(`${kleur.green('✓')} ${n} UDO${n === 1 ? '' : 's'} checked: every regenerated file is fresh.`);
      } else {
        out.log(
          `${kleur.red('✗')} ${n} UDO${n === 1 ? '' : 's'} checked: ${report.stale.length} stale file(s), ${report.errors.length} error(s). Run \`udo gen\` and commit the result.`,
        );
      }
      out.finish(report.exitCode);
    },
  );

program
  .command('init')
  .description(
    'Set a project up for udo-gen: udo/config.json, the backend setup the docs ask for, an AGENTS.md section and the udo-author agent skill. Safe to run again.',
  )
  .option('-o, --out <dir>', 'Project root (defaults to cwd)', process.cwd())
  .option('--backend <name>', `Backend: ${INIT_BACKENDS.join(', ')} (default: detected from the project)`)
  .option('--frontend-root <dir>', "Frontend root written to udo/config.json (default 'resources/js')")
  .option('--database <kind>', 'Database driver to wire up: postgres, mysql or mariadb (default: read from .env)')
  .option(
    '--react-page',
    'Turn the React page scaffold and the ResourcePage runtime on in udo/config.json (an admin-style app; off by default)',
  )
  .option('--dry-run', 'Print the plan without writing files', false)
  .option('--json', 'Print one JSON report on stdout instead of text', false)
  .action(
    (options: {
      out: string;
      backend?: string;
      frontendRoot?: string;
      database?: string;
      reactPage?: boolean;
      dryRun: boolean;
      json: boolean;
    }) => {
      const out: Output = new Output(options.json, 'init');
      out.report.dryRun = options.dryRun;
      const root = resolve(options.out);
      out.report.root = root;
      if (options.database !== undefined && !['postgres', 'mysql', 'mariadb'].includes(options.database)) {
        out.fail(2, 'usage', `Unknown --database '${options.database}'. Known: postgres, mysql, mariadb`);
      }
      let result;
      try {
        result = runInit({
          root,
          backend: options.backend,
          frontendRoot: options.frontendRoot,
          database: options.database as InitDatabase | undefined,
          reactPage: options.reactPage === true,
          dryRun: options.dryRun,
        });
      } catch (e) {
        out.fail(2, 'init', e instanceof Error ? e.message : String(e));
      }
      out.report.backend = result.backend;
      out.report.detected = result.detected;
      out.report.nextSteps = result.nextSteps;
      out.log(
        options.dryRun
          ? `${kleur.yellow('●')} ${kleur.bold('Plan (no files written)')} - ${result.backend}${result.detected ? ' (detected)' : ''}, out=${kleur.dim(options.out)}`
          : `${kleur.green('●')} ${kleur.bold('Initialised')} - ${result.backend}${result.detected ? ' (detected)' : ''}, out=${kleur.dim(options.out)}`,
      );
      for (const f of result.files) {
        out.report.files.push({ path: f.path, action: f.action, what: f.what });
        const label =
          f.action === 'CREATE'
            ? kleur.green('CREATE   ')
            : f.action === 'UPDATE'
              ? kleur.cyan('UPDATE   ')
              : f.action === 'SKIP'
                ? kleur.yellow('SKIP     ')
                : kleur.dim('UNCHANGED');
        out.log(`  ${label}  ${f.path}  ${kleur.dim(f.what)}`);
      }
      for (const w of result.warnings) out.warn(w);
      out.log(`\n${kleur.bold('Next steps')}`);
      result.nextSteps.forEach((s, i) => out.log(`  ${i + 1}. ${s}`));
      out.finish(0);
    },
  );

program.parseAsync(process.argv).catch((err) => {
  // --help and --version end here too, having printed what was asked.
  if (err instanceof CommanderError && (err.code === 'commander.helpDisplayed' || err.code === 'commander.version' || err.code === 'commander.help')) {
    process.exit(err.exitCode);
  }
  // A usage error (exit 2) was printed by commander in text mode; an error
  // from a command's own code is internal (exit 1).
  const usage = err instanceof CommanderError;
  const exitCode = usage ? 2 : 1;
  const message = (err instanceof Error ? err.message : String(err)).replace(/^error: /, '');
  if (JSON_MODE) {
    const command = program.commands.find((c) => process.argv.slice(2).includes(c.name()))?.name() ?? process.argv[2] ?? '';
    const report: Report = {
      udo: REPORT_VERSION,
      command,
      ok: false,
      exitCode,
      files: [],
      warnings: [],
      errors: [
        plainDiagnostic(usage ? 'usage' : 'internal', message, {
          hint: usage ? `Run \`udo ${command ? `${command} ` : ''}--help\` for the arguments and options.` : null,
        }),
      ],
    };
    writeStdoutSync(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!usage) {
    console.error(kleur.red(`udo: ${message}`));
  }
  process.exit(exitCode);
});
