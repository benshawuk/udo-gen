import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelTypesPath } from '../../config.js';
import type { Adapter, ArtifactContext, CustomArtifact, EmitHelpers, FrontendAdapter } from '../adapter.js';
import { missingTargetWarnings, renderTsModule, renderWireTypes } from '../ts-module.js';
import {
  buildUrpcManifest,
  isGeneratedUrpcClient,
  relationRuntimeWarning,
  renderUrpcResource,
  renderUrpcRuntime,
  urpcRuntimeHasRelations,
} from '../urpc.js';
import {
  autoformRouteKeyWarning,
  renderAutoformGenerated,
  renderAutoformConfig,
  renderAutoformForm,
} from '../autoform.js';
import { buildManifest, buildModelTypesFile, type DirectoryView } from '../manifest.js';
import { renderScaffoldPage, renderResourcePageRuntime, scaffoldPagePath } from '../react-scaffold.js';

const udoDir = (ctx: ArtifactContext) => join(ctx.frontendDir, 'udo');

const view = (helpers: EmitHelpers): DirectoryView => ({ list: helpers.list, read: helpers.read });

/** The project's URPC runtime as it is on disk, or null when it has none yet. */
function urpcRuntime(ctx: ArtifactContext): string | null {
  const path = join(ctx.frontendDir, 'lib/urpc/client.ts');
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/**
 * A regenerated file whose contents come from a whole directory, not one UDO.
 * It sees the directory as the run does (planned writes included), so
 * `udo check` builds it from what generation would leave there.
 */
function directoryManifest(
  name: string,
  file: (ctx: ArtifactContext) => string | null,
  build: (ctx: ArtifactContext, path: string, view: DirectoryView) => string,
): CustomArtifact {
  return {
    name,
    mode: 'custom',
    appliesTo: 'both',
    check: true,
    enabled: (ctx) => file(ctx) !== null,
    emit(ctx, helpers) {
      const path = file(ctx)!;
      const contents = build(ctx, path, view(helpers));
      const changed = helpers.writeIfNeeded(path, contents);
      return [{ artifact: name, kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path, contents }];
    },
  };
}

const inUdoDir = (file: string) => (ctx: ArtifactContext) => join(udoDir(ctx), file);

/**
 * The shared TypeScript layer every frontend target builds on: the typed UDO
 * module (types + Zod + endpoint), the URPC client, and the two manifests.
 */
export const typescriptCore: Adapter = {
  name: 'typescript',
  description: 'TS module (types, Zod, endpoint), URPC client and manifests',
  artifacts: [
    {
      name: 'ts-module',
      mode: 'regenerate',
      appliesTo: 'both',
      path: (ctx) => join(udoDir(ctx), `${ctx.doc.resource}.ts`),
      render: (ctx) => renderTsModule(ctx.doc, ctx.config),
      warning: (ctx) =>
        missingTargetWarnings(ctx.doc, (t) => existsSync(join(udoDir(ctx), `${t}.ts`))).join('\n! ') || undefined,
    },
    {
      // DayString, InstantString, Loaded and NullAsOptional, shared by every module.
      name: 'wire-types',
      mode: 'regenerate',
      appliesTo: 'both',
      path: (ctx) => join(udoDir(ctx), 'wire-types.ts'),
      render: (ctx) => renderWireTypes(ctx.config),
    },
    {
      // The project owns the transport wiring.
      name: 'urpc-runtime',
      mode: 'scaffold-once',
      path: (ctx) => join(ctx.frontendDir, 'lib/urpc/client.ts'),
      render: () => renderUrpcRuntime(),
    },
    {
      name: 'urpc-resource',
      mode: 'regenerate',
      path: (ctx) => join(udoDir(ctx), `${ctx.doc.resource}.urpc.ts`),
      render: (ctx) => renderUrpcResource(ctx.doc, ctx.config, urpcRuntimeHasRelations(urpcRuntime(ctx))),
      // The relation methods need the runtime's relationWrite, which a project
      // scaffolded before them lacks; the client then omits them and says so.
      warning: (ctx) => (urpcRuntimeHasRelations(urpcRuntime(ctx)) ? undefined : relationRuntimeWarning(ctx.doc, ctx.config)),
    },
    {
      // A type-only module exports no endpoint, so a URPC client left from
      // when the resource was a full UDO would no longer compile: remove it
      // (`udo check` reports it stale until then).
      name: 'urpc-resource-retired',
      mode: 'custom',
      appliesTo: 'typeOnly',
      check: true,
      emit: (ctx, helpers) => {
        const path = join(udoDir(ctx), `${ctx.doc.resource}.urpc.ts`);
        if (!isGeneratedUrpcClient(helpers.read(path))) return [];
        helpers.remove(path);
        return [
          {
            artifact: 'urpc-resource-retired',
            kind: 'DELETE',
            path,
            reason: `${ctx.doc.resource} is type-only, so it has no URPC client`,
          },
        ];
      },
    },
  ],
  finalize: [
    directoryManifest('manifest', inUdoDir('index.ts'), (ctx, _path, v) => buildManifest(udoDir(ctx), v)),
    // The single `urpc` object over all *.urpc.ts.
    directoryManifest('urpc-manifest', inUdoDir('urpc.ts'), (ctx, _path, v) => buildUrpcManifest(udoDir(ctx), v)),
    // Every module's model types by name, at frontend.modelTypes.path (false: none).
    directoryManifest(
      'model-types',
      (ctx) => {
        const rel = modelTypesPath(ctx.config);
        return rel === null ? null : join(ctx.frontendDir, rel);
      },
      (ctx, path, v) => buildModelTypesFile(udoDir(ctx), path, ctx.config, v),
    ),
  ],
};

const featureDir = (ctx: ArtifactContext) =>
  join(ctx.frontendDir, 'features', scaffoldPagePath(ctx.doc).featureDir);

/** udo-gen's own React runtime: a ResourcePage scaffold per resource. */
export const reactAdapter: FrontendAdapter = {
  name: 'react',
  description: 'ResourcePage scaffold per resource plus its runtime (default)',
  base: typescriptCore,
  artifacts: [
    {
      name: 'react-page',
      mode: 'scaffold-once',
      enabled: (ctx) => ctx.options.reactPage !== false,
      path: (ctx) => join(featureDir(ctx), scaffoldPagePath(ctx.doc).filename),
      render: (ctx) => renderScaffoldPage(ctx.doc),
    },
    {
      // One-time install per project.
      name: 'resource-page-runtime',
      mode: 'scaffold-once',
      // Spec 09: its own setting, which defaults to reactPage's.
      enabled: (ctx) =>
        typeof ctx.options.resourcePageRuntime === 'boolean'
          ? ctx.options.resourcePageRuntime
          : ctx.options.reactPage !== false,
      path: (ctx) => join(ctx.frontendDir, 'lib/udo-ui/resource-page.tsx'),
      render: () => renderResourcePageRuntime(),
    },
  ],
};

/** autoform: validation (regen) + feature config and form body (scaffold-once). */
export const autoformAdapter: FrontendAdapter = {
  name: 'autoform',
  description: 'autoform validation (regenerated), feature config and form (scaffold-once)',
  base: typescriptCore,
  artifacts: [
    {
      name: 'autoform-generated',
      mode: 'regenerate',
      path: (ctx) => join(featureDir(ctx), 'validation', 'generated.ts'),
      render: (ctx) => renderAutoformGenerated(ctx.doc, ctx.config),
      warning: (ctx) => autoformRouteKeyWarning(ctx.doc),
    },
    {
      name: 'autoform-config',
      mode: 'scaffold-once',
      path: (ctx) => join(featureDir(ctx), 'validation', 'autoform-config.ts'),
      render: (ctx) => renderAutoformConfig(ctx.doc, ctx.config),
    },
    {
      // The form-body component that makes the config actually render.
      name: 'autoform-form',
      mode: 'scaffold-once',
      path: (ctx) =>
        join(featureDir(ctx), scaffoldPagePath(ctx.doc).filename.replace('-page.tsx', '-form.tsx')),
      render: (ctx) => renderAutoformForm(ctx.doc, ctx.config),
    },
  ],
};
