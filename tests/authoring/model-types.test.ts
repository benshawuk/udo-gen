import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import { documentWarnings } from '../../src/authoring/result.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * The model-type facets (typeOnly, resourceFields, appends values and
 * inResource, belongsTo, inResource, morphTo models) in all four authoring
 * formats. The corpus Project and User (tests/fixtures/model-types) are
 * written in JSONC there and in PUDO, GUDO and RUDO under authoring/; every
 * twin must yield the identical document, and every shorthand normalises to
 * the canonical object form. Formats whose toolchain is absent skip.
 */

const root = join(import.meta.dirname, '..', '..');
const corpusDir = join(root, 'tests', 'fixtures', 'model-types');
const twinsDir = join(corpusDir, 'authoring');

const has = (command: string, args: string[]) => spawnSync(command, args, { stdio: 'pipe' }).status === 0;
const HAS_PHP = has('php', ['-v']);
const HAS_GO = has('go', ['version']);
const HAS_CARGO = has(process.env.UDO_CARGO || 'cargo', ['--version']);
const SLOW = 300_000;

function load(path: string): Record<string, unknown> {
  const result = parseUdoFile(path);
  expect(result.ok, result.ok ? '' : `${result.stage}: ${result.errors.join('\n')}`).toBe(true);
  if (!result.ok) throw new Error('unreachable');
  const { $schema: _schema, ...doc } = JSON.parse(JSON.stringify(result.document)) as UdoDocument;
  return doc as Record<string, unknown>;
}

function tmpFile(name: string, contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'udo-mt-authoring-'));
  const path = join(dir, name);
  writeFileSync(path, contents, 'utf8');
  return path;
}

const formats = [
  { ext: 'pudo.php', run: HAS_PHP ? it : it.skip },
  { ext: 'gudo.go', run: HAS_GO ? it : it.skip },
  { ext: 'rudo.rs', run: HAS_CARGO ? it : it.skip },
] as const;

describe('model types: authoring parity across the four formats', () => {
  for (const resource of ['Project', 'User']) {
    for (const { ext, run } of formats) {
      run(`${resource}.${ext} yields exactly the JSONC document`, { timeout: SLOW }, () => {
        const jsonc = load(join(corpusDir, `${resource}.udo.json`));
        const twin = load(join(twinsDir, `${resource}.${ext}`));
        expect(twin).toEqual(jsonc);
        // Order is part of the contract for every keyed list the API sends.
        for (const key of ['fields', 'appends', 'resourceFields', 'relationships'] as const) {
          expect(Object.keys((twin[key] as object) ?? {}), key).toEqual(Object.keys((jsonc[key] as object) ?? {}));
        }
      });
    }
  }

  it('the JSONC User is a type-only description with every model-type facet', () => {
    const user = load(join(corpusDir, 'User.udo.json'));
    expect(user.typeOnly).toBe(true);
    expect(user.resourceFields).toEqual({
      is_admin: { type: 'boolean' },
      roles: { type: 'list', of: { type: 'string' } },
      plan: { type: 'string', values: ['free', 'team'], nullable: true },
    });
  });
});

describe('model types: PUDO shorthands and mistakes', () => {
  const run = HAS_PHP ? it : it.skip;
  const pudo = (body: string) =>
    tmpFile(
      'Widget.pudo.php',
      `<?php
use Pudo\\Blueprint;
use Pudo\\Relations;
use Pudo\\Resource;

class Widget extends Resource
{
${body}
}
`,
    );

  run('every value shorthand normalises to the canonical form, at any depth', () => {
    const path = pudo(`
    protected array $appends = ['tier' => ['type' => 'string', 'values' => ['a', 'b'], 'inResource' => false]];
    protected array $resourceFields = [
        'flag' => 'boolean',
        'list' => ['type' => 'list', 'of' => 'string'],
        'nested' => ['type' => 'list', 'of' => ['type' => 'object', 'fields' => [
            'when' => 'date',
            'tags' => ['type' => 'list', 'of' => 'string', 'nullable' => true],
        ]]],
    ];

    public function fields(Blueprint $table): void
    {
        $table->foreignId('made_by')->references('users.id')->belongsTo('maker');
        $table->foreignId('team_id')->references('teams.id')->belongsTo(false);
        $table->text('note')->inResource(false);
    }

    public function relationships(Relations $relations): void
    {
        $relations->morphTo('subject', 'Post')->models('Post', 'Page');
    }`);
    const doc = load(path);
    expect(doc.resourceFields).toEqual({
      flag: { type: 'boolean' },
      list: { type: 'list', of: { type: 'string' } },
      nested: {
        type: 'list',
        of: {
          type: 'object',
          fields: { when: { type: 'date' }, tags: { type: 'list', of: { type: 'string' }, nullable: true } },
        },
      },
    });
    expect(doc.appends).toEqual({ tier: { type: 'string', values: ['a', 'b'], inResource: false } });
    expect(doc.fields).toMatchObject({
      made_by: { belongsTo: 'maker' },
      team_id: { belongsTo: false },
      note: { inResource: false },
    });
    expect((doc.relationships as any).subject.models).toEqual(['Post', 'Page']);
  });

  run('a malformed resource field fails with a clear PHP-stage error', () => {
    const cases: [string, RegExp][] = [
      [`'x' => 42`, /Resource field 'x' must be a type string/],
      [`'x' => ['type' => 'list']`, /Resource field 'x' is a list, so it needs 'of'/],
      [`'x' => ['type' => 'object', 'fields' => []]`, /Resource field 'x' is an object, so it needs 'fields'/],
      [`'x' => ['type' => 'list', 'of' => ['nullable' => true]]`, /Resource field 'x' \(its 'of'\) must be a type string/],
    ];
    for (const [entry, message] of cases) {
      const result = parseUdoFile(
        pudo(`
    protected array $resourceFields = [${entry}];

    public function fields(Blueprint $table): void
    {
        $table->string('name');
    }`),
      );
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.stage).toBe('php');
      expect(result.errors.join('\n')).toMatch(message);
    }
  });
});

describe('model types: GUDO builders and mistakes', () => {
  const run = HAS_GO ? it : it.skip;
  const gudo = (body: string) =>
    tmpFile(
      'Widget.gudo.go',
      `//go:build udo

package udo

import "github.com/benshawuk/udo-gen/go/gudo"

func Widget(r *gudo.Resource) {
${body}
}
`,
    );

  run('NoBelongsTo, appends values and nested objects', { timeout: SLOW }, () => {
    const doc = load(
      gudo(`	t := r.Fields()
	t.ForeignID("team_id").References("teams.id").NoBelongsTo()
	r.Append("tier", gudo.TypeInteger).Values(1, 2).Nullable()
	r.ResourceField("nested", gudo.ObjectOf(func(o *gudo.ValueFields) {
		o.Field("tags", gudo.ListOf(gudo.TypeString)).Nullable()
		o.Field("kind", gudo.TypeString).Values("a", "b")
	}))`),
    );
    expect(doc.fields).toEqual({ team_id: { type: 'foreignId', references: 'teams.id', belongsTo: false } });
    expect(doc.appends).toEqual({ tier: { type: 'integer', nullable: true, values: [1, 2] } });
    expect(doc.resourceFields).toEqual({
      nested: {
        type: 'object',
        fields: {
          tags: { type: 'list', of: { type: 'string' }, nullable: true },
          kind: { type: 'string', values: ['a', 'b'] },
        },
      },
    });
  });

  run('Values on a list, a foreignId value and an empty object fail at their line', { timeout: SLOW }, () => {
    const cases: [string, RegExp][] = [
      [`r.ResourceField("x", gudo.ListOf(gudo.TypeString)).Values("a")`, /:\d+: Values: only a scalar value can be an enum/],
      [`r.ResourceField("x", gudo.TypeForeignID)`, /:\d+: foreignId is a column type, not a value type/],
      [`r.ResourceField("x", gudo.ObjectOf(func(o *gudo.ValueFields) {}))`, /:\d+: ObjectOf declares no fields/],
    ];
    for (const [line, message] of cases) {
      const result = parseUdoFile(gudo(`	r.Fields().String("name")\n	${line}`));
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.stage).toBe('go');
      expect(result.errors.join('\n')).toMatch(message);
      expect(result.errors.join('\n')).toMatch(/Widget\.gudo\.go:\d+/);
    }
  });
});

describe('model types: RUDO builders and mistakes', () => {
  const run = HAS_CARGO ? it : it.skip;
  const rudo = (body: string) =>
    tmpFile(
      'Widget.rudo.rs',
      `use rudo::prelude::*;

pub fn define() -> Resource {
    Resource::new()
${body}
}
`,
    );

  run('no_belongs_to, the append variants and enumeration types', { timeout: SLOW }, () => {
    const doc = load(
      rudo(`        .fields(|t| {
            t.foreign_id("team_id").references("teams.id").no_belongs_to();
        })
        .append_values("tier", Type::String, ["a", "b"])
        .append_not_in_resource("score", Type::Integer)
        .resource_field("level", Value::enumeration([1, 2]))
        .resource_field("ratio", Value::enumeration([0.5, 1.5]).nullable())`),
    );
    expect(doc.fields).toEqual({ team_id: { type: 'foreignId', references: 'teams.id', belongsTo: false } });
    expect(doc.appends).toEqual({
      tier: { type: 'string', values: ['a', 'b'] },
      score: { type: 'integer', inResource: false },
    });
    expect(doc.resourceFields).toEqual({
      level: { type: 'integer', values: [1, 2] },
      ratio: { type: 'float', values: [0.5, 1.5], nullable: true },
    });
  });

  run('a foreignId value fails at its line', { timeout: SLOW }, () => {
    const result = parseUdoFile(
      rudo(`        .fields(|t| {
            t.string("name");
        })
        .resource_field("x", Value::list(Type::ForeignId))`),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('rust');
    expect(result.errors.join('\n')).toMatch(/Widget\.rudo\.rs:\d+:\d+: Resource field 'x': foreignId is a column type/);
  });
});

describe('model types: schema and semantic checks', () => {
  const base = (extra: Partial<UdoDocument> = {}, fields: UdoDocument['fields'] = { name: { type: 'string' } }) =>
    ({ udoVersion: 1, resource: 'Widget', fields, ...extra }) as UdoDocument;
  const errorsOf = (doc: unknown) => {
    const result = validateDocument('/tmp/Widget.udo.json', doc);
    return result.ok ? [] : result.errors;
  };

  it('accepts every new property in its canonical form', () => {
    expect(
      errorsOf(
        base(
          {
            appends: { tier: { type: 'string', values: ['a'], inResource: false } },
            resourceFields: {
              a: { type: 'boolean', nullable: true },
              b: { type: 'list', of: { type: 'object', fields: { c: { type: 'date' } } }, nullable: true },
              d: { type: 'integer', values: [1, 2] },
            },
            relationships: { subject: { type: 'morphTo', model: 'Post', models: ['Post', 'Page'] } },
          },
          {
            made_by: { type: 'foreignId', references: 'users.id', belongsTo: 'maker' },
            team_id: { type: 'foreignId', belongsTo: false },
            note: { type: 'text', inResource: false },
          },
        ),
      ),
    ).toEqual([]);
    expect(errorsOf(base({ typeOnly: true, softDeletes: true, timestamps: false }))).toEqual([]);
  });

  it('rejects malformed values', () => {
    for (const value of [
      { type: 'foreignId' },
      { type: 'list' },
      { type: 'object', fields: {} },
      { type: 'list', of: { type: 'string' }, values: ['a'] },
      { type: 'string', values: [] },
      { type: 'string', extra: true },
    ]) {
      expect(errorsOf(base({ resourceFields: { x: value as never } })).length, JSON.stringify(value)).toBeGreaterThan(0);
    }
    expect(errorsOf(base({ resourceFields: { Bad: { type: 'string' } } })).length).toBeGreaterThan(0);
    expect(errorsOf(base({}, { a_id: { type: 'foreignId', belongsTo: 'Bad' } })).length).toBeGreaterThan(0);
    expect(errorsOf(base({}, { a_id: { type: 'foreignId', belongsTo: true as never } })).length).toBeGreaterThan(0);
    expect(
      errorsOf(base({ relationships: { s: { type: 'morphTo', model: 'Post', models: [] } } })).length,
    ).toBeGreaterThan(0);
  });

  it('names each backend fact a type-only description may not declare', () => {
    const errors = errorsOf(
      base({ typeOnly: true, controller: 'custom', routeKey: 'name', tenant: false, nav: { order: 1 } }),
    );
    expect(errors).toEqual([
      '/controller: a type-only description generates no backend or scaffold artifact, so it may not declare controller',
      '/routeKey: a type-only description generates no backend or scaffold artifact, so it may not declare routeKey',
      '/tenant: a type-only description generates no backend or scaffold artifact, so it may not declare tenant',
      '/nav: a type-only description generates no backend or scaffold artifact, so it may not declare nav',
    ]);
    // Facets that only drive validation or migrations are accepted and ignored.
    expect(
      errorsOf(base({ typeOnly: true }, { name: { type: 'string', required: true, max: 10, unique: true, index: true } })),
    ).toEqual([]);
  });

  it('belongsTo only on a foreignId, models only on a morphTo', () => {
    expect(errorsOf(base({}, { owner: { type: 'integer', belongsTo: 'x' } }))).toEqual([
      '/fields/owner/belongsTo: only a foreignId implies a belongsTo relation',
    ]);
    expect(errorsOf(base({ relationships: { posts: { type: 'hasMany', model: 'Post', models: ['Post'] } } }))).toEqual([
      '/relationships/posts/models: only a morphTo can list its possible parents',
    ]);
  });

  it('one key, one value: fields, appends, resource fields, relations and the row keys all differ', () => {
    expect(errorsOf(base({ appends: { name: { type: 'string' } } }))).toEqual([
      "/appends/name: the key 'name' is already /fields/name; every key of a row must be different",
    ]);
    expect(errorsOf(base({ resourceFields: { created_at: { type: 'string' } } }))).toEqual([
      "/resourceFields/created_at: the key 'created_at' is already a timestamp; every key of a row must be different",
    ]);
    // Without timestamps the name is free.
    expect(errorsOf(base({ timestamps: false, resourceFields: { created_at: { type: 'string' } } }))).toEqual([]);
    expect(
      errorsOf(base({}, { company_id: { type: 'foreignId' }, company: { type: 'string' } })),
    ).toEqual([
      "/fields/company_id (its belongsTo relation 'company'): the key 'company' is already /fields/company; every key of a row must be different",
    ]);
    expect(
      errorsOf(base({ relationships: { owner: { type: 'hasOne', model: 'User' } } }, { made_by: { type: 'foreignId', belongsTo: 'owner' } })),
    ).toEqual(["/relationships/owner: the key 'owner' is already /fields/made_by (its belongsTo relation 'owner'); every key of a row must be different"]);
    expect(errorsOf(base({ softDeletes: true, appends: { deleted_at: { type: 'string' } } }))).toHaveLength(1);
    expect(errorsOf(base({}, { id: { type: 'integer' } }))).toHaveLength(1);
  });

  it('rejects a resource that would share a file with a manifest', () => {
    for (const name of ['Index', 'Urpc', 'WireTypes', 'ModelTypes']) {
      expect(errorsOf({ ...base(), resource: name })).toEqual([
        `/resource: '${name}' would share a file with a generated manifest in the udo directory; choose another name`,
      ]);
    }
  });

  it('rejects a resource named after a shared export of the combined model-types file', () => {
    for (const name of ['Loaded', 'DayString', 'InstantString', 'NullAsOptional']) {
      expect(errorsOf({ ...base(), resource: name })).toEqual([
        `/resource: '${name}' is a shared export of the combined model-types file; choose another name`,
      ]);
    }
  });

  it('rejects a resource named Request, whose bound model would clash with the form request parameter', () => {
    expect(errorsOf({ ...base(), resource: 'Request' })).toEqual([
      "/resource: 'Request' would name the laravel controller's bound model $request, the same as its form request parameter; choose another name",
    ]);
  });

  it('rejects a relation name that would override an Eloquent Model method, in any case', () => {
    expect(errorsOf(base({ relationships: { query: { type: 'hasMany', model: 'Thing' } } }))).toEqual([
      "/relationships/query: the relation name 'query' would override Eloquent's own Model::query(); choose another name",
    ]);
    expect(errorsOf(base({ relationships: { get_key: { type: 'hasOne', model: 'Thing' } } }))).toEqual([
      "/relationships/get_key: the relation name 'getKey' would override Eloquent's own Model::getKey(); choose another name",
    ]);
    expect(errorsOf(base({}, { made_by: { type: 'foreignId', belongsTo: 'refresh' } }))).toEqual([
      "/fields/made_by/belongsTo: the relation name 'refresh' would override Eloquent's own Model::refresh(); choose another name",
    ]);
    for (const name of ['delete', 'save', 'fresh', 'update', 'push', 'touch', 'load']) {
      expect(errorsOf(base({ relationships: { [name]: { type: 'hasMany', model: 'Thing' } } }))).toHaveLength(1);
    }
    expect(errorsOf(base({ relationships: { queries: { type: 'hasMany', model: 'Thing' } } }))).toEqual([]);
  });

  it('allows relations named after protected Model properties, which a method does not override', () => {
    for (const name of ['connection', 'attributes', 'relations']) {
      expect(errorsOf(base({ relationships: { [name]: { type: 'hasMany', model: 'Thing' } } }))).toEqual([]);
    }
    for (const name of ['exists', 'pivot', 'table', 'create']) {
      expect(errorsOf(base({ relationships: { [name]: { type: 'hasMany', model: 'Thing' } } }))).toHaveLength(1);
    }
  });

  it('requires a hashed field to be hidden, and warns about a visible encrypted one', () => {
    expect(errorsOf(base({}, { pin: { type: 'string', cast: 'hashed' } }))).toEqual([
      '/fields/pin: a hashed field must be hidden: true, or its hash is sent by the resource and in every related object (inResource: false only drops it from the resource)',
    ]);
    expect(errorsOf(base({}, { pin: { type: 'string', cast: 'hashed', inResource: false } }))).toHaveLength(1);
    expect(errorsOf(base({}, { pin: { type: 'string', cast: 'hashed', hidden: true } }))).toEqual([]);
    expect(errorsOf(base({}, { note: { type: 'text', cast: 'encrypted' } }))).toEqual([]);
    expect(documentWarnings(base({}, { note: { type: 'text', cast: 'encrypted' }, data: { type: 'json', cast: 'encrypted:array', hidden: true } }))).toEqual([
      '/fields/note: an encrypted field that is not hidden is sent decrypted by the resource and in every related object; mark it hidden: true unless clients must read it (inResource: false only drops it from the resource, not from related objects)',
    ]);
  });
});
