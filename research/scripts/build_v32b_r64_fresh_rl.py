#!/usr/bin/env python3
"""Assemble & strictly verify:
  1. `.local/sourcemedic-wave33-fresh-spa-clusters/fresh_vite_spa_clusters.jsonl`
     (strictly unseen `vite_rollup_native` + prop-bearing SPA clusters in modern `## Module` schema)
  2. `.local/sourcemedic-v32b-r64-fresh-rl/arch_rl.jsonl` (>= 48 strictly unseen compact Architect RL rows)
  3. `.local/sourcemedic-v32b-r64-fresh-rl/cluster_rl.jsonl` (300 strictly unseen balanced real-OSS clusters,
     >= 60% prop-bearing, balanced across terser_mangle_props, closure_advanced, mixed_terser_props_obf,
     vite_rollup_native, swc_es5, esbuild_minify, obf_*).

Enforces 0 overlap with `.local/seen_r64_ledger.json` and 0 overlap with all 4 held-out eval corpora.
Does NOT record `v32b` into `seen_r64_ledger.json` (record only after training completes).
"""
from __future__ import annotations

from collections import Counter, defaultdict
import glob
import json
from pathlib import Path
import random
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))
import r64_seen_ledger as r64  # noqa: E402


def _has_props(row: dict[str, Any]) -> bool:
    if int(row.get("prop_family_count") or 0) > 0:
        return True
    at = row.get("assistant_target")
    if isinstance(at, str) and '"property_names"' in at:
        try:
            return bool(json.loads(at).get("property_names"))
        except Exception:
            return False
    return False


def _clean_cluster_row(r: dict[str, Any]) -> dict[str, Any] | None:
    if r.get("cluster_mode") == "rewrite":
        return None
    msgs = r.get("messages") or []
    tgt = str(r.get("assistant_target") or "")
    if msgs and msgs[-1].get("role") == "assistant":
        if not tgt:
            tgt = str(msgs[-1].get("content") or "")
        msgs = msgs[:-1]
    if not msgs or not tgt or len(tgt) < 20 or len(tgt) > 15000:
        return None
    try:
        parsed = json.loads(tgt)
        if not isinstance(parsed, dict) or not parsed.get("module_path"):
            return None
    except Exception:
        return None
    u = r64.extract_user_prompt({"messages": msgs})
    if "## Module" not in u or len(u) < 350 or len(u) > 28000:
        return None
    if not r.get("original_units"):
        return None
    out = dict(r)
    out["messages"] = msgs
    out["assistant_target"] = tgt
    return out


def _pick_repo_diverse(rows: list[dict[str, Any]], quota: int, rng: random.Random) -> list[dict[str, Any]]:
    """Round-robin across distinct repos so no single repo dominates a compiler profile."""
    by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_repo[str(r.get("repo") or "unknown")].append(r)
    repos = list(by_repo.keys())
    rng.shuffle(repos)
    for k in repos:
        rng.shuffle(by_repo[k])
    picked: list[dict[str, Any]] = []
    idx = 0
    while len(picked) < quota:
        progressed = False
        for repo in repos:
            bucket = by_repo[repo]
            if idx < len(bucket):
                picked.append(bucket[idx])
                progressed = True
                if len(picked) >= quota:
                    break
        if not progressed:
            break
        idx += 1
    return picked


def main() -> None:
    rng = random.Random(3202)
    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()

    # =========================================================================
    # 1. Assemble `.local/sourcemedic-wave33-fresh-spa-clusters/fresh_vite_spa_clusters.jsonl`
    # =========================================================================
    w33_dir = REPO_ROOT / ".local" / "sourcemedic-wave33-fresh-spa-clusters"
    w33_raw_manifest = w33_dir / "oss_v5_manifest.jsonl"
    if not w33_raw_manifest.exists():
        raise FileNotFoundError(f"Missing {w33_raw_manifest}")

    w33_vite_raw: list[dict[str, Any]] = []
    with w33_raw_manifest.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            r = _clean_cluster_row(json.loads(line))
            if r is None:
                continue
            if r.get("compiler_variant") == "vite_rollup_native":
                w33_vite_raw.append(r)

    w33_vite_clean, w33_vite_st = r64.filter_unseen(w33_vite_raw, ledger, eval_forbidden, return_stats=True)

    # Also gather strictly unseen prop-bearing real-OSS SPA/webapp clusters to accompany Wave-33 Vite SPAs
    spa_prop_raw: list[dict[str, Any]] = []
    for rel in [
        ".local/sourcemedic-oss-webapps-props-clusters-v6/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave8-apps-clusters/v7_webapps_manifest.jsonl",
    ]:
        p = REPO_ROOT / rel
        if not p.exists():
            continue
        with p.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = _clean_cluster_row(json.loads(line))
                if r is not None and _has_props(r):
                    spa_prop_raw.append(r)

    spa_prop_clean, _ = r64.filter_unseen(spa_prop_raw, ledger, eval_forbidden, return_stats=True)
    spa_prop_picked = _pick_repo_diverse(spa_prop_clean, 100, rng)

    # Deduplicate combined Wave-33 fresh SPA dataset
    w33_combined = r64.filter_unseen(w33_vite_clean + spa_prop_picked, ledger, eval_forbidden)
    rng.shuffle(w33_combined)

    w33_out = w33_dir / "fresh_vite_spa_clusters.jsonl"
    with w33_out.open("w", encoding="utf-8") as fh:
        for r in w33_combined:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    w33_by_var = Counter(str(r.get("compiler_variant") or "unknown") for r in w33_combined)
    w33_props = sum(1 for r in w33_combined if _has_props(r))
    w33_repos = len({r.get("repo") for r in w33_combined if r.get("repo")})
    print(f"[wave33] Wrote {len(w33_combined)} strictly unseen clusters -> {w33_out}")
    print(f"  repos={w33_repos} | prop-bearing={w33_props} | by_variant={dict(w33_by_var.most_common())}")
    print(f"  raw_vite_stats={w33_vite_st}")

    # =========================================================================
    # 2. Assemble `.local/sourcemedic-v32b-r64-fresh-rl/arch_rl.jsonl` (>= 48 rows)
    # =========================================================================
    v32b_dir = REPO_ROOT / ".local" / "sourcemedic-v32b-r64-fresh-rl"
    v32b_dir.mkdir(parents=True, exist_ok=True)

    arch_raw: list[dict[str, Any]] = []
    arch_sources = [
        v32b_dir / "raw_fresh_arch_rl.jsonl",
        *[Path(p) for p in sorted(glob.glob(str(REPO_ROOT / ".local/sourcemedic-architect-v1/train_rl*.jsonl")))],
    ]
    for ap in arch_sources:
        if not ap.exists():
            continue
        with ap.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
                if not pmsgs:
                    continue
                u = r64.extract_user_prompt({"prompt_messages": pmsgs})
                if '"u0"' not in u or len(u) > 78000:
                    continue
                if not r.get("pre_modules") or not r.get("gt_plan"):
                    continue
                if r.get("gt_grade") and not r["gt_grade"].get("valid", True):
                    continue
                row = dict(r)
                row["prompt_messages"] = pmsgs
                arch_raw.append(row)

    arch_clean, arch_st = r64.filter_unseen(arch_raw, ledger, eval_forbidden, return_stats=True)
    rng.shuffle(arch_clean)

    arch_out = v32b_dir / "arch_rl.jsonl"
    with arch_out.open("w", encoding="utf-8") as fh:
        for r in arch_clean:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    arch_tasks = Counter(str(r.get("task") or "unknown") for r in arch_clean)
    arch_splits = sum(1 for r in arch_clean if (r.get("gt_plan") or {}).get("split"))
    arch_merges = sum(1 for r in arch_clean if (r.get("gt_plan") or {}).get("merge"))
    print(f"\n[v32b-arch] Wrote {len(arch_clean)} strictly unseen compact Architect RL rows -> {arch_out}")
    print(f"  by_task={dict(arch_tasks)} | with_split={arch_splits} | with_merge={arch_merges} | stats={arch_st}")

    # =========================================================================
    # 3. Assemble `.local/sourcemedic-v32b-r64-fresh-rl/cluster_rl.jsonl` (300 rows, >= 60% prop)
    # =========================================================================
    cluster_pool_files = [
        str(w33_out),
        ".local/sourcemedic-oss-webapps-props-clusters-v6/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave12-oss-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave11-oss-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave10-oss-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave9-oss-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-wave8-oss-clusters/oss_v8_manifest.jsonl",
        ".local/sourcemedic-wave8-apps-clusters/v7_webapps_manifest.jsonl",
        ".local/sourcemedic-oss-v18-prop-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-oss-v17-prop-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-oss-v15-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-oss-v7-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-oss-v5b-clusters/oss_v5_manifest.jsonl",
        ".local/sourcemedic-oss-v5-clusters/oss_v5_manifest.jsonl",
    ]

    # Collect strictly unseen rows bucketed by (variant, has_props)
    buckets: dict[tuple[str, bool], list[dict[str, Any]]] = defaultdict(list)
    global_seen_hashes: set[str] = set()
    for rel in cluster_pool_files:
        p = Path(rel) if Path(rel).is_absolute() else (REPO_ROOT / rel)
        if not p.exists():
            continue
        raw_batch: list[dict[str, Any]] = []
        with p.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = _clean_cluster_row(json.loads(line))
                if r is not None:
                    raw_batch.append(r)
        clean_batch = r64.filter_unseen(raw_batch, ledger, eval_forbidden)
        for r in clean_batch:
            ph = r64.compute_prompt_hash(r)
            if ph in global_seen_hashes:
                continue
            global_seen_hashes.add(ph)
            cv = str(r.get("compiler_variant") or r.get("profile") or "other")
            buckets[(cv, _has_props(r))].append(r)

    # Balanced target quotas = 300 total, 190 prop-bearing (63.3% >= 60%!)
    # Profiles covered: terser_mangle_props, closure_advanced, mixed_terser_props_obf,
    #                   vite_rollup_native, swc_es5, esbuild_minify, obf_mangled_sa, obf_extreme, js_confuser
    plan: list[tuple[str, bool, int]] = [
        ("terser_mangle_props", True, 75),
        ("closure_advanced", True, 75),
        ("mixed_terser_props_obf", True, 40),
        ("vite_rollup_native", False, 45),
        ("swc_es5", False, 25),
        ("esbuild_minify", False, 20),
        ("obf_mangled_sa", False, 8),
        ("obf_extreme", False, 6),
        ("js_confuser", False, 6),
    ]

    selected_clusters: list[dict[str, Any]] = []
    for cv, want_prop, quota in plan:
        pool = list(buckets.get((cv, want_prop), []))
        # For vite_rollup_native, also include any prop-bearing vite_rollup_native rows first!
        if cv == "vite_rollup_native":
            pool = list(buckets.get((cv, True), [])) + pool
        picked = _pick_repo_diverse(pool, quota, rng)
        selected_clusters.extend(picked)
        if len(picked) < quota:
            print(f"  WARN: {cv} (prop={want_prop}) got {len(picked)}/{quota}")

    # Final strict dedup + verification pass
    selected_clusters, clus_st = r64.filter_unseen(selected_clusters, ledger, eval_forbidden, return_stats=True)
    rng.shuffle(selected_clusters)

    clus_out = v32b_dir / "cluster_rl.jsonl"
    with clus_out.open("w", encoding="utf-8") as fh:
        for r in selected_clusters:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    c_var = Counter(str(r.get("compiler_variant") or "unknown") for r in selected_clusters)
    c_prop = sum(1 for r in selected_clusters if _has_props(r))
    c_repos = len({r.get("repo") for r in selected_clusters if r.get("repo")})
    print(f"\n[v32b-cluster] Wrote {len(selected_clusters)} strictly unseen real-OSS clusters -> {clus_out}")
    print(f"  repos={c_repos} | prop={c_prop}/{len(selected_clusters)} ({100.0*c_prop/max(1,len(selected_clusters)):.1f}%)")
    print(f"  by_variant={dict(c_var.most_common())}")
    print(f"  filter_stats={clus_st}")

    assert len(w33_combined) >= 100, f"Expected >=100 Wave-33 fresh SPA clusters, got {len(w33_combined)}"
    assert len(arch_clean) >= 48, f"Expected >=48 v32b arch_rl rows, got {len(arch_clean)}"
    assert len(selected_clusters) >= 240, f"Expected >=240 v32b cluster_rl rows, got {len(selected_clusters)}"
    assert c_prop / max(1, len(selected_clusters)) >= 0.60, f"Expected >=60% prop-bearing, got {c_prop}/{len(selected_clusters)}"
    print("\nALL ASSERTIONS PASSED!")


if __name__ == "__main__":
    main()
