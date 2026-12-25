#!/usr/bin/env python3
"""Batch-6 targeted discovery (`discovered_repos_b6.json`): EXCLUSIVELY domain-rich compact SPAs
and Plain-JS multi-dir OSS libraries so Wave-88 hits its exact SPA (~40-50%) and Plain-JS (~20-30%) mix!

Strictly excludes all 4 held-out eval corpora, seen_r64_ledger, all prior waves, and Batches 1..5!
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
    ap.add_argument("--target-spa", type=int, default=160)
    ap.add_argument("--target-js", type=int, default=120)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos_b6.json")
    args = ap.parse_args()

    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = d88.load_all_seen_tokens(ledger)

    all_picked_lower: set[str] = set()
    for prev_name in (
        "discovered_repos.json",
        "discovered_repos_b2.json",
        "discovered_repos_b3.json",
        "discovered_repos_b4.json",
        "discovered_repos_b5.json",
    ):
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

    print(f"[w88-b6] start: excluded_b1_b5={len(all_picked_lower)}", flush=True)

    queries: list[tuple[str, str, str, str, int, int]] = [
        # --- Domain-rich compact SPAs (focus on vanilla-ts / react / preact / solid with semantic subdirs!) ---
        ("b6_spa_vanilla_ts", "topic:vite language:TypeScript license:mit -topic:react -topic:vue stars:2..200 archived:false fork:false size:25..1300", "spa", "stars", 1, 35),
        ("b6_spa_canvas_ts", "topic:vite topic:canvas language:TypeScript license:mit stars:1..200 archived:false fork:false size:25..1300", "spa", "stars", 1, 25),
        ("b6_spa_game_ts", "topic:vite topic:game language:TypeScript license:mit stars:1..200 archived:false fork:false size:25..1400", "spa", "stars", 1, 25),
        ("b6_spa_webaudio", "topic:vite topic:web-audio language:TypeScript license:mit stars:1..200 archived:false fork:false size:25..1400", "spa", "stars", 1, 20),
        ("b6_spa_solid", "topic:vite topic:solidjs language:TypeScript license:mit stars:1..200 archived:false fork:false size:25..1400", "spa", "stars", 1, 20),
        ("b6_spa_tool", "topic:vite language:TypeScript license:mit tool stars:2..150 archived:false fork:false size:30..1300", "spa", "stars", 1, 25),
        ("b6_spa_monitor", "topic:vite language:TypeScript license:mit monitor stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b6_spa_viewer", "topic:vite language:TypeScript license:mit viewer stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 25),
        ("b6_spa_analyzer", "topic:vite language:TypeScript license:mit analyzer stars:1..200 archived:false fork:false size:30..1300", "spa", "stars", 1, 20),
        ("b6_spa_ap2", "topic:vite language:TypeScript license:apache-2.0 stars:1..250 archived:false fork:false size:30..1400", "spa", "updated", 1, 25),

        # --- Plain-JS multi-dir OSS libraries (src/ or lib/, semantic domain subdirs!) ---
        ("b6_js_engine", "language:JavaScript license:mit engine stars:5..350 archived:false fork:false size:30..1400", "js_lib", "stars", 1, 22),
        ("b6_js_sdk", "language:JavaScript license:mit sdk stars:5..350 archived:false fork:false size:30..1400", "js_lib", "stars", 1, 22),
        ("b6_js_client", "language:JavaScript license:mit client stars:8..350 archived:false fork:false size:30..1400", "js_lib", "stars", 1, 22),
        ("b6_js_protocol", "language:JavaScript license:mit protocol stars:3..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_formatter", "language:JavaScript license:mit formatter stars:3..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_linter", "language:JavaScript license:mit linter stars:3..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_encoder", "language:JavaScript license:mit encoder stars:2..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_query", "language:JavaScript license:mit query-builder stars:2..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_audio2", "language:JavaScript license:mit synthesizer stars:2..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
        ("b6_js_geom", "language:JavaScript license:mit geometry stars:3..350 archived:false fork:false size:25..1400", "js_lib", "stars", 1, 20),
    ]

    targets = {"spa": args.target_spa, "js_lib": args.target_js}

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

        print(f"[w88-b6] {domain}/{bucket}: raw={len(items)} pre={len(cands)} (cur={bucket_counts[bucket]}/{targets[bucket]})", flush=True)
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
                    print(f"  + [{len(selected):3d}] {bucket:6s} {domain:16s} {fn} (fw={info['framework']}, dir={info['src_dir']}, sub={info['subdirs'][:4]}, lic={lic})", flush=True)
        _save()
        time.sleep(2.1)

    _save()
    print(f"\n[w88-b6] DONE! Saved {len(selected)} repos -> {args.out} | by_bucket={dict(bucket_counts)}", flush=True)


if __name__ == "__main__":
    main()
