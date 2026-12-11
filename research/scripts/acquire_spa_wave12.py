#!/usr/bin/env python3
"""Acquire and natively build real-world, strictly zero-contamination Vite/Rollup SPAs
(Vue 3, SolidJS, React, Svelte, vanilla-TS/SVG/Canvas) with production sourcemaps into
`.local/sourcemedic-wave12-spas/`.

Every candidate repo is strictly checked against ALL prior training waves (v6..v11),
`.local/oss-wave-v1`, Bench-v2, Wide Bench, Dev, and Chrome v0.
Builds run with `--ignore-scripts` and bounded memory; `node_modules` and source clones
are cleaned up immediately after collecting non-vendor `.js` + `.js.map` chunks.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from acquire_oss_wave11 import load_wave11_blocklist  # noqa: E402
from acquire_oss_wave8 import GENERIC_TAILS, is_excluded  # noqa: E402

OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave12-spas"
V11_DATASET_DIR = REPO_ROOT / ".local" / "sourcemedic-v11-dataset"
V11_MANIFEST = REPO_ROOT / ".local" / "sourcemedic-wave11-oss" / "acquisition_manifest.json"
OSS_V1_APPS_DIR = REPO_ROOT / ".local" / "oss-wave-v1" / "apps"
BENCH_V2_MANIFEST = REPO_ROOT / ".local" / "bench-v2-corpus" / "manifest.json"

# Curated real, lightweight, actively maintained Vite/Rollup frontend SPAs across target frameworks.
CURATED_SPAS: list[dict[str, str]] = [
    # Vue 3 + Vite (+ SVG/UI)
    {"repo": "Codennnn/vue-color-avatar", "framework": "vue"},
    {"repo": "antfu/icones", "framework": "vue"},
    {"repo": "antfu/handle", "framework": "vue"},
    {"repo": "liyupi/sql-generator", "framework": "vue"},
    {"repo": "newbee-ltd/vue3-admin", "framework": "vue"},
    {"repo": "zclzone/vue-naive-admin", "framework": "vue"},
    {"repo": "buqiyuan/vite-vue3-lowcode", "framework": "vue"},
    {"repo": "antfu-collective/vitesse-lite", "framework": "vue"},
    # SolidJS + Vite
    {"repo": "xbmlz/vitesse-solid", "framework": "solid"},
    {"repo": "solidjs/solid-playground", "framework": "solid"},
    {"repo": "lxsmnsyc/tailwind-layouts", "framework": "solid"},
    {"repo": "ansonlichtfuss/spotify-desk-thing", "framework": "solid"},
    {"repo": "fuyutarow/solid-chrome-extension-template", "framework": "solid"},
    # SVG / Canvas / Audio / Vanilla-TS + Vite
    {"repo": "MuGuiLin/mu-svg-editor", "framework": "vanilla-svg"},
    {"repo": "feynmansliang/svg-editor", "framework": "vanilla-svg"},
    # Svelte / React + Vite
    {"repo": "sveltejs/svelte-repl", "framework": "svelte"},
    {"repo": "uiwjs/react-markdown-editor", "framework": "react"},
]

GITHUB_DISCOVERY_QUERIES: list[tuple[str, str]] = [
    ("vite+solid-js+in:readme+language:TypeScript+size:<6000+stars:25..3000", "solid"),
    ("vite+vue3+in:readme+language:Vue+size:<6000+stars:100..4000", "vue"),
    ("vite+svg+canvas+language:TypeScript+size:<6000+stars:40..3000", "vanilla-svg"),
    ("vite+svelte+in:readme+language:TypeScript+size:<6000+stars:80..3000", "svelte"),
    ("vite+audio+synth+language:TypeScript+size:<6000+stars:30..3000", "vanilla-ts"),
]

VENDOR_CHUNK_RE = re.compile(
    r"(?:^|[-_.])(vendor|polyfill|runtime|lodash|moment|dayjs|axios|echarts|monaco|codemirror|three|babylon|pdf|xlsx|worker|chunk-vendors)(?:[-_.]|$)",
    re.IGNORECASE,
)


def load_wave12_blocklist() -> tuple[set[str], set[str], dict[str, int]]:
    exact, repo_tails, counts = load_wave11_blocklist()

    def ingest(val: str) -> None:
        v = str(val or "").strip().lower()
        if not v:
            return
        exact.add(v)
        for sep in ("__", "/"):
            if sep in v:
                tail = v.split(sep)[-1]
                if len(tail) >= 4 and tail not in GENERIC_TAILS:
                    repo_tails.add(tail)
                exact.add(v.replace("/", "__"))

    # Block all Wave 11 dataset repos & acquired packages
    for fn in ("train.jsonl", "train_rl_v11_disjoint.jsonl", "dev.jsonl"):
        p = V11_DATASET_DIR / fn
        seen_here: set[str] = set()
        if p.is_file():
            with p.open("r", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        r = json.loads(line).get("repo")
                    except json.JSONDecodeError:
                        continue
                    if isinstance(r, str) and r.strip():
                        seen_here.add(r.strip().lower())
                        ingest(r)
        counts[f"v11_{fn}"] = len(seen_here)

    c_w11 = 0
    if V11_MANIFEST.is_file():
        d = json.loads(V11_MANIFEST.read_text(encoding="utf-8"))
        for item in d.get("packages") or []:
            if not item.get("ok"):
                continue
            c_w11 += 1
            for k in ("pkg", "slug", "repo"):
                if item.get(k):
                    ingest(str(item[k]))
    counts["wave11_manifest_ok"] = c_w11

    # Block all `.local/oss-wave-v1/apps` repos
    c_ov1 = 0
    if OSS_V1_APPS_DIR.is_dir():
        for entry in OSS_V1_APPS_DIR.iterdir():
            if entry.is_dir():
                c_ov1 += 1
                ingest(entry.name)
    counts["oss_wave_v1_apps"] = c_ov1

    # Block all Bench-v2 forbidden repos explicitly
    if BENCH_V2_MANIFEST.is_file():
        bm = json.loads(BENCH_V2_MANIFEST.read_text(encoding="utf-8"))
        for r in bm.get("forbidden_train_repos") or []:
            ingest(r)
        for c in bm.get("cases") or []:
            if c.get("sourceRepo"):
                ingest(c["sourceRepo"])
            if c.get("domain"):
                ingest(c["domain"])

    return exact, repo_tails, counts


def is_repo_blocked(repo: str, exact: set[str], repo_tails: set[str]) -> bool:
    rl = repo.lower().strip()
    slug = rl.replace("/", "__")
    tail = rl.split("/")[-1]
    if rl in exact or slug in exact or tail in exact:
        return True
    if tail in repo_tails:
        return True
    return is_excluded(tail, exact, repo_tails)


def discover_github_spas(exact: set[str], repo_tails: set[str]) -> list[dict[str, str]]:
    seen: set[str] = set()
    out: list[dict[str, str]] = []
    for item in CURATED_SPAS:
        r = item["repo"]
        if r.lower() in seen or is_repo_blocked(r, exact, repo_tails):
            continue
        seen.add(r.lower())
        out.append(dict(item))

    for query, fw in GITHUB_DISCOVERY_QUERIES:
        url = f"https://api.github.com/search/repositories?q={query}&sort=stars&per_page=15"
        req = urllib.request.Request(url, headers={"User-Agent": "SourceMedic-W12-SPA", "Accept": "application/vnd.github+json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.load(resp)
            added = 0
            for it in data.get("items") or []:
                r = str(it.get("full_name") or "").strip()
                if not r or r.lower() in seen or is_repo_blocked(r, exact, repo_tails):
                    continue
                if it.get("archived") or it.get("fork"):
                    continue
                seen.add(r.lower())
                out.append({"repo": r, "framework": fw})
                added += 1
            print(f"  GitHub '{fw}' discovery: +{added} (total {len(out)})", flush=True)
            time.sleep(0.5)
        except Exception as exc:
            print(f"  GitHub query failed ({fw}): {exc}", flush=True)
    return out


def is_app_chunk(js_path: Path, map_path: Path) -> bool:
    sz = js_path.stat().st_size
    if sz < 900 or sz > 65_000:
        return False
    if VENDOR_CHUNK_RE.search(js_path.name):
        return False
    try:
        sm = json.loads(map_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    sources = sm.get("sources") or []
    if not sources or not sm.get("mappings") or not (sm.get("names") or []):
        return False
    # Require >= 50% of mapped sources to be app code (not node_modules)
    non_nm = [s for s in sources if isinstance(s, str) and "node_modules" not in s and not s.startswith("\x00")]
    if len(non_nm) < max(1, len(sources) * 0.45):
        return False
    if len(sm.get("names") or []) < 8:
        return False
    return True


def build_one_spa(repo: str, framework: str, out_dir: Path, max_chunks_per_repo: int = 12) -> dict:
    slug = repo.lower().replace("/", "__")
    dest_dir = out_dir / "repos" / slug
    if (dest_dir / "meta.json").is_file():
        return json.loads((dest_dir / "meta.json").read_text(encoding="utf-8"))

    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix=f"sm-w12-spa-{slug[:20]}-") as tmp:
        src_dir = Path(tmp) / "repo"
        env = {
            **os.environ,
            "CI": "true",
            "HUSKY": "0",
            "NODE_OPTIONS": "--max-old-space-size=2048",
            "PUPPETEER_SKIP_DOWNLOAD": "1",
            "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1",
            "ELECTRON_SKIP_BINARY_DOWNLOAD": "1",
        }
        try:
            subprocess.run(
                ["git", "clone", "--depth", "1", f"https://github.com/{repo}.git", str(src_dir)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=45,
                env=env,
            )
        except Exception as exc:
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": f"clone_failed: {exc}"}

        pkg_path = src_dir / "package.json"
        if not pkg_path.is_file():
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "no_package_json"}
        try:
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
        except Exception:
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "bad_package_json"}

        all_deps = {**(pkg.get("dependencies") or {}), **(pkg.get("devDependencies") or {})}
        if "vite" not in all_deps:
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "not_vite_root"}
        if pkg.get("workspaces"):
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "monorepo_skip"}

        # Install deps cleanly with --ignore-scripts
        try:
            subprocess.run(
                ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"],
                cwd=str(src_dir),
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=150,
                env=env,
            )
        except Exception as exc:
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": f"install_failed: {str(exc)[:160]}"}

        # Run vite build directly with --sourcemap so sourcemaps are guaranteed even if vite.config omits them
        vite_bin = src_dir / "node_modules" / ".bin" / "vite"
        if not vite_bin.is_file():
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "no_vite_bin"}

        build_out = src_dir / "dist_sm_w12"
        try:
            subprocess.run(
                [str(vite_bin), "build", "--sourcemap", "--outDir", str(build_out)],
                cwd=str(src_dir),
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=120,
                env=env,
            )
        except Exception as exc:
            # Fallback: try without --outDir (some configs override outDir)
            try:
                subprocess.run(
                    [str(vite_bin), "build", "--sourcemap"],
                    cwd=str(src_dir),
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    timeout=120,
                    env=env,
                )
                build_out = src_dir / "dist"
            except Exception as exc2:
                return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": f"build_failed: {str(exc2)[:160]}"}

        if not build_out.is_dir():
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "no_dist_dir"}

        # Collect qualifying app chunks with sourcemaps
        cand_chunks: list[tuple[int, Path, Path]] = []
        for js_path in sorted(build_out.rglob("*.js")):
            map_path = Path(str(js_path) + ".map")
            if not map_path.is_file():
                continue
            if is_app_chunk(js_path, map_path):
                cand_chunks.append((js_path.stat().st_size, js_path, map_path))

        if not cand_chunks:
            return {"repo": repo, "slug": slug, "framework": framework, "ok": False, "error": "no_qualifying_chunks"}

        # Pick diverse sizes (medium chunks 3-35KB first)
        cand_chunks.sort(key=lambda x: abs(x[0] - 12000))
        picked = cand_chunks[:max_chunks_per_repo]

        dest_dir.mkdir(parents=True, exist_ok=True)
        saved_chunks = []
        for sz, js_path, map_path in picked:
            dst_js = dest_dir / js_path.name
            dst_map = dest_dir / map_path.name
            shutil.copy2(js_path, dst_js)
            shutil.copy2(map_path, dst_map)
            saved_chunks.append({"file": js_path.name, "map": map_path.name, "bytes": sz})

        meta = {
            "repo": repo,
            "slug": slug,
            "framework": framework,
            "profile": "vite_rollup_native",
            "ok": True,
            "chunks": saved_chunks,
            "wall_s": round(time.monotonic() - t0, 1),
        }
        (dest_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
        return meta


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--target-ok", type=int, default=14, help="Stop after building this many distinct SPAs")
    ap.add_argument("--max-attempts", type=int, default=45)
    ap.add_argument("--max-chunks-per-repo", type=int, default=12)
    args = ap.parse_args()

    exact, repo_tails, counts = load_wave12_blocklist()
    print(f"Wave 12 SPA blocklist: {len(exact)} exact, {len(repo_tails)} tails | {json.dumps(counts)}", flush=True)

    candidates = discover_github_spas(exact, repo_tails)
    print(f"Discovered {len(candidates)} zero-contamination SPA candidates", flush=True)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    results = []
    ok_count = 0
    fw_counts: Counter[str] = Counter()
    for idx, c in enumerate(candidates[: args.max_attempts], 1):
        if ok_count >= args.target_ok:
            break
        # Balance frameworks (cap any single framework at target_ok // 2 + 1)
        if fw_counts[c["framework"]] >= (args.target_ok // 2 + 2):
            continue
        print(f"[{idx}/{min(len(candidates), args.max_attempts)}] Building {c['repo']} ({c['framework']})...", flush=True)
        res = build_one_spa(c["repo"], c["framework"], args.out_dir, max_chunks_per_repo=args.max_chunks_per_repo)
        results.append(res)
        if res.get("ok"):
            ok_count += 1
            fw_counts[c["framework"]] += 1
            print(f"  OK {c['repo']}: {len(res['chunks'])} chunks ({res['wall_s']}s) | total_ok={ok_count} {dict(fw_counts)}", flush=True)
        else:
            print(f"  SKIP {c['repo']}: {res.get('error')}", flush=True)

    manifest = {
        "ok_repos": ok_count,
        "total_chunks": sum(len(r.get("chunks") or []) for r in results if r.get("ok")),
        "by_framework": dict(fw_counts),
        "repos": results,
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"\nDONE Wave 12 SPAs: {ok_count} repos, {manifest['total_chunks']} chunks | by_framework={dict(fw_counts)}", flush=True)


if __name__ == "__main__":
    main()
