#!/usr/bin/env python3
"""Acquire a strictly zero-contamination Wave 15 OSS npm corpus into `.local/sourcemedic-wave15-oss/`
focused specifically on Athelas-26B's two highest-leverage remaining gaps:
  1. Class-heavy & stateful JS/TS libraries rich in internal properties for `closure_advanced` & `terser_mangle_props`
     (state machines, query engines, layout engines, parsers, audio/graphics, schedulers, editors, stores, protocols).
  2. Multi-file real OSS packages for Phase-1 `oss_wave` Module Architect (directory/file naming + splits/merges).

Zero-contamination blocklist is a strict superset of Waves 1..12 + Architect eval + Bench-v2 + Wide Bench + Chrome v0.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import subprocess
import sys
import time

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from acquire_oss_wave8 import (  # noqa: E402
    BUNDLER_SCRIPT,
    fetch_npm_search,
    is_excluded,
    pkg_scope_or_root,
)
NODE_BIN = shutil.which("node") or "node"
from acquire_spa_wave12 import load_wave12_blocklist  # noqa: E402

OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave15-oss"

CURATED_WAVE15_BY_DOMAIN: dict[str, list[str]] = {
    "stateful_classes_engines": [
        "xstate", "@xstate/store", "robot3", "machina", "javascript-state-machine", "typestate",
        "immer", "mutative", "struct", "superstruct", "valibot", "arktype", "typebox", "@sinclair/typebox",
        "yup", "joi", "ajv", "io-ts", "runtypes", "myzod", "banditypes", "decoders",
        "dexie", "rxdb", "pouchdb-core", "lokijs", "nedb", "alasql", "sift", "mingo", "taffydb",
        "kysely", "drizzle-orm", "knex", "squel", "sql-bricks", "pg-mem",
        "codemirror", "@codemirror/state", "@codemirror/view", "@codemirror/language",
        "prosemirror-state", "prosemirror-model", "prosemirror-transform", "prosemirror-view",
        "slate", "lexical", "quill", "tiptap", "@tiptap/core", "y-protocols", "automerge", "loro-crdt",
    ],
    "parsers_compilers_ast": [
        "cheerio", "htmlparser2", "parse5", "posthtml-parser", "css-tree", "postcss", "lightningcss",
        "nearley", "chevrotain", "peggy", "ohm-js", "moo", "jsep", "expr-eval", "filtrex", "math-expression-evaluator",
        "marked", "markdown-it", "remark-parse", "micromark", "showdown", "snarkdown", "turndown",
        "js-yaml", "yaml", "@iarna/toml", "smol-toml", "ini", "dotenv", "json5", "jsonc-parser", "hjson",
        "handlebars", "mustache", "ejs", "nunjucks", "eta", "squirrelly", "liquidjs", "twig",
        "acorn", "meriyah", "cherow", "esprima", "recast", "astring", "escodegen", "estraverse",
        "graphql", "graphql-tag", "jsonpath-plus", "jmespath", "jq-web", "jsonata",
    ],
    "graphics_layout_physics_sim": [
        "dagre", "dagre-d3", "yoga-layout", "taffy-layout", "colac", "webcola", "cytoscape", "sigma",
        "vis-network", "vis-timeline", "vis-data", "gantt-task-react", "frappe-gantt",
        "three", "babylonjs", "playcanvas", "cannon-es", "rapier2d", "verlet-js", "p2",
        "konva", "leafer-ui", "zrender", "echarts", "chart.js", "uplot", "lightweight-charts", "recharts",
        "leaflet", "mapbox-gl", "maplibre-gl", "ol", "deck.gl", "turf", "@turf/turf", "kinks", "jsts",
        "pdf-lib", "pdfkit", "jspdf", "docx", "exceljs", "xlsx", "jszip", "fflate", "tar-stream",
    ],
    "protocols_scheduling_net_crypto": [
        "ws", "socket.io-parser", "engine.io-parser", "mqtt-packet", "stompjs", "amqp-connection-manager",
        "jose", "jsonwebtoken", "tweetnacl", "noble-curves", "@noble/hashes", "@noble/ciphers", "@noble/ed25519",
        "otpauth", "otplib", "speakeasy", "qrcode", "jsqr", "bwip-js", "barcode-detector",
        "rrule", "croner", "node-schedule", "ical-generator", "vcalendar", "vcard-parser",
        "lru-cache", "quick-lru", "mnemonist", "data-structure-typed", "buckets-js", "typescript-collections",
        "immutable", "mori", "seamless-immutable", "tiny-invariant", "neverthrow", "oxide.ts", "effect",
    ],
}

NPM_WAVE15_SEARCH_QUERIES = [
    "typescript class state machine scheduler engine",
    "ast parser lexer compiler expression evaluator",
    "canvas svg layout graph geometry collision physics",
    "reactive store query cache index database",
    "protocol encoder decoder binary packet parser",
    "calendar recurrence timeline chart widget",
]


def load_wave15_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    exact, repo_tails, source_counts = load_wave12_blocklist()
    # Add ALL Wave 12 OSS + SPA + Architect eval + v13/v14 repos so Wave 15 has 0% overlap!
    extra_dirs = [
        REPO_ROOT / ".local" / "sourcemedic-wave12-oss",
        REPO_ROOT / ".local" / "sourcemedic-wave12-spas",
        REPO_ROOT / ".local" / "sourcemedic-architect-oss",
    ]
    added = 0
    for d in extra_dirs:
        mp = d / "corpus_manifest.json"
        if mp.exists():
            data = json.loads(mp.read_text(encoding="utf-8"))
            for p in data.get("packages", []):
                for key in (p.get("pkg"), p.get("slug"), p.get("repo")):
                    if key:
                        s = str(key).lower().strip()
                        exact.add(s)
                        if "/" in s:
                            repo_tails.add(s.split("/")[-1])
                        added += 1
        elif d.exists():
            for child in d.iterdir():
                if child.is_dir():
                    exact.add(child.name.lower())
                    added += 1

    # Also block all repos in Architect train/eval jsonls and Bench-v2/Wide-Bench
    for jp in [
        REPO_ROOT / ".local" / "sourcemedic-architect-v1" / "eval_architect.jsonl",
        REPO_ROOT / ".local" / "sourcemedic-architect-v1" / "train_sft.jsonl",
        REPO_ROOT / ".local" / "sourcemedic-architect-v1" / "train_rl.jsonl",
        REPO_ROOT / ".local" / "sourcemedic-v13c-architect-sft" / "train.jsonl",
        REPO_ROOT / ".local" / "sourcemedic-v14e-surgical-sft" / "train.jsonl",
    ]:
        if not jp.exists():
            continue
        with jp.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                repo = str(r.get("repo") or "").lower().strip()
                if repo:
                    exact.add(repo)
                    clean = repo.replace("npm__", "").replace("__", "/")
                    exact.add(clean)
                    if "/" in clean:
                        repo_tails.add(clean.split("/")[-1])
                    added += 1
    source_counts["wave12_to_14_and_architect"] = added
    return exact, repo_tails, source_counts


def build_wave15_candidates(
    exact: set[str],
    repo_tails: set[str],
    min_candidates: int = 240,
    max_per_org: int = 8,
) -> list[dict[str, str]]:
    seen: set[str] = set()
    org_counts: Counter[str] = Counter()
    candidates: list[dict[str, str]] = []

    def _allowed(pkg: str) -> bool:
        pl = pkg.lower().strip()
        if pl in seen or is_excluded(pkg, exact, repo_tails):
            return False
        if "/" in pl:
            tail = pl.split("/")[-1]
            if tail in exact or tail in repo_tails:
                return False
        return True

    domain_items = list(CURATED_WAVE15_BY_DOMAIN.items())
    max_len = max(len(v) for _, v in domain_items)
    for i in range(max_len):
        for domain, lst in domain_items:
            if i >= len(lst):
                continue
            pkg = lst[i].strip()
            pl = pkg.lower()
            if not _allowed(pkg):
                continue
            org = pkg_scope_or_root(pkg)
            if org_counts[org] >= max_per_org:
                continue
            seen.add(pl)
            org_counts[org] += 1
            candidates.append({"pkg": pkg, "domain": domain})

    print(f"Curated zero-contamination Wave 15 candidates: {len(candidates)}", flush=True)

    skip_tokens = ("@types/", "eslint", "prettier", "babel-plugin", "webpack-plugin", "vite-plugin", "rollup-plugin", "cli", "create-", "starter", "boilerplate")
    if len(candidates) < min_candidates:
        for q in NPM_WAVE15_SEARCH_QUERIES:
            if len(candidates) >= min_candidates:
                break
            found = fetch_npm_search(q, size=45)
            added = 0
            for pkg in found:
                pl = pkg.lower()
                if not _allowed(pkg):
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
    ap.add_argument("--max-packages", type=int, default=75)
    ap.add_argument("--min-candidates", type=int, default=240)
    ap.add_argument("--concurrency", type=int, default=2)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    exact, repo_tails, source_counts = load_wave15_blocklist()
    print(
        f"Loaded Wave 15 zero-contamination blocklist: {len(exact)} exact entries, "
        f"{len(repo_tails)} repo tails",
        flush=True,
    )
    candidates = build_wave15_candidates(exact, repo_tails, min_candidates=args.min_candidates)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    cand_path = args.out_dir / "candidates.json"
    block_path = args.out_dir / "blocklist.json"
    cand_path.write_text(json.dumps({"count": len(candidates), "candidates": candidates}, indent=2) + "\n", encoding="utf-8")
    block_path.write_text(json.dumps({"exact": sorted(exact), "repo_tails": sorted(repo_tails)}, indent=2) + "\n", encoding="utf-8")

    dom_counts = Counter(c["domain"] for c in candidates)
    print(f"Prepared {len(candidates)} Wave 15 candidates -> {cand_path}", flush=True)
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
