# 06 - `controller: custom` versus `writes: custom`

Status: built (ruling R6.1 as recommended: the knobs stay independent). The PUDO `$controller` property, the `udo validate` notes (`ParseSuccess.notes`) and the matrix in docs/SPEC.md section 3.5.

## Problem

Field note, small things:

> `Controller::auto()` with `writes = 'custom'` still needs `controller()`
> returning `'custom'` or the routes get injected; two knobs saying one thing.

They are not one thing, but the difference is not visible from the UDO:

| | `controller: "auto"` (default) | `controller: "custom"` |
| --- | --- | --- |
| `writes: "open"` (default) | full `apiResource`, CRUD base + extension, TS write schemas | no controller files, no route; TS write schemas still emitted |
| `writes: "readonly"` | `->only(['index','show'])`, read-only base, TS without write schemas | nothing routed; TS without write schemas |
| `writes: "custom"` | `->only(['index','show'])`, read-only base, extension registers its own writes; TS without write schemas | nothing routed; TS without write schemas |

So `writes` shapes the **TS and URPC surface** (and trims the generated base),
while `controller` decides whether **anything is routed or generated server
side**. Paperclip wanted "nothing routed", which is `controller: "custom"`,
and set `writes: "custom"` as well so the TS module would not advertise
`createSchema`. Implex relies on the other combination: 10 of its resources
are `writes: "custom"` with an `auto` controller and use the generated
index/show.

Two frictions are real: the PUDO boilerplate (a whole method to return one
string) and the absence of any hint that `writes: "custom"` alone still
routes the read half.

## Proposal

1. **Keep both knobs** (Implex depends on the distinction; merging them would
   remove its generated read routes).
2. **PUDO property shortcut.** `Pudo\Resource` gains
   `protected string $controller = 'auto';`. `toDocument()` uses the
   `controller()` method's return value when the subclass overrides the
   method, else the property. `protected string $controller = 'custom';` is
   then the one-line form. (PHP allows a property and a method with the same
   name.) Setting the property to anything but `'auto'` or `'custom'` throws.
3. **`udo validate` notes.** A new, non-failing `notes` channel in
   `ParseSuccess` (`notes?: string[]`), printed dimmed by the CLI:
   - `writes: "custom"` with an `auto` controller:
     `index and show are generated and routed; writes live in the extension. Set controller: "custom" to route nothing.`
   - `writes: "readonly"` with `controller: "custom"`:
     `nothing is routed; writes only trims the TS write schemas.`
   Notes never fail validation and are not printed by `udo gen` unless
   `--verbose`.
4. **Docs.** Put the matrix above in `docs/SPEC.md` 3.5 and the README "Write
   policy" section.

## Syntax

JSON unchanged. PUDO:

```php
class Message extends Resource
{
    protected string $writes = 'custom';
    protected string $controller = 'custom';   // new shortcut
}
```

## What each generator emits

Nothing changes in any generator. The property compiles to the same
`"controller": "custom"` the method produces today.

## Regen / scaffold-once

None touched.

## Backwards compatibility

- Existing PUDOs that override `controller()` keep working and win over the
  property. A PUDO that declares a `$controller` property for its own
  purposes today would now be read as the knob; grep of Paperclip, Implex,
  fileuploader, keel/api and zoope shows none.
- JSON UDOs: unchanged.
- `ParseSuccess` gains an optional field; additive.

## Tests to write

1. PUDO: property `'custom'` gives `controller: "custom"`; method override
   wins over the property; invalid property value throws.
2. `tests/pudo.test.ts` schema-derived coverage still passes.
3. Validate notes for both combinations; no notes for the others; exit code
   0; `udo gen` prints nothing extra without `--verbose`.

## Open questions

- **Ben's ruling needed (R6.1): should `writes: "custom"` plus
  `controller: "custom"` be the documented Paperclip pattern, or should
  `controller: "custom"` alone also drop the TS write schemas?** Recommended:
  keep them independent (a custom controller can still accept the generated
  `Create` payload, which is useful), and document the pair.
