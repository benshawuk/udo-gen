import { existsSync, readdirSync, readFileSync } from 'node:fs';

/**
 * Idempotent edits of the Rust module tree for the laravel-rust backend. Every edit is keyed by a
 * sentinel or an exact line, so a second run with the same inputs changes nothing, and every edit
 * leaves the file as rustfmt would (module declarations sorted, one item per line).
 */

export const BLOCK_START = '// >>> udo-gen:modules';
export const BLOCK_END = '// <<< udo-gen:modules';

export function readOr(path: string, fallback: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : fallback;
}

const MOD_LINE = /^(pub(\([a-z]+\))? )?mod ([a-z_][a-z0-9_]*);/;

/**
 * Declare module `name` (`pub mod name;`) in a developer-owned file such as `src/lib.rs`, unless
 * a declaration of it is already there. It goes into the first run of module declarations, at its
 * sorted place; a file without one gets it appended.
 */
export function ensureModDeclaration(contents: string, name: string, visibility = 'pub '): string {
  const lines = contents.split('\n');
  if (lines.some((l) => MOD_LINE.exec(l.trim())?.[3] === name)) return contents;
  const declaration = `${visibility}mod ${name};`;
  const first = lines.findIndex((l) => MOD_LINE.test(l));
  if (first === -1) {
    const body = contents.replace(/\n*$/, '');
    return body === '' ? `${declaration}\n` : `${body}\n\n${declaration}\n`;
  }
  // The run of declarations (with their attribute lines) that starts at `first`.
  let runEnd = first;
  while (runEnd < lines.length && (MOD_LINE.test(lines[runEnd]!) || lines[runEnd]!.startsWith('#['))) runEnd++;
  let at = runEnd;
  for (let index = first; index < runEnd; index++) {
    const match = MOD_LINE.exec(lines[index]!);
    if (match && match[3]! > name) {
      at = index;
      // Keep a declaration's attribute lines with it.
      while (at > first && lines[at - 1]!.startsWith('#[')) at--;
      break;
    }
  }
  lines.splice(at, 0, declaration);
  return lines.join('\n');
}

/**
 * A `generated/mod.rs` manifest: one `pub mod` per Rust file in the directory, plus `extra` (the
 * files this run is about to write), sorted. The directory is udo-gen's, so the whole file is.
 */
export function generatedManifest(dir: string, extra: string[]): string {
  const onDisk = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.rs') && f !== 'mod.rs')
        .map((f) => f.slice(0, -3))
    : [];
  const modules = [...new Set([...onDisk, ...extra])].sort();
  return [
    '//! DO NOT EDIT. udo-gen lists every generated module of this directory here.',
    '',
    ...modules.map((m) => `pub mod ${m};`),
    '',
  ].join('\n');
}

interface Block {
  start: number;
  end: number;
  lines: string[];
}

function findBlock(contents: string): Block | null {
  const start = contents.indexOf(BLOCK_START);
  if (start === -1) return null;
  const endMarker = contents.indexOf(BLOCK_END, start);
  if (endMarker === -1) return null;
  const lineEnd = contents.indexOf('\n', endMarker);
  const end = lineEnd === -1 ? contents.length : lineEnd + 1;
  const inner = contents.slice(start + BLOCK_START.length, endMarker);
  return { start, end, lines: inner.split('\n').map((l) => l.trim()).filter((l) => l !== '') };
}

/**
 * Keep a managed block of module lines in a developer-owned `mod.rs`: `pub mod generated;` and
 * `mod {name};` declarations sorted by module name, then the `pub use {name}::*;` re-exports
 * sorted, between sentinel comments. New lines are merged with the ones already there.
 */
export function upsertModuleBlock(contents: string, wanted: string[]): string {
  const block = findBlock(contents);
  const all = [...new Set([...(block?.lines ?? []), ...wanted])];
  const mods = all
    .filter((l) => MOD_LINE.test(l))
    .sort((a, b) => (MOD_LINE.exec(a)![3]! < MOD_LINE.exec(b)![3]! ? -1 : 1));
  const uses = all.filter((l) => !MOD_LINE.test(l)).sort();
  const rendered = [BLOCK_START, ...mods, ...(mods.length > 0 && uses.length > 0 ? [''] : []), ...uses, BLOCK_END]
    .join('\n')
    .concat('\n');
  if (block) {
    return contents.slice(0, block.start) + rendered + contents.slice(block.end);
  }
  const body = contents.replace(/\n*$/, '');
  return body === '' ? rendered : `${body}\n\n${rendered}`;
}

export const ROUTES_CALL = 'crate::routes::udo::routes(route); // udo-gen:routes';

/**
 * Call the managed routes function first thing in the app's `api` routes function, so the
 * generated routes sit under the `api` group's `/api` prefix and middleware.
 */
export function ensureRoutesCall(contents: string): { contents: string; changed: boolean; problem?: string } {
  if (contents.includes('udo-gen:routes') || contents.includes('crate::routes::udo::routes(')) {
    return { contents, changed: false };
  }
  const match = /pub fn routes\(\s*(\w+): &mut Router\s*\) \{\n/.exec(contents);
  if (!match) {
    return {
      contents,
      changed: false,
      problem: 'src/routes/api.rs has no `pub fn routes(route: &mut Router)`; call crate::routes::udo::routes from your api routes yourself.',
    };
  }
  const at = match.index + match[0].length;
  const call = `    ${ROUTES_CALL.replace('(route)', `(${match[1]})`)}\n\n`;
  return { contents: contents.slice(0, at) + call + contents.slice(at), changed: true };
}

export interface RouteEntry {
  resource: string;
  module: string;
  lines: string[];
}

const ENTRY = /^\s*\/\/ >>> udo-gen:([A-Z][A-Za-z0-9]*) \(([a-z0-9_]+)\)\s*$/;
const ENTRY_END = /^\s*\/\/ <<< udo-gen:([A-Z][A-Za-z0-9]*)\s*$/;

/** The per-resource entries of an existing `src/routes/udo.rs`. */
export function parseRouteEntries(contents: string): RouteEntry[] {
  const entries: RouteEntry[] = [];
  let current: RouteEntry | null = null;
  for (const line of contents.split('\n')) {
    const start = ENTRY.exec(line);
    if (start) {
      current = { resource: start[1]!, module: start[2]!, lines: [] };
      continue;
    }
    if (current && ENTRY_END.test(line)) {
      entries.push(current);
      current = null;
      continue;
    }
    if (current && line.trim() !== '') current.lines.push(line.trim());
  }
  return entries;
}

/**
 * `src/routes/udo.rs`, udo-gen's own file: one sentinel-delimited entry per resource, inside the
 * route group's middleware when the project declares any.
 */
export function renderRoutesFile(entries: RouteEntry[], middleware: string[]): string {
  const grouped = middleware.length > 0;
  const indent = grouped ? '        ' : '    ';
  const sorted = [...entries].sort((a, b) => (a.module < b.module ? -1 : a.module > b.module ? 1 : 0));
  const body = sorted
    .map((e) =>
      [
        `${indent}// >>> udo-gen:${e.resource} (${e.module})`,
        ...e.lines.map((l) => `${indent}${l}`),
        `${indent}// <<< udo-gen:${e.resource}`,
      ].join('\n'),
    )
    .join('\n\n');
  const modules = [...new Set(sorted.map((e) => e.module))].sort();
  const uses = modules.map((m) => `use crate::http::handlers::${m};`);
  const layer =
    middleware.length === 1
      ? `route.middleware(${middleware[0]})`
      : `route.middleware((${middleware.join(', ')}))`;
  const fnBody = grouped
    ? [`    ${layer}.group(|route| {`, body, '    });'].join('\n')
    : body;
  return [
    '//! DO NOT EDIT. udo-gen maintains this file: the routes of every generated resource.',
    '//!',
    '//! `src/routes/api.rs` calls `routes` first, so these sit under `/api`. Route anything else in',
    '//! `api.rs`. The middleware comes from `rust.middleware` (or `routes.middleware`) in',
    '//! `udo/config.json`.',
    '',
    'use laravel::prelude::*;',
    ...(uses.length > 0 ? ['', ...uses] : []),
    '',
    `pub fn routes(${entries.length === 0 ? '_route' : 'route'}: &mut Router) {`,
    fnBody,
    '}',
    '',
  ].join('\n');
}
