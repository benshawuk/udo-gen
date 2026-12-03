import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

describe('docs/API.md', () => {
  it('is up to date with src/types.ts (run `pnpm docs:api` if this fails)', () => {
    const root = join(import.meta.dirname, '..');
    const tsx = join(root, 'node_modules', '.bin', 'tsx');
    const result = spawnSync(tsx, ['scripts/api-reference.ts', '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
