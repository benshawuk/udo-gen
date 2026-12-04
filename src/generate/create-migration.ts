import { join, resolve } from 'node:path';
import type { UdoDocument } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import type { ArtifactContext, EmitHelpers, PlannedAction } from './adapter.js';
import {
  databaseOf,
  describeMigration,
  laterChanges,
  MIGRATIONS_DIR,
  MigrationOrderError,
  moveMigrations,
  changedByHandHint,
  notOwnCreate,
  notOwnHint,
  ownChangedByHand,
  placeCreateMigration,
  referencedTables,
  TableAlreadyCreatedError,
  type MigrationMove,
} from './migration-order.js';
import { snapshotPath } from './snapshot.js';

/**
 * The create migration every backend writes for a resource's table, and the
 * UDO snapshot that rides along. Only the file format differs per backend;
 * when to write it, under which stamp, and from which document is decided
 * here, the same way for all three:
 *
 * - Create-once: skipped when the resource's own create migration exists
 *   (`_create_{table}_table`, whose header says udo-gen wrote it for this
 *   UDO, creating only that table). A file of that name that is not (the
 *   framework's create_users_table, which also makes sessions; a
 *   hand-written one) is refused, and under --force left exactly as it is.
 *   The resource's own one, edited by hand since, is skipped with a warning
 *   (and under --force left exactly as it is too).
 *   When a migration under another name already creates the table, the run
 *   is refused, naming it: a second create would stop the next migrate
 *   (udo check, planning with reportOnly, gets a skip and warns instead).
 * - A new one is placed by the order rule (migration-order.ts): after the
 *   tables it references, before the migrations already waiting for it,
 *   re-dating those when no second is free and they provably cannot have run.
 * - A key a batch defers to break a foreign-key cycle (`ctx.migrationDoc`)
 *   is left out of it, and of the snapshot, until its own migration.
 * - `--force` re-emits an existing one in place, without the columns that
 *   later migrations of the table add (they would be added twice), and not
 *   at all when a later migration does more than add columns. The snapshot
 *   is then the whole UDO, which the folder as a whole creates.
 */
export interface CreateMigrationFormat {
  artifact: string;
  ext: '.php' | '.go' | '.rs';
  render(doc: UdoDocument): { contents: string; warning?: string } | Promise<{ contents: string; warning?: string }>;
  /** Directories the framework also loads migrations from, beyond database/migrations (absolute; Laravel's loadMigrationsFrom). */
  directories?(ctx: ArtifactContext, helpers: EmitHelpers): string[];
  /** Registry patch for the new file and the re-dated ones (Go's migrations.All). */
  register?(file: string, moves: MigrationMove[], helpers: EmitHelpers): PlannedAction | null;
}

function withoutFields(doc: UdoDocument, fields: string[]): UdoDocument {
  const drop = new Set(fields);
  return { ...doc, fields: Object.fromEntries(Object.entries(doc.fields).filter(([name]) => !drop.has(name))) };
}

export async function emitCreateMigration(
  ctx: ArtifactContext,
  helpers: EmitHelpers,
  format: CreateMigrationFormat,
  backend: string,
): Promise<PlannedAction[]> {
  const dir = join(ctx.root, MIGRATIONS_DIR);
  const table = ctx.doc.table ?? defaultTable(ctx.doc.resource);
  const existing = helpers.list(dir).find((f) => f.endsWith(`_create_${table}_table${format.ext}`)) ?? null;
  const database = databaseOf(ctx.root, backend, helpers);
  if (existing) {
    // Only udo-gen's own create migration of this resource is the resource's:
    // the framework's create_users_table (which also makes sessions) or a
    // hand-written one is never taken over, and --force never rewrites it.
    const path = join(dir, existing);
    const info = describeMigration(existing, helpers.read(path) ?? '', dir);
    const why = notOwnCreate(info, ctx.doc.resource, table);
    if (why !== null && ownChangedByHand(info, ctx.doc.resource)) {
      // udo-gen wrote it for this UDO, and it has been edited since: a create
      // migration that exists, skipped as any other, never rewritten.
      const file = `${MIGRATIONS_DIR}/${existing}`;
      return [
        {
          artifact: format.artifact,
          kind: 'SKIP-MIGRATION-PRESENT',
          path,
          reason: `Not re-emitted${ctx.force ? ' (--force)' : ''}: ${why}.`,
          warning: `${file}, ${ctx.doc.resource}'s create migration from udo gen, has been changed by hand since (${why}). ${changedByHandHint(table, file)}`,
        },
      ];
    }
    if (why !== null) {
      const said =
        `${MIGRATIONS_DIR}/${existing} creates ${table}, but ${why}, so it is not the ${ctx.doc.resource} UDO's create migration: ` +
        `udo gen never takes it over${ctx.force ? ', and --force leaves it exactly as it is' : ' or rewrites it, not even under --force'}.`;
      const hint = notOwnHint(table, `${MIGRATIONS_DIR}/${existing}`, backend);
      if (!ctx.force && !ctx.reportOnly) {
        const error = new MigrationOrderError(
          said,
          `${hint} To generate the rest of ${ctx.doc.resource}'s backend over ${table} as that migration makes it ` +
            '(only if it has every column the UDO lists), run udo gen with --force, which leaves the migration alone.',
          `${MIGRATIONS_DIR}/${existing}`,
        );
        error.resource = ctx.doc.resource;
        throw error;
      }
      return [{ artifact: format.artifact, kind: 'SKIP-MIGRATION-PRESENT', path, reason: `Not re-emitted (--force): ${why}.`, warning: `${said} ${hint}` }];
    }
  }
  if (existing && !ctx.force) {
    return [
      {
        artifact: format.artifact,
        kind: 'SKIP-MIGRATION-PRESENT',
        path: join(dir, existing),
        reason: 'Existing create migration found; use `udo migrate` for changes.',
      },
    ];
  }

  const actions: PlannedAction[] = [];
  let doc = ctx.migrationDoc ?? ctx.doc;
  let leftOut: string[] = [];
  let file: string;
  let moves: MigrationMove[] = [];
  if (existing) {
    const later = laterChanges(dir, format.ext, table, existing, helpers);
    if (later.blocked) {
      return [
        {
          artifact: format.artifact,
          kind: 'SKIP-MIGRATION-PRESENT',
          path: join(dir, existing),
          reason:
            `Not re-emitted (--force): ${later.blocked}, so a create migration rendered from the UDO would make it fail. ` +
            'Edit the create migration by hand if it has not run.',
        },
      ];
    }
    leftOut = Object.keys(doc.fields).filter((name) => later.names.has(name));
    doc = withoutFields(doc, leftOut);
    file = existing;
  } else {
    let placement;
    try {
      placement = placeCreateMigration({
        dir,
        extraDirs: format.directories?.(ctx, helpers) ?? [],
        ext: format.ext,
        table,
        references: referencedTables(doc.fields),
        now: ctx.now,
        helpers,
        backend,
        database,
      });
    } catch (e) {
      if (e instanceof MigrationOrderError) {
        e.resource ??= ctx.doc.resource;
        // udo check reports the table's creator itself, as a warning: it plans on.
        if (ctx.reportOnly && e instanceof TableAlreadyCreatedError) {
          return [{ artifact: format.artifact, kind: 'SKIP-MIGRATION-PRESENT', path: resolve(ctx.root, e.file!), reason: e.problem, warning: e.message }];
        }
      }
      throw e;
    }
    moves = placement.moves;
    actions.push(...moveMigrations(dir, table, moves, helpers, format.artifact, backend, database));
    file = placement.name;
  }

  const path = join(dir, file);
  const rendered = await format.render(doc);
  const changed = helpers.writeIfNeeded(path, rendered.contents);
  const reason = existing
    ? `Re-emitted in place (--force)${leftOut.length > 0 ? `, without ${leftOut.join(', ')}, which a later migration adds` : ''}. ` +
      'Re-run it only if it has not been applied yet.'
    : undefined;
  actions.push({
    artifact: format.artifact,
    kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
    path,
    contents: rendered.contents,
    ...(reason ? { reason } : {}),
    ...(rendered.warning ? { warning: rendered.warning } : {}),
  });
  const registry = format.register?.(file, moves, helpers);
  if (registry) actions.push(registry);
  const snap = snapshotPath(ctx.root, ctx.doc.resource);
  const snapshot = existing ? ctx.doc : doc;
  const snapshotChanged = helpers.writeIfNeeded(snap, JSON.stringify(snapshot, null, 2) + '\n');
  actions.push({ artifact: 'snapshot', kind: snapshotChanged ? 'WRITE' : 'SKIP-UNCHANGED', path: snap });
  return actions;
}
