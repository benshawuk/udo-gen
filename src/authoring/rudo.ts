import { resolve } from 'node:path';
import { parseFailure, type ParseResult } from './result.js';

/**
 * `{Resource}.rudo.rs`: the Rust-native authoring format (RUDO), mirroring
 * PUDO. The runtime is the crate in `rust/`; this function will build and run
 * an evaluator over the file, parse the JSON it prints and pass it to
 * `validateDocument`.
 *
 * Contract for the implementation:
 *  - return `validateDocument(absolute, document)` on success, so the schema
 *    stage and its messages are shared with every other format;
 *  - return a failure with stage `rust` for anything before that (no `cargo`
 *    on PATH, a compile error, a non-zero exit, output that is not JSON), one
 *    readable message per line of the toolchain's output;
 *  - never throw.
 */
export function parseRudoFile(filePath: string): ParseResult {
  return parseFailure(resolve(filePath), 'rust', [
    'RUDO files (.rudo.rs) are not implemented yet.',
  ]);
}
