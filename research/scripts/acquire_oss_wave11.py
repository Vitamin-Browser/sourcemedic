#!/usr/bin/env python3
"""Discover and acquire a large, strictly zero-contamination Wave 11 corpus into
`.local/sourcemedic-wave11-oss/` focused specifically on Athelas-26B's remaining gaps:

  1. SolidJS / Signals / Styled-Components / Emotion / CSS-in-JS / Reactive UI primitives
  2. Vue 3 / Nuxt / UI Component Libraries / Charts / Tables / Flow / DAG / Canvas editors
  3. Deep Algorithmic TypeScript Libraries (parsers, compilers, ASTs, query engines, CRDTs,
     rich-text editors, state machines, immutable structures, geo/spatial/math/stats)
  4. Async / RPC / Validation / Functional / Scheduling / Utility SDKs

Zero-contamination blocklist combines ALL of Wave 6/7/8/9/10 + Bench-v2 + Wide Bench + Dev + Chrome v0.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys
import time

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from acquire_oss_wave8 import (  # noqa: E402
    BUNDLER_SCRIPT,
    GENERIC_TAILS,
    NODE_BIN,
    fetch_npm_search,
    is_excluded,
    pkg_scope_or_root,
    pkg_slug,
)
from acquire_oss_wave10 import load_wave10_blocklist  # noqa: E402

V10_DATASET_DIR = REPO_ROOT / ".local" / "sourcemedic-v10-dataset"
V10_WAVE10_MANIFEST = REPO_ROOT / ".local" / "sourcemedic-wave10-oss" / "acquisition_manifest.json"
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave11-oss"

CURATED_WAVE11_BY_DOMAIN: dict[str, list[str]] = {
    "solid_styled_ui": [
        "solid-styled", "solid-styled-components", "@kobalte/core", "corvu", "@corvu/dialog",
        "@corvu/drawer", "@corvu/popover", "@corvu/tooltip", "@corvu/accordion",
        "@ark-ui/solid", "@ark-ui/vue", "@ark-ui/react",
        "@zag-js/accordion", "@zag-js/combobox", "@zag-js/date-picker", "@zag-js/dialog",
        "@zag-js/menu", "@zag-js/number-input", "@zag-js/popover", "@zag-js/select",
        "@zag-js/slider", "@zag-js/tabs", "@zag-js/toast", "@zag-js/tooltip",
        "@zag-js/tree-view", "@zag-js/color-picker", "@zag-js/file-upload", "@zag-js/splitter",
        "@emotion/react", "@emotion/styled", "@emotion/css", "@emotion/cache", "@emotion/serialize",
        "styled-components", "goober", "stylis", "csstype", "class-variance-authority",
        "tailwind-merge", "clsx", "classnames", "stitches", "@stitches/core", "@stitches/react",
        "@vanilla-extract/css", "@vanilla-extract/recipes", "twind", "@twind/core",
        "solid-toast", "solid-transition-group", "solid-dnd", "@thisbeyond/solid-dnd",
        "solid-select", "solid-use", "solid-form-handler", "solid-router", "@solidjs/router",
        "@modular-forms/solid", "@modular-forms/qwik", "@modular-forms/react",
        "kobalte", "solid-primitives", "solid-js-form", "solid-table",
    ],
    "vue_charts_tables_dag": [
        "@vueuse/router", "@vueuse/rxjs", "@vueuse/math", "@vueuse/components",
        "primevue", "naive-ui", "radix-vue", "reka-ui", "vant", "varlet", "vxe-table",
        "pinia-plugin-persistedstate", "vue-router", "vue-i18n", "@intlify/core-base",
        "vee-validate", "vuelidate", "@vuelidate/core", "@vuelidate/validators",
        "vue-toastification", "vue-sonner", "vue-draggable-plus", "vuedraggable",
        "ag-grid-community", "tabulator-tables", "gridjs", "echarts", "zrender",
        "chart.js", "uplot", "recharts", "lightweight-charts", "apexcharts", "frappe-gantt",
        "@visx/scale", "@visx/shape", "@visx/axis", "@visx/grid", "@visx/tooltip", "@visx/zoom",
        "d3-scale", "d3-shape", "d3-hierarchy", "d3-force", "d3-zoom", "d3-brush", "d3-drag",
        "d3-selection", "d3-transition", "d3-array", "d3-time", "d3-time-format", "d3-format",
        "d3-color", "d3-interpolate", "d3-quadtree", "d3-delaunay", "d3-geo", "d3-chord",
        "cytoscape", "sigma", "dagre", "@dagrejs/dagre", "@dagrejs/graphlib",
        "@xyflow/react", "@xyflow/system", "konva", "leafer-ui", "canvas-confetti",
        "html2canvas", "dom-to-image-more", "svg-pan-zoom", "panzoom", "interactjs",
    ],
    "parsers_editors_machines": [
        "acorn", "acorn-walk", "meriyah", "espree", "esprima", "recast", "ast-types",
        "@lezer/lr", "@lezer/common", "@lezer/highlight", "@lezer/javascript", "@lezer/json",
        "chevrotain", "nearley", "ohm-js", "peggy", "parsimmon", "jsep", "expr-eval",
        "filtrex", "jsonata", "jmespath", "jsonpath-plus", "sift", "mingo", "graphql",
        "css-tree", "postcss", "postcss-selector-parser", "postcss-value-parser",
        "htmlparser2", "parse5", "domhandler", "css-select", "css-what", "linkedom",
        "xstate", "@xstate/store", "robot3", "stately", "fsm", "javascript-state-machine",
        "immutable", "orderedmap", "rope-sequence", "w3c-keyname",
        "prosemirror-model", "prosemirror-state", "prosemirror-transform", "prosemirror-view",
        "prosemirror-commands", "prosemirror-history", "prosemirror-keymap",
        "prosemirror-inputrules", "prosemirror-schema-basic", "prosemirror-schema-list",
        "prosemirror-tables", "prosemirror-gapcursor", "prosemirror-dropcursor",
        "@codemirror/state", "@codemirror/view", "@codemirror/language", "@codemirror/commands",
        "@codemirror/autocomplete", "@codemirror/search", "@codemirror/lint",
        "slate", "slate-history", "slate-react",
        "lexical", "@lexical/rich-text", "@lexical/list", "@lexical/table",
        "@lexical/selection", "@lexical/utils", "@lexical/history", "@lexical/code",
        "@tiptap/core", "@tiptap/pm", "quill-delta", "parchment",
    ],
    "algorithms_geo_math_sdks": [
        "mnemonist", "heap-js", "tinyqueue", "flatqueue", "quickselect", "bintrees",
        "functional-red-black-tree", "interval-tree-1d", "avl", "splaytree", "bloom-filters",
        "hyperloglog", "count-min-sketch", "lru-cache", "quick-lru", "tiny-lru", "hashlru",
        "@turf/helpers", "@turf/bbox", "@turf/boolean-point-in-polygon", "@turf/distance",
        "@turf/area", "@turf/centroid", "@turf/buffer", "@turf/simplify", "@turf/line-slice",
        "geojson-vt", "supercluster", "polylabel", "geohash", "ngeohash", "h3-js",
        "simple-statistics", "jstat", "ml-matrix", "ndarray", "fft.js", "fraction.js",
        "complex.js", "big-integer", "long", "uint8arrays", "multiformats",
        "ulid", "nanoid", "uuid", "short-uuid", "semver", "minimatch", "picomatch", "micromatch",
        "radash", "remeda", "es-toolkit", "rambda", "ramda", "fp-ts", "neverthrow",
        "true-myth", "ts-pattern", "ky", "ofetch", "wretch", "redaxios", "superagent",
        "p-all", "p-series", "p-timeout", "p-debounce", "p-throttle", "p-waterfall", "p-race",
        "p-memoize", "mem", "moize", "micro-memoize", "fast-memoize", "lodash-es",
        "immer-yjs", "struct-super", "ajv-formats", "typebox", "@sinclair/typebox",
        "yup", "vest", "fastest-validator", "runtypes", "banditypes", "myzod",
        "handlebars", "mustache", "eta", "nunjucks", "liquidjs", "ejs", "dot",
        "yaml", "js-yaml", "toml", "smol-toml", "ini", "dotenv", "json5", "jsonc-parser",
        "semver-compare", "compare-versions", "human-format", "pretty-bytes", "ms", "bytes",
        "color", "colord", "chroma-js", "tinycolor2", "culori", "polished",
    ],
}

NPM_WAVE11_SEARCH_QUERIES = [
    "solidjs component hook signal ui",
    "vue3 component composable table chart",
    "typescript parser lexer ast compiler",
    "graph dag layout tree algorithm typescript",
    "crdt operational transform editor state",
    "data structure heap trie btree queue",
    "geometry polygon spatial index geojson",
    "schema validator codec serialization typescript",
    "state machine workflow scheduler engine",
    "css-in-js styled component design system",
    "reactive store observable pubsub eventbus",
    "math matrix statistics financial ledger",
]


def load_wave11_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    exact, repo_tails, source_counts = load_wave10_blocklist()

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

    for fn in ("train.jsonl", "train_rl_v10_disjoint.jsonl", "dev.jsonl"):
        p = V10_DATASET_DIR / fn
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
        source_counts[f"v10_{fn}"] = len(seen_here)

    c_w10 = 0
    if V10_WAVE10_MANIFEST.is_file():
        d = json.loads(V10_WAVE10_MANIFEST.read_text(encoding="utf-8"))
        for item in d.get("packages") or []:
            if not item.get("ok"):
                continue
            c_w10 += 1
            for k in ("pkg", "slug", "repo"):
                if item.get(k):
                    ingest(str(item[k]))
    source_counts["wave10_manifest_ok"] = c_w10
    # Hard blocklists for Bench-v2
    for b in ("immer", "immerjs__immer", "immer-yjs"):
        ingest(b)

    return exact, repo_tails, source_counts


def build_wave11_candidates(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 440,
    max_per_org: int = 12,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    domain_items = list(CURATED_WAVE11_BY_DOMAIN.items())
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

    print(f"Curated zero-contamination Wave 11 candidates: {len(candidates)}", flush=True)

    if len(candidates) < min_candidates:
        skip_tokens = (
            "eslint-plugin", "eslint-config", "babel-plugin", "babel-preset",
            "webpack-plugin", "rollup-plugin", "vite-plugin", "postcss-plugin",
            "loader", "-cli", "gulp-", "grunt-", "karma-", "jest-", "mocha-",
            "storybook", "prettier-plugin", "tslint", "tsconfig", "create-",
            "@types/", "playwright", "cypress", "puppeteer", "selenium",
        )
        for q in NPM_WAVE11_SEARCH_QUERIES:
            if len(candidates) >= min_candidates:
                break
            found = fetch_npm_search(q, size=50)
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
                candidates.append({"pkg": pkg, "domain": f"npm_search:{q.split()[0]}"})
                added += 1
                if len(candidates) >= min_candidates:
                    break
            print(f"  npm search '{q}': +{added} (total {len(candidates)})", flush=True)
            time.sleep(0.15)
    return candidates


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--max-packages", type=int, default=200)
    ap.add_argument("--min-candidates", type=int, default=440)
    ap.add_argument("--concurrency", type=int, default=3)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    exact, repo_tails, source_counts = load_wave11_blocklist()
    print(
        f"Loaded Wave 11 zero-contamination blocklist: {len(exact)} exact entries, "
        f"{len(repo_tails)} repo tails | sources={json.dumps(source_counts)}",
        flush=True,
    )
    candidates = build_wave11_candidates(exact, repo_tails, min_candidates=args.min_candidates)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    cand_path = args.out_dir / "candidates.json"
    block_path = args.out_dir / "blocklist.json"
    cand_path.write_text(json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n", encoding="utf-8")
    block_path.write_text(json.dumps({"exact": sorted(exact), "repo_tails": sorted(repo_tails)}, indent=2) + "\n", encoding="utf-8")

    dom_counts = Counter(c["domain"] for c in candidates)
    print(f"Prepared {len(candidates)} Wave 11 candidates -> {cand_path}", flush=True)
    print(f"By domain: {dict(dom_counts.most_common(12))}", flush=True)
    if args.dry_run:
        return

    cmd = [
        NODE_BIN,
        str(BUNDLER_SCRIPT),
        "--candidates-file", str(cand_path),
        "--blocklist-file", str(block_path),
        "--out-dir", str(args.out_dir),
        "--max-packages", str(args.max_packages),
        "--concurrency", str(args.concurrency),
    ]
    print("Running bundler:", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
