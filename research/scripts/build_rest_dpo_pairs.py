"""Idea 3 — Offline Best-of-N Rejection SFT (ReST) & Iterative DPO Preference-Pair Builder.

Consumes verified multi-sample rollouts (either produced offline in batched mode from a checkpoint
or supplied via `--from-rollouts JSONL`) and builds two high-efficiency training datasets:
  1. `rest_sft.jsonl`: verified, genuinely restructured, low-placeholder SFT targets (ReST / STaR)
     ready for `train_oss_continue.py`.
  2. `dpo_pairs.jsonl`: clean `(chosen, rejected)` preference pairs isolating:
       - `restructured_vs_structure_copy` (both pass, winner restructures & loser copies compiled AST)
       - `pass_vs_fail` (winner passes & restores, loser fails behavior/linkage/syntax)
       - `clean_names_vs_placeholder` (both pass & restructure, winner has lower placeholder rate / higher name F1)

Strictly refuses non-train rows so dev/held-out data can never leak into training sets.
"""
from __future__ import annotations

import argparse
import collections
import json
from pathlib import Path
import sys
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "research"))
sys.path.insert(0, str(ROOT / "research/benchmarks/source_project"))
import rl_reward  # noqa: E402
from assemble_source_project_dataset import SYSTEM_V3 as SYSTEM_PROMPT  # noqa: E402


def classify_pair(winner: dict[str, Any], loser: dict[str, Any]) -> str:
    w_ok = bool(winner.get("accepted"))
    l_ok = bool(loser.get("accepted"))
    if w_ok and not l_ok:
        return f"pass_vs_{loser.get('failedAt') or 'fail'}"
    if w_ok and l_ok:
        l_st = loser.get("structure") or {}
        l_va = l_st.get("vsAuthored")
        l_vc = l_st.get("vsCompiled")
        if isinstance(l_va, (int, float)) and isinstance(l_vc, (int, float)) and (l_vc - l_va) > 0.08:
            return "restructured_vs_structure_copy"
        return "clean_names_vs_placeholder"
    return "partial_progress"


def build_rest_and_dpo(
    rollout_groups: list[dict[str, Any]],
    *,
    structure_weight: float = 0.5,
    structure_copy_penalty: float = 1.0,
    structure_margin: float = 0.05,
    name_weight: float = 0.25,
    generic_name_penalty: float = 0.35,
    min_dpo_margin: float = 0.15,
    max_pairs_per_row: int = 2,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """Score offline rollout groups and emit filtered ReST SFT examples + DPO preference pairs."""
    rest_sft: list[dict[str, Any]] = []
    dpo_pairs: list[dict[str, Any]] = []
    stats = collections.Counter()

    for group in rollout_groups:
        split = group.get("split", "train")
        if split != "train":
            raise ValueError(f"Non-train row {group.get('id')} (split={split}) cannot enter ReST/DPO datasets")
        user_obj = group["user"]
        user_str = json.dumps(user_obj, ensure_ascii=False) if isinstance(user_obj, dict) else str(user_obj)
        candidates = group.get("candidates") or []
        scored = []
        for cand in candidates:
            verdict = cand.get("verdict") or cand
            r = rl_reward.reward(
                verdict,
                verdict.get("names"),
                verdict.get("structure"),
                structure_weight=structure_weight,
                structure_copy_penalty=structure_copy_penalty,
                structure_margin=structure_margin,
                name_weight=name_weight,
                generic_name_penalty=generic_name_penalty,
            )
            if r is None:
                continue
            scored.append((float(r), cand, verdict))
        if not scored:
            stats["empty_groups"] += 1
            continue
        scored.sort(key=lambda x: x[0], reverse=True)
        best_r, best_c, best_v = scored[0]

        # ReST SFT gate: must be accepted, restored, non-formatting-only, and non-structure-copying!
        st = best_v.get("structure") or {}
        va, vc = st.get("vsAuthored"), st.get("vsCompiled")
        is_copy = isinstance(va, (int, float)) and isinstance(vc, (int, float)) and (vc - va) > 0.10
        nm = best_v.get("names") or {}
        gen_rate = float(nm.get("genericRate") or 0.0)
        if best_v.get("accepted") and best_v.get("restored") and not is_copy and gen_rate <= 0.35:
            rest_sft.append({
                "id": group.get("id"),
                "family": group.get("family"),
                "profile": group.get("profile"),
                "split": "train",
                "origin": "offline_rest_bon",
                "reward": round(best_r, 4),
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": user_str},
                    {"role": "assistant", "content": best_c["raw"]},
                ],
            })
            stats["rest_sft"] += 1

        # DPO pairs: pair highest-reward verified winner against distinct lower-reward losers
        if best_v.get("accepted") and best_v.get("restored") and not is_copy:
            emitted = 0
            seen_losers: set[str] = {best_c["raw"]}
            for lose_r, lose_c, lose_v in reversed(scored[1:]):
                if emitted >= max_pairs_per_row:
                    break
                if lose_c["raw"] in seen_losers:
                    continue
                margin = best_r - lose_r
                if margin < min_dpo_margin:
                    continue
                seen_losers.add(lose_c["raw"])
                cat = classify_pair(best_v, lose_v)
                dpo_pairs.append({
                    "id": group.get("id"),
                    "family": group.get("family"),
                    "profile": group.get("profile"),
                    "split": "train",
                    "category": cat,
                    "chosen_reward": round(best_r, 4),
                    "rejected_reward": round(lose_r, 4),
                    "margin": round(margin, 4),
                    "prompt_messages": [
                        {"role": "system", "content": SYSTEM_PROMPT},
                        {"role": "user", "content": user_str},
                    ],
                    "chosen": best_c["raw"],
                    "rejected": lose_c["raw"],
                })
                stats["dpo_pairs"] += 1
                stats[f"cat:{cat}"] += 1
                emitted += 1

    return rest_sft, dpo_pairs, dict(stats)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--from-rollouts", type=Path, required=True, help="JSONL of offline verified rollout groups")
    p.add_argument("--output", type=Path, required=True, help="Output directory for rest_sft.jsonl and dpo_pairs.jsonl")
    p.add_argument("--min-margin", type=float, default=0.15)
    p.add_argument("--max-pairs-per-row", type=int, default=2)
    args = p.parse_args()

    groups = [json.loads(line) for line in args.from_rollouts.read_text().split("\n") if line.strip()]
    rest_sft, dpo_pairs, stats = build_rest_and_dpo(
        groups,
        min_dpo_margin=args.min_margin,
        max_pairs_per_row=args.max_pairs_per_row,
    )
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "rest_sft.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rest_sft))
    (args.output / "dpo_pairs.jsonl").write_text("".join(json.dumps(r) + "\n" for r in dpo_pairs))
    (args.output / "summary.json").write_text(json.dumps({"groups": len(groups), **stats}, indent=2) + "\n")
    print(json.dumps({"groups": len(groups), **stats}))


if __name__ == "__main__":
    main()
