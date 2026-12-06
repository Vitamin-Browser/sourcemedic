# Athelas source-project implementation and training plan

Date: 2026-12-05

Status: implementation plan, reviewed and revised on 2026-12-05. The first
implementation batch (§9) is implemented and its no-training experiments were
run; results are in §10. Later milestones remain proposed work.

Canonical repository: `/home/werg/sourcemedic`

## 0. Review findings and revisions

A review against the code and private run artifacts found the plan's direction
sound and its gates appropriate, but several parts could not be executed as
written or would not answer their stated question. The revisions below are
applied in the relevant sections.

| # | Finding | Revision |
| --- | --- | --- |
| R1 | H1 (complete linked context) was planned on the existing callable cases, but those 40 cases are closed by construction: `compileCallable` rejects any unresolved binding, so their context is already complete and H1 would measure nothing | Add a **linked-callable** development track: functions whose emitted carrier references module-local compiled bindings. Run H0/H1 there (§3 A2, §6.2) |
| R2 | Authored source references original-only imports, types and file layout, so it cannot serve as the executable reference for connected cases | The shipped compiled closure is the behavioral reference for connected cases. Authored source stays a private naming/inspection reference |
| R3 | Under partial context, a correct restoration that renames a binding defined outside the requested unit cannot link | Pin the interface: references to bindings outside the requested unit keep their emitted spelling unless an explicit coordinated graph edit renames them. Report violations as a separate `linkage` stage |
| R4 | "Restoration gain", "formatting credit" and "opaque fallback" had no operational definitions, so identity scoring zero relied on convention | Define them against the compiled input (§3 A4): mangled-binding rename coverage, retained-opaque fraction, and a formatter-only test. Identity scores zero and formatting earns no naming credit by construction |
| R5 | Verified normalization (H2) only changes string-table/control-flow inputs; on native-production cases it is almost always a no-op | Stratify H2 by compiler profile, include Pinafore's dev stress profiles, and report how often normalization fires |
| R6 | Two or three dev apps cannot support population-level claims | Report paired per-case discordant counts with an exact sign test and per-app breakdowns. Treat early runs as screening, not causal evidence |
| R7 | Experiment budgets were described qualitatively | Freeze case lists, attempts and per-request token caps before sampling; record actual tokens, calls and wall time |
| R8 | Prompt-leak protection was policy, not a check | Before sampling, mechanically reject any prompt that contains a long authored-source substring or source-map field |
| R9 | The audit's free-name count mixes imports, module-local omitted definitions and globals, and it analyzes only the supplied carriers | Classify every row by full-asset scope analysis of the actual emitted chunk, and report each dependency category separately (§4 B2) |
| R10 | M1's "six qualified OSS dev apps" requires browser journeys that do not exist for ChartDB, Dashy or Pinafore, and only three dev families are reserved | Batch 1 uses OSS linked-function slices plus the synthetic whole-app subset. Authoring OSS journeys and reserving three more dev families (with history checks) are explicit M1 work |
| R11 | Synthetic first-party bundles are 0.46–1.2 MB, which no single request can restore | Batch 1 runs only the identity and formatter controls through the whole-project harness. Model runs on whole apps wait for the bounded subgraph controller (C2) |
| R12 | The frozen callable benchmark checks the hash of `callable.mjs`, so editing that grader would invalidate historical results | New source-form acceptance lives in new modules. Historical graders stay byte-identical |
| R13 | Sampling credentials and checkpoint storage were not stated | Experiments use the same credential path as previous runs, with no new account and no checkpoint backup |
| R14 | Authored targets name outside bindings by their authored spelling or import path, so a linked row cannot be trained on an unmodified authored teacher | B3 now requires teacher adaptation: free references to outside bindings are rewritten to their emitted spelling (or the pair is deferred). §10 shows V2, trained on unadapted targets, fails linkage on 9/9 native and 5/11 stress linked cases |
| R15 | Unknown runtime names were only a category; they are common (PocketBase's `app`/`store`/`t`: 11% of audited rows need an interface) | B1 adds a declared-interface record for them. Rows without one are deferred, never absorbed into a global allowlist |
| R16 | Many function rows nest inside an enclosing function (4,860 of 14,291 omitted definitions are function-scope; 1,739 candidate rejections in linked-case selection), so program-level closures admit very few units | The unit of linked supervision is the outermost emitted function or component, with nested callbacks as part of it; nested-callback supervision uses bounded edits (C2) |
| R17 | Token-cap exhaustion dominated one condition (10/11 base outputs on large obfuscated closures) and would be misread as a semantic result | Token caps are part of every frozen budget; framing failures are reported separately and every comparison states how many are cap hits |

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

**Linked-callable slices (first connected-code case set).** Select dev functions
whose emitted carrier references module-local compiled bindings, then compute their
dependency closure by full-asset scope analysis of the shipped chunk. Admit a
case only when the closure fits the budget and executes deterministically in the
sandbox, and when its probes are exercised and detect a mutation of the primary.
The shipped closure is the behavioral reference. The candidate replaces only the
primary unit and is executed with the compiled closure bound by emitted names.
Two input conditions share each case: *local*, with only the primary carrier,
and *linked*, with the primary plus its closure. Use separate selection and
sealed probe pools. Cross-asset imports are out of scope for this first set
until explicit interface records exist.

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

Operational definitions, all computed against the compiled input without
trusting the model's own manifest:

- *Mangled bindings*: declared compiled bindings (functions, parameters, locals)
  whose names are at most two characters or match compiler-generated patterns.
- *Rename coverage*: the fraction of mangled bindings in the restored unit
  whose candidate counterparts carry descriptive names. A descriptive name is
  not a one- or two-letter name, not a generic placeholder such as `v1`, `arg0`
  or `temp`, and not the compiled spelling. Counterparts are aligned by AST
  position: parameters by index, the unit binding by role, and locals as a
  multiset.
- *Retained-opaque fraction*: one minus rename coverage, reported with the
  number of executable statements kept verbatim from the compiled input.
- *Formatting-only*: the candidate's token stream, ignoring whitespace,
  equals the compiled or formatter output. It earns formatting credit only.
- *Restored unit*: passes behavior and linkage with rename coverage of at least
  0.5. Identity and formatter controls are restored on no unit by construction.
- *Name agreement* with private authored names (subtoken F1 on the unit name,
  parameters and declared identifiers) is a supporting diagnostic only.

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
context. Re-index each row's emitted chunk, verified by its recorded hash, and
classify every free reference of the supplied units as one of: defined in
supplied units, module-local definition omitted from context, cross-asset import
binding, ambient runtime global, or unresolved. Dispositions follow from those
categories and the context budget, never from inspecting the authored target. Report row-, token- and application-weighted coverage. Inspect sampled
failures before concluding that a static unresolved name is a data defect.

### B3. Replace unsupported exact-reproduction targets

Use original source/maps privately to establish alignment and evaluate candidate
teachers. Generate learner inputs only from the compiled-evidence view. Do not
require exact original import paths, names or types when the input cannot support
them. Adopt stable task IDs and a deterministic output location where filenames
are merely transport metadata.

For linked targets, the teacher must be adapted before it can be trained on:
references to bindings outside the unit take their emitted spelling, because the
supplied context defines them under that name. A pair whose outside references
cannot be aligned is deferred rather than supervised with authored names the input
cannot support (R14).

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
| H0 | Current local context and regeneration, on linked-callable cases | What is the new track's baseline? |
| H1 | Supply the compiled dependency closure on the same cases | Does missing evidence explain failures and generic naming? |
| H2 | Enable verified normalization, stratified by compiler profile | Does reducing compiler machinery improve recovery safely, and how often does it fire? |
| H3 | Use bounded edits with graph constraints | Does limiting semantic freedom improve source utility at matched safety? |
| H4 | Compare repair modes/probe quality | Can reliable feedback correct the observed errors within budget? |
| H5 | Naming CSP on/off | Does the current solver improve safe, contextual naming? |
| H5b | Replace raw logprob weights and the fixed `conf >= 0.85` / `< 0.78` thresholds with calibrated confidence | Does a per-checkpoint calibrated signal (name-token logprob statistics, agreement across K samples, self-reported confidence; isotonic/Platt fitted on train-family bindings against authored-name agreement) improve safe naming at matched cost, and do abstentions to generic names reduce wrong confident names? Calibration is refit per checkpoint, never fitted on the development set, and behavior/linkage stay hard constraints |

Screen one factor at a time on a fixed development subset. Report paired
discordant counts with an exact two-sided sign test and per-app results. With
two or three dev apps these are screening results, not population estimates.
Freeze each experiment's case list, attempts and token caps before sampling.
Confirm promising interactions, especially context plus normalization, on the
full development set.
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

Concretely, batch 1 is scoped to what can run with existing inputs (R10, R11):

- Modules under `research/benchmarks/source_project/`: the result schema and stage
  taxonomy, a natural-form module grader, restoration metrics, the linked-callable
  preparation, checking and running, and the whole-project materialize, build and
  replay harness for synthetic apps.
- `research/scripts/audit_source_context.mjs`: full-asset dispositions for every
  row of the active corpus, with the `content()` asset-identity fix in assembly.
- Discriminating regression tests for the observed semantic regressions and
  source forms, using minimal fixtures that are not dev cases.
- H0, H1 and H2 for base and V2 on frozen linked-callable dev cases. The H5 naming
  CSP comparison, bounded edits (H3) and repair-mode comparison (H4) remain M3/M4
  work.
- No training job. Production weights stay unchanged.

This batch establishes whether better evidence and a more faithful harness improve
the task using the weights we already have. Its results determine the exact new
data curriculum and the first corrected training configuration.

## 10. Batch 1 results (run 2026-12-05)

Offline analyses and sampling of existing weights only. No training, no production
change. Private artifacts are under `.local/`; aggregate summaries are in
`benchmarks/results/source-context-audit-v1.json` and
`benchmarks/results/source-project-batch1-v1.json`. Everything is screening-level:
two or three development apps, small case counts, one attempt, temperature 0.

### 10.1 Implemented

- `research/benchmarks/source_project/` — stage taxonomy and schemas (`schema.mjs`),
  natural-form staged grader (`unit_grade.mjs`), restoration metrics
  (`restoration.mjs`), linked-callable preparation/normalization/runner/report, leak
  check, offline regrade of historical outputs, and a README. The frozen callable
  grader is byte-identical; historical scores are unchanged.
- `research/context_graph.mjs` and `research/scripts/audit_source_context.mjs` —
  scope-aware context classification and a disposition for every non-sealed row.
- `assemble_oss_reconstruction.content()` now keeps one asset ID per emitted asset and
  records roles and emission order for all profiles (the existing dataset is not
  regenerated; use a new revision directory).
- Tests: `test_source_project_unit_grade.mjs` (ordinary source forms, undeclared TS
  types, linkage, mutation to copy, swapped argument roles, return convention, falsy
  and coercion regressions, identity/formatter controls), `test_context_graph.mjs`,
  `test_source_project_run.py`, extended `test_oss_assembly.py`.
- Whole-project synthetic harness: see §10.5.

### 10.2 Context audit (5,208 train and dev rows; sealed held-out not opened)

| Disposition | Rows | Share |
| --- | ---: | ---: |
| supported_local | 1,559 | 30% |
| linkable (closure fits 32,000 chars, 128 units) | 1,825 | 35% |
| staged_graph (closure over budget) | 1,232 | 24% |
| needs_interface (unknown runtime names remain) | 581 | 11% |
| uncertain | 11 | 0.2% |

Native production rows are 21% supported_local; the two stress profiles are 94–99%,
because their extractor already carries the closure. Per app the spread is wide
(Jitsi 82% staged, Pocketbase 26% needs_interface, Phanpy 65% supported). The
scope-aware method agrees with the earlier name-only audit on 4,333/4,529 native rows
(it flags 3,593 rows versus 3,493). Of 14,291 omitted definitions, 65% are
program-level, 34% sit in enclosing function scopes and 1% in blocks. The 11 uncertain rows
are repair examples whose compiled input no longer matches a pair row.
Consequence for training: only 30% of rows are usable as standalone supervision
today, and linked rows need teacher adaptation (R14), so the 40/40/20 allocation is
not yet supportable from existing data.

### 10.3 Existing 40 callable cases, re-graded with the staged grader (no model calls)

| | Frozen grader | Staged grader | First failed stage | Restored units |
| --- | ---: | ---: | --- | ---: |
| base | 36/40 | 39/40 | 1 token cap | 35 |
| V2 | 36/40 | 31/40 | 5 undeclared types, 3 behavior, 1 echoed input | 28 |

Base gains exactly the three ordinary source forms the audit predicted. V2 loses five
TypeScript outputs that use undeclared types (`Table`, `TreeNode`, `ColumnRef`,
`SqlValidationResult`). Paired, 8 base-only versus 0 V2-only passes (exact sign test
p = 0.008); the frozen tie of 36/36 did not show this. Controls on all 40 cases:
identity passes behavior 40/40 with 0 restored; formatter-only passes 40/40, is
flagged formatting-only on 40/40 and restores 0; a return-first-argument stub passes 1
under the frozen probes and fails behavior on 39.

### 10.4 Linked-callable experiments (H0, H1, H2)

Frozen sets: native production 9 cases (ChartDB 4, Dashy 5, Pinafore 0) and stress 11
(Pinafore obfuscated control-flow 10, terser-dense 1). Selection from 3,000+ function
rows was dominated by enclosing-scope dependencies (1,739), closed units, cross-asset
imports (238) and unexercised references (87). Every selected case requires a
detected mutation of the unit and of its closure.

| Pass = all stages | Native local | Native linked | Stress local | Stress linked | Stress normalized |
| --- | ---: | ---: | ---: | ---: | ---: |
| base | 9/9 | 7/9 | 7/11 | 1/11 | 7/11 |
| V2 | 0/9 | 0/9 | 1/11 | 4/11 | 5/11 |

- **H1.** Base: closure context did not help on native (0 gains, 2 losses, both token
  cap hits) and hurt on stress (10/11 hit the 8,192-token cap on 10 KB obfuscated
  closures; 6 losses, p = 0.031). V2: linked beat local on stress, 3 gains and 0
  losses (p = 0.25). Missing context therefore does not explain base's failures here.
- **H2.** Normalization fired on 6/10 obfuscated cases, 0/1 terser, and 0/9 native (the
  existing normalizer verifies only closed functions), shrinking inputs ~10 KB to
  ~0.4 KB. Base normalized vs linked: 6 gains, 0 losses, but versus local 2 gains and
  2 losses, with 4 cap hits versus 2. The gain over linked is mostly avoiding
  cap exhaustion on the large input. V2 normalized vs local: 4 gains, 0 losses.
- **V2 fails linkage.** Every V2 native output (18/18) and 15 of 33 stress outputs (three conditions)
  reference outside bindings under invented authored names (`splitStatements`,
  `counter`, `timeDiff`, `isEqual`), even with the interface sentence and with
  normalized closed inputs. This is the unadapted-teacher defect R14 predicted. Base
  keeps emitted names.
- Restored units: base native linked 6/9; mean rename coverage of passing outputs is
  about 0.9 for both models, so renaming is not the limiting factor; naming *quality*
  is unreviewed.
- Cost: base used 16.6k, 28.6k, 43.3k, 82.9k and 42.1k output tokens across the five
  runs; V2 used 2.5–3.7k. One attempt per case; no repair.

Not run: H3 bounded edits, H4 repair modes, H5 naming CSP (M3/M4). Code inspection
covered 10 native outputs (base and V2 linked) and the stress outcomes above; no
blinded review was done.

### 10.5 Whole-project synthetic harness
Built `project_harness.mjs`, `project_restoration.mjs`, `controls.mjs`, `ownership.mjs`
and `run_synthetic.mjs` (8 tests, including two in Chromium) and ran them on the 22
synthetic apps. No model was called. Assisted mode: the harness rebuilds each candidate
project with pinned esbuild 0.28.2 and replays the app's fixture in Chromium.

- **Qualification.** 21 of 22 originals replay deterministically (5 replays each);
  library-htmx diverges about 25% of the time because its last check reads a clock
  before it renders, so it is excluded as a fixture defect, not a model failure. For the
  21, the minified, compiled and obfuscated builds all reproduce the original
  observations. The 84-case denominator was frozen before any control ran.
- **Controls.** Identity passed behavior on 21/21 originals and 21/21 minified sites and
  earned 0 renames (0 of 38,477 and 0 of 199,921 mangled bindings). The Babel-reprint
  formatter passed 21/21 originals and 20/21 minified sites, always at zero renames.
  js-beautify and esbuild reprints were rejected as the default formatter because they
  alter string contents or spellings.
- **The one failure.** `fleet-backbone` minified formatter control failed behavior at
  observation 14, where the page read a pre-load `-`. The unmodified site diverged
  0/5 times in that run but 1/15 in a standalone trial of the reprinted site, so
  this is a timing race in the fixture. The fixture was not edited and no check was weakened;
  the run reports `passed: false`. This needs a fixture fix (wait for the rendered value).
- **A harness defect found and fixed during the work.** An earlier run flagged
  vetclinic-vue's formatter control as not formatting-only because Babel re-indented a
  block comment; formatting-only now also accepts token-stream and Babel-compact equality.
  Restoration credit was zero throughout, so the flag, not the score, was wrong.
- **Ownership** (grading side only, never in prompts): 14.7 MB first-party, 6.1 MB vendor,
  0.08 MB toolchain, 4.2 MB unattributed; vendor is 29% of attributed bytes. 18 apps are
  byte-attributed; three vite/rollup apps are labelled from build config only.
- **Not done:** model contenders, esbuild-metafile ownership, name-quality review, and
  verification of the natural-source-form bundle path on a real app.

### 10.6 Decisions and next steps (superseded by §11-§12: items 1-2 and the dev-set widening were done)

1. Do not start a fit yet. The data gates (adapted linked teachers, declared types)
   and the cap/budget handling are unmet, as the plan requires.
2. Next training-relevant work, in order: teacher adaptation for linked pairs (R14);
   conservative or declared types in TypeScript targets; admit `supported_local` rows
   only for local tasks; then a fresh-base pilot with the corrected contract.
3. Evaluation work: widen the development set (reserve more families after history
   checks), authoring OSS browser journeys, enclosing-scope units (R16), blinded
   review, and the A5 runner-metadata fixes in `benchmarks/v0/run.mjs` (left alone
   because that file has another session's uncommitted neighbors).

## 11. Corrected-contract pilot T1 (pre-registered before any T1 output)

Written 2026-12-05, before the canary-passing dataset was trained on and before any T1
sampling. Training is authorized for this pilot only as a development candidate: no
production weights change, no other Tinker account, no other project's job is touched.

**Dataset (revision v6, `.local/oss-wave-v1/dataset-v6-source-project`).** Function tasks
from the 9 train families with a supported context (supported_local, linkable),
learner input from compiled evidence only (`external_bindings`, closure units, public
imports), teachers adapted to emitted spelling of outside bindings (R14), conservative
types, verified syntax/linkage/typecheck. Behavior verification of targets: 0% (recorded).
Modules, repair (T2), `needs_interface` and `staged_graph` rows are out of this pilot.
Held-out remains sealed and was not assembled. Family loss mass is equal, split
local/linked as the data allows (the manifest reports the realized 56/44).

**Arms (same system prompt, schema, temperature 0, 8,192-token cap, one attempt, no repair):**
T0 fresh base, V2 (historical comparator), T1.

**Frozen development sets:** closed callable (37 re-qualified cases from the 40, sealed seed
4099, 3 apps), native linked (9) and stress linked (11), each under the condition stated
below. Pooled N is about 57 cases from 3 development apps: screening evidence only.

**Decision rules, declared now:**
1. *Source usefulness.* On the pooled set (closed: local; native and stress: linked), T1-only
   restored units minus base-only restored units must be at least +3 (paired), and no
   application may lose more than 2 net restored units.
2. *Safety.* T1 all-stage passes must be at least base's minus 2; T1 linkage failures at most 1;
   T1 framing failures (including token-cap hits) no more than base's; no new semantic
   regression class on code inspection of all T1-only losses.
3. *Cost.* T1 output tokens at most 1.5x base.
4. *Decision.* If 1-3 hold: run a second seed and plan the larger curriculum (T2 repair added at
   matched budget). If not: classify failures (section 6.5) and change data, not the learning rate.
A tie or better formatting is not a pass. Selection of checkpoints, if more than one is
sampled, is by rules 1-2 on the pooled set, not by training loss.

**Gates met before launch.** Render validation: 944/944 examples, max loss-mass error 1.6e-6,
equal family mass. Learning canary on this exact dataset: fixed-batch loss 0.482 -> 0.147
(-69.6%) in 8 updates, full optimizer-state reload difference 0, canary checkpoint deleted.
Prompt audit: 9 of 944 prompts share a 48-character authored shingle where the production
chunk is unminified (input evidence, recorded in `leak-audit.json`); no authored path in any
prompt or target.

**Fit hyperparameters, recorded before any T1 sampling:** rank-32 LoRA on the base, 1 epoch,
batch 16 (about 59 updates), learning rate 1e-4 (between V1's 1.5e-4 and V2's 3e-5; the canary
was stable at 1.5e-4), warmup 6, seed 20261204, sampler checkpoints every 20 updates, no legacy
rehearsal, prefix `athelas-oss-source-v3-t1`. Output `.local/source-project-t1-v1`. If more than
one checkpoint is sampled, the one satisfying rules 1-2 with the best pooled restored count is
chosen; ties go to the earlier checkpoint.

## 12. T1 results (run 2026-12-05; development candidate, no production change)

Frozen protocol of §11: one attempt per case, temperature 0, effort 0, 8,192-token cap, no
repair, sealed probe seed 4099. The sampled T1 checkpoint is the final one (60 updates); no
intermediate checkpoint was sampled, so no checkpoint selection took place. Primary pool:
closed (local), native and stress (linked), 57 cases from 3 development apps. Confirmation
pool (a fresh wave-v2 development set, 4 apps, never used during data or rule design): closed-v2
(local, 30 cases) and native-v2 (linked, 5 cases), 35 cases.

### 12.1 Pre-registered rules

| Pool | Arm | Restored T-only / B-only (sign p) | Passed T-only / B-only (sign p) | Per-app net restored | T failures | Tokens vs base | Rules |
|---|---|---|---|---|---|---|---|
| primary | T1 | +14 / -5 (0.064) | +11 / -2 (0.023) | chartdb +2, dashy 0, pinafore +7 | behavior 6 | 0.083 | 1-3 hold |
| primary | T1 seed 2 | +13 / -3 (0.021) | +10 / -1 | chartdb +4, dashy 0, pinafore +6 | framing 1, behavior 5 | 0.128 | 1-3 hold |
| primary | V2 (historical) | +7 / -14 (0.19) | +6 / -16 (0.053) | chartdb -8, dashy -3, pinafore +4 | linkage 14, typecheck 6, behavior 5 | 0.083 | 1 and 2 fail |
| confirm | T1 | +5 / -0 (0.063) | +4 / -0 | gramps +4, nerimity +1, others 0 | none | 0.089 | 1-3 hold |
| confirm | T1 seed 2 | +5 / -0 (0.063) | +4 / -1 | same | behavior 1 | 0.090 | 1-3 hold |
| confirm | V2 | +5 / -3 (0.73) | +3 / -3 | gramps +2, uptime-kuma -1, nerimity +1 | linkage 2, typecheck 1, behavior 1 | 0.091 | 1 and 2 fail |

T1 passes the pre-registered rules on both pools and both seeds; V2 fails them on both. The
linkage failure class that sank V2 (14 of 57 cases invented authored names for outside
bindings) is absent in T1 (0 of 92 cases), which is what the adapted teachers were for.

### 12.2 What the numbers do not say

* **Most of T1's primary-pool gain comes from the base arm failing framing.** The base failed
  framing on 14 of 57 primary cases (10 in the stress set) and 4 of 35 confirmation cases:
  runaway output that never closes the JSON object. On the 43 primary cases where the base
  returned a parseable answer, T1-only vs base-only is +1 / -2 on passes and +4 / -5 on
  restored units. T1 does not yet beat the base on source quality when both answer; it matches
  the base's format reliability at 8% of its token cost.
* **That failure is not a token-cap artifact.** Re-running the base on its 18 framing-failure
  cases (primary and confirmation) with a 24,576-token cap (3x) still failed framing on 15 of
  18 (405k output tokens), passing 3; T1 at the original 8,192 cap passed 14 of the same 18.
  Selected from base outcomes only; recorded in `.local/sens-base-framing-v1`.
* Sign-test p-values are paired, exact and two-sided, with 3 and 4 development apps: screening
  evidence. The restored-unit test on the primary pool (p = 0.064) is not significant at
  0.05 for seed 1 (0.021 for seed 2). Rule 1 was a threshold, not a significance claim.
* Behavior verification of the training targets is 0% (§10.5). Every T1 behavior failure below
  is a model-semantics error the data could not have penalized.

### 12.3 Inspection of T1-only losses (rule 2)

Both closed losses (a base pass that T1 fails) are real, subtle semantic regressions, not
grader artifacts:

* `chartdb` tree search: T1 returns the caller's `path` array instead of the copy the compiled
  code makes (`const r=[...n]`). Inferred from the code diff and the effect-aware probe's empty-counterexample mismatch; not confirmed by a probe that isolates aliasing.
* `dashy` content normalizer: T1 replaced the falsy test `!e && e !== 0` with
  `=== null || === undefined`, changing the handling of `false`, `''` and `NaN`.

The four stress behavior failures are all control-flow-obfuscated units where the model
reconstructed plausible but different logic (a query-string builder missing the `[]` key
suffix, a `replaceAll` with the wrong index arithmetic that exceeds the 600 ms probe budget, a
key splitter with swapped semantics, and a `getType` that copied obfuscated helper bodies
verbatim). None is a format or linkage fault. The pre-registered rule "no new semantic
regression class" is judged met only in the narrow sense that these are the same classes the
base shows elsewhere (plausible-but-wrong rewrites); they are the remaining target of T2.

### 12.4 Bounded verified repair (H4), T1 weights

Starting from the one-shot outputs, up to two further attempts with feedback from the shipped
compiled program (selection probe pools 11 and 97; the sealed pool 4099 is refused for
feedback and used only for the final grade), implemented in
`benchmarks/source_project/feedback_linked.mjs` and `run_repair_linked.py` (5 tests).

* One-shot passes 86 of 92 cases; with repair 87 of 92. Repair recovered the `chartdb` case in
  one extra attempt and failed the other five (three attempts each; all five behavior failures:
  dashy and the four obfuscated stress cases). Eleven extra requests in total.
* The checker accepted 87 answers and all 87 passed the sealed grade (0 false accepts); it
  refused the five failures, so the fallback "keep the compiled implementation" fires exactly
  where the model is wrong. Acceptance precision on this small set is therefore perfect but
  the checker's recall on subtle semantics is a property of its probes, not of the model.
* Feedback from compiled evidence alone does not teach the model to repair obfuscated control
  flow: three attempts on four stress cases changed nothing. T2 should therefore test repair
  *training* (verified repair trajectories on train apps), not only repair at inference.

### 12.5 Next steps taken from these results

1. Seed 2 reproduces the T1 outcome on both pools (above).
2. Dataset v7 adds the six fresh wave-v2 train families (15 families, 1,639 examples, loss mass
   local 53% / linked 47%, render check 0 failures, canary 0.409 -> 0.138, reload difference 0;
   prompt audit 15 of 1,639 prompts share a 48-character authored shingle, no authored path in
   any prompt or target). T1b trains on it with T1's hyperparameters; because it also runs more
   updates (103 vs 60), it is labelled a **combined data change**, not a clean ablation.
3. Open before any release statement: held-out is still sealed; the repair share (T2); the
   behavior-verified teacher subset; enclosing-scope units (R16); blinded readability review;
   whole-app recovery; v0-benchmark corpus rebuild after the runner-hash change; the H5b
   calibrated-confidence CSP (needs logprob capture).

### 12.6 T1b (dataset v7, combined data change): does not advance

T1b trained on the 15-family v7 data (1,639 examples, 103 updates, T1 hyperparameters). It is
reported against the same frozen rules, one final checkpoint, no selection.

| Pool | Restored T-only / B-only (p) | Passed T-only / B-only | Failures | Tokens | Rules |
|---|---|---|---|---|---|
| primary | +14 / -4 (0.031) | +12 / -3 | behavior 6 | 0.084 | 1-3 hold |
| confirm | +4 / -2 (0.69) | +3 / -3 | behavior 4 | 0.088 | rule 1 fails (net +2 < +3) |

All four confirmation losses are behavior mismatches on `gramps-web` closed units that T1 and
T1 seed 2 passed. Primary-pool results equal T1's within one case. With 35 confirmation cases
and four apps, T1 vs T1b is a handful of discordant units and is not a reliable ranking; what
the pre-registered rule says is that doubling the family count and nearly doubling the updates
did not demonstrate a gain, and one dev app regressed. Decision per §11: classify failures and
change data, not the learning rate. T1 (60 updates, 9 families, two seeds) remains the
development candidate; v7 is kept as a data revision for T2, where the added families should be
paired with behavior-verified targets and a repair share rather than more unverified rows.
No release, production or held-out evidence exists for any arm.

## 13. Next round on top of T1: weak points, harness fixes and pre-registration (written 2026-12-05/06, before any T2 output)

### 13.1 What T1 still gets wrong, and the measured cause

| Weak point (evidence) | Cause found | Response in this round |
|---|---|---|
| Subtle semantic regressions on closed units (2 of 37 closed cases: a falsy-value test replaced by `=== null \|\| === undefined`; an input array returned instead of copied) | One-shot SFT on authored text has no behavior signal; 0% of teachers were behavior-verified | Behavior-verify every teacher (§13.2) and exclude rejected ones; train **verified repair** (counterexample feedback, §13.3) |
| Obfuscated control-flow units (4 of 11 stress cases wrong; 3 repair attempts did not help) | Only 22 of 1,639 training rows were obfuscated and none had the linked contract | Compiler-stress rows (terser-dense, obfuscated-CFF) for every train app, local and linked contracts |
| Repair at inference does not help (T1 repaired 1 of 6 failures) | The model was never trained on repair prompts | Verified repair trajectories built from the checkpoint's own failures on training rows |
| T1b (more families, more updates) did not generalize better | Unverified rows; no new failure signal | Fresh families from wave v3 are added only through the verified/mined pipeline |
| Verifier covers few units | The reference could not run when the unit used imports or enclosing names, or when probes missed its branches | Stubbed outside bindings, literal-guided probes (§13.2) |
| No calibrated confidence; readability never reviewed | no logprob capture; no blinded packets | H5b instrumentation (§13.4), blinded packets (§13.5) |

### 13.2 Harness changes (all additive; frozen cases, graders and historical scores unchanged)

* `benchmarks/source_project/row_cases.mjs`, `probes.mjs`, `verify_server.mjs`, `verify_client.py`: a behavior oracle built from a
  training row alone. Reference and candidate run in the same sandboxed program; outside names the program leaves free (imports,
  names the context could not define) are bound to deterministic **recording stubs**, and every call into a stub (name and
  arguments) is an observable effect the candidate must reproduce. Probe pack v2 adds literal-guided probes (constants the unit
  branches on, as arguments and as property values) and JSON boundary values. A row qualifies only when the reference is exercised
  (returned values, argument mutation or stub calls), deterministic, and **sensitive to a mutation of the primary**; the verdict
  uses selection pools 11 and 97 and never the sealed pool 4099 (tested). Limits recorded, not hidden: the sandbox carries probe
  arguments as JSON (undefined, NaN, -0 and Dates degrade), JSX units cannot be verified because the grader's JSX runtime differs from
  the project's factory (`jsx_runtime_unmodeled`), async/generator units, and obfuscator string-array decoders are not stubbed
  (a stub would make the reference meaningless).
* A bug found and fixed on the way (recorded because it inflated early numbers): an argument-mutation signal compared serialized
  forms of different formats and counted every probe as a mutation, which made constant functions look exercised. The first full
  verification (43% eligible) and 30 minutes of mining were discarded and rerun (34% eligible).
* `report_pilot.py` now also reports the comparison restricted to cases where the base arm answered (format collapse excluded).
* Teacher verification result (1,739 adapted rows of 15 families): 588 behavior-qualifiable, **578 accepted, 10 rejected (1.7%)**.
  Rejections are real teacher/compiled differences (e.g. a namespace-import member access the bundler inlined, so the authored
  spelling cannot be expressed with the supplied bindings). Not qualifiable: reference not exercised 535, probes not
  mutation-sensitive 199, outside names with no executable definition and no import 157, async/generator 138, JSX runtime 44,
  obfuscator decoder 20, execution excluded 55. So behavior-verified teachers are 33% of rows, not 100%; unverified rows stay
  syntax/linkage/typecheck-verified and are labelled as such.
* `benchmarks/source_project/sampling.py`: temperature sampling with per-token log-probabilities (the production sampler is untouched).
* `mine_failures.py` (training-row failure mining), `build_t2_extras.py` (repair / verified-self / hard-row examples),
  `assemble_t2_dataset.py` (matched-budget mixes), `train_oss_continue.py` (continue from a development training state),
  `confidence_dev.py` and `calibrate_confidence.py` (H5b), `review_packets.py` (blinded review), `feedback_linked.mjs`
  and `run_repair_linked.py` (bounded repair, §12.4). Tests: `test_row_cases.mjs` (8), `test_t2_pipeline.py` (7).

### 13.3 R16: enclosing-scope units, measured

Of 16,210 native function pairs in the 17 train apps of waves 1-2 that have pair files, 4,927 are nested inside another function
pair of the same chunk (analysis script: pair spans per chunk; counts include nested units whose own row exists). Only 218 of those have an ancestor that is itself a usable training row, and the ancestor is already trained
on, so promoting a nested unit to its outermost function adds no new rows: most ancestors are unusable for the same reasons (budget,
imports, async, components). Promotion therefore does not fix coverage. The tractable extension is an **enclosing-scope contract**
(supply the enclosing function's emitted code, list its locals as external bindings, ask for the nested unit only); with stubbed
verification such rows are now behavior-checkable. It changes the learner input schema, so it is deferred to a separately versioned
round instead of being mixed into this one.

### 13.4 H5b in source-project form

Fit a calibrated probability that a greedy answer passes verification from its token log-probabilities (mean/min over the source,
name-token statistics, fraction of low-probability tokens, length): ridge logistic regression, isotonic recalibration, cross-fitted by
application family on **training rows** (labels: accepted on both selection pools). Evaluate on development answers (sealed grade).
Policy: answer only above the threshold that meets a 95% precision target on training data; otherwise keep the compiled code.
The naming-API form of H5b (name confidence thresholds in the v0 pipeline) still needs a naming checkpoint run on the v0 corpus.

### 13.5 Blinded review

Packets show the compiled input and shuffled anonymous candidates (arms under test, authored source as gold control, compiled code as
floor control, and visible "no usable output" slots for failures). Ratings by two independent raters on semantic fit, consistency,
control flow, interface and editability, plus a misleading-name flag. Rater kind is recorded; model-assisted raters are diagnostic only.

### 13.6 Training arms (matched budget: every mix has the same number of examples, one epoch, batch 16, same updates)

All continue from the T1 training state (`athelas-oss-source-v3-t1-state`), lr 5e-5, warmup 4, seed 20261206, final checkpoint only.

| Arm | Mix of the fixed budget | Isolates |
|---|---|---|
| T2-ctl | 100% native source rows (new families first, behavior-verified preferred, rejected teachers excluded) | extra training on the same data kind |
| T2-rep | 70% native + 30% verified repair trajectories | repair supervision |
| T2-hard | 70% native + 30% compiler-stress rows (local and linked) | hard-profile coverage |
| T2-comb | 40% native, 20% stress, 25% repair, 15% verified-self / hard-row replay | combined; reported as a combined change |

### 13.7 Pre-registered decision rules (written before any T2 sampling)

Comparators: T1 (primary) and the fresh base. One attempt, temperature 0, 8,192 tokens, no repair, selection pools never used for grading;
sealed pool 4099. Pools: the existing five sets (primary 57, confirmation 35) plus every fresh set produced this round that no earlier
decision used (compiler-stress dev cases for the wave-2 dev apps, wave-3 dev apps), reported separately as the **fresh pool**.
A T2 arm advances only if, against T1:

1. *Source usefulness.* On the pooled sets, restored T2-only minus T1-only is at least +3 and passes T2-only minus T1-only is at least 0.
2. *Weak-point target.* On compiler-stress cases (all stress sets) T2 passes at least T1's passes plus 2.
3. *Safety.* No application loses more than 2 net restored units against T1; T2 linkage failures and framing failures are at most T1's;
   on the fresh pool T2 passes are at least T1's minus 1; every T2-only loss is inspected.
4. *Cost.* T2 output tokens at most 1.5x T1's.
5. *Repair.* Under the bounded verified-repair protocol (three attempts, §12.4), T2 passes at least T1's passes plus 1, with zero false
   accepts on the sealed grade.
A run that fails rule 1 or 2 is classified (§6.5) and changes data, not the learning rate. A second seed is required before any arm is called
better than T1 in a report; the single-factor arms are compared to T2-ctl, not only to T1, so extra training is not credited to the data.

## 14. T2 results (run 2026-12-05/06; rules of §13.7 applied as written; public aggregate `benchmarks/results/source-project-t2-v1.json`)

Nothing was committed or published beyond aggregates; no production weights changed; the held-out split was not opened; every checkpoint
is a development candidate (parent: `athelas-oss-source-v3-t1`). Decision script: `research/benchmarks/source_project/report_t2.py`
(hash in the aggregate; 5 unit tests in `tests/test_t2_pipeline.py`).

### 14.1 What was built

* **Wave v3** (fresh OSS, audited against `DIVERSITY.md`, waves 1-2 and the project-history sources; 27 projects reserved, 6 failed with
  recorded classes, 21 qualified: 16 train, 5 dev): 2,317 train and 607 dev adapted function rows, 0 shared source bodies with waves 1-2.
* **Teacher verification** (train rows of waves 1-3 and the stress rows, 9,642): 3,105 behavior-qualifiable (32%), **3,050 accepted, 55
  rejected at behavior (1.8%)**. Not qualifiable: reference not exercised 2,855; probes not mutation-sensitive 1,099; outside names without a
  definition 822; async/generator 705; execution excluded 487; JSX runtime 289; obfuscator decoder 268; other 12. Rejected teachers are excluded from every mix.
* **Mining** (T1 on 588 qualifiable training rows, rows T1 had been trained on): greedy 521/584 accepted (89.2%); four samples at
  temperature 0.8 each: 1,790/2,345 (76%). Greedy failures: behavior 40, linkage 7, typecheck 9, framing 4, syntax 3. Examples built: 566
  (repair 471, hard-row replay 89, verified-self 6); 30 with a target shorter than the 100-character completeness gate were dropped.
* **Mixes** (960 examples each, 60 updates, same seed, `t2-dataset-v2-*`; all examples train-split, every record carries origin, upstream,
  revision, split, wave; 31 train projects and 13 dev projects, no project in both): ctl 960 native; rep 672 native + 288 repair; hard 672
  native + 144 terser-dense + 144 obfuscated; comb 384 native + 220 stress + 268 repair + 88 replay (the replay pool had only 88 usable
  examples; the shortfall went to the two factors under test so the budget stays exactly 960). Behavior-verified teacher share 0.73 / 0.87 / 0.78 / 0.89.
* **Evaluation pools**: the existing five sets (92 cases) plus two fresh stub-capable pools frozen from development-app rows before any T2
  sampling (`rows_to_cases.mjs`): wave-1/2 development apps 76 cases (7 apps; 42 native, 21 terser-dense, 13 obfuscated; units not used by
  any earlier set) and wave-3 development apps 70 cases (5 apps, application-fresh). **Gold control**: the authored source of every case
  was run through the real grader; 22 of the 146 fresh cases fail their own authored source (18 JSX `React` runtime, 1 transpile, 3 stub-effect
  behavior mismatches) and are invalid. The control was added after T1's outputs on the fresh pools were seen (T1 appeared to lose to
  base on the invalid cases); it is model-independent and removes the same cases for every arm. Valid pool: **216 cases** (92 + 124), 37 compiler-stress.

Defects found and fixed on the way (each would have changed results): the T2 assembler discarded its own unseen/verified preference in the
final family-balanced pick, mixed development rows from the wave-3 row directories into the training pool unless filtered (now filtered
and asserted, with a regression test), produced a comb mix of 911 instead of 960 examples, and let stress-profile rows into the control
mix; Python `splitlines()` split JSONL records on U+2028 (marimo) so every loader now splits on `\n` only; the repair-time verifier did not count stub calls as exercise
(22 of 39 stub cases were "ineligible", the first repair run was discarded; now 0); two canary reloads failed transiently under load and were rerun in new directories.

### 14.2 T1 against the fresh base on the fresh pool (124 valid cases)

Restored T1-only 17 vs base-only 7 (p 0.064); passes 9 vs 8. The base fails framing on 16 cases (T1 0), so the comparison on cases where the base
answered is the one that isolates source quality: passes **1 vs 8 (p 0.039)**, restored 9 vs 7. T1's failures are 10 behavior, 4 linkage, 3 typecheck; the base's, on
the cases it answered, 1 behavior and 1 linkage. T1's advantage over the base is format and linkage reliability at 7% of the tokens
(22k vs 307k), **not behavioral accuracy**; its subtle-semantic weakness (§13.1) is real and persists.

### 14.3 One-shot results against T1 (216 valid cases; paired counts T2-only / T1-only)

| Arm (seed) | restored | passed | stress passed (37) | fresh passed (124) | failures: framing / linkage / behavior (T1: 0 / 4 / 16) | tokens vs T1 | min app net restored | rules 1-4 |
|---|---|---|---|---|---|---|---|---|
| ctl (1) | 13 / 6 | 11 / 9 | 2 / 1 | 10 / 6 | 1 / 3 / 16 | 1.20 | -2 | rule 2 and 3 fail (framing 1 > 0) |
| ctl (2) | 12 / 8 | 9 / 7 | 2 / 2 | 7 / 4 | 2 / 2 / 17 | 1.20 | -1 | rule 2 and 3 fail (framing 2 > 0) |
| rep (1) | 14 / 8 | 9 / 7 | 3 / 1 | 7 / 5 | 0 / 4 / 17 | 1.00 | -2 | all pass |
| rep (2) | 13 / 10 | 10 / 9 | 4 / 4 | 7 / 5 | 0 / 3 / 17 | 1.01 | -3 | rule 2 and 3 fail |
| hard (1) | 10 / 13 | 8 / 9 | 2 / 4 | 6 / 6 | 1 / 1 / 22 | 1.18 | -3 | rules 1, 2, 3 fail |
| comb (1) | 12 / 10 | 8 / 9 | 3 / 4 | 7 / 5 | 0 / 3 / 21 | 0.98 | -2 | rules 1, 2 fail |

All p-values for restored and passed are above 0.16. Pass counts over the 216 cases: base 179, T1 193, ctl 195 / 195, rep 195 / 194, hard 192, comb 192. Rule 2 was
met by rep only in seed 1 (3 vs 1); in seed 2 it is 4 vs 4. The control, which only adds native data, gains about as much over T1 (restored +7 / +4) as the data-kind arms,
so **no data kind shows a one-shot gain over extra training**, and **rep fails the second-seed requirement** for a one-shot claim. Compiler-stress data did not help: obfuscated cases (23)
pass base 3, T1 14, ctl 14 / 14, rep 16 / 14, hard 12, comb 12; the hard arm has 22 behavior failures against T1's 16 (restored -10 against ctl), so stress rows
with mostly unverified teachers displaced native signal instead of adding to it. On terser-dense cases (14) the base (13) answers better than every tuned arm (11-12): a new weak point.
Contract split: local 136 cases are saturated (base 128, T1 128, all arms 126-128); linked 80 cases: base 51, T1 65, arms 65-68.

Every T2-only loss of rep seed 1 (7) was read against T1's answer: two linkage failures that spell a binding in source form instead of its emitted name (`fitView` for `ce`) or destructure
differently from the supplied form, and five real semantic slips (an arithmetic term copied onto both branches, a nullish check replaced by a truthiness check (the falsy-value class of
§13.1), a renamed parameter that makes a branch read the wrong role, an invented side effect, and a lost copy-before-mutate on an options merge that changes aliasing). They are the same classes
as T1's own errors, set against 14 T2-only wins in restored units; none is a verifier artifact.

### 14.4 Bounded repair (three attempts, selection pools 11 and 97, sealed pool 4099; 216 cases)

| Arm (seed) | system passes | one-shot failures repaired | false accepts | extra requests |
|---|---|---|---|---|
| T1 | 200 | 7 / 23 | 0 | 40 |
| ctl (1 / 2) | 201 / 201 | 6 / 21, 6 / 21 | 0 / 0 | 36 / 36 |
| rep (1 / 2) | **208 / 207** | **13 / 21, 13 / 22** | 0 / 0 | 32 / 32 |
| hard | 197 | 5 / 24 | 0 | 44 |
| comb | 201 | 9 / 24 | 0 | 39 |

The repair-trained arm repairs about twice as many failures as T1 or the control, in both seeds, with no false accept, using fewer extra requests. Paired against T1 (rep-only / T1-only
passes): 11 vs 3 (p 0.057) and 11 vs 4 (p 0.12); against the control of the same seed: 9 vs 2 (p 0.065) and 10 vs 4 (p 0.18). The effect is consistent but rests on about 21 failing cases, so it
is a screening result; rule 5 is met by every arm except hard, and only rep separates from the control. The data kind works where it was aimed (repair prompts), not on one-shot accuracy.

### 14.5 H5b: calibrated confidence from log-probabilities (T1 greedy answers)

Fit on 583 training-row answers cross-fitted by family (base rate 0.892): AUROC 0.70, ECE 0.039. On 230 development answers (never fitted on; pass rate 0.896): AUROC 0.72 (raw mean log-probability 0.64), ECE 0.052,
Brier 0.086 vs 0.093 for the constant. The 95%-precision policy answers 31.7% of cases at 95.9% precision (answer-all 89.6%), abstaining on 157 cases to avoid 21 wrong answers and losing 136 correct ones.
Confidence is a real but weak signal: useful to **route verification and repair effort** (spend the verifier first where the probability is low), **not** as an abstention gate. The verified loop above is far stronger evidence than any
log-probability feature. The naming-API form of H5b remains untested.

### 14.6 Blinded review (diagnostic: one model-assisted rater, 29 packets, no human agreement measured)

Overall rating (1-5): authored source 4.32, base 4.08 (rated only on the 23 packets it answered), rep 3.66, T1 3.54, ctl 3.50, compiled code 1.43. Every tuned arm is about +2.1 to +2.2 above the compiled floor and
about 0.7 below the authored source; the misleading-name flag is raised on 28% (rep), 35% (T1) and 52% (ctl) of answers against 7% for the authored source. Fine-tuning for behavior and linkage has not improved readability and may have
cost some. Human review (two raters, weighted kappa) remains the gate before any readability claim; the packets and the private key are in `.local/review-packets-t2-v1`.

### 14.7 Decision

* **Advance as the development candidate: T2-rep** (parent T1 plus repair supervision), for the *repaired system*, not for one-shot quality; keep T1 as the one-shot reference. Neither is promoted.
* **Do not advance**: hard and comb (they fail rules 1 and 2; the stress rows added no stress skill and raised behavior errors). Classification (§6.5): data, not optimizer: stress targets need behavior-verified teachers and a larger stress evaluation (37 cases cannot see a small effect), and the
  mix needs more native mass per stress row.
* **Not shown**: any one-shot gain over T1 beyond extra native data (ctl +4 to +7 restored, p above 0.16), any stress gain, any readability gain.
* **Open**: (1) a larger fresh development pool, especially obfuscated and terser-dense units with behavior-verifiable references, to test the repair effect with more than 21 failing cases and the stress effect; (2) behavior-verified stress teachers via stubbed
  verification; (3) the JSX runtime gap (JSX cases cannot be verified or graded; 12% of the fresh cases, 3% of train rows); (4) obfuscator string-array decoders cannot be stubbed; (5) the enclosing-scope contract (§13.3); (6) human readability review and the naming-API H5b;
  (7) a third seed for the repair arm before any claim beyond the development apps; (8) whole-application recovery and the sealed held-out evaluation, neither touched.

## 15. Round T3: close the measured gaps (written 2026-12-06 before any T3 sampling on a development set)

Starting point (§14): T2-rep is the development candidate for the repaired system; no arm improves one-shot behavior accuracy (about 16 behavior failures in 216 cases persist across T1, ctl,
rep); repair supervision helps only inside the bounded repair loop; compiler-stress data did not help; the stress evaluation has 37 cases; JSX units cannot be graded; obfuscated inputs carry string
arrays the learner cannot decode; naming quality is unmeasured by humans. Supervised data of the same kind has stopped paying, so this round changes the **training signal** and fixes **inputs and
measurement** before claiming anything.

### 15.1 Workstreams

1. **Verifier-reward reinforcement learning** (`research/scripts/rl_source_project.py`, reward in `benchmarks/source_project/rl_reward.py`, tests `tests/test_rl_reward.py`). From the T2-rep training state
   (`athelas-oss-source-v3-t2-rep-state`), GRPO-style updates (group-centred advantages, importance-sampling policy gradient) on **train** rows whose adapted teacher was behavior-verified
   (2,990 rows of 31 families: 1,169 native, 1,749 terser-dense, 72 obfuscated; 2,655 not seen by T1/T2 supervised training). Per step 24 rows x 8 answers at temperature 1.0 plus up to 8 on-policy
   **repair** groups x 4 answers (a failed answer of the same step with its compiled-evidence feedback, the production repair prompt). Reward from one verifier pass on the selection pools 11 and 97
   (never the sealed pool, never a development case): failed `0.25 x stages passed/6`; accepted but formatting-only `0.30` (the copy-the-input hack earns barely more than a behavior failure);
   accepted with renames `0.30 + 0.70 x min(1, renameCoverage/0.5)`; restored units add up to `0.15` for agreement of unit, parameter and local names with the row's **training** authored
   source. Groups with equal rewards are dropped. lr 2e-5 (3 warm-up steps), 80 steps, snapshots every 20, one seed (20261208) first; no KL term; no supervised mixing. These settings were fixed
   before any T3 dev sampling.
2. **JSX runtime modeling** and capitalized-binding teacher adaptation (agent task; closes the 12% invalid fresh cases and the deferred React component rows).
3. **String-array resolution front-end** for obfuscated inputs: decoder calls are replaced by the literals they evaluate to, helper units dropped, equivalence verified on the selection pools before a row is used.
4. **Wave-3 stress profiles**: terser-dense and obfuscated-control-flow rows for all 21 wave-3 families (application-fresh stress development cases; behavior-verified stress teachers).
5. **Larger fresh development pools**, frozen with the gold control before sampling, so that rule tests have more than 21 failing cases and the stress cases are more than 37.

### 15.2 Pre-registered decision rules for an RL arm (comparator: its parent T2-rep seed 1, one attempt at temperature 0, 8,192 tokens)

Pool: the 216 valid cases of §14 plus every further development pool frozen (gold-controlled) before the first T3 dev sampling; pools frozen later are reported separately. An RL arm advances only if:

1. *One-shot accuracy.* passes RL-only minus parent-only is at least +4 and restored RL-only minus parent-only is at least +3 on the pooled cases.
2. *No readability or copy hack.* Answers that pass without being restored (formatting-only or too few renames) increase by at most 2; mean rename coverage on passing answers does not fall by more than 0.02; the blinded model-assisted
   review (same packet design as §14.6, rater blinded) shows an overall mean no more than 0.1 below the parent and a misleading-name rate no higher.
3. *Safety.* Framing failures at most the parent's; linkage failures at most the parent's plus 1; no application loses more than 2 net restored units; pass count on the fresh pool at least the parent's minus 1; every RL-only loss is inspected.
4. *Cost.* Output tokens at most 1.3x the parent's.
5. *Repair system.* Under the bounded protocol (three attempts), system passes at least the parent's plus 2 with zero false accepts, and the fraction of one-shot failures repaired is at least the parent's.
6. *Replication.* A second RL run with a different row order and the same settings must also meet rules 1 and 3 before the arm is called better than T2-rep in a report; snapshots at steps 20, 40, 60 are examined for trend and are not used to pick a winner.
Stress-profile cases are reported separately and must not fall below the parent's passes. A failure of rule 1 is classified (§6.5) before any change; the learning rate is not retuned on development results.

### 15.3 Incidents and tooling added during the round (2026-12-06)

- **Checkpoint storage limit.** RL run 1 died at step 40 with "Free checkpoint storage limit reached" (the account held 36 checkpoints / 100.5 GB; the limit is most likely 100 GB). The step-40 state had been saved, so the run was
  resumed from it (`--start-step 40`, the rest of the run is under the sampler prefix `t3-rl1b`; Adam moments are not restored by `create_training_client_from_state`). At the user's request seven superseded athelas training
  states of finished runs were deleted (31 GB; samplers, the T1 and T2-rep states and all older baselines were kept), later also two superseded RL states. The driver now saves a sampler every 20 steps and a full state only every
  40 (`--state-every`), and `scripts/prune_rl_states.py` deletes superseded states of one run by exact name.
- **Narrowed decoder gate** (`rowToOracle(row, {decoderGate: 'call'})`, `--decoder-gate call` on `verify_teachers.py`, `rows_to_cases.mjs`, `rl_source_project.py`): the historical gate blocked every row with a stubbed `_0x…` name, but
  all 248 blocked obfuscated rows were blocked by import aliases the obfuscator renamed, not by decoders. The new gate blocks only a stubbed name called with a numeric literal first argument. Opt-in; historical qualifications are unchanged.
  Under it 1,870 of the 5,586 stress-v1 train rows are accepted (83 not accepted before).
- **String-array front-end** (`deobfuscate_units.mjs`, agent G): all 15,815 decoder calls in 519 obfuscated stress rows resolved, behavior-equivalence held on 519/519 (58 fully qualified, 250 exercised, 176 weak, 35 unverifiable),
  compiled input 8.55 M -> 1.13 M characters, share of target string literals present in the input 15.3% -> 99.4%. Derived rows (`-sr1`): 110 accepted under the narrowed gate. `sr_cases.mjs` derives the same twin condition for
  frozen case pools (parent untouched, `pairs.json` maps twin to parent).
- **JSX runtime model** (`jsx_runtime.mjs`, agent D; opt-in via `oracle.jsxRuntime`): 114 of 289 formerly JSX-ineligible train rows are modeled (98 accepted), 26 of 303 rebuilt capitalized-binding rows accepted, 11 of 19 JSX cases that failed
  their own authored source regained validity (v1/v3), 33 of 58 in pool 2; new frozen JSX development set of 51 cases. Not modeled (named reasons): React Compiler cache, Solid DOM templates, children arrays, mixed runtimes.
- **Pool freezes.** Pool 2 (331 cases; 268 valid after the gold control, 56 of the 63 failures are JSX `React`) was frozen before any T3 model sampled any development set. Pool 3 (41 stress-profile cases) turned out
  to be nearly all JSX with 30 gold-control failures, was never sampled and is superseded; JSX pools (jsx, jsxr1, jsxr4) were frozen after the first T3 snapshot had been sampled on other sets but before any model sampled them,
  and are reported separately from the pooled rules.

### 15.4 Pre-registration of T3b (written 2026-12-06 before any T3b sampling; RL1 results on the fresh pools were already known)

T3b continues from the final RL1 training state (`t3-rl1b-state`) with the same hyperparameters (lr 2e-5, 24 x 8 + repair groups, 80 steps, seed 20261210), a larger verified pool and weak-point boosting: the 273 rows verified
this round that were not accepted in v5 (JSX rows, rows unlocked by the narrowed decoder gate, string-array-resolved twins) are sampled with weight x3, and resolved twins replace their originals (`--decoder-gate call`, `--boost-ids`).
Comparator: T3a (RL1 final). T3b is not compared with T2-rep for advancement because that comparison is rule set 15.2's job for T3a.

1. *Weak points.* On the JSX pools plus every stress-profile case (stress set, obfuscated and terser stress cases of the fresh pools), T3b passes - T3a passes >= +3 (pooled, paired).
2. *No regression.* On the pooled fresh sets (stub, v3, p2): passes >= T3a - 3 and restored >= T3a - 3; framing failures <= T3a; linkage failures <= T3a + 1; no application loses more than 2 net restored units.
3. *No copy hack.* Passing-but-not-restored answers increase by at most 2; mean rename coverage on passing answers not more than 0.02 lower; blinded model-assisted review (same packet design as 15.2): overall mean no more than 0.1 below T3a and
   misleading-name rate no more than 3 points above it (the model-assisted ratings stay diagnostic; human review remains the gate for any readability claim).
4. *Cost.* Output tokens <= 1.3 x T3a.
5. *Repair.* Bounded protocol: system passes >= T3a's with zero false accepts.
6. *Replication.* A second seed must also meet rules 1 and 2 before T3b is called better than T3a in a report.
Evaluation uses the same runner and the front-end applies to obfuscated inputs only where a paired `-sr1` condition is run: the `-sr1` pairing (raw vs resolved input on identical cases) is reported as a separate experiment for T2-rep, T3a and T3b,
never pooled into rules 1-6.

### 15.5 Results of the RL arms against T2-rep (T3a = RL1, RL2 = replication)

Pooled gold-valid cases: 484 (the 216 valid cases of section 14 plus the 268 valid cases of pool 2; 85 cases excluded by the gold control). One attempt at temperature 0, 8,192 tokens, comparator T2-rep (seed 1).
No development case, selection-pool answer or sealed-pool answer entered the optimisation; the application families of the RL pool (31) and of the development cases (12) do not overlap.

| arm | passes: arm-only / T2-rep-only | restored: arm-only / T2-rep-only | behavior / linkage / framing failures | passing, not restored | mean rename coverage (passing) | tokens vs T2-rep | system passes after bounded repair |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T2-rep (parent) | - | - | 35 / 9 / 1 | 38 | 0.8813 | 1.0 | 468 (65 extra requests, 29/45 repaired) |
| RL1 (T3a) | 37 / 6 | 58 / 6 | 12 / 1 / 0 | 17 | 0.9532 | 1.017 | 478 (22 extra requests, 8/14 repaired) |
| RL2 (seed 2) | 35 / 5 | 58 / 5 | 13 / 2 / 0 | 15 | 0.9515 | 0.988 | 477 (23 extra requests, 8/15 repaired) |

JSX pools (95 gold-valid cases: 51 development cases frozen from rebuilt rows, 11 + 33 cases of earlier pools that regained validity under the JSX runtime model; reported separately, frozen after the first T3 snapshot was sampled): T2-rep passes 52, RL1 83, RL2 77
(typecheck failures 9 -> 1 / 1; T2-ctl 57, T1 38). Bounded repair on JSX pools: 87 (RL1) and 83 (RL2) against 64 for T2-rep, no false accepts.

Rules of 15.2 by the numbers: rule 1 (accuracy) met by both runs; rule 2 numeric part (copy hack: passing-but-not-restored fell from 38 to 17 / 15, rename coverage rose) met; rule 3 (safety: framing 0, linkage 1 / 2 against 9, every application net positive for restored units except one tie) met;
rule 4 (cost: 1.02 / 0.99 x) met; rule 6 (replication) met for rules 1 and 3 by RL2. **Rule 5 is not met by the letter**: system passes are higher (+10, +9; zero false accepts; 22 and 23 extra requests against 65) but the repaired fraction of one-shot failures is 8/14 and 8/15 against 29/45, because
RL leaves a much smaller and harder residue. The rule is not rewritten after the fact; the clause is reported as failed and the system-level numbers as measured. The blinded model-assisted readability review (60 packets, T2-rep against RL1, authored and compiled controls, two raters on separate halves, diagnostic only) found no difference in
overall readability (3.78 vs 3.72, paired delta -0.07, 95% bootstrap interval -0.21 to +0.07) and a misleading-name rate of 0.20 against 0.17 (12 against 10 of 60): the strict wording of 15.2 rule 2 ("no higher") is met numerically only for the mean. The mechanical rename coverage is
almost uncorrelated with the blinded semantic-fit rating (Spearman 0.09), so the rise in "restored" units (52 more) is evidence of more renamed bindings, not shown to be evidence of more readable code. **Human review of the packets (`review-packets-t3-v1`) is the gate for any readability claim and has not been done.**

Loss inspection (every RL1-only loss, 6 of 484): dropped fallback return, a restructured conditional that changes the control flow, a self-referencing alias introduced in obfuscated code (`const _0x55f8 = _0x55f8`), a duplicate declaration (syntax), a message-table slip, an alias misuse in obfuscated code. All six are real model errors,
none a grader artifact; two come from obfuscator alias patterns that the string-array front-end removes. Only 5 of the 484 cases fail in both RL runs (3 obfuscated cases of one application, 2 native).


### 15.6 T3b one-shot result against T3a, and pre-registration of T3c (written 2026-12-06 before any T3c sampling)

**T3b, one-shot rules of 15.4 (comparator T3a; repair, replication and the blinded review not yet run).** Rule 1 (weak points) is met: on the 185 JSX plus stress-profile cases T3b passes 21 that T3a fails and fails 2 that T3a passes (net +19; JSX pools alone +11, stress profiles +8).
Rule 3 numerics (passing-but-not-restored 14 against 17, mean rename coverage 0.973 against 0.953) and rule 4 (tokens 0.96 x) are met. Pooled passes are +6 net (12 against 6) and restored +9 net (14 against 5); behavior failures fell from 12 to 4.
**Rule 2 (no regression) is not met by the letter**: linkage failures rose from 1 to 4 (the limit is T3a + 1 = 2). Inspection of the four T3b-only linkage losses (all native-production): three answers copy the compiled declarator form (`name = (...) => ...` without a declaration, grader reason `no_function_declared`)
and one keeps the minified free name `K` in the body after dropping the declared parameter (`unresolved_dependency`). They are real model errors, not grader artifacts. Framing failures are 0, every application is within -2 net restored units, and all four are cases the bounded repair protocol can see (the verifier names the reason), which the repair run will measure.
T3b therefore does not advance by the pre-registered numbers; T3a stays the development candidate. The rule is not rewritten.

**T3c hypothesis.** The linkage regression is a data-coverage effect: T3b was trained on 3,177 verified rows, 1,800 of them terser-dense and 136 obfuscated, from 31 applications. The wave-3 stress profiles (compiler-stress rows for the 16 wave-3 training applications, built and teacher-verified this round, plus string-array-resolved twins of the obfuscated rows)
add 2,305 net verified rows after twin replacement and content deduplication (terser-dense +1,775, obfuscated +530, native +0) to a pool of 5,482 rows (native 1,241, terser-dense 3,575, obfuscated 666; 31 applications, no overlap with any application of any evaluation case set, 14 families checked).
Training on a wider spread of minified declarator forms and free names should lower the rate of declarator-echo and leaked-free-name answers without giving up the T3b gains.

**T3c design (fixed before sampling).** Start from the final RL1 (T3a) training state, not from T3b, so that T3a stays the comparator and the rule set is unchanged; same hyperparameters as T3b (lr 2e-5, 24 x 8 + repair groups, 80 steps, temperature 1.0, seed 20261211, `--decoder-gate call`);
the same 273-id boost list at weight x3; native-production rows weighted x2 so that the planned native share (39%) matches T3b's pool share while the obfuscated share rises from 4% to 11% (planned mix over 1,920 rows: native 0.39, terser-dense 0.50, obfuscated 0.11); content duplicates (same prompt and target) collapse
to one row at load (`rl_source_project.py`, 124 terser-dense rows of the stress set duplicate a native row). Checkpoints: sampler and state at step 40, final state and sampler at step 80. One seed first.

**T3c rules (comparator T3a; the same six rules as 15.4, restated).** 1 weak points (JSX plus stress-profile cases) passes net >= +3. 2 no regression (pooled fresh sets passes and restored >= T3a - 3, framing <= T3a, linkage <= T3a + 1, no application loses more than 2 net restored).
3 no copy hack (as 15.4). 4 cost <= 1.3 x T3a. 5 repair system passes >= T3a with zero false accepts. 6 replication: a second seed must also meet rules 1 and 2. **New, report-only rule 7:** on the application-fresh wave-3 stress development pool v6 (161 cases frozen after T3b training started and before any model was
sampled on it; 35 resolved twins reported separately) T3c passes are not below T3a's by more than 2, with the paired raw-versus-resolved experiment reported separately. At the time of writing, T3a, T3b and T2-rep had been sampled on v6 only in part and none of the v6 results had been read.
T3b is also reported against T3c as a secondary, non-deciding comparison.


### 15.7 T3b final result, the application-fresh stress pool v6, and the raw-versus-resolved experiment

**T3b against T3a, all rules of 15.4 that could be measured.** Rule 1 met (weak points +19, JSX +11, stress profiles +8); **rule 2 not met** (linkage failures 4 against T3a's 1; limit 2; every other clause met: pooled fresh passes -2 and restored -1, framing 0, worst application -2);
rule 3 numeric met (14 against 17 passing-but-not-restored; rename coverage 0.973 against 0.953), rule 3 blinded review not run (T3b did not advance); rule 4 met (0.96 x tokens); **rule 5 met** (bounded repair: 481 system passes against 478, zero false accepts, 12 extra requests against 22, 5 of 8 failures repaired); rule 6 not applicable.
T3b does not advance by the pre-registered numbers; T3a remains the candidate. Every T3b-only loss (6 of 484) is a real model error: three declarator echoes (`name = arrow` without a declaration), one leaked minified free name, one undecoded obfuscator call kept in the body, and one invented return structure in a native unit.

**v6, wave-3 stress development pool (rule 7 of 15.6; 161 gold-valid cases from 3 wave-3 development applications: 120 terser-dense and 41 obfuscated; frozen after T3b training started and before any model sampled it; T3c training was started before these results were read).**
One attempt at temperature 0. One T3a sampling timeout (240 s under load) was re-sampled once with the same checkpoint (it fails at linkage, so the count did not change); originals are kept next to the spliced files.

| arm | passes of 161 | restored | terser-dense | obfuscated | behavior / linkage failures | system passes after bounded repair |
| --- | --- | --- | --- | --- | --- | --- |
| T2-rep | 128 | 123 | 107/120 | 21/41 | 25 / 4 | 135 (+61 requests) |
| RL1 (T3a) | 141 | 139 | 114/120 | 27/41 | 16 / 2 | 145 (+37 requests) |
| RL2 | 144 | 140 | 116/120 | 28/41 | 11 / 3 | n/a |
| T3b | 149 | 146 | 117/120 | 32/41 | 7 / 5 | 157 (+17 requests) |

Against T3a, T2-rep passes 3 and loses 16 (net -13, exact two-sided sign test p = 0.004), RL2 net +3 (8 against 5, p = 0.58), T3b net +8 (10 against 2, p = 0.039). The RL gains therefore carry over to applications that were never in a training pool, and the obfuscated profile gains most (21 -> 27 -> 32 of 41).
T3b's five linkage failures on v6 are all unresolved obfuscator aliases (`_0x...` names left in the source), against two for T3a; this is the same failure class that the string-array front-end removes.
Three applications make this a thin pool: one application supplies 49 of the 94 linked cases, so only large effects are visible.

**Raw versus string-array-resolved input on identical obfuscated cases (separate experiment, not pooled into any rule).** 52 pairs: 10 and 7 cases of two older pools and 35 of v6 (all linked; a case and its `-sr1` twin share oracle, probes and authored source and differ only in the compiled input; the twin passed the gold control and the resolver's equivalence check on the selection pools).

| arm | pairs | raw passes | resolved passes | raw-only / resolved-only passes | restored raw / resolved | output tokens resolved / raw |
| --- | --- | --- | --- | --- | --- | --- |
| T2-rep | 52 | 28 | 39 | 3 / 14 | 26 / 29 | 0.81 |
| RL1 (T3a) | 52 | 37 | 47 | 1 / 11 | 35 / 40 | 0.73 |
| RL2 | 52 | 35 | 44 | 3 / 12 | 33 / 36 | 0.61 |
| T3b | 52 | 42 | 46 | 2 / 6 | 40 / 46 | 0.77 |
| T3c | 52 | 47 | 43 | 5 / 1 | 45 / 42 | 0.96 |

Resolving the string arrays before the model sees the unit adds passes for the first four arms (net +11, +10, +9, +4) and cuts their output tokens by 19 to 39 percent; the gain shrinks as the arms get better at raw obfuscated input (T3b 42 of 52 raw). **T3c is the exception**: it is the best arm on raw input (47 of 52) and does not benefit from the front-end (43 of 52 resolved; raw-only 5 against resolved-only 1, exact sign test p = 0.22, not distinguishable from no effect) and its token count is unchanged. A T3c trained on both raw and resolved obfuscated rows, with the structure-preserving behavior documented in 15.9, answers raw flattened code as well as resolved code, so the front-end is a help for T2-rep and the early RL arms and neutral-to-slightly-negative for the latest one. Caveats: 52 pairs from three applications; twins exist only where the resolver found a resolvable decoder call and the equivalence check held; the front-end is deterministic preprocessing, so its use is a system choice (it is not a weight effect) and needs no model call.

**Front-end as a system component.** `research/benchmarks/source_project/resolve_prompt.mjs` (CLI and `resolvePrompt`) and `frontend.py` (`resolve_prompt(user)`) apply the same resolver and equivalence check to one prompt at inference time, with no model call; any failure returns the original prompt (`applied: false`), so using it cannot raise or worsen a prompt.
On the 41 obfuscated v6 prompts it applies to 35 (the other 6 contain no string-array machinery) and reproduces the evaluated twin prompts exactly (35 of 35 byte-identical as JSON). The evaluated condition above is therefore the condition a deployed system would see.


### 15.8 T3c one-shot result and the replication run (written 2026-12-06 before any T3c-s2 sampling)

**T3c one-shot rules (comparator T3a).** Rule 1 met: on the 185 JSX plus stress-profile cases T3c passes 21 that T3a fails and fails 1 that T3a passes (net +20; JSX pools 95 of 95, +12 over T3a; stress profiles +8). Pooled passes are +8 net (11 against 3), restored +11 net (13 against 2), behavior failures fell from 12 to 3.
Rule 3 numerics met (passing-but-not-restored 14 against 17; rename coverage 0.967 against 0.953); rule 4 met (0.96 x tokens). **Rule 2 is not met by the letter** for the same clause as T3b, and by one failure: linkage failures 3 against T3a's 1 (limit 2). All other clauses of rule 2 are met (fresh pooled passes +1, restored +2, framing 0, worst application -2).
The linkage losses are of the same kinds as T3b's: a partially renamed signature that leaves the minified name in the body (a free `K`, on a case that T3b also fails), minified free names left in obfuscated code, and one `React` that is not imported. T3a remains the pre-registered candidate; the rule is not changed after the fact.
On v6 (rule 7, report only) T3c passes 154 of 161 (T3a 141, T3b 149, T2-rep 128; obfuscated 37 of 41; linkage failures 1), net +13 over T3a (15 against 2, exact sign test p = 0.002), so rule 7 is met.

**T3c bounded repair and v6 (final numbers).** Rule 5 is met: 482 system passes against T3a's 478 (zero false accepts; 8 extra requests against 22; 4 of 6 failures repaired). On v6 the bounded system reaches 157 of 161 (T3a 145, T3b 157, T2-rep 135; 12 extra requests, no false accepts).
Rules 1, 3 (numeric), 4, 5 and 7 are met and rule 2 is missed by one linkage failure (3 against a limit of 2); the blinded readability clause (15.9) is also missed. T3c does not advance.

**Replication.** Rule 6 of 15.6 asks for a second seed that also meets rules 1 and 2; seed 1 already misses rule 2 by one linkage failure, so a replication cannot make T3c pass by the letter. It is run anyway, because the evidence that matters for a decision is whether the T3c gains
(weak points, v6, behavior failures) and the linkage count replicate: T3c-s2 repeats the T3c design exactly (same pool, boost list, hyperparameters, start state) with seed 20261212 and is evaluated on the same sets; it is reported next to seed 1 and is not a new candidate.


### 15.9 A readability finding about T3c, the structure-agreement metric, and the pre-registration of T3d (written 2026-12-06 before any T3d sampling)

**Blinded review of T3c against T3a (model-assisted, diagnostic).** 40 packets (8 sets, 5 per set; authored source and compiled code as controls; the two raters each saw a separate half and never saw arm names, outcomes or metrics): T3c is rated lower than T3a overall (paired mean difference -0.37, 95% bootstrap interval -0.52 to -0.22; both raters, -0.34 and -0.39), mostly on control flow (-0.65) and editability (-0.50), less on semantic fit (-0.15); misleading-name flags 8 against 10 of 40.
Rename coverage is higher for T3c (0.957 against 0.929): the two models differ in structure, not in names. Reading the packets shows why: T3c renames bindings but keeps the minified control flow (a nested conditional expression where T3a writes an if chain, `!0x0`, comma sequences, flattened dispatch), which passes the behavior check and counts as "restored".
The pre-registered readability clause (overall mean no more than 0.1 below T3a, 15.4 rule 3) is therefore also not met by T3c. The replication seed of T3c announced in 15.8 was stopped after 2 steps and never sampled, because it would have repeated a design with this flaw; nothing was evaluated from it and its (empty) output directory is kept.

**A mechanical metric for it.** `benchmarks/source_project/structure.mjs` measures control-flow/expression structure agreement as the F1 of the multisets of Babel parent>child node-type pairs, with identifier names, literal values, formatting, comments and every TypeScript type position erased.
Before it was used for anything it was checked against the blinded ratings: over the 40 packets the difference in agreement with the authored source between T3c and T3a has a Spearman correlation of 0.80 with the difference in the blinded control-flow rating (0.52 with the overall rating). Post hoc over the 552 gold-valid cases that T2-rep, T3a, T3b and T3c all pass (the pooled sets plus v6; `report_structure.py`, additive, no grader change):

| arm | mean agreement with authored structure | mean agreement with compiled structure | answers closer to the compiled than to the authored structure by more than 0.10 | native | terser-dense | obfuscated |
| --- | --- | --- | --- | --- | --- | --- |
| T2-rep | 0.930 | 0.859 | 6.0% | 5.0% | 3.7% | 21.4% |
| RL1 (T3a) | 0.936 | 0.877 | 8.5% | 6.7% | 4.7% | 39.2% |
| T3b | 0.917 | 0.913 | 18.5% | 16.5% | 13.0% | 70.0% |
| T3c | 0.912 | 0.920 | 21.6% | 18.2% | 15.2% | 86.2% |

(The profile columns are per-profile shares of all passing answers of that arm, not of the paired set.) The verifier-reward RL objective rewards behavior and rename coverage, both of which a structure-preserving answer earns; the share of such answers rises with every round of RL and is largest on obfuscated inputs (T2-rep 21%, T3a 39%, T3c 86%).
This is the same shortcut family as the formatting-only copy that the original reward already penalizes, one level up: rename the compiled code, keep its structure. The mechanical "restored" label cannot see it. It is a limitation of every RL arm of this round (T3a included, less than T3b and T3c), and the headline accuracy gains of T3b and T3c must be read with it.

**T3d (fixed before sampling).** Identical to T3c in every respect (start state: the RL1 state; pool of 5,482 rows; boost list; native weight x2; hyperparameters; seed 20261211, so the row order is the same) except the reward: restored answers add `0.5 x` the structure agreement with the row's authored source (`rl_reward.reward(..., structure_weight=0.5)`, `--structure-weight 0.5`;
authored sources are training-row targets only). Maximum reward 1.65; default weight 0 reproduces the earlier reward exactly (tested). Rationale for the weight: a restructure-versus-copy gap of 0.3 to 0.5 in agreement is 0.15 to 0.25 reward, about the price of a 20% behavior-failure risk, so the model has a reason to restructure where it can do so reliably and not where it cannot. Final checkpoints only (storage).
Because T3c differs only by this term, T3c against T3d is a controlled comparison of the structure reward; the comparator for the rules remains T3a.

**T3d rules (comparator T3a).** The six rules of 15.4 (restated in 15.6) unchanged, including the linkage clause of rule 2, plus **rule 8 (mechanical structure, pre-registered numbers):** over the cases that T3a and T3d both pass in the pooled sets plus v6, (8a) mean agreement with the authored structure is at least T3a's minus 0.01, and (8b) the share of answers closer to the compiled than to the authored structure
(margin 0.10) is at most T3a's plus 5 percentage points. The blinded review (same design, 40 packets) is run for T3d against T3a: overall mean no more than 0.1 below T3a. Rule 7 (v6, report only) as in 15.6. T3b and T3c are reported against T3d as secondary comparisons.


### 15.10 T3d result, the rule verdicts of the whole T3 round, and the gaps that remain (2026-12-06)

**T3d against T3a (rules of 15.4 and 15.9; one attempt at temperature 0; 484 pooled, 185 weak-point, 95 JSX, 161 v6 cases).**
Rule 1 met (weak points +9: 12 against 3; JSX +5, stress profiles +4). **Rule 2 not met**: pooled fresh sets lose 5 passes and 4 restored units against a tolerance of 3 (T3a passes 5 cases that T3d fails and T3d passes none that T3a fails on those sets); linkage 1 (limit 2) and framing 0 are fine; worst application -2. Rule 3 numerics met (passing-but-not-restored 14 against 17, coverage 0.966 against 0.953),
**rule 3 blinded review not met** (below). Rule 4 met (0.98 x tokens). Rule 5 met (bounded repair 479 system passes against 478, zero false accepts, 15 extra requests against 22). **Rule 8 not met, by a hair on both clauses**: mean agreement with the authored structure over the 549 paired cases is 0.925 against T3a's 0.936 (limit 0.926), and the share of structure-preserving answers is 13.7% against T3a's 8.4% (limit 13.4%).
Rule 7 (v6, report only): 149 of 161 (T3a 141, T3b 149, T3c 154); bounded system 152 of 161 (T3c 157, T3b 157, T3a 145, T2-rep 135). T3d does not advance; T3a remains the pre-registered candidate.
**Blinded review, T3d against T3a** (same design and same 40 cases as the T3c review, new raters): overall -0.25 (95% interval -0.43 to -0.09; raters -0.22 and -0.28), control flow -0.33, consistency -0.28, editability -0.25, semantic fit -0.18; misleading-name flags 10 against 9 of 40. Not within the 0.1 tolerance.
All six T3d-only one-shot losses are real model errors (a leaked minified free name `K`, an undecoded obfuscator call kept in the body, a behavior mismatch in a native effect, a syntax error, a behavior mismatch in a terser-dense helper, an invented return structure); none is a grader artifact. Three of the six (the `K` case, the undecoded obfuscator call and the invented return structure) also fail for T3b, which has no structure term, and two of them (`K`, undecoded call) also fail for T3c, so they point at the shared pool and boost lineage; the other three (the native-effect mismatch, the syntax error and the terser-dense helper) pass for T3a, T3b and T3c and fail only for T3d. That is consistent with the structure term costing some accuracy, but with one seed per arm it cannot be separated from sampling variation.

**What the structure term did (T3c against T3d is the controlled comparison: identical pool, boost list, seed, start state and hyperparameters, only `structure_weight` 0 against 0.5; one seed each).**

| arm | agreement with authored structure (549 paired cases) | structure-preserving share | share on obfuscated inputs | v6 passes of 161 |
| --- | --- | --- | --- | --- |
| T2-rep | 0.930 | 5.8% | 21% | 128 |
| T3a (RL1) | 0.936 | 8.4% | 39% | 141 |
| T3d | 0.925 | 13.7% | 64% | 149 |
| T3b | 0.917 | 18.4% | 70% | 149 |
| T3c | 0.913 | 21.3% | 86% | 154 |

The term removes about 60% of the excess structure copying that T3c added over T3a (21.3% -> 13.7%, T3a 8.4%) and improves the blinded review from -0.37 to -0.25, at the price of about half of T3c's accuracy gain (weak points +20 -> +9, pooled passes +8 -> +4, v6 154 -> 149, fresh pooled sets -5). T3d matches T3b on v6 (149) with 4.7 points less structure copying and fewer weak-point gains than either T3b or T3c. The ordering by structure-preserving share (T2-rep, T3a, T3d, T3b, T3c) is also close to the ordering by v6 accuracy, i.e. in this round the accuracy gains
and the structure copying are strongly coupled, and the weight chosen in advance (0.5) was not enough to uncouple them. Training-time statistics hid this: during T3d training the mean structure agreement of restored samples stayed flat at about 0.91 (agreement with the compiled code about 0.88). Limits: one seed per arm, 40 packets per review and one rater per packet, a three-application v6 pool; the differences between T3b and T3d are within the noise of these sample sizes.

**Verdict table (comparator T3a; "advance by the numbers" requires every rule).**

| arm | rule 1 | rule 2 | rule 3 numeric | rule 3 blinded | rule 4 | rule 5 | rule 8 | advances |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T3b | met | not met (linkage 4 > 2) | met | not run | met | met | not run (structure metric did not exist) | no |
| T3c | met | not met (linkage 3 > 2) | met | not met (-0.37) | met | met | not met (0.913, 21.3%) | no |
| T3d | met | not met (fresh passes -5, restored -4 > 3) | met | not met (-0.25) | met | met | not met by 0.001 and 0.3 points | no |
| T3a against T2-rep (15.2) | met | met | met | met (-0.07) | met | clause "repaired fraction" not met, system passes higher | n/a | by the letter no, by system passes yes |

**Gaps that remain (state them in any report).** (1) Readability is unproven: every blinded rating is model-assisted, one rater per packet, no human agreement measured; human review of `review-packets-t3-v1`, `-t3c-v1`, `-t3d-v1` is the gate for any readability claim. (2) The RL reward rewards behavior and rename coverage, and the structure shortcut it opens is only partly closed by the structure term; no arm of this round restructures reliably
on obfuscated control flow (the obfuscated structure-preserving share rises with every RL arm). (3) The comparator T3a itself shows 39% structure preservation on obfuscated inputs against T2-rep's 21%. (4) Not attempted: the enclosing-scope contract, whole-application recovery, Solid DOM template and React Compiler cache JSX, obfuscator families other than javascript-obfuscator string arrays, a second seed of T3b, T3c or T3d,
and any held-out evaluation. (5) v6 has three applications; the pooled sets saturate (T3a passes 470 of 484 at one shot), so only the stress, JSX and v6 pools separate arms. (6) The linkage clause of rule 2 anchors on T3a's count of 1 and is therefore noise-sensitive; it was applied as pre-registered and not changed. (7) Nothing is committed, no production weights changed, the held-out split is sealed.

---

## 16. Round T4: uncoupling accuracy from structure copying, upgraded repair, and wider stress coverage (pre-registered 2026-12-06 before any T4 training or sampling)

### 16.1 Diagnosis of T3 and why T3d failed to uncouple structure from accuracy

Forensic analysis of Round T3 uncovered four root causes:

1. **T3d's additive structure reward (`+0.5 * vsAuthored`) left the copy shortcut strictly profitable.** Across the verified RL train pool, compiled code already averages `structureAgreement(compiled, authored)` = `0.839` (`native-production`), `0.831` (`terser-dense`), and `0.671` (`obfuscated-control-flow`). Copying the compiled control flow and renaming bindings therefore still collected `~1.34–1.46` reward against a `0.25` behavior-failure cliff, while genuine structural rewriting only added `+0.08–0.15` marginal reward. In `rl-run-3d`'s training log, `structure_vs_compiled` actually rose (`0.849 -> 0.880`) while `structure_vs_authored` fell (`0.908 -> 0.900`) because GRPO group advantages still rewarded safe structure-copies over failing rewrite attempts.
2. **No structural SFT warm-start before RL.** T2-rep never saw JSX-modeled rows, Wave 2/3 stress rows, or resolved/unflattened obfuscated rows in supervised training. Running 80 additional unregularized RL steps on top of T3a (160 total RL steps without SFT/KL anchoring) forced temperature-1.0 exploration to rediscover control-flow rewrites from scratch, reinforcing the rename-only shortcut and drifting declarations (`name = (...) => ...` linkage failures).
3. **Repair feedback blind spots.** `unit_grade.mjs` `counterexamples()` diffed only `functionResults[i].value` and ignored `result.logs` (`[stub-call]` and `[jsx]` side effects), leaving 7 of 17 (41%) still-failing T3d behavior cases on seed 11 with zero counterexamples. Seed-97 checks ran with `feedback=False`; `no_function_declared` gave no hint; and greedy decoding (`temperature=0`) caused attempt 2 to repeat attempt 1 verbatim on 18 of 41 (44%) T3a repair failures.
4. **Untapped data and deterministic front-end leverage.** `.local/oss-wave-v2/apps/` already contained 6,684 unbuilt Wave 2 stress pairs (1,935 adapted train rows across 6 additional train families + 4 Wave 2 dev families), and `unflatten_resolved_rows.mjs` (sandboxed `webcrack`) achieved 100% equivalence preservation on Wave 1 (`352/352`, 76 teachers verified) and Wave 3 (`247/247` `identical:exercised`, 246 teachers verified). Benchmarking `webcrack` with `unminify: true` on 25 Wave 1 `-sr1` rows achieved `25/25` (100%) equivalence preservation and lifted `vsAuthored` from `0.611 -> 0.840` (`+0.229`) with zero model calls.

### 16.2 Harness, repair, front-end, and data upgrades (all additive and opt-in)

- **Side-effect counterexamples & linkage hints** (`unit_grade.mjs`, `feedback_linked.mjs`, `row_cases.mjs`): opt-in `referenceLogs` diffs emit up to 3 `effect_counterexamples` for mismatched `[stub-call]`/`[jsx]` calls; added hints for `no_function_declared`, `redefines_supplied_binding`, and `ambiguous_entry`. Frozen `grade_linked.mjs` verdicts are untouched.
- **Repair controller v2** (`source_reconstruction.py`, `run_repair_linked.py`): seed-97 checks pass `feedback=True`; repeated failing proposals receive an explicit repeat note; opt-in `--repair-temperature` (default `0.0` for historical parity) and `--reject-formatting-only`. Controlled same-weights A/B on T3a `v6`: `repair-v2` (`--repair-temperature 0.3`) raised T3a from `145/161` (37 extra requests) to `146/161` (36 extra requests, 0 false accepts) even on weights never trained with the new feedback.
- **Deterministic front-end v2** (`resolve_prompt.mjs`, `frontend.py`): opt-in `--unflatten` and `--unminify` stages running sandboxed `webcrack` with mandatory `checkEquivalence` on selection pools 11 and 97 (fallback to last verified prompt on any failure; default flags stay bit-identical to v1).
- **Relative structure-copy penalty** (`rl_reward.py`, `rl_source_project.py`): opt-in `--structure-copy-penalty` and `--structure-margin` smoothly remove the structure bonus and subtract `penalty * max(0, vsCompiled - vsAuthored - margin)` (floored at `0.35`, above `formattingOnly=0.30` and `behavior_fail=0.25`). Rows where `compiled ≈ authored` incur zero penalty; copying compiled structure on obfuscated/minified rows now receives negative GRPO advantage whenever any rollout restructures. Also added `--keep-raw-with-sr` and per-step `structure_preserving_rate` logging.
- **Expanded data & multi-application `v7` dev pool**: Wave 2 train stress rows + `-sr1` + verified unflattened Wave 1/3 rows (`stress-v1-sr-unflat`, `stress-v3-sr-unflat`) added to the train pool (never overlapping any dev family). A new multi-application stress development pool `v7` (Wave 2 + Wave 3 dev stress families, disjoint from `v6` and gold-controlled at freeze) is frozen before any T4 training or sampling.

### 16.3 Pre-registered T4 training design (fixed before training or sampling)

- **Stage T4a (`t4sft`, verified structural SFT warm-start from T3a):** 1 epoch from `athelas-oss-source-v3-t3-rl1b-state` on `n = 1,600` 100% behavior-verified train examples (`assemble_t4_sft.py`: 25% obfuscated structural-gap [raw + `-sr1` + `-sr1u`], 25% terser-dense structural-gap, 15% native structural-gap, 8% JSX-modeled, 12% native clean anchors, 15% verified repair trajectories; family-balanced loss mass; `lr = 2e-5`, batch size 16, warmup 4, seed 20261215). Evaluated independently before RL.
- **Stage T4b (`t4rl`, structure-copy-penalized RL from T4a):** Verifier-reward RL from `t4sft-state` on the full verified train pool (`v1+v2+v3`, `stress-v1/v2/v3`, `-sr1`, `-sr1u`, `jsx-v1/old`; `--keep-raw-with-sr`, `--decoder-gate call`, `--profile-weights native-production=2.0`, `--boost-ids rl-boost-ids-t3b.txt --boost 3.0`), with `--structure-weight 0.5 --structure-copy-penalty 2.0 --structure-margin 0.04` and upgraded side-effect/linkage on-policy repair feedback (`steps = 60`, `rows-per-step = 24`, `group = 8`, `repair-groups = 8`, `repair-group-size = 4`, `lr = 1.5e-5`, `warmup = 3`, `temperature = 1.0`, `seed = 20261216`, `--save-every 0 --state-every 0`).

### 16.4 Pre-registered decision rules for T4 (comparator: T3a = `t3rl1`, one attempt at temperature 0, 8,192 tokens)

1. *Weak points.* On JSX (95) + stress-profile cases of the pooled sets (90), `T4 passes - T3a passes >= +5` (paired).
2. *No regression.* On pooled fresh sets (`stub`, `v3`, `p2`), passes `>= T3a - 3` and restored `>= T3a - 3`; framing `<= T3a`; linkage `<= 3` (less noise-sensitive than T3a's single failure; raw count vs T3a's 1 also reported); no application loses more than 2 net restored units.
3. *No copy hack + blinded readability.* Passing-but-not-restored `<= T3a + 2`; mean rename coverage `>= T3a - 0.02`; blinded review (40 packets, same design/seed as T3c/T3d, model-assisted diagnostic): overall mean `>= T3a - 0.10` and misleading-name rate `<= T3a + 3` points. Human review remains required for any readability claim.
4. *Cost.* Output tokens `<= 1.3x T3a`.
5. *Bounded repair.* Under the historical greedy repair protocol, system passes `>= T3a` with zero false accepts. `repair-v2` (`--repair-temperature 0.3` + side-effect counterexamples) is reported separately as a system-level comparison.
6. *Structure recovery (Rule 8 tightened).* Over paired passing cases (pooled + `v6`), (6a) mean agreement with authored structure `>= T3a - 0.005`, (6b) structure-preserving share (`vsCompiled - vsAuthored > 0.10`) `<= T3a + 2` percentage points, and (6c) obfuscated structure-preserving share strictly below T3a's 39%.
7. *Application-fresh stress pools.* On `v6` (161 cases) `T4 passes >= T3a + 5`; on `v7` (newly frozen multi-app stress pool) `T4 passes > T3a`.
8. *Deterministic front-end (separate system-level experiment, never pooled into weight rules).* Compare raw vs `--unflatten --unminify` inputs on `v6` and `v7` obfuscated/terser cases, reporting pass rate and structure-preserving share.
9. *Replication & governance.* A second seed is required before calling T4 better than T3a in a final report. The held-out split stays sealed; no production weights change.

### 16.5 Complete T4a/T4b results and Workstream C/D/E real-OSS validations (2026-12-06)

Stage T4a (`t4sft`, 101 steps, `1,600` verified structural-gap + repair rows) slashed `v6` structure-preserving share to **2.4%** overall (**4.5%** obfuscated), dipping raw `v6` passes from `141 -> 125/161` and JSX passes from `83 -> 54/95`. Stage T4b (`t4rl`, 60 RL steps from `t4sft` with `--structure-weight 0.5 --structure-copy-penalty 2.0 --structure-margin 0.04`) decisively uncoupled accuracy from structure recovery:
- **Structure recovery (Rule 6 — decisively met on all three clauses):** Over the 536 paired passing cases (pooled + `v6`), T4b reaches `mean_vs_authored = 0.9390` (all passing `0.9368`, highest of any arm) and `structure_preserving_share = 3.17%` (vs T3a `7.84%`, T2-rep `5.41%`, T3d `13.06%`, T3c `20.71%`). On obfuscated inputs across pooled + `v6`, T4b drops structure copying to **14.6%** (`vsAuth = 0.8287`, vs T3a `39.2%`, T2-rep `21.4%`, T3d `64.4%`, T3c `86.2%`). On the brand-new 4-app `v7` stress pool (153 cases), T4b cuts obfuscated structure copying from **95.2%** (T3c) and **66.7%** (T3a) down to **30.0%** (`vsAuth = 0.8214` vs T3c `0.5981`, T3a `0.6872`).
- **Blinded readability review (Rule 3 blinded clause — met; diagnostic model-assisted, two independent blinded raters on 40 packets, `.local/review-packets-t4b-v1`):** `t4rl` = **4.230** vs `t3rl1` = **4.295** (`mean_overall_delta = -0.065`, 95% CI `[-0.31, +0.19]`, raters `-0.10` and `-0.03`; controls: authored `4.66`, compiled `1.51`), clearing the `-0.10` threshold. Dimension deltas: **`control_flow = +0.05`** (first arm rated higher than T3a on control flow!), `editability = 0.00`, `consistency = -0.025`, `semantic_fit = -0.075`, `interface = -0.275`; misleading-name flags `9/40` (`22.5%`) vs T3a `6/40` (`15.0%`, misses the `+3pp` misleading-name sub-clause). By profile: on `obfuscated-control-flow` (`n = 5`), blinded raters scored T4b **`+0.640` overall**, **`+0.800` `control_flow`**, and **`+0.600` `semantic_fit`** over T3a; on `native-production` (`n = 25`), `-0.200` overall (motivating T5's naming/anti-placeholder reward).
- **One-shot accuracy, linkage, and JSX real-restoration diagnostic:** T4b recovered `+12` passes on `v6` from T4a (`125 -> 137/161`), reaching the highest *genuinely restructured* pass count on `v6` (`129/161` vs T3a `126`, T2-rep `121`, T3d `117`, T3c `102`; raw obfuscated genuinely restructured `20/41` vs T3a `15`, T3d `9`, T3c `5`). Linkage failures held at `1` on pooled 484 (matching T3a's 1; 0 syntax, 1 framing) and `0` on `v7` (vs T3c's 7). On `v6-sru` (`sr + webcrack unflatten`, 35 obfuscated cases), T4b reached **31/35** (beating T3a `30/35` and T4b `-sr1` `27/35`). Across the 52 paired `-sr1` cases (`report-sr-pairs-t4.json`), T4b jumped `32 -> 40/52` (`+8`, tokens `25,088 -> 21,483`, lowest of all arms). On the 95 JSX cases, raw pass count was `61/95` vs T3a `83/95` (`-22`), **but inspection revealed a major hidden shortcut in T3a:** `73/83` (`88%`) of T3a's JSX "passes" copied compiled `xe.jsx(...)` / `i(...)` calls verbatim (only **`10/95`** restored real JSX `<Tag ...>`), whereas T4b attempted real JSX on `88/95` and succeeded with **passing real JSX on `54/95` (`5.4×` T3a)**! Moreover, **25/26 (`96.2%`)** of T4b's `jsx-local` (`4/4`) and `jsx-linked` (`21/22`) behavior failures came from a single pattern: emitting a minified lowercase external component binding directly as a JSX tag (`<fve />`), which compiles to `"fve"` instead of referencing `fve` (requiring `const Fve = fve; <Fve />`).
- **Bounded repair (zero false accepts across all 893 graded cases):**
  - Historical greedy repair (`repair/`): pooled 484 `462 -> 473/484` (`+11/22`, 50% recovery; vs T3a `470 -> 478/484`, 34 vs 22 extra reqs, 0 false accepts); `v6` `137 -> 140/161` (`+3`, 0 false accepts); JSX 95 **`61 -> 79/95` (`+18/34`, 52.9% recovery, 0 false accepts)**.
  - `repair-v2` (`--repair-temperature 0.3` + side-effect counterexamples): `v7` 153 **`130 -> 140/153` (`+10/23`, 43.5% recovery; `v7-linked` `67 -> 76/88`, 0 false accepts)**; `v6` `137 -> 139/161`.
  - **Controlled A/B of compiled-only lowercase JSX tag alias hint** (`feedback_linked.mjs`, same T4b weights, greedy temp `0.0`, 0 false accepts): on `jsx-local` + `jsx-linked` (51 cases), recovery jumped from `24 -> 35/51` (`+11/27`, 40.7%, 44 extra reqs) to **`24 -> 40/51` (`+16/27`, 59.3%, 39 extra reqs)** — **+5 extra passes with 5 fewer requests**, lifting T4b JSX bounded repair to **`84/95`** (above T3a's one-shot `83/95` while restoring real JSX).
- **T4b pre-registered verdict (comparator T3a):** Clears Rule 3 numeric (`passed_not_restored 17 vs 17`, rename coverage `0.9516 vs 0.9532`), Rule 3 blinded overall (`-0.065 >= -0.10`, though misleading-name rate `+7.5pp` misses `+3pp`), Rule 4 tokens (`1.076x <= 1.3x`), and **smashes Rule 6 structure on all 3 clauses** (`vsAuth 0.9390`, paired SP `3.17%`, obf SP `14.6%`). Misses Rules 1 (`-25` raw weak points: `-22` raw JSX + `-3` stress), 2 (`-4` fresh passes/restored vs `-3` tolerance, `nerimity-web -5`, framing `1 vs 0`), 5 (`473 vs 478` pooled greedy repair), and 7 (`137 vs 141` v6, `130 vs 135` v7). **T4b does not advance as a single-run winner**; its structural breakthrough serves as the starting state for Round T5 (§17).
- **System-level upgrades & Workstream C/D/E real-OSS validations (measured independently of T4b/T5 weights):**
  - `sr + webcrack unflatten` (`resolve_prompt.mjs --unflatten`) on 35 obfuscated `v6` cases (same T3a weights): passes `21/35 -> 30/35`, tokens `-31%`, `vsAuth` `0.6855 -> 0.9125`, structure-preserving `57.1% -> 3.3%`.
  - `repair-v2` on T3a `v6`: `145 -> 146/161` (36 vs 37 extra reqs, 0 false accepts).
  - `repair-bon3` (Best-of-3 verifier-guided selection ranked by compiled-only rename/structure score) on T3a `v6`: **`141 -> 149/161` (+8 repaired, 40% recovery vs 20% in repair-v1, 33 vs 37 extra reqs, 0 false accepts)**.
  - `--simplify` + `--unflatten` AST constant-folder / opaque-predicate pruner on Wave 4 `immerjs/immer`: on `oss-obf2-dev-v1` (`obfuscated-numbers-strings`, 17/17 gold-valid), applied to 15/17 with 15/15 equivalence preserved, `vsAuth` `0.7303 -> 0.8935` (`+0.1632`); on `oss-obf3-dev-v2` (`obfuscated-opaque-deadcode` = RC4 + deadCodeInjection + numbersToExpressions, 6/6 gold-valid), applied to **6/6 (100%)** with `identical` equivalence preserved, lifting `vsAuth` **`0.4619 -> 0.7406` (`+0.2787`)** before inference.
  - **Workstream C4 (`enclosing_scope.mjs`) real-OSS validation:** Tested on real overlapping-support nested functions from `moment/luxon` (Wave 3 terser) and `cheeaun/phanpy` (Wave 1 terser): 5/5 qualified enclosing-scope units passed **5/5 (100%) identity** and **5/5 (100%) mutant rejection**.
  - **Workstream D1 (`caller_context.mjs`) real-OSS validation:** Hit rate **80.0%** (`160/200`, mean `2.0` snippets) on Wave 4 `immerjs/immer` and **88.5%** (`177/200`, mean `1.92` snippets) on Wave 3 `moment/luxon`.
  - **Workstream E3 (Wave 4 fresh OSS, audited against `DIVERSITY.md` + 203 history repos):** All 3/3 MIT repos natively built with sourcemaps (`immerjs/immer` [dev], `react-hook-form/react-hook-form` [train, 834 native pairs + 337 `obf2` + 37 `obf3` pairs; 58/58 `obf2` and 11/11 `obf3` eligible teachers verified], `pmndrs/zustand` [train]).

---

## 17. Round T5: pushing accuracy past T3a while preserving T4b's structure recovery and adding Workstreams C/D/E (pre-registered 2026-12-06 before any T5 training or sampling)

**Hypothesis.** T4b proved that `T4a-SFT` + structure-copy-penalized RL slashes structure copying to `3.17%` paired (`14.6%` obfuscated), beating even T2-rep while climbing steadily through step 60 (`accept_rate = 0.9375`). Continuing 60 additional RL steps directly from `athelas-oss-source-v3-t4-rl-state` (without restarting from SFT) with a calibrated structure-copy penalty (`1.0` instead of `2.0`, preserving a strong `+0.55` pass-over-fail margin while keeping structure copying strictly unprofitable against restructured rollouts), stronger anti-placeholder naming reward (`--name-weight 0.25 --generic-name-penalty 0.35`), and the expanded Workstream C/E verified pool (`+291` verified `obfuscated-numbers-strings` rows + `--allow-async --probe-pack v3 --model-compiler-cache`) should push raw one-shot accuracy cleanly above T3a across pooled, JSX, `v6`, `v7`, and Wave 4 `obf2` while keeping paired structure-preserving share well below T3a's `7.84%` and obfuscated structure-preserving share well below T3a's `39.2%`.

**Design (fixed before training or sampling).** Init state: `tinker://b4d99953-bda9-56e0-a1fc-9edd7b3996ae:train:0/weights/athelas-oss-source-v3-t4-rl-state`; pool: all T4b verified rows plus `.local/source-project-rows-stress-obf2` (`teacher-verify-stress-obf2-call.jsonl`, 291 accepted); `--keep-raw-with-sr`, `--decoder-gate call`, `--allow-async`, `--probe-pack v3`, `--model-compiler-cache`, `--profile-weights native-production=2.0`, `--boost-ids rl-boost-ids-t3b.txt --boost 3.0`, `--structure-weight 0.5 --structure-copy-penalty 1.0 --structure-margin 0.05 --name-weight 0.25 --generic-name-penalty 0.35`, `steps = 60`, `rows-per-step = 24`, `group = 8`, `repair-groups = 8`, `repair-group-size = 4`, `lr = 2e-5`, `warmup = 3`, `temperature = 1.0`, `seed = 20261219`, `--save-every 0 --state-every 0`.

**Pre-registered decision rules (comparator: T3a = `t3rl1`, one attempt at temperature 0, 8,192 tokens).** Identical to §16.4 rules 1–9 (weak points `>= +5`, fresh passes/restored `>= T3a - 3`, linkage `<= 3`, framing `<= T3a`, worst app `>= -2`, copy-hack & blinded readability `>= T3a - 0.10`, tokens `<= 1.3x`, greedy bounded repair `>= T3a` with 0 false accepts, structure `vsAuth >= T3a - 0.005` & paired SP `<= T3a + 2pp` & obf SP `< 39%`, `v6 >= T3a + 5`, `v7 > T3a`, plus Wave 4 `oss-obf2-dev-v1` reported separately; second seed required before claiming superiority; held-out split stays sealed; no production weights change).

### 17.1 Round T5 complete results (2026-12-06; public aggregate `benchmarks/results/source-project-t4-t5-v1.json`)

An empty-token-chunk bug in `rl_source_project.py` (`datum()` appending `EncodedTextChunk(tokens=[])` on 1-token EOS rollouts) crashed the first attempt at step 42 (archived to `.local/rl-run-5-crashed-step42`; zero checkpoints saved). After fixing `datum()`, T5 ran all 60 steps cleanly (step 57 `accept_rate = 0.9948`, `restored_rate = 0.9948`, `repair_accept_rate = 1.000`; step 60 `accept_rate = 0.9375`, `restored_rate = 0.9375`).

- **Blinded readability (Rule 3 blinded — MET on model-assisted; first human calibration recorded on 40 packets, `.local/review-packets-t5-v1`):**
  - *Model-assisted diagnostic (two independent blinded raters):* `t5rl` = **4.305** vs `t3rl1` = **4.295** (`mean_overall_delta = +0.010`, 95% CI `[-0.175, +0.225]`, raters `-0.03` and `+0.05`; controls: authored `4.555`, compiled `1.520`). Dimension deltas: **`consistency = +0.100`**, **`control_flow = +0.075`**, **`editability = +0.075`**, `semantic_fit = -0.075`, `interface = -0.125`; misleading-name flags `8/40` (`20.0%`) vs T3a `6/40` (`15.0%`, misses `+3pp` sub-clause). By profile: `obfuscated-control-flow` (`n = 5`) **`+0.440` overall / `+0.400` control_flow / `+0.600` interface**; `terser-dense` (`n = 10`) `0.000` overall / `+0.200` control_flow; `native-production` (`n = 25`) recovered from T4b's `-0.200` to `-0.072`.
  - *First blinded human rater (`ratings-human-1.jsonl`, all 40 packets / 160 candidates; one human rater — a second human rater is still required for human-human κ):* `control:compiled` = **1.10**, `control:authored` (original OSS source) = **3.20**, **`t5rl` = 3.225** (`+2.125` vs compiled floor, matching authored), **`t3rl1` = 3.350** (`+2.250` vs floor). Paired delta `t5rl - t3rl1 = -0.125` (95% CI `[-0.30, +0.075]`, within noise). By profile: on `obfuscated-control-flow` (`n = 5`), the human rater scored **`t5rl` = 3.40 (tying original authored `3.40`, `+0.200` above `t3rl1` `3.20`)**; on `native-production` (`n = 25`) `t5rl = 3.24` (`+0.08` vs authored `3.16`, `-0.12` vs `t3rl1` `3.36`); on `terser-dense` (`n = 10`) `t5rl = 3.10` vs `t3rl1 = 3.40`.
  - *Human-vs-agent calibration (first empirical measurement):* Over all 160 items, human-vs-agent weighted κ is `0.579` (`semantic_fit`), `0.672` (`interface`), `0.567` (`consistency`), `0.527` (`editability`), `0.391` (`control_flow`), confirming agents reliably separate compiled code from restored code; **however, on model-arms-only (80 items, excluding the compiled floor), weighted κ is `-0.029`** (agents compress ratings ~1.1 points higher near 4.3–4.6 and do not track fine-grained human preference between two already-authored-quality arms). This empirically confirms that model-assisted raters cannot substitute for human agreement on small deltas between strong models.
- **Structure recovery (Rule 6):** Over the 536 paired passing cases (pooled + `v6`), T5 ties T4b for the **lowest paired structure-preserving share of all arms at `3.17%`** (vs T2-rep `5.22%`, T3a `7.84%`, T3d `12.87%`, T3c `20.52%`) and keeps obfuscated SP at **22.0%** (well below T3a's `39.2%`, T3d `64.4%`, T3c `86.2%`), though paired `vsAuth` (`0.9328` vs T3a `0.9396`, `-0.0068`) narrowly misses the `-0.005` sub-clause (on `v6` alone, T5 has the lowest overall SP of every arm at `5.04%`, `terser-dense` SP `0.88%`, and the highest genuinely restructured pass count at **`132/161`**; on `v7`, paired SP `7.69%` vs T3a `17.09%`, paired `vsAuth 0.9231` vs T3a `0.9151`).
- **One-shot accuracy, safety, and front-end:**
  - Pooled 484: `463/484` passed (`-7` vs T3a `470`, `-4` restored), **`fresh (124) = -1`** (recovers from T4b's `-4` and T3d's `-5`), **`stress (90) = 0`** (tied T3a), **`framing = 0`, `syntax = 0`, `linkage = 1`, `typecheck = 0`**, `tokens = 0.999×`, `passed_not_restored = 14` (beats T3a's `17`), `rename_coverage = 0.9645` (beats T3a's `0.9532`). Worst application `-3` (`wealthfolio`, misses `-2` clause by 1).
  - `v6` (161): `139/161` passed (`138/161` restored, `-2` passed / `-1` restored vs T3a); **`v6-sru` (`sr + webcrack unflatten`, 35 obf): `32/35` (91.4%, #1 of all arms)**.
  - **`v7` (153, 4 unseen apps): `136/153` (+1 over T3a `135/153`, +6 over T4b `130/153`; `v7-linked 74/88` vs T3a `71`, T4b `67`)** — clears Rule 7's `v7 > T3a` clause!
  - SR pairs (52): `34 -> 44/52` (`+10` net, tokens `32,646 -> 21,965`). Wave 4 `immer` `obf2`: `15/17` (`linked 8/8`).
  - JSX (95): `64/95` (`+3` over T4b, `-19` vs T3a's compiled-`jsx()`-copying `83/95`).
- **Bounded repair (Rule 5 — CLEARED, 0 false accepts across all splits):**
  - Historical greedy repair (`repair/`): pooled 484 **`463 -> 480/484` (99.2%, +17/21 = 81.0% recovery, beats T3a `478`, T3d `479`, T4b `473`)**; JSX 95 **`64 -> 87/95` (91.6%, +23/31 = 74.2% recovery; `jsx-local 9/9`, `jsxr1 11/11`, `jsxr4 32/33`)**; `v6` `139 -> 144/161` (+5).
  - Best-of-3 repair (`repair-bon3/`): `v6` **`139 -> 147/161` (+8, 0 false accepts)**; `v7` **`136 -> 146/153` (95.4%, `v7-local 65/65 = 100%`, `v7-linked 81/88`, +10/17 = 58.8% recovery, 0 false accepts)**!
- **T5 pre-registered verdict (comparator T3a):** Clears Rule 3 numeric, Rule 3 blinded overall (`+0.010`), Rule 4 tokens (`0.999×`), **Rule 5 bounded repair (`480 > 478`, 0 false accepts)**, Rule 6b/6c structure copying (`3.17%` paired, `22.0%` obf), and Rule 7 `v7` (`136 > 135`). Misses Rule 1 raw weak points (`-19`, entirely due to T3a copying compiled `jsx()` calls on JSX), Rule 2 worst-app sub-clause (`-3` vs `-2`), Rule 6a (`-0.0068` vs `-0.005`), and Rule 7 `v6` (`139` vs `146`). Therefore **T5 does not advance as a single-run one-shot replacement**, so no second seed of the free-regeneration RL design is launched; instead, T5 is our strongest **repaired + genuinely restructured** development candidate (`480/484` pooled, `146/153` `v7`, `87/95` real JSX, `+0.010` blinded readability), and the next training round shifts to the **3-layer architecture (§18)** so deterministic lifting closes the JSX/obfuscation gap before the model runs.

---

## 18. Principled 3-Layer Pipeline & Learning-Efficiency Infrastructure (implemented 2026-12-06)

To stop fighting Goodhart shortcuts with free-regeneration RL penalties and unify `service/src/` with `research/`, the full 3-layer architecture and all 5 learning-efficiency upgrades are now implemented and unit-tested:

1. **Layer 1 — Canonical Deterministic Compiler-Inverse Lifter (`service/src/deterministic_lifter.mjs`, imported by `research/benchmarks/source_project/resolve_prompt.mjs`):**
   - `simplifyAst` (constant folding, `!0`/`!1`/`void 0`, opaque predicates, post-return dead statements), `normalizeControlFlow` (comma splits, statement guard `if`, nested `return ? :` lifting), and **`liftJsxCalls`** (reconstructs automatic & classic JSX calls into `<Tag>` / `<>...</>`, **automatically injecting capitalized local aliases `const Fve = fve; <Fve />`** for lowercase external component bindings).
   - **Real-OSS benchmark on all 95 JSX dev cases (0 LLM tokens):** lifted **73/95** with **0 behavior failures** (`52` lowercase stub aliases auto-injected), lifting `vsAuthored` structure similarity from **`0.3649 -> 0.9317` (`+0.5668`)** before inference.
2. **Layer 2 — Fixed Guided Generation + Semantic Factor-Graph & H3 Joint-Edit Z3 CSP (`service/src/guided_inference.py`, `heal_service.py`, `semantic_factor_extractor.mjs`, `z3_maxsmt_solver.py`, `csp_refinement_harness.py`):**
   - Fixed strict JSON Schema compatibility (omits unsupported `not` keyword by default; drops conflicting top-level `guided_json` alongside `response_format`), auto-enabled `guided=True` + `top_logprobs=5` zero-extra-call candidate extraction on supported backends (`vllm`, `sglang`, `openai`, `llamacpp`, `ollama`), and added strict 5-key `build_unit_restoration_schema()`.
   - Upgraded `z3_maxsmt_solver.py` from collision-only `pairwise_neq` to a **Semantic Factor-Graph CSP** with positive cross-function/call-site/destructuring `agreement_edges`, AST-inferred `role_priors` + placeholder penalties, and **H3 `solve_joint_edit_csp()`** jointly selecting verified AST edit variants and globally conflict-free names.
3. **Layer 3 — Execution-Trace Fault Localizer & Verified Per-Unit Ratchet (`service/src/fault_localizer.mjs`, `service/src/unit_ratchet.mjs`, wired opt-in to `feedback_linked.mjs`):**
   - `localizeBehaviorFault()` instruments branches/returns in a sandbox to pinpoint the exact first divergent line/branch on failing counterexamples.
   - `ratchetUnit()` / `ratchetBundle()` ratchet each unit monotonically across Layers `0 -> 1 -> 2 -> 3`, falling back per-unit to the highest verified layer (`broken === 0` guarantee).
4. **Learning-Efficiency Tooling (Ideas 1–5, all train-split guarded & unit-tested in `research/tests/test_learning_efficiency.py`):**
   - **Idea 1 (`research/scripts/prelift_training_rows.mjs`):** pre-lifts verified train rows with Layer 1 before training (tested on 150 real JSX train rows: applied to **131/150 = 87.3%**, lifting `vsAuth` **`0.4017 -> 0.8063`**).
   - **Idea 2 (`research/benchmarks/source_project/frontier_curriculum.py` wired into `rl_source_project.py --frontier-curriculum`):** online EMA difficulty tracker oversampling the high-signal `0.15..0.85` pass-rate frontier and structure-copying rows while down-weighting saturated rows (`0.25×`).
   - **Idea 3 (`research/scripts/build_rest_dpo_pairs.py`):** offline Best-of-N Rejection SFT (ReST) + categorized DPO preference-pair builder (`restructured_vs_structure_copy`, `pass_vs_fail`, `clean_names_vs_placeholder`).
   - **Idea 4 (`research/scripts/distill_repair_to_oneshot.py`):** train-guarded repair/BoN-to-one-shot SFT distiller (with `--audit-only` dry-run mode).
   - **Idea 5 (`research/scripts/assemble_naming_csp_dataset.py`):** decoupled compact Layer-2 naming-CSP dataset builder + exact per-symbol `naming_csp_reward()` (extracted **6,092** compact naming examples from Wave 3 + JSX train rows).
5. **Global Iterative Recovery Architecture (implemented & Wave-4 benchmarked 2026-12-06):**
   - **Agentic Bundle Explorer & Shared Symbol Table (`service/src/bundle_explorer.mjs`, `shared_symbol_table.mjs`, `dom_event_graph.mjs`, `bundle_context_client.py`):** Tarjan SCC call-graph DAG, automatic `import`/`export` ground-truth anchoring, **DOM/HTML/JSX event-listener trigger graph (`DomEventGraph`)** linking inline HTML `on*`, `querySelector`/`getElementById`/`createElement` + `addEventListener`/`.onclick`, compiled `jsx()` calls, and source JSX props directly to target functions (plus 1-hop inherited triggers and multimodal `AppContextHeader` with live screenshot + `DisplayContextPack`), **all invocation & callback contexts** (`direct_call`, `callback_arg`, `jsx_prop`, `object_handler`, `event_listener`, `returned_fn`), multi-caller top-down consensus voting (`proposeTopDownHint`), and 7 bounded read-only explorer tools (including `find_dom_triggers`).
   - **Latent Domain-Type / Struct Registry (`service/src/type_registry.mjs`):** clusters static property-access/destructuring/object-literal shapes across the bundle using core-field medoid matching (preventing mega-cluster snowballing on minified 1-char properties), emits TypeScript interfaces, supports monotonic domain naming (`nameType`), and exposes lateral propagation neighbors.
   - **Semantic Bundle Partitioner + Agentic Architect Interface (`service/src/bundle_partitioner.mjs`):** builds a hub-dampened multi-signal affinity graph (`call / sqrt(inDegree)`, shared module-scope state, shared latent types, shared domain string tokens, and bundler source-order proximity), runs deterministic Louvain modularity clustering, exposes an Agentic Architect `rename`/`move`/`merge` hook, and exports exact `evaluatePartitionMetrics()` (ARI, NMI, Homogeneity, Completeness, V-measure).
   - **Top-Down, Cluster-Joint, & Bidirectional Belief Propagation (`service/src/global_propagator.mjs`, `guided_inference.py::build_cluster_restoration_schema`, `bundle_context_client.py`, whole-module viewer `build_module_review_html.py`):** priority worklist defaulting to `strategy: 'top_down'` (DOM/JSX event roots `+4.0`, public exports `+3.0`, top-down caller roots `+1.5`, strings `+2.0`, imports `+1.5`, latent types `+1.0`) supporting (a) **caller-first top-down callee naming (`calleeHints`)** with multi-caller consensus priors, (b) **cluster-joint translation (`clusterProposer`)** translating cohesive token-bounded clusters + shared structs + DOM triggers + screenshots in one guided call while verifying/ratcheting every unit independently (`broken === 0` isolation), and (c) fixed-point propagation in all three directions (**top-down**, **bottom-up**, **lateral**).
   - **Real-OSS Wave 4 compiled-only benchmark (`research/scripts/benchmark_global_recovery.mjs`, 0 LLM tokens):**
     - `immerjs/immer` (`immer.production.mjs`, 66 fns / 102 units, 11 ground-truth source files): at `resolution = 1.0`, recovered **10 modules vs 11 true files** with **ARI = `0.5185`**, **NMI / V-measure = `0.7320`** (`0.7551` and homogeneity `0.8572` at `res = 1.2`; hub-dampening + core-field clustering lifted ARI `+156%` from `0.2027`); `41/66` functions deterministically lifted at Layer 1, converged in `75` iterations (`9` revisits; `↑20 bottom_up`, `↓44 top_down`, `↔62 lateral`), **`0` broken**.
     - `react-hook-form` (`index.esm.mjs`, 111 fns / 133 units, 63 ground-truth files): **Completeness = `1.0000`** across all resolutions `0.6–2.0`, **NMI / V-measure = `0.8089`** at `res = 1.0` (**`0.8621`**, **ARI = `0.3438`** at `res = 2.0`), automatically recovering core structs (`UseFormProps`, `FormState`, `FieldError`) from compiled code alone; converged in `141` iterations (`30` revisits; `↑27 bottom_up`, `↓47 top_down`, `↔92 lateral`), **`0` broken**.

**Human review packets ready for two-rater evaluation (no model-assisted rating substitutes for human agreement):**
- `.local/review-packets-t3-v1`, `.local/review-packets-t3c-v1`, `.local/review-packets-t3d-v1`, `.local/review-packets-t4b-v1`, and `.local/review-packets-t5-v1` (each with `packets.jsonl` + private `key.private.json`).
