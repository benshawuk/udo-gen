import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument, UdoField, UdoRelationship } from '../types.js';
import { deriveBelongsTo, pascalToSnake, snakeToCamel, defaultTable } from '../utils/naming.js';
import { appendEncoding } from './resource-transformer.js';
import { dayCast, ownedByColumn, referenceIssue, routeKeyColumn, tenantColumn, tenantTrait, type ReferenceIssue } from '../utils/doc.js';
import { pivotSpec, pivotSpecs, pivotTypeName, type PivotSpec } from '../utils/pivot.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

interface CastRow {
  field: string;
  cast: string;
}

interface RelationMethod {
  /** PHP method name (camelCase). */
  name: string;
  /** Eloquent return type docblock (e.g. BelongsTo, HasMany). */
  returnType: string;
  /** Method body expression. */
  body: string;
}

function castFor(name: string, field: UdoField): CastRow | null {
  // A day-only field takes UdoDay, even over its own date cast.
  const day = dayCast(field);
  if (day) return { field: name, cast: day };
  // Explicit override wins (e.g. 'hashed', 'encrypted', 'encrypted:array').
  if (field.cast) return { field: name, cast: field.cast };
  switch (field.type) {
    case 'dateTime':
    case 'timestamp':
      return { field: name, cast: 'datetime' };
    case 'boolean':
      return { field: name, cast: 'boolean' };
    case 'json':
      return { field: name, cast: 'array' };
    case 'decimal': {
      const scale = field.scale ?? 2;
      return { field: name, cast: `decimal:${scale}` };
    }
    case 'integer':
    case 'bigInteger':
    case 'tinyInteger':
    case 'unsignedInteger':
    case 'unsignedTinyInteger':
    case 'smallInteger':
    case 'unsignedSmallInteger':
    case 'unsignedBigInteger':
    case 'foreignId':
      return { field: name, cast: 'integer' };
    case 'float':
    case 'double':
      return { field: name, cast: 'float' };
    default:
      return null;
  }
}


/**
 * Build relationship methods for the abstract base.
 *
 * - belongsTo: implied by each foreignId field (relation name = field minus `_id`).
 * - everything else: from doc.relationships.
 *
 * Users override these in App\Models\{Resource}.php by redeclaring the same method.
 */
export function buildRelationMethods(doc: UdoDocument): RelationMethod[] {
  const methods: RelationMethod[] = [];

  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.type !== 'foreignId') continue;
    const inferred = deriveBelongsTo(name, field.references, field.belongsTo);
    if (!inferred) continue;
    // Laravel infers the key from the method name (snake case plus _id); a
    // relation `belongsTo` names otherwise needs the key spelled out.
    const key = field.belongsTo !== undefined && `${pascalToSnake(inferred.relationName)}_id` !== name ? `, '${name}'` : '';
    methods.push({
      name: inferred.relationName,
      returnType: 'BelongsTo',
      body: `return $this->belongsTo(\\App\\Models\\${inferred.model}::class${key});`,
    });
  }

  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    const methodName = snakeToCamel(name);
    methods.push(relationMethodFromDeclared(methodName, rel, rel.type === 'belongsToMany' ? pivotSpec(doc, name, rel) : null));
  }

  return methods;
}

/**
 * A belongsToMany's body: the table when the UDO names it, and for a pivot
 * with its own columns or timestamps the generated Pivot class that casts
 * them (Eloquent casts no pivot column by itself), `withPivot` and
 * `withTimestamps`, so the loaded rows carry them.
 */
function belongsToManyBody(model: string, spec: PivotSpec): string {
  // The keys are positional after the table, so naming them names the table too.
  const args = spec.keysDeclared
    ? `, '${spec.table}', '${spec.ownKey}', '${spec.relatedKey}'`
    : spec.tableDeclared
      ? `, '${spec.table}'`
      : '';
  const head = `return $this->belongsToMany(${model}${args})`;
  if (!spec.extended) return `${head};`;
  const chain = [`->using(\\App\\Models\\Generated\\${pivotTypeName(spec)}::class)`];
  if (spec.columns.length > 0) chain.push(`->withPivot(${spec.columns.map(([c]) => `'${c}'`).join(', ')})`);
  if (spec.timestamps) chain.push('->withTimestamps()');
  return `${head}\n${chain.map((c) => `            ${c}`).join('\n')};`;
}

function relationMethodFromDeclared(name: string, rel: UdoRelationship, spec: PivotSpec | null): RelationMethod {
  const model = `\\App\\Models\\${rel.model}::class`;
  switch (rel.type) {
    case 'hasOne':
      return {
        name,
        returnType: 'HasOne',
        body: `return $this->hasOne(${model}${rel.foreignKey ? `, '${rel.foreignKey}'` : ''});`,
      };
    case 'hasMany':
      return {
        name,
        returnType: 'HasMany',
        body: `return $this->hasMany(${model}${rel.foreignKey ? `, '${rel.foreignKey}'` : ''});`,
      };
    case 'belongsToMany':
      return {
        name,
        returnType: 'BelongsToMany',
        body: belongsToManyBody(model, spec!),
      };
    case 'morphTo':
      return {
        name,
        returnType: 'MorphTo',
        // Laravel reads {name}_type / {name}_id. Bare morphTo() takes the name
        // from the method, so a morphName that differs must be passed through.
        body:
          rel.morphName && rel.morphName !== name
            ? `return $this->morphTo('${rel.morphName}');`
            : `return $this->morphTo();`,
      };
    case 'morphMany':
      return {
        name,
        returnType: 'MorphMany',
        body: `return $this->morphMany(${model}, '${rel.morphName ?? name}');`,
      };
  }
}

export interface ModelBaseContext {
  resource: string;
  table: string;
  timestamps: boolean;
  softDeletes: boolean;
  hasFactory: boolean;
  fillable: string[];
  hidden: string[];
  appends: string[];
  /**
   * Appends whose declared type needs an encoder in the related form
   * (Eloquent's toArray()), with the helper: a `date` append as a bare day, an
   * instant in UTC, an enum as its value, a decimal as text (docs/WIRE.md 6).
   */
  typedAppends: { key: string; helper: 'udoDay' | 'udoInstant' | 'udoEnumValue' | 'udoDecimal' }[];
  casts: CastRow[];
  relations: RelationMethod[];
  uniqueRelationImports: string[];
  /** Fully qualified tenancy trait applied to this base, or null. */
  tenantTrait: string | null;
  /** Short name of that trait, for the `use` inside the class body. */
  tenantTraitShort: string | null;
  /** The routeKey column route model binding resolves by, or null for the id. */
  routeKey: string | null;
  /** How the routeKey is issued on store, when it is an issued reference. */
  issue: ReferenceIssue | null;
  /** The controller's ownedBy column, which relation writes elsewhere filter this model by. */
  ownedBy: string | null;
}

export function buildModelBaseContext(
  doc: UdoDocument,
  config?: ProjectConfig,
): ModelBaseContext {
  const fillable: string[] = [];
  const hidden: string[] = [];
  const casts: CastRow[] = [];

  // The tenant key is filled by the tenancy trait from the current tenant, so
  // it must not be mass-assignable: a client that can post it can plant a row
  // in someone else's tenant.
  const tenant = tenantColumn(doc, config);
  const trait = tenantTrait(doc, config);

  // An issued reference is the server's alone, like the tenant key.
  const issue = referenceIssue(doc, config);

  for (const [name, field] of Object.entries(doc.fields)) {
    if (name !== tenant && name !== issue?.column) fillable.push(name);
    if (field.hidden) hidden.push(name);
    const cast = castFor(name, field);
    if (cast) casts.push(cast);
  }

  const appends = Object.keys(doc.appends ?? {});
  const helperOf = { day: 'udoDay', instant: 'udoInstant', enum: 'udoEnumValue', decimal: 'udoDecimal', value: null } as const;
  const typedAppends = Object.entries(doc.appends ?? {}).flatMap(([key, append]) => {
    const helper = helperOf[appendEncoding(append)];
    return helper === null ? [] : [{ key, helper }];
  });

  const relations = buildRelationMethods(doc);
  const uniqueRelationImports = Array.from(new Set(relations.map((r) => r.returnType))).sort();

  return {
    resource: doc.resource,
    table: doc.table ?? defaultTable(doc.resource),
    timestamps: doc.timestamps ?? true,
    softDeletes: doc.softDeletes ?? false,
    hasFactory: (doc.factory ?? 'auto') !== false,
    fillable,
    hidden,
    appends,
    typedAppends,
    casts,
    relations,
    uniqueRelationImports,
    tenantTrait: trait,
    tenantTraitShort: trait ? (trait.split('\\').pop() ?? trait) : null,
    routeKey: routeKeyColumn(doc),
    issue,
    ownedBy: ownedByColumn(doc),
  };
}

export async function renderModelBase(
  doc: UdoDocument,
  config?: ProjectConfig,
): Promise<string> {
  const ctx = buildModelBaseContext(doc, config);
  const rendered = await eta.renderAsync('model-base', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for model-base template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

export const MODEL_BASE_TEMPLATE = resolve(templateDir, 'model-base.eta');

/**
 * app/Casts/UdoDay.php, the class cast every `date` field takes (see
 * dayCast). It is udo-gen's own runtime, the same for every resource, so it
 * is rewritten on each run like the model bases.
 */
export async function renderDayCast(): Promise<string> {
  const rendered = await eta.renderAsync('udo-day', {});
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for udo-day template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

/**
 * app/Models/Generated/{Owner}{Relation}Pivot.php: the Pivot class a
 * belongsToMany with its own pivot columns or timestamps loads its join rows
 * through (`->using(...)`). Eloquent casts no pivot column itself, so
 * MariaDB's 0/1 booleans and a date's raw text would reach the wire; the
 * class casts each column as a model field of its type is cast, so the
 * pivot object is sent as docs/WIRE.md types it on every database.
 */
export function renderPivotClass(spec: PivotSpec): string {
  const casts: CastRow[] = [
    { field: spec.ownKey, cast: 'integer' },
    { field: spec.relatedKey, cast: 'integer' },
  ];
  for (const [name, field] of spec.columns) {
    const cast = castFor(name, field);
    if (cast) casts.push(cast);
  }
  if (spec.timestamps) casts.push({ field: 'created_at', cast: 'datetime' }, { field: 'updated_at', cast: 'datetime' });
  return [
    '<?php',
    '',
    'declare(strict_types=1);',
    '',
    'namespace App\\Models\\Generated;',
    '',
    'use Illuminate\\Database\\Eloquent\\Relations\\Pivot;',
    '',
    '/**',
    ' * DO NOT EDIT.',
    ' *',
    ` * Auto-generated from the ${spec.owner} UDO by udo-gen: a row of the ${spec.table}`,
    ` * pivot as ${spec.owner}'s ${snakeToCamel(spec.relation)} relation loads it. Eloquent casts no pivot`,
    ' * column by itself, so each is cast here as its UDO type says, and the',
    ' * pivot object is sent as udo-gen docs/WIRE.md types it on every database.',
    ' * Edits will be overwritten on the next `udo gen`.',
    ' */',
    `class ${pivotTypeName(spec)} extends Pivot`,
    '{',
    '    /**',
    '     * @var string',
    '     */',
    `    protected $table = '${spec.table}';`,
    '',
    '    /**',
    '     * @var array<string, string>',
    '     */',
    '    protected $casts = [',
    ...casts.map((c) => `        '${c.field}' => '${c.cast}',`),
    '    ];',
    '}',
    '',
  ].join('\n');
}

/** The Pivot classes a UDO's belongsToMany relations load through, one per pivot with its own columns or timestamps. */
export function pivotClasses(doc: UdoDocument): PivotSpec[] {
  return pivotSpecs(doc).filter((spec) => spec.extended);
}
