import type { ProjectConfig } from '../../config.js';
import type { PrimitiveType, UdoDocument, UdoField } from '../../types.js';
import { ownedByColumn, serverManagedColumns, tenantColumn, tenantParentValidation } from '../../utils/doc.js';
import { deriveBelongsTo, snakeToCamel, snakeToPascal, singularize } from '../../utils/naming.js';
import { goName, goNameFromCamel, goSnake, handlerPackage, modelFile, routeParam, routePath, tableOf } from './names.js';
import { goType, modelPointer, type GoType } from './types.js';

/**
 * Everything the laravel-go artifacts need to know about one UDO, worked out
 * once: Go names and types for each field, the relations that can be
 * declared (their models exist), the eager loads, tenancy and ownership.
 */

export interface GoField {
  name: string;
  field: UdoField;
  go: string;
  type: GoType;
  pointer: boolean;
  /** The model field's Go type, with its pointer. */
  modelType: string;
  hidden: boolean;
  serverManaged: boolean;
}

export interface GoRelation {
  /** The resource key (WIRE section 5.2): camelCase. */
  key: string;
  /** The Go field. */
  go: string;
  /** The relation name Laravel Go loads it by: the field in snake_case. */
  loadName: string;
  model: string;
  many: boolean;
  tag: string;
  /** For an implied belongsTo, the foreign key field. */
  foreignKey?: string;
}

export interface SkippedRelation {
  key: string;
  reason: string;
}

export interface GoAppend {
  name: string;
  go: string;
  returnType: string;
}

export interface GoResource {
  doc: UdoDocument;
  resource: string;
  table: string;
  module: string;
  pkg: string;
  modelFile: string;
  routePath: string;
  routeParam: string;
  fields: GoField[];
  relations: GoRelation[];
  skippedRelations: SkippedRelation[];
  appends: GoAppend[];
  /** Eager loads that resolved to a declared relation, in UDO order. */
  eagerLoad: GoRelation[];
  /** eagerLoad entries that name no relation this model has. */
  skippedEagerLoad: string[];
  timestamps: boolean;
  softDeletes: boolean;
  tenant: string | null;
  ownedBy: string | null;
  scopeParents: boolean;
  defaultSort: { column: string; desc: boolean } | null;
  pageSize: number;
  writes: 'open' | 'readonly' | 'custom';
}

function controllerKnobs(doc: UdoDocument) {
  const c = doc.controller ?? 'auto';
  if (c === 'auto' || c === 'custom') return { eagerLoad: [] as string[], defaultSort: null, pageSize: 25 };
  return { eagerLoad: c.eagerLoad ?? [], defaultSort: c.defaultSort ?? null, pageSize: c.pageSize ?? 25 };
}

function appendGoType(type: PrimitiveType, nullable: boolean): string {
  let base: string;
  if (['string', 'text', 'mediumText', 'longText', 'uuid', 'time'].includes(type)) base = 'string';
  else if (type === 'boolean') base = 'bool';
  else if (type === 'float' || type === 'double') base = 'float64';
  else if (type.toLowerCase().includes('integer') || type === 'foreignId') base = 'int64';
  else return 'any';
  return nullable ? `*${base}` : base;
}

/**
 * @param models Go model types that exist in the app (see knownModels); a
 * relation is declared only when its model is among them or is this one.
 */
export function buildGoResource(
  doc: UdoDocument,
  config: ProjectConfig | undefined,
  module: string,
  models: Set<string>,
): GoResource {
  const serverManaged = serverManagedColumns(doc, config);
  const tenant = tenantColumn(doc, config);
  const knobs = controllerKnobs(doc);
  const exists = (model: string) => model === doc.resource || models.has(model);

  const fields: GoField[] = Object.entries(doc.fields).map(([name, field]) => {
    const type = goType(field);
    const pointer = modelPointer(field);
    return {
      name,
      field,
      go: goName(name),
      type,
      pointer,
      modelType: `${pointer ? '*' : ''}${type.model}`,
      hidden: field.hidden === true,
      serverManaged: serverManaged.has(name),
    };
  });
  const fieldNames = new Set(fields.map((f) => f.go));

  const relations: GoRelation[] = [];
  const skippedRelations: SkippedRelation[] = [];
  const take = (rel: GoRelation) => {
    if (fieldNames.has(rel.go) || relations.some((r) => r.go === rel.go)) {
      skippedRelations.push({ key: rel.key, reason: `its Go name ${rel.go} is taken` });
      return;
    }
    relations.push(rel);
  };

  for (const f of fields) {
    if (f.field.type !== 'foreignId') continue;
    const inferred = deriveBelongsTo(f.name, f.field.references);
    if (!inferred) continue;
    if (!exists(inferred.model)) {
      skippedRelations.push({ key: inferred.relationName, reason: `no Go model ${inferred.model} under models/` });
      continue;
    }
    const go = goNameFromCamel(inferred.relationName);
    const ownerKey = f.field.references?.split('.')[1];
    const options = [`foreign_key=${f.name}`];
    if (ownerKey && ownerKey !== 'id') options.push(`owner_key=${ownerKey}`);
    take({
      key: inferred.relationName,
      go,
      loadName: goSnake(go),
      model: inferred.model,
      many: false,
      tag: `belongs_to,${options.join(',')}`,
      foreignKey: f.name,
    });
  }

  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    const key = snakeToCamel(name);
    if (rel.type === 'morphTo') {
      skippedRelations.push({ key, reason: 'a morphTo relation is an interface in Laravel Go; declare it by hand' });
      continue;
    }
    if (!exists(rel.model)) {
      skippedRelations.push({ key, reason: `no Go model ${rel.model} under models/` });
      continue;
    }
    const go = goNameFromCamel(key);
    const options: string[] = [];
    let kind: string;
    switch (rel.type) {
      case 'hasOne':
      case 'hasMany':
        kind = rel.type === 'hasOne' ? 'has_one' : 'has_many';
        if (rel.foreignKey) options.push(`foreign_key=${rel.foreignKey}`);
        if (rel.localKey) options.push(`local_key=${rel.localKey}`);
        break;
      case 'belongsToMany':
        kind = 'belongs_to_many';
        if (rel.pivot) options.push(`table=${rel.pivot}`);
        break;
      case 'morphMany':
        kind = 'morph_many';
        options.push(`name=${rel.morphName ?? name}`);
        break;
    }
    take({
      key,
      go,
      loadName: goSnake(go),
      model: rel.model,
      many: rel.type !== 'hasOne',
      tag: [kind, ...options].join(','),
    });
  }

  const eagerLoad: GoRelation[] = [];
  const skippedEagerLoad: string[] = [];
  for (const entry of knobs.eagerLoad) {
    const rel = relations.find((r) => r.key === entry || r.key === snakeToCamel(entry));
    if (rel) eagerLoad.push(rel);
    else skippedEagerLoad.push(entry);
  }

  const appends: GoAppend[] = Object.entries(doc.appends ?? {}).map(([name, a]) => ({
    name,
    go: goName(name),
    returnType: appendGoType(a.type, a.nullable === true),
  }));

  let defaultSort: GoResource['defaultSort'] = null;
  if (knobs.defaultSort) {
    defaultSort = knobs.defaultSort.startsWith('-')
      ? { column: knobs.defaultSort.slice(1), desc: true }
      : { column: knobs.defaultSort, desc: false };
  }

  return {
    doc,
    resource: doc.resource,
    table: tableOf(doc),
    module,
    pkg: handlerPackage(doc),
    modelFile: modelFile(doc),
    routePath: routePath(doc),
    routeParam: routeParam(doc),
    fields,
    relations,
    skippedRelations,
    appends,
    eagerLoad,
    skippedEagerLoad,
    timestamps: doc.timestamps ?? true,
    softDeletes: doc.softDeletes ?? false,
    tenant,
    ownedBy: ownedByColumn(doc),
    scopeParents: tenant !== null && tenantParentValidation(doc, config),
    defaultSort,
    pageSize: knobs.pageSize,
    writes: doc.writes ?? 'open',
  };
}

/** The resource's model type in its own package, and from another (`models.Project`). */
export function modelRef(r: GoResource): string {
  return `models.${r.resource}`;
}

/** A field's lower-camel local variable name. */
export function localName(name: string): string {
  const pascal = snakeToPascal(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

export { singularize };
