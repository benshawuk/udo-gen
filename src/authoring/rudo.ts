import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFailure, validateDocument, type ParseResult } from './result.js';

/**
 * `{Resource}.rudo.rs`: the Rust-native authoring format (RUDO), the twin of
 * PUDO. The file declares `pub fn define() -> rudo::Resource`; the runtime is
 * the zero-dependency crate in `rust/`.
 *
 * Evaluation builds a tiny bin crate that pulls the file in with
 * `#[path = "..."] mod def;` and depends on `rust/` by path, runs it, and
 * validates the JSON it writes to a file (stdout stays free for the
 * author's own `println!` debugging). The crate and its target dir live in a
 * persistent cache keyed by the runtime version and location, so only the
 * first run compiles the runtime; later runs recompile just the user file.
 * One eval crate per cache, guarded by a lock directory, so concurrent
 * evaluations queue rather than collide.
 *
 * Environment:
 *  - `UDO_CARGO`: the cargo binary to use (default `cargo` on PATH);
 *  - `UDO_RUDO_CACHE_DIR`: the cache root (default the OS cache dir);
 *  - `UDO_RUDO_TIMEOUT_MS`: limit for each of the build and the run
 *    (default 300000 for the build, 30000 for the run).
 */

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = resolve(here, '..', '..', 'rust');
const MIN_RUST: [number, number] = [1, 75];
const DEFINE_HINT =
  'A RUDO file must declare `pub fn define() -> rudo::Resource` (with `use rudo::prelude::*;`).';

const checkedCargo = new Map<string, string | null>();

export function parseRudoFile(filePath: string): ParseResult {
  const absolute = resolve(filePath);
  try {
    return evaluate(absolute);
  } catch (e) {
    return parseFailure(absolute, 'rust', [`RUDO evaluation failed: ${(e as Error).message}`]);
  }
}

function evaluate(absolute: string): ParseResult {
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    return parseFailure(absolute, 'read', [`File not found: ${absolute}`]);
  }

  const cargo = process.env.UDO_CARGO || 'cargo';
  const toolchainError = checkCargo(cargo);
  if (toolchainError) return parseFailure(absolute, 'rust', [toolchainError]);

  const name = basename(absolute).replace(/\.rudo\.rs$/, '').replace(/\.rs$/, '');
  const crateDir = cacheDir();
  const targetDir = join(crateDir, 'target');
  mkdirSync(join(crateDir, 'src'), { recursive: true });

  const timeout = Number(process.env.UDO_RUDO_TIMEOUT_MS) || 0;
  const release = acquireLock(join(crateDir, '.lock'));
  try {
    writeIfChanged(join(crateDir, 'Cargo.toml'), manifest());
    // Always rewritten, so cargo always rebuilds the bin from the current file.
    writeFileSync(join(crateDir, 'src', 'main.rs'), mainSource(absolute, name));

    const build = spawnSync(
      cargo,
      ['build', '--quiet', '--offline', '--message-format=short'],
      {
        cwd: crateDir,
        encoding: 'utf8',
        env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_TERM_COLOR: 'never' },
        timeout: timeout || 300_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (build.error) {
      return parseFailure(absolute, 'rust', [spawnErrorMessage(build.error, 'cargo build', cargo)]);
    }
    if (build.status !== 0) {
      return parseFailure(absolute, 'rust', compileErrors(build.stderr ?? '', crateDir));
    }

    const exe = join(targetDir, 'debug', process.platform === 'win32' ? 'rudo-eval.exe' : 'rudo-eval');
    const outFile = join(crateDir, 'out.json');
    rmSync(outFile, { force: true });
    const run = spawnSync(exe, [outFile], {
      encoding: 'utf8',
      timeout: timeout || 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error) {
      return parseFailure(absolute, 'rust', [spawnErrorMessage(run.error, 'the RUDO evaluator', cargo)]);
    }
    if (run.status !== 0) {
      const lines = nonEmptyLines(`${run.stderr ?? ''}\n${run.stdout ?? ''}`);
      return parseFailure(absolute, 'rust', lines.length > 0 ? lines : [`RUDO evaluator exited with code ${run.status}`]);
    }

    let output = '';
    let document: unknown;
    try {
      output = readFileSync(outFile, 'utf8');
      document = JSON.parse(output);
    } catch {
      return parseFailure(absolute, 'rust', [
        output ? 'RUDO evaluator did not produce valid JSON.' : 'RUDO evaluator exited without writing a document.',
        ...(output ? [output.slice(0, 500)] : []),
      ]);
    }
    return validateDocument(absolute, document);
  } finally {
    release();
  }
}

function nonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '');
}

/** null when `cargo` is usable, else the message to report. Cached per binary. */
function checkCargo(cargo: string): string | null {
  const cached = checkedCargo.get(cargo);
  if (cached !== undefined) return cached;

  let error: string | null = null;
  const result = spawnSync(cargo, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  if (result.error) {
    error =
      (result.error as NodeJS.ErrnoException).code === 'ENOENT'
        ? `'${cargo}' not found${cargo === 'cargo' ? ' on PATH' : ''}. RUDO files (.rudo.rs) need a Rust toolchain (cargo ${MIN_RUST.join('.')}+) to evaluate; install one with rustup, or point UDO_CARGO at cargo.`
        : `Could not run '${cargo} --version': ${result.error.message}`;
  } else {
    const match = /cargo (\d+)\.(\d+)/.exec(result.stdout ?? '');
    if (result.status !== 0 || !match) {
      error = `'${cargo} --version' failed: ${nonEmptyLines(`${result.stderr ?? ''}${result.stdout ?? ''}`).join(' ') || `exit ${result.status}`}`;
    } else {
      const [major, minor] = [Number(match[1]), Number(match[2])];
      if (major < MIN_RUST[0] || (major === MIN_RUST[0] && minor < MIN_RUST[1])) {
        error = `${match[0]} is too old: RUDO needs cargo ${MIN_RUST.join('.')} or newer. Update with rustup, or point UDO_CARGO at a newer cargo.`;
      }
    }
  }
  checkedCargo.set(cargo, error);
  return error;
}

function spawnErrorMessage(error: Error, what: string, cargo: string): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ETIMEDOUT') return `${what} timed out (raise UDO_RUDO_TIMEOUT_MS if the first build is slow).`;
  if (code === 'ENOENT') return `Could not start ${what} ('${cargo}').`;
  return `${what} failed: ${error.message}`;
}

/**
 * Compiler output as one message per line: errors only (warnings dropped),
 * already prefixed `file:line:col` by `--message-format=short`. The user's
 * file is included by absolute path, so rustc names it directly; an error
 * in the generated `main.rs` means `define` is missing or not public.
 */
function compileErrors(stderr: string, crateDir: string): string[] {
  const all = nonEmptyLines(stderr).filter((l) => !/^warning\b|: warning\b/.test(l) && !/^\s*= note:/.test(l));
  const mainPath = join(crateDir, 'src', 'main.rs');
  const out: string[] = [];
  let hinted = false;
  for (const line of all) {
    if (line.startsWith(mainPath) || line.startsWith('src/main.rs') || line.startsWith(join('src', 'main.rs'))) {
      if (!hinted) out.push(DEFINE_HINT);
      hinted = true;
      continue;
    }
    if (/^error: could not compile/.test(line)) continue;
    out.push(line);
  }
  return out.length > 0 ? out : ['cargo build failed with no output.'];
}

function rustString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function mainSource(absolute: string, name: string): string {
  return `// Generated by udo-gen to evaluate one RUDO file. Rewritten on every run.
#[path = ${rustString(absolute)}]
mod def;

fn main() {
    rudo::__private::run(${rustString(name)}, def::define)
}
`;
}

function manifest(): string {
  return `[package]
name = "rudo-eval"
version = "0.0.0"
edition = "2021"
publish = false

[dependencies]
rudo = { path = ${rustString(RUNTIME_DIR)} }

[profile.dev]
debug = false
incremental = false

[workspace]
`;
}

function runtimeVersion(): string {
  try {
    const toml = readFileSync(join(RUNTIME_DIR, 'Cargo.toml'), 'utf8');
    return /^version\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? '0';
  } catch {
    return '0';
  }
}

/** The eval crate's directory: `<cache>/udo-gen/rudo-<version>-<hash of runtime path>`. */
function cacheDir(): string {
  const root = process.env.UDO_RUDO_CACHE_DIR || join(osCacheDir(), 'udo-gen');
  const key = createHash('sha256').update(RUNTIME_DIR).digest('hex').slice(0, 10);
  return join(root, `rudo-${runtimeVersion()}-${key}`);
}

function osCacheDir(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches');
  if (process.platform === 'win32') return process.env.LOCALAPPDATA || tmpdir();
  return process.env.XDG_CACHE_HOME || (homedir() ? join(homedir(), '.cache') : tmpdir());
}

function writeIfChanged(path: string, contents: string): void {
  try {
    if (readFileSync(path, 'utf8') === contents) return;
  } catch {
    // missing: write it
  }
  writeFileSync(path, contents);
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const LOCK_WAIT_MS = 10 * 60_000;

/**
 * A cross-process lock: `mkdir` is atomic. A lock whose owner process is
 * gone, or older than the wait limit, is broken.
 */
function acquireLock(lockDir: string): () => void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, 'owner'), String(process.pid));
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (lockIsStale(lockDir)) {
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for the eval lock ${lockDir}`);
    Atomics.wait(sleeper, 0, 0, 50);
  }
}

function lockIsStale(lockDir: string): boolean {
  try {
    const age = Date.now() - statSync(lockDir).mtimeMs;
    if (age > LOCK_WAIT_MS) return true;
    const pid = Number(readFileSync(join(lockDir, 'owner'), 'utf8'));
    if (!pid) return age > 5_000; // owner file not written yet
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return false;
  }
}
