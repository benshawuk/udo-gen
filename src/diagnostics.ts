import { isAbsolute, relative } from 'node:path';
import { schemaPropertyNames } from './authoring/result.js';

/**
 * One problem, in the shape every `udo` command reports it: which file, where
 * in it (a JSON pointer into the UDO document, or a source line), what is
 * wrong, and, where the fix is obvious, what to do. `udo ... --json` prints
 * these as they are; the plain-text output prints the same facts.
 */
export interface Diagnostic {
  /** The file at fault, relative to the working directory when inside it; null when no file is. */
  file: string | null;
  /** A JSON pointer into the UDO document (`/fields/price/type`, `` for the root); null when not known. */
  path: string | null;
  /** 1-based source line, for a compile or JSONC error. */
  line?: number;
  /** 1-based source column. */
  column?: number;
  /** What failed: `read`, `jsonc`, `php`, `go`, `rust`, `schema`, or a command's own stage (`order`, `config`, `check`, `init`...). */
  stage: string;
  message: string;
  /** The fix, when it is obvious; null otherwise. */
  hint: string | null;
}

/** A path as reports show it: relative to the working directory when it is inside it. */
export function displayPath(path: string, cwd = process.cwd()): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? path : rel;
}

const POINTER = /^(\/[^:\s]*|\(root\)): ([\s\S]*)$/;
const JSONC_POSITION = /^line (\d+), col (\d+): ([\s\S]*)$/;
const SOURCE_POSITION = /^(.+?\.(?:gudo\.go|rudo\.rs|pudo\.php)):(\d+)(?::(\d+))?:? ([\s\S]*)$/;

/**
 * Turn one error line of a failed parse into a diagnostic. Schema and
 * semantic errors start with a JSON pointer (`/fields/x: ...`, `(root): ...`);
 * JSONC errors with `line N, col M:`; compile errors of the code formats with
 * `file:line[:col]:`. Anything else keeps its whole text as the message.
 */
export function parseErrorDiagnostic(filePath: string, stage: string, error: string): Diagnostic {
  const file = displayPath(filePath);
  const pointer = POINTER.exec(error);
  if (pointer) {
    const path = pointer[1] === '(root)' ? '' : pointer[1]!;
    const message = pointer[2]!;
    return { file, path, stage, message, hint: hintFor(path, message) };
  }
  const jsonc = JSONC_POSITION.exec(error);
  if (jsonc) {
    return {
      file,
      path: null,
      line: Number(jsonc[1]),
      column: Number(jsonc[2]),
      stage,
      message: jsonc[3]!,
      hint: 'Fix the JSON syntax at that position (comments and trailing commas are allowed).',
    };
  }
  const source = SOURCE_POSITION.exec(error);
  if (source) {
    return {
      file: displayPath(source[1]!),
      path: null,
      line: Number(source[2]),
      ...(source[3] ? { column: Number(source[3]) } : {}),
      stage,
      message: source[4]!,
      hint: null,
    };
  }
  return { file, path: null, stage, message: error, hint: hintFor(null, error) };
}

/**
 * One line of plain text for a diagnostic, without the hint:
 * `udo/Product.udo.json (schema): /fields/price: must be number`.
 */
export function formatDiagnostic(d: Diagnostic): string {
  const where =
    d.path !== null
      ? `${d.path || '(root)'}: `
      : d.line !== undefined
        ? `line ${d.line}${d.column !== undefined ? `, col ${d.column}` : ''}: `
        : '';
  if (d.file === null) return `${where}${d.message}`;
  return `${d.file} (${d.stage}): ${where}${d.message}`;
}

/** Every error of a failed parse as diagnostics. */
export function parseFailureDiagnostics(failure: { filePath: string; stage: string; errors: string[] }): Diagnostic[] {
  return failure.errors.map((error) => parseErrorDiagnostic(failure.filePath, failure.stage, error));
}

/** A diagnostic with no JSON path, for errors outside a UDO document (config, ordering, setup). */
export function plainDiagnostic(stage: string, message: string, options: { file?: string | null; hint?: string | null; path?: string | null } = {}): Diagnostic {
  return {
    file: options.file ? displayPath(options.file) : null,
    path: options.path ?? null,
    stage,
    message,
    hint: options.hint ?? hintFor(options.path ?? null, message),
  };
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1]!.toLowerCase() === b[j - 1]!.toLowerCase() ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** The schema property a misspelt name most likely meant, or null. */
export function closestProperty(name: string): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of schemaPropertyNames()) {
    const d = editDistance(name, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best !== null && bestDistance <= Math.max(1, Math.floor(name.length / 3)) ? best : null;
}

/**
 * The fix for a message whose fix is obvious from its text; null otherwise.
 * Many semantic messages already end in their fix ("choose another name"),
 * and are left alone.
 */
export function hintFor(path: string | null, message: string): string | null {
  const unknown = /unknown property: '([^']+)'/.exec(message);
  if (unknown) {
    const near = closestProperty(unknown[1]!);
    return near && near !== unknown[1]
      ? `Rename '${unknown[1]}' to '${near}', or remove it.`
      : `Remove '${unknown[1]}': the schema has no such property here.`;
  }
  const required = /must have required property '([^']+)'/.exec(message);
  if (required) return `Add '${required[1]}'${path ? ` under ${path || 'the document root'}` : ''}.`;
  const allowed = /must be equal to one of the allowed values \((.*)\)(?:, not (.*))?$/.exec(message);
  if (allowed) {
    const values = allowed[1]!.split(', ');
    const given = allowed[2];
    if (given !== undefined) {
      let best: string | null = null;
      let bestDistance = Infinity;
      for (const v of values) {
        const d = editDistance(given.replace(/^"|"$/g, ''), v.replace(/^"|"$/g, ''));
        if (d < bestDistance) [best, bestDistance] = [v, d];
      }
      if (best !== null && bestDistance <= Math.max(1, Math.floor(given.length / 3))) return `Use ${best}.`;
    }
    return values.length <= 8 ? `Use one of: ${allowed[1]}.` : 'Use one of the values listed.';
  }
  if (/must match pattern/.test(message) && path === '/resource') {
    return 'Name the resource in PascalCase (Product, OrderItem).';
  }
  if (/is not a declared field/.test(message)) return 'Declare that field under fields, or correct the name.';
  // controller.search, paginate and exclusive groups (docs/WIRE.md sections 7.4, 8.7 and 10.1).
  if (/is listed twice/.test(message)) return 'Remove the repeat.';
  if (path?.startsWith('/controller/search/') && /search (would|reads)/.test(message)) {
    return 'Remove it from controller.search: search only text columns the API sends.';
  }
  if (/paginate: false returns the whole collection/.test(message)) return 'Remove pageSize, or paginate: false.';
  if (/must be nullable: true to be left empty/.test(message)) return 'Add nullable: true to that field.';
  if (/may not declare a default: a row that fills another column/.test(message)) return 'Remove the default from that field.';
  if (/is already in exclusive group/.test(message)) return 'Keep the column in one exclusive group only.';
  if (path?.startsWith('/exclusive/') && /cannot be in an exclusive group|checked on update against the stored value/.test(message)) {
    return 'Take that column out of the group.';
  }
  // Relation writes and pivot keys (docs/WIRE.md section 5.4); the other pivot messages end in their fix.
  if (/a model related to itself needs both pivot keys named/.test(message)) {
    return 'Add "foreignPivotKey" and "relatedPivotKey" to the pivot, two different columns (follower_id and followed_id).';
  }
  if (/foreignPivotKey and relatedPivotKey are both/.test(message)) return 'Give the two pivot keys different names.';
  if (/the payload key '[^']+' is already/.test(message)) {
    return 'Rename the relation (its payload key follows from its name), rename the field, or write the relation through "endpoint" instead.';
  }
  if (/endpoint routes go through the generated controller/.test(message)) {
    return 'Drop "endpoint" from sync (write the routes by hand), or use the generated controller.';
  }
  if (/must be unique: true/.test(message)) return 'Add unique: true to that field.';
  if (/must not be nullable/.test(message)) return 'Remove nullable: true from that field.';
  if (/must be required: true/.test(message)) return 'Add required: true to that field.';
  if (/a hashed field must be hidden: true/.test(message)) return 'Add hidden: true to the field.';
  if (/only a foreignId implies a belongsTo/.test(message)) return 'Remove belongsTo, or make the field a foreignId.';
  if (/'go' binary not found/.test(message)) return 'Install Go 1.22 or newer and put it on PATH, or write the UDO as .udo.json.';
  if (/cargo|Rust toolchain|rustc/.test(message) && /not found|install/i.test(message)) {
    return 'Install Rust (rustup) or set UDO_CARGO, or write the UDO as .udo.json.';
  }
  if (/\bphp\b.*not found|spawnSync php ENOENT/i.test(message)) {
    return 'Install PHP 8.2 or newer and put it on PATH, or write the UDO as .udo.json.';
  }
  if (/no such file or directory/.test(message)) return 'Check the path.';
  return null;
}
