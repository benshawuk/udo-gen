import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../src/parse.js';

function tmpUdo(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-parse-'));
  const path = join(dir, 'Test.udo.json');
  writeFileSync(path, contents, 'utf8');
  return path;
}

describe('parseUdoFile', () => {
  it('returns ok for a minimal valid UDO', () => {
    const path = tmpUdo(
      JSON.stringify({
        udoVersion: 1,
        resource: 'Widget',
        fields: { name: { type: 'string', required: true } },
      }),
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.document.resource).toBe('Widget');
    }
  });

  it('accepts JSONC comments and trailing commas', () => {
    const path = tmpUdo(`{
      // a comment
      "udoVersion": 1,
      "resource": "Widget",
      "fields": {
        "name": { "type": "string", }, // trailing
      },
    }`);
    const result = parseUdoFile(path);
    expect(result.ok).toBe(true);
  });

  it('reports JSONC errors with line:column', () => {
    const path = tmpUdo(`{ udoVersion: 1, // unquoted key - invalid }`);
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('jsonc');
      expect(result.errors[0]).toMatch(/line \d+/);
    }
  });

  it('reports schema errors for unknown properties', () => {
    const path = tmpUdo(
      JSON.stringify({
        udoVersion: 1,
        resource: 'Widget',
        fields: { name: { type: 'string' } },
        randomProp: 'oops',
      }),
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('schema');
      expect(result.errors.join('\n')).toMatch(/randomProp/);
    }
  });

  it('reports schema errors for invalid resource name', () => {
    const path = tmpUdo(
      JSON.stringify({
        udoVersion: 1,
        resource: 'lowercase_thing', // must be PascalCase
        fields: { name: { type: 'string' } },
      }),
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('schema');
  });

  it('rejects unknown primitive type', () => {
    const path = tmpUdo(
      JSON.stringify({
        udoVersion: 1,
        resource: 'Widget',
        fields: { name: { type: 'banana' } },
      }),
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('schema');
  });

  it('shows the specific controller limit without a redundant oneOf error', () => {
    const path = tmpUdo(JSON.stringify({
      udoVersion: 1,
      resource: 'Widget',
      fields: { name: { type: 'string' } },
      controller: { mode: 'auto', pageSize: 201 },
    }));
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join('\n')).toContain('200');
      expect(result.errors.join('\n')).not.toContain('oneOf');
      expect(result.errors.join('\n')).not.toContain('must match exactly one schema');
    }
  });

  it('reports read errors when file does not exist', () => {
    const result = parseUdoFile('/nonexistent/path.udo.json');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('read');
  });
});

describe('authoring formats', () => {
  it('recognises every authoring suffix', async () => {
    const { isUdoFile, UDO_FILE_SUFFIXES } = await import('../src/parse.js');
    expect(UDO_FILE_SUFFIXES).toEqual(['.udo.json', '.pudo.php', '.gudo.go', '.rudo.rs']);
    for (const name of ['A.udo.json', 'A.pudo.php', 'A.gudo.go', 'A.rudo.rs']) {
      expect(isUdoFile(name)).toBe(true);
    }
    for (const name of ['A.json', 'A.php', 'main.go', 'lib.rs']) expect(isUdoFile(name)).toBe(false);
  });

  it('exports the shared schema validation for authoring modules', async () => {
    const { validateDocument } = await import('../src/parse.js');
    const ok = validateDocument('/x/A.udo.json', {
      udoVersion: 1,
      resource: 'A',
      fields: { name: { type: 'string' } },
    });
    expect(ok.ok).toBe(true);
    const bad = validateDocument('/x/A.udo.json', { udoVersion: 1, resource: 'a', fields: {} });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.stage).toBe('schema');
  });
});
