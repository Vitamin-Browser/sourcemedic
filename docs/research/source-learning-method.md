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
2. **Supply complete visible context.** Compiled lexical dependencies and
   string-table bootstrap statements accompany the primary carrier. Source maps
   and original authored code stay on the teacher/grading side. Contexts that
   exceed the bound are excluded rather than silently truncated.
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
