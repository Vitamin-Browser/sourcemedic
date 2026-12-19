#!/usr/bin/env python3
"""Build Pool A for Wave-35 Stretch (`.local/sourcemedic-wave35-stretch/hard_obf_prop_clusters.jsonl`):
  300-500 strictly unseen high-density (`0% empty_ren`, `avg_ren >= 4.0`, `>= 30%` prop-bearing)
  clusters across the 7 headroom profiles:
    - `obf_cff_deadcode`
    - `obf_self_defend`
    - `swc_es5`
    - `esbuild_es2015`
    - `closure_advanced`
    - `terser_mangle_props`
    - `js_confuser`

Uses the exact production `build_oss_v5_clusters.build_asset_dual_rows` pipeline and filters
strictly against `.local/seen_r64_ledger.json` and all 4 held-out eval corpora.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import random
import shutil
import sys
import time
from typing import Any

os.environ.setdefault("NODE_BIN", shutil.which("node") or "node")

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_athelas_v2_3_dataset import ManifestHelperWorker  # noqa: E402
from build_oss_v5_clusters import build_asset_dual_rows  # noqa: E402
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
import r64_seen_ledger as r64  # noqa: E402

TARGET_PROFILES: tuple[str, ...] = (
    "terser_mangle_props",
    "closure_advanced",
    "obf_cff_deadcode",
    "obf_self_defend",
    "swc_es5",
    "esbuild_es2015",
    "js_confuser",
)


def _row_density_metrics(row: dict[str, Any]) -> tuple[int, int, int, int]:
    """Return `(unit_count, empty_ren_units, total_renames, prop_count)`."""
    try:
        tgt = json.loads(str(row.get("assistant_target") or "{}"))
    except Exception:
        return 0, 1, 0, 0
    if not isinstance(tgt, dict) or not tgt.get("module_path"):
        return 0, 1, 0, 0
    units = tgt.get("units") or {}
    if not isinstance(units, dict) or not units:
        return 0, 1, 0, 0
    empty_units = 0
    total_ren = 0
    for u in units.values():
        if not isinstance(u, dict):
            empty_units += 1
            continue
        rc = len(u.get("renames") or {})
        if rc == 0:
            empty_units += 1
        total_ren += rc
    props = len(tgt.get("property_names") or {}) if isinstance(tgt.get("property_names"), dict) else 0
    return len(units), empty_units, total_ren, props


def _is_clean_high_density(row: dict[str, Any], *, min_cluster_ren: int = 3) -> tuple[bool, int, int, int]:
    """Validate modern `## Module` schema, `0% empty_ren` (every unit has >= 1 rename), and non-trivial density."""
    msgs = row.get("messages") or []
    tgt_str = str(row.get("assistant_target") or "")
    if msgs and msgs[-1].get("role") == "assistant":
        if not tgt_str:
            tgt_str = str(msgs[-1].get("content") or "")
        msgs = msgs[:-1]
    if not msgs or not tgt_str or len(tgt_str) < 20 or len(tgt_str) > 15000:
        return False, 0, 0, 0
    u_prompt = r64.extract_user_prompt({"messages": msgs})
    if "## Module" not in u_prompt or len(u_prompt) < 350 or len(u_prompt) > 28000:
        return False, 0, 0, 0
    if not row.get("original_units"):
        return False, 0, 0, 0
    u_cnt, empty_u, tot_ren, prop_cnt = _row_density_metrics(row)
    if u_cnt == 0 or empty_u > 0 or tot_ren < min_cluster_ren:
        return False, 0, 0, 0
    row["messages"] = msgs
    row["assistant_target"] = tgt_str
    row["prop_family_count"] = prop_cnt
    row["total_renames"] = tot_ren
    return True, u_cnt, tot_ren, prop_cnt


def _pick_repo_diverse_high_density(rows: list[dict[str, Any]], quota: int, rng: random.Random) -> list[dict[str, Any]]:
    """Round-robin across distinct repos, preferring prop-bearing and highest rename density first."""
    by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_repo[str(r.get("repo") or "unknown")].append(r)
    repos = list(by_repo.keys())
    rng.shuffle(repos)
    for k in repos:
        # Sort each repo's candidates by (has_props, total_renames / unit_count, total_renames) descending
        by_repo[k].sort(
            key=lambda x: (
                1 if int(x.get("prop_family_count") or 0) > 0 else 0,
                int(x.get("total_renames") or 0) / max(1, int(x.get("unit_count") or 1)),
                int(x.get("total_renames") or 0),
            ),
            reverse=True,
        )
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
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hard-root", type=Path, default=REPO_ROOT / ".local/sourcemedic-wave35-stretch/hard_bundles")
    ap.add_argument("--out-file", type=Path, default=REPO_ROOT / ".local/sourcemedic-wave35-stretch/hard_obf_prop_clusters.jsonl")
    ap.add_argument("--raw-cache", type=Path, default=REPO_ROOT / ".local/sourcemedic-wave35-stretch/raw_hard_manifest_clusters.jsonl")
    ap.add_argument(
        "--extra-prop-manifests",
        default=",".join([
            ".local/sourcemedic-wave9-oss-clusters/oss_v5_manifest.jsonl",
            ".local/sourcemedic-oss-webapps-props-clusters-v6/oss_v5_manifest.jsonl",
            ".local/sourcemedic-oss-webapps-props-clusters/oss_v5_manifest.jsonl",
            ".local/sourcemedic-oss-v16-prop-clusters/oss_v5_manifest.jsonl",
        ]),
        help="Optional comma-separated on-disk manifest files to supplement strictly unseen prop-bearing terser_mangle_props / closure_advanced clusters.",
    )
    ap.add_argument("--max-clusters-per-variant", type=int, default=14)
    ap.add_argument("--target-rows", type=int, default=380)
    ap.add_argument("--skip-extract", action="store_true", help="Reuse --raw-cache without re-running RPC extraction")
    args = ap.parse_args()

    args.out_file.parent.mkdir(parents=True, exist_ok=True)
    raw_rows: list[dict[str, Any]] = []

    if args.skip_extract and args.raw_cache.exists():
        with args.raw_cache.open("r", encoding="utf-8") as fh:
            for line in fh:
                if line.strip():
                    raw_rows.append(json.loads(line))
        print(f"[w35-cluster] Loaded {len(raw_rows)} cached raw rows from {args.raw_cache}")
    else:
        if not args.hard_root.is_dir():
            raise FileNotFoundError(f"Missing {args.hard_root}")
        rpc = get_rpc_pool(size=1)
        merger = SelectiveMergeWorker()
        helper = ManifestHelperWorker()
        stats = Counter()
        t0 = time.time()

        tasks: list[tuple[str, str, Path, Path, Path | None]] = []
        for pkg_dir in sorted(args.hard_root.iterdir()):
            if not pkg_dir.is_dir():
                continue
            repo = pkg_dir.name
            v_root = pkg_dir / "variants"
            if not v_root.is_dir():
                continue
            for prof in TARGET_PROFILES:
                p_dir = v_root / prof
                if not p_dir.is_dir():
                    continue
                pairs_p = p_dir / "pairs.jsonl"
                if not pairs_p.is_file():
                    continue
                js_files = [f for f in sorted(p_dir.iterdir()) if f.name.endswith(".js") and not f.name.endswith(".map")]
                if not js_files:
                    continue
                prop_map_p = p_dir / "prop_map.json"
                tasks.append((repo, prof, js_files[0], pairs_p, prop_map_p if prop_map_p.is_file() else None))

        print(f"[w35-cluster] Extracting clusters from {len(tasks)} fresh repo x profile variants...")
        with args.raw_cache.open("w", encoding="utf-8") as cache_fh:
            for idx, (repo, prof, js_path, pairs_p, prop_map_p) in enumerate(tasks, 1):
                try:
                    code = js_path.read_text(encoding="utf-8")
                    if len(code) > 320_000:
                        continue
                    prop_map = json.loads(prop_map_p.read_text(encoding="utf-8")) if prop_map_p else None
                    _rw, mn = build_asset_dual_rows(
                        code=code,
                        asset_name=js_path.name,
                        pairs_path=pairs_p,
                        profile=prof,
                        repo=repo,
                        authored_types=[],
                        prop_map=prop_map,
                        rpc=rpc,
                        merger=merger,
                        helper=helper,
                        max_clusters=args.max_clusters_per_variant,
                        stats=stats,
                    )
                    for r in mn:
                        r["source_track"] = f"w35_stretch_{prof}"
                        r["source_bucket"] = f"w35_stretch_{prof}_manifest"
                        raw_rows.append(r)
                        cache_fh.write(json.dumps(r, ensure_ascii=False) + "\n")
                except Exception as exc:
                    stats["errors"] += 1
                    print(f"  [warn] {repo}/{prof}: {exc}")
                if idx % 20 == 0 or idx == len(tasks):
                    print(f"  [{idx}/{len(tasks)}] raw_manifest_rows={len(raw_rows)} elapsed={time.time()-t0:.1f}s")
        try:
            merger.close()
        except Exception:
            pass
        try:
            helper.close()
        except Exception:
            pass

    # Filter strictly for high density + zero repeat + eval clean
    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()

    high_density: list[dict[str, Any]] = []
    for r in raw_rows:
        ok, _uc, _tr, _pc = _is_clean_high_density(r, min_cluster_ren=3)
        if ok:
            high_density.append(r)

    # Supplement with strictly unseen high-density prop-bearing terser_mangle_props / closure_advanced rows on disk
    extra_prop_rows: list[dict[str, Any]] = []
    for rel in [s.strip() for s in str(args.extra_prop_manifests or "").split(",") if s.strip()]:
        ep = REPO_ROOT / rel
        if not ep.is_file():
            continue
        with ep.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                if r.get("cluster_mode") == "rewrite":
                    continue
                if str(r.get("compiler_variant") or "") not in ("terser_mangle_props", "closure_advanced"):
                    continue
                ok, _uc, _tr, pc = _is_clean_high_density(r, min_cluster_ren=3)
                if ok and pc > 0:
                    extra_prop_rows.append(r)

    unseen, unseen_st = r64.filter_unseen(high_density + extra_prop_rows, ledger, eval_forbidden, return_stats=True)
    print(f"[w35-cluster] High-density unseen candidates: {len(unseen)} (from {len(raw_rows)} fresh raw + {len(extra_prop_rows)} extra prop; filter={unseen_st})")

    by_prof: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in unseen:
        by_prof[str(r.get("compiler_variant") or "other")].append(r)
    for prof in TARGET_PROFILES:
        lst = by_prof.get(prof, [])
        n_prop = sum(1 for x in lst if int(x.get("prop_family_count") or 0) > 0)
        print(f"  avail {prof:22s}: total={len(lst):4d}  prop_bearing={n_prop:4d}")

    rng = random.Random(3501)
    # Balanced target quotas across all 7 profiles, prioritizing prop-bearing rows on terser_mangle_props & closure_advanced
    target = max(300, min(500, args.target_rows))
    # First pick prop-bearing rows across terser_mangle_props + closure_advanced to guarantee >= 35% prop-bearing!
    prop_target = int(target * 0.40)
    quotas: dict[str, int] = {
        "terser_mangle_props": int(target * 0.24),
        "closure_advanced": int(target * 0.21),
        "obf_cff_deadcode": int(target * 0.14),
        "obf_self_defend": int(target * 0.13),
        "swc_es5": int(target * 0.11),
        "esbuild_es2015": int(target * 0.11),
        "js_confuser": int(target * 0.06),
    }

    selected: list[dict[str, Any]] = []
    used_hashes: set[str] = set()

    def _add_rows(items: list[dict[str, Any]]) -> int:
        added = 0
        for item in items:
            ph = r64.compute_prompt_hash(item)
            if ph in used_hashes:
                continue
            used_hashes.add(ph)
            selected.append(item)
            added += 1
        return added

    for prof in TARGET_PROFILES:
        pool = list(by_prof.get(prof, []))
        if prof in ("terser_mangle_props", "closure_advanced"):
            prop_pool = [x for x in pool if int(x.get("prop_family_count") or 0) > 0]
            non_prop = [x for x in pool if int(x.get("prop_family_count") or 0) == 0]
            picked = _pick_repo_diverse_high_density(prop_pool, quotas[prof], rng)
            if len(picked) < quotas[prof]:
                picked += _pick_repo_diverse_high_density(non_prop, quotas[prof] - len(picked), rng)
        else:
            picked = _pick_repo_diverse_high_density(pool, quotas[prof], rng)
        _add_rows(picked)

    # Top up to target from remaining highest-density unseen rows if any profile under-filled
    if len(selected) < target:
        cur_props = sum(1 for x in selected if int(x.get("prop_family_count") or 0) > 0)
        rem_prop = [r for r in unseen if r64.compute_prompt_hash(r) not in used_hashes and int(r.get("prop_family_count") or 0) > 0]
        rem_other = [r for r in unseen if r64.compute_prompt_hash(r) not in used_hashes and int(r.get("prop_family_count") or 0) == 0]
        if cur_props < prop_target:
            _add_rows(_pick_repo_diverse_high_density(rem_prop, min(target - len(selected), prop_target - cur_props), rng))
        if len(selected) < target:
            _add_rows(_pick_repo_diverse_high_density(rem_prop + rem_other, target - len(selected), rng))

    # Trim if above 500
    selected = selected[:500]
    selected, final_st = r64.filter_unseen(selected, ledger, eval_forbidden, return_stats=True)
    rng.shuffle(selected)

    # Remove temporary helper field before writing
    for r in selected:
        r.pop("total_renames", None)

    with args.out_file.open("w", encoding="utf-8") as fh:
        for r in selected:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    # Compute exact verification metrics
    n = len(selected)
    tot_units = 0
    empty_units = 0
    empty_clusters = 0
    tot_ren = 0
    prop_rows = 0
    by_var = Counter()
    repos = set()
    for r in selected:
        uc, eu, tr, pc = _row_density_metrics(r)
        tot_units += uc
        empty_units += eu
        if tr == 0:
            empty_clusters += 1
        tot_ren += tr
        if pc > 0:
            prop_rows += 1
        by_var[str(r.get("compiler_variant") or "unknown")] += 1
        if r.get("repo"):
            repos.add(r["repo"])

    summary = {
        "out_file": str(args.out_file),
        "rows": n,
        "distinct_repos": len(repos),
        "empty_cluster_ren": empty_clusters,
        "empty_unit_ren": empty_units,
        "total_units": tot_units,
        "avg_ren_per_cluster": round(tot_ren / max(1, n), 3),
        "avg_ren_per_unit": round(tot_ren / max(1, tot_units), 3),
        "prop_bearing_rows": prop_rows,
        "prop_bearing_pct": round(100.0 * prop_rows / max(1, n), 2),
        "by_variant": dict(by_var.most_common()),
        "filter_stats": final_st,
    }
    print("\n[w35-cluster] SUMMARY:")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
