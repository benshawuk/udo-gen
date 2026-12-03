import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../../src/parse.js';

/**
 * RUDO (.rudo.rs) authoring. Owned by the RUDO agent: replace the placeholder
 * below with tests that evaluate real RUDO files (one per schema construct,
 * mirroring tests/pudo.test.ts) and prove each yields the same document as its
 * JSON twin.
 */
describe('RUDO authoring (.rudo.rs)', () => {
  it('is routed to the RUDO parser, which reports stage rust until it exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-rudo-'));
    const path = join(dir, 'Widget.rudo.rs');
    writeFileSync(path, '', 'utf8');
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('rust');
    expect(result.filePath).toBe(path);
    expect(result.errors.join(' ')).toMatch(/not implemented yet/);
  });

  it.skip('evaluates examples/Product.rudo.rs to the same document as Product.udo.json', () => {});
});
