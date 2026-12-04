import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadUdos, planAndGenerateMany } from '../src/generate/batch.js';
import { ZOD_RANGE } from '../src/init.js';
import { buildModelTypes } from '../src/generate/model-types.js';
import type { UdoDocument } from '../src/types.js';
import { projectRoot, strictOptions, typecheckFiles } from './support/typecheck.js';

/**
 * The generated frontend compiles against zod 3 (3.23 or later, this
 * repository's own) and zod 4 (what `udo init` adds), so neither an existing
 * project nor a new one is stuck on the other major.
 */

const ZODS = [
  ['zod 3', 'node_modules/zod'],
  ['zod 4', 'node_modules/zod4'],
] as const;

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...tsFiles(path));
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

const format = (d: ts.Diagnostic) => `${d.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;

describe('the generated TS compiles under zod 3 and zod 4', () => {
  it('udo init adds zod 4', () => {
    expect(ZOD_RANGE).toMatch(/^\^4\./);
  });

  for (const corpus of ['corpus', 'wire']) {
    it.each(ZODS)(`tests/fixtures/${corpus}, %s`, async (_label, zod) => {
      const root = mkdtempSync(join(tmpdir(), 'udo-zod-'));
      const { docs, problems } = loadUdos([join(projectRoot, 'tests/fixtures', corpus, '*.udo.json')]);
      expect(problems).toEqual([]);
      // A type-only stand-in for each relation target the corpus does not describe (the app's User).
      const described = new Set(docs.map((d) => d.doc.resource));
      const targets = new Set(docs.flatMap((d) => buildModelTypes(d.doc).relations.flatMap((r) => r.targets)));
      const standIns: UdoDocument[] = [...targets]
        .filter((t) => !described.has(t))
        .map((resource) => ({ udoVersion: 1, resource, typeOnly: true, fields: {} }));
      await planAndGenerateMany([...docs, ...standIns], {
        out: root,
        reactPage: false,
        resourcePageRuntime: false,
        now: () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
      });
      const files = tsFiles(join(root, 'resources/js'));
      expect(files.length).toBeGreaterThan(5);
      const diagnostics = typecheckFiles(files, new Map(), {
        ...strictOptions,
        paths: { zod: [zod], '@/*': [join(root, 'resources/js/*')] },
      });
      expect(diagnostics.map(format)).toEqual([]);
    }, 120_000);
  }
});
