import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../../src/parse.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * The pivot write facets (`foreignPivotKey`, `relatedPivotKey`, `sync`) in
 * all four authoring formats. The pivot-write wire fixture's Board and
 * Member (tests/fixtures/wire/pivot) are JSONC there and PUDO, GUDO and RUDO
 * under authoring/; every twin must yield the identical document. Formats
 * whose toolchain is absent skip.
 */

const root = join(import.meta.dirname, '..', '..');
const fixtureDir = join(root, 'tests', 'fixtures', 'wire', 'pivot');
const twinsDir = join(fixtureDir, 'authoring');

const has = (command: string, args: string[]) => spawnSync(command, args, { stdio: 'pipe' }).status === 0;
const HAS_PHP = has('php', ['-v']);
const HAS_GO = has('go', ['version']);
const HAS_CARGO = has(process.env.UDO_CARGO || 'cargo', ['--version']);
const SLOW = 300_000;

function parse(path: string) {
  return parseUdoFile(path);
}

function load(path: string): Record<string, unknown> {
  const result = parse(path);
  expect(result.ok, result.ok ? '' : `${result.stage}: ${result.errors.join('\n')}`).toBe(true);
  if (!result.ok) throw new Error('unreachable');
  const { $schema: _schema, ...doc } = JSON.parse(JSON.stringify(result.document)) as UdoDocument;
  return doc as Record<string, unknown>;
}

const formats = [
  { ext: 'pudo.php', run: HAS_PHP ? it : it.skip },
  { ext: 'gudo.go', run: HAS_GO ? it : it.skip },
  { ext: 'rudo.rs', run: HAS_CARGO ? it : it.skip },
] as const;

describe('pivot writes: authoring parity across the four formats', () => {
  for (const resource of ['Board', 'Member']) {
    for (const { ext, run } of formats) {
      run(`${resource}.${ext} yields exactly the JSONC document`, { timeout: SLOW }, () => {
        const jsonc = load(join(fixtureDir, `${resource}.udo.json`));
        const twin = load(join(twinsDir, `${resource}.${ext}`));
        expect(twin).toEqual(jsonc);
        expect(Object.keys(twin.relationships as object)).toEqual(Object.keys(jsonc.relationships as object));
      });
    }
  }

  it('the JSONC documents carry every new facet', () => {
    const board = load(join(fixtureDir, 'Board.udo.json')) as unknown as UdoDocument;
    const member = load(join(fixtureDir, 'Member.udo.json')) as unknown as UdoDocument;
    expect(board.relationships!.labels!.pivot).toMatchObject({ sync: ['payload', 'endpoint'] });
    expect(board.relationships!.members!.pivot).toEqual({ table: 'board_member', sync: ['payload'] });
    expect(member.relationships!.follows!.pivot).toMatchObject({
      foreignPivotKey: 'follower_id',
      relatedPivotKey: 'followed_id',
      sync: ['endpoint'],
    });
  });
});

describe('pivot writes: PUDO, GUDO and RUDO refuse an unknown write path', () => {
  const tmp = (name: string, contents: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-pivot-authoring-'));
    const path = join(dir, name);
    writeFileSync(path, contents, 'utf8');
    return path;
  };

  (HAS_PHP ? it : it.skip)('PUDO: syncVia takes payload or endpoint only; pivot() alone stays the string form', () => {
    const body = (chain: string) =>
      tmp(
        'Widget.pudo.php',
        `<?php\nuse Pudo\\Blueprint;\nuse Pudo\\Relations;\nuse Pudo\\Resource;\nclass Widget extends Resource {\n` +
          `  public function fields(Blueprint $t): void { $t->string('name'); }\n` +
          `  public function relationships(Relations $r): void { $r->belongsToMany('tags', 'Tag')${chain}; }\n}\n`,
      );
    const bad = parse(body("->pivot('tag_widget')->syncVia('upsert')"));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join('\n')).toMatch(/syncVia takes 'payload' or 'endpoint', not 'upsert'/);
    const plain = load(body("->pivot('tag_widget')"));
    expect((plain.relationships as UdoDocument['relationships'])!.tags!.pivot).toBe('tag_widget');
    const keyed = load(body("->pivotKeys('widget_id', 'label_id')"));
    expect((keyed.relationships as UdoDocument['relationships'])!.tags!.pivot).toEqual({
      foreignPivotKey: 'widget_id',
      relatedPivotKey: 'label_id',
    });
  });

  (HAS_GO ? it : it.skip)('GUDO: SyncVia refuses an unknown way', { timeout: SLOW }, () => {
    const path = tmp(
      'Widget.gudo.go',
      `//go:build udo\n\npackage udo\n\nimport "github.com/benshawuk/udo-gen/go/gudo"\n\nfunc Widget(r *gudo.Resource) {\n` +
        `\tr.Fields().String("name")\n\tr.Relations().BelongsToMany("tags", "Tag").SyncVia("upsert")\n}\n`,
    );
    const result = parse(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join('\n')).toMatch(/SyncVia takes "payload" or "endpoint", not "upsert"/);
  });

  (HAS_CARGO ? it : it.skip)('RUDO: sync_via refuses an unknown way', { timeout: SLOW }, () => {
    const path = tmp(
      'Widget.rudo.rs',
      `use rudo::prelude::*;\n\npub fn define() -> Resource {\n    Resource::new()\n        .fields(|t| {\n            t.string("name");\n        })\n` +
        `        .relationships(|r| {\n            r.belongs_to_many("tags", "Tag").sync_via(["upsert"]);\n        })\n}\n`,
    );
    const result = parse(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join('\n')).toMatch(/sync_via takes "payload" or "endpoint", not "upsert"/);
  });
});
