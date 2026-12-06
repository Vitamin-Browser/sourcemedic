# Source-project evaluation track

This track measures whether a model turns compiled, minified or obfuscated
JavaScript back into **working, readable source** — not only whether a function
still returns the same values. It lives beside, and never reinterprets, the
historical callable track (`../oss_source`, frozen, graded by `callable.mjs`) and
the naming API track (`../v0`, `../v1`). Schemas are versioned independently of
model weights: `sourcemedic.source-project.v1`, `source-project-eval-v1`,
`oss-linked-callable-v1`, `oss-source-context-v3`.

Nothing in this directory trains or promotes a model. The pilot report and the
repair runner only read frozen runs or call a model for development evaluation; the
public aggregate of the T1 pilot is
[`benchmarks/results/source-project-pilot-t1-v1.json`](../../../benchmarks/results/source-project-pilot-t1-v1.json).

## Stages, not one score

Every graded output records each stage separately (`schema.mjs: STAGES`). A stage
that cannot run because an earlier one failed is `not_run`, never `fail`:

| Stage | Question |
| --- | --- |
| `framing` | Exactly one complete JSON object? (token-cap exhaustion, echoed input, trailing content and fenced JSON are different outcomes) |
| `schema` | Required fields and types |
| `syntax` | Parses for the requested language |
| `linkage` | An entry is resolvable from the candidate's own declarations; every free name is local, ambient or a *supplied outside binding*; supplied bindings are not redefined |
| `typecheck` | TS/TSX only: no undeclared name or type (a transpiler would erase it; `tsc` does not) |
| `build` | The unit transpiles / the project builds |
| `behavior` | Sealed probes match the shipped program, including argument mutation, returned-object identity and common containers |
| `restoration` | Measured change relative to the compiled input (below) |

The old `sourceCompiles` flag is not used here: it mixed syntax, helper-function
count and export form.

## Natural source forms

`unit_grade.mjs` accepts ordinary authored layouts: a bare function or arrow
expression (the form the prompt asks for), a declaration, `const f = () => …`,
local helpers, named or default exports, shared constants and type declarations.
The entry is chosen from the candidate's own `suggested_name` and exports, never
from the oracle. Imports are rejected at `linkage` (no import interface exists in
this batch). The frozen `callable.mjs` is not edited, so historical scores keep
their meaning.

## Restoration, defined against the compiled input

`restoration.mjs` computes, without trusting the model's own manifest:

- **mangled bindings** — declared compiled names of ≤2 characters or compiler patterns;
- **rename coverage** — fraction of those whose aligned candidate counterpart is
  descriptive (not mangled, not a placeholder like `arg0`/`v1`, not the compiled
  spelling). Alignment: the unit name by role, parameters by index, locals as a multiset;
- **formatting-only** — the candidate's canonical printed form equals the compiled
  unit's, so it earns formatting credit and **zero** restoration;
- **restored unit** — behavior and linkage pass, not formatting-only, coverage ≥ 0.5.

Identity and formatter-only outputs are restored on no unit by construction.
Rename coverage is a *mechanical* measure of change. Whether names are *right*
needs blinded review; agreement with private authored names (`nameAgreement`) is a
supporting diagnostic only and is never used to select cases or candidates.

## Linked-callable cases (`oss-linked-callable-v1`)

`prepare_linked.mjs` freezes development functions whose emitted carrier
references definitions elsewhere in the same chunk. The **shipped compiled
closure is the behavioral reference**; authored source (original imports, types,
layout) is a private naming reference only. Candidate and reference execute in
one program: closure units in emission order, the unit, then a facade. A case is
admitted only when the closure is program-level, import-free, within budget and
leaves no unknown runtime name; the closure does not call back into the unit; the
sealed probes exercise the reference; and a mutation of the unit **and** a
mutation of the closure are both detected (a dependency that does not change
behavior is decorative, so it cannot test linked context).

Conditions, per case: **local** (primary carrier plus the *names* of outside
bindings), **linked** (plus the complete closure) and **normalized** (linked
input after verified mechanical normalization, where it verified). Outside
bindings keep their emitted spelling; a candidate that renames one fails `linkage`
unless a coordinated graph edit is added later.

Probe pools are separate: selection/repair seeds `11`, `97` (existing
verifiers) versus the sealed seed `4099`.

## Input assistance boundary

`INPUT_MODES` in `schema.mjs`. In **assisted** mode the harness supplies declared
outside-binding names (and, for the linked condition, their compiled definitions)
and a pinned build scaffold; every contender gets the same, and a report lists it.
In **deployment-only** mode dependency and build inference are part of the task.
The model never receives authored source, source maps, original file layout,
sealed probes, grading observations or private ownership labels. `run_linked.py`
refuses to sample when a prompt shares a 48-character substring of authored source
(literal contents blanked — compilers keep string literals verbatim) or the
authored path.

## Learner contract (corrected)

Each case and each training row gives the model one JSON object built from compiled
evidence only. Keys, in order:

| Key | Content |
| --- | --- |
| `unit_kind` | `function` |
| `requested_language` | `js`, `jsx`, `ts` or `tsx`; the language the restored source must be in |
| `compiled_units` | the primary carrier, plus its closure units for the linked condition; each has `asset`, `kind`, `code`, `primary`, `declaration_kind` and `emission_order` |
| `public_imports` | the module's public imports in training rows; empty in the frozen evaluation cases |
| `context_kind` | a sentence stating what the context is: a complete emitted function carrier, or a carrier plus its lexical dependency closure |
| `execution_mode` | `sloppy` or `strict`, when known |
| `compiled_contract` | `declared_parameter_count` and `target_scope` (the entire primary compiled function) |
| `external_bindings` | sorted names the unit uses but does not define, in their **emitted** spelling |

The output is one JSON object with exactly `unit_kind`, `language`, `path`,
`suggested_name` and `source` (`validateUnitSchema`); extra fields fail `schema`.
`path` is not something the model has to invent: training targets always use
`recovered/unit.<ext>` with the extension of `requested_language`. The system prompt
adds that outside bindings must be referenced by exactly their emitted names.
Request keys (`compiled_units`, `public_imports`, `context_kind`, `requested_language`)
are what `framing` uses to recognize an echoed input. Imports in a candidate are still
rejected at `linkage`; `public_imports` is context, not an import interface.

## Closed cases (`callable_to_linked.mjs`)

`callable_to_linked.mjs CALLABLE_DIR OUTPUT_DIR` re-freezes the development split of
the historical callable benchmark as closed-unit cases (`oss-closed-<hash>`,
profile `native-production`). The frozen cases are hash-checked first and not
edited. Each case has no support units and an empty `external_bindings`, uses the
corrected contract and gets a sealed probe pool (seed 4099) separate from the selection
seeds (11, 97). A case is kept only if the compiled reference executes
deterministically, the sealed probes exercise it (three or more successful and two or
more distinct observations) and a mutation of the unit is detected. The authored
source stays a private naming reference, and the manifest records the historical case
hash. Historical scores are unchanged.

## Preparing linked cases (`prepare_linked.mjs`)

```sh
node benchmarks/source_project/prepare_linked.mjs OUTPUT_DIR \
  [--per-app 14] [--wave oss-wave-vN] [--closed] \
  [--profile native|terser-dense|obfuscated-control-flow] [--apps owner/repo,...]
```

| Flag | Meaning |
| --- | --- |
| `--per-app N` | cases admitted per development app (default 14), taken in hash order |
| `--wave oss-wave-vN` | acquisition wave to read. Chunks, pairs and `build.json` come from `.local/oss-wave-vN`, the app list from `research/oss_wave_vN/manifest.json`. Default `oss-wave-v1`. Authored bodies shared with the train apps of wave v1 and of the chosen wave are excluded |
| `--closed` | closed units instead of linked ones: only units with no omitted local definitions, no imports and no unknown globals; there are no support units and no outside bindings. Without `--closed` those units are rejected as `closed_unit_not_linked`; with it, units that do depend on definitions are rejected as `not_a_closed_unit`. Closed mode also allows anonymous primaries |
| `--profile` | `native` (default) or a stress profile. Stress rows already carry their complete closure and bootstrap statements and are read from `pairs-<profile>.jsonl` and `profiles/<profile>/capture` |
| `--apps` | restrict to listed development repositories |

The script refuses to write into a directory that already holds a manifest. Only
`dev` apps are read. `manifest.json` records the case hash, wave, kind, coverage per
app, every filter count, the input receipts, hashes of the grader dependencies and the
Node version; a case is frozen before any contender output exists.

## Teacher adaptation (`teacher_adapt.mjs`)

An authored target refers to imports and module-level helpers by their authored
spelling, while the learner's input defines them under their emitted spelling. A
target that keeps the authored spelling teaches names the input cannot support.
`adaptTeacher` rewrites exactly those references, with a scope-aware AST pass:
only free value references are rewritten (never members, keys, locals or type
positions), the authored-to-emitted mapping comes from the build's private source map,
and shorthand properties keep their key. For TS and TSX, type references the input cannot
support are replaced by `any` at the innermost reference, and the target must then
typecheck for undeclared names. `verifyTarget` checks syntax, linkage against
`external_bindings` and typecheck. The source map and authored text never enter a learner
input; only the adapted source is a training target.

A pair is **deferred**, not approximated. Reasons are recorded as `stage:reason`:

| Stage | Reasons |
| --- | --- |
| `adapt_references` | `authored_unparseable`; `unmapped_free_reference` (inlined constants and other references with no emitted counterpart); `ambiguous_mapping` (several emitted candidates); `emitted_name_collision` (the emitted name would clash with a local binding); `jsx_tag_needs_capitalized_binding` (a JSX tag would become an intrinsic element) |
| `conservative_types` | `typescript_unavailable`; `undeclared_name_outside_type_position`; `type_replacement_did_not_converge` |
| `verify` | `syntax:...`; `transpile:...`; `unresolved_dependency`; `redefines_supplied_binding`; `undeclared_name_or_type` |

`scripts/build_source_project_rows.mjs` also defers rows for `chunk_missing`,
`chunk_hash_mismatch`, `asset_index_failed`, `source_map_missing`,
`unit_span_text_mismatch` and `closure_unavailable`. Adapted targets are verified for
syntax, linkage and typecheck, not behavior: `behaviorVerified` is `false` on every row,
so behavior verification of targets is 0%. The sealed held-out split is refused.

## Pilot decision report (`report_pilot.py`)

`report_pilot.py` applies the rules registered before the T1 pilot to frozen runs
laid out as `ROOT/SET/MODEL-CONDITION/{specification.json,results.jsonl}`. It makes no
model calls. A candidate and the base are paired on the same cases; every count is a
discordant count with an exact two-sided sign test.

```sh
python benchmarks/source_project/report_pilot.py --root ../.local/source-project-experiments-v1 \
  --sets closed native stress --candidates t1 --base base --output report.json
```

**Pooled condition mapping.** Each set is read under one condition, fixed in advance
(`POOL`): `closed` and `closed-v2` use `local`; `native`, `native-v2` and `stress` use
`linked`. The primary pool is `closed`, `native` and `stress` (development apps of
wave v1); the confirmation pool is `closed-v2` and `native-v2` (a fresh wave-v2
development set).

**Rules** (all must hold to advance):

1. Source usefulness: candidate-only restored units minus base-only restored units is at
   least +3, and no application loses more than 2 net restored units.
2. Safety: candidate all-stage passes are at least the base's minus 2, candidate linkage
   failures are at most 1, and candidate framing failures (token-cap hits included) are
   at most the base's. Every candidate-only loss is also inspected in code; the script
   lists those losses but cannot judge semantics.
3. Cost: candidate output tokens are at most 1.5 times the base's.

The report also gives per-application net restored counts, first-failed-stage counts
for both arms, the token ratio and the pass and restored discordant tables. It lists
case ids, so keep it private. The rules are a screening threshold, not a significance
claim. A tie or better formatting is not a pass.

## Inspection packets (`inspection_packet.py`)

`inspection_packet.py --root ROOT --set SET --cases CASE_DIR --output FILE` writes, for
every case in a set, each contender's output and grade (`failed_at`, reason, framing,
rename coverage, tokens) beside the compiled primary unit and, as a reviewer reference
only, the authored source. The packet is for agent or human review of paired wins, losses,
joint failures and sampled joint successes. It contains authored source and model
responses, so it stays under `.local`. It is not blinded.

## Bounded verified repair (`feedback_linked.mjs`, `run_repair_linked.py`)

`feedback_linked.mjs` judges a candidate against the **shipped compiled program** with a
probe pool chosen by `seed`. Feedback uses the selection pools 11 and 97; the sealed
seed 4099 throws, so feedback and final grading stay independent. The candidate must pass
every non-behavior stage and match the reference on the probes. On failure the feedback
names the failed stage and reason, up to three counterexamples (arguments, expected,
actual) derived from compiled evidence only, and, for `unresolved_dependency`, a hint to
use the exact names in `external_bindings`. If the selection pool does not exercise the
compiled reference, the case is `eligible: false` (`compiled_reference_not_exercised`).

`run_repair_linked.py --cases DIR --initial RUN_DIR --output DIR --label L --checkpoint base|v2|URI --condition local|linked`
starts from a finished one-shot run, whose response is attempt 0, so the one-shot result
is unchanged and the repair cost is extra and explicit. Each attempt is checked on pool 11
with feedback; an apparent success must also pass an independent check on pool 97 without
feedback. A failed attempt is followed by a single-turn repair request (the input, the
failed proposal, the verification feedback and an instruction to return a corrected unit),
for at most `--max-attempts` (default 3) attempts at `--max-tokens` (default 8192). Only an
accepted answer is graded, once, on the sealed pool 4099. An answer the checker cannot
accept is **not** counted as a success: the compiled implementation is retained and no
readability recovery is claimed. The specification pins the case, feedback, grader and
controller hashes, and a changed specification requires a fresh output directory.
The comparison is a one-shot model against a bounded multi-attempt system, so it is not
a pure weight comparison.

## Controls

`regrade_callable.mjs` re-grades stored responses of the 40 historical callable
cases with the staged grader (no model calls; historical scores unchanged) and
runs three controls: identity, formatter-only and a return-first-argument stub.
Tests: `../../tests/test_source_project_unit_grade.mjs` (source forms, stage
separation, linkage, the observed semantic regressions and restoration controls)
and `../../tests/test_context_graph.mjs`.

## Running

```sh
N=/path/to/node-24      # supported Node (package.json engines)
cd research
$N tests/test_source_project_unit_grade.mjs && $N tests/test_context_graph.mjs
$N benchmarks/source_project/prepare_linked.mjs ../.local/oss-linked-callable-v1 --per-app 14
$N benchmarks/source_project/normalize_cases.mjs ../.local/oss-linked-callable-v1 ../.local/oss-linked-callable-v1/normalized.jsonl
python benchmarks/source_project/run_linked.py --cases ../.local/oss-linked-callable-v1 \
  --output ../.local/source-project-experiments-v1/native/base-linked --label base-linked \
  --checkpoint base --condition linked --node $N
python benchmarks/source_project/report_linked.py --root ../.local/source-project-experiments-v1 --sets native stress

# Closed cases from the frozen callable benchmark, and cases from another wave
$N benchmarks/source_project/callable_to_linked.mjs ../.local/oss-callable-v1 ../.local/oss-closed-callable-v1
$N benchmarks/source_project/prepare_linked.mjs ../.local/oss-closed-native-v2 --wave oss-wave-v2 --closed --per-app 14

# Pre-registered pilot rules, inspection packet, bounded repair
python benchmarks/source_project/report_pilot.py --root ../.local/source-project-experiments-v1 \
  --sets closed native stress --candidates t1 --base base --output ../.local/source-project-experiments-v1/pilot-report.json
python benchmarks/source_project/inspection_packet.py --root ../.local/source-project-experiments-v1 --set native \
  --cases ../.local/oss-linked-callable-v1 --output ../.local/source-project-experiments-v1/packet-native.json
python benchmarks/source_project/run_repair_linked.py --cases ../.local/oss-linked-callable-v1 \
  --initial ../.local/source-project-experiments-v1/native/t1-linked \
  --output ../.local/source-project-experiments-v1/repair/native/t1-linked --label t1-repair-linked \
  --checkpoint URI --condition linked --node $N
```

Runs are fixed by a specification (case hash, grader dependency hashes, prompt,
condition, model, token cap, one attempt, no repair); a changed specification
requires a fresh output directory. Raw responses are written before grading.

## Limits

Program-level closures only: no cross-asset imports, async functions, generators or
receivers. Finite probes with a mutation-sensitivity requirement are not an
equivalence proof. Development apps only and few of them, so paired results are
screening evidence, not population estimates. Whole-project restoration by a model
needs a bounded subgraph controller (plan workstream C2) before it can be run.
Adapted training targets are verified for syntax, linkage and typecheck only; behavior
verification of targets is 0%, so a behavior failure of a trained model is a semantics
error the data could not have penalized. The sealed held-out split is not opened by any
tool here, and the pilot rules are screening thresholds on development apps, not release
evidence.
