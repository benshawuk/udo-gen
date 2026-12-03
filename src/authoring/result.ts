import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { UdoDocument } from '../types.js';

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
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile<UdoDocument>(schema);
}

function getValidator() {
  if (!cachedValidator) cachedValidator = buildValidator();
  return cachedValidator;
}

function formatAjvError(err: ErrorObject): string {
  const path = err.instancePath || '(root)';
  const extra =
    err.keyword === 'additionalProperties' && err.params && 'additionalProperty' in err.params
      ? ` (unknown property: '${err.params.additionalProperty}')`
      : '';
  return `${path}: ${err.message}${extra}`;
}

/**
 * Validate an evaluated document against the v1 schema. `absolute` is the
 * resolved path of the source file, reported back in the result. A schema
 * failure has stage `schema` and one path-qualified message per error.
 */
export function validateDocument(absolute: string, document: unknown): ParseResult {
  const validate = getValidator();
  if (!validate(document)) {
    return {
      ok: false,
      filePath: absolute,
      stage: 'schema',
      errors: (validate.errors ?? [])
        .filter((error) => error.keyword !== 'oneOf' || !(validate.errors ?? []).some(
          (detail) => detail !== error && detail.instancePath.startsWith(error.instancePath),
        ))
        .map(formatAjvError),
    };
  }

  const semantic = routeKeyProblems(document as UdoDocument);
  if (semantic.length > 0) {
    return { ok: false, filePath: absolute, stage: 'schema', errors: semantic };
  }

  return {
    ok: true,
    filePath: absolute,
    document: document as UdoDocument,
  };
}

const ROUTE_KEY_TYPES = new Set(['string', 'text', 'mediumText', 'longText']);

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
