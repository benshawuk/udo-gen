import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(root, 'node_modules', '.bin', 'tsx');
const CLI = join(root, 'src', 'cli.ts');
const EXAMPLE = join(root, 'examples', 'Product.udo.json');

function run(args: string[], cwd: string) {
  return spawnSync(TSX, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
}

describe('cli --backend', () => {
  it('gen rejects an unknown backend and lists the known ones', () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-cli-'));
    const result = run(['gen', EXAMPLE, '--out', out, '--backend', 'django'], out);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown backend 'django'. Known backends: laravel, laravel-go, laravel-rust");
  });

  it('gen-preview reads the backend from udo/config.json', () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-cli-'));
    mkdirSync(join(out, 'udo'));
    writeFileSync(join(out, 'udo', 'config.json'), '{ "backend": "rails" }');
    const result = run(['gen-preview', EXAMPLE, '--out', out], out);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown backend 'rails'.");
  });

  // Every built-in backend now has a migrate hook, so the "no hook" error is
  // covered with a throwaway backend in tests/generate/backend-selection.test.ts.
  it.each(['laravel-go', 'laravel-rust'])(
    'migrate accepts --backend %s and reaches the snapshot check',
    (backend) => {
      const out = mkdtempSync(join(tmpdir(), 'udo-cli-'));
      const result = run(['migrate', EXAMPLE, '--out', out, '--backend', backend], out);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('No snapshot found for Product.');
      expect(result.stderr).not.toContain('does not support `udo migrate`');
    },
  );
}, 30_000);
