import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildControllerBaseContext, renderControllerBase } from '../../src/generate/controller-base.js';
import { renderModelBase } from '../../src/generate/model-base.js';
import { planAndGenerate } from '../../src/generate/index.js';
import {
  buildTransformerContext,
  extensionHookGaps,
  phpReturnType,
  renderResourceBase,
  renderResourceExtension,
  renderTransformer,
} from '../../src/generate/resource-transformer.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * The laravel backend's share of docs/specs/model-types.md (section 8.1):
 * `inResource: false`, `belongsTo` naming in the resource and the eager
 * loads, and resource fields as a regenerated base with a scaffold-once
 * extension.
 */

const corpus = (name: string): UdoDocument =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/model-types', `${name}.udo.json`), 'utf8')) as UdoDocument;

const project = corpus('Project');

const plain: UdoDocument = {
  udoVersion: 1,
  resource: 'Article',
  fields: {
    title: { type: 'string' },
    body: { type: 'text', inResource: false },
    secret: { type: 'string', hidden: true },
    author_id: { type: 'foreignId', references: 'users.id', belongsTo: 'writer' },
    created_by: { type: 'foreignId', references: 'users.id', belongsTo: 'creator' },
    edited_by_id: { type: 'foreignId', references: 'users.id', belongsTo: false },
  },
  appends: {
    excerpt: { type: 'string' },
    search_text: { type: 'string', inResource: false },
  },
  controller: { mode: 'auto', eagerLoad: ['writer', 'created_by', 'edited_by'] },
};

describe('inResource: false and belongsTo in the plain resource', () => {
  it('leaves inResource: false fields and appends out of the resource', () => {
    const ctx = buildTransformerContext(plain);
    expect(ctx.fieldKeys).toEqual(['title', 'author_id', 'created_by', 'edited_by_id']);
    expect(ctx.appendKeys).toEqual(['excerpt']);
    expect(ctx.resourceFields).toEqual([]);
  });

  it('keeps every append in the model, for the related form', async () => {
    const base = await renderModelBase(plain);
    expect(base).toMatch(/protected \$appends = \[\s+'excerpt',\s+'search_text',\s+\];/);
    expect(base).not.toMatch(/protected \$hidden = \[[^\]]*'body'/);
  });

  it('encodes appends by their declared type in the resource and in toArray()', async () => {
    const typed: UdoDocument = {
      udoVersion: 1,
      resource: 'Widget',
      fields: { name: { type: 'string' } },
      appends: {
        label: { type: 'string' },
        due_on: { type: 'date' },
        seen_at: { type: 'timestamp', nullable: true },
        level: { type: 'string', values: ['low', 'high'] },
        total: { type: 'decimal', nullable: true, inResource: false },
      },
    };
    const resource = await renderTransformer(typed);
    expect(resource).toContain("'label' => $this->label,");
    expect(resource).toContain("'due_on' => self::day($this->due_on),");
    expect(resource).toContain("'seen_at' => self::instant($this->seen_at),");
    expect(resource).toContain("'level' => self::enumValue($this->level),");
    expect(resource).not.toContain("'total'");
    expect(resource).not.toContain('function decimal(');
    const base = await renderModelBase(typed);
    expect(base).toContain('protected function mutateAttributeForArray($key, $value)');
    for (const line of [
      "'due_on' => self::udoDay($this->udoAppended($key, $value)),",
      "'seen_at' => self::udoInstant($this->udoAppended($key, $value)),",
      "'level' => self::udoEnumValue($this->udoAppended($key, $value)),",
      "'total' => self::udoDecimal($this->udoAppended($key, $value)),",
      'default => parent::mutateAttributeForArray($key, $value),',
    ]) {
      expect(base).toContain(line);
    }
    expect(base).not.toContain("'label' => self::");
    // A model with only string appends keeps Eloquent's own toArray().
    expect(await renderModelBase(plain)).not.toContain('mutateAttributeForArray');
  });

  it('keys relations by their belongsTo names and drops belongsTo: false', async () => {
    const ctx = buildTransformerContext(plain);
    expect(ctx.relations).toEqual([
      { key: 'writer', expression: "$this->whenLoaded('writer')" },
      { key: 'creator', expression: "$this->whenLoaded('creator')" },
    ]);
    const out = await renderTransformer(plain);
    expect(out).not.toContain("'body'");
    expect(out).not.toContain("'search_text'");
    expect(out).not.toContain('editedBy');
  });

  it('eager-loads by relation name, whatever the entry calls it', async () => {
    expect(buildControllerBaseContext(plain).eagerLoad).toEqual(['writer', 'creator', 'edited_by']);
    expect(buildControllerBaseContext(project).eagerLoad).toEqual(['company', 'owner', 'reviewer', 'tags']);
    const reviewed: UdoDocument = {
      ...project,
      controller: { mode: 'auto', eagerLoad: ['reviewed_by', 'owner', 'tags', 'owner'] },
    };
    expect(buildControllerBaseContext(reviewed).eagerLoad).toEqual(['reviewer', 'owner', 'tags']);
    // A belongsToMany loads through udoOwnRelated (docs/WIRE.md 5.4).
    expect(await renderControllerBase(reviewed)).toContain(
      "$query->with([\n            'reviewer',\n            'owner',\n            'tags' => fn ($query) => $this->udoOwnRelated($query),\n        ]);",
    );
  });
});

describe('resource fields: the base and the extension', () => {
  it('writes WIRE 5.2 keys, then the resource fields, then the timestamps and relations', async () => {
    const out = await renderResourceBase(project);
    const keys = [...out.matchAll(/^ {12}'([a-z_A-Z]+)' =>/gm)].map((m) => m[1]);
    expect(keys).toEqual([
      'id',
      'reference',
      'company_id',
      'owner_id',
      'reviewed_by',
      'name',
      'status',
      'starts_on',
      'due_at',
      'budget',
      'settings',
      'display_name',
      'renews_on',
      'estimate',
      'can_edit',
      'next_review_on',
      'watchers',
      'created_at',
      'updated_at',
      'company',
      'owner',
      'reviewer',
      'tags',
      'notes',
    ]);
    expect(out).toContain('abstract class ProjectResourceBase extends JsonResource');
    expect(out).toContain('namespace App\\Http\\Resources\\Generated;');
    expect(out).not.toContain("'internal_note'");
    expect(out).not.toContain("'access_token'");
  });

  it('passes each hook through the encoder its type needs', async () => {
    const out = await renderResourceBase(project);
    expect(out).toContain("'can_edit' => $this->fieldCanEdit($request),");
    expect(out).toContain("'next_review_on' => self::day($this->fieldNextReviewOn($request)),");
    expect(out).toContain(
      "'watchers' => self::rebuild($this->fieldWatchers($request), ['list', false, ['object', false, " +
        "['id' => ['int', false], 'name' => ['string', false], 'since_on' => ['day', false]]]], 'watchers'),",
    );
    expect(out).toContain('abstract protected function fieldCanEdit(Request $request): bool;');
    expect(out).toContain('abstract protected function fieldNextReviewOn(Request $request): ?\\DateTimeInterface;');
    expect(out).toContain('abstract protected function fieldWatchers(Request $request): array;');
    expect(out).toContain('private static function rebuild(');
    expect(out).not.toContain('private static function instant(');
  });

  it('adds the instant and enum encoders only where a field needs them', async () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Visit',
      fields: { name: { type: 'string' } },
      resourceFields: {
        seen_at: { type: 'timestamp', nullable: true },
        level: { type: 'string', values: ['low', 'high'] },
      },
    };
    const out = await renderResourceBase(doc);
    expect(out).toContain("'seen_at' => self::instant($this->fieldSeenAt($request)),");
    expect(out).toContain("'level' => self::enumValue($this->fieldLevel($request)),");
    expect(out).toContain("->format('Y-m-d\\TH:i:s.u\\Z')");
    expect(out).not.toContain('private static function day(');
    expect(out).not.toContain('private static function rebuild(');
  });

  it('types each hook as section 8.1 says', () => {
    expect(phpReturnType({ type: 'boolean' })).toBe('bool');
    expect(phpReturnType({ type: 'bigInteger', nullable: true })).toBe('?int');
    expect(phpReturnType({ type: 'double' })).toBe('float');
    expect(phpReturnType({ type: 'decimal' })).toBe('string');
    expect(phpReturnType({ type: 'uuid' })).toBe('string');
    expect(phpReturnType({ type: 'time' })).toBe('string');
    expect(phpReturnType({ type: 'date' })).toBe('\\DateTimeInterface');
    expect(phpReturnType({ type: 'dateTime', nullable: true })).toBe('?\\DateTimeInterface');
    expect(phpReturnType({ type: 'string', values: ['a'] })).toBe('string|int|\\BackedEnum');
    expect(phpReturnType({ type: 'string', values: ['a'], nullable: true })).toBe('string|int|\\BackedEnum|null');
    expect(phpReturnType({ type: 'list', of: { type: 'string' }, nullable: true })).toBe('?array');
    expect(phpReturnType({ type: 'object', fields: { a: { type: 'string' } } })).toBe('array');
    expect(phpReturnType({ type: 'json', nullable: true })).toBe('mixed');
  });

  it('scaffolds a stub per hook that throws until it is written', async () => {
    const out = await renderResourceExtension(project);
    expect(out).toContain('class ProjectResource extends ProjectResourceBase');
    expect(out).toContain('protected function fieldNextReviewOn(Request $request): ?\\DateTimeInterface');
    expect(out).toContain(
      "throw new \\LogicException('ProjectResource::fieldCanEdit() is not written yet: return the can_edit value here.');",
    );
  });

  it('finds the hooks an extension lacks and the ones it no longer needs', () => {
    const gaps = extensionHookGaps(
      project,
      'class ProjectResource { protected function fieldCanEdit(Request $r): bool {} protected function fieldOld(): int {} }',
    );
    expect(gaps.missing.map((m) => m.method)).toEqual(['fieldNextReviewOn', 'fieldWatchers']);
    expect(gaps.surplus).toEqual(['fieldOld']);
  });

  it('describes a custom transformer without generating anything for it', () => {
    const custom: UdoDocument = { ...project, transformer: 'custom' };
    expect(buildTransformerContext(custom).resourceFields).toEqual([]);
  });
});

function phpAvailable(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!phpAvailable())('resource pair PHP syntax', () => {
  it('base, extension and plain resource lint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-rf-php-'));
    for (const [name, text] of [
      ['ProjectResourceBase', await renderResourceBase(project)],
      ['ProjectResource', await renderResourceExtension(project)],
      ['ArticleResource', await renderTransformer(plain)],
    ] as const) {
      const path = join(dir, `${name}.php`);
      writeFileSync(path, text);
      execFileSync('php', ['-l', path], { stdio: 'pipe' });
    }
  });
});

describe.skipIf(!phpAvailable())('resource pair encoders, run', () => {
  it('writes instants in UTC with microseconds, enums as their values, and nested values by declaration', async () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Visit',
      fields: { name: { type: 'string' } },
      resourceFields: {
        seen_at: { type: 'timestamp', nullable: true },
        level: { type: 'string', values: ['low', 'high'] },
        stops: {
          type: 'list',
          of: { type: 'object', fields: { at: { type: 'dateTime' }, on: { type: 'date' }, kind: { type: 'string', values: ['a', 'b'] } } },
          nullable: true,
        },
      },
    };
    const base = (await renderResourceBase(doc)).replace(/^<\?php\s+declare\(strict_types=1\);\s+namespace [^;]+;\s+(use [^;]+;\s+)*/, '');
    const dir = mkdtempSync(join(tmpdir(), 'udo-rf-run-'));
    const script = join(dir, 'run.php');
    writeFileSync(
      script,
      [
        '<?php',
        'namespace Illuminate\\Http { class Request {} }',
        'namespace Illuminate\\Http\\Resources\\Json { abstract class JsonResource {} }',
        'namespace App\\Http\\Resources\\Generated {',
        'use Illuminate\\Http\\Request;',
        'use Illuminate\\Http\\Resources\\Json\\JsonResource;',
        base,
        '}',
        'namespace {',
        'enum Kind: string { case B = "b"; }',
        '$call = fn (string $m, ...$a) => Closure::bind(fn () => static::$m(...$a), null, App\\Http\\Resources\\Generated\\VisitResourceBase::class)();',
        '$sydney = new DateTimeZone("Australia/Sydney");',
        'echo json_encode([',
        '  $call("instant", new DateTimeImmutable("2026-03-01 09:30:00.25", $sydney)),',
        '  $call("instant", null),',
        '  $call("enumValue", Kind::B),',
        '  $call("rebuild", [["kind" => Kind::B, "on" => new DateTimeImmutable("2026-03-01", $sydney), "at" => new DateTimeImmutable("2026-03-01 00:30", $sydney), "x" => 1]], ' +
          "['list', true, ['object', false, ['at' => ['instant', false], 'on' => ['day', false], 'kind' => ['enum', false]]]], 'stops'),",
        '  $call("rebuild", null, [\'list\', true, [\'value\', false]], \'stops\'),',
        ']);',
        '}',
      ].join('\n'),
    );
    const out = JSON.parse(execFileSync('php', [script], { encoding: 'utf8' }));
    expect(out).toEqual([
      '2026-02-28T22:30:00.250000Z',
      null,
      'b',
      [{ at: '2026-02-28T13:30:00.000000Z', on: '2026-03-01', kind: 'b' }],
      null,
    ]);
  });
});

describe('the laravel adapter: the resource pair and the takeover rule', () => {
  const now = () => new Date('2026-03-01T09:00:00Z');
  const gen = (out: string, doc: UdoDocument) =>
    planAndGenerate(doc, { out, now, reactPage: false, config: {} });
  const fresh = () => {
    const out = mkdtempSync(join(tmpdir(), 'udo-rf-'));
    mkdirSync(join(out, 'routes'));
    writeFileSync(join(out, 'routes/api.php'), '<?php\n');
    return out;
  };
  const resourceFile = (out: string) => join(out, 'app/Http/Resources/ProjectResource.php');
  const baseFile = (out: string) => join(out, 'app/Http/Resources/Generated/ProjectResourceBase.php');
  const action = (actions: Awaited<ReturnType<typeof gen>>, artifact: string) =>
    actions.find((a) => a.artifact === artifact);

  it('writes the base and the extension, and no plain resource', async () => {
    const out = fresh();
    const actions = await gen(out, project);
    expect(action(actions, 'transformer')).toBeUndefined();
    expect(action(actions, 'transformer-base')?.kind).toBe('WRITE');
    const ext = action(actions, 'transformer-extension');
    expect(ext?.kind).toBe('WRITE');
    expect(ext?.warning).toMatch(/^Project: app\/Http\/Resources\/ProjectResource\.php: field\w+\(\).* not written yet, so every Project endpoint fails \(500\)/);
    expect(readFileSync(resourceFile(out), 'utf8')).toContain('extends ProjectResourceBase');
    expect(readFileSync(baseFile(out), 'utf8')).toContain('abstract class ProjectResourceBase');
    // Still the scaffold's stubs on the next run: still said; written: no longer.
    expect(action(await gen(out, project), 'transformer-extension')?.warning).toContain('not written yet');
    const written = readFileSync(resourceFile(out), 'utf8').replace(/throw new \\LogicException\('[^']*not written yet[^']*'\);/g, 'return null;');
    writeFileSync(resourceFile(out), written);
    expect(action(await gen(out, project), 'transformer-extension')?.warning ?? '').not.toContain('not written yet');
  });

  it('takes over a regenerated resource when the UDO first gains resource fields', async () => {
    const out = fresh();
    const { resourceFields: _, ...without } = project;
    await gen(out, without);
    expect(readFileSync(resourceFile(out), 'utf8')).toContain('class ProjectResource extends JsonResource');
    const actions = await gen(out, project);
    const ext = action(actions, 'transformer-extension');
    expect(ext?.kind).toBe('WRITE');
    expect(ext?.reason).toContain('held the regenerated resource');
    expect(readFileSync(resourceFile(out), 'utf8')).toContain('class ProjectResource extends ProjectResourceBase');
  });

  it("leaves the developer's extension alone and warns about missing and surplus hooks", async () => {
    const out = fresh();
    await gen(out, project);
    const written = readFileSync(resourceFile(out), 'utf8')
      .replace(/fieldNextReviewOn/g, 'fieldOldThing')
      .replace(/throw new \\LogicException\('ProjectResource::fieldCanEdit[^;]+;/, 'return true;');
    writeFileSync(resourceFile(out), written);
    const actions = await gen(out, project);
    const ext = action(actions, 'transformer-extension');
    expect(ext?.kind).toBe('SKIP-EXISTS');
    expect(ext?.warning).toContain('does not implement fieldNextReviewOn()');
    expect(ext?.warning).toContain('protected function fieldNextReviewOn(Request $request): ?\\DateTimeInterface');
    expect(ext?.warning).toContain('defines fieldOldThing(), which no resource field calls any more');
    expect(readFileSync(resourceFile(out), 'utf8')).toBe(written);
  });

  it('never overwrites the extension with the plain resource once the fields are gone', async () => {
    const out = fresh();
    await gen(out, project);
    const written = readFileSync(resourceFile(out), 'utf8');
    const { resourceFields: _, ...without } = project;
    const actions = await gen(out, without);
    expect(action(actions, 'transformer')?.kind).toBe('SKIP-OPTED-OUT');
    expect(action(actions, 'transformer')?.reason).toContain('declares no resource fields now');
    expect(readFileSync(resourceFile(out), 'utf8')).toBe(written);
  });

  it('keeps regenerating the base while the extension extends it, so the resource never goes stale', async () => {
    const out = fresh();
    await gen(out, project);
    const basePath = join(out, 'app/Http/Resources/Generated/ProjectResourceBase.php');
    const { resourceFields: _, ...without } = project;
    // The UDO drops its resource fields and gains a column.
    const grown = { ...without, fields: { ...without.fields, priority: { type: 'integer' as const, nullable: true } } };
    const actions = await gen(out, grown);
    const base = action(actions, 'transformer-base');
    expect(base?.kind).toBe('WRITE');
    expect(base?.warning).toContain('defines fieldCanEdit(), fieldNextReviewOn(), fieldWatchers(), which no resource field calls any more');
    const rendered = readFileSync(basePath, 'utf8');
    expect(rendered).toContain("'priority' => $this->priority,");
    expect(rendered).not.toContain('fieldCanEdit');
    expect(rendered).not.toContain('abstract protected function');
    // It stays regenerated: a second run is unchanged, and a hand edit is rewritten.
    expect(action(await gen(out, grown), 'transformer-base')?.kind).toBe('SKIP-UNCHANGED');
    writeFileSync(basePath, rendered.replace("'priority' => $this->priority,\n", ''));
    expect(action(await gen(out, grown), 'transformer-base')?.kind).toBe('WRITE');
  });

  it('writes neither half for a custom transformer', async () => {
    const out = fresh();
    const actions = await gen(out, { ...project, transformer: 'custom' });
    expect(action(actions, 'transformer')?.kind).toBe('SKIP-OPTED-OUT');
    expect(action(actions, 'transformer-base')).toBeUndefined();
    expect(action(actions, 'transformer-extension')).toBeUndefined();
  });
});
