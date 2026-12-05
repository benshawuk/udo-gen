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

// docs/specs/06-controller-and-writes-knobs.md, test 3: the notes on the
// controller and writes pair are printed by `udo validate`, which still exits
// 0, and `udo gen` prints nothing extra.
describe('cli notes on the controller and writes pair', () => {
  const NOTE = '/writes: index and show are generated and routed; writes live in the extension.';
  const project = (writes: string) => {
    const out = mkdtempSync(join(tmpdir(), 'udo-cli-notes-'));
    const file = join(out, 'Ticket.udo.json');
    writeFileSync(
      file,
      JSON.stringify({ udoVersion: 1, resource: 'Ticket', writes, fields: { title: { type: 'string', required: true } } }),
    );
    return { out, file };
  };

  it('validate prints the note and exits 0', () => {
    const { out, file } = project('custom');
    const result = run(['validate', file], out);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(NOTE);
  });

  it('validate prints no note for a pair that needs none', () => {
    const { out, file } = project('readonly');
    const result = run(['validate', file], out);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('/writes:');
  });

  it('gen prints nothing extra', () => {
    const { out, file } = project('custom');
    const result = run(['gen', file, '--out', out, '--no-react-page'], out);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain('/writes:');
  });
});

// A dotted eagerLoad loads on laravel only: validate warns for the backend udo/config.json or
// --backend names, and stays quiet for laravel.
describe('cli validate: dotted eagerLoad', () => {
  const project = (backend?: string) => {
    const out = mkdtempSync(join(tmpdir(), 'udo-cli-dotted-'));
    mkdirSync(join(out, 'udo'));
    if (backend) writeFileSync(join(out, 'udo', 'config.json'), JSON.stringify({ backend }));
    const file = join(out, 'udo', 'Team.udo.json');
    writeFileSync(
      file,
      JSON.stringify({
        udoVersion: 1,
        resource: 'Team',
        fields: { name: { type: 'string' } },
        relationships: { members: { type: 'hasMany', model: 'Member' } },
        controller: { mode: 'auto', eagerLoad: ['members.badges'] },
      }),
    );
    return { out, file };
  };
  const WARNING = "Team: eagerLoad 'members.badges' is a dotted (nested) eager load, which laravel-go does not support yet";

  it('warns for the backend in udo/config.json and exits 0', () => {
    const { out, file } = project('laravel-go');
    const result = run(['validate', file], out);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(WARNING);
  });

  it('warns for --backend laravel-rust', () => {
    const { out, file } = project();
    const result = run(['validate', file, '--backend', 'laravel-rust'], out);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('which laravel-rust does not support yet');
  });

  it('stays quiet on laravel', () => {
    const { out, file } = project();
    const result = run(['validate', file], out);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain('dotted (nested)');
  });
}, 30_000);
