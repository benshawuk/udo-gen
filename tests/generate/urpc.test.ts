import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { moduleCompanions } from '../support/typecheck.js';
import { renderUrpcRuntime, renderUrpcResource, buildUrpcManifest } from '../../src/generate/urpc.js';
import { buildManifest } from '../../src/generate/manifest.js';
import { parseUdoFile } from '../../src/parse.js';
import type { UdoDocument } from '../../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
// Virtual root inside projectRoot so bare specifiers (`zod`) resolve up into the
// real node_modules, while `@/*` maps to our virtual tree.
const VROOT = resolve(projectRoot, '__vurpc__');

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ES2022,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  esModuleInterop: true,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  baseUrl: VROOT,
  paths: { '@/*': ['./*'] },
};

function typecheck(files: Record<string, string>): string[] {
  const virtual = new Map<string, string>();
  for (const [rel, contents] of Object.entries(files)) {
    virtual.set(resolve(VROOT, rel), contents);
  }
  const realHost = ts.createCompilerHost(compilerOptions, true);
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
      const v = virtual.get(resolve(fileName));
      return v !== undefined ? v : realHost.readFile(fileName);
    },
    directoryExists(dirName) {
      const d = resolve(dirName);
      for (const f of virtual.keys()) if (f === d || f.startsWith(d + '/')) return true;
      return realHost.directoryExists ? realHost.directoryExists(dirName) : false;
    },
  };
  const rootNames = Object.keys(files).map((rel) => resolve(VROOT, rel));
  const program = ts.createProgram(rootNames, compilerOptions, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !!d.file && d.file.fileName.startsWith(VROOT) && !d.file.fileName.includes('node_modules'))
    .map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file && d.start !== undefined) {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        return `${d.file.fileName.slice(VROOT.length + 1)}:${line + 1}:${character + 1} - ${msg}`;
      }
      return msg;
    });
}

function tempUdoDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-urpc-'));
  const udo = join(dir, 'udo');
  mkdirSync(udo, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(udo, name), contents, 'utf8');
  }
  return udo;
}

describe('URPC generator', () => {
  it('resource client wires defineResource from the TS module exports', async () => {
    const doc = parseUdoFile(join(projectRoot, 'examples/Product.udo.json')).document as UdoDocument;
    const out = await renderUrpcResource(doc);
    expect(out).toContain("import { defineResource } from '@/lib/urpc/client';");
    expect(out).toContain("from './Product';");
    expect(out).toContain('export const product = defineResource<Shape, Create, Update>({');
    expect(out).toContain('createSchema');
    expect(out).toContain('updateSchema');
  });

  it('runtime exposes defineResource, configureUrpc, and a transport interface', async () => {
    const out = await renderUrpcRuntime();
    expect(out).toContain('export function defineResource<Shape, Create, Update>');
    expect(out).toContain('export function configureUrpc');
    expect(out).toContain('export interface UrpcTransport');
    expect(out).toContain('createSchema ? createSchema.parse(input) : input');
    expect(out).toContain('listPage:');
    expect(out).toContain('listAll:');
  });

  it('collects every page and rejects an unwrapped response', async () => {
    const source = await renderUrpcRuntime();
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const exports: Record<string, any> = {};
    new Function('exports', js)(exports);
    const calls: number[] = [];
    exports.configureUrpc({
      get: async () => [],
      getPage: async (_url: string, params: { page: number }) => {
        calls.push(params.page);
        return { data: [params.page], meta: { current_page: params.page, last_page: 3, total: 3, per_page: 1 } };
      },
    });
    const resource = exports.defineResource({ endpoint: '/api/items', queryKey: ['items'] });
    expect(await resource.listAll()).toEqual([1, 2, 3]);
    expect(calls).toEqual([1, 2, 3]);
    exports.configureUrpc({ get: async () => [1] });
    await expect(resource.listAll()).rejects.toThrow('pagination metadata');
  });

  it('buildUrpcManifest assembles the single urpc object from *.urpc.ts', () => {
    const udoDir = tempUdoDir({
      'Product.urpc.ts': '',
      'Review.urpc.ts': '',
      // Non-URPC files must be ignored.
      'Product.ts': '',
      'Review.ts': '',
      'index.ts': '',
    });
    const manifest = buildUrpcManifest(udoDir);
    expect(manifest).toContain("import { product } from './Product.urpc';");
    expect(manifest).toContain("import { review } from './Review.urpc';");
    expect(manifest).toContain('export const urpc = {');
    expect(manifest).toContain('  product,');
    expect(manifest).toContain('  review,');
    expect(manifest).not.toContain("from './Product.ts'");
  });

  it('buildUrpcManifest leaves out a client whose module is missing or type-only', () => {
    const udoDir = tempUdoDir({
      'Product.urpc.ts': '',
      'Review.urpc.ts': '',
      'Tag.urpc.ts': '',
      'Product.ts': '',
      'Tag.ts': '// AUTO-GENERATED from the Tag type-only description by udo-gen.\n',
    });
    const manifest = buildUrpcManifest(udoDir);
    expect(manifest).toContain("import { product } from './Product.urpc';");
    expect(manifest).not.toContain('Review');
    expect(manifest).not.toContain('Tag');
  });

  it('buildManifest (type modules) excludes urpc.ts and *.urpc.ts', () => {
    const udoDir = tempUdoDir({
      'Product.ts': '',
      'Product.urpc.ts': '',
      'urpc.ts': '',
      'index.ts': '',
    });
    const manifest = buildManifest(udoDir);
    expect(manifest).toContain("export * as Product from './Product';");
    expect(manifest).not.toContain('Product.urpc');
    expect(manifest).not.toContain("export * as urpc");
  });

  it('the generated URPC bundle typechecks together (types flow from the UDO)', async () => {
    const doc = parseUdoFile(join(projectRoot, 'examples/Product.udo.json')).document as UdoDocument;
    const companions = Object.fromEntries(
      Object.entries(await moduleCompanions(doc)).map(([name, contents]) => [`udo/${name}`, contents]),
    );
    const diagnostics = typecheck({
      ...companions,
      'udo/Product.ts': await renderTsModule(doc),
      'udo/Product.urpc.ts': await renderUrpcResource(doc),
      'lib/urpc/client.ts': await renderUrpcRuntime(),
      'udo/urpc.ts':
        "import { product } from './Product.urpc';\n\nexport const urpc = { product } as const;\n",
      // A consumer proving the inferred types are real (not `any`).
      'consumer.ts':
        "import { urpc } from './udo/urpc';\n" +
        "export async function demo() {\n" +
        "  const rows = await urpc.product.list();\n" +
        "  const first: string = rows[0]!.title;\n" +
        "  const made = await urpc.product.create({ title: 'x', slug: 'x', price: '1.00', status: 'draft', category_id: 1 });\n" +
        "  const madeId: number = made.id;\n" +
        "  return { first, madeId };\n" +
        "}\n",
    });
    expect(diagnostics).toEqual([]);
  });

  describe('unpaginated and searchable resources (specs 03 and the search note)', () => {
    const load = (name: string) =>
      parseUdoFile(join(projectRoot, 'tests/fixtures/wire/reads', `${name}.udo.json`)).document as UdoDocument;
    const readonly = (doc: UdoDocument, routeKey = false): UdoDocument => ({
      ...doc,
      writes: 'readonly',
      ...(routeKey
        ? { routeKey: 'name', fields: { ...doc.fields, name: { ...doc.fields.name!, unique: true } } }
        : {}),
    });

    async function bundle(doc: UdoDocument, consumer: string): Promise<string[]> {
      const companions = Object.fromEntries(
        Object.entries(await moduleCompanions(doc)).map(([name, contents]) => [`udo/${name}`, contents]),
      );
      return typecheck({
        ...companions,
        [`udo/${doc.resource}.ts`]: await renderTsModule(doc),
        [`udo/${doc.resource}.urpc.ts`]: await renderUrpcResource(doc),
        'lib/urpc/client.ts': await renderUrpcRuntime(),
        'consumer.ts': consumer,
      });
    }

    it('types an unpaginated client without listPage, and listAll as one list request', async () => {
      for (const doc of [load('Berth'), readonly(load('Berth')), readonly(load('Berth'), true)]) {
        const out = await renderUrpcResource(doc);
        expect(out).toContain('  listAll: client.list,');
        expect(out).not.toMatch(/listPage[(:]/);
        const diagnostics = await bundle(
          doc,
          "import { berth } from './udo/Berth.urpc';\n" +
            "import { paginated, collectionSchema } from './udo/Berth';\n" +
            'export async function demo() {\n' +
            "  const all = await berth.listAll({ q: 'quay' });\n" +
            '  const name: string = all[0]!.name;\n' +
            '  const flag: false = paginated;\n' +
            '  collectionSchema.parse({ data: all });\n' +
            '  // @ts-expect-error an unpaginated client has no listPage\n' +
            '  await berth.listPage();\n' +
            "  // @ts-expect-error q is a string\n" +
            '  await berth.list({ q: 1 });\n' +
            '  return { name, flag };\n' +
            '}\n',
        );
        expect(diagnostics).toEqual([]);
      }
    });

    it('types a searchable paginated client with q on every list call', async () => {
      const doc = load('Supplier');
      const diagnostics = await bundle(
        doc,
        "import { supplier } from './udo/Supplier.urpc';\n" +
          "import { paginated, searchColumns } from './udo/Supplier';\n" +
          'export async function demo() {\n' +
          "  const page = await supplier.listPage({ q: 'harbour', page: 2 });\n" +
          '  const total: number = page.meta.total;\n' +
          "  const all = await supplier.listAll({ q: 'harbour' });\n" +
          "  const cols: readonly ('name' | 'email')[] = searchColumns;\n" +
          '  const flag: true = paginated;\n' +
          '  return { total, all, cols, flag };\n' +
          '}\n',
      );
      expect(diagnostics).toEqual([]);
    });

    it('makes one get for listAll of an unpaginated resource, and passes q through', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'udo-urpc-'));
      mkdirSync(join(dir, 'lib/urpc'), { recursive: true });
      mkdirSync(join(dir, 'udo'), { recursive: true });
      const doc = load('Berth');
      // A runtime bundle without the alias: rewrite '@/lib/urpc/client' to a relative path.
      writeFileSync(join(dir, 'lib/urpc/client.ts'), await renderUrpcRuntime());
      writeFileSync(join(dir, 'udo/Berth.ts'), await renderTsModule(doc));
      for (const [name, contents] of Object.entries(await moduleCompanions(doc))) writeFileSync(join(dir, 'udo', name), contents);
      writeFileSync(
        join(dir, 'udo/Berth.urpc.ts'),
        (await renderUrpcResource(doc)).replace("'@/lib/urpc/client'", "'../lib/urpc/client'"),
      );
      const runtime = (await import(join(dir, 'lib/urpc/client.ts'))) as { configureUrpc: (t: unknown) => void };
      const calls: unknown[] = [];
      runtime.configureUrpc({
        get: async (url: string, params?: unknown) => {
          calls.push([url, params]);
          return [{ id: 1, name: 'North Quay', length_m: 120 }];
        },
        post: async () => ({}),
        patch: async () => ({}),
        del: async () => undefined,
      });
      const { berth } = (await import(join(dir, 'udo/Berth.urpc.ts'))) as {
        berth: { listAll(p?: unknown): Promise<unknown[]> };
      };
      expect(await berth.listAll({ q: 'quay' })).toHaveLength(1);
      expect(calls).toEqual([['/api/berths', { q: 'quay' }]]);
    });
  });
});
