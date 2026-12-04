import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `--json`: one stable JSON object on stdout, for every command, success or failure. */

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');
const CLI = join(repo, 'src', 'cli.ts');
const cli = (args: string[], cwd: string) =>
  spawnSync(TSX, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });

function project(udos: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'udo-json-'));
  mkdirSync(join(root, 'udo'));
  for (const [name, doc] of Object.entries(udos)) {
    writeFileSync(join(root, 'udo', `${name}.udo.json`), typeof doc === 'string' ? doc : JSON.stringify(doc));
  }
  return root;
}

const tag = { udoVersion: 1, resource: 'Tag', fields: { name: { type: 'string', required: true, max: 50 } } };
const KEYS = ['udo', 'command', 'ok', 'exitCode'];

function report(result: ReturnType<typeof cli>) {
  expect(result.stderr).toBe('');
  const parsed = JSON.parse(result.stdout);
  expect(Object.keys(parsed).slice(0, 4)).toEqual(KEYS);
  expect(Object.keys(parsed).slice(-3)).toEqual(['files', 'warnings', 'errors']);
  expect(parsed.exitCode).toBe(result.status);
  expect(parsed.ok).toBe(result.status === 0);
  return parsed;
}

describe('--json', () => {
  it('gen, then check fresh and stale', () => {
    const root = project({ Tag: tag });
    const gen = report(cli(['gen', 'udo', '--json'], root));
    expect(gen).toMatchObject({ command: 'gen', backend: 'laravel', dryRun: false, resources: [{ resource: 'Tag', file: 'udo/Tag.udo.json' }] });
    expect(gen.files).toContainEqual({ path: 'app/Models/Generated/TagBase.php', action: 'WRITE', artifact: 'model-base', resource: 'Tag' });
    expect(gen.summary).toMatchObject({ resources: 1 });

    expect(report(cli(['check', 'udo', '--json'], root))).toMatchObject({ command: 'check', exitCode: 0, files: [] });

    writeFileSync(join(root, 'udo/Tag.udo.json'), JSON.stringify({ ...tag, fields: { ...tag.fields, colour: { type: 'string', nullable: true } } }));
    const stale = report(cli(['check', 'udo', '--json'], root));
    expect(stale.exitCode).toBe(1);
    const ts = stale.files.find((f: { path: string }) => f.path === 'resources/js/udo/Tag.ts');
    expect(ts).toMatchObject({ action: 'STALE', artifact: 'ts-module' });
    expect(ts.diff).toContain('+');
    expect(stale.warnings.map((w: { message: string }) => w.message).join('\n')).toContain('udo migrate udo/');
  }, 60_000);

  it('validate and gen report each error with file, JSON path, message and fix', () => {
    const root = project({ Tag: tag, Bad: { udoVersion: 1, resource: 'Bad', fields: { title: { type: 'string', requird: true } } } });
    const validate = report(cli(['validate', 'udo', '--json'], root));
    expect(validate.exitCode).toBe(1);
    expect(validate.resources).toEqual([{ resource: 'Tag', file: 'udo/Tag.udo.json' }]);
    expect(validate.errors).toEqual([
      {
        file: 'udo/Bad.udo.json',
        path: '/fields/title',
        stage: 'schema',
        message: "must NOT have additional properties (unknown property: 'requird')",
        hint: "Rename 'requird' to 'required', or remove it.",
      },
    ]);
    const gen = report(cli(['gen', 'udo/Bad.udo.json', '--json'], root));
    expect(gen.exitCode).toBe(1);
    expect(gen.errors[0]).toMatchObject({ file: 'udo/Bad.udo.json', path: '/fields/title' });
    expect(gen.files).toEqual([]);
  }, 60_000);

  it('search, paginate and exclusive errors carry their JSON path and fix, and a tenant key in a group is reported against its file', () => {
    const root = project({
      Bad: {
        udoVersion: 1,
        resource: 'Bad',
        fields: {
          name: { type: 'string' },
          secret: { type: 'string', hidden: true },
          a: { type: 'string' },
          b: { type: 'string', nullable: true, default: 'x' },
        },
        controller: { mode: 'auto', search: ['secret', 'name', 'name'] },
        exclusive: [{ columns: ['a', 'b'] }],
      },
    });
    const bad = report(cli(['validate', 'udo/', '--json'], root));
    expect(bad.exitCode).toBe(1);
    const hints = Object.fromEntries(bad.errors.map((e: { path: string; hint: string }) => [e.path, e.hint]));
    expect(hints).toEqual({
      '/controller/search/0': 'Remove it from controller.search: search only text columns the API sends.',
      '/controller/search/2': 'Remove the repeat.',
      '/exclusive/0/columns/0': 'Add nullable: true to that field.',
      '/exclusive/0/columns/1': 'Remove the default from that field.',
    });

    const paging = project({ Tag: { ...tag, controller: { mode: 'auto', paginate: false, pageSize: 20 } } });
    const p = report(cli(['validate', 'udo/', '--json'], paging));
    expect(p.errors).toEqual([expect.objectContaining({ file: 'udo/Tag.udo.json', path: '/controller', hint: 'Remove pageSize, or paginate: false.' })]);

    const tenant = project({
      Note: {
        udoVersion: 1,
        resource: 'Note',
        fields: { team_id: { type: 'foreignId', nullable: true, references: 'teams.id' }, body: { type: 'text', nullable: true } },
        exclusive: [{ columns: ['body', 'team_id'] }],
      },
    });
    writeFileSync(join(tenant, 'udo', 'config.json'), JSON.stringify({ tenant: { key: 'team_id' } }));
    for (const args of [['gen', 'udo/', '--json', '--no-react-page'], ['check', 'udo/', '--json']]) {
      const r = report(cli(args, tenant));
      expect(r.exitCode).toBe(1);
      expect(r.errors).toEqual([
        expect.objectContaining({ file: 'udo/Note.udo.json', path: '/exclusive/0/columns/1', stage: 'schema', hint: expect.stringContaining("Take 'team_id' out of the group.") }),
      ]);
    }
  }, 60_000);

  // The read knobs in a batch: foreign keys inside an exclusive group order the
  // run, a fresh model extension's scope stub satisfies udo check, and a scope
  // the model does not implement is one warning that leaves the exit code 0.
  for (const backend of ['laravel', 'laravel-go', 'laravel-rust']) {
    it(`${backend}: a batch with search, an exclusive group, a scope and paginate: false generates in order and checks clean`, () => {
      const root = project({
        Berth: { udoVersion: 1, resource: 'Berth', fields: { name: { type: 'string', required: true } }, controller: { mode: 'auto', paginate: false } },
        Yard: { udoVersion: 1, resource: 'Yard', fields: { name: { type: 'string', required: true } } },
        Booking: {
          udoVersion: 1,
          resource: 'Booking',
          fields: {
            title: { type: 'string', required: true },
            berth_id: { type: 'foreignId', nullable: true, references: 'berths.id' },
            yard_id: { type: 'foreignId', nullable: true, references: 'yards.id' },
          },
          exclusive: [{ columns: ['berth_id', 'yard_id'], required: true }],
          controller: { mode: 'auto', search: ['title'], scopes: ['upcoming'] },
        },
      });
      writeFileSync(join(root, 'udo', 'config.json'), JSON.stringify({ backend, routes: { middleware: ['auth'] } }));
      if (backend === 'laravel-rust') {
        mkdirSync(join(root, 'src/routes'), { recursive: true });
        writeFileSync(join(root, 'src/routes/api.rs'), 'use laravel::prelude::*;\n\npub fn routes(route: &mut Router) {\n}\n');
      }
      const gen = report(cli(['gen', 'udo/', '--json', '--no-react-page'], root));
      expect(gen.exitCode).toBe(0);
      expect(gen.resources.map((r: { resource: string }) => r.resource)).toEqual(['Berth', 'Yard', 'Booking']);
      const scopeWarning = (w: { message: string }) => /named scope 'upcoming'/.test(w.message);
      const fresh = report(cli(['check', 'udo/', '--json'], root));
      expect(fresh.exitCode).toBe(0);
      expect(fresh.warnings.filter(scopeWarning)).toEqual([]);

      // Rename the scaffolded stub, as if the scope were never written.
      const model = { laravel: 'app/Models/Booking.php', 'laravel-go': 'models/booking.go', 'laravel-rust': 'src/models/booking.rs' }[backend]!;
      const source = readFileSync(join(root, model), 'utf8');
      const renamed = source.replace(/scopeUpcoming|UpcomingScope|upcoming_scope/g, (m) => m.replace(/upcoming/i, (u) => (u[0] === 'U' ? 'Later' : 'later')));
      expect(renamed).not.toBe(source);
      writeFileSync(join(root, model), renamed);
      const stale = report(cli(['check', 'udo/', '--json'], root));
      expect(stale.exitCode).toBe(0);
      expect(stale.warnings.filter(scopeWarning)).toHaveLength(1);
      const text = cli(['check', 'udo/'], root);
      expect(text.status).toBe(0);
      expect(text.stdout).toMatch(/! Booking: the named scope 'upcoming' has no /);
    }, 120_000);
  }

  it('relation write errors carry their JSON path and fix, and so does the refusal of a stale ownership marker', () => {
    const author = {
      udoVersion: 1,
      resource: 'Author',
      fields: { name: { type: 'string', required: true, max: 100 }, label_ids: { type: 'string', nullable: true } },
      relationships: {
        follows: { type: 'belongsToMany', model: 'Author', pivot: { table: 'author_follows', sync: ['endpoint'] } },
        labels: { type: 'belongsToMany', model: 'Label', pivot: { table: 'author_label', sync: ['payload'] } },
      },
    };
    const invalid = report(cli(['validate', 'udo', '--json'], project({ Author: author })));
    expect(invalid.exitCode).toBe(1);
    expect(invalid.errors).toContainEqual(
      expect.objectContaining({
        path: '/relationships/follows/pivot',
        hint: 'Add "foreignPivotKey" and "relatedPivotKey" to the pivot, two different columns (follower_id and followed_id).',
      }),
    );
    expect(invalid.errors).toContainEqual(expect.objectContaining({ path: '/relationships/labels/pivot/sync', hint: expect.stringContaining('Rename the relation') }));

    // A related model whose generated code predates its ownership marker: refused, nothing written,
    // reported against the relation that writes it; a batch that regenerates the model too is not.
    const note = {
      udoVersion: 1,
      resource: 'Note',
      controller: { mode: 'auto', ownedBy: 'user_id' },
      fields: { user_id: { type: 'foreignId', required: true, belongsTo: false }, title: { type: 'string', required: true, max: 100 } },
    };
    const board = {
      udoVersion: 1,
      resource: 'Board',
      fields: { name: { type: 'string', required: true, max: 100 } },
      relationships: { notes: { type: 'belongsToMany', model: 'Note', pivot: { table: 'board_note', sync: ['endpoint'] } } },
    };
    const root = project({ Note: note, Board: board });
    expect(report(cli(['gen', 'udo/Note.udo.json', '--json'], root)).exitCode).toBe(0);
    const base = join(root, 'app/Models/Generated/NoteBase.php');
    const old = readFileSync(base, 'utf8').replace(/\n    \/\*\*\n(?:     \*.*\n)*?     \*\/\n    public static function udoOwnedBy\(\): string\n    \{\n[\s\S]*?\n    \}\n/, '\n');
    expect(old).not.toContain('udoOwnedBy');
    writeFileSync(base, old);
    const refused = report(cli(['gen', 'udo/Board.udo.json', '--json'], root));
    expect(refused.exitCode).toBe(1);
    expect(refused.files).toEqual([]);
    expect(refused.errors).toEqual([
      expect.objectContaining({
        file: 'udo/Board.udo.json',
        path: '/relationships/notes',
        stage: 'generate',
        message: expect.stringContaining('Board.notes writes Note, whose resource is private to each user'),
        hint: "Run `udo gen` on Note's UDO first, then on Board's (or on both together, as a directory). Nothing was written.",
      }),
    ]);
    const batch = report(cli(['gen', 'udo', '--json'], root));
    expect(batch.exitCode).toBe(0);
    expect(readFileSync(base, 'utf8')).toContain('function udoOwnedBy(');
  }, 120_000);

  it('validate --json carries the controller and writes notes on the resource', () => {
    const root = project({ Ticket: { ...tag, resource: 'Ticket', writes: 'custom' } });
    const r = report(cli(['validate', 'udo/', '--json'], root));
    expect(r.exitCode).toBe(0);
    expect(r.resources).toEqual([
      { resource: 'Ticket', file: 'udo/Ticket.udo.json', notes: [expect.stringMatching(/^\/writes: index and show are generated and routed/)] },
    ]);
  });

  it('a JSONC syntax error carries its line and column', () => {
    const root = project({ Tag: '{ "udoVersion": 1,, }' });
    const validate = report(cli(['validate', 'udo/Tag.udo.json', '--json'], root));
    expect(validate.errors[0]).toMatchObject({ file: 'udo/Tag.udo.json', path: null, line: 1, stage: 'jsonc' });
  }, 30_000);

  it('a config error is exit 2 with a config diagnostic', () => {
    const root = project({ Tag: tag });
    writeFileSync(join(root, 'udo/config.json'), '{ "backend": "django" }');
    const gen = report(cli(['gen', 'udo', '--json'], root));
    expect(gen.exitCode).toBe(2);
    expect(gen.errors[0]).toMatchObject({ stage: 'config' });
    expect(gen.errors[0].message).toContain("Unknown backend 'django'");
  }, 30_000);

  it('a usage error is exit 2 and, with --json, one JSON report', () => {
    const root = project({ Tag: tag });
    const missing = report(cli(['gen', '--json'], root));
    expect(missing).toMatchObject({ command: 'gen', ok: false, exitCode: 2 });
    expect(missing.errors[0]).toMatchObject({ stage: 'usage', message: "missing required argument 'paths'" });
    expect(missing.errors[0].hint).toContain('udo gen --help');
    const unknown = report(cli(['gen', 'udo/', '--json', '--bogus'], root));
    expect(unknown).toMatchObject({ command: 'gen', exitCode: 2 });
    expect(unknown.errors[0].message).toContain("unknown option '--bogus'");
    const text = cli(['gen'], root);
    expect(text.status).toBe(2);
    expect(text.stderr).toContain("missing required argument 'paths'");
    expect(cli(['--version'], root).status).toBe(0);
  }, 60_000);

  it('a missing path names the file', () => {
    const root = project({ Tag: tag });
    const gen = report(cli(['gen', 'udo/Nope.udo.json', 'udo/Tag.udo.json', '--json'], root));
    expect(gen.exitCode).toBe(1);
    expect(gen.errors[0]).toMatchObject({ file: 'udo/Nope.udo.json', stage: 'read', message: 'no such file or directory' });
  }, 30_000);

  it('single and batch gen give one summary shape; gen and check warn while the API is public', () => {
    const root = project({ Tag: tag });
    const single = report(cli(['gen', 'udo/Tag.udo.json', '--json'], root));
    const batch = report(cli(['gen', 'udo/', '--json'], root));
    expect(Object.keys(single.summary)).toEqual(['resources', 'written', 'unchanged', 'skipped']);
    expect(Object.keys(batch.summary)).toEqual(Object.keys(single.summary));
    expect(batch.summary.written).toBe(0);
    const open = (r: { warnings: { message: string }[] }) => r.warnings.some((w) => w.message.startsWith('The generated API is public'));
    expect(open(single)).toBe(true);
    expect(open(batch)).toBe(true);
    expect(open(report(cli(['check', 'udo/', '--json'], root)))).toBe(true);
    writeFileSync(join(root, 'udo/config.json'), '{ "routes": { "middleware": ["auth:sanctum"] } }');
    const shut = report(cli(['gen', 'udo/', '--json'], root));
    expect(open(shut)).toBe(false);
    expect(open(report(cli(['check', 'udo/', '--json'], root)))).toBe(false);
  }, 90_000);

  it.each([
    ['laravel', '"auth:sanctum"', 'throttle:api'],
    ['laravel-go', '"auth.Via(hooks.User)"', 'middleware.Throttle{}'],
  ])('%s: the public-API warning says it once, keys on auth, and is quiet with no routes', (backend, auth, throttle) => {
    const root = project({ Tag: tag });
    const config = (middleware: string | null) =>
      writeFileSync(join(root, 'udo/config.json'), JSON.stringify({ backend, ...(middleware === null ? {} : { routes: { middleware: JSON.parse(`[${middleware}]`) } }) }));
    const messages = (r: { warnings: { message: string }[] }) => r.warnings.map((w) => w.message);
    config(null);
    const first = messages(report(cli(['gen', 'udo/Tag.udo.json', '--json'], root)));
    expect(first.filter((m) => m.startsWith('The generated API is public'))).toHaveLength(1);
    expect(first.join('\n')).not.toMatch(/outside every middleware group/);
    // A throttle is no auth.
    config(JSON.stringify(throttle));
    const throttled = messages(report(cli(['gen', 'udo/', '--json'], root)));
    expect(throttled.join('\n')).toContain(`names no auth middleware (only ${throttle})`);
    config(auth);
    expect(messages(report(cli(['gen', 'udo/', '--json'], root))).join('\n')).not.toContain('The generated API is public');
    // No resource that generates routes: nothing is public.
    config(null);
    writeFileSync(join(root, 'udo/Tag.udo.json'), JSON.stringify({ ...tag, controller: 'custom' }));
    expect(messages(report(cli(['gen', 'udo/', '--json'], root))).join('\n')).not.toContain('The generated API is public');
    expect(messages(report(cli(['check', 'udo/', '--json'], root))).join('\n')).not.toContain('The generated API is public');
  }, 120_000);

  it('plain-text validation names the file, the path and the fix', () => {
    const root = project({ Bad: { udoVersion: 1, resource: 'Bad', fields: { title: { type: 'strng' } } } });
    const result = cli(['validate', 'udo/Bad.udo.json'], root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid UDO (schema): udo/Bad.udo.json');
    expect(result.stderr).toContain('/fields/title/type: must be equal to one of the allowed values');
    expect(result.stderr).toContain('fix: Use "string".');
  }, 30_000);
});
