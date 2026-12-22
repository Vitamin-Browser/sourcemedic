# Changelog

## 0.1.0-alpha.1

- `unminifyJs(code, { mode })` for editing and sharing: `fast` pretty-prints with no hazard analysis, `hold` (default) keeps identifiable stringified functions as shipped, `safe` leaves the file as shipped when a `toString` receiver is unknown.
- `sourceTextHazards` is a linear source-text analyzer. Precise `protectedRenameBindings` stays in the service for verified maps; on a 2 MB production bundle it took minutes, which is too slow for interactive editing. Number formatting (`n.toString(16)`), `Object.prototype.toString.call(x)` and other builtin `toString` methods are not treated as function-source reads.
- Valid JavaScript is parsed as JavaScript first: `a < b, c > (d)` is no longer read as a TypeScript generic call.
- `normalizeJs` keeps a parenthesized string statement (`("use strict"), f()`) from becoming a directive, and leaves `declare var a, b` whole.
- Maps count lines as JavaScript does (lone CR, U+2028 and U+2029 end a line).
- `applyJsManifest` skips variables that sloppy mode ties together (`sloppy_mode_alias`), keeps JSX component names capitalized, and no longer fails on an exported function with parameters.

## 0.1.0-alpha.0

First release. This is the AST engine that Sliverback shipped as `src/ast_transform.mjs` (`@vitamin-browser/sliverback/ast`), moved into its own package so that SourceMedic, Sliverback and Vitamin share one copy. Its output is byte-identical to Sliverback 0.1.0-alpha.2.

- `normalizeJs`, `applyJsManifest`, `buildShippedMap`, `parseJsSafe`, `traverse` (the engine's own `@babel/traverse`: scopes only compare equal within one copy), `indexScopes`, `findEvalScopes`, `collectFreeGlobalsByScope`, `collectSnippet`, `RESERVED_AND_BUILTINS`, `BROWSER_GLOBALS`, with TypeScript declarations.
- New `normalizeJs` option `holdSourceRegions`, taken from the SourceMedic service's own normalizer, which this package replaces. When the `hazards` analyzer reports `sourceSensitive` with `sourceRegions`, only those functions and classes are printed exactly as shipped (and mapped onto themselves). The rest of the program is still normalized. It is off by default: a source-sensitive program then comes back unchanged, as before.
- Two differences from the old service normalizer:
  - Holding is stricter: a region that matches no function or class now leaves the input as shipped, instead of being reprinted.
  - `normalizeJs` now uses this engine's rules throughout:
    - The text is Babel's output whether or not a map is asked for. The old normalizer ran js-beautify when no map was asked for.
    - Reserved words and builtins keep the bracket form: `o["default"]`, `x["catch"]`.
    - Parsing uses error recovery, with more syntax plugins.
    - Input that does not parse comes back unchanged. The old normalizer returned it beautified.
