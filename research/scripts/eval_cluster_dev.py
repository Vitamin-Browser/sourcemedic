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
    ap.add_argument("--max-tokens", type=int, default=3072)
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
        callee_f1s: list[float] = []
        type_f1s: list[float] = []
        p1_pt: list[float] = []
        p2_attempted = 0
        p2_resolved: list[float] = []
        p2_tier_gains: list[float] = []

        for row in sample_rows:
            msgs = _attach_screenshot(row["messages"], row.get("screenshot_path"))
            pmi = renderer.build_generation_prompt(msgs, effort=args.effort)
            sres = sampler.sample(
                prompt=pmi,
                num_samples=1,
                sampling_params=types.SamplingParams(max_tokens=args.max_tokens, temperature=0.0, stop=stop_seqs),
            ).result(timeout=240.0)
            raw1 = _decode_completion(renderer, list(sres.sequences[0].tokens))
            sc1 = score_cluster_rollout(raw1, row, rpc=rpc, allow_tested=args.allow_tested, return_assessments=True)
            if sc1["json_ok"]:
                json_ok += 1
            rewards.append(sc1["reward"])
            p1_pt.append(sc1["proven_tested_frac"])
            name_f1s.append(sc1.get("name_f1", 0.0))
            tgt = json.loads(row["assistant_target"])
            if tgt.get("callee_hints"):
                callee_f1s.append(sc1.get("callee_f1", 0.0))
            if tgt.get("type_names"):
                type_f1s.append(sc1.get("type_f1", 0.0))
            for k, v in (sc1.get("tiers") or {}).items():
                p1_tiers[k] += v

            # Track effective tiers after Pass 2 repair
            unit_tiers = {uid: a["effective_tier"] for uid, a in (sc1.get("assessments") or {}).items()}
            if sc1.get("json_ok") and sc1.get("weak_units") and sc1.get("feedback_blocks"):
                p2_attempted += 1
                r_msgs = msgs + [
                    {"role": "assistant", "content": raw1},
                    {"role": "user", "content": build_repair_message(sc1["feedback_blocks"], sc1["weak_units"])},
                ]
                rpmi = renderer.build_generation_prompt(r_msgs, effort=args.fixup_effort)
                rsres = sampler.sample(
                    prompt=rpmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=args.max_tokens, temperature=0.0, stop=stop_seqs),
                ).result(timeout=240.0)
                raw2 = _decode_completion(renderer, list(rsres.sequences[0].tokens))
                sc2 = score_fixup_rollout(
                    raw2, row, sc1["weak_units"], sc1.get("assessments") or {}, rpc=rpc, allow_tested=args.allow_tested
                )
                p2_resolved.append(sc2.get("resolved_frac", 0.0))
                p2_tier_gains.append(sc2.get("tier_gain", 0.0))
                # Estimate promoted count for summary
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
            "mean_callee_f1": round(sum(callee_f1s) / max(1, len(callee_f1s)), 4),
            "mean_type_f1": round(sum(type_f1s) / max(1, len(type_f1s)), 4),
            "p1_tiers": dict(p1_tiers),
            "p2_fixup_clusters": p2_attempted,
            "p2_resolved_frac": round(sum(p2_resolved) / max(1, len(p2_resolved)), 4) if p2_resolved else None,
            "p2_mean_tier_gain": round(sum(p2_tier_gains) / max(1, len(p2_tier_gains)), 4) if p2_tier_gains else None,
            "elapsed_s": round(time.time() - t0, 1),
        }
        results.append(row_res)
        print(json.dumps(row_res, indent=2), flush=True)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
