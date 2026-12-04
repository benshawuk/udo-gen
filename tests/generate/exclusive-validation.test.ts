import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as ts from 'typescript';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { renderForms } from '../../src/generate/go/render.js';
import { buildGoResource } from '../../src/generate/go/resource.js';
import { renderInput } from '../../src/generate/rust/render.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import type { UdoDocument } from '../../src/types.js';
import { formatDiagnostic, moduleCompanions, projectRoot, typecheckFiles } from '../support/typecheck.js';

/**
 * Exclusive groups on writes (docs/WIRE.md section 8.7, docs/specs/07 tests 4
 * to 6): Laravel's `prohibits` on every column, `required_without_all` on
 * create in a required group, their Go and Rust twins, and the Zod refine.
 */

const doc: UdoDocument = {
  udoVersion: 1,
  resource: 'Booking',
  timestamps: false,
  fields: {
    title: { type: 'string', required: true },
    starts_at: { type: 'dateTime', nullable: true },
    starts_on: { type: 'date', nullable: true },
    folder_id: { type: 'string', nullable: true, max: 20 },
    channel_id: { type: 'string', nullable: true, max: 20, validation: { backend: ['prohibits:folder_id'] } },
  },
  exclusive: [{ columns: ['starts_at', 'starts_on'], required: true }, { columns: ['folder_id', 'channel_id'] }],
};

const HAS_PHP = spawnSync('php', ['-v'], { stdio: 'pipe' }).status === 0;

describe('exclusive groups in the FormRequest', () => {
  it('adds prohibits to every column, and required_without_all on create in a required group, after the derived rules', async () => {
    const php = await renderFormRequest(doc);
    expect(php).toContain(
      "'starts_at' => ['nullable', 'date', 'prohibits:starts_on', ...($isUpdate ? [] : ['required_without_all:starts_on'])],",
    );
    expect(php).toContain(
      "'starts_on' => ['nullable', 'date', 'prohibits:starts_at', ...($isUpdate ? [] : ['required_without_all:starts_at'])],",
    );
    expect(php).toContain("'folder_id' => ['nullable', 'string', 'max:20', 'prohibits:channel_id'],");
    // A rule a validation.backend extra already holds is kept once.
    expect(php).toContain("'channel_id' => ['nullable', 'string', 'max:20', 'prohibits:folder_id'],");
  });

  it.skipIf(!HAS_PHP)('is valid PHP', async () => {
    const dir = resolve(projectRoot, '__exclusive_php__');
    mkdirSync(dir, { recursive: true });
    try {
      const file = join(dir, 'BookingRequest.php');
      writeFileSync(file, await renderFormRequest(doc));
      const lint = spawnSync('php', ['-l', file], { encoding: 'utf8' });
      expect(lint.status, lint.stdout + lint.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('exclusive groups on laravel-go and laravel-rust', () => {
  it('Go checks the group against the bound form, and holds a required group bare on create', () => {
    const go = renderForms(buildGoResource(doc, undefined, 'app', new Map()));
    const store = go.slice(0, go.indexOf('type UpdateBooking'));
    const update = go.slice(go.indexOf('type UpdateBooking'));
    expect(store).toMatch(/StartsAt +(any|\*\S+) +`json:"starts_at"`/);
    expect(store).toMatch(/FolderID +validation\.Sometimes/);
    expect(store).toContain(
      'rule.Field(&f.StartsAt, udogen.Date, udogen.Prohibits("starts on", udogen.Filled(f.StartsOn)), udogen.RequiredWithoutAll("starts on", udogen.Filled(f.StartsOn))),',
    );
    expect(store).toContain('udogen.Prohibits("folder id", udogen.Filled(f.FolderID))');
    expect(update).toMatch(/StartsAt +validation\.Sometimes/);
    expect(update).toContain('rule.Field(&f.StartsAt, udogen.Date, udogen.Prohibits("starts on", udogen.Filled(f.StartsOn))),');
    expect(update).not.toContain('RequiredWithoutAll');
  });

  it('Rust names the group in the validate attribute, and holds a required group in Option on create', () => {
    const { contents } = renderInput(doc);
    const store = contents.slice(0, contents.indexOf('pub struct UpdateBooking'));
    const update = contents.slice(contents.indexOf('pub struct UpdateBooking'));
    expect(store).toMatch(/prohibits\(starts_on\),\s*required_without_all\(starts_on\)/);
    expect(store).toMatch(/pub starts_at: Option</);
    expect(store).toMatch(/pub folder_id: Sometimes</);
    expect(store).toMatch(/prohibits\(folder_id\)/);
    expect(update).toMatch(/prohibits\(starts_on\)/);
    expect(update).not.toContain('required_without_all');
    expect(update).toMatch(/pub starts_at: Sometimes</);
  });
});

describe('exclusive groups in the Zod schemas', () => {
  const dir = resolve(projectRoot, '__exclusive_zod__');

  it('typechecks under strict mode', async () => {
    const source = await renderTsModule(doc);
    const path = resolve(dir, 'Booking.ts');
    const virtual = new Map<string, string>([[path, source]]);
    for (const [name, contents] of Object.entries(await moduleCompanions(doc))) virtual.set(resolve(dir, name), contents);
    const diagnostics = typecheckFiles([path], virtual).filter((d) => d.file?.fileName === path);
    expect(diagnostics.map(formatDiagnostic)).toEqual([]);
  });

  it('refuses two columns of a group, and none of a required one on create, with the server messages', async () => {
    const source = await renderTsModule(doc);
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `Booking-${process.pid}.mjs`);
    writeFileSync(file, js);
    try {
      type Schema = { safeParse(v: unknown): { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } } };
      const mod = (await import(file)) as { createSchema: Schema; updateSchema: Schema };
      const issues = (schema: Schema, value: unknown) =>
        (schema.safeParse(value).error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`);

      expect(issues(mod.createSchema, { title: 'Launch', starts_on: '2026-03-01' })).toEqual([]);
      expect(issues(mod.createSchema, { title: 'Launch', starts_on: '2026-03-01', starts_at: '2026-03-01T10:00:00Z' })).toEqual([
        'starts_at: The starts at field prohibits starts on from being present.',
        'starts_on: The starts on field prohibits starts at from being present.',
      ]);
      expect(issues(mod.createSchema, { title: 'Launch', starts_at: null })).toEqual([
        'starts_at: The starts at field is required when none of starts on are present.',
        'starts_on: The starts on field is required when none of starts at are present.',
      ]);
      expect(issues(mod.createSchema, { title: 'Launch', starts_on: '2026-03-01', folder_id: 'a', channel_id: ' b ' })).toEqual([
        'folder_id: The folder id field prohibits channel id from being present.',
        'channel_id: The channel id field prohibits folder id from being present.',
      ]);
      // A blank string is no value, as Laravel's required rule reads it.
      expect(issues(mod.createSchema, { title: 'Launch', starts_on: '2026-03-01', folder_id: 'a', channel_id: '  ' })).toEqual([]);

      // Update checks the columns sent: one, or none, passes; two do not.
      expect(issues(mod.updateSchema, { starts_at: '2026-03-01T10:00:00Z' })).toEqual([]);
      expect(issues(mod.updateSchema, { title: 'Renamed' })).toEqual([]);
      expect(issues(mod.updateSchema, { starts_at: '2026-03-01T10:00:00Z', starts_on: '2026-03-01' })).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
