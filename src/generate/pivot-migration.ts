import { existsSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { UdoDocument } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import { pivotSpecs, type PivotSpec } from '../utils/pivot.js';
import type { ArtifactContext, EmitHelpers, PlannedAction } from './adapter.js';
import { describeMigration, laterChanges } from './migration-order.js';
import { formatStamp, nextStampTime, stampTime } from './migration-stamp.js';

/**
 * The create-once pivot migration every backend writes for a belongsToMany
 * (docs/specs/01-pivot-tables.md): the two keys as cascading foreign ids, the
 * declared pivot columns, the timestamps when declared and an explicitly
 * named unique index on the pair. Only the file format differs per backend;
 * when to write it, and under which name, is decided here.
 *
 * A pivot table can only be created once both tables it points at exist, so
 * its migration is written by the first `udo gen` run that finds a create
 * migration for both, stamped one second after the later of the two (and on
 * past any migration already at that second): the stamp follows from the
 * endpoints, never from the order the UDOs were generated in. When either
 * table's create migration is new in the run (written, or re-dated, by it),
 * the pivot is dated after every migration instead, as any new migration: a
 * new table's create can be dated before migrations that already exist (a
 * parent placed before its child), and a pivot has no dependents, so last
 * is always safe. Every run
 * considers its own UDO's relations and those of every UDO snapshot in
 * udo/.snapshots, so generating the second endpoint writes the pivot even
 * when only the first declares the relation. When both sides declare it, the
 * first run to find both endpoints writes it and the second finds it there.
 *
 * udo-gen wrote no pivot migrations before, so an existing app's pivot
 * tables were all made some other way, and a second `create table` for one
 * stops the app's next deploy. Every migration directory the backend loads
 * (subfolders included) is read, and nothing is written when:
 *
 * - the pivot says `migration: false`, or the model is related to itself;
 * - a UDO owns the table as a resource;
 * - a migration creates the table: named `_create_{table}_table`, or any
 *   `create(` call whose first argument (after Go's `ctx`) is the quoted
 *   table, whatever its receiver, a rename into the table, or a raw
 *   `CREATE TABLE`;
 * - unless the UDO says `migration: true`: a migration mentions the quoted
 *   table at all (a name held in a variable or constant), or the pivot would
 *   be dated before the newest migration the app already has, which only
 *   happens when both tables are old and the app has moved on since (a fresh
 *   project writes the pivot in the same run as its later table, and a table
 *   new in the run dates the pivot last). Either way
 *   the plan says so and names both choices.
 */
export interface PivotMigrationFormat {
  /** The artifact name in plans: `pivot-migration`, `go-pivot-migration`, `rust-pivot-migration`. */
  artifact: string;
  /** The migration file extension, with its dot. */
  ext: '.php' | '.go' | '.rs';
  /** Directories the framework also loads migrations from, beyond database/migrations (absolute). */
  directories?(ctx: ArtifactContext, helpers: EmitHelpers): string[];
  render(
    spec: PivotSpec,
    ctx: ArtifactContext,
  ): { contents: string; warning?: string } | Promise<{ contents: string; warning?: string }>;
  /** Any registry the framework needs patched for the new file (Go's migrations.All). */
  register?(ctx: ArtifactContext, helpers: EmitHelpers, file: string, spec: PivotSpec): PlannedAction | null;
}

const stampOf = formatStamp;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const QUOTE = '[\'"`]';

/**
 * Whether a migration's source creates `table`, on any of the three
 * backends, read as the order rule reads it (migration-order.ts): a
 * `create(` call whose first argument, after an optional context (Go's
 * `ctx`), is the quoted table, whatever its receiver and spacing
 * (`Schema::connection('x')->create( 't'`, `schema.Create(ctx, "t"`,
 * `.create("t"`); a rename into the table; or raw SQL in a string that
 * creates or renames into it.
 */
export function createsTable(source: string, table: string, ext: string = '.php'): boolean {
  return describeMigration(`x${ext}`, source).creates.includes(table);
}

/** Whether a migration's source mentions the quoted table at all: a name it may create through a variable. */
export function mentionsTable(source: string, table: string): boolean {
  return new RegExp(`${QUOTE}${escape(table)}${QUOTE}`).test(source);
}

/** Directories never read for migrations, however deep they sit. */
const SKIPPED_DIRS = new Set(['vendor', 'node_modules', 'target', '.git']);

interface MigrationFile {
  /** Absolute path. */
  path: string;
  /** File name. */
  name: string;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Every migration file of the backend, in database/migrations and the format's own directories, subfolders included. */
function migrationFiles(dirs: string[], ext: string, helpers: EmitHelpers): MigrationFile[] {
  const out = new Map<string, MigrationFile>();
  const walk = (dir: string, depth: number) => {
    for (const name of helpers.list(dir)) {
      const path = join(dir, name);
      if (isDirectory(path)) {
        if (depth < 6 && !SKIPPED_DIRS.has(name)) walk(path, depth + 1);
      } else if (name.endsWith(ext)) {
        out.set(path, { path, name });
      }
    }
  };
  for (const dir of new Set(dirs)) walk(dir, 0);
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** One pivot a run considers, and what both sides of the relation say about it. */
interface Candidate {
  spec: PivotSpec;
  own: boolean;
  /** Set when both sides declare columns or timestamps and they differ. */
  differs?: string;
  /** Set when the two sides name the pivot's keys other than as each other's mirror image. */
  keys?: string;
}

function describeColumns(spec: PivotSpec): Map<string, string> {
  const out = new Map(spec.columns.map(([name, field]) => [name, JSON.stringify(field)]));
  if (spec.timestamps) out.set('timestamps', 'true');
  return out;
}

/** How two extended declarations of one pivot differ, or null when they agree. */
function difference(a: PivotSpec, b: PivotSpec): string | null {
  const left = describeColumns(a);
  const right = describeColumns(b);
  const only = (x: Map<string, string>, y: Map<string, string>) => [...x.keys()].filter((k) => !y.has(k));
  const changed = [...left.keys()].filter((k) => right.has(k) && right.get(k) !== left.get(k));
  const parts = [
    only(left, right).length > 0 ? `only ${a.owner}.${a.relation} declares ${only(left, right).join(', ')}` : '',
    only(right, left).length > 0 ? `only ${b.owner}.${b.relation} declares ${only(right, left).join(', ')}` : '',
    changed.length > 0 ? `they declare ${changed.join(', ')} differently` : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('; ') : null;
}

/** The pivots a run considers: its own UDO's first, then every other snapshot's, each table once. */
function candidates(ctx: ArtifactContext, docs: UdoDocument[]): Candidate[] {
  const out: Candidate[] = [];
  const add = (doc: UdoDocument, own: boolean) => {
    if (doc.typeOnly === true) return;
    for (const spec of pivotSpecs(doc)) {
      const seen = out.find((c) => c.spec.table === spec.table);
      if (!seen) {
        out.push({ spec: { ...spec }, own });
        continue;
      }
      // Both sides declare the table. A `migration: false` on either side
      // opts it out and a `migration: true` on either confirms it; the side
      // that declares columns decides what it holds, whichever is generated
      // first, and two sides that both declare columns must agree.
      // Each side names its own key first: the other side must name the same two, swapped.
      if (spec.owner !== seen.spec.owner && (spec.ownKey !== seen.spec.relatedKey || spec.relatedKey !== seen.spec.ownKey)) {
        seen.keys ??=
          `${seen.spec.owner}.${seen.spec.relation} names its keys ${seen.spec.ownKey}, ${seen.spec.relatedKey} and ` +
          `${spec.owner}.${spec.relation} names them ${spec.ownKey}, ${spec.relatedKey}, but each side names its own key first, ` +
          `so the two must be the same pair swapped (to match ${seen.spec.owner}.${seen.spec.relation}, ${spec.owner}.${spec.relation} ` +
          `would say "foreignPivotKey": "${seen.spec.relatedKey}", "relatedPivotKey": "${seen.spec.ownKey}"); ` +
          `as they are, one side's relation loads columns ${spec.table} does not have.`;
      }
      const migration = seen.spec.migration && spec.migration;
      const migrationDeclared = seen.spec.migrationDeclared || spec.migrationDeclared;
      if (seen.spec.extended && spec.extended) seen.differs ??= difference(seen.spec, spec) ?? undefined;
      else if (!seen.spec.extended && spec.extended) seen.spec = { ...spec };
      seen.spec.migration = migration;
      seen.spec.migrationDeclared = migrationDeclared;
    }
  };
  add(ctx.doc, true);
  for (const doc of docs) if (doc.resource !== ctx.doc.resource) add(doc, false);
  return out;
}

function snapshots(ctx: ArtifactContext, helpers: EmitHelpers): UdoDocument[] {
  const dir = join(ctx.root, 'udo', '.snapshots');
  const docs: UdoDocument[] = [];
  for (const name of helpers.list(dir)) {
    if (!name.endsWith('.snapshot.json')) continue;
    try {
      const doc = JSON.parse(helpers.read(join(dir, name)) ?? '') as UdoDocument;
      if (doc && typeof doc.resource === 'string' && doc.fields) docs.push(doc);
    } catch {
      // A snapshot that does not parse owns nothing and declares nothing.
    }
  }
  return docs;
}

/** The two choices every pivot that udo gen will not decide on its own comes down to. */
function choices(spec: PivotSpec): string {
  return (
    `If ${spec.table} already exists, set "migration": false on the pivot of ${spec.owner}.${spec.relation} ` +
    `(pivotOwnedElsewhere() in a PUDO, GUDO or RUDO); if it does not, set "migration": true ` +
    `(pivotMigration()) and the next udo gen writes it.`
  );
}

/** The declared pivot columns (and timestamps) that no migration of the table adds. */
function missingColumns(spec: PivotSpec, sources: string[]): string[] {
  const has = (pattern: RegExp) => sources.some((s) => pattern.test(s));
  const missing = spec.columns.map(([name]) => name).filter((name) => !has(new RegExp(`${QUOTE}${escape(name)}${QUOTE}`)));
  if (spec.timestamps && !has(/\btimestamps\s*\(|['"`]created_at['"`]/i)) missing.push('timestamps');
  return missing;
}

export async function planPivotMigrations(
  ctx: ArtifactContext,
  helpers: EmitHelpers,
  format: PivotMigrationFormat,
): Promise<PlannedAction[]> {
  const dir = join(ctx.root, 'database/migrations');
  const dirs = [dir, ...(format.directories?.(ctx, helpers) ?? [])];
  const actions: PlannedAction[] = [];
  const docs = snapshots(ctx, helpers);
  const owned = new Map(docs.map((doc) => [doc.table ?? defaultTable(doc.resource), doc.resource]));
  owned.set(ctx.doc.table ?? defaultTable(ctx.doc.resource), ctx.doc.resource);
  // Each model's table as its UDO names it; the default only for a model no UDO describes.
  const tables = new Map(docs.map((doc) => [doc.resource, doc.table ?? defaultTable(doc.resource)]));
  tables.set(ctx.doc.resource, ctx.doc.table ?? defaultTable(ctx.doc.resource));
  const rel = (path: string) => relative(ctx.root, path);
  const read = new Map<string, string>();
  const source = (file: MigrationFile): string => {
    let text = read.get(file.path);
    if (text === undefined) read.set(file.path, (text = helpers.read(file.path) ?? ''));
    return text;
  };

  for (const { spec: declared, own, differs, keys } of candidates(ctx, docs)) {
    const spec: PivotSpec = { ...declared, relatedTable: tables.get(declared.model) ?? declared.relatedTable };
    const files = migrationFiles(dirs, format.ext, helpers);
    const named = (table: string) => files.find((f) => f.name.endsWith(`_create_${table}_table${format.ext}`)) ?? null;
    const creator = (table: string) => named(table) ?? files.find((f) => createsTable(source(f), table, format.ext)) ?? null;
    const both =
      [
        differs
          ? `${spec.table}: both sides of the relation declare pivot columns, and ${differs}. Declare the columns on one side and a bare pivot on the other; the migration holds one side's.`
          : '',
        keys ? `${spec.table}: ${keys}` : '',
      ]
        .filter(Boolean)
        .join(' ') || undefined;
    const skip = (kind: PlannedAction['kind'], path: string, reason: string, warning?: string) => {
      const said = [warning, both].filter(Boolean).join(' ');
      if (own) actions.push({ artifact: format.artifact, kind, path, reason, ...(said ? { warning: said } : {}) });
    };
    /** A warning for each declared column the migrations that make the table do not add. */
    const lacking = (found: MigrationFile): string | undefined => {
      if (!spec.extended) return undefined;
      const sources = [source(found), ...files.filter((f) => f !== found && mentionsTable(source(f), spec.table)).map(source)];
      const missing = missingColumns(spec, sources);
      if (missing.length === 0) return undefined;
      return (
        `${spec.owner}.${spec.relation} declares pivot ${missing.length === 1 ? 'column' : 'columns'} ${missing.join(', ')}, ` +
        `which no migration of ${spec.table} adds (it is created by ${rel(found.path)}), so loading the relation will fail. ` +
        `A column added to the UDO since its snapshot is added by \`udo migrate\` (when both sides declare the pivot, by the side first by name, once both declare the column; a change made on one side only is held and reported). ` +
        `A column the snapshot already holds is not migrated again: add ${missing.length === 1 ? 'it' : 'them'} with a migration of your own.`
      );
    };

    if (!spec.migration) {
      skip('SKIP-OPTED-OUT', dir, `pivot ${spec.table}: migration: false in UDO`);
      continue;
    }
    if (spec.selfReferential) {
      skip(
        'SKIP-OPTED-OUT',
        dir,
        `pivot ${spec.table}: both keys would be named ${spec.ownKey}`,
        `${spec.owner}.${spec.relation}: a model related to itself needs its pivot table written by hand (both keys would be named ${spec.ownKey}); udo gen wrote none.`,
      );
      continue;
    }
    const owner = owned.get(spec.table);
    if (owner !== undefined) {
      skip('SKIP-MIGRATION-PRESENT', dir, `pivot ${spec.table}: the ${owner} UDO owns the table as a resource`);
      continue;
    }
    const existing = named(spec.table);
    // --force re-emits udo-gen's own pivot migration in place, never a hand-written one.
    if (existing && (!ctx.force || !source(existing).includes('udo-gen'))) {
      skip('SKIP-MIGRATION-PRESENT', existing.path, `pivot ${spec.table}: existing create migration found`, lacking(existing));
      continue;
    }
    const inside = existing ? null : files.find((f) => createsTable(source(f), spec.table, format.ext));
    if (inside) {
      skip('SKIP-MIGRATION-PRESENT', inside.path, `pivot ${spec.table}: created by ${rel(inside.path)}`, lacking(inside));
      continue;
    }
    const ownerFile = creator(spec.ownerTable);
    const relatedFile = creator(spec.relatedTable);
    if (!ownerFile || !relatedFile) {
      const waiting = [
        !ownerFile ? [spec.ownerTable, spec.owner] : null,
        !relatedFile ? [spec.relatedTable, spec.model] : null,
      ].filter((x): x is string[] => x !== null);
      const tablesMissing = waiting.map(([t]) => t).join(' and ');
      const models = waiting.map(([, m]) => m).join(' and ');
      skip(
        'SKIP-PIVOT-PENDING',
        dir,
        `pivot ${spec.table}: no create migration for ${tablesMissing} yet; the first udo gen run that finds both writes it ` +
          `(generate ${models}). If ${tablesMissing} ${waiting.length === 1 ? 'is' : 'are'} made by a package or a migration udo-gen cannot read, ` +
          `create ${spec.table} with a migration of your own and set "migration": false on the pivot (pivotOwnedElsewhere()).`,
      );
      continue;
    }

    let file = existing?.name ?? null;
    let time = 0;
    // A table whose create migration this run made new (or re-dated): not one
    // --force re-emitted in place, whose table may long exist.
    const isNew = (path: string) => (helpers.created ? helpers.created(path) : helpers.wrote?.(path) === true);
    const fresh = isNew(ownerFile.path) || isNew(relatedFile.path);
    if (!file) {
      if (fresh) {
        time = nextStampTime(
          files.map((f) => f.name),
          ctx.now,
        );
      } else {
        time = Math.max(stampTime(ownerFile.name) ?? 0, stampTime(relatedFile.name) ?? 0) + 1000;
        while (files.some((f) => f.name.startsWith(`${stampOf(time)}_`))) time += 1000;
      }
      file = `${stampOf(time)}_create_${spec.table}_table${format.ext}`;
    }
    if (!existing && !spec.migrationDeclared) {
      // A migration that names the table may create it through a variable or constant.
      const mention = files.find((f) => mentionsTable(source(f), spec.table));
      if (mention) {
        skip(
          'SKIP-PIVOT-UNCONFIRMED',
          mention.path,
          `pivot ${spec.table}: ${rel(mention.path)} mentions the table`,
          `${spec.owner}.${spec.relation}: ${rel(mention.path)} mentions '${spec.table}', so it may already create the table in a way udo gen cannot read; udo gen wrote no pivot migration. ${choices(spec)}`,
        );
        continue;
      }
      // Both tables were made before the app's newest migration, which has
      // already run: an app that predates udo-gen's pivot migrations, whose
      // pivot table may well exist already.
      const newest = files.reduce<MigrationFile | null>((best, f) => {
        const t = stampTime(f.name);
        return t !== null && t > (best ? (stampTime(best.name) ?? 0) : 0) ? f : best;
      }, null);
      const onDisk = existsSync(ownerFile.path) && existsSync(relatedFile.path);
      if (!fresh && newest && (stampTime(newest.name) ?? 0) > time && onDisk) {
        skip(
          'SKIP-PIVOT-UNCONFIRMED',
          dir,
          `pivot ${spec.table}: would be dated ${stampOf(time)}, before ${rel(newest.path)}`,
          `${spec.owner}.${spec.relation}: the ${spec.table} pivot migration would be dated ${stampOf(time)}, after its two tables but before migrations this app has already run (the newest is ${rel(newest.path)}), so the app may have made ${spec.table} some other way; udo gen wrote none. ${choices(spec)}`,
        );
        continue;
      }
    }

    // --force re-emits the create in place without the columns `udo migrate` has added to the
    // pivot since (they would be added twice on a fresh migrate), and not at all when a later
    // migration does more to it than add columns (create-migration.ts does the same for a table).
    let rendered = spec;
    let leftOut: string[] = [];
    if (existing) {
      const later = laterChanges(dirname(existing.path), format.ext, spec.table, existing.name, helpers);
      if (later.blocked) {
        skip(
          'SKIP-MIGRATION-PRESENT',
          existing.path,
          `Not re-emitted (--force): ${later.blocked}, so a create migration rendered from the UDO would make it fail. Edit it by hand if it has not run.`,
        );
        continue;
      }
      leftOut = spec.columns.map(([name]) => name).filter((name) => later.names.has(name));
      const timestampsLater = spec.timestamps && later.names.has('created_at');
      if (timestampsLater) leftOut.push('timestamps');
      rendered = {
        ...spec,
        columns: spec.columns.filter(([name]) => !later.names.has(name)),
        timestamps: spec.timestamps && !timestampsLater,
      };
    }
    const path = existing ? existing.path : join(dir, file);
    const { contents, warning } = await format.render(rendered, ctx);
    const changed = helpers.writeIfNeeded(path, contents);
    const said = [warning, own ? both : undefined].filter(Boolean).join(' ');
    actions.push({
      artifact: format.artifact,
      kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
      path,
      contents,
      reason: existing
        ? `Re-emitted in place (--force)${leftOut.length > 0 ? `, without ${leftOut.join(', ')}, which a later migration adds` : ''}. Re-run it only if it has not been applied yet.`
        : `the ${spec.table} pivot of ${spec.owner}.${spec.relation}`,
      ...(said ? { warning: said } : {}),
    });
    const registered = format.register?.(ctx, helpers, file, spec);
    if (registered) actions.push(registered);
  }
  return actions;
}

/**
 * The directories a Laravel app loads migrations from beyond
 * database/migrations: every `loadMigrationsFrom(...)` in its service
 * providers and bootstrap/app.php whose path is a literal under
 * `database_path()`, `base_path()` or `__DIR__`.
 */
export function laravelMigrationDirs(ctx: ArtifactContext, helpers: EmitHelpers): string[] {
  return laravelMigrationPaths(ctx.root, helpers).dirs;
}

/**
 * laravelMigrationDirs, and every `loadMigrationsFrom(...)` call whose path
 * cannot be read that way (a variable, a config value, a path outside the
 * project), each as `file: call`, so `udo check` can say what it did not see.
 */
export function laravelMigrationPaths(root: string, helpers: Pick<EmitHelpers, 'list' | 'read'>): { dirs: string[]; undetermined: string[] } {
  const sources: [string, string, string][] = [];
  const providers = join(root, 'app/Providers');
  for (const name of helpers.list(providers)) {
    if (name.endsWith('.php')) sources.push([providers, `app/Providers/${name}`, helpers.read(join(providers, name)) ?? '']);
  }
  sources.push([join(root, 'bootstrap'), 'bootstrap/app.php', helpers.read(join(root, 'bootstrap/app.php')) ?? '']);
  const dirs: string[] = [];
  const undetermined: string[] = [];
  for (const [here, file, source] of sources) {
    for (const call of source.matchAll(/loadMigrationsFrom\s*\(([\s\S]*?)\)\s*;/g)) {
      const args = call[1] ?? '';
      const found: string[] = [];
      for (const m of args.matchAll(/\b(database_path|base_path)\s*\(\s*['"]([^'"]*)['"]\s*\)/g)) {
        found.push(join(root, m[1] === 'database_path' ? 'database' : '', m[2] ?? ''));
      }
      for (const m of args.matchAll(/__DIR__\s*\.\s*['"]([^'"]*)['"]/g)) found.push(join(here, m[1] ?? ''));
      const inside = found.filter((d) => d.startsWith(root));
      dirs.push(...inside);
      if (inside.length === 0) undetermined.push(`${file}: ${call[0].replace(/\s+/g, ' ').trim()}`);
    }
  }
  return { dirs, undetermined };
}
