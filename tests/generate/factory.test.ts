import { describe, expect, it } from 'vitest';
import { buildFactoryContext, renderFactory } from '../../src/generate/factory.js';
import { renderFactory as renderGoFactory } from '../../src/generate/go/render.js';
import { buildGoResource } from '../../src/generate/go/resource.js';
import { renderFactory as renderRustFactory } from '../../src/generate/rust/factory.js';

describe('buildFactoryContext', () => {
  it('uses explicit defaults and leaves nullable instants empty', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1, resource: 'Task', fields: {
        status: { type: 'string', default: "it's ready" },
        count: { type: 'integer', default: 0 },
        active: { type: 'boolean', default: false },
        finished_at: { type: 'timestamp', nullable: true },
        scheduled_at: { type: 'dateTime', nullable: true, default: '2026-09-29 12:00:00' },
      },
    });
    expect(ctx.rows.map((row) => row.expression)).toEqual([
      "'it\\'s ready'", '0', 'false', 'null', "'2026-09-29 12:00:00'",
    ]);
  });

  it('uses fake()->safeEmail() for email format', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'User',
      fields: { email: { type: 'string', format: 'email' } },
    });
    expect(ctx.rows[0]?.expression).toBe('fake()->safeEmail()');
  });

  it('uses fake()->slug() for slug format', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'Post',
      fields: { slug: { type: 'string', format: 'slug' } },
    });
    expect(ctx.rows[0]?.expression).toBe('fake()->slug()');
  });

  it('emits regexify for fixed-length strings', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'V',
      fields: { code: { type: 'string', length: 4 } },
    });
    expect(ctx.rows[0]?.expression).toContain('regexify');
    expect(ctx.rows[0]?.expression).toContain('{4}');
  });

  it('emits related factory call for foreignId', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'Product',
      fields: { category_id: { type: 'foreignId', references: 'categories.id' } },
    });
    expect(ctx.rows[0]?.expression).toBe('\\App\\Models\\Category::factory()');
  });

  it('emits randomElement for enum values', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'P',
      fields: { status: { type: 'string', values: ['draft', 'published'] } },
    });
    expect(ctx.rows[0]?.expression).toBe("fake()->randomElement(['draft', 'published'])");
  });

  it('emits decimal as a stringified randomFloat', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1,
      resource: 'P',
      fields: { price: { type: 'decimal', precision: 8, scale: 2 } },
    });
    expect(ctx.rows[0]?.expression).toContain('(string) fake()->randomFloat(2');
  });
});

describe('renderFactory', () => {
  it('produces a Factory class extending Factory<Resource>', async () => {
    const output = await renderFactory({
      udoVersion: 1,
      resource: 'Product',
      fields: { title: { type: 'string' } },
    });
    expect(output).toContain('namespace Database\\Factories;');
    expect(output).toContain('class ProductFactory extends \\Illuminate\\Database\\Eloquent\\Factories\\Factory');
    expect(output).toContain('@extends \\Illuminate\\Database\\Eloquent\\Factories\\Factory<Product>');
    expect(output).toContain('protected $model = Product::class;');
  });
});

describe('slug length', () => {
  it('trims a fake slug to the declared max without a trailing hyphen', () => {
    const ctx = buildFactoryContext({
      udoVersion: 1, resource: 'Tag', fields: { slug: { type: 'string', format: 'slug', max: 60 } },
    });
    expect(ctx.rows[0]?.expression).toBe("rtrim(substr(fake()->slug(), 0, 60), '-')");
  });
});

describe('nullable temporal columns and exclusive groups (spec 07)', () => {
  const booking = {
    udoVersion: 1 as const,
    resource: 'Booking',
    fields: {
      title: { type: 'string' as const, required: true },
      starts_at: { type: 'dateTime' as const, nullable: true },
      starts_on: { type: 'date' as const, nullable: true },
      reminder_at: { type: 'time' as const, nullable: true },
      due_on: { type: 'date' as const },
      opens_at: { type: 'time' as const },
      folder_id: { type: 'string' as const, nullable: true },
      channel_id: { type: 'string' as const, nullable: true },
    },
  };
  const rows = (doc: Parameters<typeof buildFactoryContext>[0]) =>
    Object.fromEntries(buildFactoryContext(doc).rows.map((r) => [r.name, r.expression]));

  it('leaves every nullable date, dateTime, timestamp and time empty, and fills the rest', () => {
    const out = rows(booking);
    expect([out.starts_at, out.starts_on, out.reminder_at]).toEqual(['null', 'null', 'null']);
    expect(out.due_on).toBe("fake()->date()");
    expect(out.opens_at).toBe("fake()->time()");
    expect(rows({ ...booking, fields: { starts_on: { type: 'date', nullable: true, default: '2026-01-01' } } }).starts_on).toBe(
      "'2026-01-01'",
    );
  });

  it('fills the first column of each exclusive group and leaves the others empty', () => {
    const out = rows({
      ...booking,
      exclusive: [{ columns: ['starts_on', 'starts_at'], required: true }, { columns: ['folder_id', 'channel_id'] }],
    });
    expect(out.starts_on).toBe('fake()->date()');
    expect(out.starts_at).toBe('null');
    expect(out.folder_id).not.toBe('null');
    expect(out.channel_id).toBe('null');
  });
});

describe('exclusive groups in the Go and Rust factories (spec 07)', () => {
  const doc = {
    udoVersion: 1 as const,
    resource: 'Booking',
    timestamps: false,
    fields: {
      title: { type: 'string' as const, required: true },
      starts_at: { type: 'dateTime' as const, nullable: true },
      starts_on: { type: 'date' as const, nullable: true },
      reminder_at: { type: 'time' as const, nullable: true },
    },
    exclusive: [{ columns: ['starts_on', 'starts_at'], required: true }],
  };

  it('Go fills the first column through a pointer and leaves the others nil', () => {
    const out = renderGoFactory(buildGoResource(doc, undefined, 'app', new Map()), new Set());
    expect(out).toContain('\tm.StartsOn = udogen.Ptr(fake.PastDate(30 * 24 * time.Hour))');
    expect(out).not.toContain('m.StartsAt');
    expect(out).not.toContain('m.ReminderAt');
  });

  // A `default: null` on the filled column is a way of writing nullable, not
  // a value: every backend fills it (review I3).
  const nullDefault = {
    ...doc,
    fields: { ...doc.fields, starts_on: { type: 'date' as const, nullable: true, default: null } },
  };

  it('every backend fills a first column declared with default: null', () => {
    const php = Object.fromEntries(buildFactoryContext(nullDefault).rows.map((r) => [r.name, r.expression]));
    expect([php.starts_on, php.starts_at]).toEqual(['fake()->date()', 'null']);
    expect(renderGoFactory(buildGoResource(nullDefault, undefined, 'app', new Map()), new Set())).toContain(
      '\tm.StartsOn = udogen.Ptr(fake.PastDate(30 * 24 * time.Hour))',
    );
    expect(renderRustFactory(nullDefault)).toMatch(/starts_on: Some\(/);
  });

  it('fills a nullable foreign key of a group with Some on Rust when the parent has no factory', () => {
    const owned = {
      ...doc,
      fields: {
        title: { type: 'string' as const, required: true },
        folder_id: { type: 'foreignId' as const, nullable: true, references: 'folders.id' },
        channel_id: { type: 'foreignId' as const, nullable: true, references: 'channels.id' },
      },
      exclusive: [{ columns: ['folder_id', 'channel_id'] }],
    };
    const out = renderRustFactory(owned, undefined, () => false);
    expect(out).toContain('folder_id: Some(1)');
    expect(out).not.toContain('channel_id');
    expect(renderRustFactory(owned)).toMatch(/folder: Folder::factory\(\)/);
  });

  it('Rust fills the first column with Some and leaves the others out', () => {
    const out = renderRustFactory(doc);
    expect(out).toMatch(/starts_on: Some\(/);
    expect(out).not.toContain('starts_at');
    expect(out).not.toContain('reminder_at');
  });
});

describe('unique columns in the PHP and Go factories', () => {
  const doc = {
    udoVersion: 1 as const,
    resource: 'Tag',
    timestamps: false,
    fields: {
      code: { type: 'string' as const, unique: true, max: 40 },
      label: { type: 'string' as const },
      kind: { type: 'string' as const, unique: true, values: ['a', 'b'] },
    },
  };

  it('draws a unique string from the unique set, as Rust does, and leaves the rest alone', () => {
    const php = Object.fromEntries(buildFactoryContext(doc).rows.map((r) => [r.name, r.expression]));
    expect(php.code).toBe('fake()->unique()->text(40)');
    expect(php.label).toBe('fake()->text(50)');
    expect(php.kind).toBe("fake()->randomElement(['a', 'b'])");
    const go = renderGoFactory(buildGoResource(doc, undefined, 'app', new Map()), new Set());
    expect(go).toContain('m.Code = udogen.Clip(fake.Unique().Slug(), 40)');
    expect(go).toContain('m.Label = udogen.Clip(fake.Sentence(), 50)');
  });
});
