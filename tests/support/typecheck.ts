import * as ts from 'typescript';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModelTypes } from '../../src/generate/model-types.js';
import { renderWireTypes } from '../../src/generate/ts-module.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * A strict TypeScript host over in-memory and real files, for the tests that
 * compile generated frontend code. Bare specifiers (`zod`) resolve against
 * this repository's node_modules: give virtual files paths inside the
 * repository, or real files anywhere (the `paths` entry maps `zod`).
 */

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const strictOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ES2022,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  esModuleInterop: true,
  resolveJsonModule: true,
  baseUrl: projectRoot,
  paths: { zod: ['node_modules/zod'] },
};

/**
 * Typecheck `roots` with `virtual` (absolute path to contents) layered over
 * the disk. Returns the diagnostics of every file that is not a library.
 */
export function typecheckFiles(
  roots: string[],
  virtual: Map<string, string> = new Map(),
  options: ts.CompilerOptions = strictOptions,
): ts.Diagnostic[] {
  const realHost = ts.createCompilerHost(options, true);
  const host: ts.CompilerHost = {
    ...realHost,
    getSourceFile(fileName, languageVersion, onError, shouldCreate) {
      const v = virtual.get(resolve(fileName));
      if (v !== undefined) return ts.createSourceFile(fileName, v, languageVersion, true);
      return realHost.getSourceFile(fileName, languageVersion, onError, shouldCreate);
    },
    fileExists(fileName) {
      return virtual.has(resolve(fileName)) || realHost.fileExists(fileName);
    },
    readFile(fileName) {
      return virtual.get(resolve(fileName)) ?? realHost.readFile(fileName);
    },
    // Module resolution skips directories the host says do not exist, so a
    // directory holding only virtual files must be reported as present.
    directoryExists(dirName) {
      const d = resolve(dirName);
      for (const f of virtual.keys()) if (f.startsWith(`${d}/`)) return true;
      return realHost.directoryExists ? realHost.directoryExists(dirName) : ts.sys.directoryExists(dirName);
    },
  };
  const program = ts.createProgram(roots, options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !!d.file && !d.file.fileName.includes('node_modules') && !d.file.isDeclarationFile);
}

export function formatDiagnostic(d: ts.Diagnostic): string {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
  if (d.file && d.start !== undefined) {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName}:${line + 1}:${character + 1} - ${msg}`;
  }
  return msg;
}

/**
 * What a module needs beside it to compile on its own: `wire-types.ts`, and a
 * stand-in `{T}.ts` (just a `Related`) for each relation target it imports,
 * keyed by file name. Tests that compile one module put these next to it.
 */
export async function moduleCompanions(doc: UdoDocument, config?: ProjectConfig): Promise<Record<string, string>> {
  const files: Record<string, string> = { 'wire-types.ts': await renderWireTypes(config) };
  for (const target of buildModelTypes(doc).imports) {
    files[`${target}.ts`] = `// A stand-in for the ${target} module.\nexport type Related = { id: number };\n`;
  }
  return files;
}
