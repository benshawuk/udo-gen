import { createHash } from 'node:crypto';
import type { PivotSync, UdoDocument, UdoField, UdoPivot, UdoRelationship } from '../types.js';
import { defaultTable, pascalToSnake, singularize, snakeToPascal } from './naming.js';

/**
 * A belongsToMany's pivot, resolved once for every generator
 * (docs/specs/01-pivot-tables.md): the join table, its two keys, the columns
 * its rows carry beyond them and whether it has timestamps.
 *
 * The two keys default to Laravel's (and Laravel Go's and Laravel Rust's):
 * each model's snake_case name with `_id`, the declaring model's first;
 * `foreignPivotKey` and `relatedPivotKey` name others.
 */
export interface PivotSpec {
  /** The relation's name in the UDO. */
  relation: string;
  /** The declaring resource and its table. */
  owner: string;
  ownerTable: string;
  /** The related model and its table. */
  model: string;
  relatedTable: string;
  /** The join table. */
  table: string;
  /** Whether the UDO names the table (string form, or `table` in the object form). */
  tableDeclared: boolean;
  /** The declaring model's key, then the related model's. */
  ownKey: string;
  relatedKey: string;
  /** Whether either key differs from Laravel's default, so a backend must name both. */
  keysDeclared: boolean;
  /** The keys coincide: a model related to itself without keys of its own. */
  selfReferential: boolean;
  /** The join row's own columns, in declared order. */
  columns: [string, UdoField][];
  timestamps: boolean;
  /** Whether udo gen writes the table's create migration. */
  migration: boolean;
  /**
   * Whether the UDO says `migration: true` in so many words: udo gen then
   * writes the migration even where it would be back-dated among an existing
   * app's migrations, or where a migration it cannot read mentions the table.
   */
  migrationDeclared: boolean;
  /** Whether the pivot carries anything beyond its two keys (columns or timestamps). */
  extended: boolean;
  /** The write paths the UDO opts into (docs/WIRE.md section 5.4), in a fixed order. */
  sync: PivotSync[];
}

/** The object form of a relation's `pivot`, whichever form the UDO wrote. */
export function pivotObject(rel: UdoRelationship): UdoPivot {
  if (rel.pivot === undefined) return {};
  return typeof rel.pivot === 'string' ? { table: rel.pivot } : rel.pivot;
}

/** Laravel's default join table: both models in snake_case, in alphabetical order, joined by `_`. */
export function defaultPivotTable(a: string, b: string): string {
  return [pascalToSnake(a), pascalToSnake(b)].sort().join('_');
}

export function pivotSpec(doc: UdoDocument, relation: string, rel: UdoRelationship): PivotSpec {
  const pivot = pivotObject(rel);
  const defaultOwn = `${pascalToSnake(doc.resource)}_id`;
  const defaultRelated = `${pascalToSnake(rel.model)}_id`;
  const ownKey = pivot.foreignPivotKey ?? defaultOwn;
  const relatedKey = pivot.relatedPivotKey ?? defaultRelated;
  const columns = Object.entries(pivot.columns ?? {});
  const timestamps = pivot.timestamps === true;
  return {
    relation,
    owner: doc.resource,
    ownerTable: doc.table ?? defaultTable(doc.resource),
    model: rel.model,
    relatedTable: defaultTable(rel.model),
    table: pivot.table ?? defaultPivotTable(doc.resource, rel.model),
    tableDeclared: pivot.table !== undefined,
    ownKey,
    relatedKey,
    keysDeclared: ownKey !== defaultOwn || relatedKey !== defaultRelated,
    selfReferential: ownKey === relatedKey,
    columns,
    timestamps,
    migration: pivot.migration !== false,
    migrationDeclared: pivot.migration === true,
    extended: columns.length > 0 || timestamps,
    sync: (['payload', 'endpoint'] as const).filter((s) => pivot.sync?.includes(s)),
  };
}

/** Every belongsToMany of a UDO, its pivot resolved, in declared order. */
export function pivotSpecs(doc: UdoDocument): PivotSpec[] {
  return Object.entries(doc.relationships ?? {})
    .filter(([, rel]) => rel.type === 'belongsToMany')
    .map(([name, rel]) => pivotSpec(doc, name, rel));
}

/**
 * The key a store or update body carries the relation under when the UDO
 * says `sync: ["payload"]`: `{singular}_ids` for a list of ids (`tag_ids`
 * for `tags`), or the relation in snake_case for a list of `{id, ...pivot
 * columns}` items when the pivot declares columns (`tags`).
 */
export function payloadKey(spec: PivotSpec): string {
  const snake = pascalToSnake(spec.relation);
  return spec.columns.length > 0 ? snake : `${singularize(snake)}_ids`;
}

/** Whether a write names each related row as `{id, ...columns}` (the pivot declares columns) rather than a bare id. */
export function writesItems(spec: PivotSpec): boolean {
  return spec.columns.length > 0;
}

/** The path segment of a relation's write endpoint: the relation in kebab-case (`tags`, `team-members`). */
export function relationSegment(spec: PivotSpec): string {
  return pascalToSnake(spec.relation).replace(/_/g, '-');
}

/** The pivots of a UDO that opt into a write path. */
export function syncedPivots(doc: UdoDocument, via: PivotSync): PivotSpec[] {
  return pivotSpecs(doc).filter((spec) => spec.sync.includes(via));
}

/** The name of the type that holds a pivot's own columns: `ProjectTagsPivot` for Project's `tags`. */
export function pivotTypeName(spec: PivotSpec): string {
  return `${spec.owner}${snakeToPascal(spec.relation.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))}Pivot`;
}

/** The longest identifier MySQL and MariaDB take is 64 characters, PostgreSQL's 63: names fit 63. */
const MAX_IDENTIFIER = 63;

/** A name cut to fit 63 characters, with a hash of the whole so two long names stay distinct. */
export function fitIdentifier(name: string): string {
  if (name.length <= MAX_IDENTIFIER) return name;
  const hash = createHash('sha1').update(name).digest('hex').slice(0, 8);
  return `${name.slice(0, MAX_IDENTIFIER - 9).replace(/_+$/, '')}_${hash}`;
}

/** The composite unique index on the two keys: `{table}_{own}_{related}_unique`, fitted to 63 characters. */
export function pivotUniqueName(spec: PivotSpec): string {
  return fitIdentifier(`${spec.table}_${spec.ownKey}_${spec.relatedKey}_unique`.toLowerCase().replace(/[-.]/g, '_'));
}

/**
 * The pivot as a document of its own, for the migration renderers: the two
 * keys as foreign ids cascading on delete, the declared columns, the
 * timestamps when declared, and the explicitly named unique index on the
 * pair. It has no `id` column; the renderers are told so.
 */
export function pivotDocument(spec: PivotSpec): UdoDocument {
  return {
    udoVersion: 1,
    resource: pivotTypeName(spec),
    table: spec.table,
    timestamps: spec.timestamps,
    fields: {
      [spec.ownKey]: { type: 'foreignId', required: true, references: `${spec.ownerTable}.id`, onDelete: 'cascade' },
      [spec.relatedKey]: { type: 'foreignId', required: true, references: `${spec.relatedTable}.id`, onDelete: 'cascade' },
      ...Object.fromEntries(spec.columns),
    },
    indexes: [{ columns: [spec.ownKey, spec.relatedKey], unique: true, name: pivotUniqueName(spec) }],
  };
}

/** Pivot column names that would collide with what the join row or Eloquent's pivot already has. */
export const RESERVED_PIVOT_COLUMNS = ['id', 'created_at', 'updated_at', 'deleted_at', 'pivot'] as const;

/**
 * Field facets that mean nothing on a pivot column, which only a relation
 * load reads. `cast` is refused too: only Laravel's Pivot class could apply
 * it, so an encrypted or hashed pivot column would reach the client as
 * plaintext from one backend and ciphertext from another.
 */
const UNSUPPORTED_PIVOT_FACETS = ['hidden', 'inResource', 'belongsTo', 'references', 'onDelete', 'format', 'cast'] as const;

const FACET_REASON: Partial<Record<(typeof UNSUPPORTED_PIVOT_FACETS)[number], string>> = {
  cast: 'a pivot column cannot have cast: only the Laravel backend could apply it, so the Go and Rust backends would send and store a different value; give the column its type and nothing more',
};

/** Laravel rules that read a table, which an item of a relation write cannot carry. */
const TABLE_RULES = ['unique', 'exists'];

/** What the schema cannot say about a UDO's pivots: names that clash, and facets a pivot column cannot have. */
export function pivotProblems(doc: UdoDocument): string[] {
  const problems: string[] = [];
  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    if (rel.pivot === undefined) continue;
    const where = `/relationships/${name}/pivot`;
    if (rel.type !== 'belongsToMany') {
      if (typeof rel.pivot !== 'string') problems.push(`${where}: only a belongsToMany has a pivot`);
      continue;
    }
    const spec = pivotSpec(doc, name, rel);
    if (spec.selfReferential) {
      problems.push(
        rel.model === doc.resource
          ? `${where}: a model related to itself needs both pivot keys named, and different (foreignPivotKey and relatedPivotKey); both would be ${spec.ownKey}`
          : `${where}: foreignPivotKey and relatedPivotKey are both ${spec.ownKey}; the two keys must differ`,
      );
    }
    if (spec.sync.includes('payload')) {
      const key = payloadKey(spec);
      if ((doc.writes ?? 'open') !== 'open') {
        problems.push(`${where}/sync: payload writes the relation through store and update, which writes: "${doc.writes}" does not offer; use "endpoint", or open the writes`);
      }
      if (doc.request === 'custom') {
        problems.push(`${where}/sync: payload needs the generated request (its rules carry ${key}); with request: "custom" write the rules by hand and drop "payload"`);
      }
      const clash = [...Object.keys(doc.fields), ...Object.keys(doc.appends ?? {}), ...Object.keys(doc.resourceFields ?? {})].includes(key);
      const twin = Object.entries(doc.relationships ?? {}).some(
        ([other, r]) => other !== name && r.type === 'belongsToMany' && pivotSpec(doc, other, r).sync.includes('payload') && payloadKey(pivotSpec(doc, other, r)) === key,
      );
      if (clash || twin) problems.push(`${where}/sync: the payload key '${key}' is already ${clash ? 'a field' : "another relation's payload key"}`);
    }
    if (spec.sync.length > 0) {
      for (const [column, field] of spec.columns) {
        if (field.type === 'json' || field.type === 'binary') {
          problems.push(`${where}/columns/${column}: a ${field.type} pivot column cannot be written through sync yet; drop sync, or write the relation by hand`);
        }
        // An item's rules are a field's rules, which read the owner's table for
        // these: a unique pivot column would be checked against the wrong table.
        if (field.unique === true) {
          problems.push(
            `${where}/columns/${column}/unique: a pivot column written through sync cannot be unique (its rule would check the ${spec.ownerTable} table, not ${spec.table}); drop unique, or drop sync and write the relation by hand`,
          );
        }
        for (const rule of field.validation?.backend ?? []) {
          const name = rule.split(':')[0]!.trim();
          if (TABLE_RULES.includes(name)) {
            problems.push(
              `${where}/columns/${column}/validation/backend: '${rule}' reads a table, which a pivot column written through sync cannot check; drop the rule, or drop sync and write the relation by hand`,
            );
          }
        }
      }
    }
    if (spec.sync.includes('endpoint') && (doc.controller === 'custom')) {
      problems.push(`${where}/sync: endpoint routes go through the generated controller, which controller: "custom" turns off`);
    }
    for (const [column, field] of spec.columns) {
      if (column === spec.ownKey || column === spec.relatedKey) {
        problems.push(`${where}/columns/${column}: '${column}' is already a key of the pivot`);
      } else if ((RESERVED_PIVOT_COLUMNS as readonly string[]).includes(column)) {
        problems.push(
          `${where}/columns/${column}: '${column}' is reserved on a pivot row${column === 'created_at' || column === 'updated_at' ? '; declare timestamps: true instead' : ''}`,
        );
      }
      for (const facet of UNSUPPORTED_PIVOT_FACETS) {
        if (field[facet] !== undefined) {
          problems.push(`${where}/columns/${column}/${facet}: ${FACET_REASON[facet] ?? `a pivot column cannot have ${facet}`}`);
        }
      }
    }
  }
  return problems;
}
