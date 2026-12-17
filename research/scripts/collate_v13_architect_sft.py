#!/usr/bin/env python3
"""Collate Wave 13 Unified Architect + Fresh Cluster SFT Dataset (`.local/sourcemedic-v13-architect-sft/`).

Combines:
  1. All fresh `sourcemedic.architect.v1` SFT rows (1-shot Architect, counterfactual `merge`/`split`,
     Stage-A Subsystem Grouping, and Stage-B Subsystem Naming) from `.local/sourcemedic-architect-v1/train_sft.jsonl`.
  2. Fresh zero-repeat Wave 12 cluster rows (`.local/sourcemedic-v12-dataset/train.jsonl`) that
     `athelas-26b` (`v11c`) has NEVER trained on, with `module_path` normalized to the canonical
     kebab-case `.js` `sanitizeModulePath` convention so Phase-1 and Phase-2 agree on path style.
  3. Exports a `chunky`-ready copy (`.local/sourcemedic-architect-v1/chunky_architect_sft.jsonl`).
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import random
import re
from typing import Any


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    with path.open("r", encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def _to_kebab_seg(seg: str) -> str:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", seg)
    s = re.sub(r"[^A-Za-z0-9._-]+", "-", s)
    s = re.sub(r"_+", "-", s).strip("-").lower()
    return s


def _normalize_cluster_module_path(raw_path: str) -> str:
    p = str(raw_path or "").strip().replace("\\", "/")
    if not p:
        return "src/app/module.js"
    p = re.sub(r"^[a-z][a-z0-9+.-]*:///+", "", p)
    parts = [seg for seg in p.split("/") if seg and seg not in (".", "..")]
    if parts and parts[0] == "src":
        parts = parts[1:]
    if parts and parts[0] == "modules" and len(parts) >= 2:
        parts = parts[1:]
    if not parts:
        return "src/app/module.js"
    leaf = re.sub(r"\.(?:m?js|cjs|jsx|ts|tsx)$", "", parts[-1], flags=re.IGNORECASE)
    leaf = _to_kebab_seg(leaf) or "module"
    dirs = [_to_kebab_seg(d) for d in parts[:-1][:3]]
    dirs = [d for d in dirs if d]
    return "/".join(["src", *dirs, f"{leaf}.js"])


def _normalize_cluster_row(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row)
    target = out.get("assistant_target")
    if isinstance(target, str) and target.strip().startswith("{"):
        try:
            obj = json.loads(target)
            if isinstance(obj, dict) and isinstance(obj.get("module_path"), str):
                obj["module_path"] = _normalize_cluster_module_path(obj["module_path"])
                out["assistant_target"] = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        except ValueError:
            pass
    out.setdefault("task", "cluster_restore")
    return out


def _convert_architect_row(row: dict[str, Any]) -> dict[str, Any] | None:
    msgs = row.get("messages") or []
    if len(msgs) < 3 or msgs[-1].get("role") != "assistant":
        return None
    prompt_msgs = [dict(m) for m in msgs[:-1]]
    target = str(msgs[-1].get("content") or "").strip()
    if not target:
        return None
    return {
        "messages": prompt_msgs,
        "assistant_target": target,
        "task": str(row.get("task") or "architect_v1"),
        "schema_version": str(row.get("schema_version") or "sourcemedic.architect.v1"),
        "repo": str(row.get("repo") or ""),
        "source_kind": str(row.get("source_kind") or ""),
        "filename": str(row.get("filename") or ""),
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--architect-sft", type=Path, default=Path(".local/sourcemedic-architect-v1/train_sft.jsonl"))
    ap.add_argument("--architect-eval", type=Path, default=Path(".local/sourcemedic-architect-v1/eval_architect.jsonl"))
    ap.add_argument("--cluster-sft", type=Path, default=Path(".local/sourcemedic-v12-dataset/train.jsonl"))
    ap.add_argument("--cluster-dev", type=Path, default=Path(".local/sourcemedic-v12-dataset/dev.jsonl"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v13-architect-sft"))
    ap.add_argument("--chunky-out", type=Path, default=Path(".local/sourcemedic-architect-v1/chunky_architect_sft.jsonl"))
    ap.add_argument("--cluster-ratio", type=float, default=1.6, help="Cluster rows per Architect row (default 1.6 -> ~38%% Architect / ~62%% Cluster)")
    ap.add_argument("--seed", type=int, default=20261217)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    arch_raw = _load_jsonl(args.architect_sft)
    arch_rows = [x for x in (_convert_architect_row(r) for r in arch_raw) if x is not None]

    # Exclude any eval architect repos from cluster rows too (belt & suspenders)
    eval_arch = _load_jsonl(args.architect_eval)
    eval_repos = {str(r.get("repo") or "").lower().strip() for r in eval_arch if r.get("repo")}

    cluster_raw = _load_jsonl(args.cluster_sft)
    cluster_rows = [
        _normalize_cluster_row(r)
        for r in cluster_raw
        if str(r.get("repo") or "").lower().strip() not in eval_repos
    ]
    rng.shuffle(cluster_rows)

    target_cluster = min(len(cluster_rows), max(len(arch_rows), int(round(len(arch_rows) * args.cluster_ratio))))
    # Prefer keeping all SPA + prop-bearing cluster rows first, then fill with diverse OSS clusters
    prop_or_spa = [r for r in cluster_rows if r.get("source") == "spas_v12" or r.get("has_props") or "property_names" in str(r.get("assistant_target") or "")]
    other_cluster = [r for r in cluster_rows if r not in prop_or_spa]
    chosen_cluster = (prop_or_spa + other_cluster)[:target_cluster]

    combined = arch_rows + chosen_cluster
    rng.shuffle(combined)

    # Build dev set: up to 40 eval architect rows + up to 60 cluster dev rows (tracked separately for clean NLL)
    dev_arch = [x for x in (_convert_architect_row(r) for r in eval_arch[:40]) if x is not None]
    dev_cluster = [_normalize_cluster_row(r) for r in _load_jsonl(args.cluster_dev)[:60]]
    dev_rows = dev_arch + dev_cluster

    _write_jsonl(args.out_dir / "train.jsonl", combined)
    _write_jsonl(args.out_dir / "dev.jsonl", dev_rows)

    # Export chunky-compatible full-chat JSONL (pure `sourcemedic.architect.v1` rows for BPTT/SFT interleaving)
    chunky_rows = [
        {
            "messages": [*r["messages"], {"role": "assistant", "content": r["assistant_target"]}],
            "task": r["task"],
            "schema_version": r["schema_version"],
            "repo": r["repo"],
            "source_kind": r["source_kind"],
        }
        for r in arch_rows
    ]
    _write_jsonl(args.chunky_out, chunky_rows)

    task_counts = Counter(r.get("task") for r in combined)
    manifest = {
        "train_total": len(combined),
        "architect_rows": len(arch_rows),
        "cluster_rows": len(chosen_cluster),
        "architect_share": round(len(arch_rows) / max(1, len(combined)), 4),
        "dev_total": len(dev_rows),
        "dev_architect": len(dev_arch),
        "dev_cluster": len(dev_cluster),
        "task_counts": dict(task_counts),
        "chunky_export": str(args.chunky_out),
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
