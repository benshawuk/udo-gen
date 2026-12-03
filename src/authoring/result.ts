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

  return {
    ok: true,
    filePath: absolute,
    document: document as UdoDocument,
  };
}
