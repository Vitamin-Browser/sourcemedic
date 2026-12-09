#!/usr/bin/env python3
"""Discover and acquire a brand-new, strictly zero-contamination Wave 8 real-world
UI/browser/framework open-source npm corpus into `.local/sourcemedic-wave8-oss/`.

Zero-contamination blocklist combines ALL of:
  - `.local/v7_existing_repos.txt`
  - ALL `repo` fields in `.local/sourcemedic-v7-dataset/train_sft_v7.jsonl`
  - ALL `repo` fields in `.local/sourcemedic-v7-dataset/train_rl_v7_disjoint.jsonl`
  - ALL `repo` fields in `.local/sourcemedic-v7-dataset/dev.jsonl`
  - ALL acquired packages in `.local/sourcemedic-oss-wave7/corpus_manifest.json`
  - ALL `forbidden_train_repos` & case repos in `.local/bench-v2-corpus/manifest.json`
  - ALL legacy heldout/benchmark repos (`FORBIDDEN_REPOS`, `FORBIDDEN_PREFIXES`, `FORBIDDEN_SUBSTRINGS`)

Focuses exclusively on real browser / UI / framework / interactive / state / DOM / JSX /
Canvas / SVG / animation / router / form / table / editor / audio / worker / i18n /
CSS-in-JS / accessibility open-source packages (`>= 3KB` raw source, clean ESM/TS/JSX).
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
import time
import urllib.parse
import urllib.request

REPO_ROOT = Path(__file__).resolve().parents[2]
EXISTING_V7_TXT = REPO_ROOT / ".local" / "v7_existing_repos.txt"
V7_DATASET_DIR = REPO_ROOT / ".local" / "sourcemedic-v7-dataset"
V7_WAVE7_MANIFEST = REPO_ROOT / ".local" / "sourcemedic-oss-wave7" / "corpus_manifest.json"
BENCH_V2_MANIFEST = REPO_ROOT / ".local" / "bench-v2-corpus" / "manifest.json"
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave8-oss"
NODE_BIN = "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node"
BUNDLER_SCRIPT = REPO_ROOT / "research" / "scripts" / "acquire_oss_wave8_bundle.mjs"

# Legacy heldout / benchmark repos (from acquire_oss_wave7.py + bench-v2)
FORBIDDEN_REPOS = {
    "docmost", "docmost__docmost", "svg-path-editor", "yqnn__svg-path-editor",
    "telegram-tt", "ajaxy__telegram-tt", "chartdb", "chartdb__chartdb",
    "gramps-web", "immer", "immerjs__immer", "lemmy-ui", "lemmynet__lemmy-ui",
    "dashy", "lissy93__dashy", "uptime-kuma", "louislam__uptime-kuma",
    "nerimity", "nerimity-web", "nerimity__nerimity-web", "pinafore", "nolanlawson__pinafore",
    "opensheetmusicdisplay", "opensheetmusicdisplay__opensheetmusicdisplay",
    "photoview", "photoview__photoview", "redoc", "wealthfolio", "wealthfolio__wealthfolio",
    "dev-flight-dispatch", "dev-marina-berths", "dev-microgrid-inverter",
    "dev-podcast-chapters", "dev-spectroscopy-peaks", "dev-warehouse-slotting",
    "v2-analytics-api-latency", "v2-canvas-circuit-bench", "v2-kanban-release-train",
    "v2-scheduler-nurse-shifts", "v2-table-pharmacy-dispensary", "v2-wizard-cloud-sizing",
    "b2-jsx-incident-triage", "b2-ledger-reconciler", "b2-svg-dag-editor", "b2-synth-sequencer",
}

FORBIDDEN_PREFIXES = ("dev-", "v2-", "b2-", "v7app__", "train-", "oss-")
FORBIDDEN_SUBSTRINGS = (
    "oral-history", "pottery", "crossword", "knitting",
    "planning", "timing", "history-map", "volunteer",
)

GENERIC_TAILS = {
    "core", "dom", "utils", "util", "common", "types", "client", "server",
    "shared", "base", "node", "web", "app", "cli", "lib", "api", "view",
    "state", "react", "vue", "html", "css", "table", "form", "menu", "tabs",
    "list", "tree", "grid", "model", "store", "router", "icons", "theme",
    "hooks", "editor", "render", "runtime", "compiler", "helpers", "plugin",
}

# Curated real-world browser / UI / framework / interactive npm packages across 14 domains.
# Capped per scope/org during selection to guarantee maximum architectural diversity.
CURATED_UI_BY_DOMAIN: dict[str, list[str]] = {
    "frameworks_vdom_webcomponents": [
        "@lit/reactive-element", "@vue/reactivity", "@vue/runtime-dom", "@vue/runtime-core",
        "@vue/shared", "alpinejs", "@alpinejs/morph", "@alpinejs/collapse", "@alpinejs/focus",
        "@alpinejs/persist", "inferno", "inferno-hooks", "maquette", "incremental-dom",
        "virtual-dom", "sinuous", "hybrids", "haunted", "@microsoft/fast-element",
        "dom-expressions", "vanjs-core", "arrow-js", "voby", "alien-signals", "usignal",
        "@maverick-js/signals", "@preact/signals", "nano-jsx", "dom-chef", "jsx-dom",
        "tsx-dom", "million", "stage0", "hono", "lit", "deku",
    ],
    "ui_primitives_components_hooks": [
        "@radix-ui/react-dialog", "@radix-ui/react-popover", "@radix-ui/react-select",
        "@radix-ui/react-tabs", "@radix-ui/react-slider", "@radix-ui/react-accordion",
        "@radix-ui/react-roving-focus", "@radix-ui/react-dismissable-layer",
        "@radix-ui/react-focus-scope", "@radix-ui/react-scroll-area",
        "@zag-js/core", "@zag-js/dialog", "@zag-js/combobox", "@zag-js/date-picker",
        "@zag-js/color-picker", "@zag-js/splitter", "@zag-js/tree-view", "@zag-js/slider",
        "@ariakit/core", "@ariakit/react-core", "@headlessui/react", "@headlessui/vue",
        "@floating-ui/react-dom", "@floating-ui/vue", "cmdk", "vaul", "sonner",
        "react-hot-toast", "react-day-picker", "react-resizable-panels", "react-window",
        "react-focus-lock", "react-remove-scroll", "react-colorful", "react-dropzone",
        "react-textarea-autosize", "react-number-format", "@mantine/hooks",
        "@vueuse/shared", "usehooks-ts", "@uidotdev/usehooks", "react-use",
    ],
    "state_stores_data_fetching": [
        "jotai", "valtio", "pinia", "vuex", "xstate", "@xstate/store",
        "@reduxjs/toolkit", "react-redux", "swr", "@tanstack/query-core",
        "@tanstack/store", "@legendapp/state", "pullstate", "@rematch/core",
        "easy-peasy", "signia", "@nanostores/router", "@nanostores/persistent",
        "@nanostores/i18n", "mutative", "structurajs", "limu", "micro-observables",
        "exome", "zedux", "nanostores", "elf", "@ngneat/elf", "kea",
    ],
    "routers_navigation_history": [
        "history", "react-router", "@remix-run/router", "vue-router",
        "@tanstack/router-core", "@tanstack/history", "wouter", "preact-router",
        "router5", "navaid", "wayfarer", "sheet-router", "switch-path",
        "svelte-spa-router", "@solidjs/router", "@vaadin/router", "crayon",
        "url-router", "universal-router", "navigo", "page", "regexparam",
    ],
    "forms_inputs_pickers": [
        "@tanstack/form-core", "vee-validate", "react-final-form", "@felte/core",
        "@conform-to/react", "@conform-to/zod", "@rjsf/utils", "@formkit/core",
        "@formkit/validation", "@formkit/rules", "@formkit/observer", "cleave-zen",
        "maska", "@yaireo/tagify", "choices.js", "tom-select", "flatpickr",
        "air-datepicker", "pikaday", "vanilla-calendar-pro", "nouislider",
        "intl-tel-input", "autosize", "imask", "inputmask",
    ],
    "tables_grids_layout_virtual": [
        "gridjs", "tabulator-tables", "simple-datatables", "list.js", "virtua",
        "@tanstack/react-table", "@tanstack/react-virtual", "macy", "masonry-layout",
        "muuri", "gridstack", "split.js", "split-grid", "allotment", "dockview-core",
        "flexlayout-react", "@panzoom/panzoom", "panzoom", "svg-pan-zoom", "zoomist",
        "clusterize.js", "packery", "golden-layout",
    ],
    "editors_richtext_flow_diagrams": [
        "@codemirror/state", "@codemirror/view", "@codemirror/language",
        "@codemirror/commands", "@codemirror/autocomplete", "@codemirror/search",
        "@lezer/common", "@lezer/lr", "@lezer/highlight",
        "slate", "slate-history", "slate-dom",
        "@tiptap/core", "@tiptap/extension-table", "@tiptap/extension-link",
        "lexical", "@lexical/rich-text", "@lexical/selection", "@lexical/history",
        "@lexical/table", "@lexical/list", "@lexical/utils",
        "prosemirror-commands", "prosemirror-history", "prosemirror-keymap",
        "prosemirror-inputrules", "prosemirror-schema-list", "prosemirror-tables",
        "prosemirror-gapcursor", "prosemirror-dropcursor", "prosemirror-menu",
        "@editorjs/editorjs", "trix", "pell", "codejar", "prism-code-editor",
        "@xyflow/system", "drawflow", "nomnoml", "roughjs", "rough-notation",
        "perfect-arrows", "quill",
    ],
    "canvas_svg_charts_dataviz": [
        "konva", "two.js", "zdog", "pts", "canvas-confetti", "signature_pad",
        "cropperjs", "html-to-image", "dom-to-image-more", "modern-screenshot",
        "qrcode", "jsbarcode", "@svgdotjs/svg.js", "vivus", "flubber", "polymorph-js",
        "frappe-charts", "chartist", "billboard.js", "@visx/shape", "@visx/scale",
        "@visx/axis", "@visx/brush", "@visx/zoom", "@visx/hierarchy", "@visx/tooltip",
        "@observablehq/plot", "leaflet", "sparkline", "recharts",
        "d3-scale", "d3-shape", "d3-axis", "d3-brush", "d3-zoom", "d3-selection",
        "d3-transition", "d3-interpolate", "d3-hierarchy", "d3-force", "d3-color",
        "d3-array", "d3-time", "d3-time-format", "d3-chord", "d3-sankey", "d3-hexbin",
    ],
    "animation_motion_gestures_carousels": [
        "motion-dom", "motion-utils", "@motionone/dom", "@motionone/animation",
        "@motionone/easing", "@react-spring/core", "@react-spring/web",
        "@react-spring/animated", "@react-spring/shared", "@formkit/auto-animate",
        "lenis", "rellax", "parallax-js", "aos", "scrollreveal", "scrollama",
        "@barba/core", "swup", "typed.js", "typeit", "splitting", "atropos",
        "vanilla-tilt", "@dnd-kit/core", "@dnd-kit/sortable", "@dnd-kit/utilities",
        "@dnd-kit/modifiers", "@atlaskit/pragmatic-drag-and-drop",
        "@use-gesture/core", "@use-gesture/vanilla", "@shopify/draggable",
        "swapy", "@neodrag/core", "keen-slider", "@splidejs/splide",
        "@glidejs/glide", "blaze-slider", "tiny-slider", "siema", "interactjs",
    ],
    "audio_video_media_browser": [
        "wavesurfer.js", "plyr", "standardized-audio-context", "crunker",
        "pizzicato", "tunajs", "audiomotion-analyzer", "webm-muxer", "mp4-muxer",
        "web-audio-beat-detector", "pitchy", "meyda", "soundfont-player",
        "tone", "music-tempo", "wav-decoder", "wav-encoder", "piano-chart",
    ],
    "workers_storage_browser_apis": [
        "comlink", "workerpool", "threads", "greenlet",
        "workbox-core", "workbox-routing", "workbox-strategies",
        "workbox-precaching", "workbox-expiration", "workbox-cacheable-response",
        "idb", "idb-keyval", "dexie", "localforage", "store2", "js-cookie",
        "universal-cookie", "broadcast-channel", "tab-election", "event-target-shim",
        "intersection-observer", "resize-observer-polyfill", "clipboard",
        "file-saver", "screenfull", "ua-parser-js", "bowser", "web-vitals",
        "perfume.js", "mitt", "reconnecting-websocket", "partysocket",
    ],
    "i18n_localization_formatting": [
        "@formatjs/intl", "@formatjs/icu-messageformat-parser",
        "@formatjs/intl-relativetimeformat", "@formatjs/intl-pluralrules",
        "@formatjs/intl-displaynames", "@lingui/core", "@intlify/core-base",
        "@intlify/message-compiler", "vue-i18n", "rosetta", "node-polyglot",
        "@fluent/bundle", "@fluent/syntax", "i18n-js", "messageformat",
        "make-plural", "numeral", "numbro", "dinero.js", "currency.js",
        "human-format", "pretty-bytes", "accounting",
    ],
    "css_in_js_styling_color": [
        "goober", "@twind/core", "tailwind-merge", "@emotion/css",
        "@emotion/serialize", "@emotion/sheet", "@emotion/cache", "@emotion/utils",
        "jss", "aphrodite", "fela", "@vanilla-extract/recipes",
        "@vanilla-extract/sprinkles", "@stitches/core", "styletron-engine-atomic",
        "styletron-standard", "style-to-object", "inline-style-parser",
        "css-to-react-native", "colord", "culori", "chroma-js", "color2k",
        "poline", "d3-hsv", "css-mediaquery", "polished",
    ],
    "accessibility_focus_modals_widgets": [
        "tabbable", "aria-hidden", "body-scroll-lock", "dom-focus-lock",
        "a11y-dialog", "micromodal", "tingle.js", "sweetalert2", "notyf",
        "toastify-js", "izitoast", "notie", "driver.js", "shepherd.js", "tippy.js",
        "aria-query", "dom-accessibility-api", "axobject-query", "hotkeys-js",
        "mousetrap", "tinykeys", "is-hotkey", "kbar",
        "@react-aria/focus", "@react-aria/interactions", "@react-aria/overlays",
        "@react-aria/dialog", "@react-aria/listbox", "@react-aria/menu",
        "@react-aria/combobox", "@react-aria/slider", "@react-aria/tabs",
        "@react-aria/dnd", "@react-stately/list", "@react-stately/selection",
        "@react-stately/overlays", "@react-stately/slider", "@react-stately/tabs",
    ],
}

# Supplementary browser/UI/framework npm registry search queries (used if needed)
NPM_UI_SEARCH_QUERIES: list[str] = [
    "web component reactive dom ui framework",
    "browser modal dialog tooltip popover accessibility",
    "canvas svg chart interactive dataviz",
    "drag and drop sortable gesture touch browser",
    "rich text editor markdown wysiwyg browser",
    "virtual scroll list data table grid ui",
    "css in js stylesheet theme tokens",
    "web audio synthesizer waveform player",
    "web worker indexeddb broadcast channel browser",
    "i18n localization messageformat plural browser",
    "animation spring tween scroll parallax",
    "router spa history navigation browser",
    "form validation datepicker slider mask ui",
    "aria focus trap keyboard shortcut a11y",
]


def pkg_slug(pkg_name: str) -> str:
    return re.sub(r"[^a-z0-9._-]+", "__", pkg_name.lower().lstrip("@"))


def pkg_scope_or_root(pkg_name: str) -> str:
    low = pkg_name.lower().strip()
    if low.startswith("@") and "/" in low:
        return low.split("/")[0]
    for pref in ("d3-", "prosemirror-", "workbox-", "react-", "vue-", "svelte-", "inferno-"):
        if low.startswith(pref):
            return pref.rstrip("-")
    return low


def load_strict_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    """Build unified zero-contamination blocklist from ALL v7 + bench-v2 + legacy sources."""
    exact: set[str] = set()
    repo_tails: set[str] = set()
    source_counts: dict[str, int] = {}

    def ingest_raw(entry: str) -> None:
        s = str(entry or "").strip().lower()
        if not s:
            return
        exact.add(s)
        if s.startswith("npm__"):
            unpref = s[5:]
            exact.add(unpref)
            if "__" in unpref:
                # e.g. npm__floating-ui__core -> @floating-ui/core & floating-ui__core
                parts = unpref.split("__", 1)
                exact.add(f"@{parts[0]}/{parts[1]}")
        elif s.startswith("webapp__"):
            # e.g. webapp__louislam__dockge__m1
            parts = s.split("__")
            if len(parts) >= 3:
                owner_repo = f"{parts[1]}__{parts[2]}"
                exact.add(owner_repo)
                exact.add(parts[2])
        elif "__" in s:
            tail = s.split("__")[-1]
            if len(tail) >= 4 and tail not in GENERIC_TAILS:
                repo_tails.add(tail)
            # Also handle scoped-style slug owner__name -> @owner/name
            parts = s.split("__", 1)
            exact.add(f"@{parts[0]}/{parts[1]}")
        if "/" in s:
            exact.add(pkg_slug(s))
            exact.add(f"npm__{pkg_slug(s)}")

    # 1. Legacy FORBIDDEN_REPOS
    for r in FORBIDDEN_REPOS:
        ingest_raw(r)
    source_counts["forbidden_legacy"] = len(FORBIDDEN_REPOS)

    # 2. .local/v7_existing_repos.txt
    c_v7_txt = 0
    if EXISTING_V7_TXT.is_file():
        for line in EXISTING_V7_TXT.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if s:
                ingest_raw(s)
                c_v7_txt += 1
    source_counts["v7_existing_repos_txt"] = c_v7_txt

    # 3. ALL repo fields in train_sft_v7.jsonl, train_rl_v7_disjoint.jsonl, dev.jsonl
    for fn in ("train_sft_v7.jsonl", "train_rl_v7_disjoint.jsonl", "dev.jsonl"):
        p = V7_DATASET_DIR / fn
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
                        ingest_raw(r)
        source_counts[fn] = len(seen_here)

    # 4. ALL packages in .local/sourcemedic-oss-wave7/corpus_manifest.json
    c_w7_manifest = 0
    if V7_WAVE7_MANIFEST.is_file():
        d = json.loads(V7_WAVE7_MANIFEST.read_text(encoding="utf-8"))
        for p_item in d.get("packages") or []:
            if not p_item.get("ok"):
                continue
            c_w7_manifest += 1
            for k in ("pkg", "slug", "repo"):
                if p_item.get(k):
                    ingest_raw(str(p_item[k]))
    source_counts["wave7_manifest_ok"] = c_w7_manifest

    # 5. ALL forbidden_train_repos & case sourceRepos in .local/bench-v2-corpus/manifest.json
    c_bench_v2 = 0
    if BENCH_V2_MANIFEST.is_file():
        m = json.loads(BENCH_V2_MANIFEST.read_text(encoding="utf-8"))
        b2_repos: set[str] = set()
        for r in m.get("forbidden_train_repos") or []:
            b2_repos.add(str(r).strip().lower())
            ingest_raw(str(r))
        for case in m.get("cases") or []:
            for k in ("sourceRepo", "domain", "family"):
                if case.get(k):
                    b2_repos.add(str(case[k]).strip().lower())
                    ingest_raw(str(case[k]))
        c_bench_v2 = len(b2_repos)
    source_counts["bench_v2_manifest"] = c_bench_v2

    return exact, repo_tails, source_counts


def is_excluded(pkg_name: str, exact: set[str], repo_tails: set[str]) -> bool:
    raw = pkg_name.strip().lower()
    if not raw or raw.startswith("@types/"):
        return True
    slug = pkg_slug(raw)
    npm_slug = f"npm__{slug}"
    unscoped = raw.split("/")[-1] if "/" in raw else raw

    for cand in (raw, slug, npm_slug):
        if cand in exact:
            return True
        for pref in FORBIDDEN_PREFIXES:
            if cand.startswith(pref):
                return True
        for sub in FORBIDDEN_SUBSTRINGS:
            if sub in cand:
                return True

    # For unscoped names: check exact and repo_tails (for scoped pkgs, only block unscoped if non-generic)
    if "/" not in raw:
        if unscoped in exact or unscoped in repo_tails:
            return True
    else:
        if unscoped not in GENERIC_TAILS and (unscoped in exact or unscoped in repo_tails):
            return True

    if raw in repo_tails or slug in repo_tails:
        return True
    return False


def fetch_npm_search(query: str, size: int = 60) -> list[str]:
    url = (
        "https://registry.npmjs.org/-/v1/search?"
        + urllib.parse.urlencode({
            "text": query,
            "size": size,
            "popularity": "0.55",
            "quality": "0.35",
            "maintenance": "0.10",
        })
    )
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "sourcemedic-oss-wave8"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        out = []
        for obj in data.get("objects") or []:
            pkg = obj.get("package") or {}
            name = pkg.get("name")
            if isinstance(name, str) and name:
                out.append(name)
        return out
    except Exception as exc:
        print(f"  WARN search '{query}': {exc}", flush=True)
        return []


def build_candidate_list(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 420,
    max_per_org: int = 8,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    # Round-robin across all 14 UI/browser/framework domains for balanced diversity
    domain_items = list(CURATED_UI_BY_DOMAIN.items())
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

    print(f"Curated zero-contamination UI/browser candidates: {len(candidates)}", flush=True)

    # Supplement with npm registry UI/browser search queries if pool is below min_candidates
    if len(candidates) < min_candidates:
        skip_tokens = (
            "eslint-plugin", "eslint-config", "babel-plugin", "babel-preset",
            "webpack-plugin", "rollup-plugin", "vite-plugin", "postcss-plugin",
            "loader", "-cli", "gulp-", "grunt-", "karma-", "jest-", "mocha-",
            "storybook", "prettier-plugin", "tslint", "tsconfig", "create-",
            "@types/", "playwright", "cypress", "puppeteer", "selenium",
        )
        for q in NPM_UI_SEARCH_QUERIES:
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
                candidates.append({"pkg": pkg, "domain": "npm_search_ui"})
                added += 1
            print(f"  Search '{q}' -> +{added} (total {len(candidates)})", flush=True)
            time.sleep(0.15)

    return candidates


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--target-ok", type=int, default=140, help="Stop after acquiring this many clean ok packages")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--min-candidates", type=int, default=420)
    ap.add_argument("--max-per-org", type=int, default=8)
    ap.add_argument("--discover-only", action="store_true")
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    exact, repo_tails, source_counts = load_strict_blocklist()
    print(f"Loaded strict blocklist: exact={len(exact)}, repo_tails={len(repo_tails)}, sources={source_counts}", flush=True)

    blocklist_path = args.out_dir / "blocklist_resolved.json"
    blocklist_payload = {
        "source_counts": source_counts,
        "exact_count": len(exact),
        "repo_tails_count": len(repo_tails),
        "forbidden_prefixes": list(FORBIDDEN_PREFIXES),
        "forbidden_substrings": list(FORBIDDEN_SUBSTRINGS),
        "generic_tails": sorted(GENERIC_TAILS),
        "exact": sorted(exact),
        "repo_tails": sorted(repo_tails),
    }
    blocklist_path.write_text(json.dumps(blocklist_payload, indent=2) + "\n", encoding="utf-8")

    candidates = build_candidate_list(
        exact=exact,
        repo_tails=repo_tails,
        min_candidates=args.min_candidates,
        max_per_org=args.max_per_org,
    )

    # Strict verification pass before handing off to bundler
    leaks = [c["pkg"] for c in candidates if is_excluded(c["pkg"], exact, repo_tails)]
    assert not leaks, f"EXCLUSION LEAK DETECTED: {leaks[:10]}"

    cand_path = args.out_dir / "candidates.json"
    cand_path.write_text(
        json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Saved {len(candidates)} verified zero-contamination UI/browser candidates to {cand_path}", flush=True)

    if args.discover_only:
        return

    cmd = [
        NODE_BIN,
        str(BUNDLER_SCRIPT),
        "--out-dir", str(args.out_dir),
        "--candidates-file", str(cand_path),
        "--blocklist-file", str(blocklist_path),
        "--max-packages", str(args.target_ok),
        "--concurrency", str(args.concurrency),
    ]
    print(f"Running Wave 8 bundler: {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
