import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseUdoFile, validateDocument } from '../../src/parse.js';
import { renderModelBase } from '../../src/generate/model-base.js';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { renderTransformer } from '../../src/generate/resource-transformer.js';
import { renderFactory } from '../../src/generate/factory.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { renderUrpcResource } from '../../src/generate/urpc.js';
import { autoformRouteKeyWarning, renderAutoformConfig } from '../../src/generate/autoform.js';
import { buildGoResource } from '../../src/generate/go/resource.js';
import { renderForms, renderHandlers as renderGoHandlers, renderModel as renderGoModel } from '../../src/generate/go/render.js';
import { renderHandlers as renderRustHandlers, renderInput, renderModel as renderRustModel } from '../../src/generate/rust/render.js';
import { referenceIssue } from '../../src/utils/doc.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * routeKey and issued references (docs/WIRE.md 2.3 and 8.6, SPEC section 3.7) on every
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
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'string', nullable: true, required: true } } })).toEqual([
      "/routeKey: 'a' must be unique: true",
      "/routeKey: 'a' must not be nullable",
    ]);
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'integer', unique: true, required: true } } })).toEqual([
      "/routeKey: 'a' must be a string type, not integer",
    ]);
  });

  it('rejects a key the resource does not send, whether hidden or inResource: false', () => {
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'string', unique: true, required: true, inResource: false } } })).toEqual([
      "/routeKey: 'a' must be sent by the resource (not inResource: false): clients address rows by it",
    ]);
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'string', unique: true, required: true, hidden: true } } })).toEqual([
      "/routeKey: 'a' must not be hidden: clients address rows by it",
    ]);
  });

  it('needs a client-chosen key to be required, and an issued key to have room for the reference', () => {
    expect(problems({ ...base, routeKey: 'a', fields: { a: { type: 'string', unique: true } } })).toEqual([
      "/routeKey: 'a' is chosen by the client, so it must be required: true",
    ]);
    const issued = (max: number, reference?: { prefix: string }) =>
      problems({ ...base, routeKey: 'a', reference, fields: { a: { type: 'string', unique: true, format: 'reference', max } } });
    expect(issued(39)).toEqual([
      '/fields/a/max: an issued reference can reach 40 characters (a code or prefix of up to 28, -YYYY- and 6 digits), so max must be at least 40 or left out',
    ]);
    expect(issued(40)).toEqual([]);
    expect(issued(40, { prefix: 'a'.repeat(30) })[0]).toMatch(/can reach 42 characters/);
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
    expect(base).toContain("->where('id', $tenant)\n            ->lock($connection->getDriverName() === 'pgsql' ? 'for no key update' : true)\n            ->value('code');");
    expect(base).toContain('return parent::save($options);\n            }, 5);');
    // The max is a locking read on MySQL and MariaDB, so a transaction that has
    // already read still sees the latest references.
    expect(base).toContain("if (in_array($driver, ['mysql', 'mariadb'], true)) {\n            $rows->lockForUpdate();");
    // On PostgreSQL the outermost transaction reads after the lock, at READ COMMITTED.
    expect(base).toContain("$connection->statement('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');");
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

  it('retries an insert from the model as it was, so the retry inserts again', async () => {
    const base = await renderModelBase(matter, config);
    expect(base).toContain('$this->exists = false;\n            $this->wasRecentlyCreated = false;');
    expect(base).toContain('$this->setRawAttributes($original, true);\n            $this->setRawAttributes($attributes);');
  });

  it('stamps the UTC year on every backend', async () => {
    expect(await renderModelBase(matter, config)).toContain("now('UTC')->format('Y')");
    expect(await renderModelBase(invoice, config)).toContain("now('UTC')->format('Y')");
    expect(await renderModelBase(matter, config)).not.toMatch(/now\(\)->format/);
    const goResource = buildGoResource(matter, config, 'app', new Map());
    expect(renderGoHandlers(goResource)).toContain('date.Now(ctx).UTC().Year()');
    // laravel::now() is always UTC: the Rust framework has no app timezone.
    expect(renderRustHandlers(matter, config)).toContain('laravel::now().year()');
  });

  it('writes a date field as a bare day through the Resource and the UdoDay cast', async () => {
    const transformer = await renderTransformer(matter);
    expect(transformer).toContain("'opened_on' => self::day($this->opened_on),");
    expect(transformer).toContain("return $value instanceof \\DateTimeInterface ? $value->format('Y-m-d') : $value;");
    const dated: UdoDocument = {
      ...account,
      fields: {
        ...account.fields,
        plain: { type: 'date' },
        immutable: { type: 'date', cast: 'immutable_date' },
        formatted: { type: 'date', cast: 'date:Y-m-d' },
        secret: { type: 'date', cast: 'encrypted' },
        at: { type: 'dateTime' },
      },
    };
    const base = await renderModelBase(dated);
    expect(base).toContain("'plain' => 'App\\Casts\\UdoDay',");
    expect(base).toContain("'immutable' => 'App\\Casts\\UdoDay:immutable',");
    expect(base).toContain("'formatted' => 'App\\Casts\\UdoDay',");
    expect(base).toContain("'secret' => 'encrypted',");
    expect(base).toContain("'at' => 'datetime',");
    expect(await renderTransformer(dated)).toContain("'secret' => self::day($this->secret),");
    expect(await renderTransformer(account)).not.toContain('function day(');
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
    const create = ts.slice(ts.indexOf('export const createSchema'), ts.indexOf('export const updateSchema'));
    expect(create).not.toMatch(/^ {2}reference: z\./m);
    expect(ts).toContain('export const updateSchema = createSchema.partial();');
    expect(ts).toContain('export function displayReference(reference: string): string {\n  return reference.toUpperCase();');
  });

  it('builds member URLs from the key in the URPC client', async () => {
    const urpc = await renderUrpcResource(matter);
    expect(urpc).toContain("get(key: Shape['reference']): Promise<Shape>;");
    expect(urpc).toContain('get: (key) => client.get(encodeURIComponent(key)),');
    expect(await renderUrpcResource({ ...matter, routeKey: undefined })).not.toContain('encodeURIComponent');
  });

  it('takes the key in a read-only or custom-writes URPC client too', async () => {
    for (const writes of ['none', 'custom'] as const) {
      const urpc = await renderUrpcResource({ ...matter, writes });
      expect(urpc).toContain("get(key: Shape['reference']): Promise<Shape>;");
      expect(urpc).toContain('get: (key) => client.get(encodeURIComponent(key)),');
      expect(urpc).not.toContain('update(key');
    }
  });

  it('lists the key in the autoform table but never edits it, and warns that CRUD needs key support', () => {
    const matterConfig = renderAutoformConfig(matter, config);
    expect(matterConfig).toContain("visibleFields: ['reference', 'title', 'opened_on'],");
    expect(matterConfig).toContain("editableFields: ['title', 'opened_on'],");
    expect(renderAutoformConfig(account)).toContain("visibleFields: ['handle', 'name'],");
    expect(renderAutoformConfig(account)).toContain("editableFields: ['name'],");
    expect(autoformRouteKeyWarning(matter)).toMatch(/update and delete build their URLs from item\.id/);
    expect(autoformRouteKeyWarning({ ...account, routeKey: undefined })).toBeUndefined();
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
    expect(handlers).toContain('" = ?"+lockRows, tenant)');
    expect(handlers).toContain('\t\tlock = " for no key update"');
    expect(handlers).toContain('outermost := !db.From(r).InTransaction()');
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

describe('a date inside a related object', () => {
  it('is a bare day on Go and Rust, as the PHP UdoDay cast writes it (WIRE 5.3, 6.2)', () => {
    const templates = join(import.meta.dirname, '..', '..', 'templates');
    const goRuntime = readFileSync(join(templates, 'go', 'runtime.go.eta'), 'utf8');
    expect(goRuntime).toContain('case dateType:\n\t\treturn Day(fv.Interface().(date.Date)), true');
    expect(goRuntime).not.toContain('DayInstant');
    const rustRuntime = readFileSync(join(templates, 'rust', 'runtime.rs'), 'utf8');
    expect(rustRuntime).toContain('super::optional(value, super::day).serialize(serializer)');
    expect(rustRuntime).not.toContain('day_instant');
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
    expect(handlers).toContain('FROM \\"organisations\\" WHERE \\"id\\" = $1 FOR NO KEY UPDATE');
    expect(handlers).toContain('WHERE `organisation_id` = ? FOR UPDATE');
    expect(handlers).toContain('if tx.driver() == Driver::Postgres && tx.level() == 1 {');
    expect(renderRustHandlers(invoice, config)).toContain('LOCK TABLE \\"invoices\\" IN SHARE ROW EXCLUSIVE MODE');
    expect(renderInput(matter, config).contents).not.toContain('reference');
  });

  it('excludes a chosen key from the update input', () => {
    const input = renderInput(account).contents;
    const update = input.slice(input.indexOf('pub struct UpdateAccount'));
    expect(update.slice(0, update.indexOf('}'))).not.toContain('handle');
  });
});
