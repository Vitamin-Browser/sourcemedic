#!/usr/bin/env python3
"""Discover and acquire a targeted, strictly zero-contamination Wave 9 corpus into
`.local/sourcemedic-wave9-oss/` focused specifically on Athelas-26B's measured data gaps:

  1. Vue 3 ecosystem (SFC helpers, Pinia, Vue Router, VueUse, PrimeVue, Radix-Vue, TanStack Vue)
  2. SolidJS ecosystem (solid-js, @solid-primitives/*, @kobalte/core, corvu, TanStack Solid)
  3. Svelte / Angular / Signals / State-machine UI frameworks
  4. Property-heavy interactive editors, graphs, tables, and visualization engines

Zero-contamination blocklist combines ALL of Wave 6/7/8 + Bench-v2 + Wide Bench + Dev + Chrome v0.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess
import time

import sys

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from acquire_oss_wave8 import (  # noqa: E402
    BUNDLER_SCRIPT,
    FORBIDDEN_PREFIXES,
    FORBIDDEN_SUBSTRINGS,
    GENERIC_TAILS,
    NODE_BIN,
    fetch_npm_search,
    is_excluded,
    load_strict_blocklist as load_v8_blocklist,
    pkg_scope_or_root,
    pkg_slug,
)

V8_DATASET_DIR = REPO_ROOT / ".local" / "sourcemedic-v8-dataset"
V8_WAVE8_MANIFEST = REPO_ROOT / ".local" / "sourcemedic-wave8-oss" / "corpus_manifest.json"
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave9-oss"

CURATED_WAVE9_BY_DOMAIN: dict[str, list[str]] = {
    "vue3_ecosystem": [
        "pinia", "vue-router", "vue-i18n", "@vueuse/core", "@vueuse/shared",
        "@vueuse/components", "@vueuse/motion", "@vueuse/router", "@vueuse/math",
        "vee-validate", "radix-vue", "reka-ui", "floating-vue", "vue-sonner",
        "vue-toastification", "vue-draggable-plus", "vue-virtual-scroller",
        "@tanstack/vue-table", "@tanstack/vue-query", "@tanstack/vue-virtual",
        "@tanstack/vue-form", "@primevue/core", "primevue", "naive-ui",
        "vue-echarts", "vue-chartjs", "v-calendar", "vue-select", "vue-final-modal",
        "vue-tippy", "@vue-flow/core", "@formkit/core", "@formkit/vue",
        "@vuelidate/core", "@vuelidate/validators", "@ark-ui/vue", "vue3-toastify",
        "vue-multiselect", "vuedraggable", "vue-demi", "@vue/compiler-dom",
        "@vue/compiler-core", "@vue/compiler-sfc", "vue-color", "vue-grid-layout",
    ],
    "solidjs_ecosystem": [
        "solid-js", "@solidjs/router", "@solidjs/meta", "@solid-primitives/storage",
        "@solid-primitives/event-listener", "@solid-primitives/resize-observer",
        "@solid-primitives/intersection-observer", "@solid-primitives/keyboard",
        "@solid-primitives/media", "@solid-primitives/bounds", "@solid-primitives/refs",
        "@solid-primitives/scheduled", "@solid-primitives/state", "@solid-primitives/date",
        "@solid-primitives/i18n", "@solid-primitives/fetch", "@solid-primitives/memo",
        "@solid-primitives/map", "@solid-primitives/set", "@solid-primitives/history",
        "@kobalte/core", "corvu", "@tanstack/solid-table", "@tanstack/solid-query",
        "@tanstack/solid-virtual", "@tanstack/solid-form", "solid-toast", "solid-sonner",
        "solid-transition-group", "@thisbeyond/solid-dnd", "@modular-forms/solid",
        "@ark-ui/solid", "solid-select", "solid-list", "solid-use", "solid-primitives",
    ],
    "svelte_angular_signals": [
        "svelte", "runed", "mode-watcher", "svelte-sonner", "svelte-french-toast",
        "svelte-dnd-action", "svelte-select", "svelte-floating-ui", "svelte-spa-router",
        "svelte-i18n", "svelte-virtual-list", "svelte-persisted-store", "bits-ui",
        "@melt-ui/svelte", "paneforge", "vaul-svelte", "formsnap",
        "@tanstack/svelte-table", "@tanstack/svelte-query", "@tanstack/svelte-virtual",
        "@angular/core", "@angular/common", "@angular/forms", "@angular/router",
        "@ngrx/signals", "rxjs", "@xstate/store", "xstate", "effector", "nanostores",
        "@legendapp/state", "jotai", "valtio", "mobx-react-lite", "preact",
        "wouter", "@tanstack/react-router", "@tanstack/react-store", "@tanstack/react-form",
    ],
    "editors_graphs_tables_viz": [
        "prosemirror-state", "prosemirror-view", "prosemirror-model",
        "prosemirror-transform", "prosemirror-commands", "prosemirror-history",
        "prosemirror-keymap", "@tiptap/core", "@tiptap/pm", "lexical",
        "@lexical/rich-text", "@lexical/list", "@lexical/history", "quill",
        "slate", "slate-react", "slate-history", "konva", "zrender",
        "d3-hierarchy", "d3-force", "d3-zoom", "d3-brush", "d3-drag", "d3-geo",
        "d3-sankey", "cytoscape", "dagre", "vis-timeline", "@xyflow/system",
        "@xyflow/react", "uplot", "lightweight-charts", "@fullcalendar/core",
        "tabulator-tables", "gridjs", "ag-grid-community", "recharts",
        "codemirror", "@codemirror/state", "@codemirror/view", "@codemirror/commands",
    ],
}

NPM_WAVE9_SEARCH_QUERIES = [
    "vue3 component composable ui",
    "solidjs component primitive reactive",
    "svelte component ui store",
    "vue table form modal router",
    "solidjs router store query",
    "prosemirror tiptap editor plugin",
    "canvas svg graph layout interactive",
]


def load_wave9_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    exact, repo_tails, source_counts = load_v8_blocklist()

    def ingest(entry: str) -> None:
        s = str(entry or "").strip().lower()
        if not s:
            return
        exact.add(s)
        if s.startswith("npm__"):
            unpref = s[5:]
            exact.add(unpref)
            if "__" in unpref:
                a, b = unpref.split("__", 1)
                exact.add(f"@{a}/{b}")
        elif "__" in s:
            tail = s.split("__")[-1]
            if len(tail) >= 4 and tail not in GENERIC_TAILS:
                repo_tails.add(tail)
        if "/" in s:
            exact.add(pkg_slug(s))
            exact.add(f"npm__{pkg_slug(s)}")

    for fn in ("train_sft_v8.jsonl", "train_rl_v8_disjoint.jsonl", "dev.jsonl"):
        p = V8_DATASET_DIR / fn
        seen_here: set[str] = set()
        if p.is_file():
            with p.open("r", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    r = obj.get("repo")
                    if isinstance(r, str) and r.strip():
                        seen_here.add(r.strip().lower())
                        ingest(r)
        source_counts[f"v8_{fn}"] = len(seen_here)

    c_w8 = 0
    if V8_WAVE8_MANIFEST.is_file():
        d = json.loads(V8_WAVE8_MANIFEST.read_text(encoding="utf-8"))
        for item in d.get("packages") or []:
            if not item.get("ok"):
                continue
            c_w8 += 1
            for k in ("pkg", "slug", "repo"):
                if item.get(k):
                    ingest(str(item[k]))
    source_counts["wave8_manifest_ok"] = c_w8

    return exact, repo_tails, source_counts


def build_wave9_candidates(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 220,
    max_per_org: int = 8,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    domain_items = list(CURATED_WAVE9_BY_DOMAIN.items())
    max_len = max(len(v) for _, v in domain_items)
    for i in range(max_len):
        for domain, lst in domain_items:
            if i >= len(lst):
                continue
            pkg = lst[i].strip()
            pl = pkg.lower()
            if pl in seen or is_excluded(pkg, exact, repo_tails):
                continue
            org = pkg_scope_or_root(pkg)
            if org_counts[org] >= max_per_org:
                continue
            seen.add(pl)
            org_counts[org] += 1
            candidates.append({"pkg": pkg, "domain": domain})

    print(f"Curated zero-contamination Wave 9 candidates: {len(candidates)}", flush=True)

    if len(candidates) < min_candidates:
        skip_tokens = (
            "eslint-plugin", "eslint-config", "babel-plugin", "babel-preset",
            "webpack-plugin", "rollup-plugin", "vite-plugin", "postcss-plugin",
            "loader", "-cli", "gulp-", "grunt-", "karma-", "jest-", "mocha-",
            "storybook", "prettier-plugin", "tslint", "tsconfig", "create-",
            "@types/", "playwright", "cypress", "puppeteer", "selenium",
        )
        for q in NPM_WAVE9_SEARCH_QUERIES:
            if len(candidates) >= min_candidates:
                break
            found = fetch_npm_search(q, size=40)
            added = 0
            for pkg in found:
                pl = pkg.lower()
                if pl in seen or is_excluded(pkg, exact, repo_tails):
                    continue
                if any(tok in pl for tok in skip_tokens):
                    continue
                org = pkg_scope_or_root(pkg)
                if org_counts[org] >= max_per_org:
                    continue
                seen.add(pl)
                org_counts[org] += 1
                candidates.append({"pkg": pkg, "domain": "npm_search_w9"})
                added += 1
            print(f"  Search '{q}' -> +{added} (total {len(candidates)})", flush=True)
            time.sleep(0.15)

    return candidates


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--target-ok", type=int, default=90, help="Stop after acquiring this many clean ok packages")
    ap.add_argument("--concurrency", type=int, default=2, help="Low-RAM bundler concurrency (<=2)")
    ap.add_argument("--min-candidates", type=int, default=220)
    ap.add_argument("--max-per-org", type=int, default=8)
    ap.add_argument("--discover-only", action="store_true")
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    exact, repo_tails, source_counts = load_wave9_blocklist()
    print(f"Loaded strict Wave 9 blocklist: exact={len(exact)}, repo_tails={len(repo_tails)}, sources={source_counts}", flush=True)

    blocklist_path = args.out_dir / "blocklist_resolved.json"
    blocklist_path.write_text(
        json.dumps(
            {
                "source_counts": source_counts,
                "exact_count": len(exact),
                "repo_tails_count": len(repo_tails),
                "forbidden_prefixes": list(FORBIDDEN_PREFIXES),
                "forbidden_substrings": list(FORBIDDEN_SUBSTRINGS),
                "generic_tails": sorted(GENERIC_TAILS),
                "exact": sorted(exact),
                "repo_tails": sorted(repo_tails),
            },
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )

    candidates = build_wave9_candidates(
        exact=exact,
        repo_tails=repo_tails,
        min_candidates=args.min_candidates,
        max_per_org=args.max_per_org,
    )
    leaks = [c["pkg"] for c in candidates if is_excluded(c["pkg"], exact, repo_tails)]
    assert not leaks, f"EXCLUSION LEAK DETECTED: {leaks[:10]}"

    cand_path = args.out_dir / "candidates.json"
    cand_path.write_text(
        json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Saved {len(candidates)} verified zero-contamination Wave 9 candidates to {cand_path}", flush=True)
    if args.discover_only:
        return

    cmd = [
        NODE_BIN,
        "--max-old-space-size=512",
        str(BUNDLER_SCRIPT),
        "--out-dir", str(args.out_dir),
        "--candidates-file", str(cand_path),
        "--blocklist-file", str(blocklist_path),
        "--max-packages", str(args.target_ok),
        "--concurrency", str(max(1, min(2, args.concurrency))),
    ]
    print(f"Running Wave 9 bundler (low-RAM conc<=2): {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
