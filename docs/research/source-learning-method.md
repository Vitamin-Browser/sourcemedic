# Source recovery: training and verification method

The system needs to recover useful source while preserving the shipped program.
A lower training loss or higher embedding cosine does not establish that. The
first broad source fit compiled successfully on 61/61 frozen cases but passed
behavior on 58/61, versus base Inkling's 59/61. It also repeated two incorrect
development answers after receiving feedback. That candidate was rejected; its
persistent training state and sampler were deleted. V11 production is unchanged.

## The implemented loop

1. **Resolve mechanical transformations with tools.** The existing isolated
   deobfuscator can simplify string tables and compiler machinery before the
   model sees them. Its proposed simplification must pass checks against the
   original compiled code. On two real Phanpy training functions, contexts of
   13,212 and 28,305 characters became 295 and 448 characters respectively, with
   differential checks passing on two probe pools. These are small development
   measurements, not unseen whole-app success rates.
2. **Expand compiled context.** Stress-profile extraction supplies compiled lexical
   dependencies and string-table bootstrap statements with the primary carrier.
   This is not yet true of most native-production rows: their carriers can still
   reference dependencies outside the supplied context (see the audit below).
   Source maps and original authored code stay on the teacher/grading side.
   Contexts that exceed the stress extractor's bound are excluded rather than
   silently truncated. The normalization wrapper is implemented separately but
   is not used by the current learning-cycle evaluation.
3. **Teach the correct program boundary.** An audit found 690 raw train-function
   pairs with different authored/emitted parameter counts. Some supplied an
   enclosing function while targeting an inner callback. Extraction now checks
   parameter counts, function-header ownership, direct-scope anchor dominance,
   reverse alignment and body containment. Nested callback anchors cannot alone
   establish an enclosing function match. Unclear function matches are excluded;
   whole-module supervision remains a separate task.
4. **Preserve execution contracts.** Training inputs identify strict/sloppy mode
   from the emitted lexical scope. Function instructions require the entire
   primary callable, not just its comparator/callback. Verification observes
   returned values, argument mutation, returned-argument identity and common
   container contents, including Map, Set, Date, RegExp and typed arrays. A
   mutating state update cannot pass merely because a copied object has equal
   JSON fields. Declared argument counts are checked as well.
5. **Generate, check and repair.** The controller supplies compiler-derived
   counterexamples to a bounded repair loop, checks a repair on a separate probe
   pool, and retains the compiled implementation when it cannot verify a
   proposal. It supports both conversational repair and a single structured
   request containing the failed proposal and feedback. No authored target or
   private evaluation oracle enters inference or repair feedback.
6. **Train the repair behavior.** Actual model failures and compiler-validated
   corruptions of actual compiled-conditioned model proposals supply repair
   requests. The correction is a complete pinned OSS source unit. Negative input
   code comes from a model proposal, not copied authored teacher code. Both the
   teacher correction and failed proposal are rechecked against current compiled
   evidence and scope-qualified parents. These are augmentations of existing
   train-wave units, with their original project identity, revision and split.

The primary implementation is in
[source_reconstruction.py](../../research/source_reconstruction.py),
[tool_source_reconstruction.py](../../research/tool_source_reconstruction.py),
[compiled_context.mjs](../../research/compiled_context.mjs) and
[effectful_check.mjs](../../research/benchmarks/oss_source/effectful_check.mjs).

## Measured development results

| System | One-shot frozen behavior | Verified recovery after bounded repair | Attempts including cached first responses |
| --- | ---: | ---: | ---: |
| Base Inkling | 39/40 | 40/40 | 41 |
| First source fine-tune | 38/40 | 38/40 | 44 |

These are development cases from ChartDB and Dashy. Repair uses new compiled-only,
structure-guided probes; final scoring uses the original frozen probes after
selection. The effect-aware check additionally observes mutation and root object
identity. The simple initial probe generator had excluded two functions because
it failed to supply useful structured inputs. Compiled property accesses now
guide object-array inputs and optional-argument combinations. Correlated fields
are varied independently so sorting by the wrong key can be detected.

The extra inference budget is explicit. The first fine-tune did not acquire
robust repair following, so the baseline remains the comparison to beat. These
small closed-function tests do not establish SPA reconstruction or semantic name
quality. No human readability review is being claimed.

## Current learning cycle

The cleaned corpus contains **3,727 train examples from nine apps**, **1,481 dev
examples from three other apps**, and **600 held-out examples from Docmost**.
There are **40 verified repair examples** within the training set. They receive
15% of each participating family's loss mass; rows are not duplicated to reach a
target count. Families keep equal total loss mass. No dev/held-out failures enter
the training curriculum. Revisions stay within the same frozen OSS wave.

The next rank-32 LoRA starts from fresh base weights, with a peak learning rate
of **3e-5**, five times lower than the rejected first fit. It uses explicit
whole-primary/effect-preservation instructions, stricter paired data and repair
supervision. This is a combined corrective experiment, not an isolated causal
ablation of one hyperparameter. Rendering every example and fixed-batch learning
plus full-state reload must pass before training. Its canary loss fell from
0.311408 to 0.107980 and reproduced exactly after reload; the canary state was
deleted. This is machinery validation, not a model-quality result.

That second cycle has now completed **233 updates**. Under its revised contract
prompt, both base Inkling and the new candidate passed **36/40** one-shot
development cases and **38/40** after checked repair. Accepted source units were
36/40 for base and 39/40 for the candidate; the candidate needed four additional
responses versus six for base. These results do not demonstrate a behavioral
quality advantage, and the candidate was not promoted. They use a different
prompt from the earlier table and must not be read as a direct regression from
that earlier baseline.

The audit also found one candidate accepted by repair probes but rejected by
the independent final probes: it changed empty-string falsy behavior into a
null-only guard. Mandatory zero/empty-string probes and independently varied
optional object fields now cover that failure. Regression checks pass; the
historical scores above have not been regraded or resampled with the new
checker. Evaluation cache specifications now fingerprint imported verifier and
probe modules as well as the top-level checker, preventing stale judgments
from being reused after a dependency changes.

[run_oss_learning_cycle.py](../../research/scripts/run_oss_learning_cycle.py)
runs validation, the canary, training and paired base/candidate development
evaluation under the same prompt and budgets, then measures checked inference.
It does not promote or deploy a model. Superseded recovery weights are pruned.
Rejected weights and superseded dataset revisions are removed; local evidence
and provenance remain. No account is used for backup storage.

## System audit: task, evaluation and observed outputs

The December 5 audit is an offline analysis, with no new training or sampling.
Reproduce the controls in the canonical repository with the supported Node binary:

```sh
node research/scripts/audit_source_learning.mjs \
  --benchmark .local/oss-callable-v3 \
  --comparison .local/oss-learning-cycle-v2/dev-comparison \
  --dataset .local/oss-wave-v1/dataset \
  --output .local/source-system-audit-v1
```

The output includes input/code fingerprints. Private responses, source, detailed
binding diagnostics and the review packet remain under `.local`; the public
[audit summary](../../benchmarks/results/source-system-audit-v1.json) contains
aggregate findings and experiment criteria. Official scores and the frozen
grader were not modified.

**The current score does not establish restoration quality.** Keeping the primary
compiled function unchanged passes all **40/40** development behavior tests.
This is the expected safety control, but it means behavior alone cannot reward
meaningful names, module structure or maintainability. A return-first-argument
stub also passes one coercion function: the frozen inputs miss its numeric and
boolean string conversions. The current effect-aware checker rejects that stub.
Qualification's distinct output requirement is not by itself evidence that a
function's important branches were exercised.

**The source gate penalizes ordinary authored forms.** Three of base's four
one-shot failures are helper/export forms excluded by `compileCallable`, including
a separate named export and a default export of a declared function. An offline
module-execution diagnostic, choosing the model-declared entry name without the
oracle's name, passes all three against the same frozen probes. This does not
prove their correctness outside those probes. It does show that the official
36/40 tie mixes format restrictions with semantic failures. Base's fourth failure
reached the token cap without a final JSON response. V2 has three actual behavioral
failures and one malformed response containing echoed input and trailing content.
The `sourceCompiles` field therefore measures considerably more than syntax.

**Native training contexts frequently omit lexical dependencies.** Across the
2,015 native function source rows, 2,004 parsed in a static supplied-context audit;
**1,675/2,004 (83.6%)** reference at least one runtime binding not defined in the
supplied carriers/imports or the audit's ordinary global allowlist. For native
modules it is **1,072/1,309 (81.9%)**. These are diagnostic counts, not proofs of
impossibility or semantic mismatch. Duplicate bindings and independent carrier
scopes limit this static method, especially on stress rows; do not extrapolate
their parse exclusions into a dataset error rate. A representative component's
input has no imports and several undefined compiled hook/component bindings,
while its target supplies exact original imports and relative file paths.
Those paths are underdetermined from the input. Fragment asset labels also do
not consistently preserve shared original asset identity in native assembly.

The corpus is real OSS, but its effective breadth is still limited: **3,727 rows,
nine training apps, 1,420 module targets and 40 repair rows**. Only **33 rows** use
the control-flow-obfuscated profile; 3,360 are native-production and 334 use dense
Terser. Native production does not uniformly mean heavy identifier mangling.
Module targets are not currently validated through candidate project rebuilds.
More disconnected examples would preserve these weaknesses.

**Code inspection found useful restoration and specific regressions.** The private
packet covers all seven distinct cases failing either model plus four jointly
passing cases, selected with seed 5081 and two successes per app. This is agent
inspection, not blinded human ratings. Both models recover sensible array
comparison, SQL validation, list normalization and path normalization code. V2
also emits missing type declarations in otherwise passing TypeScript. On the
failures, it changes an in-place table-counter reset into an immutable copy,
swaps query/value argument roles and numeric/boolean return conventions, and
changes an empty-string guard. These are semantic changes, not merely different
acceptable names. The three erroneous bodies are not exact copies of training
bodies; pattern overgeneralization is a hypothesis, not proof of memorization.
The generic list examples lack evidence that their domain is specifically tags,
which explains why both models choose generic names there.

**The expanded benchmark is useful, with a different current contract.** Its
snapshot contains **22 authored synthetic framework apps**, **398 declared
workflow checks** and about **25 MB** of emitted JavaScript. These are not 22
new OSS upstreams. Its adapter runs the existing naming-manifest `/v1/heal`
protocol, with `use_csp: false`; it does not yet evaluate V2's source-output
protocol or a rebuilt source project. Procurement React passed its original,
minified, compiled and obfuscated workflows in this audit. Warehouse's original
build passed all 83 checks. Both apps' current source typechecks passed. This is
not a qualification claim for all 22 apps or a model comparison on them.

The naming oracle starts from the already-built JavaScript, so its targets include
framework/compiler names. On Procurement's minified profile, **8,062 of 11,816
scored labels (68.2%)** belong to `vendor.js`. Score first-party and vendor work
separately before interpreting a model ranking. The compiler profile adds an
ES2015/Terser pass; it is not a Closure ADVANCED test. Some native builds deliberately
preserve names/disable optimization for grading. Browser parity of delivered JS
still does not establish recovery of the original TypeScript, JSX or Elm source.
The v1 adapter's origin is explicit, but the shared runner still hardcodes v0
wave/split labels; those metadata need versioning before a frozen v1 release.

The next experiment sequence is:

1. **Freeze a product-aligned development contract.** Add connected-module cases
   with provided dependency interfaces, ordinary helpers/exports, project build
   and type checks, and browser behavior. Include closures, async work, reflective
   dispatch and native compiler output. Keep app-disjoint OSS evaluation alongside
   the synthetic stress apps. Exact original paths are references, not the only
   acceptable answers. Safety and restoration quality must be separate axes.
2. **Repair context and provenance before expanding row count.** Preserve asset
   identity, resolve compiled binding dependencies or explicitly record external
   interfaces, and measure unresolved bindings. Quarantine targets requiring
   unavailable context from standalone supervision; retain them for linked-module
   supervision when their context is available. Keep exposure and split rules.
3. **Run matched harness ablations without training.** On the same frozen dev
   cases and inference budget, compare raw versus verified normalization, local
   versus linked context, and full regeneration versus bounded AST/source edits.
   Test CSP enabled/disabled in the naming track separately. The current results
   cannot determine whether CSP improves the source-output model.
4. **Train against the winning observable task.** Use compilable, linked source
   targets and compiler-verified repairs; preserve callable/module interfaces,
   effects and reflective relationships. Avoid spending loss on unsupported
   guesses of original paths or missing imports. Add diverse hard examples where
   the audits show gaps, while preserving app identities and whole-app splits.
   Compare one changed learning/data factor at a time against fresh base and V2.
5. **Require source utility gains under matched safety and cost.** Identity must
   remain a safety control, with zero claimed restoration gain. Use blinded code
   review/maintenance tasks and calibrated naming judgments, not cosine alone.
   Require consistent app-level improvements on development data before one
   sealed held-out evaluation. A near-ceiling 40-function score is insufficient
   evidence to select a production SPA model.

## Follow-up: staged grading and context dispositions

The December 5 implementation batch re-graded the same 40 development outputs with a
staged, natural-form grader: base passes 39/40 and V2 31/40 (five undeclared
TypeScript types, three behavior errors), while the frozen grader's 36/36 tie is
unchanged as a historical result. A scope-aware audit places 30% of the 5,208
non-sealed rows as supported standalone, 35% as linkable, 24% as needing staged
graph requests and 11% as needing a declared interface. Details and limits are in the
[implementation plan](athelas-source-project-implementation-and-training-plan.md#10-batch-1-results-run-2026-12-05).

## What remains before public readiness

The next decisive tests must cover connected modules, imports/exports, project
rebuilds, real browser journeys, persistence, asynchronous work and reflective
dispatch. A source project needs coherent interfaces and module boundaries, not
just readable isolated functions. Those whole-project tests and blinded semantic
readability review remain separate release requirements. Finite probes are not
an equivalence proof; the current checker also does not establish every form of
nested identity, getter behavior or browser interaction.

The learning method follows two established ideas, tested here on this system:
evaluate decompilation through re-execution rather than text resemblance
([LLM4Decompile](https://aclanthology.org/2024.emnlp-main.203/)), and teach repairs
using execution/process feedback
([RePair](https://aclanthology.org/2024.findings-acl.973/)). Neither paper's results
are evidence that this model can reconstruct a production SPA; the measurements
above are the evidence for this implementation.
