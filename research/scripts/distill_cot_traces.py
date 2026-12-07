#!/usr/bin/env python3
"""Distill verifier-certified `effort=0.5` Chain-of-Thought (`thinking`) traces from base Inkling-2-Mini.

Strictly train-only (asserts 0 overlap with dev & sealed heldout repos).
Runs base `Inkling-2-Mini` at `effort=0.5` over hard train clusters (`closure_advanced`,
`terser_mangle_props`, `webpack_mangle_*`, `es5_downleveled_swc`, `js_confuser`,
`obfuscated_extreme`, and multi-binding OSS clusters), extracts exact `<|content_thinking|>`
traces via `renderer.parse_response()`, normalizes `property_names` to bare strings,
and keeps ONLY verifier-certified completions (`100% proven`, `bad_prop_rate == 0`,
zero leaked `_1` suffixes, high `local_cov` & naming/property quality vs ground truth).

Because each kept CoT trace is paired with its OWN verified completion, there is zero
CoT-to-JSON contradiction.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import random
import re
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from cluster_prompt import parse_cluster_json  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    DEFAULT_MODEL,
    _attach_screenshot,
    detect_cluster_mode,
    load_api_key,
    score_cluster_rollout,
)

DISAMBIG_RE = re.compile(r"^[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+$")


def _extract_thinking_and_text(renderer: Any, tokens: list[int]) -> tuple[str, str]:
    msg, _ = renderer.parse_response(tokens)
    content = msg.get("content")
    if isinstance(content, str):
        return "", content.strip()
    thinking_parts: list[str] = []
    text_parts: list[str] = []
    if isinstance(content, list):
        for p in content:
            if not isinstance(p, dict):
                continue
            if p.get("type") == "thinking":
                thinking_parts.append(str(p.get("thinking") or ""))
            elif p.get("type") == "text":
                text_parts.append(str(p.get("text") or ""))
    return "\n".join(thinking_parts).strip(), "\n".join(text_parts).strip()


def _normalize_property_names_bare(parsed: dict[str, Any]) -> dict[str, Any]:
    out = dict(parsed)
    pn = out.get("property_names")
    if isinstance(pn, dict):
        clean_pn: dict[str, str] = {}
        for k, v in pn.items():
            val = v.get("name") if isinstance(v, dict) else v
            if isinstance(val, str) and val.strip():
                clean_pn[str(k)] = val.strip()
        out["property_names"] = clean_pn
    else:
        out["property_names"] = {}
    return out


def _has_leaked_disambig(parsed: dict[str, Any], mode: str) -> bool:
    units = parsed.get("units") or {}
    for spec in units.values():
        if not isinstance(spec, dict):
            continue
        if mode == "rename_manifest":
            for v in (spec.get("renames") or {}).values():
                if isinstance(v, str) and DISAMBIG_RE.match(v.strip()):
                    return True
        else:
            code = str(spec.get("code") or "")
            if re.search(r"\b[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+\b", code):
                return True
    return False


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--train-jsonl", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset/train.jsonl")
    ap.add_argument("--dev-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset")
    ap.add_argument("--out", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-4-dataset/cot_distilled.jsonl")
    ap.add_argument("--teacher", default=DEFAULT_MODEL, help="Teacher base model (e.g. thinkingmachines/Inkling-2-Small)")
    ap.add_argument("--max-candidates", type=int, default=650)
    ap.add_argument("--batch-size", type=int, default=12)
    ap.add_argument("--effort", type=float, default=0.5)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--seed", type=int, default=202612)
    args = ap.parse_args()

    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    load_api_key()
    rng = random.Random(args.seed)

    # Hard dev/heldout exclusion
    forbidden = {"docmost__docmost", "yqnn__svg-path-editor"}
    for fn in ("dev_oss_rewrite.jsonl", "dev_oss_manifest.jsonl", "dev_props_rewrite.jsonl", "dev_props_manifest.jsonl"):
        p = args.dev_dir / fn
        if p.is_file():
            with p.open("r", encoding="utf-8") as fh_d:
                for l in fh_d:
                    if l.strip():
                        forbidden.add(str(json.loads(l).get("repo") or ""))

    with args.train_jsonl.open("r", encoding="utf-8") as fh_in:
        all_rows = [json.loads(l) for l in fh_in if l.strip()]
    all_rows = [r for r in all_rows if str(r.get("repo") or "") not in forbidden]

    # Prioritize hard clusters: ALL property-bearing + ALL hard compilers (Closure/SWC/js_confuser/obf/webpack5) + diverse OSS
    done_keys: set[tuple[str, str, str, str]] = set()
    if args.resume and args.out.is_file():
        with args.out.open("r", encoding="utf-8") as fh_o:
            for l in fh_o:
                if not l.strip():
                    continue
                try:
                    d = json.loads(l)
                    done_keys.add((str(d.get("repo") or ""), str(d.get("asset") or ""), str(d.get("cluster_id") or ""), str(d.get("cluster_mode") or "")))
                except Exception:
                    pass

    prop_rows = []
    hard_rows = []
    oss_rows = []
    for r in all_rows:
        rkey = (str(r.get("repo") or ""), str(r.get("asset") or ""), str(r.get("cluster_id") or ""), str(r.get("cluster_mode") or ""))
        if rkey in done_keys:
            continue
        t = json.loads(r["assistant_target"])
        p_chars = sum(len(str(m.get("content") or "")) for m in (r.get("messages") or []))
        if p_chars > 18000:
            continue
        prof = str(r.get("compiler_variant") or "")
        if t.get("property_names"):
            prop_rows.append(r)
        elif prof in ("closure_advanced", "closure_simple", "terser_mangle_props", "es5_downleveled_swc", "swc_es5", "js_confuser", "obfuscated_extreme", "obf_extreme", "obf_mangled_sa", "webpack_mangle_exports", "webpack5_mangle_exports", "webpack_mangle_props"):
            hard_rows.append(r)
        else:
            oss_rows.append(r)

    rng.shuffle(prop_rows)
    rng.shuffle(hard_rows)
    rng.shuffle(oss_rows)
    n_prop = min(int(args.max_candidates * 0.45), len(prop_rows))
    n_hard = min(int(args.max_candidates * 0.40), len(hard_rows))
    n_oss = max(0, args.max_candidates - n_prop - n_hard)
    cands = prop_rows[:n_prop] + hard_rows[:n_hard] + oss_rows[:n_oss]
    rng.shuffle(cands)
    print(f"Distilling effort={args.effort} CoT from teacher={args.teacher} on {len(cands)} train-only clusters (prop={n_prop}, hard={n_hard}, oss={min(n_oss, len(oss_rows))}, resumed={len(done_keys)})", flush=True)

    tok = get_tokenizer(args.teacher)
    ip = image_processing_utils.get_image_processor(args.teacher)
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.teacher), tok, image_processor=ip)
    stop_seqs = renderer.get_stop_sequences()
    sc = tinker.ServiceClient()
    sampler = sc.create_sampling_client(base_model=args.teacher).result(timeout=180.0)
    rpc = get_rpc_pool(size=1)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    kept: list[dict[str, Any]] = []
    stats = Counter()
    t0 = time.time()

    with args.out.open("a" if args.resume else "w", encoding="utf-8") as fh:
        for b0 in range(0, len(cands), args.batch_size):
            batch = cands[b0 : b0 + args.batch_size]
            futs = []
            for row in batch:
                msgs = _attach_screenshot(row["messages"], row.get("screenshot_path"))
                pmi = renderer.build_generation_prompt(msgs, effort=args.effort)
                if pmi.length > 10240:
                    stats["skipped_long_prompt"] += 1
                    continue
                futs.append((row, sampler.sample(
                    prompt=pmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=6144, temperature=0.2, stop=stop_seqs),
                )))
            for row, fut in futs:
                try:
                    sres = fut.result(timeout=240.0)
                except Exception:
                    stats["sample_timeout"] += 1
                    continue
                thinking, text = _extract_thinking_and_text(renderer, list(sres.sequences[0].tokens))
                if len(thinking) < 40 or not text:
                    stats["drop_no_thinking"] += 1
                    continue
                parsed, ok = parse_cluster_json(text)
                if not ok or not isinstance(parsed, dict):
                    stats["drop_bad_json"] += 1
                    continue
                mode = detect_cluster_mode(row)
                clean_parsed = _normalize_property_names_bare(parsed)
                if _has_leaked_disambig(clean_parsed, mode):
                    stats["drop_leaked_disambig"] += 1
                    continue
                clean_json = json.dumps(clean_parsed, ensure_ascii=False)
                sc_res = score_cluster_rollout(clean_json, row, rpc=rpc, allow_tested=False)
                if not sc_res.get("json_ok"):
                    stats["drop_score_json"] += 1
                    continue
                if sc_res.get("proven_tested_frac", 0.0) < 1.0:
                    stats["drop_not_100pct_proven"] += 1
                    continue
                if sc_res.get("bad_prop_rate", 0.0) > 0.0:
                    stats["drop_bad_prop"] += 1
                    continue
                if sc_res.get("copy_rate", 0.0) > 0.0:
                    stats["drop_copy"] += 1
                    continue
                if sc_res.get("has_gold_locals") and sc_res.get("local_cov", 0.0) < 0.85:
                    stats["drop_low_local_cov"] += 1
                    continue
                if sc_res.get("has_gold_props") and sc_res.get("soft_prop_f1", 0.0) < 0.25:
                    stats["drop_low_prop_f1"] += 1
                    continue
                if not sc_res.get("has_gold_props") and sc_res.get("soft_name_f1", 0.0) < 0.30 and sc_res.get("local_soft_f1", 0.0) < 0.30:
                    stats["drop_low_quality"] += 1
                    continue

                out_row = dict(row)
                out_row["thinking"] = thinking
                out_row["train_effort"] = args.effort
                out_row["assistant_target"] = clean_json
                out_row["source_bucket"] = f"cot_{row.get('source_bucket') or 'hard'}"
                out_row["distill_score"] = {
                    "reward": sc_res.get("reward"),
                    "soft_name_f1": sc_res.get("soft_name_f1"),
                    "soft_prop_f1": sc_res.get("soft_prop_f1"),
                    "local_cov": sc_res.get("local_cov"),
                }
                fh.write(json.dumps(out_row, ensure_ascii=False) + "\n")
                fh.flush()
                kept.append(out_row)
                stats[f"kept_{mode}"] += 1
                if clean_parsed.get("property_names"):
                    stats["kept_with_props"] += 1

            done = min(len(cands), b0 + args.batch_size)
            if done % 60 == 0 or done == len(cands):
                print(f"  [{done}/{len(cands)}] kept={len(kept)} ({len(kept)/max(1,done):.1%}) | elapsed={time.time()-t0:.0f}s | {dict(stats)}", flush=True)

    print("\n=== COT DISTILLATION COMPLETE ===", flush=True)
    print(json.dumps({"total_candidates": len(cands), "kept": len(kept), "elapsed_s": round(time.time() - t0, 1), "stats": dict(stats)}, indent=2), flush=True)


if __name__ == "__main__":
    main()
