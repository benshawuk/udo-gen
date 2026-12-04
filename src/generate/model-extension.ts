import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Eta } from 'eta';
import type { UdoDocument } from '../types.js';
import { indexScopes, scopeTitle } from '../utils/doc.js';

const here = dirname(fileURLToPath(import.meta.url));
const templateDir = resolve(here, '..', '..', 'templates');
const eta = new Eta({ views: templateDir, autoEscape: false, autoTrim: false });

export interface ModelExtensionContext {
  resource: string;
  /** A stub local scope per named index scope, for a new extension. */
  scopes: { name: string; title: string }[];
}

export async function renderModelExtension(doc: UdoDocument): Promise<string> {
  const ctx: ModelExtensionContext = {
    resource: doc.resource,
    scopes: indexScopes(doc).map((name) => ({ name, title: scopeTitle(name) })),
  };
  const rendered = await eta.renderAsync('model-extension', ctx);
  if (typeof rendered !== 'string') {
    throw new Error('Eta returned non-string output for model-extension template.');
  }
  return rendered.replace(/\n*$/, '\n');
}
