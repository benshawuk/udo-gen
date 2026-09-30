import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planAndGenerate } from '../../src/generate/index.js';
import {
  backendNames,
  frontendNames,
  getFrontend,
  previewableArtifacts,
  registerFrontend,
  type FrontendAdapter,
} from '../../src/generate/adapter.js';
import { typescriptCore } from '../../src/generate/adapters/index.js';
import type { UdoDocument } from '../../src/types.js';

const doc: UdoDocument = {
  udoVersion: 1,
  resource: 'Widget',
  fields: { name: { type: 'string', required: true } },
};

describe('adapter registry', () => {
  it('registers the built-in stacks', () => {
    expect(backendNames()).toContain('laravel');
    expect(frontendNames()).toEqual(expect.arrayContaining(['react', 'autoform']));
    expect(getFrontend('react')?.base).toBe(typescriptCore);
  });

  it('exposes every renderable artifact to gen-preview once', () => {
    const names = [...previewableArtifacts().keys()];
    for (const n of ['model-base', 'migration', 'ts-module', 'urpc-resource', 'react-page', 'autoform-config']) {
      expect(names).toContain(n);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('runs a newly registered frontend target without touching the orchestrator', async () => {
    const svelte: FrontendAdapter = {
      name: 'test-svelte',
      base: typescriptCore,
      artifacts: [
        {
          name: 'svelte-page',
          mode: 'scaffold-once',
          path: (ctx) => join(ctx.frontendDir, 'routes', `${ctx.doc.resource}.svelte`),
          render: (ctx) => `<h1>${ctx.doc.resource}</h1>\n`,
        },
      ],
    };
    registerFrontend(svelte);

    const out = mkdtempSync(join(tmpdir(), 'udo-adapter-'));
    const plan = await planAndGenerate(doc, { out, target: 'test-svelte', config: {} });
    const artifacts = plan.map((p) => p.artifact);

    // Backend, then the shared TS layer, then the target, then the manifests, then routes.
    expect(artifacts.indexOf('model-base')).toBe(0);
    expect(artifacts.indexOf('ts-module')).toBeLessThan(artifacts.indexOf('svelte-page'));
    expect(artifacts.indexOf('svelte-page')).toBeLessThan(artifacts.indexOf('manifest'));
    expect(artifacts[artifacts.length - 1]).toBe('routes');
    expect(artifacts).not.toContain('react-page');
    expect(readFileSync(join(out, 'resources/js/routes/Widget.svelte'), 'utf8')).toBe('<h1>Widget</h1>\n');

    const again = await planAndGenerate(doc, { out, target: 'test-svelte', config: {} });
    expect(again.find((p) => p.artifact === 'svelte-page')?.kind).toBe('SKIP-EXISTS');
  });

  it('rejects an unknown target', async () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-adapter-'));
    await expect(planAndGenerate(doc, { out, target: 'nope', config: {} })).rejects.toThrow(
      /Unknown frontend target 'nope'/,
    );
  });
});
