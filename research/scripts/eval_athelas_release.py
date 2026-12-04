#!/usr/bin/env python3
"""Resumable paired model evaluation; persist every actual model output before summarizing."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import importlib.metadata
import json
from pathlib import Path
import statistics
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "scripts")]
from guided_inference import UnifiedManifestClient
from eval_hairy_closure_csp import eval_one_row


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def aggregate(rows):
    exercised = [r for r in rows if r.get("runtime_parity") is not None]
    return {
        "count": len(rows), "errors": sum(bool(r.get("error")) for r in rows),
        "accepted": sum(bool(r.get("ast_ok") and r.get("formal_equiv")) for r in rows),
        "json_valid": sum(bool(r.get("json_ok")) for r in rows),
        "mean_binding_f1": statistics.fmean(r.get("binding_f1", 0) for r in rows),
        "mean_prop_f1": statistics.fmean(r.get("prop_f1", 0) for r in rows),
        "mean_semantic_f1": statistics.fmean(r.get("semantic_f1", 0) for r in rows),
        "mean_binding_coverage": statistics.fmean(r.get("binding_cov", 0) for r in rows),
        "runtime_passed": sum(r.get("runtime_parity") is True for r in exercised),
        "runtime_exercised": len(exercised), "runtime_excluded": len(rows) - len(exercised),
        "mean_tokens": statistics.fmean(r.get("tokens", 0) for r in rows),
        "median_seconds": statistics.median(r.get("elapsed_s", 0) for r in rows),
        "max_seconds": max(r.get("elapsed_s", 0) for r in rows),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--checkpoint", required=True, help="Tinker sampler URI, or base")
    ap.add_argument("--label", required=True)
    ap.add_argument("--eval", type=Path, action="append", required=True)
    ap.add_argument("--output-dir", type=Path, required=True)
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--mode", choices=["csp", "raw"], default="csp")
    ap.add_argument("--max-rows", type=int, default=0)
    args = ap.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    metadata_file = args.output_dir / "manifest.json"
    records_file = args.output_dir / "results.jsonl"
    verifier_paths = [*sorted((ROOT / "src").glob("*.mjs")),
        *[ROOT / "src" / name for name in ("guided_inference.py", "manifest_prompt.py", "csp_refinement_harness.py", "node_rpc_pool.py", "z3_maxsmt_solver.py")],
        ROOT / "scripts/eval_hairy_closure_csp.py", Path(__file__).resolve()]
    specification = {"checkpoint": args.checkpoint, "label": args.label, "mode": args.mode,
        "dataset_sha256": {str(p): sha(p) for p in args.eval}, "max_rows": args.max_rows,
        "verifier_sha256": {str(p.relative_to(ROOT)): sha(p) for p in verifier_paths},
        "budget": {"max_tokens_per_sample": 2048, "csp_rounds": 2, "topk": 1, "retrace_rounds": 0, "automatic_difficulty_escalation": True}}
    if metadata_file.exists():
        if json.loads(metadata_file.read_text())["specification"] != specification:
            raise ValueError("Evaluation inputs/verifier changed; use a new output directory")
    else:
        metadata_file.write_text(json.dumps({"specification": specification, "created_at": time.time(),
            "sdk": {k: importlib.metadata.version(k) for k in ("tinker", "tinker-cookbook")}}, indent=2))
    previous = [json.loads(line) for line in records_file.read_text().splitlines() if line.strip()] if records_file.exists() else []
    done = {r["case_key"] for r in previous}
    cases = []
    for path in args.eval:
        rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if args.max_rows:
            rows = rows[:args.max_rows]
        for row in rows:
            key = f"{path.name}:{row['id']}"
            if key not in done:
                cases.append((path.name, key, row))
    print(f"[{args.label}] pending={len(cases)} completed={len(previous)}", flush=True)
    if cases:
        client = UnifiedManifestClient(checkpoint="" if args.checkpoint == "base" else args.checkpoint, tinker_timeout_s=120)
        def evaluate(case):
            suite, key, row = case
            start = time.monotonic()
            try:
                result = eval_one_row(row, client=client, mode=args.mode, csp_rounds=2, z3_topk=1,
                    retrace_rounds=0, reextract_fresh=True, save_artifacts=True)
            except Exception as error:
                result = {"id": row["id"], "error": f"{type(error).__name__}: {error}"[:600], "elapsed_s": time.monotonic() - start,
                    "ast_ok": False, "formal_equiv": False, "json_ok": False, "runtime_parity": None}
            return {"suite": suite, "case_key": key, **result}
        try:
            with records_file.open("a", encoding="utf-8") as handle, ThreadPoolExecutor(max_workers=args.concurrency) as executor:
                for future in as_completed([executor.submit(evaluate, case) for case in cases]):
                    result = future.result()
                    handle.write(json.dumps(result, ensure_ascii=False) + "\n")
                    handle.flush()
                    previous.append(result)
                    print(f"[{args.label}] {len(previous)} {result['case_key']} accepted={bool(result.get('ast_ok') and result.get('formal_equiv'))} naming={result.get('semantic_f1', 0):.3f} runtime={result.get('runtime_parity')} error={result.get('error', '')}", flush=True)
        finally:
            client.close()
    summary = {"label": args.label, "checkpoint": args.checkpoint, "complete": True,
        "overall": aggregate(previous), "by_suite": {suite: aggregate([r for r in previous if r["suite"] == suite]) for suite in sorted({r["suite"] for r in previous})}}
    (args.output_dir / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
