import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectConfig } from '../../config.js';
import { unwrittenHooksWarning, type Adapter, type ArtifactContext, type EmitHelpers, type PlannedAction } from '../adapter.js';
import { snapshotPath } from '../snapshot.js';
import { createStampTime, formatStamp } from '../migration-stamp.js';
import { planPivotMigrations } from '../pivot-migration.js';
import { pivotDocument } from '../../utils/pivot.js';
import { describe } from '../rust/describe.js';
import { alterSteps, existingCreateMigration, nextStamp, renderCreateMigration } from '../rust/migrations.js';
import {
  checkModuleBlock,
  ensureModDeclaration,
  ensureRoutesCall,
  generatedManifest,
  isGeneratedFile,
  modDeclaredOutside,
  parseRouteEntries,
  readOr,
  renderRoutesFile,
  upsertModuleBlock,
} from '../rust/patch.js';
import {
  missingFieldHooks,
  renderFields,
  renderHandlers,
  renderHandlersExtension,
  renderHooks,
  renderInput,
  renderModel,
  renderModelExtension,
  renderResource,
  renderRuntime,
  routeLines,
} from '../rust/render.js';
import { renderFactory } from '../rust/factory.js';

/**
 * The Laravel Rust backend adapter (crate `laravel-rust`, imported as `laravel`): models,
 * migrations, validated inputs, resources, handlers and routes in Rust that answer exactly the
 * HTTP contract in docs/WIRE.md, so every frontend target works unchanged.
 *
 * Machine-owned files live under `generated/` directories and in `src/udo/runtime.rs`; the
 * developer owns the scaffold-once files beside them, which re-export the generated items and add
 * to them. See docs/backends/laravel-rust.md.
 */

const r = (ctx: ArtifactContext) => describe(ctx.doc, ctx.config);

/**
 * The stamp of a new create migration for `table`: a second past the newest
 * migration (or now), or a second before the earliest create migration that
 * already references the table, so the table is still created first.
 */
function createStamp(dir: string, table: string, now: Date, helpers: EmitHelpers): string {
  const quoted = JSON.stringify(table).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\breferences\\(\\s*${quoted}`);
  return formatStamp(createStampTime(dir, helpers.list(dir), now, '.rs', (source) => re.test(source), helpers.read));
}

/** Whether a parent model has a factory: not when its UDO snapshot says `factory: false`. */
function parentHasFactory(root: string, model: string): boolean {
  const path = snapshotPath(root, model);
  if (!existsSync(path)) return true;
  try {
    return (JSON.parse(readFileSync(path, 'utf8')) as { factory?: unknown }).factory !== false;
  } catch {
    return true;
  }
}
const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

/**
 * The Rust middleware for the route group: `rust.middleware`, else `routes.middleware` mapped.
 * An `auth` entry becomes `Authenticate::via::<G>()` for the `rust.guard` request guard; without
 * a guard it becomes `MissingGuard`, which refuses every request with a 500 that says what to
 * set, so the routes never run unauthenticated (fail closed).
 */
export function rustMiddleware(config: ProjectConfig): { list: string[]; warning?: string } {
  if (config.rust?.middleware) return { list: config.rust.middleware };
  const declared = config.routes?.middleware ?? [];
  const guard = config.rust?.guard;
  const list: string[] = [];
  const unmapped: string[] = [];
  let auth = false;
  for (const m of declared) {
    if (/^auth(:|$)/.test(m)) auth = true;
    else unmapped.push(m);
  }
  const warnings: string[] = [];
  if (auth) {
    list.push(guard ? `laravel::auth::Authenticate::via::<${guard}>()` : 'crate::udo::runtime::MissingGuard');
    if (!guard) {
      warnings.push(
        'routes.middleware asks for auth, but rust.guard is not set in udo/config.json: the generated routes answer 500 until you name a RequestGuard there (e.g. "crate::http::guards::ApiTokens").',
      );
    }
  }
  if (unmapped.length > 0) {
    warnings.push(
      `routes.middleware ${unmapped.map((m) => `'${m}'`).join(', ')} has no laravel-rust equivalent; set rust.middleware in udo/config.json.`,
    );
  }
  return { list, warning: warnings.join(' ') || undefined };
}

/**
 * Everything that would stop the run part-way, checked before a file is written: the UDO itself
 * (casts, key columns, eager loads), the skeleton files udo-gen patches, and a module of the same
 * name the app already declares (the skeleton's auth `User`).
 */
function preflight(ctx: ArtifactContext): void {
  const res = describe(ctx.doc, ctx.config);
  const root = ctx.root;
  const api = join(root, 'src/routes/api.rs');
  if (!existsSync(api)) {
    throw new Error(
      'src/routes/api.rs not found. The laravel-rust backend calls the generated routes from the app\'s api routes; ' +
        'restore the skeleton\'s src/routes/api.rs (with `pub fn routes(route: &mut Router)`), or run udo gen in the app root.',
    );
  }
  for (const file of ['src/udo/mod.rs', 'src/models/mod.rs', 'src/http/handlers/mod.rs']) {
    checkModuleBlock(readOr(join(root, file), ''), file);
  }
  const adopt = (modFile: string, name: string, ownFile: string, generated: string, what: string) => {
    const own = join(root, ownFile);
    if (!modDeclaredOutside(readOr(join(root, modFile), ''), name) || !existsSync(own)) return;
    if (readFileSync(own, 'utf8').includes(`super::generated::${generated}`)) return;
    throw new Error(
      `${ctx.doc.resource}: ${modFile} already declares \`mod ${name};\`, and ${ownFile} is not udo-gen's ${what} ` +
        `(it does not re-export super::generated::${generated}), so generating it would declare a second ` +
        `${what === 'model' ? `\`${res.resource}\` type` : 'module'}. ` +
        (res.snake === 'user' && what === 'model'
          ? 'The skeleton\'s auth User stays hand-written: give the UDO another resource name with "table": "users" ' +
            '(e.g. "Member"), or replace src/models/user.rs with `pub use super::generated::user::*;` once the UDO carries every column the auth model needs. '
          : `Rename the resource, or make ${ownFile} re-export super::generated::${generated}. `) +
        'See docs/backends/laravel-rust.md.',
    );
  };
  adopt('src/models/mod.rs', res.snake, `src/models/${res.snake}.rs`, res.snake, 'model');
  if (!res.controllerCustom) {
    adopt('src/http/handlers/mod.rs', res.module, `src/http/handlers/${res.module}.rs`, res.module, 'handler module');
  }
}

function write(
  helpers: EmitHelpers,
  artifact: string,
  path: string,
  contents: string,
  kind: 'WRITE' | 'PATCH' = 'WRITE',
  warning?: string,
): PlannedAction {
  const changed = helpers.writeIfNeeded(path, contents);
  return {
    artifact,
    kind: changed ? kind : kind === 'PATCH' ? 'SKIP-PATCH-PRESENT' : 'SKIP-UNCHANGED',
    path,
    contents,
    warning,
  };
}

export const laravelRustAdapter: Adapter = {
  name: 'laravel-rust',
  description:
    'Laravel Rust (crate laravel-rust): model, migration, validated inputs, resource, handlers, factory, routes',
  artifacts: [
    {
      // Checks only: throws before any file is written when the run could not finish.
      name: 'rust-preflight',
      mode: 'custom',
      emit(ctx): PlannedAction[] {
        preflight(ctx);
        return [];
      },
    },
    {
      name: 'rust-runtime',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'src/udo/runtime.rs'),
      render: () => renderRuntime(),
    },
    {
      name: 'rust-hooks',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'src/udo/hooks.rs'),
      render: () => renderHooks(),
    },
    {
      name: 'rust-model',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'src/models/generated', `${r(ctx).snake}.rs`),
      render: (ctx) => renderModel(ctx.doc, ctx.config),
    },
    {
      name: 'rust-model-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'src/models', `${r(ctx).snake}.rs`),
      render: (ctx) => renderModelExtension(ctx.doc, ctx.config),
    },
    {
      name: 'rust-factory',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'src/models/generated', `${r(ctx).snake}_factory.rs`),
      render: (ctx) => renderFactory(ctx.doc, ctx.config, (model) => parentHasFactory(ctx.root, model)),
      optOut: (ctx) => ((ctx.doc.factory ?? 'auto') === false ? 'factory: false in UDO' : null),
    },
    {
      // Create-once, like the PHP migration: skipped when a create migration for the table
      // exists, re-emitted in place with --force. The UDO snapshot for `udo migrate` rides along.
      name: 'rust-migration',
      mode: 'custom',
      render: (ctx) => renderCreateMigration(ctx.doc).contents,
      emit(ctx, helpers): PlannedAction[] {
        const dir = join(ctx.root, 'database/migrations');
        const table = r(ctx).table;
        const existing = existingCreateMigration(dir, table);
        if (existing && !ctx.force) {
          return [
            {
              artifact: 'rust-migration',
              kind: 'SKIP-MIGRATION-PRESENT',
              path: join(dir, existing),
              reason: 'Existing create migration found; use `udo migrate` for changes.',
            },
          ];
        }
        const path = existing ? join(dir, existing) : join(dir, `${createStamp(dir, table, ctx.now, helpers)}_create_${table}_table.rs`);
        // A foreign key a batch defers (a nullable key in a cycle) is left out
        // of the create migration, and of the snapshot, until its own migration.
        const migrationDoc = ctx.migrationDoc ?? ctx.doc;
        const { contents, warnings } = renderCreateMigration(migrationDoc);
        const action = write(helpers, 'rust-migration', path, contents, 'WRITE', warnings.join(' ') || undefined);
        if (existing) action.reason = 'Re-emitted in place (--force). Re-run it only if it has not been applied yet.';
        const snap = snapshotPath(ctx.root, ctx.doc.resource);
        return [action, write(helpers, 'snapshot', snap, JSON.stringify(migrationDoc, null, 2) + '\n')];
      },
    },
    {
      // Create-once, after the create migration: the pivot table of each belongsToMany, once both
      // of its tables have a create migration.
      name: 'rust-pivot-migration',
      mode: 'custom',
      // `udo check` reports a pivot migration udo gen would write.
      check: true,
      emit: (ctx, helpers) =>
        planPivotMigrations(ctx, helpers, {
          artifact: 'rust-pivot-migration',
          ext: '.rs',
          render: (spec) => {
            const { contents, warnings } = renderCreateMigration(pivotDocument(spec), {
              id: false,
              pivotOf: { owner: spec.owner, relation: spec.relation },
            });
            return { contents, warning: warnings.join(' ') || undefined };
          },
        }),
    },
    {
      name: 'rust-input',
      mode: 'custom',
      check: true,
      render: (ctx) => renderInput(ctx.doc, ctx.config).contents,
      enabled: (ctx) => (ctx.doc.request ?? 'auto') !== 'custom',
      emit(ctx, helpers): PlannedAction[] {
        const path = join(ctx.root, 'src/http/handlers/generated', `${r(ctx).module}_input.rs`);
        const { contents, warnings } = renderInput(ctx.doc, ctx.config);
        const warning = warnings.map((w) => `${w.field}: ${w.message}`).join(' ') || undefined;
        return [write(helpers, 'rust-input', path, contents, 'WRITE', warning)];
      },
    },
    {
      name: 'rust-resource',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'src/http/handlers/generated', `${r(ctx).module}_resource.rs`),
      render: (ctx) => renderResource(ctx.doc, ctx.config),
      optOut: (ctx) => ((ctx.doc.transformer ?? 'auto') === 'custom' ? 'transformer: "custom" in UDO' : null),
    },
    {
      // The developer's resource field hooks, written once: the generated resource calls each by
      // name, so a field added later is a compile error until its hook is written.
      name: 'rust-fields',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'src/http/handlers', `${r(ctx).module}_fields.rs`),
      render: (ctx) => renderFields(ctx.doc, ctx.config),
      optOut: (ctx) =>
        (ctx.doc.transformer ?? 'auto') === 'custom'
          ? 'transformer: "custom" in UDO (the hand-written resource sends the resource fields)'
          : Object.keys(ctx.doc.resourceFields ?? {}).length === 0
            ? 'no resourceFields in UDO'
            : null,
      warning(ctx) {
        const file = `src/http/handlers/${r(ctx).module}_fields.rs`;
        const path = join(ctx.root, file);
        const fields = r(ctx).resourceFields;
        if (fields.length === 0) return undefined;
        const text = existsSync(path) ? readFileSync(path, 'utf8') : null;
        // Hooks still as scaffolded answer wire::not_written (a 500) until written.
        const stubs = fields.filter(
          (f) => text === null || new RegExp(`not_written\\(\\s*"${ctx.doc.resource}"\\s*,\\s*"${f.name}"\\s*\\)`).test(text),
        );
        const unwritten = unwrittenHooksWarning(ctx.doc.resource, file, stubs.map((f) => `${f.hook}()`));
        if (text === null) return unwritten;
        const missing = missingFieldHooks(ctx.doc, text, ctx.config);
        const lacking =
          missing.length === 0
            ? undefined
            : `${file} lacks ${missing.length === 1 ? 'a hook' : 'hooks'} the resource calls, ` +
              `so the build fails until you add ${missing.length === 1 ? 'it' : 'them'}: ${missing.join('; ')}`;
        return [lacking, unwritten].filter(Boolean).join('\n') || undefined;
      },
    },
    {
      name: 'rust-handlers-base',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'src/http/handlers/generated', `${r(ctx).module}.rs`),
      render: (ctx) => renderHandlers(ctx.doc, ctx.config),
      optOut: controllerCustom,
    },
    {
      name: 'rust-handlers',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'src/http/handlers', `${r(ctx).module}.rs`),
      render: (ctx) => renderHandlersExtension(ctx.doc, ctx.config),
      optOut: controllerCustom,
    },
  ],
  finalize: [
    {
      // Declares every module the run wrote: idempotent sorted inserts and udo-gen's manifests.
      name: 'rust-modules',
      mode: 'custom',
      check: true,
      emit(ctx, helpers): PlannedAction[] {
        const res = r(ctx);
        const root = ctx.root;
        const actions: PlannedAction[] = [];
        const lib = join(root, 'src/lib.rs');
        actions.push(write(helpers, 'rust-modules', lib, ensureModDeclaration(readOr(lib, ''), 'udo'), 'PATCH'));
        const udo = join(root, 'src/udo/mod.rs');
        actions.push(
          write(
            helpers,
            'rust-modules',
            udo,
            upsertModuleBlock(readOr(udo, ''), ['pub mod hooks;', 'pub mod runtime;'], 'src/udo/mod.rs'),
            'PATCH',
          ),
        );
        const models = join(root, 'src/models/mod.rs');
        actions.push(
          write(
            helpers,
            'rust-modules',
            models,
            upsertModuleBlock(
              readOr(models, ''),
              ['pub mod generated;', `mod ${res.snake};`, `pub use ${res.snake}::*;`],
              'src/models/mod.rs',
            ),
            'PATCH',
          ),
        );

        // A piece the UDO now opts out of leaves its regenerated file behind: remove it (only a
        // file with udo-gen's DO NOT EDIT header) and drop it from the manifest.
        const modelsDir = join(root, 'src/models/generated');
        const handlersDir = join(root, 'src/http/handlers/generated');
        const stale = [
          ...((ctx.doc.factory ?? 'auto') === false ? [[modelsDir, `${res.snake}_factory`, 'factory: false']] : []),
          ...(res.requestCustom ? [[handlersDir, `${res.module}_input`, 'request: "custom"']] : []),
          ...(res.transformerCustom ? [[handlersDir, `${res.module}_resource`, 'transformer: "custom"']] : []),
        ] as [string, string, string][];
        const removed: Record<string, string[]> = { [modelsDir]: [], [handlersDir]: [] };
        const notes: Record<string, string[]> = { [modelsDir]: [], [handlersDir]: [] };
        for (const [dir, module, why] of stale) {
          const path = join(dir, `${module}.rs`);
          if (!isGeneratedFile(path)) continue;
          if (!ctx.dryRun) unlinkSync(path);
          removed[dir]!.push(module);
          notes[dir]!.push(`Removed ${path.slice(root.length + 1)} (${why} in UDO).`);
        }
        const generatedHandlers = join(handlersDir, `${res.module}.rs`);
        if (res.controllerCustom && isGeneratedFile(generatedHandlers)) {
          notes[handlersDir]!.push(
            `${generatedHandlers.slice(root.length + 1)} is left in place for src/http/handlers/${res.module}.rs, which may re-export it; delete both once your own handlers replace them (controller: "custom").`,
          );
        }
        const note = (dir: string) => notes[dir]!.join(' ') || undefined;

        const modelFiles = [res.snake, ...((ctx.doc.factory ?? 'auto') === false ? [] : [`${res.snake}_factory`])];
        actions.push(
          write(helpers, 'rust-modules', join(modelsDir, 'mod.rs'), generatedManifest(modelsDir, modelFiles, removed[modelsDir]), 'WRITE', note(modelsDir)),
        );
        const handlerFiles = [
          ...(res.requestCustom ? [] : [`${res.module}_input`]),
          ...(res.transformerCustom ? [] : [`${res.module}_resource`]),
          ...(res.controllerCustom ? [] : [res.module]),
        ];
        actions.push(
          write(
            helpers,
            'rust-modules',
            join(handlersDir, 'mod.rs'),
            generatedManifest(handlersDir, handlerFiles, removed[handlersDir]),
            'WRITE',
            note(handlersDir),
          ),
        );
        const handlers = join(root, 'src/http/handlers/mod.rs');
        const wanted = [
          'pub mod generated;',
          ...(res.controllerCustom ? [] : [`pub mod ${res.module};`]),
          ...(res.resourceFields.length > 0 ? [`pub mod ${res.module}_fields;`] : []),
        ];
        actions.push(
          write(helpers, 'rust-modules', handlers, upsertModuleBlock(readOr(handlers, ''), wanted, 'src/http/handlers/mod.rs'), 'PATCH'),
        );
        return actions;
      },
    },
    {
      // `src/routes/udo.rs` (udo-gen's), its `pub mod`, and the call from `src/routes/api.rs`.
      name: 'rust-routes',
      mode: 'custom',
      check: true,
      emit(ctx, helpers): PlannedAction[] {
        const res = r(ctx);
        const root = ctx.root;
        const path = join(root, 'src/routes/udo.rs');
        const middleware = rustMiddleware(ctx.config);
        const entries = parseRouteEntries(readOr(path, '')).filter((e) => e.resource !== res.resource);
        if (!res.controllerCustom) {
          entries.push({ resource: res.resource, module: res.module, lines: routeLines(ctx.doc, ctx.config, '') });
        }
        const actions = [
          write(helpers, 'rust-routes', path, renderRoutesFile(entries, middleware.list), 'PATCH', middleware.warning),
        ];
        const mod = join(root, 'src/routes/mod.rs');
        actions.push(write(helpers, 'rust-routes', mod, ensureModDeclaration(readOr(mod, ''), 'udo'), 'PATCH'));
        const api = join(root, 'src/routes/api.rs');
        const call = ensureRoutesCall(readOr(api, ''));
        actions.push(write(helpers, 'rust-routes', api, call.contents, 'PATCH', call.problem));
        if (res.controllerCustom) {
          actions[0]!.reason = 'controller: "custom" - no routes generated for this resource';
        }
        return actions;
      },
    },
  ],
  // `udo migrate`: forward-only migrations, one table change per file, no registry to patch.
  migrate(ctx, snapshot, diff, helpers): PlannedAction[] {
    const dir = join(ctx.root, 'database/migrations');
    return alterSteps(ctx.doc, diff, snapshot).map((step, index) => {
      const path = join(dir, `${nextStamp(dir, ctx.now, index)}_${step.slug}.rs`);
      return write(helpers, 'rust-migration-alter', path, step.contents, 'WRITE', step.warning);
    });
  },
};
