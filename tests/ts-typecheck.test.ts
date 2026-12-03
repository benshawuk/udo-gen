import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderTsModule } from '../src/generate/ts-module.js';
import { parseUdoFile } from '../src/parse.js';
import type { UdoDocument } from '../src/types.js';
import { moduleCompanions, typecheckFiles } from './support/typecheck.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..');
const examplesDir = resolve(projectRoot, 'examples');

/**
 * Typecheck a single in-memory TS source file against the real node_modules
 * for module resolution (zod et al). Uses the TypeScript Compiler API. A
 * module's companions (wire-types.ts and stand-ins for its relation targets)
 * sit beside it, in a directory of its own.
 */
function typecheck(source: string, virtualFilename = 'generated.ts', companions: Record<string, string> = {}): ts.Diagnostic[] {
  const dir = resolve(projectRoot, `__tscheck_${virtualFilename.replace(/\.ts$/, '')}__`);
  const virtualPath = resolve(dir, virtualFilename);
  const virtual = new Map<string, string>([[virtualPath, source]]);
  for (const [name, contents] of Object.entries(companions)) virtual.set(resolve(dir, name), contents);
  return typecheckFiles([virtualPath], virtual).filter((d) => d.file?.fileName === virtualPath);
}

function formatDiagnostic(d: ts.Diagnostic): string {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
  if (d.file && d.start !== undefined) {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
    return `line ${line + 1}, col ${character + 1}: ${msg}`;
  }
  return msg;
}

async function assertNoDiagnostics(source: string, label: string, doc: UdoDocument) {
  const diagnostics = typecheck(source, `${label}.ts`, await moduleCompanions(doc));
  if (diagnostics.length > 0) {
    const formatted = diagnostics.map(formatDiagnostic).join('\n');
    throw new Error(
      `Type errors in generated TS for ${label}:\n${formatted}\n\n--- source ---\n${source}`,
    );
  }
}

describe('Generated TS UDO modules typecheck under strict mode', () => {
  it('VerificationCode.udo.json → typechecks', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'VerificationCode.udo.json'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const source = await renderTsModule(parsed.document);
    await assertNoDiagnostics(source, 'VerificationCode', parsed.document);
  });

  it('Product.udo.json → typechecks', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const source = await renderTsModule(parsed.document);
    await assertNoDiagnostics(source, 'Product', parsed.document);
  });

  it('every primitive type produces typechecking-valid TS', async () => {
    const allTypes: UdoDocument['fields'][string]['type'][] = [
      'string', 'text', 'longText', 'mediumText',
      'integer', 'bigInteger', 'tinyInteger',
      'unsignedInteger', 'unsignedTinyInteger',
      'smallInteger', 'unsignedSmallInteger', 'unsignedBigInteger',
      'decimal', 'float', 'double', 'boolean',
      'date', 'dateTime', 'timestamp', 'time',
      'json', 'uuid', 'foreignId', 'binary',
    ];

    for (const t of allTypes) {
      const field =
        t === 'decimal'
          ? { type: t, precision: 10, scale: 2 }
          : t === 'foreignId'
            ? { type: t, references: 'users.id', onDelete: 'cascade' as const }
            : { type: t };
      const doc: UdoDocument = {
        udoVersion: 1,
        resource: 'Sample',
        fields: { sample: field },
      };
      const source = await renderTsModule(doc);
      await assertNoDiagnostics(source, `Sample_${t}`, doc);
    }
  });

  it('nullable + required matrix produces valid TS', async () => {
    const variants = [
      { required: true, nullable: false, label: 'required_only' },
      { required: true, nullable: true, label: 'required_nullable' },
      { required: false, nullable: true, label: 'nullable_only' },
      { required: false, nullable: false, label: 'optional_only' },
    ];
    for (const v of variants) {
      const doc: UdoDocument = {
        udoVersion: 1,
        resource: 'N',
        fields: {
          field: { type: 'string', required: v.required, nullable: v.nullable, max: 50 },
        },
      };
      const source = await renderTsModule(doc);
      await assertNoDiagnostics(source, `Nullable_${v.label}`, doc);
    }
  });

  it('enum (string + numeric) typechecks', async () => {
    const stringEnum: UdoDocument = {
      udoVersion: 1,
      resource: 'S',
      fields: { status: { type: 'string', required: true, values: ['draft', 'published'] } },
    };
    const numericEnum: UdoDocument = {
      udoVersion: 1,
      resource: 'P',
      fields: { priority: { type: 'integer', required: true, values: [1, 2, 3] } },
    };
    await assertNoDiagnostics(await renderTsModule(stringEnum), 'EnumString', stringEnum);
    await assertNoDiagnostics(await renderTsModule(numericEnum), 'EnumNumeric', numericEnum);
  });

  it('rejects invalid TS - sanity check that our typechecker actually fails on errors', () => {
    const bad = `import { z } from 'zod';
const schema = z.object({ x: z.string() });
type T = z.infer<typeof schema>;
const wrong: T = { x: 42 }; // number assigned to string
export { wrong };`;
    const diagnostics = typecheck(bad, 'bad.ts');
    expect(diagnostics.length).toBeGreaterThan(0);
  });
});
