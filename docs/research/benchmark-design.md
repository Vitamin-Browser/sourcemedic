# SourceMedic benchmark design brief

**Decision.** Determine whether Athelas makes shipped web code easier to understand
than other models when each uses the same SourceMedic runtime. Measure model naming
quality and end-to-end usefulness separately. A verified transformation can still
be unhelpful, and a plausible rename can still break a page.

**Scope.** Evaluate source recovery from locally served pages and their shipped
JavaScript assets. Start with first-party code and ordinary user workflows. Include
compiled JavaScript in the main benchmark. Treat WASM lifting as a separate track
with its own ground truth, probes, and resource budget.

## Corpus and splits

V0 uses eight previously authored synthetic browser apps and three build
profiles per app. Use project family as the unit of analysis when aggregating
the 24 variants. Later waves should add newly authored private synthetic apps
to expand coverage and reduce plausible pretraining overlap. Keep OSS applications
out of the scored corpus.

| Track | V0 construction | Challenge |
| --- | --- | --- |
| Minified | Terser compression and scope-aware mangling | Compressed lexical names and first-party application logic |
| Compiled | esbuild lowering to ES2015 followed by Terser | Compiler helpers and changes in code structure |
| Obfuscated | Seeded string-array obfuscation | Indirect string references with the original user workflow preserved |

Record the original synthetic fixture and episode IDs internally, and audit
source fingerprints against the exact Athelas checkpoint's available training
and evaluation corpora. Repeat the exposure audit for other contenders when
their training data is available. Keep unknown exposure explicit. Previously
authored synthetic apps are eligible for v0, and a contender's confirmed exposure
should be called out separately in its scorecard. No claim of unseen pretraining
data follows from missing matches. Keep families together when assigning splits.
[Runnable v0](../../benchmarks/v0/README.md)

## Case contract

Freeze and hash two artifact sets for each case.

- **Model input.** Shipped HTML, target JavaScript assets, stable asset identifiers,
  and the allowed page context. Use the same context bundle for every model in a
  run. Strip answer-bearing inline maps, map URLs, response headers, paths, and
  debug artifacts. Check the actual model payload for leaks.
- **Grader artifacts.** Pinned readable source, private source maps or rename
  maps, build recipe and tool versions, local service fixtures, browser workflows,
  initial state, and the expected observations from the original build. Keep
  graders and example answers out of the model prompt and training corpus.

For each item record the case ID, origin, project family and upstream, pinned
revision, split and wave, license, build command and seed, asset and oracle hashes,
target module IDs, transformation track, and workload size. For imported items
include the original collection, item ID or equivalent traceable reference and
original split. Record the SourceMedic runtime commit and all case exclusions in
the frozen run manifest.

Ground names only where source maps, compiler rename records or manual inspection
identify an unambiguous original symbol and scope. Label compiler-created and
optimized-away symbols separately. Mark public API names, where renaming may
change behavior, as protected. A historical name is one reference for scoring,
and a blind reviewer can credit a clearer valid alternative.

## Evaluation protocol

1. **Naming pass.** Supply the same extracted inventory, context, manifest
   schema and task instructions to every model. Require the same output
   contract. Use an agreed sample count, context budget, output budget, and
   timeout. Capture provider and model revisions, settings, token counts, and
   unsupported capabilities. Keep a single-sample comparison visible. Run
   best-of-N as a separately labeled experiment.
2. **System pass.** Use the same pinned SourceMedic runtime, verification policy,
   retry limits, refinement rounds and sampling budget. Let each model propose
   names, then record what the pipeline actually lands. Save proposals, landed
   manifests, transformed assets and verifier output for offline replay.
3. **Page replay.** For each page, serve the original and the verified
   transformation under the same local fixture and browser version. Substitute
   the actual shipped assets with their transformed replacements. Exercise
   meaningful paths, including relevant lazy chunks, event handlers, state
   updates, and persistence. Capture relevant DOM values, state, invariant
   network requests and console errors. Normalize declared nondeterministic
   observations consistently. Record unexercised paths as such.

Compare Athelas, its unadapted base where available, a deterministic naming
baseline, and a small set of external models. Include identity output as a grader
control. Use pinned model revisions and repeat stochastic runs as budget allows.
Declare any unavoidable provider differences in the run report. For context
overflow and runtime budget limits, report coverage on all frozen cases and
give an additional matched comparison on cases both models can process.

Use the existing evaluator to save artifacts and consume independent parity
fixtures. Its checkpoint interface is Tinker-oriented. Add a common backend
adapter and the page replay runner before treating it as a cross-provider
benchmark. Reuse the paired comparator's dataset and verifier checks, and extend
its family grouping to use the frozen canonical family ID.
[Existing evaluator](../../research/scripts/eval_hairy_closure_csp.py) · [Paired comparator](../../research/scripts/compare_athelas_release.py)

## Scoring and reporting

| Measure | How to report it |
| --- | --- |
| Verified usefulness | On a prespecified, family-balanced review sample, report the fraction of cases with usable source recovery, a complete verified result, and passing required page checks. A rejected or unchanged case earns no recovery credit. |
| Behavior preservation | Report original exercised coverage, accepted outputs with a regression, successful page replays, and excluded or unexercised comparisons. Give exclusions their own counts. |
| Naming quality and coverage | Report grounded-symbol exact match and subtoken F1, rename coverage and abstention, and scores for both proposed and landed names. Break out lexical names and properties. |
| Human usability | Blind reviewers to the model. Ask a concrete question tied to the page, such as where a displayed total is calculated. Record correctness, time and a brief readability rating. Randomize presentation and avoid showing the same reviewer multiple outputs for a case when feasible. |
| Operational cost | Report accepted and rejected outputs, malformed responses, timeouts, retries, tokens, latency and inferred cost. Include medians and tail latency. |

Report paired differences per track and a project-family macro average with
family-clustered confidence intervals. Keep each family equally weighted in the
headline. Report sample sizes and every exclusion reason. Exclude an unusable
original fixture consistently across models and log it in the frozen corpus
report. Count failures on a usable case for the system that produced them.
Treat accepted transformations with behavioral regressions as release blockers
until investigated, regardless of naming scores.

## Build and acceptance plan

1. **Build the pilot manifest and fixture pipeline.** Verify reproducible builds
   and replay on original pages. Check source provenance, model exposure, licensing, model inputs
   and oracle isolation before sampling.
2. **Validate the grader.** Accept the original and a known-good scoped rename.
   Catch an intentionally changed user-visible result. Confirm that identity
   output passes behavioral checks and earns zero recovery credit. Confirm that
   missing parity evidence stays excluded.
3. **Exercise the cross-model runner.** Run the deterministic baseline, a local
   inference fixture and at least one external model. Verify the same case IDs,
   prompt inputs, limits, and verifier revision appear in each run manifest.
   Check rejection handling and replay the saved artifacts independently of
   inference.
4. **Freeze the scored corpus and rubric.** Publish the methodology and pilot
   outcomes. Keep private cases and grading artifacts access-controlled. Lock
   the scoring rules, budgets and analysis before comparing release candidates.
5. **Compare Athelas after the checkpoint handoff.** Record the exact checkpoint,
   tested runtime commit, prompt and manifest versions, and any serving
   differences. Publish paired results and reproducibility instructions for the
   shareable subset. Keep scored failures out of training and use a later fresh
   wave for re-evaluation after targeted fixes.

The pilot, benchmark harness, and baseline evaluation can proceed while Athelas
training finishes. Reserve the scored model comparison until the candidate
checkpoint and runtime pairing are ready.
