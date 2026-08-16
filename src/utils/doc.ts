import type { ProjectConfig } from '../config.js';
import type { UdoDocument, WritesPolicy } from '../types.js';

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
 *  2. `tenant: "column"` in the UDO - that column (which must be declared).
 *  3. the project config's `tenant.key`, but only when this resource declares
 *     a field of that name. A project-wide key is a fact about the schema, so
 *     resources that simply have no such column (the tenant table itself,
 *     reference data) opt out by construction rather than by boilerplate.
 */
export function tenantColumn(doc: UdoDocument, config?: ProjectConfig): string | null {
  if (doc.tenant === false) return null;

  if (typeof doc.tenant === 'string') {
    if (!Object.prototype.hasOwnProperty.call(doc.fields, doc.tenant)) {
      throw new Error(
        `${doc.resource}: tenant key '${doc.tenant}' is not a declared field. ` +
          `Declare the column, or set tenant: false.`,
      );
    }
    return doc.tenant;
  }

  const key = config?.tenant?.key;
  if (key && Object.prototype.hasOwnProperty.call(doc.fields, key)) return key;
  return null;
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
  return columns;
}

/** Which write endpoints this resource offers. Default 'open' (full CRUD). */
export function writesPolicy(doc: UdoDocument): WritesPolicy {
  return doc.writes ?? 'open';
}

/** True when the generated stack offers store/update/destroy. */
export function offersWrites(doc: UdoDocument): boolean {
  return writesPolicy(doc) === 'open';
}
