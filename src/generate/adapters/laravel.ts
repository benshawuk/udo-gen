import { existsSync, readFileSync } from 'node:fs';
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
import { defaultTable, snakeToPascal } from '../../utils/naming.js';
import { usesDayCast } from '../../utils/doc.js';
import { pivotDocument, pivotTypeName } from '../../utils/pivot.js';
import { laravelMigrationDirs, planPivotMigrations } from '../pivot-migration.js';
import { formatStamp, nextStampTime } from '../migration-stamp.js';
import { emitCreateMigration } from '../create-migration.js';

/**
 * The Laravel backend adapter: model, migration, FormRequest, API Resource,
 * factory, controller, lang file and the route line.
 */

const table = (ctx: ArtifactContext) => ctx.doc.table ?? defaultTable(ctx.doc.resource);
const r = (ctx: ArtifactContext) => ctx.doc.resource;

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
 * The source of a PHP class under app/ (App\ is app/, as Composer maps it),
 * with every trait it uses and every class it extends that is also under
 * app/, a few levels deep: where an accessor may be declared.
 */
function classSources(root: string, path: string, depth = 0, seen = new Set<string>()): string[] {
  if (seen.has(path) || !existsSync(path)) return [];
  seen.add(path);
  const source = readFileSync(path, 'utf8');
  if (depth >= 4) return [source];
  const classAt = source.search(/\b(?:class|trait)\s+\w+/);
  if (classAt === -1) return [source];
  const head = source.slice(0, classAt);
  const body = source.slice(classAt);
  const namespace = /\bnamespace\s+([\w\\]+)\s*;/.exec(head)?.[1] ?? '';
  const imports = new Map<string, string>();
  for (const m of head.matchAll(/^\s*use\s+([\w\\]+)(?:\s+as\s+(\w+))?\s*;/gm)) {
    imports.set(m[2] ?? m[1]!.split('\\').pop()!, m[1]!);
  }
  const resolveName = (name: string): string => {
    if (name.startsWith('\\')) return name.slice(1);
    const [first, ...rest] = name.split('\\');
    const imported = imports.get(first!);
    if (imported) return [imported, ...rest].join('\\');
    return namespace ? `${namespace}\\${name}` : name;
  };
  const names = [
    ...[/^\s*(?:abstract\s+|final\s+)?(?:class|trait)\s+\w+\s+extends\s+([\w\\]+)/m.exec(body)?.[1]].filter((n): n is string => !!n),
    ...[...body.matchAll(/^\s*use\s+([\w\\\s,]+?)\s*[;{]/gm)].flatMap((m) => m[1]!.split(',').map((n) => n.trim())),
  ];
  const out = [source];
  for (const name of names) {
    const full = resolveName(name);
    if (!full.startsWith('App\\')) continue;
    out.push(...classSources(root, join(root, 'app', ...full.slice(4).split('\\')) + '.php', depth + 1, seen));
  }
  return out;
}

/**
 * Appended values the developer's model has no accessor for (in the model,
 * a trait it uses or a class it extends, under app/): Eloquent then sends
 * null for each, whatever type the UDO gives it, or answers 500 under strict
 * mode. All of them when the model is about to be scaffolded.
 */
function missingAccessors(ctx: ArtifactContext): string | undefined {
  const names = Object.keys(ctx.doc.appends ?? {});
  if (names.length === 0) return undefined;
  const sources = classSources(ctx.root, join(ctx.root, 'app/Models', `${r(ctx)}.php`));
  const missing = names.filter((name) => {
    const studly = snakeToPascal(name);
    const camel = studly.charAt(0).toLowerCase() + studly.slice(1);
    const re = new RegExp(`function\\s+(?:get${studly}Attribute|${camel})\\s*\\(`);
    return !sources.some((source) => re.test(source));
  });
  if (missing.length === 0) return undefined;
  const stub = (name: string) => {
    const studly = snakeToPascal(name);
    return `    protected function ${studly.charAt(0).toLowerCase() + studly.slice(1)}(): \\Illuminate\\Database\\Eloquent\\Casts\\Attribute\n    {\n        return \\Illuminate\\Database\\Eloquent\\Casts\\Attribute::get(fn () => ...);\n    }`;
  };
  const one = missing.length === 1;
  return (
    `${r(ctx)}: app/Models/${r(ctx)}.php (with its traits and parent classes) has no accessor for the appended ${one ? 'value' : 'values'} ${missing.join(', ')}, ` +
    `so the API sends null for ${one ? 'it' : 'them'} (or answers 500 under Model::shouldBeStrict()) until you add:\n` +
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
      // Create-once, placed by the order rule, with the UDO snapshot for
      // `udo migrate` riding along (create-migration.ts).
      name: 'migration',
      mode: 'custom',
      render: (ctx) => renderMigration(ctx.doc),
      emit: (ctx, helpers) =>
        emitCreateMigration(
          ctx,
          helpers,
          {
            artifact: 'migration',
            ext: '.php',
            directories: laravelMigrationDirs,
            render: async (doc) => ({ contents: await renderMigration(doc) }),
          },
          'laravel',
        ),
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
      render: (ctx) => renderControllerBase(ctx.doc, ctx.config),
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
          {
            artifact: 'routes',
            kind: 'SKIP-PATCH-PRESENT',
            path: routesPath,
            reason: result.reason,
            ...(result.warning ? { warning: result.warning } : {}),
          },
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
