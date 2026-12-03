/**
 * WIRE-27: the generated URPC client, unchanged, against a served Laravel Go
 * app. Run by tests/backends/go/live.test.ts with UDO_GO_APP (the generated
 * app) and UDO_BASE_URL (where it is served); the database holds the wire
 * scenario. Only the transport is configured, as an app does with
 * configureUrpc(): a base URL, and the `data` envelope unwrapped.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const app = process.env.UDO_GO_APP!;
const base = process.env.UDO_BASE_URL!;
const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

async function call(method: string, url: string, body?: unknown): Promise<unknown> {
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

const query = (params?: Record<string, unknown>) =>
  params ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : '';

const client = await import(pathToFileURL(join(app, 'resources/js/lib/urpc/client.ts')).href);
const { project } = await import(pathToFileURL(join(app, 'resources/js/udo/Project.urpc.ts')).href);

client.configureUrpc({
  get: async (url: string, params?: Record<string, unknown>) => ((await call('GET', url + query(params))) as { data: unknown }).data,
  getPage: async (url: string, params?: Record<string, unknown>) => call('GET', url + query(params)),
  post: async (url: string, body: unknown) => ((await call('POST', url, body)) as { data: unknown }).data,
  patch: async (url: string, body: unknown) => ((await call('PATCH', url, body)) as { data: unknown }).data,
  del: async (url: string) => call('DELETE', url),
});

type Shape = Record<string, unknown>;
function checkShape(row: Shape): void {
  assert(typeof row.id === 'number', `id ${String(row.id)}`);
  assert(DAY.test(String(row.starts_on)), `starts_on is not a DayString: ${String(row.starts_on)}`);
  assert(INSTANT.test(String(row.created_at)) && INSTANT.test(String(row.updated_at)), 'timestamps are not InstantStrings');
  assert(row.kickoff_at === null || INSTANT.test(String(row.kickoff_at)), `kickoff_at ${String(row.kickoff_at)}`);
  assert(/^-?\d+\.\d{2}$/.test(String(row.budget)), `budget ${String(row.budget)}`);
  assert(typeof row.active === 'boolean', 'active is not a boolean');
}

const list: Shape[] = await project.list();
assert(list.length === 2, `list: ${list.length} rows`);
list.forEach(checkShape);

const page = await project.listPage({ page: 2 });
assert(page.meta.current_page === 2 && page.meta.total === 3 && page.data.length === 1, 'listPage');

const all: Shape[] = await project.listAll();
assert(all.length === 3, `listAll: ${all.length} rows`);
all.forEach(checkShape);

const one: Shape = await project.get(1);
checkShape(one);
assert(one.name === 'Harbour refit', 'get');

const created: Shape = await project.create({
  name: 'URPC wharf',
  code: 'c0ffee00-1234-4abc-8def-001122334455',
  budget: '12.5',
  starts_on: '2026-06-01',
  kickoff_at: '2026-06-01T08:00:00Z',
});
checkShape(created);
assert(created.budget === '12.50' && created.status === 'draft' && created.seats === 1, 'create');

const updated: Shape = await project.update(created.id as number, { name: 'URPC wharf II', active: false });
checkShape(updated);
assert(updated.name === 'URPC wharf II' && updated.active === false, 'update');

const removed = (await project.remove(created.id as number)) as unknown as { message: string };
assert(removed.message === 'Project deleted.', 'remove');
const gone = await project.get(created.id as number).then(
  () => false,
  (e: Error) => e.message.includes(': 404 '),
);
assert(gone, 'the removed row still reads');

// The route-key client: member calls by reference, never by id.
const { matter } = await import(pathToFileURL(join(app, 'resources/js/udo/Matter.urpc.ts')).href);
const { displayReference } = await import(pathToFileURL(join(app, 'resources/js/udo/Matter.ts')).href);
const matters = (await matter.list()) as { reference: string }[];
assert(matters.every((m) => /^scc-\d{4}-\d{4,}$/.test(m.reference)), 'list rows carry their reference');
const issued = (await matter.create({ title: 'URPC berth' })) as { id: number; reference: string; title: string };
assert(/^scc-\d{4}-0013$/.test(issued.reference), `create issues the next reference: ${issued.reference}`);
assert(((await matter.get(issued.reference)) as { id: number }).id === issued.id, 'get by reference');
const renamed = (await matter.update(issued.reference, { title: 'URPC berth II' })) as { title: string };
assert(renamed.title === 'URPC berth II', 'update by reference');
await matter.remove(issued.reference);
assert(displayReference(issued.reference) === issued.reference.toUpperCase(), 'displayReference');

console.log('URPC OK: list, listPage, listAll, get, create, update, remove; matter by reference');
