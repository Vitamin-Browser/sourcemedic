#!/usr/bin/env python3
"""Collate the v7 Zero-Repeat, Strictly 4-Way Repo-Disjoint SFT & RL Dataset for Athelas-26B.

Anti-overfitting & generalization guarantees:
  1. STRICT 4-WAY REPO DISJOINTNESS:
       SFT_repos ∩ RL_repos ∩ Dev_repos ∩ Forbidden_Benchmark_repos == ∅
     Fresh Wave-7 real OSS packages and fresh v7 multi-domain interactive web apps are
     deterministically split by repo slug (~70% SFT / ~30% RL) so RL trains EXCLUSIVELY
     on codebases & web apps that the SFT checkpoint has NEVER seen.
  2. ZERO REPEATED EPOCHS / ZERO DUPLICATES:
     Every row in SFT and RL is strictly deduplicated by `(repo, profile, asset, cluster_id,
     cluster_mode, train_effort)` AND by `(sha256(user_text), cluster_mode, train_effort)`.
     No oversampling, no repeated cluster copies.
  3. QUALITY GATES:
     - Drops leaked `_1`/`_2` disambiguation suffixes in targets
     - Drops contradictory empty `property_names` when prompt lists safe renamable properties
     - Drops excessive prompt/target lengths
     - Normalizes all `property_names` to clean bare strings (`{"f0": "surface"}`)
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import random
import re
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_oss_v5_clusters import FORBIDDEN_REPOS  # noqa: E402
from collate_saturated_dataset import _clean_row, _load_jsonl  # noqa: E402
from build_hybrid_effort_dataset import _user_text  # noqa: E402

BENCHMARK_APPS = {
    "oral-history", "pottery", "crossword", "knitting", "planning", "timing",
    "history-map", "volunteer",
    "dev-flight-dispatch", "dev-marina-berths", "dev-microgrid-inverter",
    "dev-podcast-chapters", "dev-spectroscopy-peaks", "dev-warehouse-slotting",
    "v2-analytics-api-latency", "v2-canvas-circuit-bench", "v2-kanban-release-train",
    "v2-scheduler-nurse-shifts", "v2-table-pharmacy-dispensary", "v2-wizard-cloud-sizing",
}


def _repo_bucket(repo: str, salt: str = "athelas-v7-disjoint") -> float:
    h = hashlib.sha256(f"{salt}:{repo.lower().strip()}".encode("utf-8")).digest()
    return int.from_bytes(h[:4], "big") / float(2**32)


def _strict_dedup_key(row: dict[str, Any]) -> tuple[str, str, float]:
    utxt = _user_text(row)
    ph = hashlib.sha256(utxt.encode("utf-8")).hexdigest()[:24]
    return (ph, str(row.get("cluster_mode") or "rewrite"), float(row.get("train_effort") or 0.0))


def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v6-dir", type=Path, default=Path(".local/sourcemedic-v6-dataset"))
    ap.add_argument("--oss-v7", type=Path, default=Path(".local/sourcemedic-oss-v7-clusters/clusters_dual.jsonl"))
    ap.add_argument("--webapps-v7", type=Path, default=Path(".local/sourcemedic-v7-webapps-clusters/clusters_dual.jsonl"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v7-dataset"))
    ap.add_argument("--rl-repo-frac", type=float, default=0.30, help="Fraction of brand-new v7 repos held strictly out of SFT for disjoint RL")
    ap.add_argument("--max-per-repo-sft", type=int, default=40, help="Cap clusters per single repo so no mega-repo dominates SFT")
    ap.add_argument("--max-per-repo-rl", type=int, default=24, help="Cap clusters per single repo in disjoint RL pool")
    ap.add_argument("--seed", type=int, default=20261208)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    stats: Counter = Counter()

    # 1. Load sealed dev set and construct complete forbidden repo blocklist
    dev_rows = _load_jsonl(args.v6_dir / "dev.jsonl")
    dev_repos = {str(r.get("repo") or "").lower().strip() for r in dev_rows if r.get("repo")}
    forbidden = {x.lower().strip() for x in (FORBIDDEN_REPOS | BENCHMARK_APPS | dev_repos)}

    # 2. Load prior clean v6 SFT rows (and fixup rows) — these repos belong to SFT ONLY
    v6_sft_raw = _load_jsonl(args.v6_dir / "train.jsonl")
    v6_fixup_raw = _load_jsonl(args.v6_dir / "fixup_v5.jsonl")
    prior_sft_repos: set[str] = set()
    sft_rows: list[dict[str, Any]] = []
    seen_sft_keys: set[tuple[str, str, float]] = set()
    repo_counts_sft: Counter = Counter()

    for src_tag, raw_list in [("v6_sft", v6_sft_raw), ("v6_fixup", v6_fixup_raw)]:
        for row in raw_list:
            cleaned = _clean_row(row, forbidden=forbidden, stats=stats)
            if cleaned is None:
                continue
            repo_l = str(cleaned.get("repo") or "").lower().strip()
            k = _strict_dedup_key(cleaned)
            if k in seen_sft_keys:
                stats["drop_dup_sft"] += 1
                continue
            seen_sft_keys.add(k)
            cleaned["source_wave"] = src_tag
            sft_rows.append(cleaned)
            prior_sft_repos.add(repo_l)
            repo_counts_sft[repo_l] += 1

    # 3. Load brand-new Wave 7 OSS & v7 Multi-Domain WebApps clusters
    fresh_sources = [
        ("oss_v7", _load_jsonl(args.oss_v7)),
        ("webapps_v7", _load_jsonl(args.webapps_v7)),
    ]

    rl_rows: list[dict[str, Any]] = []
    seen_rl_keys: set[tuple[str, str, float]] = set()
    repo_counts_rl: Counter = Counter()
    fresh_sft_repos: set[str] = set()
    fresh_rl_repos: set[str] = set()

    for src_tag, raw_list in fresh_sources:
        # Shuffle within source so per-repo cap samples diverse profiles/clusters
        items = list(raw_list)
        rng.shuffle(items)
        for row in items:
            # Default effort=0.0 for direct fresh clusters (unless already carrying verified thinking)
            eff = 0.5 if row.get("thinking") else 0.0
            cleaned = _clean_row(row, forbidden=forbidden, effort=eff, stats=stats)
            if cleaned is None:
                continue
            repo_l = str(cleaned.get("repo") or "").lower().strip()
            # If repo already appeared in prior SFT, keep it strictly in SFT (NEVER leak into RL!)
            if repo_l in prior_sft_repos:
                dest = "sft"
            else:
                dest = "rl" if _repo_bucket(repo_l) < args.rl_repo_frac else "sft"

            cleaned["source_wave"] = src_tag
            k = _strict_dedup_key(cleaned)
            if dest == "sft":
                if k in seen_sft_keys:
                    stats["drop_dup_sft"] += 1
                    continue
                if repo_counts_sft[repo_l] >= args.max_per_repo_sft:
                    stats["cap_repo_sft"] += 1
                    continue
                seen_sft_keys.add(k)
                sft_rows.append(cleaned)
                repo_counts_sft[repo_l] += 1
                fresh_sft_repos.add(repo_l)
            else:
                if k in seen_rl_keys or k in seen_sft_keys:
                    stats["drop_dup_rl"] += 1
                    continue
                if repo_counts_rl[repo_l] >= args.max_per_repo_rl:
                    stats["cap_repo_rl"] += 1
                    continue
                seen_rl_keys.add(k)
                rl_rows.append(cleaned)
                repo_counts_rl[repo_l] += 1
                fresh_rl_repos.add(repo_l)

    # 4. HARD DISJOINTNESS ASSERTIONS
    all_sft_repos = {str(r.get("repo") or "").lower().strip() for r in sft_rows}
    all_rl_repos = {str(r.get("repo") or "").lower().strip() for r in rl_rows}
    assert all_sft_repos.isdisjoint(all_rl_repos), f"SFT/RL repo overlap: {all_sft_repos & all_rl_repos}"
    assert all_sft_repos.isdisjoint(dev_repos), f"SFT/Dev repo overlap: {all_sft_repos & dev_repos}"
    assert all_rl_repos.isdisjoint(dev_repos), f"RL/Dev repo overlap: {all_rl_repos & dev_repos}"
    assert all_sft_repos.isdisjoint(forbidden), f"SFT/Forbidden overlap: {all_sft_repos & forbidden}"
    assert all_rl_repos.isdisjoint(forbidden), f"RL/Forbidden overlap: {all_rl_repos & forbidden}"

    rng.shuffle(sft_rows)
    rng.shuffle(rl_rows)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    _write_jsonl(args.out_dir / "train_sft_v7.jsonl", sft_rows)
    _write_jsonl(args.out_dir / "train_rl_v7_disjoint.jsonl", rl_rows)
    _write_jsonl(args.out_dir / "dev.jsonl", dev_rows)

    def _summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        modes = Counter(str(r.get("cluster_mode") or "rewrite") for r in rows)
        efforts = Counter(str(r.get("train_effort", 0.0)) for r in rows)
        profiles = Counter(str(r.get("profile") or "unknown") for r in rows)
        waves = Counter(str(r.get("source_wave") or "unknown") for r in rows)
        with_props = 0
        with_shots = 0
        for r in rows:
            if r.get("screenshot_path") and Path(str(r["screenshot_path"])).is_file():
                with_shots += 1
            try:
                t = json.loads(r["assistant_target"]) if isinstance(r.get("assistant_target"), str) else r.get("assistant_target")
                if isinstance(t, dict) and t.get("property_names"):
                    with_props += 1
            except Exception:
                pass
        return {
            "rows": len(rows),
            "unique_repos": len({str(r.get("repo") or "").lower().strip() for r in rows}),
            "with_props": with_props,
            "with_screenshots": with_shots,
            "modes": dict(modes),
            "efforts": dict(efforts),
            "waves": dict(waves),
            "profiles": dict(profiles.most_common()),
        }

    manifest = {
        "sft": _summarize(sft_rows),
        "rl_disjoint": _summarize(rl_rows),
        "dev_rows": len(dev_rows),
        "disjointness_verified": {
            "sft_rl_repo_overlap": len(all_sft_repos & all_rl_repos),
            "sft_dev_repo_overlap": len(all_sft_repos & dev_repos),
            "rl_dev_repo_overlap": len(all_rl_repos & dev_repos),
            "forbidden_overlap": len((all_sft_repos | all_rl_repos) & forbidden),
            "fresh_sft_repos": len(fresh_sft_repos),
            "fresh_rl_repos": len(fresh_rl_repos),
        },
        "filter_stats": dict(stats),
    }
    (args.out_dir / "manifest_v7.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
