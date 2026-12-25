#!/usr/bin/env python3
"""Batch-4 high-signal concurrent repo discovery for Wave-88 Arch (`discovered_repos_b4.json`).

Specifically targets compact (`size:30..1500` KB), domain-rich multi-dir repos (SPAs with real
domain subdirs beyond just components/utils, plus compact plain-JS & TS OSS libraries) so real
entries bundle cleanly <= 62 KB with high `path_f1` and ZERO `__sm_all` barrels.

Strictly excludes all eval corpora, seen_r64_ledger, all prior waves, and Batches 1..3.
"""
from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path
import sys
import time
from typing import Any

REPO_ROOT = Path("/home/werg/sourcemedic")
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave88-arch"
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

import r64_seen_ledger as r64  # noqa: E402
import discover_wave88_arch as d88  # noqa: E402
import discover_wave88_arch_b2 as d88b2  # noqa: E402

GENERIC_ONLY_DIRS = {
    "components", "utils", "helpers", "hooks", "lib", "types", "constants",
    "styles", "assets", "context", "config", "shared", "common", "misc", "ui",
}


def inspect_b4(full_name: str, bucket: str) -> dict[str, Any] | None:
    info = d88b2.inspect_b2(full_name, bucket)
    if info is None:
        return None
    # Prefer repos with >= 1 domain-meaningful subdir (higher path_f1 than generic-only dirs!)
    if bucket == "spa":
        non_generic = [d for d in (info.get("subdirs") or []) if d.lower() not in GENERIC_ONLY_DIRS]
        if len(non_generic) < 1:
            return None
    return info


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-spa", type=int, default=200)
    ap.add_argument("--target-js", type=int, default=120)
    ap.add_argument("--target-ts", type=int, default=90)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos_b4.json")
    args = ap.parse_args()

    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = d88.load_all_seen_tokens(ledger)

    all_picked_lower: set[str] = set()
    for prev_name in ("discovered_repos.json", "discovered_repos_b2.json", "discovered_repos_b3.json"):
        pp = OUT_DIR / prev_name
        if pp.is_file():
            pd = json.loads(pp.read_text(encoding="utf-8"))
            for r in pd.get("arch_repos") or []:
                fn = str(r.get("full_name") or "")
                if fn:
                    all_picked_lower.add(fn.lower())
                    d88._add_repo_variants(seen_tokens, fn)

    selected: list[dict[str, Any]] = []
    bucket_counts: Counter[str] = Counter()
    domain_counts: Counter[str] = Counter()
    owner_counts: Counter[str] = Counter()

    if args.out.is_file():
        prev = json.loads(args.out.read_text(encoding="utf-8"))
        for r in prev.get("arch_repos") or []:
            fn = str(r.get("full_name") or "")
            if fn and fn.lower() not in all_picked_lower:
                selected.append(r)
                all_picked_lower.add(fn.lower())
                d88._add_repo_variants(seen_tokens, fn)
                bucket_counts[str(r.get("bucket"))] += 1
                domain_counts[str(r.get("domain"))] += 1
                owner_counts[fn.split("/", 1)[0].lower()] += 1

    print(f"[w88-b4] start: excluded_b1_b3={len(all_picked_lower)} existing_b4={len(selected)}", flush=True)

    queries: list[tuple[str, str, str, str, int, int]] = [
        # --- Domain-rich compact SPAs (size:30..1500 KB, >=1 non-generic subdir) ---
        ("b4_spa_sim", "topic:vite language:TypeScript license:mit simulator stars:1..200 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_viz", "topic:vite language:TypeScript license:mit visualizer stars:1..200 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_player", "topic:vite language:TypeScript license:mit player stars:1..200 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_draw", "topic:vite language:TypeScript license:mit drawing stars:1..200 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_quiz", "topic:vite language:TypeScript license:mit quiz stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_weather", "topic:vite language:TypeScript license:mit weather stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_finance", "topic:vite language:TypeScript license:mit finance stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_track", "topic:vite language:TypeScript license:mit tracker stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_planner", "topic:vite language:TypeScript license:mit planner stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_studio", "topic:vite language:TypeScript license:mit studio stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_webgl", "topic:vite language:TypeScript license:mit webgl stars:1..200 archived:false fork:false size:30..1500", "spa", "stars", 1, 20),
        ("b4_spa_react_p3", "topic:vite topic:react language:TypeScript license:mit stars:2..30 archived:false fork:false size:35..1200", "spa", "updated", 2, 30),
        ("b4_spa_js_2", "topic:vite language:JavaScript license:mit game stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),
        ("b4_spa_js_3", "topic:vite language:JavaScript license:mit editor stars:1..150 archived:false fork:false size:30..1500", "spa", "stars", 1, 25),

        # --- Plain-JS multi-dir OSS libraries (size:25..1500 KB, src/ or lib/) ---
        ("b4_js_math2", "language:JavaScript license:mit matrix stars:3..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_graph", "language:JavaScript license:mit graph stars:4..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_color", "language:JavaScript license:mit color stars:4..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_lexer", "language:JavaScript license:mit lexer stars:2..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_fsm", "language:JavaScript license:mit state-machine stars:2..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_store", "language:JavaScript license:mit store stars:5..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_form", "language:JavaScript license:mit form-validation stars:2..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_geo", "language:JavaScript license:mit geojson stars:3..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_physics", "language:JavaScript license:mit physics stars:3..300 archived:false fork:false size:30..1500", "js_lib", "stars", 1, 20),
        ("b4_js_queue", "language:JavaScript license:mit queue stars:4..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),
        ("b4_js_sched", "language:JavaScript license:mit scheduler stars:3..300 archived:false fork:false size:25..1500", "js_lib", "stars", 1, 20),

        # --- Compact TS-authored multi-dir OSS libraries (size:25..1400 KB) ---
        ("b4_ts_color", "language:TypeScript license:mit color stars:3..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
        ("b4_ts_geo", "language:TypeScript license:mit geojson stars:2..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
        ("b4_ts_codec", "language:TypeScript license:mit serializer stars:2..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
        ("b4_ts_audio", "language:TypeScript license:mit web-audio stars:2..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
        ("b4_ts_physics", "language:TypeScript license:mit physics stars:2..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
        ("b4_ts_lexer", "language:TypeScript license:mit lexer stars:2..300 archived:false fork:false size:25..1400", "ts_lib", "stars", 1, 20),
    ]

    targets = {"spa": args.target_spa, "js_lib": args.target_js, "ts_lib": args.target_ts}

    def _save() -> None:
        args.out.write_text(
            json.dumps(
                {
                    "arch_count": len(selected),
                    "by_bucket": dict(bucket_counts),
                    "by_domain": dict(domain_counts.most_common()),
                    "arch_repos": selected,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    for domain, q, bucket, sort_by, spage, dom_cap in queries:
        if bucket_counts[bucket] >= targets[bucket]:
            continue
        if domain_counts[domain] >= dom_cap:
            continue
        items = d88.search_repos(q, per_page=80, pages=1, sort=sort_by, start_page=spage)
        cands = []
        for it in items:
            if not d88._passes_lineage(it):
                continue
            fn = str(it.get("full_name") or "")
            if not fn or fn.lower() in all_picked_lower:
                continue
            owner, name_only = fn.split("/", 1)
            if owner_counts[owner.lower()] >= 2:
                continue
            lic = ((it.get("license") or {}).get("spdx_id") or "").lower()
            if lic not in d88.ALLOWED_LICENSES:
                continue
            if d88.BAD_NAME_RE.search(name_only) or d88.BAD_DESC_RE.search(str(it.get("description") or "")):
                continue
            fresh, _ = d88.is_repo_strictly_fresh(fn, eval_forbidden, seen_tokens)
            if not fresh:
                continue
            cands.append((fn, it, lic))

        print(f"[w88-b4] {domain}/{bucket}: raw={len(items)} pre={len(cands)} (cur={bucket_counts[bucket]}/{targets[bucket]})", flush=True)
        for wstart in range(0, len(cands), 18):
            if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                break
            wave = cands[wstart : wstart + 18]
            with ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(inspect_b4, fn, bucket): (fn, it, lic) for fn, it, lic in wave}
                for fut in as_completed(fut_map):
                    fn, it, lic = fut_map[fut]
                    try:
                        info = fut.result()
                    except Exception:
                        info = None
                    if info is None:
                        continue
                    if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                        continue
                    if fn.lower() in all_picked_lower:
                        continue
                    owner = fn.split("/", 1)[0].lower()
                    if owner_counts[owner] >= 2:
                        continue
                    info["domain"] = domain
                    info["stars"] = int(it.get("stargazers_count") or 0)
                    info["license"] = lic
                    info["language"] = str(it.get("language") or "")
                    info["size_kb"] = int(it.get("size") or 0)
                    selected.append(info)
                    all_picked_lower.add(fn.lower())
                    bucket_counts[bucket] += 1
                    domain_counts[domain] += 1
                    owner_counts[owner] += 1
                    d88._add_repo_variants(seen_tokens, fn)
                    print(f"  + [{len(selected):3d}] {bucket:6s} {domain:14s} {fn} (fw={info['framework']}, dir={info['src_dir']}, sub={info['subdirs'][:4]}, lic={lic})", flush=True)
        _save()
        time.sleep(2.1)

    _save()
    print(f"\n[w88-b4] DONE! Saved {len(selected)} repos -> {args.out} | by_bucket={dict(bucket_counts)}", flush=True)


if __name__ == "__main__":
    main()
