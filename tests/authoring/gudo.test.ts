import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../../src/parse.js';
import type { ParseResult } from '../../src/parse.js';

/**
 * GUDO (.gudo.go) authoring. Mirrors tests/pudo.test.ts: the examples must
 * evaluate to the same document as their JSON and PUDO twins, and a lock-step
 * walk of the schema proves every property and every enum value is reachable
 * from Go. Everything that runs Go skips when `go` is not on PATH.
 */

const root = join(import.meta.dirname, '..', '..');
const examplesDir = join(root, 'examples');
const fixturesDir = join(root, 'tests', 'fixtures', 'gudo');
const runtimeDir = join(root, 'go');

const HAS_GO = spawnSync('go', ['version'], { stdio: 'pipe' }).status === 0;
const HAS_PHP = spawnSync('php', ['-v'], { stdio: 'pipe' }).status === 0;
const withGo = HAS_GO ? it : it.skip;
const withGoAndPhp = HAS_GO && HAS_PHP ? it : it.skip;

// Cold evaluation compiles the runtime; leave room for a slow CI machine.
const SLOW = 120_000;

const schema = JSON.parse(readFileSync(join(root, 'schema', 'udo-v1.schema.json'), 'utf8'));

function tmpGudo(name: string, contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-gudo-'));
  const path = join(dir, `${name}.gudo.go`);
  writeFileSync(path, contents, 'utf8');
  return path;
}

/** A GUDO file declaring `name` with `body` inside the definition function. */
function gudoSource(name: string, body: string): string {
  return `//go:build udo

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func ${name}(r *gudo.Resource) {
${body}
}
`;
}

function ok(result: ParseResult): Record<string, any> {
  expect(result.ok, result.ok ? '' : `${result.stage}: ${result.errors.join('\n')}`).toBe(true);
  if (!result.ok) throw new Error('unreachable');
  return JSON.parse(JSON.stringify(result.document));
}

/** Drop $schema and spell out the defaults, so explicit and omitted defaults compare equal. */
function normalise(doc: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _schema, ...rest } = doc;
  return {
    timestamps: true,
    softDeletes: false,
    controller: 'auto',
    transformer: 'auto',
    factory: 'auto',
    writes: 'open',
    ...rest,
  };
}

describe('GUDO runtime source', () => {
  withGo('is gofmt-clean and passes go vet', () => {
    const fmt = spawnSync('gofmt', ['-l', '.'], { cwd: runtimeDir, encoding: 'utf8' });
    expect(fmt.stdout.trim()).toBe('');
    const vet = spawnSync('go', ['vet', './...'], {
      cwd: runtimeDir,
      encoding: 'utf8',
      env: { ...process.env, GOTOOLCHAIN: 'auto', GOWORK: 'off', GOFLAGS: '-mod=mod' },
    });
    expect(vet.status, vet.stderr).toBe(0);
  }, SLOW);

  it('is a stdlib-only module at the documented path and go version', () => {
    const mod = readFileSync(join(runtimeDir, 'go.mod'), 'utf8');
    expect(mod).toMatch(/^module github\.com\/benshawuk\/udo-gen\/go\/gudo$/m);
    expect(mod).toMatch(/^go 1\.22$/m);
    expect(mod).not.toMatch(/require/);
  });
});

describe('parseUdoFile with .gudo.go', () => {
  withGo('Product.gudo.go yields the same document as Product.udo.json', () => {
    const json = ok(parseUdoFile(join(examplesDir, 'Product.udo.json')));
    const gudo = ok(parseUdoFile(join(examplesDir, 'Product.gudo.go')));
    expect(normalise(gudo)).toEqual(normalise(json));
    // Field declaration order drives form layout, so it must survive too.
    expect(Object.keys(gudo.fields)).toEqual(Object.keys(json.fields));
  }, SLOW);

  withGoAndPhp('Product.gudo.go yields exactly the document Product.pudo.php does', () => {
    const pudo = ok(parseUdoFile(join(examplesDir, 'Product.pudo.php')));
    const gudo = ok(parseUdoFile(join(examplesDir, 'Product.gudo.go')));
    expect(JSON.stringify(gudo)).toBe(JSON.stringify(pudo));
  }, SLOW);

  withGo('Article.gudo.go (the tour) yields the same document as Article.udo.json', () => {
    const json = ok(parseUdoFile(join(examplesDir, 'Article.udo.json')));
    const gudo = ok(parseUdoFile(join(examplesDir, 'Article.gudo.go')));
    expect(normalise(gudo)).toEqual(normalise(json));
    expect(Object.keys(gudo.fields)).toEqual(Object.keys(json.fields));
  }, SLOW);

  withGoAndPhp('Article.gudo.go yields exactly the document Article.pudo.php does', () => {
    const pudo = ok(parseUdoFile(join(examplesDir, 'Article.pudo.php')));
    const gudo = ok(parseUdoFile(join(examplesDir, 'Article.gudo.go')));
    expect(JSON.stringify(gudo)).toBe(JSON.stringify(pudo));
  }, SLOW);

  it('rejects a file without the udo build constraint, before running Go', () => {
    const result = parseUdoFile(tmpGudo('Widget', 'package udo\n\nfunc Widget() {}\n'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('go');
      expect(result.errors.join(' ')).toMatch(/must start with the build constraint `\/\/go:build udo`/);
    }
  });

  withGo('takes the resource name from the file name and omits every default', () => {
    const doc = ok(parseUdoFile(tmpGudo('Widget', gudoSource('Widget', '\tr.Fields().String("name").Required()'))));
    expect(doc).toEqual({
      udoVersion: 1,
      resource: 'Widget',
      fields: { name: { type: 'string', required: true } },
    });
  }, SLOW);

  withGo('reports a duplicate field at its line in the user file', () => {
    const path = tmpGudo(
      'Widget',
      gudoSource('Widget', '\tt := r.Fields()\n\tt.String("name")\n\tt.Text("name")'),
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('go');
    expect(result.errors.join('\n')).toContain(`${path}:10: Field 'name' is declared twice.`);
  }, SLOW);

  withGo('maps compile errors back to the user file and line', () => {
    const path = tmpGudo('Widget', gudoSource('Widget', '\tr.Fields().Strng("name")'));
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('go');
    expect(result.errors.join('\n')).toMatch(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:8:\\d+: .*Strng`));
  }, SLOW);

  withGo('explains the convention when the definition function is missing or misdeclared', () => {
    const path = tmpGudo(
      'Widget',
      '//go:build udo\n\npackage udo\n\nfunc Gadget() {}\n',
    );
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('go');
    expect(result.errors.join('\n')).toMatch(/must declare an exported function `func Widget\(r \*gudo\.Resource\)`/);
  }, SLOW);

  withGo('reports a resource with no fields', () => {
    const result = parseUdoFile(tmpGudo('Widget', gudoSource('Widget', '\tr.Table("widgets")')));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join('\n')).toMatch(/Widget declares no fields/);
  }, SLOW);

  withGo('schema violations authored in Go surface as stage schema', () => {
    const result = parseUdoFile(
      tmpGudo('Widget', gudoSource('Widget', '\tr.Name("lowercase_thing")\n\tr.Fields().String("name")')),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('schema');
  }, SLOW);

  it('reports a missing go toolchain as stage go, without throwing', () => {
    const path = tmpGudo('Widget', gudoSource('Widget', `\tr.Fields().String("n${Date.now()}")`));
    const saved = { PATH: process.env.PATH, NO_CACHE: process.env.UDO_GUDO_NO_CACHE };
    process.env.PATH = '';
    process.env.UDO_GUDO_NO_CACHE = '1';
    try {
      const result = parseUdoFile(path);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe('go');
      expect(result.filePath).toBe(path);
      expect(result.errors.join(' ')).toMatch(/'go' binary not found on PATH/);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.NO_CACHE === undefined) delete process.env.UDO_GUDO_NO_CACHE;
      else process.env.UDO_GUDO_NO_CACHE = saved.NO_CACHE;
    }
  });

  it('rejects a file name that is not a PascalCase resource', () => {
    const result = parseUdoFile(tmpGudo('widget', gudoSource('widget', '')));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('go');
      expect(result.errors.join(' ')).toMatch(/PascalCase/);
    }
  });
});

/**
 * Parity lock: GUDO must be able to express EVERY property and enum value in
 * the UDO v1 schema. Expectations are derived from the schema file, so a new
 * schema property or enum value the runtime cannot emit fails here.
 */
describe('GUDO ↔ schema parity', () => {
  const expected = JSON.parse(readFileSync(join(fixturesDir, 'Everything.expected.json'), 'utf8'));

  withGo('the maximal fixture prints exactly the expected document', () => {
    const doc = ok(parseUdoFile(join(fixturesDir, 'Everything.gudo.go')));
    // String comparison: key order is part of the contract.
    expect(JSON.stringify(doc)).toBe(JSON.stringify(expected));
  }, SLOW);

  withGoAndPhp('the expected document is what the PUDO twin prints too', () => {
    const doc = ok(parseUdoFile(join(fixturesDir, 'Everything.pudo.php')));
    expect(JSON.stringify(doc)).toBe(JSON.stringify(expected));
  });

  withGo('every schema property is reachable', () => {
    const everything = ok(parseUdoFile(join(fixturesDir, 'Everything.gudo.go')));
    const variants = ok(parseUdoFile(join(fixturesDir, 'Variants.gudo.go')));
    const docs = [everything, variants];

    const covers = (objects: unknown[], props: string[], where: string) => {
      const seen = new Set(objects.flatMap((o) => (o && typeof o === 'object' ? Object.keys(o) : [])));
      for (const prop of props) expect(seen.has(prop), `${where}.${prop} not expressible from GUDO`).toBe(true);
    };

    // typeOnly cannot sit beside backend facts; the type-only User twin
    // (tests/authoring/model-types.test.ts) covers it.
    covers(docs, Object.keys(schema.properties).filter((p) => p !== '$schema' && p !== 'typeOnly'), 'document');
    const fields = docs.flatMap((d) => Object.values(d.fields));
    covers(fields, Object.keys(schema.$defs.field.properties), 'field');
    const field = schema.$defs.field.properties;
    covers(fields.map((f: any) => f.validation), Object.keys(field.validation.properties), 'field.validation');
    covers(
      fields.map((f: any) => f.validation?.skip),
      Object.keys(field.validation.properties.skip.properties),
      'field.validation.skip',
    );
    covers(fields.map((f: any) => f.ui), Object.keys(field.ui.properties), 'field.ui');
    covers(
      docs.flatMap((d) => Object.values(d.relationships ?? {})),
      Object.keys(schema.$defs.relationship.properties),
      'relationship',
    );
    const ctrl = schema.properties.controller.oneOf.find((o: any) => o.type === 'object');
    // paginate: false cannot sit beside a pageSize; tests/authoring/reads-knobs.test.ts
    // covers Unpaginated() in every format.
    covers(docs.map((d) => d.controller), Object.keys(ctrl.properties).filter((p) => p !== 'paginate'), 'controller');
    const tenant = schema.properties.tenant.oneOf.find((o: any) => o.type === 'object');
    covers(docs.map((d) => d.tenant), Object.keys(tenant.properties), 'tenant');
    covers(docs.map((d) => d.nav), Object.keys(schema.properties.nav.properties), 'nav');
    covers(
      docs.flatMap((d) => d.indexes ?? []),
      Object.keys(schema.properties.indexes.items.properties),
      'indexes[]',
    );
    covers(
      docs.flatMap((d) => Object.values(d.appends ?? {})),
      Object.keys(schema.properties.appends.patternProperties['^[a-z][a-z0-9_]*$'].properties),
      'appends',
    );
    covers(docs.map((d) => d.views?.form), Object.keys(schema.$defs.formView.properties), 'views.form');
    covers(docs.map((d) => d.views?.table), Object.keys(schema.$defs.tableView.properties), 'views.table');
    covers(docs.map((d) => d.views?.card), Object.keys(schema.$defs.cardView.properties), 'views.card');
    const column = schema.$defs.tableView.properties.columns.items.oneOf.find((o: any) => o.type === 'object');
    const columns = docs.flatMap((d) => d.views?.table?.columns ?? []);
    covers(columns, Object.keys(column.properties), 'views.table.columns[]');
    expect(columns.some((c) => typeof c === 'string'), 'string column shorthand').toBe(true);
  }, SLOW);

  withGo('every Blueprint type method matches a schema primitive', () => {
    const primitives: string[] = schema.$defs.primitiveType.enum;
    const special: Record<string, string> = { json: 'JSON', uuid: 'UUID', foreignId: 'ForeignID' };
    const method = (p: string) => special[p] ?? p[0]!.toUpperCase() + p.slice(1);
    const body = ['\tr.NoTenant()', '\tt := r.Fields()', ...primitives.map((p, i) => `\tt.${method(p)}("f${i}")`)];
    const doc = ok(parseUdoFile(tmpGudo('Primitives', gudoSource('Primitives', body.join('\n')))));
    expect(Object.values(doc.fields).map((f: any) => f.type)).toEqual(primitives);
    expect(doc.tenant).toBe(false);
  }, SLOW);

  withGo('every enum value in the schema is reachable', () => {
    const docs = [
      ok(parseUdoFile(join(fixturesDir, 'Everything.gudo.go'))),
      ok(parseUdoFile(join(fixturesDir, 'Variants.gudo.go'))),
      ok(parseUdoFile(join(examplesDir, 'Product.gudo.go'))),
      // Every setting left alone, so every default is reached by omission.
      ok(parseUdoFile(tmpGudo('Plain', gudoSource('Plain', '\tr.Fields().String("name")')))),
    ];

    /**
     * A value is reachable when some document emits it, or when it is the
     * schema default and some document omits the property (GUDO, like PUDO,
     * writes a default by leaving it out).
     */
    const reachable = (values: unknown[], emitted: unknown[], defaultValue: unknown, omitted: boolean, where: string) => {
      for (const value of values) {
        const seen = emitted.some((e) => e === value) || (value === defaultValue && omitted);
        expect(seen, `${where} = ${JSON.stringify(value)} not reachable from GUDO`).toBe(true);
      }
    };
    const top = (prop: string) => ({
      emitted: docs.map((d) => d[prop]).filter((v) => v !== undefined && typeof v !== 'object'),
      omitted: docs.some((d) => !(prop in d)),
    });
    const consts = (def: any): unknown[] =>
      def.enum ?? (def.oneOf ?? []).filter((o: any) => 'const' in o).map((o: any) => o.const);

    for (const prop of ['transformer', 'request', 'writes', 'factory', 'controller']) {
      const def = schema.properties[prop];
      const { emitted, omitted } = top(prop);
      reachable(consts(def), emitted, def.default, omitted, prop);
    }
    expect(docs.some((d) => typeof d.controller === 'object'), 'controller object form').toBe(true);
    expect(docs.some((d) => typeof d.tenant === 'string'), 'tenant string form').toBe(true);
    expect(docs.some((d) => d.tenant && typeof d.tenant === 'object'), 'tenant object form').toBe(true);
    // tenant: false is covered by the primitives test above.

    const fields = docs.flatMap((d) => Object.values(d.fields)) as any[];
    reachable(schema.$defs.field.properties.onDelete.enum, fields.map((f) => f.onDelete), undefined, false, 'onDelete');

    const rels = docs.flatMap((d) => Object.values(d.relationships ?? {})) as any[];
    reachable(schema.$defs.relationship.properties.type.enum, rels.map((r) => r.type), undefined, false, 'relationship.type');

    const forms = docs.map((d) => d.views?.form).filter(Boolean);
    reachable(schema.$defs.formView.properties.layout.enum, forms.map((f) => f.layout), undefined, false, 'views.form.layout');

    const column = schema.$defs.tableView.properties.columns.items.oneOf.find((o: any) => o.type === 'object');
    const columns = docs.flatMap((d) => d.views?.table?.columns ?? []).filter((c) => typeof c === 'object');
    reachable(column.properties.align.enum, columns.map((c: any) => c.align), undefined, false, 'views.table.columns[].align');
  }, SLOW);
});
