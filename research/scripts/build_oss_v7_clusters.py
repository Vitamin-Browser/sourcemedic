#!/usr/bin/env python3
"""Build production-aligned dual-mode (`rewrite` + `rename_manifest`) training clusters from
`.local/sourcemedic-oss-hard-v7/` into `.local/sourcemedic-oss-v7-clusters/`.

Calls `build_oss_v5_clusters.build_asset_dual_rows` directly using the latest
`service/src/structural_rename.mjs` (`9927558`), sharded across parallel workers with
bounded RAM, and writes:
  - `.local/sourcemedic-oss-v7-clusters/clusters_dual.jsonl` (all dual-mode rows)
  - `.local/sourcemedic-oss-v7-clusters/oss_v5_rewrite.jsonl` (rewrite rows)
  - `.local/sourcemedic-oss-v7-clusters/oss_v5_manifest.jsonl` (rename_manifest rows)
  - `.local/sourcemedic-oss-v7-clusters/summary.json`

Strictly verifies ZERO overlap with `.local/v7_existing_repos.txt` and `FORBIDDEN_REPOS`.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from multiprocessing import Process, Queue
import os
from pathlib import Path
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
NODE_DIR = "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin"
if NODE_DIR not in os.environ.get("PATH", ""):
    os.environ["PATH"] = f"{NODE_DIR}:{os.environ.get('PATH', '')}"
os.environ.setdefault("NODE_BIN", f"{NODE_DIR}/node")
os.environ.setdefault("SOURCEMEDIC_NODE", f"{NODE_DIR}/node")

sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_athelas_v2_3_dataset import ManifestHelperWorker  # noqa: E402
from build_cluster_training_rows import extract_authored_types  # noqa: E402
from build_oss_v5_clusters import (  # noqa: E402
    FORBIDDEN_REPOS,
    _is_forbidden,
    build_asset_dual_rows,
)
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402

FORBIDDEN_PREFIXES = ("dev-", "v2-")
FORBIDDEN_SUBSTRINGS = (
    "oral-history", "pottery", "crossword", "knitting",
    "planning", "timing", "history-map", "volunteer",
)


def load_existing_set(existing_path: Path) -> set[str]:
    out: set[str] = {r.lower().strip() for r in FORBIDDEN_REPOS}
    if existing_path.is_file():
        for line in existing_path.read_text(encoding="utf-8").splitlines():
            s = line.strip().lower()
            if not s:
                continue
            out.add(s)
            if s.startswith("npm__"):
                out.add(s[5:])
    return out


def is_strictly_excluded(repo: str, slug: str, existing_set: set[str]) -> bool:
    if _is_forbidden(repo, slug):
        return True
    for raw in (repo.lower().strip(), slug.lower().strip()):
        unpref = raw.replace("npm__", "")
        for cand in (raw, unpref, f"npm__{unpref}"):
            if cand in existing_set:
                return True
            if any(cand.startswith(p) for p in FORBIDDEN_PREFIXES):
                return True
            if any(sub in cand for sub in FORBIDDEN_SUBSTRINGS):
                return True
    return False


def worker_loop(
    worker_id: int,
    shard_tasks: list[dict[str, Any]],
    shard_dir: Path,
    max_bundle_bytes: int,
    result_q: Queue,
    track_prefix: str = "oss_v7",
) -> None:
    # Ensure PATH points to supported Node v24.15.0
    if NODE_DIR not in os.environ.get("PATH", ""):
        os.environ["PATH"] = f"{NODE_DIR}:{os.environ.get('PATH', '')}"

    rw_path = shard_dir / f"shard_{worker_id}_rw.jsonl"
    mn_path = shard_dir / f"shard_{worker_id}_mn.jsonl"
    done_path = shard_dir / f"shard_{worker_id}_done.txt"

    completed: set[str] = set()
    if done_path.is_file():
        completed = {l.strip() for l in done_path.read_text(encoding="utf-8").splitlines() if l.strip()}

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    helper = ManifestHelperWorker()
    stats: Counter = Counter()
    authored_cache: dict[str, list[dict[str, Any]]] = {}
    t0 = time.time()

    try:
        with rw_path.open("a", encoding="utf-8") as frw, mn_path.open("a", encoding="utf-8") as fmn, done_path.open("a", encoding="utf-8") as fdone:
            for idx, task in enumerate(shard_tasks, 1):
                tkey = task["tkey"]
                if tkey in completed:
                    continue
                asset_file = Path(task["asset_file"])
                pairs_path = Path(task["pairs_path"])
                prop_map_path = Path(task["prop_map_path"]) if task["prop_map_path"] else None
                src_dir = Path(task["src_dir"]) if task["src_dir"] else None
                repo = task["repo"]
                slug = task["slug"]
                prof = task["profile"]
                cap = task["cap"]

                sz = asset_file.stat().st_size if asset_file.is_file() else 0
                if sz > max_bundle_bytes or sz < 120:
                    fdone.write(tkey + "\n")
                    fdone.flush()
                    continue

                if slug not in authored_cache:
                    authored_cache[slug] = extract_authored_types(src_dir) if src_dir and src_dir.is_dir() else []

                prop_map = None
                if prop_map_path and prop_map_path.is_file():
                    try:
                        prop_map = json.loads(prop_map_path.read_text(encoding="utf-8"))
                    except Exception:
                        prop_map = None

                try:
                    code = asset_file.read_text(encoding="utf-8", errors="ignore")
                    rw_rows, mn_rows = build_asset_dual_rows(
                        code=code,
                        asset_name=asset_file.name,
                        pairs_path=pairs_path,
                        profile=prof,
                        repo=repo,
                        authored_types=authored_cache[slug],
                        prop_map=prop_map,
                        rpc=rpc,
                        merger=merger,
                        helper=helper,
                        max_clusters=cap,
                        stats=stats,
                    )
                    for r in rw_rows:
                        r["source_track"] = f"{track_prefix}_{prof}"
                        r["source_bucket"] = f"{track_prefix}_{prof}"
                        frw.write(json.dumps(r, ensure_ascii=False) + "\n")
                    for r in mn_rows:
                        r["source_track"] = f"{track_prefix}_{prof}"
                        r["source_bucket"] = f"{track_prefix}_{prof}_manifest"
                        fmn.write(json.dumps(r, ensure_ascii=False) + "\n")
                    frw.flush()
                    fmn.flush()
                except Exception as exc:
                    stats["errors"] += 1
                    if stats["errors"] <= 10:
                        print(f"  [w{worker_id}] WARN {tkey}: {str(exc)[:120]}", flush=True)

                fdone.write(tkey + "\n")
                fdone.flush()
                if idx % 30 == 0 or idx == len(shard_tasks):
                    rw_tot = sum(v for k, v in stats.items() if k.startswith("rw_") and not k.startswith("rw_with_props_"))
                    mn_tot = sum(v for k, v in stats.items() if k.startswith("mn_") and not k.startswith("mn_with_props_"))
                    prop_tot = sum(v for k, v in stats.items() if k.startswith("rw_with_props_"))
                    print(f"[w{worker_id} {idx}/{len(shard_tasks)} {time.time()-t0:.0f}s] rw={rw_tot} mn={mn_tot} with_props={prop_tot} err={stats['errors']}", flush=True)
    finally:
        merger.close()
        helper.close()

    result_q.put({"worker_id": worker_id, "stats": dict(stats)})


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hard-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-oss-hard-v7")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-oss-v7-clusters")
    ap.add_argument("--existing-repos-file", type=Path, default=REPO_ROOT / ".local/v7_existing_repos.txt")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--track-prefix", type=str, default="oss_v7")
    ap.add_argument("--max-clusters-per-variant", type=int, default=10)
    ap.add_argument("--max-bundle-bytes", type=int, default=320_000)
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    shard_dir = args.out_dir / "_shards"
    shard_dir.mkdir(parents=True, exist_ok=True)

    existing_set = load_existing_set(args.existing_repos_file)
    hard_manifest = args.hard_dir / "hard_v8_manifest.json"
    if not hard_manifest.is_file():
        hard_manifest = args.hard_dir / "hard_v7_manifest.json"
    if not hard_manifest.is_file():
        hard_manifest = args.hard_dir / "hard_v5_manifest.json"
    if not hard_manifest.is_file():
        raise FileNotFoundError(f"Missing manifest in {args.hard_dir}")

    hm = json.loads(hard_manifest.read_text(encoding="utf-8"))
    tasks: list[dict[str, Any]] = []
    skipped_excluded = 0
    for item in hm.get("items") or []:
        slug = str(item["slug"])
        repo = str(item["repo"])
        if is_strictly_excluded(repo, slug, existing_set):
            skipped_excluded += 1
            continue
        item_dir = args.hard_dir / slug
        src_dir = item_dir / "source" if (item_dir / "source").is_dir() else None
        for prof, vinfo in (item.get("variants") or {}).items():
            vdir = item_dir / "variants" / prof
            asset_file = vdir / vinfo["asset"]
            pairs_path = vdir / "pairs.jsonl"
            prop_map_path = vdir / "prop_map.json" if (vdir / "prop_map.json").is_file() else None
            if asset_file.is_file() and pairs_path.is_file():
                cap = 14 if prof in ("terser_mangle_props", "closure_advanced", "js_confuser", "webpack5_mangle_exports") else args.max_clusters_per_variant
                tasks.append({
                    "tkey": f"hard:{slug}:{prof}",
                    "repo": repo,
                    "slug": slug,
                    "profile": prof,
                    "asset_file": str(asset_file),
                    "pairs_path": str(pairs_path),
                    "prop_map_path": str(prop_map_path) if prop_map_path else None,
                    "src_dir": str(src_dir) if src_dir else None,
                    "cap": cap,
                })

    print(f"Wave7 cluster extraction: {len(tasks)} asset-profile tasks across {args.workers} workers (excluded={skipped_excluded})", flush=True)
    t0 = time.time()

    num_workers = max(1, min(args.workers, len(tasks)))
    shards: list[list[dict[str, Any]]] = [[] for _ in range(num_workers)]
    for i, t in enumerate(tasks):
        shards[i % num_workers].append(t)

    result_q: Queue = Queue()
    procs: list[Process] = []
    for wid in range(num_workers):
        p = Process(
            target=worker_loop,
            args=(wid, shards[wid], shard_dir, args.max_bundle_bytes, result_q, args.track_prefix),
        )
        p.start()
        procs.append(p)

    merged_stats: Counter = Counter()
    for _ in range(num_workers):
        res = result_q.get()
        for k, v in (res.get("stats") or {}).items():
            merged_stats[k] += v

    for p in procs:
        p.join()
        if p.exitcode != 0:
            raise RuntimeError(f"Worker process exited with code {p.exitcode}")

    # Merge shard outputs into final JSONLs:
    #   - oss_v5_rewrite.jsonl
    #   - oss_v5_manifest.jsonl
    #   - clusters_dual.jsonl (all dual-mode rows)
    rw_out = args.out_dir / "oss_v5_rewrite.jsonl"
    mn_out = args.out_dir / "oss_v5_manifest.jsonl"
    dual_out = args.out_dir / "clusters_dual.jsonl"

    rw_count = 0
    mn_count = 0
    prop_rw = 0
    prop_mn = 0
    repos_seen: set[str] = set()
    by_profile_rw: Counter = Counter()
    by_profile_mn: Counter = Counter()
    by_profile_prop_rw: Counter = Counter()
    by_profile_prop_mn: Counter = Counter()
    overlap_leaks: list[str] = []

    with rw_out.open("w", encoding="utf-8") as frw, mn_out.open("w", encoding="utf-8") as fmn, dual_out.open("w", encoding="utf-8") as fdual:
        for wid in range(num_workers):
            srw = shard_dir / f"shard_{wid}_rw.jsonl"
            smn = shard_dir / f"shard_{wid}_mn.jsonl"
            if srw.is_file():
                for line in srw.open("r", encoding="utf-8"):
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    r_repo = str(row.get("repo") or "")
                    if is_strictly_excluded(r_repo, r_repo.replace("npm__", ""), existing_set):
                        overlap_leaks.append(r_repo)
                        continue
                    repos_seen.add(r_repo)
                    prof = str(row.get("compiler_variant") or "")
                    by_profile_rw[prof] += 1
                    if int(row.get("prop_family_count") or 0) > 0:
                        prop_rw += 1
                        by_profile_prop_rw[prof] += 1
                    frw.write(line)
                    fdual.write(line)
                    rw_count += 1
            if smn.is_file():
                for line in smn.open("r", encoding="utf-8"):
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    r_repo = str(row.get("repo") or "")
                    if is_strictly_excluded(r_repo, r_repo.replace("npm__", ""), existing_set):
                        overlap_leaks.append(r_repo)
                        continue
                    repos_seen.add(r_repo)
                    prof = str(row.get("compiler_variant") or "")
                    by_profile_mn[prof] += 1
                    if int(row.get("prop_family_count") or 0) > 0:
                        prop_mn += 1
                        by_profile_prop_mn[prof] += 1
                    fmn.write(line)
                    fdual.write(line)
                    mn_count += 1

    assert not overlap_leaks, f"OVERLAP LEAK DETECTED: {overlap_leaks[:10]}"

    summary = {
        "elapsed_s": round(time.time() - t0, 1),
        "rewrite_rows": rw_count,
        "manifest_rows": mn_count,
        "total_dual_rows": rw_count + mn_count,
        "prop_bearing_rewrite_rows": prop_rw,
        "prop_bearing_manifest_rows": prop_mn,
        "prop_bearing_total_rows": prop_rw + prop_mn,
        "unique_repos": len(repos_seen),
        "overlap_with_existing_or_forbidden": len(overlap_leaks),
        "by_profile_rewrite": dict(by_profile_rw),
        "by_profile_manifest": dict(by_profile_mn),
        "by_profile_prop_rewrite": dict(by_profile_prop_rw),
        "by_profile_prop_manifest": dict(by_profile_prop_mn),
        "worker_stats": dict(merged_stats),
    }
    (args.out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print("COMPLETE:", json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
