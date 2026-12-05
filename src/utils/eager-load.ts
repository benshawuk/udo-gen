import type { UdoDocument } from '../types.js';

/** The backends that load only a relation of the model itself, not a dotted (nested) path. */
const FLAT_ONLY = new Set(['laravel-go', 'laravel-rust']);

/**
 * Why a dotted (nested) eagerLoad entry (`members.badges`) is not loaded on a backend that
 * loads only the model's own relations: Laravel loads the path, laravel-go leaves it out
 * (a warning) and laravel-rust refuses it (an error). The relation is not misspelt, so this
 * says what to do instead.
 */
export function dottedEagerLoadMessage(resource: string, entry: string, backend: string): string {
  const [first, ...rest] = entry.split('.');
  return (
    `${resource}: eagerLoad '${entry}' is a dotted (nested) eager load, which ${backend} does not support yet ` +
    `(laravel does); eager-load '${first}' and read '${rest.join('.')}' from the related resource's own API.`
  );
}

/** The dotted eagerLoad entries of a UDO, each with its message, for a backend that does not load them. */
export function dottedEagerLoadWarnings(doc: UdoDocument, backend: string): string[] {
  if (!FLAT_ONLY.has(backend)) return [];
  const controller = doc.controller;
  const entries = typeof controller === 'object' ? (controller.eagerLoad ?? []) : [];
  return entries.filter((e) => e.includes('.')).map((e) => dottedEagerLoadMessage(doc.resource, e, backend));
}
