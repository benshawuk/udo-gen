import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProjectConfig, configPath, ProjectConfigError } from '../src/config.js';

function projectWithConfig(contents: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-config-'));
  if (contents !== null) {
    mkdirSync(join(root, 'udo'), { recursive: true });
    writeFileSync(configPath(root), contents, 'utf8');
  }
  return root;
}

describe('loadProjectConfig', () => {
  it('returns an empty config when the project has none', () => {
    expect(loadProjectConfig(projectWithConfig(null))).toEqual({});
  });

  it('reads route middleware and tenancy facts', () => {
    const root = projectWithConfig(`{
      "routes": { "middleware": ["auth:sanctum"] },
      "tenant": {
        "key": "organisation_id",
        "trait": "App\\\\Models\\\\Concerns\\\\BelongsToOrganisation"
      }
    }`);
    const config = loadProjectConfig(root);
    expect(config.routes?.middleware).toEqual(['auth:sanctum']);
    expect(config.tenant?.key).toBe('organisation_id');
    expect(config.tenant?.trait).toBe('App\\Models\\Concerns\\BelongsToOrganisation');
  });

  it('allows comments and trailing commas (JSONC, like the UDO files)', () => {
    const root = projectWithConfig(`{
      // every generated route sits behind auth
      "routes": { "middleware": ["auth:sanctum"], },
    }`);
    expect(loadProjectConfig(root).routes?.middleware).toEqual(['auth:sanctum']);
  });

  it('accepts an empty middleware list (block, but no group)', () => {
    const root = projectWithConfig(`{ "routes": { "middleware": [] } }`);
    expect(loadProjectConfig(root).routes?.middleware).toEqual([]);
  });

  it('rejects an unknown property rather than ignoring a typo', () => {
    const root = projectWithConfig(`{ "route": { "middleware": ["auth:sanctum"] } }`);
    expect(() => loadProjectConfig(root)).toThrow(ProjectConfigError);
    expect(() => loadProjectConfig(root)).toThrow(/unknown property: 'route'/);
  });

  it('rejects routes without middleware, so the fact is never half-declared', () => {
    const root = projectWithConfig(`{ "routes": {} }`);
    expect(() => loadProjectConfig(root)).toThrow(ProjectConfigError);
  });

  it('rejects a tenant key that is not a column name', () => {
    const root = projectWithConfig(`{ "tenant": { "key": "Organisation ID" } }`);
    expect(() => loadProjectConfig(root)).toThrow(ProjectConfigError);
  });

  it('reads the backend', () => {
    const root = projectWithConfig(`{ "backend": "laravel-go" }`);
    expect(loadProjectConfig(root).backend).toBe('laravel-go');
  });

  it('rejects a backend that is not a registry-style name', () => {
    const root = projectWithConfig(`{ "backend": "Laravel Go" }`);
    expect(() => loadProjectConfig(root)).toThrow(ProjectConfigError);
    expect(() => loadProjectConfig(projectWithConfig(`{ "backend": 3 }`))).toThrow(ProjectConfigError);
  });

  it('accepts a model-types path outside the udo directory or under a lower-case name in it', () => {
    for (const path of ['types/model.ts', 'udo/model-types.ts', 'udo/sub/Types.ts']) {
      const root = projectWithConfig(`{ "frontend": { "modelTypes": { "path": "${path}" } } }`);
      expect(loadProjectConfig(root).frontend?.modelTypes).toEqual({ path });
    }
  });

  it('rejects a model-types path that is a module, a URPC client, a manifest, or outside the frontend root', () => {
    const problem = (path: string) => {
      const root = projectWithConfig(`{ "frontend": { "modelTypes": { "path": "${path}" } } }`);
      try {
        loadProjectConfig(root);
      } catch (e) {
        expect(e).toBeInstanceOf(ProjectConfigError);
        return (e as ProjectConfigError).problems.join('\n');
      }
      return '';
    };
    expect(problem('udo/Types.ts')).toMatch(/taken for a resource module/);
    expect(problem('UDO/Types.ts')).toMatch(/taken for a resource module/);
    expect(problem('udo/types.urpc.ts')).toMatch(/taken for a resource module or URPC client/);
    for (const path of ['udo/index.ts', 'udo/urpc.ts', 'udo/wire-types.ts', 'udo/Wire-Types.ts', 'lib/urpc/client.ts']) {
      expect(problem(path)).toMatch(/would overwrite a file udo-gen already writes/);
    }
    for (const path of ['../model.ts', 'types/../../model.ts', './udo/Types.ts']) {
      expect(problem(path)).toMatch(/must stay inside the frontend root/);
    }
  });

  it('rejects malformed JSON', () => {
    const root = projectWithConfig(`{ "routes": `);
    expect(() => loadProjectConfig(root)).toThrow(/not valid JSON/);
  });
});
