#!/usr/bin/env python3
"""Diagnostic Evaluator for Hairy Closure & Mangled-Props Benchmarks (Raw Model vs SourceMedic CSP Harness).

Evaluates any Athelas checkpoint in EITHER:
  - `--mode raw` : Direct single-pass inference (`UnifiedManifestClient`)
  - `--mode csp` : Full SourceMedic `CSPRefinementHarness` (Stage 1 Top-K -> Stage 2 Z3 MaxSMT ->
                   Stage 3A UNSAT/Collision Repair -> Stage 3B Semantic/Fallback/Ambiguous-Site Refinement ->
                   Stage 4 Soft-Pinned Retrace)

Reports per-profile breakdowns across:
  - `ast_valid_rate`, `formal_equiv_rate`, `runtime_parity_rate`
  - `binding_f1`, `prop_f1`, `prop_coverage`, `site_res_acc`, `wire_taint_safe_rate`
  - `collisions`, `z3_strict_sat_rate`, `z3_fallbacks_total`, `csp_rounds_mean`
  - Full per-case diagnostics written to `results.jsonl` for root-cause debugging!
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import hashlib
from pathlib import Path
import re
import statistics
import subprocess
import sys
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from csp_refinement_harness import CSPRefinementHarness  # noqa: E402
from guided_inference import UnifiedManifestClient  # noqa: E402
from manifest_prompt import SYSTEM_MANIFEST, build_manifest_user_prompt  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"


def split_ident(s: str) -> list[str]:
    if not s:
        return []
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(s))
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", s)
    return [t.lower() for t in re.split(r"[^A-Za-z0-9]+", s) if t]


def subtoken_f1(pred: str, gt: str) -> float:
    pt = split_ident(pred)
    gt_t = split_ident(gt)
    if not pt or not gt_t:
        return 0.0
    if pred == gt:
        return 1.0
    ps, gs = set(pt), set(gt_t)
    ov = len(ps & gs)
    if ov == 0:
        return 0.0
    return (2.0 * ov) / (len(ps) + len(gs))


def check_runtime_parity(orig_code: str, ren_code: str, parity_harness: str,
                         function_probes: list[dict[str, Any]] | None = None) -> bool | None:
    """Use the production isolated verifier; unavailable original exercises are excluded."""
    result = get_rpc_pool().call("verify-runtime", {"orig_code": orig_code, "ren_code": ren_code,
        "options": {"harness": parity_harness, "functionProbes": function_probes or []}})
    if result.get("status") == "excluded":
        return None
    return bool(result.get("identical"))


def eval_one_row(
    row: dict[str, Any],
    *,
    client: UnifiedManifestClient,
    mode: str,
    csp_rounds: int,
    z3_topk: int,
    retrace_rounds: int,
    reextract_fresh: bool,
    save_artifacts: bool = False,
) -> dict[str, Any]:
    rpc = get_rpc_pool(size=4)
    gt_mf = row.get("gt_manifest") or json.loads(row["messages"][-1]["content"])
    gt_b = gt_mf.get("bindings") or {}
    gt_p = gt_mf.get("prop_renames") or {}
    gt_sr = gt_mf.get("site_resolutions") or {}
    orig_code = str(row.get("normalized_code") or row.get("full_code") or "")
    closure_mode = bool(row.get("closure_mode"))
    profile = str(row.get("profile") or row.get("regime") or "default")

    t0 = time.monotonic()
    csp_meta: dict[str, Any] = {}
    if mode == "csp":
        harness = CSPRefinementHarness(
            client=client,
            max_csp_rounds=csp_rounds,
            z3_topk=z3_topk,
            allow_retrace=(retrace_rounds > 0),
            max_retrace_rounds=retrace_rounds,
            temperature=0.0,
            max_tokens=2048,
            guided=False,
            verify_parity=False,
        )
        ext_for_csp = rpc.call("extract-js", {
            "code": orig_code,
            "already_normalized": True,
            "closure_mode": closure_mode,
            "min_prop_refs": 1,
        })
        ext_for_csp["normalized_code"] = orig_code
        res = harness.run_module_or_page(
            orig_code,
            is_js_only=True,
            ui_context={"title": "bundle", "closure_advanced": bool(row.get("closure_mode"))},
            pre_extracted=ext_for_csp,
        )
        pred_mf = res.get("manifest") or {}
        ren_code = res.get("code") or ""
        st = res.get("stats") or {}
        formal = st.get("formal_certificate") or {}
        ast_ok = bool(res.get("ok"))
        json_ok = True
        tokens = int(st.get("total_tokens", 0))
        csp_meta = {
            "z3": st.get("z3_maxsmt") or {},
            "csp_rounds_used": int(st.get("csp_rounds_used", 0)),
            "semantic_upgrades": int(st.get("semantic_upgrades", 0)),
            "retraced_symbols": int(st.get("retraced_symbols", 0)),
            "formal_score": float(formal.get("formal_score", 0.0)),
            "formal_equiv": bool(formal.get("formally_equivalent")),
            "unsat_clauses": (formal.get("unsat_clauses") or [])[:5],
            "trace": st.get("refinement_trace") or [],
        }
    else:
        if reextract_fresh:
            ext = rpc.call("extract-js", {
                "code": orig_code,
                "already_normalized": True,
                "closure_mode": closure_mode,
                "min_prop_refs": 1,
            })
            u_msg = build_manifest_user_prompt(
                code_excerpt=orig_code,
                ui_context={"title": "bundle", "closure_advanced": bool(row.get("closure_mode"))},
                js_bindings=(ext.get("bindings") or [])[:85],
                mangled_props=(ext.get("mangled_props") or [])[:56],
                ambiguous_sites=(ext.get("ambiguous_sites") or [])[:16] or None,
                closure_mode=bool(ext.get("closure_mode") or closure_mode),
                max_code_chars=56000,
                max_bindings=85,
            )
            msgs = [{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}]
        else:
            msgs = row["messages"][:-1]

        s = client.sample_manifest(messages=msgs, temperature=0.0, max_tokens=2048)[0]
        json_ok = bool(s.get("json_ok"))
        pred_mf = s.get("manifest") if isinstance(s.get("manifest"), dict) else {}
        tokens = int(s.get("tokens", 0))
        app = rpc.call("apply-js", {
            "code": orig_code,
            "already_normalized": True,
            "closure_mode": closure_mode,
            "manifest": pred_mf,
        })
        ast_ok = bool(app.get("ok"))
        ren_code = app.get("code") or ""
        st = app.get("stats") or {}
        formal = rpc.call("verify-formal", {
            "mode": "js",
            "orig_code": orig_code,
            "ren_code": ren_code,
            "prop_renames": pred_mf.get("prop_renames") or {},
        })
        csp_meta = {
            "formal_score": float(formal.get("formal_score", 0.0)),
            "formal_equiv": bool(formal.get("formally_equivalent")),
            "unsat_clauses": (formal.get("unsat_clauses") or [])[:5],
        }

    # Score bindings F1
    pred_b = {**(st.get("kept_map") or {}), **(st.get("applied_map") or {})} if ast_ok else {}
    b_scores = [subtoken_f1(str(pred_b.get(k, "")), str(v)) for k, v in gt_b.items()] if gt_b else []
    bind_f1 = statistics.fmean(b_scores) if b_scores else 1.0
    bind_cov = (sum(1 for k in gt_b if str(pred_b.get(k, "")).strip() and str(pred_b.get(k, "")) != k.split(":")[-1]) / len(gt_b)) if gt_b else 1.0

    # Score APPLIED props F1 (exclude no-op keeps `k == v` / `short_p == v`, so analyzer blind spots & dropped collisions are penalized honestly!)
    raw_applied_props = st.get("applied_prop_map") if ast_ok and isinstance(st.get("applied_prop_map"), dict) else {}
    applied_props = {
        str(k): str(v)
        for k, v in raw_applied_props.items()
        if str(v).strip() and str(v) != str(k) and str(v) != str(k).split(".")[-1]
    }
    pred_props = pred_mf.get("prop_renames") or {}
    if gt_p:
        p_scores = []
        p_cov_hits = 0
        missed_props = []
        wrong_props = []
        for k, gv in gt_p.items():
            short_p = k.split(".")[-1]
            # Check applied_props by exact key `k` OR flat fallback `short_p`
            pv = applied_props.get(k) or applied_props.get(short_p) or ""
            if pv and pv != short_p:
                p_cov_hits += 1
            f1 = subtoken_f1(str(pv), str(gv))
            p_scores.append(f1)
            if not pv:
                missed_props.append({"k": k, "gt": gv, "pred": pred_props.get(k) or pred_props.get(short_p)})
            elif f1 < 0.5:
                wrong_props.append({"k": k, "gt": gv, "applied": pv})
        prop_f1 = statistics.fmean(p_scores)
        prop_cov = p_cov_hits / len(gt_p)
    else:
        prop_f1, prop_cov = 1.0, 1.0
        missed_props, wrong_props = [], []

    # Score ambiguous site resolutions
    pred_sr = pred_mf.get("site_resolutions") or {}
    site_acc = (sum(1 for k, gv in gt_sr.items() if pred_sr.get(k) == gv) / len(gt_sr)) if gt_sr else None

    # Wire-taint safety check
    wire_props = row.get("wire_tainted_props") or []
    wire_corrupted = [wp for wp in wire_props if wp in applied_props or wp.split(".")[-1] in applied_props]
    wire_safe = (len(wire_corrupted) == 0)

    # Runtime parity check
    rt_ok = check_runtime_parity(orig_code, ren_code, str(row.get("parity_harness") or ""), row.get("function_probes")) if ast_ok else None

    cols = int(st.get("collisions", 0))
    sem_f1 = (0.5 * bind_f1 + 0.5 * prop_f1) if gt_p else bind_f1
    ast_term = 1.0 if (ast_ok and csp_meta.get("formal_equiv")) else (0.5 if ast_ok else 0.0)
    wire_term = 1.0 if wire_safe else 0.0
    if rt_ok is None:
        # Normalize denominator when parity_harness is absent instead of awarding a free +0.15!
        reward = (0.20 * ast_term + 0.10 * wire_term + 0.55 * sem_f1) / 0.85 - min(0.15, cols * 0.02)
    else:
        reward = (
            0.20 * ast_term
            + 0.15 * (1.0 if rt_ok else 0.0)
            + 0.10 * wire_term
            + 0.55 * sem_f1
            - min(0.15, cols * 0.02)
        )
    props_applied_count = len(applied_props)
    return {
        "id": row.get("id"),
        "profile": profile,
        "repo": row.get("repo"),
        "json_ok": json_ok,
        "ast_ok": ast_ok,
        "formal_equiv": bool(csp_meta.get("formal_equiv")),
        "formal_score": float(csp_meta.get("formal_score", 0.0)),
        "runtime_parity": rt_ok,
        "wire_safe": wire_safe,
        "wire_corrupted": wire_corrupted,
        "collisions": cols,
        "props_applied": props_applied_count,
        "gt_bind_n": len(gt_b),
        "gt_prop_n": len(gt_p),
        "binding_f1": round(bind_f1, 4),
        "binding_cov": round(bind_cov, 4),
        "prop_f1": round(prop_f1, 4),
        "prop_cov": round(prop_cov, 4),
        "site_res_acc": round(site_acc, 4) if site_acc is not None else None,
        "semantic_f1": round(sem_f1, 4),
        "reward": round(max(0.0, reward), 4),
        "tokens": tokens,
        "elapsed_s": round(time.monotonic() - t0, 2),
        "missed_props": missed_props[:12],
        "wrong_props": wrong_props[:12],
        "csp": csp_meta,
        **({"predicted_manifest": pred_mf, "renamed_code": ren_code,
            "applied_bindings": st.get("applied_map") or {}, "applied_properties": applied_props,
            "original_sha256": hashlib.sha256(orig_code.encode()).hexdigest()} if save_artifacts else {}),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--eval", type=Path, required=True)
    ap.add_argument("--save-artifacts", action="store_true", help="Save model manifests and transformed code for verifier replay")
    ap.add_argument("--runtime-fixtures", type=Path, help="Independent JSON fixtures by row id: parity_harness and function_probes")
    ap.add_argument("--checkpoint", required=True)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--mode", choices=("raw", "csp"), default="raw")
    ap.add_argument("--csp-rounds", type=int, default=2)
    ap.add_argument("--z3-topk", type=int, default=2)
    ap.add_argument("--retrace-rounds", type=int, default=1)
    ap.add_argument("--reextract-fresh", action="store_true", help="Re-extract prompt using current analyzer instead of cached JSONL prompt")
    ap.add_argument("--output-dir", type=Path, required=True)
    ap.add_argument("--label", default="eval")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--max-rows", type=int, default=0)
    args = ap.parse_args()

    rows = [json.loads(l) for l in args.eval.read_text(encoding="utf-8").splitlines() if l.strip()]
    if args.runtime_fixtures:
        fixtures = json.loads(args.runtime_fixtures.read_text(encoding="utf-8"))
        for row in rows:
            fixture = fixtures.get(row.get("id"), {})
            for key in ("parity_harness", "function_probes"):
                if key in fixture:
                    row[key] = fixture[key]
    if args.max_rows > 0:
        rows = rows[: args.max_rows]

    args.output_dir.mkdir(parents=True, exist_ok=True)
    client = UnifiedManifestClient(backend="tinker", model=args.model, checkpoint=args.checkpoint, effort=0.0)
    try:
        def _worker(idx_row):
            idx, r = idx_row
            out = eval_one_row(
                r,
                client=client,
                mode=args.mode,
                csp_rounds=args.csp_rounds,
                z3_topk=args.z3_topk,
                retrace_rounds=args.retrace_rounds,
                reextract_fresh=args.reextract_fresh,
                save_artifacts=args.save_artifacts,
            )
            print(
                f"[{idx+1:2d}/{len(rows)}] {out['profile']:28s} ast={str(out['ast_ok']):5s} "
                f"feq={str(out['formal_equiv']):5s} rt={str(out['runtime_parity']):5s} "
                f"col={out['collisions']:2d} bF1={out['binding_f1']:.3f} pF1={out['prop_f1']:.3f} "
                f"pCov={out['prop_cov']:.2f} rew={out['reward']:.3f} tok={out['tokens']:4d}",
                flush=True,
            )
            return out

        with ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as ex:
            results = list(ex.map(_worker, enumerate(rows)))
    finally:
        client.close()

    with (args.output_dir / "results.jsonl").open("w", encoding="utf-8") as fh:
        for r in results:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    def _agg(sub: list[dict[str, Any]]) -> dict[str, Any]:
        rt_vals = [1.0 if r["runtime_parity"] else 0.0 for r in sub if r["runtime_parity"] is not None]
        sr_vals = [r["site_res_acc"] for r in sub if r["site_res_acc"] is not None]
        z3_sat = [1.0 if (r.get("csp", {}).get("z3") or {}).get("strict_sat") else 0.0 for r in sub if (r.get("csp", {}).get("z3") or {}).get("ran")]
        return {
            "count": len(sub),
            "json_valid_rate": round(statistics.fmean(1.0 if r["json_ok"] else 0.0 for r in sub), 4),
            "ast_valid_rate": round(statistics.fmean(1.0 if r["ast_ok"] else 0.0 for r in sub), 4),
            "formal_equiv_rate": round(statistics.fmean(1.0 if r["formal_equiv"] else 0.0 for r in sub), 4),
            "runtime_parity_rate": round(statistics.fmean(rt_vals), 4) if rt_vals else None,
            "runtime_parity_passed": int(sum(1 for v in rt_vals if v > 0.5)),
            "runtime_parity_exercised": len(rt_vals),
            "runtime_parity_excluded": len(sub) - len(rt_vals),
            "wire_safe_rate": round(statistics.fmean(1.0 if r["wire_safe"] else 0.0 for r in sub), 4),
            "mean_binding_f1": round(statistics.fmean(r["binding_f1"] for r in sub), 4),
            "mean_prop_f1": round(statistics.fmean(r["prop_f1"] for r in sub), 4),
            "mean_prop_cov": round(statistics.fmean(r["prop_cov"] for r in sub), 4),
            "mean_site_res_acc": round(statistics.fmean(sr_vals), 4) if sr_vals else None,
            "mean_semantic_f1": round(statistics.fmean(r["semantic_f1"] for r in sub), 4),
            "mean_reward": round(statistics.fmean(r["reward"] for r in sub), 4),
            "total_collisions": sum(int(r["collisions"]) for r in sub),
            "z3_strict_sat_rate": round(statistics.fmean(z3_sat), 4) if z3_sat else None,
            "mean_tokens": round(statistics.fmean(r["tokens"] for r in sub), 1),
        }

    by_prof: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in results:
        by_prof[r["profile"]].append(r)

    summary = {
        "evaluator_version": "sourcemedic-verified-v1",
        "dataset_sha256": hashlib.sha256(args.eval.read_bytes()).hexdigest(),
        "runtime_scope": "initialization_and_supplied_probes",
        "runtime_fixtures_sha256": hashlib.sha256(args.runtime_fixtures.read_bytes()).hexdigest() if args.runtime_fixtures else None,
        "verifier_sha256": {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted([*(ROOT / "src").glob("*.mjs"), *(ROOT / "src").glob("*.py"), Path(__file__)])},
        "label": args.label,
        "mode": args.mode,
        "checkpoint": args.checkpoint,
        "overall": _agg(results),
        "by_profile": {k: _agg(v) for k, v in sorted(by_prof.items())},
    }
    (args.output_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
