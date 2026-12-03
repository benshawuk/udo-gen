import { join } from 'node:path';
import type { ProjectConfig } from '../../config.js';
import type { Adapter, ArtifactContext, EmitHelpers, PlannedAction } from '../adapter.js';
import { snapshotPath } from '../snapshot.js';
import { describe } from '../rust/describe.js';
import { alterSteps, existingCreateMigration, nextStamp, renderCreateMigration } from '../rust/migrations.js';
import {
  ensureModDeclaration,
  ensureRoutesCall,
  generatedManifest,
  parseRouteEntries,
  readOr,
  renderRoutesFile,
  upsertModuleBlock,
} from '../rust/patch.js';
import {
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
const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

/** The Rust middleware for the route group: `rust.middleware`, else `routes.middleware` mapped. */
export function rustMiddleware(config: ProjectConfig): { list: string[]; warning?: string } {
  if (config.rust?.middleware) return { list: config.rust.middleware };
  const declared = config.routes?.middleware ?? [];
  const list: string[] = [];
  const unmapped: string[] = [];
  for (const m of declared) {
    if (/^auth(:|$)/.test(m)) {
      if (!list.includes('laravel::auth::Authenticate')) list.push('laravel::auth::Authenticate');
    } else {
      unmapped.push(m);
    }
  }
  return {
    list,
    warning:
      unmapped.length > 0
        ? `routes.middleware ${unmapped.map((m) => `'${m}'`).join(', ')} has no laravel-rust equivalent; set rust.middleware in udo/config.json.`
        : undefined,
  };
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
      render: (ctx) => renderFactory(ctx.doc, ctx.config),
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
        const path = existing ? join(dir, existing) : join(dir, `${nextStamp(dir, ctx.now)}_create_${table}_table.rs`);
        const { contents, warnings } = renderCreateMigration(ctx.doc);
        const action = write(helpers, 'rust-migration', path, contents, 'WRITE', warnings.join(' ') || undefined);
        if (existing) action.reason = 'Re-emitted in place (--force). Re-run it only if it has not been applied yet.';
        const snap = snapshotPath(ctx.root, ctx.doc.resource);
        return [action, write(helpers, 'snapshot', snap, JSON.stringify(ctx.doc, null, 2) + '\n')];
      },
    },
    {
      name: 'rust-input',
      mode: 'custom',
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
      emit(ctx, helpers): PlannedAction[] {
        const res = r(ctx);
        const root = ctx.root;
        const actions: PlannedAction[] = [];
        const lib = join(root, 'src/lib.rs');
        actions.push(write(helpers, 'rust-modules', lib, ensureModDeclaration(readOr(lib, ''), 'udo'), 'PATCH'));
        const udo = join(root, 'src/udo/mod.rs');
        actions.push(
          write(helpers, 'rust-modules', udo, upsertModuleBlock(readOr(udo, ''), ['pub mod hooks;', 'pub mod runtime;']), 'PATCH'),
        );
        const models = join(root, 'src/models/mod.rs');
        actions.push(
          write(
            helpers,
            'rust-modules',
            models,
            upsertModuleBlock(readOr(models, ''), ['pub mod generated;', `mod ${res.snake};`, `pub use ${res.snake}::*;`]),
            'PATCH',
          ),
        );
        const modelFiles = [res.snake, ...((ctx.doc.factory ?? 'auto') === false ? [] : [`${res.snake}_factory`])];
        const modelsDir = join(root, 'src/models/generated');
        actions.push(write(helpers, 'rust-modules', join(modelsDir, 'mod.rs'), generatedManifest(modelsDir, modelFiles)));
        const handlerFiles = [
          ...(res.requestCustom ? [] : [`${res.module}_input`]),
          ...(res.transformerCustom ? [] : [`${res.module}_resource`]),
          ...(res.controllerCustom ? [] : [res.module]),
        ];
        const handlersDir = join(root, 'src/http/handlers/generated');
        actions.push(
          write(helpers, 'rust-modules', join(handlersDir, 'mod.rs'), generatedManifest(handlersDir, handlerFiles)),
        );
        const handlers = join(root, 'src/http/handlers/mod.rs');
        const wanted = ['pub mod generated;', ...(res.controllerCustom ? [] : [`pub mod ${res.module};`])];
        actions.push(write(helpers, 'rust-modules', handlers, upsertModuleBlock(readOr(handlers, ''), wanted), 'PATCH'));
        return actions;
      },
    },
    {
      // `src/routes/udo.rs` (udo-gen's), its `pub mod`, and the call from `src/routes/api.rs`.
      name: 'rust-routes',
      mode: 'custom',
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
  migrate(ctx, _snapshot, diff, helpers): PlannedAction[] {
    const dir = join(ctx.root, 'database/migrations');
    return alterSteps(ctx.doc, diff).map((step, index) => {
      const path = join(dir, `${nextStamp(dir, ctx.now, index)}_${step.slug}.rs`);
      return write(helpers, 'rust-migration-alter', path, step.contents, 'WRITE', step.warning);
    });
  },
};
