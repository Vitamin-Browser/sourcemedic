# Athelas source-project implementation and training plan

Date: 2026-12-05

Status: implementation plan; the changes and experiments below are proposed work.

Canonical repository: `/home/werg/sourcemedic`

## 1. Objective and starting evidence

Produce a working, understandable, maintainable source project from a compiled,
minified or obfuscated production SPA. Success means recovering suitable names,
control structure, interfaces and file organization while preserving application
behavior. Exact reproduction of the original filenames, comments, architecture
or types is not required: compilation often removes that information.

This plan addresses the three larger issues in the
[system audit](source-learning-method.md#system-audit-task-evaluation-and-observed-outputs).
The machine-readable evidence is in
[`benchmarks/results/source-system-audit-v1.json`](../../benchmarks/results/source-system-audit-v1.json).

| Issue | Observed evidence | Required change |
| --- | --- | --- |
| Evaluation does not measure source-project recovery | Unchanged compiled functions pass 40/40 development behavior tests; three base outputs fail a narrow source-form gate despite passing the same probes when executed as modules | Add a versioned source-project track with separate safety, restoration quality, coverage and cost measurements |
| Training targets depend on missing context | 1,675/2,004 parsed native function rows and 1,072/1,309 native module rows reference bindings absent from supplied carriers/imports and the audit's global allowlist | Preserve actual asset/scope relationships, supply dependencies and interfaces, and supervise only targets supported by their inputs |
| V2 improves presentation while sometimes changing semantics | Observed changes include mutation becoming copying, swapped argument roles, numeric returns becoming boolean, and changed empty-string behavior | Constrain transformations, strengthen independent verification, and train on verified corrections and semantic preservation |

These observations do not establish that the base model lacks capacity or that
all existing data is unusable. Missing-binding counts are static diagnostics,
not semantic error rates. The current 3,727-row corpus contains useful real OSS
material, but only nine training apps and 33 control-flow-obfuscated rows. The
current 36/40 one-shot and 38/40 checked tie does not demonstrate a V2 advantage.

The immediate goal is to make the experiment informative before spending on
another large fit. Implementation starts with evaluation and context repairs;
data acquisition can proceed once project identities and splits are reserved.

## 2. Product and experiment contracts

### 2.1 Supported inputs and outputs

Define the source-project contract before implementing its grader:

- Input: delivered JS assets, HTML/CSS and referenced resources, entrypoints,
  observable runtime interfaces and an explicit inventory of supplied metadata.
- Output: a materialized source tree, build configuration, dependency manifest,
  entrypoint mapping and a machine-readable reconstruction manifest.
- Initially support executable JS projects, then TS/JSX/framework source where
  that output can be built and verified. Do not equate recovering readable JS
  from Elm output with recovering authored Elm.
- Output filenames and module boundaries may differ from the original project.
  Imports, exports, initialization order, shared state and external interfaces
  must remain coherent.
- Treat arbitrary-SPA recovery as the long-term objective. Publish measured
  support by framework/build profile, size and runtime features as coverage grows.

Use two clearly separated input modes. In **assisted mode**, the harness provides
public dependency interfaces and a pinned build scaffold. Every contender gets
the same scaffold, and the report lists that assistance. In **deployment-only
mode**, dependency/build inference is part of the task. Hidden original source
configuration must not silently make assisted results look deployment-only.

The model must never receive private original source, source maps, grading
observations, original-only directory layouts or sealed test cases through
retrieval, prompts, feedback or the build scaffold.

### 2.2 Proposed manifest and module records

Version schemas independently from model weights. Suggested identifiers are
`sourcemedic.source-project.v1`, `source-project-eval-v1` and
`oss-source-context-v3`; these names do not assert implementation already exists.

Each project record should contain:

| Field group | Required information |
| --- | --- |
| Identity | Project family, origin, pinned revision, split, wave, build profile, toolchain hashes |
| Visible assets | Stable sanitized asset IDs, hashes, entrypoints, load order, module/chunk relationships |
| Compiled units | Stable unit ID, asset ID, byte span, lexical scope ID, primary/support role, emitted order, source text |
| Binding graph | Binding IDs, definitions/references, import/export edges, public interfaces, known globals, unresolved dependencies |
| Execution contract | Strict/sloppy mode, receiver requirements, declared parameters, async/generator status and observable external effects |
| Context retrieval | Units supplied or retrieved, their hashes, truncation/exclusion status, token cost |
| Output provenance | Output file/unit IDs, input-unit coverage, transformation ledger, unchanged fallback regions and verification results |

Asset and binding IDs must be computed from compiled evidence. An original
authored path or source-map grouping must not become an inference-time hint.

For large projects, the controller sends bounded subgraph requests and assembles
the output tree incrementally. A request can return complete files or validated
edits against stable unit/binding IDs. The project manifest records dependencies
between these requests, so independently restored pieces cannot silently create
incompatible interfaces.

## 3. Workstream A: evaluation that measures the intended result

### A1. Preserve existing tests and add an explicit source-project track

Keep historical callable and naming results immutable. Retain the callable track
as a fast semantic diagnostic and the naming API track as a separate capability.
Implement the new track alongside them, with a new schema, runner fingerprint,
case manifest and report format. Do not reinterpret old scores under new rules.

Proposed new home: `research/benchmarks/source_project/`, with project preparation,
candidate materialization, build/typecheck, browser replay and report modules.
Share hosting and sandbox primitives with existing code. Keep the candidate
adapter separate from the private oracle adapter.

Split outcomes into explicit stages: response framing, schema, source syntax,
dependency resolution, typecheck, build, behavior, reconstruction coverage,
source utility and resource budget. Replace ambiguous new uses of
`sourceCompiles` with these separate outcomes. Existing fields remain historical.

### A2. Add connected-code cases and natural source forms

Start with six development OSS applications already reserved for development,
or fresh identities assigned to that split after history checks. Target at least
12 development and 12 separately reserved sealed-test OSS families spanning at
least four framework/build families before a public readiness decision. These
are acquisition targets, not claims about existing qualified coverage.

Include small connected slices for fast iteration and complete app cases for
the product claim. A slice includes its actual dependencies or explicit public
interfaces; a placeholder stub is not evidence that the whole app works.

Cover local helpers, separate named/default exports, shared state across files,
closures, cyclic imports, lazy chunks, callback registration, receivers, async
ordering, persistence and reflective dispatch. Select the entrypoint from the
visible task contract, not the oracle's original function name. Multiple valid
source layouts must be accepted.

Add regression fixtures for the three observed source-form exclusions. Candidate
helpers must be compiled and executed with the requested entrypoint, rather than
rejected for increasing the function count. Missing generated type declarations
must fail the TypeScript track even if a transpiler can erase those references.

### A3. Qualify references before model comparisons

For each application/profile, verify the pinned original build and deployed input
against the same deterministic browser journeys. Check project build commands,
asset loading, request behavior and persistence before accepting the case.
Record exclusions and their reasons. Freeze the qualified denominator before
seeing contender outcomes.

Use native production output as one profile. Add separately labelled dense
Terser, aggressive compiler, property-mangling and control-flow/string-table
profiles where supported. Closure ADVANCED requires a real pinned Closure build
and correct externs; ES2015 plus Terser must not receive that label. Qualify each
profile because compiler/obfuscator breakage is not a model failure.

### A4. Measure behavior, useful restoration, coverage and cost separately

| Axis | Measurements and controls |
| --- | --- |
| Valid source project | Dependency resolution, typecheck when applicable, clean build, runnable entrypoints |
| Behavior | Browser journeys, assertions on actual results, state/persistence, network traces and differential function/module tests |
| Restoration coverage | First-party executable units restored, unchanged/opaque regions, reachable critical-path coverage, fallback rate |
| Source utility | Blinded contextual naming/readability review, cross-file consistency, and maintenance tasks on reconstructed code |
| Cost | Input/output tokens, model calls, repairs, tool time, wall time and failures/timeouts |

Always include identity/pass-through and formatter-only baselines. Identity
should pass behavior checks when packaged correctly and claim zero restoration
gain. Formatting can receive formatting credit without being credited for names,
decomposition or semantic understanding. Renaming everything generically,
splitting every function into a file, or retaining the whole first-party bundle
behind a small readable wrapper must not pass the source-utility gate.

Trace first-party/vendor ownership using private build provenance for grading.
Report first-party recovery separately, vendor handling separately, and unknown
ownership explicitly. For mixed bundles, keep private source attribution rather
than assuming the entire asset belongs to one category. Do not expose private
ownership labels as candidate context unless that assistance is declared.

Run blinded naming/code reviews using a fixed rubric: semantic fit, consistency,
misleading claims, control-flow clarity, interface clarity and practical
editability. Include failures, fallbacks and an unconditional application-level
summary to prevent survivor bias. Have two reviewers judge a stratified subset
and resolve disagreements; model-only judging is diagnostic until calibrated.
Use fixed bug-fix/feature tasks and verify the resulting edits with tests as an
additional source-utility measure.

Keep exact names, subtoken F1, identifier embeddings and code cosine as supporting
measurements. Test whether they agree with the blinded judgments before using
them for selection. A code-cosine change alone is not a model improvement gate.

Aggregate first by application, then report profiles/frameworks and paired
application-level uncertainty. Thousands of bindings in one vendor bundle are
not thousands of independent examples. Small app counts remain a stated limit.

### A5. Incorporate the expanded 22-app benchmark

Reuse its framework builds, fixtures and browser journeys as a synthetic stress
suite. The audited snapshot has 22 authored apps and 398 declared checks; the
audit qualified only a subset, not the full collection.

Implementation tasks:

1. Coordinate through versioned inputs: snapshot the other agent's completed
   fixture state and hash it rather than editing a moving benchmark in place.
2. Qualify every original and requested transformed profile; deepen apps with
   only a few counter-change checks to include domain results, errors, async
   behavior and persistence. Align quick-check and final-runner observation rules.
3. Add a source-project adapter alongside the current `/v1/heal` naming adapter.
   Rebuild and replay the candidate's output project, not just renamed deployed JS.
4. Separate first-party/vendor scoring. Procurement's measured 68.2% vendor-label
   share demonstrates why the pooled naming score is insufficient.
5. Remove hardcoded v0 wave/split metadata from the generic runner. Include the
   protocol, input mode, compiler profile and all effective settings in manifests.
6. Expose CSP as a named configuration in the naming track; current calls set
   `use_csp: false`. Do not describe that experiment as a source-project CSP result.
7. Keep this suite evaluation-only and record its synthetic provenance and
   exposure status. A canary is useful traceability, not proof of non-exposure.

## 4. Workstream B: context and source targets supported by the input

### B1. Unify native and stress context assembly

Extend the dependency expansion in `research/compiled_context.mjs` to native
production extraction in `research/oss_pairs.mjs`. Build the graph once per
asset/project, then retrieve complete lexical units for each task. Include
compiler runtime helpers, string-table setup, binding definitions, relevant
callers/callees and external import interfaces.

Fix `content()` in `research/scripts/assemble_oss_reconstruction.py` so that
carriers from the same asset retain one asset ID. Preserve per-asset order,
scope, declaration kind and primary/support roles for all profiles. Do not
concatenate unrelated lexical scopes or bind equal short names from different
chunks together.

Index cross-asset imports, dynamic imports, chunk loaders, re-exports and strongly
connected module groups. Model cyclic initialization explicitly. Keep browser
globals, public package APIs, defined-but-omitted bindings and genuinely unknown
runtime dependencies as separate categories. An unknown binding is not fixed by
adding it to a broad global allowlist.

Use a context budget with deterministic graph expansion and optional compiled-only
retrieval. Record every retrieved unit and cost. On overflow, split into coherent
linked tasks or defer the unit; never truncate silently or train a complete target
against a knowingly incomplete fragment.

### B2. Classify and migrate existing examples

Rebuild a report for every existing row and assign one disposition:

| Disposition | Treatment |
| --- | --- |
| Standalone and sufficiently supported | Retain in the function task |
| Supported with linked dependencies/interfaces | Reassemble as a linked-module task |
| Too large for one request | Convert to staged graph requests with consistent interfaces |
| Alignment, scope or semantic validity uncertain | Exclude from active training and record the reason |

Keep useful pinned OSS acquisitions and provenance. Do not keep training on
rejected rows merely to retain a target count. After validating the replacement,
remove superseded dataset copies according to the existing retention policy.

Turn the audit into a scope-aware production validator: resolve identifiers by
binding ID within actual assets and distinguish parser failure from missing
context. Report row-, token- and application-weighted coverage. Inspect sampled
failures before concluding that a static unresolved name is a data defect.

### B3. Replace unsupported exact-reproduction targets

Use original source/maps privately to establish alignment and evaluate candidate
teachers. Generate learner inputs only from the compiled-evidence view. Do not
require exact original import paths, names or types when the input cannot support
them. Adopt stable task IDs and a deterministic output location where filenames
are merely transport metadata.

For source targets, accept a suitable equivalent implementation with internally
consistent imports and interfaces. Preserve original source where it fits that
contract; adapt or regenerate the target where private architectural information
would otherwise be required. Types must be declared, inferable or deliberately
conservative; importing nonexistent original-only types is not valid restoration.
Original framework-source reconstruction can be a separate, explicitly supported
target rather than an implicit requirement for all compiled JS.

Verify target syntax, scope, module resolution and buildability. For linked
targets, materialize the teaching project and run its integration checks. Record
behavior-verification coverage separately from source-map alignment. Alignment
and an upstream native build do not prove an isolated training target is equivalent
to the supplied emitted unit.

### B4. Expand real OSS coverage after correcting the unit of supervision

Yes, gather more data. Expand by independent project families and missing runtime
features rather than creating many formulaic variants of a few functions.
Initial acquisition target: at least 24 qualifying training families overall,
with additions selected by the coverage report. Existing families remain in
their existing splits. Qualification and supported context take precedence over
meeting a row-count target.

Maintain a matrix of framework/build families, application domains, project sizes,
module systems, obfuscation/optimization profiles, reflection, async/state and
cross-module behavior. Prioritize underrepresented cells, including realistic
native mangling, compiler helpers, closures, property dispatch, string tables,
stateful callbacks and code splitting. Preserve ordinary production cases for
retention. Limit variants per original unit and cap token/loss mass per app,
file and vendor/library family.

Follow the project-history rules in `research/AGENTS.md` and the Vitamin history
sources at `/home/werg/vitamin/data_smeagol_upstream_apps/DIVERSITY.md`:

- Reserve canonical upstream identities and pinned revisions before generating
  tasks. Check all training, validation and evaluation history; forks, mirrors,
  renamed deployments and versions share an application identity.
- Keep each application's generated pages, source units and transformations in
  one split. Rehearsal and carry-forward rows obey the same origin-specific rule.
- Imported externally authored tasks retain collection, item ID and original
  split; do not relabel them as newly generated OSS examples.
- Preserve licenses/notices and deduplicate exact/near-copied code across splits.
  Recurrent shared libraries do not provide evidence of new application diversity.
- Previously inspected development failures stay development examples; use them
  to define failure categories, then gather analogous training cases from training
  families. Do not copy their gold responses into training.

Keep private sources, maps and complete responses outside public package artifacts.
Do not use the other Tinker account for backup. If relevant data must move, use
Google Drive under the user's existing storage preference and track provenance.

## 5. Workstream C: preserve semantics through the harness and learning signal

### C1. Integrate verified normalization into the measured inference path

Connect `research/tool_source_reconstruction.py` and its normalizer to the
learning-cycle evaluator behind an explicit setting. The current learning cycle
does not exercise that wrapper. Compare normalized proposals against the original
compiled input, including a separate validation probe pool. Retain transformation
maps so bindings, diagnostics and coverage remain attributable to original units.

When normalization cannot be validated, continue from original compiled evidence
and record that outcome. Measure context reduction, safety and cost; do not assume
that mechanical simplification improves every case.

### C2. Add bounded edits and graph constraints

Implement an alternative to whole-function regeneration. Let the model propose
binding renames, helper extraction, control-structure rewrites and module boundaries
against stable AST/unit IDs. Validate and apply edits mechanically. Preserve the
executable implementation by default while allowing verified structural improvement.

The controller owns external interfaces, shared bindings and module linkage.
Models can propose a better interface only as an explicit coordinated graph edit.
Verify changed units first, then affected modules and the rebuilt app. Unchanged
compiled regions remain visible in coverage and quality reports.

For reflection, follow the user's requested approach: update reflective code when
it can be tracked. Rename the property and its associated string/registry/dispatch
uses together, including cross-file sites. Cover computed property access,
`Object.keys`, descriptors, serialization keys, function/class-name observations
and event/RPC registries. Distinguish internal reflection from externally consumed
keys. If an external contract must keep a spelling, preserve that boundary or add
a compatible adapter; unresolved dynamic uses remain explicit and block claiming
that region as successfully restored.

Evaluate CSP-guided candidate selection on the naming track using the same
candidate names and budgets with CSP enabled/disabled. For source-project edits,
implement separate graph/interface constraints rather than assuming the existing
renaming solver already verifies arbitrary regenerated code.

### C3. Strengthen verification and separate selection from final grading

Extend existing effectful checks to cover the failure categories:

- Return type/value, argument roles, defaults, coercion, exceptions and strictness.
- Input mutation, root and nested alias relationships, shared state, descriptors
  and relevant getter/proxy effects; preserve supported JS container contents.
- Falsy boundaries, numeric/boolean strings, whitespace, missing optional fields,
  Unicode, regex escaping and structurally realistic application inputs.
- Receiver behavior, callback registration, async completion/order, rejected
  promises, timers, storage and request/response behavior.
- Cross-file reflective dispatch, renamed serialization boundaries and lazy loads.

Derive probes and counterexamples from compiled evidence and public interfaces.
Generate domain-bearing cases, not only generic random values: a SQL transformer
needs actual SQL, and a coercion function needs convertible strings. Use mutation
testing and hand-written wrong implementations to verify that important behavioral
changes are detected. Check transformation-specific witnesses where possible.

Maintain independent pools for candidate repair, candidate validation and sealed
scoring. Do not choose a candidate using sealed results. Match observations between
the new runtime checker and final grader, while retaining independent inputs.
Fingerprint imported verifier/probe dependencies and toolchain versions in caches.
Keep finite-test verification claims scoped to exercised behavior.

### C4. Fix framing and repair behavior explicitly

Validate one complete response against the output schema. Classify token-cap
exhaustion, malformed/echoed input, duplicate output, schema error and semantic
failure separately. Do not silently search malformed output for whichever object
passes a private oracle. Use constrained output only if the serving API supports
it; otherwise use a deterministic parser plus a bounded formatting-repair step.
Count that step's tokens and time.

Feed concise compiler-derived counterexamples to the repair loop. Require the
next proposal to address the failing behavior and detect exact repeats. Cap
attempts and keep an explicit unverified/fallback status when repair fails.
Compare conversational and single-turn repair under equal declared budgets.

Turn observed model mistakes from training families into repair examples. Include
real failures plus diversified, realistic corruptions of model proposals. A fixed
set of parameter substitutions or repeated templates is not a diverse curriculum.
Verify corrections on independent probes and include successful no-change decisions.

## 6. Training and experiment program

### 6.1 Before starting another fit

Required artifacts are a frozen development contract, qualified project cases,
audited contextual training data and a no-training baseline report. Keep V2 as a
development comparator; keep production weights unchanged while experiments run.
The second fit's lower learning rate did not establish a behavioral advantage.
Hyperparameter tuning alone is therefore not the first corrective action.

Run existing renderer/loss-mask and fixed-batch learning/reload checks. Add meaningful
checks that supervised content is the intended output, repaired schemas do not
include private original-only metadata, and the exact inference rendering matches
training. Report actual supervised token/loss mass by task/app; the audit did not
establish a current renderer or optimizer defect.

### 6.2 Controlled harness experiments using existing weights

Use base Inkling Mini and V2 with the same task contract, visible evidence,
per-request token caps, retry limits and tool budget. Keep a fixed comparator
configuration throughout each experiment.

| Experiment | Change from its control | Question |
| --- | --- | --- |
| H0 | Current local context and regeneration | What is the new track's baseline? |
| H1 | Supply complete linked context | Does missing evidence explain failures and generic naming? |
| H2 | Enable verified normalization | Does reducing compiler machinery improve recovery safely? |
| H3 | Use bounded edits with graph constraints | Does limiting semantic freedom improve source utility at matched safety? |
| H4 | Compare repair modes/probe quality | Can reliable feedback correct the observed errors within budget? |
| H5 | Naming CSP on/off | Does the current solver improve safe, contextual naming? |

Screen one factor at a time on a fixed development subset. Confirm promising
interactions, especially context plus normalization, on the full development set.
Report input-length differences and actual cost rather than calling these identical
compute experiments. Also provide a cost-matched comparison where feasible.
H3 changes the system/output method and must not be described as a pure weight gain.

### 6.3 Training curriculum and target construction

Use staged tasks sharing stable binding/interface representations:

1. Context-grounded naming and behavior-preserving local restoration.
2. Linked-module restoration with real imports, closures and shared state.
3. Verified repair and coordinated structural edits, including reflection.
4. Whole-project planning and integration once the earlier stages are measurable.

Full-project reconstruction should be assembled from verified stages rather than
requiring a single response containing an entire large SPA. Keep source-generation
and bounded-edit formats explicit; evaluate both under the same product-level
requirements.

For the first corrected SFT pilot, propose 40% of loss mass for supported local
source tasks, 40% for linked-module tasks and 20% for verified repair. These are
starting allocations, not demonstrated optimal ratios. Balance within app and
report whether the available curriculum can actually support the allocation;
acquire missing examples rather than duplicating a small repair pool. Profile
coverage and task mix are separate dimensions. Include transformed hard cases
according to the coverage matrix and verify each one.

Do not force a unique original text when multiple valid restorations exist.
Choose a buildable, semantically verified teacher with a clear quality rubric;
retain alternate accepted targets for evaluation and controlled augmentation.
Judge names using supplied context. Keep generic names when the domain cannot
be inferred, and prefer conservative valid types to unsupported confident guesses.

Weight executable source/edits and interface consistency over incidental JSON
formatting and arbitrary filenames. Audit effective gradient/token contribution
for long modules, families and repair tasks. Keep token, application and task
budgets explicit so weighting changes cannot silently dominate comparisons.

### 6.4 Training ablations and escalation

| Run | Purpose | Comparison rule |
| --- | --- | --- |
| T0 | Fresh base, no fine-tuning, best frozen harness | Shared reference for the corrected task |
| T1 | SFT on supported contextual source targets | Establish whether clean supervision improves source utility |
| T2 | Add verified-repair supervision to T1 | Match total training token/update budget; isolate the repair allocation |
| T3 | Train bounded edits or add hard-profile curriculum | Separate experiments, one changed factor per comparison |
| T4 | Preference/process-feedback learning, if justified | Implement only after verification and quality rewards resist trivial shortcuts |

The first corrected-contract pilot necessarily changes data packaging from V2;
label that as a combined task correction, not a causal hyperparameter result.
Thereafter hold the contract, harness and dataset revision fixed for ablations.
Use V2 as a historical comparator alongside T0.

Start with the existing rank-32 SFT machinery and a small fit; choose learning rate
and token budget from the canary/pilot and record them before the comparison.
Schedule a few development checkpoints and select by predeclared safety and
source-utility criteria, not training loss alone. Require a second seed for a
promising change before a larger run. If a smaller model or different base is
considered, give it the same task, context and budget and report the system cost.

Preference or RL training is optional follow-up implementation, not an assumed
existing feature. Candidate pairs must both be behavior-qualified, then differ
in source usefulness. The reward must penalize semantic violations, opaque
fallbacks, invalid builds and misleading names; copying the input cannot receive
a restoration reward. Calibrate automatic judgments against blinded review before
using them as a training objective. Do not train a model to game cosine similarity.

### 6.5 Failure-driven iteration and retention

After every pilot, inspect paired wins, losses, joint failures and sampled joint
successes. Label each failure as context, alignment, framing, linkage, semantic
change, verifier miss, unsupported runtime feature or source-quality issue. Keep
the evidence and distinguish observed causes from hypotheses.

For each recurring category, choose a concrete response: improve retrieval,
repair extraction, strengthen a probe, add training-family examples, or change
the permitted edit operation. Re-run the affected diagnostics and matched dev
comparison. Do not respond to every plateau with another larger undifferentiated fit.

Retain active production weights, the active baseline and the best justified
development candidate. Keep full resumable state for an active training candidate.
After a replacement is verified, delete rejected/superseded checkpoints and
dataset duplicates while keeping compact reports, hashes and provenance. Never
pause another project's training job or use another account as backup as an
implicit part of this plan.

## 7. Implementation map and delivery order

Paths below are concrete work locations; proposed new files are not claims of
existing functionality. Use dependency order, not an assumed calendar estimate.

| Milestone | Main implementation locations | Deliverable and exit condition |
| --- | --- | --- |
| M0: contracts and frozen baselines | New `research/benchmarks/source_project/` schemas; existing callable/naming runners; audit report | Input assistance, output schema, failure taxonomy and scoring rules frozen; identity/formatter controls reported |
| M1: project evaluation | New source-project prepare/materialize/build/replay/report tools; `research/benchmarks/host.mjs`; v1 adapter; identifier review tooling | At least six qualified OSS dev apps plus qualified synthetic subset; natural source forms accepted; first-party/vendor separated; candidate projects actually rebuilt |
| M2: context and targets | `research/compiled_context.mjs`, `research/oss_pairs.mjs`, `research/scripts/assemble_oss_reconstruction.py`, `check_oss_reconstruction.py` | Native asset/scope identity fixed; every training row classified; admitted tasks have supplied dependencies or explicit interfaces; linked teachers build |
| M3: measured restoration harness | `research/tool_source_reconstruction.py`, `source_reconstruction.py`, verifier modules and proposed graph-edit assembler | Normalization integrated; bounded edits and reflection coordination available; independent feedback/validation/scoring pools; coverage/fallback reporting |
| M4: no-training experiments | Extend `research/scripts/run_oss_learning_cycle.py` or add a clearly separate experiment orchestrator | H0–H5 reports with frozen inputs and explicit budgets; best configuration chosen on dev source utility and safety |
| M5: corrected training pilots | `research/scripts/train_sft.py`, assembly/repair generation, `check_oss_learning.py`, cycle orchestration | T1/T2 pilots, checkpoint selection, paired review and second-seed confirmation; no unsupported benefit claim |
| M6: broaden and qualify | OSS acquisition/history auditors, coverage manifest, source-project runner | Larger qualified training/dev/test family coverage; hard profiles; full synthetic qualification; one sealed evaluation of a selected contender |

M1 and M2 can progress independently after M0. M3 depends on the graph/contract
work. Do not start a substantial new fit before M1, M2 and the relevant M4 control
are complete. Reserve fresh acquisition identities early so data work does not
accidentally consume evaluation families.

## 8. Acceptance gates and decision rules

### Implementation gates

- All known semantic regressions have meaningful discriminating diagnostics:
  mutation/aliasing, argument swaps, return type, falsy handling and coercion.
  Use train-derived/minimal fixtures for training and general regression work;
  keep inspected dev cases out of the training curriculum.
- Ordinary helper/export source forms work in the new track; syntax, type and
  behavior failures are reported separately.
- Every admitted training task has an explicit supported context contract.
  Required-but-missing dependencies are resolved, retrieved or cause deferral.
- Target source projects build/typecheck for the requested language and have
  recorded verification coverage. All examples retain traceable provenance.
- Identity receives no restoration gain; first-party/vendor scoring and opaque
  fallback coverage cannot be hidden by an aggregate behavior score.
- Verifier counterexamples use compiled evidence only, and caches invalidate on
  transitive checker/probe/toolchain changes.

### Training go/no-go gates

Start a larger fit only after a pilot demonstrates improved source usefulness
against fresh base under the same frozen harness, with no critical semantic
regression and acceptable cost. Require consistent gains across applications,
not just a pooled binding average or lower SFT loss. Confirm on another seed.

If the pilot fails, classify and fix the limiting issue, then repeat the relevant
small experiment. A tie on 40 isolated functions, better formatting, or a cosine
increase is insufficient justification to scale training.

### Release gates

Freeze numerical thresholds using development baselines before opening the
sealed test set. At minimum, require all critical supported workflows to pass,
valid builds/typechecks, no known critical semantic regressions, and blinded
first-party source-utility gains over base and mechanical baselines. Define and
freeze a minimum restored first-party coverage threshold and maximum fallback/
cost budget; a working wrapper around an opaque original bundle is insufficient.

Report complete-app successes, failures, exclusions, framework/profile breakdowns
and application-level uncertainty on the reserved OSS families. Publish the
synthetic stress results separately. Even a clean result on a dozen apps supports
a bounded coverage claim, not reliability on every arbitrary production SPA.

Use sealed-test results for the release decision once. If they reveal a new issue,
record the failure and fix it using training/development material. A later sealed
confirmation requires newly reserved untouched app families; do not keep tuning
against the same held-out feedback and calling it independent evaluation.

Promotion is a separate deployment action after the evidence is reviewable.
This plan itself launches no training job and changes no production model.

## 9. First implementation batch

The first concrete batch should deliver the following reviewable work:

1. Source-project schemas, stage-specific result fields and a documented input
   assistance boundary, with identity/formatter controls.
2. Native carrier asset/scope identity fixes and a contextual reassembly audit;
   a disposition for every current row and a small validated linked-module set.
3. A materialize/build/typecheck/browser evaluation path accepting ordinary
   helpers/exports, plus a source-project adapter for a qualified synthetic subset.
4. First-party/vendor ownership reporting and separate source-utility/coverage
   measures, retaining all original benchmark scores unchanged.
5. Paired base/V2 experiments on complete context and verified normalization,
   plus code inspection of wins and losses, before committing to the next fit.

This batch establishes whether better evidence and a more faithful harness improve
the task using the weights we already have. Its results determine the exact new
data curriculum and the first corrected training configuration.
