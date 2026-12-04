import pluralize from 'pluralize';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument, UdoField, UdoRelationship, WritesPolicy } from '../types.js';
import { deriveBelongsTo, snakeToCamel } from './naming.js';

/**
 * The controller's ownedBy column, or null when ownership scoping is off.
 * When set, the column is server-managed: excluded from the FormRequest and
 * from the TS Create/Update payloads, and forced from auth()->id() on store.
 */
export function ownedByColumn(doc: UdoDocument): string | null {
  const controller = doc.controller ?? 'auto';
  if (controller === 'auto' || controller === 'custom') return null;
  return controller.ownedBy ?? null;
}

/**
 * The resource's tenant key, or null when it is not tenant-scoped.
 *
 * Resolution order:
 *  1. `tenant: false` in the UDO - never tenant-scoped.
 *  2. a key named by the UDO, as `tenant: "column"` or `tenant: { key: ... }` -
 *     that column, which must be declared.
 *  3. the project config's `tenant.key`, but only when this resource declares
 *     a field of that name. A project-wide key is a fact about the schema, so
 *     resources that simply have no such column (the tenant table itself,
 *     reference data) opt out by construction rather than by boilerplate.
 */
export function tenantColumn(doc: UdoDocument, config?: ProjectConfig): string | null {
  if (doc.tenant === false) return null;

  const declared =
    typeof doc.tenant === 'string'
      ? doc.tenant
      : typeof doc.tenant === 'object' && doc.tenant !== null
        ? doc.tenant.key
        : undefined;

  if (declared !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(doc.fields, declared)) {
      throw new Error(
        `${doc.resource}: tenant key '${declared}' is not a declared field. ` +
          `Declare the column, or set tenant: false.`,
      );
    }
    return declared;
  }

  const key = config?.tenant?.key;
  if (key && Object.prototype.hasOwnProperty.call(doc.fields, key)) return key;
  return null;
}

/**
 * Whether parent keys on this tenant-scoped resource are validated through the
 * parent model rather than its table. Default true, which is what the tenant
 * fact has always done.
 *
 * A project that already enforces tenancy at the model layer (route model
 * binding through a global scope, a saving hook) answers 404 for a foreign
 * parent. The scoped check fires earlier, at validation, and answers 422, so
 * turning it off is how such a project keeps its own contract: the parent key
 * falls back to the plain `exists:` rule and the model layer does the rest.
 *
 * Resolution: the UDO's `tenant: { parentValidation: ... }`, else the project
 * config's `tenant.parentValidation`, else true.
 */
export function tenantParentValidation(doc: UdoDocument, config?: ProjectConfig): boolean {
  if (typeof doc.tenant === 'object' && doc.tenant !== null && doc.tenant.parentValidation !== undefined) {
    return doc.tenant.parentValidation;
  }
  return config?.tenant?.parentValidation ?? true;
}

/**
 * The trait applied to a tenant-scoped model base, or null. The trait itself
 * (global scope, fill-on-create) belongs to the project; udo-gen only applies
 * it to the classes it regenerates, so nobody has to remember to.
 */
export function tenantTrait(doc: UdoDocument, config?: ProjectConfig): string | null {
  if (tenantColumn(doc, config) === null) return null;
  const trait = config?.tenant?.trait;
  return trait ? trait.replace(/^\\+/, '') : null;
}

/**
 * Columns the server owns end to end. A client may never supply one, so they
 * are dropped from $fillable, the FormRequest, and the TS write payloads.
 */
export function serverManagedColumns(doc: UdoDocument, config?: ProjectConfig): Set<string> {
  const columns = new Set<string>();
  const owned = ownedByColumn(doc);
  if (owned) columns.add(owned);
  const tenant = tenantColumn(doc, config);
  if (tenant) columns.add(tenant);
  // An issued reference is the server's from store onwards.
  const issued = issuedReferenceColumn(doc);
  if (issued) columns.add(issued);
  return columns;
}

/**
 * The field member URLs address a row by (`routeKey`), or null when rows are
 * addressed by their numeric id. The field is immutable after create: every
 * backend leaves it out of the update payload and rules.
 */
export function routeKeyColumn(doc: UdoDocument): string | null {
  return doc.routeKey ?? null;
}

/** The routeKey field when the server issues it (`format: "reference"`), else null. */
export function issuedReferenceColumn(doc: UdoDocument): string | null {
  const key = doc.routeKey;
  return key !== undefined && doc.fields[key]?.format === 'reference' ? key : null;
}

/**
 * How a resource's references are issued on store: `{scope}-{year}-{NNNN}`,
 * the number max+1 over every row in the scope (soft-deleted rows included)
 * under a lock taken inside the insert's transaction.
 *
 *  - tenant-scoped: the scope is the tenant. The lock is a row lock on the
 *    tenant's own row (`SELECT {codeColumn} ... FOR UPDATE`), which also reads
 *    the tenant code the reference starts with.
 *  - otherwise: the scope is the whole table, locked as a table, and the
 *    reference starts with the UDO's fixed `reference.prefix`.
 */
export interface ReferenceIssue {
  /** The routeKey column the reference is stored in. */
  column: string;
  tenant: {
    /** The resource's tenant key column, e.g. organisation_id. */
    key: string;
    /** The tenant table locked and read, e.g. organisations. */
    table: string;
    /** Its key column, e.g. id. */
    keyColumn: string;
    /** The column holding the tenant's code (project config tenant.codeColumn, default code). */
    codeColumn: string;
  } | null;
  /** The fixed prefix of a resource that is not tenant-scoped. */
  prefix: string | null;
}

export function referenceIssue(doc: UdoDocument, config?: ProjectConfig): ReferenceIssue | null {
  const column = issuedReferenceColumn(doc);
  if (!column) return null;
  const tenant = tenantColumn(doc, config);
  if (tenant) {
    if (doc.reference) {
      throw new Error(
        `${doc.resource}: a tenant-scoped resource's references start with the tenant's code; ` +
          `drop reference.prefix (it is for resources without a tenant).`,
      );
    }
    const refs = doc.fields[tenant]?.references?.split('.');
    const table = refs?.[0] || pluralize(tenant.replace(/_id$/, ''));
    return {
      column,
      tenant: { key: tenant, table, keyColumn: refs?.[1] || 'id', codeColumn: config?.tenant?.codeColumn ?? 'code' },
      prefix: null,
    };
  }
  if (!doc.reference) {
    throw new Error(
      `${doc.resource}: '${column}' is an issued reference but the resource is not tenant-scoped, ` +
        `so it needs a fixed prefix: add "reference": { "prefix": "..." }.`,
    );
  }
  return { column, tenant: null, prefix: doc.reference.prefix };
}

/** Which write endpoints this resource offers. Default 'open' (full CRUD). */
export function writesPolicy(doc: UdoDocument): WritesPolicy {
  return doc.writes ?? 'open';
}

/** True when the generated stack offers store/update/destroy. */
export function offersWrites(doc: UdoDocument): boolean {
  return writesPolicy(doc) === 'open';
}

/**
 * The cast the `laravel` model gives a `date` field: udo-gen's `UdoDay` class
 * cast (app/Casts/UdoDay.php), so the day leaves as a bare `Y-m-d` from the
 * Resource, from `toArray()` and inside a related object alike (docs/WIRE.md
 * section 6.2). A field whose own `cast` is a date cast (`date`,
 * `immutable_date`, `date:...`, `immutable_date:...`) takes it too, the
 * immutable ones as `:immutable`; any other `cast` is the developer's and is
 * kept. Null for a field that is not a `date` or keeps its own cast.
 */
export function dayCast(field: UdoField): string | null {
  if (field.type !== 'date') return null;
  const cast = field.cast;
  if (!cast || cast === 'date' || cast.startsWith('date:')) return 'App\\Casts\\UdoDay';
  if (cast === 'immutable_date' || cast.startsWith('immutable_date:')) return 'App\\Casts\\UdoDay:immutable';
  return null;
}

/** Whether any field of the UDO, or any column of one of its pivots, takes the `UdoDay` cast. */
export function usesDayCast(doc: UdoDocument): boolean {
  const pivotColumns = Object.values(doc.relationships ?? {}).flatMap((rel) =>
    rel.type === 'belongsToMany' && typeof rel.pivot === 'object' ? Object.values(rel.pivot.columns ?? {}) : [],
  );
  return [...Object.values(doc.fields), ...pivotColumns].some((field) => dayCast(field) !== null);
}

/** Whether the UDO is a type-only description (`typeOnly: true`): frontend types and nothing else. */
export function isTypeOnly(doc: UdoDocument): boolean {
  return doc.typeOnly === true;
}

/** The kind of a relation a row can carry: the implied belongsTo or a declared one. */
export type RelationKind = 'belongsTo' | UdoRelationship['type'];

/** One relation of a model, as every generator names and resolves it. */
export interface ModelRelation {
  /** The key it is sent under in a resource body, and the relation method name (camelCase). */
  key: string;
  kind: RelationKind;
  /**
   * The models it can hold. One for every kind except morphTo, which lists
   * its `models` (empty when it declares none: the frontend types it unknown).
   */
  targets: string[];
  /** The foreign key column of an implied belongsTo. */
  foreignKey?: string;
  /** The declaring field (implied belongsTo) or relationship name, as written in the UDO. */
  declaredAs: string;
}

/**
 * The relation a foreignId implies, honouring its `belongsTo` facet: renamed
 * by a string, dropped by false, else the key without `_id` in camelCase. The
 * target is the model `references` names (`users.id` gives `User`), else the
 * key without `_id`; `belongsTo` never changes it.
 */
export function impliedBelongsTo(name: string, field: UdoField): { relationName: string; model: string } | null {
  if (field.type !== 'foreignId') return null;
  return deriveBelongsTo(name, field.references, field.belongsTo);
}

/**
 * Every relation of a model, in WIRE 5.2 order: implied belongsTo in field
 * order, then declared relationships in declaration order. Shared by every
 * generator, so a relation has one name and one target everywhere.
 */
export function modelRelations(doc: UdoDocument): ModelRelation[] {
  const out: ModelRelation[] = [];
  for (const [name, field] of Object.entries(doc.fields)) {
    const implied = impliedBelongsTo(name, field);
    if (!implied) continue;
    out.push({ key: implied.relationName, kind: 'belongsTo', targets: [implied.model], foreignKey: name, declaredAs: name });
  }
  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    const targets = rel.type === 'morphTo' ? [...(rel.models ?? [])] : [rel.model];
    out.push({ key: snakeToCamel(name), kind: rel.type, targets, declaredAs: name });
  }
  return out;
}

/** Whether a field is sent by the API resource: not hidden and not `inResource: false`. */
export function inResourceForm(field: { hidden?: boolean; inResource?: boolean }): boolean {
  return field.hidden !== true && field.inResource !== false;
}

/**
 * A column's part in its `exclusive` group, for the factories: `fill` for the
 * first column of a group (generated even when nullable, so the row holds
 * one value), `empty` for the others (always null), and null outside any
 * group (docs/specs/07-factory-and-exclusive-columns.md).
 */
export function exclusiveRole(doc: UdoDocument, column: string): 'fill' | 'empty' | null {
  for (const group of doc.exclusive ?? []) {
    const at = group.columns.indexOf(column);
    if (at === 0) return 'fill';
    if (at > 0) return 'empty';
  }
  return null;
}

/**
 * What an `exclusive` group asks of one of its columns on a write
 * (docs/WIRE.md section 8.7): `others` are the group's other columns, in
 * declared order; the column prohibits them (Laravel's `prohibits`), and on
 * create, when the group is `required`, is required without all of them
 * (`required_without_all`). Null for a column in no group.
 */
export function exclusivePeers(
  doc: UdoDocument,
  column: string,
): { others: string[]; required: boolean } | null {
  for (const group of doc.exclusive ?? []) {
    if (group.columns.includes(column)) {
      return { others: group.columns.filter((c) => c !== column), required: group.required === true };
    }
  }
  return null;
}

/**
 * The named scopes the generated index applies (`controller.scopes`,
 * docs/WIRE.md section 10.2), in declared order; none for a plain `auto` or a
 * `custom` controller.
 */
export function indexScopes(doc: UdoDocument): string[] {
  return typeof doc.controller === 'object' ? (doc.controller.scopes ?? []) : [];
}

/** A scope's name with its first letter upper-cased: `notArchived` gives `NotArchived`. */
export function scopeTitle(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** A scope's name in snake case, for Rust: `notArchived` gives `not_archived`. */
export function scopeSnake(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}
