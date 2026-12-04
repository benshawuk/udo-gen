import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { UdoDocument, UdoField } from '../types.js';
import { pivotDocument, pivotSpecs, type PivotSpec } from '../utils/pivot.js';
import { diffUdo, type UdoDiff } from './migration-alter.js';

/**
 * `udo migrate` for pivot tables (docs/specs/01-pivot-tables.md, "udo
 * migrate"): each inline pivot the UDO declares is diffed against the same
 * relation in the UDO's snapshot, and an added, dropped or renamed
 * (`renamedFrom`) pivot column, or pivot timestamps turned on or off, gives
 * the backend's ordinary alter migration for the pivot table. A pivot whose
 * create migration has not been written yet is not diffed (the snapshot
 * simply records it); a changed table or key name is reported, for a
 * migration of your own.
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

export function planPivotChanges(snapshot: UdoDocument, current: UdoDocument, root: string): PivotMigrationPlan {
  const changes: PivotChange[] = [];
  const warnings: string[] = [];
  const before = new Map(pivotSpecs(snapshot).map((spec) => [spec.relation, spec]));
  for (const spec of pivotSpecs(current)) {
    const old = before.get(spec.relation);
    // A new relation's pivot is created by `udo gen`; one owned elsewhere is the app's to change.
    if (!old || !spec.migration || !old.migration) continue;
    if (!hasCreateMigration(root, old.table)) continue;
    const where = `${current.resource}.${spec.relation}`;
    if (old.table !== spec.table || old.ownKey !== spec.ownKey || old.relatedKey !== spec.relatedKey) {
      warnings.push(
        `${where}: the pivot's table or keys changed (${old.table}: ${old.ownKey}, ${old.relatedKey} -> ${spec.table}: ${spec.ownKey}, ${spec.relatedKey}); udo migrate does not rename a pivot table or its keys, so write that migration by hand.`,
      );
      continue;
    }
    const views = { before: pivotMigrationView(old), after: pivotMigrationView(spec) };
    const diff = diffUdo(views.before, views.after);
    if (diff.added.length + diff.removed.length + diff.renamed.length + diff.changed.length === 0) continue;
    changes.push({ spec, ...views, diff });
  }
  return { changes, warnings };
}
