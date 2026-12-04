import { join } from 'node:path';
import type { EmitHelpers, PlannedAction } from './adapter.js';
import { callArguments, closingBracket, lex, literalValue, statementEnd, type Lexed } from './migration-source.js';
import { compactStamp, formatStamp, nextStampTime, STAMP_LENGTH, stampTime } from './migration-stamp.js';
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
 *   a rename into `t`, raw SQL `CREATE TABLE t`, and the framework helpers
 *   that make their own tables (Go's `session.CreateTable(ctx)`,
 *   `queue.CreateTables`, `cache.CreateTables`; Rust's
 *   `laravel::queue::tables!()` and the like; a Go `migrations.All` entry
 *   that runs one directly);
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
 * Raw SQL is read only inside a call that runs SQL (`DB::statement`,
 * `db.Exec`, `tx.query` and the like): any other string, a column comment or
 * a log line, is not SQL whatever it says.
 *
 * For a PHP migration only its `up()` counts, with the methods of its own
 * class it calls (one it calls but does not define is unreadable). A table named by anything but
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
  /** The UDO whose create migration its header says udo-gen wrote it as (createdFor), or null. */
  createdFor: string | null;
  /** A Go migration that is only a `migrations.All` entry running a framework helper (`Run: session.CreateTable`): the registry file. */
  registryOnly?: string;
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

/** The body of a PHP method (`function name(...) {...}`) in a lexed source, or null. */
function methodBody(lexed: Lexed, name: string): Lexed | null {
  const head = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(lexed.mask);
  if (!head) return null;
  const afterParams = closingBracket(lexed.mask, head.index + head[0].length - 1);
  const brace = lexed.mask.indexOf('{', afterParams);
  if (brace === -1) return null;
  const end = closingBracket(lexed.mask, brace);
  return { code: lexed.code.slice(brace, end), mask: lexed.mask.slice(brace, end) };
}

/** Methods a PHP migration's `up()` may call that change no table (Laravel's Migration). */
const MIGRATION_METHODS = new Set(['getConnection', 'shouldRun']);

/**
 * What runs when a migration runs: a PHP migration's `up()` body, with the
 * body of every method of its own class that it calls (`$this->createTables()`,
 * `self::x()`, `static::x()`) read in after it, as many levels deep as they
 * go; the whole source for another format, or a PHP file without `up()`. A
 * method `up()` calls that the file does not define (an inherited one) is
 * reported in `unreadable`: udo gen cannot see what it does.
 */
function upPart(lexed: Lexed, ext: string): { lexed: Lexed; unreadable: string[] } {
  if (ext !== '.php') return { lexed, unreadable: [] };
  const up = methodBody(lexed, 'up');
  if (!up) return { lexed, unreadable: [] };
  const unreadable: string[] = [];
  const seen = new Set(['up']);
  let code = up.code;
  let mask = up.mask;
  for (let i = 0, parts = [up]; i < parts.length; i++) {
    const part = parts[i]!;
    for (const call of part.mask.matchAll(/(?:\$this\s*->|\b(?:self|static)\s*::)\s*(\w+)\s*\(/g)) {
      const name = call[1]!;
      if (seen.has(name) || MIGRATION_METHODS.has(name)) continue;
      seen.add(name);
      const body = methodBody(lexed, name);
      if (!body) {
        unreadable.push(snippet(part.code, call.index ?? 0));
        continue;
      }
      parts.push(body);
      code += `\n${body.code}`;
      mask += `\n${body.mask}`;
    }
  }
  return { lexed: { code, mask }, unreadable };
}

/**
 * Framework helpers that create tables of their own, by the table names they
 * use when the app's config does not rename them (SESSION_TABLE,
 * DB_QUEUE_TABLE and the like): Laravel Go's `session.CreateTable(ctx)` and
 * friends (go.laravel.com v0.1), and Laravel Rust's `laravel::queue::tables!()`
 * and friends (laravel-rust-database-macros 0.1).
 */
const HELPER_TABLES: Record<string, string[]> = {
  session: ['sessions'],
  queue: ['jobs', 'failed_jobs', 'job_batches', 'job_batch_jobs'],
  cache: ['cache', 'cache_locks'],
  feature: ['features'],
  workflow: ['workflow_runs', 'workflow_steps', 'workflow_waits', 'workflow_resumes', 'workflow_attributes'],
};
const GO_HELPER_FUNC: Record<string, string> = { session: 'CreateTable', queue: 'CreateTables', cache: 'CreateTables', feature: 'CreateTable', workflow: 'CreateTables' };

/** The tables a Go `migrations.All` entry's Run creates when it is a framework helper itself (`session.CreateTable`), or null. */
export function goHelperTables(run: string): string[] | null {
  const m = /^(\w+)\.(\w+)$/.exec(run);
  return m && GO_HELPER_FUNC[m[1]!] === m[2] ? HELPER_TABLES[m[1]!]! : null;
}

/** The tables a migration makes through framework helpers, each with the position of its call. */
function helperCreates(whole: Lexed, up: Lexed, ext: string): { at: number; table: string }[] {
  const out: { at: number; table: string }[] = [];
  if (ext === '.go') {
    // The package as the file imports it (an alias included), and by its own name.
    const alias = new Map(Object.keys(HELPER_TABLES).map((pkg) => [pkg, pkg]));
    for (const m of whole.code.matchAll(/(?:^|[\s(])(\w+)?\s*"go\.laravel\.com\/(session|queue|cache|feature|workflow)"/gm)) {
      if (m[1] && m[1] !== '_') alias.set(m[1], m[2]!);
    }
    for (const m of matches(up, /\b(\w+)\s*\.\s*(CreateTables?)\s*\(/g)) {
      const pkg = alias.get(m[1]!);
      if (pkg && GO_HELPER_FUNC[pkg] === m[2]) for (const table of HELPER_TABLES[pkg]!) out.push({ at: m.index ?? 0, table });
    }
  } else if (ext === '.rs') {
    for (const m of matches(up, /\b(session|queue|cache|feature|workflow)\s*::\s*(tables?)\s*!/g)) {
      if ((m[2] === 'table') === (m[1] === 'session' || m[1] === 'feature')) for (const table of HELPER_TABLES[m[1]!]!) out.push({ at: m.index ?? 0, table });
    }
  }
  return out;
}

/**
 * The UDO a create migration's header says udo-gen wrote it for: the header
 * comment of `udo gen`'s create migration on each backend (an older PHP one
 * named the UDO's file instead). Null for anything else: a
 * framework or hand-written migration, an alter, a pivot.
 */
export function createdForOf(source: string, ext: string, lexed: Lexed = lex(source, ext)): string | null {
  const headers = [
    /Auto-generated from the (\w+) UDO by udo-gen\./,
    /Auto-generated from udo\/(\w+)\.udo\.json by udo-gen\./,
    /Code generated by udo-gen from the (\w+) UDO\. udo gen writes this file once;/,
    /Generated once by udo-gen from the (\w+) UDO\./,
  ];
  for (const header of headers) {
    const m = header.exec(source);
    // Only in a comment: the lexer blanks comments out of `code`.
    if (m && lexed.code[m.index] !== source[m.index]) return m[1]!;
  }
  return null;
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
  const { lexed: up, unreadable } = upPart(whole, ext);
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

  // Tables a framework helper creates (Go's session.CreateTable, Rust's queue::tables!).
  for (const { at, table } of helperCreates(whole, up, ext)) {
    creates.push(table);
    events.push({ at, kind: 'create', table });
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

  // Raw SQL: the strings of a call that runs SQL (DB::statement, db.Exec,
  // tx.query and the like). Any other string (a comment(), a log line) is
  // not SQL, whatever it says.
  const rawCall =
    ext === '.php'
      ? /(?:\bDB\s*::\s*(?:connection\s*\([^)]*\)\s*->\s*)?|->\s*)(?:statement|unprepared|exec)\s*\(/g
      : ext === '.go'
        ? /\.\s*(?:Exec|ExecContext|Unprepared)\s*\(/g
        : /(?:\bsqlx\s*::\s*query(?:_as|_scalar)?|\.\s*(?:query|execute)|\b(?:raw|query)\s*!)\s*\(/g;
  const rawCalls = matches(up, rawCall);
  const spans = rawCalls.map((m) => {
    const open = (m.index ?? 0) + m[0].length - 1;
    return [open, closingBracket(up.mask, open)] as const;
  });
  const inRawCall = (at: number) => spans.some(([from, to]) => at > from && at < to);
  const sql = (pattern: string) => matches(up, new RegExp(pattern, 'gi'), true).filter((m) => inRawCall(m.index ?? 0));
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
  for (const m of rawCalls) {
    // Rust's `.execute()` runs the query before it: its SQL is that call's.
    if (ext === '.rs' && /^\.\s*execute/.test(m[0])) continue;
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
    createdFor: createdForOf(source, ext, whole),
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
    const files = new Set<string>();
    for (const name of helpers.list(dir)) {
      if (!name.endsWith(ext) || stampTime(name) === null) continue;
      files.add(name);
      out.push(describeMigration(name, helpers.read(join(dir, name)) ?? '', dir));
    }
    if (ext === '.go') out.push(...goRegistryHelpers(dir, files, helpers));
  }
  return out.sort(byStem);
}

/**
 * The Go `migrations.All` entries that run a framework helper directly
 * (`{Name: "..._create_sessions_table", Run: session.CreateTable}`, as
 * go.laravel.com documents), each as a migration with no file of its own.
 */
function goRegistryHelpers(dir: string, files: Set<string>, helpers: Pick<EmitHelpers, 'read'>): MigrationInfo[] {
  const registry = join(dir, 'migrations.go');
  const source = helpers.read(registry);
  if (source === null) return [];
  const out: MigrationInfo[] = [];
  for (const entry of readGoRegistry(source) ?? []) {
    const tables = goHelperTables(entry.run);
    if (!tables || files.has(`${entry.name}.go`) || stampTime(`${entry.name}.go`) === null) continue;
    out.push({
      ...describeMigration(`${entry.name}.go`, '', dir),
      creates: tables,
      events: tables.map((table) => ({ kind: 'create' as const, table })),
      registryOnly: registry,
    });
  }
  return out;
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

/**
 * Why a migration that creates a resource's table is not that resource's own
 * create migration from udo gen, or null when it is: its header says udo-gen
 * wrote it for this UDO, and it creates only this table, all of it read.
 * udo gen re-emits (under --force) only its own; anything else (the
 * framework's `create_users_table`, which also makes `sessions`; a
 * hand-written migration; another UDO's) is left exactly as it is.
 */
export function notOwnCreate(m: MigrationInfo, resource: string, table: string): string | null {
  const others = m.creates.filter((t) => t !== table);
  if (m.createdFor === null) {
    return `udo-gen did not write it (it is the framework's or hand-written${others.length > 0 ? `, and it also creates ${others.join(', ')}` : ''})`;
  }
  if (m.createdFor !== resource) return `udo-gen wrote it for the ${m.createdFor} UDO, not ${resource}`;
  if (others.length > 0) return `it also creates ${others.join(', ')}`;
  if (!m.creates.includes(table)) return `udo gen cannot read it as creating ${table}`;
  if (m.unreadable.length > 0 || m.drops.length > 0) return 'it has been changed by hand';
  return null;
}

/**
 * The ways out when a table's create migration is not the resource's own from
 * udo gen (the framework's, hand-written). `udoFile` names the UDO to change
 * (udo check knows it; gen names it in its report).
 */
export function notOwnHint(table: string, file: string, backend: string, udoFile?: string): string {
  const registry = backend === 'laravel-go' ? ', and its entry in database/migrations/migrations.go' : '';
  const where = udoFile ? ` in ${udoFile}` : '';
  return (
    `If ${table} is a table the app or its framework already has (a new app's users, sessions, jobs or cache tables included), describe the UDO "typeOnly": true ` +
    `(frontend types only${udoFile ? `: set it in ${udoFile}` : ''}), and add any column it lacks with a migration of your own that alters the table, never a second create. ` +
    `To give the resource a table of its own instead, set its "table" to another name${where} (a job board's Job: "table": "job_posts"). ` +
    `Only if ${file} is a migration of yours that has not run anywhere, and you want udo gen to write the create migration of ${table}: ` +
    `delete it${registry} (moving any other table it creates into a migration of its own) and run udo gen again.`
  );
}

/**
 * Whether a create migration that notOwnCreate turns down is still the
 * resource's own from udo gen, edited by hand since (its header says udo-gen
 * wrote it for this UDO): udo gen skips it, as any create migration that
 * exists, rather than refusing the run.
 */
export function ownChangedByHand(m: MigrationInfo, resource: string): boolean {
  return m.createdFor === resource;
}

/** What to do about the resource's own create migration that has been changed by hand. */
export function changedByHandHint(table: string, file: string): string {
  return (
    `udo gen leaves ${file} exactly as it is, and will not re-emit it under --force either. Change ${table} from now on with \`udo migrate\`, which writes a new migration. ` +
    `Only if ${file} has not run anywhere and you want udo gen to write it afresh: undo the edits, or delete it, and run udo gen again.`
  );
}

/** A create migration that cannot be placed by the order rule. */
export class MigrationOrderError extends Error {
  /** The UDO whose create migration it is about, once known (emitCreateMigration sets it). */
  resource: string | null = null;
  /**
   * @param problem What is wrong, without the fix.
   * @param hint The way out; the message is the problem followed by it.
   * @param file The migration it is about, relative to the project root, when one is.
   */
  constructor(
    readonly problem: string,
    readonly hint: string | null = null,
    readonly file: string | null = null,
  ) {
    super(hint ? `${problem} ${hint}` : problem);
    this.name = 'MigrationOrderError';
  }
}

/** The order rule's refusal when a migration under another name already creates the table. */
export class TableAlreadyCreatedError extends MigrationOrderError {
  constructor(problem: string, hint: string, file: string) {
    super(problem, hint, file);
    this.name = 'TableAlreadyCreatedError';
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
  /** The database the app migrates (databaseOf); unknown when not given. */
  database?: DatabaseKind;
}

/** Whether the app's database is SQLite, as far as its config says, and where it says so. */
export interface DatabaseKind {
  /** True for SQLite, false for another database, null when the config does not say. */
  sqlite: boolean | null;
  /** Where that was read (`DB_CONNECTION=sqlite in .env`), for messages. */
  said: string | null;
}

/** A `.env` file's values (no interpolation; quotes and trailing comments removed). */
function envValues(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    const quoted = /^(['"])(.*)\1/.exec(value);
    value = quoted ? quoted[2]! : value.replace(/\s+#.*$/, '');
    out.set(m[1]!, value);
  }
  return out;
}

/**
 * The database an app migrates, read from its config: SQLite matters, since
 * it accepts a foreign key to a table that does not exist yet, so a
 * migration dated before its parent can have run there (Laravel's default
 * for a new app: `DB_CONNECTION=sqlite`, and `env('DB_CONNECTION', 'sqlite')`
 * in config/database.php).
 *
 * - `.env` (or `.env.example` when there is none): `DB_CONNECTION`, or the
 *   scheme of `DB_URL` / `DATABASE_URL` (Laravel Go and Rust);
 * - Laravel: else config/database.php's default, else Laravel's own default
 *   (sqlite) when the project is a Laravel app (it has `artisan`);
 * - else unknown.
 */
export function databaseOf(root: string, backend: string, helpers: Pick<EmitHelpers, 'read'>): DatabaseKind {
  for (const file of ['.env', '.env.example']) {
    const source = helpers.read(join(root, file));
    if (source === null) continue;
    const env = envValues(source);
    const connection = env.get('DB_CONNECTION');
    if (connection) return { sqlite: /^sqlite/i.test(connection), said: `DB_CONNECTION=${connection} in ${file}` };
    for (const key of ['DB_URL', 'DATABASE_URL']) {
      const url = env.get(key);
      const scheme = url ? /^([a-z0-9+]+):/i.exec(url)?.[1] : undefined;
      if (scheme) return { sqlite: /^sqlite/i.test(scheme), said: `${key}=${scheme}:... in ${file}` };
    }
    break;
  }
  if (backend !== 'laravel') return { sqlite: null, said: null };
  const config = helpers.read(join(root, 'config/database.php'));
  const fallback = config === null ? null : /['"]default['"]\s*=>\s*(?:env\s*\(\s*['"]DB_CONNECTION['"]\s*,\s*)?['"](\w+)['"]/.exec(config);
  if (fallback) return { sqlite: fallback[1] === 'sqlite', said: `config/database.php's default connection (${fallback[1]})` };
  if (config === null && helpers.read(join(root, 'artisan')) !== null) return { sqlite: true, said: "Laravel's default connection (sqlite: no DB_CONNECTION in .env)" };
  return { sqlite: null, said: null };
}

/** How to rebuild a development database on a backend. */
const freshCommand = (backend: string) =>
  backend === 'laravel' ? '`php artisan migrate:fresh`' : backend === 'laravel-go' ? '`go run . migrate:fresh`' : '`cargo run -- migrate:fresh`';

/**
 * The note a re-dated migration carries: why the move is safe, and the
 * database states in which it is not, for what the migration is: a create
 * can leave its table behind half made, an alter only what it added (never
 * a reason to drop the table it changes).
 */
export function redateCaveat(m: MigrationInfo, source: string, backend: string, database: DatabaseKind = { sqlite: null, said: null }): string {
  let mysql: string;
  if (m.creates.length > 0) {
    const tables = m.creates.join(', ');
    mysql =
      `On MySQL and MariaDB, which commit each DDL statement at once, a migrate that already stopped on it (a foreign key to a table that did not exist yet) ` +
      `can have left ${tables} behind, half made and empty: drop ${m.creates.length === 1 ? 'that table' : 'those tables'} before migrating again.`;
  } else {
    const ext = m.name.slice(m.name.lastIndexOf('.'));
    const added = m.alters.flatMap((t) => columnsAdded(upPart(lex(source, ext), ext).lexed, ext, t).columns.map((c) => `${t}.${c}`));
    const what = added.length > 0 ? `${added.length === 1 ? 'the column' : 'the columns'} it adds (${added.join(', ')})` : 'what it adds';
    mysql =
      `On MySQL and MariaDB, which commit each DDL statement at once, a migrate that already stopped on it can have left ${what} behind: ` +
      `drop ${added.length === 1 ? 'that column' : 'those'} before migrating again, never the table ${m.alters.join(', ')} itself, which keeps its rows.`;
  }
  const sqlite =
    database.sqlite === false
      ? ''
      : ` On SQLite, which accepts a foreign key to a table that does not exist yet, it can have run: then the next migrate stops on it (table or column already there), so rebuild that development database with ${freshCommand(backend)}.`;
  return mysql + sqlite;
}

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
    throw new TableAlreadyCreatedError(
      `${rel(madeBy)} already creates ${o.table}, so udo gen writes no create migration for it (a second one stops the next migrate with "table already exists"), ` +
        'and nothing that needs the table is re-dated.',
      `--force does not change that. ${notOwnHint(o.table, rel(madeBy), o.backend)}`,
      rel(madeBy),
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
        `and before it, since it needs ${o.table}: the two create migrations form a foreign-key cycle, and no file-name order runs.`,
      `${rel(c)} cannot have run yet (no migration creates ${o.table}). Delete it${registry}${snapshot}, then generate the cycle together ` +
        '(`udo gen udo/`): it creates both tables and adds a nullable key of the cycle in a migration of its own.',
      rel(c),
    );
  }
  const between = `and after ${parents.map((p) => rel(p.creator)).join(', ')}, which ${parents.length === 1 ? 'creates a table' : 'create tables'} it references, and no second is free between them`;
  /** The by-hand fix: the waiting migrations re-dated after the parents, so udo gen finds a free second between. */
  const byHand =
    `give ${moved.size === 1 ? `${rel([...moved][0]!)} a stamp` : `${[...moved].map(rel).join(', ')} stamps (in that order)`} at least two seconds after ` +
    `${parents.length === 1 ? rel(parents[0]!.creator) : `${parents.map((p) => rel(p.creator)).join(' and ')}`} by hand ` +
    `(keep the rest of each name${o.backend === 'laravel-go' ? ', and rename its Name in database/migrations/migrations.go with it' : ''})`;
  const foreign = [...moved].filter((m) => !m.generated || m.dir !== o.dir);
  if (foreign.length > 0) {
    throw new MigrationOrderError(
      `The create migration of ${o.table} must run before ${foreign.map(rel).join(', ')}, which ${foreign.length === 1 ? 'needs' : 'need'} it, ` +
        `${between}.`,
      `udo gen re-dates only its own migrations: give ${foreign.length === 1 ? 'that file' : 'those files'} a later stamp by hand, then run udo gen again.`,
      rel(foreign[0]!),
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
            `It will not: ${rel(maker)} creates ${t} before it, so it may well have run.`,
          `If you are sure no database has run it, ${byHand}, then run udo gen again: it dates the ${o.table} create migration between them.`,
          rel(m),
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
        `so it may ${d.time >= first ? 'need a table the re-dated migrations create, and would end up before them' : `already create ${o.table}, in which case they may have run`}.`,
      `Spell out the table names in that migration, or ${byHand}, then run udo gen again: it dates the ${o.table} create migration between them.`,
      rel(d),
    );
  }

  // On SQLite a foreign key to a missing table is accepted, so what waits
  // for the table may well have run: re-dating it would stop the next migrate.
  if (o.database?.sqlite === true) {
    throw new MigrationOrderError(
      `The create migration of ${o.table} must run before ${[...dependents].map(rel).join(', ')}, which ${dependents.length === 1 ? 'needs' : 'need'} it, ` +
        `${between}, so udo gen would re-date ${moved.size === 1 ? 'that migration' : 'those migrations'}. It will not: the app's database is SQLite (${o.database.said}), ` +
        `which accepts a foreign key to a table that does not exist yet, so ${moved.size === 1 ? 'it' : 'they'} may well have run already, and a re-dated copy would stop the next migrate.`,
      `${byHand.charAt(0).toUpperCase()}${byHand.slice(1)}, then run udo gen again: it dates the ${o.table} create migration between them. ` +
        `A development database that has run them then needs rebuilding (${freshCommand(o.backend)}).`,
      rel([...moved][0]!),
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
export function moveMigrations(
  dir: string,
  table: string,
  moves: MigrationMove[],
  helpers: EmitHelpers,
  artifact: string,
  backend = '',
  database: DatabaseKind = { sqlite: null, said: null },
): PlannedAction[] {
  const froms = new Set(moves.map((m) => m.from));
  const tos = new Set(moves.map((m) => m.to));
  const contents = moves.map(({ from, to }) => {
    if (from === to) throw new Error(`Re-dating ${from}: its new name is its old one.`);
    if (froms.has(to)) throw new Error(`Re-dating ${from} to ${to} would write onto a migration that is being re-dated.`);
    if (helpers.read(join(dir, to)) !== null) throw new Error(`Re-dating ${from} to ${to} would overwrite an existing migration.`);
    const text = helpers.read(join(dir, from));
    if (text === null) throw new Error(`Re-dating ${from}: the file is not there.`);
    return { text, renamed: from.endsWith('.go') ? redateGoFunctions(text, from, to) : text };
  });
  if (tos.size !== moves.length) throw new Error('Re-dating would write two migrations under one name.');
  const actions: PlannedAction[] = [];
  moves.forEach(({ from, to }, i) => {
    const { text, renamed } = contents[i]!;
    helpers.writeIfNeeded(join(dir, to), renamed);
    const stamped = renamed !== text ? ' (its function renamed with the new stamp)' : '';
    actions.push({
      artifact,
      kind: 'WRITE',
      path: join(dir, to),
      contents: renamed,
      reason:
        `re-dated from ${from}${stamped} to run after the create migration of ${table}, which it needs ` +
        `(no migration creates ${table} yet, so on PostgreSQL, MySQL and MariaDB it cannot have run). ${redateCaveat(describeMigration(from, text, dir), text, backend, database)}`,
    });
  });
  for (const { from, to } of moves) {
    if (tos.has(from)) continue;
    helpers.remove(join(dir, from));
    actions.push({ artifact, kind: 'DELETE', path: join(dir, from), reason: `re-dated as ${to}` });
  }
  return actions;
}

/** A re-dated Go migration with every function named by its old stamp renamed by its new one. */
export function redateGoFunctions(source: string, from: string, to: string): string {
  const old = compactStamp(from);
  const next = compactStamp(to);
  return source.replace(new RegExp(`\\b(func\\s+[A-Za-z_]\\w*?)${old}\\b`, 'g'), `$1${next}`);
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
    const added = columnsAdded(upPart(lex(helpers.read(join(dir, m.name)) ?? '', ext_), ext_).lexed, ext_, table);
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
    if (file.registryOnly) continue;
    for (const [fn, body] of goFunctions(helpers.read(join(dir, file.name)) ?? '')) defined.set(fn, { file, body });
  }
  const registered = new Set<string>();
  const runs: MigrationInfo[] = [];
  for (const entry of entries) {
    const def = defined.get(entry.run);
    const helper = def ? undefined : files.find((f) => f.registryOnly && f.stem === entry.name);
    if (helper) {
      // A framework helper run straight from the registry (`Run: session.CreateTable`).
      runs.push(helper);
      continue;
    }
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
    runs.push({ ...describeMigration(`${entry.name}.go`, def.body, dir), generated: def.file.generated, resource: def.file.resource, createdFor: def.file.createdFor });
  }
  for (const file of files) {
    if (!file.registryOnly && !registered.has(file.name)) {
      problems.push({
        message: `${MIGRATIONS_DIR}/${file.name} is not listed in migrations.All, so it never runs.`,
        file: `${MIGRATIONS_DIR}/${file.name}`,
        hint: `Add {Name: "${file.stem}", Run: <its function>} to migrations.All in database/migrations/migrations.go, or delete the file.`,
      });
    }
  }
  return { problems, migrations: runs.sort(byStem) };
}
