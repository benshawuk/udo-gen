import type { UdoDocument, UdoField } from '../../src/types.js';
import { deriveBelongsTo, snakeToCamel } from '../../src/utils/naming.js';

/**
 * A reference implementation of the read half of docs/WIRE.md, written from
 * the Laravel adapter's transformer, casts and paginator. Backend tests can
 * build the body their HTTP response must equal from a seeded row instead of
 * hand-writing it, and tests/wire.test.ts proves the checked-in fixtures in
 * tests/fixtures/wire/ agree with it.
 *
 * A row holds stored values in a database-neutral form: integers and floats
 * as numbers, decimals as decimal strings, booleans as booleans, `date` as
 * `YYYY-MM-DD`, `dateTime`/`timestamp` as `YYYY-MM-DD HH:MM:SS[.ffffff]` wall
 * clock in UTC, `time` as `HH:MM:SS`, `json` as the decoded JSON value.
 */
export type Row = Record<string, unknown>;

/** `toScale(scale, HALF_UP)` on a decimal string, as Laravel's `decimal:N` cast. */
export function encodeDecimal(value: string | number, scale: number): string {
  const text = String(value).trim();
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new Error(`not a plain decimal: ${text}`);
  const negative = match[1] === '-';
  const intPart = match[2] || '0';
  const frac = match[3] ?? '';
  const digits = BigInt(intPart + frac.padEnd(scale + 1, '0').slice(0, scale + 1));
  // digits carries one guard digit; round half up (away from zero) on it.
  const scaled = digits / 10n + (digits % 10n >= 5n ? 1n : 0n);
  const raw = scaled.toString().padStart(scale + 1, '0');
  const whole = raw.slice(0, raw.length - scale) || '0';
  const fraction = scale > 0 ? `.${raw.slice(raw.length - scale)}` : '';
  return `${negative && scaled !== 0n ? '-' : ''}${whole}${fraction}`;
}

/** Carbon `toISOString()` of a UTC wall-clock value: six fraction digits and `Z`. */
export function encodeInstant(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new Error(`not a UTC wall-clock datetime: ${value}`);
  return `${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(6, '0')}Z`;
}

/** PHP's `json_decode($json, true)`: every JSON object, including `{}`, is an array, so `{}` comes back as `[]`. */
export function encodeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(encodeJson);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return [];
    return Object.fromEntries(entries.map(([k, v]) => [k, encodeJson(v)]));
  }
  return value;
}

/** One field's stored value as it appears in a resource body (docs/WIRE.md section 6). */
export function encodeValue(field: UdoField, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (field.type) {
    case 'date':
      return String(value).slice(0, 10);
    case 'dateTime':
    case 'timestamp':
      return encodeInstant(String(value));
    case 'decimal':
      return encodeDecimal(value as string | number, field.scale ?? 2);
    case 'boolean':
      return Boolean(value);
    case 'float':
    case 'double':
      return Number(value);
    case 'json':
      return encodeJson(value);
    case 'integer':
    case 'bigInteger':
    case 'tinyInteger':
    case 'smallInteger':
    case 'unsignedInteger':
    case 'unsignedTinyInteger':
    case 'unsignedSmallInteger':
    case 'unsignedBigInteger':
    case 'foreignId':
      return Number(value);
    default:
      return value;
  }
}

export interface EncodeOptions {
  /** Values of the UDO's `appends`, computed by the app. */
  appends?: Record<string, unknown>;
  /** Loaded relations by relation key (camelCase); absent keys are omitted. */
  relations?: Record<string, unknown>;
}

/** The relation keys a resource can carry, in body order. */
export function relationKeys(doc: UdoDocument): string[] {
  const keys: string[] = [];
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.type !== 'foreignId') continue;
    const inferred = deriveBelongsTo(name, field.references);
    if (inferred) keys.push(inferred.relationName);
  }
  for (const name of Object.keys(doc.relationships ?? {})) keys.push(snakeToCamel(name));
  return keys;
}

/** The resource object for one row (without the `data` wrapper). */
export function encodeResource(doc: UdoDocument, row: Row, options: EncodeOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { id: Number(row.id) };
  for (const [name, field] of Object.entries(doc.fields)) {
    if (field.hidden) continue;
    out[name] = encodeValue(field, row[name]);
  }
  for (const name of Object.keys(doc.appends ?? {})) out[name] = options.appends?.[name] ?? null;
  if (doc.timestamps ?? true) {
    out.created_at = row.created_at == null ? null : encodeInstant(String(row.created_at));
    out.updated_at = row.updated_at == null ? null : encodeInstant(String(row.updated_at));
  }
  for (const key of relationKeys(doc)) {
    if (options.relations && key in options.relations) out[key] = options.relations[key];
  }
  return out;
}

export interface PageOptions {
  /** `{baseUrl}{endpoint}`, no query string, no trailing slash. */
  path: string;
  page: number;
  perPage: number;
  total: number;
  /**
   * The search term the links carry (`$paginator->appends('q', ...)`), before
   * `page`, encoded as PHP's `http_build_query` with RFC 3986 does.
   */
  q?: string;
}

/** PHP's `rawurlencode`: everything but `A-Z a-z 0-9 - _ . ~` as `%XX`. */
export function rawUrlEncode(text: string): string {
  return [...new TextEncoder().encode(text)]
    .map((byte) => {
      const c = String.fromCharCode(byte);
      return /[A-Za-z0-9\-_.~]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    })
    .join('');
}

/** Laravel's `onEachSide = 3` URL window, as `[page | '...']`. */
function windowPages(current: number, last: number): (number | '...')[] {
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const onEachSide = 3;
  if (last < onEachSide * 2 + 8) return range(1, last);
  const window = onEachSide + 4;
  if (current <= window) return [...range(1, window + onEachSide), '...', ...range(last - 1, last)];
  if (current > last - window) {
    return [...range(1, 2), '...', ...range(last - (window + (onEachSide - 1)), last)];
  }
  return [
    ...range(1, 2),
    '...',
    ...range(current - onEachSide, current + onEachSide),
    '...',
    ...range(last - 1, last),
  ];
}

/** `JsonResource::collection($paginator)` for one page of already-encoded items. */
export function encodePage(items: unknown[], options: PageOptions): Record<string, unknown> {
  const { path, page, perPage, total, q } = options;
  const lastPage = Math.max(Math.ceil(total / Math.max(perPage, 1)), 1);
  const query = q === undefined ? '' : `q=${rawUrlEncode(q)}&`;
  const url = (p: number) => `${path}?${query}page=${Math.max(p, 1)}`;
  const prev = page > 1 ? url(page - 1) : null;
  const hasMore = page < lastPage;
  const next = hasMore ? url(page + 1) : null;
  const from = items.length > 0 ? (page - 1) * perPage + 1 : null;
  const to = from === null ? null : from + items.length - 1;
  const links = [
    { url: prev, label: '&laquo; Previous', page: page > 1 ? page - 1 : null, active: false },
    ...windowPages(page, lastPage).map((p) =>
      p === '...'
        ? { url: null, label: '...', active: false }
        : { url: url(p), label: String(p), page: p, active: p === page },
    ),
    { url: next, label: 'Next &raquo;', page: hasMore ? page + 1 : null, active: false },
  ];
  return {
    data: items,
    links: { first: url(1), last: url(lastPage), prev, next },
    meta: { current_page: page, from, last_page: lastPage, links, path, per_page: perPage, to, total },
  };
}

/** `ValidationException` as JSON: the first message, then "(and N more error(s))". */
export function encodeValidationError(errors: Record<string, string[]>): Record<string, unknown> {
  const all = Object.values(errors).flat();
  const rest = all.length - 1;
  const message =
    all.length === 0
      ? 'The given data was invalid.'
      : rest > 0
        ? `${all[0]} (and ${rest} more ${rest === 1 ? 'error' : 'errors'})`
        : all[0];
  return { message, errors };
}
