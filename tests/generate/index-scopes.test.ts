import { describe, expect, it } from 'vitest';
import { validateDocument } from '../../src/authoring/result.js';
import { renderControllerBase } from '../../src/generate/controller-base.js';
import { renderModelExtension } from '../../src/generate/model-extension.js';
import { renderHandlers as renderGoHandlers, renderModelExtension as renderGoExtension } from '../../src/generate/go/render.js';
import { buildGoResource } from '../../src/generate/go/resource.js';
import { renderHandlers as renderRustHandlers, renderModelExtension as renderRustExtension } from '../../src/generate/rust/render.js';
import type { UdoDocument } from '../../src/types.js';

/**
 * Named scopes on the index (docs/WIRE.md section 10.2, docs/specs/11): each
 * is always applied to the index only, its body written by hand on each
 * backend, and one not written yet keeps every row, so an app whose model
 * extension predates the scope still runs.
 */

const doc: UdoDocument = {
  udoVersion: 1,
  resource: 'Article',
  timestamps: false,
  controller: { mode: 'auto', scopes: ['published', 'notArchived'], search: ['title'] },
  fields: { title: { type: 'string', required: true }, published_at: { type: 'dateTime', nullable: true } },
};

describe('named scopes on laravel', () => {
  it('applies each scope the model has, and skips one it does not have yet, on index only', async () => {
    const php = await renderControllerBase(doc);
    const index = php.slice(php.indexOf('public function index'), php.indexOf('public function store'));
    expect(index).toContain("foreach (['published', 'notArchived'] as $scope) {");
    expect(index).toContain('if ($query->hasNamedScope($scope)) {');
    expect(index).toContain('$query->{$scope}();');
    expect(php.slice(php.indexOf('public function show'))).not.toContain('hasNamedScope');
  });

  it('stubs a local scope per name in a new model extension', async () => {
    const php = await renderModelExtension(doc);
    expect(php).toContain('use Illuminate\\Database\\Eloquent\\Builder;');
    expect(php).toContain('public function scopePublished(Builder $query): void');
    expect(php).toContain('public function scopeNotArchived(Builder $query): void');
    expect(await renderModelExtension({ ...doc, controller: 'auto' })).toContain('    //\n}');
  });
});

describe('named scopes on laravel-go', () => {
  const r = buildGoResource(doc, undefined, 'app', new Map());

  it('applies each scope through the model method when it is written, before the search', () => {
    const go = renderGoHandlers(r);
    expect(go).toContain('type udoPublishedScope interface {');
    expect(go).toContain(
      '\tNotArchivedScope(r *web.Request, query *model.Builder[models.Article]) (*model.Builder[models.Article], error)',
    );
    expect(go).toContain('\tif scope, ok := row.(udoNotArchivedScope); ok {');
    const index = go.slice(go.indexOf('func udoIndex'), go.indexOf('func udoShow'));
    expect(index.indexOf('udoScopes(r, query)')).toBeLessThan(index.indexOf('udoSearch(r, query, term)'));
    expect(go.slice(go.indexOf('func udoShow'))).not.toContain('udoScopes');
  });

  it('stubs a method per scope in a new model extension', () => {
    const go = renderGoExtension(r);
    expect(go).toContain('\t"go.laravel.com/model"\n\t"go.laravel.com/web"');
    expect(go).toContain(
      'func (Article) PublishedScope(r *web.Request, query *model.Builder[Article]) (*model.Builder[Article], error) {\n\treturn query, nil\n}',
    );
  });
});

describe('named scopes on laravel-rust', () => {
  it('calls each scope on the model, falling back to a pass-through an inherent function replaces', () => {
    const rust = renderRustHandlers(doc);
    expect(rust).toContain('#[allow(dead_code)]\ntrait UnwrittenScopes {');
    expect(rust).toContain('    fn not_archived_scope(_request: &Request, query: Builder<Article>) -> Builder<Article> {\n        query\n    }');
    expect(rust).toContain('impl UnwrittenScopes for Article {}');
    const index = rust.slice(rust.indexOf('pub async fn index'), rust.indexOf('pub async fn show'));
    expect(index).toContain('    query = Article::published_scope(&request, query);\n    query = Article::not_archived_scope(&request, query);');
    expect(index.indexOf('published_scope')).toBeLessThan(index.indexOf('wire::search('));
  });

  it('stubs a function per scope in a new model extension', () => {
    const rust = renderRustExtension(doc);
    expect(rust).toContain('use laravel::db::Builder;\nuse laravel::http::Request;');
    expect(rust).toContain('    pub fn published_scope(_request: &Request, query: Builder<Self>) -> Builder<Self> {\n        query\n    }');
  });
});

describe('scope names', () => {
  const errors = (scopes: string[]) => {
    const result = validateDocument('/x/Article.udo.json', { ...doc, controller: { mode: 'auto', scopes } });
    return result.ok ? [] : result.errors;
  };

  it('accepts camelCase method names, each once', () => {
    expect(errors(['published', 'notArchived'])).toEqual([]);
    expect(errors(['not_archived']).join('\n')).toMatch(/scopes\/0: must match pattern/);
    expect(errors(['published', 'published']).join('\n')).toMatch(/must NOT have duplicate items/);
  });
});
