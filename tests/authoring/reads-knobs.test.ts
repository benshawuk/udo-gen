import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import type { UdoDocument } from '../../src/types.js';
import { resolveRun } from '../../src/generate/index.js';

/**
 * The read and factory knobs (docs/specs/03, 06 and 07, and controller.search)
 * in every authoring format: `paginate: false` (`unpaginated()`), `search`
 * and `exclusive` groups give the same document from JSON, PUDO, GUDO and
 * RUDO; each runtime refuses `unpaginated()` with a page size; PUDO's
 * `$controller` property is the one-line form of `controller()`; and the
 * validator explains what the schema cannot.
 */

const root = join(import.meta.dirname, '..', '..');
const fixtures = join(root, 'tests/fixtures/reads-knobs');
const available = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'pipe' }).status === 0;
const HAS_PHP = available('php', ['-v']);
const HAS_GO = available('go', ['version']);
const HAS_CARGO = available(process.env.UDO_CARGO || 'cargo', ['--version']);
const withPhp = HAS_PHP ? it : it.skip;
const withGo = HAS_GO ? it : it.skip;
const withCargo = HAS_CARGO ? it : it.skip;
const SLOW = 240_000;

function parsed(path: string): UdoDocument {
  const result = parseUdoFile(path);
  if (!result.ok) throw new Error(`${result.stage}: ${result.errors.join('\n')}`);
  return result.document;
}

function failure(path: string): string {
  const result = parseUdoFile(path);
  if (result.ok) throw new Error(`${path} parsed`);
  return result.errors.join('\n');
}

function tmpFile(name: string, contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-knobs-'));
  const path = join(dir, name);
  writeFileSync(path, contents, 'utf8');
  return path;
}

const base = (extra: Partial<UdoDocument>): unknown => ({
  udoVersion: 1,
  resource: 'Booking',
  fields: {
    title: { type: 'string', required: true },
    count: { type: 'integer', nullable: true },
    starts_at: { type: 'dateTime', nullable: true },
    starts_on: { type: 'date' },
    ends_on: { type: 'date', nullable: true },
  },
  ...extra,
});
const errors = (doc: unknown) => {
  const result = validateDocument('/x/Booking.udo.json', doc);
  return result.ok ? [] : result.errors;
};

describe('read and factory knobs in every authoring format', () => {
  const json = () => JSON.stringify(parsed(join(fixtures, 'Booking.udo.json')));

  withPhp('PUDO gives byte for byte the JSON document', () => {
    expect(JSON.stringify(parsed(join(fixtures, 'Booking.pudo.php')))).toBe(json());
  });

  withGo('GUDO gives byte for byte the JSON document', () => {
    expect(JSON.stringify(parsed(join(fixtures, 'Booking.gudo.go')))).toBe(json());
  }, SLOW);

  withCargo('RUDO gives byte for byte the JSON document', () => {
    expect(JSON.stringify(parsed(join(fixtures, 'Booking.rudo.rs')))).toBe(json());
  }, SLOW);

  withPhp('PUDO refuses unpaginated() with pageSize(), in either order', () => {
    for (const chain of ["unpaginated()->pageSize(10)", "pageSize(10)->unpaginated()"]) {
      const path = tmpFile(
        'Booking.pudo.php',
        `<?php\nuse Pudo\\Blueprint;\nuse Pudo\\Controller;\nuse Pudo\\Resource;\nclass Booking extends Resource {\n` +
          `    public function controller(): Controller { return Controller::auto()->${chain}; }\n` +
          `    public function fields(Blueprint $table): void { $table->string('title'); }\n}\n`,
      );
      expect(failure(path)).toMatch(/takes no pageSize\(\)/);
    }
  });

  withPhp("PUDO's $controller property is the one-line controller(), and the method wins over it", () => {
    const source = (body: string) =>
      tmpFile(
        'Booking.pudo.php',
        `<?php\nuse Pudo\\Blueprint;\nuse Pudo\\Controller;\nuse Pudo\\Resource;\nclass Booking extends Resource {\n` +
          `    protected string $writes = 'custom';\n${body}\n` +
          `    public function fields(Blueprint $table): void { $table->string('title'); }\n}\n`,
      );
    expect(parsed(source("    protected string $controller = 'custom';")).controller).toBe('custom');
    expect(parsed(source("    protected string $controller = 'auto';")).controller).toBeUndefined();
    const both = parsed(
      source(
        "    protected string $controller = 'custom';\n" +
          "    public function controller(): string|Controller { return Controller::auto()->pageSize(5); }",
      ),
    );
    expect(both.controller).toEqual({ mode: 'auto', pageSize: 5 });
    expect(failure(source("    protected string $controller = 'manual';"))).toMatch(/must be 'auto' or 'custom'/);
  });

  withGo('GUDO refuses Unpaginated() with PageSize()', () => {
    const path = tmpFile(
      'Booking.gudo.go',
      '//go:build udo\n\npackage udo\n\nimport "github.com/benshawuk/udo-gen/go/gudo"\n\n' +
        'func Booking(r *gudo.Resource) {\n\tr.Controller(gudo.AutoController().Unpaginated().PageSize(10))\n\tr.Fields().String("title")\n}\n',
    );
    expect(failure(path)).toMatch(/takes no PageSize/);
  }, SLOW);

  withCargo('RUDO refuses unpaginated() with page_size()', () => {
    const path = tmpFile(
      'Booking.rudo.rs',
      'use rudo::prelude::*;\n\npub fn define() -> Resource {\n    Resource::new()\n' +
        '        .controller(Controller::auto().unpaginated().page_size(10))\n' +
        '        .fields(|t| {\n            t.string("title");\n        })\n}\n',
    );
    expect(failure(path)).toMatch(/takes no page_size\(\)/);
  }, SLOW);
});

describe('validation of paginate, search and exclusive', () => {
  it('accepts paginate: false, and refuses it beside a pageSize with one plain message', () => {
    expect(errors(base({ controller: { mode: 'auto', paginate: false } }))).toEqual([]);
    expect(errors(base({ controller: { mode: 'auto', paginate: true, pageSize: 10 } }))).toEqual([]);
    expect(errors(base({ controller: { mode: 'auto', paginate: false, pageSize: 10 } }))).toEqual([
      '/controller: paginate: false returns the whole collection, so it takes no pageSize; remove one of them',
    ]);
    expect(errors(base({ controller: { mode: 'auto', pageSize: 201 } })).join('\n')).toMatch(/pageSize: must be <= 200/);
  });

  it('accepts declared text search columns only', () => {
    expect(errors(base({ controller: { mode: 'auto', search: ['title'] } }))).toEqual([]);
    expect(errors(base({ controller: { mode: 'auto', search: ['missing', 'count', 'title', 'title'] } }))).toEqual([
      "/controller/search/0: 'missing' is not a declared field",
      "/controller/search/1: 'count' is of type integer; search reads text columns only (string, text, mediumText, longText)",
      "/controller/search/3: 'title' is listed twice",
    ]);
  });

  it('refuses search over a column the API never sends: hidden, not in the resource, hashed or encrypted', () => {
    const doc = (fields: Record<string, unknown>) =>
      ({ udoVersion: 1, resource: 'Account', controller: { mode: 'auto', search: Object.keys(fields) }, fields }) as unknown;
    const why = 'search would let any reader recover its value one character at a time from which terms match';
    expect(
      errors(
        doc({
          name: { type: 'string' },
          secret: { type: 'string', hidden: true },
          token: { type: 'string', inResource: false },
          password: { type: 'string', hidden: true, cast: 'hashed' },
          note: { type: 'text', cast: 'encrypted' },
        }),
      ),
    ).toEqual([
      `/controller/search/1: 'secret' is hidden; ${why}`,
      `/controller/search/2: 'token' is not sent by the resource (inResource: false); ${why}`,
      `/controller/search/3: 'password' is hashed (cast: hashed); ${why}`,
      "/controller/search/4: 'note' is encrypted (cast: encrypted); search would compare the term with ciphertext",
    ]);
  });

  it('refuses a default on an exclusive column, which would fill a second column of the group', () => {
    const doc = base({
      fields: {
        title: { type: 'string', required: true },
        starts_at: { type: 'dateTime', nullable: true, default: null },
        note: { type: 'string', nullable: true, default: 'none' },
      },
      exclusive: [{ columns: ['starts_at', 'note'] }],
    });
    expect(errors(doc)).toEqual([
      "/exclusive/0/columns/1: 'note' may not declare a default: a row that fills another column of the group would hold two values",
    ]);
  });

  it('accepts groups of declared nullable columns, each in one group', () => {
    expect(errors(base({ exclusive: [{ columns: ['starts_at', 'ends_on'], required: true }] }))).toEqual([]);
    expect(errors(base({ exclusive: [{ columns: ['starts_at'] }] })).join('\n')).toMatch(/columns: must NOT have fewer than 2 items/);
    expect(
      errors(
        base({
          exclusive: [
            { columns: ['starts_at', 'starts_on'] },
            { columns: ['starts_at', 'nowhere'] },
          ],
        }),
      ),
    ).toEqual([
      "/exclusive/0/columns/1: 'starts_on' must be nullable: true to be left empty",
      "/exclusive/1/columns/0: 'starts_at' is already in exclusive group 0; a column belongs to one group at most",
      "/exclusive/1/columns/1: 'nowhere' is not a declared field",
    ]);
  });

  it('refuses a column the client never writes, or whose stored value an update cannot read as sent', () => {
    const doc = base({
      fields: {
        title: { type: 'string', required: true },
        owner_id: { type: 'foreignId', nullable: true, references: 'users.id' },
        blob: { type: 'binary', nullable: true },
        pin: { type: 'string', nullable: true, cast: 'hashed', hidden: true },
        secret: { type: 'string', nullable: true, cast: 'encrypted' },
        note: { type: 'string', nullable: true },
      },
      controller: { mode: 'auto', ownedBy: 'owner_id' },
      exclusive: [{ columns: ['owner_id', 'blob', 'pin', 'secret', 'note'] }],
    });
    expect(errors(doc)).toEqual([
      "/exclusive/0/columns/0: 'owner_id' is set by the server (ownedBy or an issued reference), never by the client, so it cannot be in an exclusive group",
      "/exclusive/0/columns/1: 'blob' is binary, which no backend accepts in a request body, so it cannot be in an exclusive group",
      "/exclusive/0/columns/2: 'pin' is hashed (cast: hashed); an exclusive group is checked on update against the stored value, which such a column does not hold as sent",
      "/exclusive/0/columns/3: 'secret' is encrypted (cast: encrypted); an exclusive group is checked on update against the stored value, which such a column does not hold as sent",
    ]);
  });

  it('refuses the tenant key in a group when generating, as only the config names it', () => {
    const doc = {
      udoVersion: 1,
      resource: 'Booking',
      fields: {
        organisation_id: { type: 'foreignId', nullable: true, references: 'organisations.id' },
        note: { type: 'string', nullable: true },
      },
      exclusive: [{ columns: ['organisation_id', 'note'] }],
    } as UdoDocument;
    expect(errors(doc)).toEqual([]);
    expect(() => resolveRun(doc, { out: tmpdir(), config: { tenant: { key: 'organisation_id' } } })).toThrow(
      "Booking: the tenant key 'organisation_id' is set by the server, never by the client, so it cannot be in an exclusive group.",
    );
    expect(() => resolveRun(doc, { out: tmpdir(), config: {} })).not.toThrow();
  });

  it('keeps exclusive off type-only descriptions', () => {
    expect(errors(base({ typeOnly: true, exclusive: [{ columns: ['starts_at', 'ends_on'] }] }))).toEqual([
      '/exclusive: a type-only description generates no backend or scaffold artifact, so it may not declare exclusive',
    ]);
  });
});

describe('notes on the controller and writes pair (spec 06)', () => {
  const notes = (extra: Partial<UdoDocument>) => {
    const result = validateDocument('/x/Booking.udo.json', base(extra));
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.notes;
  };

  it('explains writes: custom under the generated controller, and readonly under a custom one', () => {
    expect(notes({ writes: 'custom' })).toEqual([
      '/writes: index and show are generated and routed; writes live in the extension. Set controller: "custom" to route nothing.',
    ]);
    expect(notes({ writes: 'readonly', controller: 'custom' })).toEqual([
      '/writes: nothing is routed (controller: "custom"); writes only trims the TS write schemas.',
    ]);
  });

  it('says nothing about the other pairs', () => {
    for (const extra of [
      {},
      { writes: 'readonly' as const },
      { writes: 'custom' as const, controller: 'custom' as const },
      { controller: 'custom' as const },
      { writes: 'open' as const, controller: { mode: 'auto' as const } },
    ]) {
      expect(notes(extra)).toBeUndefined();
    }
  });
});
