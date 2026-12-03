/**
 * Replay the wire exchanges against a running server by hand:
 *   tsx tests/backends/rust/replay-cli.ts <port> <postgres|mariadb> <database> [name-filter]
 * For MariaDB the password is read from $UDO_MARIADB_PASSWORD_FILE (never printed).
 */
import { readFileSync } from 'node:fs';
import { replay, runSql, seedSql, type Driver } from './wire-replay.js';

const [port, driver, database, filter] = process.argv.slice(2) as [string, Driver, string, string?];
const env = { ...process.env };
if (driver === 'mariadb' && process.env.UDO_MARIADB_PASSWORD_FILE) {
  env.MYSQL_PWD = readFileSync(process.env.UDO_MARIADB_PASSWORD_FILE, 'utf8').trim();
}
const sql = seedSql(driver);
const results = await replay(
  Number(port),
  () => runSql(driver, database, sql, env),
  filter ? (e) => e.name.includes(filter) : undefined,
);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}`);
  for (const p of r.problems) console.log(`     ${p}`);
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
