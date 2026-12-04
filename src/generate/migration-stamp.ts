import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Migration stamps, the `YYYY_MM_DD_HHMMSS` a migration file name starts
 * with. Laravel (PHP, Go and Rust alike) runs migrations in file-name order,
 * so the stamp is what decides that a table is created before the tables that
 * reference it. Every backend stamps by the same two rules:
 *
 * - a new migration is dated now, or a second past the newest migration
 *   already in the directory when that is later, so it always runs after
 *   every existing one (a batch pushes stamps a few seconds into the future,
 *   and a run straight after it must not land among them);
 * - a new create migration whose table an existing create migration already
 *   references (the child was generated first) is dated a second before the
 *   earliest of those, so the referenced table is still created first.
 */

const STAMP = /^(\d{4})_(\d{2})_(\d{2})_(\d{2})(\d{2})(\d{2})_/;

/** The local time a migration file name's stamp names, or null for a name without one. */
export function stampTime(name: string): number | null {
  const m = STAMP.exec(name);
  if (!m) return null;
  const d = new Date(2000, 0, 1, 0, 0, 0, 0);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return d.getTime();
}

/** `YYYY_MM_DD_HHMMSS` for a moment, in local time, as Laravel writes it. */
export function formatStamp(time: number | Date): string {
  const t = new Date(time);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(t.getFullYear(), 4)}_${p(t.getMonth() + 1)}_${p(t.getDate())}_${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

/** The stamped file names in a directory (none when it does not exist). */
export function stampedNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => stampTime(f) !== null) : [];
}

/**
 * The time a new migration is stamped with: `now` to the second, or a second
 * past the newest of `names` when that is not earlier.
 */
export function nextStampTime(names: Iterable<string>, now: Date | number): number {
  const second = Math.floor(new Date(now).getTime() / 1000) * 1000;
  let newest = -Infinity;
  for (const name of names) {
    const t = stampTime(name);
    if (t !== null && t > newest) newest = t;
  }
  return newest >= second ? newest + 1000 : second;
}

/**
 * The time a new create migration for `table` is stamped with: a second
 * before the earliest existing create migration that references the table,
 * else `nextStampTime`. `references(source)` says whether a migration's
 * source has a foreign key to the table.
 */
export function createStampTime(
  dir: string,
  names: string[],
  now: Date | number,
  ext: string,
  references: (source: string) => boolean,
  read: (path: string) => string | null = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
): number {
  const dependents = names
    .filter((f) => f.endsWith(ext) && /_create_\w+_table\./.test(f))
    .filter((f) => references(read(join(dir, f)) ?? ''))
    .map((f) => stampTime(f))
    .filter((t): t is number => t !== null);
  if (dependents.length > 0) return Math.min(...dependents) - 1000;
  return nextStampTime(names, now);
}
