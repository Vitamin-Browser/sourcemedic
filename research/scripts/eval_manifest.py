#!/usr/bin/env python3
"""Universal Evaluator for Synthetic Source-Map v5 & v6 (All 6 Org-Disjoint Held-Out Suites).

Supports:
  1. `--bench page`       : Chrome-verified whole-page & compiled SPA suites (`eval.jsonl`, `eval_frameworks.jsonl`,
                            `eval_spas.jsonl`) — optional `--repair-collisions` 2nd-pass AST collision repair!
  2. `--bench sticky`     : Real multi-commit Git `v1 -> v2` evolution benchmark (`eval_sticky_commits.jsonl`).
  3. `--bench sourcemap`  : Real production Vite source-map chunks (`eval_sourcemap.jsonl`).
  4. `--bench megabundle` : 6th Held-Out Production Mega-Bundles (`data_v6/eval_megabundles.jsonl`) —
                            full end-to-end deterministic de-obfuscation + unbundling into a topological
                            module DAG -> bottom-up inference with `1-hop_imported_signatures` propagation ->
                            optional 2nd-pass collision repair -> exact `virtualPath` F1, developer symbol F1,
                            0% scope collision rate, AST validity, and Source Map v3 emission!
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import tempfile
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from dataset_assets import resolve_dataset_image

from manifest_prompt import (  # noqa: E402
    SYSTEM_COLLISION_REPAIR,
    SYSTEM_MANIFEST,
    build_collision_repair_prompt,
    build_manifest_user_prompt,
    group_bindings_by_scope_clusters,
    identifier_subtokens,
    parse_manifest_json,
    score_manifest_prediction,
    subtoken_f1,
)
from guided_inference import (  # noqa: E402
    LiveSymbolDictionary,
    extract_symbol_confidences_from_pieces,
)
from node_rpc_pool import get_rpc_pool  # noqa: E402
from verifier import verify_deminification  # noqa: E402

ENGINE = ROOT / "src" / "ast_rename_engine.mjs"
UI_PACK = ROOT / "src" / "ui_context_pack.mjs"
UNBUNDLER = ROOT / "src" / "deobfuscator_unbundler.mjs"
REBUNDLER = ROOT / "src" / "rebundle_verifier.mjs"
DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"


def load_api_key() -> str:
    env_key = os.environ.get("TINKER_API_KEY", "").strip()
    if env_key:
        return env_key
    for fname in ("tinker2", "tinker"):
        p = Path.home() / fname
        if p.is_file():
            k = p.read_text(encoding="utf-8").strip()
            os.environ["TINKER_API_KEY"] = k
            return k
    raise RuntimeError("No TINKER_API_KEY found")


def _run_node(script: Path, args: list[str], payload: dict[str, Any], timeout_s: int = 25) -> dict[str, Any]:
    try:
        if script == ENGINE and len(args) >= 2 and args[0] == "--mode":
            return get_rpc_pool(size=6).call(args[1], payload)
        if script == UI_PACK:
            return get_rpc_pool(size=6).call("ui-pack", payload)
        if script == UNBUNDLER and (not args or args[-1] == "unbundle"):
            return get_rpc_pool(size=6).call("unbundle", payload)
        if script == REBUNDLER:
            return get_rpc_pool(size=6).call("rebundle", payload)
    except Exception:
        pass
    p = subprocess.run(
        ["node", str(script), *args],
        cwd=str(ROOT),
        input=json.dumps(payload),
        capture_output=True, text=True, timeout=timeout_s,
    )
    if p.returncode != 0 or not p.stdout.strip():
        raise RuntimeError(f"{script.name} failed: {p.stderr[-250:]}")
    return json.loads(p.stdout)


def _sample_manifest(
    sampler: Any,
    renderer: Any,
    types_mod: Any,
    stop_seqs: Any,
    prompt_msgs: list[dict[str, str]],
    *,
    effort: float,
    temperature: float,
    max_tokens: int,
    tokenizer: Any = None,
) -> tuple[dict[str, Any] | None, bool, int, str, dict[str, float]]:
    pmi = renderer.build_generation_prompt(prompt_msgs, effort=effort)
    sres = sampler.sample(
        prompt=pmi,
        num_samples=1,
        sampling_params=types_mod.SamplingParams(max_tokens=max_tokens, temperature=temperature, stop=stop_seqs),
    ).result()
    seq = sres.sequences[0]
    toks = list(seq.tokens)
    lps = list(seq.logprobs) if seq.logprobs is not None else []
    parsed, _ = renderer.parse_response(toks)
    content = parsed.get("content", "")
    if isinstance(content, list):
        txt = "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    else:
        txt = str(content)
    obj, ok = parse_manifest_json(txt)
    confs: dict[str, float] = {}
    if tokenizer is not None and toks and len(lps) == len(toks):
        pieces = [tokenizer.decode([tid]) for tid in toks]
        confs = extract_symbol_confidences_from_pieces(pieces, lps)
    return obj, ok, len(toks), txt, confs


def _repair_collisions(
    sampler: Any,
    renderer: Any,
    types_mod: Any,
    stop_seqs: Any,
    collision_details: list[dict[str, Any]],
    manifest: dict[str, Any],
    ui_pack: dict[str, Any] | None,
    *,
    effort: float,
    max_tokens: int = 768,
) -> tuple[dict[str, Any], int]:
    """2nd-pass AST-verified scope collision repair!"""
    if not collision_details:
        return manifest, 0
    rep_prompt = build_collision_repair_prompt(collision_details=collision_details, ui_context=ui_pack)
    rep_obj, ok_r, toks, _, _ = _sample_manifest(
        sampler, renderer, types_mod, stop_seqs,
        [{"role": "system", "content": SYSTEM_COLLISION_REPAIR}, {"role": "user", "content": rep_prompt}],
        effort=effort, temperature=0.0, max_tokens=max_tokens,
    )
    if not ok_r or not isinstance(rep_obj, dict):
        return manifest, toks
    rep_b = rep_obj.get("bindings") if isinstance(rep_obj.get("bindings"), dict) else rep_obj
    updated = dict(manifest)
    merged_b = dict(manifest.get("bindings") or {})
    for cd in collision_details:
        k = cd["key"]
        cand = str(rep_b.get(k, "")).strip()
        forb = set(cd.get("forbidden_names") or [])
        if cand and cand not in forb and re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", cand):
            merged_b[k] = cand
    updated["bindings"] = merged_b
    return updated, toks


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bench", choices=("page", "sticky", "sourcemap", "megabundle", "props", "wasm"), required=True)
    ap.add_argument("--eval", type=Path, required=True)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--checkpoint", default="")
    ap.add_argument("--output-dir", type=Path, required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--temperature", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=2048)
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--repair-collisions", action="store_true", help="Run 2nd-pass AST collision repair on colliding bindings")
    ap.add_argument("--refine-low-conf", action="store_true", help="Run 2nd-wave LiveSymbolDictionary monotonic refinement on <0.78 confidence bindings")
    ap.add_argument("--abstain-threshold", type=float, default=0.0, help="Optional logprob confidence threshold below which renames abstain (keep original)")
    args = ap.parse_args()

    load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    rows = [json.loads(l) for l in args.eval.read_text(encoding="utf-8").splitlines() if l.strip()]
    args.output_dir.mkdir(parents=True, exist_ok=True)
    preds_dir = args.output_dir / "preds"
    preds_dir.mkdir(exist_ok=True)

    tokenizer = get_tokenizer(args.model)
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer)
    stop_seqs = renderer.get_stop_sequences()

    sc = tinker.ServiceClient()
    kwargs = {"model_path": args.checkpoint} if args.checkpoint else {"base_model": args.model}
    sampler = sc.create_sampling_client(**kwargs).result()

    try:
        if args.bench == "page":
            def _eval_page(row: dict[str, Any]) -> dict[str, Any]:
                t0 = time.monotonic()
                ext = _run_node(ENGINE, ["--mode", "extract-page"], {"html": row["min_html"]})
                ui_pack = _run_node(UI_PACK, [], {"html": ext["normalized_html"], "ref_dom": row.get("ref_dom")})
                js_b = ext.get("js_bindings") or []
                css_inv = ext.get("css_inventory") or {}
                has_any_symbols = bool(js_b or any(css_inv.get(k) for k in ("classes", "ids", "css_vars", "keyframes")))

                manifest: dict[str, Any] = {}
                json_ok = True
                gen_toks = 0
                if has_any_symbols:
                    chunks_b = group_bindings_by_scope_clusters(js_b, max_per_slice=38) or [[]]
                    merged_manifest: dict[str, Any] = {"bindings": {}, "classes": {}, "ids": {}, "css_vars": {}, "keyframes": {}}
                    for ci, b_slice in enumerate(chunks_b):
                        # Fix #4: pass previously chosen bindings from earlier slices as pinned context to prevent inter-slice collisions!
                        prev_pins = dict(list(merged_manifest["bindings"].items())[:35]) if (ci > 0 and merged_manifest["bindings"]) else None
                        u_msg = build_manifest_user_prompt(
                            code_excerpt=ext["normalized_html"],
                            ui_context=ui_pack,
                            js_bindings=b_slice,
                            css_inventory=css_inv if ci == 0 else None,
                            pinned_v1_symbols=prev_pins,
                        )
                        pred_obj, ok_j, toks, _raw, _confs = _sample_manifest(
                            sampler, renderer, types, stop_seqs,
                            [{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                            effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                        )
                        gen_toks += toks
                        if not ok_j or not pred_obj:
                            json_ok = False
                            continue
                        if ci == 0:
                            merged_manifest["virtualPath"] = pred_obj.get("virtualPath", "src/index.html")
                            merged_manifest["summary"] = pred_obj.get("summary", "")
                        for bucket in ("bindings", "classes", "ids", "css_vars", "keyframes"):
                            if isinstance(pred_obj.get(bucket), dict):
                                merged_manifest[bucket].update(pred_obj[bucket])
                    manifest = merged_manifest

                applied = _run_node(ENGINE, ["--mode", "apply-page"], {"html": row["min_html"], "manifest": manifest})
                # Optional 2nd-pass AST collision repair!
                col_details = (applied.get("stats") or {}).get("collision_details") or []
                if args.repair_collisions and col_details:
                    manifest, rep_toks = _repair_collisions(
                        sampler, renderer, types, stop_seqs, col_details, manifest, ui_pack, effort=0.0,
                    )
                    gen_toks += rep_toks
                    applied = _run_node(ENGINE, ["--mode", "apply-page"], {"html": row["min_html"], "manifest": manifest})

                demin_html = applied["deminified_html"]
                (preds_dir / f"{row['id']}.html").write_text(demin_html, encoding="utf-8")

                ver = verify_deminification(
                    demin_html,
                    orig_html=row["orig_html"],
                    min_html=row["min_html"],
                    ref_png=ROOT / row["ref_png"],
                    ref_dom=row["ref_dom"],
                    orig_js_info=row["orig_js_info"],
                    mangled_classes=row.get("mangled_classes") or {},
                    mangled_vars=row.get("mangled_vars") or {},
                    mangled_ids=row.get("mangled_ids") or {},
                    mangled_keyframes=row.get("mangled_keyframes") or {},
                )
                return {
                    "id": row["id"],
                    "category": row.get("category", "unknown"),
                    "passed": bool(ver["passed"]),
                    "score": float(ver["score"]),
                    "ssim": float(ver.get("ssim", 0.0)),
                    "html_valid": bool(ver.get("html_valid", False)),
                    "js_syntax_ok": bool(ver.get("js_syntax_ok", False)),
                    "runtime_errors": int(ver.get("runtime_errors", 0)),
                    "interact_errors": int(ver.get("interact_errors", 0)),
                    "format_score": float(ver.get("format_score", 0.0)),
                    "naming_score": float(ver.get("naming_score", 0.0)),
                    "js_meaningful_ratio": float(ver.get("js_meaningful_ratio", 0.0)),
                    "css_demangle_rate": float(ver.get("css_demangle_rate", 0.0)),
                    "vocab_f1": float(ver.get("vocab_f1", 0.0)),
                    "json_ok": json_ok,
                    "js_collisions": int((applied.get("stats") or {}).get("js_collisions", 0)),
                    "js_applied": int((applied.get("stats") or {}).get("js_bindings_applied", 0)),
                    "sourcemaps_emitted": len(applied.get("sourcemaps") or []),
                    "generated_tokens": gen_toks,
                    "latency_s": round(time.monotonic() - t0, 2),
                }

            results = []
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                futs = {pool.submit(_eval_page, r): r for r in rows}
                for idx, fut in enumerate(as_completed(futs), 1):
                    rec = fut.result()
                    results.append(rec)
                    pr = sum(1 for x in results if x["passed"]) / len(results)
                    print(
                        f"[{idx:2d}/{len(rows)}] {rec['category']:19s} ok={str(rec['passed']):5s} "
                        f"score={rec['score']:.3f} ssim={rec['ssim']:.3f} rt={rec['runtime_errors']} "
                        f"col={rec['js_collisions']:2d} f1={rec['vocab_f1']:.2f} tok={rec['generated_tokens']:4d} (pass={pr*100:.1f}%)",
                        flush=True,
                    )

            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            by_cat: dict[str, Any] = {}
            for cat in sorted({r["category"] for r in results}):
                sub = [r for r in results if r["category"] == cat]
                by_cat[cat] = {
                    "count": len(sub),
                    "passed": sum(1 for x in sub if x["passed"]),
                    "pass_rate": round(sum(1 for x in sub if x["passed"]) / len(sub), 4),
                    "mean_score": round(statistics.fmean(x["score"] for x in sub), 4),
                    "mean_ssim": round(statistics.fmean(x["ssim"] for x in sub), 4),
                    "mean_vocab_f1": round(statistics.fmean(x["vocab_f1"] for x in sub), 4),
                    "total_collisions": sum(x["js_collisions"] for x in sub),
                    "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in sub), 1),
                }
            tot_app = sum(x["js_applied"] for x in results)
            tot_col = sum(x["js_collisions"] for x in results)
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "effort": args.effort,
                "repair_collisions": args.repair_collisions,
                "overall": {
                    "count": len(results),
                    "passed": sum(1 for x in results if x["passed"]),
                    "pass_rate": round(sum(1 for x in results if x["passed"]) / max(1, len(results)), 4),
                    "mean_score": round(statistics.fmean(x["score"] for x in results), 4),
                    "mean_ssim": round(statistics.fmean(x["ssim"] for x in results), 4),
                    "js_syntax_ok_rate": round(sum(1 for x in results if x["js_syntax_ok"]) / max(1, len(results)), 4),
                    "zero_runtime_err_rate": round(sum(1 for x in results if x["runtime_errors"] == 0 and x["interact_errors"] == 0) / max(1, len(results)), 4),
                    "mean_format": round(statistics.fmean(x["format_score"] for x in results), 4),
                    "mean_naming": round(statistics.fmean(x["naming_score"] for x in results), 4),
                    "mean_js_meaningful": round(statistics.fmean(x["js_meaningful_ratio"] for x in results), 4),
                    "mean_css_demangle": round(statistics.fmean(x["css_demangle_rate"] for x in results), 4),
                    "mean_vocab_f1": round(statistics.fmean(x["vocab_f1"] for x in results), 4),
                    "json_valid_rate": round(sum(1 for x in results if x["json_ok"]) / max(1, len(results)), 4),
                    "total_js_applied": tot_app,
                    "total_js_collisions": tot_col,
                    "collision_rate": round(tot_col / max(1, tot_app + tot_col), 4),
                    "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
                },
                "by_category": by_cat,
            }

        elif args.bench == "sticky":
            def _eval_sticky(row: dict[str, Any]) -> dict[str, Any]:
                prompt_msgs = [{"role": m["role"], "content": m["content"]} for m in row["messages"][:-1]]
                pred_obj, json_ok, toks, _raw, _confs = _sample_manifest(
                    sampler, renderer, types, stop_seqs, prompt_msgs,
                    effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                )
                apply_res = _run_node(ENGINE, ["--mode", "apply-js"], {
                    "code": row["v2_normalized_code"],
                    "manifest": pred_obj or {},
                    "already_normalized": True,
                })
                col_details = (apply_res.get("stats") or {}).get("collision_details") or []
                if args.repair_collisions and col_details and pred_obj:
                    pred_obj, rep_toks = _repair_collisions(
                        sampler, renderer, types, stop_seqs, col_details, pred_obj, None, effort=0.0,
                    )
                    toks += rep_toks
                    apply_res = _run_node(ENGINE, ["--mode", "apply-js"], {
                        "code": row["v2_normalized_code"],
                        "manifest": pred_obj,
                        "already_normalized": True,
                    })
                st = apply_res.get("stats") or {}
                sc_dict = score_manifest_prediction(
                    pred_obj,
                    row["gt_manifest"],
                    pinned_v1_symbols=row.get("pinned_v1_symbols") or None,
                    apply_stats=st,
                )
                return {
                    "id": row["id"],
                    "repo": row.get("repo"),
                    "json_ok": json_ok,
                    "ast_ok": bool(apply_res.get("ok") and st.get("syntax_verified")),
                    "collisions": int(st.get("collisions", 0)),
                    "sourcemap_ok": bool(apply_res.get("sourcemap")),
                    "reward": sc_dict["reward"],
                    "r_valid": sc_dict["r_valid"],
                    "r_semantic": sc_dict["r_semantic"],
                    "r_sticky": sc_dict["r_sticky"],
                    "r_coherence": sc_dict["r_coherence"],
                    "generated_tokens": toks,
                }

            results = []
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for idx, rec in enumerate(pool.map(_eval_sticky, rows), 1):
                    results.append(rec)
                    print(
                        f"[{idx:2d}/{len(rows)}] json={str(rec['json_ok']):5s} ast={str(rec['ast_ok']):5s} "
                        f"col={rec['collisions']} sticky={rec['r_sticky']:.3f} sem={rec['r_semantic']:.3f} "
                        f"coh={rec['r_coherence']:.3f} tok={rec['generated_tokens']:4d}",
                        flush=True,
                    )
            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "effort": args.effort,
                "repair_collisions": args.repair_collisions,
                "count": len(results),
                "json_valid_rate": round(sum(1 for x in results if x["json_ok"]) / max(1, len(results)), 4),
                "ast_valid_rate": round(sum(1 for x in results if x["ast_ok"]) / max(1, len(results)), 4),
                "zero_collision_rate": round(sum(1 for x in results if x["collisions"] == 0) / max(1, len(results)), 4),
                "total_collisions": sum(x["collisions"] for x in results),
                "mean_stickiness": round(statistics.fmean(x["r_sticky"] for x in results), 4),
                "mean_semantic_f1": round(statistics.fmean(x["r_semantic"] for x in results), 4),
                "mean_coherence": round(statistics.fmean(x["r_coherence"] for x in results), 4),
                "mean_reward": round(statistics.fmean(x["reward"] for x in results), 4),
                "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
            }

        elif args.bench == "sourcemap":
            _WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9]{2,}")

            def _vocab(code: str) -> set[str]:
                out = set()
                for tok in _WORD_RE.findall(code):
                    for part in re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z]|$)", tok):
                        if len(part) >= 3:
                            out.add(part.lower())
                return out

            def _eval_sm(row: dict[str, Any]) -> dict[str, Any]:
                min_code = row.get("min_code") or ""
                if not min_code:
                    m = re.search(r"```(?:javascript|js|css)\n([\s\S]*?)```", row["messages"][1]["content"])
                    min_code = m.group(1) if m else ""
                gt_code = row["messages"][2]["content"]
                ext = _run_node(ENGINE, ["--mode", "extract-js"], {"code": min_code})
                ui_pack = _run_node(UI_PACK, [], {"code": ext["normalized_code"]})
                u_msg = build_manifest_user_prompt(
                    code_excerpt=ext["normalized_code"],
                    ui_context=ui_pack,
                    js_bindings=ext.get("bindings") or [],
                )
                pred_obj, json_ok, toks, _raw, _confs = _sample_manifest(
                    sampler, renderer, types, stop_seqs,
                    [{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                    effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                )
                applied = _run_node(ENGINE, ["--mode", "apply-js"], {
                    "code": ext["normalized_code"],
                    "manifest": pred_obj or {},
                    "already_normalized": True,
                })
                col_details = (applied.get("stats") or {}).get("collision_details") or []
                if args.repair_collisions and col_details and pred_obj:
                    pred_obj, rep_toks = _repair_collisions(
                        sampler, renderer, types, stop_seqs, col_details, pred_obj, ui_pack, effort=0.0,
                    )
                    toks += rep_toks
                    applied = _run_node(ENGINE, ["--mode", "apply-js"], {
                        "code": ext["normalized_code"],
                        "manifest": pred_obj,
                        "already_normalized": True,
                    })
                pred_code = applied["code"]
                pv, gv = _vocab(pred_code), _vocab(gt_code)
                inter = len(pv & gv)
                f1 = (2 * inter / (len(pv) + len(gv))) if (pv and gv) else 0.0
                ast_ok = bool(applied.get("ok") and (applied.get("stats") or {}).get("syntax_verified"))
                return {
                    "id": row["id"],
                    "passed": bool(ast_ok and json_ok and f1 >= 0.30),
                    "ast_ok": ast_ok,
                    "json_ok": json_ok,
                    "sourcemap_ok": bool(applied.get("sourcemap")),
                    "vocab_f1": round(f1, 4),
                    "bindings_applied": int((applied.get("stats") or {}).get("applied", 0)),
                    "collisions": int((applied.get("stats") or {}).get("collisions", 0)),
                    "generated_tokens": toks,
                }

            results = []
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for idx, rec in enumerate(pool.map(_eval_sm, rows), 1):
                    results.append(rec)
                    print(
                        f"[{idx:2d}/{len(rows)}] ok={str(rec['passed']):5s} ast={str(rec['ast_ok']):5s} "
                        f"sm={str(rec['sourcemap_ok']):5s} col={rec['collisions']:2d} f1={rec['vocab_f1']:.3f} "
                        f"applied={rec['bindings_applied']:3d} tok={rec['generated_tokens']:4d}",
                        flush=True,
                    )
            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "effort": args.effort,
                "repair_collisions": args.repair_collisions,
                "count": len(results),
                "passed": sum(1 for x in results if x["passed"]),
                "pass_rate": round(sum(1 for x in results if x["passed"]) / max(1, len(results)), 4),
                "ast_valid_rate": round(sum(1 for x in results if x["ast_ok"]) / max(1, len(results)), 4),
                "sourcemap_rate": round(sum(1 for x in results if x["sourcemap_ok"]) / max(1, len(results)), 4),
                "mean_vocab_f1": round(statistics.fmean(x["vocab_f1"] for x in results), 4),
                "total_collisions": sum(x["collisions"] for x in results),
                "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
            }

        elif args.bench == "props":
            # Evaluates mangled properties, Closure ADVANCED (with polymorphic props + runtime parity!),
            # long-context, multimodal Canvas/WebGL vision, CSS-in-JS/Closed Shadow DOM, SSR, & Anchorless Algo!
            def _eval_props(row: dict[str, Any]) -> dict[str, Any]:
                img_path = resolve_dataset_image(row.get("image_path"), args.eval)
                pil_img = None
                if img_path and Path(img_path).is_file():
                    from PIL import Image
                    with Image.open(img_path) as im:
                        pil_img = im.convert("RGB")
                        if pil_img.width > 640 or pil_img.height > 400:
                            pil_img.thumbnail((640, 400))
                prompt_msgs = []
                for m in row["messages"][:-1]:
                    content: Any = m["content"]
                    if m["role"] == "user" and pil_img is not None and isinstance(content, str):
                        content = [{"type": "image", "image": pil_img}, {"type": "text", "text": content}]
                    prompt_msgs.append({"role": m["role"], "content": content})
                pred_obj, json_ok, toks, _, confs = _sample_manifest(
                    sampler, renderer, types, stop_seqs, prompt_msgs,
                    effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                    tokenizer=tokenizer,
                )
                eff_manifest = dict(pred_obj) if isinstance(pred_obj, dict) else {}
                if args.abstain_threshold > 0.0 and confs:
                    if isinstance(eff_manifest.get("bindings"), dict):
                        eff_manifest["bindings"] = {
                            k: v for k, v in eff_manifest["bindings"].items()
                            if confs.get(k, 1.0) >= args.abstain_threshold
                        }
                    if isinstance(eff_manifest.get("prop_renames"), dict):
                        eff_manifest["prop_renames"] = {
                            k: v for k, v in eff_manifest["prop_renames"].items()
                            if confs.get(k, 1.0) >= args.abstain_threshold
                        }
                is_page_row = bool(row.get("min_html"))
                if is_page_row:
                    apply_res = _run_node(ENGINE, ["--mode", "apply-page"], {
                        "html": row["min_html"],
                        "manifest": eff_manifest,
                    })
                    st = apply_res.get("stats") or {}
                    ast_ok = bool(apply_res.get("ok"))
                else:
                    apply_res = _run_node(ENGINE, ["--mode", "apply-js"], {
                        "code": row["normalized_code"],
                        "manifest": eff_manifest,
                        "already_normalized": True,
                        "closure_mode": bool(row.get("closure_mode")),
                        "verify_parity": bool(row.get("parity_harness")),
                        "parity_harness": str(row.get("parity_harness") or ""),
                    })
                    st = apply_res.get("stats") or {}
                    ast_ok = bool(apply_res.get("ok") and st.get("syntax_verified"))

                gt_mf = row.get("gt_manifest") or {}
                gt_props = gt_mf.get("prop_renames") or {}
                gt_bindings = gt_mf.get("bindings") or {}
                gt_classes = gt_mf.get("classes") or {}
                gt_prefixes = gt_mf.get("css_prefixes") or {}
                landed_props = st.get("applied_prop_map") if isinstance(st.get("applied_prop_map"), dict) else (eff_manifest.get("prop_renames") or {})
                landed_bindings = st.get("applied_map") if isinstance(st.get("applied_map"), dict) else (eff_manifest.get("bindings") or {})
                pred_classes = eff_manifest.get("classes") if isinstance(eff_manifest.get("classes"), dict) else {}
                pred_prefixes = eff_manifest.get("css_prefixes") if isinstance(eff_manifest.get("css_prefixes"), dict) else {}

                p_scores = [subtoken_f1(str(landed_props.get(k, "")), str(v)) for k, v in gt_props.items()] if gt_props else [1.0]
                b_scores = [subtoken_f1(str(landed_bindings.get(k, "")), str(v)) for k, v in gt_bindings.items()] if gt_bindings else [1.0]
                c_items = list(gt_classes.items()) + list(gt_prefixes.items())
                c_pred = {**pred_classes, **pred_prefixes}
                c_scores = [subtoken_f1(str(c_pred.get(k, "")), str(v)) for k, v in c_items] if c_items else [1.0]
                p_cov = (sum(1 for k in gt_props if k in landed_props) / max(1, len(gt_props))) if gt_props else 1.0
                b_cov = (sum(1 for k in gt_bindings if k in landed_bindings) / max(1, len(gt_bindings))) if gt_bindings else 1.0

                sym_points: list[tuple[float, float]] = []
                for k, gt_v in gt_bindings.items():
                    if k in landed_bindings:
                        sym_points.append((float(confs.get(k, 0.75)), subtoken_f1(str(landed_bindings[k]), str(gt_v))))
                for k, gt_v in gt_props.items():
                    if k in landed_props:
                        sym_points.append((float(confs.get(k, 0.75)), subtoken_f1(str(landed_props[k]), str(gt_v))))

                sc_dict = score_manifest_prediction(eff_manifest, gt_mf, apply_stats=st, strict_v6=True)
                return {
                    "id": row["id"],
                    "repo": row.get("repo"),
                    "json_ok": json_ok,
                    "ast_ok": ast_ok,
                    "props_applied": int(st.get("props_applied", 0)),
                    "collisions": int(st.get("collisions", st.get("js_collisions", 0))),
                    "runtime_parity_verified": st.get("runtime_parity_verified"),
                    "prop_f1": round(sum(p_scores) / max(1, len(p_scores)), 4),
                    "binding_f1": round(sum(b_scores) / max(1, len(b_scores)), 4),
                    "css_f1": round(sum(c_scores) / max(1, len(c_scores)), 4),
                    "prop_coverage": round(p_cov, 4),
                    "binding_coverage": round(b_cov, 4),
                    "overall_semantic_f1": sc_dict["r_semantic"],
                    "reward": sc_dict["reward"],
                    "sym_points": sym_points,
                    "gt_sym_total": len(gt_bindings) + len(gt_props),
                    "generated_tokens": toks,
                }

            results = []
            all_sym_pts: list[tuple[float, float]] = []
            tot_gt_syms = 0
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for idx, rec in enumerate(pool.map(_eval_props, rows), 1):
                    all_sym_pts.extend(rec.pop("sym_points", []))
                    tot_gt_syms += int(rec.pop("gt_sym_total", 0))
                    results.append(rec)
                    print(
                        f"[{idx:2d}/{len(rows)}] json={str(rec['json_ok']):5s} ast={str(rec['ast_ok']):5s} "
                        f"props={rec['props_applied']:2d} col={rec['collisions']:2d} propF1={rec['prop_f1']:.3f} "
                        f"bindF1={rec['binding_f1']:.3f} cssF1={rec['css_f1']:.3f} cov={rec['prop_coverage']:.2f} tok={rec['generated_tokens']:4d}",
                        flush=True,
                    )
            selective_curve = {}
            for thr in (0.0, 0.50, 0.70, 0.85):
                kept = [f1 for c, f1 in all_sym_pts if c >= thr]
                selective_curve[f"conf>={thr:.2f}"] = {
                    "coverage": round(len(kept) / max(1, tot_gt_syms), 4),
                    "landed_f1": round(statistics.fmean(kept), 4) if kept else 0.0,
                }
            parity_tested = [x for x in results if x.get("runtime_parity_verified") is not None]
            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "effort": args.effort,
                "abstain_threshold": args.abstain_threshold,
                "count": len(results),
                "json_valid_rate": round(sum(1 for x in results if x["json_ok"]) / max(1, len(results)), 4),
                "ast_valid_rate": round(sum(1 for x in results if x["ast_ok"]) / max(1, len(results)), 4),
                "total_props_applied": sum(x["props_applied"] for x in results),
                "total_collisions": sum(x["collisions"] for x in results),
                "mean_prop_f1": round(statistics.fmean(x["prop_f1"] for x in results), 4),
                "mean_binding_f1": round(statistics.fmean(x["binding_f1"] for x in results), 4),
                "mean_css_f1": round(statistics.fmean(x["css_f1"] for x in results), 4),
                "mean_prop_coverage": round(statistics.fmean(x["prop_coverage"] for x in results), 4),
                "mean_binding_coverage": round(statistics.fmean(x["binding_coverage"] for x in results), 4),
                "mean_semantic_f1": round(statistics.fmean(x["overall_semantic_f1"] for x in results), 4),
                "mean_reward": round(statistics.fmean(x["reward"] for x in results), 4),
                **(
                    {"runtime_parity_rate": round(sum(1 for x in parity_tested if x["runtime_parity_verified"]) / len(parity_tested), 4)}
                    if parity_tested else {}
                ),
                "selective_curve": selective_curve,
                "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
            }

        elif args.bench == "wasm":
            # WebAssembly (.wasm) Decompilation & Editable JS Lift Parity Benchmark!
            def _eval_wasm(row: dict[str, Any]) -> dict[str, Any]:
                prompt_msgs = [{"role": m["role"], "content": m["content"]} for m in row["messages"][:-1]]
                pred_obj, json_ok, toks, _, _ = _sample_manifest(
                    sampler, renderer, types, stop_seqs, prompt_msgs,
                    effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                    tokenizer=tokenizer,
                )
                gt_mf = row.get("gt_manifest") or {}
                gt_fns = gt_mf.get("functions") or {}
                pr_fns = (pred_obj.get("functions") if isinstance(pred_obj, dict) and isinstance(pred_obj.get("functions"), dict) else {})
                fn_scores = [subtoken_f1(str(pr_fns.get(k, "")), str(v)) for k, v in gt_fns.items()] if gt_fns else [1.0]
                vp_f1 = subtoken_f1(str((pred_obj or {}).get("virtualPath", "")), str(gt_mf.get("virtualPath", "")))
                lifted_js = str((pred_obj or {}).get("lifted_js") or "").strip()

                parity_ok = False
                parity_rate = 0.0
                pres = {}
                if lifted_js and row.get("wasm_b64") and row.get("test_specs"):
                    from node_rpc_pool import get_rpc_pool
                    pres = get_rpc_pool(size=4).call('verify-wasm',{'wasm_b64':row['wasm_b64'],
                        'lifted_js':lifted_js,'test_specs':row['test_specs']})
                    parity_ok = bool(pres.get("ok"))
                    parity_rate = float(pres.get("parity_rate", 0.0))
                return {
                    "id": row["id"],
                    "category": row.get("category"),
                    "json_ok": json_ok,
                    "fn_f1": round(sum(fn_scores) / max(1, len(fn_scores)), 4),
                    "vp_f1": round(vp_f1, 4),
                    "lifted_present": bool(lifted_js),
                    "wasm_parity_ok": parity_ok,
                    "wasm_parity_rate": round(parity_rate, 4),
                    "generated_tokens": toks,
                    "predicted_manifest":pred_obj,
                    "parity_details":pres,
                }

            results = []
            with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for idx, rec in enumerate(pool.map(_eval_wasm, rows), 1):
                    results.append(rec)
                    print(
                        f"[{idx:2d}/{len(rows)}] {str(rec['category']):10s} json={str(rec['json_ok']):5s} "
                        f"fnF1={rec['fn_f1']:.3f} vpF1={rec['vp_f1']:.3f} wasmParity={str(rec['wasm_parity_ok']):5s} "
                        f"({rec['wasm_parity_rate']*100:5.1f}%) tok={rec['generated_tokens']:4d}",
                        flush=True,
                    )
            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "count": len(results),
                "json_valid_rate": round(sum(1 for x in results if x["json_ok"]) / max(1, len(results)), 4),
                "mean_fn_f1": round(statistics.fmean(x["fn_f1"] for x in results), 4),
                "mean_vp_f1": round(statistics.fmean(x["vp_f1"] for x in results), 4),
                "wasm_exact_parity_rate": round(sum(1 for x in results if x["wasm_parity_ok"]) / max(1, len(results)), 4),
                "mean_wasm_vector_parity": round(statistics.fmean(x["wasm_parity_rate"] for x in results), 4),
                "mean_tokens": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
            }

        else:  # megabundle (6th held-out benchmark: Unbundle -> Parallel Wave + LiveSymbolDictionary -> Retroactive Sync!)
            def _eval_megabundle(row: dict[str, Any]) -> dict[str, Any]:
                t0 = time.monotonic()
                ub = _run_node(
                    UNBUNDLER, ["--mode", "unbundle"],
                    {"code": row["bundle_code"], "max_module_chars": 10000, "min_split_chars": 10000},
                    timeout_s=40,
                )
                mods = ub.get("modules") or []
                # Group modules into parallel topological waves (same dependency depth runs concurrently!)
                depth_by_id: dict[str, int] = {}
                for mod in mods:
                    mid = str(mod["id"])
                    deps = [str(d) for d in (mod.get("deps") or []) if str(d) in depth_by_id]
                    depth_by_id[mid] = (max(depth_by_id[d] for d in deps) + 1) if deps else 0
                waves: dict[int, list[dict[str, Any]]] = {}
                for mod in mods:
                    waves.setdefault(depth_by_id[str(mod["id"])], []).append(mod)

                live_dict = LiveSymbolDictionary(lock_threshold=0.85, upgrade_margin=0.03)
                named_by_mod_id: dict[str, tuple[str, list[str]]] = {}
                mod_records: list[dict[str, Any]] = []
                tot_toks = 0

                # Wave-parallel execution: all modules at the same topological depth run IN PARALLEL!
                for wave_idx in sorted(waves.keys()):
                    wave_mods = waves[wave_idx]

                    def _run_one_mod(mod: dict[str, Any]) -> dict[str, Any]:
                        ext = _run_node(ENGINE, ["--mode", "extract-js"], {"code": mod["code"], "deobfuscate": False})
                        ui_pack = _run_node(UI_PACK, [], {"code": ext["normalized_code"]})
                        imp_sigs: dict[str, list[str]] = {}
                        for dep_id in (mod.get("deps") or []):
                            if str(dep_id) in named_by_mod_id:
                                dvp, dexps = named_by_mod_id[str(dep_id)]
                                if dexps:
                                    imp_sigs[dvp] = dexps[:8]

                        js_b = ext.get("bindings") or []
                        # Fix #3: ONLY share `s0:<name>` across modules for flat bundles (`rollup_vite_dag`)!
                        # Isolated Webpack modules keep per-module canonical IDs so unrelated `s0:e` never collide!
                        is_flat = str(ub.get("bundler", "")) == "rollup_vite_dag"
                        local_to_canon = (
                            {b["key"]: f"flat_s0:{b['name']}" for b in js_b if b.get("scope_id") == "s0" and b.get("refs", 0) >= 2}
                            if is_flat
                            else {b["key"]: f"mod:{mod['id']}:{b['key']}" for b in js_b}
                        )
                        pinned_locked, _prov = live_dict.get_constraints_for_module(local_to_canon)

                        chunks_b = group_bindings_by_scope_clusters(js_b, max_per_slice=38) or [[]]
                        merged_m: dict[str, Any] = {"virtualPath": f"src/{mod['id']}.js", "bindings": {}}
                        merged_confs: dict[str, float] = {}
                        mod_json_ok = True
                        m_toks = 0
                        for ci, b_slice in enumerate(chunks_b):
                            if not b_slice:
                                continue
                            slice_keys = {b["key"] for b in b_slice}
                            slice_pins = {k: v for k, v in pinned_locked.items() if k in slice_keys}
                            # Fix #4: include up to 25 previously chosen names from earlier slices of the same module!
                            if ci > 0 and merged_m["bindings"]:
                                for pk, pv in list(merged_m["bindings"].items())[:25]:
                                    slice_pins.setdefault(pk, pv)
                            u_msg = build_manifest_user_prompt(
                                code_excerpt=ext["normalized_code"],
                                ui_context=ui_pack,
                                js_bindings=b_slice,
                                pinned_v1_symbols=slice_pins or None,
                                imported_signatures=imp_sigs or None,
                            )
                            pred_obj, ok_j, toks, _, confs = _sample_manifest(
                                sampler, renderer, types, stop_seqs,
                                [{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                                effort=args.effort, temperature=args.temperature, max_tokens=args.max_tokens,
                                tokenizer=tokenizer,
                            )
                            m_toks += toks
                            if not ok_j or not pred_obj:
                                mod_json_ok = False
                                continue
                            if ci == 0 and pred_obj.get("virtualPath"):
                                merged_m["virtualPath"] = str(pred_obj["virtualPath"])
                            if isinstance(pred_obj.get("bindings"), dict):
                                merged_m["bindings"].update(pred_obj["bindings"])
                            merged_confs.update(confs)
                        return {
                            "mod": mod,
                            "ext": ext,
                            "ui_pack": ui_pack,
                            "imp_sigs": imp_sigs,
                            "manifest": merged_m,
                            "confidences": merged_confs,
                            "local_to_canon": local_to_canon,
                            "json_ok": mod_json_ok,
                            "tokens": m_toks,
                        }

                    with ThreadPoolExecutor(max_workers=min(8, len(wave_mods))) as wpool:
                        wave_res = list(wpool.map(_run_one_mod, wave_mods))

                    # Update LiveSymbolDictionary monotonically from every module in this wave!
                    for wr in wave_res:
                        tot_toks += wr["tokens"]
                        bmap = (wr["manifest"] or {}).get("bindings") or {}
                        confs = wr["confidences"] or {}
                        for lk, cid in wr["local_to_canon"].items():
                            if lk in bmap:
                                live_dict.observe(cid, bmap[lk], confs.get(lk, 0.72), source=str(wr["mod"]["id"]))
                        s0_exps = [v for k, v in bmap.items() if k.startswith("s0:")][:10]
                        named_by_mod_id[str(wr["mod"]["id"])] = (wr["manifest"]["virtualPath"], s0_exps)
                        mod_records.append(wr)

                # Fix #6: Optional 2nd-Wave Low-Confidence Refinement Pass via LiveSymbolDictionary!
                # Re-queries ONLY `< 0.78` confidence bindings with all `>= 0.85` locked neighbors in context,
                # accepting ONLY monotonic confidence upgrades (`new_conf > old_conf + 0.03`)!
                low_conf_upgrades = 0
                if args.refine_low_conf:
                    def _refine_one_mod(wr: dict[str, Any]) -> tuple[dict[str, Any], int, int]:
                        bmap = (wr["manifest"] or {}).get("bindings") or {}
                        confs = wr["confidences"] or {}
                        js_b = wr["ext"].get("bindings") or []
                        low_objs = [b for b in js_b if b["key"] in bmap and confs.get(b["key"], 1.0) < 0.78][:25]
                        high_pins = {k: v for k, v in bmap.items() if confs.get(k, 0.0) >= 0.85}
                        if not low_objs or not high_pins:
                            return wr, 0, 0
                        # Include updated 1-hop signatures from ALL modules now named!
                        full_sigs = dict(wr.get("imp_sigs") or {})
                        for dep_id in (wr["mod"].get("deps") or []):
                            if str(dep_id) in named_by_mod_id:
                                dvp, dexps = named_by_mod_id[str(dep_id)]
                                if dexps:
                                    full_sigs[dvp] = dexps[:8]
                        u_msg = build_manifest_user_prompt(
                            code_excerpt=wr["ext"]["normalized_code"],
                            ui_context=wr["ui_pack"],
                            js_bindings=low_objs,
                            pinned_v1_symbols=dict(list(high_pins.items())[:40]),
                            pinned_virtual_path=wr["manifest"].get("virtualPath"),
                            imported_signatures=full_sigs or None,
                        )
                        pred_obj, ok_j, r_toks, _, r_confs = _sample_manifest(
                            sampler, renderer, types, stop_seqs,
                            [{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                            effort=args.effort, temperature=0.0, max_tokens=1024,
                            tokenizer=tokenizer,
                        )
                        ups = 0
                        if ok_j and isinstance(pred_obj, dict) and isinstance(pred_obj.get("bindings"), dict):
                            for b in low_objs:
                                lk = b["key"]
                                cand = str(pred_obj["bindings"].get(lk, "")).strip()
                                new_c = float(r_confs.get(lk, 0.0))
                                old_c = float(confs.get(lk, 0.0))
                                if cand and new_c > old_c + 0.03:
                                    bmap[lk] = cand
                                    confs[lk] = new_c
                                    cid = wr["local_to_canon"].get(lk)
                                    if cid:
                                        live_dict.observe(cid, cand, new_c, source=f"{wr['mod']['id']}:refine")
                                    ups += 1
                        return wr, r_toks, ups

                    with ThreadPoolExecutor(max_workers=min(6, max(1, len(mod_records)))) as rpool:
                        ref_out = list(rpool.map(_refine_one_mod, mod_records))
                    mod_records = [x[0] for x in ref_out]
                    tot_toks += sum(x[1] for x in ref_out)
                    low_conf_upgrades = sum(x[2] for x in ref_out)

                # Retroactively reconcile ALL modules with the converged LiveSymbolDictionary + AST apply + optional repair!
                pred_vpaths: list[str] = []
                pred_names: set[str] = set()
                tot_applied = 0
                tot_collisions = 0
                ast_ok_cnt = 0
                sm_ok_cnt = 0
                json_ok_cnt = 0

                tot_extracted_bindings = 0
                rebundle_mods: list[dict[str, Any]] = []
                is_flat_bundle = str(ub.get("bundler", "")) == "rollup_vite_dag"

                # For flat Rollup/Vite/esbuild bundles, pre-assign globally unique s0 names across ALL chunks
                # and collect `flat_s0_orig_to_new` so cross-chunk declarations never collide & free refs stay linked!
                used_flat_s0: set[str] = set()
                flat_s0_orig_to_new: dict[str, str] = {}
                reconciled_manifests: list[dict[str, Any]] = []
                if is_flat_bundle:
                    for wr in mod_records:
                        for b in (wr["ext"].get("bindings") or []):
                            if b.get("scope_id") == "s0":
                                for tn in (b.get("taken_in_scope") or []):
                                    used_flat_s0.add(tn)
                for wr in mod_records:
                    fm = live_dict.reconcile_manifest(wr["manifest"], wr["local_to_canon"])
                    if args.abstain_threshold > 0.0 and wr.get("confidences"):
                        fm = dict(fm)
                        fm["bindings"] = {
                            k: v for k, v in (fm.get("bindings") or {}).items()
                            if wr["confidences"].get(k, 1.0) >= args.abstain_threshold
                        }
                    if is_flat_bundle:
                        fm = dict(fm)
                        fb = dict(fm.get("bindings") or {})
                        for k, v in list(fb.items()):
                            if k.startswith("s0:") and isinstance(v, str) and v.strip():
                                orig_n = k[3:]
                                cand = v.strip()
                                if orig_n in flat_s0_orig_to_new:
                                    cand = flat_s0_orig_to_new[orig_n]
                                else:
                                    base_c = cand
                                    suf = 2
                                    while cand in used_flat_s0:
                                        cand = f"{base_c}{suf}"
                                        suf += 1
                                    used_flat_s0.add(cand)
                                    flat_s0_orig_to_new[orig_n] = cand
                                fb[k] = cand
                        fm["bindings"] = fb
                    reconciled_manifests.append(fm)

                for wr, final_m in zip(mod_records, reconciled_manifests):
                    tot_extracted_bindings += len(wr["ext"].get("bindings") or [])
                    apply_payload: dict[str, Any] = {
                        "code": wr["ext"]["normalized_code"],
                        "manifest": final_m,
                        "already_normalized": True,
                    }
                    if is_flat_bundle:
                        # Exclude this chunk's own s0 renamed targets from forbidden_root_names so its own decls apply cleanly
                        own_s0_targets = {v for k, v in (final_m.get("bindings") or {}).items() if k.startswith("s0:")}
                        apply_payload["forbidden_root_names"] = sorted(used_flat_s0 - own_s0_targets)
                        apply_payload["cross_chunk_global_renames"] = flat_s0_orig_to_new
                    applied = _run_node(ENGINE, ["--mode", "apply-js"], apply_payload)
                    col_details = (applied.get("stats") or {}).get("collision_details") or []
                    if args.repair_collisions and col_details:
                        final_m, rep_toks = _repair_collisions(
                            sampler, renderer, types, stop_seqs, col_details, final_m, wr["ui_pack"], effort=0.0,
                        )
                        tot_toks += rep_toks
                        apply_payload["manifest"] = final_m
                        applied = _run_node(ENGINE, ["--mode", "apply-js"], apply_payload)
                    st = applied.get("stats") or {}
                    if wr["json_ok"]:
                        json_ok_cnt += 1
                    if applied.get("ok") and st.get("syntax_verified"):
                        ast_ok_cnt += 1
                    if applied.get("sourcemap"):
                        sm_ok_cnt += 1
                    tot_applied += int(st.get("applied", 0))
                    tot_collisions += int(st.get("collisions", 0))
                    pred_names.update((st.get("applied_map") or {}).values())
                    pred_vpaths.append(final_m["virtualPath"])
                    rebundle_mods.append({
                        "id": wr["mod"]["id"],
                        "orig_index": wr["mod"].get("orig_index"),
                        "virtualPath": final_m["virtualPath"],
                        "code": applied["code"],
                        "deps": wr["mod"].get("deps") or [],
                        "module_param": wr["mod"].get("module_param"),
                        "exports_param": wr["mod"].get("exports_param"),
                        "req_param": wr["mod"].get("req_param"),
                    })

                # Live esbuild rebundle verification of the renamed virtual src/ repo!
                rebundle_ok = False
                if rebundle_mods:
                    with tempfile.TemporaryDirectory(prefix="wdm_eval_reb_") as rtd:
                        reb = _run_node(ROOT / "src" / "rebundle_verifier.mjs", [], {
                            "bundler": ub.get("bundler") or "rollup_vite_dag",
                            "out_dir": rtd,
                            "modules": rebundle_mods,
                        }, timeout_s=30)
                        rebundle_ok = bool(reb.get("ok"))

                # Score developer identifier subtoken F1 + virtualPath subtoken F1 + coverage + rebundle parity!
                gt_name_toks: set[str] = set()
                for n in (row.get("gt_dev_names") or []):
                    gt_name_toks |= identifier_subtokens(n)
                pr_name_toks: set[str] = set()
                for n in pred_names:
                    pr_name_toks |= identifier_subtokens(n)
                dev_f1 = (2 * len(gt_name_toks & pr_name_toks) / (len(gt_name_toks) + len(pr_name_toks))) if (gt_name_toks and pr_name_toks) else 0.0

                gt_vp_toks: set[str] = set()
                for vp in (row.get("gt_source_files") or []):
                    gt_vp_toks |= identifier_subtokens(vp)
                pr_vp_toks: set[str] = set()
                for vp in pred_vpaths:
                    pr_vp_toks |= identifier_subtokens(vp)
                vp_f1 = (2 * len(gt_vp_toks & pr_vp_toks) / (len(gt_vp_toks) + len(pr_vp_toks))) if (gt_vp_toks and pr_vp_toks) else 0.0

                n_mods = max(1, len(mods))
                return {
                    "id": row["id"],
                    "repo": row["repo"],
                    "bundler_mode": row["bundler_mode"],
                    "bundle_kb": round(row["bundle_chars"] / 1024, 1),
                    "deobfuscated": bool(ub.get("deobfuscated")),
                    "unbundled_modules": len(mods),
                    "ast_valid_rate": round(ast_ok_cnt / n_mods, 4),
                    "sourcemap_rate": round(sm_ok_cnt / n_mods, 4),
                    "json_valid_rate": round(json_ok_cnt / n_mods, 4),
                    "rebundle_ok": rebundle_ok,
                    "bindings_extracted": tot_extracted_bindings,
                    "bindings_applied": tot_applied,
                    "binding_coverage": round(tot_applied / max(1, tot_extracted_bindings), 4),
                    "collisions": tot_collisions,
                    "collision_rate": round(tot_collisions / max(1, tot_applied + tot_collisions), 4),
                    "dev_vocab_f1": round(dev_f1, 4),
                    "virtual_path_f1": round(vp_f1, 4),
                    "live_dict_stats": live_dict.stats(),
                    "pred_vpaths_sample": pred_vpaths[:6],
                    "generated_tokens": tot_toks,
                    "latency_s": round(time.monotonic() - t0, 2),
                }

            results = []
            with ThreadPoolExecutor(max_workers=min(4, args.concurrency)) as pool:
                for idx, rec in enumerate(pool.map(_eval_megabundle, rows), 1):
                    results.append(rec)
                    print(
                        f"[{idx:2d}/{len(rows)}] {rec['bundler_mode']:15s} {rec['bundle_kb']:5.1f}KB mods={rec['unbundled_modules']:2d} "
                        f"ast={rec['ast_valid_rate']*100:5.1f}% reb={str(rec['rebundle_ok']):5s} cov={rec['binding_coverage']:.2f} "
                        f"app={rec['bindings_applied']:3d} col={rec['collisions']:2d} devF1={rec['dev_vocab_f1']:.3f} vpF1={rec['virtual_path_f1']:.3f} tok={rec['generated_tokens']:5d}",
                        flush=True,
                    )
            (args.output_dir / "results.jsonl").write_text("\n".join(json.dumps(r) for r in results) + "\n", encoding="utf-8")
            tot_app = sum(x["bindings_applied"] for x in results)
            tot_ext = sum(x["bindings_extracted"] for x in results)
            tot_col = sum(x["collisions"] for x in results)
            summary = {
                "label": args.label,
                "checkpoint": args.checkpoint or args.model,
                "effort": args.effort,
                "repair_collisions": args.repair_collisions,
                "abstain_threshold": args.abstain_threshold,
                "count": len(results),
                "total_unbundled_modules": sum(x["unbundled_modules"] for x in results),
                "mean_ast_valid_rate": round(statistics.fmean(x["ast_valid_rate"] for x in results), 4),
                "mean_sourcemap_rate": round(statistics.fmean(x["sourcemap_rate"] for x in results), 4),
                "mean_json_valid_rate": round(statistics.fmean(x["json_valid_rate"] for x in results), 4),
                "rebundle_ok_rate": round(sum(1 for x in results if x["rebundle_ok"]) / max(1, len(results)), 4),
                "total_bindings_applied": tot_app,
                "mean_binding_coverage": round(tot_app / max(1, tot_ext), 4),
                "total_collisions": tot_col,
                "collision_rate": round(tot_col / max(1, tot_app + tot_col), 4),
                "mean_dev_vocab_f1": round(statistics.fmean(x["dev_vocab_f1"] for x in results), 4),
                "mean_virtual_path_f1": round(statistics.fmean(x["virtual_path_f1"] for x in results), 4),
                "mean_tokens_per_app": round(statistics.fmean(x["generated_tokens"] for x in results), 1),
            }

        (args.output_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        print(json.dumps(summary, indent=2), flush=True)
        return 0
    finally:
        try:
            sc.close("success", "web-deminify-eval-manifest").result()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
