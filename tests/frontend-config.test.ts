import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath, loadProjectConfig, ProjectConfigError, resolveFrontendSettings } from '../src/config.js';
import { planAndGenerate } from '../src/generate/index.js';
import type { UdoDocument } from '../src/types.js';

/** Spec 09: frontend defaults in udo/config.json. */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');
const cli = (args: string[], cwd: string) =>
  spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });

function withConfig(config: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-fe-config-'));
  mkdirSync(join(root, 'udo'), { recursive: true });
  if (config !== null) writeFileSync(configPath(root), config);
  return root;
}

const widget: UdoDocument = { udoVersion: 1, resource: 'Widget', fields: { name: { type: 'string', required: true } } };

describe('frontend config schema', () => {
  it('accepts the four settings and rejects an unknown key', () => {
    const root = withConfig('{ "frontend": { "target": "autoform", "root": "frontend", "reactPage": false, "resourcePageRuntime": true } }');
    expect(loadProjectConfig(root).frontend).toEqual({ target: 'autoform', root: 'frontend', reactPage: false, resourcePageRuntime: true });
    expect(() => loadProjectConfig(withConfig('{ "frontend": { "pages": false } }'))).toThrow(/unknown property: 'pages'/);
    expect(() => loadProjectConfig(withConfig('{ "frontend": { "root": "../web" } }'))).toThrow(ProjectConfigError);
  });
});

describe('resolveFrontendSettings', () => {
  const config = { frontend: { target: 'autoform', root: 'frontend', reactPage: false, resourcePageRuntime: true } };

  it('takes the flag over the config over the default, for each setting', () => {
    expect(resolveFrontendSettings({}, {})).toEqual({ target: 'react', frontendRoot: 'resources/js', reactPage: true, resourcePageRuntime: true });
    expect(resolveFrontendSettings({}, config)).toEqual({ target: 'autoform', frontendRoot: 'frontend', reactPage: false, resourcePageRuntime: true });
    expect(
      resolveFrontendSettings({ target: 'react', frontendRoot: 'src', reactPage: true, resourcePageRuntime: false }, config),
    ).toEqual({ target: 'react', frontendRoot: 'src', reactPage: true, resourcePageRuntime: false });
  });

  it('makes resourcePageRuntime follow reactPage unless it is set', () => {
    expect(resolveFrontendSettings({}, { frontend: { reactPage: false } }).resourcePageRuntime).toBe(false);
    expect(resolveFrontendSettings({ reactPage: false }, {}).resourcePageRuntime).toBe(false);
    expect(resolveFrontendSettings({ reactPage: true }, { frontend: { reactPage: false } }).resourcePageRuntime).toBe(true);
  });
});

describe('frontend config in a run', () => {
  it('reactPage false with resourcePageRuntime true writes the runtime and no page', async () => {
    const root = withConfig('{ "frontend": { "root": "web", "reactPage": false, "resourcePageRuntime": true } }');
    await planAndGenerate(widget, { out: root });
    expect(existsSync(join(root, 'web/lib/udo-ui/resource-page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'web/features/widgets/widget-page.tsx'))).toBe(false);
    expect(existsSync(join(root, 'web/udo/Widget.ts'))).toBe(true);
    expect(existsSync(join(root, 'resources/js'))).toBe(false);
  });

  it('--react-page overrides reactPage: false, and udo check reads the same config', () => {
    const root = withConfig('{ "frontend": { "root": "web", "reactPage": false } }');
    writeFileSync(join(root, 'udo/Widget.udo.json'), JSON.stringify(widget));
    expect(cli(['gen', 'udo/Widget.udo.json'], root).status).toBe(0);
    expect(existsSync(join(root, 'web/features/widgets/widget-page.tsx'))).toBe(false);
    expect(existsSync(join(root, 'web/lib/udo-ui/resource-page.tsx'))).toBe(false);
    const check = cli(['check', 'udo'], root);
    expect(check.status, check.stdout).toBe(0);
    expect(cli(['gen', 'udo/Widget.udo.json', '--react-page'], root).status).toBe(0);
    expect(existsSync(join(root, 'web/features/widgets/widget-page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'web/lib/udo-ui/resource-page.tsx'))).toBe(true);
  }, 60_000);

  it('an invalid target in config errors with the known targets', () => {
    const root = withConfig('{ "frontend": { "target": "vue" } }');
    writeFileSync(join(root, 'udo/Widget.udo.json'), JSON.stringify(widget));
    const result = cli(['gen', 'udo/Widget.udo.json'], root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown frontend.target 'vue'. Known: react, autoform");
  }, 30_000);
});
