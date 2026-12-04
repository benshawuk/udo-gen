import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoDocument, WritesPolicy } from '../types.js';
import { defaultTable, snakeToCamel } from '../utils/naming.js';
import { routeWildcard } from '../utils/laravel-singular.js';
import { indexScopes, modelRelations, offersWrites, writesPolicy } from '../utils/doc.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

export interface ControllerBaseContext {
  resource: string;
  /**
   * The bound model's parameter: the route wildcard Laravel's apiResource()
   * names (`{medium}` for a media table), in camelCase, so implicit route
   * model binding finds it.
   */
  modelVar: string;
  eagerLoad: string[];
  defaultSortColumn: string | null;
  defaultSortDirection: 'asc' | 'desc';
  pageSize: number;
  /** False: index() answers the whole collection, unpaginated. */
  paginate: boolean;
  /** Text columns ?q= searches, in declaration order; empty for none. */
  search: string[];
  /** Named scopes index() applies, each the model's local scope once written. */
  scopes: string[];
  ownedBy: string | null;
  /** Declared write policy, for the class docblock. */
  writes: WritesPolicy;
  /** False for readonly/custom: no store, update or destroy is generated. */
  emitWrites: boolean;
}

/**
 * The relation an eagerLoad entry names, as the model base declares it: the
 * relation key itself, its snake_case spelling, or the foreignId or
 * relationship it was declared by (`reviewed_by` loads `reviewer` when the
 * field says `belongsTo: "reviewer"`). An entry that names none is kept as
 * written, for a relation the model extension declares by hand.
 */
export function resolveEagerLoad(doc: UdoDocument, entry: string): string {
  const relations = modelRelations(doc);
  const found =
    relations.find((rel) => rel.key === entry) ??
    relations.find((rel) => rel.key === snakeToCamel(entry)) ??
    relations.find((rel) => rel.declaredAs === entry);
  return found ? found.key : entry;
}

function controllerKnobs(doc: UdoDocument): {
  eagerLoad: string[];
  defaultSort: string | null;
  pageSize: number;
  paginate: boolean;
  search: string[];
  ownedBy: string | null;
} {
  const controller = doc.controller ?? 'auto';
  if (controller === 'auto' || controller === 'custom') {
    return { eagerLoad: [], defaultSort: null, pageSize: 25, paginate: true, search: [], ownedBy: null };
  }
  return {
    eagerLoad: [...new Set((controller.eagerLoad ?? []).map((entry) => resolveEagerLoad(doc, entry)))],
    defaultSort: controller.defaultSort ?? null,
    pageSize: controller.pageSize ?? 25,
    paginate: controller.paginate !== false,
    search: controller.search ?? [],
    ownedBy: controller.ownedBy ?? null,
  };
}

export function buildControllerBaseContext(doc: UdoDocument): ControllerBaseContext {
  const knobs = controllerKnobs(doc);
  let defaultSortColumn: string | null = null;
  let defaultSortDirection: 'asc' | 'desc' = 'asc';
  if (knobs.defaultSort) {
    if (knobs.defaultSort.startsWith('-')) {
      defaultSortColumn = knobs.defaultSort.slice(1);
      defaultSortDirection = 'desc';
    } else {
      defaultSortColumn = knobs.defaultSort;
      defaultSortDirection = 'asc';
    }
  }

  return {
    resource: doc.resource,
    modelVar: snakeToCamel(routeWildcard(doc.table ?? defaultTable(doc.resource))),
    eagerLoad: knobs.eagerLoad,
    defaultSortColumn,
    defaultSortDirection,
    pageSize: knobs.pageSize,
    paginate: knobs.paginate,
    search: knobs.search,
    scopes: indexScopes(doc),
    ownedBy: knobs.ownedBy,
    writes: writesPolicy(doc),
    emitWrites: offersWrites(doc),
  };
}

export async function renderControllerBase(doc: UdoDocument): Promise<string> {
  const ctx = buildControllerBaseContext(doc);
  const rendered = await eta.renderAsync('controller-base', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for controller-base template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

export async function renderControllerExtension(doc: UdoDocument): Promise<string> {
  const ctx = {
    resource: doc.resource,
    modelVar: snakeToCamel(routeWildcard(doc.table ?? defaultTable(doc.resource))),
  };
  const rendered = await eta.renderAsync('controller-extension', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for controller-extension template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
