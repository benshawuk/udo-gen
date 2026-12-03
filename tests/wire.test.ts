import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseUdoFile } from '../src/parse.js';
import { buildTransformerContext } from '../src/generate/resource-transformer.js';
import { buildControllerBaseContext } from '../src/generate/controller-base.js';
import {
  encodeDecimal,
  encodeInstant,
  encodeJson,
  encodePage,
  encodeResource,
  encodeValidationError,
  relationKeys,
  type Row,
} from './support/wire-reference.js';

/**
 * Keeps the wire-contract fixtures (tests/fixtures/wire/) honest: the read
 * bodies are rebuilt from the seeded rows with the reference encoder, and the
 * encoder's key order is checked against the real Laravel transformer.
 */

const dir = join(import.meta.dirname, 'fixtures', 'wire');
const parsed = parseUdoFile(join(dir, 'Project.udo.json'));
if (!parsed.ok) throw new Error(parsed.errors.join('; '));
const doc = parsed.document;
const scenario = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) as {
  rows: Row[];
  baseUrl: string;
  authUserId: number;
  tenantId: number;
};
interface Exchange {
  name: string;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; body?: Record<string, unknown>; bodyShape?: 'message' };
}
const exchanges = JSON.parse(readFileSync(join(dir, 'exchanges.json'), 'utf8')) as Exchange[];
const byName = (name: string) => {
  const found = exchanges.find((e) => e.name === name);
  if (!found) throw new Error(`no exchange '${name}'`);
  return found;
};

const encode = (row: Row, relations?: Record<string, unknown>) =>
  encodeResource(doc, row, {
    appends: { display_name: `${String(row.name)} (${String(row.status)})` },
    relations,
  });

describe('wire reference encoder', () => {
  it('orders keys exactly as the Laravel transformer does', () => {
    const t = buildTransformerContext(doc);
    const expected = [
      'id',
      ...t.fieldKeys,
      ...t.appendKeys,
      ...(t.timestamps ? ['created_at', 'updated_at'] : []),
      ...t.relations.map((r) => r.key),
    ];
    expect(relationKeys(doc)).toEqual(t.relations.map((r) => r.key));
    const all = Object.fromEntries(relationKeys(doc).map((k) => [k, null]));
    expect(Object.keys(encode(scenario.rows[0]!, all))).toEqual(expected);
    expect(Object.keys(encode(scenario.rows[0]!))).not.toContain('secret_token');
  });

  it('scales decimals half up and keeps them strings', () => {
    expect(encodeDecimal('1200.5', 2)).toBe('1200.50');
    expect(encodeDecimal('99.999', 2)).toBe('100.00');
    expect(encodeDecimal('0', 2)).toBe('0.00');
    expect(encodeDecimal('-2.345', 2)).toBe('-2.35');
    expect(encodeDecimal('-0.001', 2)).toBe('0.00');
    expect(encodeDecimal(7, 0)).toBe('7');
  });

  it('writes instants as Carbon toISOString does', () => {
    expect(encodeInstant('2026-03-01 09:30:00')).toBe('2026-03-01T09:30:00.000000Z');
    expect(encodeInstant('2026-03-01 09:30:00.25')).toBe('2026-03-01T09:30:00.250000Z');
  });

  it('decodes json objects as PHP arrays, so {} becomes []', () => {
    expect(encodeJson({})).toEqual([]);
    expect(encodeJson({ a: { b: {} }, c: [{}] })).toEqual({ a: { b: [] }, c: [[]] });
  });

  it('builds the paginator window Laravel builds (onEachSide 3)', () => {
    const labels = (page: number, total: number) =>
      (encodePage([], { path: 'p', page, perPage: 1, total }).meta as { links: { label: string }[] }).links
        .map((l) => l.label)
        .slice(1, -1)
        .join(' ');
    expect(labels(1, 13)).toBe('1 2 3 4 5 6 7 8 9 10 11 12 13');
    expect(labels(1, 20)).toBe('1 2 3 4 5 6 7 8 9 10 ... 19 20');
    expect(labels(10, 20)).toBe('1 2 ... 7 8 9 10 11 12 13 ... 19 20');
    expect(labels(15, 20)).toBe('1 2 ... 11 12 13 14 15 16 17 18 19 20');
  });

  it('summarises validation errors as Laravel does', () => {
    expect(encodeValidationError({ a: ['A.'] }).message).toBe('A.');
    expect(encodeValidationError({ a: ['A.'], b: ['B.'] }).message).toBe('A. (and 1 more error)');
    expect(encodeValidationError({ a: ['A.', 'A2.'], b: ['B.'] }).message).toBe('A. (and 2 more errors)');
  });
});

describe('wire fixtures', () => {
  const visible = scenario.rows
    .filter(
      (r) =>
        r.organisation_id === scenario.tenantId &&
        r.owner_id === scenario.authUserId &&
        r.deleted_at === null,
    )
    .sort((a, b) => (String(a.starts_on) < String(b.starts_on) ? 1 : -1));
  const controller = buildControllerBaseContext(doc);
  const path = `${scenario.baseUrl}/api/projects`;
  const page = (p: number) =>
    encodePage(
      visible
        .slice((p - 1) * controller.pageSize, p * controller.pageSize)
        .map((r) => encode(r, { client: null })),
      { path, page: p, perPage: controller.pageSize, total: visible.length },
    );

  it('index pages follow the default sort, page size and eager load', () => {
    expect(controller.defaultSortColumn).toBe('starts_on');
    expect(byName('index page 1').response.body).toEqual(page(1));
    expect(byName('index page 2').response.body).toEqual(page(2));
    expect(byName('index past the last page').response.body).toEqual(page(3));
    expect(byName('index with an invalid page reads page 1').response.body).toEqual(page(1));
  });

  it('show wraps one resource in data, with the eager-loaded relation', () => {
    expect(byName('show').response.body).toEqual({ data: encode(scenario.rows[0]!, { client: null }) });
  });

  it('write responses carry no relations and destroy answers a message', () => {
    for (const name of ['store', 'update (PATCH) re-sending its own unique name']) {
      const data = byName(name).response.body?.data as Record<string, unknown>;
      expect(Object.keys(data)).not.toContain('client');
    }
    expect(byName('store').response.status).toBe(201);
    expect(byName('destroy').response.body).toEqual({ message: 'Project deleted.' });
  });

  it('every 422 body is the Laravel summary of its errors', () => {
    for (const e of exchanges.filter((x) => x.response.status === 422)) {
      const body = e.response.body as { errors: Record<string, string[]> };
      expect(body).toEqual(encodeValidationError(body.errors));
    }
  });

  it('every exchange is well formed', () => {
    for (const e of exchanges) {
      expect(/^\/api\/(projects|matters|invoices)(\/|\?|$)/.test(e.request.path)).toBe(true);
      expect(e.response.body !== undefined || e.response.bodyShape === 'message').toBe(true);
    }
  });
});

describe('route-key wire fixtures', () => {
  const load = (name: string) => {
    const result = parseUdoFile(join(dir, 'route-key', name));
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.document;
  };
  const matter = load('Matter.udo.json');
  const invoice = load('Invoice.udo.json');
  const seeded = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) as { matters: Row[]; invoices: Row[] };

  it('reads matters back by reference, with dates as bare days', () => {
    const row = seeded.matters[0]!;
    expect(byName('route key: show by reference').request.path).toBe(`/api/matters/${String(row.reference)}`);
    expect(byName('route key: show by reference').response.body).toEqual({ data: encodeResource(matter, row) });
    const page = byName('route key: index lists rows with their reference').response.body as { data: unknown[] };
    expect(page.data).toEqual([encodeResource(matter, row), encodeResource(matter, seeded.matters[3]!)]);
    expect(byName('issued prefix: show by number').response.body).toEqual({ data: encodeResource(invoice, seeded.invoices[0]!) });
  });

  it('issues max+1 over the tenant, soft-deleted rows included, never per year', () => {
    const tenantRows = seeded.matters.filter((r) => r.organisation_id === scenario.tenantId);
    const last = Math.max(...tenantRows.map((r) => Number(String(r.reference).split('-')[2])));
    const issued = (byName('route key: store issues the next reference').response.body as { data: { reference: string } }).data;
    expect(issued.reference).toBe(`scc-2026-${String(last + 1).padStart(4, '0')}`);
    const update = byName('route key: update ignores a sent reference');
    expect((update.response.body as { data: { reference: string } }).data.reference).toBe(seeded.matters[0]!.reference);
  });
});
