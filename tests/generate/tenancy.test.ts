import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderModelBase, buildModelBaseContext } from '../../src/generate/model-base.js';
import { renderFormRequest } from '../../src/generate/form-request.js';
import { renderTsModule } from '../../src/generate/ts-module.js';
import { renderAutoformConfig } from '../../src/generate/autoform.js';
import { tenantColumn, tenantParentValidation } from '../../src/utils/doc.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

function phpAvailable(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
const conditional = phpAvailable() ? it : it.skip;

function assertValidPhp(label: string, contents: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'udo-tenancy-php-'));
  const path = join(dir, `${label}.php`);
  writeFileSync(path, contents, 'utf8');
  try {
    execFileSync('php', ['-l', path], { stdio: 'pipe' });
  } catch (e) {
    const err = e as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(
      `PHP syntax error in ${label}:\n${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? ''}\n--- contents ---\n${contents}`,
    );
  }
}

const TENANT_CONFIG: ProjectConfig = {
  tenant: {
    key: 'organisation_id',
    trait: 'App\\Models\\Concerns\\BelongsToOrganisation',
  },
};

/** A child resource: tenant key + a parent key pointing at another tenant table. */
function invoice(overrides: Partial<UdoDocument> = {}): UdoDocument {
  return {
    udoVersion: 1,
    resource: 'Invoice',
    table: 'invoices',
    fields: {
      organisation_id: { type: 'foreignId', references: 'organisations.id' },
      request_case_id: { type: 'foreignId', required: true, references: 'request_cases.id' },
      total: { type: 'decimal', required: true, precision: 10, scale: 2 },
    },
    ...overrides,
  };
}

/** A resource with no tenant column at all: reference data. */
function bankHoliday(): UdoDocument {
  return {
    udoVersion: 1,
    resource: 'BankHoliday',
    fields: { falls_on: { type: 'date', required: true } },
  };
}

describe('tenantColumn resolution', () => {
  it('applies the project key to resources that declare the column', () => {
    expect(tenantColumn(invoice(), TENANT_CONFIG)).toBe('organisation_id');
  });

  it('leaves resources without the column alone', () => {
    expect(tenantColumn(bankHoliday(), TENANT_CONFIG)).toBeNull();
  });

  it('honours an explicit per-resource opt-out', () => {
    expect(tenantColumn(invoice({ tenant: false }), TENANT_CONFIG)).toBeNull();
  });

  it('honours a per-resource key with no project config at all', () => {
    expect(tenantColumn(invoice({ tenant: 'organisation_id' }))).toBe('organisation_id');
  });

  it('reads the key out of the object form too', () => {
    expect(tenantColumn(invoice({ tenant: { key: 'organisation_id' } }))).toBe('organisation_id');
  });

  it('inherits the project key when the object form only overrides a flag', () => {
    expect(tenantColumn(invoice({ tenant: { parentValidation: false } }), TENANT_CONFIG)).toBe(
      'organisation_id',
    );
  });

  it('refuses a tenant key that is not a declared field', () => {
    expect(() => tenantColumn(invoice({ tenant: 'tenant_id' }))).toThrow(
      /tenant key 'tenant_id' is not a declared field/,
    );
    expect(() => tenantColumn(invoice({ tenant: { key: 'tenant_id' } }))).toThrow(
      /tenant key 'tenant_id' is not a declared field/,
    );
  });

  it('is inert without config, so untenanted projects are unaffected', () => {
    expect(tenantColumn(invoice())).toBeNull();
  });
});

describe('model base under tenancy', () => {
  it('drops the tenant key from $fillable and applies the trait', async () => {
    const ctx = buildModelBaseContext(invoice(), TENANT_CONFIG);
    expect(ctx.fillable).toEqual(['request_case_id', 'total']);
    expect(ctx.tenantTrait).toBe('App\\Models\\Concerns\\BelongsToOrganisation');
    expect(ctx.tenantTraitShort).toBe('BelongsToOrganisation');

    const php = await renderModelBase(invoice(), TENANT_CONFIG);
    expect(php).toContain('use App\\Models\\Concerns\\BelongsToOrganisation;');
    expect(php).toContain('    use BelongsToOrganisation;');
    expect(php).not.toMatch(/'organisation_id',/);
    // The belongsTo relation is still generated: the column is readable.
    expect(php).toContain('public function organisation(): BelongsTo');
  });

  it('applies no trait when the project declares none', async () => {
    const php = await renderModelBase(invoice(), { tenant: { key: 'organisation_id' } });
    expect(php).not.toContain('use BelongsToOrganisation;');
    expect(php).not.toMatch(/'organisation_id',/);
  });

  it('is byte-identical to the untenanted output when no config is given', async () => {
    const withEmptyConfig = await renderModelBase(invoice(), {});
    const withNoConfig = await renderModelBase(invoice());
    expect(withEmptyConfig).toBe(withNoConfig);
    expect(withNoConfig).toContain("'organisation_id',");
  });

  conditional('emits valid PHP', async () => {
    assertValidPhp('InvoiceBase', await renderModelBase(invoice(), TENANT_CONFIG));
  });
});

describe('form request under tenancy', () => {
  it('drops the tenant key and scopes parent existence through the model', async () => {
    const php = await renderFormRequest(invoice(), TENANT_CONFIG);
    expect(php).not.toContain("'organisation_id' =>");
    expect(php).not.toContain('exists:request_cases,id');
    expect(php).toContain('$this->existsInTenant(\\App\\Models\\RequestCase::class)');
    expect(php).toContain('protected function existsInTenant(string $model): \\Closure');
    expect(php).toContain('whereKey($value)->exists()');
  });

  it('keeps the bare exists rule when the resource is not tenant-scoped', async () => {
    const php = await renderFormRequest(invoice());
    expect(php).toContain('exists:request_cases,id');
    expect(php).not.toContain('existsInTenant');
    expect(php).toContain("'organisation_id' =>");
  });

  it('omits the helper when a tenant resource has no parent keys', async () => {
    const doc: UdoDocument = {
      udoVersion: 1,
      resource: 'Note',
      fields: {
        organisation_id: { type: 'foreignId', references: 'organisations.id' },
        body: { type: 'text', required: true },
      },
    };
    const php = await renderFormRequest(doc, TENANT_CONFIG);
    expect(php).not.toContain('existsInTenant');
    expect(php).toContain('array<int, string>');
  });

  conditional('emits valid PHP', async () => {
    assertValidPhp('InvoiceRequest', await renderFormRequest(invoice(), TENANT_CONFIG));
  });
});

describe('tenant.parentValidation', () => {
  const NO_PARENT_VALIDATION: ProjectConfig = {
    tenant: { ...TENANT_CONFIG.tenant, parentValidation: false },
  };

  it('defaults to true, so the scoped check is what a bare tenant config gets', () => {
    expect(tenantParentValidation(invoice(), TENANT_CONFIG)).toBe(true);
    expect(tenantParentValidation(invoice())).toBe(true);
  });

  it('is off when the project turns it off, and back on per resource', () => {
    expect(tenantParentValidation(invoice(), NO_PARENT_VALIDATION)).toBe(false);
    expect(
      tenantParentValidation(invoice({ tenant: { parentValidation: true } }), NO_PARENT_VALIDATION),
    ).toBe(true);
    expect(tenantParentValidation(invoice({ tenant: { parentValidation: false } }), TENANT_CONFIG)).toBe(
      false,
    );
  });

  it('keeps the plain exists rule when the project opts out', async () => {
    const php = await renderFormRequest(invoice(), NO_PARENT_VALIDATION);
    expect(php).toContain("'exists:request_cases,id'");
    expect(php).not.toContain('existsInTenant');
    // No closures in the rule set, so the docblock stays a string array.
    expect(php).toContain('array<int, string>');
    expect(php).not.toContain('\\Closure|string');
  });

  it('still drops the tenant key and applies the trait when it opts out', async () => {
    const request = await renderFormRequest(invoice(), NO_PARENT_VALIDATION);
    expect(request).not.toContain("'organisation_id' =>");

    const model = await renderModelBase(invoice(), NO_PARENT_VALIDATION);
    expect(model).toContain('    use BelongsToOrganisation;');
    expect(model).not.toMatch(/'organisation_id',/);
  });

  it('renders the parent rules exactly as an untenanted project would', async () => {
    const optedOut = await renderFormRequest(invoice(), NO_PARENT_VALIDATION);
    const untenanted = await renderFormRequest(invoice());
    const parentRule = (php: string) =>
      php.split('\n').find((line) => line.includes("'request_case_id' =>"));

    expect(parentRule(optedOut)).toBe(parentRule(untenanted));
    expect(parentRule(optedOut)).toBeDefined();
  });

  it('lets a single resource opt out of a project that validates', async () => {
    const php = await renderFormRequest(invoice({ tenant: { parentValidation: false } }), TENANT_CONFIG);
    expect(php).toContain("'exists:request_cases,id'");
    expect(php).not.toContain('existsInTenant');
    expect(php).not.toContain("'organisation_id' =>");
  });

  it('lets a single resource opt back in to a project that does not', async () => {
    const php = await renderFormRequest(
      invoice({ tenant: { parentValidation: true } }),
      NO_PARENT_VALIDATION,
    );
    expect(php).toContain('$this->existsInTenant(\\App\\Models\\RequestCase::class)');
    expect(php).not.toContain('exists:request_cases,id');
  });

  conditional('emits valid PHP with the check off', async () => {
    assertValidPhp('InvoiceRequestUnscoped', await renderFormRequest(invoice(), NO_PARENT_VALIDATION));
  });
});

describe('frontend under tenancy', () => {
  it('keeps the tenant key readable but never writable', async () => {
    const ts = await renderTsModule(invoice(), TENANT_CONFIG);
    const [beforeShape, shape] = ts.split('export type Shape');
    expect(beforeShape).not.toContain('organisation_id');
    expect(shape).toContain('organisation_id: number');
  });

  it('keeps the tenant key out of autoform forms', () => {
    const config = renderAutoformConfig(invoice(), TENANT_CONFIG);
    expect(config).not.toContain('organisation_id');
  });
});
