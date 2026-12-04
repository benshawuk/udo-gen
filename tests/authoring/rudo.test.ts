import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../../src/parse.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * RUDO (.rudo.rs) authoring. Every test that evaluates a file needs cargo
 * (UDO_CARGO or `cargo` on PATH) and skips cleanly without it, as the PUDO
 * tests do without php. The first evaluation on a machine builds the runtime
 * crate into the cache, so the timeout is generous.
 */

const root = join(import.meta.dirname, '..', '..');
const examplesDir = join(root, 'examples');
const fixturesDir = join(root, 'tests', 'fixtures', 'rudo');

function available(command: string, args: string[]): boolean {
  return spawnSync(command, args, { stdio: 'pipe' }).status === 0;
}

const HAS_CARGO = available(process.env.UDO_CARGO || 'cargo', ['--version']);
const HAS_PHP = available('php', ['-v']);
const withCargo = HAS_CARGO ? it : it.skip;
const withCargoAndPhp = HAS_CARGO && HAS_PHP ? it : it.skip;
const TIMEOUT = 300_000;

const schema = JSON.parse(readFileSync(join(root, 'schema', 'udo-v1.schema.json'), 'utf8'));

function tmpRudo(contents: string, name = 'Widget'): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-rudo-'));
  const path = join(dir, `${name}.rudo.rs`);
  writeFileSync(path, contents, 'utf8');
  return path;
}

/** Drop $schema and spell out defaults, so explicit and omitted defaults compare equal. */
function normalise(doc: UdoDocument): Record<string, unknown> {
  const { $schema: _schema, ...rest } = JSON.parse(JSON.stringify(doc)) as UdoDocument;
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

function parsed(path: string): UdoDocument {
  const result = parseUdoFile(path);
  if (!result.ok) throw new Error(`${result.stage}: ${result.errors.join('\n')}`);
  return result.document;
}

/** `belongsToMany` -> `belongs_to_many`. */
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
/** `set null` / `single-column` / `dateTime` -> `SetNull` / `SingleColumn` / `DateTime`. */
const pascal = (s: string) =>
  s
    .split(/[\s-]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');

describe('RUDO examples match their JSON and PUDO twins', () => {
  for (const name of ['Product', 'Article']) {
    withCargo(`${name}.rudo.rs deep-equals ${name}.udo.json`, { timeout: TIMEOUT }, () => {
      const fromRust = parsed(join(examplesDir, `${name}.rudo.rs`));
      const fromJson = parsed(join(examplesDir, `${name}.udo.json`));
      expect(normalise(fromRust)).toEqual(normalise(fromJson));
      // Declaration order drives form layout, so it must survive too.
      expect(Object.keys(fromRust.fields)).toEqual(Object.keys(fromJson.fields));
      expect(Object.keys(fromRust.relationships ?? {})).toEqual(Object.keys(fromJson.relationships ?? {}));
    });

    withCargoAndPhp(`${name}.rudo.rs is byte-for-byte the document ${name}.pudo.php yields`, { timeout: TIMEOUT }, () => {
      const fromRust = parsed(join(examplesDir, `${name}.rudo.rs`));
      const fromPhp = parsed(join(examplesDir, `${name}.pudo.php`));
      expect(JSON.stringify(fromRust)).toBe(JSON.stringify(fromPhp));
    });
  }
});

/**
 * Parity lock, the RUDO side of tests/pudo.test.ts: every property and enum
 * value in the v1 schema must be reachable from RUDO. The expectations are
 * read from the schema file, so a new schema property that the runtime cannot
 * emit fails here.
 */
describe('RUDO <-> schema parity', () => {
  withCargo('the maximal fixture yields exactly the maximal PUDO document', { timeout: TIMEOUT }, () => {
    const doc = parsed(join(fixturesDir, 'Everything.rudo.rs'));
    const expected = readFileSync(join(fixturesDir, 'Everything.expected.json'), 'utf8');
    // Same keys in the same order, not just deep-equal.
    expect(JSON.stringify(doc)).toBe(JSON.stringify(JSON.parse(expected)));
  });

  withCargo('the maximal fixture covers every schema property', { timeout: TIMEOUT }, () => {
    const doc = parsed(join(fixturesDir, 'Everything.rudo.rs')) as Record<string, any>;

    // typeOnly cannot sit beside backend facts; the type-only User twin
    // (tests/authoring/model-types.test.ts) covers it.
    for (const prop of Object.keys(schema.properties).filter((p) => p !== '$schema' && p !== 'typeOnly')) {
      expect(doc, `document property '${prop}' missing from RUDO output`).toHaveProperty(prop);
    }
    const seen = (items: object) => new Set(Object.values(items).flatMap((o) => Object.keys(o)));
    const seenField = seen(doc.fields);
    for (const prop of Object.keys(schema.$defs.field.properties)) {
      expect(seenField.has(prop), `field property '${prop}' not expressible from RUDO`).toBe(true);
    }
    const fieldDefs = Object.values(doc.fields) as Record<string, any>[];
    const nested = (key: string) => new Set(fieldDefs.flatMap((f) => Object.keys(f[key] ?? {})));
    for (const prop of Object.keys(schema.$defs.field.properties.validation.properties)) {
      expect(nested('validation').has(prop), `validation.${prop} not expressible from RUDO`).toBe(true);
    }
    for (const prop of Object.keys(schema.$defs.field.properties.ui.properties)) {
      expect(nested('ui').has(prop), `ui.${prop} not expressible from RUDO`).toBe(true);
    }
    const seenRel = seen(doc.relationships);
    for (const prop of Object.keys(schema.$defs.relationship.properties)) {
      expect(seenRel.has(prop), `relationship property '${prop}' not expressible from RUDO`).toBe(true);
    }
    const ctrl = schema.properties.controller.oneOf.find((o: any) => o.type === 'object');
    // paginate: false cannot sit beside the pageSize this fixture sets;
    // tests/authoring/reads-knobs.test.ts covers unpaginated() in every format.
    for (const prop of Object.keys(ctrl.properties).filter((p) => p !== 'paginate')) {
      expect(doc.controller, `controller knob '${prop}' not expressible from RUDO`).toHaveProperty(prop);
    }
    for (const [view, def] of [
      ['form', schema.$defs.formView],
      ['table', schema.$defs.tableView],
      ['card', schema.$defs.cardView],
    ] as const) {
      for (const prop of Object.keys(def.properties)) {
        expect(doc.views[view], `views.${view}.${prop} not expressible from RUDO`).toHaveProperty(prop);
      }
    }
    const columnDef = schema.$defs.tableView.properties.columns.items.oneOf.find((o: any) => o.type === 'object');
    const columnObj = doc.views.table.columns.find((c: unknown) => typeof c === 'object');
    for (const prop of Object.keys(columnDef.properties)) {
      expect(columnObj, `table column '${prop}' not expressible from RUDO`).toHaveProperty(prop);
    }
    expect(doc.views.table.columns.some((c: unknown) => typeof c === 'string')).toBe(true);
    for (const prop of Object.keys(schema.properties.nav.properties)) {
      expect(doc.nav, `nav.${prop} not expressible from RUDO`).toHaveProperty(prop);
    }
    const appendDef = schema.properties.appends.patternProperties['^[a-z][a-z0-9_]*$'];
    for (const prop of Object.keys(appendDef.properties)) {
      expect(seen(doc.appends).has(prop), `appends.${prop} not expressible from RUDO`).toBe(true);
    }
    for (const prop of Object.keys(schema.properties.indexes.items.properties)) {
      expect(seen(doc.indexes).has(prop), `indexes.${prop} not expressible from RUDO`).toBe(true);
    }
  });

  /**
   * Every enum value in the schema, written with the RUDO spelling derived
   * from it (snake_case methods, PascalCase enum variants), in one file.
   * A value the runtime lacks is a compile error here.
   */
  withCargo('every schema enum value is reachable, under its derived Rust name', { timeout: TIMEOUT }, () => {
    const primitives: string[] = schema.$defs.primitiveType.enum;
    const onDelete: string[] = schema.$defs.field.properties.onDelete.enum;
    const relTypes: string[] = schema.$defs.relationship.properties.type.enum;
    const aligns: string[] = schema.$defs.tableView.properties.columns.items.oneOf[1].properties.align.enum;
    const layouts: string[] = schema.$defs.formView.properties.layout.enum;
    const writes: string[] = schema.properties.writes.enum;

    const fields = [
      ...primitives.map((p, i) => `t.${snake(p)}("f${i}");`),
      ...onDelete.map((v, i) => `t.foreign_id("fk${i}").on_delete(OnDelete::${pascal(v)});`),
      `t.enumeration("mixed", ["a", "b"]).values(["a", "b"]).values([1, 2]);`,
      `t.integer("nothing").default_null();`,
      `t.string("skips").skip_backend(["max"]).skip_frontend(["min"]);`,
    ].join('\n            ');
    const appends = primitives.map((p, i) => `.append("a${i}", Type::${pascal(p)})`).join('\n        ');
    const relations = relTypes.map((r, i) => `r.${snake(r)}("r${i}", "Thing");`).join('\n            ');
    const columns = aligns.map((a) => `.column(col("f0").align(Align::${pascal(a)}))`).join('');

    // One resource per layout and writes value; enum values that are the
    // default (writes: open) are emitted only when they differ, as in PUDO.
    for (let i = 0; i < Math.max(layouts.length, writes.length); i++) {
      const layout = layouts[i % layouts.length]!;
      const writesValue = writes[i % writes.length]!;
      const doc = parsed(
        tmpRudo(`use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .writes(Writes::${pascal(writesValue)})
        .tenant(Tenant::options().key("team_id").parent_validation(false))
        .controller(Controller::custom())
        ${appends}
        .fields(|t| {
            ${fields}
        })
        .relationships(|r| {
            ${relations}
        })
        .views(|v| {
            v.form().layout(Layout::${pascal(layout)});
            v.table()${columns};
        })
}
`, 'Sweep'),
      ) as Record<string, any>;

      const fieldDefs = Object.values(doc.fields) as Record<string, any>[];
      expect(fieldDefs.slice(0, primitives.length).map((f) => f.type)).toEqual(primitives);
      expect(fieldDefs.filter((f) => f.onDelete).map((f) => f.onDelete)).toEqual(onDelete);
      expect(doc.fields.mixed).toEqual({ type: 'string', values: [1, 2] });
      expect(doc.fields.nothing).toEqual({ type: 'integer', default: null });
      // The maximal fixture mirrors the maximal PUDO, which skips on one side only.
      for (const side of Object.keys(schema.$defs.field.properties.validation.properties.skip.properties)) {
        expect(doc.fields.skips.validation.skip, `validation.skip.${side} not expressible from RUDO`).toHaveProperty(side);
      }
      expect(Object.values(doc.appends).map((a: any) => a.type)).toEqual(primitives);
      expect(Object.values(doc.relationships).map((r: any) => r.type)).toEqual(relTypes);
      expect(doc.views.table.columns.map((c: any) => c.align)).toEqual(aligns);
      expect(doc.views.form).toEqual({ layout });
      expect(doc.tenant).toEqual({ key: 'team_id', parentValidation: false });
      expect(doc.controller).toBe('custom');
      if (writesValue === 'open') expect(doc).not.toHaveProperty('writes');
      else expect(doc.writes).toBe(writesValue);
    }
  });

  withCargo('serialises tenant: false, defaults left out, and numbers as numbers', { timeout: TIMEOUT }, () => {
    const doc = parsed(
      tmpRudo(`use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
        .tenant(false)
        .fields(|t| {
            t.double("ratio").min(0.25).max(1e3).default(0.5);
            t.big_integer("big").max(9_007_199_254_740_991_u64);
            t.string("quote").default("say \\"hi\\"\\n\\u{e9}");
        })
}
`),
    );
    expect(doc).toEqual({
      udoVersion: 1,
      resource: 'Widget',
      tenant: false,
      fields: {
        ratio: { type: 'double', default: 0.5, max: 1000, min: 0.25 },
        big: { type: 'bigInteger', max: 9007199254740991 },
        quote: { type: 'string', default: 'say "hi"\né' },
      },
    });
  });
});

describe('parseUdoFile with .rudo.rs', () => {
  withCargo('takes the resource name from the file name, overridable with .resource()', { timeout: TIMEOUT }, () => {
    const plain = parsed(
      tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    Resource::new().fields(|t| { t.string("name").required(); })
}
`, 'Gadget'),
    );
    expect(plain.resource).toBe('Gadget');
    expect(plain.fields.name).toEqual({ type: 'string', required: true });
  });

  withCargo('ignores warnings and println! output in the RUDO file', { timeout: TIMEOUT }, () => {
    const doc = parsed(
      tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    let unused = 1;
    println!("debugging {}", 42);
    Resource::new().fields(|t| { t.string("name"); })
}
`),
    );
    expect(doc.fields.name).toEqual({ type: 'string' });
  });

  withCargo('reports compile errors at stage rust with the RUDO file and line', { timeout: TIMEOUT }, () => {
    const path = tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    Resource::new().fields(|t| {
        t.strin("name");
    })
}
`);
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('rust');
    expect(result.filePath).toBe(path);
    expect(result.errors[0]).toContain(`${path}:4:`);
    expect(result.errors.join('\n')).toMatch(/no method named `strin`/);
  });

  withCargo('explains a missing or private define()', { timeout: TIMEOUT }, () => {
    for (const body of ['fn define() -> Resource { Resource::new() }', 'pub fn product() -> Resource { Resource::new() }']) {
      const result = parseUdoFile(tmpRudo(`use rudo::prelude::*;\n${body}\n`));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.stage).toBe('rust');
      expect(result.errors.join('\n')).toMatch(/must declare `pub fn define\(\) -> rudo::Resource`/);
    }
  });

  withCargo('reports duplicate fields at the line that declares them', { timeout: TIMEOUT }, () => {
    const path = tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    Resource::new().fields(|t| {
        t.string("name");
        t.text("name");
    })
}
`);
    const result = parseUdoFile(path);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('rust');
    expect(result.errors).toEqual([`${path}:5:11: Field 'name' is declared twice.`]);
  });

  withCargo('rejects single-column composite indexes and resources with no fields', { timeout: TIMEOUT }, () => {
    const oneColumn = parseUdoFile(
      tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    Resource::new().fields(|t| { t.string("a"); t.index(["a"]); })
}
`),
    );
    expect(oneColumn.ok).toBe(false);
    if (!oneColumn.ok) expect(oneColumn.errors.join('\n')).toMatch(/at least 2 columns/);

    const empty = parseUdoFile(tmpRudo(`use rudo::prelude::*;\npub fn define() -> Resource { Resource::new() }\n`));
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.stage).toBe('rust');
      expect(empty.errors).toEqual(['Widget declares no fields.']);
    }
  });

  withCargo('schema violations authored in Rust surface as stage schema', { timeout: TIMEOUT }, () => {
    const result = parseUdoFile(
      tmpRudo(`use rudo::prelude::*;
pub fn define() -> Resource {
    Resource::new().resource("lowercase_thing").fields(|t| { t.string("name"); })
}
`),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('schema');
  });

  withCargo('reports an evaluator that writes no document', { timeout: TIMEOUT }, () => {
    const result = parseUdoFile(
      tmpRudo(`use rudo::prelude::*;\npub fn define() -> Resource { std::process::exit(0) }\n`),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('rust');
    expect(result.errors.join('\n')).toMatch(/without writing a document/);
  });

  withCargo('times out a definition that never returns', { timeout: TIMEOUT }, () => {
    const path = tmpRudo(`use rudo::prelude::*;\npub fn define() -> Resource { loop { std::thread::yield_now(); } }\n`);
    const previous = process.env.UDO_RUDO_TIMEOUT_MS;
    process.env.UDO_RUDO_TIMEOUT_MS = '3000';
    try {
      const result = parseUdoFile(path);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe('rust');
      expect(result.errors.join('\n')).toMatch(/timed out/);
    } finally {
      if (previous === undefined) delete process.env.UDO_RUDO_TIMEOUT_MS;
      else process.env.UDO_RUDO_TIMEOUT_MS = previous;
    }
  });

  it('reports a missing toolchain at stage rust, like PUDO without php', () => {
    const previous = process.env.UDO_CARGO;
    process.env.UDO_CARGO = join(tmpdir(), 'udo-no-such-cargo');
    try {
      const path = tmpRudo('');
      const result = parseUdoFile(path);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.stage).toBe('rust');
      expect(result.filePath).toBe(path);
      expect(result.errors.join(' ')).toMatch(/not found\. RUDO files \(\.rudo\.rs\) need a Rust toolchain/);
    } finally {
      if (previous === undefined) delete process.env.UDO_CARGO;
      else process.env.UDO_CARGO = previous;
    }
  });

  it('reports a missing file at stage read', () => {
    const result = parseUdoFile(join(tmpdir(), 'udo-rudo-missing', 'Nope.rudo.rs'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('read');
  });
});
