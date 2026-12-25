#!/usr/bin/env python3
"""Wave-88 Policy-Solvability Filter, Disjoint RL/SFT-Anchor Assembler, and Strict Auditor.

Steps:
  1. Merge raw shards (`raw_wave88*.jsonl`), enforce strict structural/clue/zero-barrel/zero-ts
     invariants, and audit 0% overlap against `eval_forbidden` + `.local/seen_r64_ledger.json`.
  2. Sample k=4 rollouts at temp=0.75 per candidate row with prod `v70-s16` on Account A (0 GB, read-only)
     and grade every rollout with `research/scripts/architect_grader.mjs`. Resumable via cache JSONL.
  3. Filter out permanently unclueable (`0/4` valid & `path_f1 < 0.15`) rows, preserve Goldilocks
     contrast rows (especially `1/4..3/4` valid TS-to-JS `.ts`-slip & split-contrast rows), and
     select:
       - `train_arch_rl.jsonl` (~180-240 rows, strictly >= 0.78 baseline_valid, >= 0.25 baseline_path_f1)
       - `train_arch_sft_anchor.jsonl` (~40-60 rows from strictly DISJOINT repos)
       - `manifest.json` (full audit + exact repo list + v70-s16 baseline metrics)
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import datetime as dt
import json
import math
import os
from pathlib import Path
import random
import re
import sys
import time
from typing import Any

REPO_ROOT = Path("/home/werg/sourcemedic")
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

import r64_seen_ledger as r64  # noqa: E402
from eval_architect import grade_batch  # noqa: E402

DEFAULT_OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave88-arch"
DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"
DEFAULT_V70_SAMPLER = "tinker://320dedcb-d4bf-530b-b41d-1bde02628484:train:0/sampler_weights/athelas-v70-r64-cleanjs-v66recipe-54b0de5-step16"

BAD_EXT_RE = re.compile(r"\.(?:ts|tsx|mts|cts|jsx)(?:$|\b)", re.I)
BAD_WRAPPER_RE = re.compile(r"(?:^|/)(?:pkg|package|work|tmp)/", re.I)
FORBIDDEN_BARREL_RE = re.compile(r"__sm_all|__sm_barrel", re.I)

TASK_WEIGHTS = {
    "architect_v1": 0.35,
    "architect_v1_perturbed_merge": 0.30,
    "architect_v1_perturbed_split": 0.25,
    "subsystem_stage_a": 0.10,
}


def load_account_a_key() -> None:
    if os.environ.get("TINKER_API_KEY"):
        return
    p = Path("/home/werg/tinker")
    os.environ["TINKER_API_KEY"] = p.read_text(encoding="utf-8").strip()


def prompt_hash(row: dict[str, Any]) -> str:
    return r64.compute_prompt_hash(row)


def verify_row_invariants(row: dict[str, Any]) -> tuple[bool, str]:
    pmsgs = row.get("prompt_messages") or []
    user_txt = ""
    for m in pmsgs:
        if m.get("role") == "user":
            user_txt = str(m.get("content") or "")
    if not user_txt:
        return False, "empty_user_prompt"
    if FORBIDDEN_BARREL_RE.search(user_txt):
        return False, "sm_all_in_prompt"
    pbytes = sum(len(str(m.get("content") or "").encode("utf-8")) for m in pmsgs)
    if pbytes > 22_000:
        return False, f"prompt_bytes:{pbytes}"

    tgt = str(row.get("assistant_target") or json.dumps(row.get("gt_plan") or {}))
    if len(tgt) > 4_200:
        return False, f"target_chars:{len(tgt)}"
    if FORBIDDEN_BARREL_RE.search(tgt):
        return False, "sm_all_in_target"
    if BAD_EXT_RE.search(tgt):
        return False, "bad_ext_in_target"

    gt_plan = row.get("gt_plan") or {}
    for v in (gt_plan.get("rename") or {}).values():
        p = str((v or {}).get("path") or "")
        if BAD_EXT_RE.search(p) or BAD_WRAPPER_RE.search(p) or not p.endswith(".js"):
            return False, f"bad_rename_path:{p}"
    for sp in (gt_plan.get("split") or []):
        for g in (sp.get("groups") or []):
            p = str((g or {}).get("path") or "")
            if BAD_EXT_RE.search(p) or BAD_WRAPPER_RE.search(p) or not p.endswith(".js"):
                return False, f"bad_split_path:{p}"
    for v in (gt_plan.get("subsystems") or {}).values():
        d = str((v or {}).get("dir") or "")
        if BAD_WRAPPER_RE.search(d) or not d.startswith("src/"):
            return False, f"bad_sub_dir:{d}"

    for p in (row.get("unit_gt_paths") or {}).values():
        if isinstance(p, str) and (BAD_EXT_RE.search(p) or BAD_WRAPPER_RE.search(p)):
            return False, f"bad_unit_gt:{p}"

    task = str(row.get("task") or "")
    nonlib = int(row.get("nonlib_mod_count") or 0)
    if nonlib < 3 or nonlib > 16:
        return False, f"nonlib_oob:{nonlib}"
    gt_files = int(row.get("real_gt_module_count") or 0)
    if gt_files < 3 or gt_files > 20:
        return False, f"gt_files_oob:{gt_files}"
    gt_dirs = len(row.get("distinct_gt_dirs") or [])
    if gt_dirs < 2 or gt_dirs > 6:
        return False, f"gt_dirs_oob:{gt_dirs}"
    clue_ratio = float(row.get("clue_ratio") or 0.0)
    if clue_ratio < 0.50:
        return False, f"clue_ratio:{clue_ratio}"

    g = row.get("gt_grade") or {}
    if not g.get("valid"):
        return False, "gt_invalid"
    min_r = 0.78 if task == "architect_v1" else 0.85
    if float(g.get("reward") or 0.0) < min_r:
        return False, f"gt_reward_low:{g.get('reward')}"
    if task in ("architect_v1_perturbed_merge", "architect_v1_perturbed_split"):
        if float(g.get("delta_partition") or 0.0) < 0.05:
            return False, f"delta_part_low:{g.get('delta_partition')}"
    return True, "ok"


def sample_solvability(
    rows: list[dict[str, Any]],
    cache_path: Path,
    *,
    checkpoint: str,
    model: str,
    k: int,
    temperature: float,
    max_tokens: int,
    batch_size: int,
) -> dict[str, dict[str, Any]]:
    cache: dict[str, dict[str, Any]] = {}
    if cache_path.is_file():
        for line in cache_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
                if rec.get("prompt_hash"):
                    cache[rec["prompt_hash"]] = rec
            except Exception:
                pass

    todo = [r for r in rows if prompt_hash(r) not in cache]
    print(f"[w88-filter] Solvability sampling: total={len(rows)}, cached={len(cache)}, todo={len(todo)} (k={k}, temp={temperature})", flush=True)
    if not todo:
        return cache

    load_account_a_key()
    import tinker
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    svc = tinker.ServiceClient()
    tokenizer = get_tokenizer(model)
    renderer = get_renderer("tml_v0", tokenizer)
    sampler = svc.create_sampling_client(model_path=checkpoint)
    if hasattr(sampler, "result"):
        sampler = sampler.result(timeout=300.0)
    stop_seqs = renderer.get_stop_sequences()
    params = tinker.SamplingParams(max_tokens=max_tokens, temperature=temperature, stop=stop_seqs)

    with cache_path.open("a", encoding="utf-8") as cfh:
        for start in range(0, len(todo), batch_size):
            batch = todo[start : start + batch_size]
            t0 = time.monotonic()
            futs = []
            for r in batch:
                pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
                mi = renderer.build_generation_prompt(pmsgs, effort=0.0)
                futs.append(sampler.sample(prompt=mi, num_samples=k, sampling_params=params))

            grade_inputs = []
            for r, fut in zip(batch, futs):
                resp = fut.result(timeout=240)
                texts = []
                for seq in (resp.sequences or []):
                    toks = list(seq.tokens)
                    parsed_msg, _ = renderer.parse_response(toks)
                    content = parsed_msg.get("content", "")
                    if isinstance(content, list):
                        text = "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                    else:
                        text = str(content or "")
                    texts.append(text)
                while len(texts) < k:
                    texts.append("")
                for txt in texts:
                    grade_inputs.append({
                        "task": r.get("task"),
                        "raw_plan": txt,
                        "pre_modules": r.get("pre_modules") or [],
                        "unit_gt_paths": r.get("unit_gt_paths") or {},
                        "ext": r.get("ext") or ".js",
                        "bundle_stem": r.get("bundle_stem") or "",
                        "sub_gt_dirs": r.get("sub_gt_dirs") or {},
                    })

            grades = grade_batch(grade_inputs)
            dt_s = time.monotonic() - t0
            for idx, r in enumerate(batch):
                gs = grades[idx * k : (idx + 1) * k]
                ph = prompt_hash(r)
                valid_k = sum(1 for g in gs if g.get("valid"))
                rewards = [float(g.get("reward", 0.0)) for g in gs]
                mean_r = sum(rewards) / max(1, len(rewards))
                std_r = math.sqrt(sum((x - mean_r) ** 2 for x in rewards) / max(1, len(rewards)))
                is_stage_a = r.get("task") == "subsystem_stage_a"
                path_f1s = [float(g.get("dir_f1", 0.0) if is_stage_a else g.get("path_f1", 0.0)) for g in gs]
                mean_pf1 = sum(path_f1s) / max(1, len(path_f1s))
                valid_pf1s = [float(g.get("dir_f1", 0.0) if is_stage_a else g.get("path_f1", 0.0)) for g in gs if g.get("valid")]
                mean_valid_pf1 = sum(valid_pf1s) / len(valid_pf1s) if valid_pf1s else 0.0

                reasons = Counter(str(g.get("reason") or "unknown") for g in gs if not g.get("valid"))
                ts_slip_k = sum(1 for g in gs if "wrong_extension" in str(g.get("reason") or ""))
                split_err_k = sum(1 for g in gs if "split" in str(g.get("reason") or "") and not g.get("valid"))

                rec = {
                    "prompt_hash": ph,
                    "repo": r.get("repo"),
                    "source_repo": r.get("source_repo"),
                    "task": r.get("task"),
                    "bucket": r.get("bucket"),
                    "bundler": r.get("bundler"),
                    "ts_authored_js_bundle": bool(r.get("ts_authored_js_bundle")),
                    "k": k,
                    "valid_k": valid_k,
                    "valid_rate": round(valid_k / max(1, k), 4),
                    "mean_reward": round(mean_r, 4),
                    "reward_std": round(std_r, 4),
                    "mean_path_f1": round(mean_pf1, 4),
                    "mean_valid_path_f1": round(mean_valid_pf1, 4),
                    "ts_slip_k": ts_slip_k,
                    "split_err_k": split_err_k,
                    "fail_reasons": dict(reasons),
                    "rollout_rewards": [round(x, 4) for x in rewards],
                }
                cache[ph] = rec
                cfh.write(json.dumps(rec) + "\n")
            cfh.flush()
            done_n = min(start + batch_size, len(todo))
            print(f"  sampled {done_n}/{len(todo)} ({dt_s:.1f}s)", flush=True)

    return cache


def summarize_pool(rows: list[dict[str, Any]], solv: dict[str, dict[str, Any]]) -> dict[str, Any]:
    n = len(rows)
    if n == 0:
        return {"rows": 0}
    stats = [solv[prompt_hash(r)] for r in rows]
    arch_pairs = [(r, solv[prompt_hash(r)]) for r in rows if r.get("task") != "subsystem_stage_a"]
    stage_a_pairs = [(r, solv[prompt_hash(r)]) for r in rows if r.get("task") == "subsystem_stage_a"]

    def _agg(pairs: list[tuple[dict[str, Any], dict[str, Any]]]) -> dict[str, Any]:
        if not pairs:
            return {"n": 0}
        m = len(pairs)
        return {
            "n": m,
            "share_pct": round(100.0 * m / n, 2),
            "baseline_valid": round(sum(s["valid_rate"] for _, s in pairs) / m, 4),
            "baseline_reward": round(sum(s["mean_reward"] for _, s in pairs) / m, 4),
            "baseline_path_f1": round(sum(s["mean_path_f1"] for _, s in pairs) / m, 4),
            "goldilocks_1_to_3_valid": sum(1 for _, s in pairs if 1 <= s["valid_k"] <= 3),
            "ts_slip_contrast_rows": sum(1 for _, s in pairs if s["ts_slip_k"] > 0 and s["valid_k"] > 0),
            "invalid_split_contrast_rows": sum(1 for _, s in pairs if s["split_err_k"] > 0 and s["valid_k"] > 0),
        }

    by_task = defaultdict(list)
    by_bucket = defaultdict(list)
    for r, s in zip(rows, stats):
        by_task[str(r.get("task"))].append((r, s))
        by_bucket[str(r.get("bucket") or r.get("arch_kind"))].append((r, s))

    return {
        "rows": n,
        "unique_repos": len({r.get("source_repo") or r.get("repo") for r in rows}),
        "baseline_valid": round(sum(s["valid_rate"] for s in stats) / n, 4),
        "baseline_reward": round(sum(s["mean_reward"] for s in stats) / n, 4),
        "baseline_path_f1_all": round(sum(s["mean_path_f1"] for s in stats) / n, 4),
        "baseline_path_f1_arch": round(sum(s["mean_path_f1"] for _, s in arch_pairs) / max(1, len(arch_pairs)), 4),
        "baseline_stage_a_dir_f1": round(sum(s["mean_path_f1"] for _, s in stage_a_pairs) / max(1, len(stage_a_pairs)), 4) if stage_a_pairs else 0.0,
        "valid_k_histogram": dict(sorted(Counter(s["valid_k"] for s in stats).items())),
        "goldilocks_1_to_3_valid_rows": sum(1 for s in stats if 1 <= s["valid_k"] <= 3),
        "all_valid_4_of_4_rows": sum(1 for s in stats if s["valid_k"] == 4),
        "zero_valid_0_of_4_rows": sum(1 for s in stats if s["valid_k"] == 0),
        "ts_slip_contrast_rows": sum(1 for s in stats if s["ts_slip_k"] > 0 and s["valid_k"] > 0),
        "ts_slip_any_rows": sum(1 for s in stats if s["ts_slip_k"] > 0),
        "invalid_split_contrast_rows": sum(1 for s in stats if s["split_err_k"] > 0 and s["valid_k"] > 0),
        "invalid_split_any_rows": sum(1 for s in stats if s["split_err_k"] > 0),
        "ts_authored_js_rows": sum(1 for r in rows if r.get("ts_authored_js_bundle")),
        "spa_dom_context_rows": sum(1 for r in rows if r.get("has_dom_context")),
        "by_task": {k: _agg(v) for k, v in sorted(by_task.items())},
        "by_bucket": {k: _agg(v) for k, v in sorted(by_bucket.items())},
        "by_bundler": dict(Counter(str(r.get("bundler")) for r in rows).most_common()),
        "max_prompt_bytes": max(int(r.get("prompt_bytes") or 0) for r in rows),
        "max_target_chars": max(len(str(r.get("assistant_target") or "")) for r in rows),
        "min_clue_ratio": round(min(float(r.get("clue_ratio") or 0.0) for r in rows), 3),
        "mean_clue_ratio": round(sum(float(r.get("clue_ratio") or 0.0) for r in rows) / n, 3),
        "min_gt_reward": round(min(float((r.get("gt_grade") or {}).get("reward") or 0.0) for r in rows), 4),
        "mean_gt_reward": round(sum(float((r.get("gt_grade") or {}).get("reward") or 0.0) for r in rows) / n, 4),
    }


def _is_legacy_stem(r: dict[str, Any]) -> bool:
    fn = str(r.get("filename") or "")
    return "terser-bundle" in fn or "webpack5-bundle" in fn


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    ap.add_argument("--raw-glob", type=str, default="raw_wave88*.jsonl")
    ap.add_argument("--checkpoint", type=str, default=DEFAULT_V70_SAMPLER)
    ap.add_argument("--model", type=str, default=DEFAULT_MODEL)
    ap.add_argument("--k", type=int, default=4)
    ap.add_argument("--temperature", type=float, default=0.75)
    ap.add_argument("--max-tokens", type=int, default=2400)
    ap.add_argument("--batch-size", type=int, default=10)
    ap.add_argument("--target-rl", type=int, default=200)
    ap.add_argument("--target-sft", type=int, default=50)
    ap.add_argument("--min-baseline-valid", type=float, default=0.78)
    ap.add_argument("--min-baseline-path-f1", type=float, default=0.25)
    ap.add_argument("--max-per-repo", type=int, default=6)
    ap.add_argument("--seed", type=int, default=20261288)
    args = ap.parse_args()

    out_dir = args.out_dir.resolve()
    raw_files = sorted(out_dir.glob(args.raw_glob))
    if not raw_files:
        raise SystemExit(f"No raw JSONL files matched {out_dir}/{args.raw_glob}")

    # 1. Load & enforce strict invariants + unseen ledger / eval_forbidden audit
    # Prefer clean-stem files (B2..B6X) ahead of B1 so deduplication keeps clean app stems + rendered DOM!
    raw_files_ordered = sorted(raw_files, key=lambda p: (1 if re.match(r"raw_wave88_arch_s\d+\.jsonl$", p.name) else 0, p.name))

    raw_rows: list[dict[str, Any]] = []
    reject_reasons: Counter[str] = Counter()
    for fp in raw_files_ordered:
        for line in fp.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            ok, why = verify_row_invariants(r)
            if not ok:
                reject_reasons[why] += 1
                continue
            raw_rows.append(r)

    # Deduplicate by exact prompt hash (preferring non-legacy stems) and check unseen against ledger + eval_forbidden
    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    clean_rows, unseen_stats = r64.filter_unseen(raw_rows, ledger, eval_forbidden, return_stats=True)

    # Also drop legacy B1 `terser-bundle`/`webpack5-bundle` rows if the same (source_repo, task, bundler) already exists with clean stem!
    clean_keys = {
        (r.get("source_repo"), r.get("task"), r.get("bundler"))
        for r in clean_rows
        if not _is_legacy_stem(r)
    }
    deduped_rows = [
        r for r in clean_rows
        if not (_is_legacy_stem(r) and (r.get("source_repo"), r.get("task"), r.get("bundler")) in clean_keys)
    ]

    print(f"[w88-filter] Loaded {len(raw_rows)} valid-invariant rows -> {len(deduped_rows)} unique clean rows (rejected={dict(reject_reasons.most_common(6))})", flush=True)
    print(f"[w88-filter] Unseen audit: {json.dumps(unseen_stats)}", flush=True)

    # 100% Oracle verification via architect_grader.mjs
    oracle_inputs = [
        {
            "task": r.get("task"),
            "raw_plan": r.get("gt_plan"),
            "pre_modules": r.get("pre_modules") or [],
            "unit_gt_paths": r.get("unit_gt_paths") or {},
            "ext": r.get("ext") or ".js",
            "bundle_stem": r.get("bundle_stem") or "",
            "sub_gt_dirs": r.get("sub_gt_dirs") or {},
        }
        for r in deduped_rows
    ]
    oracle_grades = grade_batch(oracle_inputs)
    oracle_verified: list[dict[str, Any]] = []
    oracle_fails = 0
    for r, og in zip(deduped_rows, oracle_grades):
        min_r = 0.78 if r.get("task") == "architect_v1" else 0.85
        ok_dp = True
        if r.get("task") in ("architect_v1_perturbed_merge", "architect_v1_perturbed_split"):
            ok_dp = float(og.get("delta_partition") or 0.0) >= 0.05
        if og.get("valid") and float(og.get("reward") or 0.0) >= min_r and ok_dp:
            r["gt_grade"] = og
            oracle_verified.append(r)
        else:
            oracle_fails += 1
    print(f"[w88-filter] Oracle check: {len(oracle_verified)}/{len(deduped_rows)} passed (fails={oracle_fails})", flush=True)

    # 2. Sample v70-s16 solvability (k=4, temp=0.75) — resumes from cache
    cache_path = out_dir / "v70_s16_solvability_cache.jsonl"
    solv = sample_solvability(
        oracle_verified,
        cache_path,
        checkpoint=args.checkpoint,
        model=args.model,
        k=args.k,
        temperature=args.temperature,
        max_tokens=args.max_tokens,
        batch_size=args.batch_size,
    )

    raw_summary = summarize_pool(oracle_verified, solv)
    print("[w88-filter] RAW CANDIDATE POOL (pre-filter):", json.dumps({
        "rows": raw_summary["rows"],
        "unique_repos": raw_summary["unique_repos"],
        "baseline_valid": raw_summary["baseline_valid"],
        "baseline_path_f1_arch": raw_summary["baseline_path_f1_arch"],
        "ts_slip_contrast_rows": raw_summary["ts_slip_contrast_rows"],
        "invalid_split_contrast_rows": raw_summary["invalid_split_contrast_rows"],
    }), flush=True)

    # 3. Drop permanently unclueable `0/4` valid & `path_f1 < 0.15` rows
    survivors = []
    dropped_unclueable = 0
    for r in oracle_verified:
        s = solv[prompt_hash(r)]
        if s["valid_k"] == 0 and s["mean_path_f1"] < 0.15:
            dropped_unclueable += 1
            continue
        survivors.append(r)

    print(f"[w88-filter] Survivors after dropping 0/4 unclueable: {len(survivors)}/{len(oracle_verified)} (dropped={dropped_unclueable})", flush=True)

    # 4. Disjoint repo split:
    #    - Keep the highest-`path_f1` + strongest-contrast repos for RL so RL effortlessly hits
    #      baseline_valid >= 0.78 & baseline_path_f1 >= 0.25 with rich .ts & split contrast!
    #    - Reserve ~24-35 strictly disjoint clean repos across spa/ts_lib/js_lib for the 40-60 row
    #      gold-GT SFT anchor (`train_arch_sft_anchor.jsonl`).
    by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in survivors:
        by_repo[str(r.get("source_repo") or r.get("repo"))].append(r)

    rng = random.Random(args.seed)

    def _repo_rl_value(repo: str) -> tuple[int, float, float]:
        rrows = by_repo[repo]
        arch_r = [r for r in rrows if r.get("task") != "subsystem_stage_a"]
        hi_n = sum(1 for r in arch_r if solv[prompt_hash(r)]["mean_path_f1"] >= 0.15 and solv[prompt_hash(r)]["valid_k"] >= 1)
        contrast_n = sum(
            1 for r in arch_r
            if 1 <= solv[prompt_hash(r)]["valid_k"] <= 3
            and (solv[prompt_hash(r)]["ts_slip_k"] > 0 or solv[prompt_hash(r)]["split_err_k"] > 0)
            and solv[prompt_hash(r)]["mean_path_f1"] >= 0.12
        )
        mean_pf = sum(solv[prompt_hash(r)]["mean_path_f1"] for r in arch_r) / max(1, len(arch_r))
        return (hi_n + contrast_n, mean_pf, len(rrows))

    # Reserve ~50 clean disjoint SFT anchor rows balanced across BOTH buckets (spa/ts_lib/js_lib) AND tasks!
    sft_cands_by_bucket: dict[str, list[tuple[float, float, str]]] = defaultdict(list)
    for repo, rrows in sorted(by_repo.items()):
        arch_r = [r for r in rrows if r.get("task") != "subsystem_stage_a"]
        if not arch_r:
            continue
        hi_n, mean_pf, _ = _repo_rl_value(repo)
        max_pf = max(solv[prompt_hash(r)]["mean_path_f1"] for r in arch_r)
        mean_v = sum(solv[prompt_hash(r)]["valid_rate"] for r in rrows) / len(rrows)
        # Reserve top path_f1 (>=0.17) repos for RL so RL hits baseline_path_f1 >= 0.25 on arch-only AND all!
        if max_pf >= 0.17 or (hi_n >= 2 and mean_pf >= 0.15):
            continue
        if mean_v < 0.50:
            continue
        has_split = any(r.get("task") == "architect_v1_perturbed_split" for r in rrows)
        has_merge = any(r.get("task") == "architect_v1_perturbed_merge" for r in rrows)
        b = str(rrows[0].get("bucket") or "other")
        sft_cands_by_bucket[b].append((mean_v + (0.15 if has_split else 0.0) + (0.08 if has_merge else 0.0), mean_pf, repo))

    for b in sft_cands_by_bucket:
        sft_cands_by_bucket[b].sort(key=lambda x: (-x[0], -x[1], x[2]))

    sft_repos: set[str] = set()
    sft_rows_all: list[dict[str, Any]] = []
    sft_bucket_targets = {"spa": 20, "ts_lib": 18, "js_lib": 14}
    sft_task_caps = {
        "architect_v1": 20,
        "architect_v1_perturbed_merge": 15,
        "architect_v1_perturbed_split": 13,
        "subsystem_stage_a": 7,
    }
    sft_bucket_got: Counter[str] = Counter()
    sft_task_got: Counter[str] = Counter()
    for _round in range(30):
        progressed = False
        for b in ("spa", "ts_lib", "js_lib"):
            if len(sft_rows_all) >= args.target_sft or sft_bucket_got[b] >= sft_bucket_targets[b]:
                continue
            lst = sft_cands_by_bucket.get(b) or []
            while lst:
                mv, mpf, repo = lst.pop(0)
                # Prefer non-stage_a tasks when stage_a cap is reached
                rrows_sorted = sorted(
                    by_repo[repo],
                    key=lambda r: (
                        1 if sft_task_got[str(r.get("task"))] >= sft_task_caps.get(str(r.get("task")), 99) else 0,
                        0 if r.get("task") == "architect_v1_perturbed_split" else (1 if r.get("task") == "architect_v1_perturbed_merge" else 2),
                        -solv[prompt_hash(r)]["valid_rate"],
                        -solv[prompt_hash(r)]["mean_path_f1"],
                    ),
                )
                picked = []
                for rr in rrows_sorted:
                    t = str(rr.get("task"))
                    if sft_task_got[t] < sft_task_caps.get(t, 99) and len(picked) < 3:
                        picked.append(rr)
                        sft_task_got[t] += 1
                if not picked:
                    continue
                sft_repos.add(repo)
                sft_rows_all.extend(picked)
                sft_bucket_got[b] += len(picked)
                progressed = True
                break
        if not progressed:
            break

    selected_sft = sft_rows_all[: min(56, max(44, len(sft_rows_all)))]
    sft_repos = {str(r.get("source_repo") or r.get("repo")) for r in selected_sft}

    # 5. Build Goldilocks RL pool strictly from DISJOINT repos (repo not in sft_repos)
    rl_pool_all = [r for repo, rrows in sorted(by_repo.items()) if repo not in sft_repos for r in rrows]

    def _row_rl_score(r: dict[str, Any]) -> tuple[float, float, float]:
        s = solv[prompt_hash(r)]
        is_stage_a = r.get("task") == "subsystem_stage_a"
        pf = s["mean_path_f1"]
        vr = s["valid_rate"]
        b = str(r.get("bucket") or "")
        # Bucket bonus for spa & js_lib when they have high path_f1 so both mix AND path_f1 stay strong!
        b_bonus = 0.04 if (b == "spa" and pf >= 0.16) else (0.03 if (b == "js_lib" and pf >= 0.16) else 0.0)
        # Contrast bonus for Goldilocks 2/4..3/4 rows with .ts or split contrast
        c_bonus = 0.0
        if 1 <= s["valid_k"] <= 3 and (s["ts_slip_k"] > 0 or s["split_err_k"] > 0) and pf >= 0.15:
            c_bonus = 0.04 if s["valid_k"] >= 2 else 0.01
        if is_stage_a:
            return (vr + pf + b_bonus, pf, vr)
        # Primary objective: high path_f1 + high validity + contrast + SPA/JS diversity
        return (2.20 * pf + 0.40 * vr + b_bonus + c_bonus + (0.015 if not _is_legacy_stem(r) else 0.0), pf, vr)

    rl_by_task: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rl_pool_all:
        rl_by_task[str(r.get("task"))].append(r)
    for t in rl_by_task:
        rl_by_task[t].sort(key=_row_rl_score, reverse=True)

    # First pick task-balanced RL set with per-repo cap (`args.max_per_repo`)
    selected_rl: list[dict[str, Any]] = []
    used_ph: set[str] = set()
    per_repo_cnt: Counter[str] = Counter()

    def _try_add(r: dict[str, Any]) -> bool:
        ph = prompt_hash(r)
        if ph in used_ph:
            return False
        repo = str(r.get("source_repo") or r.get("repo"))
        if per_repo_cnt[repo] >= args.max_per_repo:
            return False
        selected_rl.append(r)
        used_ph.add(ph)
        per_repo_cnt[repo] += 1
        return True

    target_rl = args.target_rl
    for task, weight in TASK_WEIGHTS.items():
        quota = round(target_rl * weight)
        got = 0
        for r in rl_by_task.get(task, []):
            if got >= quota:
                break
            if _try_add(r):
                got += 1

    # Top up if any task fell short
    rem = [r for r in rl_pool_all if prompt_hash(r) not in used_ph]
    rem.sort(key=_row_rl_score, reverse=True)
    for r in rem:
        if len(selected_rl) >= target_rl:
            break
        _try_add(r)

    # Fine-tune swap/trim to guarantee BOTH baseline_valid >= min_baseline_valid AND baseline_path_f1 >= min_baseline_path_f1
    # while keeping pool size in [180, 240] and preserving task balance + .ts/split contrast!
    def _pool_metrics(rows_in: list[dict[str, Any]]) -> tuple[float, float, float]:
        bv = sum(solv[prompt_hash(r)]["valid_rate"] for r in rows_in) / max(1, len(rows_in))
        arch = [r for r in rows_in if r.get("task") != "subsystem_stage_a"]
        bp_arch = sum(solv[prompt_hash(r)]["mean_path_f1"] for r in arch) / max(1, len(arch))
        bp_all = sum(solv[prompt_hash(r)]["mean_path_f1"] for r in rows_in) / max(1, len(rows_in))
        return bv, bp_arch, bp_all

    # Try improving path_f1 / valid by trimming lowest-score arch rows down to 180 if needed
    while len(selected_rl) > 180:
        bv, bp_arch, bp_all = _pool_metrics(selected_rl)
        if bv >= args.min_baseline_valid and bp_arch >= args.min_baseline_path_f1:
            break
        # Find worst arch row (don't drop stage_a below 18)
        arch_idxs = [i for i, r in enumerate(selected_rl) if r.get("task") != "subsystem_stage_a"]
        if not arch_idxs:
            break
        if bp_arch < args.min_baseline_path_f1:
            worst_i = min(arch_idxs, key=lambda i: (solv[prompt_hash(selected_rl[i])]["mean_path_f1"], solv[prompt_hash(selected_rl[i])]["valid_rate"]))
        else:
            worst_i = min(arch_idxs, key=lambda i: (solv[prompt_hash(selected_rl[i])]["valid_rate"], solv[prompt_hash(selected_rl[i])]["mean_path_f1"]))
        selected_rl.pop(worst_i)

    # Also swap any lower-path_f1 arch row for a higher-path_f1 unused arch row (while keeping task shares near 35/30/25/10!)
    sel_ph = {prompt_hash(r) for r in selected_rl}
    unused_arch = [r for r in rl_pool_all if r.get("task") != "subsystem_stage_a" and prompt_hash(r) not in sel_ph and solv[prompt_hash(r)]["valid_k"] >= 2]
    unused_arch.sort(key=lambda r: (solv[prompt_hash(r)]["mean_path_f1"], solv[prompt_hash(r)]["valid_rate"]), reverse=True)
    min_task_floor = {"architect_v1": 58, "architect_v1_perturbed_merge": 46, "architect_v1_perturbed_split": 38}
    for cand in unused_arch:
        bv, bp_arch, _ = _pool_metrics(selected_rl)
        if bv >= max(args.min_baseline_valid, 0.80) and bp_arch >= max(args.min_baseline_path_f1, 0.252):
            break
        tc = Counter(str(r.get("task")) for r in selected_rl)
        arch_idxs = [
            i for i, r in enumerate(selected_rl)
            if r.get("task") != "subsystem_stage_a"
            and tc[str(r.get("task"))] > min_task_floor.get(str(r.get("task")), 0)
        ]
        if not arch_idxs:
            break
        worst_i = min(arch_idxs, key=lambda i: (solv[prompt_hash(selected_rl[i])]["mean_path_f1"], solv[prompt_hash(selected_rl[i])]["valid_rate"]))
        if solv[prompt_hash(cand)]["mean_path_f1"] > solv[prompt_hash(selected_rl[worst_i])]["mean_path_f1"] + 0.005:
            selected_rl[worst_i] = cand

    # Also ensure overall baseline_path_f1_all is strong (swap low-dir_f1 stage_a for highest-dir_f1 stage_a from rl_pool_all!)
    sa_avail = [r for r in rl_by_task.get("subsystem_stage_a", []) if prompt_hash(r) not in {prompt_hash(x) for x in selected_rl}]
    sa_avail.sort(key=lambda r: -solv[prompt_hash(r)]["mean_path_f1"])
    for i, r in enumerate(selected_rl):
        if r.get("task") == "subsystem_stage_a" and sa_avail:
            if solv[prompt_hash(sa_avail[0])]["mean_path_f1"] > solv[prompt_hash(r)]["mean_path_f1"]:
                selected_rl[i] = sa_avail.pop(0)

    # Attach compact solvability metadata
    for r in selected_rl + selected_sft:
        s = solv[prompt_hash(r)]
        r["v70_s16_solvability"] = {
            "valid_k": s["valid_k"],
            "k": s["k"],
            "valid_rate": s["valid_rate"],
            "mean_reward": s["mean_reward"],
            "mean_path_f1": s["mean_path_f1"],
            "ts_slip_k": s["ts_slip_k"],
            "split_err_k": s["split_err_k"],
        }

    rng.shuffle(selected_rl)
    rng.shuffle(selected_sft)

    # Final strict verification assertions
    rl_repo_set = {str(r.get("source_repo") or r.get("repo")) for r in selected_rl}
    sft_repo_set = {str(r.get("source_repo") or r.get("repo")) for r in selected_sft}
    assert len(rl_repo_set & sft_repo_set) == 0, f"RL vs SFT repo overlap: {rl_repo_set & sft_repo_set}"

    _, final_unseen_audit = r64.filter_unseen(selected_rl + selected_sft, ledger, eval_forbidden, return_stats=True)
    assert final_unseen_audit["eval_contaminated"] == 0, f"Eval contamination: {final_unseen_audit}"
    assert final_unseen_audit["seen_in_ledger"] == 0, f"Seen ledger overlap: {final_unseen_audit}"
    assert final_unseen_audit["within_batch_dupes"] == 0, f"Within-batch dupes: {final_unseen_audit}"

    rl_summary = summarize_pool(selected_rl, solv)
    sft_summary = summarize_pool(selected_sft, solv)

    rl_path = out_dir / "train_arch_rl.jsonl"
    sft_path = out_dir / "train_arch_sft_anchor.jsonl"
    man_path = out_dir / "manifest.json"

    rl_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in selected_rl) + "\n", encoding="utf-8")
    sft_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in selected_sft) + "\n", encoding="utf-8")

    manifest = {
        "wave": "sourcemedic-wave88-arch",
        "schema_version": "sourcemedic.wave88.arch_manifest.v1",
        "created_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "solvability_policy": {
            "checkpoint": args.checkpoint,
            "model": args.model,
            "k": args.k,
            "temperature": args.temperature,
            "max_tokens": args.max_tokens,
        },
        "invariants": {
            "zero_sm_all_barrels": True,
            "zero_ts_tsx_jsx_paths": True,
            "zero_wrapper_prefixes": True,
            "oracle_100pct_valid": True,
            "nonlib_mods_range": [3, 16],
            "distinct_gt_files_range": [3, 20],
            "distinct_gt_dirs_range": [2, 6],
            "max_arch_prompt_bytes": 22000,
            "max_arch_target_chars": 4200,
            "min_clue_ratio": 0.50,
            "min_delta_partition_perturbed": 0.05,
        },
        "zero_overlap_verification": {
            "combined_unseen_audit": final_unseen_audit,
            "rl_vs_sft_repo_overlap": 0,
            "eval_contaminated": final_unseen_audit["eval_contaminated"],
            "seen_in_ledger": final_unseen_audit["seen_in_ledger"],
        },
        "raw_candidates_summary": raw_summary,
        "train_arch_rl": rl_summary,
        "train_arch_sft_anchor": sft_summary,
        "repos": {
            "rl_repos": sorted(rl_repo_set),
            "sft_anchor_repos": sorted(sft_repo_set),
            "total_unique_repos": len(rl_repo_set | sft_repo_set),
        },
        "files": {
            "train_arch_rl": str(rl_path),
            "train_arch_sft_anchor": str(sft_path),
            "manifest": str(man_path),
        },
    }
    man_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    print("\n=== WAVE-88 FINAL RL POOL SUMMARY ===")
    print(json.dumps(rl_summary, indent=2))
    print("\n=== WAVE-88 FINAL SFT ANCHOR SUMMARY ===")
    print(json.dumps(sft_summary, indent=2))
    print(f"\nSaved:\n  {rl_path}\n  {sft_path}\n  {man_path}", flush=True)


if __name__ == "__main__":
    main()
