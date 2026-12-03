import { describe, expect, it } from 'vitest';
import { injectRoutes } from '../../src/generate/routes.js';
import type { ProjectConfig } from '../../src/config.js';
import type { UdoDocument } from '../../src/types.js';

function widget(overrides: Partial<UdoDocument> = {}): UdoDocument {
  return {
    udoVersion: 1,
    resource: 'Widget',
    table: 'widgets',
    fields: { name: { type: 'string' } },
    ...overrides,
  };
}

const EMPTY_ROUTES = `<?php\n\nuse Illuminate\\Support\\Facades\\Route;\n`;

const guarded: ProjectConfig = { routes: { middleware: ['auth:sanctum'] } };

describe('injectRoutes without routes config (legacy append)', () => {
  it('appends use-statement + apiResource line into an empty routes file', () => {
    const result = injectRoutes(EMPTY_ROUTES, widget());
    expect(result.changed).toBe(true);
    expect(result.contents).toContain('use App\\Http\\Controllers\\WidgetController;');
    expect(result.contents).toContain("Route::apiResource('widgets', WidgetController::class);");
    expect(result.contents).toContain('// >>> udo-gen:Widget');
  });

  it('warns that the appended line sits outside every middleware group', () => {
    const result = injectRoutes(EMPTY_ROUTES, widget());
    expect(result.warning).toMatch(/routes\.middleware/);
    expect(result.warning).toMatch(/outside every middleware group/);
  });

  it('is idempotent - second call does not duplicate the line', () => {
    const first = injectRoutes(EMPTY_ROUTES, widget());
    const second = injectRoutes(first.contents, widget());
    expect(second.changed).toBe(false);
    expect(second.contents).toBe(first.contents);
  });

  it('honours controller: "custom" by skipping', () => {
    const result = injectRoutes(`<?php\n`, widget({ controller: 'custom' }));
    expect(result.changed).toBe(false);
    expect(result.reason).toMatch(/custom/);
  });

  it('uses kebab-case path from the table name', () => {
    const result = injectRoutes(
      `<?php\n`,
      widget({ table: 'verification_codes', resource: 'VerificationCode' }),
    );
    expect(result.contents).toContain(
      "Route::apiResource('verification-codes', VerificationCodeController::class);",
    );
  });
});

describe('injectRoutes with routes.middleware (managed block)', () => {
  it('creates one block wrapped in the declared middleware', () => {
    const result = injectRoutes(EMPTY_ROUTES, widget(), guarded);
    expect(result.changed).toBe(true);
    expect(result.warning).toBeUndefined();
    expect(result.contents).toContain('// >>> udo-gen:routes');
    expect(result.contents).toContain("Route::middleware(['auth:sanctum'])->group(function () {");
    expect(result.contents).toContain(
      "    Route::apiResource('widgets', WidgetController::class);",
    );
    expect(result.contents).toContain('// <<< udo-gen:routes');
  });

  it('puts a second resource inside the same block, not a new one', () => {
    const first = injectRoutes(EMPTY_ROUTES, widget(), guarded);
    const second = injectRoutes(
      first.contents,
      widget({ resource: 'Gadget', table: 'gadgets' }),
      guarded,
    );
    expect(second.changed).toBe(true);
    expect(second.contents.match(/\/\/ >>> udo-gen:routes/g)).toHaveLength(1);
    expect(second.contents.match(/->group\(function \(\) \{/g)).toHaveLength(1);
    expect(second.contents).toContain("Route::apiResource('widgets', WidgetController::class);");
    expect(second.contents).toContain("Route::apiResource('gadgets', GadgetController::class);");
    expect(second.contents).toContain('use App\\Http\\Controllers\\GadgetController;');
  });

  it('is idempotent inside the block', () => {
    const first = injectRoutes(EMPTY_ROUTES, widget(), guarded);
    const second = injectRoutes(first.contents, widget(), guarded);
    expect(second.changed).toBe(false);
    expect(second.contents).toBe(first.contents);
  });

  it('rewrites its own entry when the write policy changes', () => {
    const open = injectRoutes(EMPTY_ROUTES, widget(), guarded);
    const closed = injectRoutes(open.contents, widget({ writes: 'readonly' }), guarded);
    expect(closed.changed).toBe(true);
    expect(closed.contents).toContain(
      "Route::apiResource('widgets', WidgetController::class)->only(['index', 'show']);",
    );
    expect(closed.contents.match(/Route::apiResource\('widgets'/g)).toHaveLength(1);
  });

  it('omits the group wrapper when middleware is declared empty', () => {
    const result = injectRoutes(EMPTY_ROUTES, widget(), { routes: { middleware: [] } });
    expect(result.contents).toContain('// >>> udo-gen:routes');
    expect(result.contents).not.toContain('->group(function () {');
    expect(result.contents).toContain("Route::apiResource('widgets', WidgetController::class);");
  });

  it('leaves a route the project moved by hand exactly where it is', () => {
    // The shape a consumer ends up with today: lines lifted out of the tail of
    // the file into their own guarded group, with ->except() and comments.
    const handMoved = `<?php

use App\\Http\\Controllers\\WidgetController;
use Illuminate\\Support\\Facades\\Route;

Route::middleware(['auth:sanctum', 'subscribed'])->group(function () {
    // >>> udo-gen:Widget
    // Writes are gated by the pipeline, so they are not re-registered.
    Route::apiResource('widgets', WidgetController::class)->except(['store']);
});
`;
    const result = injectRoutes(handMoved, widget(), guarded);
    expect(result.changed).toBe(false);
    expect(result.contents).toBe(handMoved);
    expect(result.reason).toMatch(/left where it is|already present/);
  });

  it('does not duplicate a hand-written route with no sentinel', () => {
    const handWritten = `<?php\n\nRoute::apiResource('widgets', WidgetController::class);\n`;
    const result = injectRoutes(handWritten, widget(), guarded);
    expect(result.changed).toBe(false);
  });

  it('registers read-only resources as index/show only', () => {
    const result = injectRoutes(EMPTY_ROUTES, widget({ writes: 'custom' }), guarded);
    expect(result.contents).toContain(
      "Route::apiResource('widgets', WidgetController::class)->only(['index', 'show']);",
    );
  });

  it('keeps maintaining an existing block even if the config is removed', () => {
    const withBlock = injectRoutes(EMPTY_ROUTES, widget(), guarded).contents;
    const result = injectRoutes(withBlock, widget({ resource: 'Gadget', table: 'gadgets' }));
    expect(result.changed).toBe(true);
    expect(result.contents.match(/\/\/ >>> udo-gen:routes/g)).toHaveLength(1);
    expect(result.contents).toContain("Route::apiResource('gadgets', GadgetController::class);");
  });
});
