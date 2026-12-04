import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoDocument, UdoField } from '../types.js';
import { buildColumnLine } from './migration.js';
import { defaultTable } from '../utils/naming.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

export interface FieldChange {
  /** Property that changed. */
  property: string;
  /** Old (snapshot) value. */
  before: unknown;
  /** New (current) value. */
  after: unknown;
}

export interface UdoDiff {
  added: { name: string; field: UdoField }[];
  /**
   * Fields renamed through an explicit `renamedFrom` marker. Renames are never
   * inferred: a drop plus an add of the same type is still a drop plus an add.
   */
  renamed: { from: string; to: string; field: UdoField }[];
  removed: { name: string; field: UdoField }[];
  changed: { name: string; changes: FieldChange[]; before: UdoField; after: UdoField }[];
}

const COMPARABLE_PROPS: (keyof UdoField)[] = [
  'type',
  'format',
  'required',
  'nullable',
  'unique',
  'index',
  'default',
  'max',
  'min',
  'length',
  'precision',
  'scale',
  'references',
  'onDelete',
];

export function diffUdo(snapshot: UdoDocument, current: UdoDocument): UdoDiff {
  const snapFields = snapshot.fields ?? {};
  const curFields = current.fields ?? {};
  const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

  const added: UdoDiff['added'] = [];
  const renamed: UdoDiff['renamed'] = [];
  const removed: UdoDiff['removed'] = [];
  const changed: UdoDiff['changed'] = [];

  // Explicit renames first. A marker whose rename has already been migrated
  // (the snapshot knows the new name) is inert, so it can stay in the UDO.
  const renameSources = new Set<string>();
  const renameTargets = new Map<string, string>();
  for (const [name, field] of Object.entries(curFields)) {
    const from = field.renamedFrom;
    if (from === undefined || has(snapFields, name)) continue;
    if (from === name) {
      throw new Error(`${current.resource}: field '${name}' is marked renamedFrom itself.`);
    }
    if (has(curFields, from)) {
      throw new Error(
        `${current.resource}: field '${name}' is renamedFrom '${from}', but '${from}' is still declared. ` +
          `Remove the old field, or drop the renamedFrom marker.`,
      );
    }
    if (!has(snapFields, from)) {
      throw new Error(
        `${current.resource}: field '${name}' is renamedFrom '${from}', but the snapshot has no field '${from}'. ` +
          `Check the old name, or drop the marker to add '${name}' as a new column.`,
      );
    }
    if (renameSources.has(from)) {
      throw new Error(
        `${current.resource}: more than one field is renamedFrom '${from}'.`,
      );
    }
    renameSources.add(from);
    renameTargets.set(name, from);
    renamed.push({ from, to: name, field });
  }

  for (const name of Object.keys(curFields)) {
    const before = has(snapFields, name) ? snapFields[name] : snapFields[renameTargets.get(name) ?? ''];
    if (before === undefined) {
      added.push({ name, field: curFields[name]! });
      continue;
    }
    const changes = compareFields(before, curFields[name]!);
    if (changes.length > 0) {
      changed.push({ name, changes, before, after: curFields[name]! });
    }
  }
  for (const name of Object.keys(snapFields)) {
    if (!has(curFields, name) && !renameSources.has(name)) {
      removed.push({ name, field: snapFields[name]! });
    }
  }

  return { added, renamed, removed, changed };
}

function compareFields(before: UdoField, after: UdoField): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const prop of COMPARABLE_PROPS) {
    const a = before[prop];
    const b = after[prop];
    if (a !== b) {
      changes.push({ property: prop, before: a, after: b });
    }
  }
  // Compare arrays (values, validation.backend etc.) shallowly
  const sValues = before.values ?? null;
  const cValues = after.values ?? null;
  if (JSON.stringify(sValues) !== JSON.stringify(cValues)) {
    changes.push({ property: 'values', before: sValues, after: cValues });
  }
  return changes;
}

export interface AlterMigrationContext {
  resource: string;
  table: string;
  renameColumns: string[];
  reverseRenames: string[]; // renames back, for down()
  addColumns: string[];
  dropColumns: string[];
  reverseAddDrops: string[]; // drops for added columns (down())
  reverseDropAdds: string[]; // adds for dropped columns (down())
  warnings: string[];
}

export function buildAlterContext(
  current: UdoDocument,
  diff: UdoDiff,
): AlterMigrationContext {
  const table = current.table ?? defaultTable(current.resource);

  const renameColumns = diff.renamed.map(
    ({ from, to }) => `$table->renameColumn('${from}', '${to}');`,
  );
  const reverseRenames = diff.renamed.map(
    ({ from, to }) => `$table->renameColumn('${to}', '${from}');`,
  );

  const addColumns = diff.added.map(({ name, field }) => buildColumnLine(name, field));
  // MySQL and MariaDB refuse to drop a column a foreign key still uses: a
  // constrained key goes with its constraint.
  const drop = (name: string, field: UdoField) =>
    field.type === 'foreignId' && field.references ? `$table->dropConstrainedForeignId('${name}');` : `$table->dropColumn('${name}');`;
  const dropColumns = diff.removed.map(({ name, field }) => drop(name, field));

  const reverseAddDrops = diff.added.map(({ name, field }) => drop(name, field));
  const reverseDropAdds = diff.removed.map(({ name, field }) => buildColumnLine(name, field));

  const warnings: string[] = [];
  for (const c of diff.changed) {
    const props = c.changes.map((cc) => cc.property).join(', ');
    warnings.push(
      `Field '${c.name}' changed (${props}). Type/constraint changes require a manual ALTER - review and edit the migration before running.`,
    );
  }

  return {
    resource: current.resource,
    table,
    renameColumns,
    reverseRenames,
    addColumns,
    dropColumns,
    reverseAddDrops,
    reverseDropAdds,
    warnings,
  };
}

export async function renderAlterMigration(
  current: UdoDocument,
  diff: UdoDiff,
): Promise<string> {
  const ctx = buildAlterContext(current, diff);
  const rendered = await eta.renderAsync('migration-alter', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for migration-alter template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
