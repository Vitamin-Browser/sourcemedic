#!/usr/bin/env python3
"""Stage 1b — Solver-Feedback Fixup Data Harvester (On-Policy + Verifier-Grounded Synthetic Faults).

Produces multi-turn fixup SFT/RL rows using the EXACT production repair prompt (`build_repair_message`)
and the EXACT production verifier RPC (`structural-verify-unit` -> `assessUnit` + `unitFeedback` +
Bubblewrap `unit_differential.mjs` counterexamples).

Every emitted row has:
  - `messages`: `[system, user_cluster, assistant_failed_attempt, user_repair_feedback]`
  - `assistant_target`: JSON containing ONLY the repaired `weak_units` (verified to reach a strictly
    higher tier than the failed attempt!)
  - `screenshot_path`: preserved from the parent cluster row (attached to the first user turn)
  - `fixup_meta`: `{source, fault_kinds, before_tiers, after_tiers, weak_units}`

Two modes (can be run separately or combined):
  1. `--synthetic` (0 model calls): perturbs `proven` ground-truth units with realistic bugs
     (renamed property, mutated string literal, local shadowing outer global, behavioral/operator bug
     that triggers `unit_differential.mjs` counterexamples, syntax error), runs the real verifier to
     collect verbatim `unitFeedback()`, and pairs it with the clean `proven` target.
  2. `--checkpoint <tinker_sampler_uri>` (on-policy): runs the Stage-1 SFT checkpoint over `train.jsonl`,
     collects real model failures (`original`/`names_only`/`partial`), attaches verbatim `unitFeedback()`,
     and pairs them with strictly higher-tier verified ground-truth targets.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import random
import re
import subprocess
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from cluster_prompt import build_repair_message, parse_cluster_json  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    DEFAULT_MODEL,
    _attach_screenshot,
    _decode_completion,
    assess_cluster_response,
    extract_original_units_from_row,
    extract_renamable_keys_from_row,
    load_api_key,
)
from structural_restorer import TIER_RANK, tier_of  # noqa: E402

NODE_BIN = os.environ.get("SOURCEMEDIC_NODE", "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node")
MERGE_SCRIPT = REPO_ROOT / "research" / "scripts" / "selective_fixup_merge.mjs"


class SelectiveMergeWorker:
    """Warm persistent Node worker for `selective_fixup_merge.mjs` (NDJSON over stdio)."""

    def __init__(self) -> None:
        node = NODE_BIN if Path(NODE_BIN).is_file() else "node"
        self._proc = subprocess.Popen(
            [node, str(MERGE_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(REPO_ROOT),
        )

    def merge(
        self,
        orig_code: str,
        cand_code: str,
        gold_code: str,
        unit_id: str = "unit",
        renamable_keys: list[str] | None = None,
    ) -> dict[str, Any]:
        assert self._proc.stdin and self._proc.stdout
        payload: dict[str, Any] = {
            "orig_code": orig_code,
            "cand_code": cand_code,
            "gold_code": gold_code,
            "unit_id": unit_id,
        }
        if renamable_keys is not None:
            payload["renamable_keys"] = renamable_keys
        self._proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            return {"ok": False, "reason": "worker_eof"}
        try:
            return json.loads(line)
        except ValueError:
            return {"ok": False, "reason": "worker_bad_json"}

    def close(self) -> None:
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.terminate()
            self._proc.wait(timeout=3)
        except Exception:
            pass


def _perturb_unit_code(code: str, fault_kind: str, rng: random.Random) -> str | None:
    """Apply a realistic single fault to clean JS `code` to trigger production `unitFeedback()`."""
    if fault_kind == "property_rename":
        m = re.search(r"\.([a-zA-Z_$][a-zA-Z0-9_$]{2,20})\b(?!\s*\()", code)
        if not m:
            return None
        prop = m.group(1)
        if prop in ("length", "prototype", "constructor", "value", "target", "preventDefault"):
            return None
        return code[: m.start(1)] + f"{prop}Field" + code[m.end(1) :]

    if fault_kind == "string_mutation":
        m = re.search(r"(['\"])([A-Za-z0-9_#./ -]{2,24})\1", code)
        if not m:
            return None
        q, val = m.group(1), m.group(2)
        return code[: m.start()] + f"{q}{val}_v2{q}" + code[m.end() :]

    if fault_kind == "behaviour_flip":
        for a, b in (("===", "!=="), ("!==", "==="), (">=", "<"), ("<=", ">"), (" + ", " - "), (" && ", " || ")):
            if a in code:
                return code.replace(a, b, 1)
        return None

    if fault_kind == "dropped_statement":
        lines = code.splitlines()
        if len(lines) < 4:
            return None
        cand_idxs = [i for i in range(1, len(lines) - 1) if ";" in lines[i] and "return" not in lines[i] and "{" not in lines[i] and "}" not in lines[i]]
        if not cand_idxs:
            return None
        drop_i = rng.choice(cand_idxs)
        return "\n".join(lines[:drop_i] + lines[drop_i + 1 :])

    if fault_kind == "scope_shadow":
        # Rename first `const/let x =` local to `document` or `Array` or an outer identifier
        m = re.search(r"\b(?:const|let)\s+([a-z][A-Za-z0-9_]{1,18})\s*=", code)
        if not m:
            return None
        local = m.group(1)
        outer = "document" if "document." in code else ("Math" if "Math." in code else "Object")
        if local == outer:
            return None
        return re.sub(rf"\b{re.escape(local)}\b", outer, code)

    if fault_kind == "syntax_error":
        idx = code.rfind("}")
        if idx <= 0:
            return None
        return code[:idx] + code[idx + 1 :]

    return None


def _build_repair_target(target_obj: dict[str, Any], weak_units: list[str]) -> str:
    subset_units = {uid: target_obj["units"][uid] for uid in weak_units if uid in (target_obj.get("units") or {})}
    repaired = {
        "module_path": target_obj.get("module_path") or "src/app.js",
        "module_summary": target_obj.get("module_summary") or "",
        "units": subset_units,
        "type_names": target_obj.get("type_names") or {},
        "callee_hints": target_obj.get("callee_hints") or {},
    }
    return json.dumps(repaired, ensure_ascii=False)


def harvest_synthetic(
    rows: list[dict[str, Any]],
    *,
    rpc: Any,
    max_rows: int,
    allow_tested: bool,
    seed: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rng = random.Random(seed)
    fault_cycle = ["behaviour_flip", "property_rename", "string_mutation", "dropped_statement", "scope_shadow", "syntax_error"]
    out: list[dict[str, Any]] = []
    fault_counts = Counter()
    counterexample_hits = 0

    shuffled = list(rows)
    rng.shuffle(shuffled)
    for row in shuffled:
        if len(out) >= max_rows:
            break
        target_obj = json.loads(row["assistant_target"])
        orig_units = extract_original_units_from_row(row)
        t_units = target_obj.get("units") or {}
        if not t_units:
            continue

        # Find at least one unit whose clean target is `proven` (so the repair target is guaranteed clean!)
        proven_uids: list[str] = []
        for uid, spec in t_units.items():
            orig = orig_units.get(uid, "")
            if not orig or len(orig) > 3500:
                continue
            chk = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig, "cand_code": spec["code"], "allow_tested": False})
            if tier_of(chk) == "proven":
                proven_uids.append(uid)
        if not proven_uids:
            continue

        # Perturb 1-2 proven units with distinct realistic faults
        rng.shuffle(proven_uids)
        to_break = proven_uids[: min(2, len(proven_uids))]
        bad_obj = json.loads(row["assistant_target"])
        weak_units: list[str] = []
        feedback_blocks: list[str] = []
        used_faults: list[str] = []
        before_tiers: dict[str, str] = {}

        for uid in to_break:
            clean_code = bad_obj["units"][uid]["code"]
            rng.shuffle(fault_cycle)
            for fk in fault_cycle:
                broken_code = _perturb_unit_code(clean_code, fk, rng)
                if not broken_code or broken_code == clean_code:
                    continue
                assess = rpc.call(
                    "structural-verify-unit",
                    {
                        "unit_id": uid,
                        "orig_code": orig_units[uid],
                        "cand_code": broken_code,
                        "allow_tested": allow_tested and fk in ("behaviour_flip", "dropped_statement"),
                    },
                )
                eff_tier = tier_of(assess)
                if eff_tier in ("original", "names_only", "partial") and assess.get("feedback"):
                    bad_obj["units"][uid]["code"] = broken_code
                    weak_units.append(uid)
                    feedback_blocks.append(str(assess["feedback"]))
                    used_faults.append(fk)
                    before_tiers[uid] = eff_tier
                    fault_counts[fk] += 1
                    if assess.get("counterexample"):
                        counterexample_hits += 1
                    break

        if not weak_units:
            continue

        repair_user = build_repair_message(feedback_blocks, weak_units)
        fixup_messages = list(row["messages"]) + [
            {"role": "assistant", "content": json.dumps(bad_obj, ensure_ascii=False)},
            {"role": "user", "content": repair_user},
        ]
        out.append({
            "split": row.get("split", "train"),
            "repo": row.get("repo", ""),
            "asset": row.get("asset", ""),
            "cluster_id": row.get("cluster_id", ""),
            "source_track": "fixup_synthetic",
            "screenshot_path": row.get("screenshot_path"),
            "messages": fixup_messages,
            "assistant_target": _build_repair_target(target_obj, weak_units),
            "original_units": {uid: orig_units[uid] for uid in weak_units if uid in orig_units},
            "fixup_meta": {
                "source": "synthetic",
                "fault_kinds": used_faults,
                "before_tiers": before_tiers,
                "after_tiers": {uid: "proven" for uid in weak_units},
                "weak_units": weak_units,
            },
        })

    stats = {
        "mode": "synthetic",
        "harvested_rows": len(out),
        "fault_counts": dict(fault_counts),
        "counterexample_hits": counterexample_hits,
    }
    return out, stats


def harvest_on_policy(
    rows: list[dict[str, Any]],
    *,
    checkpoint: str,
    model: str,
    effort: float,
    rpc: Any,
    max_rows: int,
    allow_tested: bool,
    temperature: float,
    max_tokens: int,
    seed: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    load_api_key()
    tokenizer = get_tokenizer(model)
    try:
        img_proc = image_processing_utils.get_image_processor(model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(model), tokenizer, **r_kwargs)
    stop_seqs = renderer.get_stop_sequences()

    sc = tinker.ServiceClient()
    sampler = sc.create_sampling_client(model_path=checkpoint).result(timeout=180.0)

    rng = random.Random(seed)
    order = list(rows)
    rng.shuffle(order)

    out: list[dict[str, Any]] = []
    scanned = 0
    weak_clusters = 0
    tier_before_counts = Counter()
    target_kind_counts = Counter()
    total_kept_names = 0
    total_gold_fixed_names = 0
    merger = SelectiveMergeWorker()

    try:
      # Submit Tinker sampling futures in parallel batches of 8 (8x faster, low local RAM!)
      for b0 in range(0, len(order), 8):
        if len(out) >= max_rows:
            break
        chunk = order[b0 : b0 + 8]
        futs = []
        for row in chunk:
            msgs = _attach_screenshot(row["messages"], row.get("screenshot_path"))
            pmi = renderer.build_generation_prompt(msgs, effort=effort)
            if pmi.length > 9000:
                continue
            futs.append((
                row,
                sampler.sample(
                    prompt=pmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=max_tokens, temperature=temperature, stop=stop_seqs),
                ),
            ))
        for row, fut in futs:
            if len(out) >= max_rows:
                break
            scanned += 1
            sres = fut.result(timeout=240.0)
            raw1 = _decode_completion(renderer, list(sres.sequences[0].tokens))
            parsed1, ok1 = parse_cluster_json(raw1)
            if not ok1:
                continue

            assessed = assess_cluster_response(parsed1, row, rpc=rpc, allow_tested=allow_tested)
            target_obj = json.loads(row["assistant_target"])
            orig_units = extract_original_units_from_row(row)
            renamable_keys = sorted(extract_renamable_keys_from_row(row))

            weak_units: list[str] = []
            feedback_blocks: list[str] = []
            before_tiers: dict[str, str] = {}
            after_tiers: dict[str, str] = {}
            target_kinds: dict[str, str] = {}
            merge_stats_by_uid: dict[str, Any] = {}
            repaired_units_map: dict[str, Any] = {}

            for uid, a in assessed.items():
                b_tier = a["effective_tier"]
                if b_tier not in ("original", "names_only", "partial") or not a.get("feedback"):
                    continue
                tspec = (target_obj.get("units") or {}).get(uid)
                if not tspec:
                    continue
                orig_code = orig_units.get(uid, "")
                cand_code = str(a.get("pred_code") or "")
                gold_code = str(tspec.get("code") or "")

                chosen_spec: dict[str, Any] | None = None
                chosen_tier: str | None = None
                chosen_kind: str | None = None

                # 1) Primary path across the whole spectrum: Selective Per-Binding Gold Merge!
                merged = merger.merge(orig_code, cand_code, gold_code, unit_id=uid, renamable_keys=renamable_keys or None)
                m_tier = merged.get("tier") or "original"
                if merged.get("ok") and TIER_RANK.get(m_tier, 0) > TIER_RANK.get(b_tier, 0):
                    m_stats = merged.get("stats") or {}
                    kept_n = int(m_stats.get("kept_count") or 0)
                    fixed_n = int(m_stats.get("gold_fixed_count") or 0)
                    total_kept_names += kept_n
                    total_gold_fixed_names += fixed_n
                    chosen_name = str(merged.get("restored_name") or a.get("pred_name") or tspec.get("restored_name") or "").strip()
                    chosen_spec = {
                        "restored_name": chosen_name,
                        "summary": str(tspec.get("summary") or f"Selectively repaired {chosen_name}"),
                        "code": merged["code"],
                    }
                    chosen_tier = m_tier
                    chosen_kind = "selective_gold_merge" if kept_n > 0 else "selective_all_gold"
                    merge_stats_by_uid[uid] = {"kept_count": kept_n, "gold_fixed_count": fixed_n}

                # 2) Fallback: clean TS-stripped author truth if merge couldn't advance tier
                if chosen_spec is None:
                    t_chk = rpc.call(
                        "structural-verify-unit",
                        {"unit_id": uid, "orig_code": orig_code, "cand_code": gold_code, "allow_tested": allow_tested},
                    )
                    a_tier = tier_of(t_chk)
                    if TIER_RANK.get(a_tier, 0) > TIER_RANK.get(b_tier, 0):
                        chosen_spec = dict(tspec)
                        chosen_tier = a_tier
                        chosen_kind = "author_truth"

                if chosen_spec is not None and chosen_tier is not None and chosen_kind is not None:
                    weak_units.append(uid)
                    feedback_blocks.append(str(a["feedback"]))
                    before_tiers[uid] = b_tier
                    after_tiers[uid] = chosen_tier
                    target_kinds[uid] = chosen_kind
                    repaired_units_map[uid] = chosen_spec
                    tier_before_counts[b_tier] += 1
                    target_kind_counts[chosen_kind] += 1

            if not weak_units:
                continue
            weak_clusters += 1
            repair_user = build_repair_message(feedback_blocks, weak_units)
            fixup_messages = list(row["messages"]) + [
                {"role": "assistant", "content": raw1},
                {"role": "user", "content": repair_user},
            ]
            repaired_target_obj = dict(target_obj)
            repaired_target_obj["units"] = repaired_units_map
            out.append({
                "split": row.get("split", "train"),
                "repo": row.get("repo", ""),
                "asset": row.get("asset", ""),
                "cluster_id": row.get("cluster_id", ""),
                "source_track": "fixup_on_policy",
                "compiler_variant": row.get("compiler_variant", "native_prod"),
                "screenshot_path": row.get("screenshot_path"),
                "messages": fixup_messages,
                "assistant_target": _build_repair_target(repaired_target_obj, weak_units),
                "original_units": {uid: orig_units[uid] for uid in weak_units if uid in orig_units},
                "fixup_meta": {
                    "source": "on_policy",
                    "checkpoint": checkpoint,
                    "before_tiers": before_tiers,
                    "after_tiers": after_tiers,
                    "target_kinds": target_kinds,
                    "merge_stats": merge_stats_by_uid,
                    "weak_units": weak_units,
                },
            })
    finally:
        merger.close()

    stats = {
        "mode": "on_policy",
        "checkpoint": checkpoint,
        "scanned_clusters": scanned,
        "weak_clusters": weak_clusters,
        "harvested_rows": len(out),
        "tier_before_counts": dict(tier_before_counts),
        "target_kind_counts": dict(target_kind_counts),
        "total_kept_model_names": total_kept_names,
        "total_gold_fixed_names": total_gold_fixed_names,
    }
    return out, stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dataset", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset/train.jsonl"))
    ap.add_argument("--out", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset/fixup_train.jsonl"))
    ap.add_argument("--synthetic", action="store_true", help="Generate verifier-grounded synthetic fault fixup rows (0 model calls)")
    ap.add_argument("--synthetic-max", type=int, default=180)
    ap.add_argument("--checkpoint", default=None, help="Optional Tinker sampler URI for on-policy Stage-1 failure harvesting")
    ap.add_argument("--on-policy-max", type=int, default=200)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--temperature", type=float, default=0.2)
    ap.add_argument("--max-tokens", type=int, default=3072)
    ap.add_argument("--static-only", action="store_true", help="Disable Bubblewrap differential `tested` tier during harvesting")
    ap.add_argument("--seed", type=int, default=20261223)
    args = ap.parse_args()

    rows = [json.loads(l) for l in args.dataset.read_text(encoding="utf-8").splitlines() if l.strip()]
    rpc = get_rpc_pool(size=2)
    all_out: list[dict[str, Any]] = []
    report: dict[str, Any] = {"dataset": str(args.dataset), "out": str(args.out), "sources": []}

    if args.synthetic:
        syn_rows, syn_stats = harvest_synthetic(
            rows, rpc=rpc, max_rows=args.synthetic_max, allow_tested=not args.static_only, seed=args.seed
        )
        all_out.extend(syn_rows)
        report["sources"].append(syn_stats)

    if args.checkpoint:
        op_rows, op_stats = harvest_on_policy(
            rows,
            checkpoint=args.checkpoint,
            model=args.model,
            effort=args.effort,
            rpc=rpc,
            max_rows=args.on_policy_max,
            allow_tested=not args.static_only,
            temperature=args.temperature,
            max_tokens=args.max_tokens,
            seed=args.seed + 1,
        )
        all_out.extend(op_rows)
        report["sources"].append(op_stats)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in all_out) + ("\n" if all_out else ""), encoding="utf-8")
    report["total_written"] = len(all_out)
    print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    main()
