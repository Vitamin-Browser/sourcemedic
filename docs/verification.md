# What SourceMedic verifies

A model proposes readable code for a shipped asset; SourceMedic decides how much
of it to keep. Names are never the risk: a rename is checked on its own and kept
whenever it is safe. Structure (the model's rewrite of a function) is kept only
as far as it can be shown to behave like the original. Whatever is not kept
falls back to the original code with the model's names.

## Units and tiers

The asset is lifted (deobfuscated and normalized) and split into units: its
top-level functions, classes and statements, and the outermost named functions
inside bundle wrappers such as webpack module factories. The model rewrites
units a cluster at a time, and every unit's rewrite is assessed against the
original unit:

| Tier | What is kept | Why |
| --- | --- | --- |
| `proven` | The rewrite as written. | Alpha-equivalent to the original, exactly or after both sides are put in a canonical form (operator and literal normalization, control-flow and declaration shapes a minifier changes). |
| `partial` | The statements proven equivalent; the rest revert to the original. | The rewrite's statements line up with the original's but some differ. |
| `tested` | The rewrite as written. | Not provable, but a sandboxed differential test found no difference (below). Requests with `allow_tested: false` skip this tier. |
| `names_only` | The original structure with the model's local names. | Names are paired by token alignment, so they survive any restructuring. |
| `original` | The original unit. | Nothing usable was returned. |

`verification.units` counts the units of each tier. A unit that did not reach
`proven` or `tested` gets the reasons back, quoting the differing lines, the
names that could not be used and why, and any counterexample, for up to
`max_repairs` repair turns (default 1). The best assessment of each unit wins.

## The differential test

For a rewrite that is not provable, both versions run in fresh contexts inside
the Bubblewrap sandbox. Every free name that is not a JavaScript built-in (other
units, the DOM, framework globals) is a recording stub. Each function the unit
defines is called with generated arguments (numbers, strings, arrays, objects
built from the property names the unit reads, `null`, `undefined` and stub
objects). The result, the error type, every call made through stubs and the
arguments after the call must match. `Math.random` and `Date.now` are pinned.
A difference must reproduce on a rerun; a timeout proves nothing either way. The
test counts only when the original returned normally on enough inputs.

A tested rewrite has behaved the same on the inputs tried, which is evidence
rather than proof. Use `allow_tested: false` when only proofs are acceptable.

## Names across the file

Names for program-level bindings (functions, classes, variables shared between
units) are proposals: each is anchored at the unit that made it, resolved to the
binding visible there and pooled per binding, preferring proposals from better
tiers. The renames are applied once over the whole file, scope-aware: shorthand
properties and exports keep their external names (`{a}` becomes `{a: total}`,
`export {a}` becomes `export {total as a}`), a local that would capture a new
name is moved aside, and collisions get a suffix. The renamed file is then
checked against the original as a whole (`verification.rename_check`).

Some bindings cannot be renamed directly because their names or source text are observable. During Layer-1 preparation (`service/src/reflection_rewriter.mjs`, chained via source maps), resolved immutable `.name` reads (`fn.name`), `.toString()` / `Function.prototype.toString.call(fn)` calls, and the bundler global-accessor idiom `Function("return this")()` are snapshotted to `(fn, "origName")`, `(fn, "origSource")`, and `globalThis` (assuming unmodified `Function` intrinsics and CSP permission for the original accessor), unlocking lexical renaming for those functions. Any remaining unresolved or unsafe reflection stays protected:

- names of functions or classes that reach an unrewritten `.name` read (e.g., mutated callables, escaping aliases, or `f[k]` where `k` may be `"name"`), found by following values through the whole file (below);
- everything written inside a function or class whose source text is read through an unrewritten stringification (`String(f)`, `f + ''`, template literals, mutated `.toString()`, or dynamic aliases), and every binding that text names. Only the functions that reach a stringification through the flow count; the rest of the file is renamed and normalized as usual, and the observed text is printed exactly as shipped. A value from outside that is converted to text is assumed not to be one of the file's own functions returning from the outside;
- for code compiled from strings, the bindings it can name. Its text is traced:
  string literals, constant variables, the arguments of functions only ever
  called directly, concatenation, templates, conditionals and `[...].join()`
  (`service/src/compiled_code.mjs`). Each possible text is parsed as the engine
  would compile it. A direct `eval` reaches the bindings its text uses or declares
  (`var`, functions) where it runs, plus `this` and `arguments` when it uses
  them. `Function`, an indirect `eval` and string timers run global code: in a
  classic script they reach the top-level bindings their text names, or the
  ones it reads off the global object. When a text cannot be traced, everything
  visible where it runs counts. No binding is renamed to a name compiled code uses;
- in a classic script, top-level `var` and function bindings read as properties
  of the global object (`window.x`, `self[k]`, `this.x` at the top level);
- anything in a `with` body, and `arguments` aliasing;
- when an app is mapped together (`assets: [...]`), top-level classic-script bindings shared only across editable scripts are **jointly renamed atomically** to a single collision-free consensus name across all files (`applyAppGlobalRenames`), while top-level bindings touched by read-only scripts (unmapped inline `<script>` tags, HTML `on*` event attributes, or native-mapped assets) keep their original names. No top-level binding is renamed to a read-only shared global either.

## Property keys

Minifiers that mangle property keys (`o.h` for `o.height`) leave names a model
can restore. A unit's rewrite may rename such keys; the assessment reverts
them, proves the rest of the rewrite, and turns the key renames into file-wide
proposals. A key's sites are renamed only where every object they may touch
stays inside the file. That is decided by a whole-file value-flow analysis
(`service/src/value_flow.mjs`): a field-sensitive points-to analysis over the
file's objects, functions, classes, instances and prototypes, with `this`,
prototype chains, getters, spread, destructuring, iteration and the callbacks
of common built-ins, bound functions, setters, `Object.defineProperty` and
`super(...)`. Strings and enumerated keys are values too: a computed access
`o[k]` resolves through what `k` may hold (a literal key is a site of its
family; a key read from `Object.keys(o)` or `for...in` ties the two objects'
families; a number is an index), and a key only counts as observed when its
text reaches code that reads it as text (a comparison with a string,
concatenation, a string method, the outside). `Object.entries`, `fromEntries`,
`getOwnPropertyDescriptors`, `Reflect`, `setPrototypeOf`, `structuredClone`
and `push.apply` are modelled. Small functions (helpers such as Babel's
`_objectSpread2`, `_defineProperty` or TypeScript's `__assign`) are analysed
once per call site when they pass what they are given on, so two objects going
through one helper are not merged. `this.m()` in a method resolves to the
method of the class or object it was defined on. A function component passed to
`createElement`/`jsx` receives its props object; a host element's props go to
the framework. Anything it does not model counts as external. An object escapes
when it reaches an unknown call (including a known method name such as `get`
called on an external object), a global, an export, a thrown value, an external
object, a setter or a function the outside can call; a copy (`{...o}`,
`Object.assign`) escaping or being enumerated takes its sources along. A webpack
bundle's modules are linked (webpack 4 and 5): each module has its own `module`
and `exports` objects, `require(<id>)` is that module's exports, and the
runtime's `require.d` getters define them, so keys are followed across modules.
A module's exports escape when something the analysis cannot follow may require
it: a module that no `require` with a literal id names, any other use of
`require` or its module map and cache, or a bundle that loads other chunks
(their modules may require any module of this one). Other bundle formats
(browserify) keep each module factory as an entry point whose `module`,
`exports` and `require` come from outside.

An app's scripts can be mapped together (`POST /v1/map` with `assets: [...]`;
the CLI and `mapAssets` do this). The value flow then runs over all of them at
once: classic scripts share their globals, ES modules import from each other's
namespaces (relative specifiers, dynamic `import()` with a literal), and the
webpack chunks a runtime loads are linked to it. A module's exports and a
chunked bundle's modules are then renamable when every importer is present and
nothing the analysis cannot follow loads them; export and import names are
edited on both sides (`export {o as config}`, `import {config as cfg}`). The
page's inline scripts and assets kept as shipped (a valid native map) are read
but never edited: a family with a site in one keeps its name.

Keys are decided family by family. A key family is the set of sites of one key
that may touch the same objects (one object, its prototypes, subclasses, and the
objects it was copied from or to). A family stays as shipped when any of its
objects escapes (`JSON.stringify(o)` and `fetch(url, o)` are calls to the
outside, a JSX prop object belongs to the framework), when its keys are
enumerated (`for...in`, `Object.keys`, a computed `in` or `hasOwnProperty`, also
through prototypes and copies), when one of its sites cannot be edited (a
template key) or when a site lies in source text that is read. Keys tested as
strings on known objects (`'h' in o`, `o.hasOwnProperty('h')`,
`Object.defineProperty(o, 'h', ...)`, webpack 4's `require.d(exports, 'h',
...)`) are sites like any other and are edited with the family. Other families
of the same key are unaffected, so one escaping object no longer pins a key
across the file. A rename proposal votes for the families with a site in the
unit that made it, so a name given to an import (`r.A(...)`) renames the export
where it is defined, and the same minified key on unrelated objects may get
different names. Code compiled from strings reaches only what its traced text
names (above). Logging (`console.*`) is not an escape: a renamed key only
changes what a log line shows.

The analysis is bounded without giving up. A point that comes to hold more than
96 values (typically a helper every class or object passes through) is widened
on its own: what it holds escapes, and from then on it holds only external
values. Past a work budget of 40 million steps the whole analysis widens the
same way, so the rest of the propagation is bounded by the size of the graph.
Widening only pins more keys; it never trusts less. A 1.5 MB webpack bundle
takes about 15 seconds. Readable keys are never renamed, and a new key name must
not already be in use. The checker then confirms the edit renamed exactly the
family sites and nothing else. A key written next to a readable name
(`{h: height}`, `o.h = height`, `export {height as h}`, a webpack export getter
returning `height`) takes that name when no proposal names it.
`stats.properties_renamed` and
`properties_skipped` (by reason) report the outcome.

## Known units

Before any model call, every unit is fingerprinted and looked up in the known
units available to the request (`service/src/unit_fingerprint.mjs`):

- library indexes (`--library-index`): units of published packages, built by
  `service/scripts/build_library_index.mjs` the ways sites bundle them, with
  the package's own names and `{package, version, file, line}`;
- recovery caches (`--recovery-cache`): units that earlier recoveries proved
  or tested, published back with their final names;
- the previous build (`prior: { code, source_map }`), each unit paired with
  the code its map points at.

A fingerprint has five levels: `exact` (tokens with identifiers erased),
`alpha` (the syntax tree with bindings numbered and built-ins, property keys
and literals kept), `canon` (alpha after canonicalization, so minifier
rewrites such as `if (a) b()` → `a && b()` match), a MinHash signature of
n-grams (`fuzzy`) and a 64-dimensional embedding of the tree's path contexts
(`embed`, looked up by random-hyperplane LSH), which brings together code the
n-grams miss: statements reordered, expressions split, a one-line helper. A
unit that is one function is fingerprinted as the function alone, so a
library's `function formatPrice` matches the same function inlined as an
expression. Small units are often ambiguous, so matching propagates: a
candidate gains weight for each neighbour (callers, callees, units nearby in
the bundle) matched from the same file or package.

Similar code is never adopted as code, but it is not wasted either. Its names
are carried onto the unit by scope and token alignment, as a rewrite checked
to be renames only, and kept as a floor of names for the model to beat; the
similar code itself is shown in the unit's prompt. Functions nested inside a
unit (a site's wrapper around unchanged library helpers) are looked up on
their own and named the same way.

A module whose every unit was settled from one file of a package is shown as
that file, as the package wrote it (often its TypeScript source, through the
package's own source maps): the index keeps the files and where in them each
unit's tokens come from, so the map places every shipped token in the file.
`stats.library_files_shown` counts these modules. A module's export map
(esbuild's `__export`, webpack's `__webpack_require__.d`, `export {a as b}`)
holds its exports in one module and names them where the exported name is
not minified (`stats.export_names`).

A candidate is a proposal, never a result. It is assessed exactly like a
model answer: `proven` and `tested` settle the unit without the model,
`names_only` is kept as a floor for the model to beat, and anything else costs
a check and nothing more. `stats.{library,cache,prior}_units_matched` and
`_units_reused` report the outcome, `stats.library_modules` the package files
found, `stats.nested_named` the nested functions named. An index can be a local JSONL file or an index service: lookups send
fingerprints only, which identify code without containing it.

## Modules

Each unit is placed in a module, the file of the recovered source it lands in:

1. Bundler wrappers: webpack and browserify module factories and lazy
   initializers (`__commonJS`, `__esm`; their path when they carry one) are
   one module each.
2. Library anchors: units matched to a library file become
   `node_modules/<package>/<file>`, and short runs between two units of the
   same file join it.
3. The rest is segmented in bundle order: bundlers concatenate modules, so a
   module is a contiguous run. Dynamic programming picks the cut points that
   maximize the affinity inside segments (calls, shared state and types,
   domain strings, adjacency) minus a size penalty (the Constant Potts Model).

## Runtime parity

To run the whole recovered asset against the original, pass `verify_parity`
with probes or a harness:

```json
{
  "code": "function a(b){return b+1}module.exports=a",
  "verify_parity": true,
  "function_probes": [{"target": "module.exports", "args": [4]}]
}
```

For a named ESM export, use a target such as
`globalThis.__wd_esm_exports["add"]`. For a factory returning a function,
provide `resultArgs` to exercise the returned function. Results cover the
inputs and observables the probes exercise. Missing isolation, unsupported
execution or a failed original run cannot count as a pass, and a failed parity
run fails the request.

## Obfuscated input

When JavaScript looks obfuscated, the service deobfuscates it before anything
else: string decoders are resolved inside the sandbox, and self-defending and
debug-protection code is removed. Units are cut from, and verified against, the
deobfuscated code; the deobfuscation itself is not part of the proofs. Request
runtime parity for obfuscated input whenever behavior matters.

## Source maps

Every map SourceMedic returns has the shipped script as its generated file and
is checked against the shipped bytes before it is returned:

- Recovered and normalized maps are built by pairing tokens of the readable code
  with tokens of the shipped script. Where a transformation kept an exact map
  (normalization, renaming, deobfuscation), its pairs are used; the gaps are
  filled by aligning the two token streams. A pair always joins tokens of the
  same kind with the same text, except identifiers, which renaming changes. A
  renamed identifier is paired only next to a matching non-identifier token, so
  a decoded string-array call is never mapped to an unrelated name.
- The check then reads every mapping back: each mapped shipped token must land
  at the start of a readable token of the same kind and, apart from
  identifiers, the same text. `verification.source_map` is `passed` only when
  no mapping fails. `report.coverage` and `report.identifier_coverage` give the
  shares of shipped tokens and identifiers that are mapped.
- A map that shipped with the script is checked structurally (it points at
  authored sources, so tokens cannot be compared): every segment must lie inside
  the script and inside its source, and at least half the script's tokens must
  fall under a mapping. Otherwise SourceMedic maps the script itself.

Tokens that deobfuscation removed or replaced (string arrays, decoder calls,
self-defending code) stay unmapped. Embedded `sourcesContent` holds the
recovered code; treat it as sensitive when the input is.
