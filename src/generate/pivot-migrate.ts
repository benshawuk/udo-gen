import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { UdoDocument, UdoField } from '../types.js';
import { pivotDocument, pivotSpecs, type PivotSpec } from '../utils/pivot.js';
import { diffUdo, type UdoDiff } from './migration-alter.js';

/**
 * `udo migrate` for pivot tables (docs/specs/01-pivot-tables.md, "udo
 * migrate"): each inline pivot the UDO declares is diffed against the same
 * table in the UDO's snapshot (or, for a renamed table, the same relation),
 * and an added, dropped or renamed (`renamedFrom`) pivot column, or pivot
 * timestamps turned on or off, gives the backend's ordinary alter migration
 * for the pivot table. A pivot whose create migration has not been written
 * yet is not diffed (the snapshot simply records it). A changed table or key
 * name is reported, with any column changes made in the same edit, for a
 * migration of your own, and so is a relation dropped from the UDO. When
 * both sides of the relation declare the pivot's columns, one side writes
 * the alter (the first by name) and the other says so, once that side's
 * snapshot holds the same change. A change the side that writes the alters
 * has not made (yet) is held: no alter is written, it is reported with the
 * columns it changes, and the snapshot keeps the pivot as it was, so the
 * change is planned again on the next run rather than forgotten. So is one the owning side's snapshot already holds but no
 * migration has made (the owner declared it from its first generation, on a
 * table this side created without it), since the owner's `udo migrate` will
 * never write it.
 */

export interface PivotChange {
  spec: PivotSpec;
  /** The pivot as a table, before and after: its keys, its columns, and the timestamps as two columns. */
  before: UdoDocument;
  after: UdoDocument;
  diff: UdoDiff;
}

export interface PivotMigrationPlan {
  changes: PivotChange[];
  /** Changes udo migrate leaves to a migration of your own. */
  warnings: string[];
  /**
   * Pivot changes neither migrated here nor by the other side yet: each
   * relation's key in the current UDO and in the snapshot. The snapshot
   * written after this run keeps them as the old snapshot has them (see
   * `snapshotAfter`).
   */
  held: { relation: string; previous: string }[];
}

const TIMESTAMP: UdoField = { type: 'timestamp', nullable: true };

/**
 * The pivot as `diffUdo` and the backends' alter migrations see it: its two
 * keys, its columns, and, when it has timestamps, `created_at` and
 * `updated_at` as the nullable timestamp columns `timestamps()` makes, so
 * turning them on or off is an add or a drop like any column's.
 */
export function pivotMigrationView(spec: PivotSpec): UdoDocument {
  const doc = pivotDocument(spec);
  return {
    ...doc,
    // Named after the UDO that declares the pivot, which the migrations' comments name.
    resource: spec.owner,
    timestamps: false,
    fields: { ...doc.fields, ...(spec.timestamps ? { created_at: TIMESTAMP, updated_at: TIMESTAMP } : {}) },
  };
}

/** Every migration file in `database/migrations` and its subfolders, of any backend. */
function migrationSources(root: string): string[] {
  const dir = join(root, 'database', 'migrations');
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d)) {
      const path = join(d, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(php|go|rs)$/.test(entry)) out.push(readFileSync(path, 'utf8'));
    }
  };
  walk(dir);
  return out;
}

/**
 * Whether the app's migrations give `table` the columns `diff` adds (renamed ones by their new
 * name): each named, quoted, in a migration that names the table. A change made only by drops
 * counts as there. This is how a change the other side declared from its first generation, and
 * so never migrated, is told apart from one it has migrated.
 */
function migrationsHave(root: string, table: string, diff: UdoDiff, planned: PivotChange[] = []): boolean {
  const added = [...diff.added.map((a) => a.name), ...diff.renamed.map((r) => r.to)];
  if (added.length === 0) return true;
  // An alter the same run plans (the owning side's, earlier in a batch) gives the table its columns too.
  const alters = planned.filter((c) => c.spec.table === table);
  const inRun = new Set(alters.flatMap((c) => [...c.diff.added.map((a) => a.name), ...c.diff.renamed.map((r) => r.to)]));
  if (added.every((column) => inRun.has(column))) return true;
  const quoted = (name: string) => new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
  const sources = migrationSources(root).filter((source) => quoted(table).test(source));
  return added.every((column) => sources.some((source) => quoted(column).test(source)));
}

/** Whether `database/migrations` (and its subfolders) has a create migration for `table`, of any backend. */
export function hasCreateMigration(root: string, table: string): boolean {
  const dir = join(root, 'database', 'migrations');
  if (!existsSync(dir)) return false;
  const named = new RegExp(`_create_${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_table\\.(php|go|rs)$`);
  const walk = (d: string): boolean =>
    readdirSync(d).some((entry) => {
      const path = join(d, entry);
      return statSync(path).isDirectory() ? walk(path) : named.test(entry);
    });
  return walk(dir);
}

/** What a column diff does, in words: `adds colour; drops note; renames note to remark`. */
function describeDiff(diff: UdoDiff): string {
  return [
    diff.added.length > 0 ? `adds ${diff.added.map((a) => a.name).join(', ')}` : '',
    diff.removed.length > 0 ? `drops ${diff.removed.map((r) => r.name).join(', ')}` : '',
    diff.renamed.length > 0 ? `renames ${diff.renamed.map((r) => `${r.from} to ${r.to}`).join(', ')}` : '',
    diff.changed.length > 0 ? `changes ${diff.changed.map((c) => c.name).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ');
}

const diffSize = (d: UdoDiff) => d.added.length + d.removed.length + d.renamed.length + d.changed.length;

/** Whether two views of a pivot declare the same columns (a rename marker the other has not made counts as a difference). */
function sameColumns(a: UdoDocument, b: UdoDocument): boolean {
  try {
    return diffSize(diffUdo(a, b)) === 0;
  } catch {
    return false;
  }
}

/** Every other UDO's snapshot in udo/.snapshots: what the other side of a pivot last declared. */
function otherSnapshots(root: string, resource: string): UdoDocument[] {
  const dir = join(root, 'udo', '.snapshots');
  if (!existsSync(dir)) return [];
  const docs: UdoDocument[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.snapshot.json')) continue;
    try {
      const doc = JSON.parse(readFileSync(join(dir, name), 'utf8')) as UdoDocument;
      if (doc && typeof doc.resource === 'string' && doc.fields && doc.resource !== resource) docs.push(doc);
    } catch {
      // A snapshot that does not parse declares nothing.
    }
  }
  return docs;
}

/**
 * The resource whose `udo migrate` writes a pivot table's alters: of the
 * sides that declare the table's columns or timestamps (this UDO as it now
 * is, every other as its snapshot holds it), the first by name, so that when
 * both sides declare the columns, as keeping them in agreement asks, one
 * alter is written, not two.
 */
function alterOwner(spec: PivotSpec, others: UdoDocument[]): string {
  const sides = [spec, ...others.flatMap((doc) => pivotSpecs(doc).filter((o) => o.table === spec.table && o.migration))];
  const declaring = sides.filter((s) => s.extended).map((s) => s.owner);
  return [...new Set(declaring.length > 0 ? declaring : [spec.owner])].sort()[0]!;
}

export interface PivotPlanOptions {
  /**
   * Other UDOs as this run leaves their snapshots (the batch's resources
   * planned before this one), in place of the ones in udo/.snapshots.
   */
  others?: UdoDocument[];
  /** The pivot alters this run already plans: a change one of them makes counts as migrated. */
  planned?: PivotChange[];
}

export function planPivotChanges(snapshot: UdoDocument, current: UdoDocument, root: string, options: PivotPlanOptions = {}): PivotMigrationPlan {
  const changes: PivotChange[] = [];
  const warnings: string[] = [];
  const held: PivotMigrationPlan['held'] = [];
  const olds = pivotSpecs(snapshot);
  const matched = new Set<PivotSpec>();
  // A pivot is the same table across snapshots, whatever its relation is now
  // called; a renamed table falls back to the relation's name.
  const previous = (spec: PivotSpec): PivotSpec | undefined => {
    const found =
      olds.find((o) => !matched.has(o) && o.table === spec.table) ?? olds.find((o) => !matched.has(o) && o.relation === spec.relation);
    if (found) matched.add(found);
    return found;
  };
  const given = (options.others ?? []).filter((doc) => doc.resource !== current.resource);
  const others = [
    ...otherSnapshots(root, current.resource).filter((doc) => !given.some((g) => g.resource === doc.resource)),
    ...given,
  ].sort((a, b) => (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0));
  for (const spec of pivotSpecs(current)) {
    const old = previous(spec);
    // A new relation's pivot is created by `udo gen`; one owned elsewhere is the app's to change.
    if (!old || !spec.migration || !old.migration) continue;
    if (!hasCreateMigration(root, old.table)) continue;
    const where = `${current.resource}.${spec.relation}`;
    const renamed = old.relation !== spec.relation ? ` (the relation was ${old.relation})` : '';
    if (old.table !== spec.table || old.ownKey !== spec.ownKey || old.relatedKey !== spec.relatedKey) {
      // The columns are compared as if the table and keys had stayed, so the warning can name them too.
      const columns = diffUdo(
        pivotMigrationView({ ...old, table: spec.table, ownKey: spec.ownKey, relatedKey: spec.relatedKey }),
        pivotMigrationView(spec),
      );
      const also = diffSize(columns) > 0 ? ` The same edit ${describeDiff(columns)}, which udo migrate leaves to that migration too.` : '';
      warnings.push(
        `${where}${renamed}: the pivot's table or keys changed (${old.table}: ${old.ownKey}, ${old.relatedKey} -> ${spec.table}: ${spec.ownKey}, ${spec.relatedKey}); udo migrate does not rename a pivot table or its keys, so write that migration by hand.${also}`,
      );
      continue;
    }
    const views = { before: pivotMigrationView(old), after: pivotMigrationView(spec) };
    const diff = diffUdo(views.before, views.after);
    if (diffSize(diff) === 0) continue;
    const owner = alterOwner(spec, others);
    if (owner !== current.resource) {
      // Deferred only when the owning side has made the same change (its
      // snapshot holds the pivot as this UDO now declares it): it writes, or
      // has written, the one alter. Otherwise nothing would ever migrate it.
      const ownerSide = others.find((doc) => doc.resource === owner);
      const theirs = ownerSide ? pivotSpecs(ownerSide).find((o) => o.table === spec.table) : undefined;
      const agreed = theirs !== undefined && sameColumns(pivotMigrationView(theirs), views.after);
      // The owner's snapshot can hold a column it declared from its first generation, on a table
      // this side created without it: its udo migrate then never alters, so nothing is deferred
      // until a migration gives the table the change.
      if (agreed && !migrationsHave(root, spec.table, diff, options.planned)) {
        held.push({ relation: spec.relation, previous: old.relation });
        warnings.push(
          `${where}${renamed}: pivot ${spec.table} ${describeDiff(diff)}, but this is not migrated: ${owner} declares the table too and writes its alters, ` +
            `and no migration of ${spec.table} has this change, while ${owner}'s snapshot already does (declared from its first generation), so its \`udo migrate\` will not write it. ` +
            `Write that migration yourself; ${current.resource}'s snapshot keeps the pivot as it was until a migration has the change.`,
        );
      } else if (agreed) {
        warnings.push(
          `${where}${renamed}: pivot ${spec.table} ${describeDiff(diff)}; ${owner} declares the table too, so its alter is written by \`udo migrate\` on ${owner} (altered through ${owner}), not here.`,
        );
      } else {
        held.push({ relation: spec.relation, previous: old.relation });
        warnings.push(
          `${where}${renamed}: pivot ${spec.table} ${describeDiff(diff)}, but this is not migrated: ${owner} declares the table too and writes its alters, and ${owner}'s snapshot does not have this change. ` +
            `If ${owner}'s UDO makes the same change, run \`udo migrate\` on ${owner} first and then on ${current.resource} again; if not, make both sides declare the same pivot columns (\`udo gen\` names where they differ). ` +
            `${current.resource}'s snapshot keeps the pivot as it was until then.`,
        );
      }
      continue;
    }
    changes.push({ spec, ...views, diff });
  }
  // A pivot the UDO no longer declares at all: its table stays.
  for (const old of olds) {
    if (matched.has(old) || !old.migration || !hasCreateMigration(root, old.table)) continue;
    const kept = others.some((doc) => pivotSpecs(doc).some((o) => o.table === old.table));
    warnings.push(
      `${current.resource}.${old.relation}: the relation is gone from the UDO, and udo migrate does not drop its pivot table ${old.table}` +
        (kept ? ' (another UDO still declares it).' : '; drop it with a migration of your own once nothing uses it.'),
    );
  }
  return { changes, warnings, held };
}

/**
 * The snapshot to write after `udo migrate`: the UDO as it now is, except
 * that each held pivot (see `PivotMigrationPlan.held`) keeps the relation the
 * previous snapshot had, so its change is not lost.
 */
export function snapshotAfter(current: UdoDocument, previous: UdoDocument, plan: PivotMigrationPlan): UdoDocument {
  if (plan.held.length === 0) return current;
  const relationships = { ...(current.relationships ?? {}) };
  for (const { relation, previous: before } of plan.held) {
    delete relationships[relation];
    const kept = previous.relationships?.[before];
    if (kept) relationships[before] = kept;
  }
  return { ...current, relationships };
}

/**
 * The snapshot `udo migrate` writes when neither the UDO's fields nor any
 * pivot needs a migration, or null for none: after any warning, the UDO as
 * it now is with each held pivot kept as it was (`snapshotAfter`), so every
 * other warning is reported once while a held change is planned again.
 */
export function snapshotWithoutMigration(current: UdoDocument, previous: UdoDocument, plan: PivotMigrationPlan): UdoDocument | null {
  return plan.warnings.length > 0 ? snapshotAfter(current, previous, plan) : null;
}

/** One resource of a `udo migrate` run: its UDO, its snapshot and the diff of its own columns. */
export interface PivotBatchItem {
  doc: UdoDocument;
  snapshot: UdoDocument;
  diff: UdoDiff;
}

/**
 * The pivot changes of every resource of a `udo migrate` run, keyed by
 * resource. They are planned in resource-name order, so the side that writes
 * a shared pivot's alters (the first by name) is planned before the other,
 * and each later one sees the earlier ones as the run leaves their snapshots
 * and their planned alters as made: a batch that changes both sides of a
 * pivot writes one alter, and the other side defers to it in the same run.
 * A resource whose pivots cannot be diffed (a bad rename) is returned in
 * `errors`, and nothing should then be written.
 */
export function planPivotBatch(
  items: PivotBatchItem[],
  root: string,
): { plans: Map<string, PivotMigrationPlan>; errors: { resource: string; message: string }[] } {
  const plans = new Map<string, PivotMigrationPlan>();
  const errors: { resource: string; message: string }[] = [];
  const after: UdoDocument[] = [];
  const planned: PivotChange[] = [];
  const byName = [...items].sort((a, b) => (a.doc.resource < b.doc.resource ? -1 : a.doc.resource > b.doc.resource ? 1 : 0));
  for (const { doc, snapshot, diff } of byName) {
    let plan: PivotMigrationPlan;
    try {
      plan = planPivotChanges(snapshot, doc, root, { others: after, planned });
    } catch (e) {
      errors.push({ resource: doc.resource, message: e instanceof Error ? e.message : String(e) });
      continue;
    }
    plans.set(doc.resource, plan);
    planned.push(...plan.changes);
    // The snapshot the run writes for it (see the migrate command).
    const migrates = diffSize(diff) > 0 || plan.changes.length > 0;
    after.push(migrates ? snapshotAfter(doc, snapshot, plan) : (snapshotWithoutMigration(doc, snapshot, plan) ?? snapshot));
  }
  return { plans, errors };
}
