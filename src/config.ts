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
  /** Default for `--target`: 'react' unless set. Checked against the registered targets when used. */
  target?: string;
  /** Default for `--frontend-root`, relative to the project root: 'resources/js' unless set. */
  root?: string;
  /** Default for `--[no-]react-page`: true unless set. */
  reactPage?: boolean;
  /** Whether lib/udo-ui/resource-page.tsx is written; defaults to the resolved `reactPage`. */
  resourcePageRuntime?: boolean;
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

/** The frontend settings a run was given explicitly (CLI flags or GenOptions); undefined means "not said". */
export interface FrontendSettingsInput {
  target?: string;
  frontendRoot?: string;
  reactPage?: boolean;
  resourcePageRuntime?: boolean;
}

/** The frontend settings a run uses. */
export interface FrontendSettings {
  target: string;
  frontendRoot: string;
  reactPage: boolean;
  resourcePageRuntime: boolean;
}

export const DEFAULT_FRONTEND_ROOT = 'resources/js';
export const DEFAULT_FRONTEND_TARGET = 'react';

/**
 * Spec 09: each frontend setting is the explicit value (a flag), else the
 * project config's `frontend` value, else the built-in default.
 * `resourcePageRuntime` defaults to the resolved `reactPage` (both or neither,
 * as before the setting existed).
 */
export function resolveFrontendSettings(
  input: FrontendSettingsInput,
  config: ProjectConfig | undefined,
): FrontendSettings {
  const frontend = config?.frontend;
  const reactPage = input.reactPage ?? frontend?.reactPage ?? true;
  return {
    target: input.target ?? frontend?.target ?? DEFAULT_FRONTEND_TARGET,
    frontendRoot: input.frontendRoot ?? frontend?.root ?? DEFAULT_FRONTEND_ROOT,
    reactPage,
    resourcePageRuntime: input.resourcePageRuntime ?? frontend?.resourcePageRuntime ?? reactPage,
  };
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

  const problems = configProblems(parsed as ProjectConfig);
  if (problems.length > 0) throw new ProjectConfigError(path, problems);

  return parsed as ProjectConfig;
}

/** The files udo-gen itself owns in the frontend udo directory, besides `{R}.ts` and `{R}.urpc.ts`. */
const UDO_DIR_MANIFESTS = new Set(['index.ts', 'urpc.ts', 'wire-types.ts']);

/** Other machine-owned `.ts` files under the frontend root, relative to it. */
const OTHER_OWNED = new Set(['lib/urpc/client.ts']);

/**
 * What the config schema cannot say. `frontend.modelTypes.path` must stay
 * inside the frontend root (no `.` or `..` segment), and must not name a file
 * udo-gen already owns there: a module (`udo/{R}.ts`, which the index would
 * also export as a namespace), a URPC client (`udo/{R}.urpc.ts`), a manifest
 * (`udo/index.ts`, `udo/urpc.ts`, `udo/wire-types.ts`) or the URPC runtime.
 * Names are compared case-insensitively, as a macOS or Windows disk would.
 */
export function configProblems(config: ProjectConfig): string[] {
  const problems: string[] = [];
  const root = config.frontend?.root;
  if (root !== undefined && root.split('/').some((s) => s === '.' || s === '..')) {
    problems.push(`/frontend/root: '${root}' must stay inside the project, with no '.' or '..' segment`);
  }
  const setting = config.frontend?.modelTypes;
  if (setting && typeof setting === 'object' && setting.path !== undefined) {
    const where = '/frontend/modelTypes/path';
    const segments = setting.path.split('/');
    if (segments.some((s) => s === '.' || s === '..')) {
      problems.push(`${where}: '${setting.path}' must stay inside the frontend root, with no '.' or '..' segment`);
    } else {
      const lower = setting.path.toLowerCase();
      const file = segments[segments.length - 1]!;
      const inUdoDir = segments.length === 2 && segments[0]!.toLowerCase() === 'udo';
      if (inUdoDir && (/^[A-Z][A-Za-z0-9]*\.ts$/.test(file) || /\.urpc\.ts$/i.test(file))) {
        problems.push(`${where}: '${setting.path}' would be taken for a resource module or URPC client in the udo directory; choose a lower-case name such as udo/model-types.ts`);
      } else if ((inUdoDir && UDO_DIR_MANIFESTS.has(file.toLowerCase())) || OTHER_OWNED.has(lower)) {
        problems.push(`${where}: '${setting.path}' would overwrite a file udo-gen already writes; choose another path`);
      }
    }
  }
  return problems;
}

/** Whether a middleware entry authenticates: Laravel's `auth` / `auth:*`, Laravel Go's `auth.` expressions, Laravel Rust's `Authenticate`. */
function authenticates(entry: string): boolean {
  return /^auth(:|$)/.test(entry) || /\bauth(\.|::)|Authenticate|MissingGuard/.test(entry);
}

/**
 * The warning every `udo gen` and `udo check` prints while the generated
 * routes are public: no middleware entry authenticates (`routes.middleware`,
 * and for laravel-rust `rust.middleware` when set; a throttle alone still
 * lets anyone in). Null once one does, or when none of `docs` generates
 * routes (each is type-only or has `controller: "custom"`).
 */
export function publicApiWarning(config: ProjectConfig, backend: string, docs?: { typeOnly?: boolean; controller?: unknown }[]): string | null {
  if (docs && !docs.some((d) => d.typeOnly !== true && (d.controller ?? 'auto') !== 'custom')) return null;
  const middleware =
    (backend === 'laravel-rust' && config.rust?.middleware?.length ? config.rust.middleware : config.routes?.middleware) ?? [];
  if (middleware.some(authenticates)) return null;
  const how: Record<string, string> = {
    laravel: '"routes": { "middleware": ["auth:sanctum"] } with Sanctum installed',
    'laravel-go': '"routes": { "middleware": ["auth"] } and hooks.User in udogen/hooks/hooks.go',
    'laravel-rust': '"routes": { "middleware": ["auth"] } and "rust": { "guard": "..." } naming your RequestGuard',
  };
  const names = middleware.length === 0 ? 'names no middleware' : `names no auth middleware (only ${middleware.join(', ')})`;
  return (
    `The generated API is public: routes.middleware in udo/config.json ${names}, so anyone can list, create, change and delete every generated resource. ` +
    `Put it behind auth before it is reachable (${how[backend] ?? 'routes.middleware'}; the udo-author skill has the recipe).`
  );
}
