import type { ProjectConfig } from '../../config.js';
import type { PrimitiveType, UdoDocument, UdoField, UdoValue } from '../../types.js';
import {
  inResourceForm,
  ownedByColumn,
  referenceIssue,
  routeKeyColumn,
  serverManagedColumns,
  tenantColumn,
  tenantParentValidation,
  type ReferenceIssue,
} from '../../utils/doc.js';
import { deriveBelongsTo, pascalToSnake, snakeToCamel, snakeToPascal, singularize } from '../../utils/naming.js';
import { pivotSpec, pivotTypeName } from '../../utils/pivot.js';
import { dottedEagerLoadMessage } from '../../utils/eager-load.js';
import { readTenantKey, relatedTenantKey, syncTenantKey } from '../pivot-writes.js';
import { goName, goNameFromCamel, goSnake, handlerPackage, modelFile, routeParam, routePath, tableOf, type ModelInfo } from './names.js';
import { goType, goValue, modelPointer, STRING_TYPES, type GoType, type GoValueStruct } from './types.js';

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
  /** The API resource sends it: not hidden and not `inResource: false` (WIRE 5.2). */
  inResource: boolean;
  serverManaged: boolean;
  /** The UDO cast udo gen applies itself: hashed on write, or encrypted at rest. */
  cast: 'hashed' | 'encrypted' | null;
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
  /** The related model's table. */
  table: string;
  /** The related model's soft deletes, when no scope= option already applies them (the handlers filter). */
  filterDeleted: boolean;
  /** The related model's tenant column, when it has one: the handlers keep the current tenant's rows. */
  tenantColumn: string | null;
  /** For a belongsToMany: the element type that carries the pivot object (WIRE section 5.3). */
  pivot?: GoPivot;
}

/** A belongsToMany's pivot: the element type and the join row it scans. */
export interface GoPivot {
  /** The element type: the related model with its join row, `ProjectTagsRow`. */
  type: string;
  parentColumn: string;
  relatedColumn: string;
  parentGo: string;
  relatedGo: string;
  /**
   * The named join-row struct, `ProjectTagsPivot`, when the pivot declares
   * its own columns or timestamps; else the join row is an anonymous struct
   * of the two keys.
   */
  struct: string | null;
  /** The declared pivot columns, typed as model fields of their type are. */
  columns: GoField[];
  timestamps: boolean;
}

export interface SkippedRelation {
  key: string;
  reason: string;
}

export interface GoAppend {
  name: string;
  go: string;
  /** The Go type its method returns, typed as the UDO declares it (a date is a date.Date). */
  returnType: string;
  /** The encoder call for a value of that type, as resource fields encode theirs. */
  encode: (expr: string) => string;
  /** Packages the return type needs in the developer's model file. */
  imports: string[];
  /** The API resource sends it; false keeps it to the related form only. */
  inResource: boolean;
}

/**
 * A resource field (docs/specs/model-types.md 5.4): a value the resource
 * sends that the model does not have, from a hook the developer writes in
 * {pkg}/fields.go.
 */
export interface GoResourceField {
  name: string;
  /** The hook: `fieldCanEdit`. */
  hook: string;
  /** The hook's value type. */
  type: string;
  /** The encoder over an expression of that type. */
  encode: (expr: string) => string;
  imports: string[];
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
  /** Resource fields, in the order the resource sends them; empty when the transformer is custom. */
  resourceFields: GoResourceField[];
  /** The structs the object-valued resource fields need, in resource_udo.go. */
  valueStructs: GoValueStruct[];
  /** Eager loads that resolved to a declared relation, in UDO order. */
  eagerLoad: GoRelation[];
  /** eagerLoad entries that name no relation this model has. */
  skippedEagerLoad: string[];
  /** Plan warnings: relations and eager loads left out, appended values with no method. */
  warnings: string[];
  /** The table of each model under models/, for a parent's soft deletes. */
  models: Map<string, ModelInfo>;
  timestamps: boolean;
  softDeletes: boolean;
  tenant: string | null;
  ownedBy: string | null;
  scopeParents: boolean;
  /** The project's tenant key when this resource is outside tenancy (see relatedTenantKey), else null. */
  relatedTenantKey: string | null;
  /** The project's tenant key when this resource is not tenant-scoped (see syncTenantKey), else null. */
  syncTenantKey: string | null;
  defaultSort: { column: string; desc: boolean } | null;
  pageSize: number;
  /** False: index answers the whole collection (docs/WIRE.md section 7.4). */
  paginate: boolean;
  /** Text columns ?q= searches (docs/WIRE.md section 10.1), in declared order. */
  search: string[];
  writes: 'open' | 'readonly' | 'custom';
  /** The routeKey field member URLs carry instead of the id, or null. */
  routeKey: GoField | null;
  /** How the routeKey is issued on store, when it is an issued reference. */
  issue: ReferenceIssue | null;
}

function controllerKnobs(doc: UdoDocument) {
  const c = doc.controller ?? 'auto';
  if (c === 'auto' || c === 'custom') {
    return { eagerLoad: [] as string[], defaultSort: null, pageSize: 25, paginate: true, search: [] as string[] };
  }
  return {
    eagerLoad: c.eagerLoad ?? [],
    defaultSort: c.defaultSort ?? null,
    pageSize: c.pageSize ?? 25,
    paginate: c.paginate !== false,
    search: c.search ?? [],
  };
}

/** The Eloquent cast each UDO type already gets, which the Go types carry. */
function naturalCast(field: UdoField): string[] {
  const t = field.type;
  if (['string', 'text', 'mediumText', 'longText', 'uuid', 'time', 'binary'].includes(t)) return ['string'];
  if (t === 'date') return ['date', 'immutable_date'];
  if (t === 'dateTime' || t === 'timestamp') return ['datetime', 'immutable_datetime'];
  if (t === 'boolean') return ['boolean', 'bool'];
  if (t === 'json') return ['array', 'json'];
  if (t === 'decimal') return [`decimal:${field.scale ?? 2}`];
  if (t === 'float' || t === 'double') return ['float', 'double', 'real'];
  return ['integer', 'int'];
}

/**
 * The cast udo gen must apply for a field's `cast`, null when the Go type
 * already behaves so. `hashed` and `encrypted` are applied (on string
 * columns); any other cast would be silently ignored, storing or answering
 * something other than PHP does, so it stops generation.
 */
export function castOf(resource: string, name: string, field: UdoField): 'hashed' | 'encrypted' | null {
  const cast = field.cast;
  if (cast === undefined || naturalCast(field).includes(cast)) return null;
  const stringy = STRING_TYPES.includes(field.type);
  if ((cast === 'hashed' || cast === 'encrypted') && stringy) return cast;
  throw new Error(
    `${resource}.${name}: cast '${cast}' is not supported by the laravel-go backend` +
      ((cast === 'hashed' || cast === 'encrypted') && !stringy ? ` on a ${field.type} field (only string and text types)` : '') +
      `. It supports 'hashed' and 'encrypted' on string and text fields, and the cast each type already has (${naturalCast(field).join(', ')}). ` +
      'Remove the cast, or generate this resource with request: "custom" and transformer: "custom" and apply it by hand.',
  );
}

/**
 * An appended value's Go type and encoder: the same mapping as a scalar
 * resource field (`goValue`), so a date append is a `date.Date` sent as a
 * bare day, an instant a `time.Time` sent as UTC with six fraction digits,
 * a decimal a `numeric.Decimal` sent as text at two places (the default
 * scale, as Rust sends one), and an enum its value (docs/WIRE.md 6).
 */
function appendGo(type: PrimitiveType, nullable: boolean): Pick<GoAppend, 'returnType' | 'encode' | 'imports'> {
  if (type === 'decimal') {
    // As a decimal column with the default scale, and as the Rust backend sends one.
    return nullable
      ? { returnType: '*numeric.Decimal', encode: (e) => `udogen.DecimalPtr(${e}, 2)`, imports: ['go.laravel.com/numeric'] }
      : { returnType: 'numeric.Decimal', encode: (e) => `udogen.Decimal(${e}, 2)`, imports: ['go.laravel.com/numeric'] };
  }
  const v = goValue({ type, nullable } as UdoValue, '', '', []);
  return { returnType: v.type, encode: v.encode, imports: v.imports };
}

/** What this resource's own model will hold once generated, as scanModels would read it. */
export function ownModelInfo(doc: UdoDocument): ModelInfo {
  const columns = new Set(['id', ...Object.keys(doc.fields)]);
  if (doc.timestamps ?? true) columns.add('created_at').add('updated_at');
  if (doc.softDeletes) columns.add('deleted_at');
  const methods = new Set(['TableName', 'MarshalJSON']);
  if (doc.softDeletes) methods.add(SOFT_DELETE_SCOPE);
  return { name: doc.resource, table: tableOf(doc), columns, morphTo: new Set(), methods };
}

/** The scope method a udo-gen model with soft deletes declares, named in relation tags. */
export const SOFT_DELETE_SCOPE = 'WithoutTrashed';

/**
 * @param scanned The models in the app (see scanModels); a relation is
 * declared only when its model is among them or is this one.
 */
export function buildGoResource(
  doc: UdoDocument,
  config: ProjectConfig | undefined,
  module: string,
  scanned: Map<string, ModelInfo>,
): GoResource {
  const serverManaged = serverManagedColumns(doc, config);
  const tenant = tenantColumn(doc, config);
  // Outside tenancy too, a tenant-scoped related model's rows are the current tenant's (WIRE 5.3, 5.4).
  const tenantKey = readTenantKey(doc, config);
  const knobs = controllerKnobs(doc);
  const models = new Map(scanned);
  models.set(doc.resource, ownModelInfo(doc));
  const exists = (model: string) => models.has(model);
  const rerun = (model: string) =>
    `no Go model ${model} under models/ yet; generate the ${model} UDO, then run \`udo gen\` on ${doc.resource} again`;
  /** Tag options and handler filters that keep a related model's hidden rows out, as its global scopes do in PHP. */
  const visibility = (model: string, options: string[]) => {
    const info = models.get(model)!;
    const softDeletes = info.columns.has('deleted_at');
    const scoped = softDeletes && info.methods.has(SOFT_DELETE_SCOPE);
    if (scoped) options.push(`scope=${SOFT_DELETE_SCOPE}`);
    return {
      table: info.table,
      filterDeleted: softDeletes && !scoped,
      tenantColumn: tenantKey && info.columns.has(tenantKey) ? tenantKey : null,
    };
  };

  const fields: GoField[] = Object.entries(doc.fields).map(([name, field]) => {
    const cast = castOf(doc.resource, name, field);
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
      inResource: inResourceForm(field),
      serverManaged: serverManaged.has(name),
      cast,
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
    const inferred = deriveBelongsTo(f.name, f.field.references, f.field.belongsTo);
    if (!inferred) continue;
    if (!exists(inferred.model)) {
      skippedRelations.push({ key: inferred.relationName, reason: rerun(inferred.model) });
      continue;
    }
    const go = goNameFromCamel(inferred.relationName);
    const ownerKey = f.field.references?.split('.')[1];
    const options = [`foreign_key=${f.name}`];
    if (ownerKey && ownerKey !== 'id') options.push(`owner_key=${ownerKey}`);
    const seen = visibility(inferred.model, options);
    take({
      key: inferred.relationName,
      go,
      loadName: goSnake(go),
      model: inferred.model,
      many: false,
      tag: `belongs_to,${options.join(',')}`,
      foreignKey: f.name,
      ...seen,
    });
  }

  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    const key = snakeToCamel(name);
    if (rel.type === 'morphTo') {
      skippedRelations.push({ key, reason: 'a morphTo relation is an interface in Laravel Go; declare it by hand' });
      continue;
    }
    if (!exists(rel.model)) {
      skippedRelations.push({ key, reason: rerun(rel.model) });
      continue;
    }
    const morphName = rel.morphName ?? name;
    if (rel.type === 'morphMany' && !models.get(rel.model)!.morphTo.has(morphName)) {
      // Laravel Go panics on a morph_many whose related model has no matching
      // morph_to field, and udo gen never writes one (a morphTo is an
      // interface the developer declares on a hand-written model).
      skippedRelations.push({
        key,
        reason: `a morphMany needs a morph_to field named ${goName(morphName)} on ${rel.model}, which udo gen never writes; declare both by hand`,
      });
      continue;
    }
    const go = goNameFromCamel(key);
    const options: string[] = [];
    let kind: string;
    let pivot: GoRelation['pivot'];
    switch (rel.type) {
      case 'hasOne':
      case 'hasMany':
        kind = rel.type === 'hasOne' ? 'has_one' : 'has_many';
        if (rel.foreignKey) options.push(`foreign_key=${rel.foreignKey}`);
        if (rel.localKey) options.push(`local_key=${rel.localKey}`);
        break;
      case 'belongsToMany': {
        kind = 'belongs_to_many';
        const spec = pivotSpec(doc, name, rel);
        if (spec.tableDeclared || spec.keysDeclared) options.push(`table=${spec.table}`);
        // The pivot key names: Laravel's and Laravel Go's defaults (each model in
        // snake_case with _id), or the ones the UDO names.
        const parentColumn = spec.ownKey;
        const relatedColumn = spec.relatedKey;
        pivot = {
          type: `${doc.resource}${go}Row`,
          parentColumn,
          relatedColumn,
          parentGo: goName(parentColumn),
          relatedGo: goName(relatedColumn) === goName(parentColumn) ? `Related${goName(relatedColumn)}` : goName(relatedColumn),
          struct: spec.extended ? pivotTypeName(spec) : null,
          columns: spec.columns.map(([column, field]) => {
            const type = goType(field);
            const pointer = modelPointer(field);
            return {
              name: column,
              field,
              go: goName(column),
              type,
              pointer,
              modelType: `${pointer ? '*' : ''}${type.model}`,
              hidden: false,
              inResource: true,
              serverManaged: false,
              cast: null,
            };
          }),
          timestamps: spec.timestamps,
        };
        if (spec.keysDeclared) options.push(`parent_column=${parentColumn}`, `related_column=${relatedColumn}`);
        else if (relatedColumn === parentColumn) options.push(`parent_column=${parentColumn}`);
        break;
      }
      case 'morphMany':
        kind = 'morph_many';
        options.push(`name=${morphName}`);
        break;
    }
    const seen = visibility(rel.model, options);
    take({
      key,
      go,
      loadName: goSnake(go),
      model: rel.model,
      many: rel.type !== 'hasOne',
      tag: [kind, ...options].join(','),
      ...seen,
      ...(pivot ? { pivot } : {}),
    });
  }

  const eagerLoad: GoRelation[] = [];
  const skippedEagerLoad: string[] = [];
  for (const entry of knobs.eagerLoad) {
    const rel = relations.find((r) => r.key === entry || r.key === snakeToCamel(entry));
    if (rel) eagerLoad.push(rel);
    else skippedEagerLoad.push(entry);
  }

  const warnings: string[] = [];
  for (const sk of skippedRelations) warnings.push(`${doc.resource}: relation ${sk.key} left out: ${sk.reason}.`);
  for (const entry of skippedEagerLoad) {
    if (entry.includes('.')) {
      warnings.push(`${dottedEagerLoadMessage(doc.resource, entry, 'laravel-go')} Index and show answer without it.`);
      continue;
    }
    const why = skippedRelations.find((sk) => sk.key === entry || sk.key === snakeToCamel(entry));
    warnings.push(
      `${doc.resource}: eagerLoad '${entry}' left out, so index and show answer without it` +
        (why ? ` until the relation is declared (see above).` : `: the UDO declares no relation of that name.`),
    );
  }

  const appends: GoAppend[] = Object.entries(doc.appends ?? {}).map(([name, a]) => ({
    name,
    go: goName(name),
    ...appendGo(a.type, a.nullable === true),
    inResource: a.inResource !== false,
  }));

  // A custom transformer is written by hand: the declared resource fields
  // then only describe what it must send (docs/specs/model-types.md 5.4).
  const valueStructs: GoValueStruct[] = [];
  const resourceFields: GoResourceField[] =
    (doc.transformer ?? 'auto') === 'custom'
      ? []
      : Object.entries(doc.resourceFields ?? {}).map(([name, value]) => {
          const go = goName(name);
          const t = goValue(value, `${localName(modelFile(doc))}${go}`, `the ${doc.resource} resource field ${name}`, valueStructs);
          return { name, hook: `field${go}`, type: t.type, encode: t.encode, imports: t.imports };
        });
  const taken = valueStructs.find((st) => st.name === `${localName(modelFile(doc))}Resource`);
  if (taken) {
    throw new Error(
      `${doc.resource}: the resource field ${taken.of.replace(/^the \w+ resource field /, '')} would generate a Go struct named ${taken.name}, ` +
        'which is the resource function. Rename the field.',
    );
  }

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
    resourceFields,
    valueStructs,
    eagerLoad,
    skippedEagerLoad,
    warnings,
    models,
    timestamps: doc.timestamps ?? true,
    softDeletes: doc.softDeletes ?? false,
    tenant,
    ownedBy: ownedByColumn(doc),
    scopeParents: tenant !== null && tenantParentValidation(doc, config),
    relatedTenantKey: relatedTenantKey(doc, config),
    syncTenantKey: syncTenantKey(doc, config),
    defaultSort,
    pageSize: knobs.pageSize,
    paginate: knobs.paginate,
    search: knobs.search,
    writes: doc.writes ?? 'open',
    routeKey: fields.find((f) => f.name === routeKeyColumn(doc)) ?? null,
    issue: referenceIssue(doc, config),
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
