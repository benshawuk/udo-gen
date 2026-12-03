import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Adapter, ArtifactContext, PlannedAction } from '../adapter.js';
import { renderDayCast, renderModelBase } from '../model-base.js';
import { renderModelExtension } from '../model-extension.js';
import { renderMigration } from '../migration.js';
import { renderAlterMigration } from '../migration-alter.js';
import { renderFormRequest } from '../form-request.js';
import { renderTransformer } from '../resource-transformer.js';
import { renderFactory } from '../factory.js';
import { renderControllerBase, renderControllerExtension } from '../controller-base.js';
import { renderLangStarter } from '../lang-starter.js';
import { injectRoutes, loadRoutesFile } from '../routes.js';
import { snapshotPath } from '../snapshot.js';
import { defaultTable } from '../../utils/naming.js';
import { usesDayCast } from '../../utils/doc.js';

/**
 * The Laravel backend adapter: model, migration, FormRequest, API Resource,
 * factory, controller, lang file and the route line.
 */

const table = (ctx: ArtifactContext) => ctx.doc.table ?? defaultTable(ctx.doc.resource);
const r = (ctx: ArtifactContext) => ctx.doc.resource;

function migrationTimestamp(now: Date): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${yyyy}_${mm}_${dd}_${hh}${mi}${ss}`;
}

function existingMigrationForTable(migrationsDir: string, tableName: string): string | null {
  if (!existsSync(migrationsDir)) return null;
  const suffix = `_create_${tableName}_table.php`;
  const match = readdirSync(migrationsDir).find((f) => f.endsWith(suffix));
  return match ? join(migrationsDir, match) : null;
}

const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

export const laravelAdapter: Adapter = {
  name: 'laravel',
  description: 'Eloquent model, migration, FormRequest, API Resource, factory, controller, lang file, routes',
  artifacts: [
    {
      name: 'model-base',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'app/Models/Generated', `${r(ctx)}Base.php`),
      render: (ctx) => renderModelBase(ctx.doc, ctx.config),
    },
    {
      // The bare-day class cast the model's `date` fields name (WIRE 6.2).
      name: 'day-cast',
      mode: 'regenerate',
      enabled: (ctx) => usesDayCast(ctx.doc),
      path: (ctx) => join(ctx.root, 'app/Casts/UdoDay.php'),
      render: () => renderDayCast(),
    },
    {
      name: 'model-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'app/Models', `${r(ctx)}.php`),
      render: (ctx) => renderModelExtension(ctx.doc),
    },
    {
      // Create-once: only if no create migration exists for the table, or
      // --force, which re-emits in place so the migration keeps its position
      // in the run order. The UDO snapshot for `udo migrate` rides along.
      name: 'migration',
      mode: 'custom',
      render: (ctx) => renderMigration(ctx.doc),
      async emit(ctx, { writeIfNeeded }) {
        const migrationsDir = join(ctx.root, 'database/migrations');
        const existing = existingMigrationForTable(migrationsDir, table(ctx));
        if (existing && !ctx.force) {
          return [
            {
              artifact: 'migration',
              kind: 'SKIP-MIGRATION-PRESENT',
              path: existing,
              reason: 'Existing create migration found; use `udo migrate` for changes.',
            },
          ];
        }
        const path =
          existing ??
          join(migrationsDir, `${migrationTimestamp(ctx.now)}_create_${table(ctx)}_table.php`);
        const contents = await renderMigration(ctx.doc);
        const changed = writeIfNeeded(path, contents);
        const snapPath = snapshotPath(ctx.root, r(ctx));
        const snapshotChanged = writeIfNeeded(snapPath, JSON.stringify(ctx.doc, null, 2) + '\n');
        return [
          {
            artifact: 'migration',
            kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
            path,
            contents,
            reason: existing
              ? 'Re-emitted in place (--force). Re-run it only if it has not been applied yet.'
              : undefined,
          },
          { artifact: 'snapshot', kind: snapshotChanged ? 'WRITE' : 'SKIP-UNCHANGED', path: snapPath },
        ];
      },
    },
    {
      name: 'form-request',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'app/Http/Requests', `${r(ctx)}Request.php`),
      render: (ctx) => renderFormRequest(ctx.doc, ctx.config),
      optOut: (ctx) => ((ctx.doc.request ?? 'auto') === 'custom' ? 'request: "custom" in UDO' : null),
    },
    {
      name: 'transformer',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'app/Http/Resources', `${r(ctx)}Resource.php`),
      render: (ctx) => renderTransformer(ctx.doc),
      optOut: (ctx) =>
        (ctx.doc.transformer ?? 'auto') === 'custom' ? 'transformer: "custom" in UDO' : null,
    },
    {
      name: 'factory',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'database/factories', `${r(ctx)}Factory.php`),
      render: (ctx) => renderFactory(ctx.doc),
      optOut: (ctx) => ((ctx.doc.factory ?? 'auto') === false ? 'factory: false in UDO' : null),
    },
    {
      name: 'controller-base',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'app/Http/Controllers/Generated', `${r(ctx)}ControllerBase.php`),
      render: (ctx) => renderControllerBase(ctx.doc),
      optOut: controllerCustom,
    },
    {
      name: 'controller-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'app/Http/Controllers', `${r(ctx)}Controller.php`),
      render: (ctx) => renderControllerExtension(ctx.doc),
      optOut: controllerCustom,
    },
    {
      name: 'lang-starter',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'lang/en', `${table(ctx)}.php`),
      render: (ctx) => renderLangStarter(ctx.doc),
    },
  ],
  finalize: [
    {
      // Idempotent, opt-out aware patch of routes/api.php.
      name: 'routes',
      mode: 'custom',
      check: true,
      emit(ctx, { writeIfNeeded, read }): PlannedAction[] {
        const routesPath = join(ctx.root, 'routes/api.php');
        const existing = read(routesPath) ?? loadRoutesFile(routesPath);
        const result = injectRoutes(existing, ctx.doc, ctx.config);
        if (result.changed) {
          writeIfNeeded(routesPath, result.contents);
          return [
            {
              artifact: 'routes',
              kind: 'PATCH',
              path: routesPath,
              contents: result.contents,
              warning: result.warning,
            },
          ];
        }
        return [
          { artifact: 'routes', kind: 'SKIP-PATCH-PRESENT', path: routesPath, reason: result.reason },
        ];
      },
    },
  ],
  // `udo migrate`: one reversible ALTER migration, timestamped by the run clock.
  async migrate(ctx, _snapshot, diff, { writeIfNeeded }): Promise<PlannedAction[]> {
    const contents = await renderAlterMigration(ctx.doc, diff);
    const path = join(
      ctx.root,
      'database/migrations',
      `${migrationTimestamp(ctx.now)}_alter_${table(ctx)}_table.php`,
    );
    const changed = writeIfNeeded(path, contents);
    return [
      {
        artifact: 'migration-alter',
        kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
        path,
        contents,
        warning:
          diff.changed.length > 0
            ? `${diff.changed.length} field(s) have type/constraint changes - review TODO comments in the migration before running.`
            : undefined,
      },
    ];
  },
};
