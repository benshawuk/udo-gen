import { join } from 'node:path';
import type { EmitHelpers, PlannedAction } from './adapter.js';
import { callArguments, closingBracket, lex, literalValue, statementEnd, type Lexed } from './migration-source.js';
import { formatStamp, nextStampTime, STAMP_LENGTH, stampTime } from './migration-stamp.js';
import { defaultTable, pascalToSnake, pluralize } from '../utils/naming.js';

/**
 * The one rule migration order has to keep, on every backend: a migration
 * runs after the migration that creates each table it references or changes.
 * Laravel, Laravel Go and Laravel Rust all run migrations in name order, so
 * the rule is about names: a create migration sorts after the create
 * migrations of the tables its foreign keys point at, and a key added later
 * (a cycle's deferred key, a `udo migrate` change) sorts after both tables.
 *
 * Every new create migration is placed by that rule (placeCreateMigration),
 * and `udo check` verifies it over the whole migrations folder
 * (orderProblems), for every migration it can read.
 *
 * What a migration creates, changes, drops and references is read from its
 * source (migration-source.ts lexes it, so comments and strings cannot fool
 * the reading), the same way for the three formats:
 *
 * - creates: `Schema::create('t'`, `schema.Create(ctx, "t"`, `.create("t"`,
 *   a rename into `t`, raw SQL `CREATE TABLE t`;
 * - changes: `Schema::table('t'`, `DB::table('t'`, `schema.Alter(ctx, "t"`,
 *   `.alter("t"`, a rename out of `t`, raw SQL `ALTER TABLE t`;
 * - drops: `Schema::drop('t'` / `dropIfExists`, `schema.Drop(ctx, "t"` /
 *   `DropIfExists`, `.drop("t"` / `.drop_if_exists`, raw SQL `DROP TABLE t`;
 * - references: `->constrained('t')` (also `table: 't'`), a `constrained()`
 *   with no table after `foreignId('team_id')` (teams) or
 *   `foreignIdFor(Team::class)` (teams), `constrained(column: 'uuid')`,
 *   `->on('t')` (PHP); `.References("t")` / `.references("t")` and a bare
 *   `.Constrained()` / `.constrained()` after a foreign id column (Go, Rust);
 *   raw SQL `REFERENCES t`.
 *
 * For a PHP migration only its `up()` counts. A table named by anything but
 * a literal (a variable, a constant, `$tableNames['roles']`, SQL built at run
 * time) cannot be read: the migration lists what it could not read in
 * `unreadable`, `udo check` warns that it could not verify it, and placement
 * refuses to re-date a migration past it.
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
  /** The directory it is in (absolute, or as given to readMigrations). */
  dir: string;
  /** The name without its extension: what the framework sorts by. */
  stem: string;
  /** The stamp, in wall-clock milliseconds (migration-stamp.ts). */
  time: number;
  creates: string[];
  alters: string[];
  /** Tables it drops (a rename out of a table included). */
  drops: string[];
  /** Tables its foreign keys point at. */
  references: string[];
  /** Whether udo-gen wrote it (`udo gen` or `udo migrate`). */
  generated: boolean;
  /** The UDO it was generated from, when it says. */
  resource: string | null;
  /** The source that runs (a PHP migration's `up()`), comments removed. */
  up: string;
  /** The whole source, comments removed (strings kept). */
  text: string;
  /** What it does to a table whose name it does not spell out, each as the code that does it. Empty when everything was read. */
  unreadable: string[];
  /** Its creates and drops (renames included), in source order. */
  events: { kind: 'create' | 'drop'; table: string }[];
}

const QUOTE = '[\'"`]';
/** A SQL table name, optionally schema-qualified and quoted (`orders`, "orders", [orders], \"orders\" in a Go or PHP string). */
const SQL_QUOTE_OPEN = '(?:\\\\?[`"\\[])?';
const SQL_QUOTE_CLOSE = '(?:\\\\?[`"\\]])?';
const SQL_IDENT = `${SQL_QUOTE_OPEN}(?:\\w+${SQL_QUOTE_CLOSE}\\.${SQL_QUOTE_OPEN})?(\\w+)${SQL_QUOTE_CLOSE}`;

/** A PHP migration's `up()` body (the whole source for another format, or a PHP file without one). */
function upPart(lexed: Lexed, ext: string): Lexed {
  if (ext !== '.php') return lexed;
  const head = /\bfunction\s+up\s*\(/.exec(lexed.mask);
  if (!head) return lexed;
  const paramsOpen = head.index + head[0].length - 1;
  const afterParams = closingBracket(lexed.mask, paramsOpen);
  const brace = lexed.mask.indexOf('{', afterParams);
  if (brace === -1) return lexed;
  const end = closingBracket(lexed.mask, brace);
  return { code: lexed.code.slice(brace, end), mask: lexed.mask.slice(brace, end) };
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** Every match of a pattern that starts outside a string literal (`inString` false) or inside one (true). */
function matches(lexed: Lexed, pattern: RegExp, inString = false): RegExpExecArray[] {
  return [...lexed.code.matchAll(pattern)].filter((m) => {
    const at = m.index ?? 0;
    const blanked = lexed.mask[at] !== lexed.code[at];
    return blanked === inString;
  });
}

/** The table a key column refers to by its name, as Laravel's `constrained()` derives it: `team_member_id` -> `team_members`. */
function tableFromColumn(column: string, key = 'id'): string {
  const base = column.endsWith(`_${key}`) ? column.slice(0, -(key.length + 1)) : column;
  return base.replace(/[A-Za-z0-9]+$/, (last) => pluralize(last));
}

/** The model a `foreignIdFor(...)` argument names: `Order::class`, `\App\Models\Order::class`, `new Order`, `Order::class` in a string. */
function modelOf(arg: string): string | null {
  const m = /^(?:new\s+)?\\?(?:[A-Za-z_]\w*\\)*([A-Z]\w*)(?:::class|\s*\(\s*\))?$/.exec(arg.trim()) ?? /^['"](?:\\?\\?[A-Za-z_]\w*\\?\\)*([A-Z]\w*)['"]$/.exec(arg.trim());
  return m ? m[1]! : null;
}

/** Split a named argument (`table: 'x'`, PHP 8) into its name and value. */
function named(arg: string): [string | null, string] {
  const m = /^([A-Za-z_]\w*)\s*:(?!:)\s*([\s\S]*)$/.exec(arg);
  return m ? [m[1]!, m[2]!] : [null, arg];
}

/** The line of code holding a position, for a message. */
function snippet(code: string, at: number): string {
  const start = code.lastIndexOf('\n', at - 1) + 1;
  const end = code.indexOf('\n', at);
  const line = code.slice(start, end === -1 ? code.length : end).trim();
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

/** Read what a migration creates, changes, drops and references from its source. */
export function describeMigration(name: string, source: string, dir = ''): MigrationInfo {
  const ext = name.slice(name.lastIndexOf('.'));
  const whole = lex(source, ext);
  const up = upPart(whole, ext);
  const unreadable: string[] = [];
  const events: { at: number; kind: 'create' | 'drop'; table: string }[] = [];
  const creates: string[] = [];
  const alters: string[] = [];
  const drops: string[] = [];
  const references: string[] = [];

  // Schema builder calls: the table is the first argument (after Go's ctx).
  const builder = /(?:\b|::|->|\.)\s*(create|table|alter|drop|dropIfExists|drop_if_exists|DropIfExists|rename)\s*\(/gi;
  for (const m of matches(up, builder)) {
    const verb = m[1]!.toLowerCase().replace(/_/g, '');
    const open = (m.index ?? 0) + m[0].length - 1;
    const args = callArguments(up, open);
    const before = up.mask.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + m[0].indexOf(m[1]!));
    const goCtx = ext === '.go' && args.length >= 2 && /^[A-Za-z_][\w.]*$/.test(args[0]!) && literalValue(args[0]!) === null;
    const tableArgs = goCtx ? args.slice(1) : args;
    const first = tableArgs[0] ?? '';
    const literal = literalValue(first);
    // Whose call is it? Only a schema builder's (or the query builder's
    // table()) counts; an unreadable argument is reported only for those.
    const schemaCall =
      ext === '.php'
        ? /\bSchema\s*::\s*(?:connection\s*\([^)]*\)\s*->\s*)?$/.test(before) || (verb === 'table' && /\bDB\s*::\s*(?:connection\s*\([^)]*\)\s*->\s*)?$/.test(before))
        : ext === '.go'
          ? /\bschema\s*\.\s*$/.test(before)
          : /\bschema\s*\(\s*\)\s*\.\s*$/.test(before);
    if (literal === null) {
      // `Model::create([...])`, a closure, nothing: not a table.
      if (schemaCall && first !== '' && !/^[[|]/.test(first)) {
        unreadable.push(snippet(up.code, m.index ?? 0));
      }
      continue;
    }
    // A Blueprint's `$table->rename('x')` / `->drop()` is not a table call; nor are other receivers' methods with a quoted argument
    // unless they read as one (`->create('t', fn ...)`).
    if (!schemaCall && /->\s*$|\.\s*$/.test(before) && !/^(create|alter|table)$/.test(verb)) continue;
    const at = m.index ?? 0;
    if (verb === 'create') {
      creates.push(literal);
      events.push({ at, kind: 'create', table: literal });
    } else if (verb === 'table' || verb === 'alter') {
      alters.push(literal);
    } else if (verb === 'drop' || verb === 'dropifexists') {
      drops.push(literal);
      events.push({ at, kind: 'drop', table: literal });
    } else if (verb === 'rename') {
      const to = literalValue(tableArgs[1] ?? '');
      if (to === null) {
        if (schemaCall) unreadable.push(snippet(up.code, at));
        continue;
      }
      alters.push(literal);
      drops.push(literal);
      creates.push(to);
      events.push({ at, kind: 'drop', table: literal }, { at: at + 1, kind: 'create', table: to });
    }
  }

  // Foreign keys, column by column: the chain from `foreignId(...)` (and the
  // rest of the foreign family) to the end of its statement.
  const column = /(?:->|\.)\s*(foreign(?:_?id(?:_?for)?|_?uuid|_?ulid)?)\s*\(/gi;
  for (const m of matches(up, column)) {
    const method = m[1]!.toLowerCase().replace(/_/g, '');
    const start = m.index ?? 0;
    const open = start + m[0].length - 1;
    const args = callArguments(up, open);
    let model: string | null = null;
    let col: string | null = literalValue(args[0] ?? '');
    if (method === 'foreignidfor') {
      model = modelOf(args[0] ?? '');
      col = literalValue(args[1] ?? '') ?? (model ? `${pascalToSnake(model)}_id` : null);
    }
    const end = statementEnd(up.mask, closingBracket(up.mask, open), ext);
    const chain: Lexed = { code: up.code.slice(start, end), mask: up.mask.slice(start, end) };
    for (const c of matches(chain, /(?:->|\.)\s*(constrained|references|on)\s*\(/gi)) {
      const what = c[1]!.toLowerCase();
      const cargs = callArguments(chain, (c.index ?? 0) + c[0].length - 1);
      if (what === 'references' && ext === '.php') continue; // PHP's references() names the column.
      if (what === 'constrained') {
        let table: string | null = null;
        let key: string | null = null;
        let opaque = false;
        cargs.forEach((arg, i) => {
          const [argName, value] = named(arg);
          const v = literalValue(value);
          const isTable = argName === 'table' || (argName === null && i === 0);
          const isColumn = argName === 'column' || (argName === null && i === 1);
          if (isTable) {
            if (v !== null) table = v;
            else if (!/^null$/i.test(value.trim())) opaque = true;
          } else if (isColumn) {
            if (v !== null) key = v;
            else if (!/^null$/i.test(value.trim())) opaque = true;
          }
        });
        if (table === null && !opaque) {
          if (model) table = defaultTable(model);
          else if (col) table = tableFromColumn(col, key ?? 'id');
          else opaque = true;
        }
        if (table !== null) references.push(table);
        else unreadable.push(snippet(up.code, start));
      } else {
        const v = literalValue(cargs[0] ?? '');
        if (v !== null) references.push(v);
        else unreadable.push(snippet(up.code, start));
      }
    }
  }
  // A key added outside such a chain (`$table->foreign(['a', 'b'])->references(...)->on('t')` is one already).
  for (const m of matches(up, ext === '.php' ? new RegExp(`->\\s*on\\s*\\(\\s*${QUOTE}(\\w+)${QUOTE}`, 'g') : new RegExp(`\\.\\s*references\\s*\\(\\s*${QUOTE}(\\w+)${QUOTE}`, 'gi'))) {
    references.push(m[1]!);
  }

  // Raw SQL, wherever a string holds it.
  const sql = (pattern: string) => matches(up, new RegExp(pattern, 'gi'), true);
  for (const m of sql(`\\bcreate\\s+(?:or\\s+replace\\s+)?(?:(?:global\\s+|local\\s+)?temp(?:orary)?\\s+|unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${SQL_IDENT}`)) {
    creates.push(m[1]!);
    events.push({ at: m.index ?? 0, kind: 'create', table: m[1]! });
  }
  for (const m of sql(`\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${SQL_IDENT}(\\s+rename\\s+to\\s+${SQL_IDENT})?`)) {
    alters.push(m[1]!);
    if (m[3]) {
      drops.push(m[1]!);
      creates.push(m[3]);
      events.push({ at: m.index ?? 0, kind: 'drop', table: m[1]! }, { at: (m.index ?? 0) + 1, kind: 'create', table: m[3] });
    }
  }
  for (const m of sql(`\\brename\\s+table\\s+${SQL_IDENT}\\s+to\\s+${SQL_IDENT}`)) {
    alters.push(m[1]!);
    drops.push(m[1]!);
    creates.push(m[2]!);
    events.push({ at: m.index ?? 0, kind: 'drop', table: m[1]! }, { at: (m.index ?? 0) + 1, kind: 'create', table: m[2]! });
  }
  for (const m of sql(`\\bdrop\\s+table\\s+(?:if\\s+exists\\s+)?${SQL_IDENT}`)) {
    drops.push(m[1]!);
    events.push({ at: m.index ?? 0, kind: 'drop', table: m[1]! });
  }
  for (const m of sql(`\\breferences\\s+${SQL_IDENT}`)) references.push(m[1]!);
  // SQL that names its table at run time: `CREATE TABLE {$t}`, `%s`, `{}`, or a string that ends there (a concatenation).
  for (const m of sql(`\\b(?:create\\s+(?:temp(?:orary)?\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?|alter\\s+table\\s+|drop\\s+table\\s+(?:if\\s+exists\\s+)?|references\\s+)`)) {
    const next = (m.index ?? 0) + m[0].length;
    const stringEnds = up.mask[next] === up.code[next] && next < up.code.length;
    if (stringEnds || /[{$%]/.test(up.code[next] ?? '')) unreadable.push(snippet(up.code, m.index ?? 0));
  }
  // A raw-SQL call whose SQL is not a literal at all.
  const rawCall =
    ext === '.php'
      ? /\bDB\s*::\s*(?:connection\s*\([^)]*\)\s*->\s*)?(?:statement|unprepared)\s*\(/g
      : ext === '.go'
        ? /\.\s*(?:Exec|ExecContext|Unprepared)\s*\(/g
        : /(?:\bsqlx\s*::\s*query(?:_as|_scalar)?|\.\s*query)\s*\(/g;
  for (const m of matches(up, rawCall)) {
    const args = callArguments(up, (m.index ?? 0) + m[0].length - 1);
    const sqlArg = ext === '.go' && args.length >= 2 ? args[1]! : (args[0] ?? '');
    if (sqlArg !== '' && !/^(?:b?r#*)?['"`]|^<<</.test(sqlArg) && !sqlArg.startsWith('|')) unreadable.push(snippet(up.code, m.index ?? 0));
  }

  const createdNet = unique(creates);
  return {
    name,
    dir,
    stem: name.slice(0, name.length - ext.length),
    time: stampTime(name) ?? 0,
    creates: createdNet,
    alters: unique(alters).filter((t) => !createdNet.includes(t)),
    drops: unique(drops),
    references: unique(references).filter((t) => !createdNet.includes(t)),
    generated: /udo-gen|`udo migrate`/.test(source),
    resource: /\bfrom the (\w+) UDO\b/.exec(source)?.[1] ?? null,
    up: up.code,
    text: whole.code,
    unreadable: unique(unreadable),
    events: events.sort((a, b) => a.at - b.at).map(({ kind, table }) => ({ kind, table })),
  };
}

const eventsOf = (m: MigrationInfo) => m.events;

const byStem = (a: MigrationInfo, b: MigrationInfo) => (a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0);

/**
 * Every stamped migration of a format in one directory or several, as this
 * run sees them, in the order the framework runs them (by name, across the
 * directories, as Laravel's migrator sorts every path it loads together).
 */
export function readMigrations(dirs: string | string[], ext: string, helpers: Pick<EmitHelpers, 'list' | 'read'>): MigrationInfo[] {
  const out: MigrationInfo[] = [];
  for (const dir of unique(typeof dirs === 'string' ? [dirs] : dirs)) {
    for (const name of helpers.list(dir)) {
      if (!name.endsWith(ext) || stampTime(name) === null) continue;
      out.push(describeMigration(name, helpers.read(join(dir, name)) ?? '', dir));
    }
  }
  return out.sort(byStem);
}

/** Whether a migration's code mentions a table's name as a quoted string at all. */
export function mentions(m: MigrationInfo, table: string): boolean {
  return new RegExp(`${QUOTE}${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${QUOTE}`).test(m.text);
}

/**
 * The tables the folder leaves in place, each with the migration that
 * created it: every create, in run order, unless a later drop removes it.
 */
export function tablesCreated(migrations: MigrationInfo[]): Map<string, MigrationInfo> {
  const out = new Map<string, MigrationInfo>();
  for (const m of migrations) {
    for (const e of eventsOf(m)) {
      if (e.kind === 'drop') out.delete(e.table);
      else out.set(e.table, m);
    }
  }
  return out;
}

/** A migration that runs before the migration creating a table it needs, or creates a table that already exists. */
export interface OrderProblem {
  migration: string;
  table: string;
  /** The migration that creates the table: later (references, alters), or earlier (creates). */
  creator: string;
  kind: 'references' | 'alters' | 'creates';
}

/** Every breach of the order rule in a folder's migrations (readMigrations order), and every table created twice with no drop between. */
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
  // A table created again while an earlier migration's copy still stands.
  const standing = new Map<string, MigrationInfo>();
  for (const m of migrations) {
    for (const e of eventsOf(m)) {
      if (e.kind === 'drop') standing.delete(e.table);
      else {
        const before = standing.get(e.table);
        if (before && before !== m) problems.push({ migration: m.name, table: e.table, creator: before.name, kind: 'creates' });
        standing.set(e.table, m);
      }
    }
  }
  return problems;
}

/** One order problem as a sentence. */
export function describeOrderProblem(p: OrderProblem, dir = MIGRATIONS_DIR): string {
  if (p.kind === 'creates') {
    return (
      `${dir}/${p.migration} creates ${p.table}, which ${dir}/${p.creator} already creates (and nothing drops in between), ` +
      'so a fresh migrate stops there ("table already exists").'
    );
  }
  return (
    `${dir}/${p.migration} ${p.kind === 'references' ? 'has a foreign key to' : 'changes'} ${p.table}, ` +
    `which ${dir}/${p.creator} creates after it (migrations run in file-name order), so a fresh migrate stops there.`
  );
}

/** The fix every order problem comes down to. */
export function orderProblemHint(p: OrderProblem, backend: string): string {
  if (p.kind === 'creates') {
    return (
      `Keep one create migration of ${p.table}. If ${p.migration} is udo-gen's and has not run, delete it` +
      `${backend === 'laravel-go' ? ' and its entry in database/migrations/migrations.go' : ''}; ` +
      `if the UDO describes a table another migration makes, describe it "typeOnly": true or move that table's create into ${p.migration}.`
    );
  }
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
  /** Other directories the framework loads migrations from (Laravel's loadMigrationsFrom), sorted with `dir` by name. */
  extraDirs?: string[];
  ext: '.php' | '.go' | '.rs';
  table: string;
  /** The tables the new create migration's foreign keys point at. */
  references: string[];
  now: Date;
  helpers: Pick<EmitHelpers, 'list' | 'read'>;
  /** The backend's name, for its fix hints. */
  backend: string;
}

/** The note every re-dating carries: why the move is safe, and the one database state in which it is not. */
export const REDATE_CAVEAT =
  'On MySQL and MariaDB a migrate that already failed on it (a foreign key to a table that did not exist yet) can have left its table behind, ' +
  'since each DDL statement commits at once: drop that half-made table before migrating again.';

/**
 * Where a new create migration for `table` goes, by the order rule:
 *
 * - nowhere, when a migration of the folder already creates the table under
 *   another name: that is refused, naming it (udo gen writes a create
 *   migration only for a table no migration creates);
 * - after the create migration of every table it references (the lower bound);
 * - before every migration that already references or changes the table (the
 *   upper bound; a child generated before its parent);
 * - with no migration of the table's waiting, simply after the newest
 *   migration (or now), as any new migration.
 *
 * Between the bounds it takes the second just before the upper bound. When no
 * second is free there (the child was dated before a table the new one needs,
 * or in the same second), the migrations waiting for the table, and every
 * migration that in turn needs one of theirs, cannot have run: each has a
 * foreign key to (or changes) a table no migration of the folder creates, so
 * they are re-dated after the new one, in their own order, and every new
 * name sorts after every name already in the folder, so no new name can be
 * an old one. That is refused when one of them is not udo-gen's, when one
 * creates a table the new one references (a foreign-key cycle between two
 * create migrations), or when a migration udo gen cannot read could create
 * the table or need a moved one (it would be moved past).
 */
export function placeCreateMigration(o: PlaceOptions): CreatePlacement {
  const dirs = [o.dir, ...(o.extraDirs ?? [])];
  const migrations = readMigrations(dirs, o.ext, o.helpers);
  const allNames = [...o.helpers.list(o.dir), ...migrations.map((m) => m.name)];
  const rel = (m: MigrationInfo) => (m.dir === o.dir || m.dir === '' ? `${MIGRATIONS_DIR}/${m.name}` : `${m.dir}/${m.name}`);
  const suffix = `_create_${o.table}_table${o.ext}`;

  // The table already exists, made under another name: a second create stops the next migrate.
  const madeBy = tablesCreated(migrations).get(o.table);
  if (madeBy) {
    throw new MigrationOrderError(
      `${rel(madeBy)} already creates ${o.table}, so udo gen writes no create migration for it (a second one stops the next migrate with "table already exists"), ` +
        'and nothing that needs the table is re-dated. ' +
        `If ${o.table} is a table the app already has, describe its UDO "typeOnly": true (frontend types only), or remove the UDO. ` +
        `If ${rel(madeBy)} has not run anywhere yet and creates only ${o.table}, rename it to ${madeBy.name.slice(0, STAMP_LENGTH)}${suffix} ` +
        `(keep its stamp${o.backend === 'laravel-go' ? ', and its Name in database/migrations/migrations.go' : ''}): udo gen then takes it as the create migration and leaves it alone.`,
    );
  }

  const parents = unique(o.references.filter((t) => t !== o.table))
    .map((table) => ({ table, creator: migrations.find((m) => m.creates.includes(table)) }))
    .filter((p): p is { table: string; creator: MigrationInfo } => p.creator !== undefined);
  const lower = Math.max(-Infinity, ...parents.map((p) => p.creator.time));
  const dependents = migrations.filter((m) => m.references.includes(o.table) || m.alters.includes(o.table));
  if (dependents.length === 0) return { name: `${formatStamp(nextStampTime(allNames, o.now))}${suffix}`, moves: [] };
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
  const cycle = parents.find((p) => moved.has(p.creator));
  if (cycle) {
    const c = cycle.creator;
    const snapshot = c.resource ? ` and udo/.snapshots/${c.resource}.snapshot.json` : '';
    const registry = o.backend === 'laravel-go' ? ` (and its entry in ${MIGRATIONS_DIR}/migrations.go)` : '';
    throw new MigrationOrderError(
      `The create migration of ${o.table} would have to run after ${rel(c)}, which creates ${cycle.table} (a table ${o.table} references), ` +
        `and before it, since it needs ${o.table}: the two create migrations form a foreign-key cycle, and no file-name order runs. ` +
        `${rel(c)} cannot have run yet (no migration creates ${o.table}). Delete it${registry}${snapshot}, then generate the cycle together ` +
        '(`udo gen udo/`): it creates both tables and adds a nullable key of the cycle in a migration of its own.',
    );
  }
  const between = `and after ${parents.map((p) => rel(p.creator)).join(', ')}, which ${parents.length === 1 ? 'creates a table' : 'create tables'} it references, and no second is free between them`;
  const foreign = [...moved].filter((m) => !m.generated || m.dir !== o.dir);
  if (foreign.length > 0) {
    throw new MigrationOrderError(
      `The create migration of ${o.table} must run before ${foreign.map(rel).join(', ')}, which ${foreign.length === 1 ? 'needs' : 'need'} it, ` +
        `${between}. udo gen re-dates only its own migrations: give ${foreign.length === 1 ? 'that file' : 'those files'} a later stamp by hand, then run udo gen again.`,
    );
  }
  // A moved migration ran if an earlier migration made what it needs (a table
  // since dropped, so no longer in the folder's tables, still existed then).
  const movedTables = new Set([...moved].flatMap((m) => m.creates));
  for (const m of moved) {
    for (const t of [...m.references, ...m.alters].filter((t) => t === o.table || movedTables.has(t))) {
      const maker = migrations.find((x) => !moved.has(x) && x.time < m.time && x.creates.includes(t));
      if (maker) {
        throw new MigrationOrderError(
          `The create migration of ${o.table} must run before ${rel(m)}, which needs ${t}, ${between}, so udo gen would re-date ${rel(m)}. ` +
            `It will not: ${rel(maker)} creates ${t} before it, so it may well have run. Re-date the migrations by hand if you are sure they have not, then run udo gen again.`,
        );
      }
    }
  }
  // What udo gen cannot read could make the table (then what waits for it may
  // have run) or need a table a moved migration creates (the move would put it
  // after a migration that needs it): either way the move is not provably safe.
  const first = Math.min(...[...moved].map((m) => m.time));
  const doubtful = migrations.filter((m) => {
    if (moved.has(m)) return false;
    if (m.unreadable.length > 0) return m.time >= first || mentions(m, o.table);
    if (m.generated) return false;
    return m.time >= first && [...movedTables].some((t) => mentions(m, t));
  });
  if (doubtful.length > 0) {
    const d = doubtful[0]!;
    const why =
      d.unreadable.length > 0
        ? `names a table udo gen cannot read (\`${d.unreadable[0]}\`)`
        : `mentions ${[...movedTables].filter((t) => mentions(d, t)).join(', ')} in a way udo gen cannot read`;
    throw new MigrationOrderError(
      `The create migration of ${o.table} must run before ${[...dependents].map(rel).join(', ')}, which ${dependents.length === 1 ? 'needs' : 'need'} it, ` +
        `${between}, so udo gen would re-date ${moved.size === 1 ? 'that migration' : 'those migrations'}. It will not: ${rel(d)} ${why}, ` +
        `so it may ${d.time >= first ? 'need a table the re-dated migrations create, and would end up before them' : `already create ${o.table}, in which case they may have run`}. ` +
        `Re-date the migrations by hand (each to a stamp after the new ${o.table} create migration, with ${parents.length === 1 ? 'its parent' : 'its parents'} before it), ` +
        'or spell out the table names in that migration, then run udo gen again.',
    );
  }

  // Every new name sorts after every name already there, the moved ones
  // included, so no new name is an old one (moveMigrations checks it too).
  let t = nextStampTime(allNames, o.now);
  const name = `${formatStamp(t)}${suffix}`;
  const moves = [...moved].sort(byStem).map((m) => {
    t += 1000;
    return { from: m.name, to: `${formatStamp(t)}${m.name.slice(STAMP_LENGTH)}` };
  });
  return { name, moves };
}

/**
 * Carry out a placement's moves through the helpers, in two phases: every
 * file is read and written under its new name first, and only then is each
 * old name removed that is not also a new one. No new name may be an old one
 * being removed, or an existing file's: that is an error, and nothing is
 * written.
 */
export function moveMigrations(dir: string, table: string, moves: MigrationMove[], helpers: EmitHelpers, artifact: string): PlannedAction[] {
  const froms = new Set(moves.map((m) => m.from));
  const tos = new Set(moves.map((m) => m.to));
  const contents = moves.map(({ from, to }) => {
    if (from === to) throw new Error(`Re-dating ${from}: its new name is its old one.`);
    if (froms.has(to)) throw new Error(`Re-dating ${from} to ${to} would write onto a migration that is being re-dated.`);
    if (helpers.read(join(dir, to)) !== null) throw new Error(`Re-dating ${from} to ${to} would overwrite an existing migration.`);
    const text = helpers.read(join(dir, from));
    if (text === null) throw new Error(`Re-dating ${from}: the file is not there.`);
    return text;
  });
  if (tos.size !== moves.length) throw new Error('Re-dating would write two migrations under one name.');
  const actions: PlannedAction[] = [];
  moves.forEach(({ from, to }, i) => {
    helpers.writeIfNeeded(join(dir, to), contents[i]!);
    actions.push({
      artifact,
      kind: 'WRITE',
      path: join(dir, to),
      contents: contents[i]!,
      reason:
        `re-dated from ${from} to run after the create migration of ${table}, which it needs ` +
        `(no migration creates ${table} yet, so it cannot have run). ${REDATE_CAVEAT}`,
    });
  });
  for (const { from, to } of moves) {
    if (tos.has(from)) continue;
    helpers.remove(join(dir, from));
    actions.push({ artifact, kind: 'DELETE', path: join(dir, from), reason: `re-dated as ${to}` });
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

/** Blueprint methods that add a column named by their first argument (lower case, underscores removed: PHP, Go and Rust alike). */
const COLUMN_TYPES = new Set(
  (
    'bigincrements biginteger binary bit boolean char datetimetz datetime date decimal double enum float foreignid foreignuuid ' +
    'foreignulid geography geometry increments integer ipaddress json jsonb longtext macaddress mediumincrements mediuminteger ' +
    'mediumtext set smallincrements smallinteger string text timetz time timestamptz timestamp tinyincrements tinyinteger tinytext ' +
    'unsignedbiginteger unsignedinteger unsignedmediuminteger unsignedsmallinteger unsignedtinyinteger unsigneddecimal ulid uuid ' +
    'year vector computed tsvector'
  ).split(' '),
);
/** Blueprint methods that add no column. */
const NO_COLUMN = new Set('index unique primary foreign fulltext spatialindex comment engine charset collation temporary after'.split(' '));

/** The columns one alter of `table` adds, read call by call from its blueprint, or why it cannot be read as only adding columns. */
function columnsAdded(lexed: Lexed, ext: string, table: string): { columns: string[]; blocked: string | null } {
  const columns: string[] = [];
  const heads = matches(lexed, /(?:\b|::|->|\.)\s*(table|alter)\s*\(/gi);
  let found = false;
  for (const head of heads) {
    const open = (head.index ?? 0) + head[0].length - 1;
    const args = callArguments(lexed, open);
    const tableArg = ext === '.go' && args.length >= 2 && literalValue(args[0]!) === null ? args[1]! : (args[0] ?? '');
    if (literalValue(tableArg) !== table) continue;
    found = true;
    const end = closingBracket(lexed.mask, open);
    const body: Lexed = { code: lexed.code.slice(open, end), mask: lexed.mask.slice(open, end) };
    const params =
      ext === '.php'
        ? [...body.mask.matchAll(/(?:function|fn)\s*\(\s*(?:[\w\\]+\s+)?\$(\w+)/g)].map((m) => `\\$${m[1]}`)
        : ext === '.go'
          ? [...body.mask.matchAll(/func\s*\(\s*(\w+)\s+\*\s*schema\.Blueprint/g)].map((m) => `\\b${m[1]}`)
          : [...body.mask.matchAll(/\|\s*(\w+)\s*(?::[^|]*)?\|/g)].map((m) => `\\b${m[1]}`);
    if (params.length === 0) return { columns, blocked: 'its blueprint could not be read' };
    for (const call of matches(body, new RegExp(`(?:${params.join('|')})\\s*(?:->|\\.)\\s*(\\w+)\\s*\\(`, 'g'))) {
      const method = call[1]!.toLowerCase().replace(/_/g, '');
      const cargs = callArguments(body, (call.index ?? 0) + call[0].length - 1);
      const first = literalValue(cargs[0] ?? '');
      if (/^(drop|rename|change)/.test(method)) return { columns, blocked: `it ${method.startsWith('drop') ? 'drops' : method.startsWith('rename') ? 'renames' : 'changes'} something` };
      if (COLUMN_TYPES.has(method)) {
        if (first === null) return { columns, blocked: `\`${snippet(body.code, call.index ?? 0)}\` names its column by something other than a literal` };
        columns.push(first);
      } else if (method === 'id') columns.push(first ?? 'id');
      else if (method === 'timestamps' || method === 'timestampstz' || method === 'nullabletimestamps') columns.push('created_at', 'updated_at');
      else if (method === 'softdeletes' || method === 'softdeletestz') columns.push(first ?? 'deleted_at');
      else if (method === 'remembertoken') columns.push('remember_token');
      else if (/morphs$/.test(method) && first !== null) columns.push(`${first}_type`, `${first}_id`);
      else if (method === 'foreignidfor') {
        const model = modelOf(cargs[0] ?? '');
        const col = literalValue(cargs[1] ?? '') ?? (model ? `${pascalToSnake(model)}_id` : null);
        if (col === null) return { columns, blocked: `\`${snippet(body.code, call.index ?? 0)}\` could not be read` };
        columns.push(col);
      } else if (!NO_COLUMN.has(method)) {
        return { columns, blocked: `\`${snippet(body.code, call.index ?? 0)}\` could not be read` };
      }
    }
  }
  if (!found) return { columns, blocked: 'it changes the table in a way udo gen cannot read' };
  return { columns, blocked: null };
}

/**
 * What the migrations after a table's create migration do to it, for
 * `--force`, which re-emits that create migration in place: the columns
 * their `up` adds (each read from a column call on the table's blueprint,
 * `$table->string('status')`, `table.String("status")`,
 * `table.string("status")`, never from any quoted word), or why the create
 * migration cannot be re-emitted at all (a later migration drops, renames or
 * changes something, does something udo gen cannot read, or is not
 * udo-gen's, so a create migration re-rendered from the UDO would make it
 * fail).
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
    const ext_ = m.name.slice(m.name.lastIndexOf('.'));
    const added = columnsAdded(upPart(lex(helpers.read(join(dir, m.name)) ?? '', ext_), ext_), ext_, table);
    if (added.blocked) return { names, blocked: `${MIGRATIONS_DIR}/${m.name} does more to ${table} than add columns (${added.blocked})` };
    for (const c of added.columns) names.add(c);
  }
  return { names, blocked: null };
}

/** One entry of Laravel Go's `migrations.All`. */
export interface GoRegistryEntry {
  name: string;
  run: string;
}

/** The `{Name: "...", Run: fn}` entries of a Go registry, in order; null when it has no `All` list. */
export function readGoRegistry(source: string): GoRegistryEntry[] | null {
  const lexed = lex(source, '.go');
  const start = /var\s+All\s*=\s*\[\]db\.Migration\s*\{/.exec(lexed.mask);
  if (!start) return null;
  const open = start.index + start[0].length - 1;
  const body = lexed.code.slice(open, closingBracket(lexed.mask, open));
  const entries: GoRegistryEntry[] = [];
  for (const m of body.matchAll(/\{\s*Name\s*:\s*"([^"]*)"\s*,\s*Run\s*:\s*([\w.]+)\s*,?\s*\}/g)) entries.push({ name: m[1]!, run: m[2]! });
  return entries;
}

/** The top-level functions a Go file defines, each with its source. */
export function goFunctions(source: string): Map<string, string> {
  const lexed = lex(source, '.go');
  const out = new Map<string, string>();
  for (const m of lexed.mask.matchAll(/^func\s+(\w+)\s*\(/gm)) {
    const paramsEnd = closingBracket(lexed.mask, (m.index ?? 0) + m[0].length - 1);
    const brace = lexed.mask.indexOf('{', paramsEnd);
    if (brace === -1) continue;
    out.set(m[1]!, source.slice(m.index ?? 0, closingBracket(lexed.mask, brace)));
  }
  return out;
}

/** What is wrong between a Go migrations folder and its `migrations.All`. */
export interface GoRegistryProblem {
  message: string;
  file: string;
  hint: string;
}

/**
 * Laravel Go runs what `migrations.All` lists, ordered by each entry's Name,
 * not the files: so the folder and the list must agree, one entry per
 * stamped file, under the file's own name (udo gen re-dates a migration by
 * renaming both together). Returns the problems, and the migrations in the
 * order the framework runs them (each read from its entry's function), for
 * the order check.
 */
export function checkGoRegistry(dir: string, helpers: Pick<EmitHelpers, 'list' | 'read'>): { problems: GoRegistryProblem[]; migrations: MigrationInfo[] | null } {
  const registryFile = join(dir, 'migrations.go');
  const source = helpers.read(registryFile);
  const files = readMigrations(dir, '.go', helpers);
  if (source === null) {
    if (files.length === 0) return { problems: [], migrations: null };
    return {
      problems: [{ message: `${MIGRATIONS_DIR}/migrations.go is missing, so none of the ${files.length} migrations there runs.`, file: `${MIGRATIONS_DIR}/migrations.go`, hint: 'Run `udo gen udo/` to write it.' }],
      migrations: null,
    };
  }
  const entries = readGoRegistry(source);
  if (entries === null) return { problems: [], migrations: null };
  const problems: GoRegistryProblem[] = [];
  const defined = new Map<string, { file: MigrationInfo; body: string }>();
  for (const file of files) {
    for (const [fn, body] of goFunctions(helpers.read(join(dir, file.name)) ?? '')) defined.set(fn, { file, body });
  }
  const registered = new Set<string>();
  const runs: MigrationInfo[] = [];
  for (const entry of entries) {
    const def = defined.get(entry.run);
    if (!def) {
      problems.push({
        message: `${MIGRATIONS_DIR}/migrations.go lists ${entry.name}, whose function ${entry.run} no stamped migration file defines, so the app does not build.`,
        file: `${MIGRATIONS_DIR}/migrations.go`,
        hint: `Restore the migration file (from version control: a database that ran it records ${entry.name}), or remove the entry if it never ran.`,
      });
      continue;
    }
    registered.add(def.file.name);
    if (entry.name !== def.file.stem) {
      problems.push({
        message: `${MIGRATIONS_DIR}/migrations.go lists ${entry.run} as ${entry.name}, but it is defined in ${def.file.name}: the Name decides the order it runs in, and udo gen re-dates a migration by its file name.`,
        file: `${MIGRATIONS_DIR}/migrations.go`,
        hint: `Give each migration a file of its own, named as its entry (${entry.name}.go).`,
      });
    }
    runs.push({ ...describeMigration(`${entry.name}.go`, def.body, dir), generated: def.file.generated, resource: def.file.resource });
  }
  for (const file of files) {
    if (!registered.has(file.name)) {
      problems.push({
        message: `${MIGRATIONS_DIR}/${file.name} is not listed in migrations.All, so it never runs.`,
        file: `${MIGRATIONS_DIR}/${file.name}`,
        hint: `Add {Name: "${file.stem}", Run: <its function>} to migrations.All in database/migrations/migrations.go, or delete the file.`,
      });
    }
  }
  return { problems, migrations: runs.sort(byStem) };
}
