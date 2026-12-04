import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import { CONFIG_RELATIVE_PATH, DEFAULT_FRONTEND_ROOT } from './config.js';
import { GUDO_MODULE } from './generate/go/names.js';

/**
 * `udo init`: set a project up so an agent (or a person) can write a UDO and
 * run `udo gen udo/` straight away. Every step is idempotent: a file already
 * in the state init would leave it in is reported UNCHANGED and not touched,
 * so running init twice changes nothing.
 *
 * It writes `udo/config.json`, does the backend setup the docs ask for
 * (docs/authoring/gudo.md and docs/backends/*.md), adds the zod dependency the
 * generated TS needs, refreshes a sentinel-delimited "Data models (udo-gen)"
 * section in AGENTS.md (and a pointer in CLAUDE.md), and installs the
 * udo-author skill where Claude Code and other agents look for skills.
 */

const here = dirname(fileURLToPath(import.meta.url));
/** The udo-gen package root (this file is in src/ or dist/). */
export const PACKAGE_ROOT = resolve(here, '..');
const SKILL_SOURCE = join(PACKAGE_ROOT, 'skills', 'udo-author', 'SKILL.md');

export const INIT_BACKENDS = ['laravel', 'laravel-go', 'laravel-rust'] as const;
export type InitBackend = (typeof INIT_BACKENDS)[number];
export type InitDatabase = 'postgres' | 'mysql' | 'mariadb';

export interface InitOptions {
  /** Project root (absolute). */
  root: string;
  /** The backend; detected from the project when not given. */
  backend?: string;
  /** Frontend root for a new udo/config.json. Default 'resources/js'. */
  frontendRoot?: string;
  /** Which database driver to wire up; read from .env (else .env.example) when not given. */
  database?: InitDatabase;
  dryRun?: boolean;
}

export interface InitFile {
  /** Relative to the project root. */
  path: string;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'SKIP';
  /** What the step is for. */
  what: string;
}

export interface InitResult {
  backend: InitBackend;
  /** True when the backend was detected rather than given. */
  detected: boolean;
  files: InitFile[];
  warnings: string[];
  nextSteps: string[];
}

function read(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/**
 * The backend a project root is for: `composer.json` and `artisan` mean
 * Laravel (PHP); a `go.mod` requiring go.laravel.com means Laravel Go; a
 * `Cargo.toml` depending on `laravel-rust` means Laravel Rust. Null when none
 * matches (or more than one does).
 */
export function detectBackend(root: string): InitBackend | null {
  const found: InitBackend[] = [];
  if (existsSync(join(root, 'composer.json')) && existsSync(join(root, 'artisan'))) found.push('laravel');
  const goMod = read(join(root, 'go.mod'));
  if (goMod !== null && /\bgo\.laravel\.com\b/.test(goMod)) found.push('laravel-go');
  const cargo = read(join(root, 'Cargo.toml'));
  if (cargo !== null && /^\s*laravel-rust\s*=/m.test(cargo)) found.push('laravel-rust');
  return found.length === 1 ? found[0]! : null;
}

/** The database a project uses, from the scheme of DATABASE_URL or DB_CONNECTION in .env (else .env.example). Values are never echoed. */
export function detectDatabase(root: string): InitDatabase | null {
  for (const name of ['.env', '.env.example']) {
    const env = read(join(root, name));
    if (env === null) continue;
    const url = /^\s*DATABASE_URL\s*=\s*["']?([a-z0-9+]+):\/\//im.exec(env);
    const conn = /^\s*DB_CONNECTION\s*=\s*["']?([a-z]+)/im.exec(env);
    const scheme = (url?.[1] ?? conn?.[1] ?? '').toLowerCase();
    if (/^(postgres|postgresql|pgsql)$/.test(scheme)) return 'postgres';
    if (scheme === 'mariadb') return 'mariadb';
    if (scheme === 'mysql') return 'mysql';
    if (scheme !== '') return null;
  }
  return null;
}

/** The marker an installed skill carries, so init refreshes its own copy and never overwrites one a person wrote. */
export const SKILL_MARKER = 'udo-gen:skill';
const SECTION_START = '<!-- BEGIN udo-gen: written by `udo init`, refreshed on every run; edit outside these markers -->';
const SECTION_END = '<!-- END udo-gen -->';
const SECTION_RE = /<!-- BEGIN udo-gen[^\n]*-->[\s\S]*?<!-- END udo-gen -->/;

interface BackendFacts {
  label: string;
  format: string;
  migrate: string;
  build: string;
  /** Whether the build comes before the migration (compiled backends run migrations from the build). */
  buildFirst: boolean;
  generated: string;
  custom: [string, string][];
}

function backendFacts(backend: InitBackend, frontendRoot: string): BackendFacts {
  const js = frontendRoot;
  switch (backend) {
    case 'laravel':
      return {
        label: 'Laravel (PHP)',
        format: '`.pudo.php` (PUDO) or `.udo.json`',
        migrate: 'php artisan migrate',
        build: 'php artisan route:list',
        buildFirst: false,
        generated: `\`app/Models/Generated/\`, \`app/Http/Controllers/Generated/\`, \`app/Http/Resources/Generated/\`, \`app/Http/Requests/{R}Request.php\`, \`database/factories/{R}Factory.php\`, \`app/Casts/UdoDay.php\`, the udo-gen block in \`routes/api.php\`, and \`${js}/udo/\``,
        custom: [
          ['Model methods, scopes, accessors (incl. `appends` values), relation overrides', '`app/Models/{R}.php`'],
          ['Controller actions and extra endpoints (routes outside the udo-gen block)', '`app/Http/Controllers/{R}Controller.php`'],
          ['`resourceFields` values', '`app/Http/Resources/{R}Resource.php`'],
          ['Translations', '`lang/en/{table}.php`'],
          ['Tenancy', 'the trait named by `tenant.trait` in `udo/config.json`'],
        ],
      };
    case 'laravel-go':
      return {
        label: 'Laravel Go',
        format: '`.gudo.go` (GUDO) or `.udo.json`',
        migrate: 'go run . migrate',
        build: 'go build ./...',
        buildFirst: true,
        generated: `every \`*_udo.go\` file, \`udogen/udogen_udo.go\`, \`database/factories/*_udo.go\`, the udo-gen block in \`routes/api.go\` and \`database/migrations/migrations.go\` entries, and \`${js}/udo/\``,
        custom: [
          ['Model methods, model hooks, `appends` values', '`models/{model}.go`'],
          ['Overriding an action (`Override.Store = ...` in an `init`)', '`handlers/{pkg}/{pkg}.go`'],
          ['`resourceFields` values', '`handlers/{pkg}/fields.go`'],
          ['Signed-in user, current tenant, API auth guard', '`udogen/hooks/hooks.go`'],
        ],
      };
    case 'laravel-rust':
      return {
        label: 'Laravel Rust',
        format: '`.rudo.rs` (RUDO) or `.udo.json`',
        migrate: 'cargo run -- migrate',
        build: 'cargo build',
        buildFirst: true,
        generated: `everything under \`src/models/generated/\` and \`src/http/handlers/generated/\`, \`src/udo/runtime.rs\`, \`src/routes/udo.rs\`, the udo-gen module blocks in \`mod.rs\` files, and \`${js}/udo/\``,
        custom: [
          ['Model methods, query scopes, `appends` accessors, factory states', '`src/models/{snake}.rs`'],
          ['Overriding an action (a function of the same name shadows the generated one)', '`src/http/handlers/{table}.rs`'],
          ['`resourceFields` values', '`src/http/handlers/{table}_fields.rs`'],
          ['Current tenant and user', '`src/udo/hooks.rs`'],
        ],
      };
  }
}

/** The commands after `udo gen`, in order: `a`, then `b`. */
function afterGen(f: BackendFacts): string {
  const [a, b] = f.buildFirst ? [f.build, f.migrate] : [f.migrate, f.build];
  return `\`${a}\`, then \`${b}\``;
}

/** The AGENTS.md section, with its sentinels. */
export function agentsSection(backend: InitBackend, frontendRoot: string): string {
  const f = backendFacts(backend, frontendRoot);
  const rows = f.custom.map(([what, where]) => `| ${what} | ${where} |`).join('\n');
  return `${SECTION_START}
## Data models (udo-gen)

The data model lives in \`udo/\`: one UDO file per resource (${f.format}; \`.udo.json\` works on every backend) plus \`udo/config.json\`. udo-gen generates the ${f.label} backend (model, migration, validation, API resource, factory, handlers, routes) and the frontend types and URPC clients in \`${frontendRoot}/udo/\` from it.

- Never hand-edit a regenerated file. You can tell one by its \`DO NOT EDIT\` header naming udo-gen; they are ${f.generated}. Change the UDO and regenerate instead.
- To add or change a model:
  1. Edit or add the UDO in \`udo/\` (read the udo-author skill first).
  2. \`npx udo gen udo/\` (every UDO, parents first; \`--dry-run\` to preview).
  3. If gen warns that a UDO's columns differ from its snapshot: \`npx udo migrate udo/\`.
  4. ${afterGen(f)}.
  5. \`npx udo check udo/\` must exit 0.
- Custom code goes in the scaffold-once files: written once, then yours, never overwritten.

| What | Where |
| --- | --- |
${rows}

- Add \`--json\` to any \`udo\` command for one machine-readable report (files, warnings, errors with file, JSON path and fix).
- The generated routes have no auth until \`routes.middleware\` in \`udo/config.json\` names some.
- Skill: \`.claude/skills/udo-author/SKILL.md\` (the same file is at \`.agents/skills/udo-author/SKILL.md\`).
${SECTION_END}`;
}

const CLAUDE_POINTER = `${SECTION_START}
Data models are generated by udo-gen: before touching models, migrations or the API, read the "Data models (udo-gen)" section of AGENTS.md and the udo-author skill (\`.claude/skills/udo-author/SKILL.md\`).
${SECTION_END}`;

/** Replace the sentinel section in a Markdown file, or append it. */
export function upsertSection(existing: string | null, section: string): string {
  if (existing === null || existing.trim() === '') return `${section}\n`;
  if (SECTION_RE.test(existing)) return existing.replace(SECTION_RE, section);
  return `${existing.replace(/\s*$/, '')}\n\n${section}\n`;
}

/** The skill as installed into a project: the package's SKILL.md with the ownership marker after the frontmatter. */
export function installedSkill(): string {
  const source = readFileSync(SKILL_SOURCE, 'utf8');
  const marker = `<!-- ${SKILL_MARKER}: installed by \`udo init\` from udo-gen and refreshed on every run; edits here are overwritten -->`;
  const fm = /^---\n[\s\S]*?\n---\n/.exec(source);
  if (!fm) return `${marker}\n${source}`;
  return `${fm[0]}${marker}\n${source.slice(fm[0].length)}`;
}

function newConfig(backend: InitBackend, frontendRoot: string): string {
  return `${JSON.stringify(
    {
      $schema: '../node_modules/udo-gen/schema/udo-config.schema.json',
      backend,
      routes: { middleware: [] },
      frontend: {
        target: 'react',
        root: frontendRoot,
        reactPage: false,
        resourcePageRuntime: false,
      },
    },
    null,
    2,
  )}\n`;
}

/** go.mod with the GUDO runtime required and replaced by the copy in node_modules (docs/authoring/gudo.md "Project setup"). */
export function goModWithGudo(goMod: string): string {
  const escaped = GUDO_MODULE.replace(/\./g, '\\.');
  if (new RegExp(`^\\s*(replace\\s+)?${escaped}(\\s+\\S+)?\\s*=>`, 'm').test(goMod)) return goMod;
  if (/^\s*ignore\s+(\(\s*)?\.\/udo\b/m.test(goMod)) return goMod;
  const hasRequire = new RegExp(`^\\s*(require\\s+)?${escaped}\\s+v`, 'm').test(goMod);
  return (
    goMod.replace(/\s*$/, '\n') +
    (hasRequire ? '' : `\nrequire ${GUDO_MODULE} v0.0.0\n`) +
    `\nreplace ${GUDO_MODULE} => ./node_modules/udo-gen/go\n`
  );
}

/** bootstrap/app.go with the MySQL driver added beside PostgreSQL (docs/backends/laravel-go.md "Running the generated code"). */
export function goAppWithMysql(app: string): string | null {
  if (/"go\.laravel\.com\/db\/mysql"/.test(app) && /mysql\.Driver/.test(app)) return app;
  const drivers = /Drivers:(\s*)\[\]db\.Driver\{([^}]*)\}/.exec(app);
  if (!drivers) return null;
  let out = app;
  if (!/"go\.laravel\.com\/db\/mysql"/.test(out)) {
    if (/\n(\s*)"go\.laravel\.com\/db\/postgres"\n/.test(out)) {
      out = out.replace(/\n(\s*)"go\.laravel\.com\/db\/postgres"\n/, '\n$1"go.laravel.com/db/mysql"\n$1"go.laravel.com/db/postgres"\n');
    } else if (/\nimport \(\n/.test(out)) {
      out = out.replace(/\nimport \(\n/, '\nimport (\n\t"go.laravel.com/db/mysql"\n');
    } else return null;
  }
  if (!/mysql\.Driver/.test(out)) {
    out = out.replace(/Drivers:(\s*)\[\]db\.Driver\{([^}]*)\}/, (_m, space: string, list: string) => {
      const items = list.trim() === '' ? 'mysql.Driver' : `${list.trim().replace(/,\s*$/, '')}, mysql.Driver`;
      return `Drivers:${space}[]db.Driver{${items}}`;
    });
  }
  return out;
}

/** Cargo.toml with laravel-rust's `database-mysql` feature (the live suites do the same). */
export function cargoWithMysql(cargo: string): string | null {
  const dep = /^(\s*laravel-rust\s*=\s*\{[^}\n]*features\s*=\s*\[)([^\]]*)(\][^}\n]*\})/m.exec(cargo);
  if (!dep) return null;
  const list = dep[2]!;
  if (/"database-mysql"/.test(list)) return cargo;
  const items = /"database-postgres"/.test(list)
    ? list.replace('"database-postgres"', '"database-postgres", "database-mysql"')
    : `${list.trim() === '' ? '' : `${list.trim().replace(/,\s*$/, '')}, `}"database-mysql"`;
  return cargo.replace(dep[0], `${dep[1]}${items}${dep[3]}`);
}

/** bootstrap/app.php with the API routes file registered, as `php artisan install:api` does. */
export function laravelAppWithApiRoutes(app: string): string | null {
  if (/\bapi:\s*__DIR__/.test(app)) return app;
  const web = /\n(\s*)web:\s*__DIR__\.'\/\.\.\/routes\/web\.php',\n/.exec(app);
  if (!web) return null;
  return app.replace(web[0], `${web[0]}${web[1]}api: __DIR__.'/../routes/api.php',\n`);
}

/** package.json with zod, which every generated TS module imports. */
export function packageJsonWithZod(source: string): string | null {
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(source);
  } catch {
    return null;
  }
  const deps = (pkg.dependencies ?? {}) as Record<string, string>;
  const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
  if ('zod' in deps || 'zod' in devDeps) return source;
  const indent = /\n([ \t]+)"/.exec(source)?.[1] ?? '  ';
  const keys = Object.keys(deps);
  const sorted = keys.every((k, i) => i === 0 || keys[i - 1]! <= k);
  const next: Record<string, string> = { ...deps, zod: '^3.23.0' };
  pkg.dependencies = sorted ? Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : next;
  return `${JSON.stringify(pkg, null, indent)}\n`;
}

function installCommand(root: string): string {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm install';
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn install';
  if (existsSync(join(root, 'bun.lockb')) || existsSync(join(root, 'bun.lock'))) return 'bun install';
  return 'npm install';
}

export function runInit(options: InitOptions): InitResult {
  const root = resolve(options.root);
  if (!existsSync(root)) throw new Error(`${root}: no such directory`);
  const dryRun = options.dryRun ?? false;
  let backend: InitBackend;
  let detected = false;
  if (options.backend !== undefined) {
    if (!(INIT_BACKENDS as readonly string[]).includes(options.backend)) {
      throw new Error(`Unknown backend '${options.backend}'. Known backends: ${INIT_BACKENDS.join(', ')}`);
    }
    backend = options.backend as InitBackend;
  } else {
    const found = detectBackend(root);
    if (!found) {
      throw new Error(
        `Cannot tell the backend of ${root}: expected composer.json and artisan (laravel), a go.mod requiring go.laravel.com (laravel-go), or a Cargo.toml depending on laravel-rust (laravel-rust). Pass --backend.`,
      );
    }
    backend = found;
    detected = true;
  }

  const files: InitFile[] = [];
  const warnings: string[] = [];
  const nextSteps: string[] = [];
  const rel = (path: string) => relative(root, path) || '.';
  /** Write `contents` unless the file already holds exactly that; record what happened. */
  const put = (path: string, contents: string, what: string) => {
    const before = read(path);
    const action: InitFile['action'] = before === null ? 'CREATE' : before === contents ? 'UNCHANGED' : 'UPDATE';
    files.push({ path: rel(path), action, what });
    if (action !== 'UNCHANGED' && !dryRun) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, 'utf8');
    }
    return action;
  };
  const skip = (path: string, what: string) => files.push({ path: rel(path), action: 'SKIP', what });

  // udo/ and its config.
  const configFile = join(root, CONFIG_RELATIVE_PATH);
  const existingConfig = read(configFile);
  let frontendRoot = options.frontendRoot ?? DEFAULT_FRONTEND_ROOT;
  if (existingConfig === null) {
    put(configFile, newConfig(backend, frontendRoot), 'project config: backend, route block, frontend defaults');
  } else {
    const parsed = parseJsonc(existingConfig) as { backend?: string; frontend?: { root?: string } } | undefined;
    frontendRoot = options.frontendRoot ?? parsed?.frontend?.root ?? DEFAULT_FRONTEND_ROOT;
    if (parsed && parsed.backend === undefined && backend !== 'laravel') {
      const edits = modify(existingConfig, ['backend'], backend, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
      put(configFile, applyEdits(existingConfig, edits), `project config: adds "backend": "${backend}"`);
    } else {
      files.push({ path: rel(configFile), action: 'UNCHANGED', what: 'project config (kept as it is)' });
      if (parsed?.backend !== undefined && parsed.backend !== backend) {
        warnings.push(`udo/config.json says "backend": "${parsed.backend}", not ${backend}; udo gen follows the config.`);
      }
    }
  }

  // Backend setup the docs ask for.
  const database = options.database ?? detectDatabase(root);
  const mysqlFamily = database === 'mysql' || database === 'mariadb';
  if (backend === 'laravel') {
    const api = join(root, 'routes/api.php');
    const app = join(root, 'bootstrap/app.php');
    const appSource = read(app);
    if (read(api) === null) put(api, `<?php\n\nuse Illuminate\\Support\\Facades\\Route;\n`, 'API routes file the generated routes go in');
    else files.push({ path: rel(api), action: 'UNCHANGED', what: 'API routes file' });
    if (appSource !== null) {
      const patched = laravelAppWithApiRoutes(appSource);
      if (patched === null) {
        skip(app, 'could not find withRouting(web: ...) to register routes/api.php');
        warnings.push('Register routes/api.php in bootstrap/app.php (withRouting(api: ...)), or run `php artisan install:api`.');
      } else put(app, patched, 'registers routes/api.php (as php artisan install:api does)');
    }
  } else if (backend === 'laravel-go') {
    const goModPath = join(root, 'go.mod');
    const goMod = read(goModPath);
    if (goMod === null) {
      warnings.push('No go.mod at the project root: add the GUDO require and replace by hand (docs/authoring/gudo.md).');
    } else {
      put(goModPath, goModWithGudo(goMod), 'requires the GUDO runtime and points it at node_modules/udo-gen/go');
    }
    if (mysqlFamily) {
      const appPath = join(root, 'bootstrap/app.go');
      const app = read(appPath);
      const patched = app === null ? null : goAppWithMysql(app);
      if (patched === null) {
        warnings.push(`Add mysql.Driver (go.laravel.com/db/mysql) to Drivers in bootstrap/app.go for ${database}.`);
      } else if (put(appPath, patched, `adds the MySQL driver for ${database}`) !== 'UNCHANGED') {
        nextSteps.push('Run `go mod tidy` (the MySQL driver was added).');
      }
      if (database === 'mariadb') {
        warnings.push('Laravel Go needs the mariadb:// scheme in DATABASE_URL for MariaDB (mysql:// selects the MySQL dialect).');
      }
    }
  } else {
    if (read(join(root, 'src/routes/api.rs')) === null) {
      warnings.push('src/routes/api.rs is missing: udo gen needs it to register the generated routes.');
    }
    if (mysqlFamily) {
      const cargoPath = join(root, 'Cargo.toml');
      const cargo = read(cargoPath);
      const patched = cargo === null ? null : cargoWithMysql(cargo);
      if (patched === null) warnings.push(`Add the "database-mysql" feature to laravel-rust in Cargo.toml for ${database}.`);
      else put(cargoPath, patched, `adds laravel-rust's database-mysql feature for ${database}`);
    }
  }

  // The frontend dependency every generated TS module imports.
  const pkgPath = join(root, 'package.json');
  const pkg = read(pkgPath);
  if (pkg !== null) {
    const patched = packageJsonWithZod(pkg);
    if (patched === null) warnings.push('package.json is not valid JSON: add zod (^3.23) to its dependencies by hand.');
    else if (put(pkgPath, patched, 'adds zod, which the generated TS modules import') !== 'UNCHANGED') {
      nextSteps.push(`Run \`${installCommand(root)}\` (zod was added to package.json).`);
    }
  }

  // Agent instructions.
  const agentsPath = join(root, 'AGENTS.md');
  put(agentsPath, upsertSection(read(agentsPath), agentsSection(backend, frontendRoot)), 'the "Data models (udo-gen)" section');
  const claudePath = join(root, 'CLAUDE.md');
  const claude = read(claudePath);
  if (claude !== null) {
    if (/@AGENTS\.md\b/.test(claude) && !SECTION_RE.test(claude)) {
      files.push({ path: rel(claudePath), action: 'UNCHANGED', what: 'already imports AGENTS.md' });
    } else {
      put(claudePath, upsertSection(claude, CLAUDE_POINTER), 'points at the AGENTS.md section');
    }
  }
  const skill = installedSkill();
  for (const dir of ['.claude/skills/udo-author', '.agents/skills/udo-author']) {
    const path = join(root, dir, 'SKILL.md');
    const existing = read(path);
    if (existing !== null && !existing.includes(SKILL_MARKER)) {
      skip(path, 'a SKILL.md udo-gen did not install is there; left alone');
      warnings.push(`${rel(path)} was not written by udo init, so it was left alone. Delete it to get udo-gen's skill.`);
      continue;
    }
    put(path, skill, 'the udo-author agent skill');
  }

  if (!existsSync(join(root, 'node_modules', 'udo-gen'))) {
    nextSteps.unshift(
      `Install udo-gen into the project so \`npx udo\`${backend === 'laravel-go' ? ' and the GUDO replace in go.mod' : ''} resolve: \`pnpm link ${PACKAGE_ROOT}\` (or \`npm link ${PACKAGE_ROOT}\`).`,
    );
  }
  const f = backendFacts(backend, frontendRoot);
  const example = backend === 'laravel' ? 'udo/Product.pudo.php' : backend === 'laravel-go' ? 'udo/Product.gudo.go' : 'udo/Product.rudo.rs';
  nextSteps.push(
    `Describe each resource in udo/ (e.g. ${example} or udo/Product.udo.json); the udo-author skill has the syntax.`,
    '`npx udo gen udo/` to generate every resource in foreign-key order.',
    `${afterGen(f)}.`,
    '`npx udo check udo/` (exits 0 when every generated file is fresh).',
    'Before shipping, put the API behind auth: `routes.middleware` in udo/config.json.',
  );
  return { backend, detected, files, warnings, nextSteps };
}
