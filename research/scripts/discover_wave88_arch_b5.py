#!/usr/bin/env python3
"""Batch-5 high-yield concurrent discovery (`discovered_repos_b5.json`) for Wave-88 Arch.

Targets compact (`size:25..1300` KB), domain-rich strictly unseen repos across:
  - 180 Real Vite/React/Vue/Svelte SPAs (with >= 1 domain-named subdir!)
  - 110 Plain-JS multi-dir OSS libraries (src/ or lib/, real entry)
  - 110 TS-authored multi-dir OSS libraries (compiled cleanly to .js)

Strictly excludes all 4 held-out eval corpora, seen_r64_ledger, all prior waves, and Batches 1..4!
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
import discover_wave88_arch_b4 as d88b4  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-spa", type=int, default=180)
    ap.add_argument("--target-js", type=int, default=110)
    ap.add_argument("--target-ts", type=int, default=110)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos_b5.json")
    args = ap.parse_args()

    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = d88.load_all_seen_tokens(ledger)

    all_picked_lower: set[str] = set()
    for prev_name in ("discovered_repos.json", "discovered_repos_b2.json", "discovered_repos_b3.json", "discovered_repos_b4.json"):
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

    print(f"[w88-b5] start: excluded_b1_b4={len(all_picked_lower)}", flush=True)

    queries: list[tuple[str, str, str, str, int, int]] = [
        # --- Domain-rich compact SPAs (high path_f1!) ---
        ("b5_spa_board", "topic:vite language:TypeScript license:mit board stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_chart", "topic:vite language:TypeScript license:mit chart stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_clock", "topic:vite language:TypeScript license:mit clock stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b5_spa_color", "topic:vite language:TypeScript license:mit color stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b5_spa_graph", "topic:vite language:TypeScript license:mit graph stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_table", "topic:vite language:TypeScript license:mit table stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_search", "topic:vite language:TypeScript license:mit search stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_video", "topic:vite language:TypeScript license:mit video stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b5_spa_image", "topic:vite language:TypeScript license:mit image stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_code", "topic:vite language:TypeScript license:mit code stars:2..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 22),
        ("b5_spa_pdf", "topic:vite language:TypeScript license:mit pdf stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b5_spa_sql", "topic:vite language:TypeScript license:mit sql stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),

        # --- Plain-JS multi-dir OSS libraries (src/ or lib/, size:25..1300 KB) ---
        ("b5_js_stream", "language:JavaScript license:mit stream stars:4..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_cache", "language:JavaScript license:mit cache stars:4..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_sql", "language:JavaScript license:mit sql stars:4..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_xml", "language:JavaScript license:mit xml stars:3..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_csv", "language:JavaScript license:mit csv stars:3..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_url", "language:JavaScript license:mit url stars:4..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_regex", "language:JavaScript license:mit regex stars:3..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_diff", "language:JavaScript license:mit diff stars:3..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_tree", "language:JavaScript license:mit tree stars:5..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),
        ("b5_js_search", "language:JavaScript license:mit search stars:5..300 archived:false fork:false size:25..1300", "js_lib", "stars", 1, 20),

        # --- TS-authored multi-dir OSS libraries (size:25..1300 KB) ---
        ("b5_ts_diff", "language:TypeScript license:mit diff stars:3..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_tree", "language:TypeScript license:mit tree stars:3..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_sql", "language:TypeScript license:mit sql-parser stars:1..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_xml", "language:TypeScript license:mit xml-parser stars:1..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_cron", "language:TypeScript license:mit cron stars:2..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_url", "language:TypeScript license:mit url-parser stars:1..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_queue", "language:TypeScript license:mit queue stars:3..250 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_stream", "language:TypeScript license:mit stream stars:3..250 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_di", "language:TypeScript license:mit dependency-injection stars:2..300 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
        ("b5_ts_rpc", "language:TypeScript license:mit rpc stars:2..250 archived:false fork:false size:25..1300", "ts_lib", "stars", 1, 20),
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

        print(f"[w88-b5] {domain}/{bucket}: raw={len(items)} pre={len(cands)} (cur={bucket_counts[bucket]}/{targets[bucket]})", flush=True)
        for wstart in range(0, len(cands), 18):
            if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                break
            wave = cands[wstart : wstart + 18]
            with ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(d88b4.inspect_b4, fn, bucket): (fn, it, lic) for fn, it, lic in wave}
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
    print(f"\n[w88-b5] DONE! Saved {len(selected)} repos -> {args.out} | by_bucket={dict(bucket_counts)}", flush=True)


if __name__ == "__main__":
    main()
