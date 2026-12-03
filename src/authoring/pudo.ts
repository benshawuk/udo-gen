import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDocument, type ParseResult } from './result.js';

/**
 * `{Resource}.pudo.php`: a PHP class extending `Pudo\Resource`, evaluated by
 * `php/eval-pudo.php` with the PHP CLI, which prints the UDO v1 document as
 * JSON. Needs PHP 8.1+ on PATH.
 */

const here = dirname(fileURLToPath(import.meta.url));
const PUDO_EVAL_PATH = resolve(here, '..', '..', 'php', 'eval-pudo.php');

export function parsePudoFile(filePath: string): ParseResult {
  const absolute = resolve(filePath);

  const result = spawnSync('php', [PUDO_EVAL_PATH, absolute], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    const isMissingPhp = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    return {
      ok: false,
      filePath: absolute,
      stage: 'php',
      errors: [
        isMissingPhp
          ? `'php' binary not found on PATH. PUDO files (.pudo.php) need a PHP 8.1+ CLI to evaluate.`
          : result.error.message,
      ],
    };
  }

  if (result.status !== 0) {
    const lines = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      ok: false,
      filePath: absolute,
      stage: 'php',
      errors: lines.length > 0 ? lines : [`php exited with code ${result.status}`],
    };
  }

  let document: unknown;
  try {
    document = JSON.parse(result.stdout);
  } catch {
    return {
      ok: false,
      filePath: absolute,
      stage: 'php',
      errors: ['PUDO evaluator did not produce valid JSON.', result.stdout.slice(0, 500)],
    };
  }

  return validateDocument(absolute, document);
}
