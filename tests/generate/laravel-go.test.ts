import { describe, it } from 'vitest';

/**
 * The laravel-go backend adapter (src/generate/adapters/laravel-go.ts). Owned by the
 * laravel-go agent. Its tests should cover every artifact (names prefixed
 * `go-`), the migrate hook, and the docs/WIRE.md checklist against the
 * fixtures in tests/fixtures/wire/.
 */
describe('laravel-go backend', () => {
  it.skip('generates the Go API for every corpus UDO', () => {});
  it.skip('answers the docs/WIRE.md contract for tests/fixtures/wire/Project.udo.json', () => {});
});
