import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UdoDocument } from '../../types.js';
import { defaultTable, pascalToSnake } from '../../utils/naming.js';
import { routeWildcard } from '../../utils/laravel-singular.js';
import { matchingBracket } from './source.js';

/**
 * Naming for the laravel-go backend: Go identifiers from UDO snake_case
 * names, package and route names from the table, and database object names
 * that fit every supported database.
 */

/** Words Go writes in capitals inside an identifier (Effective Go, golint). */
const INITIALISMS = new Set([
  'api',
  'ascii',
  'cpu',
  'css',
  'dns',
  'eof',
  'guid',
  'html',
  'http',
  'https',
  'id',
  'ip',
  'json',
  'sql',
  'ssh',
  'tcp',
  'tls',
  'ttl',
  'udp',
  'ui',
  'uid',
  'uri',
  'url',
  'utf8',
  'uuid',
  'vm',
  'xml',
]);

/** `organisation_id` -> `OrganisationID`, `avatar_url` -> `AvatarURL`. */
export function goName(snake: string): string {
  const name = snake
    .split(/[_\-\s]+/)
    .filter((p) => p.length > 0)
    .map((p) => (INITIALISMS.has(p.toLowerCase()) ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join('');
  return /^[0-9]/.test(name) ? `F${name}` : name;
}

/** A camelCase relation key (`storageConnection`) as a Go field name. */
export function goNameFromCamel(camel: string): string {
  return goName(pascalToSnake(camel));
}

/**
 * The snake_case name Laravel Go gives a Go field (a column or a relation):
 * `UserID` is `user_id`, `APIKey` is `api_key`, `GitHubToken` is `git_hub_token`.
 */
export function goSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

export function tableOf(doc: UdoDocument): string {
  return doc.table ?? defaultTable(doc.resource);
}

/** The URL segment: the table with `_` turned into `-` (WIRE section 2.1). */
export function routePath(doc: UdoDocument): string {
  return tableOf(doc).replace(/_/g, '-');
}

/** The route parameter: the singular of the table, as Laravel's apiResource names it. */
export function routeParam(doc: UdoDocument): string {
  return routeWildcard(tableOf(doc));
}

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for',
  'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select',
  'struct', 'switch', 'type', 'var',
]);

/** The handler package (and directory) for a resource: its table without underscores. */
export function handlerPackage(doc: UdoDocument): string {
  const name = tableOf(doc).replace(/[^a-z0-9]/gi, '').toLowerCase();
  return GO_KEYWORDS.has(name) ? `${name}s` : name;
}

/** The model's file stem: `Project` -> `project`, `OrderItem` -> `order_item`. */
export function modelFile(doc: UdoDocument): string {
  return pascalToSnake(doc.resource);
}

/** The longest identifier every supported database accepts: PostgreSQL truncates at 63, MySQL refuses past 64. */
export const MAX_IDENTIFIER = 63;

/**
 * A database object name that fits MAX_IDENTIFIER: unchanged when it does,
 * else cut and suffixed with eight hex digits of its SHA-1, so the same long
 * name always gives the same short one and two long names stay distinct.
 */
export function fitName(name: string): string {
  if (name.length <= MAX_IDENTIFIER) return name;
  const hash = createHash('sha1').update(name).digest('hex').slice(0, 8);
  return `${name.slice(0, MAX_IDENTIFIER - 9).replace(/_+$/, '')}_${hash}`;
}

/** Laravel's conventional index name, `{table}_{columns}_{kind}`. */
export function indexName(table: string, columns: string[], kind: 'unique' | 'index' | 'foreign'): string {
  return `${table}_${columns.join('_')}_${kind}`.toLowerCase().replace(/[-.]/g, '_');
}

/** The Go module path of the app at root, from its go.mod; `app` when there is none. */
export function goModule(root: string): string {
  const path = join(root, 'go.mod');
  if (!existsSync(path)) return 'app';
  const match = /^module\s+(\S+)/m.exec(readFileSync(path, 'utf8'));
  return match?.[1] ?? 'app';
}

/** Every `type X struct` declared under `models/`, so relations name only models that exist. */
export function knownModels(root: string): Set<string> {
  return new Set(scanModels(root).keys());
}

/** What udo gen needs to know about a model already in the app. */
export interface ModelInfo {
  name: string;
  /** Its table: TableName's literal, else Laravel Go's plural snake_case of the type. */
  table: string;
  /** Its column fields, by column name. */
  columns: Set<string>;
  /** Its morph_to relation fields, by snake_case name (the morph name). */
  morphTo: Set<string>;
  /** The methods declared on it anywhere under models/. */
  methods: Set<string>;
}

/**
 * Every struct type declared under `models/` (test files aside), read well
 * enough to tell which columns and methods a related model has: a relation
 * to it can then honour its soft deletes and tenancy, and an appended value
 * can be checked for its method.
 */
export function scanModels(root: string): Map<string, ModelInfo> {
  const dir = join(root, 'models');
  const models = new Map<string, ModelInfo>();
  if (!existsSync(dir)) return models;
  const texts = readdirSync(dir)
    .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'));
  for (const text of texts) {
    for (const match of text.matchAll(/^type\s+([A-Z]\w*)\s+struct\s*\{/gm)) {
      const name = match[1]!;
      const open = match.index + match[0].length - 1;
      let body: string;
      try {
        body = text.slice(open + 1, matchingBracket(text, open));
      } catch {
        continue;
      }
      const columns = new Set<string>();
      const morphTo = new Set<string>();
      for (const raw of codeOnlyLines(body)) {
        const field = /^([A-Z]\w*)\s+[^`]+?\s*(`[^`]*`)?$/.exec(raw);
        if (!field) continue;
        const tag = field[2] ?? '';
        const relation = /model:"([^"]*)"/.exec(tag)?.[1];
        if (relation !== undefined) {
          if (relation.split(',')[0] === 'morph_to') morphTo.add(goSnake(field[1]!));
          continue;
        }
        const column = /db:"([^"]*)"/.exec(tag)?.[1]?.split(',')[0];
        if (column === '-') continue;
        columns.add(column || goSnake(field[1]!));
      }
      models.set(name, { name, table: defaultTable(name), columns, morphTo, methods: new Set() });
    }
  }
  for (const text of texts) {
    for (const match of text.matchAll(/^func\s*\(\s*\w*\s*\*?\s*([A-Z]\w*)\s*\)\s*([A-Z]\w*)\s*\(/gm)) {
      const info = models.get(match[1]!);
      if (!info) continue;
      info.methods.add(match[2]!);
      if (match[2] === 'TableName') {
        const literal = /^\)\s*string\s*\{\s*return\s+"([^"]+)"/.exec(text.slice(match.index + match[0].length));
        if (literal) info.table = literal[1]!;
      }
    }
  }
  return models;
}

/** The lines of a struct body, comments removed and strings kept, trimmed. */
function codeOnlyLines(body: string): string[] {
  return body
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter((l) => l.length > 0);
}

/** Every `var X = factory.New` declared under `database/factories/`. */
export function knownFactories(root: string): Set<string> {
  return declared(join(root, 'database/factories'), /^var\s+([A-Z]\w*)\s*=\s*factory\.New\b/gm);
}

function declared(dir: string, pattern: RegExp): Set<string> {
  const names = new Set<string>();
  if (!existsSync(dir)) return names;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    for (const match of text.matchAll(pattern)) names.add(match[1]!);
  }
  return names;
}

/** A Go string literal. JSON's escapes are a subset of Go's. */
export function goString(text: string): string {
  return JSON.stringify(text);
}

/**
 * Align `key: value` lines as gofmt does inside a multi-line composite
 * literal: every value starts one column past the longest `key:`.
 */
export function alignKeyValues(lines: [string, string][], indent: string): string[] {
  const width = Math.max(...lines.map(([k]) => k.length + 1));
  return lines.map(([k, v]) => `${indent}${`${k}:`.padEnd(width + 1)}${v},`);
}

/**
 * Align struct fields as gofmt does: name, type and tag in columns. Every
 * line must carry a tag, so the three columns run the whole block.
 */
export function alignFields(fields: { name: string; type: string; tag: string }[], indent: string): string[] {
  const nameWidth = Math.max(...fields.map((f) => f.name.length));
  const typeWidth = Math.max(...fields.map((f) => f.type.length));
  return fields.map((f) => `${indent}${f.name.padEnd(nameWidth + 1)}${f.type.padEnd(typeWidth + 1)}\`${f.tag}\``);
}

/** A Go import block, standard library first, then the framework, then the app, each sorted. */
export function importBlock(paths: Iterable<string>, module: string): string {
  const all = [...new Set(paths)];
  if (all.length === 0) return '';
  const std = all.filter((p) => !p.includes('.') && !p.startsWith(`${module}/`) && p !== module).sort();
  const app = all.filter((p) => p === module || p.startsWith(`${module}/`)).sort();
  const vendor = all.filter((p) => !std.includes(p) && !app.includes(p)).sort();
  const groups = [std, vendor, app].filter((g) => g.length > 0);
  if (all.length === 1) return `import ${goString(all[0]!)}\n`;
  return `import (\n${groups.map((g) => g.map((p) => `\t${goString(p)}`).join('\n')).join('\n\n')}\n)\n`;
}

/** The GUDO runtime's module path, which a Laravel Go app requires and replaces. */
export const GUDO_MODULE = 'github.com/benshawuk/udo-gen/go/gudo';

/**
 * A one-line hint when the app at `root` holds GUDO files (the one being
 * generated, or any in `udo/`) but its go.mod neither replaces the GUDO
 * runtime with the npm package's copy nor ignores ./udo: `go mod tidy` reads
 * every build tag, so it fails on the `//go:build udo` files until it does.
 */
export function gudoSetupHint(root: string, udoFile: string): string | null {
  const goMod = join(root, 'go.mod');
  if (!existsSync(goMod)) return null;
  const mod = readFileSync(goMod, 'utf8');
  if (new RegExp(`^\\s*(replace\\s+)?${GUDO_MODULE.replace(/\./g, '\\.')}(\\s+\\S+)?\\s*=>`, 'm').test(mod)) return null;
  if (/^\s*ignore\s+(\(\s*)?\.\/udo\b/m.test(mod)) return null;
  const udoDir = join(root, 'udo');
  const hasGudo =
    udoFile.endsWith('.gudo.go') ||
    (existsSync(udoDir) && readdirSync(udoDir).some((f) => f.endsWith('.gudo.go')));
  if (!hasGudo) return null;
  return (
    `go.mod does not point the GUDO runtime at node_modules, so \`go mod tidy\` fails on the .gudo.go files: add ` +
    `\`require ${GUDO_MODULE} v0.0.0\` and \`replace ${GUDO_MODULE} => ./node_modules/udo-gen/go\` (node_modules/udo-gen/docs/authoring/gudo.md).`
  );
}
