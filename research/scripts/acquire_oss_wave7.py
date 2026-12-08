#!/usr/bin/env python3
"""Discover and acquire a brand-new wave (wave7) of 200+ real open-source JS/TS npm packages
into `.local/sourcemedic-oss-wave7/`.

Strictly guarantees ZERO overlap with `.local/v7_existing_repos.txt` (809 existing slugs)
and `FORBIDDEN_REPOS` / forbidden prefixes.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request

REPO_ROOT = Path(__file__).resolve().parents[2]
EXISTING_PATH = REPO_ROOT / ".local" / "v7_existing_repos.txt"
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-oss-wave7"
NODE_BIN = "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node"
BUNDLER_SCRIPT = REPO_ROOT / "research" / "scripts" / "acquire_oss_wave7_bundle.mjs"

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
}

FORBIDDEN_PREFIXES = ("dev-", "v2-")
FORBIDDEN_SUBSTRINGS = (
    "oral-history", "pottery", "crossword", "knitting",
    "planning", "timing", "history-map", "volunteer",
)

# High-quality, pure JS/TS curated seed packages across 14 diverse domains
CURATED_BY_DOMAIN: dict[str, list[str]] = {
    "parsers_ast_markdown": [
        "esprima", "espree", "cherow", "shift-parser", "shift-codegen", "escodegen",
        "estraverse", "escope", "eslint-scope", "recast", "ast-types",
        "remark-parse", "remark-stringify", "mdast-util-from-markdown", "mdast-util-to-markdown",
        "mdast-util-gfm", "hast-util-to-html", "hast-util-from-html", "unist-util-visit",
        "unist-util-select", "parse5", "htmlparser2", "domhandler", "domutils", "dom-serializer",
        "css-selector-parser", "postcss-selector-parser", "postcss-value-parser", "stylis",
        "nearley", "moo", "ohm-js", "parsimmon", "peggy", "jsep", "expr-eval", "filtrex",
        "node-sql-parser", "pgsql-ast-parser", "graphql-tag", "gql-query-builder",
        "showdown", "snarkdown", "turndown", "commonmark", "gray-matter", "front-matter",
        "vfile", "unified", "rehype-parse", "rehype-stringify", "hastscript",
        "es-module-lexer", "cjs-module-lexer", "mlly", "acorn-jsx", "acorn-loose",
    ],
    "math_linalg_stats_dsp": [
        "simple-statistics", "jstat", "ml-matrix", "ml-stat", "ml-pca", "ml-kmeans",
        "ml-knn", "ml-regression", "ml-fft", "ml-savitzky-golay", "fft.js", "dsp.js",
        "ndarray", "ndarray-ops", "ndarray-fft", "gl-vec3", "gl-mat4", "vec2",
        "numeric", "sylvester", "algebra.js", "nerdamer", "fraction.js", "quaternion",
        "polynomial", "big-integer", "bignum", "long", "int64-buffer", "ieee754",
        "seedrandom", "pure-rand", "prando", "alea", "mersenne-twister",
        "gaussian", "normal-distribution", "chi-squared", "ttest", "kalmanjs",
        "regression", "cubic-spline", "monotone-cubic-spline", "savitzky-golay",
        "bessel", "gamma", "erf", "lanczos-gamma", "fft-js", "fili",
        "matrix-js", "linear-solve", "cholesky", "qr-decomposition", "svd-js",
        "simplex-noise", "open-simplex-noise", "perlin-noise", "fast-simplex-noise",
    ],
    "geometry_svg_color_canvas": [
        "flatten-js", "victor", "sat", "detect-collisions", "martinez-polygon-clipping",
        "polygon-clipping", "polybooljs", "clipper-lib", "simplify-js", "robust-predicates",
        "delaunator", "polylabel", "kdbush", "flatbush", "grid-index", "quadtree-lib",
        "svg-path-parser", "svg-pathdata", "svgpath", "svg-arc-to-cubic-bezier", "path-data-polyfill",
        "points-on-path", "svg-path-properties", "svg-path-bounds", "svg-points",
        "perfect-freehand", "paper", "two.js", "konva", "fabric", "zdog", "pts",
        "tinycolor2", "color-convert", "color-parse", "color-rgba", "color-space",
        "color-blend", "color-diff", "color-name", "color-string", "polished",
        "wcag-contrast", "get-contrast-ratio", "apca-w3", "ciebase", "delta-e",
        "d3-path", "d3-polygon", "d3-quadtree", "d3-delaunay", "d3-contour",
        "poly-decomp", "poly2tri", "cdt2d", "convex-hull", "point-in-polygon",
        "line-intersect", "bentley-ottmann", "voronoi", "hull.js",
    ],
    "graph_tree_search_algorithms": [
        "graphlib", "dagre", "elkjs", "ngraph.graph", "ngraph.path", "ngraph.forcelayout",
        "pathfinding", "easystarjs", "a-star", "dijkstrajs", "toposort", "dependency-graph",
        "tarjan-graph", "cytoscape", "vis-data", "vis-network",
        "heap-js", "tinyqueue", "fastpriorityqueue", "mnemonist", "buckets-js",
        "datastructures-js", "@datastructures-js/priority-queue", "@datastructures-js/binary-search-tree",
        "@datastructures-js/trie", "@datastructures-js/graph", "@datastructures-js/heap",
        "avl", "splaytree", "functional-red-black-tree", "sorted-btree", "interval-tree-1d",
        "@flatten-js/interval-tree", "segment-tree", "fenwick-tree", "union-find", "disjoint-set",
        "trie-search", "radix-tree", "suffix-tree", "aho-corasick", "modern-ahocorasick",
        "fastest-levenshtein", "fast-levenshtein", "natural", "wink-bm25-text-search",
        "flexsearch", "fuzzysort", "fuzzysearch", "match-sorter", "uFuzzy", "@leeoniya/ufuzzy",
        "quick-lru", "mnemonist", "tiny-lru", "hashlru", "double-ended-queue", "denque",
    ],
    "date_time_calendar_cron": [
        "moment", "fecha", "tinydate", "dateformat", "pretty-ms", "parse-ms", "humanize-duration",
        "timeago.js", "javascript-time-ago", "relative-time-format", "intl-messageformat",
        "ical.js", "ics", "node-ical", "later", "bree", "cron-schedule", "cron-validate",
        "node-cron", "cron-converter", "prettycron", "cRonstrue", "parse-duration", "timestring",
        "duration-fns", "iso8601-duration", "tinyduration", "date-and-time", "calendar",
        "calendar-base", "hijri-date", "lunar-javascript", "suncalc", "astronomy-engine",
        "tz-lookup", "timezone-support", "date-fns-tz", "@date-fns/tz", "chrono",
        "workdays", "date-holidays-parser", "business-days", "js-joda", "@js-joda/core",
        "temporal-polyfill", "luxon-business-days",
    ],
    "state_machines_schedulers_queues": [
        "robot3", "javascript-state-machine", "machina", "stately", "fsm-as-promised",
        "tiny-emitter", "eventemitter3", "emittery", "nanoevents", "subscribable-event",
        "p-limit", "p-map", "p-all", "p-props", "p-settle", "p-timeout", "p-debounce",
        "p-throttle", "p-memoize", "p-waterfall", "p-series", "p-filter", "p-forever",
        "fastq", "better-queue", "promise-queue", "async-mutex", "async-sema",
        "limiter", "token-bucket", "rate-limiter-flexible", "opossum", "mollitia",
        "retry", "async-retry", "exponential-backoff", "backo2", "polly-js",
        "rxjs", "most", "@most/core", "xstream", "callbag-basics", "wonka", "flyd",
        "redux", "redux-thunk", "reselect", "nanostores", "effector", "mobx",
        "zustand", "overmind", "unistore", "storeon", "constate",
    ],
    "validation_schemas_forms": [
        "joi", "io-ts", "runtypes", "superstruct", "ow", "fastest-validator", "validator",
        "is-my-json-valid", "jsonschema", "jtd", "djv", "tv4", "z-schema",
        "vest", "indicative", "approvejs", "validate.js", "async-validator", "schema-inspector",
        "type-fest", "typia", "decoders", "banditypes", "myzod", "suretype", "sury",
        "typebox", "effect", "fp-ts", "neverthrow", "ts-results", "oxide.ts", "true-myth",
        "email-validator", "isemail", "iban", "credit-card-type", "card-validator",
        "libphonenumber-js", "awesome-phonenumber", "postcode-validator", "ssn-validator",
        "is-url", "valid-url", "normalize-url", "sanitize-html", "xss", "isomorphic-dompurify",
        "final-form", "formik", "felte", "conform", "@conform-to/dom",
    ],
    "tables_spreadsheets_csv_yaml_toml": [
        "csv-stringify", "csv-generate", "d3-dsv", "neat-csv", "fast-csv", "csvtojson",
        "tsv", "js-yaml", "toml", "@iarna/toml", "@ltd/j-toml", "toml-patch",
        "ini", "properties-reader", "dotenv", "hjson", "json5", "jsonc-parser",
        "comment-json", "strip-json-comments", "json-bigint", "lossless-json", "flatted",
        "circular-json", "serialize-javascript", "tosource", "jmespath", "jsonpath-plus",
        "jsonata", "jq-web", "object-path", "dot-prop", "dset", "dlv", "flat",
        "unflatten", "qs", "query-string", "fast-querystring", "form-urlencoded",
        "xml-js", "xmlbuilder2", "txml", "saxes", "sax", "xml2js", "he",
        "hyperformula", "formula-parser", "hot-formula-parser", "xlsx-calc",
        "read-excel-file", "write-excel-file", "arquero", "danfojs-node", "table",
        "@tanstack/table-core", "ag-grid-community",
    ],
    "crypto_compression_encoding_binary": [
        "tweetnacl", "tweetnacl-util", "@noble/curves", "@noble/ciphers", "@noble/secp256k1",
        "@noble/ed25519", "@scure/base", "@scure/bip32", "@scure/bip39",
        "js-sha256", "js-sha3", "js-sha512", "js-md5", "spark-md5", "hash.js",
        "xxhashjs", "murmurhash", "imurmurhash", "fnv-plus", "crc-32", "crc",
        "adler-32", "siphash", "highwayhash", "farmhash", "cityhash",
        "sjcl", "aes-js", "chacha20", "salsa20", "scrypt-js", "pbkdf2",
        "bcryptjs", "otplib", "otpauth", "speakeasy", "totp-generator",
        "lz4js", "snappyjs", "brotli", "uzip", "jszip", "client-zip", "minizlib",
        "inflate", "deflate-js", "zstd-codec", "lzwcompress", "huffman-javascript",
        "base64-js", "js-base64", "base32-encode", "base32-decode", "hi-base32",
        "bs58check", "bech32", "multibase", "multihash", "multiformats",
        "protobufjs", "pbf", "avsc", "msgpack-lite", "@msgpack/msgpack", "cbor",
        "ubjson", "bencode", "bser", "varint", "leb128", "bit-buffer", "smart-buffer",
        "binary-parser", "struct-fu", "jspack", "ieee754", "buffer",
        "ksuid", "cuid", "cuid2", "short-uuid", "hashids", "sqids", "xid-js", "flake-idgen",
    ],
    "audio_midi_graphics": [
        "midi-parser-js", "midi-file", "@tonejs/midi", "tonal", "@tonaljs/tonal",
        "teoria", "music-theory", "scribbletune", "abcjs", "soundfont-player",
        "wavefile", "wav-decoder", "wav-encoder", "audiobuffer-to-wav", "pcm-util",
        "pitchfinder", "pitchy", "meyda", "essentia.js", "web-audio-beat-detector",
        "music-tempo", "bpm-detective", "mp3tag.js", "music-metadata-browser",
        "three", "babylonjs", "twgl.js", "regl", "ogl", "pico-gl", "curtainsjs",
        "gl-matrix", "wgpu-matrix", "cuon-matrix", "earcut", "tess2",
        "pngjs", "upng-js", "fast-png", "jpeg-js", "omggif", "gifenc", "bmp-js",
        "ico-endec", "tiff", "utif", "exif-parser", "exifr", "image-size",
        "pixelmatch", "blurhash", "thumbhash", "quantize", "rgbquant", "neuquant-js",
        "stackblur-canvas", "smartcrop", "pica",
    ],
    "geo_gis_coordinates": [
        "geolib", "geodesy", "proj4", "mgrs", "pluscodes", "open-location-code",
        "ngeohash", "latlon-geohash", "s2-geometry", "quadkeytools", "sphericalmercator",
        "@mapbox/tilebelt", "@mapbox/geojson-rewind", "@mapbox/geojson-area",
        "@mapbox/polyline", "@mapbox/point-geometry", "@mapbox/whoots-js",
        "geojson-rbush", "geojson-vt", "supercluster", "kdbush", "geokdbush",
        "topojson-client", "topojson-server", "topojson-simplify",
        "wellknown", "wkx", "terraformer-wkt-parser", "shapefile", "fgb",
        "@turf/helpers", "@turf/distance", "@turf/bearing", "@turf/destination",
        "@turf/area", "@turf/bbox", "@turf/centroid", "@turf/buffer",
        "@turf/boolean-point-in-polygon", "@turf/simplify", "@turf/line-slice",
        "haversine", "haversine-distance", "vincenty", "great-circle",
        "geohash-poly", "suncalc", "geographiclib-geodesic",
    ],
    "url_routing_http_rpc": [
        "path-to-regexp", "find-my-way", "radix3", "rou3", "trouter", "regexparam",
        "url-pattern", "universal-router", "navigo", "page", "director", "crossroads",
        "url-parse", "whatwg-url", "uri-js", "urijs", "parseurl", "url-join", "urlcat",
        "tldts", "psl", "ipaddr.js", "ip-address", "cidr-tools", "netmask",
        "accepts", "negotiator", "media-typer", "mime-types", "mime-db", "mime",
        "etag", "fresh", "range-parser", "parse-link-header", "http-link-header",
        "cache-control-parser", "content-disposition", "forwarded", "proxy-addr",
        "set-cookie-parser", "tough-cookie", "cookiejar", "headers-polyfill",
        "json-rpc-2.0", "jayson", "rpc-websockets", "birpc", "trpc", "superagent",
        "redaxios", "wretch", "unfetch", "cross-fetch", "undici",
        "reconnecting-websocket", "partysocket", "sockjs-client", "stompjs",
        "mqtt-packet", "dns-packet", "http-parser-js",
    ],
    "reactive_dom_ui_utilities": [
        "mithril", "hyperapp", "reefjs", "petite-vue", "ultradom", "picodom", "superfine",
        "morphdom", "nanomorph", "idiomorph", "domdiff", "udomdiff", "uhtml", "lighterhtml",
        "htm", "vhtml", "hyperscript", "redom", "crel", "dom-helpers",
        "popper.js", "@popperjs/core", "tether", "tippy.js", "shepherd.js",
        "sortablejs", "dragula", "interactjs", "hammerjs", "zingtouch", "alloyfinger",
        "hotkeys-js", "mousetrap", "tinykeys", "keymaster", "keyboardjs", "is-hotkey",
        "scroll-into-view-if-needed", "smooth-scroll", "zenscroll", "lenis",
        "autosize", "cleave.js", "imask", "text-mask-core", "inputmask",
        "focus-visible", "ally.js", "inert-polyfill", "aria-query", "dom-accessibility-api",
        "classlist-polyfill", "cssesc", "escape-html", "unescape-html", "entities",
        "marked-highlight", "prismjs", "highlight.js", "shiki",
        "tanstack-virtual", "@tanstack/virtual-core", "clusterize.js",
    ],
    "compilers_templating_diffing": [
        "handlebars", "ejs", "nunjucks", "pug", "dot", "eta", "squirrelly", "twig",
        "hogan.js", "art-template", "plate", "velvet", "tempura", "mote", "vento",
        "diff-match-patch", "fast-diff", "myers-diff", "patience-diff", "jsondiffpatch",
        "microdiff", "deep-object-diff", "deep-diff", "rfc6902", "json-merge-patch",
        "immer-yjs", "automerge", "yjs", "lib0", "crdt", "ot.js", "quill-delta",
        "source-map", "source-map-js", "vlq", "sourcemap-codec", "@jridgewell/sourcemap-codec",
        "buble", "sucrase", "lebab", "cjs-to-es6", "es-abstract",
        "prettier", "js-beautify", "cssbeautify", "sql-formatter", "xml-formatter",
        "globby", "anymatch", "micromatch", "braces", "fill-range", "extglob", "nanomatch",
        "outmatch", "zepto", "glob-to-regexp", "wildcard-match", "matcher",
        "pluralize", "inflection", "humanize-string", "slugify", "limax", "transliteration",
        "deburr", "diacritics", "string-similarity", "didyoumean2", "metaphone", "double-metaphone",
        "soundex-code", "stemmer", "porter-stemmer", "snowball-stemmers",
        "word-wrap", "wrap-ansi", "strip-ansi", "ansi-styles", "kleur", "picocolors", "colorette",
        "cli-table3", "boxen", "string-width", "eastasianwidth", "graphemer", "runes",
    ],
}

# Supplementary npm search queries across all 14 domains (used if curated pool needs backup)
NPM_SEARCH_QUERIES: list[str] = [
    "ast parser lexer tokenizer",
    "markdown parser renderer",
    "linear algebra matrix statistics fft",
    "geometry polygon bezier svg path",
    "color space convert contrast palette",
    "graph algorithm dijkstra tree trie",
    "priority queue heap bloom btree",
    "date calendar cron duration timezone",
    "state machine finite automaton scheduler queue",
    "schema validator form sanitizer",
    "csv yaml toml ini xml parser",
    "crypto hash cipher compression encoding binary",
    "midi audio music theory wav pcm",
    "geojson gis coordinates projection geohash",
    "url router http header cookie mime rpc",
    "virtual dom diff morph reactive signal",
    "template engine diff patch source map formatter",
    "fuzzy search levenshtein stemmer",
    "spreadsheet formula expression evaluator",
    "noise simplex perlin interpolation spline",
]


def pkg_slug(pkg_name: str) -> str:
    return re.sub(r"[^a-z0-9._-]+", "__", pkg_name.lower().lstrip("@"))


def load_exclusion_sets() -> tuple[set[str], set[str]]:
    exact: set[str] = set()
    repo_tails: set[str] = set()

    for r in FORBIDDEN_REPOS:
        rl = r.lower().strip()
        exact.add(rl)
        if "__" in rl:
            repo_tails.add(rl.split("__")[-1])

    if EXISTING_PATH.is_file():
        for line in EXISTING_PATH.read_text(encoding="utf-8").splitlines():
            s = line.strip().lower()
            if not s:
                continue
            exact.add(s)
            if s.startswith("npm__"):
                exact.add(s[5:])
            elif "__" in s:
                tail = s.split("__")[-1]
                # Avoid blocking generic single words like 'core' or 'dom' from scoped npm packages,
                # while still blocking exact repo tails of GitHub repos (>= 4 chars and not generic)
                if len(tail) >= 4 and tail not in {"core", "dom", "utils", "common", "types", "client", "server", "shared", "base", "node", "web", "app", "cli", "lib", "api"}:
                    repo_tails.add(tail)
    return exact, repo_tails


def is_excluded(pkg_name: str, exact: set[str], repo_tails: set[str]) -> bool:
    raw = pkg_name.strip().lower()
    if not raw or raw.startswith("@types/"):
        return True
    slug = pkg_slug(raw)
    npm_slug = f"npm__{slug}"
    unscoped = raw.split("/")[-1]

    for cand in (raw, slug, npm_slug, unscoped):
        if cand in exact:
            return True
        for pref in FORBIDDEN_PREFIXES:
            if cand.startswith(pref):
                return True
        for sub in FORBIDDEN_SUBSTRINGS:
            if sub in cand:
                return True

    # Also check GitHub repo tail matches on unscoped/raw/slug
    if raw in repo_tails or slug in repo_tails or unscoped in repo_tails:
        return True
    return False


def fetch_npm_search(query: str, size: int = 80) -> list[str]:
    url = (
        "https://registry.npmjs.org/-/v1/search?"
        + urllib.parse.urlencode({"text": query, "size": size, "popularity": "0.55", "quality": "0.35", "maintenance": "0.10"})
    )
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "sourcemedic-oss-wave7"})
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


def build_candidate_list(min_candidates: int = 650) -> list[str]:
    exact, repo_tails = load_exclusion_sets()
    seen: set[str] = set()
    candidates: list[str] = []

    # Round-robin across curated domains so every domain is evenly represented!
    domain_lists = [list(v) for v in CURATED_BY_DOMAIN.values()]
    max_len = max(len(v) for v in domain_lists)
    for i in range(max_len):
        for lst in domain_lists:
            if i >= len(lst):
                continue
            pkg = lst[i].strip()
            pl = pkg.lower()
            if pl in seen or is_excluded(pkg, exact, repo_tails):
                continue
            seen.add(pl)
            candidates.append(pkg)

    print(f"Curated non-overlapping candidates: {len(candidates)}", flush=True)

    # Supplement with npm registry search queries across domains if needed
    if len(candidates) < min_candidates:
        for q in NPM_SEARCH_QUERIES:
            if len(candidates) >= min_candidates:
                break
            found = fetch_npm_search(q, size=60)
            added = 0
            for pkg in found:
                pl = pkg.lower()
                if pl in seen or is_excluded(pkg, exact, repo_tails):
                    continue
                # Skip obvious CLI/plugin/eslint/babel-plugin/webpack-loader/types packages
                if any(tok in pl for tok in (
                    "eslint-plugin", "eslint-config", "babel-plugin", "babel-preset",
                    "webpack-plugin", "rollup-plugin", "vite-plugin", "postcss-plugin",
                    "loader", "-cli", "gulp-", "grunt-", "karma-", "jest-", "mocha-",
                    "storybook", "prettier-plugin", "tslint", "tsconfig", "polyglot",
                )):
                    continue
                seen.add(pl)
                candidates.append(pkg)
                added += 1
            print(f"  Search '{q}' -> +{added} (total {len(candidates)})", flush=True)
            time.sleep(0.15)

    return candidates


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--target-ok", type=int, default=240, help="Stop after acquiring this many clean ok packages")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--min-candidates", type=int, default=650)
    ap.add_argument("--discover-only", action="store_true")
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    candidates = build_candidate_list(min_candidates=args.min_candidates)

    # Final strict verification pass against v7_existing_repos.txt and FORBIDDEN_REPOS
    exact, repo_tails = load_exclusion_sets()
    leaks = [p for p in candidates if is_excluded(p, exact, repo_tails)]
    assert not leaks, f"EXCLUSION LEAK DETECTED: {leaks[:10]}"

    cand_path = args.out_dir / "candidates.json"
    cand_path.write_text(json.dumps({"count": len(candidates), "packages": candidates}, indent=2) + "\n", encoding="utf-8")
    print(f"Saved {len(candidates)} verified non-overlapping candidates to {cand_path}", flush=True)

    if args.discover_only:
        return

    cmd = [
        NODE_BIN,
        str(BUNDLER_SCRIPT),
        "--out-dir", str(args.out_dir),
        "--candidates-file", str(cand_path),
        "--existing-repos-file", str(EXISTING_PATH),
        "--max-packages", str(args.target_ok),
        "--concurrency", str(args.concurrency),
    ]
    print(f"Running bundler: {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
