#!/usr/bin/env python3
"""Acquire a strictly zero-contamination Wave 12 OSS npm corpus into `.local/sourcemedic-wave12-oss/`
focused on Athelas-26B's remaining weak slices:
  1. SVG / Canvas / 2D-3D Geometry / Graph / DAG / Audio / DSP / Synth libraries (`vanilla-svg`, `vanilla-ts`)
  2. Vue 3 & SolidJS composables / reactive UI / stores / routers / forms (`vue`, `solid`)
  3. Engineering / Operations / Telemetry / Scientific / Finance / Scheduling TS SDKs (`dev-unseen`)

Zero-contamination blocklist is a strict superset of Waves 6..11 + oss-wave-v1 + Bench-v2 + Wide Bench + Chrome v0.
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
    NODE_BIN,
    fetch_npm_search,
    is_excluded,
    pkg_scope_or_root,
)
from acquire_spa_wave12 import load_wave12_blocklist  # noqa: E402

OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave12-oss"

CURATED_WAVE12_BY_DOMAIN: dict[str, list[str]] = {
    "svg_canvas_graph_audio": [
        "roughjs", "paper", "two.js", "svg.js", "@svgdotjs/svg.js", "fabric", "snapsvg",
        "svg-path-parser", "svgpath", "abs-svg-path", "parse-svg-path", "normalize-svg-path",
        "bezier-js", "polybooljs", "martinez-polygon-clipping", "earcut", "delaunator", "concaveman",
        "rbush", "kdbush", "flatbush", "polygon-clipping", "simplify-js", "perfect-freehand",
        "pathfinding", "ngraph.graph", "ngraph.path", "graphology", "graphology-layout",
        "graphology-layout-forceatlas2", "graphology-shortest-path", "graphology-dag",
        "elkjs", "jointjs", "g6", "@antv/g6", "@antv/x6", "@antv/g2", "mermaid-parser",
        "tone", "tonal", "@tonaljs/tonal", "scribbletune", "midi-parser-js", "soundfont-player",
        "web-audio-beat-detector", "wavesurfer.js", "meyda", "essentia.js", "pitchy",
        "gl-matrix", "vec2", "sat", "matter-js", "planck", "box2d-wasm", "detect-collisions",
        "chroma", "d3-polygon", "d3-contour", "d3-path", "d3-sankey", "d3-hexbin", "d3-voronoi",
        "zdog", "pts", "regl", "twgl.js", "pixi.js", "curtainsjs", "ogl",
    ],
    "vue_solid_reactive_ui": [
        "@vue-flow/core", "@vue-flow/background", "@vue-flow/controls", "@vue-flow/minimap",
        "vue-virtual-scroller", "vue-chartjs", "vue-echarts", "vue-select", "vue-multiselect",
        "vue-datepicker", "@vuepic/vue-datepicker", "vue-slider-component", "vue-color",
        "vue-demi", "vue-macros", "@vueuse/motion", "@vueuse/sound", "@vueuse/gesture",
        "vue-query", "@tanstack/vue-query", "@tanstack/solid-query", "@tanstack/vue-table",
        "@tanstack/solid-table", "@tanstack/vue-virtual", "@tanstack/solid-virtual",
        "@tanstack/solid-router", "@tanstack/vue-router", "@tanstack/form-core",
        "floating-vue", "@floating-ui/vue", "@floating-ui/dom", "@floating-ui/core",
        "solid-headless", "solid-icons", "solid-markdown", "solid-motionone",
        "solid-bootstrap", "hope-ui", "@suid/material", "@suid/system",
        "solid-grid", "solid-ag-grid", "solid-echarts", "solid-chartjs", "solid-virtuoso",
        "solid-popper", "solid-floating-ui", "solid-portal", "solid-dismiss",
        "nanostores", "@nanostores/vue", "@nanostores/solid", "@nanostores/router",
        "effector", "effector-solid", "effector-vue", "valtio", "legend-state",
        "@legendapp/state", "jotai", "recoil", "mobx", "signal-polyfill", "@preact/signals-core",
    ],
    "engineering_ops_science_finance": [
        "cron-parser", "cronstrue", "rrule", "later", "date-fns-tz", "luxon", "spacetime",
        "currency.js", "dinero.js", "big.js", "decimal.js", "bignumber.js", "mathjs",
        "accounting", "numeral", "numbro", "intl-messageformat", "formatjs",
        "geolib", "geodesy", "utm", "proj4", "mgrs", "suncalc", "astronomia", "satellite.js",
        "ml-regression", "ml-kmeans", "ml-pca", "ml-knn", "ml-random-forest", "ml-stat",
        "ml-savitzky-golay", "ml-peak-picking", "ml-fft", "ml-convolution", "ml-distance",
        "fili", "dsp.js", "kalmanjs", "pid-controller", "linear-program-solver", "javascript-lp-solver",
        "glpk.js", "priorityqueuejs", "binary-search-bounds", "sorted-array", "skiplist",
        "crc-32", "adler-32", "murmurhash3js", "xxhashjs", "fnv-plus", "pako", "fflate", "lz-string",
        "msgpackr", "cbor-x", "protobufjs", "flatbuffers", "bson", "superjson", "devalue",
        "papaparse", "csv-parse", "csv-stringify", "fast-xml-parser", "xml-js", "ics", "ical.js",
        "sql-formatter", "node-sql-parser", "alasql", "minisearch", "flexsearch", "fuse.js", "lunr",
        "diff", "fast-diff", "microdiff", "deep-object-diff", "rfc6902", "fast-json-patch",
        "json-logic-js", "json-rules-engine", "casl", "@casl/ability", "accesscontrol",
        "bottleneck", "limiter", "async-mutex", "p-queue", "p-limit", "p-retry", "cockatiel",
        "opossum", "bullmq", "agenda", "bree", "mitt", "eventemitter3", "nanoevents",
    ],
}

NPM_WAVE12_SEARCH_QUERIES = [
    "svg path bezier geometry canvas editor",
    "audio synthesizer midi dsp sequencer",
    "vue3 composable component table flow",
    "solidjs primitive signal component ui",
    "graph dag topological layout algorithm",
    "telemetry scheduling dispatch optimization solver",
    "scientific statistics signal peak matrix",
]


def build_wave12_candidates(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 340,
    max_per_org: int = 10,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    domain_items = list(CURATED_WAVE12_BY_DOMAIN.items())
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

    print(f"Curated zero-contamination Wave 12 candidates: {len(candidates)}", flush=True)

    skip_tokens = ("@types/", "eslint", "prettier", "babel-plugin", "webpack-plugin", "vite-plugin", "rollup-plugin", "cli", "create-", "starter", "boilerplate")
    if len(candidates) < min_candidates:
        for q in NPM_WAVE12_SEARCH_QUERIES:
            if len(candidates) >= min_candidates:
                break
            found = fetch_npm_search(q, size=45)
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
    ap.add_argument("--max-packages", type=int, default=140)
    ap.add_argument("--min-candidates", type=int, default=340)
    ap.add_argument("--concurrency", type=int, default=2)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    exact, repo_tails, source_counts = load_wave12_blocklist()
    print(
        f"Loaded Wave 12 zero-contamination blocklist: {len(exact)} exact entries, "
        f"{len(repo_tails)} repo tails | sources={json.dumps(source_counts)}",
        flush=True,
    )
    candidates = build_wave12_candidates(exact, repo_tails, min_candidates=args.min_candidates)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    cand_path = args.out_dir / "candidates.json"
    block_path = args.out_dir / "blocklist.json"
    cand_path.write_text(json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n", encoding="utf-8")
    block_path.write_text(json.dumps({"exact": sorted(exact), "repo_tails": sorted(repo_tails)}, indent=2) + "\n", encoding="utf-8")

    dom_counts = Counter(c["domain"] for c in candidates)
    print(f"Prepared {len(candidates)} Wave 12 candidates -> {cand_path}", flush=True)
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
