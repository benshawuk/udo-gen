import { createHash } from 'node:crypto';

/**
 * Rust source helpers for the laravel-rust backend. The generated files must come out exactly as
 * `rustfmt` (edition 2024, `max_width = 120`, the laravel/rust skeleton's setting) would write
 * them, so `cargo fmt --check` stays clean. These helpers reproduce the rustfmt decisions for the
 * few constructs the generator emits; everything else is kept to one short statement per line.
 */

/** rustfmt's `max_width` in the laravel/rust skeleton. */
export const MAX_WIDTH = 120;
/** rustfmt's `fn_call_width`, `chain_width` and `array_width` at that width (60%). */
export const CALL_WIDTH = 72;
/** rustfmt's `struct_lit_width` at that width (18%). */
export const STRUCT_LIT_WIDTH = 21;
/** rustfmt's `attr_fn_like_width` at that width (70%). */
export const ATTR_WIDTH = 84;

/** A Rust string literal. */
export function str(value: string): string {
  return JSON.stringify(value);
}

const KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn',
  'for', 'gen', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self',
  'static', 'struct', 'super', 'trait', 'true', 'try', 'type', 'unsafe', 'use', 'where', 'while', 'abstract',
  'become', 'box', 'do', 'final', 'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield',
]);

/** Names `#[model]` reserves for its own associated functions and methods. */
const MODEL_RESERVED = new Set([
  'all', 'create', 'delete', 'destroy', 'find', 'fresh', 'query', 'refresh', 'update', 'load', 'with',
]);

/** A column name as a Rust field identifier: keywords and model method names get a trailing `_`. */
export function fieldIdent(column: string): string {
  return KEYWORDS.has(column) || MODEL_RESERVED.has(column) ? `${column}_` : column;
}

/** `#[name(args)]` at `indent`, laid out as rustfmt lays out a function-like attribute. */
export function attribute(indent: string, name: string, args: string[]): string[] {
  const inline = args.join(', ');
  const line = `${indent}#[${name}(${inline})]`;
  if (inline.length <= ATTR_WIDTH && line.length <= MAX_WIDTH) return [line];
  return [`${indent}#[${name}(`, ...args.map((a, i) => `${indent}    ${a}${i < args.length - 1 ? ',' : ''}`), `${indent})]`];
}

/**
 * A call statement `prefix(args)suffix` at `indent`, as rustfmt lays it out:
 * - on one line when it fits `max_width` and the arguments fit `fn_call_width` (a single
 *   argument may be wider: rustfmt lets the last argument overflow);
 * - else, when the arguments fit `fn_call_width`, all of them on one line of their own;
 * - else one argument per line, each with a trailing comma.
 */
export function call(indent: string, prefix: string, args: string[], suffix: string): string[] {
  const inline = args.join(', ');
  const line = `${indent}${prefix}(${inline})${suffix}`;
  // Only a call, a method chain or a closure overflows; a literal does not.
  const overflows = args.length === 1 && /[)}\]]$/.test(args[0]!);
  if (line.length <= MAX_WIDTH && (inline.length <= CALL_WIDTH || overflows)) return [line];
  if (inline.length <= CALL_WIDTH) return [`${indent}${prefix}(`, `${indent}    ${inline},`, `${indent})${suffix}`];
  return [`${indent}${prefix}(`, ...args.map((a) => `${indent}    ${a},`), `${indent})${suffix}`];
}

/**
 * `lhs = rhs;` (or `let lhs = rhs;`) at `indent`, for a `rhs` that is one short chain or call:
 * on one line when it fits, else rustfmt moves `rhs` to the next line, one indent deeper.
 */
export function assign(indent: string, lhs: string, rhs: string): string[] {
  const line = `${indent}${lhs} = ${rhs};`;
  if (line.length <= MAX_WIDTH) return [line];
  return [`${indent}${lhs} =`, `${indent}    ${rhs};`];
}

/**
 * A method chain statement `root.a().b();` at `indent`. On one line when it fits `max_width`
 * and, with more than one call, `chain_width`; else rustfmt puts each call on its own line,
 * keeping the first call beside a root no wider than the indent unit (4).
 */
export function chain(indent: string, root: string, calls: string[], terminator = ';'): string[] {
  const inline = `${root}${calls.map((c) => `.${c}`).join('')}`;
  const fits = indent.length + inline.length + terminator.length <= MAX_WIDTH;
  if (fits && (calls.length === 1 || inline.length <= CALL_WIDTH)) {
    return [`${indent}${inline}${terminator}`];
  }
  const rest = [...calls];
  const head = root.length <= 4 && rest.length > 0 ? `${root}.${rest.shift()}` : root;
  return [
    `${indent}${head}`,
    ...rest.map((c, i) => `${indent}    .${c}${i === rest.length - 1 ? terminator : ''}`),
  ];
}

/**
 * A `use` block: lines grouped (external crates, then `crate::`/`super::`), each group sorted as
 * rustfmt sorts it, nested names merged and sorted (upper case before lower case).
 */
export function useBlock(paths: Iterable<string>): string[] {
  const byModule = new Map<string, Set<string>>();
  for (const path of paths) {
    const at = path.lastIndexOf('::');
    const module = path.slice(0, at);
    const name = path.slice(at + 2);
    if (!byModule.has(module)) byModule.set(module, new Set());
    byModule.get(module)!.add(name);
  }
  const entries = [...byModule.entries()].map(([module, names]) => {
    const sorted = [...names].sort(compareNames);
    return { module, names: sorted, line: sorted.length === 1 ? `use ${module}::${sorted[0]};` : `use ${module}::{${sorted.join(', ')}};` };
  });
  const local = (e: { line: string }) => /^use (crate|super|self)::/.test(e.line);
  const byLine = (a: { line: string }, b: { line: string }) => compareUse(a.line, b.line);
  const lay = (e: (typeof entries)[number]) => (e.line.length <= MAX_WIDTH || e.names.length === 1 ? [e.line] : wrapUse(e.module, e.names));
  const external = entries.filter((e) => !local(e)).sort(byLine).flatMap(lay);
  const internal = entries.filter(local).sort(byLine).flatMap(lay);
  return [...external, ...(external.length > 0 && internal.length > 0 ? [''] : []), ...internal];
}

/** A `use` list too long for one line, as rustfmt packs it: as many names a line as fit. */
function wrapUse(module: string, names: string[]): string[] {
  const lines: string[] = [];
  let line = '   ';
  for (const name of names) {
    if (line !== '   ' && line.length + 1 + name.length + 1 > MAX_WIDTH) {
      lines.push(line);
      line = '   ';
    }
    line = `${line} ${name},`;
  }
  lines.push(line);
  return [`use ${module}::{`, ...lines, '};'];
}

function compareNames(a: string, b: string): number {
  if (a === 'self') return -1;
  if (b === 'self') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** rustfmt (style edition 2024) puts `self`, `super` and `crate` paths before any other. */
const FIRST = ['self', 'super', 'crate'];

function compareUse(a: string, b: string): number {
  // An alias sorts by its path: `runtime as wire` before `runtime::ToWire`, as rustfmt has it.
  const key = (l: string) => l.replace(/^use /, '').replace(/;$/, '').replace(/ as \w+$/, '').split('::');
  const ka = key(a);
  const kb = key(b);
  const rank = (k: string[]) => (FIRST.includes(k[0]!) ? FIRST.indexOf(k[0]!) : FIRST.length);
  if (rank(ka) !== rank(kb)) return rank(ka) - rank(kb);
  for (let i = 0; i < Math.min(ka.length, kb.length); i++) {
    if (ka[i] === kb[i]) continue;
    return ka[i]! < kb[i]! ? -1 : 1;
  }
  return ka.length - kb.length;
}

/**
 * An index or constraint name of at most `max` characters. Names that fit are kept as the
 * framework would write them; a longer one keeps a readable prefix and ends in an 8-character
 * hash of the full name, so it stays unique and is the same on every run. The default limit is
 * 63, PostgreSQL's identifier length (it truncates longer names silently), which also keeps
 * MySQL's and MariaDB's 64-character limit.
 */
export function constraintName(full: string, max = 63): string {
  if (full.length <= max) return full;
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, max - hash.length - 1).replace(/_+$/, '')}_${hash}`;
}

/** The framework's default index name: `{table}_{columns}_{suffix}`. */
export function indexName(table: string, columns: string[], suffix: string): string {
  return `${table}_${columns.join('_')}_${suffix}`.toLowerCase().replace(/[-.]/g, '_');
}

/**
 * `let name = |params| body;` at `indent`, `body` being `root.call(..)`. On one line when it
 * fits; else rustfmt moves the body into a block, breaking it before `.call` if it is still too
 * long.
 */
export function letClosure(indent: string, name: string, params: string, root: string, callText: string): string[] {
  const body = `${root}.${callText}`;
  const line = `${indent}let ${name} = |${params}| ${body};`;
  if (line.length <= MAX_WIDTH) return [line];
  const inner = `${indent}    ${body}`;
  return [
    `${indent}let ${name} = |${params}| {`,
    ...(inner.length <= MAX_WIDTH ? [inner] : [`${indent}    ${root}`, `${indent}        .${callText}`]),
    `${indent}};`,
  ];
}

/**
 * `let name = root.a().b;` at `indent`: on one line when it fits `chain_width` and `max_width`,
 * else one call a line under the `let`, as rustfmt breaks a long chain.
 */
export function letChain(indent: string, name: string, root: string, calls: string[]): string[] {
  const inline = `${root}${calls.map((c) => `.${c}`).join('')}`;
  const line = `${indent}let ${name} = ${inline};`;
  if (inline.length <= CALL_WIDTH && line.length <= MAX_WIDTH) return [line];
  return [`${indent}let ${name} = ${root}`, ...calls.map((c, i) => `${indent}    .${c}${i === calls.length - 1 ? ';' : ''}`)];
}

/**
 * `lhs = root.callText;` at `indent` (one call on a short root, e.g. `query.filter(..)`): on one
 * line when it fits; else on the next line when it fits there; else rustfmt breaks the chain
 * before the call.
 */
export function assignCall(indent: string, lhs: string, root: string, callText: string): string[] {
  const rhs = `${root}.${callText}`;
  if (`${indent}${lhs} = ${rhs};`.length <= MAX_WIDTH) return [`${indent}${lhs} = ${rhs};`];
  if (`${indent}    ${rhs};`.length <= MAX_WIDTH) return [`${indent}${lhs} =`, `${indent}    ${rhs};`];
  return [`${indent}${lhs} = ${root}`, `${indent}    .${callText};`];
}
