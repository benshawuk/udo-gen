#!/usr/bin/env node
import { Command } from 'commander';
import kleur from 'kleur';
import { gudoSetupHint } from './generate/go/names.js';
import { parseUdoFile } from './parse.js';
import { documentWarnings } from './authoring/result.js';
import { loadProjectConfig, type ProjectConfig } from './config.js';
import { defaultTable } from './utils/naming.js';
import { planAndGenerate, planMigration, planPivotMigrations, type PlannedAction } from './generate/index.js';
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
import { planPivotChanges, snapshotAfter, snapshotWithoutMigration, type PivotMigrationPlan } from './generate/pivot-migrate.js';
import { readSnapshot, writeSnapshot } from './generate/snapshot.js';
import { CheckInputError, checkProject } from './generate/check.js';
import { relative, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

const program = new Command();

const BACKEND_HELP = () =>
  `Backend adapter: ${backendNames().join(', ')} (default: udo/config.json "backend", else laravel)`;

/** The backend for this run, or exit 2 with the list of known backends. */
function backendOrExit(flag: string | undefined, config: ProjectConfig): Adapter {
  try {
    return requireBackend(resolveBackendName(flag, config));
  } catch (e) {
    console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}

program
  .name('udo')
  .description('Schema-first code generator for Laravel + React from a Unified Data Object.')
  .version('0.0.1');

program
  .command('validate <path>')
  .description(
    'Parse a UDO file (.udo.json JSONC, .pudo.php PHP class, .gudo.go Go or .rudo.rs Rust) and validate against the v1 schema.',
  )
  .action((path: string) => {
    const result = parseUdoFile(path);

    if (result.ok) {
      console.log(
        `${kleur.green('✓')} ${kleur.bold(result.document.resource)} - valid (${result.filePath})`,
      );
      const fieldCount = Object.keys(result.document.fields).length;
      const relCount = Object.keys(result.document.relationships ?? {}).length;
      console.log(`  ${kleur.dim(`${fieldCount} field(s), ${relCount} relationship(s)`)}`);
      for (const warning of documentWarnings(result.document)) console.log(`${kleur.yellow('!')} ${warning}`);
      for (const note of result.notes ?? []) console.log(`  ${kleur.dim(note)}`);
      process.exit(0);
    }

    console.error(
      `${kleur.red('✗')} ${kleur.bold('Invalid UDO')} (${kleur.dim(result.stage)}): ${result.filePath}`,
    );
    for (const err of result.errors) {
      console.error(`  ${kleur.red('•')} ${err}`);
    }
    process.exit(1);
  });

program
  .command('gen-preview <path>')
  .description('Render one artifact to stdout for a validated UDO. Proves the template path end-to-end.')
  .option('-a, --artifact <name>', 'Artifact to render', 'model-base')
  .option('-o, --out <dir>', 'Laravel project root, read for udo/config.json', process.cwd())
  .option('--backend <name>', BACKEND_HELP())
  .action(async (path: string, options: { artifact: string; out: string; backend?: string }) => {
    const result = parseUdoFile(path);
    if (!result.ok) {
      console.error(`${kleur.red('✗')} UDO is invalid; fix errors before previewing.`);
      for (const err of result.errors) console.error(`  ${kleur.red('•')} ${err}`);
      process.exit(1);
    }

    let config: ProjectConfig;
    try {
      config = loadProjectConfig(options.out);
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }

    const backend = backendOrExit(options.backend, config);
    const artifacts = previewableArtifacts(backend.name);
    const artifact = artifacts.get(options.artifact);
    if (!artifact?.render) {
      console.error(
        `${kleur.red('✗')} Unknown artifact '${options.artifact}'. Known: ${[...artifacts.keys()].join(', ')}`,
      );
      process.exit(2);
    }
    const root = resolve(options.out);
    const ctx: ArtifactContext = {
      doc: result.document,
      config,
      root,
      frontendDir: join(root, 'resources/js'),
      now: new Date(),
      force: false,
      forceScaffold: false,
      dryRun: true,
      options: {},
    };
    process.stdout.write(await artifact.render(ctx));
  });

program
  .command('gen <path>')
  .description('Generate all artifacts for a UDO into a Laravel project.')
  .option('-o, --out <dir>', 'Laravel project root (defaults to cwd)', process.cwd())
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
  .option('--target <target>', `Frontend target: ${frontendNames().join(', ')} (default react)`, 'react')
  .option('--backend <name>', BACKEND_HELP())
  .option('--no-react-page', 'Skip the React page scaffold and ResourcePage runtime')
  .option(
    '--frontend-root <dir>',
    "Root dir for frontend files, relative to project root (e.g. 'frontend', 'src')",
    'resources/js',
  )
  .action(
    async (
      path: string,
      options: {
        out: string;
        dryRun: boolean;
        force: boolean;
        forceScaffold: boolean;
        target: string;
        backend?: string;
        reactPage: boolean;
        frontendRoot: string;
      },
    ) => {
    const result = parseUdoFile(path);
    if (!result.ok) {
      console.error(`${kleur.red('✗')} UDO is invalid; fix errors before generating.`);
      for (const err of result.errors) console.error(`  ${kleur.red('•')} ${err}`);
      process.exit(1);
    }

    if (!frontendNames().includes(options.target)) {
      console.error(
        `${kleur.red('✗')} Unknown --target '${options.target}'. Known: ${frontendNames().join(', ')}`,
      );
      process.exit(2);
    }
    const target = options.target;

    let config: ProjectConfig;
    try {
      config = loadProjectConfig(options.out);
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }

    const backend = backendOrExit(options.backend, config);

    let plan: PlannedAction[];
    try {
      plan = await planAndGenerate(result.document, {
        out: options.out,
        dryRun: options.dryRun,
        force: options.force,
        forceScaffold: options.forceScaffold,
        target,
        backend: backend.name,
        reactPage: options.reactPage,
        frontendRoot: options.frontendRoot,
        config,
        source: path,
      });
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }

    const header = options.dryRun
      ? `${kleur.yellow('●')} ${kleur.bold('Plan (no files written)')} - out=${kleur.dim(options.out)}`
      : `${kleur.green('●')} ${kleur.bold('Generated')} - out=${kleur.dim(options.out)}`;
    console.log(header);

    for (const action of plan) {
      const label = labelFor(action);
      const rel = relative(options.out, action.path);
      console.log(`  ${label}  ${rel}`);
      if (action.reason) console.log(`    ${kleur.dim(action.reason)}`);
    }

    const wrote = plan.filter((p) => p.kind === 'WRITE' || p.kind === 'PATCH').length;
    const skipped = plan.length - wrote;
    console.log(
      `${kleur.dim(`  ${wrote} written/patched, ${skipped} skipped`)}` +
        (options.dryRun ? kleur.dim(' (dry-run)') : ''),
    );

    for (const action of plan) {
      if (action.warning) console.log(`${kleur.yellow('!')} ${action.warning}`);
    }
    for (const warning of documentWarnings(result.document)) console.log(`${kleur.yellow('!')} ${warning}`);
    if (backend.name === 'laravel-go') {
      const hint = gudoSetupHint(options.out, path);
      if (hint) console.log(`${kleur.yellow('!')} ${hint}`);
    }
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

program
  .command('migrate <udoPath>')
  .description("Diff a UDO against its snapshot and emit the backend's schema-change migration.")
  .option('-o, --out <dir>', 'Laravel project root (defaults to cwd)', process.cwd())
  .option('--dry-run', 'Print the diff without writing the migration', false)
  .option('--backend <name>', BACKEND_HELP())
  .action(async (udoPath: string, options: { out: string; dryRun: boolean; backend?: string }) => {
    const result = parseUdoFile(udoPath);
    if (!result.ok) {
      console.error(`${kleur.red('✗')} UDO is invalid; fix errors before migrating.`);
      for (const err of result.errors) console.error(`  ${kleur.red('•')} ${err}`);
      process.exit(1);
    }
    const current = result.document;
    if (current.typeOnly === true) {
      console.error(
        `${kleur.red('✗')} ${current.resource} is a type-only description: udo-gen writes no migrations for it.`,
      );
      process.exit(1);
    }

    let config: ProjectConfig;
    try {
      config = loadProjectConfig(options.out);
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
    const backend = backendOrExit(options.backend, config);
    if (!backend.migrate) {
      console.error(
        `${kleur.red('✗')} The '${backend.name}' backend does not support \`udo migrate\` yet.`,
      );
      process.exit(2);
    }

    const snapshot = readSnapshot(options.out, current.resource);
    if (!snapshot) {
      console.error(
        `${kleur.red('✗')} No snapshot found for ${current.resource}. Run \`udo gen\` first to create the initial migration and snapshot.`,
      );
      process.exit(1);
    }

    let diff;
    try {
      diff = diffUdo(snapshot, current);
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    const count = (d: UdoDiff) => d.added.length + d.renamed.length + d.removed.length + d.changed.length;
    // The UDO's pivot tables are diffed too, each against its relation in the snapshot.
    let pivots: PivotMigrationPlan;
    try {
      pivots = planPivotChanges(snapshot, current, options.out);
    } catch (e) {
      console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    if (count(diff) === 0 && pivots.changes.length === 0) {
      for (const w of pivots.warnings) console.log(`${kleur.yellow('!')} ${w}`);
      // A warning moves the snapshot on (a deferred or reported change is
      // done with), except for a held pivot change, which nothing migrated:
      // that pivot stays as the snapshot had it, so it is planned again.
      const next = snapshotWithoutMigration(current, snapshot, pivots);
      if (next && !options.dryRun) writeSnapshot(options.out, next);
      console.log(`${kleur.dim('●')} No changes detected for ${current.resource}.`);
      return;
    }

    // Print diff summary
    const summary = (label: string, d: UdoDiff) => {
      console.log(`${kleur.bold(label)} - pending changes:`);
      for (const a of d.added) {
        console.log(`  ${kleur.green('+ ADD ')} ${a.name} (${a.field.type})`);
      }
      for (const r of d.renamed) {
        console.log(`  ${kleur.cyan('~ MOVE')} ${r.from} -> ${r.to}`);
      }
      for (const r of d.removed) {
        console.log(`  ${kleur.red('- DROP')} ${r.name}`);
      }
      for (const c of d.changed) {
        const props = c.changes.map((cc) => cc.property).join(', ');
        console.log(`  ${kleur.yellow('~ WARN')} ${c.name} (${props}) - manual ALTER required`);
      }
    };
    if (count(diff) > 0) summary(current.resource, diff);
    for (const change of pivots.changes) summary(`${current.resource}.${change.spec.relation} (pivot ${change.spec.table})`, change.diff);

    const migrateOptions = { out: options.out, dryRun: options.dryRun, backend: backend.name, config };
    const plan = [
      ...(count(diff) > 0 ? await planMigration(current, snapshot, diff, migrateOptions) : []),
      ...(await planPivotMigrations(pivots.changes, migrateOptions)),
    ];
    for (const w of pivots.warnings) console.log(`${kleur.yellow('!')} ${w}`);
    const rel = (a: PlannedAction) => relative(options.out, a.path);

    if (options.dryRun) {
      const lines = plan.map(
        (a) => `(dry-run) would ${a.kind === 'PATCH' ? 'patch' : 'write'}: ${rel(a)}`,
      );
      console.log(`\n${lines.map((l) => kleur.dim(l)).join('\n')}`);
      return;
    }

    // A held pivot change keeps its pivot as the snapshot had it.
    writeSnapshot(options.out, snapshotAfter(current, snapshot, pivots));

    const done = plan
      .filter((a) => a.kind === 'WRITE' || a.kind === 'PATCH')
      .map((a, i) => `${a.kind === 'PATCH' ? (i === 0 ? 'Patched' : 'patched') : i === 0 ? 'Wrote' : 'wrote'} ${kleur.bold(rel(a))}`);
    console.log(
      `\n${kleur.green('✓')} ${done.length > 0 ? `${done.join(', ')} and updated snapshot.` : 'Updated snapshot.'}`,
    );
    for (const action of plan) {
      if (action.warning) console.log(`${kleur.yellow('!')} ${action.warning}`);
    }
  });

program
  .command('check <paths...>')
  .description(
    'Check that every regenerated file (frontend and backend) is what `udo gen` would write now. Writes nothing; exits 1 when anything is stale.',
  )
  .option('-o, --out <dir>', 'Project root (defaults to cwd)', process.cwd())
  .option(
    '--frontend-root <dir>',
    "Root dir for frontend files, relative to project root (e.g. 'frontend', 'src')",
    'resources/js',
  )
  .option('--target <target>', `Frontend target: ${frontendNames().join(', ')} (default react)`, 'react')
  .option('--backend <name>', BACKEND_HELP())
  .option('--no-react-page', 'The project skips the React page scaffold and ResourcePage runtime')
  .option('--frontend-only', 'Compare the frontend files alone', false)
  .action(
    async (
      paths: string[],
      options: {
        out: string;
        frontendRoot: string;
        target: string;
        backend?: string;
        reactPage: boolean;
        frontendOnly: boolean;
      },
    ) => {
      if (!frontendNames().includes(options.target)) {
        console.error(
          `${kleur.red('✗')} Unknown --target '${options.target}'. Known: ${frontendNames().join(', ')}`,
        );
        process.exit(2);
      }
      let config: ProjectConfig;
      try {
        config = loadProjectConfig(options.out);
      } catch (e) {
        console.error(`${kleur.red('✗')} ${e instanceof Error ? e.message : String(e)}`);
        process.exit(2);
      }
      const backend = backendOrExit(options.backend, config);

      let report;
      try {
        report = await checkProject(paths, {
          out: options.out,
          frontendRoot: options.frontendRoot,
          target: options.target,
          backend: backend.name,
          reactPage: options.reactPage,
          frontendOnly: options.frontendOnly,
          config,
        });
      } catch (e) {
        const problems = e instanceof CheckInputError ? e.problems : [e instanceof Error ? e.message : String(e)];
        console.error(`${kleur.red('✗')} ${kleur.bold('Cannot check')}:`);
        for (const problem of problems) console.error(`  ${kleur.red('•')} ${problem}`);
        process.exit(2);
      }

      for (const stale of report.stale) {
        const rel = relative(options.out, stale.path);
        const what =
          stale.kind === 'ORPHAN'
            ? 'orphan'
            : stale.kind === 'DELETE'
              ? 'would be deleted'
              : stale.kind === 'WRITE' && /pivot-migration$/.test(stale.artifact) && !existsSync(stale.path)
                ? 'would be written'
                : 'stale';
        console.log(`${kleur.red('STALE')}  ${rel}  ${kleur.dim(`(${stale.artifact}, ${what})`)}`);
        if (stale.reason) console.log(`    ${kleur.dim(stale.reason)}`);
        if (stale.diff) process.stdout.write(stale.diff.replaceAll(stale.path, rel));
      }
      for (const error of report.errors) console.log(`${kleur.red('✗')} ${error}`);
      for (const warning of report.warnings) console.log(`${kleur.yellow('!')} ${warning}`);

      const n = report.documents.length;
      if (report.exitCode === 0) {
        console.log(`${kleur.green('✓')} ${n} UDO${n === 1 ? '' : 's'} checked: every regenerated file is fresh.`);
      } else {
        console.log(
          `${kleur.red('✗')} ${n} UDO${n === 1 ? '' : 's'} checked: ${report.stale.length} stale file(s), ${report.errors.length} error(s). Run \`udo gen\` and commit the result.`,
        );
      }
      process.exit(report.exitCode);
    },
  );

program.parseAsync(process.argv).catch((err) => {
  console.error(kleur.red(`udo: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
