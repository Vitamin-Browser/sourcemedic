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

Some bindings are never renamed because their names are observable:

- names of functions or classes that reach a `.name` read or are turned into
  text (`String(f)`, `f + ''`, template literals, `.toString()`), found by
  following values through the whole file (below);
- anything visible where a direct `eval` runs, anything in a `with` scope,
  `arguments` aliasing, and in a classic script the top-level bindings when
  code is compiled from strings in the global scope (`Function`, an indirect
  `eval`);

## Property keys

Minifiers that mangle property keys (`o.h` for `o.height`) leave names a model
can restore. A unit's rewrite may rename such keys; the assessment reverts
them, proves the rest of the rewrite, and turns the key renames into file-wide
proposals. A key is renamed only where every object that carries it stays
inside the file. That is decided by a whole-file value-flow analysis
(`service/src/value_flow.mjs`): a field-sensitive points-to analysis over the
file's objects, functions, classes, instances and prototypes, with `this`,
prototype chains, getters, spread, destructuring, iteration and the callbacks
of common built-ins, bound functions, setters, `Object.defineProperty` and
`super(...)`. Anything it does not model counts as external. An object escapes
when it reaches an unknown call (including a known method name such as `get`
called on an external object), a global, an export, a thrown value, an external
object, a setter or a function the outside can call; a copy (`{...o}`,
`Object.assign`) escaping or being enumerated takes its sources along. Each
module factory of a bundle (webpack, browserify) is an entry point: its
`module`, `exports` and `require` come from outside, so keys are followed within
a module and pinned where they cross modules. A key stays as shipped when any
object carrying it escapes (`JSON.stringify(o)` and `fetch(url, o)` are calls to
the outside, a JSX prop object belongs to the framework), when the object's keys
are enumerated (`for...in`, `Object.keys`, a computed `in` or `hasOwnProperty`,
also through its prototypes), when the key is written as a string the edit
cannot reach (`'h' in o`, a template key), or when the file uses a direct
`eval` or `with`. Code compiled from strings in the global scope (`Function`,
an indirect `eval`, a string timer) sees only what it is handed and the
globals, so in a classic script the top-level bindings escape and any key its
text names stays; locals are unaffected. Logging (`console.*`) is not an escape: a
renamed key only changes what a log line shows. The analysis has a work budget
(about a minute on a large bundle); past it no key or observed name is trusted
(`analysis_budget`). Readable keys are never renamed,
and a new key name must not already be in use. The checker then confirms the
edit renamed keys and nothing else. `stats.properties_renamed` and `properties_skipped` (by
reason) report the outcome.

## A previous build

With `prior: { code, source_map }`, each unit of the new build is matched token
by token to the previous build (identifiers may differ, nothing else). The
previous recovery of an unchanged unit is assessed exactly like a model answer,
so a stale or mismatched one costs a check and nothing else.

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
