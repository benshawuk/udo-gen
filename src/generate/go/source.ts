/**
 * Small, comment- and string-aware scanning of Go source, for the patches
 * udo-gen makes to files it does not own (routes/api.go, migrations.go) and
 * for reading the models a project already has.
 */

/**
 * The index just past the comment, string or rune literal that starts at i,
 * or i when none starts there.
 */
function skipLiteral(text: string, i: number): number {
  const c = text[i];
  if (c === '/' && text[i + 1] === '/') {
    const end = text.indexOf('\n', i);
    return end === -1 ? text.length : end;
  }
  if (c === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
  }
  if (c === '`') {
    const end = text.indexOf('`', i + 1);
    return end === -1 ? text.length : end + 1;
  }
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === '\\') j++;
      else if (text[j] === c || text[j] === '\n') return j + 1;
    }
    return text.length;
  }
  return i;
}

/**
 * The index of the bracket that closes the one at `open` (`{`, `(` or `[`),
 * skipping comments, strings and rune literals. Throws when there is none.
 */
export function matchingBracket(text: string, open: number, what = 'Go source'): number {
  const pairs: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
  const opener = text[open]!;
  const closer = pairs[opener];
  if (!closer) throw new Error(`${what}: no bracket at offset ${open}.`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const skipped = skipLiteral(text, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    const c = text[i];
    if (c === opener) depth++;
    else if (c === closer && --depth === 0) return i;
  }
  throw new Error(`Unbalanced braces in ${what}.`);
}

/** The first index at or after `from` holding `char` outside comments and literals, or -1. */
export function indexOfCode(text: string, char: string, from = 0): number {
  for (let i = from; i < text.length; i++) {
    const skipped = skipLiteral(text, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    if (text[i] === char) return i;
  }
  return -1;
}

/** The text with every comment removed and every string or rune literal emptied, offsets kept. */
export function codeOnly(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const skipped = skipLiteral(text, i);
    if (skipped !== i) {
      const literal = text.slice(i, skipped);
      out += literal.startsWith('/') ? literal.replace(/[^\n]/g, ' ') : literal[0] + literal.slice(1, -1).replace(/[^\n]/g, ' ') + literal.slice(-1);
      i = skipped - 1;
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * The body of `func name(...)` in text: the offsets of its opening and
 * closing braces, or null when the function is not declared.
 */
export function funcBody(text: string, name: string, what = 'Go source'): { open: number; close: number } | null {
  const decl = new RegExp(`^func ${name}\\(`, 'm').exec(text);
  if (!decl) return null;
  const params = decl.index + decl[0].length - 1;
  const paramsEnd = matchingBracket(text, params, what);
  const open = indexOfCode(text, '{', paramsEnd);
  if (open === -1) throw new Error(`${what}: func ${name} has no body.`);
  return { open, close: matchingBracket(text, open, what) };
}
