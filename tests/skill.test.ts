import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUdoFile } from '../src/parse.js';

/** The udo-author skill: valid frontmatter, and its four example blocks are one document. */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = readFileSync(join(repo, 'skills/udo-author/SKILL.md'), 'utf8');
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'pipe' }).status === 0;

/** Every block of one language in the four-formats section, in order: one per model. */
function blocks(lang: string): string[] {
  const section = SKILL.slice(SKILL.indexOf('## Four formats'), SKILL.indexOf('## Where custom code goes'));
  const found = [...section.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)\\n```', 'g'))].map((m) => `${m[1]}\n`);
  if (found.length === 0) throw new Error(`no ${lang} block in the four-formats section`);
  return found;
}

/** The file a block names in its leading comment (`// udo/Order.pudo.php`). */
function fileOf(source: string): string {
  const named = /\/\/ udo\/(\w+\.(?:udo\.json|pudo\.php|gudo\.go|rudo\.rs))/.exec(source);
  if (!named) throw new Error(`a block names no udo/ file:\n${source}`);
  return named[1]!;
}

/** Drop $schema and spell out the defaults, so an explicit and an omitted default compare equal. */
function normalise(doc: unknown): Record<string, unknown> {
  const { $schema: _schema, ...rest } = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  return { timestamps: true, transformer: 'auto', factory: 'auto', writes: 'open', ...rest };
}

describe('skills/udo-author/SKILL.md', () => {
  it('has Claude Code skill frontmatter: a name and a description that says when to use it', () => {
    const fm = /^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n/.exec(SKILL);
    expect(fm?.[1]).toBe('udo-author');
    expect(fm![2]!.length).toBeLessThanOrEqual(1024);
    expect(fm![2]).toMatch(/^.*Use when /);
  });

  it('has no em or en dashes', () => {
    expect(SKILL).not.toMatch(/[\u2013\u2014]/);
  });

  it('points only at docs an installed package has: node_modules/udo-gen/... paths the package ships', () => {
    const files = (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { files: string[] }).files;
    const named = [...SKILL.matchAll(/node_modules\/udo-gen\/([\w./-]+?)\/?(?=[`\s),])/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(2);
    for (const path of named) {
      expect(existsSync(join(repo, path)), path).toBe(true);
      // npm always packs README.md; anything else must be under a `files` entry.
      if (path !== 'README.md') expect(files.some((f) => path.startsWith(f.replace(/\/$/, ''))), path).toBe(true);
    }
    // No bare docs/ path: a project has no docs/ of udo-gen's.
    expect(SKILL).not.toMatch(/(?<!udo-gen\/)\bdocs\/(backends|authoring)/);
  });

  it('runtime messages point at docs the same way (review M-b)', () => {
    // Every string literal in src/ that names a udo-gen doc, apart from comments
    // written into generated code, says node_modules/udo-gen/docs/...
    const bare: string[] = [];
    const walk = (d: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const path = join(d, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.ts')) {
          readFileSync(path, 'utf8')
            .split('\n')
            .forEach((line, i) => {
              if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
              for (const m of line.matchAll(/(['`"])((?:(?!\1).)*)\1/g)) {
                const text = m[2]!;
                // A comment written into generated code, indented with spaces or a \t escape.
                if (/^(?:\s|\\t)*(\/\/|\*)/.test(text)) continue;
                if (/(?<!udo-gen\/)(?<![\w/])docs\/(backends|authoring|WIRE|specs)/.test(text)) bare.push(`${path}:${i + 1}: ${text}`);
              }
            });
        }
      }
    };
    walk(join(repo, 'src'));
    expect(bare).toEqual([]);
  });

  const dir = mkdtempSync(join(tmpdir(), 'udo-skill-'));
  const write = (name: string, contents: string) => {
    const path = join(dir, name);
    writeFileSync(path, contents);
    return path;
  };
  const models = blocks('jsonc').map((source) => {
    const result = parseUdoFile(write(fileOf(source), source));
    expect(result.ok, result.ok ? '' : result.errors.join('\n')).toBe(true);
    return result.ok ? normalise(result.document) : {};
  });

  it('the JSON examples are valid UDOs: Order and Tag', () => {
    expect(models.map((m) => m.resource)).toEqual(['Order', 'Tag']);
  });

  it('the examples use the index and exclusive keys: search, scopes, paginate: false and an exclusive group', () => {
    const controllers = models.map((m) => m.controller as Record<string, unknown>);
    expect(controllers.some((c) => Array.isArray(c.search))).toBe(true);
    expect(controllers.some((c) => Array.isArray(c.scopes))).toBe(true);
    expect(controllers.some((c) => c.paginate === false)).toBe(true);
    expect(models.some((m) => Array.isArray(m.exclusive))).toBe(true);
  });

  it('the examples write a belongsToMany through its endpoints, with a pivot column and timestamps', () => {
    const order = models.find((m) => m.resource === 'Order')!;
    const tags = (order.relationships as Record<string, { pivot: Record<string, unknown> }>).tags!.pivot;
    expect(tags.sync).toEqual(['endpoint']);
    expect(Object.keys(tags.columns as object)).toEqual(['added_on']);
    expect(tags.timestamps).toBe(true);
  });

  const formats: [string, string, boolean][] = [
    ['PUDO', 'php', has('php', ['-v'])],
    ['GUDO', 'go', has('go', ['version'])],
    ['RUDO', 'rust', has(process.env.UDO_CARGO ?? 'cargo', ['--version'])],
  ];
  for (const [label, lang, available] of formats) {
    (available ? it : it.skip)(`the ${label} examples declare the same documents`, () => {
      const sources = blocks(lang);
      expect(sources.length).toBe(models.length);
      sources.forEach((source, i) => {
        const result = parseUdoFile(write(fileOf(source), source));
        expect(result.ok, result.ok ? '' : result.errors.join('\n')).toBe(true);
        if (!result.ok) return;
        expect(normalise(result.document)).toEqual(models[i]);
      });
    }, 600_000);
  }
});
