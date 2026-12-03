import type { ProjectConfig } from '../../config.js';
import type { UdoDocument } from '../../types.js';
import { alignKeyValues, goString, handlerPackage, routeParam, routePath } from './names.js';
import { funcBody } from './source.js';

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

function resourceCall(doc: UdoDocument, router: string, alias: string, indent: string): string[] {
  const writes = (doc.writes ?? 'open') === 'open';
  const actions: [string, string][] = [
    ['Index', `${alias}.Index`],
    ['Show', `${alias}.Show`],
  ];
  if (writes) actions.push(['Store', `${alias}.Store`], ['Update', `${alias}.Update`], ['Destroy', `${alias}.Destroy`]);
  actions.push(['Parameter', goString(routeParam(doc))]);
  return [
    `${indent}${router}.Resource(${goString(routePath(doc))}, routing.Resource{`,
    ...alignKeyValues(actions, `${indent}\t`),
    `${indent}})`,
  ];
}

interface Entry {
  resource: string;
  lines: string[];
}

function parseEntries(block: string): Entry[] {
  const entries: Entry[] = [];
  let current: Entry | null = null;
  for (const line of block.split('\n')) {
    const match = /^\s*\/\/ >>> udo-gen:([A-Z][A-Za-z0-9]*)\s*$/.exec(line);
    if (match) {
      current = { resource: match[1]!, lines: [] };
      entries.push(current);
      continue;
    }
    const trimmed = line.trim();
    if (!current || trimmed === '') continue;
    current.lines.push(trimmed);
    if (trimmed === '})') current = null;
  }
  return entries;
}

function renderBlock(entries: Entry[], middleware: Middleware[] | null, router: string): string[] {
  const grouped = middleware !== null && middleware.length > 0;
  const indent = grouped ? '\t\t' : '\t';
  const inner = grouped ? 'route' : router;
  const body: string[] = [];
  entries.forEach((e, i) => {
    if (i > 0) body.push('');
    body.push(`${indent}${SENTINEL}${e.resource}`);
    for (const line of e.lines) {
      const depth = line.startsWith('}') || line.endsWith('{') ? 0 : 1;
      const text = line.replace(/^\w+\.Resource\(/, `${inner}.Resource(`).replace(/^(\S+:)\s+/, (_, k: string) => `${k} `);
      body.push(`${indent}${'\t'.repeat(depth)}${text}`);
    }
  });
  const aligned = realign(body);
  const out = HEADER.map((h) => `\t${h}`);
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

export function patchRoutes(existing: string, doc: UdoDocument, config: ProjectConfig | undefined, module: string): RoutesPatch {
  if (doc.controller === 'custom') {
    return { contents: existing, changed: false, reason: 'controller: "custom" - routes not registered' };
  }
  const fn = /^func API\((\w+) \*routing\.Router/m.exec(existing);
  if (!fn) throw new Error('routes/api.go has no `func API(route *routing.Router, ...)` to register routes in.');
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
  if (outside.includes(`.Resource(${goString(path)}`)) {
    return { contents: existing, changed: false, reason: 'Route already registered outside the managed block; left where it is.' };
  }

  const declared = config?.routes?.middleware;
  const middleware = declared === undefined ? null : declared.map((m) => goMiddleware(m, module));
  const entries = block ? parseEntries(block.text) : [];
  const entry: Entry = { resource: doc.resource, lines: resourceCall(doc, router, alias, '').map((l) => l.trim()) };
  const at = entries.findIndex((e) => e.resource === doc.resource);
  if (at === -1) entries.push(entry);
  else entries[at] = entry;

  const rendered = `${renderBlock(entries, middleware, router).join('\n')}\n`;
  let contents: string;
  if (block) {
    if (rendered === block.text) {
      return { contents: existing, changed: false, reason: 'Route already present in the managed block' };
    }
    contents = existing.slice(0, block.start) + rendered + existing.slice(block.end);
  } else {
    const body = funcBody(existing, 'API', 'routes/api.go');
    if (!body) throw new Error('routes/api.go: could not find the end of func API.');
    const hasBody = existing.slice(body.open + 1, body.close).trim().length > 0;
    let before = existing.slice(0, body.close).replace(/[ \t]*$/, '');
    if (!before.endsWith('\n')) before += '\n';
    contents = `${before}${hasBody ? '\n' : ''}${rendered}${existing.slice(body.close)}`;
  }

  const imports = [
    { path: `${module}/handlers/${handlerPackage(doc)}`, alias: alias !== handlerPackage(doc) ? alias : undefined },
    { path: 'go.laravel.com/routing' },
    ...(middleware ?? []).flatMap((m) => m.imports.map((p) => ({ path: p }))),
  ];
  contents = addImports(contents, imports, module);
  return {
    contents,
    changed: contents !== existing,
    warning: declared === undefined ? NO_MIDDLEWARE_WARNING : undefined,
  };
}
