import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFailure, validateDocument, type ParseResult } from './result.js';

/**
 * `{Resource}.gudo.go`: the Go-native authoring format (GUDO), the Go twin of
 * PUDO. The file declares `func {Resource}(r *gudo.Resource)` in any package,
 * behind a `//go:build udo` constraint. The runtime is the stdlib-only Go
 * module in `go/` (`github.com/benshawuk/udo-gen/go/gudo`).
 *
 * Evaluation writes a throwaway module to a temp directory: the user's file
 * copied into package `def`, a three-line `main.go` calling `gudo.Run`, and a
 * `go.mod` that points the runtime at the local `go/` directory with a
 * `replace`. `go run -trimpath -tags udo` prints the document as JSON, which
 * goes through the shared schema validation. `-trimpath` keeps build-cache keys
 * independent of the temp path, so Go's build and executable caches make a
 * repeat run cheap; on top of that the JSON is cached by content hash, so an
 * unchanged file never starts the toolchain at all.
 *
 * Every failure before validation is a stage `go` failure; this never throws.
 */

const here = dirname(fileURLToPath(import.meta.url));
const GO_RUNTIME_DIR = resolve(here, '..', '..', 'go');
const MODULE_PATH = 'github.com/benshawuk/udo-gen/go/gudo';
const SUFFIX = '.gudo.go';
/** Bump when the generated module changes shape, to invalidate the JSON cache. */
const EVALUATOR_VERSION = '1';
const TIMEOUT_MS = Number(process.env.UDO_GUDO_TIMEOUT_MS) || 180_000;

function cacheRoot(): string {
  return process.env.UDO_GUDO_CACHE_DIR || join(tmpdir(), 'udo-gen-gudo');
}

let runtimeHash: string | null = null;

/** Hash of the runtime sources, so editing the runtime invalidates cached output. */
function hashRuntime(): string {
  if (runtimeHash) return runtimeHash;
  const hash = createHash('sha256');
  for (const name of readdirSync(GO_RUNTIME_DIR).sort()) {
    if (name.endsWith('.go') || name === 'go.mod') {
      hash.update(name).update('\0').update(readFileSync(join(GO_RUNTIME_DIR, name))).update('\0');
    }
  }
  runtimeHash = hash.digest('hex');
  return runtimeHash;
}

function goMod(): string {
  return [
    'module gudoeval',
    '',
    'go 1.22',
    '',
    `require ${MODULE_PATH} v0.0.0`,
    '',
    `replace ${MODULE_PATH} => ${JSON.stringify(GO_RUNTIME_DIR)}`,
    '',
  ].join('\n');
}

function mainGo(resource: string): string {
  return [
    'package main',
    '',
    'import (',
    `\t"${MODULE_PATH}"`,
    '\tdef "gudoeval/def"',
    ')',
    '',
    `func main() { gudo.Run(${JSON.stringify(resource)}, def.${resource}) }`,
    '',
  ].join('\n');
}

/** Rewrite the temp copy's paths in toolchain output back to the user's file. */
function mapLines(output: string, fileName: string, absolute: string, resource: string): string[] {
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const copyPath = new RegExp(`(?:[^\\s:]*/)?(?:gudoeval/)?(?:\\./)?def/${escaped}`, 'g');
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== '# gudoeval/def' && line !== '# gudoeval' && !/^exit status \d+$/.test(line))
    .map((line) => line.replace(copyPath, absolute));

  const inMain = lines.some((line) => /(^|\/)main\.go:\d+/.test(line));
  if (inMain) {
    return [
      ...lines.filter((line) => !/(^|\/)main\.go:\d+/.test(line)),
      `${absolute}: the file must declare an exported function \`func ${resource}(r *gudo.Resource)\`, ` +
        `named after the file, in a package other than main.`,
      ...lines.filter((line) => /(^|\/)main\.go:\d+/.test(line)).map((line) => `(evaluator) ${line}`),
    ];
  }
  return lines;
}

export function parseGudoFile(filePath: string): ParseResult {
  const absolute = resolve(filePath);
  const fileName = basename(absolute);

  if (!fileName.endsWith(SUFFIX)) {
    return parseFailure(absolute, 'go', [`GUDO files must be named {Resource}${SUFFIX}.`]);
  }
  const resource = fileName.slice(0, -SUFFIX.length);
  if (!/^[A-Z][A-Za-z0-9]*$/.test(resource)) {
    return parseFailure(absolute, 'go', [
      `'${resource}' is not a PascalCase resource name; name the file e.g. Product${SUFFIX}.`,
    ]);
  }

  let source: Buffer;
  try {
    source = readFileSync(absolute);
  } catch (error) {
    return parseFailure(absolute, 'read', [(error as Error).message]);
  }

  // Without the constraint the file would join the host app's normal build
  // and break it, since it imports a module the app need not require.
  if (!/^\/\/go:build udo\s*$/m.test(source.toString('utf8').split(/^package\s/m)[0] ?? '')) {
    return parseFailure(absolute, 'go', [
      `${absolute}:1: a GUDO file must start with the build constraint \`//go:build udo\`, ` +
        `so the host app's \`go build ./...\` skips it.`,
    ]);
  }

  try {
    return evaluate(absolute, fileName, resource, source);
  } catch (error) {
    return parseFailure(absolute, 'go', [(error as Error).message ?? String(error)]);
  }
}

function evaluate(absolute: string, fileName: string, resource: string, source: Buffer): ParseResult {
  const root = cacheRoot();
  const key = createHash('sha256')
    .update(EVALUATOR_VERSION)
    .update('\0')
    .update(hashRuntime())
    .update('\0')
    .update(resource)
    .update('\0')
    .update(source)
    .digest('hex');
  const cached = join(root, 'out', `${key}.json`);

  let stdout: string | null = null;
  if (process.env.UDO_GUDO_NO_CACHE !== '1' && existsSync(cached)) {
    try {
      stdout = readFileSync(cached, 'utf8');
    } catch {
      stdout = null;
    }
  }

  if (stdout === null) {
    mkdirSync(join(root, 'work'), { recursive: true });
    const work = mkdtempSync(join(root, 'work', `${resource}-`));
    try {
      mkdirSync(join(work, 'def'));
      copyFileSync(absolute, join(work, 'def', fileName));
      writeFileSync(join(work, 'go.mod'), goMod());
      writeFileSync(join(work, 'main.go'), mainGo(resource));

      const result = spawnSync('go', ['run', '-trimpath', '-tags', 'udo', '.'], {
        cwd: work,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: TIMEOUT_MS,
        env: {
          ...process.env,
          GOTOOLCHAIN: 'auto',
          GOFLAGS: '-mod=mod',
          GOWORK: 'off',
          GO111MODULE: 'on',
          GOPRIVATE: MODULE_PATH,
          GONOSUMDB: MODULE_PATH,
        },
      });

      if (result.error) {
        const code = (result.error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return parseFailure(absolute, 'go', [
            `'go' binary not found on PATH. GUDO files (.gudo.go) need a Go 1.22+ toolchain to evaluate.`,
          ]);
        }
        if (code === 'ETIMEDOUT') {
          return parseFailure(absolute, 'go', [
            `Evaluating ${fileName} timed out after ${TIMEOUT_MS / 1000}s (set UDO_GUDO_TIMEOUT_MS to raise it).`,
          ]);
        }
        return parseFailure(absolute, 'go', [result.error.message]);
      }

      if (result.status !== 0) {
        const lines = mapLines(`${result.stderr ?? ''}\n${result.stdout ?? ''}`, fileName, absolute, resource);
        return parseFailure(
          absolute,
          'go',
          lines.length > 0 ? lines : [`go run exited with code ${result.status ?? result.signal}`],
        );
      }
      stdout = result.stdout;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch {
    return parseFailure(absolute, 'go', ['GUDO evaluator did not produce valid JSON.', stdout.slice(0, 500)]);
  }

  if (!existsSync(cached)) {
    try {
      mkdirSync(dirname(cached), { recursive: true });
      const partial = `${cached}.${process.pid}.tmp`;
      writeFileSync(partial, stdout);
      renameSync(partial, cached);
    } catch {
      // The cache is an optimisation; a write failure is not an error.
    }
  }

  return validateDocument(absolute, document);
}
