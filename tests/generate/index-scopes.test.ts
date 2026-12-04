import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { validateDocument } from '../../src/authoring/result.js';
import { renderControllerBase } from '../../src/generate/controller-base.js';
import { renderModelExtension } from '../../src/generate/model-extension.js';
import { scopeProblems } from '../../src/generate/scope-check.js';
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
    const index = php.slice(php.indexOf('public function index'), php.indexOf('protected function udoApplyScopes'));
    expect(index).toContain("$this->udoApplyScopes($query, ['published', 'notArchived']);");
    const apply = php.slice(php.indexOf('protected function udoApplyScopes'), php.indexOf('public function store'));
    // Applied through scopes(), which goes straight to the model's scope (never a builder method)
    // and groups its conditions; one not written, misspelt or needing arguments is logged once.
    expect(apply).toContain(
      "if ($query->hasNamedScope($scope) && (new \\ReflectionMethod($model, $method))->getNumberOfRequiredParameters() <= 1) {",
    );
    expect(apply).toContain('$query->scopes([$scope]);');
    expect(apply).toContain("} elseif (! isset($logged[$model::class][$scope])) {");
    expect(apply).toContain(
      "\\Illuminate\\Support\\Facades\\Log::warning('udo: a named scope is not written, or needs arguments, so the index keeps every row', [",
    );
    // Written in full, so a resource named Log or Builder still compiles.
    expect(php).not.toContain('use Illuminate\\Support\\Facades\\Log;');
    expect(php).not.toContain('use Illuminate\\Database\\Eloquent\\Builder;');
    expect(php.slice(php.indexOf('public function show'))).not.toContain('udoApplyScopes');
    expect(await renderControllerBase({ ...doc, controller: { mode: 'auto' } })).not.toContain('Log');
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
    // Through the framework's Scope, which brackets what the scope adds, so an OrWhere in its
    // body cannot widen the tenant, soft-delete and ownership filters.
    expect(go).toContain(
      [
        '\t\tquery = query.Scope(func(q *model.Builder[models.Article]) *model.Builder[models.Article] {',
        '\t\t\tscoped, failed := scope.NotArchivedScope(r, q)',
        '\t\t\tif failed != nil {',
        '\t\t\t\terr = failed',
        '',
        '\t\t\t\treturn q',
        '\t\t\t}',
        '',
        '\t\t\treturn scoped',
        '\t\t})',
      ].join('\n'),
    );
    expect(go).not.toMatch(/query, err = scope\./);
    // One not written, or written with another signature, is logged once.
    expect(go).toContain(
      '\t\tudogen.UnwrittenScope("Article", "published", "func (Article) PublishedScope(r *web.Request, query *model.Builder[Article]) (*model.Builder[Article], error)")',
    );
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
    expect(rust).toContain(
      '    fn not_archived_scope(_request: &Request, query: Builder<Article>) -> Builder<Article> {\n' +
        '        wire::unwritten_scope("Article", "notArchived", "not_archived_scope");\n        query\n    }',
    );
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

  it("accepts a name Laravel's builder also has, as the index calls the scope through scopes()", () => {
    // $query->scopes(['latest']) reaches scopeLatest, not Builder::latest(),
    // and Go (LatestScope) and Rust (latest_scope) never shared a namespace
    // with the builder, so no name breaks on any backend.
    expect(errors(['latest', 'oldest', 'with', 'withTrashed', 'where', 'count'])).toEqual([]);
  });
});

describe('udo check and named scopes', () => {
  const root = mkdtempSync(join(tmpdir(), 'udo-scope-check-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  it('reports a laravel scope not written, misspelt or needing arguments', () => {
    expect(scopeProblems(doc, 'laravel', root)).toEqual([
      expect.stringMatching(/^Article: the named scope 'published' has no scopePublished method in app\/Models\/Article\.php; write `public function scopePublished\(Builder \$query\): void`/),
      expect.stringMatching(/'notArchived' has no scopeNotArchived method/),
    ]);
    write(
      'app/Models/Article.php',
      '<?php\nclass Article extends ArticleBase\n{\n    public function scopePublishd(Builder $q): void {}\n\n    #[Scope]\n    protected function notArchived(Builder $query, string $since): void {}\n}\n',
    );
    const problems = scopeProblems(doc, 'laravel', root);
    expect(problems[0]).toMatch(/'published' has no scopePublished method/);
    expect(problems[1]).toMatch(/'notArchived' needs arguments the index cannot give \(Builder \$query, string \$since\), so the index skips it/);
    write(
      'app/Models/Article.php',
      '<?php\nclass Article extends ArticleBase\n{\n    public function scopePublished(Builder $query): void {}\n\n    #[Scope]\n    protected function notArchived(Builder $query, ?string $since = null): void {}\n}\n',
    );
    expect(scopeProblems(doc, 'laravel', root)).toEqual([]);
  });

  it('reports a Go method missing or of another signature, in any file of models/', () => {
    write('models/article.go', 'package models\n\nfunc (Article) PublishedScope(q *model.Builder[Article]) *model.Builder[Article] { return q }\n');
    const problems = scopeProblems(doc, 'laravel-go', root);
    expect(problems[0]).toMatch(/'published' has a PublishedScope method of another signature, which the index skips; write `func \(Article\) PublishedScope\(r \*web\.Request/);
    expect(problems[1]).toMatch(/'notArchived' has no NotArchivedScope method in models\/article\.go/);
    write('models/article.go', 'package models\n\nfunc (a *Article) PublishedScope(_ *web.Request, query *model.Builder[Article]) (*model.Builder[Article], error) {\n\treturn query, nil\n}\n');
    write('models/article_scopes.go', 'package models\n\nfunc (Article) NotArchivedScope(\n\tr *web.Request,\n\tquery *model.Builder[Article],\n) (*model.Builder[Article], error) {\n\treturn query, nil\n}\n');
    expect(scopeProblems(doc, 'laravel-go', root)).toEqual([]);
    // Unnamed parameters, an aliased import and named results are the same signature to Go.
    write('models/article.go', 'package models\n\nfunc (Article) PublishedScope(*web.Request, *model.Builder[Article]) (*model.Builder[Article], error) {\n\treturn nil, nil\n}\n');
    write('models/article_scopes.go', 'package models\n\nfunc (Article) NotArchivedScope(r *lweb.Request, query *m.Builder[Article]) (q *m.Builder[Article], err error) {\n\treturn query, nil\n}\n');
    expect(scopeProblems(doc, 'laravel-go', root)).toEqual([]);
    rmSync(join(root, 'models/article_scopes.go'));
  });

  it('reports a Rust function missing from the model extension', () => {
    write('src/models/article.rs', 'impl Article {\n    pub fn published_scope(_request: &Request, query: Builder<Self>) -> Builder<Self> {\n        query\n    }\n}\n');
    expect(scopeProblems(doc, 'laravel-rust', root)).toEqual([
      expect.stringMatching(/'notArchived' has no `not_archived_scope` function in src\/models\/article\.rs; write `pub fn not_archived_scope/),
    ]);
  });
});
