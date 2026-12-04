# 09 - Frontend defaults in project config

Status: built. `resolveFrontendSettings` in `src/config.ts` resolves the four
settings for `udo gen`, `udo check` and `planAndGenerate`; tests:
`tests/frontend-config.test.ts`. `--resource-page-runtime` and
`--no-resource-page-runtime` were added as the flag twins of the new setting.

## Problem

Field note, friction 6:

> **The React scaffold pages landed as thirteen `features/*/x-page.tsx`
> files** that a designed product deletes straight away. A `--no-scaffold-page`
> flag (or a config default) would save the cleanup; the `lib/udo-ui`
> runtime is still useful for an admin table.

The flag exists: `--no-react-page` (commit `221401a`) skips both the page and
the `lib/udo-ui` runtime. Two things remain:

1. A flag has to be repeated on every `udo gen`; a project that never wants
   pages should say so once. `laravel/api` already works around the same
   problem for the frontend root with a package script
   (`"udo:gen": "udo gen --frontend-root frontend"`).
2. The field note wanted the runtime kept while the pages go; the flag
   removes both.

## Proposal

`udo/config.json` gains an optional `frontend` object:

```jsonc
{
  "frontend": {
    "target": "react",          // default for --target
    "root": "frontend",         // default for --frontend-root
    "reactPage": false,         // default for --[no-]react-page
    "resourcePageRuntime": true // new: keep lib/udo-ui even when pages are off
  }
}
```

Precedence: explicit CLI flag, then config, then built-in default. Commander
cannot tell an explicit `--react-page` from its default, so the options
without explicit defaults in commander (`target`, `frontendRoot`) must lose
their commander defaults and be resolved in the action; `--no-react-page`
gains a positive `--react-page` twin so a flag can override a config `false`.

`resourcePageRuntime` defaults to the value of `reactPage` (today's
behaviour: both or neither). The `resource-page-runtime` artifact's
`enabled` reads `ctx.options.resourcePageRuntime ?? ctx.options.reactPage !== false`.

`schema/udo-config.schema.json`, `src/config.ts` (`ProjectConfig`) and the
README "Project config" section gain the object.

## What each generator emits

Nothing new; the config only changes which already-existing artifacts are
enabled and where the frontend root is.

## Backwards compatibility

No config, or a config without `frontend`, behaves exactly as today. laravel/api
can drop `--frontend-root frontend` from its script once it adds the config
(optional).

## Tests to write

1. Config schema accepts the object and rejects unknown keys.
2. Precedence: flag over config over default, for each of the four settings,
   including `--react-page` overriding `reactPage: false`.
3. `reactPage: false, resourcePageRuntime: true` writes the runtime and no
   page.
4. An invalid `target` in config errors with the known target list.
