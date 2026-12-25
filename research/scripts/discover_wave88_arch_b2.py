#!/usr/bin/env python3
"""Fast parallel Batch-2 repo discovery for Wave-88 Arch (`discovered_repos_b2.json`).

Uses ThreadPoolExecutor(max_workers=6) for GitHub contents inspection (5x faster!), targets
compact real-entry multi-dir repos (`size:25..1800` KB so real entries bundle <= 62 KB without
barrels!), and strictly excludes:
  - All 4 held-out eval corpora (`eval_forbidden`)
  - `.local/seen_r64_ledger.json` and ALL prior wave directories
  - All repos already in `discovered_repos.json` (Batch 1)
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

# Stricter subdir filter for Batch 2 (especially js_lib: no "." root, no example/benchmark/bin!)
d88.SKIP_SUBDIRS |= {"example", "benchmark", "bin", "cli", "demo", "demos", "samples", "sample", "website", "site", "pages-gh"}


def inspect_b2(full_name: str, bucket: str) -> dict[str, Any] | None:
    if bucket == "js_lib":
        # Override to require src/ or lib/ (never ".")
        root_items = d88.gh_api(f"repos/{full_name}/contents")
        if not isinstance(root_items, list):
            return None
        names = {str(it.get("name")): it.get("type") for it in root_items if isinstance(it, dict)}
        if "package.json" not in names or "tsconfig.json" in names:
            return None
        if any(x in names for x in ("next.config.js", "next.config.mjs", "nuxt.config.js", "vite.config.js", "vite.config.mjs", "index.html")):
            return None
        for d in ("src", "lib"):
            if names.get(d) != "dir":
                continue
            sub_items = d88.gh_api(f"repos/{full_name}/contents/{d}")
            if not isinstance(sub_items, list):
                continue
            code_dirs = [
                str(it.get("name"))
                for it in sub_items
                if isinstance(it, dict)
                and it.get("type") == "dir"
                and str(it.get("name") or "").lower() not in d88.SKIP_SUBDIRS
                and not str(it.get("name") or "").startswith(".")
            ]
            if len(code_dirs) < 2:
                continue
            code_files = [
                str(it.get("name"))
                for it in sub_items
                if isinstance(it, dict)
                and it.get("type") == "file"
                and str(it.get("name") or "").endswith((".js", ".mjs", ".jsx"))
            ]
            if any(str(it.get("name") or "").endswith((".ts", ".tsx")) for it in sub_items if isinstance(it, dict)):
                continue
            lower_files = {f.lower(): f for f in code_files}
            real_entries = [lower_files[k] for k in d88.LIB_JS_ENTRY_FILES if k in lower_files]
            if not real_entries:
                continue
            return {
                "full_name": full_name,
                "bucket": "js_lib",
                "arch_kind": "plain_js_oss",
                "framework": "oss",
                "src_dir": d,
                "subdirs": code_dirs[:12],
                "subdir_count": len(code_dirs),
                "entry_files": real_entries[:6],
                "has_vite_config": False,
                "has_index_html": False,
                "has_tsconfig": False,
                "ts_authored": False,
            }
        return None
    return d88.inspect_repo_real_entry(full_name, bucket)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-spa", type=int, default=260)
    ap.add_argument("--target-ts", type=int, default=180)
    ap.add_argument("--target-js", type=int, default=150)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos_b2.json")
    args = ap.parse_args()

    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = d88.load_all_seen_tokens(ledger)

    all_picked_lower: set[str] = set()
    # Exclude Batch 1 repos
    b1_path = OUT_DIR / "discovered_repos.json"
    if b1_path.is_file():
        b1 = json.loads(b1_path.read_text(encoding="utf-8"))
        for r in b1.get("arch_repos") or []:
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

    print(f"[w88-b2] start: excluded_b1={len(all_picked_lower)} existing_b2={len(selected)} {dict(bucket_counts)}", flush=True)

    # Compact high-yield queries (size:25..1800 KB -> high probability of <= 62 KB real-entry bundle!)
    queries: list[tuple[str, str, str, str, int, int]] = [
        # --- SPAs (compact Vite React / Preact / Solid / Vanilla-TS / Vue / Svelte) ---
        ("b2_spa_react_1", "topic:vite topic:react language:TypeScript license:mit stars:1..4 archived:false fork:false size:35..1600", "spa", "stars", 1, 35),
        ("b2_spa_react_2", "topic:vite topic:react language:TypeScript license:mit stars:5..15 archived:false fork:false size:35..1600", "spa", "stars", 2, 35),
        ("b2_spa_react_3", "topic:vite topic:react language:TypeScript license:mit stars:16..80 archived:false fork:false size:35..1800", "spa", "stars", 2, 30),
        ("b2_spa_ts_app", "topic:vite topic:typescript license:mit stars:2..50 archived:false fork:false size:35..1600", "spa", "stars", 1, 35),
        ("b2_spa_ts_app2", "topic:vite topic:typescript license:mit stars:2..50 archived:false fork:false size:35..1600", "spa", "updated", 1, 35),
        ("b2_spa_tailw", "topic:vite topic:tailwindcss language:TypeScript license:mit stars:3..60 archived:false fork:false size:35..1600", "spa", "stars", 1, 35),
        ("b2_spa_game", "topic:vite language:TypeScript license:mit game stars:2..150 archived:false fork:false size:35..1800", "spa", "stars", 1, 25),
        ("b2_spa_calc", "topic:vite language:TypeScript license:mit calculator stars:1..150 archived:false fork:false size:30..1600", "spa", "stars", 1, 25),
        ("b2_spa_timer", "topic:vite language:TypeScript license:mit timer stars:1..150 archived:false fork:false size:30..1600", "spa", "stars", 1, 20),
        ("b2_spa_kanban", "topic:vite language:TypeScript license:mit kanban stars:1..150 archived:false fork:false size:35..1800", "spa", "stars", 1, 20),
        ("b2_spa_js_1", "topic:vite topic:react language:JavaScript license:mit stars:1..10 archived:false fork:false size:35..1600", "spa", "stars", 1, 25),
        ("b2_spa_preact", "topic:vite topic:preact language:TypeScript license:mit stars:1..200 archived:false fork:false size:25..1800", "spa", "stars", 1, 20),

        # --- TS-authored multi-dir OSS libraries (compiled cleanly to .js!) ---
        ("b2_ts_fsm", "language:TypeScript license:mit state-machine stars:2..300 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_query", "topic:query-builder language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_form", "topic:forms language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_http", "topic:http-client language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_graph", "topic:graph language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_date", "topic:date language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_math", "topic:math language:TypeScript license:mit stars:3..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_cache", "topic:cache language:TypeScript license:mit stars:3..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_event", "topic:event-emitter language:TypeScript license:mit stars:2..350 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 20),
        ("b2_ts_sdk", "topic:sdk language:TypeScript license:mit stars:3..200 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),
        ("b2_ts_ap2", "topic:library language:TypeScript license:apache-2.0 stars:2..300 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 24),

        # --- Plain-JS multi-dir OSS libraries (strictly src/ or lib/!) ---
        ("b2_js_dom", "topic:dom language:JavaScript license:mit stars:3..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_http", "topic:http language:JavaScript license:mit stars:4..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_math", "topic:math language:JavaScript license:mit stars:4..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_game", "topic:game-engine language:JavaScript license:mit stars:3..350 archived:false fork:false size:35..1800", "js_lib", "stars", 1, 24),
        ("b2_js_chart", "topic:chart language:JavaScript license:mit stars:3..350 archived:false fork:false size:35..1800", "js_lib", "stars", 1, 24),
        ("b2_js_editor", "topic:editor language:JavaScript license:mit stars:4..350 archived:false fork:false size:35..1800", "js_lib", "stars", 1, 24),
        ("b2_js_utils", "topic:utility-library language:JavaScript license:mit stars:3..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_ast", "topic:ast language:JavaScript license:mit stars:3..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_comp", "topic:compiler language:JavaScript license:mit stars:3..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 24),
        ("b2_js_ap2", "language:JavaScript license:apache-2.0 parser stars:2..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 20),
        ("b2_js_bsd", "language:JavaScript license:bsd-3-clause library stars:2..350 archived:false fork:false size:30..1600", "js_lib", "stars", 1, 20),
    ]

    targets = {"spa": args.target_spa, "ts_lib": args.target_ts, "js_lib": args.target_js}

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
        items = d88.search_repos(q, per_page=100, pages=1, sort=sort_by, start_page=spage)
        # Pre-filter synchronously (cheap)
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

        print(f"[w88-b2] {domain}/{bucket}: raw={len(items)} pre={len(cands)} (cur={bucket_counts[bucket]}/{targets[bucket]})", flush=True)

        # Inspect concurrently in small waves of 18
        for wstart in range(0, len(cands), 18):
            if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                break
            wave = cands[wstart : wstart + 18]
            with ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(inspect_b2, fn, bucket): (fn, it, lic) for fn, it, lic in wave}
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
                    print(f"  + [{len(selected):3d}] {bucket:6s} {domain:16s} {fn} (fw={info['framework']}, dir={info['src_dir']}, sub={info['subdirs'][:3]}, lic={lic})", flush=True)
        _save()
        time.sleep(2.1)

    _save()
    print(f"\n[w88-b2] DONE! Saved {len(selected)} repos -> {args.out} | by_bucket={dict(bucket_counts)}", flush=True)


if __name__ == "__main__":
    main()
