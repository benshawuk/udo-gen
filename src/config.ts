import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import Ajv2020 from 'ajv/dist/2020.js';
import type { ErrorObject } from 'ajv';

const here = dirname(fileURLToPath(import.meta.url));
const CONFIG_SCHEMA_PATH = resolve(here, '..', 'schema', 'udo-config.schema.json');

/** Location of the project config, relative to the Laravel project root. */
export const CONFIG_RELATIVE_PATH = 'udo/config.json';

export interface RoutesConfig {
  /**
   * Middleware wrapped around the generated route block. Declaring this (even
   * as an empty array) switches route injection from "append a loose line at
   * the end of routes/api.php" to "maintain one sentinel-delimited block".
   */
  middleware: string[];
}

export interface TenantConfig {
  /** Column tying a row to its tenant, e.g. 'organisation_id'. */
  key?: string;
  /** Fully qualified trait applied to every tenant-scoped model base. */
  trait?: string;
  /**
   * Whether a tenant-scoped resource's parent keys are validated through the
   * parent model rather than its table. Default true. Set false in a project
   * that already enforces tenancy at the model layer and wants to keep the
   * 404 that enforcement produces, instead of a 422 from validation.
   */
  parentValidation?: boolean;
  /**
   * Column of the tenant table holding each tenant's short code, which an
   * issued reference starts with (`scc` in `scc-2026-0042`). Default 'code'.
   * Read, lowercased, under the row lock that serialises issuing.
   */
  codeColumn?: string;
}

/** Settings only the laravel-rust backend reads (docs/backends/laravel-rust.md). */
export interface RustConfig {
  /** Path of `async fn(&Request) -> laravel::Result<u64>` giving the current tenant. */
  tenant?: string;
  /** Path of `async fn(&Request) -> laravel::Result<Option<u64>>` giving the user, for ownedBy. */
  user?: string;
  /** Rust middleware expressions for the generated route group; overrides routes.middleware. */
  middleware?: string[];
  /** Path of the `RequestGuard` type an `auth` entry of routes.middleware authenticates with. */
  guard?: string;
}

export interface ProjectConfig {
  $schema?: string;
  /**
   * Backend adapter for every UDO in the project, e.g. 'laravel' (the
   * default), 'laravel-go' or 'laravel-rust'. Checked against the registered
   * backends when it is used; `--backend` on the command line wins over it.
   */
  backend?: string;
  routes?: RoutesConfig;
  tenant?: TenantConfig;
  /** laravel-rust backend settings; other backends ignore it. */
  rust?: RustConfig;
}

/** An empty config: every project that has no udo/config.json behaves like this. */
export const EMPTY_CONFIG: ProjectConfig = {};

export class ProjectConfigError extends Error {
  constructor(
    readonly path: string,
    readonly problems: string[],
  ) {
    super(`Invalid udo-gen project config (${path}):\n  ${problems.join('\n  ')}`);
    this.name = 'ProjectConfigError';
  }
}

let cachedValidator: ReturnType<typeof buildValidator> | null = null;

function buildValidator() {
  const schema = JSON.parse(readFileSync(CONFIG_SCHEMA_PATH, 'utf8'));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  return ajv.compile<ProjectConfig>(schema);
}

function getValidator() {
  if (!cachedValidator) cachedValidator = buildValidator();
  return cachedValidator;
}

function formatAjvError(err: ErrorObject): string {
  const path = err.instancePath || '(root)';
  const extra =
    err.keyword === 'additionalProperties' && err.params && 'additionalProperty' in err.params
      ? ` (unknown property: '${String(err.params.additionalProperty)}')`
      : '';
  return `${path}: ${err.message}${extra}`;
}

/** Absolute path of the project config for a Laravel project root. */
export function configPath(root: string): string {
  return join(root, CONFIG_RELATIVE_PATH);
}

/**
 * Read `<root>/udo/config.json` (JSONC, comments allowed). A project without
 * one gets EMPTY_CONFIG, which reproduces udo-gen's pre-config behaviour
 * exactly. A present-but-invalid config throws: silently ignoring a typo in a
 * security-relevant fact (route middleware, tenant key) is worse than failing.
 */
export function loadProjectConfig(root: string): ProjectConfig {
  const path = configPath(root);
  if (!existsSync(path)) return EMPTY_CONFIG;

  const source = readFileSync(path, 'utf8');
  const errors: ParseError[] = [];
  const parsed = parseJsonc(source, errors, { allowTrailingComma: true }) as unknown;

  if (errors.length > 0) {
    throw new ProjectConfigError(path, ['not valid JSON/JSONC']);
  }
  if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
    throw new ProjectConfigError(path, ['must contain a JSON object']);
  }

  const validate = getValidator();
  if (!validate(parsed)) {
    throw new ProjectConfigError(path, (validate.errors ?? []).map(formatAjvError));
  }

  return parsed as ProjectConfig;
}
