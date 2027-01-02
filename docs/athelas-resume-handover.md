# Athelas-26B Published Closeout & Resume Handover (2027-01-02)

Athelas-26B training is cleanly parked at a published, verified production milestone (`v136`, Harness-15) to free up Tinker Account B capacity. Every published weight, safety anchor, ledger, sealed benchmark, and exact resume recipe is documented below so training (`v141+`) can be resumed seamlessly at any time.

---

## 1. Published Production Artifacts (`v136`, Harness-15)

| Artifact | Value |
|---|---|
| **Hugging Face Repo** | [`vitamin-browser/athelas-26b`](https://huggingface.co/vitamin-browser/athelas-26b) (published `2027-01-01T19:53:37Z`) |
| **Hugging Face Commit SHA** | `0729ac457fa1e4e39a83bdaa24732db37ac5e323` |
| **Adapter Weights SHA-256** | `8837c687d68d8a98b042d3640ac6e5f6c42b66dee71e450275f98627a4a9bb34` (`adapter_model.safetensors`, `2.97 GB`, rank 64 PEFT LoRA) |
| **Base Model** | `thinkingmachines/Inkling-2-Mini:peft:65536:free` |
| **Tinker Sampler (public)** | `tinker://0eb57ad5-6761-5373-ba65-3293f216d584:train:0/sampler_weights/athelas-v136-r64-h15-oss-closure-joint2s-step2` |
| **Tinker Training State (public)** | `tinker://0eb57ad5-6761-5373-ba65-3293f216d584:train:0/weights/athelas-v136-r64-h15-oss-closure-joint2s-step2-state` |
| **Prior Safety Anchor (`v133`, public)** | `tinker://c65524f8-b17d-51a1-8757-a85da2f6adfa:train:0/sampler_weights/athelas-v133-r64-h14-joint2s-step2` (`-state` also retained on Account B) |
| **Runtime Harness Commit** | `4055c3b` (Harness-15) |
| **Service Release Manifest** | `service/config/release_manifest.json` (updated to `v136`) |

---

## 2. Sealed Blind Lockbox v1 Aggregate Scoreboard

All numbers below are strictly from aggregate-only `blind_lockbox_aggregate.json` outputs (`30` deobf assets, `40` Architect cases):

| Candidate | Status | Deobf `vF1` | Deobf `soft_vF1` | `renameCov` | `propF1` | `STRICT` / Coll | Arch `mean_reward` | Arch `valid` | Arch `path_f1` | Arch `ARI` |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`v136` (H15)** | **Published Prod** | **37.29%** | **39.06%** | 90.19% | 11.33% | **100% / 0** | 0.3848 | 80.0% | **17.76%** | 32.73% |
| `v138` (H15) | Held back | 36.72% | 38.41% | 90.66% | 9.57% | 100% / 0 | 0.3379 | 75.0% | 15.39% | 27.18% |
| `v139` (H15) | Held back | 36.50% | 38.20% | 90.36% | 9.52% | 100% / 0 | **0.3860** | 80.0% | 17.20% | **35.89%** |
| `v140` (H15) | Held back | 36.55% | 38.29% | 90.25% | **13.18%** | 100% / 0 | 0.3636 | 77.5% | 17.47% | 34.44% |

**Diagnostic takeaway for `v141+`:** `v136` remains the strongest balanced production checkpoint (`vF1` / `soft_vF1` / `path_f1` records). `v139` showed `+3.16 pp` Architect `ARI` lift (`35.89%`) and `v140` showed `+1.85 pp` `propF1` lift (`13.18%`), both with small `vF1` softness (`-0.75 pp`). The highest-leverage next step when resuming is a fresh Harness-16 recipe that preserves `v136`'s `vF1` anchor (higher local-f1 weight / stronger KL or smaller LR) while incorporating `v140`'s Closure-ADVANCED property-mangling mix (`--closure-prop-fraction 0.50`) and `v139`'s OSS Arch split signals.

---

## 3. Preserved Local State on DGX (`mltick`)

All required data, ledgers, and sealed eval sets live under `/home/werg/sourcemedic/.local/`:
- **Cross-wave single-epoch seen ledger:** `.local/seen_r64_ledger.json` (updated through `wave140-v140-h15`)
- **Sealed Blind Lockbox v1:** `.local/blind-lockbox-v1` (NEVER inspect per-task traces/IDs/diffs — aggregate JSON only)
- **Public held-out suites:** `.local/wide-bench-corpus`, `.local/sourcemedic-architect-v1`, `.local/hard-compilers`
- **Reference run scripts:** `.local/run_wave140_and_train_v140.sh` and `.local/run_athelas_v140_h15_lockbox.sh`
- **Credentials & Venv:** Tinker Account B key at `~/tinker2`, HF token at `~/hf_tok`, Python venv `/home/werg/lm.exe/.venv-tinker/bin/python`, Node 24 at `~/.local/bin/node`.

---

## 4. Non-Negotiable Invariants Before Resuming (`v141+`)

1. **Always resume from published prod `v136`** (`0eb57ad5` `-state` and `-sampler` as `--init-state` and `--ref-sampler`) with `--fresh-optimizer`.
2. **100% real-world OSS data, strict single-epoch (`<= 1.00x`):** Always run `research/scripts/r64_seen_ledger.py audit --fail-on-overlap` before launching RL, and `record` consumed rows immediately after training.
3. **NEVER set `--arch-all-invalid-neg-adv < 0`:** Always keep `--arch-all-invalid-neg-adv 0.0` (negative values cause format collapse).
4. **Keep `--no-kl-on-arch-sft` and `cluster_mode=auto`.**
5. **Hard safety gate:** Never promote any checkpoint with `STRICT < 100%` or `collisions > 0`.
6. **Promotion order:** Set Tinker checkpoint `pub=True` -> update Hugging Face `README.md` FIRST -> detached `push-hf` to `vitamin-browser/athelas-26b` -> update `service/config/release_manifest.json` & `README.md` -> prune superseded Tinker checkpoints keeping only published prod + prior safety anchor (`v133`).

---

## 5. Exact Resume Command (`v141`)

```bash
cd /home/werg/sourcemedic
export TINKER_API_KEY="$(tr -d '\r\n ' < ~/tinker2)"
export PATH="/home/werg/lm.exe/.venv-tinker/bin:/home/werg/.local/bin:${PATH}"
export NODE_BIN="/home/werg/.local/bin/node"
export SOURCEMEDIC_NODE="/home/werg/.local/bin/node"

# 1. Harvest a fresh unseen real-OSS wave (adjust --search-start-page / --query-pack)
"$NODE_BIN" research/scripts/build_wave89_h10_pool.mjs \
  --out-dir .local/wave141-h16-raw --wave-tag wave141-h16 \
  --query-pack v3_frontier --buckets ts_lib,js_lib,prop_state,tsx_spa,jsx_spa \
  --search-sort stars --search-start-page 7 --search-pages 6 \
  --target-arch-repos 25 --min-spa-arch-repos 4 \
  --target-prop-repos 24 --max-prop-clusters-per-repo 8 \
  --closure-prop-every 2

# 2. Filter strictly unseen rows against .local/seen_r64_ledger.json and audit:
/home/werg/lm.exe/.venv-tinker/bin/python research/scripts/r64_seen_ledger.py audit \
  --fail-on-overlap \
  .local/wave141-v141-unseen/clean_train_arch_rl.jsonl \
  .local/wave141-v141-unseen/clean_train_arch_sft_anchor.jsonl \
  .local/wave141-v141-unseen/clean_train_cluster_prop_rl.jsonl

# 3. Train 2-step Joint-RL from published prod v136 (copy .local/run_wave140_and_train_v140.sh -> v141)
# 4. Run Gate 1a (80-item Arch) + Wide Bench (42 assets) -> Gate 5/5 Blind Lockbox v1
#    (copy .local/run_athelas_v140_h15_lockbox.sh -> v141)
```
