import type { ProjectConfig } from '../../config.js';
import type { UdoDocument } from '../../types.js';
import { alignKeyValues, goString, handlerPackage, routeParam, routePath } from './names.js';
import { codeOnly, funcBody } from './source.js';
import { endpointWrites } from '../pivot-writes.js';

/**
 * The routes/api.go patch: one sentinel-delimited block at the end of
 * `func API`, holding a `route.Resource` call per resource, wrapped in the
 * project's `routes.middleware` when it declares one. Idempotent: a run that
 * changes nothing leaves the file byte for byte.
 */

const BLOCK_START = '// >>> udo-gen:routes';
const BLOCK_END = '// <<< udo-gen:routes';
const SENTINEL = '// >>> udo-gen:';

const HEADER = [
  BLOCK_START,
  '//',
  '// Managed block: `udo gen` maintains the route.Resource calls below, inside the',
  '// middleware declared in udo/config.json. Change that config rather than this',
  '// block - hand edits between the markers are overwritten. Anything needing',
  '// more than the group (extra endpoints, nested prefixes) belongs outside them.',
];

export const NO_MIDDLEWARE_WARNING =
  'Routes registered outside every middleware group. Declare routes.middleware in ' +
  'udo/config.json (e.g. ["auth"]) to have udo-gen wrap the block in Laravel Go middleware.';

export const DEFAULT_API_ROUTES = `package routes

import (
\t"go.laravel.com/config"
\t"go.laravel.com/routing"
)

func API(route *routing.Router, cfg *config.Config) {
}
`;

/** Packages a handler package must not shadow in routes/api.go. */
const TAKEN = new Set(['auth', 'config', 'routing', 'web', 'laravel', 'db', 'model', 'models', 'middleware', 'routes']);

export function handlerAlias(doc: UdoDocument): string {
  const pkg = handlerPackage(doc);
  return TAKEN.has(pkg) ? `${pkg}handlers` : pkg;
}

export interface Middleware {
  expr: string;
  imports: string[];
}

/**
 * A `routes.middleware` entry as Laravel Go middleware. Laravel's `auth`
 * guards (`auth`, `auth:sanctum`, `auth:api`, ...) become auth.Via with the
 * request guard in udogen/hooks (hooks.User): Laravel Go has no session on
 * API routes and no built-in token guard, so the app says how an API client
 * signs in, and a request it can't sign in answers 401. An entry written as
 * a Go expression (it holds `{` or `(`) is used verbatim, its package
 * imported when it is one of the framework's.
 */
export function goMiddleware(entry: string, module = 'app'): Middleware {
  if (entry === 'auth' || entry.startsWith('auth:')) {
    return { expr: 'auth.Via(hooks.User)', imports: ['go.laravel.com/auth', `${module}/udogen/hooks`] };
  }
  if (/[{(]/.test(entry)) {
    const pkg = /^([a-z]\w*)\./.exec(entry)?.[1];
    const framework = ['auth', 'middleware', 'rate', 'session', 'cookie'];
    return { expr: entry, imports: pkg && framework.includes(pkg) ? [`go.laravel.com/${pkg}`] : [] };
  }
  throw new Error(
    `routes.middleware entry '${entry}' has no Laravel Go equivalent udo-gen knows. ` +
      'Write it as a Go expression instead, e.g. "auth.Authenticate{}" or "middleware.Throttle{...}".',
  );
}

/**
 * The route registration for a resource: its generated handler package's
 * Resource(), which carries the actions the UDO's writes policy routes, so
 * this line never changes when the policy does.
 */
function resourceCall(doc: UdoDocument, router: string, alias: string): string {
  // A resource with relation endpoints registers them beside its actions
  // through the handler package's Routes (docs/WIRE.md section 5.4).
  if (doc.controller !== 'custom' && endpointWrites(doc).length > 0) return `${alias}.Routes(${router})`;
  return `${router}.Resource(${goString(routePath(doc))}, ${alias}.Resource())`;
}

interface Entry {
  resource: string;
  lines: string[];
}

/** The entries of the managed block, each running from its sentinel until its parentheses balance. */
function parseEntries(block: string): Entry[] {
  const entries: Entry[] = [];
  let current: Entry | null = null;
  let depth = 0;
  for (const line of block.split('\n')) {
    const match = /^\s*\/\/ >>> udo-gen:([A-Z][A-Za-z0-9]*)\s*$/.exec(line);
    if (match) {
      current = { resource: match[1]!, lines: [] };
      entries.push(current);
      depth = 0;
      continue;
    }
    const trimmed = line.trim();
    if (!current || trimmed === '') continue;
    current.lines.push(trimmed);
    const code = codeOnly(trimmed);
    depth += (code.match(/\(/g) ?? []).length - (code.match(/\)/g) ?? []).length;
    if (depth <= 0) current = null;
  }
  return entries;
}

const IMPORTS_MARKER = '// udo-gen imports:';

/** The imports udo-gen added for the block, as its marker line records them. */
function trackedImports(block: string | null): Set<string> | null {
  if (block === null) return new Set();
  const line = block.split('\n').find((l) => l.trim().startsWith(IMPORTS_MARKER));
  if (!line) return null;
  return new Set([...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
}

function renderBlock(entries: Entry[], middleware: Middleware[] | null, router: string, tracked: string[] = []): string[] {
  const grouped = middleware !== null && middleware.length > 0;
  const indent = grouped ? '\t\t' : '\t';
  const inner = grouped ? 'route' : router;
  const body: string[] = [];
  entries.forEach((e, i) => {
    if (i > 0) body.push('');
    body.push(`${indent}${SENTINEL}${e.resource}`);
    for (const [n, line] of e.lines.entries()) {
      const depth = n === 0 || line.startsWith('}') ? 0 : 1;
      const text = line.replace(/^\w+\.Resource\(/, `${inner}.Resource(`).replace(/^(\S+:)\s+/, (_, k: string) => `${k} `);
      body.push(`${indent}${'\t'.repeat(depth)}${text}`);
    }
  });
  const aligned = realign(body);
  const out = HEADER.map((h) => `\t${h}`);
  if (tracked.length > 0) out.push(`\t${IMPORTS_MARKER} ${[...tracked].sort().map(goString).join(' ')}`);
  if (grouped) {
    out.push(`\t${router}.Middleware(${middleware.map((m) => m.expr).join(', ')}).Group(func(route *routing.Router) {`);
    out.push(...aligned);
    out.push('\t})');
  } else {
    out.push(...aligned);
  }
  out.push(`\t${BLOCK_END}`);
  return out;
}

/** Re-align each Resource literal's `Key: value` lines as gofmt does. */
function realign(lines: string[]): string[] {
  const out: string[] = [];
  let run: { indent: string; key: string; value: string }[] = [];
  const flush = () => {
    if (run.length > 0) {
      const aligned = alignKeyValues(
        run.map((r) => [r.key, r.value.replace(/,$/, '')]),
        run[0]!.indent,
      );
      out.push(...aligned);
      run = [];
    }
  };
  for (const line of lines) {
    const match = /^(\s*)([A-Z]\w*):\s+(.*)$/.exec(line);
    if (match) {
      run.push({ indent: match[1]!, key: match[2]!, value: match[3]! });
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

/** Add import paths to the file's import block, keeping gofmt's sorted groups. */
export function addImports(contents: string, imports: { path: string; alias?: string }[], module: string): string {
  const missing = imports.filter((i) => !new RegExp(`^\\s*(\\w+\\s+)?${escape(goString(i.path))}\\s*$`, 'm').test(contents));
  if (missing.length === 0) return contents;
  const spec = (i: { path: string; alias?: string }) => `${i.alias ? `${i.alias} ` : ''}${goString(i.path)}`;

  const block = /^import \(\n([\s\S]*?)\n\)\n/m.exec(contents);
  const single = /^import ("[^"]+")\n/m.exec(contents);
  let groups: string[][];
  let start: number;
  let end: number;
  if (block) {
    groups = block[1]!.split(/\n\s*\n/).map((g) => g.split('\n').map((l) => l.trim()).filter((l) => l.length > 0));
    start = block.index;
    end = block.index + block[0].length;
  } else if (single) {
    groups = [[single[1]!]];
    start = single.index;
    end = single.index + single[0].length;
  } else {
    const pkg = /^package \w+\n/m.exec(contents);
    if (!pkg) throw new Error('routes/api.go has no package clause.');
    groups = [];
    start = end = pkg.index + pkg[0].length;
    contents = `${contents.slice(0, start)}\n${contents.slice(start)}`;
    start = end = start + 1;
  }

  const pathOf = (line: string) => /"([^"]+)"/.exec(line)?.[1] ?? '';
  const isApp = (p: string) => p === module || p.startsWith(`${module}/`);
  const isStd = (p: string) => !p.includes('.') && !isApp(p);
  for (const imp of missing) {
    const line = spec(imp);
    const kind = isApp(imp.path) ? 'app' : isStd(imp.path) ? 'std' : 'vendor';
    let group = groups.find((g) => g.length > 0 && g.every((l) => {
      const p = pathOf(l);
      return (kind === 'app' ? isApp(p) : kind === 'std' ? isStd(p) : !isApp(p) && !isStd(p));
    }));
    if (!group) {
      group = [];
      const order = { std: 0, vendor: 1, app: 2 } as const;
      const rank = (g: string[]) => {
        const p = pathOf(g[0] ?? '');
        return isApp(p) ? 2 : isStd(p) ? 0 : 1;
      };
      const at = groups.findIndex((g) => rank(g) > order[kind]);
      if (at === -1) groups.push(group);
      else groups.splice(at, 0, group);
    }
    group.push(line);
    group.sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : pathOf(a) > pathOf(b) ? 1 : 0));
  }
  const rendered = `import (\n${groups.map((g) => g.map((l) => `\t${l}`).join('\n')).join('\n\n')}\n)\n`;
  return `${contents.slice(0, start)}${rendered}${contents.slice(end)}`;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface RoutesPatch {
  contents: string;
  changed: boolean;
  reason?: string;
  warning?: string;
}

/** The import spec lines of the file's import block, with the package name each makes visible. */
function importSpecs(contents: string): { line: string; path: string; name: string }[] {
  const block = /^import \(\n([\s\S]*?)\n\)\n/m.exec(contents);
  const single = /^import ((\w+ )?"[^"]+")\n/m.exec(contents);
  const lines = block ? block[1]!.split('\n') : single ? [single[1]!] : [];
  return lines
    .map((line) => /^\s*(?:([\w.]+)\s+)?"([^"]+)"\s*$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ line: m[0], path: m[2]!, name: m[1] ?? m[2]!.split('/').pop()! }));
}

/** Remove import paths whose package the file no longer uses; blank and dot imports are never touched. */
function removeUnusedImports(contents: string, candidates: Set<string>): string {
  const block = /^import \(\n([\s\S]*?)\n\)\n/m.exec(contents);
  if (!block) return contents;
  const code = codeOnly(contents.slice(0, block.index) + contents.slice(block.index + block[0].length));
  const drop = importSpecs(contents).filter(
    (spec) => candidates.has(spec.path) && spec.name !== '_' && spec.name !== '.' && !new RegExp(`\\b${escape(spec.name)}\\.`).test(code),
  );
  if (drop.length === 0) return contents;
  const kept = block[1]!
    .split('\n')
    .filter((line) => !drop.some((d) => d.line === line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
  return `${contents.slice(0, block.index)}import (\n${kept}\n)\n${contents.slice(block.index + block[0].length)}`;
}

/** Imports udo-gen may have added to a block written before it recorded them. */
function legacyAddable(path: string, module: string): boolean {
  return (
    path.startsWith(`${module}/handlers/`) ||
    path === `${module}/udogen/hooks` ||
    ['auth', 'middleware', 'rate', 'session', 'cookie'].some((p) => path === `go.laravel.com/${p}`)
  );
}

export function patchRoutes(existing: string, doc: UdoDocument, config: ProjectConfig | undefined, module: string): RoutesPatch {
  const custom = doc.controller === 'custom';
  const fn = /^func API\((\w+) \*routing\.Router/m.exec(existing);
  if (!fn) {
    if (custom) return { contents: existing, changed: false, reason: 'controller: "custom" - routes not registered' };
    throw new Error('routes/api.go has no `func API(route *routing.Router, ...)` to register routes in.');
  }
  const router = fn[1]!;
  const alias = handlerAlias(doc);
  const path = routePath(doc);

  const startAt = existing.indexOf(`\t${BLOCK_START}`);
  const endMarker = startAt === -1 ? -1 : existing.indexOf(BLOCK_END, startAt);
  const block =
    startAt !== -1 && endMarker !== -1
      ? { start: startAt, end: existing.indexOf('\n', endMarker) + 1, text: existing.slice(startAt, existing.indexOf('\n', endMarker) + 1) }
      : null;
  const outside = block ? existing.slice(0, block.start) + existing.slice(block.end) : existing;
  if (!custom && outside.includes(`.Resource(${goString(path)}`)) {
    return { contents: existing, changed: false, reason: 'Route already registered outside the managed block; left where it is.' };
  }

  const declared = config?.routes?.middleware;
  const middleware = declared === undefined ? null : declared.map((m) => goMiddleware(m, module));
  const entries = block ? parseEntries(block.text) : [];
  const at = entries.findIndex((e) => e.resource === doc.resource);
  if (custom) {
    // controller: "custom" takes the resource out of the block; its own
    // routes are the developer's to register.
    if (at === -1) return { contents: existing, changed: false, reason: 'controller: "custom" - routes not registered' };
    entries.splice(at, 1);
  } else {
    const entry: Entry = { resource: doc.resource, lines: [resourceCall(doc, router, alias)] };
    if (at === -1) entries.push(entry);
    else entries[at] = entry;
  }

  const splice = (rendered: string, from: string): string => {
    const current = from.indexOf(`\t${BLOCK_START}`);
    if (current !== -1) {
      const end = from.indexOf('\n', from.indexOf(BLOCK_END, current)) + 1;
      return from.slice(0, current) + rendered + from.slice(end);
    }
    const body = funcBody(from, 'API', 'routes/api.go');
    if (!body) throw new Error('routes/api.go: could not find the end of func API.');
    const hasBody = from.slice(body.open + 1, body.close).trim().length > 0;
    let before = from.slice(0, body.close).replace(/[ \t]*$/, '');
    if (!before.endsWith('\n')) before += '\n';
    return `${before}${hasBody ? '\n' : ''}${rendered}${from.slice(body.close)}`;
  };

  // The imports every entry and the middleware need. An entry names its
  // handler package by the alias it was imported under.
  const present = importSpecs(existing);
  const needed = new Map<string, string | undefined>();
  if (!custom) needed.set(`${module}/handlers/${handlerPackage(doc)}`, alias !== handlerPackage(doc) ? alias : undefined);
  for (const e of entries) {
    if (e.resource === doc.resource) continue;
    const used = /\b(\w+)\.(?:Resource\(\)|Index\b)/.exec(e.lines.join(' '))?.[1];
    const spec = present.find((p) => p.name === used);
    if (spec) needed.set(spec.path, spec.name !== spec.path.split('/').pop() ? spec.name : undefined);
  }
  needed.set('go.laravel.com/routing', undefined);
  for (const m of middleware ?? []) for (const p of m.imports) needed.set(p, undefined);

  const before = new Set(present.map((p) => p.path));
  const recorded = trackedImports(block?.text ?? null);
  let contents = splice(`${renderBlock(entries, middleware, router).join('\n')}\n`, existing);
  contents = addImports(
    contents,
    [...needed].map(([p, a]) => ({ path: p, alias: a })),
    module,
  );
  const added = [...needed.keys()].filter((p) => !before.has(p));
  const candidates = new Set(
    recorded ?? [...before].filter((p) => legacyAddable(p, module)),
  );
  contents = removeUnusedImports(contents, new Set([...candidates].filter((p) => !needed.has(p))));
  const after = new Set(importSpecs(contents).map((p) => p.path));
  const tracked = [...new Set([...(recorded ?? []), ...added])].filter((p) => after.has(p));
  contents = splice(`${renderBlock(entries, middleware, router, tracked).join('\n')}\n`, contents);

  if (contents === existing) {
    return { contents: existing, changed: false, reason: custom ? 'controller: "custom" - routes not registered' : 'Route already present in the managed block' };
  }
  return {
    contents,
    changed: true,
    reason: custom ? `controller: "custom" - ${doc.resource} taken out of the managed block` : undefined,
    warning: declared === undefined && !custom ? NO_MIDDLEWARE_WARNING : undefined,
  };
}
