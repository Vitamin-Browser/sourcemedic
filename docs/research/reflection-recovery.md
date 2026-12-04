# Reflection-aware recovery

Implemented on 2026-12-04. The model checkpoint remains V11. The new pass is an
explicit option while its coverage grows; it does not establish arbitrary-SPA
release readiness.

## Use the pass

For standalone JavaScript in manifest mode:

```bash
node bin/sourcemedic.mjs --input app.min.js --rewrite-reflection --output recovered.js
```

Add `--parity-harness exercise.js` or `--function-probes probes.json` when the
original needs an exercise. Reflection rewriting requires a successful original
execution and matching recovered observations inside the OS sandbox. An excluded
original is rejected and produces no recovered output. HTML and complete deployed
SPAs need browser journeys; this option does not route them through the legacy
bundle exporter.

The single-module HTTP request accepts `"rewrite_reflection": true`. Its result
includes the input/output hashes, exact rewrite operations, assumptions,
`reflection_original_runtime`, and `static_verification_input`. This is also
available through `extract-js` RPC and `prepareReflectionAwareJs()` for callers
that manage project-level browser checks themselves. Scoped keys refer to the
prepared code, and must not be replayed against a different pipeline/input.

## What changes

Resolved, immutable local functions/classes and constant aliases can use readable
lexical names while reflection keeps the deployed names and source as program
data. For example:

```js
// Input
function a( b ){return b+1}
console.log(a.name, a.toString(), a(4));

// Representative recovered code
function increment(amount) { return amount + 1; }
console.log((increment, "a"),
  (increment, "function a( b ){return b+1}"), increment(4));
```

Keeping the receiver evaluation preserves temporal-dead-zone errors. The pass
also handles literal/computed `toString` calls, resolved
`Function.prototype.toString.call(fn)`, and fresh default-class constructor names.
The exact `Function("return this")()` accessor idiom can become `globalThis`,
including the `new Function` spelling. Shadowed globals are excluded.

Source snapshots and the global-accessor lowering assume unmodified Function
intrinsics outside the analyzed code. Global-accessor lowering also assumes the
original deployment permits that constructor call; a CSP-blocked original must
not be counted as a passing case. Dynamic string generation is permitted only
in the explicitly selected parity mode, inside the existing mandatory OS
boundary. Network, host-home, credentials and writable-host access are unchanged.

Mutated callables, escaping aliases, custom class statics, eval and unsupported
reflection patterns are excluded from these rewrites. The existing static checks
have explicit limitations for unresolved dynamic aliases; neither a successful
rewrite nor a static certificate is a whole-program reflection proof. Supporting
those cases needs further call-site/metadata rewriting and browser coverage.

The static rename check compares prepared input with renamed output. The original
deployment is compared separately through runtime observations. The API/report
identifies that distinction. Chained source maps retain the deployed input as the
source. Direct low-level apply calls remain the caller's verification responsibility.

## Production-size development experiment

Active implementation and fixtures live in
`research/spa` relative to the repository root. This is a
development checkout, not a second-account archive. Its exporter retains the
deployment runtime, closure context, lazy chunks, entry points and assets.

The Excalidraw development fixture emits 181 JavaScript chunks totaling 8,354,805
bytes. Two global-accessor rewrites removed the blanket source-reflection block;
the main chunk then exposed 11,908 eligible bindings, versus zero previously.
Eligibility is not recovery quality or an assertion that all reflection is resolved.

A bounded model experiment selected 12 bindings using full enclosing-function and
one-hop imported implementation evidence. Three proposals fed the CSP candidate
bank, with agreement required and no automatic suffix fallback. Eleven renames
were applied and one binding retained. Examples include `screenToWorldCoords`,
`distance`, `textElement` and `api`; these are proposals, not ground-truth labels.

The rebuilt application agrees with the original on six observations covering
drawing, undo/redo, a lazy preferences screen, saved scene state, and API requests.
Those journeys load 13 JS files / 1,304,385 bytes. Deliberate scene, request and
lazy-chunk faults fail the harness; a failed original is excluded. These checks do
not cover every chunk or establish whole-project semantic suitability.

## Data and next release evidence

Complete pinned training families are Actual Budget, Memos and Jitsi. Excalidraw
and jGraph are development families; Hoppscotch, Immich and tldraw are reserved
blind families. Compiler/obfuscator variants stay within their family partition.

The native Memos frontend builds with its original Vite/Rolldown configuration,
React Compiler and real dependencies: 186 JS files / 10,668,237 bytes. Build
scripts run isolated; build has no network. Source maps remain evaluator-only.
The alignment audit found 5,603 bindings with exact authored declaration/reference
identity evidence, including 5,365 meaningful rename targets. It excluded 509
conflicting alignments and 500 declarations without a mapped reference. Unmapped
references remain unverified. Runtime coverage and target checks subsequently
qualified a subset of 1,057 labels, including 1,034 meaningful renames. Applying
those targets to a separate complete deployment passed all 11 browser checkpoints
and API comparisons. The rest of the map-aligned labels remain unqualified.

Four complete compiler/obfuscator profiles now pass that journey, including actual
Closure Advanced. A recovered search component also supports a verified source
feature edit and an independently reproducible build. See the
[current SPA evidence](spa-recovery-progress.md) for receipts, scope and limitations.

A small balanced SFT pilot was trained and rejected after the paired model checks;
its superseded weights were deleted. No newer model is promoted on the strength of
the whole-app packaging or teacher-target checks.

The next experiment must add native compiled/obfuscated variants, application
module/interface/call-graph context, balanced closure rehearsal, output-loop
counterexamples and explicit abstention. Compare search methods on the same saved
proposal banks and inference budgets. Keep original/rebuilt app journeys and
developer feature-edit tasks as release evidence, with naming F1 secondary.

V13's full comparison improved held-out-library naming but regressed on difficult
closures (0.572 to 0.315 F1). The four-case 0.657 development score did not predict
that regression. V11 remains deployed; the V13 development state is retained for
the active recovery branch. Superseded checkpoints are deleted rather than copied
to another account.
