import { describe, expect, it } from 'vitest';
import type { UdoDocument } from '../../src/types.js';
import {
  buildAlterContext,
  diffUdo,
  renderAlterMigration,
} from '../../src/generate/migration-alter.js';

const snapshot: UdoDocument = {
  udoVersion: 1,
  resource: 'Product',
  fields: {
    title: { type: 'string', required: true, max: 255 },
    price: { type: 'decimal', precision: 8, scale: 2 },
    legacy_field: { type: 'string' },
  },
};

describe('diffUdo', () => {
  it('detects added fields', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: { ...snapshot.fields, discount: { type: 'unsignedTinyInteger', nullable: true } },
    };
    const diff = diffUdo(snapshot, current);
    expect(diff.added.map((a) => a.name)).toEqual(['discount']);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);
  });

  it('detects removed fields', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: { title: snapshot.fields.title!, price: snapshot.fields.price! },
    };
    const diff = diffUdo(snapshot, current);
    expect(diff.removed.map((r) => r.name)).toEqual(['legacy_field']);
    expect(diff.added).toHaveLength(0);
  });

  it('detects changed fields with property list', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        ...snapshot.fields,
        title: { type: 'text', required: true, max: 255 },
      },
    };
    const diff = diffUdo(snapshot, current);
    expect(diff.changed[0]?.name).toBe('title');
    expect(diff.changed[0]?.changes.map((c) => c.property)).toContain('type');
  });

  it('returns empty diff when nothing changed', () => {
    const diff = diffUdo(snapshot, snapshot);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);
  });
});

describe('buildAlterContext', () => {
  it('produces add and drop column lines', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        title: snapshot.fields.title!,
        price: snapshot.fields.price!,
        discount: { type: 'unsignedTinyInteger', nullable: true },
      },
    };
    const diff = diffUdo(snapshot, current);
    const ctx = buildAlterContext(current, diff);
    expect(ctx.addColumns[0]).toContain("$table->unsignedTinyInteger('discount')->nullable();");
    expect(ctx.dropColumns[0]).toBe("$table->dropColumn('legacy_field');");
  });

  it('reverses the diff in down()', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        title: snapshot.fields.title!,
        price: snapshot.fields.price!,
        discount: { type: 'unsignedTinyInteger', nullable: true },
      },
    };
    const diff = diffUdo(snapshot, current);
    const ctx = buildAlterContext(current, diff);
    expect(ctx.reverseAddDrops).toEqual(["$table->dropColumn('discount');"]);
    expect(ctx.reverseDropAdds[0]).toContain("$table->string('legacy_field')");
  });

  it('emits warnings for changed fields rather than altering automatically', () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        title: { type: 'text', required: true, max: 255 },
        price: snapshot.fields.price!,
        legacy_field: snapshot.fields.legacy_field!,
      },
    };
    const diff = diffUdo(snapshot, current);
    const ctx = buildAlterContext(current, diff);
    expect(ctx.warnings.length).toBe(1);
    expect(ctx.warnings[0]).toContain('title');
    expect(ctx.addColumns).toHaveLength(0);
  });
});

describe('renderAlterMigration', () => {
  it('produces a Schema::table ALTER block', async () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        title: snapshot.fields.title!,
        price: snapshot.fields.price!,
        discount: { type: 'unsignedTinyInteger', nullable: true },
      },
    };
    const diff = diffUdo(snapshot, current);
    const output = await renderAlterMigration(current, diff);
    expect(output).toContain('Schema::table');
    expect(output).toContain("$table->unsignedTinyInteger('discount')->nullable();");
    expect(output).toContain("$table->dropColumn('legacy_field');");
  });

  it('includes TODO warnings for changed fields', async () => {
    const current: UdoDocument = {
      ...snapshot,
      fields: {
        title: { type: 'text', required: true, max: 255 },
        price: snapshot.fields.price!,
        legacy_field: snapshot.fields.legacy_field!,
      },
    };
    const diff = diffUdo(snapshot, current);
    const output = await renderAlterMigration(current, diff);
    expect(output).toContain('// TODO');
    expect(output).toContain('title');
  });
});

describe('field renames (renamedFrom)', () => {
  const renamedDoc = (fields: UdoDocument['fields']): UdoDocument => ({ ...snapshot, fields });

  it('turns an explicit renamedFrom into a rename, not a drop plus add', () => {
    const current = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      summary: { type: 'string', renamedFrom: 'legacy_field' },
    });
    const diff = diffUdo(snapshot, current);
    expect(diff.renamed).toEqual([
      { from: 'legacy_field', to: 'summary', field: current.fields.summary },
    ]);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);
  });

  it('never infers a rename without the marker', () => {
    const current = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      summary: { type: 'string' },
    });
    const diff = diffUdo(snapshot, current);
    expect(diff.renamed).toHaveLength(0);
    expect(diff.added.map((a) => a.name)).toEqual(['summary']);
    expect(diff.removed.map((r) => r.name)).toEqual(['legacy_field']);
  });

  it('reports property changes on a renamed field against its old declaration', () => {
    const current = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      summary: { type: 'string', nullable: true, renamedFrom: 'legacy_field' },
    });
    const diff = diffUdo(snapshot, current);
    expect(diff.renamed).toHaveLength(1);
    expect(diff.changed.map((c) => c.name)).toEqual(['summary']);
    expect(diff.changed[0]?.changes.map((c) => c.property)).toEqual(['nullable']);
  });

  it('treats a marker as inert once the snapshot has the new name', () => {
    const migrated = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      summary: { type: 'string', renamedFrom: 'legacy_field' },
    });
    const diff = diffUdo(migrated, migrated);
    expect(diff.renamed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);
  });

  it('rejects a marker naming a field the snapshot does not have', () => {
    const current = renamedDoc({
      ...snapshot.fields,
      summary: { type: 'string', renamedFrom: 'no_such_field' },
    });
    expect(() => diffUdo(snapshot, current)).toThrow(/snapshot has no field 'no_such_field'/);
  });

  it('rejects a marker whose old field is still declared', () => {
    const current = renamedDoc({
      ...snapshot.fields,
      summary: { type: 'string', renamedFrom: 'legacy_field' },
    });
    expect(() => diffUdo(snapshot, current)).toThrow(/'legacy_field' is still declared/);
  });

  it('rejects two fields renamed from the same column', () => {
    const current = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      a: { type: 'string', renamedFrom: 'legacy_field' },
      b: { type: 'string', renamedFrom: 'legacy_field' },
    });
    expect(() => diffUdo(snapshot, current)).toThrow(/more than one field/);
  });

  it('emits renameColumn in up() and the reverse rename in down()', async () => {
    const current = renamedDoc({
      title: snapshot.fields.title!,
      price: snapshot.fields.price!,
      summary: { type: 'string', renamedFrom: 'legacy_field' },
      discount: { type: 'unsignedTinyInteger', nullable: true },
    });
    const output = await renderAlterMigration(current, diffUdo(snapshot, current));
    const [up, down] = output.split('public function down(): void');
    expect(up).toContain("$table->renameColumn('legacy_field', 'summary');");
    expect(up).toContain("$table->unsignedTinyInteger('discount')->nullable();");
    expect(up).not.toContain('dropColumn');
    expect(down).toContain("$table->renameColumn('summary', 'legacy_field');");
    expect(down).toContain("$table->dropColumn('discount');");
    // The rename runs before the new columns go in, and is undone last.
    expect(up!.indexOf('renameColumn')).toBeLessThan(up!.indexOf("'discount'"));
    expect(down!.indexOf("dropColumn('discount')")).toBeLessThan(down!.indexOf('renameColumn'));
  });

  it('leaves a migration with no renames byte-identical in shape', async () => {
    const current = renamedDoc({ ...snapshot.fields, discount: { type: 'integer' } });
    const output = await renderAlterMigration(current, diffUdo(snapshot, current));
    expect(output).not.toContain('renameColumn');
    expect(output.match(/Schema::table/g)).toHaveLength(2);
  });
});
