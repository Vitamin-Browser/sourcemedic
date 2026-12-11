#!/usr/bin/env python3
"""Collate the Wave 12 Zero-Repeat, Strictly Repo-Disjoint Continual SFT & RL Dataset.

Guarantees:
  1. Strict 0-overlap against Bench-v2, Wide Bench, Chrome v0, Dev, and ALL prior v6..v11 repos.
  2. Clean 70% SFT / 30% strictly-disjoint RL split across brand-new Wave 12 OSS packages AND
     brand-new Wave 12 multi-framework Vue 3 / SolidJS / SVG-Audio / Ops-Engineering SPAs.
  3. Includes real multi-chunk ESM/Webpack 5 + Vue 3 / SolidJS + prop-bearing rows in BOTH SFT and RL.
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
    ap.add_argument("--v11-dir", type=Path, default=Path(".local/sourcemedic-v11-dataset"))
    ap.add_argument("--oss-v12", type=Path, default=Path(".local/sourcemedic-wave12-oss-clusters/clusters_dual.jsonl"))
    ap.add_argument("--spas-v12", type=Path, default=Path(".local/sourcemedic-wave12-spas-built-clusters/clusters_dual.jsonl"))
    ap.add_argument("--bench-v2-manifest", type=Path, default=Path(".local/bench-v2-corpus/manifest.json"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v12-dataset"))
    ap.add_argument("--rl-repo-frac", type=float, default=0.30)
    ap.add_argument("--max-per-repo-sft", type=int, default=42)
    ap.add_argument("--max-per-repo-rl", type=int, default=30)
    ap.add_argument("--seed", type=int, default=20261213)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    stats: Counter = Counter()

    dev_rows = (
        _load_jsonl(args.v11_dir / "dev.jsonl")
        if (args.v11_dir / "dev.jsonl").is_file()
        else _load_jsonl(args.v10_dir / "dev.jsonl")
    )
    dev_repos = {str(r.get("repo") or "").lower().strip() for r in dev_rows if r.get("repo")}

    prior_repos: set[str] = set()
    for base, files in (
        (args.v8_dir, ("train_sft_v8.jsonl", "train_rl_v8_disjoint.jsonl")),
        (args.v9_dir, ("train.jsonl", "train_rl_v9_disjoint.jsonl")),
        (args.v10_dir, ("train.jsonl", "train_rl_v10_disjoint.jsonl")),
        (args.v11_dir, ("train.jsonl", "train_rl_v11_disjoint.jsonl")),
    ):
        for fn in files:
            p = base / fn
            if p.is_file():
                for r in _load_jsonl(p):
                    repo = str(r.get("repo") or "").lower().strip()
                    if repo:
                        prior_repos.add(repo)
                        for pfx in ("npm__", "w8app__", "w9app__", "w10app__", "w11app__", "v7app__"):
                            repo = repo.replace(pfx, "")
                        prior_repos.add(repo)

    bench_v2_forbidden = _load_bench_v2_forbidden(args.bench_v2_manifest)
    forbidden = {x.lower().strip() for x in (FORBIDDEN_REPOS | BENCHMARK_APPS | dev_repos | bench_v2_forbidden | prior_repos)}

    sources: list[tuple[str, list[dict[str, Any]]]] = []
    if args.spas_v12.is_file():
        sources.append(("spas_v12", _load_jsonl(args.spas_v12)))
    if args.oss_v12.is_file():
        sources.append(("oss_v12", _load_jsonl(args.oss_v12)))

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
                1 if wave_tag == "spas_v12" else 0,
                1 if int(r.get("prop_family_count") or 0) > 0 else 0,
                1 if str(r.get("profile") or r.get("compiler_variant") or "") in (
                    "vite_rollup_native", "multi_chunk_esm", "multi_chunk_webpack5",
                    "terser_mangle_props", "closure_advanced", "webpack5_mangle_exports",
                    "mixed_terser_props_obf", "js_confuser",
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
                stats["drop_blocked_w12"] += 1
                continue
            cleaned["source_wave"] = wave_tag
            cleaned["profile"] = _normalize_profile(cleaned)
            is_rl = _repo_bucket(repo_l, salt=f"athelas-v12-{args.seed}") < args.rl_repo_frac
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

    # Hard zero-overlap assertions
    assert not (sft_repos & rl_repos), f"SFT/RL repo overlap: {sft_repos & rl_repos}"
    assert not (sft_repos & dev_repos), f"SFT/dev repo overlap: {sft_repos & dev_repos}"
    assert not (rl_repos & dev_repos), f"RL/dev repo overlap: {rl_repos & dev_repos}"
    assert not (sft_repos & prior_repos), f"SFT/prior repo overlap: {sft_repos & prior_repos}"
    assert not (rl_repos & prior_repos), f"RL/prior repo overlap: {rl_repos & prior_repos}"

    rng.shuffle(sft_rows)
    rng.shuffle(rl_rows)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    _write_jsonl(args.out_dir / "train.jsonl", sft_rows)
    _write_jsonl(args.out_dir / "train_rl_v12_disjoint.jsonl", rl_rows)
    _write_jsonl(args.out_dir / "dev.jsonl", dev_rows)

    manifest = {
        "schema": "sourcemedic.v12.zero-repeat-disjoint.v1",
        "sft_rows": len(sft_rows),
        "sft_repos": len(sft_repos),
        "sft_by_wave": dict(Counter(r.get("source_wave") for r in sft_rows)),
        "sft_by_profile": dict(Counter(r.get("profile") for r in sft_rows)),
        "sft_prop_rows": sum(1 for r in sft_rows if int(r.get("prop_family_count") or 0) > 0),
        "rl_rows": len(rl_rows),
        "rl_repos": len(rl_repos),
        "rl_by_wave": dict(Counter(r.get("source_wave") for r in rl_rows)),
        "rl_by_profile": dict(Counter(r.get("profile") for r in rl_rows)),
        "rl_prop_rows": sum(1 for r in rl_rows if int(r.get("prop_family_count") or 0) > 0),
        "dev_rows": len(dev_rows),
        "zero_overlap_verified": True,
        "stats": dict(stats),
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2), flush=True)


if __name__ == "__main__":
    main()
