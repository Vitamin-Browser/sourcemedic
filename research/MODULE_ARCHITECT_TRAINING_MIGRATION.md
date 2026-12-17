# SourceMedic Training Migration: Module Architecture, Chunking & Naming (`sourcemedic.architect.v1`)

This document specifies the new **Phase-1 Module Architecture, Chunking & Naming** task added to SourceMedic so training agents can update SFT/RL datasets, graders, and Athelas training recipes.

> **Dataset Provenance:** Follow [research/AGENTS.md](./AGENTS.md) for all new waves. Check canonical upstream lineage against `data_smeagol_upstream_apps/DIVERSITY.md` before adding new OSS projects, and keep private benchmark originals/maps out of public artifacts.

---

## 1. What Changed in the Runtime

1. **Size-balanced deterministic partitioning** ([service/src/bundle_partitioner.mjs](../service/src/bundle_partitioner.mjs), [service/src/module_architect.mjs](../service/src/module_architect.mjs)):
   - `rebalanceModuleGroups()` splits oversized clusters (`> 24` units or `> 22 KB` / ~600 lines) into manageable contiguous modules and merges tiny 1-function shards (`< 2` units and `< 1.4 KB` with no exports) into adjacent neighbors.
   - `defaultModulePath()` now filters generic stop-tokens (`http`, `click`, `class`, `style`, `window`, `document`, etc.), ranks domain tokens by frequency, emits `.js` (matching input asset extension rather than hardcoded `.ts`), and namespaces cleanly under `src/<bundleStem>/...`.
2. **Phase-1 Module Architect LLM Task** (`ARCHITECT_SCHEMA_VERSION = 'sourcemedic.architect.v1'` in [service/src/module_architect.mjs](../service/src/module_architect.mjs)):
   - Runs **once per multi-module bundle** right after `structural-prepare` (before per-cluster identifier renaming) AND powers the fast `POST /v1/skeleton` endpoint ([service/src/map_service.mjs](../service/src/map_service.mjs), [service/scripts/server.mjs](../service/scripts/server.mjs), `client.skeleton()` in [index.js](../index.js)).
   - Input: compact per-module summaries (module ID, unit count, char count, exports, top strings, latent types, DOM event triggers, and sample unit signatures — **no full code bodies**).
   - Output: strict JSON matching `ARCHITECT_RESPONSE_SCHEMA`:
     ```json
     {
       "rename": {
         "mod_0": {
           "path": "src/player/playback-controls.js",
           "summary": "Controls video playback state, seeking, and caption tracks."
         }
       },
       "merge": [["mod_0", "mod_1"]],
       "split": [
         {
           "mod_id": "mod_4",
           "groups": [
             { "path": "src/feed/home-grid.js", "summary": "Renders homepage recommendation grid.", "unit_ids": ["u12", "u13"] },
             { "path": "src/feed/shorts-shelf.js", "summary": "Renders Shorts shelf items.", "unit_ids": ["u14", "u15"] }
           ]
         }
       ]
     }
     ```
3. **Preserved Split Workspace Modules + Exact Byte-Slots** ([service/src/ast_rpc_daemon.mjs](../service/src/ast_rpc_daemon.mjs)):
   - `finishAssembly()` now preserves clean, parseable split module files in `result.modules` (with `path`, `summary`, `code`, `lineCount`, `charCount`, `parentAsset`, and `slots: [{ unitId, name, start, end, displayStart, displayEnd }]`) even for IIFE/Webpack/Closure bundles, while keeping `source_map.sourcesContent` 100% closure-sound and executable.
   - Sliverback writes these split modules exclusively into `src/` (keeping raw captures in `dist/`) and uses the symbol table + slots to splice destructive edits back into the live shipped bundle.

---

## 2. Canonical Prompt & Schema Contract (Use Verbatim in Training)

Always import directly from `service/src/module_architect.mjs` (never fork the prompt strings):

- `ARCHITECT_SYSTEM_PROMPT`
- `ARCHITECT_RESPONSE_SCHEMA`
- `buildArchitectMessages(modules, { filename, pageUrl, domSummary, bundleStem, ext })`
- `sanitizeModulePath(rawPath, { ext, bundleStem, fallbackName, usedPaths })`

---

## 3. Generating SFT & RL Training Data

For every fresh OSS bundle with a private ground-truth Source Map v3 (`sources`, `sourcesContent`):

1. **Run `structural-skeleton` (with `architect: false`)** on the compiled bundle to get the exact deterministic pre-architect partitions (`modules`, `unitIds`, `exports`, `strings`, `domTriggers`, `sampleUnits`, `slots`).
2. **Align each `unitId` to its true original source file** via the private source map (`shipped_start`/`shipped_end` → `originalPositionFor` → ground-truth relative file path `gtPath`).
3. **Construct the ground-truth architect plan:**
   - **Splits:** If a single deterministic `mod_k` spans >= 2 distinct ground-truth files with >= 2 units each (and splitting keeps each group cleanly sized), emit a `split` entry grouping `unit_ids` by `gtPath`.
   - **Merges:** If two adjacent deterministic modules map to the exact same `gtPath` (and combined size stays <= `24` units / `22 KB`), emit `merge: [[keepId, dropId]]`.
   - **Renames + Summaries:** Normalize each `gtPath` into `src/<area>/<name>.<ext>` via `sanitizeModulePath` (kebab-case, 2–3 segments, libraries under `src/vendor/...`), and generate a crisp 1-sentence ground-truth module summary (derived from the original source file's docblock/exports/role).
4. **Emit training rows** in standard chat format:
   - `messages`: `[...buildArchitectMessages(modules, meta), { role: 'assistant', content: JSON.stringify(gtPlan) }]`
   - Record `schema_version: 'sourcemedic.architect.v1'` and provenance metadata per `research/AGENTS.md`.

---

## 4. Grading & RL Reward Shaping

When training Athelas with GRPO / RL on `sourcemedic.architect.v1`, combine four deterministic/verifiable signals:

1. **Schema & Structural Validity (gate, binary `0` if violated):**
   - Valid JSON matching `ARCHITECT_RESPONSE_SCHEMA`.
   - All referenced `mod_id` and `unit_ids` exist; zero dropped units; zero duplicate or traversal paths after `sanitizeModulePath`; exact extension fidelity (`.js` for JS bundles).
2. **Partition Quality (`0.40` weight):**
   - Evaluate post-merge/post-split unit grouping against ground-truth source files using `evaluatePartitionMetrics()` in `service/src/bundle_partitioner.mjs`: **Adjusted Rand Index (ARI)** + **V-measure** (`0.5 * ARI + 0.5 * V`).
3. **File Path & Domain Naming Quality (`0.35` weight):**
   - Token-level F1 / semantic similarity between predicted `src/<dir>/<file>` segments and ground-truth relative source paths (after splitting camelCase/kebab-case).
   - Hard penalty (`-0.25`) for generic placeholder names (`module_0`, `part-1`, `misc`, `utils_2`, `http_0`) when domain tokens/exports/DOM triggers were present in the input summary.
4. **Size Balance & Editability (`0.25` weight):**
   - Fraction of non-library modules within manageable editing bounds (`2..24` units and `1.4 KB..22 KB` / ~40–600 lines).
   - Penalize monolith collapse (1 mega-module when ground truth had >= 3 files) and shard explosion (> 30% single-function modules).

---

## 5. Recipe Integration Checklist

- [ ] Add `sourcemedic.architect.v1` rows as ~10–15% of the SFT mix alongside existing `cluster_restore` / `rename_manifest` rows (preserving exact `test_prompt_parity.mjs` parity for cluster prompts!).
- [ ] Add a `module_architect` environment to the RL suite optimizing the composite reward above.
- [ ] Verify the trained checkpoint jointly on:
  1. `POST /v1/skeleton` (`architect: true`) latency (< 2s) and ARI / path-token F1 on held-out OSS bundles.
  2. Full `POST /v1/map` end-to-end recovery ensuring `result.modules` emits clean multi-file `src/` modules AND `source_map` passes verification + runtime parity.
- [ ] Update `service/config/athelas-compatibility.json` and run `scripts/sync_sourcemedic.py` in `vitamin` once verified.
