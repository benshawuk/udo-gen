import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UdoDocument } from '../types.js';
import { indexScopes, scopeSnake, scopeTitle } from '../utils/doc.js';
import { pascalToSnake } from '../utils/naming.js';
import { modelFile } from './go/names.js';

/**
 * The named scopes a UDO declares that the project's model extension does not
 * implement as the generated index calls them (docs/WIRE.md section 10.2): a
 * scope not written, misspelt, or written with another signature keeps every
 * row, so `udo check` says so. One line per problem; none when every scope is
 * written. It reads the files only, so it is a guide, not a compiler: the Go
 * method may live in any file of `models/`, and on `laravel-rust` a function
 * with the right name but the wrong signature fails to compile anyway.
 */
export function scopeProblems(doc: UdoDocument, backend: string, root: string): string[] {
  const scopes = indexScopes(doc);
  if (scopes.length === 0) return [];
  const say = (scope: string, what: string) =>
    `${doc.resource}: the named scope '${scope}' ${what}, so the index keeps every row it would leave out.`;
  if (backend === 'laravel-go') {
    const dir = join(root, 'models');
    const sources = existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.endsWith('.go') && !name.endsWith('_test.go'))
          .map((name) => readFileSync(join(dir, name), 'utf8'))
      : [];
    const R = doc.resource;
    return scopes.flatMap((scope) => {
      const name = `${scopeTitle(scope)}Scope`;
      const head = new RegExp(`func\\s*\\(\\s*(?:\\w+\\s+)?\\*?${R}\\s*\\)\\s*${name}\\s*\\(`);
      // Parameters and results named or not, and the web and model
      // packages under any import name: Go accepts each, so the index does.
      const named = (type: string) => `(?:\\w+\\s+)?${type}`;
      const builder = `\\*(?:\\w+\\.)?Builder\\s*\\[\\s*${R}\\s*\\]`;
      const exact = new RegExp(
        `func\\s*\\(\\s*(?:\\w+\\s+)?\\*?${R}\\s*\\)\\s*${name}\\s*` +
          `\\(\\s*${named('\\*(?:\\w+\\.)?Request')}\\s*,\\s*${named(builder)}\\s*,?\\s*\\)\\s*` +
          `\\(\\s*${named(builder)}\\s*,\\s*${named('error')}\\s*,?\\s*\\)`,
      );
      const signature = `func (${R}) ${name}(r *web.Request, query *model.Builder[${R}]) (*model.Builder[${R}], error)`;
      if (sources.some((source) => exact.test(source))) return [];
      if (sources.some((source) => head.test(source))) {
        return [say(scope, `has a ${name} method of another signature, which the index skips; write \`${signature}\``)];
      }
      return [say(scope, `has no ${name} method in models/${modelFile(doc)}.go; write \`${signature}\``)];
    });
  }
  if (backend === 'laravel-rust') {
    const file = join(root, 'src/models', `${pascalToSnake(doc.resource)}.rs`);
    const source = existsSync(file) ? readFileSync(file, 'utf8') : '';
    return scopes.flatMap((scope) => {
      const fn = `${scopeSnake(scope)}_scope`;
      if (new RegExp(`\\bfn\\s+${fn}\\s*\\(`).test(source)) return [];
      return [
        say(
          scope,
          `has no \`${fn}\` function in src/models/${pascalToSnake(doc.resource)}.rs; write \`pub fn ${fn}(request: &Request, query: Builder<Self>) -> Builder<Self>\` in an \`impl ${doc.resource}\` block`,
        ),
      ];
    });
  }
  // laravel: a local scope scopeName, or a #[Scope] method name, taking the builder alone.
  const file = join(root, 'app/Models', `${doc.resource}.php`);
  const source = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return scopes.flatMap((scope) => {
    const legacy = `scope${scopeTitle(scope)}`;
    const found =
      new RegExp(`function\\s+${legacy}\\s*\\(([^)]*)\\)`, 'i').exec(source) ??
      new RegExp(`#\\[\\s*(?:\\\\?Illuminate\\\\Database\\\\Eloquent\\\\Attributes\\\\)?Scope\\s*\\][^{;]*?function\\s+${scope}\\s*\\(([^)]*)\\)`, 'i').exec(source);
    const write = `write \`public function ${legacy}(Builder $query): void\``;
    if (!found) return [say(scope, `has no ${legacy} method in app/Models/${doc.resource}.php; ${write}`)];
    const required = found[1]!
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p !== '' && !p.includes('=') && !p.includes('...'));
    if (required.length > 1) return [say(scope, `needs arguments the index cannot give (${found[1]!.trim()}), so the index skips it; ${write}`)];
    return [];
  });
}
