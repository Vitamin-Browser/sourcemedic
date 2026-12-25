#!/usr/bin/env python3
"""Discover ~380 strictly unseen, zero-eval-contamination MIT/Apache-2.0/BSD/ISC GitHub repos
for Athelas Arch Wave-88 Clean High-Validity RL + SFT Anchor Dataset (`.local/sourcemedic-wave88-arch/`).

Target candidate mix (strictly ZERO `__sm_all` barrels — every repo verified to have real entry points
and >= 2 code subdirs!):
  - ~45-50% Real Vite/React/Vue/Svelte SPAs (with real `index.html` + `src/` entry + >= 2 subdirs)
  - ~30%    TS-authored multi-dir OSS libraries (headless UI, state machines, hooks, routers,
            parsers, stores, compilers, validators — compiled cleanly to `.js` with `ext='.js'`)
  - ~20-25% Plain-JS multi-dir OSS libraries/apps (`esbuild`, `esbuild_terser`, `webpack5`)

Strictly disjoint from:
  - All 4 held-out eval corpora (`eval_architect.jsonl`, `Bench-v2`, `Wide Bench`, `Chrome v0`)
  - `.local/seen_r64_ledger.json` (read-only)
  - ALL prior wave repos in `.local/sourcemedic-*`, `.local/wave*`, `.local/oss-wave-*`, `W38_DEFAULT_REPOS`
"""
from __future__ import annotations

import argparse
import base64
from collections import Counter
import json
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

REPO_ROOT = Path("/home/werg/sourcemedic")
OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave88-arch"
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

import r64_seen_ledger as r64  # noqa: E402
from build_wave38_vite_spa import DEFAULT_REPOS as W38_DEFAULT_REPOS  # noqa: E402

ALLOWED_LICENSES = {"mit", "apache-2.0", "bsd-3-clause", "bsd-2-clause", "isc"}

BAD_NAME_RE = re.compile(
    r"(?:starter|template|boilerplate|example|demo|tutorial|awesome|course|learn|workshop|"
    r"portfolio|resume|cv|blog|docs|website|homepage|landing|hello[-_]?world|"
    r"vite[-_]?plugin|webpack[-_]?plugin|rollup[-_]?plugin|babel[-_]?plugin|eslint|"
    r"prettier|create[-_]|shadcn[-_]?ui$|^vite$|^rollup$|^esbuild$|^terser$|"
    r"interview|leetcode|algorithms[-_]?js|cheatsheet|notes|dotfiles|configs?|"
    r"mirror|fork|clone[-_]|backup|zag[-_]?js|dexie|twind|vanilla[-_]?extract|tanstack[-_]?virtual)",
    re.I,
)

BAD_DESC_RE = re.compile(
    r"\b(starter|template|boilerplate|awesome list|curated list|tutorial|course|interview|cheatsheet|dotfiles|homework|mirror of|fork of)\b",
    re.I,
)

SKIP_SUBDIRS = {
    "__tests__", "__mocks__", "test", "tests", "spec", "specs", "fixtures", "mocks",
    "docs", "examples", "demo", "bench", "benchmarks", "types", "@types", "assets",
    "styles", "css", "scss", "images", "img", "icons", "fonts", "static", "public",
    "locales", "i18n", ".github", "node_modules", "dist", "build", "pkg", "package", "work", "tmp",
    "stories", "storybook", "e2e", "cypress", "playwright", "migrations", "prisma", "docker",
}

SPA_ENTRY_FILES = {
    "main.tsx", "main.ts", "main.jsx", "main.js",
    "index.tsx", "index.ts", "index.jsx", "index.js",
    "app.tsx", "app.jsx", "app.ts", "app.js",
}
LIB_TS_ENTRY_FILES = {"index.ts", "index.tsx", "main.ts", "mod.ts"}
LIB_JS_ENTRY_FILES = {"index.js", "index.mjs", "index.jsx", "main.js", "main.mjs", "app.js"}


def _add_repo_variants(toks: set[str], raw: str) -> None:
    s = str(raw or "").strip()
    if not s:
        return
    toks |= r64._expand_token_variants(s)
    if "/" in s:
        owner, name = s.lower().split("/", 1)
        for cand in (name, f"{owner}__{name}", f"{owner}-{name}"):
            toks |= r64._expand_token_variants(cand)


def load_all_seen_tokens(ledger: dict[str, Any]) -> set[str]:
    toks: set[str] = set()
    for k in (ledger.get("item_keys") or {}):
        repo = k.split("|")[0]
        if repo:
            _add_repo_variants(toks, repo)

    for r in W38_DEFAULT_REPOS:
        _add_repo_variants(toks, r["full_name"])

    local_dir = REPO_ROOT / ".local"
    seen_dirs: set[Path] = set()
    for pat in ("sourcemedic-*", "wave*"):
        for wdir in sorted(local_dir.glob(pat)):
            if not wdir.is_dir() or wdir.name == OUT_DIR.name or wdir in seen_dirs:
                continue
            seen_dirs.add(wdir)
            for fp in wdir.glob("*.jsonl"):
                if fp.name.startswith("raw_"):
                    continue
                try:
                    with fp.open("r", encoding="utf-8") as fh:
                        for line in fh:
                            if not line.strip():
                                continue
                            try:
                                row = json.loads(line)
                            except Exception:
                                continue
                            for k in ("repo", "source_repo"):
                                if row.get(k):
                                    _add_repo_variants(toks, str(row[k]))
                except Exception:
                    pass
            for dp in wdir.glob("*repos*.json"):
                if dp.is_file():
                    try:
                        d = json.loads(dp.read_text(encoding="utf-8"))
                        for lst_k in ("vite_repos", "prop_repos", "webapp_terser_repos", "mp_repos", "arch_repos", "repos"):
                            for it in d.get(lst_k) or []:
                                if isinstance(it, dict) and it.get("full_name"):
                                    _add_repo_variants(toks, it["full_name"])
                                elif isinstance(it, str):
                                    _add_repo_variants(toks, it)
                    except Exception:
                        pass
            for mp_name in ("corpus_manifest.json", "manifest.json"):
                mp = wdir / mp_name
                if mp.is_file():
                    try:
                        man = json.loads(mp.read_text(encoding="utf-8"))
                        for p in man.get("packages") or []:
                            for k in ("pkg", "slug", "repo"):
                                if isinstance(p, dict) and p.get(k):
                                    _add_repo_variants(toks, str(p[k]))
                        for r in man.get("repos") or []:
                            if isinstance(r, str):
                                _add_repo_variants(toks, r)
                            elif isinstance(r, dict) and r.get("full_name"):
                                _add_repo_variants(toks, str(r["full_name"]))
                    except Exception:
                        pass

    for w in ("oss-wave-v1", "oss-wave-v2", "oss-wave-v3", "oss-wave-v4"):
        d = local_dir / w / "apps"
        if d.is_dir():
            for ch in d.iterdir():
                if ch.is_dir():
                    _add_repo_variants(toks, ch.name)
    return toks


def is_repo_strictly_fresh(
    full_name: str,
    eval_forbidden: dict[str, Any],
    seen_tokens: set[str],
) -> tuple[bool, str]:
    if "/" not in full_name:
        return False, "bad_name"
    owner, name = full_name.lower().split("/", 1)
    if len(name) < 3:
        return False, "too_short"
    for cand in (
        full_name,
        name,
        f"{owner}__{name}",
        f"{owner}-{name}",
        f"w88arch__{owner}__{name}",
    ):
        toks = r64._expand_token_variants(cand)
        ev_hit = toks & eval_forbidden["exact_tokens"]
        if ev_hit:
            return False, f"eval_exact:{sorted(ev_hit)[0]}"
        seen_hit = toks & seen_tokens
        if seen_hit:
            return False, f"seen_ledger:{sorted(seen_hit)[0]}"
        for t in toks:
            norm = t.replace("__", "-").replace("_", "-")
            if len(norm) >= 5:
                for sub in eval_forbidden["substring_tokens"]:
                    if norm == sub or f"-{sub}-" in f"-{norm}-":
                        return False, f"eval_sub:{sub}"
    return True, "ok"


_GH_TOKEN: str | None = None


def _get_gh_token() -> str:
    global _GH_TOKEN
    if _GH_TOKEN is None:
        _GH_TOKEN = subprocess.check_output(["gh", "auth", "token"], text=True, timeout=10).strip()
    return _GH_TOKEN


def gh_api(endpoint: str) -> Any:
    url = f"https://api.github.com/{endpoint.lstrip('/')}"
    headers = {
        "Authorization": f"Bearer {_get_gh_token()}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "sourcemedic-wave88-arch-discovery",
    }
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8", errors="ignore"))
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                wait_s = 15 * (attempt + 1)
                print(f"  [rate-limit {e.code}] sleeping {wait_s}s for {endpoint[:60]}...", flush=True)
                time.sleep(wait_s)
                continue
            if e.code in (404, 422):
                return None
            time.sleep(1.0)
        except Exception:
            time.sleep(1.0)
    return None


def search_repos(query: str, per_page: int = 100, pages: int = 1, sort: str = "updated", start_page: int = 1) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for page in range(start_page, min(11, start_page + pages)):
        q = urllib.parse.quote(query, safe="")
        data = gh_api(f"search/repositories?q={q}&sort={sort}&order=desc&per_page={per_page}&page={page}")
        if not isinstance(data, dict):
            break
        items = data.get("items") or []
        out.extend(items)
        if len(items) < per_page:
            break
        time.sleep(2.1)
    return out


def _passes_lineage(it: dict[str, Any]) -> bool:
    if it.get("fork") or it.get("archived") or it.get("disabled") or it.get("is_template"):
        return False
    return True


def inspect_repo_real_entry(full_name: str, bucket: str) -> dict[str, Any] | None:
    """Inspect a GitHub repo and verify it has a REAL entry file (no synthetic barrel needed!)
    and >= 2 real code subdirectories.

    bucket in {'spa', 'ts_lib', 'js_lib'}
    """
    root_items = gh_api(f"repos/{full_name}/contents")
    if not isinstance(root_items, list):
        return None
    names = {str(it.get("name")): it.get("type") for it in root_items if isinstance(it, dict)}
    if "package.json" not in names:
        return None
    if any(x in names for x in ("next.config.js", "next.config.mjs", "next.config.ts", "nuxt.config.ts", "nuxt.config.js", "angular.json", "astro.config.mjs", "astro.config.ts")):
        return None

    has_vite = any(f"vite.config.{ext}" in names for ext in ("ts", "js", "mjs", "mts", "cjs"))
    has_html = "index.html" in names
    has_tsconfig = "tsconfig.json" in names
    is_spa = has_vite or has_html

    if bucket == "spa":
        if not (has_html and (has_vite or names.get("src") == "dir")):
            return None
        dirs_to_check = ("src",)
    elif bucket == "ts_lib":
        if is_spa or not has_tsconfig:
            return None
        dirs_to_check = ("src", "lib", "source")
    else:  # js_lib
        if is_spa or has_tsconfig:
            return None
        dirs_to_check = ("src", "lib", "source", ".")

    for d in dirs_to_check:
        if d == ".":
            sub_items = root_items
        else:
            if names.get(d) != "dir":
                continue
            sub_items = gh_api(f"repos/{full_name}/contents/{d}")
            if not isinstance(sub_items, list):
                continue

        code_dirs = [
            str(it.get("name"))
            for it in sub_items
            if isinstance(it, dict)
            and it.get("type") == "dir"
            and str(it.get("name") or "").lower() not in SKIP_SUBDIRS
            and not str(it.get("name") or "").startswith(".")
        ]
        if len(code_dirs) < 2:
            continue

        code_files = [
            str(it.get("name"))
            for it in sub_items
            if isinstance(it, dict)
            and it.get("type") == "file"
            and re.search(r"\.(?:ts|tsx|js|jsx|mjs)$", str(it.get("name") or ""))
            and not str(it.get("name") or "").endswith(".d.ts")
            and not re.search(r"(?:vite|webpack|rollup|eslint|jest|vitest|babel|postcss|tailwind|prettier)\.config\.", str(it.get("name") or ""), re.I)
        ]
        lower_files = {f.lower(): f for f in code_files}

        if bucket == "spa":
            real_entries = [lower_files[k] for k in SPA_ENTRY_FILES if k in lower_files]
            if not real_entries:
                continue
        elif bucket == "ts_lib":
            ts_files = [f for f in code_files if re.search(r"\.(?:ts|tsx)$", f)]
            real_entries = [lower_files[k] for k in LIB_TS_ENTRY_FILES if k in lower_files]
            if not ts_files or not real_entries:
                continue
        else:  # js_lib
            ts_files = [f for f in code_files if re.search(r"\.(?:ts|tsx)$", f)]
            if ts_files:
                continue
            js_files = [f for f in code_files if re.search(r"\.(?:js|jsx|mjs)$", f)]
            real_entries = [lower_files[k] for k in LIB_JS_ENTRY_FILES if k in lower_files]
            if not js_files or not real_entries:
                continue

        # Also inspect package.json quickly for SPAs to skip workspace monorepos / SvelteKit / SSR frameworks
        fw = "oss"
        if bucket == "spa":
            pkg_obj = gh_api(f"repos/{full_name}/contents/package.json")
            if isinstance(pkg_obj, dict) and pkg_obj.get("content"):
                try:
                    pj = json.loads(base64.b64decode(pkg_obj["content"]).decode("utf-8", errors="ignore"))
                    deps = {**(pj.get("dependencies") or {}), **(pj.get("devDependencies") or {})}
                    if any(k in deps for k in ("@sveltejs/kit", "nuxt", "next", "astro", "vitepress", "docusaurus", "@remix-run/react")):
                        return None
                    if pj.get("workspaces") or any(str(v).startswith("workspace:") for v in deps.values()):
                        return None
                    if "react" in deps or "react-dom" in deps or "preact" in deps:
                        fw = "react"
                    elif "vue" in deps:
                        fw = "vue"
                    elif "svelte" in deps:
                        fw = "svelte"
                    elif "solid-js" in deps:
                        fw = "solid"
                    else:
                        fw = "vanilla-spa"
                except Exception:
                    fw = "spa"

        return {
            "full_name": full_name,
            "bucket": bucket,
            "arch_kind": "spa" if bucket == "spa" else ("ts_pkg_js_bundle" if bucket == "ts_lib" else "plain_js_oss"),
            "framework": fw,
            "src_dir": d,
            "subdirs": code_dirs[:12],
            "subdir_count": len(code_dirs),
            "entry_files": real_entries[:6],
            "has_vite_config": has_vite,
            "has_index_html": has_html,
            "has_tsconfig": has_tsconfig,
            "ts_authored": bool(bucket == "ts_lib" or has_tsconfig),
        }
    return None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--target-spa", type=int, default=175)
    ap.add_argument("--target-ts", type=int, default=120)
    ap.add_argument("--target-js", type=int, default=95)
    ap.add_argument("--out", type=Path, default=OUT_DIR / "discovered_repos.json")
    args = ap.parse_args()

    args.out.parent.mkdir(parents=True, exist_ok=True)
    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()
    seen_tokens = load_all_seen_tokens(ledger)

    selected: list[dict[str, Any]] = []
    all_picked_lower: set[str] = set()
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
                _add_repo_variants(seen_tokens, fn)
                bucket_counts[str(r.get("bucket") or "unknown")] += 1
                domain_counts[str(r.get("domain") or "prev")] += 1
                owner_counts[fn.split("/", 1)[0].lower()] += 1

    print(
        f"[w88-disc] eval_forbidden={len(eval_forbidden['exact_tokens'])} "
        f"seen_tokens={len(seen_tokens)} existing={len(selected)} ({dict(bucket_counts)})",
        flush=True,
    )

    # Crisp non-overlapping queries (no bare OR chains; distinct topics, keywords, & star bands)
    queries: list[tuple[str, str, str, str, int, int]] = [
        # (domain, query, bucket, sort, start_page, dom_cap)
        # --- Bucket 1: Real Vite/React/Vue/Svelte SPAs (target ~175) ---
        ("spa_vite_react_s1", "topic:vite topic:react language:TypeScript license:mit stars:4..25 archived:false fork:false size:40..3800", "spa", "stars", 1, 24),
        ("spa_vite_react_s2", "topic:vite topic:react language:TypeScript license:mit stars:26..120 archived:false fork:false size:40..4200", "spa", "stars", 1, 24),
        ("spa_vite_react_s3", "topic:vite topic:react language:TypeScript license:mit stars:121..600 archived:false fork:false size:40..4500", "spa", "stars", 1, 22),
        ("spa_vite_editor", "topic:vite language:TypeScript license:mit editor stars:2..200 archived:false fork:false size:40..4200", "spa", "stars", 1, 20),
        ("spa_vite_canvas", "topic:vite language:TypeScript license:mit canvas stars:2..200 archived:false fork:false size:40..4200", "spa", "stars", 1, 20),
        ("spa_vite_audio", "topic:vite language:TypeScript license:mit audio stars:1..200 archived:false fork:false size:30..4200", "spa", "stars", 1, 18),
        ("spa_vite_dash", "topic:vite language:TypeScript license:mit dashboard stars:3..200 archived:false fork:false size:40..4200", "spa", "stars", 1, 20),
        ("spa_vite_vue_ts", "topic:vite topic:vue language:TypeScript license:mit stars:3..250 archived:false fork:false size:35..3800", "spa", "stars", 1, 18),
        ("spa_vite_vue", "topic:vite topic:vue language:Vue license:mit stars:5..250 archived:false fork:false size:35..3800", "spa", "stars", 1, 16),
        ("spa_vite_svelte", "topic:vite topic:svelte license:mit stars:3..250 archived:false fork:false size:30..3800", "spa", "stars", 1, 16),
        ("spa_vite_js", "topic:vite topic:react language:JavaScript license:mit stars:2..200 archived:false fork:false size:30..3500", "spa", "stars", 1, 18),
        ("spa_vite_ap2", "topic:vite language:TypeScript license:apache-2.0 stars:2..300 archived:false fork:false size:35..4200", "spa", "stars", 1, 20),

        # --- Bucket 2: TS-authored multi-dir OSS libraries compiled cleanly to .js (target ~120) ---
        ("ts_state_machine", "topic:state-machine language:TypeScript license:mit stars:2..500 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 20),
        ("ts_headless_ui", "topic:headless-ui language:TypeScript license:mit stars:1..500 archived:false fork:false size:20..4000", "ts_lib", "stars", 1, 18),
        ("ts_parser", "topic:parser language:TypeScript license:mit stars:4..350 archived:false fork:false size:25..3500", "ts_lib", "stars", 1, 20),
        ("ts_router", "topic:router language:TypeScript license:mit stars:3..350 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 20),
        ("ts_state_mgmt", "topic:state-management language:TypeScript license:mit stars:3..350 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 20),
        ("ts_validation", "topic:validation language:TypeScript license:mit stars:3..350 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 20),
        ("ts_hooks", "topic:react-hooks language:TypeScript license:mit stars:3..350 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 18),
        ("ts_ast_compiler", "topic:compiler language:TypeScript license:mit stars:3..350 archived:false fork:false size:25..3500", "ts_lib", "stars", 1, 18),
        ("ts_scheduler", "topic:scheduler language:TypeScript license:mit stars:2..350 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 18),
        ("ts_sdk_ap2", "topic:typescript-library license:apache-2.0 stars:2..400 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 18),
        ("ts_lib_mit", "topic:typescript-library license:mit stars:3..300 archived:false fork:false size:20..3500", "ts_lib", "stars", 1, 22),

        # --- Bucket 3: Plain-JS multi-dir OSS libraries/apps (target ~95) ---
        ("js_parser", "topic:parser language:JavaScript license:mit stars:3..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_router", "topic:router language:JavaScript license:mit stars:3..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_state", "topic:state-management language:JavaScript license:mit stars:2..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_canvas", "topic:canvas language:JavaScript license:mit stars:5..300 archived:false fork:false size:25..3500", "js_lib", "stars", 1, 18),
        ("js_audio", "topic:web-audio language:JavaScript license:mit stars:3..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_validation", "topic:validation language:JavaScript license:mit stars:3..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_lib_mit", "topic:javascript-library license:mit stars:5..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 22),
        ("js_dom_ui", "topic:ui-components language:JavaScript license:mit stars:3..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_ap2", "topic:javascript-library license:apache-2.0 stars:2..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 18),
        ("js_isc", "language:JavaScript license:isc parser stars:2..350 archived:false fork:false size:20..3500", "js_lib", "stars", 1, 16),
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
        items = search_repos(q, per_page=100, pages=2, sort=sort_by, start_page=spage)
        print(
            f"[w88-disc] query({domain}/{bucket}) -> {len(items)} raw "
            f"(bucket={bucket_counts[bucket]}/{targets[bucket]}, total={len(selected)})",
            flush=True,
        )
        for it in items:
            if bucket_counts[bucket] >= targets[bucket] or domain_counts[domain] >= dom_cap:
                break
            if not _passes_lineage(it):
                continue
            fn = str(it.get("full_name") or "")
            if not fn or fn.lower() in all_picked_lower:
                continue
            owner, name_only = fn.split("/", 1)
            if owner_counts[owner.lower()] >= 2:
                continue
            lic = ((it.get("license") or {}).get("spdx_id") or "").lower()
            if lic not in ALLOWED_LICENSES:
                continue
            if BAD_NAME_RE.search(name_only) or BAD_DESC_RE.search(str(it.get("description") or "")):
                continue
            fresh, _ = is_repo_strictly_fresh(fn, eval_forbidden, seen_tokens)
            if not fresh:
                continue
            info = inspect_repo_real_entry(fn, bucket)
            if info is None:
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
            owner_counts[owner.lower()] += 1
            _add_repo_variants(seen_tokens, fn)
            print(
                f"  + [{len(selected):3d}] {bucket:6s} {domain:16s} {fn} "
                f"(fw={info['framework']}, dir={info['src_dir']}, entries={info['entry_files'][:2]}, subdirs={info['subdirs'][:4]}, lic={lic})",
                flush=True,
            )
        _save()
        time.sleep(2.1)

    _save()
    print(
        f"\n[w88-disc] DONE! Saved {len(selected)} repos to {args.out} | by_bucket={dict(bucket_counts)}",
        flush=True,
    )


if __name__ == "__main__":
    main()
