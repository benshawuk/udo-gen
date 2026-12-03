import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../../config.js';
import { snakeToPascal } from '../../utils/naming.js';
import { describe, NUMERIC_TYPES, STRING_TYPES, type RustColumn, type RustResource } from './describe.js';
import { attribute, call, chain, str, useBlock } from './syntax.js';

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
    if (c.hidden) lines.push('    #[serde(skip)]');
    else if (c.ident !== c.name) lines.push(`    #[serde(rename = ${str(c.name)})]`);
    if (!c.hidden && c.ser) lines.push(...attribute('    ', 'serde', [`serialize_with = ${str(c.ser)}`]));
    lines.push(`    pub ${c.ident}: ${c.rust},`);
  }
  const stamp = ['    #[serde(serialize_with = "crate::udo::runtime::ser::optional_instant")]'];
  if (r.timestamps) {
    lines.push(...stamp, '    pub created_at: Option<Timestamp>,', ...stamp, '    pub updated_at: Option<Timestamp>,');
  }
  if (r.softDeletes) lines.push(...stamp, '    pub deleted_at: Option<Timestamp>,');
  return lines;
}

export function renderModel(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>(['laravel::model::model']);
  for (const c of r.columns) c.imports.forEach((i) => imports.add(i));
  if (r.timestamps || r.softDeletes) imports.add('laravel::time::Timestamp');
  const enums = r.columns.filter((c) => c.enumType);
  if (enums.length > 0) {
    imports.add('laravel::prelude::Enum');
    imports.add('serde::Deserialize');
    imports.add('serde::Serialize');
  }
  const wrappers = new Set(r.relations.map((rel) => rel.wrapper.split('<')[0]!));
  for (const w of wrappers) imports.add(`laravel::model::${w}`);
  const related = [...new Set(r.relations.map((rel) => rel.model))].filter((m) => m !== r.resource);
  for (const m of related) imports.add(`crate::models::${m}`);
  imports.add('laravel::db::Builder');

  const enumBlocks = enums.map((c) => {
    const e = c.enumType!;
    return [
      `/// The values of \`${r.resource}::${c.ident}\`.`,
      '#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]',
      `pub enum ${e.name} {`,
      ...e.variants.flatMap((v) => [`    #[serde(rename = ${str(v.value)})]`, `    ${v.ident},`]),
      '}',
    ].join('\n');
  });

  const fields = columnLines(r);
  const relations = r.relations.flatMap((rel) => [`    ${rel.attribute}`, `    pub ${rel.field}: ${rel.wrapper},`]);
  const skipped = r.skippedRelations.map((s) =>
    ['///', ...wrap(`The \`${s.name}\` relation is not generated: ${s.reason}.`, 100).map((l) => `/// ${l}`)].join('\n'),
  );
  const tenant = r.tenant
    ? call('        ', 'query.filter', [`${r.resource}::${r.columns.find((c) => c.name === r.tenant)!.ident}.eq(tenant)`], '')
    : ['        query'];
  return render('model', {
    resource: r.resource,
    snake: r.snake,
    table: r.table,
    uses: useBlock(imports).join('\n'),
    enums: enumBlocks.join('\n\n'),
    body: [...fields, ...(relations.length > 0 ? ['', ...relations] : [])].join('\n'),
    notes: skipped.join('\n'),
    tenant: tenant.join('\n'),
    tenantParam: r.tenant ? 'tenant' : '_tenant',
    factory: (doc.factory ?? 'auto') !== false,
  });
}

export function renderModelExtension(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const imports = new Set<string>();
  r.appends.forEach((a) => a.imports.forEach((i) => imports.add(i)));
  const accessors = r.appends.map((a) => {
    const body = a.nullable
      ? 'None'
      : ['String', 'bool', 'f64', 'Value', 'Decimal'].includes(a.rust) || /^[iu]\d+$/.test(a.rust)
        ? 'Default::default()'
        : `todo!("compute ${a.name}")`;
    return [
      `    /// The \`${a.name}\` append, read back in every API response. Compute it here.`,
      `    pub fn ${a.ident}(&self) -> ${a.rust} {`,
      `        ${body}`,
      '    }',
    ].join('\n');
  });
  return render('model-extension', {
    resource: r.resource,
    snake: r.snake,
    uses: useBlock(imports).join('\n'),
    accessors: accessors.join('\n\n'),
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
  return rules;
}

function inputStruct(r: RustResource, update: boolean, warnings: InputWarning[]): string[] {
  const name = `${update ? 'Update' : 'Store'}${r.resource}`;
  const doc = update
    ? `/// The body of \`PUT\` and \`PATCH /api${r.path}/{${r.param}}\`: every field may be left out.`
    : `/// The body of \`POST /api${r.path}\`.`;
  const lines = [doc, `#[laravel::input(fills = ${r.resource})]`, '#[validate(anyone)]', `pub struct ${name} {`];
  for (const c of r.columns) {
    if (c.serverManaged || c.udo.type === 'binary') continue;
    const required = c.udo.required === true;
    const sometimes = update || !required;
    const type = sometimes ? `Sometimes<${c.rust}>` : c.rust;
    const lead: string[] = [];
    if (!sometimes) lead.push('required');
    else if (!c.nullable || (update && required)) lead.push(`required.message(${str(c.invalid)})`);
    const args = [...lead, ...derivedRules(r, c, update, warnings), `invalid = ${str(c.invalid)}`];
    if (c.ident !== c.name) lines.push(`    #[serde(rename = ${str(c.name)})]`);
    lines.push(...attribute('    ', 'validate', args));
    lines.push(`    pub ${c.ident}: ${type},`);
  }
  lines.push('}');
  return lines;
}

export function renderInput(doc: RustResource['doc'], config?: ProjectConfig): { contents: string; warnings: InputWarning[] } {
  const r = describe(doc, config);
  const warnings: InputWarning[] = [];
  const store = inputStruct(r, false, warnings);
  const update = inputStruct(r, true, [] as InputWarning[]);
  const body = [...store, ...update].join('\n');
  const imports = new Set<string>(['laravel::validation::Sometimes', `crate::models::${r.resource}`, 'crate::udo::runtime']);
  for (const c of r.columns) {
    if (c.serverManaged || c.udo.type === 'binary') continue;
    c.imports.forEach((i) => imports.add(i));
    if (c.enumType) imports.add(`crate::models::${c.enumType.name}`);
  }
  for (const rule of ['StrictBoolean', 'TimeOfDay', 'JsonArray']) {
    if (body.includes(rule)) imports.add(`crate::udo::runtime::${rule}`);
  }
  const tenantRules = r.columns
    .filter((c) => !c.serverManaged && r.scopeParents && c.udo.type === 'foreignId' && c.udo.references)
    .map((c) => {
      const model = r.relations.find((rel) => rel.field === c.ident.replace(/_id$/, ''))?.model;
      const parent = model ?? snakeToPascal(c.name.replace(/_id$/, ''));
      imports.add(`crate::models::${parent}`);
      const rule = `${snakeToPascal(c.name)}InTenant`;
      return [
        `/// \`${c.name}\` must name a \`${parent}\` row of the current tenant (seen through \`TenantScope\`).`,
        `pub struct ${rule};`,
        '',
        `impl ValidationRule for ${rule} {`,
        "    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {",
        `        let find = |key: u64| ${parent}::query().filter(${parent}::id.eq(key));`,
        `        runtime::exists_in_tenant::<${parent}, _>(field, find).await`,
        '    }',
        '}',
      ].join('\n');
    });
  if (tenantRules.length > 0) {
    ['Field', 'RuleError', 'ValidationRule'].forEach((n) => imports.add(`laravel::validation::${n}`));
  }
  const fields = r.columns.filter((c) => !c.serverManaged && c.udo.type !== 'binary');
  const positions = fields.map((c, i) => `        ${str(c.name)} => ${i},`);
  return {
    contents: render('input', {
      resource: r.resource,
      snake: r.snake,
      module: r.module,
      uses: useBlock(imports).join('\n'),
      body: [...store, '', ...update].join('\n'),
      positions: positions.join('\n'),
      rules: tenantRules.join('\n\n'),
      binary: r.columns.filter((c) => c.udo.type === 'binary').map((c) => c.name),
    }),
    warnings,
  };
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

export function renderResource(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const insert = (key: string, value: string, indent = '    ') =>
    call(indent, 'data.insert', [`${str(key)}.into()`, value], ';');
  const lines: string[] = [...insert('id', 'json!(record.id)')];
  for (const c of r.columns) {
    if (c.hidden) continue;
    lines.push(...insert(c.name, encode({ type: c.udo.type, nullable: c.nullable, scale: c.udo.scale }, `record.${c.ident}`)));
  }
  for (const a of r.appends) {
    lines.push(...insert(a.name, encode({ type: a.type, nullable: a.nullable }, `record.${a.ident}()`)));
  }
  if (r.timestamps) {
    lines.push(...insert('created_at', 'wire::optional_instant(&record.created_at)'));
    lines.push(...insert('updated_at', 'wire::optional_instant(&record.updated_at)'));
  }
  for (const rel of r.relations) {
    lines.push(`    if let Some(loaded) = record.${rel.field}.try_loaded() {`);
    lines.push(...insert(rel.key, 'json!(loaded)', '        '));
    lines.push('    }');
  }
  const imports = new Set(['serde_json::Map', 'serde_json::Value', 'serde_json::json', `crate::models::${r.resource}`]);
  if (lines.some((l) => l.includes('wire::'))) imports.add('crate::udo::runtime as wire');
  return render('resource', {
    resource: r.resource,
    uses: useBlock(imports).join('\n'),
    body: lines.join('\n'),
  });
}

// ---------------------------------------------------------------------------
// Handlers (the controller)
// ---------------------------------------------------------------------------

export function renderHandlers(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  const hooks = hookPaths(config);
  const R = r.resource;
  const col = (name: string) => `${R}::${r.columns.find((c) => c.name === name)?.ident ?? name}`;
  const tenantLine = r.tenant ? [`    let tenant = ${hooks.tenant}(&request).await?;`] : [];
  const userLine = (required: boolean) =>
    r.ownedBy
      ? required
        ? [`    let user = wire::require_user(${hooks.user}(&request).await?)?;`]
        : [`    let user = ${hooks.user}(&request).await?;`]
      : [];
  const visibleArgs = r.tenant ? 'tenant' : '';
  const find = [
    `    let key = wire::route_key(&request, PARAMETER)?;`,
    ...tenantLine,
    ...userLine(false),
  ];
  const lookup = (binding: string, eager: boolean) => [
    `    let mut query = visible(${visibleArgs});`,
    `    query = query.filter(${R}::id.eq(key));`,
    ...(eager ? r.eagerLoad.map((rel) => `    query = query.with(${R}::${rel.field});`) : []),
    `    let ${binding} = query.first().await?.ok_or_else(wire::not_found)?;`,
  ];
  const owned = (binding: string) => (r.ownedBy ? [`    wire::ensure_owned(${binding}.${r.columns.find((c) => c.name === r.ownedBy)!.ident}, user)?;`] : []);
  const validateTenant = r.tenant ? 'Some(tenant)' : 'None';

  const visible = [
    `/// The rows this API can see${r.softDeletes ? ': not soft-deleted' : ''}${r.tenant ? `${r.softDeletes ? ',' : ':'} in the current tenant` : ''}.`,
    `fn visible(${r.tenant ? 'tenant: u64' : ''}) -> Builder<${R}> {`,
    ...(r.softDeletes || r.tenant
      ? [
          `    let mut query = ${R}::query();`,
          ...(r.softDeletes ? [`    query = query.filter(${R}::deleted_at.is_null());`] : []),
          ...(r.tenant ? [`    query = query.filter(${col(r.tenant)}.eq(tenant));`] : []),
          '    query',
        ]
      : [`    ${R}::query()`]),
    '}',
  ];

  const index = [
    `/// \`GET /api${r.path}\``,
    'pub async fn index(request: Request) -> laravel::Result<Json<Value>> {',
    ...tenantLine,
    ...userLine(true),
    '    let page = wire::page_number(&request);',
    `    let mut query = visible(${visibleArgs});`,
    ...(r.ownedBy ? [`    query = query.filter(${col(r.ownedBy)}.eq(user));`] : []),
    '    let total = query.count().await?;',
    ...(r.sort ? [`    query = query.order_by(${R}::${r.sort.column}${r.sort.descending ? '.desc()' : ''});`] : []),
    ...r.eagerLoad.map((rel) => `    query = query.with(${R}::${rel.field});`),
    '    query = query.limit(PER_PAGE).offset((page - 1).saturating_mul(PER_PAGE));',
    '    let rows = query.get().await?;',
    '    let data = rows.iter().map(|row| Value::Object(resource(row))).collect();',
    '    Ok(wire::page_envelope(&request, data, total, PER_PAGE, page))',
    '}',
  ];
  const show = [
    `/// \`GET /api${r.path}/{${r.param}}\``,
    'pub async fn show(request: Request) -> laravel::Result<Json<Value>> {',
    ...find,
    ...lookup('record', true),
    ...owned('record'),
    '    Ok(wire::wrap(resource(&record)))',
    '}',
  ];
  const managed = [
    ...(r.tenant ? [`    create = create.${r.columns.find((c) => c.name === r.tenant)!.ident}(tenant);`] : []),
    ...(r.ownedBy ? [`    create = create.${r.columns.find((c) => c.name === r.ownedBy)!.ident}(user);`] : []),
  ];
  const store = [
    `/// \`POST /api${r.path}\``,
    'pub async fn store(request: Request) -> laravel::Result<(StatusCode, Json<Value>)> {',
    ...tenantLine,
    ...userLine(true),
    `    let input: Store${R} = wire::validate(&request, ${validateTenant}).await?;`,
    `    let ${managed.length > 0 ? 'mut ' : ''}create = ${R}::create().fill(input);`,
    ...managed,
    '    let created = create.await?;',
    `    let record = ${R}::find_or_fail(created.id).await?;`,
    '    Ok((StatusCode::CREATED, wire::wrap(resource(&record))))',
    '}',
  ];
  const update = [
    `/// \`PUT\` and \`PATCH /api${r.path}/{${r.param}}\`: a partial update.`,
    'pub async fn update(request: Request) -> laravel::Result<Json<Value>> {',
    ...find,
    ...lookup('mut record', false),
    `    let input: Update${R} = wire::validate(&request, ${validateTenant}).await?;`,
    ...owned('record'),
    '    record.update().fill(input).await?;',
    `    let record = ${R}::find_or_fail(key).await?;`,
    '    Ok(wire::wrap(resource(&record)))',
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
    `    Ok(Json(json!({ "message": ${str(`${R} deleted.`)} })))`,
    '}',
  ];
  const writes = r.writes === 'open';
  const actions = [index, show, ...(writes ? [store, update, destroy] : [])].map((a) => a.join('\n'));

  const imports = new Set([
    'laravel::db::Builder',
    'laravel::prelude::*',
    'serde_json::Value',
    `crate::models::${R}`,
    'crate::udo::runtime as wire',
  ]);
  if (writes) imports.add('serde_json::json');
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
    param: r.param,
    visible: visible.join('\n'),
    actions: actions.join('\n\n'),
  });
}

export function renderHandlersExtension(doc: RustResource['doc'], config?: ProjectConfig): string {
  const r = describe(doc, config);
  return render('handlers-extension', { resource: r.resource, module: r.module, writes: r.writes });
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
  return lines;
}
