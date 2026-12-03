import { parseJsoncUdoFile } from './authoring/jsonc.js';
import { parsePudoFile } from './authoring/pudo.js';
import { parseGudoFile } from './authoring/gudo.js';
import { parseRudoFile } from './authoring/rudo.js';
import type { ParseResult } from './authoring/result.js';

export {
  validateDocument,
  parseFailure,
  type ParseFailure,
  type ParseResult,
  type ParseStage,
  type ParseSuccess,
} from './authoring/result.js';

/**
 * The file-name suffixes of every authoring format, for code that discovers
 * UDO files in a directory.
 */
export const UDO_FILE_SUFFIXES = ['.udo.json', '.pudo.php', '.gudo.go', '.rudo.rs'] as const;

/** True when `filePath` names a UDO in any authoring format. */
export function isUdoFile(filePath: string): boolean {
  return UDO_FILE_SUFFIXES.some((suffix) => filePath.endsWith(suffix));
}

/**
 * Parses a master file in any authoring format and validates it against the
 * v1 schema. Every format yields the same document, so generators never know
 * the difference. Routing is by extension:
 *
 *   .php  PUDO, a PHP class extending Pudo\Resource   (src/authoring/pudo.ts)
 *   .go   GUDO, the Go-native format                  (src/authoring/gudo.ts)
 *   .rs   RUDO, the Rust-native format                (src/authoring/rudo.ts)
 *   else  JSONC (.udo.json)                           (src/authoring/jsonc.ts)
 */
export function parseUdoFile(filePath: string): ParseResult {
  if (filePath.endsWith('.php')) return parsePudoFile(filePath);
  if (filePath.endsWith('.go')) return parseGudoFile(filePath);
  if (filePath.endsWith('.rs')) return parseRudoFile(filePath);
  return parseJsoncUdoFile(filePath);
}
