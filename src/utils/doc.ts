import type { UdoDocument, WritesPolicy } from '../types.js';

/**
 * The controller's ownedBy column, or null when ownership scoping is off.
 * When set, the column is server-managed: excluded from the FormRequest and
 * from the TS Create/Update payloads, and forced from auth()->id() on store.
 */
export function ownedByColumn(doc: UdoDocument): string | null {
  const controller = doc.controller ?? 'auto';
  if (controller === 'auto' || controller === 'custom') return null;
  return controller.ownedBy ?? null;
}

/** Which write endpoints this resource offers. Default 'open' (full CRUD). */
export function writesPolicy(doc: UdoDocument): WritesPolicy {
  return doc.writes ?? 'open';
}

/** True when the generated stack offers store/update/destroy. */
export function offersWrites(doc: UdoDocument): boolean {
  return writesPolicy(doc) === 'open';
}
