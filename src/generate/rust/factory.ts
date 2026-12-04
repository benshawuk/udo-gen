import type { ProjectConfig } from '../../config.js';
import type { UdoDocument } from '../../types.js';
import { describe, STRING_TYPES, type RustColumn } from './describe.js';
import { MAX_WIDTH, STRUCT_LIT_WIDTH, useBlock } from './syntax.js';
import { exclusiveRole } from '../../utils/doc.js';

/**
 * The model factory (`#[factory(Model)]`), regenerated like the PHP factory. Its definition sets
 * every column a row cannot be created without (not nullable, no database default); a parent
 * through `belongs_to` gets its own factory, as the framework's docs show. Add states in an
 * `impl {R}Factory` block in the model's own file.
 */

function wrapDoc(text: string): string[] {
  const lines: string[] = [];
  let line = '//!';
  for (const word of text.split(' ')) {
    if (line.length + 1 + word.length > 100 && line !== '//!') {
      lines.push(line);
      line = '//!';
    }
    line = `${line} ${word}`;
  }
  lines.push(line);
  return lines;
}

function integerLiteral(c: RustColumn): string {
  const unsigned = c.base.startsWith('u');
  const lo = Math.max(c.udo.min ?? (unsigned ? 0 : 1), unsigned ? 0 : -Infinity);
  const hi = c.udo.max ?? lo + 100;
  return `fake.number(${Math.trunc(lo)}..=${Math.trunc(hi)}_${c.base})`;
}

/** A Rust `f64` literal: `0.0`, `0.5`, `-2.25`, `1e21`. */
export function floatLiteral(n: number): string {
  const text = String(n);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

function fakeValue(c: RustColumn): string {
  const f = c.udo;
  if (c.enumType) return `${c.enumType.name}::${c.enumType.variants[0]!.ident}`;
  if ((f.values ?? []).length > 0) return `${f.values![0]}_${c.base}`;
  if (STRING_TYPES.includes(f.type)) {
    if (f.type !== 'string') return 'fake.paragraph()';
    if (typeof f.length === 'number') return `"a".repeat(${f.length})`;
    if (f.format === 'email') return f.unique ? 'fake.unique().email()' : 'fake.email()';
    if (f.format === 'url') return f.unique ? 'fake.unique().url()' : 'fake.url()';
    if (f.format === 'uuid') return 'fake.uuid().to_string()';
    if (f.format === 'slug' || f.unique) return f.unique ? 'fake.unique().slug()' : 'fake.slug()';
    return 'fake.words(3)';
  }
  switch (f.type) {
    case 'decimal': {
      const lo = Math.trunc(f.min ?? 0);
      return `fake.decimal(${lo}..${Math.trunc(f.max ?? lo + 1000)}, ${f.scale ?? 2})`;
    }
    case 'float':
    case 'double':
      return `fake.float(${floatLiteral(f.min ?? 0)}..${floatLiteral(f.max ?? (f.min ?? 0) + 1000)})`;
    case 'boolean':
      return 'fake.boolean(50)';
    case 'date':
      return 'fake.past_date(1.year())';
    case 'dateTime':
    case 'timestamp':
      return 'fake.past(1.year())';
    case 'time':
      return 'Time::constant(9, 0, 0, 0)';
    case 'json':
      return 'json!({})';
    case 'uuid':
      return 'fake.uuid()';
    case 'binary':
      return 'Vec::<u8>::new()';
    default:
      return integerLiteral(c);
  }
}

/**
 * `parentHasFactory` says whether a parent model has a factory to call (udo-gen reads the
 * parent's UDO snapshot; a parent it never generated, such as the skeleton's `User`, is assumed to
 * have one). A parent with `factory: false` gets a plain key instead.
 */
/** `fn definition(param) -> ret {`, broken as rustfmt breaks a signature too long for the line. */
function signature(param: string, ret: string): string[] {
  const line = `    fn definition(${param}) -> ${ret} {`;
  return line.length <= MAX_WIDTH ? [line] : ['    fn definition(', `        ${param},`, `    ) -> ${ret} {`];
}

export function renderFactory(
  doc: UdoDocument,
  config?: ProjectConfig,
  parentHasFactory: (model: string) => boolean = () => true,
): string {
  const r = describe(doc, config);
  const plainKeys: string[] = [];
  const imports = new Set(['laravel::model::Faker', 'laravel::model::IntoCreate', 'laravel::model::create', 'laravel::model::factory', `crate::models::${r.resource}`]);
  const fields: string[] = [];
  for (const c of r.columns) {
    const defaulted = c.udo.default !== undefined && c.udo.default !== null;
    // The first column of an exclusive group holds the row's one value, so it
    // is filled even though it is nullable; the others stay empty (None).
    const fill = exclusiveRole(doc, c.name) === 'fill' && !defaulted;
    if (!fill && (c.nullable || defaulted)) continue;
    const rel = r.relations.find((x) => x.kind === 'belongsTo' && x.foreignKey === c.ident);
    if (rel && rel.model !== r.resource && parentHasFactory(rel.model)) {
      imports.add(`crate::models::${rel.model}`);
      const line = `            ${rel.field}: ${rel.model}::factory(),`;
      // rustfmt's own answer to a struct field too long for the line: it opens the call.
      fields.push(line.length <= MAX_WIDTH ? line : `            ${rel.field}: ${rel.model}::factory(\n            ),`);
      continue;
    }
    if (rel && rel.model !== r.resource) {
      plainKeys.push(`\`${c.ident}\` (${rel.model})`);
      fields.push(`            ${c.ident}: ${c.nullable ? 'Some(1)' : '1'},`);
      continue;
    }
    const value = fakeValue(c);
    if (value.includes('.year()')) imports.add('laravel::time::ToSpan');
    if (value.startsWith('Time::')) imports.add('laravel::time::civil::Time');
    if (value.startsWith('json!')) imports.add('serde_json::json');
    if (c.enumType) imports.add(`crate::models::${c.enumType.name}`);
    fields.push(`            ${c.ident}: ${c.nullable ? `Some(${value})` : value},`);
  }
  const usesFake = fields.some((f) => f.includes('fake.'));
  const inline = fields.map((f) => f.trim().replace(/,$/, '')).join(', ');
  const oneLine = `        create!(${r.resource} { ${inline} })`;
  const body =
    fields.length === 0
      ? [`        create!(${r.resource} {})`]
      : inline.length <= STRUCT_LIT_WIDTH && oneLine.length <= 120
        ? [oneLine]
        : [`        create!(${r.resource} {`, ...fields, '        })'];
  return [
    `//! DO NOT EDIT. Generated by udo-gen from the ${r.resource} UDO and rewritten on every \`udo gen\`.`,
    '//!',
    `//! Add factory states in an \`impl ${r.resource}Factory\` block in \`src/models/${r.snake}.rs\`.`,
    ...(plainKeys.length > 0
      ? [
          '//!',
          ...wrapDoc(
            `Parents without a factory get key 1: ${plainKeys.join(', ')}. Create that row first, or set the key in a state.`,
          ),
        ]
      : []),
    '',
    ...useBlock(imports),
    '',
    `#[factory(${r.resource})]`,
    `pub struct ${r.resource}Factory;`,
    '',
    `impl ${r.resource}Factory {`,
    ...signature(`${usesFake ? 'fake' : '_fake'}: &mut Faker`, `impl IntoCreate<${r.resource}>`),
    ...body,
    '    }',
    '}',
    '',
  ].join('\n');
}
