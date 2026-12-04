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
      // The resource knows the project's tenancy, which pivotWrites is not handed here.
      return rel ? { write: { ...write, syncTenantKey: r.syncTenantKey }, rel, name: write.pascal, snake: rel.field } : null;
    })
    .filter((w): w is RustPivotWrite => w !== null);
}

export function rustPayloadWrites(r: RustResource): RustPivotWrite[] {
  return offersWrites(r.doc) && !r.requestCustom ? rustPivotWrites(r).filter((w) => w.write.payload) : [];
}

export function rustEndpointWrites(r: RustResource): RustPivotWrite[] {
  return r.controllerCustom ? [] : rustPivotWrites(r).filter((w) => w.write.endpoint);
}

/**
 * The lines that lock `record`'s row in a relation write's transaction `tx`, so two relation
 * writes of one row run one after the other (docs/WIRE.md 5.4). `wire` is the runtime's path.
 */
export function lockLines(r: RustResource, indent: string, record: string, wire: string): string[] {
  return [`${indent}${wire}::lock_for_relations(tx, ${str(r.table)}, ${record}.id).await?;`];
}

/**
 * The attach of `links` (Laravel's syncWithoutDetaching, WIRE 5.4): each id not yet linked is
 * attached with its values, and a linked one's pivot values are set to the ones sent. A
 * repeated id counts once.
 */
export function attachLines(w: RustPivotWrite, indent: string, record: string): string[] {
  const i = indent;
  return [
    // The ids linked so far, each attach added: a repeated id counts once (WIRE 5.4).
    `${i}let rows = ${record}.${w.snake}().query().get().await?;`,
    `${i}let mut linked: Vec<u64> = rows.iter().map(|row| row.id).collect();`,
    `${i}for link in links {`,
    ...(w.write.items
      ? [
          `${i}    let (id, values) = link;`,
          `${i}    if linked.contains(&id) {`,
          `${i}        ${record}.${w.snake}().update_join_row(id, values).await?;`,
          `${i}    } else {`,
          `${i}        ${record}.${w.snake}().attach((id, values)).await?;`,
          `${i}        linked.push(id);`,
          `${i}    }`,
        ]
      : [
          `${i}    if !linked.contains(&link) {`,
          `${i}        ${record}.${w.snake}().attach(link).await?;`,
          `${i}        linked.push(link);`,
          `${i}    }`,
        ]),
    `${i}}`,
  ];
}

/** Whether a sync of `w` replaces only the current tenant's links: from a resource outside tenancy (WIRE 5.4). */
export const syncsInTenant = (w: RustPivotWrite): boolean => w.write.syncTenantKey !== null;

/**
 * A relation write's sync of `links` (WIRE 5.4): `sync` itself, except that only the links the
 * caller can see are replaced: for an `OWNED` related model the user's, and from a resource
 * outside tenancy (`syncsInTenant`), for a `TENANTED` one the current tenant's (`tenant`, an
 * `Option<u64>`). Those linked rows not sent are detached, then the ones sent attached, so
 * another user's, or another tenant's, link is neither seen nor removed.
 */
export function syncLines(w: RustPivotWrite, indent: string, record: string, user: string, wire: string, tenant = 'tenant'): string[] {
  const i = indent;
  const M = w.rel.model;
  const inTenant = syncsInTenant(w);
  return [
    inTenant ? `${i}if ${M}::OWNED || ${M}::TENANTED {` : `${i}if ${M}::OWNED {`,
    ...(inTenant
      ? [
          `${i}    let rows = ${wire}::tenant_rows(${record}.${w.snake}().query(), ${tenant});`,
          `${i}    let own = ${wire}::own(rows, ${user}).get().await?;`,
        ]
      : [`${i}    let own = ${wire}::own(${record}.${w.snake}().query(), ${user}).get().await?;`]),
    ...(w.write.items
      ? [
          `${i}    let sent: Vec<u64> = links.iter().map(|(id, _)| *id).collect();`,
          `${i}    let gone: Vec<u64> = own.iter().map(|row| row.id).filter(|id| !sent.contains(id)).collect();`,
        ]
      : [`${i}    let gone: Vec<u64> = own.iter().map(|row| row.id).filter(|id| !links.contains(id)).collect();`]),
    `${i}    ${record}.${w.snake}().detach(gone).await?;`,
    ...attachLines(w, `${i}    `, record),
    `${i}} else {`,
    `${i}    ${record}.${w.snake}().sync(links).await?;`,
    `${i}}`,
  ];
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
 * Whether a related id is read in the current tenant, as Rust code: always under tenancy with
 * parent validation; outside tenancy, with the project's tenant key and parent validation on,
 * whenever the related model is tenant-scoped (`TenantScope::TENANTED`), so a write from outside
 * tenancy never links another tenant's row; else never.
 */
export function relatedInTenant(r: RustResource, w: RustPivotWrite): string {
  if (r.scopeParents) return 'true';
  return r.relatedTenantKey !== null ? `${w.rel.model}::TENANTED` : 'false';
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
    // `M::TENANTED` reads the trait's constant (the rule's, and an outside-tenancy payload sync's).
    if (relatedInTenant(r, w).endsWith('::TENANTED') || (payloadNames.has(w.write.relation) && syncsInTenant(w))) {
      imports.add('crate::udo::runtime::TenantScope');
    }
    items.push(
      [
        ...(r.scopeParents || r.relatedTenantKey !== null
          ? [
              `/// Each id of \`${w.write.relation}\` must name a \`${M}\` row of the current tenant that is not soft-deleted`,
              ...(r.scopeParents
                ? ['/// (seen through `TenantScope`), and, when its resource is `ownedBy`, one the current user owns.']
                : [
                    `/// (seen through \`TenantScope\`) when \`${M}\` is tenant-scoped, else a row of its table, read directly;`,
                    '/// and, when its resource is `ownedBy`, one the current user owns.',
                  ]),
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
        `        runtime::exists_related(field, find, ${relatedInTenant(r, w)}).await`,
        '    }',
        '}',
      ].join('\n'),
    );
  }
  if (payload.length > 0) {
    const R = r.resource;
    const payloadInTenant = payload.some(syncsInTenant);
    imports.add(`crate::models::${R}`);
    imports.add('laravel::db::AnyTransaction');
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
        "    /// detaches every row (every one of `user`'s own, when the related model is `OWNED`). Run",
        '    /// it in the transaction `tx` that writes the row, which it locks first.',
        ...(payloadInTenant
          ? ["    /// Outside tenancy, of a `TENANTED` related model only `tenant`'s links are replaced."]
          : []),
        ...(() => {
          const params = ['self', "tx: &mut AnyTransaction<'_>", `record: &${R}`, 'user: Option<u64>', ...(payloadInTenant ? ['tenant: Option<u64>'] : [])];
          const line = `    pub async fn write(${params.join(', ')}) -> laravel::Result<()> {`;
          // rustfmt puts each parameter on its own line once the signature is too long.
          return line.length <= MAX_WIDTH ? [line] : ['    pub async fn write(', ...params.map((p) => `        ${p},`), '    ) -> laravel::Result<()> {'];
        })(),
        ...(payload.length === 1
          ? [`        let Sometimes::Present(list) = self.${payload[0]!.write.payloadKey} else {`, '            return Ok(());', '        };']
          : [
              ...(() => {
                const missing = payload.map((w) => `matches!(self.${w.write.payloadKey}, Sometimes::Missing)`);
                const line = `        if ${missing.join(' && ')} {`;
                // rustfmt breaks a long condition before each `&&`, the brace on its own line.
                return line.length <= MAX_WIDTH
                  ? [line]
                  : [`        if ${missing[0]}`, ...missing.slice(1).map((m) => `            && ${m}`), '        {'];
              })(),
              '            return Ok(());',
              '        }',
            ]),
        ...lockLines(r, '        ', 'record', 'runtime'),
        ...payload.flatMap((w) =>
          payload.length === 1
            ? [`        let links = ${w.write.items ? `${linksFn(w)}(list)` : 'list'};`, ...syncLines(w, '        ', 'record', 'user', 'runtime')]
            : [
                `        if let Sometimes::Present(list) = self.${w.write.payloadKey} {`,
                `            let links = ${w.write.items ? `${linksFn(w)}(list)` : 'list'};`,
                ...syncLines(w, '            ', 'record', 'user', 'runtime'),
                '        }',
              ],
        ),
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
