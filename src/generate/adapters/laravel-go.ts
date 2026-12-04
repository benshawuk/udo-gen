import { basename, join } from 'node:path';
import { unwrittenHooksWarning, type Adapter, type ArtifactContext, type EmitHelpers, type PlannedAction } from '../adapter.js';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { goModule, handlerPackage, knownFactories, modelFile, scanModels, tableOf } from '../go/names.js';
import { buildGoResource, type GoResource } from '../go/resource.js';
import {
  renderFactory,
  hookStub,
  renderFieldsScaffold,
  renderForms,
  renderHandlerScaffold,
  renderHandlers,
  renderHooks,
  renderModel,
  renderModelExtension,
  renderResource,
  renderRuntime,
} from '../go/render.js';
import { createFunc, MIGRATIONS_DIR, patchRegistry, planChangeMigrations, renderCreateMigration } from '../go/migration.js';
import { emitCreateMigration } from '../create-migration.js';
import type { MigrationMove } from '../migration-order.js';
import { nextStampTime } from '../migration-stamp.js';
import { lex } from '../migration-source.js';
import { DEFAULT_API_ROUTES, patchRoutes } from '../go/routes.js';
import { planPivotMigrations } from '../pivot-migration.js';
import { pivotDocument } from '../../utils/pivot.js';
import { goEndpointWrites } from '../go/pivot-writes.js';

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
  buildGoResource(ctx.doc, ctx.config, goModule(ctx.root), scanModels(ctx.root));

const pkgDir = (ctx: ArtifactContext) => join(ctx.root, 'handlers', handlerPackage(ctx.doc));

const controllerCustom = (ctx: ArtifactContext) =>
  (ctx.doc.controller ?? 'auto') === 'custom' ? 'controller: "custom" in UDO' : null;

/** Appended values whose method the developer's model file does not declare, each with the stub to add. */
function missingAppends(ctx: ArtifactContext, r: GoResource): string[] {
  const own = join(ctx.root, 'models', `${r.modelFile}.go`);
  if (r.appends.length === 0 || !existsSync(own)) return [];
  const methods = scanModels(ctx.root).get(r.resource)?.methods ?? new Set<string>();
  return r.appends
    .filter((a) => !methods.has(a.go))
    .map(
      (a) =>
        `${r.resource}: the appended value ${a.name} is a compile error until models/${r.modelFile}.go declares\n` +
        `    func (m ${r.resource}) ${a.go}() ${a.returnType} {\n        // ...\n    }`,
    );
}

/** The `field...` hooks the developer's files in the handler package declare (fields.go, or any other). */
function declaredHooks(ctx: ArtifactContext): Set<string> {
  const dir = pkgDir(ctx);
  const hooks = new Set<string>();
  if (!existsSync(dir)) return hooks;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.go') || name.endsWith('_udo.go') || name.endsWith('_test.go')) continue;
    for (const m of readFileSync(join(dir, name), 'utf8').matchAll(/^func (field[A-Z]\w*)\(/gm)) hooks.add(m[1]!);
  }
  return hooks;
}

/**
 * Resource-field hooks the generated resource calls that the package does
 * not declare yet, each with its stub: until they exist the app does not
 * build (`undefined: fieldNextReviewOn`).
 */
function missingHooks(ctx: ArtifactContext): string | undefined {
  if (!existsSync(join(pkgDir(ctx), 'fields.go'))) return undefined;
  const r = res(ctx);
  const declared = declaredHooks(ctx);
  const missing = r.resourceFields.filter((rf) => !declared.has(rf.hook));
  if (missing.length === 0) return undefined;
  const pkg = r.pkg;
  return (
    `${r.resource}: the generated resource calls ${missing.map((m) => m.hook).join(', ')}, which handlers/${pkg}/ does not declare yet, ` +
    `so the app does not build until handlers/${pkg}/fields.go has
` +
    missing.map((rf) => hookStub(r, rf).map((l) => `    ${l.replace(/\t/g, '    ')}`).join('\n')).join('\n')
  );
}

/**
 * Resource-field hooks still as scaffolded (each returns its "is not written
 * yet" error): every endpoint that sends the resource answers 500 until they
 * are written. All of them when fields.go is about to be written.
 */
function unwrittenHooks(ctx: ArtifactContext): string | undefined {
  const r = res(ctx);
  if (r.resourceFields.length === 0) return undefined;
  const path = join(pkgDir(ctx), 'fields.go');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const stubs = r.resourceFields.filter((rf) => text === null || text.includes(`udo: ${r.resource}.${rf.name} is not written yet`));
  return unwrittenHooksWarning(r.resource, `handlers/${r.pkg}/fields.go`, stubs.map((rf) => `${rf.hook}()`));
}

/** Hooks the package still declares for resource fields the UDO no longer has. */
function surplusHooks(ctx: ArtifactContext): string | undefined {
  const r = res(ctx);
  const called = new Set(r.resourceFields.map((rf) => rf.hook));
  const surplus = [...declaredHooks(ctx)].filter((h) => !called.has(h)).sort();
  if (surplus.length === 0) return undefined;
  return (
    `${r.resource}: ${surplus.join(', ')} in handlers/${r.pkg}/ ${surplus.length === 1 ? 'is' : 'are'} no longer called: ` +
    'the UDO declares no such resource field. Delete ' + (surplus.length === 1 ? 'it' : 'them') +
    ' (a hook returning a type udo gen no longer generates stops the build).'
  );
}

/** A handler scaffold from before Override: its exported actions are no longer routed. */
function oldScaffold(own: string, pkg: string): string | undefined {
  if (!existsSync(own)) return undefined;
  const text = readFileSync(own, 'utf8');
  const old = [...text.matchAll(/^func (Index|Show|Store|Update|Destroy)\(\w+ \*web\.Request\) \*web\.Response/gm)].map((m) => m[1]!);
  if (old.length === 0) return undefined;
  return (
    `handlers/${pkg}/${pkg}.go was scaffolded before routes went through ${pkg}.Resource(): its ${old.join(', ')} ` +
    `${old.length === 1 ? 'is' : 'are'} no longer routed. Move any changed body into an Override field ` +
    `(func init() { Override.Store = Store }, see ${pkg}_udo.go), or delete ${old.length === 1 ? 'it' : 'them'} if unchanged.`
  );
}

/**
 * controller: "custom": the generated handlers file is removed when the
 * developer's sibling file does not use it, else left in place with a
 * warning. The developer's file is never touched.
 */
function staleHandlers(ctx: ArtifactContext, path: string, own: string, reason: string): PlannedAction[] {
  if (!existsSync(path)) return [{ artifact: 'go-handlers', kind: 'SKIP-OPTED-OUT', path, reason }];
  if (!/^\/\/ Code generated by udo-gen.*DO NOT EDIT\.$/m.test(readFileSync(path, 'utf8'))) {
    return [{ artifact: 'go-handlers', kind: 'SKIP-OPTED-OUT', path, reason, warning: `${path} is not udo-gen's; left in place.` }];
  }
  const ownText = existsSync(own) ? readFileSync(own, 'utf8') : '';
  const uses = /\b(Override|Resource\(\)|udo(Index|Show|Store|Update|Destroy|Query|Find|With|Action)\b)/.exec(
    ownText.replace(/^\s*\/\/.*$/gm, ''),
  );
  if (uses) {
    return [
      {
        artifact: 'go-handlers',
        kind: 'SKIP-OPTED-OUT',
        path,
        reason,
        warning: `controller: "custom": ${path} is no longer generated or routed, but ${own} still uses ${uses[0]} from it, so it is left in place. Remove that use, then delete the file.`,
      },
    ];
  }
  if (!ctx.dryRun) rmSync(path);
  return [
    {
      artifact: 'go-handlers',
      kind: 'DELETE',
      path,
      reason: `${reason}: the generated handlers are no longer used; ${own.slice(ctx.root.length + 1)} is yours and stays.`,
    },
  ];
}

function registryPath(root: string): string {
  return join(root, MIGRATIONS_DIR, 'migrations.go');
}

function registryAction(
  ctx: ArtifactContext,
  entries: { name: string; func: string }[],
  helpers: Pick<EmitHelpers, 'read' | 'writeIfNeeded'>,
  artifact: string,
  renames: MigrationMove[] = [],
): PlannedAction {
  const path = registryPath(ctx.root);
  const existing = helpers.read(path);
  const patch = patchRegistry(
    existing,
    entries,
    renames.map((m) => ({ from: basename(m.from, '.go'), to: basename(m.to, '.go') })),
  );
  if (!patch.changed) {
    return { artifact, kind: 'SKIP-PATCH-PRESENT', path, reason: 'Migration already registered in migrations.All' };
  }
  helpers.writeIfNeeded(path, patch.contents);
  return { artifact, kind: 'PATCH', path, contents: patch.contents };
}

/**
 * A model type the app already declares in a file of its own (the skeleton's
 * auth `User` in models/user.go): generating the resource would declare it a
 * second time in models/{name}_udo.go, and the app would not build.
 */
function preflight(ctx: ArtifactContext): void {
  const dir = join(ctx.root, 'models');
  if (!existsSync(dir)) return;
  const ours = `${modelFile(ctx.doc)}_udo.go`;
  const declares = new RegExp(`^type\\s+${ctx.doc.resource}\\s+(?:struct\\b|=)`, 'm');
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.go') || name === ours) continue;
    if (!declares.test(lex(readFileSync(join(dir, name), 'utf8'), '.go').mask)) continue;
    throw new Error(
      `${ctx.doc.resource}: models/${name} already declares the ${ctx.doc.resource} type, and udo gen would declare it again in models/${ours}, so the app would not build. ` +
        (ctx.doc.resource === 'User'
          ? 'The skeleton\'s auth User stays hand-written: describe the UDO "typeOnly": true (frontend types only), or give it another resource name. '
          : `Rename the resource, or move the ${ctx.doc.resource} type out of models/${name}. `) +
        'See node_modules/udo-gen/docs/backends/laravel-go.md.',
    );
  }
}

export const laravelGoAdapter: Adapter = {
  name: 'laravel-go',
  description: 'Laravel Go (go.laravel.com): Go models, migrations, validation, resources, handlers, routes',
  artifacts: [
    {
      // Checks only: throws before any file is written when the model would be declared twice.
      name: 'go-preflight',
      mode: 'custom',
      emit(ctx): PlannedAction[] {
        preflight(ctx);
        return [];
      },
    },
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
      // Regenerated, as a custom artifact so the plan can carry its warnings:
      // relations and eager loads left out until their models exist, and
      // appended values whose method the developer's file lacks.
      name: 'go-model',
      mode: 'custom',
      check: true,
      render: (ctx) => renderModel(res(ctx)),
      emit(ctx, { writeIfNeeded }): PlannedAction[] {
        const r = res(ctx);
        const path = join(ctx.root, 'models', `${modelFile(ctx.doc)}_udo.go`);
        const contents = renderModel(r);
        const changed = writeIfNeeded(path, contents);
        const warnings = [...r.warnings, ...missingAppends(ctx, r)];
        return [
          {
            artifact: 'go-model',
            kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
            path,
            contents,
            warning: warnings.length > 0 ? warnings.join('\n! ') : undefined,
          },
        ];
      },
    },
    {
      name: 'go-model-extension',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.root, 'models', `${modelFile(ctx.doc)}.go`),
      render: (ctx) => renderModelExtension(res(ctx)),
    },
    {
      // Create-once, placed by the order rule, registered in migrations.All,
      // with the UDO snapshot for `udo migrate` riding along (create-migration.ts).
      name: 'go-migration',
      mode: 'custom',
      render: (ctx) => renderCreateMigration(ctx.doc, goModule(ctx.root)).contents,
      emit: (ctx, helpers) =>
        emitCreateMigration(
          ctx,
          helpers,
          {
            artifact: 'go-migration',
            ext: '.go',
            render: (doc) => {
              const rendered = renderCreateMigration(doc, goModule(ctx.root));
              return { contents: rendered.contents, warning: rendered.warnings.length > 0 ? rendered.warnings.join(' ') : undefined };
            },
            register: (file, moves, h) =>
              registryAction(ctx, [{ name: basename(file, '.go'), func: createFunc(tableOf(ctx.doc)) }], h, 'go-migration', moves),
          },
          'laravel-go',
        ),
    },
    {
      // Create-once, after the create migration: the pivot table of each
      // belongsToMany, once both of its tables have a create migration, and
      // registered in migrations.All.
      name: 'go-pivot-migration',
      mode: 'custom',
      // `udo check` reports a pivot migration udo gen would write.
      check: true,
      emit: (ctx, helpers) =>
        planPivotMigrations(ctx, helpers, {
          artifact: 'go-pivot-migration',
          ext: '.go',
          render: (spec) => {
            const rendered = renderCreateMigration(pivotDocument(spec), goModule(ctx.root), {
              id: false,
              pivotOf: { owner: spec.owner, relation: spec.relation },
            });
            return { contents: rendered.contents, warning: rendered.warnings.join(' ') || undefined };
          },
          register: (c, h, file, spec) =>
            registryAction(c, [{ name: basename(file, '.go'), func: createFunc(spec.table) }], h, 'go-pivot-migration'),
        }),
    },
    {
      name: 'go-forms',
      mode: 'regenerate',
      path: (ctx) => join(pkgDir(ctx), 'forms_udo.go'),
      render: (ctx) => renderForms(res(ctx)),
      // Under request: "custom" it holds only the relation endpoints' bodies, when there are any.
      optOut: (ctx) =>
        (ctx.doc.request ?? 'auto') === 'custom' && goEndpointWrites(res(ctx)).length === 0 ? 'request: "custom" in UDO' : null,
    },
    {
      name: 'go-resource',
      mode: 'regenerate',
      path: (ctx) => join(pkgDir(ctx), 'resource_udo.go'),
      render: (ctx) => renderResource(res(ctx)),
      optOut: (ctx) =>
        (ctx.doc.transformer ?? 'auto') === 'custom' ? 'transformer: "custom" in UDO' : null,
      warning: surplusHooks,
    },
    {
      // The resource-field hooks, written once (docs/specs/model-types.md
      // 8.2). The generated resource calls each by name, so a field added
      // later is a compile error; the plan prints the stub to add.
      name: 'go-fields',
      mode: 'scaffold-once',
      path: (ctx) => join(pkgDir(ctx), 'fields.go'),
      render: (ctx) => renderFieldsScaffold(res(ctx)),
      enabled: (ctx) => Object.keys(ctx.doc.resourceFields ?? {}).length > 0,
      optOut: (ctx) =>
        (ctx.doc.transformer ?? 'auto') === 'custom' ? 'transformer: "custom" in UDO' : null,
      warning: (ctx) => [missingHooks(ctx), unwrittenHooks(ctx)].filter(Boolean).join('\n') || undefined,
    },
    {
      name: 'go-factory',
      mode: 'regenerate',
      path: (ctx) => join(ctx.root, 'database', 'factories', `${modelFile(ctx.doc)}_udo.go`),
      render: (ctx) => renderFactory(res(ctx), knownFactories(ctx.root)),
      optOut: (ctx) => ((ctx.doc.factory ?? 'auto') === false ? 'factory: false in UDO' : null),
    },
    {
      // Regenerated, as a custom artifact: with controller: "custom" it
      // removes the stale generated handlers, and it warns about a handler
      // scaffold written before the Override design.
      name: 'go-handlers',
      mode: 'custom',
      check: true,
      render: (ctx) => renderHandlers(res(ctx)),
      emit(ctx, { writeIfNeeded }): PlannedAction[] {
        const pkg = handlerPackage(ctx.doc);
        const path = join(pkgDir(ctx), `${pkg}_udo.go`);
        const own = join(pkgDir(ctx), `${pkg}.go`);
        const custom = controllerCustom(ctx);
        if (custom) return staleHandlers(ctx, path, own, custom);
        const contents = renderHandlers(res(ctx));
        const changed = writeIfNeeded(path, contents);
        return [
          { artifact: 'go-handlers', kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path, contents, warning: oldScaffold(own, pkg) },
        ];
      },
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
      check: true,
      emit(ctx, { writeIfNeeded, read }): PlannedAction[] {
        const path = join(ctx.root, 'routes', 'api.go');
        const existing = read(path) ?? DEFAULT_API_ROUTES;
        const result = patchRoutes(existing, ctx.doc, ctx.config, goModule(ctx.root));
        if (result.changed || read(path) === null) {
          writeIfNeeded(path, result.contents);
          return [{ artifact: 'go-routes', kind: 'PATCH', path, contents: result.contents, warning: result.warning }];
        }
        return [{ artifact: 'go-routes', kind: 'SKIP-PATCH-PRESENT', path, reason: result.reason }];
      },
    },
  ],
  // `udo migrate`: forward-only Go migrations, one table change per file,
  // each registered in migrations.All.
  migrate(ctx, _snapshot, diff, helpers): PlannedAction[] {
    const { writeIfNeeded } = helpers;
    const module = goModule(ctx.root);
    const base = nextStampTime(helpers.list(join(ctx.root, MIGRATIONS_DIR)), ctx.now);
    const planned = planChangeMigrations(ctx.doc, diff, base, module);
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
          helpers,
          'go-migration-change',
        ),
      );
    }
    return actions;
  },
};
