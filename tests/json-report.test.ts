import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `--json`: one stable JSON object on stdout, for every command, success or failure. */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');
const cli = (args: string[], cwd: string) =>
  spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });

function project(udos: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-json-'));
  mkdirSync(join(root, 'udo'));
  for (const [name, doc] of Object.entries(udos)) {
    writeFileSync(join(root, 'udo', `${name}.udo.json`), typeof doc === 'string' ? doc : JSON.stringify(doc));
  }
  return root;
}

const tag = { udoVersion: 1, resource: 'Tag', fields: { name: { type: 'string', required: true, max: 50 } } };
const KEYS = ['udo', 'command', 'ok', 'exitCode'];

function report(result: ReturnType<typeof cli>) {
  expect(result.stderr).toBe('');
  const parsed = JSON.parse(result.stdout);
  expect(Object.keys(parsed).slice(0, 4)).toEqual(KEYS);
  expect(Object.keys(parsed).slice(-3)).toEqual(['files', 'warnings', 'errors']);
  expect(parsed.exitCode).toBe(result.status);
  expect(parsed.ok).toBe(result.status === 0);
  return parsed;
}

describe('--json', () => {
  it('gen, then check fresh and stale', () => {
    const root = project({ Tag: tag });
    const gen = report(cli(['gen', 'udo', '--json'], root));
    expect(gen).toMatchObject({ command: 'gen', backend: 'laravel', dryRun: false, resources: [{ resource: 'Tag', file: 'udo/Tag.udo.json' }] });
    expect(gen.files).toContainEqual({ path: 'app/Models/Generated/TagBase.php', action: 'WRITE', artifact: 'model-base', resource: 'Tag' });
    expect(gen.summary).toMatchObject({ resources: 1 });

    expect(report(cli(['check', 'udo', '--json'], root))).toMatchObject({ command: 'check', exitCode: 0, files: [] });

    writeFileSync(join(root, 'udo/Tag.udo.json'), JSON.stringify({ ...tag, fields: { ...tag.fields, colour: { type: 'string', nullable: true } } }));
    const stale = report(cli(['check', 'udo', '--json'], root));
    expect(stale.exitCode).toBe(1);
    const ts = stale.files.find((f: { path: string }) => f.path === 'resources/js/udo/Tag.ts');
    expect(ts).toMatchObject({ action: 'STALE', artifact: 'ts-module' });
    expect(ts.diff).toContain('+');
    expect(stale.warnings.map((w: { message: string }) => w.message).join('\n')).toContain('udo migrate udo/');
  }, 60_000);

  it('validate and gen report each error with file, JSON path, message and fix', () => {
    const root = project({ Tag: tag, Bad: { udoVersion: 1, resource: 'Bad', fields: { title: { type: 'string', requird: true } } } });
    const validate = report(cli(['validate', 'udo', '--json'], root));
    expect(validate.exitCode).toBe(1);
    expect(validate.resources).toEqual([{ resource: 'Tag', file: 'udo/Tag.udo.json' }]);
    expect(validate.errors).toEqual([
      {
        file: 'udo/Bad.udo.json',
        path: '/fields/title',
        stage: 'schema',
        message: "must NOT have additional properties (unknown property: 'requird')",
        hint: "Rename 'requird' to 'required', or remove it.",
      },
    ]);
    const gen = report(cli(['gen', 'udo/Bad.udo.json', '--json'], root));
    expect(gen.exitCode).toBe(1);
    expect(gen.errors[0]).toMatchObject({ file: 'udo/Bad.udo.json', path: '/fields/title' });
    expect(gen.files).toEqual([]);
  }, 60_000);

  it('a JSONC syntax error carries its line and column', () => {
    const root = project({ Tag: '{ "udoVersion": 1,, }' });
    const validate = report(cli(['validate', 'udo/Tag.udo.json', '--json'], root));
    expect(validate.errors[0]).toMatchObject({ file: 'udo/Tag.udo.json', path: null, line: 1, stage: 'jsonc' });
  }, 30_000);

  it('a config error is exit 2 with a config diagnostic', () => {
    const root = project({ Tag: tag });
    writeFileSync(join(root, 'udo/config.json'), '{ "backend": "django" }');
    const gen = report(cli(['gen', 'udo', '--json'], root));
    expect(gen.exitCode).toBe(2);
    expect(gen.errors[0]).toMatchObject({ stage: 'config' });
    expect(gen.errors[0].message).toContain("Unknown backend 'django'");
  }, 30_000);

  it('plain-text validation names the file, the path and the fix', () => {
    const root = project({ Bad: { udoVersion: 1, resource: 'Bad', fields: { title: { type: 'strng' } } } });
    const result = cli(['validate', 'udo/Bad.udo.json'], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid UDO (schema): udo/Bad.udo.json');
    expect(result.stderr).toContain('/fields/title/type: must be equal to one of the allowed values');
    expect(result.stderr).toContain('fix: Use "string".');
  }, 30_000);
});
