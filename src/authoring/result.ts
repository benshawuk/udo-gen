import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { UdoDocument, UdoField } from '../types.js';
import { issuedReferenceColumn, modelRelations, ownedByColumn } from '../utils/doc.js';
import { pivotProblems } from '../utils/pivot.js';

/**
 * What every authoring format returns, and the one validation step they all
 * share. An authoring module (`jsonc.ts`, `pudo.ts`, `gudo.ts`, `rudo.ts`)
 * turns its file into a plain JS object however it likes, then hands that
 * object to `validateDocument`, so every format is checked against the same
 * v1 schema and yields the same document.
 */

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(here, '..', '..', 'schema', 'udo-v1.schema.json');

export interface ParseSuccess {
  ok: true;
  filePath: string;
  document: UdoDocument;
  /**
   * Explanations that never fail validation (documentNotes): what a pairing
   * of knobs does that the UDO does not show. `udo validate` prints them.
   */
  notes?: string[];
}

/**
 * The stage a parse failed at: `read` (the file), the format's own stage
 * (`jsonc`, `php` for PUDO, `go` for GUDO, `rust` for RUDO), then `schema`.
 */
export type ParseStage = 'read' | 'jsonc' | 'php' | 'go' | 'rust' | 'schema';

export interface ParseFailure {
  ok: false;
  filePath: string;
  stage: ParseStage;
  errors: string[];
}

export type ParseResult = ParseSuccess | ParseFailure;

/** A failed parse of `absolute` at `stage`. */
export function parseFailure(absolute: string, stage: ParseStage, errors: string[]): ParseFailure {
  return { ok: false, filePath: absolute, stage, errors };
}

let cachedValidator: ReturnType<typeof buildValidator> | null = null;

function buildValidator() {
  const schemaJson = readFileSync(SCHEMA_PATH, 'utf8');
  const schema = JSON.parse(schemaJson);
  const ajv = new Ajv2020({ allErrors: true, strict: false, verbose: true });
  addFormats(ajv);
  return ajv.compile<UdoDocument>(schema);
}

function getValidator() {
  if (!cachedValidator) cachedValidator = buildValidator();
  return cachedValidator;
}

function formatAjvError(err: ErrorObject): string {
  const path = err.instancePath || '(root)';
  let extra = '';
  if (err.keyword === 'additionalProperties' && err.params && 'additionalProperty' in err.params) {
    extra = ` (unknown property: '${err.params.additionalProperty}')`;
  } else if (err.keyword === 'enum' && err.params && Array.isArray((err.params as { allowedValues?: unknown }).allowedValues)) {
    const allowed = (err.params as { allowedValues: unknown[] }).allowedValues;
    extra = ` (${allowed.map((v) => JSON.stringify(v)).join(', ')})`;
    if (err.data !== undefined && (typeof err.data !== 'object' || err.data === null)) extra += `, not ${JSON.stringify(err.data)}`;
  }
  return `${path}: ${err.message}${extra}`;
}

let cachedPropertyNames: string[] | null = null;

/**
 * Every property name the v1 schema declares anywhere, for suggesting the
 * intended name when a document misspells one.
 */
export function schemaPropertyNames(): string[] {
  if (cachedPropertyNames) return cachedPropertyNames;
  const names = new Set<string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      for (const key of Object.keys(obj.properties)) names.add(key);
    }
    for (const value of Object.values(obj)) walk(value);
  };
  walk(JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')));
  cachedPropertyNames = [...names].filter((n) => n !== '$schema').sort();
  return cachedPropertyNames;
}

/**
 * Validate an evaluated document against the v1 schema. `absolute` is the
 * resolved path of the source file, reported back in the result. A schema
 * failure has stage `schema` and one path-qualified message per error.
 */
export function validateDocument(absolute: string, document: unknown): ParseResult {
  const validate = getValidator();
  if (!validate(document)) {
    const all = validate.errors ?? [];
    // The type-only exclusions are an if/then/not, whose own messages ("must
    // NOT be valid") say nothing useful: name each property instead.
    const typeOnly = typeOnlyProblems(document);
    // paginate: false with a pageSize fails the controller's oneOf through a
    // not, which says nothing useful: say it plainly instead.
    const paging = pagingProblems(document);
    return {
      ok: false,
      filePath: absolute,
      stage: 'schema',
      errors: [
        ...all
          .filter((error) => error.keyword !== 'not' && error.keyword !== 'if')
          .filter((error) => error.keyword !== 'oneOf' || !all.some(
            (detail) => detail !== error && detail.instancePath.startsWith(error.instancePath),
          ))
          .filter((error) => paging.length === 0 || error.instancePath !== '/controller')
          .map(formatAjvError),
        ...typeOnly,
        ...paging,
      ],
    };
  }

  const semantic = [
    ...routeKeyProblems(document as UdoDocument),
    ...modelTypeProblems(document as UdoDocument),
    ...pivotProblems(document as UdoDocument),
    ...searchProblems(document as UdoDocument),
    ...exclusiveProblems(document as UdoDocument),
  ];
  if (semantic.length > 0) {
    return { ok: false, filePath: absolute, stage: 'schema', errors: semantic };
  }

  const notes = documentNotes(document as UdoDocument);
  return {
    ok: true,
    filePath: absolute,
    document: document as UdoDocument,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * What the controller and writes knobs do together, where the UDO alone does
 * not say (docs/specs/06-controller-and-writes-knobs.md): `controller`
 * decides whether anything is routed or generated server side, `writes`
 * shapes the TS and URPC surface and trims the generated base. Never an
 * error.
 */
export function documentNotes(doc: UdoDocument): string[] {
  const writes = doc.writes ?? 'open';
  const custom = doc.controller === 'custom';
  if (writes === 'custom' && !custom) {
    return [
      '/writes: index and show are generated and routed; writes live in the extension. Set controller: "custom" to route nothing.',
    ];
  }
  if (writes === 'readonly' && custom) {
    return ['/writes: nothing is routed (controller: "custom"); writes only trims the TS write schemas.'];
  }
  return [];
}

const ROUTE_KEY_TYPES = new Set(['string', 'text', 'mediumText', 'longText']);

/** The field types `controller.search` may name: text, which every database lower-cases alike. */
export const SEARCH_TYPES = ROUTE_KEY_TYPES;

function pagingProblems(document: unknown): string[] {
  if (typeof document !== 'object' || document === null) return [];
  const controller = (document as Record<string, unknown>).controller;
  if (typeof controller !== 'object' || controller === null) return [];
  const knobs = controller as Record<string, unknown>;
  return knobs.paginate === false && 'pageSize' in knobs
    ? ['/controller: paginate: false returns the whole collection, so it takes no pageSize; remove one of them']
    : [];
}

/**
 * What the schema cannot say about `controller.search`: every column is a
 * declared text field, named once.
 */
export function searchProblems(doc: UdoDocument): string[] {
  const controller = doc.controller;
  if (typeof controller !== 'object' || controller.search === undefined) return [];
  const problems: string[] = [];
  const seen = new Set<string>();
  controller.search.forEach((column, i) => {
    const field = doc.fields[column];
    if (seen.has(column)) problems.push(`/controller/search/${i}: '${column}' is listed twice`);
    seen.add(column);
    if (field === undefined) {
      problems.push(`/controller/search/${i}: '${column}' is not a declared field`);
    } else if (!SEARCH_TYPES.has(field.type)) {
      problems.push(
        `/controller/search/${i}: '${column}' is of type ${field.type}; search reads text columns only (string, text, mediumText, longText)`,
      );
    } else {
      const secret = searchSecret(field);
      if (secret) problems.push(`/controller/search/${i}: '${column}' ${secret}`);
    }
  });
  return problems;
}

/**
 * Why a text column may not be searched, or null. A search term is matched as
 * an exact substring, so any reader allowed to list the resource could grow a
 * known prefix one character at a time and read back a value the API never
 * sends (a hidden column, a password hash, a token); an encrypted column holds
 * ciphertext, which a term never matches meaningfully.
 */
function searchSecret(field: UdoField): string | null {
  const why = 'search would let any reader recover its value one character at a time from which terms match';
  if (field.cast === 'hashed') return `is hashed (cast: hashed); ${why}`;
  if (field.cast?.startsWith('encrypted')) return `is encrypted (cast: ${field.cast}); search would compare the term with ciphertext`;
  if (field.hidden === true) return `is hidden; ${why}`;
  if (field.inResource === false) return `is not sent by the resource (inResource: false); ${why}`;
  return null;
}

/**
 * What the schema cannot say about `exclusive`: every column is a declared,
 * nullable field with no default other than null (a non-null column, or one
 * the database fills, always holds a value, so it could never be the one left
 * empty), and a column belongs to one group at most. A column the client
 * never writes (the ownedBy column, an issued reference, a binary column) or
 * whose stored value an update could not read back as the request sends it
 * (a hashed or encrypted column) cannot be in a group: every backend checks a
 * group on update against the stored row (docs/WIRE.md section 8.7). The
 * tenant key, which the project config decides, is refused when generating.
 */
export function exclusiveProblems(doc: UdoDocument): string[] {
  const problems: string[] = [];
  const owner = new Map<string, number>();
  const managed = new Set([ownedByColumn(doc), issuedReferenceColumn(doc)].filter((c): c is string => c !== null));
  (doc.exclusive ?? []).forEach((group, g) => {
    group.columns.forEach((column, i) => {
      const where = `/exclusive/${g}/columns/${i}`;
      const field = doc.fields[column];
      if (field === undefined) problems.push(`${where}: '${column}' is not a declared field`);
      else if (managed.has(column)) {
        problems.push(`${where}: '${column}' is set by the server (ownedBy or an issued reference), never by the client, so it cannot be in an exclusive group`);
      } else if (field.type === 'binary') {
        problems.push(`${where}: '${column}' is binary, which no backend accepts in a request body, so it cannot be in an exclusive group`);
      } else if (field.cast === 'hashed' || field.cast?.startsWith('encrypted')) {
        problems.push(
          `${where}: '${column}' is ${field.cast === 'hashed' ? 'hashed' : 'encrypted'} (cast: ${field.cast}); an exclusive group is checked on update against the stored value, which such a column does not hold as sent`,
        );
      } else if (field.nullable !== true) problems.push(`${where}: '${column}' must be nullable: true to be left empty`);
      else if (field.default !== undefined && field.default !== null) {
        problems.push(
          `${where}: '${column}' may not declare a default: a row that fills another column of the group would hold two values`,
        );
      }
      const previous = owner.get(column);
      if (previous !== undefined && previous !== g) {
        problems.push(`${where}: '${column}' is already in exclusive group ${previous}; a column belongs to one group at most`);
      }
      owner.set(column, g);
    });
  });
  return problems;
}

/**
 * The least `max` an issued reference's field may declare: a tenant code (or
 * prefix) of up to 28 characters, `-YYYY-`, and a number of up to 6 digits,
 * 28 + 6 + 6 = 40 (SPEC section 3.7). A longer prefix needs a larger max.
 */
export const REFERENCE_MIN_MAX = 40;

/**
 * What the schema cannot say about `routeKey`, `format: "reference"` and
 * `reference`: the key names a declared unique, non-nullable string field,
 * required when the client chooses it, long enough when the server issues
 * it, and only that field may be issued. Whether a prefix is needed depends on
 * tenancy, which the project config decides, so generators check that
 * (`referenceIssue` in src/utils/doc.ts).
 */
export function routeKeyProblems(doc: UdoDocument): string[] {
  const problems: string[] = [];
  const key = doc.routeKey;
  if (key !== undefined) {
    const field = doc.fields[key];
    if (!field) {
      problems.push(`/routeKey: '${key}' is not a declared field`);
    } else {
      if (!ROUTE_KEY_TYPES.has(field.type)) problems.push(`/routeKey: '${key}' must be a string type, not ${field.type}`);
      if (field.unique !== true) problems.push(`/routeKey: '${key}' must be unique: true`);
      if (field.nullable === true) problems.push(`/routeKey: '${key}' must not be nullable`);
      if (field.hidden === true) problems.push(`/routeKey: '${key}' must not be hidden: clients address rows by it`);
      if (field.inResource === false) {
        problems.push(`/routeKey: '${key}' must be sent by the resource (not inResource: false): clients address rows by it`);
      }
      if (field.format === 'reference') {
        const reach = Math.max(REFERENCE_MIN_MAX, (doc.reference?.prefix?.length ?? 0) + 12);
        if (field.max !== undefined && field.max < reach) {
          problems.push(
            `/fields/${key}/max: an issued reference can reach ${reach} characters (a code or prefix of up to ${reach - 12}, -YYYY- and 6 digits), so max must be at least ${reach} or left out`,
          );
        }
      } else if (field.required !== true) {
        problems.push(`/routeKey: '${key}' is chosen by the client, so it must be required: true`);
      }
    }
  }
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.format === 'reference' && name !== key) {
      problems.push(`/fields/${name}/format: 'reference' is issued by the server only for the routeKey field`);
    }
  }
  if (doc.reference !== undefined && (key === undefined || doc.fields[key]?.format !== 'reference')) {
    problems.push(`/reference: needs a routeKey field with format: 'reference'`);
  }
  return problems;
}

/** The properties a type-only description may not declare: each only drives a backend or scaffold artifact. */
export const TYPE_ONLY_EXCLUDED = [
  'controller',
  'transformer',
  'request',
  'factory',
  'writes',
  'routeKey',
  'reference',
  'tenant',
  'indexes',
  'exclusive',
  'views',
  'nav',
] as const;

function typeOnlyProblems(document: unknown): string[] {
  if (typeof document !== 'object' || document === null) return [];
  const doc = document as Record<string, unknown>;
  if (doc.typeOnly !== true) return [];
  return TYPE_ONLY_EXCLUDED.filter((key) => key in doc).map(
    (key) => `/${key}: a type-only description generates no backend or scaffold artifact, so it may not declare ${key}`,
  );
}

/**
 * Resource names that would share a file with a manifest in the udo
 * directory on a case-insensitive disk (`Index.ts` and `index.ts`), or
 * collide with a shared export of the combined model-types file
 * (`Loaded`, `DayString`, `InstantString`, `NullAsOptional`).
 */
export const RESERVED_RESOURCE_NAMES = [
  'Index',
  'Urpc',
  'WireTypes',
  'ModelTypes',
  'Loaded',
  'DayString',
  'InstantString',
  'NullAsOptional',
] as const;

/** Names a manifest owns in the udo directory, as opposed to a resource's own module. */
const MANIFEST_NAMES = new Set(['Index', 'Urpc', 'WireTypes', 'ModelTypes']);

/**
 * Public methods of `Illuminate\Database\Eloquent\Model`, the static calls it
 * forwards to its query builder, and a few names that would break the row
 * itself, that a relation method of the same name would override in the
 * generated model base. PHP method names are case-insensitive, so these are
 * compared in lower case.
 *
 * Protected properties (`$connection`, `$attributes`, `$relations`) are left
 * out on purpose: PHP keeps methods and properties apart, and reading
 * `$model->connection` from outside the class reaches the relation through
 * `__get`, so a relation of that name works. `exists` stays because it is a
 * public property that would hide the relation, `pivot` because it is the
 * pivot key on the wire, and `table` because the Go and Rust models use it.
 */
export const RESERVED_RELATION_NAMES = [
  'append', 'attributesToArray', 'casts', 'create', 'decrement', 'delete',
  'deleteQuietly', 'destroy', 'exists', 'fill', 'forceDelete', 'forceFill', 'fresh', 'getAttribute',
  'getAttributes', 'getChanges', 'getDirty', 'getKey', 'getKeyName', 'getOriginal', 'getRelation',
  'getRelations', 'getRouteKey', 'getRouteKeyName', 'getTable', 'increment', 'is', 'isClean', 'isDirty',
  'isNot', 'jsonSerialize', 'load', 'loadCount', 'loadMissing', 'loadMorph', 'makeHidden', 'makeVisible',
  'newInstance', 'newQuery', 'only', 'pivot', 'push', 'query', 'refresh', 'relationLoaded',
  'replicate', 'resolveRouteBinding', 'restore', 'save', 'saveQuietly', 'setAttribute', 'setRelation',
  'table', 'toArray', 'toJson', 'touch', 'trashed', 'unsetRelation', 'update', 'updateQuietly',
  'wasChanged', 'with', 'without',
] as const;

const RESERVED_RELATIONS = new Set(RESERVED_RELATION_NAMES.map((n) => n.toLowerCase()));

/**
 * Advice the schema does not enforce: an `encrypted` cast on a field that is
 * not `hidden` is sent decrypted in the resource and in every related form.
 * Printed by `udo gen` and `udo validate`; it does not stop generation.
 */
export function documentWarnings(doc: UdoDocument): string[] {
  const warnings: string[] = [];
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.cast !== undefined && field.cast.startsWith('encrypted') && field.hidden !== true) {
      warnings.push(
        `/fields/${name}: an ${field.cast} field that is not hidden is sent decrypted by the resource and in every related object; mark it hidden: true unless clients must read it (inResource: false only drops it from the resource, not from related objects)`,
      );
    }
  }
  return warnings;
}

/**
 * What the schema cannot say about the model-type facets: `belongsTo` only on
 * a foreignId, `models` only on a morphTo, and one key, one value (field,
 * append, resource field and relation keys, and the keys the row always
 * carries, all differ). Collisions across resources (`{Other}Related`) need
 * every name, so `udo check` reports those.
 */
export function modelTypeProblems(doc: UdoDocument): string[] {
  const problems: string[] = [];
  if ((RESERVED_RESOURCE_NAMES as readonly string[]).includes(doc.resource)) {
    problems.push(
      MANIFEST_NAMES.has(doc.resource)
        ? `/resource: '${doc.resource}' would share a file with a generated manifest in the udo directory; choose another name`
        : `/resource: '${doc.resource}' is a shared export of the combined model-types file; choose another name`,
    );
  }
  if (doc.resource === 'Request' && doc.typeOnly !== true) {
    problems.push(
      "/resource: 'Request' would name the laravel controller's bound model $request, the same as its form request parameter; choose another name",
    );
  }
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.cast === 'hashed' && field.hidden !== true) {
      problems.push(
        `/fields/${name}: a hashed field must be hidden: true, or its hash is sent by the resource and in every related object (inResource: false only drops it from the resource)`,
      );
    }
    if (field.belongsTo !== undefined && field.type !== 'foreignId') {
      problems.push(`/fields/${name}/belongsTo: only a foreignId implies a belongsTo relation`);
    }
  }
  for (const [name, rel] of Object.entries(doc.relationships ?? {})) {
    if (rel.models !== undefined && rel.type !== 'morphTo') {
      problems.push(`/relationships/${name}/models: only a morphTo can list its possible parents`);
    }
  }
  for (const rel of modelRelations(doc)) {
    if (RESERVED_RELATIONS.has(rel.key.toLowerCase())) {
      const where = rel.kind === 'belongsTo' && doc.fields[rel.declaredAs]
        ? `/fields/${rel.declaredAs}/belongsTo`
        : `/relationships/${rel.declaredAs}`;
      problems.push(
        `${where}: the relation name '${rel.key}' would override Eloquent's own Model::${rel.key}(); choose another name`,
      );
    }
  }

  const owners = new Map<string, string>();
  const claim = (key: string, owner: string) => {
    const previous = owners.get(key);
    if (previous !== undefined) {
      problems.push(`${owner}: the key '${key}' is already ${previous}; every key of a row must be different`);
      return;
    }
    owners.set(key, owner);
  };
  claim('id', 'the row id');
  if (doc.timestamps !== false) {
    claim('created_at', 'a timestamp');
    claim('updated_at', 'a timestamp');
  }
  if (doc.softDeletes === true) claim('deleted_at', 'the soft-delete timestamp');
  for (const name of Object.keys(doc.fields)) claim(name, `/fields/${name}`);
  for (const name of Object.keys(doc.appends ?? {})) claim(name, `/appends/${name}`);
  for (const name of Object.keys(doc.resourceFields ?? {})) claim(name, `/resourceFields/${name}`);
  for (const rel of modelRelations(doc)) {
    claim(
      rel.key,
      rel.kind === 'belongsTo' && doc.fields[rel.declaredAs]
        ? `/fields/${rel.declaredAs} (its belongsTo relation '${rel.key}')`
        : `/relationships/${rel.declaredAs}`,
    );
  }
  return problems;
}
