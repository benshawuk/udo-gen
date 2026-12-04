import { offersWrites } from '../../utils/doc.js';
import { pivotWrites, type PivotWrite } from '../pivot-writes.js';
import { describeColumn, rustType, typeMessage, type RustColumn, type RustRelation, type RustResource } from './describe.js';
import { attribute, CALL_WIDTH, letClosure, MAX_WIDTH, str } from './syntax.js';

/**
 * The laravel-rust side of relation writes (docs/WIRE.md section 5.4): the
 * item and body inputs with their rules, each relation's links, the store and
 * update inputs' relation fields, the sync, attach and detach handlers and
 * their routes.
 */

export interface RustPivotWrite {
  write: PivotWrite;
  rel: RustRelation;
  /** `Labels`: the prefix of the relation's type names. */
  name: string;
  /** `labels`: the prefix of its function names. */
  snake: string;
}

export function rustPivotWrites(r: RustResource): RustPivotWrite[] {
  return pivotWrites(r.doc)
    .map((write) => {
      const rel = r.relations.find((candidate) => candidate.key === write.relation && candidate.kind === 'belongsToMany');
      return rel ? { write, rel, name: write.pascal, snake: rel.field } : null;
    })
    .filter((w): w is RustPivotWrite => w !== null);
}

export function rustPayloadWrites(r: RustResource): RustPivotWrite[] {
  return offersWrites(r.doc) && !r.requestCustom ? rustPivotWrites(r).filter((w) => w.write.payload) : [];
}

export function rustEndpointWrites(r: RustResource): RustPivotWrite[] {
  return r.controllerCustom ? [] : rustPivotWrites(r).filter((w) => w.write.endpoint);
}

export const itemType = (w: RustPivotWrite) => `${w.name}Item`;
export const itemsBody = (w: RustPivotWrite) => `${w.name}Items`;
export const idsBody = (w: RustPivotWrite) => `${w.name}Ids`;
export const idRule = (w: RustPivotWrite) => `${w.name}IdExists`;
export const linksFn = (w: RustPivotWrite) => `${w.snake}_links`;
export const relationsType = (r: RustResource) => `${r.resource}Relations`;

/** A pivot column as an item field: the column's type and rules, an enum as text checked by `one_of`. */
export function pivotColumn(r: RustResource, name: string, field: RustColumn['udo']): RustColumn {
  const column = describeColumn(r.resource, name, field, new Set());
  if (!column.enumType) return column;
  const { base, imports } = rustType(field.type);
  return {
    ...column,
    enumType: undefined,
    base,
    inputBase: base,
    rust: column.nullable ? `Option<${base}>` : base,
    inputRust: column.nullable ? `Option<${base}>` : base,
    invalid: typeMessage(field),
    imports,
    inputImports: imports,
  };
}

/**
 * The rule one related id is checked by: through the related model in the tenant, or on its table
 * directly, and either way only among the current user's rows when the related model is owned.
 */
function existsRule(_r: RustResource, w: RustPivotWrite): string {
  return idRule(w);
}

const ARRAY = '"The :attribute field must be an array."';
const INTEGER = '"The :attribute field must be an integer."';

/** The validate attribute of a list of ids: present or sometimes, each an integer that exists. */
function idsAttribute(r: RustResource, w: RustPivotWrite, present: boolean): string[] {
  return attribute('    ', 'validate', [
    ...(present ? ['present'] : []),
    `each(${existsRule(r, w)}).invalid(${INTEGER})`,
    `invalid = ${ARRAY}`,
  ]);
}

/** The store and update inputs' relation fields, after their columns. */
export function payloadInputFields(r: RustResource): string[] {
  return rustPayloadWrites(r).flatMap((w) => [
    '    #[fill(skip)]',
    ...(w.write.items ? attribute('    ', 'validate', [`invalid = ${ARRAY}`]) : idsAttribute(r, w, false)),
    `    pub ${w.write.payloadKey}: Sometimes<Vec<${w.write.items ? itemType(w) : 'u64'}>>,`,
  ]);
}

/**
 * The input module's relation write items: per item relation its item input and links; per
 * endpoint relation its bodies; the tenant rules; and the store and update inputs' relations.
 * `itemField` lays out one pivot column of an item as the inputs lay out a column.
 */
export function relationInputItems(
  r: RustResource,
  imports: Set<string>,
  itemField: (c: RustColumn, required: boolean) => string[],
): string[] {
  const endpointNames = new Set(rustEndpointWrites(r).map((w) => w.write.relation));
  const payload = rustPayloadWrites(r);
  const payloadNames = new Set(payload.map((w) => w.write.relation));
  const writes = rustPivotWrites(r).filter((w) => endpointNames.has(w.write.relation) || payloadNames.has(w.write.relation));
  const endpoint = writes.filter((w) => endpointNames.has(w.write.relation));
  const items: string[] = [];
  for (const w of writes) {
    if (w.write.items) {
      const join = w.rel.joinRow!.name;
      imports.add(`crate::models::${join}`);
      imports.add(`crate::models::${join}Values`);
      const fields = w.write.columns.map((wc) => {
        const c = pivotColumn(r, wc.name, wc.field);
        c.inputImports.forEach((i) => imports.add(i));
        return itemField(c, wc.field.required === true);
      });
      items.push(
        [
          `/// One item of a \`${w.write.relation}\` write: a \`${w.rel.model}\`'s id and the pivot values to store with it.`,
          '#[derive(Clone)]',
          `#[laravel::input(fills = ${join})]`,
          '#[validate(anyone)]',
          `pub struct ${itemType(w)} {`,
          '    #[fill(skip)]',
          ...attribute('    ', 'validate', ['required', existsRule(r, w), `invalid = ${INTEGER}`]),
          '    pub id: u64,',
          ...fields.flat(),
          '}',
        ].join('\n'),
        [
          `/// Each item's id with the pivot values it sends; a repeated id keeps its last item.`,
          `pub fn ${linksFn(w)}(items: Vec<${itemType(w)}>) -> Vec<(u64, ${join}Values)> {`,
          '    let mut links: Vec<(u64, ' + join + 'Values)> = Vec::with_capacity(items.len());',
          '    for item in items {',
          '        let id = item.id;',
          '        links.retain(|(key, _)| *key != id);',
          `        links.push((id, ${join}::values().fill(item)));`,
          '    }',
          '    links',
          '}',
        ].join('\n'),
      );
    }
    if (endpoint.includes(w)) {
      const path = `/api${r.path}/{${r.param}}/${w.write.segment}`;
      if (w.write.items) {
        items.push(
          [
            `/// The body of \`PUT\` and \`POST ${path}\`.`,
            '#[laravel::input]',
            '#[validate(anyone)]',
            `pub struct ${itemsBody(w)} {`,
            ...attribute('    ', 'validate', ['present', `invalid = ${ARRAY}`]),
            `    pub items: Vec<${itemType(w)}>,`,
            '}',
          ].join('\n'),
          wireInput(itemsBody(w), ['items', 'items.*.id', ...w.write.columns.map((c) => `items.*.${c.name}`)]),
        );
      }
      items.push(
        [
          `/// The body of \`${w.write.items ? 'DELETE' : 'PUT`, `POST` and `DELETE'} ${path}\`.`,
          '#[laravel::input]',
          '#[validate(anyone)]',
          `pub struct ${idsBody(w)} {`,
          ...idsAttribute(r, w, true),
          '    pub ids: Vec<u64>,',
          '}',
        ].join('\n'),
        wireInput(idsBody(w), ['ids', 'ids.*']),
      );
    }
    imports.add(`crate::models::${w.rel.model}`);
    ['Field', 'RuleError', 'ValidationRule'].forEach((n) => imports.add(`laravel::validation::${n}`));
    const M = w.rel.model;
    items.push(
      [
        ...(r.scopeParents
          ? [
              `/// Each id of \`${w.write.relation}\` must name a \`${M}\` row of the current tenant that is not soft-deleted`,
              '/// (seen through `TenantScope`), and, when its resource is `ownedBy`, one the current user owns.',
              '/// It fails closed: validate with `runtime::validate_as`.',
            ]
          : [
              `/// Each id of \`${w.write.relation}\` must name a row of the \`${M}\` table, read directly, and, when its`,
              '/// resource is `ownedBy`, one the current user owns. It fails closed: validate with',
              '/// `runtime::validate_as`.',
            ]),
        `pub struct ${idRule(w)};`,
        '',
        `impl ValidationRule for ${idRule(w)} {`,
        "    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {",
        ...letClosure('        ', 'find', 'key: u64', `${M}::query()`, `filter(${M}::id.eq(key))`),
        `        runtime::exists_related(field, find, ${r.scopeParents}).await`,
        '    }',
        '}',
      ].join('\n'),
    );
  }
  if (payload.length > 0) {
    const R = r.resource;
    imports.add(`crate::models::${R}`);
    const fields = payload.map((w) => `    ${w.write.payloadKey}: Sometimes<Vec<${w.write.items ? itemType(w) : 'u64'}>>,`);
    const take = (input: string) =>
      [
        `impl ${input}${R} {`,
        '    /// The relations the body writes, taken out of the input before it fills the row.',
        `    pub fn take_relations(&mut self) -> ${relationsType(r)} {`,
        `        ${relationsType(r)} {`,
        ...payload.map((w) => `            ${w.write.payloadKey}: std::mem::replace(&mut self.${w.write.payloadKey}, Sometimes::Missing),`),
        '        }',
        '    }',
        '}',
      ].join('\n');
    items.push(
      [
        `/// The relations a ${R} store or update body names (udo-gen docs/WIRE.md section 5.4).`,
        '#[derive(Clone)]',
        `pub struct ${relationsType(r)} {`,
        ...fields,
        '}',
        '',
        `impl ${relationsType(r)} {`,
        "    /// Syncs each relation the body names: absent, a relation is left alone; an empty list",
        '    /// detaches every row. Run it in the transaction that writes the row.',
        `    pub async fn write(self, record: &${R}) -> laravel::Result<()> {`,
        ...payload.flatMap((w) => [
          `        if let Sometimes::Present(list) = self.${w.write.payloadKey} {`,
          `            record.${w.snake}().sync(${w.write.items ? `${linksFn(w)}(list)` : 'list'}).await?;`,
          '        }',
        ]),
        '        Ok(())',
        '    }',
        '}',
      ].join('\n'),
      take('Store'),
      take('Update'),
    );
  }
  return items;
}

/** A body's `WireInput`: its 422 keys in Laravel's rule order (docs/WIRE.md 5.4). */
function wireInput(type: string, rules: string[]): string {
  return [`impl runtime::WireInput for ${type} {`, '    fn position(field: &str) -> usize {', ...rulePositionCall('        ', rules), '    }', '}'].join('\n');
}

/** `runtime::rule_position(field, &[...])` as rustfmt lays it out: one line, or one rule a line. */
export function rulePositionCall(indent: string, rules: string[]): string[] {
  const array = `[${rules.map(str).join(', ')}]`;
  const line = `${indent}runtime::rule_position(field, &${array})`;
  // rustfmt's array_width and fn_call_width are both 60% of max_width (72).
  if (line.length <= MAX_WIDTH && array.length <= CALL_WIDTH && `field, &${array}`.length <= CALL_WIDTH) return [line];
  return [
    `${indent}runtime::rule_position(`,
    `${indent}    field,`,
    `${indent}    &[`,
    ...rules.map((rule) => `${indent}        ${str(rule)},`),
    `${indent}    ],`,
    `${indent})`,
  ];
}

/** The rule keys of a store or update input in Laravel's order: the columns, then each relation's keys. */
export function payloadRuleOrder(r: RustResource, columns: string[]): string[] {
  const order = [...columns];
  for (const w of rustPayloadWrites(r)) {
    const key = w.write.payloadKey;
    order.push(key, ...(w.write.items ? [`${key}.*.id`, ...w.write.columns.map((c) => `${key}.*.${c.name}`)] : [`${key}.*`]));
  }
  return order;
}
