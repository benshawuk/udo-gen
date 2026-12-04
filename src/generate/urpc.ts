import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { ProjectConfig } from '../config.js';
import type { UdoDocument } from '../types.js';
import { pascalToCamel } from '../utils/naming.js';
import { routeKeyColumn, writesPolicy } from '../utils/doc.js';
import { diskView, isTypeOnlyModule, type DirectoryView } from './manifest.js';
import { endpointWrites, PIVOT_ACTIONS } from './pivot-writes.js';
import { itemSchemaName, itemTypeName } from './ts-module.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

/**
 * The URPC runtime (scaffold-once). Transport-agnostic; the project wires it to
 * its HTTP client via configureUrpc(). Generated per-resource clients depend
 * only on this file, never the app's axios directly.
 */
export async function renderUrpcRuntime(): Promise<string> {
  const rendered = await eta.renderAsync('urpc-runtime', {});
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for urpc-runtime template.');
  }
  return rendered.replace(/\n*$/, '\n');
}

/**
 * A per-resource URPC client: `export const <camel> = defineResource<...>(...)`,
 * built purely from the resource's already-generated TS UDO module exports.
 */
export async function renderUrpcResource(
  doc: UdoDocument,
  config?: ProjectConfig,
  relationRuntime = true,
): Promise<string> {
  const writes = writesPolicy(doc);
  const controller = typeof doc.controller === 'object' ? doc.controller : null;
  const paginated = controller?.paginate !== false;
  const searchable = (controller?.search ?? []).length > 0;
  if (!paginated || searchable) return renderListShapedUrpcResource(doc, paginated, searchable);
  const rendered = await eta.renderAsync('urpc-resource', {
    resource: doc.resource,
    camel: pascalToCamel(doc.resource),
    writes,
    // A client must not advertise a call the server does not answer.
    readOnly: writes !== 'open',
    // Member calls address a row by its route key when the UDO declares one.
    routeKey: routeKeyColumn(doc),
  });
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for urpc-resource template.');
  }
  const client = rendered.replace(/\n*$/, '\n');
  return relationRuntime ? withRelationWrites(doc, config, client) : client;
}

/**
 * The relation endpoints' methods (docs/WIRE.md section 5.4) on a resource's
 * client: `sync{R}`, `attach{R}` and `detach{R}` per relation with
 * `sync: ["endpoint"]`, each answering the relation's rows. Items are parsed
 * by the item schema before they are sent. Without such a relation the
 * client is returned as it is.
 */
function withRelationWrites(doc: UdoDocument, config: ProjectConfig | undefined, client: string): string {
  const writes = doc.controller === 'custom' ? [] : endpointWrites(doc, config);
  if (writes.length === 0) return client;
  const camel = pascalToCamel(doc.resource);
  const routeKey = routeKeyColumn(doc);
  const keyType = routeKey ? `Shape['${routeKey}']` : 'number';
  const member = routeKey ? '${encodeURIComponent(key)}' : '${key}';
  const moduleImports = [
    ...writes.filter((w) => w.items).flatMap((w) => [itemSchemaName(w), `type ${itemTypeName(w)}`]),
    'type Relations',
  ];
  const lines = [
    '',
    '/**',
    ` * The ${doc.resource} client with its relation writes (docs/WIRE.md section 5.4):`,
    ' * each sends the related ids, or items of an id and its pivot values, and',
    " * answers the relation's rows in related id order.",
    routeKey ? ` * A ${doc.resource} is addressed by its \`${routeKey}\`, never its numeric id.` : null,
    ' */',
    `export const ${camel} = {`,
    `  ...${camel}Client,`,
  ].filter((l): l is string => l !== null);
  for (const w of writes) {
    const url = `\`\${endpoint}/${member}/${w.segment}\``;
    const ret = `Relations['${w.relation}']`;
    const what: Record<string, string> = {
      sync: `the ${w.relation} become exactly these.`,
      attach: `these ${w.relation} are added; the pivot values of ones already there are updated.`,
      detach: `the ${w.relation} with these ids are removed.`,
    };
    for (const { action, verb } of PIVOT_ACTIONS) {
      const detach = action === 'detach';
      const items = w.items && !detach;
      const param = items ? `items: ${itemTypeName(w)}[]` : 'ids: number[]';
      const body = items ? `{ items: ${itemSchemaName(w)}.array().parse(items) }` : '{ ids }';
      lines.push(
        `  /** ${verb} ${w.segment}: ${what[action]} */`,
        `  ${action}${w.pascal}: (key: ${keyType}, ${param}): Promise<${ret}> =>`,
        `    relationWrite<${ret}>('${verb}', ${url}, ${body}),`,
      );
    }
  }
  lines.push('};');
  const renamed = client.replace(`export const ${camel}`, `const ${camel}Client`);
  const withImports = renamed
    .replace(/^import \{ defineResource(.*) \} from '@\/lib\/urpc\/client';$/m, "import { defineResource, relationWrite$1 } from '@/lib/urpc/client';")
    .replace(`\n} from './${doc.resource}';`, `\n${moduleImports.map((m) => `  ${m},\n`).join('')}} from './${doc.resource}';`)
    .replace(
      `import { endpoint, queryKey, type Shape } from './${doc.resource}';`,
      `import { endpoint, queryKey, type Shape, ${moduleImports.join(', ')} } from './${doc.resource}';`,
    );
  return `${withImports}${lines.join('\n')}\n`;
}

/** Whether a project's URPC runtime (`lib/urpc/client.ts`, scaffold-once) has relation writes: absent, it will be written with them. */
export function urpcRuntimeHasRelations(runtime: string | null): boolean {
  return runtime === null || runtime.includes('export function relationWrite');
}

/** The notice for a resource whose relation endpoints get no client methods because the project's URPC runtime predates them. */
export function relationRuntimeWarning(doc: UdoDocument, config?: ProjectConfig): string | undefined {
  if (doc.controller === 'custom' || endpointWrites(doc, config).length === 0) return undefined;
  return (
    `${doc.resource}: its relation endpoints have no URPC methods, because lib/urpc/client.ts predates relationWrite. ` +
    'Copy relationWrite and the transport send() from a fresh scaffold (udo gen --force-scaffold writes one over yours) to get them.'
  );
}

/**
 * The client of a resource whose index reads differ from the stock paged
 * list: unpaginated (no `listPage`, and `listAll` is the one `list` request,
 * docs/specs/03-unpaginated-reads.md) and/or searchable (the list calls take
 * the module's `ListParams`, so `q` is typed). The shape is spelled out in
 * the file rather than in the scaffold-once runtime, so it works whatever
 * runtime the project has.
 */
function renderListShapedUrpcResource(doc: UdoDocument, paginated: boolean, searchable: boolean): string {
  const writes = writesPolicy(doc);
  const open = writes === 'open';
  const camel = pascalToCamel(doc.resource);
  const routeKey = routeKeyColumn(doc);
  const C = open ? 'Create' : 'never';
  const U = open ? 'Update' : 'never';
  const params = searchable ? 'ListParams' : 'Record<string, unknown>';
  const key = routeKey ? `Shape['${routeKey}']` : 'number | string';
  const moduleImports = [
    'endpoint',
    'queryKey',
    ...(open ? ['createSchema', 'updateSchema'] : []),
    'type Shape',
    ...(open ? ['type Create', 'type Update'] : []),
    ...(searchable ? ['type ListParams'] : []),
  ];
  const member = (call: string, args: string) =>
    routeKey ? `(key${args ? `, ${args}` : ''}) => client.${call}(encodeURIComponent(key)${args ? `, ${args}` : ''})` : `client.${call}`;

  const about: string[] = [];
  about.push(open ? `Typed CRUD client for the ${doc.resource} resource.` : `Typed read client for the ${doc.resource} resource.`);
  if (!paginated) {
    about.push(
      'Its index is unpaginated (`paginate: false`): `list` returns the whole',
      'collection in one request, `listAll` is the same call, and there is no',
      '`listPage` because the response carries no `meta`.',
    );
  }
  if (searchable) about.push('', 'The list calls take `{ q }` to search the columns the UDO names.');
  if (!open) {
    about.push(
      '',
      `The resource is declared \`writes: "${writes}"\`, so create, update and`,
      'remove are absent rather than present and answering 405.',
    );
  }
  if (routeKey) about.push('', `Member calls take the row's \`${routeKey}\` (its route key), never its numeric id.`);

  const L: string[] = [
    `// AUTO-GENERATED from the ${doc.resource} UDO by udo-gen.`,
    `// DO NOT EDIT. Regenerate with \`udo gen ${doc.resource}\`.`,
    '',
    "import { defineResource } from '@/lib/urpc/client';",
    `import { ${moduleImports.join(', ')} } from './${doc.resource}';`,
    '',
    `const client = defineResource<Shape, ${C}, ${U}>({`,
    '  endpoint,',
    '  queryKey,',
    ...(open ? ['  createSchema,', '  updateSchema,'] : []),
    '});',
    '',
    '/**',
    ...about.map((line) => (line ? ` * ${line}` : ' *')),
    ' */',
    `export const ${camel}: {`,
    '  readonly endpoint: string;',
    '  readonly queryKey: readonly string[];',
    `  list(params?: ${params}): Promise<Shape[]>;`,
    ...(paginated ? [`  listPage(params?: ${params}): ReturnType<typeof client.listPage>;`] : []),
    `  listAll(params?: ${params}): Promise<Shape[]>;`,
    `  get(key: ${key}): Promise<Shape>;`,
    ...(open
      ? [`  create(input: Create): Promise<Shape>;`, `  update(key: ${key}, input: Update): Promise<Shape>;`, `  remove(key: ${key}): Promise<void>;`]
      : []),
    '} = {',
    '  endpoint: client.endpoint,',
    '  queryKey: client.queryKey,',
    '  list: client.list,',
    ...(paginated ? ['  listPage: client.listPage,', '  listAll: client.listAll,'] : ['  listAll: client.list,']),
    `  get: ${member('get', '')},`,
    ...(open
      ? ['  create: client.create,', `  update: ${member('update', 'input')},`, `  remove: ${member('remove', '')},`]
      : []),
    '};',
  ];
  return `${L.join('\n')}\n`;
}

/** Whether a file is a URPC client udo-gen wrote (its first line says so). */
export function isGeneratedUrpcClient(contents: string | null): boolean {
  return contents !== null && contents.startsWith('// AUTO-GENERATED from the ') && contents.includes(' UDO by udo-gen.');
}

/**
 * Scan the udo TS module directory for `*.urpc.ts` clients and assemble the
 * single `urpc` object, e.g. `export const urpc = { promotion, review } as const;`.
 * Sibling of buildManifest(), which handles the type modules. A client whose
 * module is missing or type-only (so exports no endpoint) is left out: it is
 * an orphan `udo check` reports, and importing it would not compile.
 */
export function buildUrpcManifest(udoDir: string, view: DirectoryView = diskView): string {
  const header =
    '// AUTO-GENERATED URPC client manifest. DO NOT EDIT.\n' +
    '// Refreshed on every `udo gen` run.\n\n';

  const resources = urpcClientNames(udoDir, view).filter((r) => {
    const module = view.read(join(udoDir, `${r}.ts`));
    return module !== null && !isTypeOnlyModule(module);
  });

  if (resources.length === 0) return header;

  const imports = resources
    .map((r) => `import { ${pascalToCamel(r)} } from './${r}.urpc';`)
    .join('\n');
  const members = resources.map((r) => `  ${pascalToCamel(r)},`).join('\n');

  return `${header}${imports}\n\nexport const urpc = {\n${members}\n} as const;\n`;
}

/** The resource names of every `{R}.urpc.ts` in a udo directory, sorted. */
export function urpcClientNames(udoDir: string, view: DirectoryView = diskView): string[] {
  return view
    .list(udoDir)
    .filter((f) => /^[A-Z][A-Za-z0-9]*\.urpc\.ts$/.test(f))
    .map((f) => f.slice(0, -'.urpc.ts'.length))
    .sort();
}
