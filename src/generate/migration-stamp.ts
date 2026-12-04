import { existsSync, readdirSync } from 'node:fs';

/**
 * Migration stamps, the `YYYY_MM_DD_HHMMSS` a migration file name starts
 * with. Laravel (PHP, Go and Rust alike) runs migrations in file-name order,
 * so the stamp is what decides that a table is created before the tables that
 * reference it.
 *
 * A stamp is the time in UTC, whatever the machine's time zone, as
 * `php artisan make:migration` writes it in an app left on Laravel's default
 * `app.timezone` (UTC). So teammates in different time zones, and udo-gen
 * beside artisan, stamp the same moment alike, and a migration made a moment
 * later sorts later. (An app that sets another `app.timezone` gets artisan
 * stamps in that zone; udo-gen still stamps in UTC.) Since UTC has no clock
 * changes, stamps never repeat an hour either.
 *
 * Stamps are compared and counted as wall-clock seconds: a stamp is read as
 * if it were UTC, which it is, so a stamp one second "after" another always
 * sorts after it.
 *
 * A new migration is dated now, or a second past the newest migration already
 * in the directory when that is later, so it runs after every existing one.
 * Where a create migration must go earlier (a table something already
 * references) is decided in migration-order.ts.
 */

const STAMP = /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_/;

/** The stamp of a migration file name as wall-clock milliseconds, or null for a name without one. */
export function stampTime(name: string): number | null {
  const m = STAMP.exec(name);
  if (!m) return null;
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setUTCHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return d.getTime();
}

/** `YYYY_MM_DD_HHMMSS` for wall-clock milliseconds (stampTime's scale). */
export function formatStamp(time: number): string {
  const t = new Date(time);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(t.getUTCFullYear(), 4)}_${p(t.getUTCMonth() + 1)}_${p(t.getUTCDate())}_${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
}

/** A moment as wall-clock milliseconds, to the second: what a stamp of it says (in UTC). */
export function clockTime(now: Date | number): number {
  const t = new Date(now).getTime();
  return t - (((t % 1000) + 1000) % 1000);
}

/** The stamp a file name starts with, e.g. `2026_12_04_101500`. */
export const STAMP_LENGTH = 17;

/** The compact stamp of a migration name, as `udo migrate` ends a Go function's name with it (`addProductsCategoryID20261204211410`). */
export const compactStamp = (name: string): string => name.slice(0, STAMP_LENGTH).replace(/_/g, '');

/** The stamped file names in a directory (none when it does not exist). */
export function stampedNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => stampTime(f) !== null) : [];
}

/**
 * The time a new migration is stamped with: `now` to the second, or a second
 * past the newest of `names` when that is not earlier.
 */
export function nextStampTime(names: Iterable<string>, now: Date | number): number {
  const second = clockTime(now);
  let newest = -Infinity;
  for (const name of names) {
    const t = stampTime(name);
    if (t !== null && t > newest) newest = t;
  }
  return newest >= second ? newest + 1000 : second;
}
