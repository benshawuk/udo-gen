import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoDocument, UdoField } from '../types.js';
import { exclusiveRole, issuedReferenceColumn } from '../utils/doc.js';
import { deriveBelongsTo } from '../utils/naming.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

/** Column types a nullable value of which a factory leaves null. */
const TEMPORAL_TYPES = new Set(['date', 'dateTime', 'timestamp', 'time']);

function fakeForField(name: string, field: UdoField): string {
  const expression = fakeExpression(name, field);
  // A unique column draws from Faker's unique set, as the Go and Rust
  // factories do, so two rows never collide on its index. An enum or a boolean
  // has too few values to draw from that way.
  const drawable = field.default === undefined && !Array.isArray(field.values) && field.type !== 'boolean' && field.type !== 'foreignId';
  return field.unique === true && drawable ? expression.replace('fake()->', 'fake()->unique()->') : expression;
}

function fakeExpression(name: string, field: UdoField): string {
  if (field.default !== undefined) {
    if (field.default === null) return 'null';
    if (typeof field.default === 'boolean') return field.default ? 'true' : 'false';
    if (typeof field.default === 'number') return String(field.default);
    return `'${field.default.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }

  // A nullable moment or day is usually "not yet" (completed_at, starts_on):
  // left empty, so a factory row is never cheerfully half-finished.
  if (field.nullable && TEMPORAL_TYPES.has(field.type)) return 'null';

  // Enum: random element from list
  if (Array.isArray(field.values) && field.values.length > 0) {
    const items = field.values
      .map((v) => (typeof v === 'string' ? `'${v}'` : String(v)))
      .join(', ');
    return `fake()->randomElement([${items}])`;
  }

  // foreignId → related factory.
  if (field.type === 'foreignId') {
    // A nullable FK defaults to null. This is essential for self-referencing
    // FKs (e.g. category.parent_id -> categories.id): emitting the model's own
    // factory there recurses infinitely, creating a parent for every row
    // forever. Callers opt in to a real parent via ->state([...]) when needed.
    if (field.nullable) return 'null';
    const inferred = deriveBelongsTo(name, field.references);
    if (inferred) return `\\App\\Models\\${inferred.model}::factory()`;
    return 'fake()->numberBetween(1, 1000)';
  }

  // Format-driven
  switch (field.format) {
    case 'email':
      return 'fake()->safeEmail()';
    case 'url':
      return 'fake()->url()';
    case 'uuid':
      return 'fake()->uuid()';
    case 'slug':
      // fake()->slug() runs to 60+ characters; trim to a declared max so the
      // factory passes the generated FormRequest, without a trailing hyphen.
      return typeof field.max === 'number'
        ? `rtrim(substr(fake()->slug(), 0, ${field.max}), '-')`
        : 'fake()->slug()';
    case 'ipAddress':
      return 'fake()->ipv4()';
    case 'password':
      return "bcrypt('password')";
    case 'phone':
      return 'fake()->phoneNumber()';
    case 'currency':
    case 'percent':
      // Falls through to numeric handling below.
      break;
  }

  // Type-driven defaults
  switch (field.type) {
    case 'string': {
      if (typeof field.length === 'number') {
        return `fake()->regexify('[A-Za-z0-9]{${field.length}}')`;
      }
      const max = field.max ?? 255;
      return `fake()->text(${Math.min(max, 50)})`;
    }
    case 'text':
      return 'fake()->paragraph()';
    case 'longText':
      return 'fake()->paragraphs(3, true)';
    case 'mediumText':
      return 'fake()->paragraphs(2, true)';
    case 'integer':
    case 'bigInteger':
    case 'tinyInteger':
    case 'smallInteger': {
      const min = field.min ?? -1000;
      const max = field.max ?? 1000;
      return `fake()->numberBetween(${min}, ${max})`;
    }
    case 'unsignedInteger':
    case 'unsignedTinyInteger':
    case 'unsignedSmallInteger':
    case 'unsignedBigInteger': {
      const min = field.min ?? 0;
      const max = field.max ?? 1000;
      return `fake()->numberBetween(${min}, ${max})`;
    }
    case 'decimal': {
      const scale = field.scale ?? 2;
      const min = field.min ?? 0;
      const max = field.max ?? 9999;
      return `(string) fake()->randomFloat(${scale}, ${min}, ${max})`;
    }
    case 'float':
    case 'double': {
      const min = field.min ?? 0;
      const max = field.max ?? 9999;
      return `fake()->randomFloat(2, ${min}, ${max})`;
    }
    case 'boolean':
      return 'fake()->boolean()';
    case 'date':
      return "fake()->date()";
    case 'dateTime':
    case 'timestamp':
      return 'fake()->dateTime()';
    case 'time':
      return "fake()->time()";
    case 'json':
      return "['example' => fake()->word()]";
    case 'uuid':
      return 'fake()->uuid()';
    case 'binary':
      return "fake()->text(64)";
    default:
      return 'null';
  }
}

export interface FactoryRow {
  name: string;
  expression: string;
}

export interface FactoryContext {
  resource: string;
  rows: FactoryRow[];
}

export function buildFactoryContext(doc: UdoDocument): FactoryContext {
  // An issued reference is left to the model, which issues it on create.
  const issued = issuedReferenceColumn(doc);
  const rows: FactoryRow[] = Object.entries(doc.fields)
    .filter(([name]) => name !== issued)
    .map(([name, field]) => {
      // Of an exclusive group, the first column holds the row's one value and
      // the others stay empty, so a factory row is always a valid one.
      // A `default: null` is how a nullable column is often written, not a
      // value: the filled column ignores it, as the Go and Rust factories do.
      const role = exclusiveRole(doc, name);
      const expression =
        role === 'empty'
          ? 'null'
          : fakeForField(name, role === 'fill' ? { ...field, nullable: false, default: field.default ?? undefined } : field);
      return { name, expression };
    });
  return { resource: doc.resource, rows };
}

export async function renderFactory(doc: UdoDocument): Promise<string> {
  const ctx = buildFactoryContext(doc);
  const rendered = await eta.renderAsync('factory', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for factory template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
