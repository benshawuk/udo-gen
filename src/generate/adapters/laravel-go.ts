import type { Adapter } from '../adapter.js';

/**
 * The Laravel Go backend adapter (go.laravel.com): models, migrations,
 * validation, resources, controllers and routes in Go, answering exactly the
 * HTTP contract in docs/WIRE.md so every frontend target works unchanged.
 *
 * Placeholder: registered so `--backend laravel-go` and `"backend":
 * "laravel-go"` resolve, but it has no artifacts and no `migrate` hook yet.
 * Artifact names must carry the `go-` prefix (`go-model`, `go-migration`, ...)
 * and templates live in `templates/go/`. See docs/backends/laravel-go.md.
 */
export const laravelGoAdapter: Adapter = {
  name: 'laravel-go',
  description: 'Laravel Go (go.laravel.com): Go models, migrations, validation, resources, controllers, routes',
  artifacts: [],
};
