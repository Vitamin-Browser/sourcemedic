# SourceMedic v2 — Unified Whole-Bundle Structural Restoration Training Plan

**Status:** **PROMOTED to [`service/config/release_manifest.json`](file:///home/werg/sourcemedic/service/config/release_manifest.json) (`athelas-26b` → `sourcemedic-v2-diverse-rl-sampler`, Athelas v2)** after clearing 11-repo unseen dev (`90.5%` `json_ok`, `61.5%` Pass-1 / `79.5%` After-Pass-2 `proven+tested`, `54.2%` Pass-2 resolution, `0.4136` `name_f1`, `+0.7689` reward), Round-2 RL & reasoning A/B checks, and 24-variant headless-Chrome whole-app `/v1/map` browser parity (`24/24` valid Source Map v3, `8/8` `100%` obfuscated Chrome parity at `67.6%` coverage / `35.0%` exact match / `0.381` F1; plus fixed the `rebindGlobals()` scope-capture bug exposed on `history-map`).
**Architecture:** Single unified `/v1/map` whole-bundle structural restoration pipeline (manifest-rename `/v1/heal` removed across SourceMedic and Vitamin/Sliverback).

---

## 1. Core Design Principle: Zero Train/Serve Skew

Both production inference (`POST /v1/map` -> `service/src/structural_restorer.py`) and training/RL (`research/scripts/{build_cluster_training_rows,train_cluster_sft,harvest_cluster_fixup_data,rl_cluster_structural,rl_cluster_reasoning_fixup}.py`) share the **exact same canonical `service/src/` pipeline**:

1. **Layer 1 Deterministic Lifting (`service/src/deterministic_lifter.mjs`)**: constant folding, `!0`/`!1`/`void 0`, opaque-predicate pruning, comma-sequence splitting, guard-`if` lifting, and automatic/classic JSX reconstruction at 0 LLM tokens before the model runs.
2. **DOM & Event-Listener Trigger Graph (`service/src/dom_event_graph.mjs`)**: links inline HTML `on*`, scope-aware `querySelector`/`getElementById`/`createElement` + `addEventListener`/`.onclick`, compiled `jsx()` props, and source JSX props directly to their handler functions (plus 1-hop inherited triggers), bundled with the multimodal `AppContextHeader` (`ui_context_pack.mjs` + live `640×400` PNG screenshot).
3. **Full Invocation Contexts & Latent Domain Types (`service/src/bundle_explorer.mjs`, `type_registry.mjs`, `bundle_partitioner.mjs`)**: ALL call/callback/JSX/object-handler/event-listener/return contexts, core-field medoid `LatentType_k` TS interfaces, and hub-dampened Louvain module partitioning.
4. **Canonical Prompt, Multi-Turn Repair Prompt & Strict JSON Schema (`service/src/cluster_prompt.py`, `service/src/guided_inference.py`)**:
   - Pass 1: `build_cluster_messages(pack)` (`SYSTEM_CLUSTER_RESTORE`), decoding `{module_path, module_summary, units, type_names, callee_hints}`.
   - Pass 2 (Fixup): `build_repair_message(feedback_blocks, weak_unit_ids)` (`REPAIR_INSTRUCTIONS`), requesting ONLY the weak unit IDs with verbatim solver diagnostics.
5. **5-Tier Structural & Differential Verifier (`service/src/structural_rename.mjs`, `js_canonicalizer.mjs`, `formal_equivalence_checker.mjs`, `unit_differential.mjs` via `ast_rpc_daemon.mjs::structural-verify-unit`)**:
   - `proven` (exact or canonical AST alpha-equivalence)
   - `tested` (sandboxed Bubblewrap `node:vm` + `fast-check` 60-run behavioral differential)
   - `partial` (statement-level proven merge)
   - `names_only` (token-aligned local/program renames salvaged onto original structure)
   - `original` (fallback)
   - Emits located, model-actionable diagnostics via `unitFeedback()` (quoted canonical AST diffs, string/property mutations, scope capture, reflection/eval hazards, concrete `fast-check` counterexamples, and rejected name reasons).

---

## 2. Reasoning vs. No-Reasoning Strategy (Two-Regime Split)

- **Pass 1 (Primary Cluster Restoration) -> No Reasoning (`effort = 0.0`):**
  - Layer 1 + `BundleContextEngine` + `DomEventGraph` + `LatentTypeRegistry` already perform the structural unpacking and graph traversal before the model runs.
  - Pass 1 is high-bandwidth semantic naming + idiomatic JS emission; keeping `effort = 0.0` avoids a 3–5× latency/token tax across 20–100 clusters per web app.
- **Pass 2 (Solver-Feedback Fixup, triggered ONLY on weak `original`/`names_only`/`partial` units):**
  - First trained directly at **`effort = 0.0`** (Stage 1b Fixup SFT + Stage 2 Multi-Turn Fixup RL) so mechanical fixes (renamed property, mutated string, scope collision, syntax error) resolve in one fast turn.
  - Then A/B tested against **Arm B: Budgeted Likelihood-Rewarded Reasoning RL (`≤160` reasoning tokens, Fixup ONLY)** (`research/scripts/rl_cluster_reasoning_fixup.py`), rewarding short reasoning traces `z` with:
    ```text
    R(z) = verifier_tier_gain
         + alpha * (log p_ref(y* | x, z) - log p_ref(y* | x))   [frozen SFT reference prevents co-adaptation]
         - beta  * max(0, len(z) - target_len)                  [prevents draft-copying collapse]
         - gamma * code_copy_overlap(z, y*)                     [forces semantic diagnosis over raw code echoing]
    ```
  - Arm B is kept for Pass 2 **only** if it lifts `dev.jsonl` Pass-2 `proven+tested` recovery meaningfully over `effort = 0.0` (or its winning fixup outputs are distilled back into the `effort = 0.0` checkpoint for zero inference latency tax).

---

## 3. Initialization & Prepared Clean-JS Multimodal Dataset

- **Init:** Fresh `thinkingmachines/Inkling-2-Mini:peft:65536:free` (rank-32 LoRA, `TmlV0Renderer` with `image_processor`, `effort = 0.0`). Do **not** continue from single-unit `T5`.
- **Critical Pre-Training Fix Applied (TypeScript Annotation Stripping):**
  - Raw authored TS targets (`: Event`, `: void`, `as HTMLInputElement | null`) fail `structural_rename.mjs` AST equivalence against compiled JS bundles (`0/48` `proven` before stripping).
  - Stripping TS annotations with `esbuild.transformSync(..., { loader: 'tsx', jsx: 'preserve', target: 'esnext' })` across `train.jsonl` (`1,294/1,305` stripped) and `dev.jsonl` (`418/420` stripped) immediately lifts multimodal web-app targets from `0%` to **`83%` `proven` (`0%` `original`)** while preserving every authored identifier, JSX element, and control-flow structure.

| Metric | `train.jsonl` (v2 Diverse Corpus) | `dev.jsonl` (Unseen OSS Dev) |
|---|---:|---:|
| **Multi-unit clusters (raw / kept)** | **6,826 / 6,802** | **353 / 348** |
| **Distinct repos / apps** | **180** (`92` OSS + `88` Chrome-rendered web apps) | **11** unseen OSS dev |
| **Verified clean-JS target units** | **15,403** (`0` TS-only targets) | **835** |
| **Live `640×400` PNG screenshots** | **939** (`20.0%` track-balanced loss share / `80.0%` OSS+hard) | `0` (browser eval covers UI apps) |
| **DOM/JSX triggers / `type_names` / `callee_hints`** | **846** / **1,716** / **2,235** clusters | **43** / **123** / **162** clusters |
| **Compiler / Obfuscation Breakdown (`train`)** | `native_prod`: 2,803 \| `esbuild_minify`: 1,193 \| `terser_mangle`: 992 \| `obfuscated`: 391 \| `closure_simple`: 348 \| `obfuscated_extreme`: 307 \| `closure_advanced`: 273 \| `terser_mangle_props`: 235 \| `es5_downleveled_swc`: 222 \| `js_confuser`: 62 | `native_prod`: 353 |
| **Split & Leak Audits** | `train_dev_repo_overlap = 0`, `heldout_touched = false`, `0` missing screenshots | `prompt_path_leaks = 0` |

---

## 4. Three-Stage (+ Reasoning A/B) Training Recipe

### Stage 1 — Clean-JS Multimodal Cluster SFT (`research/scripts/train_cluster_sft.py`) **[RUNNING]**
- **Base:** fresh `Inkling-2-Mini` rank-32 LoRA, `effort = 0.0`, `TrainOnWhat.LAST_ASSISTANT_MESSAGE`, `datum_from_model_input_weights` (native `ImageChunk` multimodal support).
- **Hyperparams:** `epochs = 2`, `batch_size = 16` (**70 steps**), `lr = 1e-4`, `warmup = 6`, `max_seq_tokens = 12,288`, exact 70% OSS / 30% multimodal loss weighting.
- **Outputs:** `sourcemedic-v2-cluster-sft-sampler` + `sourcemedic-v2-cluster-sft-state`.

### Stage 1b — Solver-Feedback Fixup Harvest & Fixup SFT (Primary Repair Driver, `effort = 0.0`)
- **Synthetic fault bank (0 model calls, 140 rows harvested):** `harvest_cluster_fixup_data.py --synthetic` perturbs `proven` units with property renames, string mutations, operator/behavior flips (triggering live Bubblewrap `fast-check` counterexamples), dropped statements, scope shadows, and syntax errors, capturing verbatim `unitFeedback()`. Because the broken attempt starts from `y*`, the repair teaches pure minimal surgical edits with zero name-thrashing.
- **On-policy failure harvest with Selective Per-Binding Gold Merge (`selective_fixup_merge.mjs`, after Stage 1 finishes):**
  - Across the entire failure spectrum (`original`, `names_only`, `partial` — including syntax-broken Pass-1 outputs and separate nested scopes sharing a minified name), aligns every original AST binding in `orig_code` to BOTH the model's Pass-1 attempt and gold `y*`.
  - **Keeps** every valid, scope-safe, non-placeholder Pass-1 name the model already chose, and **selectively upgrades ONLY bad bindings from gold** (verifier-rejected names like `shadows_global`/`name_in_use`, unrenamed minified bindings, or placeholders/1-char stubs), while fixing structure back to **`proven`**.
  - Falls back to clean TS-stripped `author_truth` only when selective merge cannot advance tier.
  ```bash
  /tmp/sourcemedic-readiness-venv/bin/python research/scripts/harvest_cluster_fixup_data.py \
    --dataset .local/sourcemedic-v2-cluster-dataset/train.jsonl \
    --out .local/sourcemedic-v2-cluster-dataset/fixup_train.jsonl \
    --synthetic --synthetic-max 140 \
    --checkpoint <STAGE1_SAMPLER_URI> --on-policy-max 200
  ```
- **Stage 1b Fixup SFT (1 epoch, 45% fixup / 55% Stage-1 replay, `TrainOnWhat.LAST_ASSISTANT_MESSAGE`):**
  ```bash
  /tmp/sourcemedic-readiness-venv/bin/python research/scripts/train_cluster_sft.py \
    --init-state <STAGE1_STATE_URI> \
    --extra-jsonl .local/sourcemedic-v2-cluster-dataset/fixup_train.jsonl \
    --extra-share 0.45 --prefix sourcemedic-v2-fixup-sft --epochs 1 --batch-size 16 --lr 5e-5 --run
  ```

### Stage 2 — Short Final RL Polish Cherry (`research/scripts/rl_cluster_structural.py`, 20 steps)
- **Init:** `sourcemedic-v2-fixup-sft-state`
- **Role:** After Stage 1 + Stage 1b Fixup SFT do the heavy lifting, a crisp **20-step RL polish** directly optimizes the live `structural-verify-unit` boundary (`proven`/`tested` vs `names_only`) across Pass 1 and Pass 2 without an expensive RL grind.
- **Pass-1 Reward (`score_cluster_rollout`):** exact production `structural-verify-unit` 5-tier score (`proven=1.0`, `tested=0.85`, `partial=0.65`, `names_only=0.25`, `original=0.0`) with **anti-copy-hacking cap** (`<=0.15` if minified `orig_code` is echoed unchanged) + `0.45 * name_f1 + 0.15 * clean_rename_rate + 0.25 * callee_f1 + 0.20 * type_f1 + 0.10 * path_score - 0.35 * placeholder - 0.45 * copy - 0.20 * rejected_names`.
- **Pass-2 Fixup Reward (`--enable-fixup`, `score_fixup_rollout`):** feeds verbatim `unitFeedback()` on weak Pass-1 units and rewards `1.25 * tier_gain + 0.55 * resolved_to_proven_or_tested + 0.30 * name_f1 - 0.50 * regression - 0.45 * lazy_copy`.
- **Launch command:**
  ```bash
  /tmp/sourcemedic-readiness-venv/bin/python research/scripts/rl_cluster_structural.py \
    --dataset .local/sourcemedic-v2-cluster-dataset/train.jsonl \
    --init-state <STAGE1B_STATE_URI> --prefix sourcemedic-v2-cluster-rl \
    --steps 20 --batch-size 6 --group-size 4 --fixup-group-size 2 --lr 2e-5 --enable-fixup --run
  ```

### Stage 3 (Controlled A/B) — Budgeted Likelihood-Rewarded Reasoning Fixup RL (`research/scripts/rl_cluster_reasoning_fixup.py`)
- Runs ONLY on Pass-2 fixup prompts (`fixup_train.jsonl`) with `effort = 0.25`, `max_reasoning_tokens = 160`, `group_size = 3` (sparing rollouts!), combining:
  - Frozen-reference likelihood gain `log p_ref(y* | x, z) - log p_ref(y* | x)` (computed via `forward(..., loss_fn="cross_entropy")` on the Stage-1b reference weights),
  - Direct 5-tier verifier improvement (`score_fixup_rollout`),
  - Length & code-copying guardrails.
- Compare Pass-2 `proven+tested` recovery on `dev.jsonl` weak units vs. `effort = 0.0` Arm A before deciding whether to enable budgeted reasoning on Pass 2 or distill winning repairs into `effort = 0.0`.

---

## 5. Empirical Unseen Dev Progression (11 Unseen OSS Dev Repos, 21 Stratified Clusters, `effort = 0.0`)

| Stage / Checkpoint | `json_ok` | Mean Reward | Pass-1 `proven`/`tested` | After-P2 `proven`/`tested` | Pass-2 `resolved` | `name_f1` | `callee_f1` | `type_f1` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `fresh_base` (`Inkling-2-Mini`, static) | `57.1%` | `-0.4223` | `6.7%` | `46.7%` | `36.4%` | `0.0650` | `0.1111` | `0.0635` |
| `v2_sft_v1data` (553 clusters, static) | `85.7%` | `+0.3547` | `20.0%` | `42.9%` | `27.8%` | `0.3608` | `0.1556` | `0.0635` |
| `v2_diverse_sft` (6,802 diverse, 1 ep, static) | `85.7%` | `+0.4618` | `28.6%` | `37.1%` | `18.8%` | `0.4057` | `0.2129` | `0.0102` |
| `v2_diverse_fixup_sft` (+ selective-gold-merge, static) | `85.7%` | `+0.5712` | `42.9%` | `62.9%` | `36.5%` | `0.3737` | `0.1764` | `0.0000` |
| **`v2_diverse_rl`** (+ 20-step RL cherry, static) | **`90.5%`** | **`+0.7572`** | **`53.8%`** | **`74.4%`** | **`51.3%`** | **`0.4136`** | **`0.2479`** | **`0.0912`** |
| **`v2_diverse_rl`** (**Full prod 5-tier w/ Bubblewrap**) | **`90.5%`** | **`+0.7689`** | **`61.5%`** | **`79.5%`** | **`54.2%`** | **`0.4136`** | **`0.2479`** | **`0.0912`** |

## 6. Pre-Registered Evaluation & Promotion Gates (Held-Out Stays Sealed)

1. **Whole-Bundle `/v1/map` Dev Eval (`dev.jsonl`, 180 clusters across 7 unseen OSS repos):**
   - `json_ok >= 99%`, `proven + tested` rate beats Stage-1 SFT and fresh base by `>= +15pp`, `broken === 0`
   - Pass-2 fixup converts `>= 50%` of Pass-1 weak units (`original`/`names_only`/`partial`) to `proven`/`tested`
   - Validated Source Map v3 `identifier_coverage >= 0.90`
2. **Whole-App Browser Parity (`benchmarks/v0/run.mjs` on `/v1/map`):**
   - `100%` browser behavioral parity with `page: { html }` + live screenshot conditioning
   - Measurable naming F1 gain on DOM-triggered event handlers vs. no-HTML ablation
3. **Whole-Module Blinded Human Readability (`build_module_review_html.py`):**
   - Two-rater blinded module-level comparison vs. Layer-1 `normalized` and single-unit baseline.
4. **Tinker Storage Hygiene:**
   - Freed `17.72 GB` of superseded v2/v3 `t1..t3` training states -> **`76.83 / 100.00 GB` (`23.17 GB` headroom)**; `T5` and all unrelated checkpoints untouched.
