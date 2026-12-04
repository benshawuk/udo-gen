import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument, UdoField, PrimitiveType } from '../types.js';
import { defaultTable } from '../utils/naming.js';
import { issuedReferenceColumn, isTypeOnly, routeKeyColumn, serverManagedColumns, writesPolicy } from '../utils/doc.js';
import { buildModelTypes, readTs, relatedName, typeBody, zodBody, type ModelTypes } from './model-types.js';
import { pivotWrites, type PivotWrite } from './pivot-writes.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

const STRING_TYPES: PrimitiveType[] = ['string', 'text', 'longText', 'mediumText'];
const INT_TYPES: PrimitiveType[] = [
  'integer',
  'bigInteger',
  'tinyInteger',
  'unsignedInteger',
  'unsignedTinyInteger',
  'smallInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
  'foreignId',
];
const UNSIGNED_TYPES: PrimitiveType[] = [
  'unsignedInteger',
  'unsignedTinyInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
  'foreignId',
];

function endpointFromTable(table: string): string {
  return `/api/${table.replace(/_/g, '-')}`;
}

function queryKeyFromTable(table: string): string {
  return table.replace(/_/g, '-');
}

/**
 * Returns the base Zod expression for a field, BEFORE applying nullable/optional modifiers.
 */
function baseZodExpression(field: UdoField): string {
  // Enum overrides everything (must be string/number literal list)
  if (Array.isArray(field.values) && field.values.length > 0) {
    const allStrings = field.values.every((v) => typeof v === 'string');
    if (allStrings) {
      const literals = field.values.map((v) => `'${String(v)}'`).join(', ');
      return `z.enum([${literals}])`;
    }
    const literals = field.values.map((v) => `z.literal(${JSON.stringify(v)})`).join(', ');
    return `z.union([${literals}])`;
  }

  if (STRING_TYPES.includes(field.type)) {
    let expr = 'z.string()';
    switch (field.format) {
      case 'email':
        expr += '.email()';
        break;
      case 'url':
        expr += '.url()';
        break;
      case 'uuid':
        expr += '.uuid()';
        break;
      case 'ipAddress':
        // zod v4 removed z.string().ip(); a regex keeps the chain a ZodString
        // and works on both v3 and v4
        expr += ".regex(/^((\\d{1,3}\\.){3}\\d{1,3}|[0-9a-fA-F:]+)$/, 'Invalid IP address')";
        break;
      case 'slug':
        expr += ".regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be kebab-case')";
        break;
    }
    if (typeof field.length === 'number') expr += `.length(${field.length})`;
    if (field.required && typeof field.min !== 'number' && typeof field.length !== 'number') {
      expr += '.min(1)';
    }
    if (typeof field.min === 'number') expr += `.min(${field.min})`;
    if (typeof field.max === 'number') expr += `.max(${field.max})`;
    return expr;
  }

  if (INT_TYPES.includes(field.type)) {
    let expr = 'z.number().int()';
    if (UNSIGNED_TYPES.includes(field.type)) expr += '.nonnegative()';
    if (typeof field.min === 'number') expr += `.min(${field.min})`;
    if (typeof field.max === 'number') expr += `.max(${field.max})`;
    return expr;
  }

  if (field.type === 'decimal' || field.type === 'float' || field.type === 'double') {
    // Decimals serialised as strings to preserve precision; numerics as numbers
    if (field.type === 'decimal') {
      return "z.string().regex(/^-?\\d+(\\.\\d+)?$/, 'Must be a decimal')";
    }
    let expr = 'z.number()';
    if (typeof field.min === 'number') expr += `.min(${field.min})`;
    if (typeof field.max === 'number') expr += `.max(${field.max})`;
    return expr;
  }

  if (field.type === 'boolean') return 'z.boolean()';

  if (field.type === 'date') return 'z.string().date()';
  if (field.type === 'dateTime' || field.type === 'timestamp') {
    return 'z.string().datetime({ offset: true })';
  }

  if (field.type === 'time') return "z.string().regex(/^\\d{2}:\\d{2}(:\\d{2})?$/)";

  if (field.type === 'json') return 'z.unknown()';

  if (field.type === 'uuid') return 'z.string().uuid()';

  if (field.type === 'binary') return 'z.string()';

  return 'z.unknown()';
}

function withModifiers(expr: string, field: UdoField): string {
  let result = expr;
  if (field.nullable) result += '.nullable()';
  if (!field.required) result += '.optional()';
  return result;
}

export interface TsField {
  name: string;
  zod: string;
  /** The field's read type, as Shape and Related give it. */
  shapeType: string;
  isRequired: boolean;
}

export interface TsModuleContext {
  resource: string;
  table: string;
  endpoint: string;
  queryKey: string;
  labelKey: string;
  fields: TsField[];
  fieldsMetadata: { name: string; meta: string }[];
  /** The columns the read Shape carries (not hidden, not `inResource: false`), with their read types. */
  shapeFields: { name: string; shapeType: string }[];
  /** The read types: Shape, Related, Relations and the read schemas (./model-types.ts). */
  model: ModelTypes;
  /** The `import type` lines for the wire aliases and relation targets, each ending in a newline. */
  importLines: string;
  /** importLines followed by a blank line, or nothing when there are none. */
  importBlock: string;
  /** The Shape, Related, Relations and Model declarations. */
  readTypes: string;
  readSchemaBody: string;
  relatedSchemaBody: string;
  /** False for `writes: "readonly"`: no create/update schemas or types. */
  emitWriteSchemas: boolean;
  /** False when index answers the whole collection (controller.paginate: false). */
  paginated: boolean;
  /** Text columns index searches with ?q=. */
  search: string[];
  /** The exclusive groups the write schemas check. */
  exclusive: { columns: string[]; required: boolean }[];
  /** The routeKey field member URLs carry, or null for the id. */
  routeKey: string | null;
  /** True when the client sends the routeKey on create (it is not issued), so update omits it. */
  routeKeyInCreate: boolean;
  /** True when the server issues the routeKey as a reference. */
  issued: boolean;
  /** The item schemas of relation writes (docs/WIRE.md 5.4), each ending in a blank line, or ''. */
  relationItems: string;
  /** The createSchema lines of the relations a store or update body carries. */
  relationFields: { name: string; zod: string }[];
}

function fieldMetadataExpr(field: UdoField): string {
  const props: string[] = [];
  props.push(`type: '${field.type}'`);
  if (field.format) props.push(`format: '${field.format}'`);
  if (field.required) props.push('required: true');
  if (field.nullable) props.push('nullable: true');
  if (field.unique) props.push('unique: true');
  if (typeof field.max === 'number') props.push(`max: ${field.max}`);
  if (typeof field.min === 'number') props.push(`min: ${field.min}`);
  if (typeof field.length === 'number') props.push(`length: ${field.length}`);
  if (Array.isArray(field.values)) {
    const vs = field.values
      .map((v) => (typeof v === 'string' ? `'${v}'` : String(v)))
      .join(', ');
    props.push(`values: [${vs}] as const`);
  }
  return `{ ${props.join(', ')} }`;
}

export function buildTsModuleContext(
  doc: UdoDocument,
  config?: ProjectConfig,
): TsModuleContext {
  const table = doc.table ?? defaultTable(doc.resource);
  // Server-managed columns (ownedBy, the tenant key) are readable in the
  // Shape, but never part of the Create/Update payloads or the field metadata.
  const serverManaged = serverManagedColumns(doc, config);
  const writable = Object.entries(doc.fields).filter(([name]) => !serverManaged.has(name));
  const fields: TsField[] = writable.map(([name, field]) => ({
    name,
    zod: withModifiers(baseZodExpression(field), field),
    shapeType: readTs(field, new Set()),
    isRequired: field.required ?? false,
  }));
  const fieldsMetadata = writable.map(([name, field]) => ({
    name,
    meta: fieldMetadataExpr(field),
  }));
  const model = buildModelTypes(doc);
  const importLines = moduleImports(model);
  return {
    resource: doc.resource,
    table,
    endpoint: endpointFromTable(table),
    queryKey: queryKeyFromTable(table),
    labelKey: table,
    fields,
    fieldsMetadata,
    shapeFields: model.shape
      .filter((key) => Object.prototype.hasOwnProperty.call(doc.fields, key.name))
      .map((key) => ({ name: key.name, shapeType: key.ts })),
    model,
    importLines,
    importBlock: importLines ? `${importLines}\n` : '',
    readTypes: readTypes(model),
    readSchemaBody: zodBody(model.shape),
    relatedSchemaBody: zodBody(model.related),
    emitWriteSchemas: writesPolicy(doc) !== 'readonly',
    routeKey: routeKeyColumn(doc),
    routeKeyInCreate: fields.some((f) => f.name === doc.routeKey),
    issued: issuedReferenceColumn(doc) !== null,
    paginated: typeof doc.controller !== 'object' || doc.controller.paginate !== false,
    search: typeof doc.controller === 'object' ? (doc.controller.search ?? []) : [],
    // Every column of a group is writable: validation refuses the server's
    // columns and binary ones, so the groups are checked whole, as the
    // server checks them.
    exclusive: (doc.exclusive ?? []).map((g) => ({ columns: [...g.columns], required: g.required === true })),
    ...relationWriteParts(doc, config),
  };
}

/** `labelsItemSchema`: the Zod schema of one item of a relation write. */
export function itemSchemaName(write: PivotWrite): string {
  return `${write.relation}ItemSchema`;
}

/** `LabelsItem`: the type of one item of a relation write. */
export function itemTypeName(write: PivotWrite): string {
  return `${write.pascal}Item`;
}

/**
 * The frontend side of relation writes (docs/WIRE.md section 5.4): for each
 * relation written as `{id, ...pivot columns}` items, the item's schema and
 * type, each pivot column typed as a field of its type is; and the keys the
 * create and update schemas gain for the relations their bodies carry.
 */
function relationWriteParts(doc: UdoDocument, config?: ProjectConfig): Pick<TsModuleContext, 'relationItems' | 'relationFields'> {
  if (writesPolicy(doc) === 'readonly' && !pivotWrites(doc, config).some((w) => w.endpoint)) {
    return { relationItems: '', relationFields: [] };
  }
  const writes = pivotWrites(doc, config);
  const items = writes
    .filter((w) => w.items)
    .map((w) => {
      const lines = [
        `/** One item of a ${w.relation} write: a ${w.spec.model}'s id and the pivot values to store with it. */`,
        `export const ${itemSchemaName(w)} = z.object({`,
        '  id: z.number().int(),',
        ...w.columns.map((c) => `  ${c.name}: ${withModifiers(baseZodExpression(c.field), c.field)},`),
        '});',
        '',
        `/** Type derived from ${itemSchemaName(w)}. */`,
        `export type ${itemTypeName(w)} = z.infer<typeof ${itemSchemaName(w)}>;`,
        '',
        '',
      ];
      return lines.join('\n');
    })
    .join('');
  const relationFields =
    writesPolicy(doc) === 'open'
      ? writes
          .filter((w) => w.payload)
          .map((w) => ({
            name: w.payloadKey,
            zod: `z.array(${w.items ? itemSchemaName(w) : 'z.number().int()'}).optional()`,
          }))
      : [];
  return { relationItems: items, relationFields };
}

/** The `import type` lines of a module: the wire aliases it uses, then each relation target's Related. */
function moduleImports(model: ModelTypes): string {
  const lines: string[] = [];
  if (model.wireAliases.length > 0) {
    lines.push(`import type { ${model.wireAliases.join(', ')} } from './wire-types';`);
  }
  for (const target of model.imports) {
    lines.push(`import type { Related as ${relatedName(target, model.resource)} } from './${target}';`);
  }
  return lines.map((line) => `${line}\n`).join('');
}

/** Shape, Related, Relations and Model, with the comments for a full UDO or a type-only description. */
function readTypes(model: ModelTypes): string {
  const r = model.resource;
  const shapeDoc = model.typeOnly
    ? `/** A ${r} as the app's own resource sends it, as the description declares. */`
    : `/** A ${r} as its API resource sends it (show, index rows, store, update), without relations. */`;
  const relatedDoc = model.typeOnly
    ? `/** A ${r} inside another resource that loaded it: the row as toArray() writes it. */`
    : [
        '/**',
        ` * A ${r} inside another resource that loaded it (docs/WIRE.md 5.3): the row`,
        " * as Eloquent's toArray() writes it. Columns the resource leaves out are here;",
        ' * resource fields are not.',
        ' */',
      ].join('\n');
  const relations =
    model.relations.length === 0
      ? `/** ${r} declares no relations. */\nexport type Relations = Record<never, never>;\n`
      : `/** Each relation a ${r} body can carry, under its key, as it arrives when loaded. */\n` +
        `export type Relations = {\n${model.relations.map((rel) => `  ${rel.key}: ${rel.ts};\n`).join('')}};\n`;
  return (
    `${shapeDoc}\nexport type Shape = {\n${typeBody(model.shape)}};\n\n` +
    `${relatedDoc}\nexport type Related = {\n${typeBody(model.related)}};\n\n` +
    `${relations}\n` +
    `/** A ${r} with whichever relations were loaded. */\nexport type Model = Shape & Partial<Relations>;\n`
  );
}

/**
 * The relation targets this module imports whose module does not exist in
 * the udo directory yet, as `udo gen` warnings. `exists` says whether a
 * module file is there.
 */
export function missingTargetWarnings(doc: UdoDocument, exists: (resource: string) => boolean): string[] {
  const model = buildModelTypes(doc);
  return model.relations.flatMap((rel) =>
    rel.targets
      .filter((t) => t !== doc.resource && !exists(t))
      .map(
        (t) =>
          `${doc.resource}: relation \`${rel.key}\` targets \`${t}\`, which has no module yet: generate its UDO or describe it type-only.`,
      ),
  );
}

export async function renderTsModule(
  doc: UdoDocument,
  config?: ProjectConfig,
): Promise<string> {
  const ctx = buildTsModuleContext(doc, config);
  const rendered = await eta.renderAsync(isTypeOnly(doc) ? 'ts-types-only' : 'ts-module', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for ts-module template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

/** The shared wire types file, `{frontendRoot}/udo/wire-types.ts`, for the project's `frontend.dates` mode. */
export async function renderWireTypes(config?: ProjectConfig): Promise<string> {
  const rendered = await eta.renderAsync('wire-types', { loose: config?.frontend?.dates === 'loose' });
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for wire-types template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
