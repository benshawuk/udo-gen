import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { validateDocument, type ParseResult } from './result.js';

/** `{Resource}.udo.json`: JSONC, comments and trailing commas allowed. */
export function parseJsoncUdoFile(filePath: string): ParseResult {
  const absolute = resolve(filePath);

  let source: string;
  try {
    source = readFileSync(absolute, 'utf8');
  } catch (e) {
    return {
      ok: false,
      filePath: absolute,
      stage: 'read',
      errors: [(e as Error).message],
    };
  }

  const errors: ParseError[] = [];
  const document = parseJsonc(source, errors, { allowTrailingComma: true });

  if (errors.length > 0) {
    return {
      ok: false,
      filePath: absolute,
      stage: 'jsonc',
      errors: errors.map((e) => formatJsoncError(e, source)),
    };
  }

  return validateDocument(absolute, document);
}

function formatJsoncError(err: ParseError, source: string): string {
  const lineCol = lineColumnAt(source, err.offset);
  return `line ${lineCol.line}, col ${lineCol.column}: ${printParseErrorCode(err.error)}`;
}

function lineColumnAt(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === '\n') {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: offset - lastNewline };
}
