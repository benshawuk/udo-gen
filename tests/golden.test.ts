import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUdoFile } from '../src/parse.js';
import { planAndGenerate } from '../src/generate/index.js';
import type { ProjectConfig } from '../src/config.js';
import type { UdoDocument } from '../src/types.js';

/**
 * Golden output for the `laravel` backend.
 *
 * Every UDO in tests/fixtures/corpus, tests/fixtures/wire and examples/ is generated into one fresh
 * project per target, with a fixed clock, and every file on disk is compared
 * byte for byte with a checked-in golden file. Any change to the Laravel or
 * frontend output, however small, fails here; regenerate deliberately with
 * `pnpm vitest run tests/golden.test.ts -u` and review the diff.
 *
 * `udo migrate` is covered the same way, through the real CLI, with the
 * wall-clock timestamp in the migration filename normalised.
 */

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const goldenDir = join(here, '__golden__');

function phpAvailable(): boolean {
  return spawnSync('php', ['-v'], { stdio: 'pipe' }).status === 0;
}
const HAS_PHP = phpAvailable();

function udoFiles(): string[] {
  const dirs = [
    join(here, 'fixtures', 'corpus'),
    join(here, 'fixtures', 'wire'),
    join(projectRoot, 'examples'),
  ];
  const files: string[] = [];
  for (const dir of dirs) {
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.udo.json')) files.push(join(dir, name));
      if (name.endsWith('.pudo.php') && HAS_PHP) files.push(join(dir, name));
    }
  }
  return files;
}

function loadDocs(): { file: string; doc: UdoDocument }[] {
  return udoFiles().map((file) => {
    const parsed = parseUdoFile(file);
    if (!parsed.ok) throw new Error(`${file}: ${parsed.errors.join('; ')}`);
    return { file: relative(projectRoot, file), doc: parsed.document };
  });
}

function walk(dir: string, root = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path, root));
    else out.push(relative(root, path));
  }
  return out;
}

function dumpTree(root: string): string {
  return walk(root)
    .map((rel) => `===== ${rel} =====\n${readFileSync(join(root, rel), 'utf8')}`)
    .join('\n');
}

const FIXED_NOW = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5));

async function generateAll(
  target: 'react' | 'autoform',
  config?: ProjectConfig,
): Promise<string> {
  const out = mkdtempSync(join(tmpdir(), 'udo-golden-'));
  const planLines: string[] = [];
  for (const { file, doc } of loadDocs()) {
    const plan = await planAndGenerate(doc, {
      out,
      target,
      backend: 'laravel',
      now: FIXED_NOW,
      config: config ?? {},
    });
    planLines.push(`# ${file}`);
    for (const a of plan) {
      planLines.push(`${a.artifact} ${a.kind} ${relative(out, a.path)}${a.warning ? ' !' : ''}`);
    }
  }
  return `##### PLAN #####\n${planLines.join('\n')}\n\n##### FILES #####\n${dumpTree(out)}`;
}

const TENANT_CONFIG: ProjectConfig = {
  routes: { middleware: ['auth:sanctum'] },
  tenant: { key: 'organisation_id', trait: 'App\\Models\\Concerns\\BelongsToOrganisation' },
};

describe('golden: laravel backend output', () => {
  it('react target, no project config', async () => {
    await expect(await generateAll('react')).toMatchFileSnapshot(
      join(goldenDir, `laravel-react${HAS_PHP ? '' : '-nophp'}.golden.txt`),
    );
  });

  it('autoform target, no project config', async () => {
    await expect(await generateAll('autoform')).toMatchFileSnapshot(
      join(goldenDir, `laravel-autoform${HAS_PHP ? '' : '-nophp'}.golden.txt`),
    );
  });

  it('react target, routes middleware and tenant config', async () => {
    await expect(await generateAll('react', TENANT_CONFIG)).toMatchFileSnapshot(
      join(goldenDir, `laravel-react-tenant${HAS_PHP ? '' : '-nophp'}.golden.txt`),
    );
  });
});

const TSX = join(projectRoot, 'node_modules', '.bin', 'tsx');
const CLI = join(projectRoot, 'src', 'cli.ts');

function runCli(args: string[], cwd: string): string {
  const result = spawnSync(TSX, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  const ts = /\d{4}_\d{2}_\d{2}_\d{6}/g;
  return `exit ${result.status}\n--- stdout ---\n${result.stdout}--- stderr ---\n${result.stderr}`.replace(
    ts,
    '<ts>',
  );
}

describe('golden: udo migrate (laravel)', () => {
  it('writes the same alter migration, snapshot and output', async () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-golden-migrate-'));
    const parsed = parseUdoFile(join(here, 'fixtures', 'corpus', 'Order.udo.json'));
    if (!parsed.ok) throw new Error(parsed.errors.join('; '));
    await planAndGenerate(parsed.document, { out, now: FIXED_NOW, config: {} });

    const fields = { ...parsed.document.fields };
    const [firstName, firstField] = Object.entries(fields)[0]!;
    const [lastName] = Object.entries(fields).slice(-1)[0]!;
    delete fields[firstName];
    delete fields[lastName];
    const controller = parsed.document.controller;
    const next: UdoDocument = {
      ...parsed.document,
      // A search column follows its rename, or the UDO names a field it no longer has.
      ...(typeof controller === 'object'
        ? { controller: { ...controller, search: controller.search?.map((c) => (c === firstName ? `${firstName}_renamed` : c)) } }
        : {}),
      fields: {
        [`${firstName}_renamed`]: { ...firstField, renamedFrom: firstName },
        ...fields,
        golden_note: { type: 'string', nullable: true, max: 120 },
      },
    };
    const udoPath = join(out, 'udo', 'Order.udo.json');
    mkdirSync(dirname(udoPath), { recursive: true });
    writeFileSync(udoPath, JSON.stringify(next, null, 2) + '\n', 'utf8');

    const before = new Set(walk(out));
    const dry = runCli(['migrate', udoPath, '--out', out, '--dry-run'], out);
    const wet = runCli(['migrate', udoPath, '--out', out], out);
    const again = runCli(['migrate', udoPath, '--out', out], out);
    const created = walk(out).filter((f) => !before.has(f) || f.includes('.snapshots'));
    const files = created
      .map((rel) => `===== ${rel.replace(/\d{4}_\d{2}_\d{2}_\d{6}/, '<ts>')} =====\n${readFileSync(join(out, rel), 'utf8')}`)
      .join('\n');

    await expect(
      `##### DRY RUN #####\n${dry}\n##### RUN #####\n${wet}\n##### AGAIN #####\n${again}\n##### FILES #####\n${files}`.replaceAll(
        out,
        '<out>',
      ),
    ).toMatchFileSnapshot(join(goldenDir, 'laravel-migrate.golden.txt'));
  }, 30_000);
});
