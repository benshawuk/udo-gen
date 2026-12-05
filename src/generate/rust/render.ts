import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../../config.js';
import { exclusivePeers, indexScopes, scopeSnake } from '../../utils/doc.js';
import { snakeToPascal } from '../../utils/naming.js';
import { describe, NUMERIC_TYPES, STRING_TYPES, type RustColumn, type RustRelation, type RustResource } from './describe.js';
import {
  idsBody,
  itemsBody,
  linksFn,
  payloadInputFields,
  payloadRuleOrder,
  relationInputItems,
  rustEndpointWrites,
  rustPayloadWrites,
  rustPivotWrites,
  attachLines,
  lockLines,
  syncLines,
  syncsInTenant,
  rulePositionCall,
} from './pivot-writes.js';
import { readTenantKey } from '../pivot-writes.js';
import { CALL_WIDTH, MAX_WIDTH, assign, assignCall, attribute, call, chain, fieldIdent, letChain, letClosure, str, useBlock } from './syntax.js';

const here = dirname(fileURLToPath(import.meta.url));
export const rustTemplateDir = resolve(here, '..', '..', '..', 'templates', 'rust');
const eta = new Eta({ views: rustTemplateDir, autoEscape: false, autoTrim: false });

function render(template: string, data: Record<string, unknown>): string {
  const out = eta.render(template, data);
  return out.replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
}

/** Words of `text` in lines of at most `width` characters. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/** A file copied verbatim from templates/rust. */
export function staticFile(name: string): string {
  return readFileSync(resolve(rustTemplateDir, name), 'utf8');
}

/** The tenant and user hooks the handlers call: the configured paths, or the scaffolded ones. */
export function hookPaths(config?: ProjectConfig): { tenant: string; user: string } {
  return {
    tenant: config?.rust?.tenant ?? 'crate::udo::hooks::current_tenant',
    user: config?.rust?.user ?? 'crate::udo::hooks::current_user_id',
  };
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

function columnLines(r: RustResource): string[] {
  const lines: string[] = ['    pub id: u64,'];
  for (const c of r.columns) {
    if (c.ident !== c.name) lines.push(`    #[column(${str(c.name)})]`);
    if (c.udo.default !== undefined && c.udo.default !== null) lines.push('    #[default]');
    // The framework never serialises a hash or a ciphertext: `#[model]` requires the skip. The
    // model serialises through its related form (`relatedForm`), which writes each column itself.
    if (c.hidden || c.cast !== undefined) lines.push('    #[serde(skip)]');
    lines.push(`    pub ${c.ident}: ${c.rust},`);
  }
  if (r.timestamps) lines.push('    pub created_at: Option<Timestamp>,', '    pub updated_at: Option<Timestamp>,');
  if (r.softDeletes) lines.push('    pub deleted_at: Option<Timestamp>,');
  return lines;
}

/** `data.insert("key".into(), value);` at `indent`, laid out as rustfmt lays out the call. */
const insert = (key: string, value: string, indent = '    ') => call(indent, 'data.insert', [`${str(key)}.into()`, value], ';');

/** A column's value as the wire writes it, in the resource and the related form alike. */
function encodeColumn(c: RustColumn): string {
  return c.cast ? encodeCast(c) : encode({ type: c.udo.type, nullable: c.nullable, scale: c.udo.scale }, `record.${c.ident}`);
}

/**
 * The model's related form (WIRE 5.3, Eloquent's `toArray()`): `id`, every column but the hidden
 * ones (`inResource: false` ones included), the timestamps, `deleted_at`, then every append. The
 * model's `Serialize` goes through it, so a loaded relation and `json!(model)` both write it.
 */
function relatedForm(r: RustResource): { imports: Set<string>; item: string } {
  const lines: string[] = [...insert('id', 'json!(record.id)', '        ')];
  for (const c of r.columns) {
    if (!c.hidden) lines.push(...insert(c.name, encodeColumn(c), '        '));
  }
  if (r.timestamps) {
    lines.push(...insert('created_at', 'wire::optional_instant(&record.created_at)', '        '));
    lines.push(...insert('updated_at', 'wire::optional_instant(&record.updated_at)', '        '));
  }
  if (r.softDeletes) lines.push(...insert('deleted_at', 'wire::optional_instant(&record.deleted_at)', '        '));
  for (const a of r.appends) {
    lines.push(...insert(a.name, encode({ type: a.type, nullable: a.nullable }, `record.${a.ident}()`), '        '));
  }
  const imports = new Set(['serde_json::Map', 'serde_json::json', 'crate::udo::runtime::RelatedForm']);
  if (lines.some((l) => l.includes('wire::'))) imports.add('crate::udo::runtime as wire');
  if (lines.some((l) => l.includes('Value::'))) imports.add('serde_json::Value');
  const item = [
    `/// A ${r.resource} as a loaded relation reads it (udo-gen docs/WIRE.md section 5.3, Eloquent's`,
    "/// `toArray()`): `id`, every column but the hidden ones, the timestamps, `deleted_at`, then the",
    '/// appends. The model serialises through it.',
    `impl From<${r.resource}> for RelatedForm {`,
    `    fn from(record: ${r.resource}) -> Self {`,
    '        let mut data = Map::new();',
    ...lines,
    '        RelatedForm(data)',
    '    }',
    '}',
  ].join('\n');
  return { imports, item };
}

export function renderModel(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>(['laravel::model::model']);
  for (const c of r.columns) c.imports.forEach((i) => imports.add(i));
  const related = relatedForm(r);
  related.imports.forEach((i) => imports.add(i));
  if (r.timestamps || r.softDeletes) imports.add('laravel::time::Timestamp');
  const enums = r.columns.filter((c) => c.enumType);
  if (enums.length > 0) {
    imports.add('laravel::prelude::Enum');
    imports.add('serde::Deserialize');
    imports.add('serde::Serialize');
  }
  const wrappers = new Set(r.relations.map((rel) => rel.wrapper.split('<')[0]!));
  for (const w of wrappers) imports.add(`laravel::model::${w}`);
  const targets = [...new Set(r.relations.map((rel) => rel.model))].filter((m) => m !== r.resource);
  for (const m of targets) imports.add(`crate::models::${m}`);
  const enumBlocks = enums.map((c) => {
    const e = c.enumType!;
    return [
      `/// The values of \`${r.resource}::${c.ident}\`.`,
      '#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]',
      ...(`pub enum ${e.name} {`.length <= MAX_WIDTH ? [`pub enum ${e.name} {`] : [`pub enum ${e.name}`, '{']),
      ...e.variants.flatMap((v) => [`    #[serde(rename = ${str(v.value)})]`, `    ${v.ident},`]),
      '}',
    ].join('\n');
  });

  const fields = columnLines(r);
  const relations = r.relations.flatMap((rel) => [`    ${rel.attribute}`, `    pub ${rel.field}: ${rel.wrapper},`]);
  const skipped = r.skippedRelations.map((s) =>
    ['///', ...wrap(`The \`${s.name}\` relation is not generated: ${s.reason}.`, 100).map((l) => `/// ${l}`)].join('\n'),
  );
  const scopes: string[] = [];
  if (r.tenant) {
    const column = r.columns.find((c) => c.name === r.tenant)!;
    scopes.push(
      [
        '    const TENANTED: bool = true;',
        '',
        '    fn in_tenant(query: Builder<Self>, tenant: u64) -> Builder<Self> {',
        ...call('        ', 'query.filter', [`Self::${column.ident}.eq(tenant)`], ''),
        '    }',
      ].join('\n'),
    );
  }
  if (r.softDeletes) {
    scopes.push(
      [
        '    fn without_trashed(query: Builder<Self>) -> Builder<Self> {',
        ...call('        ', 'query.filter', ['Self::deleted_at.is_null()'], ''),
        '    }',
      ].join('\n'),
    );
  }
  if (r.ownedBy) {
    // A relation write elsewhere links only the rows the current user owns (WIRE 5.4).
    const column = r.columns.find((c) => c.name === r.ownedBy)!;
    scopes.push(
      [
        '    const OWNED: bool = true;',
        '',
        '    fn owned_by(query: Builder<Self>, user: Option<u64>) -> Builder<Self> {',
        '        match user {',
        ...call('            ', 'Some(user) => query.filter', [`Self::${column.ident}.eq(user)`], ','),
        // A guest owns none: an empty `in` matches no row.
        '            None => query.filter(Self::id.is_in(Vec::<u64>::new())),',
        '        }',
        '    }',
      ].join('\n'),
    );
  }
  if (scopes.length > 0) imports.add('laravel::db::Builder');
  const joinRows = r.relations.flatMap((rel) => (rel.joinRow ? [joinRowItem(r, rel, imports)] : []));
  return render('model', {
    resource: r.resource,
    snake: r.snake,
    table: r.table,
    uses: useBlock(imports).join('\n'),
    enums: enumBlocks.join('\n\n'),
    body: [...fields, ...(relations.length > 0 ? ['', ...relations] : [])].join('\n'),
    notes: skipped.join('\n'),
    scopes: scopes.join('\n\n'),
    factory: (doc.factory ?? 'auto') !== false,
    routeKey: r.routeKey?.name ?? null,
    related: [...joinRows, related.item].join('\n\n'),
  });
}

/**
 * A pivot's `#[join_row]` struct, which the relation loads its own columns into, and its
 * `PivotColumns`: the columns as the pivot object writes them after the two keys (docs/WIRE.md
 * section 6: a day bare, an instant in UTC, a decimal as text).
 */
function joinRowItem(r: RustResource, rel: RustResource['relations'][number], imports: Set<string>): string {
  const j = rel.joinRow!;
  imports.add('laravel::model::join_row');
  imports.add('serde_json::Map');
  imports.add('serde_json::Value');
  imports.add('crate::udo::runtime::PivotColumns');
  const fields: string[] = [];
  const lines: string[] = [];
  for (const c of j.columns) {
    c.imports.forEach((i) => imports.add(i));
    if (c.hasDefault) fields.push('    #[default]');
    fields.push(`    pub ${c.ident}: ${c.rust},`);
    lines.push(...insert(c.name, encode({ type: c.type, nullable: c.nullable, scale: c.scale }, `self.${c.ident}`), '        '));
  }
  if (j.timestamps) {
    imports.add('laravel::time::Timestamp');
    fields.push('    pub created_at: Option<Timestamp>,', '    pub updated_at: Option<Timestamp>,');
    lines.push(...insert('created_at', 'wire::optional_instant(&self.created_at)', '        '));
    lines.push(...insert('updated_at', 'wire::optional_instant(&self.updated_at)', '        '));
  }
  if (lines.some((l) => l.includes('wire::'))) imports.add('crate::udo::runtime as wire');
  if (lines.some((l) => l.includes('json!('))) imports.add('serde_json::json');
  return [
    `/// A row of \`${j.table}\` as ${r.resource}'s \`${rel.field}\` loads it: the pivot columns the UDO declares.`,
    `#[join_row(table = ${str(j.table)})]`,
    `pub struct ${j.name} {`,
    ...fields,
    '}',
    '',
    `impl PivotColumns for ${j.name} {`,
    '    fn pivot_columns(&self, data: &mut Map<String, Value>) {',
    ...lines,
    '    }',
    '}',
  ].join('\n');
}

export function renderModelExtension(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>();
  r.appends.forEach((a) => a.imports.forEach((i) => imports.add(i)));
  const accessors = r.appends.map((a) => {
    // Every append type has a `Default` (a date is 0000-01-01, an instant the Unix epoch, a uuid
    // the nil uuid), so the stub compiles and answers until the developer computes the value.
    const body = a.nullable ? 'None' : 'Default::default()';
    return [
      `    /// The \`${a.name}\` append, read back in every API response. Compute it here.`,
      `    pub fn ${a.ident}(&self) -> ${a.rust} {`,
      `        ${body}`,
      '    }',
    ].join('\n');
  });
  // A stub per named index scope, which the generated index calls in place of its pass-through.
  const scopes = indexScopes(doc).map((name) => {
    const fn = `${scopeSnake(name)}_scope`;
    return [
      `    /// The \`${name}\` scope the generated index applies (the UDO's \`controller.scopes\`): keep only`,
      '    /// the rows the list shows. Until it filters, the index lists every row.',
      ...signature(`    pub fn ${fn}`, ['_request: &Request', 'query: Builder<Self>'], 'Builder<Self>').map((l, j) => (j === 0 ? l : `    ${l}`)),
      '        query',
      '    }',
    ].join('\n');
  });
  if (scopes.length > 0) ['laravel::db::Builder', 'laravel::http::Request'].forEach((i) => imports.add(i));
  return render('model-extension', {
    resource: r.resource,
    snake: r.snake,
    uses: useBlock(imports).join('\n'),
    accessors: [...accessors, ...scopes].join('\n\n'),
  });
}

// ---------------------------------------------------------------------------
// Inputs (the FormRequest equivalent)
// ---------------------------------------------------------------------------

/** Laravel rule name of a `validation.backend` entry: `max:5` gives `max`. */
const ruleName = (rule: string) => rule.split(':')[0] ?? rule;

const SIMPLE_RULES = new Set([
  'email', 'url', 'uuid', 'ulid', 'ip', 'ipv4', 'ipv6', 'alpha', 'alpha_num', 'alpha_dash', 'ascii', 'lowercase',
  'uppercase', 'confirmed', 'accepted', 'declined', 'timezone', 'distinct', 'mac_address', 'hex_color',
]);
/** Type and presence rules the Rust field type and the generated lead already express. */
const IMPLIED_RULES = new Set([
  'string', 'integer', 'numeric', 'boolean', 'date', 'array', 'nullable', 'required', 'sometimes', 'bail', 'json',
]);

function regexArg(pattern: string): string {
  // Laravel writes `/.../flags`; the framework's `regex` takes the bare pattern.
  const match = /^\/(.*)\/[a-z]*$/s.exec(pattern);
  return str(match ? match[1]! : pattern);
}

/** A nullable `hashed` column: the handlers hash it, since no fill turns `Option<String>` into a hash. */
export function hashedByHandler(c: RustColumn): boolean {
  return c.cast === 'hashed' && c.nullable;
}

export interface InputWarning {
  field: string;
  message: string;
}

function isOwnUnique(rule: string, column: string, table: string): boolean {
  return rule === `unique:${table},${column}` || rule === `unique:${table}`;
}

/** The framework rules for one column, in Laravel's order (docs/WIRE.md section 8.1). */
function derivedRules(
  r: RustResource,
  c: RustColumn,
  update: boolean,
  warnings: InputWarning[],
  /** False for a pivot column, which is in none of the row's exclusive groups. */
  own = true,
): string[] {
  const f = c.udo;
  const skip = new Set(f.validation?.skip?.backend ?? []);
  const rules: string[] = [];
  const add = (laravel: string, rust: string) => {
    if (!skip.has(laravel) && !rules.includes(rust)) rules.push(rust);
  };
  const isString = STRING_TYPES.includes(f.type);
  const isNumeric = NUMERIC_TYPES.includes(f.type);

  if (f.type === 'boolean') rules.push('StrictBoolean');
  if (f.type === 'time') rules.push('TimeOfDay');
  if (f.type === 'json') rules.push(`JsonArray { nullable: ${c.nullable} }`);

  switch (f.format) {
    case 'email':
      add('email', 'email');
      break;
    case 'url':
      add('url', 'url');
      break;
    case 'uuid':
      if (f.type !== 'uuid') add('uuid', 'uuid');
      break;
    case 'ipAddress':
      add('ip', 'ip');
      break;
    case 'slug':
      add('regex', 'regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")');
      break;
  }
  if (isString) {
    if (typeof f.length === 'number') {
      const msg = str(`The :attribute field must be ${f.length} characters.`);
      add('size', `min_length(${f.length}).message(${msg})`);
      add('size', `max_length(${f.length}).message(${msg})`);
    }
    if (typeof f.max === 'number') add('max', `max_length(${f.max})`);
    if (typeof f.min === 'number') add('min', `min_length(${f.min})`);
  }
  if (isNumeric) {
    if (typeof f.min === 'number') add('min', `min_value(${f.min})`);
    if (typeof f.max === 'number') add('max', `max_value(${f.max})`);
  }
  if (!c.enumType && (f.values ?? []).length > 0) {
    add('in', `one_of(${(f.values ?? []).map((v) => str(String(v))).join(', ')})`);
  }
  const scoped = r.scopeParents && f.type === 'foreignId' && typeof f.references === 'string';
  if (f.type === 'foreignId' && typeof f.references === 'string' && !scoped) {
    const [t, col] = f.references.split('.');
    if (t && col) add('exists', `exists(${str(t)}, ${str(col)})`);
  }
  for (const extra of f.validation?.backend ?? []) {
    const name = ruleName(extra);
    if (skip.has(name) || IMPLIED_RULES.has(name) || isOwnUnique(extra, c.name, r.table)) continue;
    const arg = extra.slice(name.length + 1);
    const list = arg.split(',').map((v) => str(v));
    if (SIMPLE_RULES.has(name)) add(name, name);
    else if (name === 'max') add(name, isNumeric ? `max_value(${arg})` : `max_length(${arg})`);
    else if (name === 'min') add(name, isNumeric ? `min_value(${arg})` : `min_length(${arg})`);
    else if (name === 'regex') add(name, `regex(${regexArg(arg)})`);
    else if (name === 'in') add(name, `one_of(${list.join(', ')})`);
    else if (name === 'not_in') add(name, `not_one_of(${list.join(', ')})`);
    else if (name === 'starts_with' || name === 'ends_with') add(name, `${name}(${list.join(', ')})`);
    else if (name === 'digits') add(name, `digits(${arg})`);
    else if (name === 'exists') add(name, `exists(${list.slice(0, 2).join(', ')})`);
    else if (name === 'unique') add(name, `unique(${list.slice(0, 2).join(', ')})`);
    else warnings.push({ field: c.name, message: `validation.backend rule '${extra}' has no laravel-rust equivalent; add it by hand` });
  }
  if (scoped) rules.push(`${snakeToPascal(c.name)}InTenant`);
  const unique =
    !skip.has('unique') &&
    (f.unique === true || (f.validation?.backend ?? []).some((rule) => isOwnUnique(rule, c.name, r.table))) &&
    !(f.validation?.backend ?? []).some((rule) => ruleName(rule) === 'unique' && !isOwnUnique(rule, c.name, r.table));
  if (unique) {
    const column = `${r.resource}::${c.ident}`;
    rules.push(update ? `unique(${column}, ignore = route(${str(r.param)}))` : `unique(${column})`);
  }
  // An exclusive group's rules come last (docs/WIRE.md section 8.7), naming the group's other
  // input fields; on update judged against the stored row too (`KeptExclusive`). Every column of
  // a group is writable: validation refuses the server's columns and binary ones.
  const peers = own ? exclusivePeers(r.doc, c.name) : null;
  if (peers && peers.others.length > 0) {
    const prohibits = !skip.has('prohibits');
    const required = peers.required && !skip.has('required_without_all');
    if (update && (prohibits || required)) {
      const names = peers.others.map((name) => str(name)).join(', ');
      rules.push(`KeptExclusive { others: &[${names}], prohibits: ${prohibits}, required: ${required} }`);
    } else {
      const others = peers.others.map((name) => r.columns.find((x) => x.name === name)!.ident).join(', ');
      if (prohibits) rules.push(`prohibits(${others})`);
      if (required) rules.push(`required_without_all(${others})`);
    }
  }
  return rules;
}

/**
 * Whether a create field is held bare (`Option<T>`) rather than in `Sometimes`: a column of a
 * required exclusive group, whose `required_without_all` must run when it is left out (a missing
 * `Sometimes` field skips every rule, `required` included).
 */
function inRequiredGroup(r: RustResource, c: RustColumn): boolean {
  return exclusivePeers(r.doc, c.name)?.required === true;
}

function inputStruct(r: RustResource, update: boolean, warnings: InputWarning[]): string[] {
  const name = `${update ? 'Update' : 'Store'}${r.resource}`;
  const doc = update
    ? `/// The body of \`PUT\` and \`PATCH /api${r.path}/{${r.param}}\`: every field may be left out.`
    : `/// The body of \`POST /api${r.path}\`.`;
  const lines = [doc, `#[laravel::input(fills = ${r.resource})]`, '#[validate(anyone)]', `pub struct ${name} {`];
  // A retried transaction fills a fresh create from the input each attempt.
  if ((!update && r.issue) || rustPayloadWrites(r).length > 0) lines.splice(1, 0, '#[derive(Clone)]');
  for (const c of r.columns) {
    if (c.serverManaged || c.udo.type === 'binary') continue;
    // The route key is fixed once created: an update drops it unread.
    if (update && c === r.routeKey) continue;
    lines.push(...columnField(r, c, update, warnings));
  }
  // The relations the body writes (docs/WIRE.md 5.4), never filled onto the row.
  lines.push(...payloadInputFields(r));
  lines.push('}');
  return lines;
}

/**
 * One column of an input: `T` with `required` when required on create, else `Sometimes<T>`,
 * whose `required.message` makes a present null fail the type rule when the column is not
 * nullable (WIRE 8.2); then the derived rules and the type's `invalid` message.
 */
function columnField(r: RustResource, c: RustColumn, update: boolean, warnings: InputWarning[], own = true): string[] {
  const lines: string[] = [];
  const required = c.udo.required === true;
  // A pivot column (`own` false) is in none of the row's exclusive groups.
  const sometimes = update || !(required || (own && inRequiredGroup(r, c)));
  const type = sometimes ? `Sometimes<${c.inputRust}>` : c.inputRust;
  const lead: string[] = [];
  if (!sometimes && required) lead.push('required');
  else if (!c.nullable || (update && required)) lead.push(`required.message(${str(c.invalid)})`);
  const args = [...lead, ...derivedRules(r, c, update, warnings, own), `invalid = ${str(c.invalid)}`];
  if (c.ident !== c.name) lines.push(`    #[serde(rename = ${str(c.name)})]`);
  // The framework hashes a `String` into a `PasswordHash` column but has no fill from an
  // `Option<String>`, so the handlers hash a nullable `hashed` field themselves.
  if (hashedByHandler(c)) lines.push('    #[fill(skip)]');
  lines.push(...attribute('    ', 'validate', args));
  lines.push(`    pub ${c.ident}: ${type},`);
  return lines;
}

/** The items of an input module (structs, `WireInput`, `position`, tenant rules) and their imports. */
function inputParts(r: RustResource, relations = true): { imports: Set<string>; items: string; warnings: InputWarning[] } {
  const warnings: InputWarning[] = [];
  const store = inputStruct(r, false, warnings);
  const update = inputStruct(r, true, [] as InputWarning[]);
  const body = [...store, ...update].join('\n');
  const imports = new Set<string>(['laravel::validation::Sometimes', `crate::models::${r.resource}`, 'crate::udo::runtime']);
  for (const c of r.columns) {
    if (c.serverManaged || c.udo.type === 'binary') continue;
    c.inputImports.forEach((i) => imports.add(i));
    if (c.enumType) imports.add(`crate::models::${c.enumType.name}`);
  }
  for (const rule of ['StrictBoolean', 'TimeOfDay', 'JsonArray', 'KeptExclusive']) {
    if (body.includes(rule)) imports.add(`crate::udo::runtime::${rule}`);
  }
  const tenantRules = r.columns
    .filter((c) => !c.serverManaged && r.scopeParents && c.udo.type === 'foreignId' && c.udo.references)
    .map((c) => {
      const model = r.relations.find((rel) => rel.kind === 'belongsTo' && rel.foreignKey === c.ident)?.model;
      const parent = model ?? snakeToPascal(c.name.replace(/_id$/, ''));
      imports.add(`crate::models::${parent}`);
      const rule = `${snakeToPascal(c.name)}InTenant`;
      return [
        `/// \`${c.name}\` must name a \`${parent}\` row of the current tenant that is not soft-deleted (seen`,
        '/// through `TenantScope`). It fails closed: validate with `runtime::validate`, which sets the tenant.',
        `pub struct ${rule};`,
        '',
        `impl ValidationRule for ${rule} {`,
        "    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {",
        ...letClosure('        ', 'find', 'key: u64', `${parent}::query()`, `filter(${parent}::id.eq(key))`),
        '        runtime::exists_in_tenant(field, find).await',
        '    }',
        '}',
      ].join('\n');
    });
  if (tenantRules.length > 0) {
    ['Field', 'RuleError', 'ValidationRule'].forEach((n) => imports.add(`laravel::validation::${n}`));
  }
  const fields = r.columns.filter((c) => !c.serverManaged && c.udo.type !== 'binary');
  const positions = fields.map((c, i) => `        ${str(c.name)} => ${i},`);
  const relationItems = relations ? relationInputItems(r, imports, (c, required) => columnField(r, c, !required, [], false)) : [];
  for (const rule of ['StrictBoolean', 'TimeOfDay', 'JsonArray']) {
    if (relationItems.join('\n').includes(rule)) imports.add(`crate::udo::runtime::${rule}`);
  }
  if (rustPivotWrites(r).length > 0 && relationItems.join('').includes('Sometimes')) imports.add('laravel::validation::Sometimes');
  // A payload sync reads the related model's `OWNED`, a TenantScope constant.
  if (relationItems.join('').includes('::OWNED')) imports.add('crate::udo::runtime::TenantScope');
  const wireInput = (name: string) =>
    [
      `impl runtime::WireInput for ${name}${r.resource} {`,
      '    fn position(field: &str) -> usize {',
      '        position(field)',
      '    }',
      '}',
    ].join('\n');
  const items = [
    [...store, '', ...update].join('\n'),
    wireInput('Store'),
    wireInput('Update'),
    rustPayloadWrites(r).length > 0
      ? [
          "/// Each key's place among the rules, the order a 422 body lists failing keys in: the fields in",
          '/// UDO order, then the relations, every item of a rule before the next rule (WIRE 5.4).',
          'fn position(field: &str) -> usize {',
          ...rulePositionCall('    ', payloadRuleOrder(r, fields.map((c) => c.name))),
          '}',
        ].join('\n')
      : [
          '/// Each field\'s place in the UDO, the order a 422 body lists failing fields in.',
          'fn position(field: &str) -> usize {',
          '    match field {',
          ...positions,
          '        _ => usize::MAX,',
          '    }',
          '}',
        ].join('\n'),
    ...tenantRules,
    ...relationItems,
  ];
  return { imports, items: items.join('\n\n'), warnings };
}

export function renderInput(doc: RustResource['doc'], config?: ProjectConfig): { contents: string; warnings: InputWarning[] } {
  const r = describe(doc, config);
  const { imports, items, warnings } = r.requestCustom ? relationInputParts(r) : inputParts(r);
  return {
    contents: render('input', {
      resource: r.resource,
      uses: useBlock(imports).join('\n'),
      items,
      binary: r.requestCustom ? [] : r.columns.filter((c) => c.udo.type === 'binary').map((c) => c.name),
    }),
    warnings,
  };
}

/**
 * Under `request: "custom"` the store and update inputs are the developer's, but the relation
 * endpoints' bodies are not: they stay generated, so a relation given `sync: ["endpoint"]` later
 * still compiles.
 */
function relationInputParts(r: RustResource): { imports: Set<string>; items: string; warnings: InputWarning[] } {
  const imports = new Set<string>(['crate::udo::runtime']);
  const items = relationInputItems(r, imports, (c, required) => columnField(r, c, !required, [], false));
  const text = items.join('\n');
  for (const rule of ['StrictBoolean', 'TimeOfDay', 'JsonArray']) {
    if (text.includes(rule)) imports.add(`crate::udo::runtime::${rule}`);
  }
  if (text.includes('Sometimes')) imports.add('laravel::validation::Sometimes');
  return { imports, items: items.join('\n\n'), warnings: [] };
}

/** Whether the generated input module is written: always, but under `request: "custom"` only for relation endpoints. */
export function hasInputModule(doc: RustResource['doc'], config?: ProjectConfig): boolean {
  const r = describe(doc, config);
  return !r.requestCustom || rustEndpointWrites(r).length > 0;
}

// ---------------------------------------------------------------------------
// Resource (the API Resource transformer)
// ---------------------------------------------------------------------------

function encode(c: { type: RustColumn['udo']['type']; nullable: boolean; scale?: number }, access: string): string {
  const opt = c.nullable ? 'optional_' : '';
  switch (c.type) {
    case 'decimal':
      return `wire::${opt}decimal(&${access}, ${c.scale ?? 2})`;
    case 'date':
      return `wire::${opt}day(&${access})`;
    case 'dateTime':
    case 'timestamp':
      return `wire::${opt}instant(&${access})`;
    case 'time':
      return `wire::${opt}time(&${access})`;
    case 'json':
      return `wire::${opt}json(&${access})`;
    case 'binary':
      return 'Value::Null';
    default:
      return `json!(${access})`;
  }
}

/**
 * A visible `hashed` or `encrypted` column as Laravel reads it back: the stored hash, or the
 * decrypted value (the model itself never serialises either).
 */
function encodeCast(c: RustColumn): string {
  const access = `record.${c.ident}`;
  if (c.cast === 'hashed') return c.nullable ? `json!(${access}.as_ref().map(|hash| hash.as_str()))` : `json!(${access}.as_str())`;
  if (c.udo.type === 'json') return c.nullable ? `wire::optional_decrypted_json(&${access})` : `wire::json(&${access})`;
  return c.nullable ? `json!(${access}.as_deref())` : `json!(${access}.as_str())`;
}

/** Where the resource and the developer's fields module find an `object` resource field's struct. */
function structModule(r: RustResource): string {
  return r.transformerCustom ? `crate::http::handlers::${r.module}` : `crate::http::handlers::generated::${r.module}_resource`;
}

/** A local for a resource field's value: its name, unless that would shadow the resource's own. */
function fieldLocal(name: string): string {
  return ['data', 'record', 'request'].includes(name) ? `${name}_value` : fieldIdent(name);
}

/** `fn name(params) -> ret {`, on one line when it fits, else one parameter a line as rustfmt does. */
function signature(head: string, params: string[], ret: string): string[] {
  const line = `${head}(${params.join(', ')}) -> ${ret} {`;
  if (line.length <= MAX_WIDTH) return [line];
  return [`${head}(`, ...params.map((p) => `    ${p},`), `) -> ${ret} {`];
}

/** Each `object` resource field's struct and its `ToWire`, keys in declared order. */
function valueStructs(r: RustResource): string[] {
  return r.resourceFields.flatMap((f) =>
    f.structs.map((s) =>
      [
        `/// An object of the ${r.resource} resource field \`${s.path}\`, written with its keys in declared order.`,
        '#[derive(Clone, Debug)]',
        `pub struct ${s.name} {`,
        ...s.fields.map((x) => `    pub ${x.ident}: ${x.rust},`),
        '}',
        '',
        `impl ToWire for ${s.name} {`,
        '    fn to_wire(&self) -> Value {',
        '        let mut data = Map::new();',
        ...s.fields.flatMap((x) => insert(x.name, `self.${x.ident}.to_wire()`, '        ')),
        '        Value::Object(data)',
        '    }',
        '}',
      ].join('\n'),
    ),
  );
}

/** Whether the resource is async: it awaits the resource field hooks. */
export const resourceIsAsync = (r: RustResource) => r.resourceFields.length > 0;

/** The `resource` function and its imports. */
function resourceParts(r: RustResource): { imports: Set<string>; items: string } {
  const lines: string[] = [...insert('id', 'json!(record.id)')];
  for (const c of r.columns) {
    if (c.inResource) lines.push(...insert(c.name, encodeColumn(c)));
  }
  for (const a of r.appends) {
    if (a.inResource) lines.push(...insert(a.name, encode({ type: a.type, nullable: a.nullable }, `record.${a.ident}()`)));
  }
  // Resource fields: each from the developer's hook, typed by the binding, so a hook of the wrong
  // type, or a missing one, is a compile error.
  for (const f of r.resourceFields) {
    const local = fieldLocal(f.name);
    lines.push(...assign('    ', `let ${local}: ${f.rust}`, `fields::${f.hook}(record, request).await?`));
    lines.push(...insert(f.name, `${local}.to_wire()`));
  }
  if (r.timestamps) {
    lines.push(...insert('created_at', 'wire::optional_instant(&record.created_at)'));
    lines.push(...insert('updated_at', 'wire::optional_instant(&record.updated_at)'));
  }
  for (const rel of r.relations) {
    // rustfmt breaks a two-call chain wider than `chain_width`, and the brace then goes below.
    lines.push(
      ...(`record.${rel.field}.try_loaded()`.length <= CALL_WIDTH
        ? [`    if let Some(loaded) = record.${rel.field}.try_loaded() {`]
        : ['    if let Some(loaded) = record', `        .${rel.field}`, '        .try_loaded()', '    {']),
    );
    // A related object is the target's related form (its `Serialize`); a belongsToMany row also
    // carries its pivot keys.
    const value = rel.pivot
      ? `wire::${rel.joinRow ? 'with_join_pivot' : 'with_pivot'}(loaded, ${str(rel.pivot[0])}, record.id, ${str(rel.pivot[1])})`
      : 'json!(loaded)';
    lines.push(...insert(rel.key, value, '        '));
    lines.push('    }');
  }
  const imports = new Set(['serde_json::Map', 'serde_json::Value', 'serde_json::json', `crate::models::${r.resource}`]);
  if (lines.some((l) => l.includes('wire::'))) imports.add('crate::udo::runtime as wire');
  const async = resourceIsAsync(r);
  if (async) {
    imports.add('laravel::http::Request');
    imports.add('crate::udo::runtime::ToWire');
    imports.add(`crate::http::handlers::${r.module}_fields as fields`);
    r.resourceFields.forEach((f) => f.imports.forEach((i) => imports.add(i)));
  }
  const items = [
    ...valueStructs(r),
    [
      `/// A ${r.resource} as the API reads it back (udo-gen docs/WIRE.md section 5): \`id\`, the visible`,
      async
        ? '/// fields in UDO order, the appends, the resource fields, the timestamps, then the relations that'
        : '/// fields in UDO order, the appends, the timestamps, then the relations that were loaded.',
      ...(async ? ['/// were loaded. Each resource field comes from its hook in `' + `${r.module}_fields.rs\`.`] : []),
      ...(async
        ? signature('pub async fn resource', [`record: &${r.resource}`, 'request: &Request'], 'laravel::Result<Map<String, Value>>')
        : [`pub fn resource(record: &${r.resource}) -> Map<String, Value> {`]),
      '    let mut data = Map::new();',
      ...lines,
      async ? '    Ok(data)' : '    data',
      '}',
    ].join('\n'),
  ].join('\n\n');
  return { imports, items };
}

/**
 * The developer's resource field hooks, `src/http/handlers/{module}_fields.rs`, written once: one
 * `field_{name}` a field, each answering `wire::not_written` until it is written.
 */
export function renderFields(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>(['laravel::http::Request', `crate::models::${r.resource}`, 'crate::udo::runtime as wire']);
  // Only what a signature names: a type used inside a struct alone stays with the struct.
  const named = (rust: string, name: string) => new RegExp(`\\b${name}\\b`).test(rust);
  r.resourceFields.forEach((f) => {
    f.imports.forEach((i) => named(f.rust, i.slice(i.lastIndexOf('::') + 2)) && imports.add(i));
    f.structs.forEach((s) => named(f.rust, s.name) && imports.add(`${structModule(r)}::${s.name}`));
  });
  const hooks = r.resourceFields.map((f) => fieldHook(r, f).join('\n'));
  return render('fields', {
    resource: r.resource,
    module: r.module,
    uses: useBlock(imports).join('\n'),
    hooks: hooks.join('\n\n'),
  });
}

/** One hook of the fields module, as scaffolded: its doc, signature and stub body. */
function fieldHook(r: RustResource, f: RustResource['resourceFields'][number]): string[] {
  return [
    `/// The \`${f.name}\` resource field of a ${r.resource}: return its value.`,
    ...signature(`pub async fn ${f.hook}`, [`_record: &${r.resource}`, '_request: &Request'], `laravel::Result<${f.rust}>`),
    `    Err(wire::not_written(${str(r.resource)}, ${str(f.name)}))`,
    '}',
  ];
}

/**
 * The hooks an existing fields module lacks, as the signatures to add: a field added to the UDO
 * after the module was written. The build fails on each until it is written.
 */
export function missingFieldHooks(doc: RustResource['doc'], existing: string, config?: ProjectConfig): string[] {
  const r = describe(doc, config);
  return r.resourceFields
    .filter((f) => !new RegExp(`\\bfn\\s+${f.hook}\\b`).test(existing))
    .map((f) => `pub async fn ${f.hook}(record: &${r.resource}, request: &Request) -> laravel::Result<${f.rust}>`);
}

export function renderResource(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const { imports, items } = resourceParts(r);
  return render('resource', { resource: r.resource, uses: useBlock(imports).join('\n'), items });
}

// ---------------------------------------------------------------------------
// Handlers (the controller)
// ---------------------------------------------------------------------------

export function renderHandlers(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const hooks = hookPaths(config);
  const R = r.resource;
  // With resource fields the resource awaits their hooks, which read the request.
  const async = resourceIsAsync(r);
  const res = (record: string) => (async ? `resource(${record}, &request).await?` : `resource(${record})`);
  const col = (name: string) => `${R}::${r.columns.find((c) => c.name === name)?.ident ?? name}`;
  const tenantLine = r.tenant ? assign('    ', 'let tenant', `${hooks.tenant}(&request).await?`) : [];
  const userLine = (required: boolean) =>
    r.ownedBy
      ? required
        ? assign('    ', 'let user', `wire::require_user(${hooks.user}(&request).await?)?`)
        : assign('    ', 'let user', `${hooks.user}(&request).await?`)
      : [];
  const visibleArgs = r.tenant ? 'tenant' : '';
  /**
   * `let {name} = if A::{flag} || B::{flag} { read } else { None };`: a hook read only when one of
   * `models` needs it, so a relation to a model that is not `OWNED` never reads the user, nor one
   * that is not `TENANTED` the tenant (docs/WIRE.md 5.4).
   */
  const readIf = (name: string, flag: 'OWNED' | 'TENANTED', models: string[], read: string): string[] => [
    `    let ${name} = if ${[...new Set(models)].map((m) => `${m}::${flag}`).join(' || ')} {`,
    `        ${read}`,
    '    } else {',
    '        None',
    '    };',
  ];
  const userOf = (models: string[]) => readIf('user', 'OWNED', models, `${hooks.user}(&request).await?`);
  // Outside tenancy, with tenancy in the project, a tenant-scoped related model's rows are still
  // the current tenant's, as its tenant scope reads them in PHP (docs/WIRE.md 5.3, 5.4).
  const outside = !r.tenant && readTenantKey(doc, config) !== null;
  const tenantOf = (models: string[]) => readIf('tenant', 'TENANTED', models, `Some(${hooks.tenant}(&request).await?)`);
  // Eager loads see only the related rows Laravel's scoped models would: not soft-deleted, and
  // in the current tenant when the related model is tenant-scoped (`TenantScope`).
  const scope = r.tenant ? 'Some(tenant)' : outside && r.eagerLoad.length > 0 ? 'tenant' : 'None';
  /** The tenant an outside-tenancy resource's eager loads read in, read for index and show. */
  const eagerTenantLine = outside && r.eagerLoad.length > 0 ? tenantOf(r.eagerLoad.map((rel) => rel.model)) : [];
  const byHand = r.eagerLoad.filter((rel) => rel.required);
  // A belongsToMany's rows of an `OWNED` related model are the user's own (`wire::own`),
  // whichever side writes the pivot (docs/WIRE.md 5.4).
  const ownable = (rel: RustRelation) => rel.kind === 'belongsToMany';
  const eagerWritten = r.eagerLoad.some((rel) => !rel.required && ownable(rel));
  /** The user eager loads read as, `user` or `Some(user)` for index's required one. */
  const eagerLinesFor = (viewer: string) =>
    r.eagerLoad
      .filter((rel) => !rel.required)
      .flatMap((rel) => {
        const constraint = ownable(rel) ? `wire::related_own(${scope}, ${viewer})` : `wire::related(${scope})`;
        const arg = `${R}::${rel.field}.query(${constraint})`;
        const laid = call('    ', 'query = query.with', [arg], ';');
        // An argument still too long on its own line: rustfmt breaks it before `.query`.
        return laid.length === 3 && laid[1]!.length > MAX_WIDTH
          ? [laid[0]!, `        ${R}::${rel.field}`, `            .query(${constraint}),`, laid[2]!]
          : laid;
      });
  const eagerLines = eagerLinesFor('user');
  /** The user a belongsToMany's eager load reads as, read for it when the handler holds none. */
  const viewerLine =
    eagerWritten && !r.ownedBy ? userOf(r.eagerLoad.filter((rel) => !rel.required && ownable(rel)).map((rel) => rel.model)) : [];
  /** A non-optional `belongsTo` eager load, by hand: the parents a scoped query sees, or `null`. */
  const n = (rel: RustRelation) => byHand.indexOf(rel);
  const parentsOf = (rel: RustRelation, rows: string | null) => {
    const keys = `keys_${n(rel)}`;
    return [
      ...(rows === null
        ? assign('    ', `let ${keys}`, `vec![record.${rel.foreignKey}]`)
        : letChain('    ', `${keys}: Vec<u64>`, rows, ['iter()', `map(|row| row.${rel.foreignKey})`, 'collect()'])),
      ...letChain('    ', `parents_${n(rel)}`, `wire::scoped(${rel.model}::query(), ${scope})`, [
        `filter(${rel.model}::id.is_in(${keys}))`,
        'get()',
        'await?',
      ]),
    ];
  };
  // The resource writes loaded relations last, in relation order (WIRE 5.2). The ones loaded by
  // hand go in at their place: every eager relation is (re)appended in that order.
  const eagerInOrder = r.relations.filter((rel) => r.eagerLoad.includes(rel));
  const insertParents = (indent: string, record: string) =>
    eagerInOrder.flatMap((rel) => !rel.required ? [
      `${indent}if let Some(loaded) = data.shift_remove(${str(rel.key)}) {`,
      ...call(`${indent}    `, 'data.insert', [`${str(rel.key)}.into()`, 'loaded'], ';'),
      `${indent}}`,
    ] : [
      ...letChain(indent, `parent_${n(rel)}`, `parents_${n(rel)}`, ['iter()', `find(|parent| parent.id == ${record}.${rel.foreignKey})`]),
      ...call(indent, 'data.insert', [`${str(rel.key)}.into()`, `json!(parent_${n(rel)})`], ';'),
    ]);
  const column = (name: string) => r.columns.find((c) => c.name === name)!;
  /** `value` (a `u64` from a hook) as the column's own integer type, for a create's setter. */
  const keyFor = (name: string, value: string) => {
    const base = column(name).base;
    return base === 'u64' ? value : `wire::column_key::<${base}>(${value})?`;
  };
  const hashed = r.columns.filter((c) => hashedByHandler(c));
  const hashedVar = (c: RustColumn) => `hash_${hashed.indexOf(c)}`;
  /** Hash each nullable `hashed` field before the input moves into `fill`. */
  const hashLines = (store: boolean) =>
    hashed.map((c) => {
      const sometimes = !store || c.udo.required !== true;
      return `    let ${hashedVar(c)} = wire::${sometimes ? 'hash_sometimes' : 'hash_nullable'}(&input.${c.ident}).await?;`;
    });
  /** `cloned`: inside a retried transaction, which reads each hash afresh every attempt. */
  const setHashed = (builder: string, store: boolean, cloned = false) =>
    hashed.flatMap((c) => {
      const sometimes = !store || c.udo.required !== true;
      const hash = `${hashedVar(c)}${cloned ? '.clone()' : ''}`;
      return sometimes
        ? [`    if let Some(hash) = ${hash} {`, `        ${builder} = ${builder}.${c.ident}(hash);`, '    }']
        : [`    ${builder} = ${builder}.${c.ident}(${hash});`];
    });
  // The route parameter names the row: its integer id, or its route key.
  const keyColumn = r.routeKey ? `${R}::${r.routeKey.ident}` : `${R}::id`;
  const find = [
    ...(r.routeKey
      ? ['    let key = request.route(PARAMETER).map(str::to_owned);', '    let key = key.ok_or_else(wire::not_found)?;']
      : [`    let key = wire::route_key(&request, PARAMETER)?;`]),
    ...tenantLine,
    ...userLine(false),
  ];
  const lookup = (binding: string, eager: boolean) => [
    `    let mut query = visible(${visibleArgs});`,
    `    query = query.filter(${keyColumn}.eq(key));`,
    ...(eager ? eagerLines : []),
    `    let ${binding} = query.first().await?.ok_or_else(wire::not_found)?;`,
  ];
  const owned = (binding: string) => (r.ownedBy ? [`    wire::ensure_owned(${binding}.${r.columns.find((c) => c.name === r.ownedBy)!.ident}, user)?;`] : []);
  const validateTenant = r.tenant ? 'Some(tenant)' : 'None';
  /**
   * A relation write's body is validated with the authenticated user in scope, for a related
   * model that is `ownedBy` (WIRE 5.4): the user the handler already holds, or read for it.
   * `required` is the store's `user`, a plain id under `ownedBy`.
   */
  const validateAs = (lhs: string, required: boolean, models: string[], answers = false, stored = false): string[] => {
    // Outside tenancy, a tenant-scoped related model's ids are read in the current tenant (WIRE 5.4).
    const related = !r.tenant && r.relatedTenantKey !== null;
    // A relation write's answer reads them in it too, parent validation or not.
    const read = related || (outside && answers);
    return [
      ...(r.ownedBy ? [] : userOf(models)),
      ...(read ? tenantOf(models) : []),
      ...assign(
        '    ',
        lhs,
        // An update with exclusive groups validates against the stored row too (`stored`).
        `wire::${stored ? 'validate_update_as' : 'validate_as'}(&request, ${related ? 'tenant' : validateTenant}, ${stored ? 'stored, ' : ''}${r.ownedBy && required ? 'Some(user)' : 'user'}).await?`,
      ),
    ];
  };
  const payloadModels = rustPayloadWrites(r).map((w) => w.rel.model);
  // Outside tenancy a payload sync replaces only the current tenant's links, so it takes the tenant (WIRE 5.4).
  const payloadInTenant = rustPayloadWrites(r).some(syncsInTenant);
  const payloadTenantArg = payloadInTenant ? ', tenant' : '';

  const scopeNames = indexScopes(doc);
  const scopes = scopeNames.map((name) => `${scopeSnake(name)}_scope`);
  const visible = [
    `/// The rows this API can see${r.softDeletes ? ': not soft-deleted' : ''}${r.tenant ? `${r.softDeletes ? ',' : ':'} in the current tenant` : ''}`,
    '/// (the model\'s `TenantScope`).',
    `fn visible(${r.tenant ? 'tenant: u64' : ''}) -> Builder<${R}> {`,
    ...call('    ', 'wire::scoped', [`${R}::query()`, r.tenant ? 'Some(tenant)' : 'None'], ''),
    '}',
    // A named scope's function in an `impl` block of the model's own (inherent) wins over this
    // trait's, so a scope not written yet keeps every row and one written is applied.
    ...(scopes.length === 0
      ? []
      : [
          '',
          `/// Each named scope the index applies, as it stands until a function of the same name in an`,
          `/// \`impl ${R}\` block in \`src/models/${r.snake}.rs\` takes its place: every row kept, and logged`,
          '/// once (docs/WIRE.md section 10.2).',
          '#[allow(dead_code)]',
          'trait UnwrittenScopes {',
          ...scopes.flatMap((fn, i) => [
            ...(i > 0 ? [''] : []),
            ...signature(`    fn ${fn}`, ['_request: &Request', `query: Builder<${R}>`], `Builder<${R}>`).map((l, j, all) =>
              j === 0 ? l : j === all.length - 1 ? `    ${l}` : `    ${l}`,
            ),
            ...call('        ', 'wire::unwritten_scope', [str(R), str(scopeNames[i]!), str(fn)], ';'),
            '        query',
            '    }',
          ]),
          '}',
          '',
          `impl UnwrittenScopes for ${R} {}`,
        ]),
  ];

  const index = [
    `/// \`GET /api${r.path}\``,
    'pub async fn index(request: Request) -> laravel::Result<Json<Value>> {',
    ...tenantLine,
    ...userLine(true),
    ...viewerLine,
    ...eagerTenantLine,
    ...(r.paginate ? ['    let page = wire::page_number(&request);'] : []),
    ...(r.search.length > 0 ? ['    let term = wire::search_term(&request);'] : []),
    `    let mut query = visible(${visibleArgs});`,
    ...(r.ownedBy ? assignCall('    ', 'query', 'query', `filter(${col(r.ownedBy)}.eq(user))`) : []),
    ...scopes.map((fn) => `    query = ${R}::${fn}(&request, query);`),
    ...(r.search.length > 0 ? ['    if let Some(term) = &term {', ...searchFilter(r.search), '    }'] : []),
    ...(r.paginate ? ['    let total = query.count().await?;'] : []),
    ...(r.sort ? assignCall('    ', 'query', 'query', `order_by(${R}::${r.sort.column}${r.sort.descending ? '.desc()' : ''})`) : []),
    ...eagerLinesFor(r.ownedBy ? 'Some(user)' : 'user'),
    ...(r.paginate ? ['    query = query.limit(PER_PAGE).offset(wire::page_offset(page, PER_PAGE));'] : []),
    '    let rows = query.get().await?;',
    ...(byHand.length > 0
      ? [
          ...byHand.flatMap((rel) => parentsOf(rel, 'rows')),
          '    let mut data = Vec::with_capacity(rows.len());',
          '    for row in &rows {',
          `        let mut item = ${res('row')};`,
          ...insertParents('        ', 'row').map((l) => l.replace(/\bdata\./g, 'item.')),
          '        data.push(Value::Object(item));',
          '    }',
        ]
      : async
        ? [
            '    let mut data = Vec::with_capacity(rows.len());',
            '    for row in &rows {',
            `        data.push(Value::Object(${res('row')}));`,
            '    }',
          ]
        : ['    let data = rows.iter().map(|row| Value::Object(resource(row))).collect();']),
    !r.paginate
      ? '    Ok(wire::collection(data))'
      : r.search.length > 0
        ? '    Ok(wire::searched_page(&request, data, total, PER_PAGE, page, term))'
        : '    Ok(wire::page_envelope(&request, data, total, PER_PAGE, page))',
    '}',
  ];
  // An unpaginated index with no search, scope, tenant, user or resource-field hook reads
  // nothing of the request: name it `_request`, or rustc warns and clippy -D warnings fails.
  if (!index.slice(2).some((line) => /(?<![\w])request\b/.test(line))) {
    index[1] = index[1]!.replace('index(request: Request)', 'index(_request: Request)');
  }
  const show = [
    `/// \`GET /api${r.path}/{${r.param}}\``,
    'pub async fn show(request: Request) -> laravel::Result<Json<Value>> {',
    ...find,
    ...viewerLine,
    ...eagerTenantLine,
    ...lookup('record', true),
    ...owned('record'),
    ...(byHand.length > 0
      ? [
          ...byHand.flatMap((rel) => parentsOf(rel, null)),
          `    let mut data = ${res('&record')};`,
          ...insertParents('    ', 'record'),
          '    Ok(wire::wrap(data))',
        ]
      : [`    Ok(wire::wrap(${res('&record')}))`]),
    '}',
  ];
  const managed = [
    ...(r.tenant ? [`    create = create.${column(r.tenant).ident}(${keyFor(r.tenant, 'tenant')});`] : []),
    ...(r.ownedBy ? [`    create = create.${column(r.ownedBy).ident}(${keyFor(r.ownedBy, 'user')});`] : []),
    ...setHashed('create', true),
  ];
  const payload = rustPayloadWrites(r).length > 0;
  const store = [
    `/// \`POST /api${r.path}\``,
    'pub async fn store(request: Request) -> laravel::Result<(StatusCode, Json<Value>)> {',
    ...tenantLine,
    ...userLine(true),
    ...(payload
      ? validateAs(`let mut input: Store${R}`, true, payloadModels, payloadInTenant)
      : assign('    ', `let input: Store${R}`, `wire::validate(&request, ${validateTenant}).await?`)),
    // The relations the body names are written in the row's transaction (WIRE 5.4).
    ...(payload ? ['    let relations = input.take_relations();'] : []),
    ...hashLines(true),
    ...(r.issue
      ? [
          '    // The reference is issued and the row inserted in one transaction, so the lock taken to',
          '    // number it lasts until the row commits. A deadlock or a lock timeout retries it all.',
          '    let created = laravel::db::transaction_with_attempts(5, async move |tx| {',
          ...assign('        ', 'let reference', `issue_reference(tx${r.issue.tenant ? ', tenant' : ''}).await?`),
          `        let ${managed.length > 0 ? 'mut ' : ''}create = ${R}::create().fill(input);`,
          ...managed.map((l) => `    ${l}`),
          ...(payload
            ? [
                `        let created = create.${r.routeKey!.ident}(reference).await?;`,
                `        relations.write(tx, &created, ${r.ownedBy ? 'Some(user)' : 'user'}${payloadTenantArg}).await?;`,
                '        Ok(created)',
              ]
            : [`        create.${r.routeKey!.ident}(reference).await`]),
          '    })',
          '    .await?;',
        ]
      : payload
        ? [
            // A deadlock or a lock timeout retries it all, as Laravel does (WIRE 5.4).
            '    let created = laravel::db::transaction_with_attempts(5, async move |tx| {',
            `        let ${managed.length > 0 ? 'mut ' : ''}create = ${R}::create().fill(input);`,
            ...managed.map((l) => `    ${l}`),
            '        let created = create.await?;',
            `        relations.write(tx, &created, ${r.ownedBy ? 'Some(user)' : 'user'}${payloadTenantArg}).await?;`,
            '        Ok(created)',
            '    })',
            '    .await?;',
          ]
        : [
            `    let ${managed.length > 0 ? 'mut ' : ''}create = ${R}::create().fill(input);`,
            ...managed,
            '    let created = create.await?;',
          ]),
    `    let record = ${R}::find_or_fail(created.id).await?;`,
    `    Ok((StatusCode::CREATED, wire::wrap(${res('&record')})))`,
    '}',
  ];
  // The columns of the exclusive groups, in field order, which an update reads off the stored row.
  const grouped = r.columns.filter((c) => exclusivePeers(doc, c.name) !== null);
  const update = [
    `/// \`PUT\` and \`PATCH /api${r.path}/{${r.param}}\`: a partial update.`,
    'pub async fn update(request: Request) -> laravel::Result<Json<Value>> {',
    ...find,
    // With relations, each attempt updates a copy of the row.
    ...lookup(payload ? 'record' : 'mut record', false),
    ...(grouped.length > 0
      ? [
          // An exclusive group is judged against the row as stored (docs/WIRE.md section 8.7);
          // another user's row is not read, and the update answers 404 below.
          ...(r.ownedBy
            ? [`    let readable = wire::ensure_owned(record.${column(r.ownedBy).ident}, user).is_ok();`]
            : []),
          ...letChain(
            '    ',
            'stored',
            `wire::Stored::new(${r.ownedBy ? 'readable' : 'true'})`,
            grouped.map((c) => `column(${str(c.name)}, &record.${c.ident})`),
          ),
          ...(payload
            ? validateAs(`let mut input: Update${R}`, false, payloadModels, payloadInTenant, true)
            : assign('    ', `let input: Update${R}`, `wire::validate_update(&request, ${validateTenant}, stored).await?`)),
        ]
      : payload
        ? validateAs(`let mut input: Update${R}`, false, payloadModels, payloadInTenant)
      : assign('    ', `let input: Update${R}`, `wire::validate(&request, ${validateTenant}).await?`)),
    ...owned('record'),
    ...(payload ? ['    let relations = input.take_relations();'] : []),
    ...(hashed.length > 0
      ? [
          ...hashLines(false),
          ...(payload
            ? [
                // A deadlock or a lock timeout retries it all, as Laravel does (WIRE 5.4).
                '    laravel::db::transaction_with_attempts(5, async |tx| {',
                // A fresh copy each attempt: the model holds what a rolled-back attempt wrote.
                '        let mut row = record.clone();',
                '        let mut changes = row.update().fill(input.clone());',
                ...setHashed('changes', false, true).map((l) => `    ${l}`),
                '        changes.await?;',
                `        relations.clone().write(tx, &row, user${payloadTenantArg}).await`,
                '    })',
                '    .await?;',
              ]
            : ['    let mut changes = record.update().fill(input);', ...setHashed('changes', false), '    changes.await?;']),
        ]
      : payload
        ? [
            // A deadlock or a lock timeout retries it all, as Laravel does (WIRE 5.4).
            '    laravel::db::transaction_with_attempts(5, async |tx| {',
            // A fresh copy each attempt: the model holds what a rolled-back attempt wrote.
            '        let mut row = record.clone();',
            '        row.update().fill(input.clone()).await?;',
            `        relations.clone().write(tx, &row, user${payloadTenantArg}).await`,
            '    })',
            '    .await?;',
          ]
        : ['    record.update().fill(input).await?;']),
    `    let record = ${R}::find_or_fail(${r.routeKey ? 'record.id' : 'key'}).await?;`,
    `    Ok(wire::wrap(${res('&record')}))`,
    '}',
  ];
  const destroy = [
    `/// \`DELETE /api${r.path}/{${r.param}}\`${r.softDeletes ? ': a soft delete' : ''}.`,
    'pub async fn destroy(request: Request) -> laravel::Result<Json<Value>> {',
    ...find,
    ...lookup(r.softDeletes ? 'mut record' : 'record', false),
    ...owned('record'),
    ...(r.softDeletes
      ? ['    let now = laravel::now().timestamp();', '    record.update().deleted_at(Some(now)).await?;']
      : ['    record.delete().await?;']),
    ...call('    ', 'Ok(wire::message', [str(`${R} deleted.`)], ')'),
    '}',
  ];
  const writes = r.writes === 'open';
  const relationImports = new Set<string>();
  const relationActions = relationHandlers(r, { find, lookup, owned, validateAs, outside, hooks }, relationImports);
  const actions = [
    index,
    show,
    ...(writes ? [store, update, destroy] : []),
    ...(writes && r.issue ? [issueReference(r)] : []),
    ...relationActions,
  ].map((a) => a.join('\n'));

  const imports = new Set([
    'laravel::db::Builder',
    'laravel::prelude::*',
    'serde_json::Value',
    `crate::models::${R}`,
    'crate::udo::runtime as wire',
  ]);
  if (byHand.length > 0) imports.add('serde_json::json');
  relationImports.forEach((i) => imports.add(i));
  // An owned sync and the hooks read only for some models read `OWNED` and `TENANTED`, TenantScope constants.
  if (actions.some((a) => a.includes('::OWNED') || a.includes('::TENANTED'))) imports.add('crate::udo::runtime::TenantScope');
  // The models whose constants they read, an eager-loaded one too.
  for (const [, model] of actions.join('\n').matchAll(/\b([A-Z][A-Za-z0-9]*)::(?:OWNED|TENANTED)\b/g)) {
    if (model !== R) imports.add(`crate::models::${model}`);
  }
  if (writes && r.issue) {
    imports.add('laravel::db::AnyTransaction');
    imports.add('laravel::db::Driver');
  }
  for (const rel of byHand) if (rel.model !== R) imports.add(`crate::models::${rel.model}`);
  imports.add(r.transformerCustom ? `super::super::${r.module}::resource` : `super::${r.module}_resource::resource`);
  if (writes) {
    const source = r.requestCustom ? `super::super::${r.module}` : `super::${r.module}_input`;
    imports.add(`${source}::Store${R}`);
    imports.add(`${source}::Update${R}`);
  }
  return render('handlers', {
    resource: R,
    module: r.module,
    writes: r.writes,
    uses: useBlock(imports).join('\n'),
    pageSize: r.pageSize,
    paginate: r.paginate,
    param: r.param,
    visible: visible.join('\n'),
    actions: actions.join('\n\n'),
  });
}

/** SQL text for each driver: PostgreSQL, MySQL and MariaDB, SQLite. */
interface Dialects {
  pg: string;
  my: string;
  lite: string;
}

/** A `match tx.driver()` that picks one SQL literal per driver. */
function sqlMatch(name: string, sql: Dialects): string[] {
  const arm = (pattern: string, text: string) => {
    const one = `        ${pattern} => ${JSON.stringify(text)},`;
    return one.length <= MAX_WIDTH ? [one] : [`        ${pattern} => {`, `            ${JSON.stringify(text)}`, '        }'];
  };
  return [
    `    let ${name} = match tx.driver() {`,
    ...arm('Driver::Postgres', sql.pg),
    ...arm('Driver::MySql | Driver::MariaDb', sql.my),
    ...arm('_', sql.lite),
    '    };',
  ];
}

/**
 * `issue_reference`: the next reference, `{tenant code or prefix}-{year}-{NNNN}`, on the store's
 * transaction. Tenant-scoped, it locks the tenant's row (`FOR NO KEY UPDATE` or `FOR UPDATE`), which also
 * reads the tenant's code; otherwise it locks the table. The number is max+1 over every row in
 * that scope, soft-deleted ones included.
 */
function issueReference(r: RustResource): string[] {
  const issue = r.issue!;
  const pg = (n: string) => `"${n}"`;
  const my = (n: string) => `\`${n}\``;
  const number = {
    pg: `CAST(SUBSTRING(${pg(issue.column)} FROM '([0-9]+)$') AS BIGINT)`,
    my: `CAST(SUBSTRING_INDEX(${my(issue.column)}, '-', -1) AS SIGNED)`,
    lite: `CAST(SUBSTR(${pg(issue.column)}, LENGTH(RTRIM(${pg(issue.column)}, '0123456789')) + 1) AS INTEGER)`,
  };
  const out: string[] = [];
  if (issue.tenant) {
    const t = issue.tenant;
    out.push(
      `/// Issue the next ${r.resource} reference of \`tenant\`, \`{tenant code}-{year}-{number}\`. It locks the`,
      "/// tenant's row first (`FOR NO KEY UPDATE` on PostgreSQL, so inserts into the tenant's other child",
      '/// tables are not blocked; `FOR UPDATE` on MySQL and MariaDB), which serialises issuing within the',
      "/// tenant until the transaction commits. The number is one more than the highest of the tenant's",
      '/// references, soft-deleted rows included, read `FOR UPDATE` on MySQL and MariaDB so it sees the',
      '/// latest rows; it never resets with the year. The year is the UTC year of issue.',
      "async fn issue_reference(tx: &mut AnyTransaction<'_>, tenant: u64) -> laravel::Result<String> {",
      '    // The root transaction runs at READ COMMITTED on PostgreSQL whatever the server default, so the',
      '    // highest number is read after the lock is granted rather than from an older snapshot (WIRE 8.6).',
      '    if tx.driver() == Driver::Postgres && tx.level() == 1 {',
      '        tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")',
      '            .statement()',
      '            .await?;',
      '    }',
      ...sqlMatch('lock', {
        pg: `SELECT ${pg(t.codeColumn)} FROM ${pg(t.table)} WHERE ${pg(t.keyColumn)} = $1 FOR NO KEY UPDATE`,
        my: `SELECT ${my(t.codeColumn)} FROM ${my(t.table)} WHERE ${my(t.keyColumn)} = ? FOR UPDATE`,
        lite: `SELECT ${pg(t.codeColumn)} FROM ${pg(t.table)} WHERE ${pg(t.keyColumn)} = ?`,
      }),
      ...sqlMatch('last', {
        pg: `SELECT MAX(${number.pg}) FROM ${pg(r.table)} WHERE ${pg(t.key)} = $1`,
        my: `SELECT MAX(${number.my}) FROM ${my(r.table)} WHERE ${my(t.key)} = ? FOR UPDATE`,
        lite: `SELECT MAX(${number.lite}) FROM ${pg(r.table)} WHERE ${pg(t.key)} = ?`,
      }),
      '    let code: Option<Option<String>> = tx.query(lock).bind(tenant).scalar().await?;',
      '    let code = code.flatten().unwrap_or_default().trim().to_lowercase();',
      '    let valid = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();',
      '    if code.is_empty() || !code.bytes().all(valid) {',
      ...call(
        '        ',
        'return Err(laravel::abort_with',
        ['500', JSON.stringify(`Cannot issue a ${r.resource} reference: the tenant has no code in ${t.table}.${t.codeColumn}.`)],
        ');',
      ),
      '    }',
      '    let last: Option<Option<i64>> = tx.query(last).bind(tenant).scalar().await?;',
      '    let next = last.flatten().unwrap_or(0) + 1;',
      '    Ok(format!("{code}-{}-{next:04}", laravel::now().year()))',
      '}',
    );
  } else {
    out.push(
      `/// Issue the next ${r.resource} reference, \`${issue.prefix}-{year}-{number}\`. It locks the table first, which`,
      '/// serialises issuing until the transaction commits: `LOCK TABLE` on PostgreSQL, a locking read of',
      '/// every row on MySQL and MariaDB. The number is one more than the highest in the table,',
      '/// soft-deleted rows included, and never resets with the year; the year is the UTC year of issue.',
      "async fn issue_reference(tx: &mut AnyTransaction<'_>) -> laravel::Result<String> {",
      '    // The root transaction runs at READ COMMITTED on PostgreSQL whatever the server default, so the',
      '    // highest number is read after the lock is granted rather than from an older snapshot (WIRE 8.6).',
      '    if tx.driver() == Driver::Postgres && tx.level() == 1 {',
      '        tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")',
      '            .statement()',
      '            .await?;',
      '    }',
      '    if tx.driver() == Driver::Postgres {',
      `        let lock = ${JSON.stringify(`LOCK TABLE ${pg(r.table)} IN SHARE ROW EXCLUSIVE MODE`)};`,
      '        tx.query(lock).statement().await?;',
      '    }',
      ...sqlMatch('last', {
        pg: `SELECT MAX(${number.pg}) FROM ${pg(r.table)}`,
        my: `SELECT MAX(${number.my}) FROM ${my(r.table)} FOR UPDATE`,
        lite: `SELECT MAX(${number.lite}) FROM ${pg(r.table)}`,
      }),
      '    let last: Option<Option<i64>> = tx.query(last).scalar().await?;',
      '    let next = last.flatten().unwrap_or(0) + 1;',
      `    Ok(format!(${JSON.stringify(`${issue.prefix}-{}-{next:04}`)}, laravel::now().year()))`,
      '}',
    );
  }
  return out;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * The developer's handler module, written once. With `transformer: "custom"` or
 * `request: "custom"` it starts with a copy of what udo-gen would have generated, so it compiles
 * and answers the contract until the developer changes it.
 */
export function renderHandlersExtension(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>();
  const items: string[] = [];
  const writes = r.writes === 'open';
  if (r.transformerCustom) {
    const parts = resourceParts(r);
    parts.imports.forEach((i) => imports.add(i));
    items.push(parts.items);
  }
  if (r.requestCustom && writes) {
    // The relation endpoints' bodies stay in the generated input module.
    const parts = inputParts(r, false);
    parts.imports.forEach((i) => imports.add(i));
    items.push(parts.items);
  }
  return render('handlers-extension', {
    resource: r.resource,
    module: r.module,
    writes: r.writes,
    custom: listed([
      ...(r.transformerCustom ? ['`resource`'] : []),
      ...(r.requestCustom && writes ? [`\`Store${r.resource}\``, `\`Update${r.resource}\``] : []),
    ]),
    uses: useBlock(imports).join('\n'),
    items: items.join('\n\n'),
  });
}

export function renderHooks(): string {
  return staticFile('hooks.rs');
}

export function renderRuntime(): string {
  return staticFile('runtime.rs');
}

/** The route lines for one resource inside the managed routes function (8-space indent inside a group). */
export function routeLines(doc: RustResource['doc'], config: ProjectConfig | undefined, indent: string): string[] {
  const r = describe(doc, config);
  const m = r.module;
  const member = `${r.path}/{${r.param}}`;
  const lines = [`${indent}route.get(${str(r.path)}, ${m}::index);`, `${indent}route.get(${str(member)}, ${m}::show);`];
  if (r.writes === 'open') {
    lines.push(
      `${indent}route.post(${str(r.path)}, ${m}::store);`,
      `${indent}route.put(${str(member)}, ${m}::update);`,
      `${indent}route.patch(${str(member)}, ${m}::update);`,
      `${indent}route.delete(${str(member)}, ${m}::destroy);`,
    );
  }
  // The relation writes (docs/WIRE.md section 5.4).
  for (const w of rustEndpointWrites(r)) {
    const path = str(`${member}/${w.write.segment}`);
    for (const [verb, action] of [
      ['put', 'sync'],
      ['post', 'attach'],
      ['delete', 'detach'],
    ] as const) {
      const line = `${indent}route.${verb}(${path}, ${m}::${action}_${w.snake});`;
      lines.push(line.length <= MAX_WIDTH ? line : `${indent}route.${verb}(\n${indent}    ${path},\n${indent}    ${m}::${action}_${w.snake},\n${indent});`);
    }
  }
  return lines;
}

/** `async fn {name}({params}) -> laravel::Result<Json<Value>> {`, its parameters a line each when too wide. */
function answerHead(name: string, params: string[]): string[] {
  const ret = ' -> laravel::Result<Json<Value>> {';
  const line = `async fn ${name}(${params.join(', ')})${ret}`;
  return line.length <= MAX_WIDTH ? [line] : [`async fn ${name}(`, ...params.map((p) => `    ${p},`), `)${ret}`];
}

interface HandlerParts {
  find: string[];
  lookup: (binding: string, eager: boolean) => string[];
  owned: (binding: string) => string[];
  validateAs: (lhs: string, required: boolean, models: string[], answers?: boolean, stored?: boolean) => string[];
  /** Outside tenancy in a project with tenancy: the answer reads a `tenant` the handler holds. */
  outside: boolean;
  hooks: { tenant: string; user: string };
}

/**
 * The relation endpoints' handlers (docs/WIRE.md section 5.4): sync, attach and detach for each
 * relation with `sync: ["endpoint"]`, each finding the row as show does (404 for one the API
 * cannot see), validating its body, writing in a transaction and answering the relation's rows
 * in related id order.
 */
function relationHandlers(r: RustResource, p: HandlerParts, imports: Set<string>): string[][] {
  const writes = rustEndpointWrites(r);
  if (writes.length === 0) return [];
  imports.add('serde_json::json');
  const R = r.resource;
  // The relation bodies are generated under request: "custom" too (relationInputParts).
  const input = `super::${r.module}_input`;
  const out: string[][] = [];
  for (const w of writes) {
    imports.add(`crate::models::${w.rel.model}`);
    const body = w.write.items ? itemsBody(w) : idsBody(w);
    imports.add(`${input}::${body}`);
    imports.add(`${input}::${idsBody(w)}`);
    if (w.write.items) imports.add(`${input}::${linksFn(w)}`);
    const member = `${r.path}/{${r.param}}/${w.write.segment}`;
    // Each attempt of the retried transaction reads the links afresh from the body.
    const list = w.write.items ? 'input.items' : 'input.ids';
    const links = w.write.items ? `${linksFn(w)}(list.clone())` : 'list.clone()';
    const head = (action: string, verb: string, what: string, type: string) => [
      `/// \`${verb} /api${member}\`: ${what}`,
      `pub async fn ${action}_${w.snake}(request: Request) -> laravel::Result<Json<Value>> {`,
      ...p.find,
      ...p.lookup('record', false),
      ...p.owned('record'),
      ...p.validateAs(`let input: ${type}`, false, [w.rel.model], true),
    ];
    const answer = `    ${w.snake}_answer(record.id${r.tenant || p.outside ? ', tenant' : ''}, user).await`;
    out.push([
      ...head('sync', 'PUT', `the ${w.write.relation} become exactly the ones sent (the user's own, of an \`OWNED\` model).`, body),
      ...assign('    ', 'let list', list),
      '    laravel::db::transaction_with_attempts(5, async |tx| {',
      ...assign('        ', 'let links', links),
      ...lockLines(r, '        ', 'record', 'wire'),
      ...syncLines(w, '        ', 'record', 'user', 'wire'),
      '        Ok(())',
      '    })',
      '    .await?;',
      answer,
      '}',
    ]);
    out.push([
      ...head('attach', 'POST', `the ${w.write.relation} sent are added, and the pivot values of ones already there updated.`, body),
      ...assign('    ', 'let list', list),
      '    laravel::db::transaction_with_attempts(5, async |tx| {',
      ...assign('        ', 'let links', links),
      ...lockLines(r, '        ', 'record', 'wire'),
      ...attachLines(w, '        ', 'record'),
      '        Ok(())',
      '    })',
      '    .await?;',
      answer,
      '}',
    ]);
    out.push([
      ...head('detach', 'DELETE', `the ${w.write.relation} whose ids are sent are removed.`, idsBody(w)),
      '    let ids = input.ids;',
      '    laravel::db::transaction_with_attempts(5, async |tx| {',
      ...lockLines(r, '        ', 'record', 'wire'),
      `        record.${w.snake}().detach(ids.clone()).await?;`,
      '        Ok(())',
      '    })',
      '    .await?;',
      answer,
      '}',
    ]);
    const pivot = w.rel.pivot!;
    const value = `wire::${w.rel.joinRow ? 'with_join_pivot' : 'with_pivot'}(rows, ${str(pivot[0])}, record.id, ${str(pivot[1])})`;
    out.push([
      `/// The ${w.write.relation} of a ${R} as they now are, in related id order, each in its related form`,
      "/// with its pivot (docs/WIRE.md sections 5.3 and 5.4), and of an `OWNED` model only the user's own.",
      ...answerHead(`${w.snake}_answer`, ['id: u64', ...(r.tenant ? ['tenant: u64'] : p.outside ? ['tenant: Option<u64>'] : []), 'user: Option<u64>']),
      `    let mut query = ${R}::query().filter(${R}::id.eq(id));`,
      `    let constraint = wire::related_own(${r.tenant ? 'Some(tenant)' : p.outside ? 'tenant' : 'None'}, user);`,
      ...call('    ', 'query = query.with', [`${R}::${w.snake}.query(move |rows| constraint(rows).order_by(${w.rel.model}::id))`], ';'),
      '    let record = query.first().await?.ok_or_else(wire::not_found)?;',
      `    let rows = record.${w.snake}.try_loaded().unwrap_or_default();`,
      ...assign('    ', 'let data', value),
      '    Ok(Json(json!({ "data": data })))',
      '}',
    ]);
  }
  return out;
}

/**
 * The index's search condition (`wire::search`, which quotes each column for the connection's
 * database), laid out as rustfmt lays it out: on one line when its arguments fit the call width,
 * else one argument per line, and the column list one column per line when its items are wider
 * than the array width (both 72 under max_width 120).
 */
function searchFilter(columns: string[]): string[] {
  const items = columns.map((c) => str(c)).join(', ');
  const args = `&[${items}], term`;
  const line = `        query = query.filter(wire::search(${args})?);`;
  if (args.length <= CALL_WIDTH && line.length <= MAX_WIDTH) return [line];
  return [
    '        query = query.filter(wire::search(',
    ...(items.length <= CALL_WIDTH ? [`            &[${items}],`] : ['            &[', ...columns.map((c) => `                ${str(c)},`), '            ],']),
    '            term,',
    '        )?);',
  ];
}
