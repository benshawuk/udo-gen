import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoAppend, UdoDocument, UdoValue } from '../types.js';
import { inResourceForm, modelRelations } from '../utils/doc.js';
import { snakeToPascal } from '../utils/naming.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

interface RelationRow {
  /** PHP array key, e.g. 'tags' or 'category'. */
  key: string;
  /** PHP value expression, e.g. "$this->whenLoaded('tags')". */
  expression: string;
}

/** One resource field (docs/specs/model-types.md section 8.1): its key, hook and encoding. */
export interface ResourceFieldRow {
  /** The key it is sent under, e.g. 'can_edit'. */
  key: string;
  /** The developer's hook, e.g. 'fieldCanEdit'. */
  method: string;
  /** The hook's PHP return type, e.g. '?\DateTimeInterface'. */
  returnType: string;
  /** The value expression in toArray(), the hook call passed through its encoder. */
  expression: string;
}

export interface TransformerContext {
  resource: string;
  /** Fields the resource sends: not hidden and not `inResource: false`, in UDO order. */
  fieldKeys: string[];
  /**
   * Every `date` field the resource sends. The model's UdoDay cast already
   * makes the value print as a bare day; the Resource formats any
   * DateTimeInterface it is handed as `Y-m-d` as well (docs/WIRE.md section
   * 6.2), so a field whose cast the developer chose still never leaves as an
   * instant, which reads as the day before anywhere east of UTC.
   */
  dayKeys: string[];
  /** Appends the resource sends (not `inResource: false`), in declaration order. */
  appendKeys: string[];
  /**
   * The same appends with their value expressions, each passed through the
   * encoder its declared type needs (docs/WIRE.md section 6): a day as a bare
   * `Y-m-d`, an instant in UTC, an enum as its value, a decimal as text.
   */
  appendRows: { key: string; expression: string }[];
  /** Resource fields, after the appends and before the timestamps. Empty for the plain resource. */
  resourceFields: ResourceFieldRow[];
  timestamps: boolean;
  relations: RelationRow[];
  /** Which encoding helpers the class needs. */
  helpers: { day: boolean; instant: boolean; enumValue: boolean; decimal: boolean; rebuild: boolean };
}

/**
 * Relation keys in WIRE 5.2 order, from the shared relation list, so a
 * relation renamed by `belongsTo` is sent under its new name and one dropped
 * by `belongsTo: false` is not sent at all.
 *
 * Laravel auto-serialises the loaded model or collection (`toArray()`, the
 * related form of WIRE 5.3); the related model's own `$hidden` handles
 * redaction. A declared relationship is checked by its declared name, as it
 * always has been (WIRE 5.3 notes the snake_case quirk).
 */
function relationsFor(doc: UdoDocument): RelationRow[] {
  return modelRelations(doc).map((rel) => ({
    key: rel.key,
    expression: `$this->whenLoaded('${rel.kind === 'belongsTo' ? rel.key : rel.declaredAs}')`,
  }));
}

/** Whether a UDO's generated resource is the base/extension pair: an auto transformer with resource fields. */
export function hasResourceFieldHooks(doc: UdoDocument): boolean {
  return (doc.transformer ?? 'auto') === 'auto' && Object.keys(doc.resourceFields ?? {}).length > 0;
}

/** The hook a resource field is read from: `can_edit` gives `fieldCanEdit`. */
export function resourceFieldMethod(name: string): string {
  return `field${snakeToPascal(name)}`;
}

type Encoding = 'day' | 'instant' | 'enum' | 'value';

/** How an appended value is encoded: as a scalar resource field is, and a decimal as text at two places. */
export type AppendEncoding = Encoding | 'decimal';

export function appendEncoding(append: UdoAppend): AppendEncoding {
  if (append.values && append.values.length > 0) return 'enum';
  if (append.type === 'decimal') return 'decimal';
  return scalarEncoding(append as UdoValue);
}

/** The PHP helper each append encoding calls, or null for a value sent as it is. */
const APPEND_HELPER: Record<AppendEncoding, 'day' | 'instant' | 'enumValue' | 'decimal' | null> = {
  day: 'day',
  instant: 'instant',
  enum: 'enumValue',
  decimal: 'decimal',
  value: null,
};

function appendRows(doc: UdoDocument, helpers: TransformerContext['helpers']): TransformerContext['appendRows'] {
  return Object.entries(doc.appends ?? {})
    .filter(([, append]) => append.inResource !== false)
    .map(([key, append]) => {
      const helper = APPEND_HELPER[appendEncoding(append)];
      if (helper === null) return { key, expression: `$this->${key}` };
      helpers[helper] = true;
      return { key, expression: `self::${helper}($this->${key})` };
    });
}

function scalarEncoding(value: UdoValue): Encoding {
  if (value.type === 'list' || value.type === 'object') throw new Error('not a scalar');
  if (value.values && value.values.length > 0) return 'enum';
  if (value.type === 'date') return 'day';
  if (value.type === 'dateTime' || value.type === 'timestamp') return 'instant';
  return 'value';
}

const INT_TYPES = new Set([
  'integer',
  'bigInteger',
  'tinyInteger',
  'unsignedInteger',
  'unsignedTinyInteger',
  'smallInteger',
  'unsignedSmallInteger',
  'unsignedBigInteger',
]);

/** The hook's return type (spec 8.1): `?` when nullable, a union gaining `|null`. */
export function phpReturnType(value: UdoValue): string {
  let base: string;
  if (value.type === 'list' || value.type === 'object') base = 'array';
  else if (value.values && value.values.length > 0) base = 'string|int|\\BackedEnum';
  else if (value.type === 'boolean') base = 'bool';
  else if (INT_TYPES.has(value.type)) base = 'int';
  else if (value.type === 'float' || value.type === 'double') base = 'float';
  else if (value.type === 'date' || value.type === 'dateTime' || value.type === 'timestamp') base = '\\DateTimeInterface';
  else if (value.type === 'json') return 'mixed';
  else base = 'string';
  if (value.nullable !== true) return base;
  return base.includes('|') ? `${base}|null` : `?${base}`;
}

/**
 * A scalar leaf's kind in a `rebuild()` declaration: its encoder (`day`,
 * `instant`, `enum`), or the PHP type it must already have (`int`, `float`,
 * `bool`, `string`), or `value` (json: anything).
 */
function leafKind(value: UdoValue): string {
  const encoding = scalarEncoding(value);
  if (encoding !== 'value') return encoding;
  if (value.type === 'json') return 'value';
  if (INT_TYPES.has(value.type)) return 'int';
  if (value.type === 'float' || value.type === 'double') return 'float';
  if (value.type === 'boolean') return 'bool';
  return 'string';
}

/**
 * A value's declaration as the PHP array `rebuild()` walks: its encoding,
 * whether it may be null, and the item (`of`) or the keys (`fields`) in
 * declared order.
 */
function specLiteral(value: UdoValue): string {
  const nullable = value.nullable === true ? 'true' : 'false';
  if (value.type === 'list') return `['list', ${nullable}, ${specLiteral(value.of)}]`;
  if (value.type === 'object') {
    const fields = Object.entries(value.fields).map(([k, v]) => `'${k}' => ${specLiteral(v)}`);
    return `['object', ${nullable}, [${fields.join(', ')}]]`;
  }
  return `['${leafKind(value)}', ${nullable}]`;
}

function walk(value: UdoValue, seen: Set<Encoding>): void {
  if (value.type === 'list') walk(value.of, seen);
  else if (value.type === 'object') for (const v of Object.values(value.fields)) walk(v, seen);
  else seen.add(scalarEncoding(value));
}

function resourceFieldRows(doc: UdoDocument, helpers: TransformerContext['helpers']): ResourceFieldRow[] {
  if (!hasResourceFieldHooks(doc)) return [];
  return Object.entries(doc.resourceFields ?? {}).map(([key, value]) => {
    const method = resourceFieldMethod(key);
    const call = `$this->${method}($request)`;
    let expression: string;
    if (value.type === 'list' || value.type === 'object') {
      helpers.rebuild = true;
      const seen = new Set<Encoding>();
      walk(value, seen);
      if (seen.has('day')) helpers.day = true;
      if (seen.has('instant')) helpers.instant = true;
      if (seen.has('enum')) helpers.enumValue = true;
      expression = `self::rebuild(${call}, ${specLiteral(value)}, '${key}')`;
    } else {
      const encoding = scalarEncoding(value);
      if (encoding === 'day') {
        helpers.day = true;
        expression = `self::day(${call})`;
      } else if (encoding === 'instant') {
        helpers.instant = true;
        expression = `self::instant(${call})`;
      } else if (encoding === 'enum') {
        helpers.enumValue = true;
        expression = `self::enumValue(${call})`;
      } else {
        expression = call;
      }
    }
    return { key, method, returnType: phpReturnType(value), expression };
  });
}

export function buildTransformerContext(doc: UdoDocument): TransformerContext {
  const sent = Object.entries(doc.fields).filter(([, field]) => inResourceForm(field));
  const dayKeys = sent.filter(([, field]) => field.type === 'date').map(([name]) => name);
  const helpers = { day: dayKeys.length > 0, instant: false, enumValue: false, decimal: false, rebuild: false };
  const appended = appendRows(doc, helpers);
  const resourceFields = resourceFieldRows(doc, helpers);
  return {
    resource: doc.resource,
    // Hidden fields are omitted from the API response (Laravel $hidden would
    // redact them anyway; leaving them out keeps the transformer honest), and
    // so are `inResource: false` ones, which toArray() still writes.
    fieldKeys: sent.map(([name]) => name),
    dayKeys,
    // Computed accessors are serialised read-only attributes; the model's
    // $appends keeps every one for the related form.
    appendKeys: appended.map((a) => a.key),
    appendRows: appended,
    resourceFields,
    timestamps: doc.timestamps ?? true,
    relations: relationsFor(doc),
    helpers,
  };
}

async function render(template: string, ctx: object): Promise<string> {
  const rendered = await eta.renderAsync(template, ctx);
  if (typeof rendered !== 'string') {
    throw new Error(`Eta returned non-string output for ${template} template.`);
  }
  return rendered.replace(/\n*$/, '\n');
}

/** app/Http/Resources/{R}Resource.php, the regenerated resource of a UDO with no resource fields. */
export async function renderTransformer(doc: UdoDocument): Promise<string> {
  return render('resource-transformer', buildTransformerContext(doc));
}

/** app/Http/Resources/Generated/{R}ResourceBase.php: the regenerated half of the pair, one abstract hook per resource field. */
export async function renderResourceBase(doc: UdoDocument): Promise<string> {
  return render('resource-base', buildTransformerContext(doc));
}

/** app/Http/Resources/{R}Resource.php, the developer's half: a stub per hook that throws until it is written. */
export async function renderResourceExtension(doc: UdoDocument): Promise<string> {
  return render('resource-extension', buildTransformerContext(doc));
}

/** Whether a resource file is the regenerated one udo-gen wrote, and so machine-owned. */
export function isGeneratedResource(contents: string, resource: string): boolean {
  return contents.includes(`Auto-generated from the ${resource} UDO by udo-gen.`) && contents.includes('DO NOT EDIT');
}

/**
 * What a developer's resource extension lacks or has left over: the hooks
 * the base declares that it does not define (PHP refuses to load it until it
 * does), and `field...` methods no resource field calls any more.
 */
export function extensionHookGaps(doc: UdoDocument, contents: string): { missing: ResourceFieldRow[]; surplus: string[] } {
  const rows = buildTransformerContext(doc).resourceFields;
  const defined = new Set([...contents.matchAll(/function\s+(field[A-Z][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]!));
  const wanted = new Set(rows.map((r) => r.method));
  return {
    missing: rows.filter((r) => !defined.has(r.method)),
    surplus: [...defined].filter((m) => !wanted.has(m)),
  };
}
