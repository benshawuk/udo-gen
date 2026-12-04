import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, buildModelTypesFile } from '../src/generate/manifest.js';
import { unifiedDiff } from '../src/generate/diff.js';

/**
 * `udo check` (docs/specs/model-types.md section 9) through the real CLI,
 * plus the directory manifests it compares.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(root, 'node_modules', '.bin', 'tsx');
const CLI = join(root, 'src', 'cli.ts');
const CORPUS = join(root, 'tests', 'fixtures', 'model-types');

function run(args: string[], cwd: string) {
  return spawnSync(TSX, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
}

/** A project with the corpus copied into udo/ and generated, so it starts fresh. */
function freshProject(): string {
  const out = mkdtempSync(join(tmpdir(), 'udo-check-'));
  mkdirSync(join(out, 'udo'));
  for (const name of readdirSync(CORPUS).filter((f) => f.endsWith('.udo.json'))) {
    // The fixtures' $schema is relative to the repository; it is not read when generating.
    cpSync(join(CORPUS, name), join(out, 'udo', name));
  }
  for (const name of ['User', 'Company', 'Tag', 'Note', 'Project']) {
    const result = run(['gen', join('udo', `${name}.udo.json`), '--out', out], out);
    expect(result.status, result.stderr).toBe(0);
  }
  return out;
}

/** Every file under a directory with its modification time, to prove nothing is written. */
function snapshot(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else out.set(relative(dir, path), stat.mtimeMs);
    }
  };
  walk(dir);
  return out;
}

describe('udo check', () => {
  it('exits 0 on a fresh project and writes nothing', () => {
    const out = freshProject();
    const before = snapshot(out);
    const result = run(['check', 'udo', '--out', out], out);
    expect(result.stdout).toContain('5 UDOs checked: every regenerated file is fresh.');
    expect(result.status).toBe(0);
    expect(snapshot(out)).toEqual(before);
  }, 60_000);

  it('exits 1 with a unified diff when a regenerated file is stale, frontend or backend, and writes nothing', () => {
    const out = freshProject();
    const module = join(out, 'resources/js/udo/Tag.ts');
    writeFileSync(module, readFileSync(module, 'utf8').replace("export const labelKey = 'tags' as const;", "export const labelKey = 'old' as const;"));
    const resource = join(out, 'app/Http/Resources/CompanyResource.php');
    writeFileSync(resource, `${readFileSync(resource, 'utf8')}// edited by hand\n`);
    const before = snapshot(out);
    const result = run(['check', 'udo', '--out', out], out);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('STALE  resources/js/udo/Tag.ts  (ts-module, stale)');
    expect(result.stdout).toContain("-export const labelKey = 'old' as const;\n+export const labelKey = 'tags' as const;");
    expect(result.stdout).toContain('STALE  app/Http/Resources/CompanyResource.php  (transformer, stale)');
    expect(snapshot(out)).toEqual(before);

    // --frontend-only leaves the backend to some other check.
    const frontend = run(['check', 'udo', '--out', out, '--frontend-only'], out);
    expect(frontend.status).toBe(1);
    expect(frontend.stdout).toContain('resources/js/udo/Tag.ts');
    expect(frontend.stdout).not.toContain('CompanyResource.php');
  }, 60_000);

  it('reports a missing module, a deleted manifest line and an orphan module', () => {
    const out = freshProject();
    rmSync(join(out, 'resources/js/udo/Note.ts'));
    writeFileSync(join(out, 'resources/js/udo/Gone.ts'), '// left behind\n');
    const result = run(['check', 'udo', '--out', out], out);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('STALE  resources/js/udo/Note.ts  (ts-module, stale)');
    expect(result.stdout).toContain('STALE  resources/js/udo/Gone.ts  (ts-module, orphan)');
    expect(result.stdout).toContain('no UDO describes it: delete it');
    // The orphan rule needs a directory: a list of files says nothing about the rest.
    const files = run(['check', 'udo/Company.udo.json', '--out', out, '--frontend-only'], out);
    expect(files.stdout).not.toContain('Gone.ts');
  }, 60_000);

  it('reports a URPC client no full UDO describes, and gen removes it when the UDO turns type-only', () => {
    const out = freshProject();
    writeFileSync(join(out, 'udo', 'Lone.udo.json'), JSON.stringify({ udoVersion: 1, resource: 'Lone', fields: { name: { type: 'string' } } }));
    expect(run(['gen', 'udo/Lone.udo.json', '--out', out], out).status).toBe(0);
    rmSync(join(out, 'udo', 'Lone.udo.json'));
    const gone = run(['check', 'udo', '--out', out, '--frontend-only'], out);
    expect(gone.status).toBe(1);
    expect(gone.stdout).toContain('STALE  resources/js/udo/Lone.ts  (ts-module, orphan)');
    expect(gone.stdout).toContain('STALE  resources/js/udo/Lone.urpc.ts  (urpc-resource, orphan)');

    // Demote Tag to a type-only description: its client must go, and the urpc manifest must drop it.
    const demoted = freshProject();
    const tagPath = join(demoted, 'udo', 'Tag.udo.json');
    const tag = JSON.parse(readFileSync(tagPath, 'utf8')) as Record<string, unknown>;
    delete tag.tenant;
    writeFileSync(tagPath, JSON.stringify({ ...tag, typeOnly: true }));
    const stale = run(['check', 'udo', '--out', demoted, '--frontend-only'], demoted);
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain('resources/js/udo/Tag.urpc.ts  (urpc-resource-retired, would be deleted)');
    expect(stale.stdout).toContain('STALE  resources/js/udo/urpc.ts  (urpc-manifest, stale)');
    const gen = run(['gen', 'udo/Tag.udo.json', '--out', demoted], demoted);
    expect(gen.status, gen.stderr).toBe(0);
    expect(gen.stdout).toContain('resources/js/udo/Tag.urpc.ts');
    expect(readdirSync(join(demoted, 'resources/js/udo'))).not.toContain('Tag.urpc.ts');
    expect(readFileSync(join(demoted, 'resources/js/udo/urpc.ts'), 'utf8')).not.toContain('tag');
    expect(run(['check', 'udo', '--out', demoted, '--frontend-only'], demoted).status).toBe(0);
  }, 90_000);

  it('fails a relation to a model no checked UDO describes, and a name that collides in the combined file', () => {
    const out = freshProject();
    rmSync(join(out, 'udo', 'User.udo.json'));
    const result = run(['check', 'udo', '--out', out, '--frontend-only'], out);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'Project: relation `owner` targets `User`, which no checked UDO describes: generate its UDO or describe it type-only.',
    );

    const clash = freshProject();
    writeFileSync(
      join(clash, 'udo', 'TagRelated.udo.json'),
      JSON.stringify({ udoVersion: 1, resource: 'TagRelated', typeOnly: true, fields: { name: { type: 'string' } } }),
    );
    run(['gen', 'udo/TagRelated.udo.json', '--out', clash], clash);
    const collided = run(['check', 'udo', '--out', clash], clash);
    expect(collided.status).toBe(1);
    expect(collided.stdout).toContain("TagRelated: its name collides with Tag's `TagRelated` in the combined model-types file");
  }, 60_000);

  it('exits 1 on an invalid UDO (as gen and validate do) and 2 on bad usage or config, listing every unparsable file first', () => {
    const out = freshProject();
    writeFileSync(join(out, 'udo', 'Broken.udo.json'), '{ "udoVersion": 1, "resource": "Broken" }');
    writeFileSync(join(out, 'udo', 'Bad.udo.json'), '{ not json');
    writeFileSync(join(out, 'udo', 'README.md'), '# not a UDO, so not read\n');
    const result = run(['check', 'udo', '--out', out], out);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Broken.udo.json (schema)');
    expect(result.stderr).toContain('Bad.udo.json');
    expect(result.stderr).not.toContain('README.md');

    expect(run(['check', 'udo/Company.udo.json', '--out', out, '--backend', 'django'], out).status).toBe(2);
    expect(run(['check', 'udo/Company.udo.json', '--out', out, '--target', 'vue'], out).status).toBe(2);
    writeFileSync(join(out, 'udo', 'config.json'), '{ "frontend": { "dates": "sometimes" } }');
    expect(run(['check', 'udo/Company.udo.json', '--out', out], out).status).toBe(2);
  }, 60_000);

  it('checks a laravel-go project, backend registries included', () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-check-go-'));
    writeFileSync(join(out, 'go.mod'), 'module app\n\ngo 1.27\n');
    mkdirSync(join(out, 'udo'));
    for (const name of ['Company', 'User']) cpSync(join(CORPUS, `${name}.udo.json`), join(out, 'udo', `${name}.udo.json`));
    writeFileSync(join(out, 'udo', 'Lone.udo.json'), JSON.stringify({ udoVersion: 1, resource: 'Lone', fields: { name: { type: 'string' } } }));
    for (const name of ['User', 'Lone']) {
      expect(run(['gen', `udo/${name}.udo.json`, '--out', out, '--backend', 'laravel-go'], out).status).toBe(0);
    }
    rmSync(join(out, 'udo', 'Company.udo.json'));
    expect(run(['check', 'udo', '--out', out, '--backend', 'laravel-go'], out).status).toBe(0);
    const routes = join(out, 'routes', 'api.go');
    writeFileSync(routes, readFileSync(routes, 'utf8').replace(/^.*lone.*$/gm, ''));
    const result = run(['check', 'udo', '--out', out, '--backend', 'laravel-go'], out);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('STALE  routes/api.go  (go-routes, stale)');
  }, 120_000);
});

describe('udo gen and migrate with a type-only description', () => {
  it('gen warns about a relation target with no module, and migrate refuses', () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-typeonly-'));
    const gen = run(['gen', join(CORPUS, 'Project.udo.json'), '--out', out], out);
    expect(gen.stdout).toContain(
      '! Project: relation `owner` targets `User`, which has no module yet: generate its UDO or describe it type-only.',
    );
    const user = run(['gen', join(CORPUS, 'User.udo.json'), '--out', out], out);
    expect(user.status).toBe(0);
    expect(user.stdout).not.toContain('app/');
    const migrate = run(['migrate', join(CORPUS, 'User.udo.json'), '--out', out], out);
    expect(migrate.status).toBe(1);
    expect(migrate.stderr).toContain('User is a type-only description: udo-gen writes no migrations for it.');
  }, 60_000);
});

describe('directory manifests', () => {
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), 'udo-manifests-'));
    writeFileSync(join(d, 'Zebra.ts'), '// AUTO-GENERATED from the Zebra UDO by udo-gen.\n');
    writeFileSync(join(d, 'Apple.ts'), '// AUTO-GENERATED from the Apple UDO by udo-gen.\n');
    writeFileSync(join(d, 'apple.ts'), '// lowercase: not a module\n');
    writeFileSync(join(d, 'User.ts'), '// AUTO-GENERATED from the User type-only description by udo-gen.\n');
    for (const f of ['index.ts', 'urpc.ts', 'wire-types.ts', 'model-types.ts', 'Apple.urpc.ts']) writeFileSync(join(d, f), '');
    return d;
  };

  it('index.ts lists full modules only, by the module file rule', () => {
    const out = buildManifest(dir());
    expect(out).toContain("export * as Apple from './Apple';\nexport * as Zebra from './Zebra';\n");
    expect(out).not.toContain('User');
    expect(out).not.toMatch(/apple'|index|urpc|wire|model-types/);
  });

  it('the model-types file lists every module in UTF-16 order, relative to where it goes', () => {
    const d = dir();
    writeFileSync(join(d, 'apple2.ts'), '');
    writeFileSync(join(d, 'Ébène.ts'), '');
    const inside = buildModelTypesFile(d, join(d, 'model-types.ts'));
    const lines = inside.split('\n').filter((l) => l.startsWith('export type { Model'));
    expect(lines.map((l) => l.split(' from ')[1])).toEqual(["'./Apple';", "'./User';", "'./Zebra';"]);
    expect(inside).toContain("export type { DayString, InstantString, Loaded } from './wire-types';");

    const outside = buildModelTypesFile(d, join(dirname(d), 'types', 'model.ts'));
    const base = d.split('/').pop();
    expect(outside).toContain(`from '../${base}/wire-types';`);
    expect(outside).toContain(`export type { Model as User, Related as UserRelated, Relations as UserRelations } from '../${base}/User';`);

    const optional = buildModelTypesFile(d, join(d, 'model-types.ts'), { frontend: { modelTypes: { nullable: 'optional' } } });
    expect(optional).toContain("import type { NullAsOptional } from './wire-types';");
    expect(optional).toContain(
      "import type { Model as __udo_User } from './User';\nexport type User = NullAsOptional<__udo_User, Exclude<keyof import('./User').Shape, keyof import('./User').Related>>;\nexport type { Related as UserRelated, Relations as UserRelations } from './User';",
    );
  });

  it('the unified diff marks every change with context', () => {
    expect(unifiedDiff('a\nb\nc\n', 'a\nb\nc\n', 'f')).toBe('');
    expect(unifiedDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n', 'f')).toBe(
      '--- f\n+++ f (generated)\n@@ -1,4 +1,5 @@\n a\n-b\n+B\n c\n d\n+e\n',
    );
    expect(unifiedDiff('', 'x\n', 'f')).toBe('--- f\n+++ f (generated)\n@@ -0,0 +1,1 @@\n+x\n');
  });
});
