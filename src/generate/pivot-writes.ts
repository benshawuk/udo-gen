import type { ProjectConfig } from '../config.js';
import type { UdoDocument, UdoField } from '../types.js';
import { tenantColumn, tenantParentValidation } from '../utils/doc.js';
import { pascalToCamel, snakeToPascal } from '../utils/naming.js';
import { payloadKey, pivotSpecs, relationSegment, writesItems, type PivotSpec } from '../utils/pivot.js';
import { buildFieldRules } from './form-request.js';

/**
 * The relation writes a UDO opts into (`pivot.sync`, docs/WIRE.md section
 * 5.4), resolved once for every backend: which relations a store or update
 * body carries and under which key, which have their own endpoints, how a
 * related id is checked, and each pivot column's rules.
 */
export interface PivotWrite {
  spec: PivotSpec;
  /** The relation's key, as the model and the resource name it (`labels`). */
  relation: string;
  /** The relation in PascalCase, for method names (`Labels`: `syncLabels`). */
  pascal: string;
  /** The endpoint's path segment after the member (`labels`, `team-members`). */
  segment: string;
  /** The store and update body key, under `sync: ["payload"]` (`labels`, `member_ids`). */
  payloadKey: string;
  /** Each related row is written as `{id, ...pivot columns}` rather than a bare id. */
  items: boolean;
  payload: boolean;
  endpoint: boolean;
  /**
   * A related id is checked through the related model, in the current tenant
   * and not soft-deleted (the owner is tenant-scoped and parent validation is
   * on, as for a foreignId, WIRE section 9.1), rather than on its table
   * directly. Either way a related model whose resource is `ownedBy` has
   * only the current user's rows.
   */
  scoped: boolean;
  /**
   * When the resource is not tenant-scoped but the project has a tenant key
   * and parent validation is on: that key. A related id is then read through
   * the related model, as `scoped` reads it, whenever the related model is
   * tenant-scoped (its table has the key), so a write from outside tenancy
   * never links another tenant's row; null otherwise.
   */
  relatedTenantKey: string | null;
  /**
   * When the resource is not tenant-scoped but the project has a tenant key:
   * that key. A sync then replaces only the links to the current tenant's
   * rows of a tenant-scoped related model (its table has the key), the links
   * its answers and eager loads read, so a link made from another tenant is
   * neither seen nor removed; null otherwise (see syncTenantKey).
   */
  syncTenantKey: string | null;
  /** The pivot columns an item may carry, each with its lead (WIRE 5.4). */
  columns: PivotWriteColumn[];
}

export interface PivotWriteColumn {
  name: string;
  field: UdoField;
  /** `required` for a required column, `nullable` for a nullable one, else `sometimes`, so a null fails its type rule. */
  lead: 'required' | 'nullable' | 'sometimes';
  /** The rules after the lead, as Laravel strings, in WIRE section 8.1's order. */
  rules: string[];
}

export function pivotWrites(doc: UdoDocument, config?: ProjectConfig): PivotWrite[] {
  const scoped = tenantColumn(doc, config) !== null && tenantParentValidation(doc, config);
  const relatedTenant = relatedTenantKey(doc, config);
  return pivotSpecs(doc)
    .filter((spec) => spec.sync.length > 0)
    .map((spec) => {
      const relation = pascalToCamel(snakeToPascal(spec.relation.replace(/([a-z0-9])([A-Z])/g, '$1_$2')));
      return {
        spec,
        relation,
        pascal: snakeToPascal(spec.relation.replace(/([a-z0-9])([A-Z])/g, '$1_$2')),
        segment: relationSegment(spec),
        payloadKey: payloadKey(spec),
        items: writesItems(spec),
        payload: spec.sync.includes('payload'),
        endpoint: spec.sync.includes('endpoint'),
        scoped,
        relatedTenantKey: relatedTenant,
        syncTenantKey: syncTenantKey(doc, config),
        columns: spec.columns.map(([name, field]) => {
          const lead = field.required ? 'required' : field.nullable ? 'nullable' : 'sometimes';
          return { name, field, lead, rules: buildFieldRules(name, field).rules.filter((r) => r !== 'nullable') };
        }),
      };
    });
}

/**
 * The project's tenant key when `doc` is not tenant-scoped but the project has
 * tenancy with parent validation on (`PivotWrite.relatedTenantKey`), else null.
 */
export function relatedTenantKey(doc: UdoDocument, config?: ProjectConfig): string | null {
  const key = config?.tenant?.key ?? null;
  return key !== null && tenantColumn(doc, config) === null && tenantParentValidation(doc, config) ? key : null;
}

/**
 * The project's tenant key when `doc` is not tenant-scoped, else null
 * (`PivotWrite.syncTenantKey`): from outside tenancy a tenant-scoped related
 * model's rows are read in the current tenant (readTenantKey), so a sync
 * replaces only the links to those rows, the ones the caller can see. Under
 * tenancy every link is to a row of the member's own tenant already.
 */
export function syncTenantKey(doc: UdoDocument, config?: ProjectConfig): string | null {
  return tenantColumn(doc, config) === null ? (config?.tenant?.key ?? null) : null;
}

/**
 * The tenant key a resource reads its related rows in, for its eager loads and its relation
 * writes' answers (docs/WIRE.md 5.3, 5.4): its own under tenancy, else the project's, so from
 * outside tenancy a tenant-scoped related model is still read in the current tenant, as its
 * tenant scope reads it in PHP whatever the parent; null without tenancy.
 */
export function readTenantKey(doc: UdoDocument, config?: ProjectConfig): string | null {
  return tenantColumn(doc, config) ?? config?.tenant?.key ?? null;
}

/** The relations a store or update body carries. */
export function payloadWrites(doc: UdoDocument, config?: ProjectConfig): PivotWrite[] {
  return pivotWrites(doc, config).filter((w) => w.payload);
}

/** The relations with their own sync, attach and detach endpoints. */
export function endpointWrites(doc: UdoDocument, config?: ProjectConfig): PivotWrite[] {
  return pivotWrites(doc, config).filter((w) => w.endpoint);
}

/** The three endpoint actions, their verb and the method name prefix every backend uses. */
export const PIVOT_ACTIONS = [
  { action: 'sync', verb: 'PUT' },
  { action: 'attach', verb: 'POST' },
  { action: 'detach', verb: 'DELETE' },
] as const;

export type PivotAction = (typeof PIVOT_ACTIONS)[number]['action'];

/**
 * One rule row of a relation write, as PHP writes it: the body key pattern
 * and the rule list. `prefix` is the list's own key (`labels`, `items`,
 * `ids`), `lead` the list's lead (`sometimes` in a store or update body,
 * `present` for an endpoint), `exists` the PHP expression that checks one id.
 */
export function phpRuleRows(
  write: PivotWrite,
  prefix: string,
  listLead: 'sometimes' | 'present',
  exists: string,
  itemsForm: boolean,
): { key: string; expression: string }[] {
  const quote = (r: string) => `'${r}'`;
  const rows: { key: string; expression: string }[] = [{ key: prefix, expression: `[${[listLead, 'array'].map(quote).join(', ')}]` }];
  if (!itemsForm) {
    rows.push({ key: `${prefix}.*`, expression: `['bail', 'integer', ${exists}]` });
    return rows;
  }
  rows.push({ key: `${prefix}.*.id`, expression: `['bail', 'required', 'integer', ${exists}]` });
  for (const c of write.columns) {
    rows.push({ key: `${prefix}.*.${c.name}`, expression: `[${[c.lead, ...c.rules].map(quote).join(', ')}]` });
  }
  return rows;
}

/**
 * The PHP expression that checks one related id: through the model in the tenant, or on its
 * table directly (through the model too when it is tenant-scoped, outside tenancy), and only
 * among the current user's rows when the related model is owned.
 */
export function phpExists(write: PivotWrite, receiver: '$this'): string {
  const tenant = write.relatedTenantKey ? `, '${write.relatedTenantKey}'` : '';
  return `${receiver}->existsRelatedItem(\\App\\Models\\${write.spec.model}::class, ${write.scoped}${tenant})`;
}
