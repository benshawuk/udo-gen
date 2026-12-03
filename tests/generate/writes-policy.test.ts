import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { Eta } from 'eta';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderControllerBase } from '../../src/generate/controller-base.js';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { moduleCompanions } from '../support/typecheck.js';
import { renderUrpcRuntime, renderUrpcResource } from '../../src/generate/urpc.js';
import { writesPolicy, offersWrites } from '../../src/utils/doc.js';
import type { UdoDocument } from '../../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '..', '..');
const VROOT = resolve(projectRoot, '__vwrites__');

function phpAvailable(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
const conditional = phpAvailable() ? it : it.skip;

function assertValidPhp(label: string, contents: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'udo-writes-php-'));
  const path = join(dir, `${label}.php`);
  writeFileSync(path, contents, 'utf8');
  try {
    execFileSync('php', ['-l', path], { stdio: 'pipe' });
  } catch (e) {
    const err = e as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(
      `PHP syntax error in ${label}:\n${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? ''}\n--- contents ---\n${contents}`,
    );
  }
}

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
    .filter(
      (d) =>
        !!d.file && d.file.fileName.startsWith(VROOT) && !d.file.fileName.includes('node_modules'),
    )
    .map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file && d.start !== undefined) {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        return `${d.file.fileName.slice(VROOT.length + 1)}:${line + 1}:${character + 1} - ${msg}`;
      }
      return msg;
    });
}

function ledger(overrides: Partial<UdoDocument> = {}): UdoDocument {
  return {
    udoVersion: 1,
    resource: 'Ledger',
    table: 'ledgers',
    fields: {
      reference: { type: 'string', required: true, max: 32 },
      state: { type: 'string', required: true, values: ['open', 'closed'], default: 'open' },
    },
    ...overrides,
  };
}

describe('write-policy templates fail towards full CRUD', () => {
  // The templates are read at run time while the generator is compiled ahead of
  // it, so a stale build can hand a template a context with no policy flag at
  // all. Absent must mean "full CRUD", never "quietly drop the writes".
  const eta = new Eta({
    views: resolve(projectRoot, 'templates'),
    autoEscape: false,
    autoTrim: false,
  });

  it('controller base emits the writes when emitWrites is missing', async () => {
    const php = await eta.renderAsync('controller-base', {
      resource: 'Widget',
      modelVar: 'widget',
      eagerLoad: [],
      defaultSortColumn: null,
      defaultSortDirection: 'asc',
      pageSize: 25,
      ownedBy: null,
    });
    expect(php).toContain('public function store(');
    expect(php).toContain('public function destroy(');
  });

  it('ts module emits the schemas when emitWriteSchemas is missing', async () => {
    const module = await eta.renderAsync('ts-module', {
      resource: 'Widget',
      table: 'widgets',
      endpoint: '/api/widgets',
      queryKey: 'widgets',
      labelKey: 'widgets',
      fields: [{ name: 'name', zod: 'z.string()', shapeType: 'string', isRequired: true }],
      shapeFields: [{ name: 'name', shapeType: 'string' }],
      appends: [],
      fieldsMetadata: [{ name: 'name', meta: "{ type: 'string' }" }],
      timestamps: true,
    });
    expect(module).toContain('export const createSchema');
  });
});

describe('writes policy defaults', () => {
  it('defaults to open, so an existing UDO is untouched', () => {
    expect(writesPolicy(ledger())).toBe('open');
    expect(offersWrites(ledger())).toBe(true);
  });

  it('treats readonly and custom as offering no generated writes', () => {
    expect(offersWrites(ledger({ writes: 'readonly' }))).toBe(false);
    expect(offersWrites(ledger({ writes: 'custom' }))).toBe(false);
  });
});

describe('controller base under a closed write policy', () => {
  it('still generates index and show', async () => {
    const php = await renderControllerBase(ledger({ writes: 'readonly' }));
    expect(php).toContain('public function index()');
    expect(php).toContain('public function show(');
  });

  it('generates no store, update or destroy', async () => {
    for (const writes of ['readonly', 'custom'] as const) {
      const php = await renderControllerBase(ledger({ writes }));
      expect(php).not.toContain('public function store(');
      expect(php).not.toContain('public function update(');
      expect(php).not.toContain('public function destroy(');
      // ...and drops the imports only the write methods used.
      expect(php).not.toContain('use App\\Http\\Requests\\LedgerRequest;');
      expect(php).not.toContain('use Illuminate\\Http\\JsonResponse;');
      expect(php).toContain(`writes: "${writes}"`);
    }
  });

  it('generates the full set when writes are open', async () => {
    const php = await renderControllerBase(ledger());
    expect(php).toContain('public function store(');
    expect(php).toContain('public function update(');
    expect(php).toContain('public function destroy(');
    expect(php).toContain('use App\\Http\\Requests\\LedgerRequest;');
  });

  conditional('emits valid PHP for every policy', async () => {
    for (const writes of ['open', 'readonly', 'custom'] as const) {
      assertValidPhp(`Ledger_${writes}`, await renderControllerBase(ledger({ writes })));
    }
  });
});

describe('form request under a closed write policy', () => {
  it('is still generated, so extension endpoints can reuse it', async () => {
    const php = await renderFormRequest(ledger({ writes: 'readonly' }));
    expect(php).toContain('class LedgerRequest extends FormRequest');
    expect(php).toContain("'reference' =>");
  });
});

describe('frontend under a closed write policy', () => {
  it('readonly drops the create/update schemas and types', async () => {
    const module = await renderTsModule(ledger({ writes: 'readonly' }));
    expect(module).not.toContain('createSchema');
    expect(module).not.toContain('export type Create');
    // Zod stays for the read schemas.
    expect(module).toContain("import { z } from 'zod';");
    expect(module).toContain('export const readSchema');
    // The read half is untouched.
    expect(module).toContain('export type Shape');
    expect(module).toContain('export const fields');
    expect(module).toContain("export const endpoint = '/api/ledgers' as const;");
  });

  it('custom keeps the schemas, because its own endpoints still take payloads', async () => {
    const module = await renderTsModule(ledger({ writes: 'custom' }));
    expect(module).toContain('export const createSchema');
    expect(module).toContain('export type Update');
  });

  it('the urpc client offers no create/update/remove for either closed policy', async () => {
    for (const writes of ['readonly', 'custom'] as const) {
      const client = await renderUrpcResource(ledger({ writes }));
      expect(client).toContain("'endpoint' | 'queryKey' | 'list' | 'listPage' | 'listAll' | 'get'");
      expect(client).toContain('defineResource<Shape, never, never>');
      expect(client).not.toContain('createSchema');
      expect(client).toContain(`writes: "${writes}"`);
    }
  });

  it('the readonly bundle typechecks, and calling create is a type error', async () => {
    const doc = ledger({ writes: 'readonly' });
    const companions = Object.fromEntries(
      Object.entries(await moduleCompanions(doc)).map(([name, contents]) => [`udo/${name}`, contents]),
    );
    const files = {
      ...companions,
      'udo/Ledger.ts': await renderTsModule(doc),
      'udo/Ledger.urpc.ts': await renderUrpcResource(doc),
      'lib/urpc/client.ts': await renderUrpcRuntime(),
      'consumer.ts':
        "import { ledger } from './udo/Ledger.urpc';\n" +
        'export async function demo() {\n' +
        '  const rows = await ledger.list();\n' +
        '  const ref: string = rows[0]!.reference;\n' +
        '  return ref;\n' +
        '}\n',
    };
    expect(typecheck(files)).toEqual([]);

    const withWrite = {
      ...files,
      'consumer.ts':
        "import { ledger } from './udo/Ledger.urpc';\n" +
        '// @ts-expect-error - the server offers no create for a readonly resource\n' +
        "export const bad = ledger.create({ reference: 'x' });\n",
    };
    expect(typecheck(withWrite)).toEqual([]);
  });
});
