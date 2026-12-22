# @vitamin-browser/js-ast

The JavaScript AST engine shared by [SourceMedic](https://github.com/Vitamin-Browser/sourcemedic),
[Sliverback](https://github.com/Vitamin-Browser/sliverback) and Vitamin. It is one small package so that no repo keeps its own copy of the normalizer or the renamer:

- **`normalizeJs`**: deterministic, behaviour-preserving readability rewrites of shipped JavaScript, with an exact Source Map v3 back to the input.
- **`unminifyJs`**: the same printer with editing/sharing modes: `fast` (no hazard analysis), `hold` (keep identifiable stringified functions, default), `safe` (leave the file as shipped when a `toString` receiver is unknown). `sourceTextHazards` is the cheap analyzer those modes use; SourceMedic's `protectedRenameBindings` remains the precise one for verified maps.
- **`applyJsManifest`**: scope-safe lexical and property renaming as exact span edits. The result is checked to still parse, and its map is chained through normalization to the shipped bytes.
- **`buildShippedMap`**: a Source Map v3 from a shipped asset's tokens back to readable workspace modules.
- **Scope primitives** that rename manifests are keyed by: `indexScopes`, `findEvalScopes`, `collectFreeGlobalsByScope` and `collectSnippet`.
- **`traverse`**: the engine's own `@babel/traverse`. Babel `Scope` and `Binding` objects belong to one copy of traverse, so when you compare the scopes these functions return (or the scope tables `extend` receives) with your own `path.scope`, traverse with this one. A dev-linked or un-deduplicated install has two copies, and lookups across them silently miss.

ESM only, Node.js 22 or later, Babel 8.

```sh
npm install @vitamin-browser/js-ast
```

## Normalize

```js
import { normalizeJs } from '@vitamin-browser/js-ast';

const { ok, code, sourcemap } = normalizeJs('var a=1,b=!0;a&&f(b);o["x"]=0x1f', { sourceMap: true });
// var a = 1;
// var b = true;
// if (a) {
//   f(b);
// }
// o.x = 31;
```

The rewrites are:

- `!0` / `!1` become `true` / `false`.
- `obj["prop"]` becomes `obj.prop`. Reserved words and builtins (`RESERVED_AND_BUILTINS`) keep the bracket form.
- `var a, b` and `a, b;` are split into separate statements in any statement list, and `return a, b` is split inside functions.
- A statement-level `a && b()` or `a ? b() : c()` becomes an `if`.
- `\x41`, `0x1f` and `1e3` are written plainly.

`void 0` is kept as written. The code never depends on `sourceMap`, so normalizing the same input again later gives a map for exactly the code you already have. Input that does not parse comes back unchanged with `ok: false`.

Options:

| Option | Default | |
| --- | --- | --- |
| `sourceMap` | `false` | Return a map from the normalized code to the input. |
| `sourceFileName` | `original.min.js` | `sources[0]` of that map. |
| `hazards` | `null` | `(ast) => RenameHazards`. A `sourceSensitive` program (one that reads function source text) comes back as shipped. |
| `holdSourceRegions` | `false` | With a `sourceSensitive` program, print only the hazard analyzer's `sourceRegions` exactly as shipped (each region maps onto itself token by token) and normalize the code around them. If a region cannot be held (a method, an exported declaration, or unknown), the whole input comes back as shipped. |

`unminifyJs` is the entry point for editors and live sharing. `fast` skips hazard analysis (Sliverback capture already does this). `hold` runs `sourceTextHazards`, a linear walk, and keeps only the functions it can name; a 2 MB bundle stays in the same few seconds as `normalizeJs`. `safe` refuses to reprint when any `toString` receiver is unknown. Number formatting (`n.toString(16)`) and `Object.prototype.toString.call(x)` are not treated as function-source reads. Precise whole-file value flow (`protectedRenameBindings`) is for verified maps: on that same 2 MB bundle it took minutes.

```js
import { unminifyJs } from '@vitamin-browser/js-ast';

unminifyJs('var z=1e3;function a( b ){return b+1}console.log(a.toString())').code;
// var z = 1000;
// function a( b ){return b+1}
// console.log(a.toString());

unminifyJs(minifiedBundle, { mode: 'fast' }).code; // pretty-print, no holding
```

SourceMedic's precise analyzer is `protectedRenameBindings` from `@vitamin-browser/sourcemedic-service/rename_hazards.mjs`:

```js
import { protectedRenameBindings } from '@vitamin-browser/sourcemedic-service/rename_hazards.mjs';

normalizeJs('var z=1e3;function a( b ){return b+1}console.log(a.toString())',
  { hazards: protectedRenameBindings, holdSourceRegions: true }).code;
// var z = 1000;
// function a( b ){return b+1}
// console.log(a.toString());
```

## Rename

```js
import { normalizeJs, applyJsManifest } from '@vitamin-browser/js-ast';

const norm = normalizeJs(shipped, { sourceMap: true });
const out = applyJsManifest(norm.code, { a: 'total', 's1:b': 'item', 'c@2': 'quantity' }, {
  virtualPath: 'src/app.js',
  normSourceMap: norm.sourcemap, // the result's map then points at the shipped bytes
});
// out.code, out.sourcemap, out.stats.applied_map / collisions / collision_details
```

Manifest keys can take three forms:

- `s<N>:<name>`: scoped, numbered the way `indexScopes` numbers scopes.
- `<name>@<line>`: the binding declared on that line.
- `<name>`: a bare name, applied in every scope, or only the program scope with `bareKeyScope: 'root'`.

A rename that would collide with something is skipped and counted. That includes a sibling binding, a captured or shadowed name, a free global, a host global (`BROWSER_GLOBALS`) or a reserved word. With `disambiguate: true` the first free `<name>2..39` is taken instead.

Exported names never change: `export const a` becomes `const x; export { x as a }`. Scopes holding `eval` or `with` are left alone, and so are names the `hazards` analyzer protects, `inlineHandlerNames` and `forbiddenRootNames`.

`propRenames` renames a property name at every non-computed position. For smarter edits, `extend(ctx)` runs after the binding edits, with the AST, the MagicString being edited and the scope tables, and can add its own span edits.

## Shipped maps

```js
import { buildShippedMap } from '@vitamin-browser/js-ast';

const { map, report } = buildShippedMap({ shipped, file: 'app.min.js', modules: [{ path: 'src/app.js', code: out.code, map: out.sourcemap }] });
```

Positions come from inverting each module's own map, and only token starts that agree are kept. Without a map, tokens are paired by index only when both token streams match on every non-identifier token; otherwise no map is produced.

## License

MIT
