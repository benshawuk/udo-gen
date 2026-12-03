import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import { renderModelBase } from '../../src/generate/model-base.js';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { renderTransformer } from '../../src/generate/resource-transformer.js';
import { renderFactory } from '../../src/generate/factory.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { renderUrpcResource } from '../../src/generate/urpc.js';
import { renderAutoformConfig } from '../../src/generate/autoform.js';
import { buildGoResource } from '../../src/generate/go/resource.js';
import { renderForms, renderHandlers as renderGoHandlers, renderModel as renderGoModel } from '../../src/generate/go/render.js';
import { renderHandlers as renderRustHandlers, renderInput, renderModel as renderRustModel } from '../../src/generate/rust/render.js';
import { referenceIssue } from '../../src/utils/doc.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * routeKey and issued references (docs/WIRE.md 2.1 and 8.6, SPEC section 5.4) on every
 * generator. The live suites prove the generated code against PostgreSQL and MariaDB.
 */

const dir = join(import.meta.dirname, '..', 'fixtures', 'wire', 'route-key');
const load = (name: string): UdoDocument => {
  const parsed = parseUdoFile(join(dir, `${name}.udo.json`));
  if (!parsed.ok) throw new Error(parsed.errors.join('; '));
  return parsed.document;
};
const matter = load('Matter');
const invoice = load('Invoice');
const config: ProjectConfig = { tenant: { key: 'organisation_id' } };

/** A resource whose route key the client chooses on create (not issued). */
const account: UdoDocument = {
  udoVersion: 1,
  resource: 'Account',
  routeKey: 'handle',
  fields: {
    handle: { type: 'string', required: true, unique: true, format: 'slug', max: 40 },
    name: { type: 'string', required: true, unique: true },
  },
};

const problems = (doc: unknown) => {
  const result = validateDocument('/x.udo.json', doc);
  return result.ok ? [] : result.errors;
};

describe('routeKey validation', () => {
  const base = { udoVersion: 1, resource: 'Thing' };
  it('accepts a unique, non-nullable string field', () => {
    expect(problems(account)).toEqual([]);
  });

  it('rejects a key that is undeclared, not unique, nullable or not a string', () => {
    expect(problems({ ...base, routeKey: 'nope', fields: { a: { type: 'string' } } })).toEqual([
      "/routeKey: 'nope' is not a declared field",
    ]);
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'string', nullable: true } } })).toEqual([
      "/routeKey: 'a' must be unique: true",
      "/routeKey: 'a' must not be nullable",
    ]);
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'integer', unique: true } } })).toEqual([
      "/routeKey: 'a' must be a string type, not integer",
    ]);
  });

  it('issues only the routeKey field, and takes a prefix only with an issued key', () => {
    expect(problems({ ...base, fields: { a: { type: 'string', format: 'reference' } } })).toEqual([
      "/fields/a/format: 'reference' is issued by the server only for the routeKey field",
    ]);
    expect(problems({ ...base, reference: { prefix: 'inv' }, fields: { a: { type: 'string' } } })).toEqual([
      "/reference: needs a routeKey field with format: 'reference'",
    ]);
    expect(problems({ ...base, routeKey: 'a', reference: { prefix: 'In-v' }, fields: { a: { type: 'string', unique: true, format: 'reference' } } })[0]).toMatch(/prefix/);
  });

  it('takes the tenant code when tenant-scoped, else needs the fixed prefix', () => {
    expect(referenceIssue(matter, config)).toEqual({
      column: 'reference',
      tenant: { key: 'organisation_id', table: 'organisations', keyColumn: 'id', codeColumn: 'code' },
      prefix: null,
    });
    expect(referenceIssue(matter, { tenant: { key: 'organisation_id', codeColumn: 'short_code' } })?.tenant?.codeColumn).toBe('short_code');
    expect(referenceIssue(invoice, config)).toEqual({ column: 'number', tenant: null, prefix: 'inv' });
    expect(() => referenceIssue(matter, {})).toThrow(/needs a fixed prefix/);
    expect(() => referenceIssue({ ...matter, reference: { prefix: 'm' } }, config)).toThrow(/drop reference\.prefix/);
  });
});

describe('laravel (PHP)', () => {
  it('route-binds by the key and issues the reference under a lock on the tenant row', async () => {
    const base = await renderModelBase(matter, config);
    expect(base).toContain("public function getRouteKeyName(): string\n    {\n        return 'reference';");
    expect(base).toContain("->where('id', $tenant)\n            ->lockForUpdate()\n            ->value('code');");
    expect(base).toContain("->transaction(fn (): bool => parent::save($options), 5)");
    expect(base).not.toMatch(/'reference',\n/); // not mass-assignable
    const table = await renderModelBase(invoice, config);
    expect(table).toContain('LOCK TABLE {$table} IN SHARE ROW EXCLUSIVE MODE');
    expect(table).toContain("sprintf('inv-%s-%04d'");
  });

  it('drops an issued reference from the request and the factory, and excludes a chosen key on update', async () => {
    expect(await renderFormRequest(matter, config)).not.toContain("'reference'");
    expect(await renderFactory(matter)).not.toContain("'reference'");
    expect(await renderFormRequest(account)).toContain("'handle' => $isUpdate ? ['exclude'] : [");
  });

  it('writes a date field as a bare day through the Resource', async () => {
    expect(await renderTransformer(matter)).toContain("'opened_on' => $this->opened_on?->toDateString(),");
  });

  it('leaves a resource without routeKey addressed by id', async () => {
    const plain = { ...account, routeKey: undefined };
    expect(await renderModelBase(plain)).not.toContain('getRouteKeyName');
    expect(await renderFormRequest(plain)).not.toContain('exclude');
  });
});

describe('TS layer', () => {
  it('exports routeKey, keeps the key out of Update and read-only in Shape', async () => {
    const ts = await renderTsModule(account);
    expect(ts).toContain("export const routeKey = 'handle' as const;");
    expect(ts).toContain('export const updateSchema = createSchema.omit({ handle: true }).partial();');
    expect(ts).toContain('  readonly handle: string;');
    expect(ts).not.toContain('displayReference');
  });

  it('leaves an issued reference out of Create and offers displayReference', async () => {
    const ts = await renderTsModule(matter, config);
    expect(ts).not.toMatch(/^ {2}reference: z\./m);
    expect(ts).toContain('export const updateSchema = createSchema.partial();');
    expect(ts).toContain('export function displayReference(reference: string): string {\n  return reference.toUpperCase();');
  });

  it('builds member URLs from the key in the URPC client', async () => {
    const urpc = await renderUrpcResource(matter);
    expect(urpc).toContain("get(key: Shape['reference']): Promise<Shape>;");
    expect(urpc).toContain('get: (key) => client.get(encodeURIComponent(key)),');
    expect(await renderUrpcResource({ ...matter, routeKey: undefined })).not.toContain('encodeURIComponent');
  });

  it('keeps the key out of autoform forms or edits', () => {
    expect(renderAutoformConfig(matter, config)).not.toContain("'reference'");
    expect(renderAutoformConfig(account)).toContain("editableFields: ['name'],");
  });
});

describe('laravel-go', () => {
  const go = (doc: UdoDocument) => buildGoResource(doc, config, 'app', new Map());

  it('looks rows up by the key and names it on the model', () => {
    const handlers = renderGoHandlers(go(matter));
    expect(handlers).toContain('\tkey := r.PathValue("matter")');
    expect(handlers).toContain('WhereEq("reference", key)');
    expect(handlers).not.toContain('udogen.RouteKey');
    expect(renderGoModel(go(matter))).toContain('func (Matter) RouteKeyName() string {\n\treturn "reference"\n}');
  });

  it('issues the reference in a retried transaction under the tenant-row or table lock', () => {
    const handlers = renderGoHandlers(go(matter));
    expect(handlers).toContain('err = db.TransactionWithAttempts(r, 5, func(ctx context.Context) error {');
    expect(handlers).toContain('" = ?"+lock, tenant)');
    expect(renderGoHandlers(go(invoice))).toContain('"lock table "+d.Quote("invoices")+" in share row exclusive mode"');
  });

  it('excludes the key from the update form and ignores the row by its key in unique', () => {
    const forms = renderForms(go(account));
    const update = forms.slice(forms.indexOf('type UpdateAccount struct'));
    expect(update.slice(0, update.indexOf('}'))).not.toContain('Handle');
    expect(forms).toContain('q.Where("handle", "<>", key)');
    expect(renderForms(go(matter))).not.toContain('Reference');
  });
});

describe('laravel-rust', () => {
  it('declares the route key on the model and looks rows up by it', () => {
    expect(renderRustModel(matter, config)).toContain('#[model(table = "matters", route_key = "reference")]');
    const handlers = renderRustHandlers(matter, config);
    expect(handlers).toContain('query = query.filter(Matter::reference.eq(key));');
    expect(handlers).toContain('let record = Matter::find_or_fail(record.id).await?;');
  });

  it('issues the reference in a retried transaction under the tenant-row or table lock', () => {
    const handlers = renderRustHandlers(matter, config);
    expect(handlers).toContain('laravel::db::transaction_with_attempts(5, async move |tx| {');
    expect(handlers).toContain('FROM \\"organisations\\" WHERE \\"id\\" = $1 FOR UPDATE');
    expect(renderRustHandlers(invoice, config)).toContain('LOCK TABLE \\"invoices\\" IN SHARE ROW EXCLUSIVE MODE');
    expect(renderInput(matter, config).contents).not.toContain('reference');
  });

  it('excludes a chosen key from the update input', () => {
    const input = renderInput(account).contents;
    const update = input.slice(input.indexOf('pub struct UpdateAccount'));
    expect(update.slice(0, update.indexOf('}'))).not.toContain('handle');
  });
});
