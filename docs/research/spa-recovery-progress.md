# Whole-SPA recovery development evidence

The active development tree is `research/spa`. Production still uses
Athelas V11. These are engineering and training-family checks, not a claim that
arbitrary production SPAs can now be recovered reliably.

## Memos deployment and source-edit check

The complete native production build uses Vite 8.3.8, Rolldown/Oxc, and React
Compiler. It contains 186 JavaScript files, 10,668,237 bytes, with real dependencies.
Evaluator maps and authored source remain separate from recovery inputs.

The browser harness runs against a pinned, freshly built Memos backend with a
disposable SQLite database. Signup, note creation, reload, editing, search,
calendar navigation, signout, and a new authenticated session are exercised in
11 checkpoints. It compares API contracts as well as visible observations.
Generated IDs and narrowly checked creation timestamps are normalized; note content
is exact. Coverage excludes uncalled nested functions and zero-count branches.
The sandbox has no host credentials or external network link.

The model naming pilot applied 28 proposed names plus two derived React setters
to the search component. Static binding checks and the complete application journey
passed. This is a limited model test, not whole-project semantic recovery.

A feature task was fixed before implementation: remember Text/Expression search
syntax across reloads. It was implemented from the recovered component and a new
JavaScript helper, without authored Search source or oracle maps. The native
negative control lacked the feature; two fresh recovered-project runs passed
reload and malformed-preference checks. The edited application also passed all
11 original checkpoints and API comparisons. A fresh standalone dependency install
and offline build from an unrelated directory produced byte-identical output.

Review the recovered project at
`research/spa/runs/memos-workspace`, especially
`src/components/memo-search-dialog.js` and `src/features/search-syntax.js`.
It retains compiler memo caches and a module template; authored TypeScript/JSX and
complete original architecture have not been restored.

Evidence relative to that development tree:

* `runs/memos-recovery/model-recovery-comparison.json`
* `runs/memos-recovery/feature-regression-comparison.json`
* `runs/memos-feature/recovered-feature-repeat-1.json`
* `runs/memos-feature/recovered-feature-repeat-2.json`
* `runs/memos-feature/clean-project-build.json`

## Harder production builds

These are complete deployment transformations, without sampled source or dependency
stubs. All four profiles passed the same 11-checkpoint real-backend journey and API
comparison. They are correlated variants of one training family.

| Profile | JavaScript files | Bytes | Details |
| --- | ---: | ---: | --- |
| Terser dense | 186 | 10,631,605 | Three compression passes and top-level mangling |
| Terser private properties | 186 | 10,544,538 | 1,326 property-mangle assignments; shared cross-chunk cache |
| Control-flow obfuscation | 186 | 29,159,931 | Flattening, encoded string arrays, and split strings |
| Closure Advanced | 186 | 12,788,495 | Spec-mode private-element lowering and preserved module/property interfaces |

Receipts are `benchmarks/memos-variants/*/build.json`; comparisons are
`runs/memos-variant-checks/*.json`. Closure Advanced preserves the ESM interface and
captured property vocabulary, and lowers unsupported private elements in spec mode
before Closure. It reserves 13,163 captured property names; its property renaming
is disabled, while the separate Terser profile exercises property mangling. A bridge
repair exports the actual bindings retained in Closure's liveness getters: 13 export
specifiers needed this correction because old aliases could otherwise become null.
The recipe records compiler, builder, legal-comment processing, and bridge hashes.
Module-cycle temporal-dead-zone behavior is not claimed verified by these journeys.

## Training targets and pilot

Exact map declarations and available mapped references yielded 5,365 meaningful
labels. Coverage narrowed these to 1,706 meaningful labels whose declarations and
at least one reference executed. Rename eligibility, collisions, and target
application checks left 1,057 supported labels, including 1,034 meaningful renames
across 25 chunks. Applying those teacher targets to a separate complete deployment
passed the 11-checkpoint journey and API comparison. These are bounded whole-app
checks, not proof that isolated snippets execute or that every function was tested.

The native build contributes 375 compiled-context SFT examples. Authored names appear only as targets;
authored text, paths, and evaluator maps do not enter model prompts. These new rows
are explicitly ineligible for the standalone-snippet RL verifier. Memos is reserved
for training. Excalidraw/jgraph are development families, and
Hoppscotch/Immich/tldraw remain excluded from training.

All five teacher-target deployments have passed the stabilized browser journey.
Their 1,309 bounded contexts become **1,221 unique training examples** after
collapsing 88 exact duplicates. They contain 3,459 label occurrences representing
1,051 distinct authored bindings. These remain one application family. No
identical-prompt/conflicting-target groups were found.

The assembled corpus is `data_athelas_spa_verified/train.jsonl`, with source hashes,
family boundaries, license notices, and scope in its `manifest.json`. Every row
passes the actual SFT renderer and loss-mask checks: 1,221 prepared, zero failures,
and a maximum of 15,979 tokens. The corpus uses the service's standard manifest
schema, avoiding the pilot's compact-only override. Semantic value supervision
retains the normal schema weight; only the observed problematic closing delimiters
receive extra structural weight. This avoids making constant metadata dominate
the naming targets.

The first balanced pilot completed eight updates: 32 Memos examples, 48
Closure rehearsal examples, 32 WASM examples, and 16 pinning examples. It used the
retained V13 training state, not a sampler checkpoint. It increased supervision
of complete JSON structure in the new naming rows. Dataset hashes and provenance
are in `data_athelas_spa_pilot/manifest.json`; training is in
`runs/athelas-spa-pilot/checkpoint.json`. Paired V11/V13/pilot development checks are
in `runs/athelas-spa-pilot-evaluation`. The pilot was rejected: difficult-Closure
binding F1 was 0.309 versus V11's 0.555 on this rerun, WASM parity was 12/15 versus
14/15, and mean pin preservation was 0.896 versus 1.0. General-development binding
F1 improved to 0.276 from V13's 0.247, which did not compensate for those failures.
Both rejected pilot checkpoints were deleted; the rejection receipt remains.

A planned alternate-parent run could not start because its old V10 state path is
absent from both accounts. The recorded available states and production-run metadata
are checked separately rather than assuming old checkpoint records are live.
The V11 original run never saved a resumable state and its session is finished;
an attempted state save was rejected without performing training updates. Its
frozen sampler is still usable as a reference teacher. A probe scored all 821
student-response tokens across three existing training items (Closure, WASM and
pins) using V11's probabilities, with matching teacher/student tokenization. This
validates the API path for reference distillation, not an improvement in the
student. The probe is in `runs/athelas-reference-distillation/compatibility-probe.json`.
The current SFT and RL trainers already save resumable states before final samplers.
The [official on-policy distillation recipe](https://github.com/thinking-machines-lab/tinker-cookbook/blob/main/tinker_cookbook/recipes/distillation/on_policy_distillation.py)
is the reference for the next learning experiment.

The balanced 16-case parent-selection probe is complete: Closure binding F1 was
0.573 for V11 and 0.043 for the unadapted base under the same budget. WASM exact
parity was 14/15 versus 6/15; mean pin preservation was 1.0 versus 0.25. These
existing development measurements live in `runs/athelas-base-parent-probe` and
favor retaining learned behavior rather than restarting from the base.

The next pilot uses `data_athelas_reference_pilot/train.jsonl`: 32 examples drawn
from the verified five-profile SPA corpus, with 429 binding targets, and 96
reference-only prompts from older training contexts. Each of eight balanced
batches has four supervised SPA rows and twelve reference prompts. Legacy answers
are omitted from reference rows. On-policy student responses are scored by frozen
V11; actual response probabilities and exact token alignment are required. The
reference objective is response-length-normalized reverse KL, with no correctness
rewards. SPA fragments receive only supervised updates. The parent remains the
available V13 training state, with fresh Adam moments. Full state is saved before
the final sampler, and superseded recovery states from this run are deleted.
Training and subsequent paired development checks live in
`runs/athelas-spa-reference-pilot` and
`runs/athelas-spa-reference-evaluation`. No candidate is promoted by starting this
experiment.

That pilot completed all eight updates in 502.6 seconds. Its paired development
checks finished with unchanged verifier hashes on supported Node 24.15.0:

| Measure | V11 | V13 parent | Reference pilot |
| --- | ---: | ---: | ---: |
| Difficult Closure binding F1 | 0.536 | 0.307 | 0.301 |
| General development binding F1 | 0.229 | 0.255 | 0.260 |
| WASM exact parity | 14/15 | 12/15 | 8/15 |
| Mean pin preservation | 1.000 | 1.000 | 0.771 |
| Exercised JavaScript runtime passes | 45/45 | 45/45 | 45/45 |

Seven JavaScript cases were excluded from runtime scoring for each model. These
fresh numbers use the current guards and compiled-hook pairing; compare within
this run rather than treating older verifier scores as directly interchangeable.
The pilot failed protection gates. Both final checkpoints were deleted; its
step-four recovery state had already been deleted when superseded. The decision
and deletion receipts are `runs/athelas-spa-reference-evaluation/decision.json` and
`runs/athelas-spa-reference-pilot/rejection-and-deletion.json`. Production remains
V11.

The WASM failures include two format/truncation failures and five valid-JSON
arithmetic failures. Reference matching did not protect the old tasks in this
small mixed experiment. Response alignment, finite probability checks, and loss
direction tests passed. The [documented importance-sampling loss](https://tinker-docs.thinkingmachines.ai/tinker/losses/importance-sampling/)
and [gradient accumulation behavior](https://thinkingmachines.ai/tinker/) agree
with the implementation; no sign or accumulation defect has been established.
Task interference, estimator variance and update scale remain hypotheses, not a
proven diagnosis.

The next stage separates restoration from new SPA supervision.
`data_athelas_retention_repair/train.jsonl` has 96 existing training targets:
48 Closure, 32 WASM and 16 pin cases. All were revalidated with current static and
runtime guards; JavaScript targets use canonical, round-tripping property
authorizations, and WASM targets execute against their binaries and vectors.
It has no new SPA rows and no held-out item overlap. A restoration-only supervised
run uses the retained V13 state, fresh Adam, four epochs, batch size 12, learning
rate 2e-6 and four warmup steps: 32 updates. Its logs are
`runs/athelas-retention-repair.log`; a monitor evaluates the candidate against the
same protected suites and discards it if it fails. Existing V11/V13 measurements
may be reused only when source, data and runtime fingerprints match; that reuse
is explicit in the next report. No weaker parent or partially improved model is
automatically promoted.

The restoration-only run completed 32 updates in 489.9 seconds. It restored mean
pin preservation to 1.0 and increased general-development binding F1 to 0.273,
but difficult Closure binding F1 remained 0.304 and WASM exact parity remained
8/15. All 45 exercised JavaScript cases passed runtime checks, with seven
exclusions. The protected baseline measurements were reused only after matching
source, dataset and runtime fingerprints. This candidate also failed the gates;
both final checkpoints were deleted. The decision and deletion receipts are in
`research/evidence/athelas-retention-evaluation/decision.json` and
`research/evidence/athelas-retention-repair-rejection-and-deletion.json`.
The experiment does not establish a single cause for the remaining regression.
No Athelas training job is currently running.


Standard-schema Memos naming proposals are a separate training-family probe:
both V11 and the reference pilot produced three valid JSON samples and 30 changed
consensus assignments from 38 requested bindings. Their naming accuracy and the
runtime application of these new proposals were not measured. This confirms a
useful protocol repair, not a model-quality gain. The receipt is
`research/spa/runs/memos-recovery/standard-format-comparison.json`.

## Guard and manifest repairs

The comparison exposed observable object keys flowing through local function and
IIFE results. The main-project analyzer now follows those returns, assignments,
aliases, nested containers, and arguments conservatively when results reach an
observed sink. This fixed the failing Culori conversion case while retaining a
closed-object positive control. It does not prove arbitrary dynamic JavaScript
escape or reflection behavior.

Returned property manifests also preserve the authorization for unresolved sites
rewritten by unanimous owner-group agreement. Their normalized manifest can now
reproduce the same code and static certificate. A regression test checks that
round-trip and observable module output.

The compiled-state prenamer also recognizes sequence-wrapped React hook calls,
including `(0, React.useState)(...)`, and preserves state/setter pairing. The full
`npm run test:sourcemedic` suite passed on supported Node 24.15.0, including the
reflection, observable-property, release/isolation, Python contract, capture, and
nine CSP harness checks. The version, source hashes and log digest are recorded in
`runs/sourcemedic-supported-node-24.15.0-verification.json`.

All three models' captured final assignments were replayed through the updated
guard without resampling or running new CSP search: 52/52 static passes, 45 runtime
passes, seven runtime exclusions, and zero runtime failures for each model. Twelve
unsafe property assignments were removed per model. The replay summary is
`runs/athelas-spa-pilot-evaluation/guard-replay-summary.json`. These are engineering
verification results; they do not upgrade the models' naming-quality scores.

## Browser harness repairs

Async function-valued wait predicates now execute and must resolve to booleans;
they can no longer pass merely because a function object is truthy. Expected
snapshots must remain observable for a settle window. Persistence snapshots follow
actual outbox-drain checks, and hard navigation waits for pending static resources.
The native application and recovered feature passed again, including two fresh
feature runs and the intended missing-feature negative control.

Navigation-cancelled JavaScript is classified separately only when the exact served
bytes have positive execution coverage. Favicon replacement cancellations require
a completed successful load of the same captured icon. Neither rule tolerates
missing or failing application scripts. API comparison coalesces a CreateMemo 409
retry only after an exact matching successful create with the same identity and
payload; changed or unmatched conflicts fail. Mutations otherwise remain ordered,
and note content remains exact. Tests cover these rejection conditions.

Remaining release work includes more independent production families, more
semantic recovery per application, compilation-profile recovery tests, and
protected model improvements without the known V13 Closure regression. Actual
Budget and Jitsi have pinned source trees but are not yet validated recovery cases.
Their canonical repositories and aliases were checked against 188 recorded prior
history sources, with no matches; receipts are
`research/spa/benchmarks/next-training-canonical.json` and
`next-training-history-audit.json`. No new browser tasks were generated from them
by that pre-generation audit. Their eventual assembly must recheck current
provenance and preserve the reserved train split.
