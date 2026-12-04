import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockTime, formatStamp, nextStampTime, stampTime } from '../src/generate/migration-stamp.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = join(repo, 'node_modules', '.bin', 'tsx');

/** Run a few lines against migration-stamp.ts in a process on another time zone, and return what they print. */
function inZone(tz: string, body: string): string {
  const script = `import { clockTime, formatStamp, nextStampTime } from ${JSON.stringify(join(repo, 'src/generate/migration-stamp.ts'))};\n${body}`;
  const result = spawnSync(TSX, ['--eval', script], { encoding: 'utf8', env: { ...process.env, TZ: tz } });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe('migration stamps', () => {
  it('read, format and count in wall-clock seconds', () => {
    const t = stampTime('2026_12_31_235959_create_x_table.php')!;
    expect(formatStamp(t + 1000)).toBe('2027_01_01_000000');
    expect(formatStamp(stampTime('0001_01_01_000002_create_jobs_table.php')!)).toBe('0001_01_01_000002');
    expect(formatStamp(clockTime(new Date(2026, 3, 1, 9, 0, 0, 750)))).toBe('2026_04_01_090000');
    expect(formatStamp(nextStampTime(['2026_04_01_090000_a.php', 'x.php'], new Date(2026, 3, 1, 9, 0, 0)))).toBe('2026_04_01_090001');
    expect(formatStamp(nextStampTime(['2026_04_01_085959_a.php'], new Date(2026, 3, 1, 9, 0, 0)))).toBe('2026_04_01_090000');
  });

  it('date a run during the autumn clock change after a stamp from the first pass of the hour (review N6)', () => {
    // Europe/London goes back from 02:00 BST to 01:00 GMT on 2026-10-25. A
    // migration was stamped 01:30:00 in the first pass of the hour; a run at
    // the second 01:10 (a later instant, an earlier stamp) must still sort after it.
    const out = inZone(
      'Europe/London',
      "const now = new Date(Date.UTC(2026, 9, 25, 1, 10, 0));\n" +
        "console.log(formatStamp(clockTime(now)));\n" +
        "console.log(formatStamp(nextStampTime(['2026_10_25_013000_create_teams_table.php'], now)));",
    );
    expect(out.split('\n')).toEqual(['2026_10_25_011000', '2026_10_25_013001']);
  });
});
