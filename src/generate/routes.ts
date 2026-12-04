import { readFileSync } from 'node:fs';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument } from '../types.js';
import { defaultTable, singularize } from '../utils/naming.js';
import { routeWildcard } from '../utils/laravel-singular.js';
import { offersWrites } from '../utils/doc.js';
import { pivotRouteLines } from './controller-base.js';

export interface RoutesInjection {
  /** Final contents of routes/api.php after injection. */
  contents: string;
  /** True if a change was made. */
  changed: boolean;
  /** Human-readable reason when no change was made. */
  reason?: string;
  /** Advice worth printing even when the injection succeeded. */
  warning?: string;
}

const SENTINEL_PREFIX = '// >>> udo-gen:';
const BLOCK_START = '// >>> udo-gen:routes';
const BLOCK_END = '// <<< udo-gen:routes';

const BLOCK_HEADER = [
  BLOCK_START,
  '//',
  '// Managed block: `udo gen` maintains the apiResource lines below, inside the',
  '// middleware declared in udo/config.json. Change that config rather than this',
  '// block - hand edits between the markers are overwritten. Anything needing',
  '// more than the group (extra endpoints, nested prefixes) belongs outside them.',
].join('\n');

export const NO_MIDDLEWARE_WARNING =
  'Route appended outside every middleware group. Declare routes.middleware in ' +
  'udo/config.json (e.g. ["auth:sanctum"]) to have udo-gen maintain one guarded block.';

function useStatement(resource: string): string {
  return `use App\\Http\\Controllers\\${resource}Controller;`;
}

function apiResourceLine(doc: UdoDocument, routePath: string): string {
  const call = `Route::apiResource('${routePath}', ${doc.resource}Controller::class)`;
  // A resource whose writes are not open registers the read half only; the
  // write endpoints, if any, are registered by hand from the extension.
  return offersWrites(doc) ? `${call};` : `${call}->only(['index', 'show']);`;
}

/** A resource's block entry: its apiResource line, then its relation endpoints' routes (docs/WIRE.md 5.4). */
function entryLines(doc: UdoDocument, routePath: string, config?: ProjectConfig): string[] {
  return [apiResourceLine(doc, routePath), ...pivotRouteLines(doc, config)];
}

function sentinel(resource: string): string {
  return `${SENTINEL_PREFIX}${resource}`;
}

function tableToRoutePath(table: string): string {
  return table.replace(/_/g, '-');
}

interface BlockLocation {
  /** Index of the first character of the start marker. */
  start: number;
  /** Index just past the end marker line. */
  end: number;
  /** Text between the markers, markers included. */
  text: string;
}

function findBlock(contents: string): BlockLocation | null {
  const start = contents.indexOf(BLOCK_START);
  if (start === -1) return null;
  const endMarker = contents.indexOf(BLOCK_END, start);
  if (endMarker === -1) return null;
  const lineEnd = contents.indexOf('\n', endMarker);
  const end = lineEnd === -1 ? contents.length : lineEnd + 1;
  return { start, end, text: contents.slice(start, end) };
}

interface RouteEntry {
  resource: string;
  /** The apiResource line, then any relation endpoint routes. */
  lines: string[];
}

/**
 * Pull the per-resource entries out of an existing managed block, in order:
 * every consecutive code line after a sentinel (a resource's apiResource line
 * and its relation routes), so an old single-line entry reads the same.
 */
export function parseEntries(blockText: string): RouteEntry[] {
  const lines = blockText.split('\n');
  const entries: RouteEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*\/\/ >>> udo-gen:([A-Z][A-Za-z0-9]*)\s*$/.exec(lines[i] ?? '');
    if (!match) continue;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && (lines[j] ?? '').trim() === '') j++;
    for (; j < lines.length; j++) {
      const candidate = (lines[j] ?? '').trim();
      if (candidate === '' || candidate.startsWith('//') || candidate.startsWith('});')) break;
      body.push(candidate);
    }
    if (body.length > 0) entries.push({ resource: match[1]!, lines: body });
  }
  return entries;
}

function renderBlock(entries: RouteEntry[], middleware: string[]): string {
  const grouped = middleware.length > 0;
  const indent = grouped ? '    ' : '';
  const body = entries
    .map((e) => [sentinel(e.resource), ...e.lines].map((l) => `${indent}${l}`).join('\n'))
    .join('\n\n');

  if (!grouped) {
    return `${BLOCK_HEADER}\n${body}\n${BLOCK_END}\n`;
  }

  const list = middleware.map((m) => `'${m}'`).join(', ');
  return (
    `${BLOCK_HEADER}\n` +
    `Route::middleware([${list}])->group(function () {\n` +
    `${body}\n` +
    `});\n` +
    `${BLOCK_END}\n`
  );
}

/** Is this resource's route registered somewhere in `text` already? */
function hasRoute(text: string, resource: string, routePath: string): boolean {
  if (text.includes(sentinel(resource))) return true;
  const escaped = routePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`Route::apiResource\\(\\s*'${escaped}'`).test(text);
}

function addUseStatement(contents: string, use: string): string {
  if (contents.includes(use)) return contents;

  const useMatches = contents.match(/^use .+;$/gm);
  if (useMatches && useMatches.length > 0) {
    const lastUse = useMatches[useMatches.length - 1]!;
    const idx = contents.lastIndexOf(lastUse) + lastUse.length;
    return contents.slice(0, idx) + `\n${use}` + contents.slice(idx);
  }

  // Insert after <?php
  const phpIdx = contents.indexOf('<?php');
  if (phpIdx === -1) return `<?php\n\n${use}\n\n` + contents;
  const nl = contents.indexOf('\n', phpIdx);
  const insertAt = nl === -1 ? phpIdx + 5 : nl + 1;
  return contents.slice(0, insertAt) + `\n${use}\n` + contents.slice(insertAt);
}

/**
 * Register a resource's apiResource line in routes/api.php.
 *
 * With `routes.middleware` in the project config, udo-gen maintains ONE
 * sentinel-delimited block wrapped in that middleware, and every new resource
 * lands inside it. Without it, the historical behaviour applies: the line is
 * appended at the end of the file, outside every group, and the caller gets a
 * warning saying so.
 *
 * A route already registered anywhere outside the managed block is left
 * exactly where it is. Consumers move lines behind their own middleware and
 * add `->except(...)` by hand; silently relocating that is the one thing a
 * generator must never do.
 */
export function injectRoutes(
  existing: string,
  doc: UdoDocument,
  config?: ProjectConfig,
): RoutesInjection {
  // Honour opt-out
  if (doc.controller === 'custom') {
    return { contents: existing, changed: false, reason: 'controller: "custom" - routes not injected' };
  }

  const resource = doc.resource;
  const route = tableToRoutePath(doc.table ?? defaultTable(resource));
  const use = useStatement(resource);
  const lines = entryLines(doc, route, config);

  const block = findBlock(existing);
  const outsideBlock = block
    ? existing.slice(0, block.start) + existing.slice(block.end)
    : existing;

  if (hasRoute(outsideBlock, resource, route)) {
    // An entry udo-gen appended itself (its sentinel outside any block, the
    // historical append mode) keeps its apiResource line as it stands, and
    // its relation routes follow the UDO.
    if (!block) {
      const upserted = upsertAppendedRelations(existing, doc, route, config);
      if (upserted) return upserted;
    }
    const missing = pivotRouteLines(doc, config).filter((line) => !existing.includes(line));
    return {
      contents: existing,
      changed: false,
      reason: block
        ? 'Route already registered outside the managed block; left where it is.'
        : 'Route already present',
      ...(missing.length > 0
        ? {
            warning:
              `${resource}'s route is registered by hand outside udo-gen's routes, so its relation routes were not added. ` +
              `Add them after its apiResource line:\n${missing.map((l) => `    ${l}`).join('\n')}`,
          }
        : {}),
    };
  }

  const middleware = config?.routes?.middleware;

  // No routes config: keep the historical append, byte for byte, but say so.
  if (middleware === undefined) {
    if (block === null) {
      const contents = `${addUseStatement(existing, use).replace(/\n+$/, '')}\n\n${[sentinel(resource), ...lines].join('\n')}\n`;
      return { contents, changed: true, warning: NO_MIDDLEWARE_WARNING };
    }
    // A block exists but the config that created it is gone: keep maintaining
    // the block rather than scattering new lines around it.
    return upsertIntoBlock(existing, block, { resource, lines }, [], use);
  }

  if (block === null) {
    const withUse = addUseStatement(existing, use).replace(/\n+$/, '');
    const rendered = renderBlock([{ resource, lines }], middleware);
    return { contents: `${withUse}\n\n${rendered}`, changed: true };
  }

  return upsertIntoBlock(existing, block, { resource, lines }, middleware, use);
}

/** The action each relation route's verb calls, as pivotRouteLines writes it. */
const RELATION_ACTION: Record<string, string> = { put: 'sync', post: 'attach', delete: 'detach' };

/**
 * Whether `line` is a relation route exactly as udo-gen writes one for this
 * resource (docs/WIRE.md 5.4): `Route::put|post|delete('{path}/{param}/{segment}',
 * [{Resource}Controller::class, 'sync|attach|detach{Relation}']);`, the verb
 * calling its own action and the segment being the relation's in kebab-case.
 * A route of the developer's own (another action, another controller, a
 * closure, other spacing) never matches, so it is never touched.
 */
function isGeneratedRelationRoute(line: string, doc: UdoDocument, route: string): boolean {
  const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The parameter as udo-gen names it now (Laravel's own singular), or as it named it before,
  // so the routes an earlier version wrote are recognised and replaced, never duplicated.
  const table = doc.table ?? defaultTable(doc.resource);
  const param = [...new Set([routeWildcard(table), singularize(table)])].join('|');
  const match = new RegExp(
    `^\\s*Route::(put|post|delete)\\('${escaped}/\\{(?:${param})\\}/([a-z0-9]+(?:-[a-z0-9]+)*)', \\[${doc.resource}Controller::class, '(sync|attach|detach)([A-Z][A-Za-z0-9]*)'\\]\\);\\s*$`,
  ).exec(line);
  if (!match) return false;
  const [, verb, segment, action, pascal] = match;
  // The segment and the action's name spell the relation alike but for case and separators
  // (`tags_2` is `tags-2` and `syncTags2`, `aBTest` is `a-btest` and `syncABTest`), so they are
  // compared without either: a route of the developer's own on another path stays.
  return RELATION_ACTION[verb!] === action && pascal!.toLowerCase() === segment!.replace(/-/g, '');
}

/**
 * In append mode (no managed block), the entry udo-gen appended for a
 * resource: its sentinel, its apiResource line (kept exactly as it stands,
 * however the developer has changed it) and the relation routes after it,
 * which are replaced by the ones the UDO now declares. Only the lines udo-gen
 * itself writes are replaced: among the route lines that follow the
 * apiResource line, a route of the developer's own (a `publish` action, a
 * nested controller) stays exactly where it is, whether or not the UDO writes
 * relations. Null when the sentinel is not directly followed by the
 * resource's apiResource line (the developer moved it), which the caller
 * reports instead.
 */
function upsertAppendedRelations(
  existing: string,
  doc: UdoDocument,
  route: string,
  config?: ProjectConfig,
): RoutesInjection | null {
  const lines = existing.split('\n');
  const at = lines.findIndex((l) => l.trim() === sentinel(doc.resource));
  if (at === -1) return null;
  let i = at + 1;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (i >= lines.length || !new RegExp(`Route::apiResource\\(\\s*'${escaped}'`).test(lines[i]!)) return null;
  const indent = /^\s*/.exec(lines[i]!)![0];
  // The run of route lines under the apiResource line: udo-gen's own relation
  // routes are dropped from it, everything else in it is kept in order.
  let end = i + 1;
  while (end < lines.length && /^\s*Route::/.test(lines[end]!)) end++;
  const kept = lines.slice(i + 1, end).filter((l) => !isGeneratedRelationRoute(l, doc, route));
  const fresh = pivotRouteLines(doc, config).map((l) => `${indent}${l}`);
  const contents = [...lines.slice(0, i + 1), ...fresh, ...kept, ...lines.slice(end)].join('\n');
  if (contents === existing) return { contents: existing, changed: false, reason: 'Route already present' };
  return { contents, changed: true, warning: NO_MIDDLEWARE_WARNING };
}

function upsertIntoBlock(
  existing: string,
  block: BlockLocation,
  entry: RouteEntry,
  middleware: string[],
  use: string,
): RoutesInjection {
  const entries = parseEntries(block.text);
  const index = entries.findIndex((e) => e.resource === entry.resource);
  if (index === -1) {
    entries.push(entry);
  } else {
    entries[index] = entry;
  }

  const rendered = renderBlock(entries, middleware);
  if (rendered === block.text) {
    return { contents: existing, changed: false, reason: 'Route already present in the managed block' };
  }

  const rebuilt = existing.slice(0, block.start) + rendered + existing.slice(block.end);
  return { contents: addUseStatement(rebuilt, use), changed: true };
}

export function loadRoutesFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // If routes/api.php doesn't exist, create a sensible default.
    return `<?php\n\nuse Illuminate\\Support\\Facades\\Route;\n`;
  }
}
