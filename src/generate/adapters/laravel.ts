import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unwrittenHooksWarning, type Adapter, type ArtifactContext, type PlannedAction } from '../adapter.js';
import { pivotClasses, renderDayCast, renderModelBase, renderPivotClass } from '../model-base.js';
import { renderModelExtension } from '../model-extension.js';
import { renderMigration } from '../migration.js';
import { renderAlterMigration } from '../migration-alter.js';
import { renderFormRequest } from '../form-request.js';
import {
  extensionHookGaps,
  hasResourceFieldHooks,
  isGeneratedResource,
  renderResourceBase,
  renderResourceExtension,
  renderTransformer,
  resourceFieldMethod,
} from '../resource-transformer.js';
import { renderFactory } from '../factory.js';
import { renderControllerBase, renderControllerExtension } from '../controller-base.js';
import { renderLangStarter } from '../lang-starter.js';
import { injectRoutes, loadRoutesFile } from '../routes.js';
import { snapshotPath } from '../snapshot.js';
import { defaultTable, snakeToPascal } from '../../utils/naming.js';
import { usesDayCast } from '../../utils/doc.js';
import { pivotDocument, pivotTypeName } from '../../utils/pivot.js';
import { laravelMigrationDirs, planPivotMigrations } from '../pivot-migration.js';
import { createStampTime, formatStamp, nextStampTime } from '../migration-stamp.js';

/**
 * The Laravel backend adapter: model, migration, FormRequest, API Resource,
 * factory, controller, lang file and the route line.
 */

const table = (ctx: ArtifactContext) => ctx.doc.table ?? defaultTable(ctx.doc.resource);
const r = (ctx: ArtifactContext) => ctx.doc.resource;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether a PHP migration's source has a foreign key to `tableName`. */
function referencesTable(tableName: string): (source: string) => boolean {
  const re = new RegExp(`(?:constrained|->on)\\(\\s*['"]${escapeRe(tableName)}['"]`);
  return (source) => re.test(source);
}

function existingMigrationForTable(migrationsDir: string, tableName: string): string | null {
  if (!existsSync(migrationsDir)) return null;
  const suffix = `_create_${tableName}_table.php`;
  const match = readdirSync(migrationsDir).find((f) => f.endsWith(suffix));
  return match ? join(migrationsDir, match) : null;
}

/**
 * Whether the developer's `{R}Resource.php` is the extension of the
 * generated base (it says `extends {R}ResourceBase`), whatever the UDO
 * declares now. Only an auto transformer has a base.
 */
function extendsResourceBase(ctx: ArtifactContext): boolean {
  if ((ctx.doc.transformer ?? 'auto') !== 'auto') return false;
  const path = resourcePath(ctx);
  if (!existsSync(path)) return false;
  const contents = readFileSync(path, 'utf8');
  return !isGeneratedResource(contents, r(ctx)) && new RegExp(`\\bextends\\s+(?:\\\\?[\\w\\\\]+\\\\)?${r(ctx)}ResourceBase\\b`).test(contents);
}

const resourcePath = (ctx: ArtifactContext) => join(ctx.root, 'app/Http/Resources', `${r(ctx)}Resource.php`);

const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

/**
 * Appended values the developer's model has no accessor for: Eloquent then
 * sends null for each, whatever type the UDO gives it. All of them when the
 * model is about to be scaffolded.
 */
function missingAccessors(ctx: ArtifactContext): string | undefined {
  const names = Object.keys(ctx.doc.appends ?? {});
  if (names.length === 0) return undefined;
  const path = join(ctx.root, 'app/Models', `${r(ctx)}.php`);
  const source = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const missing = names.filter((name) => {
    const studly = snakeToPascal(name);
    const camel = studly.charAt(0).toLowerCase() + studly.slice(1);
    return !new RegExp(`function\\s+(?:get${studly}Attribute|${camel})\\s*\\(`).test(source);
  });
  if (missing.length === 0) return undefined;
  const stub = (name: string) => {
    const studly = snakeToPascal(name);
    return `    protected function ${studly.charAt(0).toLowerCase() + studly.slice(1)}(): \\Illuminate\\Database\\Eloquent\\Casts\\Attribute\n    {\n        return \\Illuminate\\Database\\Eloquent\\Casts\\Attribute::get(fn () => ...);\n    }`;
  };
  return (
    `${r(ctx)}: app/Models/${r(ctx)}.php has no accessor for the appended ${missing.length === 1 ? 'value' : 'values'} ${missing.join(', ')}, ` +
    `so the API sends null for ${missing.length === 1 ? 'it' : 'them'} until you add:\n` +
    missing.map(stub).join('\n')
  );
}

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
      // The Pivot class of each belongsToMany whose pivot has its own columns
      // or timestamps: the relation loads its join rows through it, so they
      // are cast as the UDO types them.
      // A Pivot class of this UDO's that no relation calls for any more (its
      // pivot dropped every column) is reported, never deleted: nothing
      // references it, but it sits beside files the developer owns.
      name: 'pivot-class',
      mode: 'custom',
      check: true,
      render: (ctx) => pivotClasses(ctx.doc).map(renderPivotClass).join('\n'),
      emit(ctx, { writeIfNeeded, list, read }) {
        const dir = join(ctx.root, 'app/Models/Generated');
        const actions = pivotClasses(ctx.doc).map((spec): PlannedAction => {
          const path = join(dir, `${pivotTypeName(spec)}.php`);
          const contents = renderPivotClass(spec);
          return { artifact: 'pivot-class', kind: writeIfNeeded(path, contents) ? 'WRITE' : 'SKIP-UNCHANGED', path, contents };
        });
        const mark = `Auto-generated from the ${ctx.doc.resource} UDO by udo-gen: a row of the `;
        for (const name of list(dir)) {
          const path = join(dir, name);
          if (!name.endsWith('Pivot.php') || actions.some((a) => a.path === path)) continue;
          if (!(read(path) ?? '').includes(mark)) continue;
          actions.push({
            artifact: 'pivot-class',
            kind: 'SKIP-EXISTS',
            path,
            reason: 'no longer generated: no pivot of the UDO declares columns or timestamps for it',
            warning: `app/Models/Generated/${name} is no longer generated: no belongsToMany of ${ctx.doc.resource} declares pivot columns or timestamps for it, and nothing references it. Delete it.`,
          });
        }
        return actions;
      },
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
      warning: missingAccessors,
    },
    {
      // Create-once: only if no create migration exists for the table, or
      // --force, which re-emits in place so the migration keeps its position
      // in the run order. The UDO snapshot for `udo migrate` rides along.
      name: 'migration',
      mode: 'custom',
      render: (ctx) => renderMigration(ctx.doc),
      async emit(ctx, { writeIfNeeded, list, read }) {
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
        const stamp = () =>
          formatStamp(createStampTime(migrationsDir, list(migrationsDir), ctx.now, '.php', referencesTable(table(ctx)), read));
        const path = existing ?? join(migrationsDir, `${stamp()}_create_${table(ctx)}_table.php`);
        // A foreign key a batch defers (a nullable key in a cycle) is left out
        // of the create migration, and of the snapshot, until its own migration.
        const migrationDoc = ctx.migrationDoc ?? ctx.doc;
        const contents = await renderMigration(migrationDoc);
        const changed = writeIfNeeded(path, contents);
        const snapPath = snapshotPath(ctx.root, r(ctx));
        const snapshotChanged = writeIfNeeded(snapPath, JSON.stringify(migrationDoc, null, 2) + '\n');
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
      // Create-once, after the create migration: the pivot table of each
      // belongsToMany, once both of its tables have a create migration.
      name: 'pivot-migration',
      mode: 'custom',
      // `udo check` reports a pivot migration udo gen would write.
      check: true,
      emit: (ctx, helpers) =>
        planPivotMigrations(ctx, helpers, {
          artifact: 'pivot-migration',
          ext: '.php',
          directories: laravelMigrationDirs,
          render: async (spec) => ({
            contents: await renderMigration(pivotDocument(spec), { id: false, pivotOf: { owner: spec.owner, relation: spec.relation } }),
          }),
        }),
    },
    {
      name: 'form-request',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'app/Http/Requests', `${r(ctx)}Request.php`),
      render: (ctx) => renderFormRequest(ctx.doc, ctx.config),
      optOut: (ctx) => ((ctx.doc.request ?? 'auto') === 'custom' ? 'request: "custom" in UDO' : null),
    },
    {
      // The plain regenerated resource, for a UDO without resource fields.
      name: 'transformer',
      mode: 'regenerate',
      enabled: (ctx) => !hasResourceFieldHooks(ctx.doc),
      path: (ctx) => resourcePath(ctx),
      render: (ctx) => renderTransformer(ctx.doc),
      optOut: (ctx) => {
        if ((ctx.doc.transformer ?? 'auto') === 'custom') return 'transformer: "custom" in UDO';
        // The UDO dropped its resource fields, but the file is the
        // developer's extension now: never overwrite it. Its base is still
        // regenerated (transformer-base), so the resource never goes stale.
        const path = resourcePath(ctx);
        if (existsSync(path) && !isGeneratedResource(readFileSync(path, 'utf8'), r(ctx))) {
          return (
            `${r(ctx)}Resource.php is yours (it extends ${r(ctx)}ResourceBase, which is still regenerated) and the UDO declares no resource fields now: ` +
            `delete it and app/Http/Resources/Generated/${r(ctx)}ResourceBase.php to go back to the single regenerated resource.`
          );
        }
        return null;
      },
    },
    {
      // With resource fields: the regenerated half of the pair, one abstract
      // hook per field (docs/specs/model-types.md section 8.1).
      name: 'transformer-base',
      mode: 'regenerate',
      // Also while the developer's extension still extends the base after the
      // UDO dropped every resource field: it is rendered with no hooks, so the
      // resource keeps sending exactly what the types say, and `udo check`
      // keeps comparing it.
      enabled: (ctx) => hasResourceFieldHooks(ctx.doc) || extendsResourceBase(ctx),
      path: (ctx) => join(ctx.root, 'app/Http/Resources/Generated', `${r(ctx)}ResourceBase.php`),
      render: (ctx) => renderResourceBase(ctx.doc),
      warning: (ctx) => {
        if (hasResourceFieldHooks(ctx.doc)) return undefined;
        const surplus = extensionHookGaps(ctx.doc, readFileSync(resourcePath(ctx), 'utf8')).surplus;
        return surplus.length > 0
          ? `${r(ctx)}: app/Http/Resources/${r(ctx)}Resource.php defines ${surplus.map((m) => `${m}()`).join(', ')}, which no resource field calls any more.`
          : undefined;
      },
    },
    {
      // The developer's half, scaffold-once. A file that is still the
      // regenerated resource (its generated header) is machine-owned and is
      // replaced; anything else is the developer's and is only checked.
      name: 'transformer-extension',
      mode: 'custom',
      enabled: (ctx) => hasResourceFieldHooks(ctx.doc),
      render: (ctx) => renderResourceExtension(ctx.doc),
      async emit(ctx, { writeIfNeeded, read }): Promise<PlannedAction[]> {
        const path = resourcePath(ctx);
        const existing = read(path);
        const takeover = existing !== null && isGeneratedResource(existing, r(ctx));
        const hooks = `app/Http/Resources/${r(ctx)}Resource.php`;
        if (existing === null || takeover || ctx.forceScaffold) {
          const contents = await renderResourceExtension(ctx.doc);
          const changed = writeIfNeeded(path, contents);
          return [
            {
              artifact: 'transformer-extension',
              kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
              path,
              contents,
              reason: takeover
                ? `It held the regenerated resource; ${r(ctx)} now declares resource fields, so it becomes the extension of ${r(ctx)}ResourceBase.`
                : undefined,
              warning: changed
                ? unwrittenHooksWarning(r(ctx), hooks, Object.keys(ctx.doc.resourceFields ?? {}).map((k) => `${resourceFieldMethod(k)}()`))
                : undefined,
            },
          ];
        }
        const gaps = extensionHookGaps(ctx.doc, existing);
        const warnings: string[] = [];
        if (gaps.missing.length > 0) {
          warnings.push(
            `${r(ctx)}: ${hooks} does not implement ${gaps.missing.map((m) => `${m.method}()`).join(', ')}, ` +
              `so PHP will refuse to load it. Add:\n` +
              gaps.missing.map((m) => `    protected function ${m.method}(Request $request): ${m.returnType}`).join('\n'),
          );
        }
        if (gaps.surplus.length > 0) {
          warnings.push(
            `${r(ctx)}: ${hooks} defines ${gaps.surplus.map((m) => `${m}()`).join(', ')}, which no resource field calls any more.`,
          );
        }
        // Hooks still as scaffolded throw until they return their value.
        const stubs = Object.keys(ctx.doc.resourceFields ?? {})
          .map(resourceFieldMethod)
          .filter((m) => existing.includes(`${r(ctx)}Resource::${m}() is not written yet`));
        const unwritten = unwrittenHooksWarning(r(ctx), hooks, stubs.map((m) => `${m}()`));
        if (unwritten) warnings.push(unwritten);
        return [
          {
            artifact: 'transformer-extension',
            kind: 'SKIP-EXISTS',
            path,
            reason: 'Scaffold-once file already exists. Pass --force-scaffold to overwrite.',
            ...(warnings.length > 0 ? { warning: warnings.join('\n') } : {}),
          },
        ];
      },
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
  // `udo migrate`: one reversible ALTER migration, dated by the run clock or a
  // second past the newest migration, so it runs after every existing one.
  async migrate(ctx, _snapshot, diff, { writeIfNeeded, list }): Promise<PlannedAction[]> {
    const contents = await renderAlterMigration(ctx.doc, diff);
    const dir = join(ctx.root, 'database/migrations');
    const path = join(dir, `${formatStamp(nextStampTime(list(dir), ctx.now))}_alter_${table(ctx)}_table.php`);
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
