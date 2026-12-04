import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderControllerBase } from '../src/generate/controller-base.js';
import { renderFormRequest } from '../src/generate/form-request.js';
import { routeParam } from '../src/generate/go/names.js';
import { laravelSingular, routeWildcard } from '../src/utils/laravel-singular.js';
import { pluralize } from '../src/utils/naming.js';
import type { UdoDocument } from '../src/types.js';

/**
 * Route parameters are named as Laravel's apiResource() names them, so route
 * model binding finds the controller's model parameter. The `pluralize`
 * package udo-gen uses elsewhere gives `media` and `datum` where Laravel's
 * Router gives `{medium}` and `{data}`.
 */

/** Each resource path and the wildcard Laravel 13.35's Router gives it, read from the real Router. */
const ROUTER: Record<string, string> = {
  media: 'medium', data: 'data', 'order-items': 'order_item', statuses: 'status', people: 'person',
  categories: 'category', berths: 'berth', analyses: 'analysis', criteria: 'criterion', addresses: 'address',
  news: 'news', series: 'series', boxes: 'box', quizzes: 'quiz', buses: 'bus', leaves: 'leaf', wolves: 'wolf',
  matrices: 'matrix', indices: 'index', men: 'man', children: 'child', taxa: 'taxon', metadata: 'metadata',
  'social-media': 'social_medium', serves: 'serf', moves: 'move', waves: 'wave',
};

describe("Laravel's singular for route parameters", () => {
  it('names each route parameter as the Router does', () => {
    for (const [path, wildcard] of Object.entries(ROUTER)) {
      expect(routeWildcard(path.replace(/-/g, '_')), path).toBe(wildcard);
    }
    expect(laravelSingular('')).toBe('');
    expect(laravelSingular('constructor')).toBe('constructor');
  });

  it('binds a Media model as {medium} and a Data model as {data} on every backend', async () => {
    const media: UdoDocument = {
      udoVersion: 1,
      resource: 'Media',
      fields: { path: { type: 'string', required: true, unique: true } },
      exclusive: [{ columns: ['caption', 'alt'] }],
    };
    media.fields.caption = { type: 'string', nullable: true };
    media.fields.alt = { type: 'string', nullable: true };
    const controller = await renderControllerBase(media);
    expect(controller).toContain('public function show(Media $medium): MediaResource');
    expect(controller).toContain('public function update(MediaRequest $request, Media $medium): MediaResource');
    const request = await renderFormRequest(media);
    expect(request).toContain("->ignore($this->route('medium'))");
    expect(request).toContain("$stored = $this->route('medium');");
    expect(routeParam(media)).toBe('medium');

    const data: UdoDocument = { udoVersion: 1, resource: 'Data', table: 'data', fields: { name: { type: 'string' } } };
    expect(await renderControllerBase(data)).toContain('public function show(Data $data): DataResource');
    expect(routeParam(data)).toBe('data');

    // A table that is not the resource's own plural binds by the table's singular.
    const custom: UdoDocument = { udoVersion: 1, resource: 'Product', table: 'shop_products', fields: { name: { type: 'string' } } };
    expect(await renderControllerBase(custom)).toContain('public function show(Product $shopProduct): ProductResource');
  });

  // The real inflector and Router, where a Laravel vendor directory is at hand (UDO_LARAVEL_VENDOR).
  const vendor = process.env.UDO_LARAVEL_VENDOR;
  const live = vendor !== undefined && existsSync(join(vendor, 'autoload.php')) && existsSync('/usr/share/dict/words');
  it.skipIf(!live)("agrees with Str::singular on every English word and its plural, and with the Router's wildcards", () => {
    const dir = mkdtempSync(join(tmpdir(), 'udo-singular-'));
    try {
      const words = readFileSync('/usr/share/dict/words', 'utf8')
        .split('\n')
        .filter((w) => /^[a-z]{3,}$/.test(w));
      const input = [...new Set([...words, ...words.map((w) => pluralize(w))])];
      writeFileSync(join(dir, 'in.txt'), input.join('\n'));
      writeFileSync(
        join(dir, 'singular.php'),
        `<?php
require ${JSON.stringify(join(vendor!, 'autoload.php'))};
$in = file($argv[1], FILE_IGNORE_NEW_LINES);
echo implode("\\n", array_map(fn ($w) => Illuminate\\Support\\Str::singular($w), $in)), "\\n";
$router = new Illuminate\\Routing\\Router(new Illuminate\\Events\\Dispatcher());
foreach (json_decode($argv[2], true) as $path) $router->apiResource($path, 'X');
foreach ($router->getRoutes() as $route) if (in_array('GET', $route->methods()) && str_ends_with($route->uri(), '}')) echo $route->uri(), "\\n";
`,
      );
      const out = execFileSync('php', ['-d', 'memory_limit=2G', join(dir, 'singular.php'), join(dir, 'in.txt'), JSON.stringify(Object.keys(ROUTER))], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }).split('\n');
      const php = out.slice(0, input.length);
      const differ = input.filter((w, i) => laravelSingular(w) !== php[i]);
      expect(differ.slice(0, 10), `${differ.length} words differ`).toEqual([]);
      const routes = out.slice(input.length).filter((l) => l !== '');
      expect(routes).toEqual(Object.entries(ROUTER).map(([path, wildcard]) => `${path}/{${wildcard}}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
