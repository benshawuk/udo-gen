import { join } from 'node:path';
import type { Adapter, ArtifactContext, CustomArtifact, FrontendAdapter } from '../adapter.js';
import { renderTsModule } from '../ts-module.js';
import { renderUrpcRuntime, renderUrpcResource, buildUrpcManifest } from '../urpc.js';
import {
  autoformRouteKeyWarning,
  renderAutoformGenerated,
  renderAutoformConfig,
  renderAutoformForm,
} from '../autoform.js';
import { buildManifest } from '../manifest.js';
import { renderScaffoldPage, renderResourcePageRuntime, scaffoldPagePath } from '../react-scaffold.js';

const udoDir = (ctx: ArtifactContext) => join(ctx.frontendDir, 'udo');

/** A regenerated file whose contents come from a whole directory, not one UDO. */
function directoryManifest(
  name: string,
  file: string,
  build: (dir: string) => string,
): CustomArtifact {
  return {
    name,
    mode: 'custom',
    emit(ctx, { writeIfNeeded }) {
      const path = join(udoDir(ctx), file);
      const contents = build(udoDir(ctx));
      const changed = writeIfNeeded(path, contents);
      return [{ artifact: name, kind: changed ? 'WRITE' : 'SKIP-UNCHANGED', path, contents }];
    },
  };
}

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
      path: (ctx) => join(udoDir(ctx), `${ctx.doc.resource}.ts`),
      render: (ctx) => renderTsModule(ctx.doc, ctx.config),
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
      render: (ctx) => renderUrpcResource(ctx.doc),
    },
  ],
  finalize: [
    directoryManifest('manifest', 'index.ts', buildManifest),
    // The single `urpc` object over all *.urpc.ts.
    directoryManifest('urpc-manifest', 'urpc.ts', buildUrpcManifest),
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
      enabled: (ctx) => ctx.options.reactPage !== false,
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
