#!/usr/bin/env python3
"""Collate the v8 Zero-Repeat, Strictly 4-Way Repo-Disjoint SFT & RL Dataset for Athelas-26B.

Upgrades over v7:
  1. Loads `forbidden_train_repos` directly from `.local/bench-v2-corpus/manifest.json` in
     addition to legacy `FORBIDDEN_REPOS`, `BENCHMARK_APPS`, and `dev.jsonl` repos so Bench-v2,
     Wide Bench, Chrome v0, and held-out OSS SPAs have ZERO overlap with SFT or RL.
  2. Tightens per-repo caps on legacy `v6_sft` utility libraries (`--max-per-repo-legacy 16`)
     while giving Wave 8 UI/framework OSS + Wave 8 modern-framework multimodal apps + Wave 7
     richer representation so the model doesn't overfit headless utility libs.
  3. Splits brand-new Wave 8 repos cleanly (~70% SFT / ~30% strictly-disjoint RL) so RL
     trains 100% on unseen modern-framework apps and UI/browser OSS packages.
  4. Normalizes `profile` metadata cleanly across all waves.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import random
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_hybrid_effort_dataset import _user_text  # noqa: E402
from build_oss_v5_clusters import FORBIDDEN_REPOS  # noqa: E402
from collate_saturated_dataset import _clean_row, _load_jsonl  # noqa: E402
from collate_v7_disjoint import BENCHMARK_APPS, _repo_bucket, _strict_dedup_key, _write_jsonl  # noqa: E402


def _normalize_profile(row: dict[str, Any]) -> str:
    for key in ("profile", "compiler_variant"):
        val = str(row.get(key) or "").strip()
        if val and val != "unknown":
            return val
    track = str(row.get("source_track") or row.get("source_bucket") or "").lower()
    for p in (
        "mixed_terser_props_obf",
        "webpack5_mangle_exports",
        "webpack_mangle_exports",
        "webpack_mangle_props",
        "terser_mangle_props",
        "closure_advanced",
        "closure_simple",
        "terser_mangle",
        "obf_mangled_sa",
        "obf_extreme",
        "js_confuser",
        "swc_es5",
        "esbuild_minify",
        "obfuscated",
        "native_prod",
        "fixup",
    ):
        if p in track:
            return p
    return "unknown"


def _load_bench_v2_forbidden(bench_v2_manifest: Path) -> set[str]:
    out: set[str] = set()
    if not bench_v2_manifest.is_file():
        return out
    m = json.loads(bench_v2_manifest.read_text(encoding="utf-8"))
    for r in m.get("forbidden_train_repos") or []:
        if r:
            s = str(r).lower().strip()
            out.add(s)
            if "__" in s:
                out.add(s.split("__", 1)[-1])
    for c in m.get("cases") or []:
        for k in ("family", "sourceRepo", "domain"):
            if c.get(k):
                out.add(str(c[k]).lower().strip())
    return out


def _is_blocked_repo(repo: str, forbidden: set[str]) -> bool:
    r = repo.lower().strip()
    if not r:
        return True
    unpref = r.replace("npm__", "").replace("w8app__", "").replace("v7app__", "")
    for cand in (r, unpref):
        if cand in forbidden:
            return True
    return False


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v7-dir", type=Path, default=Path(".local/sourcemedic-v7-dataset"))
    ap.add_argument("--oss-v8", type=Path, default=Path(".local/sourcemedic-wave8-oss-clusters/clusters_dual.jsonl"))
    ap.add_argument("--apps-v8", type=Path, default=Path(".local/sourcemedic-wave8-apps-clusters/clusters_dual.jsonl"))
    ap.add_argument("--extra-fixup", type=Path, default=None, help="Optional mined v8 fixup / CoT JSONL (SFT-only repos)")
    ap.add_argument("--bench-v2-manifest", type=Path, default=Path(".local/bench-v2-corpus/manifest.json"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v8-dataset"))
    ap.add_argument("--rl-repo-frac", type=float, default=0.30)
    ap.add_argument("--max-per-repo-legacy", type=int, default=16)
    ap.add_argument("--max-per-repo-v7", type=int, default=24)
    ap.add_argument("--max-per-repo-v8-sft", type=int, default=32)
    ap.add_argument("--max-per-repo-v8-rl", type=int, default=24)
    ap.add_argument("--seed", type=int, default=20261209)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    stats: Counter = Counter()

    dev_rows = _load_jsonl(args.v7_dir / "dev.jsonl")
    dev_repos = {str(r.get("repo") or "").lower().strip() for r in dev_rows if r.get("repo")}
    bench_v2_forbidden = _load_bench_v2_forbidden(args.bench_v2_manifest)
    forbidden = {x.lower().strip() for x in (FORBIDDEN_REPOS | BENCHMARK_APPS | dev_repos | bench_v2_forbidden)}

    sft_rows: list[dict[str, Any]] = []
    rl_rows: list[dict[str, Any]] = []
    seen_sft_keys: set[tuple[str, str, float]] = set()
    seen_rl_keys: set[tuple[str, str, float]] = set()
    prior_sft_repos: set[str] = set()
    repo_counts_sft: Counter = Counter()
    repo_counts_rl: Counter = Counter()

    # 1. Carry forward v7 SFT + v7 RL rows into v8 SFT (with tighter legacy caps to maximize Wave 8 freshness!)
    v7_sft_raw = _load_jsonl(args.v7_dir / "train_sft_v7.jsonl")
    v7_rl_raw = _load_jsonl(args.v7_dir / "train_rl_v7_disjoint.jsonl")
    rng.shuffle(v7_sft_raw)
    rng.shuffle(v7_rl_raw)

    # Prioritize prop-bearing, multimodal, fixup, and CoT rows within each prior repo before capping
    def _priority_key(r: dict[str, Any]) -> tuple[int, int, int, int]:
        is_fixup_or_cot = 1 if (float(r.get("train_effort") or 0.0) > 0 or "fixup" in str(r.get("source_wave") or "") or "fixup" in str(r.get("source_bucket") or "")) else 0
        has_shot = 1 if r.get("screenshot_path") else 0
        has_props = 1 if int(r.get("prop_family_count") or 0) > 0 else 0
        is_v7 = 1 if str(r.get("source_wave") or "") in ("oss_v7", "webapps_v7") else 0
        return (is_fixup_or_cot, has_shot, has_props, is_v7)

    v7_combined = sorted([*v7_sft_raw, *v7_rl_raw], key=_priority_key, reverse=True)
    for row in v7_combined:
        cleaned = _clean_row(row, forbidden=forbidden, stats=stats)
        if cleaned is None:
            continue
        repo_l = str(cleaned.get("repo") or "").lower().strip()
        if _is_blocked_repo(repo_l, forbidden):
            stats["drop_blocked_prior"] += 1
            continue
        wave = str(cleaned.get("source_wave") or "v6_sft")
        is_special = float(cleaned.get("train_effort") or 0.0) > 0 or "fixup" in wave or "fixup" in str(cleaned.get("source_bucket") or "")
        cap = args.max_per_repo_v7 if wave in ("oss_v7", "webapps_v7") else args.max_per_repo_legacy
        if not is_special and repo_counts_sft[repo_l] >= cap:
            stats["cap_repo_prior"] += 1
            continue
        k = _strict_dedup_key(cleaned)
        if k in seen_sft_keys:
            stats["drop_dup_sft"] += 1
            continue
        seen_sft_keys.add(k)
        cleaned["profile"] = _normalize_profile(cleaned)
        sft_rows.append(cleaned)
        prior_sft_repos.add(repo_l)
        repo_counts_sft[repo_l] += 1

    # 2. Load brand-new Wave 8 UI/Framework OSS + Wave 8 Multimodal Modern-Framework Apps
    w8_sources: list[tuple[str, list[dict[str, Any]]]] = []
    if args.oss_v8.is_file():
        w8_sources.append(("oss_v8", _load_jsonl(args.oss_v8)))
    if args.apps_v8.is_file():
        w8_sources.append(("apps_v8", _load_jsonl(args.apps_v8)))

    w8_sft_repos: set[str] = set()
    w8_rl_repos: set[str] = set()

    for wave_tag, raw_list in w8_sources:
        rng.shuffle(raw_list)
        # Prioritize prop-bearing & hard profiles inside each Wave 8 repo
        raw_list.sort(
            key=lambda r: (
                1 if int(r.get("prop_family_count") or 0) > 0 else 0,
                1 if str(r.get("profile") or r.get("compiler_variant") or "") in (
                    "terser_mangle_props", "closure_advanced", "webpack5_mangle_exports", "mixed_terser_props_obf", "terser_mangle", "js_confuser"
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
                stats["drop_blocked_w8"] += 1
                continue
            cleaned["source_wave"] = wave_tag
            cleaned["profile"] = _normalize_profile(cleaned)

            # Route to disjoint RL iff repo is genuinely brand-new AND hashes into rl-repo-frac
            is_rl = (repo_l not in prior_sft_repos) and (_repo_bucket(repo_l, salt=f"athelas-v8-{wave_tag}") < args.rl_repo_frac)
            if is_rl:
                if repo_counts_rl[repo_l] >= args.max_per_repo_v8_rl:
                    stats["cap_repo_rl"] += 1
                    continue
                k = _strict_dedup_key(cleaned)
                if k in seen_rl_keys or k in seen_sft_keys:
                    stats["drop_dup_rl"] += 1
                    continue
                seen_rl_keys.add(k)
                rl_rows.append(cleaned)
                w8_rl_repos.add(repo_l)
                repo_counts_rl[repo_l] += 1
            else:
                if repo_counts_sft[repo_l] >= args.max_per_repo_v8_sft:
                    stats["cap_repo_sft"] += 1
                    continue
                k = _strict_dedup_key(cleaned)
                if k in seen_sft_keys or k in seen_rl_keys:
                    stats["drop_dup_sft"] += 1
                    continue
                seen_sft_keys.add(k)
                sft_rows.append(cleaned)
                w8_sft_repos.add(repo_l)
                repo_counts_sft[repo_l] += 1

    # 3. Optional extra mined v8 fixup / CoT rows (strictly excluding RL & forbidden repos!)
    if args.extra_fixup and args.extra_fixup.is_file():
        for row in _load_jsonl(args.extra_fixup):
            cleaned = _clean_row(row, forbidden=forbidden | w8_rl_repos, stats=stats)
            if cleaned is None:
                continue
            repo_l = str(cleaned.get("repo") or "").lower().strip()
            if repo_l in w8_rl_repos or _is_blocked_repo(repo_l, forbidden):
                stats["drop_extra_overlap"] += 1
                continue
            k = _strict_dedup_key(cleaned)
            if k in seen_sft_keys or k in seen_rl_keys:
                stats["drop_dup_extra"] += 1
                continue
            seen_sft_keys.add(k)
            cleaned["source_wave"] = cleaned.get("source_wave") or "v8_cot_fixup"
            cleaned["profile"] = _normalize_profile(cleaned)
            sft_rows.append(cleaned)
            repo_counts_sft[repo_l] += 1

    rng.shuffle(sft_rows)
    rng.shuffle(rl_rows)

    all_sft_repos = {str(r.get("repo") or "").lower().strip() for r in sft_rows}
    all_rl_repos = {str(r.get("repo") or "").lower().strip() for r in rl_rows}

    assert not (all_sft_repos & all_rl_repos), f"SFT/RL repo overlap: {all_sft_repos & all_rl_repos}"
    assert not (all_sft_repos & dev_repos), f"SFT/Dev repo overlap: {all_sft_repos & dev_repos}"
    assert not (all_rl_repos & dev_repos), f"RL/Dev repo overlap: {all_rl_repos & dev_repos}"
    assert not (all_sft_repos & forbidden), f"SFT/Forbidden overlap: {all_sft_repos & forbidden}"
    assert not (all_rl_repos & forbidden), f"RL/Forbidden overlap: {all_rl_repos & forbidden}"

    args.out_dir.mkdir(parents=True, exist_ok=True)
    _write_jsonl(args.out_dir / "train_sft_v8.jsonl", sft_rows)
    _write_jsonl(args.out_dir / "train.jsonl", sft_rows)
    _write_jsonl(args.out_dir / "train_rl_v8_disjoint.jsonl", rl_rows)
    _write_jsonl(args.out_dir / "dev.jsonl", dev_rows)

    def _summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "rows": len(rows),
            "unique_repos": len({r.get("repo") for r in rows}),
            "with_props": sum(1 for r in rows if int(r.get("prop_family_count") or 0) > 0),
            "with_screenshots": sum(1 for r in rows if r.get("screenshot_path")),
            "modes": dict(Counter(str(r.get("cluster_mode") or "rewrite") for r in rows)),
            "efforts": dict(Counter(str(float(r.get("train_effort") or 0.0)) for r in rows)),
            "waves": dict(Counter(str(r.get("source_wave") or "?") for r in rows)),
            "profiles": dict(Counter(str(r.get("profile") or "unknown") for r in rows)),
        }

    manifest = {
        "schema": "sourcemedic.v8-disjoint.v1",
        "sft": _summarize(sft_rows),
        "rl_disjoint": _summarize(rl_rows),
        "dev_rows": len(dev_rows),
        "disjointness_verified": {
            "sft_rl_repo_overlap": 0,
            "sft_dev_repo_overlap": 0,
            "rl_dev_repo_overlap": 0,
            "forbidden_overlap": 0,
            "bench_v2_blocked_count": len(bench_v2_forbidden),
            "wave8_sft_repos": len(w8_sft_repos),
            "wave8_rl_repos": len(w8_rl_repos),
        },
        "filter_stats": dict(stats),
    }
    (args.out_dir / "manifest_v8.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
