/**
 * @vitamin-browser/js-ast: the shared JavaScript AST engine of SourceMedic, Sliverback and Vitamin.
 *
 * Structural normalization (`normalizeJs`, `unminifyJs`), scope-safe lexical and property renaming with an exact
 * Source Map v3 (`applyJsManifest`), shipped-asset maps (`buildShippedMap`) and the scope primitives
 * the rename manifests are keyed by. Analyses that live elsewhere (reflection hazards, closure-shape
 * property planning) plug in through the `hazards(ast)` and `extend(ctx)` hooks instead of being
 * copied here.
 *
 * Scopes and bindings are objects of one `@babel/traverse` copy: those the scope primitives return
 * (and `extend` receives) only compare equal to `path.scope` of this package's own `traverse`.
 */
export { RESERVED_AND_BUILTINS, BROWSER_GLOBALS, parseJsSafe, traverse } from './src/parse.js';
export { normalizeJs } from './src/normalize.js';
export { unminifyJs } from './src/unminify.js';
export { sourceTextHazards, mayReadFunctionSource } from './src/source_hazards.js';
export { indexScopes, findEvalScopes, collectFreeGlobalsByScope, collectSnippet } from './src/scopes.js';
export { applyJsManifest } from './src/manifest.js';
export { buildShippedMap } from './src/shipped_map.js';
