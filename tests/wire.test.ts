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
      expect(/^\/api\/(projects|matters|invoices|suppliers|berths)(\/|\?|$)/.test(e.request.path)).toBe(true);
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

describe('read wire fixtures: search and unpaginated', () => {
  const load = (name: string) => {
    const result = parseUdoFile(join(dir, 'reads', name));
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.document;
  };
  const supplier = load('Supplier.udo.json');
  const berth = load('Berth.udo.json');
  const seeded = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) as { suppliers: Row[]; berths: Row[] };
  const byNameColumn = (a: Row, b: Row) => (String(a.name) < String(b.name) ? -1 : 1);
  // The reference search: any search column contains the term, ignoring case
  // (the fixture's names fold alike in every locale), never accents.
  const matches = (row: Row, columns: string[], term: string) =>
    term === '' || columns.some((c) => typeof row[c] === 'string' && (row[c] as string).toLowerCase().includes(term.toLowerCase()));
  const suppliers = (term: string) =>
    seeded.suppliers
      .filter((r) => r.organisation_id === scenario.tenantId && r.deleted_at === null && matches(r, ['name', 'email'], term))
      .sort(byNameColumn);
  const path = `${scenario.baseUrl}/api/suppliers`;
  const page = (term: string, p: number, sent = term) => {
    const rows = suppliers(term);
    return encodePage(
      rows.slice((p - 1) * 2, p * 2).map((r) => encodeResource(supplier, r)),
      { path, page: p, perPage: 2, total: rows.length, ...(sent === '' ? {} : { q: sent }) },
    );
  };

  it('declares what the exchanges rely on', () => {
    const c = buildControllerBaseContext(supplier);
    expect([c.search, c.pageSize, c.paginate, c.defaultSortColumn, c.scopes]).toEqual([['name', 'email'], 2, true, 'name', ['listed']]);
    const b = buildControllerBaseContext(berth);
    expect([b.search, b.paginate, b.defaultSortColumn, b.scopes]).toEqual([['name', 'group'], false, 'name', ['charted']]);
  });

  it('searches any column, ignoring case, inside the tenant and soft-delete scopes, with the term in every link', () => {
    expect(byName('search: ?q= matches any search column, ignoring case').response.body).toEqual(page('harbour', 1, 'hArBoUr'));
    expect(byName('search: the term is kept in every page link').response.body).toEqual(page('harbour', 2));
    expect(byName('search: % and _ in the term match only themselves').response.body).toEqual(page('0%_', 1));
    expect(byName('search: % in the term matches only itself').response.body).toEqual(page('0%', 1));
    expect(byName('search: _ in the term matches only itself').response.body).toEqual(page('0_', 1));
    expect(byName('search: a term with a NUL inside lists everything').response.body).toEqual(page('', 1));
    expect(byName('search: a plus is a space and the term is trimmed').response.body).toEqual(page('quay traders', 1));
    expect(byName('search: accents are significant').response.body).toEqual(page('cafe', 1));
    expect(byName('search: a term with an accent matches it').response.body).toEqual(page('café', 1));
    expect(byName('search: a blank term lists everything').response.body).toEqual(page('', 1));
    expect(byName('search: a backslash in the term matches only itself').response.body).toEqual(page('s\\s', 1));
    expect(byName('search: a percent sign that starts no escape stands for itself').response.body).toEqual(page('100%', 1));
    expect(byName('search: invisible characters around the term are trimmed').response.body).toEqual(page('quay', 1));
    expect(byName('search: a term that is not UTF-8 lists everything').response.body).toEqual(page('', 1));
    expect(byName('search: a q array after the term lists everything').response.body).toEqual(page('', 1));
    // The links encode as rawurlencode does: the % of the term is %25.
    const links = (byName('search: % and _ in the term match only themselves').response.body as { links: { first: string } }).links;
    expect(links.first).toBe(`${path}?q=0%25_&page=1`);
  });

  // SQL's LIKE, with the term's \\, % and _ escaped but for those `bare`
  // names: an exchange that tests the escaping must answer differently
  // without it.
  const like = (text: string, term: string, bare: string) => {
    const body = term.replace(/[\\%_]/g, (c) => (bare.includes(c) ? c : `\\${c}`));
    let source = '';
    for (let i = 0; i < body.length; i++) {
      const c = body[i]!;
      if (c === '\\' && i + 1 < body.length) source += body[++i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      else if (c === '%') source += '.*';
      else if (c === '_') source += '.';
      else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^.*${source}.*$`, 's').test(text.toLowerCase());
  };
  const found = (term: string, bare: string) =>
    seeded.suppliers
      .filter((r) => r.organisation_id === scenario.tenantId && r.deleted_at === null)
      .filter((r) => ['name', 'email'].some((c) => typeof r[c] === 'string' && like(r[c] as string, term.toLowerCase(), bare)))
      .map((r) => r.name);

  it('seeds rows only an unescaped pattern would match, so the escaping exchanges fail with any one character unescaped', () => {
    const escaping = [
      ['search: % and _ in the term match only themselves', '0%_'],
      ['search: % in the term matches only itself', '0%'],
      ['search: _ in the term matches only itself', '0_'],
      ['search: a backslash in the term matches only itself', 's\\s'],
    ] as const;
    const sent = (exchange: string) => (byName(exchange).response.body as { data: { name: string }[] }).data.map((r) => r.name);
    for (const [exchange, term] of escaping) expect(found(term, ''), exchange).toEqual(sent(exchange));
    for (const bare of ['\\', '%', '_', '\\%_']) {
      expect(
        escaping.some(([exchange, term]) => JSON.stringify(found(term, bare)) !== JSON.stringify(sent(exchange))),
        `an exchange fails with ${bare} unescaped`,
      ).toBe(true);
    }
  });

  it("keeps other tenants' and soft-deleted rows out of a scope written with an OR, which an ungrouped OR would let in", () => {
    // The listed scope: name <> '' or email is not null. Ungrouped, AND binds
    // tighter than OR, so the query reads (deleted_at is null and tenant and
    // name <> '') or (email is not null and the search): the first branch
    // has no search and lets in every live row of the tenant, the second any
    // row with an email that matches, whatever its tenant or deletion.
    const term = 'moorings';
    const matches = (r: Row) => ['name', 'email'].some((c) => typeof r[c] === 'string' && (r[c] as string).toLowerCase().includes(term));
    const grouped = seeded.suppliers.filter((r) => r.organisation_id === scenario.tenantId && r.deleted_at === null && matches(r));
    const ungrouped = seeded.suppliers.filter(
      (r) => (r.organisation_id === scenario.tenantId && r.deleted_at === null && r.name !== '') || (r.email !== null && matches(r)),
    );
    const exchange = byName("scopes: a scope written with an OR keeps other tenants' and soft-deleted rows out");
    expect(exchange.response.body).toEqual(page(term, 1));
    expect((exchange.response.body as { data: unknown[] }).data).toEqual(grouped);
    // Ungrouped, the answer would differ: the tenant's live rows, unsearched,
    // and the other tenant's and the soft-deleted row that match.
    expect(grouped).toEqual([]);
    expect(ungrouped.length).toBeGreaterThan(2);
    expect(ungrouped.map((r) => r.id)).toEqual(expect.arrayContaining([12, 13]));
  });

  it('keeps a scoped-out row addressable by show', () => {
    const hidden = seeded.berths.find((r) => r.length_m === null)!;
    expect(byName('scopes: a named scope keeps a row out of the index, not out of show').response.body).toEqual({
      data: encodeResource(berth, hidden),
    });
  });

  it('answers the exclusive group\'s writes with the FormRequest\'s messages, and a store with one column', () => {
    const prohibits = (c: string, o: string) => `The ${c} field prohibits ${o} from being present.`;
    expect(byName('exclusive: a store that fills both columns of a group fails on each').response.body).toEqual(
      encodeValidationError({ pontoon: [prohibits('pontoon', 'buoy')], buoy: [prohibits('buoy', 'pontoon')] }),
    );
    const created = byName('exclusive: a store that fills one column is created');
    expect(created.response.body).toEqual({ data: encodeResource(berth, { id: 4, ...(created.request.body as Row), group: null, length_m: null, pontoon: null }) });
    expect(berth.exclusive).toEqual([{ columns: ['pontoon', 'buoy'], required: true }]);
  });

  it('judges an update against the stored row, a column left out keeping its stored value', () => {
    const stored = seeded.berths.find((r) => r.id === 1)!;
    expect([stored.pontoon, stored.buoy]).toEqual(['P1', null]);
    const required = (c: string, o: string) => `The ${c} field is required when none of ${o} are present.`;
    expect(byName('exclusive: an update that fills the other column while the row holds one fails on it').response.body).toEqual(
      encodeValidationError({ buoy: ['The buoy field prohibits pontoon from being present.'] }),
    );
    expect(byName('exclusive: an update that empties the only filled column of a required group fails on it').response.body).toEqual(
      encodeValidationError({ pontoon: [required('pontoon', 'buoy')] }),
    );
    expect(byName('exclusive: an update that changes the column the row holds passes').response.body).toEqual({
      data: encodeResource(berth, { ...stored, pontoon: 'P7' }),
    });
    expect(byName('exclusive: an update moves the value by sending the old column as null').response.body).toEqual({
      data: encodeResource(berth, { ...stored, pontoon: null, buoy: 'B9' }),
    });
  });

  it('answers an unpaginated collection whole, sorted, with no links or meta', () => {
    // The charted scope keeps berths with a length on record (docs/WIRE.md 10.2).
    const all = seeded.berths.filter((r) => r.length_m !== null).sort(byNameColumn).map((r) => encodeResource(berth, r));
    expect(byName('unpaginated: index answers the whole collection with no links or meta').response.body).toEqual({ data: all });
    expect(byName('unpaginated: search narrows the whole collection').response.body).toEqual({
      data: all.filter((r) => String(r.name).toLowerCase().includes('quay')),
    });
    expect(byName('search: a column named after a reserved word is quoted').response.body).toEqual({
      data: all.filter((r) => String(r.group).toLowerCase().includes('inner')),
    });
  });
});
