import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../../src/parse.js';

/**
 * GUDO (.gudo.go) authoring. Owned by the GUDO agent: replace the placeholder
 * below with tests that evaluate real GUDO files (one per schema construct,
 * mirroring tests/pudo.test.ts) and prove each yields the same document as its
 * JSON twin.
 */
describe('GUDO authoring (.gudo.go)', () => {
  it('is routed to the GUDO parser, which reports stage go until it exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-gudo-'));
    const path = join(dir, 'Widget.gudo.go');
    writeFileSync(path, '', 'utf8');
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('go');
    expect(result.filePath).toBe(path);
    expect(result.errors.join(' ')).toMatch(/not implemented yet/);
  });

  it.skip('evaluates examples/Product.gudo.go to the same document as Product.udo.json', () => {});
});
