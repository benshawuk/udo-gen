import { join } from 'node:path';
import type { UdoDocument } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import { pivotSpecs, type PivotSpec } from '../utils/pivot.js';
import type { ArtifactContext, EmitHelpers, PlannedAction } from './adapter.js';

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
 * endpoints, never from the order the UDOs were generated in. Every run
 * considers its own UDO's relations and those of every UDO snapshot in
 * udo/.snapshots, so generating the second endpoint writes the pivot even
 * when only the first declares the relation. When both sides declare it, the
 * first run to find both endpoints writes it and the second finds it there.
 *
 * Nothing is written when the table already has a create migration (by file
 * name, or a migration that creates it inside another), when a UDO owns the
 * table as a resource, when the pivot says `migration: false`, or for a model
 * related to itself (its two keys share a name).
 */
export interface PivotMigrationFormat {
  /** The artifact name in plans: `pivot-migration`, `go-pivot-migration`, `rust-pivot-migration`. */
  artifact: string;
  /** The migration file extension, with its dot. */
  ext: '.php' | '.go' | '.rs';
  /** Whether a migration's source creates `table` (a pivot made inside another migration). */
  creates(source: string, table: string): boolean;
  render(
    spec: PivotSpec,
    ctx: ArtifactContext,
  ): { contents: string; warning?: string } | Promise<{ contents: string; warning?: string }>;
  /** Any registry the framework needs patched for the new file (Go's migrations.All). */
  register?(ctx: ArtifactContext, helpers: EmitHelpers, file: string, spec: PivotSpec): PlannedAction | null;
}

const STAMP = /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_/;

function stampTime(file: string): number | null {
  const m = STAMP.exec(file);
  if (!m) return null;
  const d = new Date(2000, 0, 1, 0, 0, 0, 0);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return d.getTime();
}

function stampOf(time: number): string {
  const t = new Date(time);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(t.getFullYear(), 4)}_${p(t.getMonth() + 1)}_${p(t.getDate())}_${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

/** The pivots a run considers: its own UDO's first, then every other snapshot's, each table once. */
function candidates(ctx: ArtifactContext, helpers: EmitHelpers): { spec: PivotSpec; own: boolean }[] {
  const out: { spec: PivotSpec; own: boolean }[] = [];
  const add = (doc: UdoDocument, own: boolean) => {
    if (doc.typeOnly === true) return;
    for (const spec of pivotSpecs(doc)) {
      const seen = out.find((c) => c.spec.table === spec.table);
      if (!seen) out.push({ spec, own });
      // Both sides declare the table: the side that declares its columns
      // decides what it holds, whichever is generated first.
      else if (!seen.spec.extended && spec.extended) seen.spec = spec;
    }
  };
  add(ctx.doc, true);
  for (const doc of snapshots(ctx, helpers)) if (doc.resource !== ctx.doc.resource) add(doc, false);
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

export async function planPivotMigrations(
  ctx: ArtifactContext,
  helpers: EmitHelpers,
  format: PivotMigrationFormat,
): Promise<PlannedAction[]> {
  const dir = join(ctx.root, 'database/migrations');
  const actions: PlannedAction[] = [];
  const owned = new Map(snapshots(ctx, helpers).map((doc) => [doc.table ?? defaultTable(doc.resource), doc.resource]));
  owned.set(ctx.doc.table ?? defaultTable(ctx.doc.resource), ctx.doc.resource);

  for (const { spec, own } of candidates(ctx, helpers)) {
    const files = helpers.list(dir).filter((f) => f.endsWith(format.ext));
    const at = (table: string) => files.find((f) => f.endsWith(`_create_${table}_table${format.ext}`)) ?? null;
    const skip = (kind: PlannedAction['kind'], path: string, reason: string, warning?: string) => {
      if (own) actions.push({ artifact: format.artifact, kind, path, reason, ...(warning ? { warning } : {}) });
    };
    // A skip names the directory: the file it is about has no name yet.
    const named = dir;

    if (!spec.migration) {
      skip('SKIP-OPTED-OUT', named, `pivot ${spec.table}: migration: false in UDO`);
      continue;
    }
    if (spec.selfReferential) {
      skip(
        'SKIP-OPTED-OUT',
        named,
        `pivot ${spec.table}: both keys would be named ${spec.ownKey}`,
        `${spec.owner}.${spec.relation}: a model related to itself needs its pivot table written by hand (both keys would be named ${spec.ownKey}); udo gen wrote none.`,
      );
      continue;
    }
    const owner = owned.get(spec.table);
    if (owner !== undefined) {
      skip('SKIP-MIGRATION-PRESENT', named, `pivot ${spec.table}: the ${owner} UDO owns the table as a resource`);
      continue;
    }
    const existing = at(spec.table);
    // --force re-emits udo-gen's own pivot migration in place, never a hand-written one.
    if (existing && (!ctx.force || !(helpers.read(join(dir, existing)) ?? '').includes('udo-gen'))) {
      skip('SKIP-MIGRATION-PRESENT', join(dir, existing), `pivot ${spec.table}: existing create migration found`);
      continue;
    }
    const inside = existing
      ? null
      : files.find((f) => format.creates(helpers.read(join(dir, f)) ?? '', spec.table));
    if (inside) {
      skip('SKIP-MIGRATION-PRESENT', join(dir, inside), `pivot ${spec.table}: created by ${inside}`);
      continue;
    }
    const ownerFile = at(spec.ownerTable);
    const relatedFile = at(spec.relatedTable);
    if (!ownerFile || !relatedFile) {
      const missing = [!ownerFile ? spec.ownerTable : null, !relatedFile ? spec.relatedTable : null].filter(Boolean).join(' and ');
      skip(
        'SKIP-PIVOT-PENDING',
        named,
        `pivot ${spec.table}: no create migration for ${missing} yet; the first udo gen run that finds both writes it`,
      );
      continue;
    }

    let file = existing;
    if (!file) {
      let time = Math.max(stampTime(ownerFile) ?? 0, stampTime(relatedFile) ?? 0) + 1000;
      while (files.some((f) => f.startsWith(`${stampOf(time)}_`))) time += 1000;
      file = `${stampOf(time)}_create_${spec.table}_table${format.ext}`;
    }
    const path = join(dir, file);
    const { contents, warning } = await format.render(spec, ctx);
    const changed = helpers.writeIfNeeded(path, contents);
    actions.push({
      artifact: format.artifact,
      kind: changed ? 'WRITE' : 'SKIP-UNCHANGED',
      path,
      contents,
      reason: existing
        ? 'Re-emitted in place (--force). Re-run it only if it has not been applied yet.'
        : `the ${spec.table} pivot of ${spec.owner}.${spec.relation}`,
      ...(warning ? { warning } : {}),
    });
    const registered = format.register?.(ctx, helpers, file, spec);
    if (registered) actions.push(registered);
  }
  return actions;
}
