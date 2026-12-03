import { resolve } from 'node:path';
import { parseFailure, type ParseResult } from './result.js';

/**
 * `{Resource}.gudo.go`: the Go-native authoring format (GUDO), mirroring PUDO.
 * The runtime is the Go module in `go/`; this function will run it (for
 * example `go run` over a small evaluator, as `php/eval-pudo.php` does for
 * PUDO), parse the JSON it prints and pass it to `validateDocument`.
 *
 * Contract for the implementation:
 *  - return `validateDocument(absolute, document)` on success, so the schema
 *    stage and its messages are shared with every other format;
 *  - return a failure with stage `go` for anything before that (no `go`
 *    toolchain on PATH, a compile error, a non-zero exit, output that is not
 *    JSON), one readable message per line of the toolchain's output;
 *  - never throw.
 */
export function parseGudoFile(filePath: string): ParseResult {
  return parseFailure(resolve(filePath), 'go', [
    'GUDO files (.gudo.go) are not implemented yet.',
  ]);
}
