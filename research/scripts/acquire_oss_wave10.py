#!/usr/bin/env python3
"""Discover and acquire a large, strictly zero-contamination Wave 10 corpus into
`.local/sourcemedic-wave10-oss/` focused specifically on Athelas-26B's remaining gaps:

  1. Vue 3 / Nuxt / Vue SFC & composables ecosystem (beyond Wave 9)
  2. SolidJS / Signals / Reactive UI & component primitives (beyond Wave 9)
  3. Svelte / Angular / Lit / Preact / Qwik / Web Components
  4. Class-heavy TypeScript SDKs, audio/synth/canvas/SVG/3D, collaborative editors,
     state engines, routers, forms, validation, and crypto/data-structure libraries
     (rich in `ClassDeclaration`, `new class`, private fields `#x`, and Terser/Closure properties)

Zero-contamination blocklist combines ALL of Wave 6/7/8/9 + Bench-v2 + Wide Bench + Dev + Chrome v0.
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
    FORBIDDEN_PREFIXES,
    FORBIDDEN_SUBSTRINGS,
    GENERIC_TAILS,
    NODE_BIN,
    fetch_npm_search,
    is_excluded,
    pkg_scope_or_root,
    pkg_slug,
)
from acquire_oss_wave9 import load_wave9_blocklist  # noqa: E402

V9_DATASET_DIR = REPO_ROOT / ".local" / "sourcemedic-v9-dataset"
V9_WAVE9_MANIFEST = REPO_ROOT / ".local" / "sourcemedic-wave9-oss" / "acquisition_manifest.json"
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave10-oss"

CURATED_WAVE10_BY_DOMAIN: dict[str, list[str]] = {
    "vue3_nuxt_ui": [
        "@vue/reactivity", "@vue/runtime-core", "@vue/runtime-dom", "@vue/shared",
        "quasar", "vuetify", "element-plus", "ant-design-vue", "arco-design-vue",
        "@headlessui/vue", "@nuxt/ui", "nuxt-icon", "unhead", "@unhead/vue",
        "vue-request", "swrv", "@vueuse/head", "@vueuse/integrations", "@vueuse/sound",
        "@vueuse/gesture", "@vueuse/schema-org", "vue-macros", "vue-tsc",
        "vue-lazyload", "vue-cropperjs", "vue-pdf-embed", "vue-qrcode",
        "vue-tel-input", "vue-slider-component", "vue-datepicker", "@vuepic/vue-datepicker",
        "vue3-apexcharts", "vue3-easy-data-table", "vue3-carousel", "vue3-popper",
        "vue3-lottie", "vue3-markdown-it", "vue3-click-away", "vue3-observe-visibility",
        "vue-advanced-cropper", "vue-scrollto", "vue-clipboard3", "vue-cookies",
        "vue-meta", "vue-gtag", "vue-announcer", "vue-focus-trap", "v-network-graph",
        "vue-konva", "vue-leaflet", "vue-codemirror", "vue-json-pretty", "vue-diff",
        "troisjs", "tresjs", "@tresjs/core", "@formkit/auto-animate", "@formkit/drag-and-drop",
        "histoire", "slidev", "@slidev/client", "vitepress",
    ],
    "solid_signals_reactive": [
        "@solid-primitives/active-element", "@solid-primitives/audio", "@solid-primitives/autofocus",
        "@solid-primitives/clipboard", "@solid-primitives/connectivity", "@solid-primitives/context",
        "@solid-primitives/cursor", "@solid-primitives/deep", "@solid-primitives/devices",
        "@solid-primitives/filesystem", "@solid-primitives/flux-store", "@solid-primitives/fullscreen",
        "@solid-primitives/geolocation", "@solid-primitives/graphql", "@solid-primitives/idle",
        "@solid-primitives/input-mask", "@solid-primitives/keyed", "@solid-primitives/lifecycle",
        "@solid-primitives/list", "@solid-primitives/mouse", "@solid-primitives/mutation-observer",
        "@solid-primitives/page-visibility", "@solid-primitives/permission", "@solid-primitives/platform",
        "@solid-primitives/pointer", "@solid-primitives/presence", "@solid-primitives/promise",
        "@solid-primitives/props", "@solid-primitives/raf", "@solid-primitives/range",
        "@solid-primitives/resource", "@solid-primitives/rootless", "@solid-primitives/scroll",
        "@solid-primitives/selection", "@solid-primitives/share", "@solid-primitives/spring",
        "@solid-primitives/start", "@solid-primitives/stream", "@solid-primitives/timer",
        "@solid-primitives/trigger", "@solid-primitives/tween", "@solid-primitives/utils",
        "@solid-primitives/websocket", "@solid-primitives/workers",
        "@solidjs/start", "solid-headless", "solid-aria", "solid-dismiss", "solid-floating-ui",
        "solid-heroicons", "solid-icons", "solid-markdown", "solid-motionone", "solid-slider",
        "solid-virtual", "hope-ui", "@hope-ui/solid", "suid", "@suid/material", "@suid/system",
        "@preact/signals-core", "@preact/signals", "alien-signals", "maverick-js/signals",
        "@maverick-js/signals", "signia", "oby", "usignal", "ulive", "freactal",
    ],
    "svelte_angular_wc": [
        "lit", "lit-html", "lit-element", "@lit/reactive-element", "@lit/context", "@lit/task",
        "@shoelace-style/shoelace", "@spectrum-web-components/base", "@vaadin/component-base",
        "fast-element", "@microsoft/fast-element", "hybrids", "haunted", "atomico", "stencil",
        "@stencil/core", "@builder.io/qwik", "@builder.io/qwik-city", "million", "inferno",
        "mithril", "hyperapp", "alpinejs", "petite-vue", "htmx.org", "stimulus", "@hotwired/stimulus",
        "@hotwired/turbo", "svelte-routing", "svelte-navigator", "svelte-forms-lib", "sveltekit-superforms",
        "svelte-headless-table", "svelte-preprocess", "svelte-motion", "svelte-carousel",
        "svelte-grid", "svelte-splitpanes", "svelte-copy", "svelte-click-outside", "threlte",
        "@threlte/core", "layercake", "pancake", "carbon-components-svelte", "flowbite-svelte",
        "@angular/cdk", "@angular/animations", "@angular/elements", "@angular/platform-browser",
        "@ngrx/store", "@ngrx/effects", "@ngrx/entity", "@ngrx/component-store",
        "ng-zorro-antd", "primeng", "@taiga-ui/core", "akita", "@datorama/akita",
    ],
    "classes_audio_gfx_engines": [
        "tone", "howler", "wavesurfer.js", "meyda", "web-audio-beat-detector", "midi-parser-js",
        "@tonejs/midi", "vexflow", "abcjs", "pixi.js", "three", "babylonjs", "@babylonjs/core",
        "regl", "twgl.js", "gl-matrix", "earcut", "delaunator", "rbush", "kdbush", "flatbush",
        "polybooljs", "martinez-polygon-clipping", "paper", "fabric", "two.js", "svg.js",
        "@svgdotjs/svg.js", "snapsvg", "roughjs", "perfect-freehand", "lottie-web", "animejs",
        "gsap", "popmotion", "motion", "framer-motion", "matter-js", "planck", "cannon-es",
        "rapier", "box2d-wasm", "p2", "victor", "sat", "bezier-js", "simplify-js",
        "yjs", "automerge", "@automerge/automerge", "crdt", "syncedstore", "liveblocks",
        "@liveblocks/client", "partykit", "partysocket", "reconnecting-websocket", "socket.io-client",
        "colyseus.js", "peerjs", "simple-peer", "mqtt", "stompjs", "@stomp/stompjs",
        "dexie", "idb", "localforage", "pouchdb-browser", "rxdb", "lokijs", "alasql",
        "sql.js", "flexsearch", "minisearch", "lunr", "fuse.js", "orama", "@orama/orama",
        "graphology", "graphology-layout", "graphology-shortest-path", "elkjs", "mermaid",
        "katex", "mathjs", "decimal.js", "big.js", "bignumber.js", "dinero.js", "currency.js",
        "luxon", "dayjs", "date-fns", "chrono-node", "rrule", "cron-parser", "croner",
        "zod", "valibot", "yup", "joi", "superstruct", "arktype", "io-ts", "ajv",
        "immer", "mutative", "struct-clone", "fast-deep-equal", "dequal", "klona",
        "p-queue", "p-limit", "p-retry", "p-map", "bottleneck", "async", "bluebird",
        "mitt", "eventemitter3", "nanoevents", "tiny-emitter", "strict-event-emitter",
        "commander", "yargs", "cac", "citty", "clack", "@clack/core",
        "marked", "markdown-it", "remark", "rehype", "unified", "micromark", "shiki", "prismjs",
        "highlight.js", "diff", "diff-match-patch", "fast-diff", "jsondiffpatch", "rfc6902",
        "papaparse", "xlsx", "jszip", "fflate", "pako", "lz-string", "msgpackr", "cbor-x",
        "protobufjs", "superjson", "devalue", "flatted", "qs", "query-string", "ufo",
        "jose", "noble-hashes", "@noble/hashes", "@noble/curves", "@noble/ciphers", "tweetnacl",
    ],
}

NPM_WAVE10_SEARCH_QUERIES = [
    "vue3 composable component ui",
    "solidjs reactive signal primitive",
    "svelte5 runes store component",
    "typescript state machine class engine",
    "canvas svg interactive editor diagram",
    "webaudio synth sequencer midi",
    "indexeddb sync crdt offline store",
    "headless table virtual list grid",
    "router form validation schema typescript",
    "webgl geometry physics collision",
]


def load_wave10_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    exact, repo_tails, source_counts = load_wave9_blocklist()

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

    for fn in ("train.jsonl", "train_rl_v9_disjoint.jsonl", "dev.jsonl"):
        p = V9_DATASET_DIR / fn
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
        source_counts[f"v9_{fn}"] = len(seen_here)

    c_w9 = 0
    if V9_WAVE9_MANIFEST.is_file():
        d = json.loads(V9_WAVE9_MANIFEST.read_text(encoding="utf-8"))
        for item in d.get("packages") or []:
            if not item.get("ok"):
                continue
            c_w9 += 1
            for k in ("pkg", "slug", "repo"):
                if item.get(k):
                    ingest(str(item[k]))
    source_counts["wave9_manifest_ok"] = c_w9
    # Explicitly ensure bench-v2 `immer` is always blocked
    ingest("immer")
    ingest("immerjs__immer")

    return exact, repo_tails, source_counts


def build_wave10_candidates(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 380,
    max_per_org: int = 10,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    domain_items = list(CURATED_WAVE10_BY_DOMAIN.items())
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

    print(f"Curated zero-contamination Wave 10 candidates: {len(candidates)}", flush=True)

    if len(candidates) < min_candidates:
        skip_tokens = (
            "eslint-plugin", "eslint-config", "babel-plugin", "babel-preset",
            "webpack-plugin", "rollup-plugin", "vite-plugin", "postcss-plugin",
            "loader", "-cli", "gulp-", "grunt-", "karma-", "jest-", "mocha-",
            "storybook", "prettier-plugin", "tslint", "tsconfig", "create-",
            "@types/", "playwright", "cypress", "puppeteer", "selenium",
        )
        for q in NPM_WAVE10_SEARCH_QUERIES:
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
                candidates.append({"pkg": pkg, "domain": "npm_search_w10"})
                added += 1
            print(f"  Search '{q}' -> +{added} (total {len(candidates)})", flush=True)
            time.sleep(0.15)

    return candidates


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--target-ok", type=int, default=160, help="Stop after acquiring this many clean ok packages")
    ap.add_argument("--concurrency", type=int, default=2, help="Low-RAM bundler concurrency (<=2)")
    ap.add_argument("--min-candidates", type=int, default=380)
    ap.add_argument("--max-per-org", type=int, default=10)
    ap.add_argument("--discover-only", action="store_true")
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    exact, repo_tails, source_counts = load_wave10_blocklist()
    print(f"Loaded strict Wave 10 blocklist: exact={len(exact)}, repo_tails={len(repo_tails)}, sources={source_counts}", flush=True)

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

    candidates = build_wave10_candidates(
        exact, repo_tails, min_candidates=args.min_candidates, max_per_org=args.max_per_org
    )
    leaks = [c["pkg"] for c in candidates if is_excluded(c["pkg"], exact, repo_tails)]
    assert not leaks, f"EXCLUSION LEAK DETECTED: {leaks[:10]}"

    cand_path = args.out_dir / "candidates.json"
    cand_path.write_text(
        json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {len(candidates)} verified zero-contamination Wave 10 candidates -> {cand_path}", flush=True)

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
        "--concurrency", str(min(2, max(1, args.concurrency))),
    ]
    print("Launching low-RAM Wave 10 bundler:", " ".join(cmd), flush=True)
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), check=False)
    raise SystemExit(proc.returncode)


if __name__ == "__main__":
    main()
