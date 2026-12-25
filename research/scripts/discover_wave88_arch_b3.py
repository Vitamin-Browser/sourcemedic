#!/usr/bin/env python3
"""Targeted Batch-3 concurrent repo discovery for Wave-88 Arch (`discovered_repos_b3.json`).

Focuses specifically on expanding:
  1. High-clue Real Vite/React/Vue/Svelte SPAs (180 targets, rich domain areas, size:35..2000 KB)
  2. Clean Plain-JS multi-dir OSS libraries/apps (120 targets, src/ or lib/ with real entry, size:35..2000 KB)
  3. Targeted TS-authored headless UI / state-machine / hook / router / parser libs (60 targets)

Strictly excludes all eval corpora, seen_r64_ledger, all prior waves, Batch 1, and Batch 2!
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


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-spa", type=int, default=180)
    ap.add_argument("--target-js", type=int, default=110)
    ap.add_argument("--target-ts", type=int, default=50)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos_b3.json")
    args = ap.parse_args()

    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = d88.load_all_seen_tokens(ledger)

    all_picked_lower: set[str] = set()
    for prev_name in ("discovered_repos.json", "discovered_repos_b2.json"):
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

    print(f"[w88-b3] start: excluded_b1_b2={len(all_picked_lower)} existing_b3={len(selected)}", flush=True)

    queries: list[tuple[str, str, str, str, int, int]] = [
        # --- Domain-rich compact SPAs (high path_f1!) ---
        ("b3_spa_music", "topic:vite language:TypeScript license:mit music stars:1..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 22),
        ("b3_spa_synth", "topic:vite language:TypeScript license:mit synth stars:1..200 archived:false fork:false size:30..2000", "spa", "stars", 1, 18),
        ("b3_spa_chess", "topic:vite language:TypeScript license:mit chess stars:1..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 18),
        ("b3_spa_md", "topic:vite language:TypeScript license:mit markdown stars:2..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 22),
        ("b3_spa_cal", "topic:vite language:TypeScript license:mit calendar stars:2..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_budget", "topic:vite language:TypeScript license:mit budget stars:1..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_chat", "topic:vite language:TypeScript license:mit chat stars:2..150 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_map", "topic:vite language:TypeScript license:mit map stars:2..150 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_notes", "topic:vite language:TypeScript license:mit notes stars:2..150 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_svg", "topic:vite language:TypeScript license:mit svg stars:2..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_json", "topic:vite language:TypeScript license:mit json stars:2..200 archived:false fork:false size:35..2000", "spa", "stars", 1, 20),
        ("b3_spa_js_app", "topic:vite language:JavaScript license:mit app stars:2..120 archived:false fork:false size:35..1800", "spa", "stars", 1, 22),

        # --- Plain-JS multi-dir OSS libraries (src/ or lib/) ---
        ("b3_js_esm", "topic:esm language:JavaScript license:mit stars:2..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 20),
        ("b3_js_browser", "topic:browser language:JavaScript license:mit stars:5..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 20),
        ("b3_js_webgl", "topic:webgl language:JavaScript license:mit stars:4..300 archived:false fork:false size:35..1800", "js_lib", "stars", 1, 20),
        ("b3_js_svg", "topic:svg language:JavaScript license:mit stars:4..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 20),
        ("b3_js_md", "topic:markdown language:JavaScript license:mit stars:4..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 20),
        ("b3_js_css", "topic:css-parser language:JavaScript license:mit stars:1..300 archived:false fork:false size:25..1800", "js_lib", "stars", 1, 18),
        ("b3_js_tmpl", "topic:template-engine language:JavaScript license:mit stars:2..300 archived:false fork:false size:25..1800", "js_lib", "stars", 1, 18),
        ("b3_js_events", "topic:events language:JavaScript license:mit stars:3..300 archived:false fork:false size:25..1800", "js_lib", "stars", 1, 18),
        ("b3_js_anim", "topic:animation language:JavaScript license:mit stars:4..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 20),
        ("b3_js_crypto", "topic:cryptography language:JavaScript license:mit stars:3..300 archived:false fork:false size:30..1800", "js_lib", "stars", 1, 18),
        ("b3_js_date", "topic:date language:JavaScript license:mit stars:3..300 archived:false fork:false size:25..1800", "js_lib", "stars", 1, 18),

        # --- Extra TS-authored UI/FSM/Hook/Parser libs ---
        ("b3_ts_ui", "topic:ui-components language:TypeScript license:mit stars:3..250 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 20),
        ("b3_ts_drag", "topic:drag-and-drop language:TypeScript license:mit stars:2..300 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 18),
        ("b3_ts_table", "topic:table language:TypeScript license:mit stars:2..300 archived:false fork:false size:25..1600", "ts_lib", "stars", 1, 18),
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

        print(f"[w88-b3] {domain}/{bucket}: raw={len(items)} pre={len(cands)} (cur={bucket_counts[bucket]}/{targets[bucket]})", flush=True)
        for wstart in range(0, len(cands), 18):
            if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                break
            wave = cands[wstart : wstart + 18]
            with ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(d88b2.inspect_b2, fn, bucket): (fn, it, lic) for fn, it, lic in wave}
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
                    print(f"  + [{len(selected):3d}] {bucket:6s} {domain:14s} {fn} (fw={info['framework']}, dir={info['src_dir']}, sub={info['subdirs'][:3]}, lic={lic})", flush=True)
        _save()
        time.sleep(2.1)

    _save()
    print(f"\n[w88-b3] DONE! Saved {len(selected)} repos -> {args.out} | by_bucket={dict(bucket_counts)}", flush=True)


if __name__ == "__main__":
    main()
