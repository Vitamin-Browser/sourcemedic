#!/usr/bin/env python3
"""Evaluate deterministic baseline or any Tinker checkpoint on `.local/sourcemedic-architect-v1/eval_architect.jsonl`.

Uses `service/src/module_architect.mjs` prompts verbatim and grades every rollout via
`research/scripts/architect_grader.mjs`.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))
from train_cluster_sft import DEFAULT_MODEL, load_api_key  # noqa: E402


def grade_batch(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    payload = "\n".join(json.dumps(it, ensure_ascii=False) for it in items) + "\n"
    proc = subprocess.run(
        ["node", str(REPO_ROOT / "research" / "scripts" / "architect_grader.mjs")],
        input=payload,
        text=True,
        capture_output=True,
        check=True,
        timeout=120,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def deterministic_plan_for(row: dict[str, Any]) -> dict[str, Any]:
    if row.get("task") == "subsystem_stage_a":
        sub_ids = list((row.get("sub_gt_dirs") or {}).keys())
        return {"subsystems": {sid: {"dir": f"src/{sid}", "summary": ""} for sid in sub_ids}}
    rename = {}
    for m in (row.get("pre_modules") or []):
        if m.get("library"):
            continue
        rename[m["id"]] = {"path": m.get("path") or f"src/{m['id']}.js", "summary": m.get("summary") or ""}
    return {"rename": rename, "merge": [], "split": []}


def summarize_results(rows: list[dict[str, Any]], grades: list[dict[str, Any]], latencies: list[float]) -> dict[str, Any]:
    def agg(indices: list[int]) -> dict[str, Any]:
        if not indices:
            return {"n": 0}
        gs = [grades[i] for i in indices]
        ls = [latencies[i] for i in indices]
        n = len(gs)
        valid_n = sum(1 for g in gs if g.get("valid"))
        out = {
            "n": n,
            "valid_rate": round(valid_n / n, 4),
            "mean_reward": round(sum(float(g.get("reward", 0.0)) for g in gs) / n, 4),
            "mean_latency_s": round(sum(ls) / n, 3),
        }
        arch_gs = [g for i, g in zip(indices, gs) if rows[i].get("task") != "subsystem_stage_a"]
        if arch_gs:
            an = len(arch_gs)
            out.update({
                "mean_ari": round(sum(float(g.get("ari", 0.0)) for g in arch_gs) / an, 4),
                "mean_v_measure": round(sum(float(g.get("v_measure", 0.0)) for g in arch_gs) / an, 4),
                "mean_delta_part": round(sum(float(g.get("delta_partition", 0.0)) for g in arch_gs) / an, 4),
                "mean_path_f1": round(sum(float(g.get("path_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_dir_f1": round(sum(float(g.get("dir_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_leaf_f1": round(sum(float(g.get("leaf_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_generic_rate": round(sum(float(g.get("generic_rate", 0.0)) for g in arch_gs) / an, 4),
                "mean_size_balance": round(sum(float(g.get("size_balance", 0.0)) for g in arch_gs) / an, 4),
                "mean_summary_score": round(sum(float(g.get("summary_score", 0.0)) for g in arch_gs) / an, 4),
                "total_merges": sum(int(g.get("merged_count", 0)) for g in arch_gs),
                "total_splits": sum(int(g.get("split_count", 0)) for g in arch_gs),
            })
        sub_gs = [g for i, g in zip(indices, gs) if rows[i].get("task") == "subsystem_stage_a"]
        if sub_gs:
            sn = len(sub_gs)
            out["stage_a_dir_f1"] = round(sum(float(g.get("dir_f1", 0.0)) for g in sub_gs) / sn, 4)
        return out

    by_task: dict[str, list[int]] = defaultdict(list)
    by_source: dict[str, list[int]] = defaultdict(list)
    for i, r in enumerate(rows):
        by_task[str(r.get("task") or "unknown")].append(i)
        sk = str(r.get("source_kind") or "unknown")
        bucket = "spa" if sk.startswith("architect_spa") else ("browser_oss" if sk == "architect_browser_oss" else "oss_wave")
        by_source[bucket].append(i)

    return {
        "overall": agg(list(range(len(rows)))),
        "by_task": {k: agg(v) for k, v in sorted(by_task.items())},
        "by_source": {k: agg(v) for k, v in sorted(by_source.items())},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--eval-jsonl", type=Path, default=Path(".local/sourcemedic-architect-v1/eval_architect.jsonl"))
    ap.add_argument("--checkpoint", type=str, default="", help="Tinker sampler checkpoint URI (omit with --deterministic-only)")
    ap.add_argument("--model", type=str, default=DEFAULT_MODEL)
    ap.add_argument("--deterministic-only", action="store_true")
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=2600)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    with args.eval_jsonl.open("r", encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if line.strip()]
    if args.limit > 0:
        rows = rows[: args.limit]

    raw_plans: list[Any] = []
    latencies: list[float] = []

    if args.deterministic_only:
        for r in rows:
            raw_plans.append(deterministic_plan_for(r))
            latencies.append(0.0)
    else:
        load_api_key()
        import tinker
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer

        svc = tinker.ServiceClient()
        tokenizer = get_tokenizer(args.model)
        renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer)
        sampler = svc.create_sampling_client(
            model_path=args.checkpoint if args.checkpoint else None,
            base_model=None if args.checkpoint else args.model,
        )
        stop_seqs = renderer.get_stop_sequences()
        params = tinker.SamplingParams(max_tokens=args.max_tokens, temperature=0.0, stop=stop_seqs)

        # Fire in small concurrent batches of 6 to keep throughput high and memory low
        BATCH = 6
        for start in range(0, len(rows), BATCH):
            batch = rows[start : start + BATCH]
            t0 = time.monotonic()
            futs = []
            for r in batch:
                pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
                model_input = renderer.build_generation_prompt(pmsgs, effort=args.effort)
                futs.append(sampler.sample(prompt=model_input, num_samples=1, sampling_params=params))
            for fut in futs:
                resp = fut.result(timeout=180)
                dt = time.monotonic() - t0
                toks = list(resp.sequences[0].tokens) if resp.sequences else []
                parsed_msg, _ = renderer.parse_response(toks)
                content = parsed_msg.get("content", "")
                if isinstance(content, list):
                    text = "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                else:
                    text = str(content or "")
                raw_plans.append(text)
                latencies.append(dt / max(1, len(batch)))
            print(f"  sampled {min(start + BATCH, len(rows))}/{len(rows)}", flush=True)

    grade_inputs = [
        {
            "task": r.get("task"),
            "raw_plan": p,
            "pre_modules": r.get("pre_modules") or [],
            "unit_gt_paths": r.get("unit_gt_paths") or {},
            "ext": r.get("ext") or ".js",
            "bundle_stem": r.get("bundle_stem") or "",
            "sub_gt_dirs": r.get("sub_gt_dirs") or {},
        }
        for r, p in zip(rows, raw_plans)
    ]
    grades = grade_batch(grade_inputs)
    summary = summarize_results(rows, grades, latencies)
    summary["label"] = "deterministic" if args.deterministic_only else (args.checkpoint or args.model)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({"summary": summary, "rows": [
        {"repo": r.get("repo"), "task": r.get("task"), "source_kind": r.get("source_kind"), "grade": g, "latency_s": round(l, 3)}
        for r, g, l in zip(rows, grades, latencies)
    ]}, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
