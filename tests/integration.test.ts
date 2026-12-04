import { describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUdoFile } from '../src/parse.js';
import { planAndGenerate } from '../src/generate/index.js';

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), 'udo-integ-'));
}

const examplesDir = join(import.meta.dirname, '..', 'examples');

describe('integration: planAndGenerate', () => {
  it('generates 13+ artifacts for the Product example', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const out = tmpRoot();
    const plan = await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    const wrote = plan.filter((p) => p.kind === 'WRITE' || p.kind === 'PATCH');
    expect(wrote.length).toBeGreaterThanOrEqual(13);

    // Spot check key files exist on disk
    expect(existsSync(join(out, 'app/Models/Generated/ProductBase.php'))).toBe(true);
    expect(existsSync(join(out, 'app/Models/Product.php'))).toBe(true);
    expect(existsSync(join(out, 'app/Http/Requests/ProductRequest.php'))).toBe(true);
    expect(existsSync(join(out, 'app/Http/Resources/ProductResource.php'))).toBe(true);
    expect(existsSync(join(out, 'database/factories/ProductFactory.php'))).toBe(true);
    expect(existsSync(join(out, 'app/Http/Controllers/Generated/ProductControllerBase.php'))).toBe(true);
    expect(existsSync(join(out, 'app/Http/Controllers/ProductController.php'))).toBe(true);
    expect(existsSync(join(out, 'resources/js/udo/Product.ts'))).toBe(true);
    expect(existsSync(join(out, 'resources/js/udo/index.ts'))).toBe(true);
    expect(existsSync(join(out, 'resources/js/lib/udo-ui/resource-page.tsx'))).toBe(true);
    expect(existsSync(join(out, 'resources/js/features/products/product-page.tsx'))).toBe(true);
    expect(existsSync(join(out, 'lang/en/products.php'))).toBe(true);
    expect(existsSync(join(out, 'routes/api.php'))).toBe(true);
    expect(existsSync(join(out, 'udo/.snapshots/Product.snapshot.json'))).toBe(true);
  });

  it('honours custom controller/transformer/request opt-outs on VerificationCode', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'VerificationCode.udo.json'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const out = tmpRoot();
    const plan = await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    const skips = plan.filter((p) => p.kind === 'SKIP-OPTED-OUT').map((p) => p.artifact);
    expect(skips).toContain('controller-base');
    expect(skips).toContain('controller-extension');
    expect(skips).toContain('transformer');
    expect(skips).toContain('form-request');
    // The form-request file must NOT have been written when opted out.
    expect(existsSync(join(out, 'app/Http/Requests/VerificationCodeRequest.php'))).toBe(false);
  });

  it('is idempotent - second run preserves scaffolds and skips migration', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    // Mutate the scaffold to prove it survives.
    const userOwned = join(out, 'app/Models/Product.php');
    const marker = '/* user-edit marker */';
    const originalScaffold = readFileSync(userOwned, 'utf8');
    require('node:fs').writeFileSync(userOwned, originalScaffold + '\n' + marker, 'utf8');

    const plan2 = await planAndGenerate(parsed.document, {
      out,
      now: () => new Date('2026-02-01T12:00:00Z'),
    });

    const scaffoldAction = plan2.find((p) => p.artifact === 'model-extension');
    expect(scaffoldAction?.kind).toBe('SKIP-EXISTS');
    expect(plan2.find((p) => p.artifact === 'model-base')?.kind).toBe('SKIP-UNCHANGED');
    expect(plan2.find((p) => p.artifact === 'manifest')?.kind).toBe('SKIP-UNCHANGED');
    expect(plan2.find((p) => p.artifact === 'urpc-manifest')?.kind).toBe('SKIP-UNCHANGED');

    const migrationAction = plan2.find((p) => p.artifact === 'migration');
    expect(migrationAction?.kind).toBe('SKIP-MIGRATION-PRESENT');

    // User marker should still be in the file.
    expect(readFileSync(userOwned, 'utf8')).toContain(marker);
  });

  it('dry-run does not write any files', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, { out, dryRun: true, now: () => new Date('2026-01-01T12:00:00Z') });

    expect(existsSync(join(out, 'app/Models/Product.php'))).toBe(false);
    expect(existsSync(join(out, 'database/migrations'))).toBe(false);
    expect(existsSync(join(out, 'udo/.snapshots/Product.snapshot.json'))).toBe(false);
  });

  it('can omit the React page scaffold without changing the default target', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;
    const out = tmpRoot();
    const plan = await planAndGenerate(parsed.document, { out, reactPage: false });
    expect(plan.some((action) => action.artifact === 'react-page')).toBe(false);
    expect(plan.some((action) => action.artifact === 'resource-page-runtime')).toBe(false);
    expect(existsSync(join(out, 'resources/js/udo/Product.ts'))).toBe(true);
  });

  it('target=autoform emits validation files and no react-page/runtime', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, {
      out,
      target: 'autoform',
      now: () => new Date('2026-01-01T12:00:00Z'),
    });

    // autoform validation files written
    expect(existsSync(join(out, 'resources/js/features/products/validation/generated.ts'))).toBe(true);
    expect(existsSync(join(out, 'resources/js/features/products/validation/autoform-config.ts'))).toBe(true);
    // react-target frontend files NOT written
    expect(existsSync(join(out, 'resources/js/features/products/product-page.tsx'))).toBe(false);
    expect(existsSync(join(out, 'resources/js/lib/udo-ui/resource-page.tsx'))).toBe(false);
    // backend artifacts still present (shared across targets)
    expect(existsSync(join(out, 'app/Models/Product.php'))).toBe(true);
  });

  it('--force re-emits generated-tier files without touching scaffolds', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    const migrationsDir = join(out, 'database/migrations');
    const migrationName = readdirSync(migrationsDir)[0]!;
    const migrationPath = join(migrationsDir, migrationName);
    const scaffold = join(out, 'app/Models/Product.php');
    const marker = '/* user-edit marker */';

    // Mangle a generated file (its udo-gen header kept: --force rewrites only
    // udo-gen's own create migration) and a scaffold, and drop the snapshot.
    writeFileSync(migrationPath, readFileSync(migrationPath, 'utf8').replace(/\n    public function up\(\): void\n/, '\n    // hand-mangled\n    public function up(): void\n'), 'utf8');
    expect(readFileSync(migrationPath, 'utf8')).toContain('hand-mangled');
    writeFileSync(scaffold, readFileSync(scaffold, 'utf8') + '\n' + marker, 'utf8');

    const plan = await planAndGenerate(parsed.document, {
      out,
      force: true,
      now: () => new Date('2026-06-01T12:00:00Z'),
    });

    const migration = plan.find((p) => p.artifact === 'migration');
    expect(migration?.kind).toBe('WRITE');
    // Re-emitted in place: same filename, so its position in the run order holds.
    expect(readdirSync(migrationsDir)).toEqual([migrationName]);
    expect(readFileSync(migrationPath, 'utf8')).toContain('Schema::create');

    // Identical snapshot contents are preserved without rewriting the file.
    expect(plan.find((p) => p.artifact === 'snapshot')?.kind).toBe('SKIP-UNCHANGED');

    // Scaffold-once files are untouched by --force. That is what makes it safe.
    expect(plan.find((p) => p.artifact === 'model-extension')?.kind).toBe('SKIP-EXISTS');
    expect(readFileSync(scaffold, 'utf8')).toContain(marker);
  });

  it('--force-scaffold is the only thing that overwrites hand-written files', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    const scaffold = join(out, 'app/Models/Product.php');
    const marker = '/* user-edit marker */';
    writeFileSync(scaffold, readFileSync(scaffold, 'utf8') + '\n' + marker, 'utf8');

    const plan = await planAndGenerate(parsed.document, {
      out,
      forceScaffold: true,
      now: () => new Date('2026-06-01T12:00:00Z'),
    });

    expect(plan.find((p) => p.artifact === 'model-extension')?.kind).toBe('WRITE');
    expect(readFileSync(scaffold, 'utf8')).not.toContain(marker);
  });

  it('reads udo/config.json from the project root', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    mkdirSync(join(out, 'udo'), { recursive: true });
    writeFileSync(
      join(out, 'udo/config.json'),
      JSON.stringify({ routes: { middleware: ['auth:sanctum'] } }),
      'utf8',
    );

    await planAndGenerate(parsed.document, { out, now: () => new Date('2026-01-01T12:00:00Z') });

    const routes = readFileSync(join(out, 'routes/api.php'), 'utf8');
    expect(routes).toContain("Route::middleware(['auth:sanctum'])->group(function () {");
    expect(routes).toContain("    Route::apiResource('products', ProductController::class);");
  });

  it('frontendRoot relocates all frontend files (and leaves backend untouched)', async () => {
    const parsed = parseUdoFile(join(examplesDir, 'Product.udo.json'));
    if (!parsed.ok) return;

    const out = tmpRoot();
    await planAndGenerate(parsed.document, {
      out,
      target: 'autoform',
      frontendRoot: 'frontend',
      now: () => new Date('2026-01-01T12:00:00Z'),
    });

    expect(existsSync(join(out, 'frontend/udo/Product.ts'))).toBe(true);
    expect(existsSync(join(out, 'frontend/features/products/validation/autoform-config.ts'))).toBe(true);
    // nothing written under the default resources/js root
    expect(existsSync(join(out, 'resources/js'))).toBe(false);
    // backend path unaffected by frontendRoot
    expect(existsSync(join(out, 'app/Models/Product.php'))).toBe(true);
  });
});
