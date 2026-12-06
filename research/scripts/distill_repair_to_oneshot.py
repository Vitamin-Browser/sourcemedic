"""Idea 4 — Distill Verified Bounded-Repair & Best-of-N Recoveries into One-Shot SFT Examples.

Scans bounded-repair / Best-of-N result directories alongside their source case/row definitions,
keeps ONLY TRAIN-split cases where one-shot failed and bounded repair / Best-of-N produced a
behavior-verified, non-structure-copying passing answer, and emits clean one-shot SFT JSONL
examples (`[SYSTEM_PROMPT, original_user_prompt, verified_repaired_raw]`).

Refuses to write non-train splits unless `--audit-only` (dry-run count mode) is passed.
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
sys.path.insert(0, str(ROOT / "research/scripts"))
from assemble_source_project_dataset import SYSTEM_V3 as SYSTEM_PROMPT  # noqa: E402


def harvest_repair_recoveries(
    cases: dict[str, dict[str, Any]],
    repair_results: list[dict[str, Any]],
    *,
    allow_non_train_audit: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Extract verified repair recoveries (`not one_shot_passed and repaired_passed`) as one-shot SFT rows."""
    examples: list[dict[str, Any]] = []
    counts = collections.Counter()

    for rec in repair_results:
        cid = rec.get("id")
        if rec.get("one_shot_passed"):
            counts["already_passed_oneshot"] += 1
            continue
        if not rec.get("repaired_passed"):
            counts["still_failed"] += 1
            continue
        case = cases.get(cid)
        if not case:
            counts["missing_case"] += 1
            continue
        split = case.get("split", "train")
        if split != "train":
            if allow_non_train_audit:
                counts["audit_non_train_recovered"] += 1
                continue
            raise ValueError(f"Refusing to distill non-train case {cid} (split={split}) into SFT training data")
        final_raw = rec.get("final_raw") or rec.get("repaired_raw") or rec.get("raw")
        if not isinstance(final_raw, str) or not final_raw.strip():
            counts["missing_final_raw"] += 1
            continue
        cond = rec.get("condition") or case.get("contract") or "linked"
        user_obj = case["user"][cond] if isinstance(case.get("user"), dict) and cond in case["user"] else case.get("user")
        if not user_obj:
            counts["missing_user_prompt"] += 1
            continue
        user_str = json.dumps(user_obj, ensure_ascii=False) if isinstance(user_obj, dict) else str(user_obj)
        examples.append({
            "id": cid,
            "family": case.get("family"),
            "profile": case.get("profile"),
            "split": "train",
            "origin": "distilled_verified_repair",
            "attempts_used": rec.get("attempts"),
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_str},
                {"role": "assistant", "content": final_raw},
            ],
        })
        counts["distilled"] += 1

    return examples, dict(counts)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--cases", type=Path, required=True, help="Directory with cases.jsonl (or single JSONL file)")
    p.add_argument("--repair", type=Path, required=True, help="Repair run directory containing results.jsonl")
    p.add_argument("--output", type=Path, default=None, help="Output JSONL path (omit with --audit-only)")
    p.add_argument("--audit-only", action="store_true", help="Count recoverable cases without writing training data")
    args = p.parse_args()

    cases_path = args.cases / "cases.jsonl" if args.cases.is_dir() else args.cases
    cases = {json.loads(l)["id"]: json.loads(l) for l in cases_path.read_text().split("\n") if l.strip()}
    res_path = args.repair / "results.jsonl" if args.repair.is_dir() else args.repair
    repair_results = [json.loads(l) for l in res_path.read_text().split("\n") if l.strip()]

    examples, counts = harvest_repair_recoveries(cases, repair_results, allow_non_train_audit=args.audit_only)
    if not args.audit_only:
        if not args.output:
            raise SystemExit("--output is required unless --audit-only is set")
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text("".join(json.dumps(e) + "\n" for e in examples))
    print(json.dumps({"cases": len(cases), "repair_rows": len(repair_results), "distilled": len(examples), "counts": counts}))


if __name__ == "__main__":
    main()
