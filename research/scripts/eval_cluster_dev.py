#!/usr/bin/env python3
"""Stratified Unseen Dev Evaluation for SourceMedic v2 Cluster Restoration & Pass-2 Solver-Feedback Fixup.

Evaluates one or more Tinker checkpoints (or `base`) on `.local/sourcemedic-v2-cluster-dataset-v2/dev.jsonl`
across ALL unseen dev repos using the exact production 5-tier verifier (`structural-verify-unit` ->
`proven` / `tested` / `partial` / `names_only` / `original`) and Pass-2 `build_repair_message()` loop.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from cluster_prompt import build_repair_message  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    DEFAULT_MODEL,
    _attach_screenshot,
    _decode_completion,
    load_api_key,
    score_cluster_rollout,
    score_fixup_rollout,
)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dev-jsonl", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2/dev.jsonl"))
    ap.add_argument("--per-repo", type=int, default=2, help="Stratified clusters per dev repo (default 2 -> 22 clusters)")
    ap.add_argument("--ckpt", action="append", default=[], help="label=tinker://... (use label=base for fresh base)")
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--fixup-effort", type=float, default=0.0)
    ap.add_argument("--allow-tested", action="store_true", help="Enable Bubblewrap unit_differential `tested` tier")
    ap.add_argument("--max-tokens", type=int, default=4096)
    ap.add_argument("--semantic-judge", action="store_true", help="Score predicted vs gold names with independent Qwen3.6-35B-A3B judge")
    ap.add_argument("--judge-model", default="Qwen/Qwen3.6-35B-A3B")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    load_api_key()
    dev_rows = [json.loads(l) for l in args.dev_jsonl.read_text(encoding="utf-8").splitlines() if l.strip()]
    by_repo: dict[str, list[dict[str, Any]]] = {}
    for r in dev_rows:
        if len(str(r.get("assistant_target") or "")) <= 14000:
            by_repo.setdefault(r["repo"], []).append(r)
    sample_rows: list[dict[str, Any]] = []
    for repo, rlist in sorted(by_repo.items()):
        sample_rows.extend(rlist[: args.per_repo])
    print(f"Stratified dev eval: {len(sample_rows)} clusters across {len(by_repo)} unseen dev repos", flush=True)

    tok = get_tokenizer(DEFAULT_MODEL)
    ip = image_processing_utils.get_image_processor(DEFAULT_MODEL)
    renderer = get_renderer(model_info.get_recommended_renderer_name(DEFAULT_MODEL), tok, image_processor=ip)
    stop_seqs = renderer.get_stop_sequences()
    sc = tinker.ServiceClient()
    rpc = get_rpc_pool(size=1)

    results = []
    for spec in args.ckpt:
        label, uri = spec.split("=", 1)
        t0 = time.time()
        kw = {"base_model": DEFAULT_MODEL} if uri in ("base", "none", "") else {"model_path": uri}
        sampler = sc.create_sampling_client(**kw).result(timeout=180.0)

        p1_tiers = Counter()
        after_p2_tiers = Counter()
        json_ok = 0
        rewards: list[float] = []
        name_f1s: list[float] = []
        soft_name_f1s: list[float] = []
        local_f1s: list[float] = []
        local_soft_f1s: list[float] = []
        local_covs: list[float] = []
        prop_f1s: list[float] = []
        soft_prop_f1s: list[float] = []
        bad_prop_rates: list[float] = []
        callee_f1s: list[float] = []
        type_f1s: list[float] = []
        judge_pairs: list[dict[str, str]] = []
        p1_pt: list[float] = []
        p2_attempted = 0
        p2_resolved: list[float] = []
        p2_tier_gains: list[float] = []

        # Submit Pass-1 Tinker sampling futures in parallel (batches of 8 -> 8x faster, low RAM!)
        p1_raws: list[str] = [""] * len(sample_rows)
        p1_msgs_list: list[list[dict[str, Any]]] = []
        for row in sample_rows:
            p1_msgs_list.append(_attach_screenshot(row["messages"], row.get("screenshot_path")))
        for b0 in range(0, len(sample_rows), 8):
            futs = []
            for idx in range(b0, min(len(sample_rows), b0 + 8)):
                pmi = renderer.build_generation_prompt(p1_msgs_list[idx], effort=args.effort)
                tgt_chars = len(str(sample_rows[idx].get("assistant_target") or ""))
                dyn_max = min(8192, max(args.max_tokens, int(tgt_chars * 0.65) + 1200))
                futs.append((idx, sampler.sample(
                    prompt=pmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=dyn_max, temperature=0.0, stop=stop_seqs),
                )))
            for idx, fut in futs:
                sres = fut.result(timeout=240.0)
                p1_raws[idx] = _decode_completion(renderer, list(sres.sequences[0].tokens))

        # Score Pass 1 and queue Pass-2 repair futures in parallel
        p1_scores: list[dict[str, Any]] = []
        p2_jobs: list[tuple[int, dict[str, Any], list[dict[str, Any]]]] = []
        for idx, (row, raw1) in enumerate(zip(sample_rows, p1_raws)):
            sc1 = score_cluster_rollout(raw1, row, rpc=rpc, allow_tested=args.allow_tested, return_assessments=True)
            p1_scores.append(sc1)
            if sc1["json_ok"]:
                json_ok += 1
            rewards.append(sc1["reward"])
            p1_pt.append(sc1["proven_tested_frac"])
            name_f1s.append(sc1.get("name_f1", 0.0))
            soft_name_f1s.append(sc1.get("soft_name_f1", sc1.get("name_f1", 0.0)))
            if sc1.get("has_gold_locals"):
                local_f1s.append(sc1.get("local_f1", 0.0))
                local_soft_f1s.append(sc1.get("local_soft_f1", 0.0))
                local_covs.append(sc1.get("local_cov", 0.0))
            if sc1.get("has_gold_props"):
                prop_f1s.append(sc1.get("prop_f1", 0.0))
                soft_prop_f1s.append(sc1.get("soft_prop_f1", sc1.get("prop_f1", 0.0)))
            bad_prop_rates.append(sc1.get("bad_prop_rate", 0.0))
            tgt = json.loads(row["assistant_target"])
            if args.semantic_judge and sc1.get("assessments"):
                for uid, tspec in (tgt.get("units") or {}).items():
                    a = sc1["assessments"].get(uid) or {}
                    pn = str(a.get("pred_name") or "").strip()
                    tn = str((tspec or {}).get("restored_name") or "").strip()
                    if pn and tn:
                        judge_pairs.append({"pred": pn, "truth": tn, "context": str(a.get("orig_code") or "")[:140]})
            if tgt.get("callee_hints"):
                callee_f1s.append(sc1.get("callee_f1", 0.0))
            if tgt.get("type_names"):
                type_f1s.append(sc1.get("type_f1", 0.0))
            for k, v in (sc1.get("tiers") or {}).items():
                p1_tiers[k] += v
            if sc1.get("json_ok") and sc1.get("weak_units") and sc1.get("feedback_blocks"):
                r_msgs = p1_msgs_list[idx] + [
                    {"role": "assistant", "content": raw1},
                    {"role": "user", "content": build_repair_message(sc1["feedback_blocks"], sc1["weak_units"])},
                ]
                p2_jobs.append((idx, sc1, r_msgs))

        p2_raws: dict[int, str] = {}
        for b0 in range(0, len(p2_jobs), 8):
            futs = []
            for idx, _sc1, r_msgs in p2_jobs[b0 : b0 + 8]:
                rpmi = renderer.build_generation_prompt(r_msgs, effort=args.fixup_effort)
                futs.append((idx, sampler.sample(
                    prompt=rpmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=args.max_tokens, temperature=0.0, stop=stop_seqs),
                )))
            for idx, fut in futs:
                rsres = fut.result(timeout=240.0)
                p2_raws[idx] = _decode_completion(renderer, list(rsres.sequences[0].tokens))

        for idx, (row, sc1) in enumerate(zip(sample_rows, p1_scores)):
            unit_tiers = {uid: a["effective_tier"] for uid, a in (sc1.get("assessments") or {}).items()}
            if idx in p2_raws:
                p2_attempted += 1
                sc2 = score_fixup_rollout(
                    p2_raws[idx], row, sc1["weak_units"], sc1.get("assessments") or {}, rpc=rpc, allow_tested=args.allow_tested
                )
                p2_resolved.append(sc2.get("resolved_frac", 0.0))
                p2_tier_gains.append(sc2.get("tier_gain", 0.0))
                if sc2.get("resolved_frac", 0.0) > 0:
                    n_res = round(sc2["resolved_frac"] * len(sc1["weak_units"]))
                    for uid in sc1["weak_units"][:n_res]:
                        unit_tiers[uid] = "proven"
            for t in unit_tiers.values():
                after_p2_tiers[t] += 1

        n = max(1, len(sample_rows))
        tot_u = max(1, sum(p1_tiers.values()))
        p1_pt_unit = (p1_tiers["proven"] + p1_tiers["tested"]) / tot_u
        p2_pt_unit = (after_p2_tiers["proven"] + after_p2_tiers["tested"]) / max(1, sum(after_p2_tiers.values()))
        row_res = {
            "label": label,
            "clusters": len(sample_rows),
            "units": sum(p1_tiers.values()),
            "json_ok_rate": round(json_ok / n, 4),
            "mean_reward": round(sum(rewards) / n, 4),
            "p1_proven_tested_unit_rate": round(p1_pt_unit, 4),
            "after_p2_proven_tested_unit_rate": round(p2_pt_unit, 4),
            "mean_name_f1": round(sum(name_f1s) / n, 4),
            "mean_soft_name_f1": round(sum(soft_name_f1s) / n, 4),
            **({"mean_local_f1": round(sum(local_f1s) / len(local_f1s), 4),
                "mean_local_soft_f1": round(sum(local_soft_f1s) / len(local_soft_f1s), 4),
                "mean_local_cov": round(sum(local_covs) / len(local_covs), 4)} if local_f1s else {}),
            "prop_clusters": len(prop_f1s),
            "mean_prop_f1": round(sum(prop_f1s) / len(prop_f1s), 4) if prop_f1s else None,
            "mean_soft_prop_f1": round(sum(soft_prop_f1s) / len(soft_prop_f1s), 4) if soft_prop_f1s else None,
            "mean_bad_prop_rate": round(sum(bad_prop_rates) / n, 4),
            "mean_callee_f1": round(sum(callee_f1s) / max(1, len(callee_f1s)), 4),
            "mean_type_f1": round(sum(type_f1s) / max(1, len(type_f1s)), 4),
            "p1_tiers": dict(p1_tiers),
            "p2_fixup_clusters": p2_attempted,
            "p2_resolved_frac": round(sum(p2_resolved) / max(1, len(p2_resolved)), 4) if p2_resolved else None,
            "p2_mean_tier_gain": round(sum(p2_tier_gains) / max(1, len(p2_tier_gains)), 4) if p2_tier_gains else None,
            "elapsed_s": round(time.time() - t0, 1),
        }
        if args.semantic_judge and judge_pairs:
            from semantic_naming_metrics import TinkerSemanticJudge
            judge = TinkerSemanticJudge(model=args.judge_model)
            jscores = judge.score_pairs(judge_pairs)
            row_res["judge_model"] = args.judge_model
            row_res["judge_semantic_score"] = round(sum(jscores) / max(1, len(jscores)), 4)
            row_res["judge_good_or_exact_rate"] = round(sum(1 for x in jscores if x >= 0.66) / max(1, len(jscores)), 4)
        results.append(row_res)
        print(json.dumps(row_res, indent=2), flush=True)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
