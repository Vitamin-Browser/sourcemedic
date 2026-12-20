#!/usr/bin/env python3
"""Build Wave-38 Strictly Zero-Contamination, Zero-Repeat Real-OSS Vite/Rollup SPA Cluster Dataset.

Outputs in `.local/sourcemedic-wave38-vite-spa/`:
  - `vite_spa_sft.jsonl`: 600-1,500 unseen high-density `vite_rollup_native` cluster SFT rows (0% empty_ren)
  - `vite_spa_rl.jsonl`:  120-200 disjoint unseen `vite_rollup_native` cluster RL rows (0% empty_ren,
                          exact `rl_v14_joint_multitask.py` cluster RL schema)

Pipeline stages (resumable, low-disk streaming cleanup):
  1. Clone fresh MIT/Apache/BSD Vite/Rollup OSS SPAs (strictly checked against `eval_forbidden`
     and `seen_r64_ledger.json` BEFORE cloning), run genuine `vite build --sourcemap`, copy only
     app `.js` + `.js.map` chunks to `_staged/`, and immediately delete the temp clone/`node_modules`.
  2. Extract verified ground-truth `pairs.jsonl` via `research/scripts/extract_wave38_vite_pairs.mjs`.
  3. Build canonical `rename_manifest` clusters via `build_oss_v5_clusters.build_asset_dual_rows`.
  4. Filter strictly (`0% empty_ren`, `>= 2` local renames/cluster, canonical bounds, zero eval/ledger
     overlap), assemble disjoint SFT & RL JSONLs, and optionally verify RL rows via `score_cluster_rollout`.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

os.environ.setdefault("NODE_BIN", shutil.which("node") or "node")

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

import r64_seen_ledger as r64  # noqa: E402

OUT_DIR = REPO_ROOT / ".local" / "sourcemedic-wave38-vite-spa"
STAGED_DIR = OUT_DIR / "_staged"

# Curated pool of real public MIT/Apache/BSD Vite/Rollup OSS SPAs across React, Vue, Solid, Svelte, Vanilla-TS.
# Every repo is ALSO dynamically verified against `load_eval_forbidden()` and `seen_r64_ledger.json` before cloning.
DEFAULT_REPOS: list[dict[str, str]] = [
    # --- React + Vite + TS SPAs (primary Bench-v2 slice: 9/15) ---
    {"full_name": "prazzon/Flexbox-Labs", "framework": "react", "subdir": "."},
    {"full_name": "rbbydotdev/someday", "framework": "react", "subdir": "."},
    {"full_name": "crisanlucid/primusread", "framework": "react", "subdir": "."},
    {"full_name": "romenkova/doska", "framework": "react", "subdir": "."},
    {"full_name": "realZachi/shotluma", "framework": "react", "subdir": "."},
    {"full_name": "HalseySpicy/Hooks-Admin", "framework": "react", "subdir": "."},
    {"full_name": "satnaing/shadcn-admin", "framework": "react", "subdir": "."},
    {"full_name": "qdrant/qdrant-web-ui", "framework": "react", "subdir": "."},
    {"full_name": "meilisearch/mini-dashboard", "framework": "react", "subdir": "."},
    {"full_name": "shlinkio/shlink-web-client", "framework": "react", "subdir": "."},
    {"full_name": "usememos/memos", "framework": "react", "subdir": "web"},
    {"full_name": "authelia/authelia", "framework": "react", "subdir": "web"},
    {"full_name": "headlamp-k8s/headlamp", "framework": "react", "subdir": "frontend"},
    {"full_name": "VictoriaMetrics/VictoriaMetrics", "framework": "react", "subdir": "app/vmui"},
    {"full_name": "dagu-org/dagu", "framework": "react", "subdir": "ui"},
    {"full_name": "navidrome/navidrome", "framework": "react", "subdir": "ui"},
    {"full_name": "zaydek/heroicons.dev", "framework": "react", "subdir": "."},
    {"full_name": "xandemon/developer-icons", "framework": "react", "subdir": "."},
    {"full_name": "ydj515/ui-pattern-atlas", "framework": "react", "subdir": "."},
    {"full_name": "moollaza/repo-remover", "framework": "react", "subdir": "."},
    {"full_name": "claudio-silva/claude-artifact-runner", "framework": "react", "subdir": "."},
    {"full_name": "core7s/react-design-editor", "framework": "react", "subdir": "."},
    {"full_name": "jaegertracing/jaeger-ui", "framework": "react", "subdir": "packages/jaeger-ui"},
    {"full_name": "excalidraw/excalidraw", "framework": "react", "subdir": "excalidraw-app"},
    # --- Vue 3 + Vite + TS SPAs (Bench-v2 slice: 3/15) ---
    {"full_name": "Codennnn/vue-color-avatar", "framework": "vue", "subdir": "."},
    {"full_name": "liyupi/sql-generator", "framework": "vue", "subdir": "."},
    {"full_name": "liyupi/yuindex", "framework": "vue", "subdir": "."},
    {"full_name": "antfu/icones", "framework": "vue", "subdir": "."},
    {"full_name": "antfu/handle", "framework": "vue", "subdir": "."},
    {"full_name": "amir20/dozzle", "framework": "vue", "subdir": "assets"},
    {"full_name": "bastienwirtz/homer", "framework": "vue", "subdir": "."},
    {"full_name": "justboil/admin-one-vue-tailwind", "framework": "vue", "subdir": "."},
    {"full_name": "zclzone/vue-naive-admin", "framework": "vue", "subdir": "."},
    {"full_name": "buqiyuan/vue3-antdv-admin", "framework": "vue", "subdir": "."},
    {"full_name": "kailong321200875/vue-element-plus-admin", "framework": "vue", "subdir": "."},
    {"full_name": "youlaitech/vue3-element-admin", "framework": "vue", "subdir": "."},
    {"full_name": "lyt-Top/vue-next-admin", "framework": "vue", "subdir": "."},
    {"full_name": "filebrowser/filebrowser", "framework": "vue", "subdir": "frontend"},
    {"full_name": "woodpecker-ci/woodpecker", "framework": "vue", "subdir": "web"},
    {"full_name": "fisher0627/DrawStamp_Studio", "framework": "vue", "subdir": "."},
    # --- SolidJS + Vite + TS SPAs (Bench-v2 slice: 2/15) ---
    {"full_name": "stefan-karger/solid-ui", "framework": "solid", "subdir": "."},
    {"full_name": "ryansolid/solid-realworld", "framework": "solid", "subdir": "."},
    {"full_name": "solidjs-community/solid-realworld", "framework": "solid", "subdir": "."},
    {"full_name": "organization/lyrs", "framework": "solid", "subdir": "."},
    {"full_name": "dsnchz/solid-flow", "framework": "solid", "subdir": "."},
    # --- Svelte + Vite + TS SPAs ---
    {"full_name": "gurucomputing/headscale-ui", "framework": "svelte", "subdir": "."},
    {"full_name": "nicejade/wealth-tracker", "framework": "svelte", "subdir": "."},
    {"full_name": "matschik/component-party.dev", "framework": "svelte", "subdir": "."},
    # --- Vanilla-TS / WebGL / Canvas + Vite SPAs (Bench-v2 slice: 1/15) ---
    {"full_name": "gr8rstudio/gr8r-studio", "framework": "vanilla-ts", "subdir": "."},
    {"full_name": "deity6/softlab", "framework": "vanilla-ts", "subdir": "."},
    {"full_name": "taruma/StageFlow", "framework": "vanilla-ts", "subdir": "."},
    {"full_name": "enabled404/ascii-studio", "framework": "vanilla-ts", "subdir": "."},
    {"full_name": "winsznx/bull-rush", "framework": "vanilla-ts", "subdir": "."},
    {"full_name": "iamtechartist/water-world", "framework": "vanilla-ts", "subdir": "."},
]


def _seen_repo_tokens(ledger: dict[str, Any]) -> set[str]:
    toks: set[str] = set()
    for k in (ledger.get("item_keys") or {}):
        repo = k.split("|")[0]
        if repo:
            toks |= r64._expand_token_variants(repo)
    return toks


def is_repo_strictly_fresh(
    full_name: str,
    eval_forbidden: dict[str, Any],
    seen_tokens: set[str],
) -> tuple[bool, str]:
    owner, name = full_name.lower().split("/", 1)
    for cand in (full_name, name, f"{owner}__{name}", f"{owner}-{name}"):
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


def _slug_for_repo(full_name: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]+", "_", full_name.replace("/", "__")).strip("_").lower()


def _find_vite_app_dir(clone_dir: Path, hint_subdir: str) -> Path | None:
    cands = []
    if hint_subdir and hint_subdir != ".":
        cands.append(clone_dir / hint_subdir)
    cands.append(clone_dir)
    for sub in ("web", "frontend", "client", "ui", "app", "apps/web", "apps/client", "packages/web", "packages/app"):
        cands.append(clone_dir / sub)
    for d in cands:
        if not d.is_dir():
            continue
        pkg_json = d / "package.json"
        if not pkg_json.is_file():
            continue
        try:
            pj = json.loads(pkg_json.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            continue
        deps = {**(pj.get("dependencies") or {}), **(pj.get("devDependencies") or {})}
        has_vite_cfg = any((d / f"vite.config.{ext}").is_file() for ext in ("ts", "js", "mjs", "mts", "cjs"))
        if "vite" in deps or has_vite_cfg:
            return d
    return None


def _run_cmd(cmd: list[str], cwd: Path, timeout: int, env: dict[str, str] | None = None) -> tuple[int, str]:
    full_env = dict(os.environ)
    full_env["CI"] = "true"
    full_env["NODE_OPTIONS"] = "--max-old-space-size=1536"
    full_env["NPM_CONFIG_AUDIT"] = "false"
    full_env["NPM_CONFIG_FUND"] = "false"
    full_env["HUSKY"] = "0"
    full_env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"
    full_env["PUPPETEER_SKIP_DOWNLOAD"] = "1"
    full_env["ELECTRON_SKIP_BINARY_DOWNLOAD"] = "1"
    if env:
        full_env.update(env)
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd),
            env=full_env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = (proc.stdout or "") + "\n" + (proc.stderr or "")
        return proc.returncode, out[-1200:]
    except subprocess.TimeoutExpired:
        return 124, f"TIMEOUT({timeout}s)"
    except Exception as exc:
        return 1, str(exc)


def _install_deps(app_dir: Path, clone_dir: Path) -> tuple[bool, str]:
    bun = shutil.which("bun")
    pnpm = shutil.which("pnpm")
    npm = shutil.which("npm")

    # Prefer bun for speed & small cache footprint, fall back to pnpm / npm
    if bun:
        rc, out = _run_cmd([bun, "install", "--no-progress"], app_dir, timeout=110)
        if rc == 0 and (app_dir / "node_modules").is_dir():
            return True, "bun"
        # Some monorepos need install at root
        if app_dir != clone_dir and (clone_dir / "package.json").is_file():
            rc2, _ = _run_cmd([bun, "install", "--no-progress"], clone_dir, timeout=110)
            if rc2 == 0:
                return True, "bun-root"

    if (app_dir / "pnpm-lock.yaml").is_file() and pnpm:
        rc, out = _run_cmd([pnpm, "install", "--no-frozen-lockfile", "--ignore-scripts"], app_dir, timeout=130)
        if rc == 0:
            return True, "pnpm"

    if npm:
        rc, out = _run_cmd(
            [npm, "install", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"],
            app_dir,
            timeout=140,
        )
        if rc == 0:
            return True, "npm"
        return False, f"install_failed:{out[-250:]}"
    return False, "no_pkg_manager"


def _find_vite_bin(app_dir: Path, clone_dir: Path) -> list[str] | None:
    for base in (app_dir, clone_dir):
        cand = base / "node_modules" / ".bin" / "vite"
        if cand.is_file():
            return [str(cand)]
    return None


def _populate_sources_content(mdata: dict[str, Any], map_path: Path, app_dir: Path) -> bool:
    """Ensure `sourcesContent` is populated from disk when Vite/Rollup emits a sourcemap without inline sources."""
    sources = mdata.get("sources") or []
    contents = mdata.get("sourcesContent")
    if not isinstance(contents, list) or len(contents) < len(sources):
        contents = list(contents) if isinstance(contents, list) else []
        contents.extend([None] * (len(sources) - len(contents)))
    modified = False
    for idx, s in enumerate(sources):
        if isinstance(contents[idx], str) and len(contents[idx]) >= 30:
            continue
        s_str = str(s or "").split("?", 1)[0]
        if not s_str or "node_modules" in s_str or s_str.startswith("vite/") or "\0" in s_str:
            continue
        if s_str.endswith((".css", ".scss", ".less", ".svg", ".json")):
            continue
        for base in (map_path.parent, app_dir, app_dir.parent):
            cand = (base / s_str).resolve()
            if cand.is_file() and cand.stat().st_size <= 250_000:
                try:
                    contents[idx] = cand.read_text(encoding="utf-8", errors="ignore")
                    modified = True
                    break
                except Exception:
                    pass
    if modified:
        mdata["sourcesContent"] = contents
    return modified


def _collect_app_chunks(
    build_dirs: list[Path],
    app_dir: Path,
    max_bytes: int = 315_000,
) -> tuple[list[tuple[Path, Path, int, int, dict[str, Any]]], int]:
    """Return `(good_chunks, oversized_app_chunks)` where each entry is `(js_path, map_path, app_src_count, js_bytes, map_dict)`."""
    good: list[tuple[Path, Path, int, int, dict[str, Any]]] = []
    oversized = 0
    seen_paths: set[Path] = set()
    for bdir in build_dirs:
        if not bdir.is_dir():
            continue
        for jf in sorted(bdir.rglob("*.js")):
            if jf in seen_paths or jf.name.endswith(".map"):
                continue
            seen_paths.add(jf)
            mf = Path(str(jf) + ".map")
            if not mf.is_file():
                continue
            sz = jf.stat().st_size
            if sz < 700:
                continue
            try:
                mdata = json.loads(mf.read_text(encoding="utf-8", errors="ignore"))
            except Exception:
                continue
            _populate_sources_content(mdata, mf, app_dir)
            sources = mdata.get("sources") or []
            contents = mdata.get("sourcesContent") or []
            app_srcs = 0
            vendor_srcs = 0
            for idx, s in enumerate(sources):
                s_str = str(s or "")
                txt = contents[idx] if idx < len(contents) else None
                if not isinstance(txt, str) or len(txt) < 30:
                    continue
                if "node_modules" in s_str or s_str.startswith("vite/") or "\0" in s_str:
                    vendor_srcs += 1
                elif not s_str.endswith((".css", ".scss", ".less", ".svg", ".json")):
                    app_srcs += 1
            if app_srcs == 0:
                continue
            if sz > max_bytes:
                oversized += 1
                continue
            # Skip heavily vendor-dominated chunks where app code is tiny (<8% of sources and >80KB)
            if vendor_srcs > 0 and app_srcs / max(1, app_srcs + vendor_srcs) < 0.08 and sz > 80_000:
                oversized += 1
                continue
            good.append((jf, mf, app_srcs, sz, mdata))
    good.sort(key=lambda t: (t[2], t[3]), reverse=True)
    return good, oversized


def _run_vite_split_build(app_dir: Path, clone_dir: Path, out_sub: str) -> tuple[bool, str]:
    """Run Vite's programmatic `build()` merging the repo's own Vite config with `sourcemap: true`
    and Rollup `manualChunks` splitting `node_modules` into `vendor` + splitting `src/` folders."""
    vite_pkg = None
    for base in (app_dir, clone_dir):
        cand = base / "node_modules" / "vite" / "dist" / "node" / "index.js"
        if cand.is_file():
            vite_pkg = cand
            break
    if vite_pkg is None:
        return False, "vite_api_missing"

    runner = app_dir / "_w38_split_build.mjs"
    runner_code = f"""
import {{ build }} from {json.dumps(str(vite_pkg))};
await build({{
  root: process.cwd(),
  logLevel: 'error',
  build: {{
    outDir: {json.dumps(out_sub)},
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 5000,
    rollupOptions: {{
      output: {{
        manualChunks(id) {{
          const norm = String(id || '').replace(/\\\\/g, '/');
          if (norm.includes('/node_modules/')) return 'vendor';
          const m = norm.match(/\\/src\\/([^/]+)\\//);
          if (m && m[1]) return 'app_' + m[1].replace(/[^a-zA-Z0-9_-]/g, '_');
          return undefined;
        }},
      }},
    }},
  }},
}});
"""
    runner.write_text(runner_code, encoding="utf-8")
    try:
        rc, out = _run_cmd([os.environ["NODE_BIN"], str(runner)], app_dir, timeout=140)
        return rc == 0, out
    finally:
        runner.unlink(missing_ok=True)


def build_and_stage_repo(
    repo_info: dict[str, str],
    staged_dir: Path,
    *,
    max_chunks_per_repo: int = 18,
) -> dict[str, Any]:
    full_name = repo_info["full_name"]
    framework = repo_info["framework"]
    subdir = repo_info.get("subdir", ".")
    slug_base = _slug_for_repo(full_name)
    repo_label = f"w38vite__{slug_base}"

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"w38_{slug_base[:18]}_"))
    t0 = time.time()
    try:
        rc, out = _run_cmd(
            ["git", "clone", "--depth", "1", "--single-branch", f"https://github.com/{full_name}.git", str(tmp_dir)],
            cwd=REPO_ROOT,
            timeout=65,
        )
        if rc != 0:
            return {"full_name": full_name, "ok": False, "stage": "clone", "error": out[-180:]}

        app_dir = _find_vite_app_dir(tmp_dir, subdir)
        if app_dir is None:
            return {"full_name": full_name, "ok": False, "stage": "find_vite", "error": "no_vite_project"}

        ok_inst, inst_note = _install_deps(app_dir, tmp_dir)
        if not ok_inst:
            return {"full_name": full_name, "ok": False, "stage": "install", "error": inst_note}

        vite_bin = _find_vite_bin(app_dir, tmp_dir)
        if not vite_bin:
            return {"full_name": full_name, "ok": False, "stage": "vite_bin", "error": "vite_not_installed"}

        # Step A: try native unmodified `vite build --sourcemap`
        rc, build_out = _run_cmd(
            [*vite_bin, "build", "--sourcemap", "--outDir", "_w38_dist_native"],
            cwd=app_dir,
            timeout=130,
        )
        native_dir = app_dir / "_w38_dist_native"
        good_chunks, oversized = _collect_app_chunks([native_dir, app_dir / "dist", app_dir / "build"], app_dir)

        # Step B: if native build failed, had oversized vendor-merged chunks, or yielded <4 app chunks, run programmatic split build
        if len(good_chunks) < 4 or rc != 0 or oversized > 0:
            ok_sp, sp_out = _run_vite_split_build(app_dir, tmp_dir, "_w38_dist_split")
            if ok_sp:
                sp_chunks, _ = _collect_app_chunks([app_dir / "_w38_dist_split"], app_dir)
                if sum(c[2] for c in sp_chunks) > sum(c[2] for c in good_chunks) or len(sp_chunks) > len(good_chunks):
                    good_chunks = sp_chunks
                    build_out = sp_out
                    rc = 0

        if not good_chunks:
            return {
                "full_name": full_name,
                "ok": False,
                "stage": "vite_build",
                "error": f"no_app_chunks (rc={rc}, oversized={oversized}): {build_out[-180:]}",
            }

        staged_pkgs = []
        for idx, (jf, mf, app_srcs, sz, mdata) in enumerate(good_chunks[:max_chunks_per_repo]):
            stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", jf.stem)[:48]
            chunk_slug = f"{slug_base}__{stem}_{idx}"
            vdir = staged_dir / chunk_slug / "variants" / "vite_rollup_native"
            vdir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(jf, vdir / jf.name)
            (vdir / mf.name).write_text(json.dumps(mdata), encoding="utf-8")
            staged_pkgs.append({
                "slug": chunk_slug,
                "repo": repo_label,
                "source_repo": full_name,
                "framework": framework,
                "app_sources": app_srcs,
                "bytes": sz,
                "variants": {
                    "vite_rollup_native": {
                        "asset": f"variants/vite_rollup_native/{jf.name}",
                        "map": f"variants/vite_rollup_native/{mf.name}",
                    },
                },
            })

        return {
            "full_name": full_name,
            "repo": repo_label,
            "framework": framework,
            "ok": True,
            "installer": inst_note,
            "chunks": len(staged_pkgs),
            "elapsed_s": round(time.time() - t0, 1),
            "packages": staged_pkgs,
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _row_density_metrics(row: dict[str, Any]) -> tuple[int, int, int, int]:
    """Return `(unit_count, empty_ren_units, total_renames, prop_count)`."""
    try:
        tgt = json.loads(str(row.get("assistant_target") or "{}"))
    except Exception:
        return 0, 1, 0, 0
    if not isinstance(tgt, dict) or not tgt.get("module_path"):
        return 0, 1, 0, 0
    units = tgt.get("units") or {}
    if not isinstance(units, dict) or not units:
        return 0, 1, 0, 0
    empty_units = 0
    total_ren = 0
    for u in units.values():
        if not isinstance(u, dict):
            empty_units += 1
            continue
        rc = len(u.get("renames") or {})
        if rc == 0:
            empty_units += 1
        total_ren += rc
    props = len(tgt.get("property_names") or {}) if isinstance(tgt.get("property_names"), dict) else 0
    return len(units), empty_units, total_ren, props


def validate_and_normalize_row(
    row: dict[str, Any],
    *,
    framework: str,
    min_cluster_ren: int = 2,
) -> dict[str, Any] | None:
    """Enforce strict Wave-38 requirements: 0% empty_ren, >= 2 local renames, canonical bounds & fields."""
    if row.get("cluster_mode") == "rewrite":
        return None
    msgs = row.get("messages") or []
    tgt_str = str(row.get("assistant_target") or "")
    if msgs and msgs[-1].get("role") == "assistant":
        if not tgt_str:
            tgt_str = str(msgs[-1].get("content") or "")
        msgs = msgs[:-1]
    if len(msgs) != 2 or msgs[0].get("role") != "system" or msgs[1].get("role") != "user":
        return None
    if not tgt_str or len(tgt_str) < 20 or len(tgt_str) > 15_500:
        return None
    u_prompt = r64.extract_user_prompt({"messages": msgs})
    if "## Module" not in u_prompt or len(u_prompt) < 300 or len(u_prompt) > 78_000:
        return None
    if not row.get("original_units") or not isinstance(row.get("original_units"), dict):
        return None

    u_cnt, empty_u, tot_ren, prop_cnt = _row_density_metrics({"assistant_target": tgt_str})
    if u_cnt == 0 or empty_u > 0 or tot_ren < min_cluster_ren:
        return None

    out = dict(row)
    out["messages"] = msgs
    out["assistant_target"] = tgt_str
    out["cluster_mode"] = "rename_manifest"
    out["profile"] = "vite_rollup_native"
    out["compiler_variant"] = "vite_rollup_native"
    out["source_track"] = "w38_fresh_vite_spa"
    out["source_bucket"] = "w38_fresh_vite_spa_manifest"
    out["framework"] = framework
    out["unit_count"] = u_cnt
    out["ren_cnt"] = tot_ren
    out["prop_cnt"] = prop_cnt
    out["prop_family_count"] = prop_cnt
    return out


def _pick_repo_diverse_high_density(rows: list[dict[str, Any]], quota: int, rng: random.Random) -> list[dict[str, Any]]:
    by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by_repo[str(r.get("repo") or "unknown")].append(r)
    repos = list(by_repo.keys())
    rng.shuffle(repos)
    for k in repos:
        by_repo[k].sort(
            key=lambda x: (
                int(x.get("ren_cnt") or 0) / max(1, int(x.get("unit_count") or 1)),
                int(x.get("ren_cnt") or 0),
                int(x.get("callee_hint_count") or 0),
            ),
            reverse=True,
        )
    picked: list[dict[str, Any]] = []
    idx = 0
    while len(picked) < quota:
        progressed = False
        for repo in repos:
            bucket = by_repo[repo]
            if idx < len(bucket):
                picked.append(bucket[idx])
                progressed = True
                if len(picked) >= quota:
                    break
        if not progressed:
            break
        idx += 1
    return picked


def run_stage_build(args: argparse.Namespace, ledger: dict[str, Any], eval_forbidden: dict[str, Any]) -> None:
    STAGED_DIR.mkdir(parents=True, exist_ok=True)
    log_path = STAGED_DIR / "build_log.json"
    prev_log: dict[str, Any] = json.loads(log_path.read_text(encoding="utf-8")) if log_path.is_file() else {"repos": {}}

    seen_tokens = _seen_repo_tokens(ledger)
    raw_list = list(DEFAULT_REPOS)
    if args.extra_repos_json and Path(args.extra_repos_json).is_file():
        extra = json.loads(Path(args.extra_repos_json).read_text(encoding="utf-8"))
        known = {r["full_name"].lower() for r in raw_list}
        for r in extra:
            if r["full_name"].lower() not in known:
                raw_list.append(r)
                known.add(r["full_name"].lower())

    # Interleave frameworks (weighted ~2 react : 1 vue : 1 other) so every batch is multi-framework
    by_fw: dict[str, list[dict[str, str]]] = defaultdict(list)
    for r in raw_list:
        by_fw[r["framework"]].append(r)
    repo_list: list[dict[str, str]] = []
    fw_cycle = ("react", "vue", "react", "solid", "react", "vue", "svelte", "vanilla-ts")
    while any(by_fw.values()):
        progressed = False
        for fw in fw_cycle:
            if by_fw[fw]:
                repo_list.append(by_fw[fw].pop(0))
                progressed = True
        if not progressed:
            for k in list(by_fw.keys()):
                while by_fw[k]:
                    repo_list.append(by_fw[k].pop(0))

    built_ok = sum(1 for v in prev_log["repos"].values() if v.get("ok"))
    processed = 0
    for rinfo in repo_list:
        fn = rinfo["full_name"]
        if fn in prev_log["repos"]:
            continue
        if args.max_repos and processed >= args.max_repos:
            break
        if args.target_ok_repos and built_ok >= args.target_ok_repos:
            break
        fresh, reason = is_repo_strictly_fresh(fn, eval_forbidden, seen_tokens)
        if not fresh:
            print(f"[stage-build] SKIP {fn}: {reason}", flush=True)
            prev_log["repos"][fn] = {"full_name": fn, "ok": False, "stage": "freshness", "error": reason}
            continue
        processed += 1
        print(f"[stage-build] ({processed}) Building {fn} [{rinfo['framework']}] ...", flush=True)
        res = build_and_stage_repo(rinfo, STAGED_DIR, max_chunks_per_repo=args.max_chunks_per_repo)
        prev_log["repos"][fn] = res
        if res.get("ok"):
            built_ok += 1
            print(f"  OK {fn}: chunks={res['chunks']} installer={res['installer']} elapsed={res['elapsed_s']}s", flush=True)
        else:
            print(f"  FAIL {fn} [{res.get('stage')}]: {res.get('error', '')[:140]}", flush=True)
        log_path.write_text(json.dumps(prev_log, indent=2) + "\n", encoding="utf-8")

    # Assemble combined staged manifest.json
    all_pkgs = []
    for res in prev_log["repos"].values():
        if res.get("ok"):
            all_pkgs.extend(res.get("packages") or [])
    manifest = {
        "schema": "sourcemedic.wave38-vite-staged.v1",
        "ok_repos": built_ok,
        "total_chunks": len(all_pkgs),
        "packages": all_pkgs,
    }
    (STAGED_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"[stage-build] DONE: ok_repos={built_ok}, total_chunks={len(all_pkgs)}", flush=True)


def run_stage_extract_pairs() -> None:
    cmd = [
        os.environ["NODE_BIN"],
        str(REPO_ROOT / "research/scripts/extract_wave38_vite_pairs.mjs"),
        "--corpus-dir",
        str(STAGED_DIR),
    ]
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), check=True)
    if proc.returncode != 0:
        raise RuntimeError("extract_wave38_vite_pairs.mjs failed")


def run_stage_extract_clusters(args: argparse.Namespace) -> None:
    from build_athelas_v2_3_dataset import ManifestHelperWorker
    from build_oss_v5_clusters import build_asset_dual_rows
    from harvest_cluster_fixup_data import SelectiveMergeWorker
    from node_rpc_pool import get_rpc_pool

    pm_path = STAGED_DIR / "pairs_manifest.json"
    if not pm_path.is_file():
        raise FileNotFoundError(f"Missing {pm_path}; run pair extraction first.")
    pm = json.loads(pm_path.read_text(encoding="utf-8"))

    raw_cache = OUT_DIR / "raw_vite_manifest_clusters.jsonl"
    done_path = OUT_DIR / "completed_chunks.txt"
    completed = {l.strip() for l in done_path.read_text(encoding="utf-8").splitlines() if l.strip()} if done_path.is_file() else set()

    items = pm.get("items") or []
    print(f"[stage-clusters] Processing {len(items)} paired chunks (already completed: {len(completed)})...", flush=True)

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    helper = ManifestHelperWorker()
    stats: Counter = Counter()
    t0 = time.time()
    new_rows = 0

    try:
        with raw_cache.open("a", encoding="utf-8") as out_fh, done_path.open("a", encoding="utf-8") as done_fh:
            for idx, item in enumerate(items, 1):
                slug = str(item["slug"])
                if slug in completed:
                    continue
                repo = str(item["repo"])
                fw = str(item.get("framework") or "unknown")
                vinfo = (item.get("variants") or {}).get("vite_rollup_native")
                if not vinfo:
                    continue
                vdir = STAGED_DIR / slug / "variants" / "vite_rollup_native"
                js_path = vdir / vinfo["asset"]
                pairs_path = vdir / "pairs.jsonl"
                if not js_path.is_file() or not pairs_path.is_file():
                    continue
                try:
                    code = js_path.read_text(encoding="utf-8", errors="ignore")
                    if len(code) > 320_000 or len(code) < 200:
                        done_fh.write(slug + "\n")
                        done_fh.flush()
                        continue
                    _rw, mn = build_asset_dual_rows(
                        code=code,
                        asset_name=js_path.name,
                        pairs_path=pairs_path,
                        profile="vite_rollup_native",
                        repo=repo,
                        authored_types=[],
                        prop_map=None,
                        rpc=rpc,
                        merger=merger,
                        helper=helper,
                        max_clusters=args.max_clusters_per_chunk,
                        stats=stats,
                    )
                    for r in mn:
                        r["framework"] = fw
                        out_fh.write(json.dumps(r, ensure_ascii=False) + "\n")
                        new_rows += 1
                    out_fh.flush()
                except Exception as exc:
                    stats["errors"] += 1
                    if stats["errors"] <= 20:
                        print(f"  [warn] {slug}: {str(exc)[:120]}", flush=True)
                done_fh.write(slug + "\n")
                done_fh.flush()
                if idx % 15 == 0 or idx == len(items):
                    print(f"  [{idx}/{len(items)} {time.time()-t0:.1f}s] new_mn_rows={new_rows} err={stats['errors']}", flush=True)
    finally:
        for w in (merger, helper):
            try:
                w.close()
            except Exception:
                pass


def run_stage_assemble(args: argparse.Namespace, ledger: dict[str, Any], eval_forbidden: dict[str, Any]) -> None:
    raw_cache = OUT_DIR / "raw_vite_manifest_clusters.jsonl"
    if not raw_cache.is_file():
        raise FileNotFoundError(f"Missing {raw_cache}")

    clean_candidates: list[dict[str, Any]] = []
    raw_total = 0
    dropped_density = 0
    with raw_cache.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            raw_total += 1
            r = json.loads(line)
            fw = str(r.get("framework") or "unknown")
            norm = validate_and_normalize_row(r, framework=fw, min_cluster_ren=args.min_cluster_ren)
            if norm is None:
                dropped_density += 1
                continue
            clean_candidates.append(norm)

    unseen, unseen_st = r64.filter_unseen(clean_candidates, ledger, eval_forbidden, return_stats=True)
    print(
        f"[assemble] raw={raw_total} density_pass={len(clean_candidates)} (dropped_density={dropped_density}) "
        f"strictly_unseen={len(unseen)} filter={unseen_st}",
        flush=True,
    )

    rng = random.Random(3801)
    rl_quota = min(args.rl_target, max(0, len(unseen) // 5 if len(unseen) < 750 else args.rl_target))
    # Pick RL rows from highest-density unseen rows (preferring ren_cnt >= 3) across diverse repos
    rl_pool_hi = [r for r in unseen if int(r.get("ren_cnt") or 0) >= 3]
    rl_rows = _pick_repo_diverse_high_density(rl_pool_hi, rl_quota, rng)
    rl_hashes = {r64.compute_prompt_hash(r) for r in rl_rows}
    if len(rl_rows) < rl_quota:
        rem = [r for r in unseen if r64.compute_prompt_hash(r) not in rl_hashes]
        more = _pick_repo_diverse_high_density(rem, rl_quota - len(rl_rows), rng)
        rl_rows.extend(more)
        rl_hashes |= {r64.compute_prompt_hash(r) for r in more}

    sft_pool = [r for r in unseen if r64.compute_prompt_hash(r) not in rl_hashes]
    if len(sft_pool) > args.sft_max:
        sft_rows = _pick_repo_diverse_high_density(sft_pool, args.sft_max, rng)
    else:
        sft_rows = list(sft_pool)

    rng.shuffle(sft_rows)
    rng.shuffle(rl_rows)

    sft_path = OUT_DIR / "vite_spa_sft.jsonl"
    rl_path = OUT_DIR / "vite_spa_rl.jsonl"
    with sft_path.open("w", encoding="utf-8") as fh:
        for r in sft_rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    with rl_path.open("w", encoding="utf-8") as fh:
        for r in rl_rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    def _summarize(name: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
        tot_u = 0
        empty_u = 0
        tot_ren = 0
        repos = set()
        fws = Counter()
        for r in rows:
            uc, eu, tr, _pc = _row_density_metrics(r)
            tot_u += uc
            empty_u += eu
            tot_ren += tr
            repos.add(r.get("repo"))
            fws[r.get("framework", "unknown")] += 1
        return {
            "name": name,
            "rows": len(rows),
            "unique_repos": len(repos),
            "total_units": tot_u,
            "empty_ren_units": empty_u,
            "empty_ren_pct": round(100.0 * empty_u / max(1, tot_u), 2),
            "avg_ren_per_cluster": round(tot_ren / max(1, len(rows)), 3),
            "avg_ren_per_unit": round(tot_ren / max(1, tot_u), 3),
            "by_framework": dict(fws.most_common()),
        }

    # Verify strict disjointness between SFT and RL
    sft_ph = {r64.compute_prompt_hash(r) for r in sft_rows}
    rl_ph = {r64.compute_prompt_hash(r) for r in rl_rows}
    sft_ik = {r64.extract_repo_asset_key(r) for r in sft_rows}
    rl_ik = {r64.extract_repo_asset_key(r) for r in rl_rows}

    summary = {
        "sft": _summarize("vite_spa_sft", sft_rows),
        "rl": _summarize("vite_spa_rl", rl_rows),
        "disjoint_prompt_overlap": len(sft_ph & rl_ph),
        "disjoint_item_key_overlap": len(sft_ik & rl_ik),
        "total_unique_repos": len({r.get("repo") for r in sft_rows + rl_rows}),
    }
    (OUT_DIR / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print("\n[assemble] SUMMARY:")
    print(json.dumps(summary, indent=2), flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--stage", choices=("all", "build", "pairs", "clusters", "assemble"), default="all")
    ap.add_argument("--max-repos", type=int, default=0, help="Max new repos to attempt in this run (0 = all)")
    ap.add_argument("--target-ok-repos", type=int, default=35, help="Stop building once this many repos succeeded")
    ap.add_argument("--max-chunks-per-repo", type=int, default=18)
    ap.add_argument("--max-clusters-per-chunk", type=int, default=20)
    ap.add_argument("--min-cluster-ren", type=int, default=2)
    ap.add_argument("--rl-target", type=int, default=160)
    ap.add_argument("--sft-max", type=int, default=1500)
    ap.add_argument("--extra-repos-json", type=str, default="")
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    ledger = r64.load_ledger()
    eval_forbidden = r64.load_eval_forbidden()

    if args.stage in ("all", "build"):
        run_stage_build(args, ledger, eval_forbidden)
    if args.stage in ("all", "pairs"):
        run_stage_extract_pairs()
    if args.stage in ("all", "clusters"):
        run_stage_extract_clusters(args)
    if args.stage in ("all", "assemble"):
        run_stage_assemble(args, ledger, eval_forbidden)


if __name__ == "__main__":
    main()
