/**
 * Reading migration source (PHP, Go and Rust) for what it does to tables,
 * without being fooled by comments and strings.
 *
 * `lex` walks the source once, string literals included (PHP single, double
 * and back-quoted strings, heredocs and nowdocs; Go interpreted and raw
 * strings and runes; Rust strings, raw strings and chars, told apart from
 * lifetimes), and returns:
 *
 * - `code`: the source with every comment blanked out (`//`, `/* *\/`, PHP's
 *   `#` but not a `#[` attribute; Rust block comments nest). A `/*` or `//`
 *   inside a string is part of the string, so it survives.
 * - `mask`: `code` with every string's contents blanked too (its quotes stay),
 *   for matching brackets and finding statement ends.
 *
 * Both are the length of the source, position for position (a blanked
 * character becomes a space, a newline stays a newline), so a match in one
 * indexes the other.
 */

export type MigrationExt = '.php' | '.go' | '.rs';

export interface Lexed {
  code: string;
  mask: string;
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');

const CHAR_LITERAL = /^'(?:[^'\\\n]|\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|[0-7]{1,3}|.))'/;

export function lex(source: string, ext: string): Lexed {
  let code = '';
  let mask = '';
  let i = 0;
  const n = source.length;
  const keep = (s: string) => {
    code += s;
    mask += s;
  };
  const comment = (s: string) => {
    code += blank(s);
    mask += blank(s);
  };
  /** A string literal: its delimiters kept in the mask, its contents blanked. */
  const literal = (open: string, body: string, close: string) => {
    code += open + body + close;
    mask += open + blank(body) + close;
  };
  /** The end of a quoted string starting at `from` (after its opening quote), honouring backslash escapes when `escapes`. */
  const until = (from: number, quote: string, escapes: boolean): number => {
    let j = from;
    while (j < n) {
      const c = source[j]!;
      if (escapes && c === '\\') {
        j += 2;
        continue;
      }
      if (c === quote) return j;
      j++;
    }
    return n;
  };

  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];

    // Comments.
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comment(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '/' && next === '*') {
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (ext === '.rs' && source[j] === '/' && source[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (source[j] === '*' && source[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      comment(source.slice(i, j));
      i = j;
      continue;
    }
    if (ext === '.php' && c === '#' && next !== '[') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comment(source.slice(i, stop));
      i = stop;
      continue;
    }

    // PHP heredoc and nowdoc: <<<ID, <<<"ID", <<<'ID', closed by ID at the start of a line (after indentation).
    if (ext === '.php' && source.startsWith('<<<', i)) {
      const head = /^<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1[ \t]*\r?\n/.exec(source.slice(i));
      if (head) {
        const bodyStart = i + head[0].length;
        const close = new RegExp(`^[ \\t]*${head[2]}\\b`, 'm');
        const rest = source.slice(bodyStart);
        const found = close.exec(rest);
        const bodyEnd = found ? bodyStart + found.index : n;
        const closeEnd = found ? bodyEnd + found[0].length : n;
        literal(head[0], source.slice(bodyStart, bodyEnd), source.slice(bodyEnd, closeEnd));
        i = closeEnd;
        continue;
      }
    }

    // Rust raw strings: r"..", r#".."#, br"..".
    if (ext === '.rs' && (c === 'r' || (c === 'b' && next === 'r')) && !/[\w$]/.test(source[i - 1] ?? '')) {
      const raw = /^b?r(#*)"/.exec(source.slice(i, i + 260));
      if (raw) {
        const closer = `"${raw[1]}`;
        const bodyStart = i + raw[0].length;
        const end = source.indexOf(closer, bodyStart);
        const bodyEnd = end === -1 ? n : end;
        const closeEnd = end === -1 ? n : end + closer.length;
        literal(raw[0], source.slice(bodyStart, bodyEnd), source.slice(bodyEnd, closeEnd));
        i = closeEnd;
        continue;
      }
    }

    // Quoted strings.
    if (c === '"' || (c === '`' && ext !== '.rs') || (c === "'" && ext === '.php')) {
      const escapes = !(c === '`' && ext === '.go');
      const end = until(i + 1, c, escapes);
      literal(c, source.slice(i + 1, end), end < n ? c : '');
      i = Math.min(n, end + 1);
      continue;
    }
    // Go runes and Rust chars; a quote that starts neither is a Rust lifetime, kept as code.
    if (c === "'") {
      const ch = CHAR_LITERAL.exec(source.slice(i, i + 16));
      if (ch) {
        literal("'", ch[0].slice(1, -1), "'");
        i += ch[0].length;
        continue;
      }
    }
    keep(c);
    i++;
  }
  return { code, mask };
}

const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/**
 * The index just past the bracket closing the one at `open` in a mask, or
 * the mask's length when it never closes.
 */
export function closingBracket(mask: string, open: number): number {
  const stack: string[] = [];
  for (let j = open; j < mask.length; j++) {
    const c = mask[j]!;
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ')' || c === ']' || c === '}') {
      stack.pop();
      if (stack.length === 0) return j + 1;
    }
  }
  return mask.length;
}

/**
 * The end of the statement (or chained expression) starting at `from` in a
 * mask: the `;` that ends it, a bracket closing one it sits inside, or, in
 * Go, a line end at its own depth that does not continue the chain (a line
 * ending in `.`, `(` or `,` continues it).
 */
export function statementEnd(mask: string, from: number, ext: string): number {
  let depth = 0;
  for (let j = from; j < mask.length; j++) {
    const c = mask[j]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return j;
      depth--;
    } else if (depth === 0 && (c === ';' || (c === ',' && ext !== '.go'))) return j;
    else if (depth === 0 && c === '\n' && ext === '.go') {
      const before = mask.slice(from, j).trimEnd();
      const after = mask.slice(j).trimStart();
      if (!/[.(,]$/.test(before) && !after.startsWith('.')) return j;
    }
  }
  return mask.length;
}

/** The arguments of a call whose `(` is at `open` in a lexed source: the raw text of each, split at top-level commas. */
export function callArguments(lexed: Lexed, open: number): string[] {
  const close = closingBracket(lexed.mask, open) - 1;
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let j = open + 1; j < close; j++) {
    const c = lexed.mask[j]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      args.push(lexed.code.slice(start, j).trim());
      start = j + 1;
    }
  }
  const last = lexed.code.slice(start, close).trim();
  if (last !== '' || args.length > 0) args.push(last);
  return args;
}

/** A string literal's value (`'x'`, `"x"`, `` `x` ``, `r"x"`), or null for anything else (a variable, a constant, a concatenation). */
export function literalValue(arg: string): string | null {
  const m = /^(?:b?r#*)?(['"`])(\w+)\1#*$/.exec(arg.trim());
  return m ? m[2]! : null;
}
