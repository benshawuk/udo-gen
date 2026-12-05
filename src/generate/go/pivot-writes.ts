import { offersWrites } from '../../utils/doc.js';
import { pivotWrites, type PivotWrite } from '../pivot-writes.js';
import { alignFields, goString } from './names.js';
import type { GoField, GoRelation, GoResource } from './resource.js';

/**
 * The laravel-go side of relation writes (docs/WIRE.md section 5.4): the
 * item and body structs with their rules (forms_udo.go), each relation's
 * links, the store and update forms' relation fields, and the sync, attach
 * and detach actions with the routes that reach them ({pkg}_udo.go).
 */

export interface GoPivotWrite {
  write: PivotWrite;
  rel: GoRelation;
  /** `Labels`: the prefix of the relation's Go names in the handler package. */
  name: string;
}

/** The relation writes this resource can generate: each needs its relation declared on the model. */
export function goPivotWrites(r: GoResource): GoPivotWrite[] {
  return pivotWrites(r.doc)
    .map((write) => {
      const rel = r.relations.find((candidate) => candidate.key === write.relation && candidate.pivot);
      // The resource knows the project's tenancy, which pivotWrites is not handed here.
      return rel ? { write: { ...write, syncTenantKey: r.syncTenantKey }, rel, name: write.pascal } : null;
    })
    .filter((w): w is GoPivotWrite => w !== null);
}

/** The relations written from the store and update bodies. */
export function goPayloadWrites(r: GoResource): GoPivotWrite[] {
  return offersWrites(r.doc) ? goPivotWrites(r).filter((w) => w.write.payload) : [];
}

/** The relations with their own sync, attach and detach endpoints. */
export function goEndpointWrites(r: GoResource): GoPivotWrite[] {
  return r.doc.controller === 'custom' ? [] : goPivotWrites(r).filter((w) => w.write.endpoint);
}

/** Relation writes the UDO asks for but the model cannot carry yet (its related model has no Go model). */
export function goSkippedWrites(r: GoResource): string[] {
  const done = new Set(goPivotWrites(r).map((w) => w.write.relation));
  return pivotWrites(r.doc)
    .filter((w) => !done.has(w.relation))
    .map((w) => `${r.resource}.${w.relation}: no relation writes until its relation is declared (generate the ${w.spec.model} UDO, then run \`udo gen\` on ${r.resource} again)`);
}

export const itemType = (w: GoPivotWrite) => `${w.name}Item`;
/** The relation's join table, a `udogen.Pivot` declared in {pkg}_udo.go. */
export const pivotVar = (w: GoPivotWrite) => `udo${w.name}Pivot`;
export const itemsBody = (w: GoPivotWrite) => `${w.name}Items`;
export const idsBody = (w: GoPivotWrite) => `${w.name}IDs`;
export const linksFunc = (w: GoPivotWrite) => `${w.name.charAt(0).toLowerCase()}${w.name.slice(1)}Links`;

/**
 * The tenant key a related id is read in (InTenant): this resource's own under tenancy with
 * parent validation, else the project's when this resource is outside tenancy and the related
 * model is tenant-scoped (its table has the key), so a write from outside tenancy never links
 * another tenant's row; null when the related table is read directly.
 */
export function relatedTenant(r: GoResource, w: GoPivotWrite): string | null {
  if (r.scopeParents) return r.tenant;
  const key = r.relatedTenantKey;
  return key !== null && r.models.get(w.rel.model)?.columns.has(key) ? key : null;
}

/**
 * The existence rule for one related id: in the current tenant (see relatedTenant), or on the
 * related table directly (soft-deleted rows included, as Laravel's exists rule reads it), and
 * either way only among the current user's rows when the related model is owned. It reads
 * `user`, and in a tenant `tenant`: see `userLine`.
 */
export function existsRule(r: GoResource, w: GoPivotWrite): string {
  const base = `udogen.ExistsRelated[models.${w.rel.model}](${goString(w.rel.table)}, user)`;
  const tenant = relatedTenant(r, w);
  return tenant !== null ? `${base}.InTenant(${goString(tenant)}, tenant)` : base;
}

/**
 * The line that gives a handler or Rules method the current user, as a function the runtime
 * calls only for an owned related model (udogen.ExistsRelated, Sync, OwnRowsOf): a relation to a
 * model that is not owned never reads the user, so a project without authentication serves it.
 * The guest check belongs in hooks.CurrentUser, not here: a hook may know the user some other
 * way than Laravel Go's auth (a header, a token), and an `auth.ID(r) == ""` check here would
 * make every such user a guest. A hooks.go scaffolded before the hook had the check is fixed
 * by hand (README, "Upgrading").
 */
export const userLine = '\tuser := func() (int64, bool) { return hooks.CurrentUser(r) }';

/** Laravel's rule order for a form's errors, as WIRE 8.5 and 5.4 order them: the fields, then each relation's keys. */
export function ruleOrder(fieldNames: string[], writes: { key: string; w: GoPivotWrite }[]): string[] {
  const order = [...fieldNames];
  for (const { key, w } of writes) {
    order.push(key);
    if (w.write.items) order.push(`${key}.*.id`, ...w.write.columns.map((c) => `${key}.*.${c.name}`));
    else order.push(`${key}.*`);
  }
  return order;
}

/** The Go lines of one item column's value: set only when the item sends it. */
function itemValue(c: GoField, required: boolean): string[] {
  const key = goString(c.name);
  if (required) return [`\t\tvalues[${key}] = ${c.type.toModel(`item.${c.go}`)}`];
  const identity = c.type.toModel('x') === '*x';
  return [
    `\t\tif v, ok := item.${c.go}.Get(); ok {`,
    ...(identity
      ? [`\t\t\tvalues[${key}] = udogen.Deref(v)`]
      : [`\t\t\tvalues[${key}] = nil`, '\t\t\tif v != nil {', `\t\t\t\tvalues[${key}] = ${c.type.toModel('v')}`, '\t\t\t}']),
    '\t\t}',
  ];
}

/**
 * The forms_udo.go items of the relation writes: per relation written as
 * items, the item struct with its rules and the links it makes; per endpoint
 * relation, its two bodies. `fieldRules` gives an item column's rules (the
 * column's lead and type rules, as a field's), `formType` its Go type.
 */
export function relationFormItems(
  r: GoResource,
  imports: Set<string>,
  fieldRules: (f: GoField, update: boolean) => { rules: string[]; usesTenant: boolean },
  formType: (f: GoField, update: boolean) => string,
): string[] {
  const writes = goPivotWrites(r).filter((w) => (w.write.payload && offersWrites(r.doc)) || (w.write.endpoint && r.doc.controller !== 'custom'));
  const L: string[] = [];
  const tenantLine = () => {
    imports.add(`${r.module}/udogen/hooks`);
    return '\ttenant, _ := hooks.CurrentTenant(r)';
  };
  const userOf = () => {
    imports.add(`${r.module}/udogen/hooks`);
    return userLine;
  };
  for (const w of writes) {
    const exists = existsRule(r, w);
    const scoped = relatedTenant(r, w) !== null;
    imports.add('go.laravel.com/validation/rule');
    imports.add(`${r.module}/udogen`);
    imports.add(`${r.module}/models`);
    if (w.write.items) {
      imports.add('go.laravel.com/db');
      const columns = w.rel.pivot!.columns.filter((c) => w.write.columns.some((wc) => wc.name === c.name));
      const required = (c: GoField) => c.field.required === true;
      L.push(`// ${itemType(w)} is one item of a ${w.write.relation} write: a ${w.rel.model}'s id and the`);
      L.push('// pivot values to store with it (docs/WIRE.md section 5.4).');
      L.push(`type ${itemType(w)} struct {`);
      L.push(
        ...alignFields(
          [
            { name: 'ID', type: '*int64', tag: 'json:"id"' },
            ...columns.map((c) => {
              if (c.type.formImport) imports.add(c.type.formImport);
              return { name: c.go, type: formType(c, !required(c)), tag: `json:"${c.name}"` };
            }),
          ],
          '\t',
        ),
      );
      L.push('}');
      L.push('');
      L.push('// Rules are the rules of an item: its id, then each pivot column as a field of its type.');
      L.push(`func (f *${itemType(w)}) Rules(r *web.Request) (validation.Rules, error) {`);
      const sets = columns.map((c) => ({ c, set: fieldRules(c, !required(c)) }));
      if (scoped || sets.some((s) => s.set.usesTenant)) L.push(tenantLine());
      L.push(userOf());
      L.push('');
      L.push('\treturn validation.For(f,');
      L.push(`\t\trule.Field(&f.ID, rule.Required, ${exists}),`);
      for (const { c, set } of sets) {
        for (const rl of set.rules) if (rl.startsWith('udogen.')) imports.add(`${r.module}/udogen`);
        if (set.rules.length > 0) L.push(`\t\trule.Field(&f.${c.go}, ${set.rules.join(', ')}),`);
      }
      L.push('\t), nil');
      L.push('}');
      L.push('');
      L.push(`// ${linksFunc(w)} maps each item's id to the pivot values it sends; a repeated id`);
      L.push('// keeps its last item.');
      L.push(`func ${linksFunc(w)}(items []${itemType(w)}) map[int64]db.Values {`);
      L.push('\tlinks := map[int64]db.Values{}');
      L.push('\tfor _, item := range items {');
      L.push('\t\tvalues := db.Values{}');
      for (const c of columns) {
        const lines = itemValue(c, required(c));
        if (lines.some((l) => l.includes('udogen.'))) imports.add(`${r.module}/udogen`);
        L.push(...lines);
      }
      L.push('\t\tlinks[*item.ID] = values');
      L.push('\t}');
      L.push('');
      L.push('\treturn links');
      L.push('}');
      L.push('');
    }
    if (!w.write.endpoint || r.doc.controller === 'custom') continue;
    const path = `/api/${r.routePath}/{${r.routeParam}}/${w.write.segment}`;
    const lists: { type: string; field: string; json: string; elem: string; what: string }[] = [
      ...(w.write.items ? [{ type: itemsBody(w), field: 'Items', json: 'items', elem: itemType(w), what: `PUT and POST ${path}` }] : []),
      {
        type: idsBody(w),
        field: 'IDs',
        json: 'ids',
        elem: 'int64',
        what: w.write.items ? `DELETE ${path}` : `PUT, POST and DELETE ${path}`,
      },
    ];
    for (const list of lists) {
      L.push(`// ${list.type} is the body of ${list.what} (docs/WIRE.md section 5.4).`);
      L.push(`type ${list.type} struct {`);
      L.push(`\t${list.field} []${list.elem} \`json:"${list.json}"\``);
      L.push('}');
      L.push('');
      L.push(`// Rules: the list is present and a list${list.elem === 'int64' ? ', and each id an integer that exists' : ''}.`);
      L.push(`func (f *${list.type}) Rules(r *web.Request) (validation.Rules, error) {`);
      if (list.elem === 'int64') {
        if (scoped) L.push(tenantLine());
        L.push(userOf());
      } else L.push('\t_ = r');
      L.push('');
      L.push('\treturn validation.For(f,');
      const each = list.elem === 'int64' ? `, rule.Each(${exists}).Invalid("The :attribute field must be an integer.")` : '';
      L.push(`\t\trule.Field(&f.${list.field}, rule.Present${each}).Invalid("The :attribute field must be an array."),`);
      L.push('\t), nil');
      L.push('}');
      L.push('');
    }
  }
  return L;
}

/** A store or update form's relation fields (docs/WIRE.md 5.4), after its column fields. */
export function payloadFields(r: GoResource): { name: string; type: string; tag: string }[] {
  return goPayloadWrites(r).map((w) => ({
    name: w.write.items ? w.name : `${w.name.replace(/s$/, '')}IDs`,
    type: `validation.Sometimes[[]${w.write.items ? itemType(w) : 'int64'}]`,
    tag: `json:"${w.write.payloadKey}"`,
  }));
}

/** The rule.Field lines of a form's relation fields: a list when sent, each id checked. */
export function payloadRuleLines(r: GoResource, imports: Set<string>): { lines: string[]; usesTenant: boolean; usesUser: boolean } {
  const fields = payloadFields(r);
  let usesTenant = false;
  let usesUser = false;
  const lines = goPayloadWrites(r).map((w, i) => {
    imports.add(`${r.module}/udogen`);
    const f = fields[i]!;
    let each = '';
    if (!w.write.items) {
      imports.add(`${r.module}/models`);
      const exists = existsRule(r, w);
      if (relatedTenant(r, w) !== null) usesTenant = true;
      usesUser = true;
      each = `, rule.Each(${exists}).Invalid("The :attribute field must be an integer.")`;
    }
    return `\t\trule.Field(&f.${f.name}, udogen.NotNull("array")${each}).Invalid("The :attribute field must be an array."),`;
  });
  return { lines, usesTenant, usesUser };
}

/**
 * A form's writeRelations method: syncs each relation the body names, inside the caller's
 * transaction, the row locked first; an owned related model's links are the user's own only.
 */
export function writeRelationsMethod(r: GoResource, type: string, imports: Set<string>): string[] {
  const writes = goPayloadWrites(r);
  if (writes.length === 0) return [];
  imports.add('context');
  imports.add(`${r.module}/udogen`);
  imports.add(`${r.module}/udogen/hooks`);
  const fields = payloadFields(r);
  const L = [
    '// writeRelations syncs each relation the body names (docs/WIRE.md section 5.4):',
    "// absent, a relation is left alone; an empty list detaches every row (every one",
    "// of the user's own, when the related model is owned). It locks the row first.",
    `func (f *${type}) writeRelations(ctx context.Context, r *web.Request, m *models.${r.resource}) error {`,
    `\tif ${writes.map((_, i) => `!f.${fields[i]!.name}.Present`).join(' && ')} {`,
    '\t\treturn nil',
    '\t}',
    userLine,
    ...(writes.some((w) => syncTenantColumn(w) !== null) ? ['\ttenant, hasTenant := hooks.CurrentTenant(r)'] : []),
    `\tif err := udogen.LockForRelations(ctx, ${goString(r.table)}, m.ID); err != nil {`,
    '\t\treturn err',
    '\t}',
  ];
  writes.forEach((w, i) => {
    const f = fields[i]!;
    const links = w.write.items ? `${linksFunc(w)}(list)` : 'udogen.Links(list)';
    L.push(`\tif list, ok := f.${f.name}.Get(); ok {`);
    L.push(`\t\tif err := ${syncCall(w, 'm', 'm.ID', links)}; err != nil {`);
    L.push('\t\t\treturn err');
    L.push('\t\t}');
    L.push('\t}');
  });
  L.push('');
  L.push('\treturn nil');
  L.push('}');
  L.push('');
  return L;
}

/**
 * The tenant column a sync replaces only the current tenant's links by: from a resource outside
 * tenancy, the project's tenant key when the related table has it (the column its answer and eager
 * load read in, WIRE 5.4); null otherwise, when every link the caller can see is the member's.
 */
export function syncTenantColumn(w: GoPivotWrite): string | null {
  return w.write.syncTenantKey !== null && w.rel.tenantColumn === w.write.syncTenantKey ? w.rel.tenantColumn : null;
}

/**
 * The call that syncs `links` to `record` (a pointer) with id `id`: udogen.Sync, or
 * udogen.SyncInTenant with the `tenant, hasTenant` the caller holds (see syncTenantColumn).
 */
export function syncCall(w: GoPivotWrite, record: string, id: string, links: string): string {
  const head = `[models.${w.rel.model}](ctx, ${record}, ${pivotVar(w)}, ${id}, ${goString(w.rel.table)}`;
  const tenant = syncTenantColumn(w);
  return tenant !== null
    ? `udogen.SyncInTenant${head}, ${goString(tenant)}, tenant, hasTenant, ${links}, user)`
    : `udogen.Sync${head}, ${links}, user)`;
}

/** The relations the resource writes, from its bodies or its endpoints, by key. */
export function writtenRelations(r: GoResource): string[] {
  return [...new Set([...goPayloadWrites(r), ...goEndpointWrites(r)].map((w) => w.write.relation))];
}

/** The `udogen.Pivot` of each relation the resource writes (from its bodies or endpoints), for {pkg}_udo.go. */
export function pivotVars(r: GoResource): string[] {
  const written = new Set(writtenRelations(r));
  return goPivotWrites(r)
    .filter((w) => written.has(w.write.relation))
    .flatMap((w) => {
      const p = w.rel.pivot!;
      return [
        `// ${pivotVar(w)} is the ${w.write.relation} relation's join table (docs/WIRE.md section 5.4).`,
        `var ${pivotVar(w)} = udogen.Pivot{Relation: ${goString(w.rel.loadName)}, Table: ${goString(pivotTable(w))}, ParentColumn: ${goString(p.parentColumn)}, RelatedColumn: ${goString(p.relatedColumn)}}`,
        '',
      ];
    });
}

/** The handler actions of the endpoint relations and their routes, for {pkg}_udo.go. */
export function relationActions(r: GoResource, imports: Set<string>, M: string): string[] {
  const writes = goEndpointWrites(r);
  if (writes.length === 0) return [];
  imports.add('context');
  const L: string[] = [];
  for (const w of writes) {
    const body = w.write.items ? itemsBody(w) : idsBody(w);
    const links = w.write.items ? `${linksFunc(w)}(form.Items)` : null;
    const load = goString(w.rel.loadName);
    const path = `/api/${r.routePath}/{${r.routeParam}}/${w.write.segment}`;
    const action = (fn: string, verb: string, what: string, form: string, write: string[], user = false) => {
      L.push(`// ${fn} answers ${verb} ${path}: ${what}`);
      L.push("// Answers the relation's rows in related id order (docs/WIRE.md section 5.4).");
      L.push(`func ${fn}(r *web.Request) *web.Response {`);
      L.push('\trow, fail := udoFind(r)');
      L.push('\tif fail != nil {');
      L.push('\t\treturn fail');
      L.push('\t}');
      if (user) L.push(userLine);
      if (user && syncTenantColumn(w) !== null) L.push('\ttenant, hasTenant := hooks.CurrentTenant(r)');
      L.push(`\tform, err := r.Validate[${form}]()`);
      L.push('\tif err != nil {');
      L.push(`\t\treturn udogen.InvalidIn(err, ${goString(form === idsBody(w) ? 'ids' : 'items')}, ${goString(w.write.items && form !== idsBody(w) ? 'items.*.id' : 'ids.*')}${w.write.items && form !== idsBody(w) ? `, ${w.write.columns.map((c) => goString(`items.*.${c.name}`)).join(', ')}` : ''})`);
      L.push('\t}');
      L.push('\tif err := db.TransactionWithAttempts(r, 5, func(ctx context.Context) error {');
      L.push(...write.map((l) => (l === '' ? '' : `\t\t${l}`)));
      L.push('\t}); err != nil {');
      L.push('\t\treturn udogen.Fail(err)');
      L.push('\t}');
      L.push('');
      L.push(`\treturn udo${w.name}(r, &row)`);
      L.push('}');
      L.push('');
    };
    const locked = [`if err := udogen.LockForRelations(ctx, ${goString(r.table)}, row.ID); err != nil {`, '\treturn err', '}'];
    action(
      `udoSync${w.name}`,
      'PUT',
      `the ${w.write.relation} become exactly the ones sent (the user's own, when the related model is owned${syncTenantColumn(w) !== null ? "; the current tenant's, outside tenancy" : ''}).`,
      body,
      [...locked, '', `return ${syncCall(w, '&row', 'row.ID', links ?? 'udogen.Links(form.IDs)')}`],
      true,
    );
    action(
      `udoAttach${w.name}`,
      'POST',
      `the ${w.write.relation} sent are added to the ones already there, whose pivot values are updated when sent.`,
      body,
      [...locked, '', `return udogen.Attach(ctx, &row, ${pivotVar(w)}, row.ID, ${links ?? 'udogen.Links(form.IDs)'})`],
    );
    action(`udoDetach${w.name}`, 'DELETE', `the ${w.write.relation} whose ids are sent are removed.`, idsBody(w), [
      ...locked,
      '',
      `_, err := model.Detach(ctx, &row, ${load}, form.IDs...)`,
      '',
      'return err',
    ]);
    // The answer: the relation as it now is, in related id order, its rows
    // filtered as the related model's scopes filter them in PHP.
    const B = `*model.Builder[models.${w.rel.model}]`;
    L.push(`// udo${w.name} answers {"data": [...]}: the ${w.write.relation} of row as they now are, in`);
    L.push('// related id order, each with its pivot (docs/WIRE.md sections 5.3 and 5.4), and of');
    L.push("// an owned related model only the user's own (udogen.OwnRowsOf).");
    L.push(`func udo${w.name}(r *web.Request, row *${M}) *web.Response {`);
    imports.add(`${r.module}/udogen/hooks`);
    if (w.rel.tenantColumn !== null) L.push('\ttenant, hasTenant := hooks.CurrentTenant(r)');
    L.push(userLine);
    L.push(`\tfresh, err := model.Query[${M}]().WithQuery(${load}, func(q ${B}) ${B} {`);
    L.push(`\t\tq = udogen.OwnRowsOf(q, ${goString(w.rel.table)}, user)`);
    if (w.rel.filterDeleted) L.push(`\t\tq = q.WhereNull(${goString(`${w.rel.table}.deleted_at`)})`);
    if (w.rel.tenantColumn !== null) {
      L.push('\t\tif !hasTenant {');
      L.push('\t\t\treturn q.WhereRaw("1 = 0")');
      L.push('\t\t}');
      L.push(`\t\tq = q.WhereEq(${goString(`${w.rel.table}.${w.rel.tenantColumn}`)}, tenant)`);
    }
    L.push('');
    L.push(`\t\treturn q.OrderBy(${goString(`${w.rel.table}.id`)})`);
    L.push(`\t}).WhereEq("id", row.ID).First(r)`);
    L.push('\tif err != nil {');
    L.push('\t\treturn udogen.Fail(err)');
    L.push('\t}');
    L.push('');
    L.push(`\treturn udogen.Item(http.StatusOK, udogen.Many(fresh.${w.rel.go}))`);
    L.push('}');
    L.push('');
  }
  return L;
}

/** The join table a relation writes, from its tag (or Laravel Go's default, both models' names in order). */
function pivotTable(w: GoPivotWrite): string {
  return w.write.spec.table;
}

/** The Override fields and route lines the endpoint relations add. */
export function relationRoutes(r: GoResource): { overrides: string[]; routes: string[] } {
  const writes = goEndpointWrites(r);
  const overrides: string[] = [];
  const routes: string[] = [];
  for (const w of writes) {
    overrides.push(`Sync${w.name}`, `Attach${w.name}`, `Detach${w.name}`);
    const path = goString(`/${r.routePath}/{${r.routeParam}}/${w.write.segment}`);
    routes.push(
      `\troute.Put(${path}, udoAction(&Override.Sync${w.name}, udoSync${w.name}))`,
      `\troute.Post(${path}, udoAction(&Override.Attach${w.name}, udoAttach${w.name}))`,
      `\troute.Delete(${path}, udoAction(&Override.Detach${w.name}, udoDetach${w.name}))`,
    );
  }
  return { overrides, routes };
}
