import { join } from 'node:path';
import type { EmitHelpers, PlannedAction } from './adapter.js';
import { formatStamp, nextStampTime, STAMP_LENGTH, stampTime } from './migration-stamp.js';
import { pluralize } from '../utils/naming.js';

/**
 * The one rule migration order has to keep, on every backend: a migration
 * runs after the migration that creates each table it references or changes.
 * Laravel, Laravel Go and Laravel Rust all run migrations in file-name order,
 * so the rule is about names: a create migration sorts after the create
 * migrations of the tables its foreign keys point at, and a key added later
 * (a cycle's deferred key, a `udo migrate` change) sorts after both tables.
 *
 * Every new create migration is placed by that rule (placeCreateMigration),
 * and `udo check` verifies it over the whole migrations folder
 * (orderProblems), so a breach is caught whatever made it.
 *
 * What a migration creates, changes and references is read from its source,
 * the same way for the three formats: `Schema::create('t'`,
 * `schema.Create(ctx, "t"` and `.create("t"` create a table;
 * `Schema::table('t'`, `schema.Alter(ctx, "t"` and `.alter("t"` change one;
 * `->constrained('t')` / `->on('t')` (PHP) and `.References("t")` /
 * `.references("t")` (Go, Rust) reference one. For a PHP migration only its
 * `up()` counts.
 */

export const MIGRATIONS_DIR = 'database/migrations';

/** The migration file extension a backend writes, or null for one udo-gen knows no migrations of. */
export function migrationExtension(backend: string): '.php' | '.go' | '.rs' | null {
  return backend === 'laravel' ? '.php' : backend === 'laravel-go' ? '.go' : backend === 'laravel-rust' ? '.rs' : null;
}

/** What one migration file does, as far as order goes. */
export interface MigrationInfo {
  /** File name. */
  name: string;
  /** The name without its extension: what the framework sorts by. */
  stem: string;
  /** The stamp, in wall-clock milliseconds (migration-stamp.ts). */
  time: number;
  creates: string[];
  alters: string[];
  /** Tables its foreign keys point at. */
  references: string[];
  /** Whether udo-gen wrote it (`udo gen` or `udo migrate`). */
  generated: boolean;
  /** The UDO it was generated from, when it says. */
  resource: string | null;
  /** The source that runs (a PHP migration's `up()`), comments removed. */
  up: string;
}

const QUOTE = '[\'"`]';

/** The source without comments (a URL's `//` in a string survives). */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\w/])\/\/.*$/gm, '$1')
    .replace(/^\s*#.*$/gm, '');
}

/** A PHP migration's `up()` (the whole source for another format, or a PHP file without one). */
function upPart(source: string, ext: string): string {
  if (ext !== '.php') return source;
  const start = source.search(/function\s+up\s*\(/);
  if (start === -1) return source;
  const end = source.slice(start).search(/function\s+down\s*\(/);
  return end === -1 ? source.slice(start) : source.slice(start, start + end);
}

function all(re: RegExp, text: string, group = 1): string[] {
  return [...text.matchAll(re)].map((m) => m[group]!);
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** Read what a migration creates, changes and references from its source. */
export function describeMigration(name: string, source: string): MigrationInfo {
  const ext = name.slice(name.lastIndexOf('.'));
  const up = withoutComments(upPart(source, ext));
  const ctxArg = '(?:[A-Za-z_$][\\w$.]*\\s*,\\s*)?';
  const renames = [...up.matchAll(new RegExp(`\\brename\\s*\\(\\s*${ctxArg}${QUOTE}(\\w+)${QUOTE}\\s*,\\s*${QUOTE}(\\w+)${QUOTE}`, 'gi'))];
  const creates = unique([
    ...all(new RegExp(`\\bcreate\\s*\\(\\s*${ctxArg}${QUOTE}(\\w+)${QUOTE}`, 'gi'), up),
    ...renames.map((m) => m[2]!),
  ]);
  const alters = unique([
    ...all(new RegExp(`\\b(?:table|alter)\\s*\\(\\s*${ctxArg}${QUOTE}(\\w+)${QUOTE}`, 'gi'), up),
    ...renames.map((m) => m[1]!),
  ]);
  const references =
    ext === '.php'
      ? unique([
          ...all(new RegExp(`->(?:constrained|on)\\s*\\(\\s*(?:table\\s*:\\s*)?${QUOTE}(\\w+)${QUOTE}`, 'g'), up),
          // `foreignId('team_id')->constrained()` names its table by the column.
          ...all(/foreignId\(\s*['"](\w+?)_id['"]\s*\)[^;]*?->constrained\(\s*\)/g, up).map((stem) => stem.replace(/[a-z0-9]+$/, (last) => pluralize(last))),
        ])
      : unique(all(new RegExp(`\\.references\\s*\\(\\s*${QUOTE}(\\w+)${QUOTE}`, 'gi'), up));
  return {
    name,
    stem: name.slice(0, name.length - ext.length),
    time: stampTime(name) ?? 0,
    creates,
    alters: alters.filter((t) => !creates.includes(t)),
    references: references.filter((t) => !creates.includes(t)),
    generated: /udo-gen|`udo migrate`/.test(source),
    resource: /\bfrom the (\w+) UDO\b/.exec(source)?.[1] ?? null,
    up,
  };
}

/** Every stamped migration of a format in a directory, as this run sees it, in the order the framework runs them. */
export function readMigrations(dir: string, ext: string, helpers: Pick<EmitHelpers, 'list' | 'read'>): MigrationInfo[] {
  return helpers
    .list(dir)
    .filter((name) => name.endsWith(ext) && stampTime(name) !== null)
    .map((name) => describeMigration(name, helpers.read(join(dir, name)) ?? ''))
    .sort((a, b) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0));
}

/** A migration that runs before the migration creating a table it needs. */
export interface OrderProblem {
  migration: string;
  table: string;
  /** The migration that creates the table, later. */
  creator: string;
  kind: 'references' | 'alters';
}

/** Every breach of the order rule in a folder's migrations (readMigrations order). */
export function orderProblems(migrations: MigrationInfo[]): OrderProblem[] {
  const creator = new Map<string, number>();
  migrations.forEach((m, i) => {
    for (const t of m.creates) if (!creator.has(t)) creator.set(t, i);
  });
  const problems: OrderProblem[] = [];
  migrations.forEach((m, i) => {
    const needs: [string, OrderProblem['kind']][] = [
      ...m.references.map((t): [string, OrderProblem['kind']] => [t, 'references']),
      ...m.alters.filter((t) => !m.references.includes(t)).map((t): [string, OrderProblem['kind']] => [t, 'alters']),
    ];
    for (const [table, kind] of needs) {
      const at = creator.get(table);
      if (at !== undefined && at > i) problems.push({ migration: m.name, table, creator: migrations[at]!.name, kind });
    }
  });
  return problems;
}

/** One order problem as a sentence. */
export function describeOrderProblem(p: OrderProblem, dir = MIGRATIONS_DIR): string {
  return (
    `${dir}/${p.migration} ${p.kind === 'references' ? 'has a foreign key to' : 'changes'} ${p.table}, ` +
    `which ${dir}/${p.creator} creates after it (migrations run in file-name order), so a fresh migrate stops there.`
  );
}

/** The fix every order problem comes down to. */
export function orderProblemHint(p: OrderProblem, backend: string): string {
  return (
    `Neither file can have run on a database that lacks ${p.table}. Rename ${p.migration} to a stamp after ${p.creator} ` +
    `(keep the rest of the name)${backend === 'laravel-go' ? ', and its Name in database/migrations/migrations.go' : ''}, ` +
    'or delete both with their snapshots and run `udo gen udo/` again.'
  );
}

/** A create migration that cannot be placed by the order rule. */
export class MigrationOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationOrderError';
  }
}

/** A migration re-dated so it runs after a create migration it needs. */
export interface MigrationMove {
  from: string;
  to: string;
}

export interface CreatePlacement {
  /** The new create migration's file name. */
  name: string;
  /** Migrations to re-date after it, in order. */
  moves: MigrationMove[];
}

export interface PlaceOptions {
  dir: string;
  ext: '.php' | '.go' | '.rs';
  table: string;
  /** The tables the new create migration's foreign keys point at. */
  references: string[];
  now: Date;
  helpers: Pick<EmitHelpers, 'list' | 'read'>;
  /** The backend's name, for its fix hints. */
  backend: string;
}

/**
 * Where a new create migration for `table` goes, by the order rule:
 *
 * - after the create migration of every table it references (the lower bound);
 * - before every migration that already references or changes the table (the
 *   upper bound; a child generated before its parent);
 * - with no migration of the table's waiting, simply after the newest
 *   migration (or now), as any new migration.
 *
 * Between the bounds it takes the second just before the upper bound. When no
 * second is free there (the child was dated before a table the new one needs,
 * or in the same second), the migrations waiting for the table, and every
 * migration that in turn needs one of theirs, cannot have run (each has a
 * foreign key to a table no earlier migration creates), so they are re-dated
 * after the new one, in their own order. That is refused when one of them is
 * not udo-gen's, or when one creates a table the new one references (a
 * foreign-key cycle between two create migrations).
 */
export function placeCreateMigration(o: PlaceOptions): CreatePlacement {
  const names = o.helpers.list(o.dir);
  const migrations = readMigrations(o.dir, o.ext, o.helpers);
  const suffix = `_create_${o.table}_table${o.ext}`;
  const parents = unique(o.references.filter((t) => t !== o.table))
    .map((table) => ({ table, creator: migrations.find((m) => m.creates.includes(table)) }))
    .filter((p): p is { table: string; creator: MigrationInfo } => p.creator !== undefined);
  const lower = Math.max(-Infinity, ...parents.map((p) => p.creator.time));
  const dependents = migrations.filter((m) => m.references.includes(o.table) || m.alters.includes(o.table));
  if (dependents.length === 0) return { name: `${formatStamp(nextStampTime(names, o.now))}${suffix}`, moves: [] };
  const upper = Math.min(...dependents.map((m) => m.time));
  if (upper - 1000 > lower) return { name: `${formatStamp(upper - 1000)}${suffix}`, moves: [] };

  // No free second: re-date what waits for the table, and what waits for that.
  const moved = new Set(dependents);
  for (let grew = true; grew; ) {
    grew = false;
    const made = new Set([...moved].flatMap((m) => m.creates));
    for (const m of migrations) {
      if (!moved.has(m) && [...m.references, ...m.alters].some((t) => made.has(t))) {
        moved.add(m);
        grew = true;
      }
    }
  }
  const rel = (m: MigrationInfo) => `${MIGRATIONS_DIR}/${m.name}`;
  const cycle = parents.find((p) => moved.has(p.creator));
  if (cycle) {
    const c = cycle.creator;
    const snapshot = c.resource ? ` and udo/.snapshots/${c.resource}.snapshot.json` : '';
    const registry = o.backend === 'laravel-go' ? ` (and its entry in ${MIGRATIONS_DIR}/migrations.go)` : '';
    throw new MigrationOrderError(
      `The create migration of ${o.table} would have to run after ${rel(c)}, which creates ${cycle.table} (a table ${o.table} references), ` +
        `and before it, since it needs ${o.table}: the two create migrations form a foreign-key cycle, and no file-name order runs. ` +
        `${rel(c)} cannot have run yet (no earlier migration creates ${o.table}). Delete it${registry}${snapshot}, then generate the cycle together ` +
        '(`udo gen udo/`): it creates both tables and adds a nullable key of the cycle in a migration of its own.',
    );
  }
  const foreign = [...moved].filter((m) => !m.generated);
  if (foreign.length > 0) {
    throw new MigrationOrderError(
      `The create migration of ${o.table} must run before ${foreign.map(rel).join(', ')}, which ${foreign.length === 1 ? 'needs' : 'need'} it, ` +
        `and after ${parents.map((p) => rel(p.creator)).join(', ')}, which ${parents.length === 1 ? 'creates a table' : 'create tables'} it references, and no second is free between them. ` +
        `udo gen re-dates only its own migrations: give ${foreign.length === 1 ? 'that file' : 'those files'} a later stamp by hand, then run udo gen again.`,
    );
  }
  const movedNames = new Set([...moved].map((m) => m.name));
  let t = nextStampTime(
    names.filter((n) => !movedNames.has(n)),
    o.now,
  );
  const name = `${formatStamp(t)}${suffix}`;
  const moves = [...moved]
    .sort((a, b) => (a.stem < b.stem ? -1 : 1))
    .map((m) => {
      t += 1000;
      return { from: m.name, to: `${formatStamp(t)}${m.name.slice(STAMP_LENGTH)}` };
    });
  return { name, moves };
}

/** Carry out a placement's moves through the helpers: each file written under its new name and the old one removed. */
export function moveMigrations(dir: string, table: string, moves: MigrationMove[], helpers: EmitHelpers, artifact: string): PlannedAction[] {
  const actions: PlannedAction[] = [];
  for (const { from, to } of moves) {
    const contents = helpers.read(join(dir, from)) ?? '';
    helpers.writeIfNeeded(join(dir, to), contents);
    helpers.remove(join(dir, from));
    actions.push({ artifact, kind: 'DELETE', path: join(dir, from), reason: `re-dated as ${to}` });
    actions.push({
      artifact,
      kind: 'WRITE',
      path: join(dir, to),
      contents,
      reason: `re-dated from ${from} to run after the create migration of ${table}, which it needs (so it cannot have run yet)`,
    });
  }
  return actions;
}

/** The tables a document's foreign keys point at. */
export function referencedTables(fields: Record<string, { type: string; references?: string }>): string[] {
  return unique(
    Object.values(fields)
      .filter((f) => f.type === 'foreignId' && f.references)
      .map((f) => f.references!.split('.')[0]!),
  );
}

/**
 * What the migrations after a table's create migration do to it, for
 * `--force`, which re-emits that create migration in place: the quoted names
 * their `up` mentions (the columns they add), or why the create migration
 * cannot be re-emitted at all (a later migration drops, renames or changes
 * something, or is not udo-gen's, so a create migration re-rendered from the
 * UDO would make it fail).
 */
export function laterChanges(
  dir: string,
  ext: '.php' | '.go' | '.rs',
  table: string,
  createName: string,
  helpers: Pick<EmitHelpers, 'list' | 'read'>,
): { names: Set<string>; blocked: string | null } {
  const createStem = createName.slice(0, createName.length - ext.length);
  const later = readMigrations(dir, ext, helpers).filter((m) => m.stem > createStem && m.alters.includes(table));
  const names = new Set<string>();
  for (const m of later) {
    if (!m.generated) {
      return { names, blocked: `${MIGRATIONS_DIR}/${m.name} changes ${table} and is not udo-gen's` };
    }
    if (/\bdrop\w*\s*\(|\brename\w*\s*\(|\bchange\s*\(|errors\.New|abort_with|TODO/i.test(m.up)) {
      return { names, blocked: `${MIGRATIONS_DIR}/${m.name} does more to ${table} than add columns` };
    }
    for (const q of m.up.matchAll(/['"`](\w+)['"`]/g)) names.add(q[1]!);
  }
  return { names, blocked: null };
}
