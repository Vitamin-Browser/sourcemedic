#!/usr/bin/env python3
"""Collate the v11 Zero-Repeat, Strictly Repo-Disjoint Fresh Continual SFT & RL Dataset.

Designed for continual SFT + property-weighted SFT-anchored Fixup KL-RL starting from
`athelas-v10-kl-rl-step16-state` — ZERO repeated epochs on prior v6/v7/v8/v9/v10 rows!

Guarantees:
  1. Strict 0-overlap against Bench-v2, Wide Bench, Chrome v0, Dev, and ALL prior v6/v7/v8/v9/v10 repos.
  2. Clean 70% SFT / 30% strictly-disjoint RL split across brand-new Wave 11 packages.
  3. Prioritizes prop-bearing (`terser_mangle_props`, `closure_advanced`, `mixed_terser_props_obf`),
     Webpack 5, framework (Solid/Vue/React/styled), and deep algorithmic TypeScript rows inside each repo.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import random
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_oss_v5_clusters import FORBIDDEN_REPOS  # noqa: E402
from collate_saturated_dataset import _clean_row, _load_jsonl  # noqa: E402
from collate_v7_disjoint import BENCHMARK_APPS, _repo_bucket, _strict_dedup_key, _write_jsonl  # noqa: E402
from collate_v8_disjoint import _is_blocked_repo, _load_bench_v2_forbidden, _normalize_profile  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v8-dir", type=Path, default=Path(".local/sourcemedic-v8-dataset"))
    ap.add_argument("--v9-dir", type=Path, default=Path(".local/sourcemedic-v9-dataset"))
    ap.add_argument("--v10-dir", type=Path, default=Path(".local/sourcemedic-v10-dataset"))
    ap.add_argument("--oss-v11", type=Path, default=Path(".local/sourcemedic-wave11-oss-clusters/clusters_dual.jsonl"))
    ap.add_argument("--bench-v2-manifest", type=Path, default=Path(".local/bench-v2-corpus/manifest.json"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v11-dataset"))
    ap.add_argument("--rl-repo-frac", type=float, default=0.30)
    ap.add_argument("--max-per-repo-sft", type=int, default=42)
    ap.add_argument("--max-per-repo-rl", type=int, default=30)
    ap.add_argument("--seed", type=int, default=20261212)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    stats: Counter = Counter()

    dev_rows = (
        _load_jsonl(args.v10_dir / "dev.jsonl")
        if (args.v10_dir / "dev.jsonl").is_file()
        else _load_jsonl(args.v9_dir / "dev.jsonl")
    )
    dev_repos = {str(r.get("repo") or "").lower().strip() for r in dev_rows if r.get("repo")}
    prior_repos: set[str] = set()
    for base, files in (
        (args.v8_dir, ("train_sft_v8.jsonl", "train_rl_v8_disjoint.jsonl")),
        (args.v9_dir, ("train.jsonl", "train_rl_v9_disjoint.jsonl")),
        (args.v10_dir, ("train.jsonl", "train_rl_v10_disjoint.jsonl")),
    ):
        for fn in files:
            p = base / fn
            if p.is_file():
                for r in _load_jsonl(p):
                    repo = str(r.get("repo") or "").lower().strip()
                    if repo:
                        prior_repos.add(repo)
                        prior_repos.add(
                            repo.replace("npm__", "")
                            .replace("w8app__", "")
                            .replace("w9app__", "")
                            .replace("w10app__", "")
                            .replace("v7app__", "")
                        )

    bench_v2_forbidden = _load_bench_v2_forbidden(args.bench_v2_manifest)
    forbidden = {x.lower().strip() for x in (FORBIDDEN_REPOS | BENCHMARK_APPS | dev_repos | bench_v2_forbidden | prior_repos)}

    sources: list[tuple[str, list[dict[str, Any]]]] = []
    if args.oss_v11.is_file():
        sources.append(("oss_v11", _load_jsonl(args.oss_v11)))

    sft_rows: list[dict[str, Any]] = []
    rl_rows: list[dict[str, Any]] = []
    seen_sft: set[tuple[str, str, float]] = set()
    seen_rl: set[tuple[str, str, float]] = set()
    sft_repos: set[str] = set()
    rl_repos: set[str] = set()
    repo_counts_sft: Counter = Counter()
    repo_counts_rl: Counter = Counter()

    for wave_tag, raw_list in sources:
        rng.shuffle(raw_list)
        raw_list.sort(
            key=lambda r: (
                1 if r.get("screenshot_path") else 0,
                1 if int(r.get("prop_family_count") or 0) > 0 else 0,
                1 if str(r.get("profile") or r.get("compiler_variant") or "") in (
                    "terser_mangle_props", "closure_advanced", "webpack5_mangle_exports",
                    "mixed_terser_props_obf", "terser_mangle", "js_confuser",
                ) else 0,
            ),
            reverse=True,
        )
        for row in raw_list:
            cleaned = _clean_row(row, forbidden=forbidden, stats=stats)
            if cleaned is None:
                continue
            repo_l = str(cleaned.get("repo") or "").lower().strip()
            if _is_blocked_repo(repo_l, forbidden):
                stats["drop_blocked_w11"] += 1
                continue
            cleaned["source_wave"] = wave_tag
            cleaned["profile"] = _normalize_profile(cleaned)
            is_rl = _repo_bucket(repo_l, salt=f"athelas-v11-{args.seed}") < args.rl_repo_frac
            if is_rl:
                if repo_counts_rl[repo_l] >= args.max_per_repo_rl:
                    stats["cap_repo_rl"] += 1
                    continue
                k = _strict_dedup_key(cleaned)
                if k in seen_rl:
                    stats["drop_dup_rl"] += 1
                    continue
                seen_rl.add(k)
                rl_rows.append(cleaned)
                rl_repos.add(repo_l)
                repo_counts_rl[repo_l] += 1
            else:
                if repo_counts_sft[repo_l] >= args.max_per_repo_sft:
                    stats["cap_repo_sft"] += 1
                    continue
                k = _strict_dedup_key(cleaned)
                if k in seen_sft:
                    stats["drop_dup_sft"] += 1
                    continue
                seen_sft.add(k)
                sft_rows.append(cleaned)
                sft_repos.add(repo_l)
                repo_counts_sft[repo_l] += 1

    assert not (sft_repos & rl_repos), f"SFT/RL repo overlap: {sft_repos & rl_repos}"
    assert not (sft_repos & dev_repos), f"SFT/dev overlap: {sft_repos & dev_repos}"
    assert not (rl_repos & dev_repos), f"RL/dev overlap: {rl_repos & dev_repos}"
    assert not (sft_repos & prior_repos), f"SFT/prior overlap: {sft_repos & prior_repos}"
    assert not (rl_repos & prior_repos), f"RL/prior overlap: {rl_repos & prior_repos}"

    rng.shuffle(sft_rows)
    rng.shuffle(rl_rows)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    _write_jsonl(args.out_dir / "train.jsonl", sft_rows)
    _write_jsonl(args.out_dir / "train_rl_v11_disjoint.jsonl", rl_rows)
    _write_jsonl(args.out_dir / "dev.jsonl", dev_rows)

    manifest = {
        "schema": "sourcemedic.v11.fresh_disjoint/1",
        "sft_rows": len(sft_rows),
        "sft_repos": len(sft_repos),
        "sft_prop_rows": sum(1 for r in sft_rows if int(r.get("prop_family_count") or 0) > 0),
        "sft_by_mode": dict(Counter(str(r.get("cluster_mode") or "rewrite") for r in sft_rows)),
        "sft_by_profile": dict(Counter(str(r.get("profile") or "unknown") for r in sft_rows)),
        "rl_rows": len(rl_rows),
        "rl_repos": len(rl_repos),
        "rl_prop_rows": sum(1 for r in rl_rows if int(r.get("prop_family_count") or 0) > 0),
        "rl_by_mode": dict(Counter(str(r.get("cluster_mode") or "rewrite") for r in rl_rows)),
        "rl_by_profile": dict(Counter(str(r.get("profile") or "unknown") for r in rl_rows)),
        "dev_rows": len(dev_rows),
        "disjointness_verified": True,
        "stats": dict(stats),
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2), flush=True)


if __name__ == "__main__":
    main()
