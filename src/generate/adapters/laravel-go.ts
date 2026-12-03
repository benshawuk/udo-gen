import { basename, join } from 'node:path';
import type { Adapter, ArtifactContext, PlannedAction } from '../adapter.js';
import { snapshotPath } from '../snapshot.js';
import { goModule, handlerPackage, knownFactories, knownModels, modelFile, tableOf } from '../go/names.js';
import { buildGoResource, type GoResource } from '../go/resource.js';
import {
  renderFactory,
  renderForms,
  renderHandlerScaffold,
  renderHandlers,
  renderHooks,
  renderModel,
  renderModelExtension,
  renderResource,
  renderRuntime,
} from '../go/render.js';
import {
  createFunc,
  existingCreateMigration,
  MIGRATIONS_DIR,
  createMigrationStamp,
  patchRegistry,
  planChangeMigrations,
  readIfExists,
  renderCreateMigration,
  stampClock,
} from '../go/migration.js';
import { DEFAULT_API_ROUTES, patchRoutes } from '../go/routes.js';

/**
 * The Laravel Go backend adapter (go.laravel.com v0.1): models, migrations,
 * validation, resources, handlers and routes in Go, answering exactly the
 * HTTP contract in docs/WIRE.md so every frontend target works unchanged.
 *
 * Generate-then-own, with Go's split files in place of inheritance: a
 * `*_udo.go` file is machine-owned and rewritten on every run; its sibling
 * without the suffix is written once and belongs to the developer, who
 * extends the generated code from it (model methods and hooks, appended
 * values, handler actions). See docs/backends/laravel-go.md.
 */

const res = (ctx: ArtifactContext): GoResource =>
  buildGoResource(ctx.doc, ctx.config, goModule(ctx.root), knownModels(ctx.root));

const pkgDir = (ctx: ArtifactContext) => join(ctx.root, 'handlers', handlerPackage(ctx.doc));

const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

function registryPath(root: string): string {
  return join(root, MIGRATIONS_DIR, 'migrations.go');
}

function registryAction(
  ctx: ArtifactContext,
  entries: { name: string; func: string }[],
  writeIfNeeded: (path: string, contents: string) => boolean,
  artifact: string,
): PlannedAction {
  const path = registryPath(ctx.root);
  const existing = readIfExists(path);
  const patch = patchRegistry(existing, entries);
  if (!patch.changed) {
    return { artifact, kind: 'SKIP-PATCH-PRESENT', path, reason: 'Migration already registered in migrations.All' };
  }
  writeIfNeeded(path, patch.contents);
  return { artifact, kind: 'PATCH', path, contents: patch.contents };
}

export const laravelGoAdapter: Adapter = {
  name: 'laravel-go',
  description: 'Laravel Go (go.laravel.com): Go models, migrations, validation, resources, handlers, routes',
  artifacts: [
    {
      name: 'go-runtime',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'udogen', 'udogen_udo.go'),
      render: () => renderRuntime(),
    },
    {
      name: 'go-hooks',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'udogen', 'hooks', 'hooks.go'),
      render: (ctx) => renderHooks(goModule(ctx.root)),
    },
    {
      name: 'go-model',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'models', `${modelFile(ctx.doc)}_udo.go`),
      render: (ctx) => renderModel(res(ctx)),
    },
    {
      name: 'go-model-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'models', `${modelFile(ctx.doc)}.go`),
      render: (ctx) => renderModelExtension(res(ctx)),
    },
    {
      // Create-once, as the Laravel adapter's: only when no create migration
      // exists for the table, or --force, which re-emits in place. The
      // migration is registered in migrations.All, and the UDO snapshot for
      // `udo migrate` rides along.
      name: 'go-migration',
      mode: 'custom',
      render: (ctx) => renderCreateMigration(ctx.doc, goModule(ctx.root)).contents,
      emit(ctx, { writeIfNeeded }): PlannedAction[] {
        const table = tableOf(ctx.doc);
        const existing = existingCreateMigration(ctx.root, table);
        if (existing && !ctx.force) {
          return [
            {
              artifact: 'go-migration',
              kind: 'SKIP-MIGRATION-PRESENT',
              path: existing,
              reason: 'Existing create migration found; use `udo migrate` for changes.',
            },
          ];
        }
        const path =
          existing ?? join(ctx.root, MIGRATIONS_DIR, `${createMigrationStamp(ctx.root, table, ctx.now)}_create_${table}_table.go`);
        const rendered = renderCreateMigration(ctx.doc, goModule(ctx.root));
        const changed = writeIfNeeded(path, rendered.contents);
        const snapPath = snapshotPath(ctx.root, ctx.doc.resource);
        const snapshotChanged = writeIfNeeded(snapPath, JSON.stringify(ctx.doc, null, 2) + '\n');
        return [
          {
            artifact: 'go-migration',
            kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
            path,
            contents: rendered.contents,
            reason: existing
              ? 'Re-emitted in place (--force). Re-run it only if it has not been applied yet.'
              : undefined,
            warning: rendered.warnings.length > 0 ? rendered.warnings.join(' ') : undefined,
          },
          registryAction(ctx, [{ name: basename(path, '.go'), func: createFunc(table) }], writeIfNeeded, 'go-migration'),
          { artifact: 'snapshot', kind: snapshotChanged ? 'WRITE' : 'SKIP-UNCHANGED', path: snapPath },
        ];
      },
    },
    {
      name: 'go-forms',
      mode: 'regenerate',
      path: (ctx) => join(pkgDir(ctx), 'forms_udo.go'),
      render: (ctx) => renderForms(res(ctx)),
      optOut: (ctx) => ((ctx.doc.request ?? 'auto') === 'custom' ? 'request: "custom" in UDO' : null),
    },
    {
      name: 'go-resource',
      mode: 'regenerate',
      path: (ctx) => join(pkgDir(ctx), 'resource_udo.go'),
      render: (ctx) => renderResource(res(ctx)),
      optOut: (ctx) =>
        (ctx.doc.transformer ?? 'auto') === 'custom' ? 'transformer: "custom" in UDO' : null,
    },
    {
      name: 'go-factory',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'database', 'factories', `${modelFile(ctx.doc)}_udo.go`),
      render: (ctx) => renderFactory(res(ctx), knownFactories(ctx.root)),
      optOut: (ctx) => ((ctx.doc.factory ?? 'auto') === false ? 'factory: false in UDO' : null),
    },
    {
      name: 'go-handlers',
      mode: 'regenerate',
      path: (ctx) => join(pkgDir(ctx), `${handlerPackage(ctx.doc)}_udo.go`),
      render: (ctx) => renderHandlers(res(ctx)),
      optOut: controllerCustom,
    },
    {
      name: 'go-handlers-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(pkgDir(ctx), `${handlerPackage(ctx.doc)}.go`),
      render: (ctx) => renderHandlerScaffold(res(ctx)),
      optOut: controllerCustom,
    },
  ],
  finalize: [
    {
      // Idempotent, opt-out aware patch of routes/api.go.
      name: 'go-routes',
      mode: 'custom',
      emit(ctx, { writeIfNeeded }): PlannedAction[] {
        const path = join(ctx.root, 'routes', 'api.go');
        const existing = readIfExists(path) ?? DEFAULT_API_ROUTES;
        const result = patchRoutes(existing, ctx.doc, ctx.config, goModule(ctx.root));
        if (result.changed || readIfExists(path) === null) {
          writeIfNeeded(path, result.contents);
          return [{ artifact: 'go-routes', kind: 'PATCH', path, contents: result.contents, warning: result.warning }];
        }
        return [{ artifact: 'go-routes', kind: 'SKIP-PATCH-PRESENT', path, reason: result.reason }];
      },
    },
  ],
  // `udo migrate`: forward-only Go migrations, one table change per file,
  // each registered in migrations.All.
  migrate(ctx, _snapshot, diff, { writeIfNeeded }): PlannedAction[] {
    const module = goModule(ctx.root);
    const planned = planChangeMigrations(ctx.doc, diff, stampClock(ctx.root, ctx.now), module);
    const actions: PlannedAction[] = planned.map((m) => {
      const path = join(ctx.root, MIGRATIONS_DIR, `${m.name}.go`);
      const changed = writeIfNeeded(path, m.contents);
      return {
        artifact: 'go-migration-change',
        kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
        path,
        contents: m.contents,
        warning: m.warning,
      };
    });
    if (planned.length > 0) {
      actions.push(
        registryAction(
          ctx,
          planned.map((m) => ({ name: m.name, func: m.func })),
          writeIfNeeded,
          'go-migration-change',
        ),
      );
    }
    return actions;
  },
};
