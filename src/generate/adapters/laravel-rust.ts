import type { Adapter } from '../adapter.js';

/**
 * The Laravel Rust backend adapter (crate `laravel-rust`): models, migrations,
 * validation, resources, controllers and routes in Rust, answering exactly
 * the HTTP contract in docs/WIRE.md so every frontend target works unchanged.
 *
 * Placeholder: registered so `--backend laravel-rust` and `"backend":
 * "laravel-rust"` resolve, but it has no artifacts and no `migrate` hook yet.
 * Artifact names must carry the `rust-` prefix (`rust-model`,
 * `rust-migration`, ...) and templates live in `templates/rust/`. See
 * docs/backends/laravel-rust.md.
 */
export const laravelRustAdapter: Adapter = {
  name: 'laravel-rust',
  description: 'Laravel Rust (crate laravel-rust): Rust models, migrations, validation, resources, controllers, routes',
  artifacts: [],
};
