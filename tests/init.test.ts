import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  agentsSection,
  cargoWithMysql,
  detectBackend,
  detectDatabase,
  goAppWithMysql,
  goModWithGudo,
  laravelAppWithApiRoutes,
  packageJsonWithZod,
  runInit,
  SKILL_MARKER,
  upsertSection,
} from '../src/init.js';
import { loadProjectConfig } from '../src/config.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');
const cli = (args: string[], cwd: string) =>
  spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-init-'));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  return root;
}

const PACKAGE_JSON = '{\n    "private": true,\n    "dependencies": {\n        "react": "^19.0.0"\n    }\n}\n';

const LARAVEL_APP = `<?php

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->create();
`;

const GO_APP = `package bootstrap

import (
\tlaravel "go.laravel.com"
\t"go.laravel.com/db"
\t"go.laravel.com/db/postgres"
)

func Options() laravel.Options {
\treturn laravel.Options{
\t\tDrivers:    []db.Driver{postgres.Driver},
\t}
}
`;

/** Minimal fake skeletons of the three backends. */
const skeletons = {
  laravel: () =>
    tree({
      'composer.json': '{ "require": { "laravel/framework": "^13.0" } }',
      artisan: '#!/usr/bin/env php',
      'bootstrap/app.php': LARAVEL_APP,
      'routes/web.php': '<?php\n',
      'package.json': PACKAGE_JSON,
      '.env': 'DB_CONNECTION=pgsql\nDB_PASSWORD=secret\n',
    }),
  'laravel-go': () =>
    tree({
      'go.mod': 'module app\n\ngo 1.27\n\nignore ./node_modules\n\nrequire go.laravel.com v0.1.1\n',
      'bootstrap/app.go': GO_APP,
      'package.json': PACKAGE_JSON,
      'AGENTS.md': '# Laravel for Go Application\n\nThe app.\n',
      'CLAUDE.md': '@AGENTS.md\n',
      '.env.example': 'DATABASE_URL=postgres://postgres@127.0.0.1/laravel\n',
    }),
  'laravel-rust': () =>
    tree({
      'Cargo.toml':
        '[package]\nname = "app"\n\n[dependencies]\nlaravel-rust = { version = "0.1", features = ["database-postgres", "redis", "sqs"] }\n',
      'src/routes/api.rs': 'pub fn routes() {}\n',
      'package.json': PACKAGE_JSON,
      'CLAUDE.md': '# Project notes\n\nUse cargo.\n',
    }),
} as const;

describe('detection', () => {
  it('tells the three backends apart and refuses an unknown tree', () => {
    for (const backend of ['laravel', 'laravel-go', 'laravel-rust'] as const) {
      expect(detectBackend(skeletons[backend]())).toBe(backend);
    }
    expect(detectBackend(tree({ 'go.mod': 'module x\n' }))).toBeNull();
    expect(() => runInit({ root: tree({ 'README.md': '' }) })).toThrow(/Cannot tell the backend.*Pass --backend/);
  });

  it('reads the database from .env, else .env.example', () => {
    expect(detectDatabase(skeletons.laravel())).toBe('postgres');
    expect(detectDatabase(skeletons['laravel-go']())).toBe('postgres');
    expect(detectDatabase(tree({ '.env': 'DATABASE_URL="mariadb://u:p@h/db"\n' }))).toBe('mariadb');
    expect(detectDatabase(tree({ '.env': 'DB_CONNECTION=mysql\n' }))).toBe('mysql');
    expect(detectDatabase(tree({}))).toBeNull();
  });
});

describe('udo init on each backend', () => {
  it.each(['laravel', 'laravel-go', 'laravel-rust'] as const)('%s: sets the project up, and a second run changes nothing', (backend) => {
    const root = skeletons[backend]();
    const first = runInit({ root });
    expect(first.backend).toBe(backend);
    expect(first.detected).toBe(true);

    const config = loadProjectConfig(root);
    expect(config.backend).toBe(backend);
    expect(config.routes).toEqual({ middleware: [] });
    expect(config.frontend).toEqual({ target: 'react', root: 'resources/js', reactPage: false, resourcePageRuntime: false });
    expect(readFileSync(join(root, 'udo/config.json'), 'utf8')).toContain('"$schema": "../node_modules/udo-gen/schema/udo-config.schema.json"');

    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('## Data models (udo-gen)');
    expect(agents).toContain('npx udo gen udo/');
    expect(agents).toContain('npx udo check udo/');
    expect(agents).toContain('.claude/skills/udo-author/SKILL.md');

    for (const dir of ['.claude', '.agents']) {
      const skill = readFileSync(join(root, dir, 'skills/udo-author/SKILL.md'), 'utf8');
      expect(skill.startsWith('---\nname: udo-author\n')).toBe(true);
      expect(skill).toContain(SKILL_MARKER);
    }
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies.zod).toBe('^4.0.0');

    const second = runInit({ root });
    expect(second.files.filter((f) => f.action !== 'UNCHANGED')).toEqual([]);
  });

  it('laravel: registers routes/api.php and leaves the database alone', () => {
    const root = skeletons.laravel();
    runInit({ root });
    expect(readFileSync(join(root, 'routes/api.php'), 'utf8')).toContain('use Illuminate\\Support\\Facades\\Route;');
    expect(readFileSync(join(root, 'bootstrap/app.php'), 'utf8')).toContain(
      "        web: __DIR__.'/../routes/web.php',\n        api: __DIR__.'/../routes/api.php',\n",
    );
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain('`app/Models/{R}.php`');
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain('php artisan migrate');
  });

  it('laravel-go: requires and replaces the GUDO runtime, keeps the AGENTS.md text and the CLAUDE.md import', () => {
    const root = skeletons['laravel-go']();
    runInit({ root });
    const goMod = readFileSync(join(root, 'go.mod'), 'utf8');
    expect(goMod).toContain('require github.com/benshawuk/udo-gen/go/gudo v0.0.0');
    expect(goMod).toContain('replace github.com/benshawuk/udo-gen/go/gudo => ./node_modules/udo-gen/go');
    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(agents.startsWith('# Laravel for Go Application\n\nThe app.\n\n<!-- BEGIN udo-gen')).toBe(true);
    expect(agents).toContain('`handlers/{pkg}/{pkg}.go`');
    expect(agents).toContain('go run . migrate');
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    expect(readFileSync(join(root, 'bootstrap/app.go'), 'utf8')).toBe(GO_APP);
  });

  it('laravel-go and laravel-rust: wire up the MySQL driver for mariadb', () => {
    const go = skeletons['laravel-go']();
    const result = runInit({ root: go, database: 'mariadb' });
    const app = readFileSync(join(go, 'bootstrap/app.go'), 'utf8');
    expect(app).toContain('\t"go.laravel.com/db/mysql"\n\t"go.laravel.com/db/postgres"\n');
    expect(app).toContain('[]db.Driver{postgres.Driver, mysql.Driver}');
    expect(result.nextSteps.join('\n')).toContain('go mod tidy');
    expect(result.warnings.join('\n')).toContain('mariadb://');

    const rust = skeletons['laravel-rust']();
    runInit({ root: rust, database: 'mysql' });
    expect(readFileSync(join(rust, 'Cargo.toml'), 'utf8')).toContain(
      'features = ["database-postgres", "database-mysql", "redis", "sqs"]',
    );
  });

  it('laravel-rust: appends a pointer to a CLAUDE.md that does not import AGENTS.md, and refreshes both sections in place', () => {
    const root = skeletons['laravel-rust']();
    runInit({ root });
    const claude = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
    expect(claude.startsWith('# Project notes\n\nUse cargo.\n\n<!-- BEGIN udo-gen')).toBe(true);
    expect(claude).toContain('"Data models (udo-gen)" section of AGENTS.md');
    // A stale section is replaced, not duplicated, and text around it is kept.
    writeFileSync(join(root, 'AGENTS.md'), `# Mine\n\n<!-- BEGIN udo-gen: old -->\nold text\n<!-- END udo-gen -->\n\n## After\n`);
    runInit({ root });
    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(agents.match(/BEGIN udo-gen/g)).toHaveLength(1);
    expect(agents).not.toContain('old text');
    expect(agents).toMatch(/^# Mine\n\n<!-- BEGIN udo-gen[\s\S]*<!-- END udo-gen -->\n\n## After\n$/);
    expect(agents).toContain('`src/http/handlers/{table}.rs`');
  });

  it('never overwrites a skill or config the project wrote itself, and adds a missing backend to a config', () => {
    const root = skeletons['laravel-go']();
    writeFileSync(join(root, 'package.json'), PACKAGE_JSON);
    mkdirSync(join(root, '.claude/skills/udo-author'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/udo-author/SKILL.md'), 'my own skill');
    mkdirSync(join(root, 'udo'));
    writeFileSync(join(root, 'udo/config.json'), '{\n  // ours\n  "routes": { "middleware": ["auth"] }\n}\n');
    const result = runInit({ root });
    expect(readFileSync(join(root, '.claude/skills/udo-author/SKILL.md'), 'utf8')).toBe('my own skill');
    expect(result.files.find((f) => f.path === '.claude/skills/udo-author/SKILL.md')?.action).toBe('SKIP');
    const config = readFileSync(join(root, 'udo/config.json'), 'utf8');
    expect(config).toContain('// ours');
    expect(loadProjectConfig(root)).toEqual({ routes: { middleware: ['auth'] }, backend: 'laravel-go' });
  });

  it('leaves AGENTS.md alone, with a warning, when its markers are broken', () => {
    const root = skeletons.laravel();
    const broken = '# Mine\n\n<!-- BEGIN udo-gen: old -->\nold section\n\n## My important rules\n\nKeep these.\n';
    writeFileSync(join(root, 'AGENTS.md'), broken);
    const result = runInit({ root });
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(broken);
    expect(result.files.find((f) => f.path === 'AGENTS.md')?.action).toBe('SKIP');
    expect(result.warnings.join('\n')).toContain('AGENTS.md has a udo-gen BEGIN or END marker without its partner');
  });

  it('follows the config backend, and refuses a --backend that disagrees with it', () => {
    const root = tree({ 'package.json': PACKAGE_JSON, 'udo/config.json': '{ "backend": "laravel-rust" }\n', 'src/routes/api.rs': '' });
    expect(() => runInit({ root, backend: 'laravel-go' })).toThrow(/udo\/config\.json says "backend": "laravel-rust", but --backend is laravel-go/);
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    const result = runInit({ root, database: 'mysql' });
    expect(result.backend).toBe('laravel-rust');
    expect(result.warnings.join('\n')).toContain('database-mysql');
  });

  it('--react-page turns the pages on, in a new config and in an existing one', () => {
    const fresh = skeletons.laravel();
    runInit({ root: fresh, reactPage: true });
    expect(loadProjectConfig(fresh).frontend).toMatchObject({ reactPage: true, resourcePageRuntime: true });

    const existing = skeletons['laravel-rust']();
    runInit({ root: existing });
    expect(loadProjectConfig(existing).frontend).toMatchObject({ reactPage: false, resourcePageRuntime: false });
    const on = runInit({ root: existing, reactPage: true });
    expect(on.files.find((f) => f.path === 'udo/config.json')).toMatchObject({ action: 'UPDATE', what: 'project config: turns the React pages on' });
    expect(loadProjectConfig(existing).frontend).toMatchObject({ reactPage: true, resourcePageRuntime: true });
    expect(runInit({ root: existing, reactPage: true }).files.find((f) => f.path === 'udo/config.json')?.action).toBe('UNCHANGED');
  });

  it('--dry-run writes nothing and plans what a real run writes', () => {
    const root = skeletons['laravel-rust']();
    const plan = runInit({ root, dryRun: true });
    expect(existsSync(join(root, 'udo'))).toBe(false);
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    const real = runInit({ root });
    expect(real.files).toEqual(plan.files);
  });
});

describe('the pieces', () => {
  it('goModWithGudo is a no-op once go.mod replaces the runtime or ignores ./udo', () => {
    const once = goModWithGudo('module app\n');
    expect(goModWithGudo(once)).toBe(once);
    expect(goModWithGudo('module app\n\nignore ./udo\n')).toBe('module app\n\nignore ./udo\n');
  });

  it('goAppWithMysql and cargoWithMysql are idempotent; laravelAppWithApiRoutes too', () => {
    const app = goAppWithMysql(GO_APP)!;
    expect(goAppWithMysql(app)).toBe(app);
    const cargo = cargoWithMysql('laravel-rust = { version = "0.1", features = [] }\n')!;
    expect(cargo).toBe('laravel-rust = { version = "0.1", features = ["database-mysql"] }\n');
    expect(cargoWithMysql(cargo)).toBe(cargo);
    const php = laravelAppWithApiRoutes(LARAVEL_APP)!;
    expect(laravelAppWithApiRoutes(php)).toBe(php);
  });

  it('packageJsonWithZod keeps the indent and sorted order, and leaves a project with zod alone', () => {
    const out = packageJsonWithZod('{\n    "dependencies": {\n        "react": "1",\n        "vite": "2"\n    }\n}\n')!;
    expect(out).toBe('{\n    "dependencies": {\n        "react": "1",\n        "vite": "2",\n        "zod": "^4.0.0"\n    }\n}\n');
    const has = '{ "devDependencies": { "zod": "^3.24.0" } }';
    expect(packageJsonWithZod(has)).toBe(has);
    expect(packageJsonWithZod('{\n  "dependencies": {\n    "a": "1",\n    "zz": "2"\n  }\n}\n')).toBe(
      '{\n  "dependencies": {\n    "a": "1",\n    "zod": "^4.0.0",\n    "zz": "2"\n  }\n}\n',
    );
  });

  it('packageJsonWithZod edits one key: inline arrays stay inline, and a devDependencies-only project gets it there', () => {
    const source = '{\n  "name": "x",\n  "files": ["a", "b"],\n  "devDependencies": {\n    "vite": "2"\n  }\n}\n';
    expect(packageJsonWithZod(source)).toBe(
      '{\n  "name": "x",\n  "files": ["a", "b"],\n  "devDependencies": {\n    "vite": "2",\n    "zod": "^4.0.0"\n  }\n}\n',
    );
    expect(packageJsonWithZod('{\n  "name": "x"\n}\n')).toBe('{\n  "name": "x",\n  "dependencies": {\n    "zod": "^4.0.0"\n  }\n}\n');
  });

  it('upsertSection replaces one section in place, takes $ patterns literally, and leaves broken markers alone', () => {
    const section = '<!-- BEGIN udo-gen: x -->\nuse --frontend-root $& and $1\n<!-- END udo-gen -->';
    const old = '# Mine\n\n<!-- BEGIN udo-gen: x -->\nold\n<!-- END udo-gen -->\n\n## After\n';
    expect(upsertSection(old, section)).toBe(`# Mine\n\n${section}\n\n## After\n`);
    // The END line deleted: never replace from the orphaned BEGIN to some later END.
    const orphan = '# Mine\n\n<!-- BEGIN udo-gen: x -->\nold\n\n## My important rules\n\nKeep these.\n';
    expect(upsertSection(orphan, section)).toBeNull();
    expect(upsertSection(`${orphan}\n${section}\n`, section)).toBeNull();
    expect(upsertSection(`${old}\n${section}\n`, section)).toBeNull();
  });

  it('laravelAppWithApiRoutes does not count a commented-out api: line', () => {
    const commented = LARAVEL_APP.replace(
      "        web: __DIR__.'/../routes/web.php',\n",
      "        web: __DIR__.'/../routes/web.php',\n        // api: __DIR__.'/../routes/api.php',\n",
    );
    const patched = laravelAppWithApiRoutes(commented)!;
    expect(patched).not.toBe(commented);
    expect(patched).toMatch(/\n {8}api: __DIR__\.'\/\.\.\/routes\/api\.php',\n/);
    expect(laravelAppWithApiRoutes(patched)).toBe(patched);
  });

  it('the AGENTS section names the scaffold-once files of the backend it is for', () => {
    expect(agentsSection('laravel', 'resources/js')).toContain('`app/Http/Controllers/{R}Controller.php`');
    expect(agentsSection('laravel-go', 'frontend')).toContain('`frontend/udo/`');
    expect(agentsSection('laravel-rust', 'resources/js')).toContain('`src/udo/hooks.rs`');
  });
});

describe('udo init (CLI)', () => {
  it('--json reports every file and the next steps; --dry-run plans without writing', () => {
    const root = skeletons['laravel-go']();
    const dry = cli(['init', '--dry-run', '--json'], root);
    expect(dry.status, dry.stderr).toBe(0);
    const plan = JSON.parse(dry.stdout);
    expect(plan).toMatchObject({ udo: 1, command: 'init', ok: true, exitCode: 0, backend: 'laravel-go', detected: true, dryRun: true });
    expect(plan.files.map((f: { path: string }) => f.path)).toContain('go.mod');
    expect(existsSync(join(root, 'udo'))).toBe(false);

    const text = cli(['init'], root);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('Next steps');
    expect(text.stdout).toContain('CREATE     udo/config.json');
    const again = JSON.parse(cli(['init', '--json'], root).stdout);
    expect(again.files.every((f: { action: string }) => f.action === 'UNCHANGED')).toBe(true);
    // What each file is for is `what`; `reason` is kept for why gen skipped a file.
    expect(again.files[0]).toHaveProperty('what');
    expect(again.files[0]).not.toHaveProperty('reason');
  }, 60_000);

  it('refuses an unknown backend with exit 2', () => {
    const result = cli(['init', '--backend', 'django', '--json'], tree({}));
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).errors[0].message).toContain("Unknown backend 'django'");
  }, 30_000);
});
