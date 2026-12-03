import { describe, expect, it } from 'vitest';
import { runLive } from './live.js';

/**
 * The live laravel-rust check (tests/backends/rust/live.ts): builds the generated Rust and
 * replays the wire exchanges on PostgreSQL and MariaDB. It needs the private Rust toolchain, the
 * laravel/rust skeleton and both databases (docs/backends/laravel-rust.md), so CI skips it.
 * Run it with `UDO_LIVE_RUST=1 pnpm vitest run tests/backends/rust`.
 */
describe.runIf(process.env.UDO_LIVE_RUST === '1')('laravel-rust live check', () => {
  it('builds clean and answers the wire contract on PostgreSQL and MariaDB', async () => {
    const report = await runLive();
    const failed = report.steps.filter((s) => !s.ok).map((s) => `${s.name}\n${s.detail}`);
    expect(failed).toEqual([]);
    expect(report.replays.postgres.every((r) => r.ok)).toBe(true);
    expect(report.replays.mariadb.every((r) => r.ok)).toBe(true);
  }, 30 * 60 * 1000);
});
