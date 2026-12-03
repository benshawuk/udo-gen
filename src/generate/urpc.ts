import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoDocument } from '../types.js';
import { pascalToCamel } from '../utils/naming.js';
import { routeKeyColumn, writesPolicy } from '../utils/doc.js';
import { diskView, isTypeOnlyModule, type DirectoryView } from './manifest.js';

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
export async function renderUrpcResource(doc: UdoDocument): Promise<string> {
  const writes = writesPolicy(doc);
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
  return rendered.replace(/\n*$/, '\n');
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
