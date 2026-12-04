import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planAndGenerate, planMigration } from '../../src/generate/index.js';
import {
  backendNames,
  getBackend,
  previewableArtifacts,
  registerBackend,
  requireBackend,
  resolveBackendName,
} from '../../src/generate/adapter.js';
import { diffUdo, renderAlterMigration } from '../../src/generate/migration-alter.js';
import type { UdoDocument } from '../../src/types.js';

const doc: UdoDocument = {
  udoVersion: 1,
  resource: 'Widget',
  fields: { name: { type: 'string', required: true } },
};
const next: UdoDocument = {
  ...doc,
  fields: { ...doc.fields, colour: { type: 'string', nullable: true } },
};

const tmp = () => mkdtempSync(join(tmpdir(), 'udo-backend-'));
const NOW = () => new Date(Date.UTC(2026, 4, 6, 7, 8, 9));

describe('backend selection', () => {
  it('registers laravel, laravel-go and laravel-rust', () => {
    expect(backendNames()).toEqual(expect.arrayContaining(['laravel', 'laravel-go', 'laravel-rust']));
    expect(getBackend('laravel-go')?.artifacts).toEqual(expect.any(Array));
    expect(getBackend('laravel-rust')?.artifacts).toEqual(expect.any(Array));
  });

  it('resolves the flag, then config.backend, then laravel', () => {
    expect(resolveBackendName(undefined, {})).toBe('laravel');
    expect(resolveBackendName(undefined, { backend: 'laravel-go' })).toBe('laravel-go');
    expect(resolveBackendName('laravel-rust', { backend: 'laravel-go' })).toBe('laravel-rust');
  });

  it('names every known backend when the choice is unknown', () => {
    expect(() => requireBackend('django')).toThrow(
      /Unknown backend 'django'\. Known backends: .*laravel, laravel-go, laravel-rust/,
    );
  });

  it('planAndGenerate falls back to config.backend, and the option wins over it', async () => {
    const viaConfig = await planAndGenerate(doc, {
      out: tmp(),
      now: NOW,
      config: { backend: 'laravel-go' },
    });
    expect(viaConfig.map((a) => a.artifact)).not.toContain('model-base');
    expect(viaConfig.map((a) => a.artifact)).toContain('ts-module');

    const viaOption = await planAndGenerate(doc, {
      out: tmp(),
      now: NOW,
      backend: 'laravel',
      config: { backend: 'laravel-go' },
    });
    expect(viaOption.map((a) => a.artifact)).toContain('model-base');
  });

  it('planAndGenerate rejects an unknown config.backend', async () => {
    await expect(
      planAndGenerate(doc, { out: tmp(), config: { backend: 'nope' } }),
    ).rejects.toThrow(/Unknown backend 'nope'/);
  });

  it('gen-preview lists the preferred backend first, names staying unique', () => {
    registerBackend({
      name: 'test-preview-backend',
      artifacts: [{ name: 'test-preview-model', mode: 'regenerate', path: () => '/x', render: () => 'x' }],
    });
    const preferred = [...previewableArtifacts('test-preview-backend').keys()];
    expect(preferred[0]).toBe('test-preview-model');
    const all = [...previewableArtifacts().keys()];
    expect(all[0]).toBe('model-base');
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('backend-owned udo migrate', () => {
  it('laravel writes one ALTER migration, timestamped by the clock, and leaves the snapshot alone', async () => {
    const out = tmp();
    const diff = diffUdo(doc, next);
    const plan = await planMigration(next, doc, diff, { out, now: NOW, config: {} });
    expect(plan).toHaveLength(1);
    expect(plan[0]!.kind).toBe('WRITE');
    expect(plan[0]!.path).toBe(join(out, 'database/migrations/2026_05_06_070809_alter_widgets_table.php'));
    expect(readFileSync(plan[0]!.path, 'utf8')).toBe(await renderAlterMigration(next, diff));
    expect(plan[0]!.warning).toBeUndefined();
    expect(existsSync(join(out, 'udo'))).toBe(false);
  });

  it('flags changed fields with a warning', async () => {
    const changed: UdoDocument = { ...doc, fields: { name: { type: 'text', required: true } } };
    const plan = await planMigration(changed, doc, diffUdo(doc, changed), {
      out: tmp(),
      now: NOW,
      config: {},
    });
    expect(plan[0]!.warning).toMatch(/^1 field\(s\) have type\/constraint changes/);
  });

  it('writes nothing on a dry run', async () => {
    const out = tmp();
    const plan = await planMigration(next, doc, diffUdo(doc, next), {
      out,
      now: NOW,
      dryRun: true,
      config: {},
    });
    expect(plan[0]!.kind).toBe('WRITE');
    expect(readdirSync(out)).toEqual([]);
  });

  it('fails clearly for a backend without a migrate hook', async () => {
    registerBackend({ name: 'test-no-migrate', artifacts: [] });
    await expect(
      planMigration(next, doc, diffUdo(doc, next), { out: tmp(), config: { backend: 'test-no-migrate' } }),
    ).rejects.toThrow("The 'test-no-migrate' backend does not support `udo migrate` yet.");
  });

  it('runs a registered backend hook with the diff and returns every action', async () => {
    registerBackend({
      name: 'test-forward-only',
      artifacts: [],
      migrate(ctx, snapshot, diff, { writeIfNeeded }) {
        const migration = join(ctx.root, 'migrations', `add_${diff.added[0]!.name}.sql`);
        const registry = join(ctx.root, 'migrations', 'all.txt');
        writeIfNeeded(migration, `-- ${snapshot.resource}\n`);
        writeIfNeeded(registry, 'all\n');
        return [
          { artifact: 'test-migration', kind: 'WRITE', path: migration },
          { artifact: 'test-registry', kind: 'PATCH', path: registry },
        ];
      },
    });
    const out = tmp();
    const plan = await planMigration(next, doc, diffUdo(doc, next), {
      out,
      backend: 'test-forward-only',
      config: {},
    });
    expect(plan.map((a) => a.kind)).toEqual(['WRITE', 'PATCH']);
    expect(readFileSync(join(out, 'migrations/add_colour.sql'), 'utf8')).toBe('-- Widget\n');
  });
});
