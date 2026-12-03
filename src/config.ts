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

/** How the combined model-types file is written (docs/specs/model-types.md section 6.5). */
export interface ModelTypesConfig {
  /**
   * Where the combined file goes, relative to the frontend root. Default
   * 'udo/model-types.ts'. An app replacing a laravel-typegen file points it at
   * the old path (e.g. 'types/model.ts') so every import keeps working.
   */
  path?: string;
  /**
   * How a nullable value is typed in the combined file. 'null' (the default)
   * is the truth: the key is always present and the value is `T | null`.
   * 'optional' is the laravel-typegen convention, `key?: T`, applied to each
   * `{R}` export through one mapped type (`NullAsOptional`); a compatibility
   * mode for moving an app across, to be left once it compiles.
   */
  nullable?: 'null' | 'optional';
}

/** Project-wide frontend settings. */
export interface FrontendConfig {
  /** The combined model-types file. false writes none. Default: written at udo/model-types.ts. */
  modelTypes?: ModelTypesConfig | false;
  /**
   * 'strict' (the default): `DayString` and `InstantString` are template
   * literal types, so an instant in a day field is a compile error. 'loose':
   * both are plain `string`, a compatibility mode for an app whose fixtures
   * are loosely typed. The read schemas check the formats at run time either way.
   */
  dates?: 'strict' | 'loose';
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
  /** Frontend settings every target shares. */
  frontend?: FrontendConfig;
}

/** The combined model-types file's path relative to the frontend root, or null when it is turned off. */
export function modelTypesPath(config?: ProjectConfig): string | null {
  const setting = config?.frontend?.modelTypes;
  if (setting === false) return null;
  return setting?.path ?? 'udo/model-types.ts';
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
