import { describe, it } from 'vitest';

/**
 * The laravel-rust backend adapter (src/generate/adapters/laravel-rust.ts). Owned by the
 * laravel-rust agent. Its tests should cover every artifact (names prefixed
 * `rust-`), the migrate hook, and the docs/WIRE.md checklist against the
 * fixtures in tests/fixtures/wire/.
 */
describe('laravel-rust backend', () => {
  it.skip('generates the Rust API for every corpus UDO', () => {});
  it.skip('answers the docs/WIRE.md contract for tests/fixtures/wire/Project.udo.json', () => {});
});
