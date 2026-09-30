import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseUdoFile } from '../src/parse.js';

const root = join(import.meta.dirname, '..');

function phpAvailable(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** The body of the JSONC block under the README's annotated example heading. */
function readmeArticle(): string {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const section = readme.slice(readme.indexOf('## A complete, annotated example'));
  const match = section.match(/```jsonc\n([\s\S]*?)\n```/);
  if (!match) throw new Error('README annotated example block not found');
  return match[1]!;
}

/** Drop $schema and spell out the defaults, so an explicit and an omitted default compare equal. */
function normalise(doc: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...rest } = doc;
  return { timestamps: true, transformer: 'auto', factory: 'auto', writes: 'open', ...rest };
}

describe('the Article tour stays in one piece', () => {
  it('examples/Article.udo.json is the README example, apart from the editor $schema path', () => {
    const file = readFileSync(join(root, 'examples/Article.udo.json'), 'utf8').trimEnd();
    const readme = readmeArticle()
      .replace('  // Points editors at the schema for autocomplete + inline validation.\n', '')
      .replace('"../node_modules/udo-gen/schema/udo-v1.schema.json"', '"../schema/udo-v1.schema.json"');
    expect(file).toBe(readme);
  });

  (phpAvailable() ? it : it.skip)('examples/Article.pudo.php declares the same document', () => {
    const json = parseUdoFile(join(root, 'examples/Article.udo.json'));
    const pudo = parseUdoFile(join(root, 'examples/Article.pudo.php'));
    expect(json.ok && pudo.ok).toBe(true);
    if (!json.ok || !pudo.ok) return;
    const plain = (d: unknown) => JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    expect(normalise(plain(pudo.document))).toEqual(normalise(plain(json.document)));
  });

  it('every example validates', () => {
    for (const f of ['Article.udo.json', 'Product.udo.json', 'VerificationCode.udo.json']) {
      const result = parseUdoFile(join(root, 'examples', f));
      expect(result.ok, result.ok ? '' : result.errors.join('\n')).toBe(true);
    }
  });
});
