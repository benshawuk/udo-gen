import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument, WritesPolicy } from '../types.js';
import { defaultTable, snakeToCamel } from '../utils/naming.js';
import { routeWildcard } from '../utils/laravel-singular.js';
import { indexScopes, modelRelations, offersWrites, writesPolicy } from '../utils/doc.js';
import { endpointWrites, payloadWrites, phpExists, phpRuleRows, pivotWrites, syncTenantKey, type PivotWrite } from './pivot-writes.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

export interface ControllerBaseContext {
  resource: string;
  /**
   * The bound model's parameter: the route wildcard Laravel's apiResource()
   * names (`{medium}` for a media table), in camelCase, so implicit route
   * model binding finds it.
   */
  modelVar: string;
  eagerLoad: string[];
  /**
   * The eagerLoad relations as `with` and `load` take them: every
   * belongsToMany through udoOwnRelated, so an owned related model's rows
   * are the current user's only (docs/WIRE.md 5.4); see eagerLoads.
   */
  eagerLoadList: string;
  defaultSortColumn: string | null;
  defaultSortDirection: 'asc' | 'desc';
  pageSize: number;
  /** False: index() answers the whole collection, unpaginated. */
  paginate: boolean;
  /** Text columns ?q= searches, in declaration order; empty for none. */
  search: string[];
  /** Named scopes index() applies, each the model's local scope once written. */
  scopes: string[];
  ownedBy: string | null;
  /** Declared write policy, for the class docblock. */
  writes: WritesPolicy;
  /** False for readonly/custom: no store, update or destroy is generated. */
  emitWrites: boolean;
  /** Store and update write relations from their bodies (docs/WIRE.md 5.4). */
  payload: boolean;
  /** The store method with its relation writes, when `payload`. */
  payloadStore: string;
  /** The lines of update that write the row and its relations, when `payload`. */
  payloadUpdate: string;
  /** The relations with sync, attach and detach endpoints. */
  endpoints: string[];
  /** The relation write methods and their helpers, or ''. */
  pivotMethods: string;
  /** Whether the class uses DB::transaction. */
  transactions: boolean;
}

/**
 * The relation an eagerLoad entry names, as the model base declares it: the
 * relation key itself, its snake_case spelling, or the foreignId or
 * relationship it was declared by (`reviewed_by` loads `reviewer` when the
 * field says `belongsTo: "reviewer"`). An entry that names none is kept as
 * written, for a relation the model extension declares by hand.
 */
export function resolveEagerLoad(doc: UdoDocument, entry: string): string {
  const relations = modelRelations(doc);
  const found =
    relations.find((rel) => rel.key === entry) ??
    relations.find((rel) => rel.key === snakeToCamel(entry)) ??
    relations.find((rel) => rel.declaredAs === entry);
  return found ? found.key : entry;
}

function controllerKnobs(doc: UdoDocument): {
  eagerLoad: string[];
  defaultSort: string | null;
  pageSize: number;
  paginate: boolean;
  search: string[];
  ownedBy: string | null;
} {
  const controller = doc.controller ?? 'auto';
  if (controller === 'auto' || controller === 'custom') {
    return { eagerLoad: [], defaultSort: null, pageSize: 25, paginate: true, search: [], ownedBy: null };
  }
  return {
    eagerLoad: [...new Set((controller.eagerLoad ?? []).map((entry) => resolveEagerLoad(doc, entry)))],
    defaultSort: controller.defaultSort ?? null,
    pageSize: controller.pageSize ?? 25,
    paginate: controller.paginate !== false,
    search: controller.search ?? [],
    ownedBy: controller.ownedBy ?? null,
  };
}

export function buildControllerBaseContext(doc: UdoDocument, config?: ProjectConfig): ControllerBaseContext {
  const knobs = controllerKnobs(doc);
  let defaultSortColumn: string | null = null;
  let defaultSortDirection: 'asc' | 'desc' = 'asc';
  if (knobs.defaultSort) {
    if (knobs.defaultSort.startsWith('-')) {
      defaultSortColumn = knobs.defaultSort.slice(1);
      defaultSortDirection = 'desc';
    } else {
      defaultSortColumn = knobs.defaultSort;
      defaultSortDirection = 'asc';
    }
  }

  const loads = eagerLoads(doc, knobs.eagerLoad);
  const owned = loads.some((l) => l.own);
  // One entry a line once any goes through udoOwnRelated; else the one-line list as before.
  const eagerLoadList = owned
    ? `[\n${loads
        .map((l) => `            '${l.name}'${l.own ? ' => fn ($query) => $this->udoOwnRelated($query)' : ''},\n`)
        .join('')}        ]`
    : `[${loads.map((l) => `'${l.name}'`).join(', ')}]`;
  return {
    resource: doc.resource,
    modelVar: modelVarOf(doc),
    eagerLoad: knobs.eagerLoad,
    eagerLoadList,
    defaultSortColumn,
    defaultSortDirection,
    pageSize: knobs.pageSize,
    paginate: knobs.paginate,
    search: knobs.search,
    scopes: indexScopes(doc),
    ownedBy: knobs.ownedBy,
    writes: writesPolicy(doc),
    emitWrites: offersWrites(doc),
    ...pivotParts(doc, config, knobs.ownedBy, owned),
  };
}

/**
 * The entries `with` and `load` take for the eagerLoad list, each marked when it loads through
 * udoOwnRelated (docs/WIRE.md 5.4): every belongsToMany, written or not, so an owned related
 * model's rows are the current user's only, however the pivot was written. A dotted entry
 * (`notes.labels`) loads every relation on its path, so each one is listed before it: the first
 * through udoOwnRelated unless the UDO declares it as another kind, and each deeper one always,
 * since only the related model knows its kind (udoOwnRelated leaves any other kind alone). A
 * relation the UDO does not declare (the model extension declares it by hand) may be a
 * belongsToMany to an owned model, so it goes through udoOwnRelated too.
 */
export function eagerLoads(doc: UdoDocument, entries: string[]): { name: string; own: boolean }[] {
  const relations = modelRelations(doc);
  const otherKind = new Set(relations.filter((rel) => rel.kind !== 'belongsToMany').map((rel) => rel.key));
  const out: { name: string; own: boolean }[] = [];
  const add = (name: string, own: boolean) => {
    const found = out.find((l) => l.name === name);
    if (found) found.own ||= own;
    else out.push({ name, own });
  };
  for (const entry of entries) {
    const path = entry.split('.');
    path.forEach((_, depth) => {
      const name = path.slice(0, depth + 1).join('.');
      const own = depth === 0 ? !otherKind.has(name) : true;
      // A plain prefix is loaded by the entry itself; one through udoOwnRelated is listed.
      if (name === entry || own) add(name, own);
    });
  }
  return out;
}

export async function renderControllerBase(doc: UdoDocument, config?: ProjectConfig): Promise<string> {
  const ctx = buildControllerBaseContext(doc, config);
  const rendered = await eta.renderAsync('controller-base', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for controller-base template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

export async function renderControllerExtension(doc: UdoDocument): Promise<string> {
  const ctx = {
    resource: doc.resource,
    modelVar: modelVarOf(doc),
  };
  const rendered = await eta.renderAsync('controller-extension', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for controller-extension template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

/**
 * The relation writes of the controller base (docs/WIRE.md section 5.4): a
 * store and update that sync the relations their body names in the same
 * transaction, and per endpoint relation `sync{R}`, `attach{R}` and
 * `detach{R}`, each answering the relation as it then is.
 */
function pivotParts(
  doc: UdoDocument,
  config: ProjectConfig | undefined,
  ownedBy: string | null,
  eagerOwned: boolean,
): Pick<ControllerBaseContext, 'payload' | 'payloadStore' | 'payloadUpdate' | 'endpoints' | 'pivotMethods' | 'transactions'> {
  const R = doc.resource;
  // The bound model's parameter, as every action names it (see modelVar).
  const v = modelVarOf(doc);
  const payload = offersWrites(doc) ? payloadWrites(doc, config) : [];
  const endpoints = doc.controller === 'custom' ? [] : endpointWrites(doc, config);
  // Outside tenancy a sync replaces only the links to the current tenant's rows (WIRE 5.4).
  const syncTenant = syncTenantKey(doc, config);
  const syncTenantArg = syncTenant !== null ? `, '${syncTenant}'` : '';
  const out: string[] = [];
  const ownership = ownedBy ? `        $this->authorizeOwnership($${v});\n\n` : '';

  let payloadStore = '';
  let payloadUpdate = '';
  if (payload.length > 0) {
    payloadStore = [
      `    public function store(${R}Request $request): \\Illuminate\\Http\\JsonResponse`,
      '    {',
      '        $data = $request->validated();',
      ...(ownedBy ? [`        $data['${ownedBy}'] = auth()->id();`] : []),
      '        $writes = $this->pullRelationWrites($data);',
      '',
      `        $record = \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($data, $writes): ${R} {`,
      `            $record = ${R}::create($data);`,
      '            $this->writeRelations($record, $writes);',
      '',
      '            return $record;',
      '        }, 5);',
      '        $record->refresh();',
      '',
      `        return (new ${R}Resource($record))`,
      '            ->response()',
      '            ->setStatusCode(201);',
      '    }',
      '',
      '',
    ].join('\n');
    // Named apart from the route-bound model's variable, whatever the resource is called.
    const copy = v === 'fresh' ? 'freshCopy' : 'fresh';
    payloadUpdate = [
      '        $data = $request->validated();',
      '        $writes = $this->pullRelationWrites($data);',
      '',
      `        \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($${v}, $data, $writes): void {`,
      '            // A fresh copy each attempt: after a deadlock rolls an attempt back, the model',
      '            // itself would already hold the values sent, so its retry would save nothing.',
      `            $${copy} = clone $${v};`,
      `            $${copy}->update($data);`,
      `            $this->writeRelations($${copy}, $writes);`,
      '        }, 5);',
      '',
    ].join('\n');

    out.push(
      '',
      '    /**',
      '     * Takes the relations a store or update body writes out of the validated',
      '     * data (udo-gen docs/WIRE.md section 5.4), so they are not mass-assigned:',
      '     * each relation the body names, as sync takes it. A relation the body',
      '     * leaves out is left alone; an empty list detaches every row.',
      '     *',
      '     * @param  array<string, mixed>  $data',
      '     * @return array<string, array<int|string, mixed>>',
      '     */',
      '    protected function pullRelationWrites(array &$data): array',
      '    {',
      '        $writes = [];',
    );
    for (const w of payload) {
      out.push(
        `        if (array_key_exists('${w.payloadKey}', $data)) {`,
        `            $writes['${w.relation}'] = ${w.items ? `$this->pivotRecords($data['${w.payloadKey}'])` : `array_fill_keys($data['${w.payloadKey}'], [])`};`,
        `            unset($data['${w.payloadKey}']);`,
        '        }',
      );
    }
    out.push(
      '',
      '        return $writes;',
      '    }',
      '',
      '    /**',
      '     * Syncs each relation a store or update body named, the row locked first',
      '     * (udoLockForRelations).',
      '     *',
      '     * @param  array<string, array<int|string, array<string, mixed>>>  $writes',
      '     */',
      `    protected function writeRelations(${R} $${v}, array $writes): void`,
      '    {',
      '        if ($writes === []) {',
      '            return;',
      '        }',
      `        $this->udoLockForRelations($${v});`,
      '        foreach ($writes as $relation => $records) {',
      `            $this->udoSyncRelation($${v}->{$relation}(), $records${syncTenantArg});`,
      '        }',
      '    }',
    );
  }

  const table = doc.table ?? defaultTable(R);
  const path = table.replace(/_/g, '-');
  for (const w of endpoints) {
    const list = w.items ? 'items' : 'ids';
    const records = w.items ? `$this->pivotRecords($data['items'])` : `array_fill_keys($data['ids'], [])`;
    /** A write's transaction: the row locked, then `write`. */
    const transaction = (write: string) => [
      `        \\Illuminate\\Support\\Facades\\DB::transaction(function () use ($${v}, $data): void {`,
      `            $this->udoLockForRelations($${v});`,
      `            ${write};`,
      '        }, 5);',
    ];
    const doc1 = (verb: string, what: string[]) => [
      '',
      '    /**',
      `     * ${verb} /api/${path}/{${routeWildcard(table)}}/${w.segment}: ${what[0]}`,
      ...what.slice(1).map((l) => `     * ${l}`),
      '     * Answers the relation as it then is (udo-gen docs/WIRE.md section 5.4).',
      '     */',
    ];
    out.push(
      ...doc1('PUT', [`the ${w.relation} become exactly the ones sent.`]),
      `    public function sync${w.pascal}(\\Illuminate\\Http\\Request $request, ${R} $${v}): \\Illuminate\\Http\\JsonResponse`,
      '    {',
      ...(ownership ? [ownership.replace(/\n$/, '')] : []),
      `        $data = $request->validate($this->${w.relation}Rules(${w.items ? `'${list}'` : ''}));`,
      ...transaction(`$this->udoSyncRelation($${v}->${w.relation}(), ${records}${syncTenantArg})`),
      '',
      `        return $this->${w.relation}Response($${v});`,
      '    }',
      ...doc1('POST', [`the ${w.relation} sent are added to the ones already`, 'there, whose pivot values are updated when sent.']),
      `    public function attach${w.pascal}(\\Illuminate\\Http\\Request $request, ${R} $${v}): \\Illuminate\\Http\\JsonResponse`,
      '    {',
      ...(ownership ? [ownership.replace(/\n$/, '')] : []),
      `        $data = $request->validate($this->${w.relation}Rules(${w.items ? `'${list}'` : ''}));`,
      ...transaction(`$${v}->${w.relation}()->syncWithoutDetaching(${records})`),
      '',
      `        return $this->${w.relation}Response($${v});`,
      '    }',
      ...doc1('DELETE', [`the ${w.relation} whose ids are sent are removed.`]),
      `    public function detach${w.pascal}(\\Illuminate\\Http\\Request $request, ${R} $${v}): \\Illuminate\\Http\\JsonResponse`,
      '    {',
      ...(ownership ? [ownership.replace(/\n$/, '')] : []),
      `        $data = $request->validate($this->${w.relation}Rules(${w.items ? "'ids'" : ''}));`,
      ...transaction(`$${v}->${w.relation}()->detach($data['ids'])`),
      '',
      `        return $this->${w.relation}Response($${v});`,
      '    }',
      '',
      '    /**',
      ...(w.items
        ? [
            `     * The rules of a ${w.relation} write body: \`items\`, each a related id with`,
            '     * its pivot values (sync, attach), or `ids`, the related ids (detach).',
          ]
        : [`     * The rules of a ${w.relation} write body: \`ids\`, the related ids.`]),
      '     *',
      '     * @return array<string, array<int, \\Closure|string>>',
      '     */',
      `    protected function ${w.relation}Rules(${w.items ? 'string $list' : ''}): array`,
      '    {',
    );
    const exists = phpExists(w, '$this');
    const idsRows = phpRuleRows(w, 'ids', 'present', exists, false);
    const render = (rows: { key: string; expression: string }[], indent: string) =>
      rows.map((r) => `${indent}'${r.key}' => ${r.expression},`);
    if (w.items) {
      out.push(
        "        if ($list === 'items') {",
        '            return [',
        ...render(phpRuleRows(w, 'items', 'present', exists, true), '                '),
        '            ];',
        '        }',
        '',
      );
    }
    out.push(
      '        return [',
      ...render(idsRows, '            '),
      '        ];',
      '    }',
      '',
      '    /** The relation as the current user sees it (udoOwnRelated), related id order, each row with its pivot (WIRE 5.3). */',
      `    protected function ${w.relation}Response(${R} $${v}): \\Illuminate\\Http\\JsonResponse`,
      '    {',
      `        $relation = $this->udoOwnRelated($${v}->${w.relation}());`,
      '',
      "        return response()->json(['data' => $relation->orderBy($relation->getRelated()->getQualifiedKeyName())->get()]);",
      '    }',
    );
  }

  if (payload.some((w) => w.items) || endpoints.some((w) => w.items)) {
    out.push(
      '',
      '    /**',
      '     * A list of `{id, ...pivot columns}` items as sync and attach take it: each',
      '     * related id with the pivot values sent for it. A repeated id keeps its',
      '     * last item.',
      '     *',
      '     * @param  list<array<string, mixed>>  $items',
      '     * @return array<int|string, array<string, mixed>>',
      '     */',
      '    protected function pivotRecords(array $items): array',
      '    {',
      '        $records = [];',
      '        foreach ($items as $item) {',
      "            $records[$item['id']] = array_diff_key($item, ['id' => true]);",
      '        }',
      '',
      '        return $records;',
      '    }',
    );
  }
  if (payload.length > 0 || endpoints.length > 0) {
    out.push(
      '',
      '    /**',
      '     * Locks the row whose relations a write changes until its transaction',
      '     * ends, so two relation writes of one row run one after the other: two',
      '     * attaches of the same new id never both insert it (udo-gen docs/WIRE.md',
      '     * section 5.4). On PostgreSQL the lock is FOR NO KEY UPDATE, which',
      '     * conflicts with itself but not with the foreign key checks of inserts',
      '     * that reference the row; MySQL and MariaDB have no such strength.',
      '     */',
      `    protected function udoLockForRelations(${R} $${v}): void`,
      '    {',
      `        $query = $${v}->newQueryWithoutScopes()->whereKey($${v}->getKey());`,
      "        $query->lock($query->getConnection()->getDriverName() === 'pgsql' ? 'for no key update' : true)",
      `            ->value($${v}->getKeyName());`,
      '    }',
    );
    out.push(partial('relation-sync').replace(/\n$/, ''));
  }
  if (payload.length > 0 || endpoints.length > 0 || eagerOwned) {
    out.push('', partial('relation-ownership').replace(/\n$/, ''));
  }
  if (endpoints.length > 0) {
    out.push('', partial('exists-related-item').replace(/\n$/, ''));
  }

  return {
    payload: payload.length > 0,
    payloadStore,
    payloadUpdate,
    endpoints: endpoints.map((w) => w.relation),
    pivotMethods: out.length > 0 ? `${out.join('\n')}\n` : '',
    transactions: payload.length > 0 || endpoints.length > 0,
  };
}

/**
 * The bound model's parameter in the controller: the route wildcard Laravel's apiResource()
 * names (`{medium}` for a media table) in camelCase, so implicit route model binding finds it,
 * in the CRUD actions and the relation writes' alike.
 */
export function modelVarOf(doc: UdoDocument): string {
  return snakeToCamel(routeWildcard(doc.table ?? defaultTable(doc.resource)));
}

function partial(name: string): string {
  return readFileSync(resolve(templateDir, 'partials', `${name}.eta`), 'utf8');
}

/** The routes a resource's relation endpoints add after its apiResource line (docs/WIRE.md 5.4). */
export function pivotRouteLines(doc: UdoDocument, config?: ProjectConfig): string[] {
  if (doc.controller === 'custom') return [];
  const table = doc.table ?? defaultTable(doc.resource);
  const path = table.replace(/_/g, '-');
  // The parameter apiResource() names, so the action's bound model is found by it.
  const param = routeWildcard(table);
  return endpointWrites(doc, config).flatMap((w: PivotWrite) => [
    `Route::put('${path}/{${param}}/${w.segment}', [${doc.resource}Controller::class, 'sync${w.pascal}']);`,
    `Route::post('${path}/{${param}}/${w.segment}', [${doc.resource}Controller::class, 'attach${w.pascal}']);`,
    `Route::delete('${path}/{${param}}/${w.segment}', [${doc.resource}Controller::class, 'detach${w.pascal}']);`,
  ]);
}
