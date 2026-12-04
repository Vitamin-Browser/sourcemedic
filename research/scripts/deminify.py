#!/usr/bin/env python3
"""CLI tool to de-minify any HTML5 page, standalone JS bundle, or monolithic Webpack/Vite/obfuscated mega-bundle.

Supports:
  1. `--mode manifest` (Synthetic Source-Map v6 — default, scoped static rename checks):
       - Deterministic de-obfuscation (`webcrack`) + Babel AST normalization + js-beautify
       - UI-Conditioned Display Context Pack extraction
       - Optional History-Anchored Sticky Unminification (`--sticky-prev` + `--sticky-prev-manifest`)
       - Multi-backend inference (`--backend tinker|vllm|sglang|llamacpp|ollama`) with dynamic
         per-module **JSON Schema / llama.cpp GBNF guided decoding** (`--guided`)
       - 2nd-pass AST-verified scope collision repair (`--repair-collisions`, enabled by default!)
       - Scope-safe `magic-string` AST renaming + Source Map v3 (`.js.map`) emission!
  2. `--mode unbundle` (Multi-Module Production Mega-Bundles -> Virtual `src/...` Repo!):
       - Deterministic de-obfuscation + Webpack/Vite/Rollup/esbuild unbundling into a topological DAG
       - Wave-parallel inference with `LiveSymbolDictionary` (high-confidence lock + low-confidence
         monotonic upgrade across contexts + retroactive AST sync + `1-hop_imported_signatures`!)
       - Writes clean virtual `src/...` files + `.js.map` sourcemaps into `--unbundle-dir`!
  Legacy unverified raw-code rewriting modes are not exposed by this CLI.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import base64
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from guided_inference import (  # noqa: E402
    LiveSymbolDictionary,
    UnifiedManifestClient,
    build_manifest_gbnf,
    build_manifest_json_schema,
    build_wasm_json_schema,
)
from manifest_prompt import (  # noqa: E402
    SYSTEM_COLLISION_REPAIR,
    SYSTEM_CSP_SOLVER,
    SYSTEM_MANIFEST,
    SYSTEM_WASM_DECOMPILE,
    build_collision_repair_prompt,
    build_csp_repair_prompt,
    build_manifest_user_prompt,
    build_wasm_user_prompt,
    group_bindings_by_scope_clusters,
)
from model_release import resolve_athelas_checkpoint
from node_rpc_pool import get_rpc_pool  # noqa: E402
from csp_refinement_harness import CSPRefinementHarness  # noqa: E402
from z3_maxsmt_solver import build_constraints_from_extraction, is_z3_available, solve_maxsmt_assignment  # noqa: E402

ENGINE = ROOT / "src" / "ast_rename_engine.mjs"
UI_PACK = ROOT / "src" / "ui_context_pack.mjs"
STICKY = ROOT / "src" / "sticky_ast_matcher.mjs"
UNBUNDLER = ROOT / "src" / "deobfuscator_unbundler.mjs"
REBUNDLER = ROOT / "src" / "rebundle_verifier.mjs"
LIVE_INGEST = ROOT / "src" / "live_site_ingestor.mjs"
WASM_DECOMP = ROOT / "src" / "wasm_decompiler.mjs"
WATCH_LOOP = ROOT / "src" / "live_watch_loop.mjs"

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"



def _run_node(script: Path, args: list[str], payload: dict[str, Any], timeout_s: int = 30) -> dict[str, Any]:
    """Dispatch via 5ms persistent NodeRpcPool whenever possible (falling back to subprocess for custom scripts)."""
    try:
        if script == ENGINE and len(args) >= 2 and args[0] == "--mode":
            return get_rpc_pool(size=6).call(args[1], payload)
        if script == UI_PACK:
            return get_rpc_pool(size=6).call("ui-pack", payload)
        if script == STICKY:
            return get_rpc_pool(size=6).call("sticky", payload)
        if script == UNBUNDLER and (not args or args[-1] == "unbundle"):
            return get_rpc_pool(size=6).call("unbundle", payload)
        if script == REBUNDLER:
            return get_rpc_pool(size=6).call("rebundle", payload)
    except Exception:
        pass
    p = subprocess.run(
        ["node", str(script), *args],
        cwd=str(ROOT),
        input=json.dumps(payload),
        capture_output=True, text=True, timeout=timeout_s,
    )
    if p.returncode != 0 or not p.stdout.strip():
        raise RuntimeError(f"{script.name} failed: {p.stderr[-250:]}")
    return json.loads(p.stdout)


def _run_collision_repair(
    client: UnifiedManifestClient,
    collision_details: list[dict[str, Any]],
    manifest: dict[str, Any],
    ui_pack: dict[str, Any] | None,
) -> tuple[dict[str, Any], int]:
    if not collision_details:
        return manifest, 0
    rep_prompt = build_collision_repair_prompt(collision_details=collision_details, ui_context=ui_pack)
    res = client.sample_manifest(
        messages=[{"role": "system", "content": SYSTEM_COLLISION_REPAIR}, {"role": "user", "content": rep_prompt}],
        temperature=0.0,
        max_tokens=768,
    )[0]
    toks = int(res.get("tokens", 0))
    rep_obj = res.get("manifest")
    if not res.get("json_ok") or not isinstance(rep_obj, dict):
        return manifest, toks
    rep_b = rep_obj.get("bindings") if isinstance(rep_obj.get("bindings"), dict) else rep_obj
    updated = dict(manifest)
    merged_b = dict(manifest.get("bindings") or {})
    for cd in collision_details:
        k = cd["key"]
        cand = str(rep_b.get(k, "")).strip()
        forb = set(cd.get("forbidden_names") or [])
        if cand and cand not in forb and re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", cand):
            merged_b[k] = cand
    updated["bindings"] = merged_b
    return updated, toks


def _run_formal_csp_repair(
    client: UnifiedManifestClient,
    unsat_clauses: list[dict[str, Any]],
    manifest: dict[str, Any],
    ui_pack: dict[str, Any] | None,
) -> tuple[dict[str, Any], int]:
    """Model-as-Generator Constraint Satisfaction (CSP) repair step driven by formal UNSAT clauses."""
    if not unsat_clauses:
        return manifest, 0
    prompt = build_csp_repair_prompt(unsat_clauses=unsat_clauses, current_manifest=manifest, ui_context=ui_pack)
    res = client.sample_manifest(
        messages=[{"role": "system", "content": SYSTEM_CSP_SOLVER}, {"role": "user", "content": prompt}],
        temperature=0.0,
        max_tokens=768,
    )[0]
    toks = int(res.get("tokens", 0))
    patch = res.get("manifest")
    if not res.get("json_ok") or not isinstance(patch, dict):
        return manifest, toks
    updated = {k: (dict(v) if isinstance(v, dict) else v) for k, v in manifest.items()}
    for bucket in ("bindings", "prop_renames", "classes", "css_prefixes", "ids", "css_vars"):
        if isinstance(patch.get(bucket), dict):
            updated.setdefault(bucket, {})
            for k, v in patch[bucket].items():
                if isinstance(v, str) and v.strip():
                    updated[bucket][k] = v.strip()
    return updated, toks


def deminify_manifest(
    raw_input: str,
    *,
    is_js_only: bool,
    client: UnifiedManifestClient,
    temperature: float,
    max_tokens: int,
    guided: bool = True,
    repair_collisions: bool = True,
    csp_rounds: int = 2,
    allow_retrace: bool = True,
    retrace_rounds: int = 0,
    verify_parity: bool = False,
    parity_harness: str = "",
    function_probes: list[dict[str, Any]] | None = None,
    z3_topk: int = 1,
    screenshot_path: str | None = None,
    emit_types: bool = False,
    sticky_prev_code: str | None = None,
    sticky_prev_manifest: dict[str, Any] | None = None,
    rewrite_reflection: bool = False,
) -> tuple[str, dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
    """Run the unified 4-Stage Multimodal Subtree-Locked CSP & Refinement Harness on JS or HTML."""
    if rewrite_reflection and not is_js_only:
        raise ValueError("Reflection rewriting currently accepts a standalone JavaScript input")
    pre_ext = _run_node(
        ENGINE,
        ["--mode", "extract-js" if is_js_only else "extract-page"],
        {"code": raw_input, "prename": True, "chain_sourcemap": True, "rewrite_reflection": rewrite_reflection} if is_js_only else {"html": raw_input},
    )
    norm_code = pre_ext["normalized_code"] if is_js_only else pre_ext["normalized_html"]
    ui_pack = _run_node(UI_PACK, [], {"code": norm_code} if is_js_only else {"html": norm_code})
    pinned_v1: dict[str, str] = {}
    pinned_vp: str | None = None
    if sticky_prev_code and sticky_prev_manifest and is_js_only:
        ext_prev = _run_node(ENGINE, ["--mode", "extract-js"], {"code": sticky_prev_code})
        st_res = _run_node(STICKY, [], {
            "v1_code": ext_prev["normalized_code"],
            "v1_bindings": sticky_prev_manifest.get("bindings") or {},
            "v2_code": norm_code,
        })
        if st_res.get("ok"):
            pinned_v1.update(st_res.get("pinned_bindings") or {})
            pinned_vp = sticky_prev_manifest.get("virtualPath")

    harness = CSPRefinementHarness(
        client,
        guided=guided,
        z3_topk=z3_topk,
        max_csp_rounds=csp_rounds if repair_collisions else 0,
        refine_low_conf=repair_collisions,
        allow_retrace=allow_retrace,
        max_retrace_rounds=retrace_rounds if allow_retrace else 0,
        verify_parity=verify_parity,
        parity_harness=parity_harness, function_probes=function_probes,
        temperature=temperature,
        max_tokens=max_tokens,
    )
    res = harness.run_module_or_page(
        raw_input,
        is_js_only=is_js_only,
        ui_context=ui_pack,
        screenshot_path=screenshot_path,
        rendered_html="" if is_js_only else raw_input,
        pinned_v1=pinned_v1 or None,
        pinned_vp=pinned_vp,
        emit_types=emit_types,
        pre_extracted=pre_ext,
    )
    if not res.get("ok"):
        raise RuntimeError(f"AST apply failed: {(res.get('stats') or {}).get('error', 'apply_failed')}")
    return res["code"], res["manifest"], res["sourcemaps"], res["stats"]


def _deminify_unbundle_repo_staged(
    bundle_code: str,
    *,
    out_dir: Path,
    client: UnifiedManifestClient,
    temperature: float,
    max_tokens: int,
    guided: bool = True,
    repair_collisions: bool = True,
    refine_low_conf: bool = True,
    verify_rebundle: bool = True,
    csp_rounds: int = 2,
    z3_topk: int = 1,
    allow_retrace: bool = True,
    retrace_rounds: int = 1,
    verify_parity: bool = False,
    parity_harness: str = "",
    function_probes: list[dict[str, Any]] | None = None,
    screenshot_path: str | None = None,
    max_workers: int = 8,
) -> dict[str, Any]:
    """Unbundle a monolithic Webpack/Vite/Rollup/obfuscated >65K JS bundle into a virtual `src/...` repo
    using our 4-Layer Hierarchical Segmenter + Multi-Segment CSP Harness (`run_unbundled_codebase`):
      - Coupled-neighbor skeleton context + sandboxed pure-decoder glossary
      - Per-segment Z3 MaxSMT + Subtree-Locked Formal UNSAT repair
      - Global `verify-multi-chunk` cross-file formal proof + cross-segment collision repair
      - Information-gain ranked Soft-Pinned Retraceable Refactoring + esbuild rebundle verification!
    """
    if verify_parity and not verify_rebundle:
        raise ValueError("Runtime verification of a bundle requires rebundling")
    ub = _run_node(
        UNBUNDLER, ["--mode", "unbundle"],
        {"code": bundle_code, "max_module_chars": 16000, "min_split_chars": 16000},
        timeout_s=45,
    )
    harness = CSPRefinementHarness(
        client,
        guided=guided,
        z3_topk=z3_topk,
        max_csp_rounds=csp_rounds if repair_collisions else 0,
        refine_low_conf=refine_low_conf,
        allow_retrace=allow_retrace,
        max_retrace_rounds=retrace_rounds if allow_retrace else 0,
        verify_parity=False,
        parity_harness=parity_harness, function_probes=function_probes,
        temperature=temperature,
        max_tokens=max_tokens,
    )
    res = harness.run_unbundled_codebase(
        bundle_code,
        screenshot_path=screenshot_path,
        max_retrace_segments=max(0, retrace_rounds * 2) if allow_retrace else 0,
        max_cross_csp_rounds=csp_rounds if repair_collisions else 0,
        pre_unbundled=ub,
    )
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or "unbundle_verification_failed")
    out_dir.mkdir(parents=True, exist_ok=True)
    written_files: list[str] = []
    used_paths: set[str] = set()
    rebundle_mods: list[dict[str, Any]] = []
    ub_by_id = {str(m["id"]): m for m in (ub.get("modules") or [])}
    for m in res.get("modules") or []:
        raw_vp = str(m.get("virtualPath") or f"src/{m['id']}.js").lstrip("/").replace("..", "_")
        vp = raw_vp
        suf = 2
        while vp in used_paths:
            p = Path(raw_vp)
            vp = str(p.with_name(f"{p.stem}_{suf}{p.suffix or '.js'}"))
            suf += 1
        used_paths.add(vp)
        dst = out_dir / vp
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(m["code"], encoding="utf-8")
        written_files.append(vp)
        raw_mod = ub_by_id.get(str(m["id"])) or {}
        rebundle_mods.append({
            "id": m["id"],
            "orig_index": m.get("orig_index", 0),
            "virtualPath": vp,
            "code": m["code"],
            "deps": m.get("deps") or [],
            "module_param": raw_mod.get("module_param"),
            "exports_param": raw_mod.get("exports_param"),
            "req_param": raw_mod.get("req_param"),
        })

    rebundle_ok = None
    rebundle_bytes = 0
    if verify_rebundle and rebundle_mods:
        reb = _run_node(REBUNDLER, [], {
            "bundler": ub.get("bundler") or "rollup_vite_dag",
            "out_dir": str(out_dir / "_esm_rebundle"),
            "modules": rebundle_mods,
        }, timeout_s=45)
        rebundle_ok = bool(reb.get("ok"))
        if not rebundle_ok:
            raise RuntimeError(f"rebundle_verification_failed: {reb.get('error', 'unknown')}")
        rebundle_bytes = int(reb.get("rebundled_bytes", 0))

    runtime_certificate = None
    if verify_parity:
        runtime_certificate = get_rpc_pool().call("verify-runtime", {"orig_code": bundle_code,
            "ren_code": reb["rebundled_code"], "options": {"harness": parity_harness, "functionProbes": function_probes or []}})
        if not runtime_certificate.get("identical"):
            raise RuntimeError("bundle_runtime_parity_not_verified")
    return {
        "verification": {"static_rename_checks": "passed", "runtime_parity": "passed" if runtime_certificate else "not_run"},
        "runtime_certificate": runtime_certificate,
        "bundler": res.get("bundler"),
        "deobfuscated": bool(res.get("deobfuscated")),
        "segmentation_stats": res.get("segmentation_stats") or {},
        "modules_written": len(written_files),
        "files": written_files,
        "multi_chunk_certificate": res.get("multi_chunk_certificate"),
        "cross_segment_repairs": res.get("cross_segment_repairs", 0),
        "global_retraces": res.get("global_retraces", 0),
        "global_rollbacks": res.get("global_rollbacks", 0),
        "live_dict_stats": res.get("live_dict_stats"),
        "rebundle_verified_ok": rebundle_ok,
        "rebundle_bytes": rebundle_bytes,
        "total_tokens": res.get("total_tokens", 0),
    }


def deminify_unbundle_repo(bundle_code: str, *, out_dir: Path, **kwargs: Any) -> dict[str, Any]:
    """Publish files only after all static and requested rebundle checks pass."""
    with tempfile.TemporaryDirectory(prefix="sourcemedic-checked-") as stage:
        result = _deminify_unbundle_repo_staged(bundle_code, out_dir=Path(stage), **kwargs)
        shutil.copytree(stage, out_dir, dirs_exist_ok=True)
        return result


def collect_diagnostics() -> dict[str, Any]:
    """Inspect runtime dependencies for SourceMedic without requiring optional packages."""
    node_path = shutil.which("node")
    node_ver = ""
    if node_path:
        try:
            proc = subprocess.run([node_path, "--version"], capture_output=True, text=True, timeout=5)
            if proc.returncode == 0:
                node_ver = proc.stdout.strip()
        except Exception:
            node_ver = ""

    def _py_dep(pkg_name: str, import_name: str, install_hint: str, role: str) -> dict[str, Any]:
        spec = importlib.util.find_spec(import_name)
        installed = spec is not None
        version = ""
        if installed:
            try:
                import importlib.metadata as _im
                version = _im.version(pkg_name)
            except Exception:
                version = "installed"
        return {
            "name": pkg_name,
            "installed": installed,
            "status": "installed" if installed else "missing",
            "version": version,
            "role": role,
            "install_hint": "" if installed else install_hint,
        }

    deps = [
        {
            "name": "node",
            "installed": bool(node_path),
            "status": "installed" if node_path else "missing",
            "version": node_ver or (node_path or ""),
            "role": "Required: Babel AST rename engine, Closure shape analyzer, formal prover",
            "install_hint": "" if node_path else "Install Node.js >= 22.22.2",
        },
        {
            **_py_dep("z3-solver", "z3", "python3 -m pip install z3-solver", "Optional: MaxSMT global conflict-free assignment solver"),
            "installed": is_z3_available(),
            "status": "installed" if is_z3_available() else "missing",
        },
        _py_dep("tinker", "tinker", "python3 -m pip install -r requirements.txt", "Optional: Tinker hosted inference backend"),
        _py_dep("pillow", "PIL", "python3 -m pip install pillow", "Optional: Multimodal screenshot conditioning"),
    ]
    for tool in ("bwrap", "prlimit"):
        installed = bool(shutil.which(tool))
        deps.append({"name": tool, "installed": installed, "status": "installed" if installed else "missing",
            "version": shutil.which(tool) or "", "role": "Required for isolated code execution on Linux",
            "install_hint": "" if installed else "Install bubblewrap and util-linux"})
    execution = {"available": False, "error": "node_missing"}
    if node_path:
        try:
            probe = subprocess.run([node_path, "--input-type=module", "-e",
                "import {executeInParitySandbox} from './src/runtime_parity_verifier.mjs'; process.stdout.write(JSON.stringify(executeInParitySandbox('1+1')));"],
                cwd=ROOT, capture_output=True, text=True, timeout=15)
            result = json.loads(probe.stdout)
            execution = {"available": bool(result.get("ok")), "error": result.get("error")}
        except Exception as error:
            execution = {"available": False, "error": str(error)}
    return {
        "ok": True,
        "isolated_execution": execution,
        "python": sys.version.split()[0],
        "python_executable": sys.executable,
        "dependencies": deps,
    }


def format_diagnostics(diag: dict[str, Any]) -> str:
    """Format SourceMedic dependency diagnostics as a clear table."""
    lines = [
        "SourceMedic Dependency Diagnostics",
        f"Python: {diag.get('python', '')} ({diag.get('python_executable', '')})",
        "",
        f"{'Dependency':<14} {'Status':<11} {'Version':<14} Role / Hint",
        "-" * 78,
    ]
    for dep in diag.get("dependencies") or []:
        status = "INSTALLED" if dep.get("installed") else "MISSING"
        ver = str(dep.get("version") or "-")[:13]
        detail = str(dep.get("role") or "")
        hint = str(dep.get("install_hint") or "")
        if hint:
            detail = f"{detail} | Install: {hint}"
        lines.append(f"{str(dep.get('name', '')):<14} {status:<11} {ver:<14} {detail}")
    execution = diag.get("isolated_execution") or {}
    lines.append(f"Isolated execution: {'available' if execution.get('available') else execution.get('error', 'unavailable')}")
    return "\n".join(lines)


def _format_level_status(val: Any) -> str:
    if val is True:
        return "passed"
    if val is False:
        return "failed"
    if isinstance(val, str) and val.strip():
        return val.strip()
    return "not_run"


def format_sourcemedic_report(result: dict[str, Any]) -> str:
    """Format a developer-readable SourceMedic verification report from stats or summary dicts."""
    stats = result.get("stats") if isinstance(result.get("stats"), dict) else {}
    manifest = result.get("manifest") if isinstance(result.get("manifest"), dict) else {}
    verification = result.get("verification") if isinstance(result.get("verification"), dict) else {}

    # 1. Accepted vs rejected / abstained renames
    accepted = result.get("accepted_renames")
    if accepted is None:
        accepted = stats.get("accepted_renames", stats.get("bindings_renamed", stats.get("renamed_bindings")))
    if accepted is None and isinstance(manifest.get("bindings"), dict):
        accepted = len(manifest["bindings"])
    accepted_count = int(accepted or 0)

    rejected = result.get("rejected_renames", stats.get("rejected_renames"))
    abstained = result.get("abstained_renames", stats.get("abstained_renames"))
    if rejected is None and abstained is None:
        fallback_rej = result.get("collisions", stats.get("collisions", stats.get("skipped_bindings", 0)))
        rejected_count = int(fallback_rej or 0)
        abstained_count = int(stats.get("abstained", 0) or 0)
    else:
        rejected_count = int(rejected or 0)
        abstained_count = int(abstained or 0)
    total_rejected_abstained = rejected_count + abstained_count

    # 2. Source Map v3 path
    sm_path = (
        result.get("sourcemap_path")
        or result.get("sourcemap_out")
        or stats.get("sourcemap_path")
        or ""
    )
    if not sm_path:
        if result.get("sourcemaps_chained"):
            sm_path = f"chained ({int(result['sourcemaps_chained'])} map(s))"
        elif isinstance(result.get("sourcemaps"), list) and result["sourcemaps"]:
            sm_path = f"in-memory ({len(result['sourcemaps'])} map(s))"
        else:
            sm_path = "none"

    # 3. Exact Verification Levels
    # 3a. structural_ast
    structural_val = verification.get("structural_ast", result.get("structural_ast"))
    if structural_val is None:
        if result.get("ok") is True or stats.get("apply_ok") is True or accepted_count > 0 or result.get("modules_written"):
            structural_val = True
        elif result.get("ok") is False:
            structural_val = False
    structural_str = _format_level_status(structural_val)

    # 3b. formal_equivalence
    formal_val = verification.get("formal_equivalence", result.get("formal_equivalence"))
    if formal_val is None:
        fcert = (
            result.get("formal_certificate")
            or stats.get("formal_certificate")
            or result.get("multi_chunk_certificate")
        )
        if isinstance(fcert, dict) and "formally_equivalent" in fcert:
            formal_val = bool(fcert["formally_equivalent"])
        elif isinstance(result.get("formal_certified"), str):
            formal_val = result["formal_certified"]
    formal_str = _format_level_status(formal_val)

    # 3c. rebundle_verified
    rebundle_val = verification.get(
        "rebundle_verified",
        result.get("rebundle_verified", result.get("rebundle_verified_ok")),
    )
    rebundle_str = _format_level_status(rebundle_val)

    # 3d. runtime_parity: passed/exercised (excluded)
    rp_raw = verification.get("runtime_parity", result.get("runtime_parity", stats.get("runtime_parity")))
    if isinstance(rp_raw, str) and rp_raw in ("passed", "failed", "excluded", "not_run"):
        rp_raw = {"passed": int(rp_raw == "passed"), "exercised": int(rp_raw in ("passed", "failed")), "excluded": int(rp_raw == "excluded")}
    if isinstance(rp_raw, dict):
        rp_passed = int(rp_raw.get("passed", 0) or 0)
        rp_exercised = int(rp_raw.get("exercised", rp_raw.get("total", rp_passed)) or 0)
        rp_excluded = int(rp_raw.get("excluded", rp_raw.get("skipped", 0)) or 0)
        rp_ran = bool(rp_exercised > 0 or rp_excluded > 0 or rp_raw.get("enabled"))
    else:
        rp_passed = int(stats.get("parity_passed", 0) or 0)
        rp_exercised = int(stats.get("parity_exercised", 0) or 0)
        rp_excluded = int(stats.get("parity_excluded", len(stats.get("parity_reverted_props") or [])) or 0)
        rp_ran = bool(rp_exercised > 0 or rp_excluded > 0)
    runtime_parity_str = f"{rp_passed}/{rp_exercised} ({rp_excluded} excluded)"
    if not rp_ran:
        runtime_parity_str += " [not run]"

    # Determine highest verification level achieved
    achieved = "unverified"
    if structural_str == "passed":
        achieved = "structural_ast"
    ratio = re.fullmatch(r"(\d+)/(\d+)", str(formal_val or ""))
    all_static_passed = formal_str == "passed" or bool(ratio and int(ratio[2]) > 0 and ratio[1] == ratio[2])
    if all_static_passed:
        achieved = "formal_equivalence"
    if rebundle_str == "passed":
        achieved = "rebundle_verified"
    if rp_ran and rp_exercised > 0 and rp_passed == rp_exercised:
        achieved = "runtime_parity"

    header = "SourceMedic Verification Report"
    if result.get("virtualPath") or manifest.get("virtualPath"):
        header += f" — {result.get('virtualPath') or manifest.get('virtualPath')}"

    lines = [
        header,
        "=" * len(header),
        f"Accepted renames:            {accepted_count}",
        f"Rejected / abstained:        {total_rejected_abstained} (rejected={rejected_count}, abstained={abstained_count})",
        f"Source Map v3:               {sm_path}",
        f"Verification Level Achieved: {achieved}",
        f"  - structural_ast:          {structural_str}",
        f"  - formal_equivalence:      {formal_str}",
        f"  - rebundle_verified:       {rebundle_str}",
        f"  - runtime_parity:          {runtime_parity_str}",
    ]
    if stats.get("reflection_rewrite"):
        rewrite = stats["reflection_rewrite"]
        original_runtime = (stats.get("reflection_original_runtime") or {}).get("status", "excluded")
        lines += [f"Reflection operations:      {len(rewrite.get('edits') or [])} rewritten",
                  "Static comparison input:    reflection-prepared code",
                  f"Original runtime agreement: {original_runtime} (exercised paths)"]
    if result.get("total_tokens") is not None or stats.get("total_tokens") is not None:
        toks = result.get("total_tokens", stats.get("total_tokens", 0))
        lines.append(f"Total tokens:                {int(toks or 0)}")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--diagnose", action="store_true", help="Check installed/missing SourceMedic dependencies (node, z3-solver, tinker, pillow) and exit")
    ap.add_argument("--json", action="store_true", help="Emit raw JSON output instead of the developer-readable verification report")
    ap.add_argument("--input", type=Path, help="Minified HTML or JS file")
    ap.add_argument("--experimental-wasm-lift", action="store_true", help="Generate a WASM JS lift; requires --wasm-test-specs and isolated vector verification")
    ap.add_argument("--wasm-test-specs", type=Path, help="JSON array of WASM exportName/jsName/args test vectors covering every function export")
    ap.add_argument("--wasm", type=Path, help="WebAssembly (.wasm) binary file for readable pseudocode; JS lifting is experimental")
    ap.add_argument("--url", default="", help="Live website URL (https://... or http://127.0.0.1:...) to ingest via Chrome CDP + multi-chunk unbundler")
    ap.add_argument("--from-daemon", default="", help="Load an auth-gated Vitamin Wolf / Sliverback siteKey directly from sliverback-daemon (/v1/snapshot) with zero Chrome CDP")
    ap.add_argument("--daemon-url", default="http://127.0.0.1:47821", help="Local sliverback-daemon URL for --from-daemon")
    ap.add_argument("--cdp-url", default="", help="Attach to an existing logged-in Chrome DevTools URL (e.g. http://127.0.0.1:9222) for auth-gated sites")
    ap.add_argument("--user-data-dir", default="", help="Use an existing Chrome profile directory for auth-gated sites")
    ap.add_argument("--parity-harness", type=Path, help="JavaScript exercise appended to original and renamed modules")
    ap.add_argument("--function-probes", type=Path, help="JSON array of exported-function targets and args for runtime checks")
    ap.add_argument("--verify-parity", action="store_true", help="Run live runtime parity verification & O(log K) bisector on Closure/polymorphic property renames")
    ap.add_argument("--rewrite-reflection", action="store_true", help="Rewrite supported name/source reflection in --input JS manifest mode; requires original/recovered isolated runtime agreement")
    ap.add_argument("--csp-rounds", type=int, default=2, help="Max Formal Equivalence CSP solver repair rounds driven by static De Bruijn/prop/CSS UNSAT oracle (0=disable)")
    ap.add_argument("--retrace-rounds", type=int, default=0, help="Dedicated soft-pinned retracing & refactoring passes over settled code with transactional formal rollback (e.g. 1 or 2)")
    ap.add_argument("--no-retrace", action="store_true", help="Disable soft-pinned retracing of previously settled symbols during refinement")
    ap.add_argument("--z3-topk", type=int, default=1, help="Sample K parallel LLM candidates per slice and solve global conflict-free assignment via Z3 MaxSMT")
    ap.add_argument("--explore-lazy", action="store_true", help="In --url mode, autonomously click safe visible tabs/modals/buttons to trigger lazy-loaded chunks before unbundling")
    ap.add_argument("--watch", type=Path, help="Start turnkey live edit watch-loop (edit -> check -> esbuild rebundle -> live override) on an unbundled workspace directory")
    ap.add_argument("--override-file", type=Path, help="Optional live bundle override output path for --watch mode")
    ap.add_argument("--screenshot", type=Path, help="Optional PNG screenshot of the app for multimodal visual conditioning in --input mode")
    ap.add_argument("--output", type=Path, help="Output file (for manifest/distributed/single modes)")
    ap.add_argument("--unbundle-dir", type=Path, help="Output directory for virtual src/ repo (triggers --mode unbundle)")
    ap.add_argument("--mode", choices=("manifest", "unbundle"), default="manifest")
    ap.add_argument("--backend", choices=("tinker", "vllm", "sglang", "llamacpp", "ollama"), default="tinker")
    ap.add_argument("--base-url", default="http://127.0.0.1:8080", help="Server URL for vllm/sglang/llamacpp/ollama")
    ap.add_argument("--api-key", default="", help="Optional Bearer API key for OpenAI-compatible server")
    ap.add_argument("--checkpoint", default="", help="Tinker checkpoint URI (default: pinned released Athelas)")
    ap.add_argument("--release-manifest", type=Path, help="Release manifest containing the default Athelas checkpoint")
    ap.add_argument("--allow-base-model", action="store_true", help="Explicitly use the unadapted base model on Tinker")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--temperature", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=2048)
    ap.add_argument("--no-guided", action="store_true", help="Disable guided JSON schema / GBNF grammar")
    ap.add_argument("--no-repair-collisions", action="store_true", help="Disable 2nd-pass AST collision repair")
    ap.add_argument("--no-refine-low-conf", action="store_true", help="Disable 2nd-wave LiveSymbolDictionary low-confidence refinement")
    ap.add_argument("--no-verify-rebundle", action="store_true", help="Disable esbuild ESM rebundle verification in unbundle mode")
    ap.add_argument("--emit-types", action="store_true", help="Emit optional lightweight JSDoc @param/@returns type annotations")
    ap.add_argument("--focus-text", default="", help="Live --url Focus-On-Demand target visible text / ARIA label for deep 2nd-pass refinement")
    ap.add_argument("--focus-selector", default="", help="Live --url Focus-On-Demand CSS selector (e.g., #checkout-btn) for deep 2nd-pass refinement")
    ap.add_argument("--abstain-threshold", type=float, default=0.0, help="Optional logprob confidence threshold below which renames abstain")
    ap.add_argument("--sourcemap-out", type=Path, help="Write chained Source Map v3 (.js.map)")
    ap.add_argument("--manifest-out", type=Path, help="Write JSON rename manifest")
    ap.add_argument("--sticky-prev", type=Path, help="Previous v1 JS file for Sticky Unminification")
    ap.add_argument("--sticky-prev-manifest", type=Path, help="Previous v1 manifest JSON")
    ap.add_argument("--chunk-workers", type=int, default=8)
    args = ap.parse_args()
    if args.rewrite_reflection and (not args.input or args.url or args.from_daemon or args.wasm or args.watch):
        ap.error("--rewrite-reflection currently requires --input JavaScript in manifest mode")

    if args.diagnose:
        diag = collect_diagnostics()
        if args.json:
            print(json.dumps(diag, indent=2))
        else:
            print(format_diagnostics(diag))
        return 0

    if args.watch:
        cmd = ["node", str(WATCH_LOOP), "--dir", str(args.watch)]
        if args.override_file:
            cmd.extend(["--override-file", str(args.override_file)])
        return subprocess.call(cmd, cwd=str(ROOT))

    if args.backend == "tinker" and args.model != DEFAULT_MODEL and not args.checkpoint and not args.allow_base_model:
        ap.error("A custom Tinker base model requires --checkpoint or explicit --allow-base-model")
    try:
        args.checkpoint = resolve_athelas_checkpoint(args.checkpoint, backend=args.backend,
            release_manifest=args.release_manifest, allow_base_model=args.allow_base_model)
    except ValueError as error:
        ap.error(str(error))
    if args.experimental_wasm_lift and (not args.wasm or not args.wasm_test_specs):
        ap.error("Experimental WASM lifting requires --wasm and --wasm-test-specs")

    if args.wasm:
        # Standalone WebAssembly (.wasm) decompilation & editable JS lifting!
        p = subprocess.run(["node", str(WASM_DECOMP), "--wasm", str(args.wasm)], cwd=str(ROOT), capture_output=True, text=True, timeout=30)
        if p.returncode != 0 or not p.stdout.strip():
            raise RuntimeError(f"wasm_decompiler failed: {p.stderr[-300:]}")
        wdec = json.loads(p.stdout)
        client = UnifiedManifestClient(
            backend=args.backend, model=args.model, checkpoint=args.checkpoint,
            base_url=args.base_url, api_key=args.api_key, effort=args.effort,
        )
        try:
            u_msg = build_wasm_user_prompt(
                decompiled_code=wdec["decompiled_code"],
                exports=wdec.get("exports"),
                imports=wdec.get("imports"),
                data_strings=wdec.get("data_strings"),
                functions=wdec.get("functions"),
                globals_list=wdec.get("globals"),
                lift_to_js=args.experimental_wasm_lift,
            )
            schema = (
                build_wasm_json_schema(functions=wdec.get("functions") or [], globals_list=wdec.get("globals"), lift_to_js=args.experimental_wasm_lift)
                if (not args.no_guided and client.backend in ("vllm", "sglang", "openai", "llamacpp", "ollama"))
                else None
            )
            res = client.sample_manifest(
                messages=[{"role": "system", "content": SYSTEM_WASM_DECOMPILE}, {"role": "user", "content": u_msg}],
                json_schema=schema, temperature=args.temperature, max_tokens=max(args.max_tokens, 2048),
            )[0]
            if not res.get("json_ok") or not isinstance(res.get("manifest"), dict):
                raise RuntimeError("wasm_manifest_invalid")
            mf = res["manifest"]
            if args.experimental_wasm_lift:
                specs = json.loads(args.wasm_test_specs.read_text(encoding="utf-8"))
                if not isinstance(specs, list) or not specs:
                    raise RuntimeError("wasm_test_vectors_required")
                out_code = str(mf.get("lifted_js") or "")
                verification = get_rpc_pool().call("verify-wasm", {
                    "wasm_b64": base64.b64encode(args.wasm.read_bytes()).decode("ascii"),
                    "lifted_js": out_code, "test_specs": specs,
                })
                if not verification.get("ok"):
                    raise RuntimeError(f"wasm_lift_verification_failed: {json.dumps(verification)}")
                mf["verification"] = {"scope": "supplied_runtime_vectors", **verification}
            else:
                out_code = get_rpc_pool().call("apply-wasm", {"code": wdec["decompiled_code"], "manifest": mf})["code"]
                mf.pop("lifted_js", None)
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(out_code, encoding="utf-8")
            else:
                sys.stdout.write(out_code)
            if args.manifest_out:
                args.manifest_out.write_text(json.dumps(mf, indent=2), encoding="utf-8")
            print(f"[wasm] decompiled {args.wasm.name} ({wdec.get('wasm_bytes')}B, {len(wdec.get('functions') or [])} fns, lifted={bool(mf.get('lifted_js'))}, tok={res.get('tokens', 0)})", file=sys.stderr)
            return 0
        finally:
            client.close()

    if args.url or args.from_daemon:
        # Live production website mode: Vitamin Wolf privileged daemon snapshot OR Chrome CDP -> multi-chunk DAG + .wasm + closed shadow + vision!
        requested_out_dir = args.unbundle_dir or Path("unbundled_site")
        site_stage = tempfile.TemporaryDirectory(prefix="sourcemedic-site-checked-")
        out_dir = Path(site_stage.name)
        out_dir.mkdir(parents=True, exist_ok=True)
        shot_path = out_dir / "_live_screenshot.png"
        if args.from_daemon:
            import urllib.error
            import urllib.parse
            import urllib.request
            from sliverback_daemon_client import daemon_headers

            query = urllib.parse.urlencode({"siteKey": args.from_daemon, "include": "files"})
            req = urllib.request.Request(f"{args.daemon_url.rstrip('/')}/v1/snapshot?{query}", headers=daemon_headers())
            try:
                with urllib.request.urlopen(req, timeout=30) as response:
                    snapshot = json.load(response)
            except urllib.error.HTTPError as error:
                if error.code == 401:
                    ap.error("Daemon authentication failed. Set SLIVERBACK_AUTH_TOKEN or use the active daemon's token file.")
                ap.error(f"Could not read the daemon snapshot (HTTP {error.code}).")
            except urllib.error.URLError as error:
                ap.error(f"Could not connect to the Sliverback daemon: {error.reason}")
            if not snapshot.get("ok") or not isinstance(snapshot.get("files"), dict):
                ap.error("The daemon did not return snapshot files. Update the daemon and recapture the site.")
            if not snapshot.get("model_page_data_allowed"):
                ap.error("Enable model access for this workspace before using --from-daemon.")
            args.url = snapshot.get("url") or ""
            files = snapshot["files"]
            mods_list = [
                {"id": rel, "code": code}
                for rel, code in sorted(files.items())
                if rel.endswith((".js", ".mjs", ".jsx", ".ts", ".tsx")) and not rel.startswith(".sliverback/")
            ]
            if snapshot.get("screenshot_base64"):
                shot_path.write_bytes(base64.b64decode(snapshot["screenshot_base64"], validate=True))
            site = {
                "ok": True,
                "native_files": [],
                "first_party_modules": mods_list,
                "wasm_modules": [],
                "live_ui": (snapshot.get("meta") or {}).get("live_ui") or {},
                "screenshot_path": str(shot_path) if snapshot.get("screenshot_base64") else None,
            }
        else:
            ingest_cmd = ["node", str(LIVE_INGEST), "--url", args.url, "--screenshot-out", str(shot_path)]
            if args.cdp_url:
                ingest_cmd.extend(["--cdp-url", args.cdp_url])
            if args.user_data_dir:
                ingest_cmd.extend(["--user-data-dir", args.user_data_dir])
            if args.explore_lazy:
                ingest_cmd.append("--explore-lazy")
            if args.focus_selector:
                ingest_cmd.extend(["--focus-selector", args.focus_selector])
            if args.focus_text:
                ingest_cmd.extend(["--focus-text", args.focus_text])
            p = subprocess.run(ingest_cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=90)
            if p.returncode != 0 or not p.stdout.strip():
                raise RuntimeError(f"live_site_ingestor failed: {p.stderr[-300:]}")
            site = json.loads(p.stdout)
        # Write any native source-map files directly (0 LLM cost!)
        for nf in site.get("native_files") or []:
            vp = str(nf["virtualPath"]).lstrip("/").replace("..", "_")
            dst = out_dir / vp
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_text(nf["code"], encoding="utf-8")
        client = UnifiedManifestClient(
            backend=args.backend, model=args.model, checkpoint=args.checkpoint,
            base_url=args.base_url, api_key=args.api_key, effort=args.effort,
        )
        try:
            mods = site.get("first_party_modules") or []
            # Pillar 2: App-wide Cross-Module Mangled Property Aggregation!
            global_prop_renames: dict[str, str] = {}
            tot_toks = 0
            if len(mods) >= 2:
                try:
                    cp = get_rpc_pool(size=4).call("cross-props", {"modules": [{"id": m["id"], "code": m["code"]} for m in mods]})
                    cross_props = [mp for mp in (cp.get("mangled_props") or []) if mp.get("module_count", 0) >= 2][:30]
                    if cross_props:
                        cp_prompt = build_manifest_user_prompt(
                            code_excerpt="\n".join(u for mp in cross_props for u in (mp.get("uses") or [])[:2]),
                            ui_context=site.get("live_ui") or {},
                            js_bindings=[],
                            mangled_props=cross_props,
                        )
                        cp_res = client.sample_manifest(
                            messages=[{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": cp_prompt}],
                            temperature=0.0, max_tokens=768,
                        )[0]
                        tot_toks += int(cp_res.get("tokens", 0))
                        if cp_res.get("json_ok") and isinstance((cp_res.get("manifest") or {}).get("prop_renames"), dict):
                            global_prop_renames = cp_res["manifest"]["prop_renames"]
                except Exception:
                    pass

            # Pass 1: Full 4-Stage Multimodal Z3 MaxSMT + Subtree-Locked CSP Harness across all first-party modules!
            records: list[dict[str, Any]] = []
            named_by_id: dict[str, tuple[str, list[str]]] = {}
            url_csp_harness = (
                CSPRefinementHarness(
                    client=client,
                    guided=not args.no_guided,
                    temperature=args.temperature,
                    max_tokens=args.max_tokens,
                    max_csp_rounds=args.csp_rounds if not args.no_repair_collisions else 0,
                    z3_topk=args.z3_topk,
                    allow_retrace=not args.no_retrace,
                    max_retrace_rounds=args.retrace_rounds if not args.no_retrace else 0,
                    verify_parity=bool(args.verify_parity),
                )
                if args.csp_rounds > 0
                else None
            )
            for m in mods:
                ext = _run_node(ENGINE, ["--mode", "extract-js"], {
                    "code": m["code"], "prename": True, "chain_sourcemap": True, "min_prop_refs": 1,
                })
                pre = ext.get("pre_renames") or {}
                js_b = [b for b in (ext.get("bindings") or []) if b["key"] not in pre]
                ui_ctx = m.get("anchored_ui") or site.get("live_ui") or {}
                imp_sigs = {}
                for dep_id in (m.get("deps") or []):
                    if str(dep_id) in named_by_id:
                        dvp, dexps = named_by_id[str(dep_id)]
                        if dexps:
                            imp_sigs[dvp] = dexps[:8]

                if url_csp_harness is not None and ext.get("ok"):
                    csp_out = url_csp_harness.run_module_or_page(
                        m["code"],
                        is_js_only=True,
                        ui_context=ui_ctx,
                        screenshot_path=site.get("screenshot_path"),
                        focus_context=site.get("focus_context"),
                        pinned_v1=pre or None,
                        imported_signatures=imp_sigs or None,
                        emit_types=bool(args.emit_types),
                        pre_extracted=ext,
                    )
                    merged_mf = dict(csp_out.get("manifest") or {})
                    merged_mf.setdefault("virtualPath", f"src/{m['id']}.js")
                    merged_mf.setdefault("bindings", {})
                    merged_mf.setdefault("prop_renames", {})
                    merged_mf["bindings"].update(pre)
                    for gk, gv in global_prop_renames.items():
                        merged_mf["prop_renames"].setdefault(gk, gv)
                    tot_toks += int((csp_out.get("stats") or {}).get("total_tokens", 0))
                    merged_confs: dict[str, float] = {}
                    s0_exps = [v for k, v in merged_mf["bindings"].items() if k.startswith("s0:")][:10]
                    named_by_id[str(m["id"])] = (merged_mf["virtualPath"], s0_exps)
                    records.append({"mod": m, "ext": ext, "pre": pre, "ui_ctx": ui_ctx, "mf": merged_mf, "confs": merged_confs, "csp_stats": csp_out.get("stats")})
                    continue

                merged_mf = {
                    "virtualPath": f"src/{m['id']}.js",
                    "bindings": dict(pre),
                    "prop_renames": dict(global_prop_renames),
                    "site_resolutions": {},
                    "classes": {},
                    "css_prefixes": {},
                    "types": {},
                }
                merged_confs: dict[str, float] = {}
                local_props = [mp for mp in (ext.get("mangled_props") or []) if mp["name"] not in global_prop_renames]
                ambig_sites = ext.get("ambiguous_sites") or None
                js_classes = ext.get("css_classes") or None
                js_prefixes = ext.get("css_prefixes") or None
                slices = group_bindings_by_scope_clusters(js_b, max_per_slice=38) or [[]]
                for ci, b_slice in enumerate(slices):
                    if not b_slice and not (ci == 0 and (local_props or js_classes or js_prefixes)):
                        continue
                    slice_pins = dict(pre)
                    if ci > 0 and merged_mf["bindings"]:
                        for pk, pv in list(merged_mf["bindings"].items())[:25]:
                            slice_pins.setdefault(pk, pv)
                    slice_props = local_props if ci == 0 else None
                    css_inv = (
                        {"classes": js_classes or [], "css_prefixes": js_prefixes or []}
                        if (ci == 0 and (js_classes or js_prefixes))
                        else None
                    )
                    u_msg = build_manifest_user_prompt(
                        code_excerpt=ext["normalized_code"],
                        ui_context=ui_ctx,
                        js_bindings=b_slice,
                        css_inventory=css_inv,
                        mangled_props=slice_props or None,
                        ambiguous_sites=ambig_sites if ci == 0 else None,
                        pinned_v1_symbols=slice_pins or None,
                        imported_signatures=imp_sigs or None,
                        emit_types=bool(args.emit_types and ci == 0),
                    )
                    guided = not args.no_guided
                    schema = (
                        build_manifest_json_schema(
                            js_bindings=b_slice,
                            css_inventory=css_inv,
                            mangled_props=slice_props or None,
                            ambiguous_sites=ambig_sites if ci == 0 else None,
                            pinned_v1_symbols=slice_pins or None,
                        )
                        if guided and not args.emit_types and client.backend in ("vllm", "sglang", "openai", "llamacpp", "ollama")
                        else None
                    )
                    gbnf = (
                        build_manifest_gbnf(js_bindings=b_slice, mangled_props=slice_props or None, pinned_v1_symbols=slice_pins or None)
                        if guided and not args.emit_types and client.backend == "llamacpp"
                        else None
                    )
                    res = client.sample_manifest(
                        messages=[{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                        json_schema=schema, gbnf_grammar=gbnf,
                        image_path=site.get("screenshot_path"),
                        temperature=args.temperature, max_tokens=args.max_tokens,
                    )[0]
                    tot_toks += int(res.get("tokens", 0))
                    mf = res.get("manifest") or {}
                    if ci == 0 and mf.get("virtualPath"):
                        merged_mf["virtualPath"] = str(mf["virtualPath"])
                    for bucket in ("bindings", "prop_renames", "site_resolutions", "classes", "css_prefixes", "types"):
                        if isinstance(mf.get(bucket), dict):
                            merged_mf[bucket].update(mf[bucket])
                    merged_confs.update(res.get("confidences") or {})
                merged_mf["bindings"].update(pre)
                merged_mf["prop_renames"].update(global_prop_renames)
                s0_exps = [v for k, v in merged_mf["bindings"].items() if k.startswith("s0:")][:10]
                named_by_id[str(m["id"])] = (merged_mf["virtualPath"], s0_exps)
                records.append({"mod": m, "ext": ext, "pre": pre, "ui_ctx": ui_ctx, "mf": merged_mf, "confs": merged_confs})

            # Pillar 5: Focus-On-Demand 2nd-Pass Edit-Target Deep Refinement (only on 2-5 focused modules!)
            focused_written: list[str] = []
            focus_ctx = site.get("focus_context")
            if focus_ctx or args.focus_text or args.focus_selector:
                needles = set()
                if focus_ctx:
                    for s in [focus_ctx.get("id", ""), focus_ctx.get("text", ""), focus_ctx.get("aria_label", ""), *(focus_ctx.get("nearby_ids") or []), *(focus_ctx.get("component_stack") or [])]:
                        if s and len(str(s).strip()) >= 3:
                            needles.add(str(s).strip().lower())
                if args.focus_text:
                    needles.add(args.focus_text.strip().lower())
                if args.focus_selector:
                    needles.add(args.focus_selector.lstrip("#.").strip().lower())

                scored_mods = []
                for rec in records:
                    hay = (rec["ext"]["normalized_code"] + " " + rec["mf"]["virtualPath"]).lower()
                    hits = sum(1 for nd in needles if nd and nd in hay)
                    if hits > 0:
                        scored_mods.append((hits, rec))
                scored_mods.sort(key=lambda x: x[0], reverse=True)
                focus_recs = [r for _, r in scored_mods[:4]]
                # Also pull 1-hop direct dependencies of focused modules
                focus_ids = {str(r["mod"]["id"]) for r in focus_recs}
                for r in list(focus_recs):
                    for dep_id in (r["mod"].get("deps") or []):
                        if str(dep_id) not in focus_ids and len(focus_recs) < 5:
                            for cand in records:
                                if str(cand["mod"]["id"]) == str(dep_id):
                                    focus_recs.append(cand)
                                    focus_ids.add(str(dep_id))
                                    break

                for rec in focus_recs:
                    deep_ui = {**(rec["ui_ctx"] or {}), **({"focused_widget": focus_ctx} if focus_ctx else {})}
                    full_sigs = {dvp: dexps for mid, (dvp, dexps) in named_by_id.items() if mid != str(rec["mod"]["id"]) and dexps}
                    low_b = [b for b in (rec["ext"].get("bindings") or []) if b["key"] not in rec["pre"] and rec["confs"].get(b["key"], 0.0) < 0.90][:38]
                    high_pins = {k: v for k, v in rec["mf"]["bindings"].items() if k in rec["pre"] or rec["confs"].get(k, 0.0) >= 0.90}
                    if not low_b and not args.emit_types:
                        continue
                    deep_msg = build_manifest_user_prompt(
                        code_excerpt=rec["ext"]["normalized_code"],
                        ui_context=deep_ui,
                        js_bindings=low_b or (rec["ext"].get("bindings") or [])[:25],
                        pinned_v1_symbols=high_pins or None,
                        pinned_virtual_path=rec["mf"].get("virtualPath"),
                        imported_signatures=full_sigs or None,
                        emit_types=True,
                    )
                    d_res = client.sample_manifest(
                        messages=[{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": deep_msg}],
                        image_path=site.get("screenshot_path"),
                        temperature=0.0, max_tokens=args.max_tokens,
                    )[0]
                    tot_toks += int(d_res.get("tokens", 0))
                    dmf = d_res.get("manifest") or {}
                    if d_res.get("json_ok") and isinstance(dmf, dict):
                        if isinstance(dmf.get("bindings"), dict):
                            rec["mf"]["bindings"].update(dmf["bindings"])
                        if isinstance(dmf.get("types"), dict):
                            rec["mf"]["types"].update(dmf["types"])
                        rec["mf"]["bindings"].update(rec["pre"])
                        focused_written.append(rec["mf"]["virtualPath"])

            # Apply AST renames + optional JSDoc types + chained sourcemaps + collision repair & write files
            written = []
            used_paths: set[str] = {str(nf["virtualPath"]).lstrip("/").replace("..", "_") for nf in (site.get("native_files") or [])}
            tot_cols = 0
            tot_chained = 0
            tot_jsdoc = 0
            tot_formal_ok = 0
            for rec in records:
                full_mf = dict(rec["mf"])
                if args.abstain_threshold > 0.0 and rec["confs"]:
                    full_mf["bindings"] = {
                        k: v for k, v in full_mf["bindings"].items()
                        if k in rec["pre"] or rec["confs"].get(k, 1.0) >= args.abstain_threshold
                    }
                applied = _run_node(ENGINE, ["--mode", "apply-js"], {
                    "code": rec["ext"]["normalized_code"],
                    "already_normalized": True,
                    "norm_sourcemap": rec["ext"].get("norm_sourcemap"),
                    "closure_mode": bool(rec["ext"].get("closure_mode")),
                    "verify_parity": bool(args.verify_parity),
                    "manifest": full_mf,
                })
                col_details = (applied.get("stats") or {}).get("collision_details") or []
                if not args.no_repair_collisions and col_details:
                    full_mf, rep_toks = _run_collision_repair(client, col_details, full_mf, rec["ui_ctx"])
                    tot_toks += rep_toks
                    applied = _run_node(ENGINE, ["--mode", "apply-js"], {
                        "code": rec["ext"]["normalized_code"],
                        "already_normalized": True,
                        "norm_sourcemap": rec["ext"].get("norm_sourcemap"),
                        "closure_mode": bool(rec["ext"].get("closure_mode")),
                        "verify_parity": bool(args.verify_parity),
                        "manifest": full_mf,
                    })
                st = applied.get("stats") or {}
                tot_cols += int(st.get("collisions", 0))
                tot_jsdoc += int(st.get("jsdoc_injected", 0))
                if st.get("sourcemap_chained"):
                    tot_chained += 1
                try:
                    fchk = get_rpc_pool(size=4).call("verify-formal", {
                        "mode": "js",
                        "orig_code": rec["ext"]["normalized_code"],
                        "ren_code": applied.get("code") or "",
                        "prop_renames": full_mf.get("prop_renames") or {},
                    })
                    if fchk.get("formally_equivalent"):
                        tot_formal_ok += 1
                except Exception as error:
                    raise RuntimeError("static_verification_unavailable") from error
                if not applied.get("ok") or not fchk.get("formally_equivalent"):
                    raise RuntimeError("site_module_verification_failed")
                raw_vp = str(full_mf.get("virtualPath") or f"src/{rec['mod']['id']}.js").lstrip("/").replace("..", "_")
                vp = raw_vp
                suf = 2
                while vp in used_paths:
                    p_vp = Path(raw_vp)
                    vp = str(p_vp.with_name(f"{p_vp.stem}_{suf}{p_vp.suffix or '.js'}"))
                    suf += 1
                used_paths.add(vp)
                dst = out_dir / vp
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_text(applied["code"], encoding="utf-8")
                if applied.get("sourcemap"):
                    (dst.parent / (dst.name + ".map")).write_text(json.dumps(applied["sourcemap"], indent=2), encoding="utf-8")
                written.append(vp)
            # Automatically decompile & lift any captured WebAssembly (.wasm) binaries!
            wasm_written = []
            for wm in site.get("wasm_modules") or []:
                if not wm.get("ok") or not wm.get("decompiled_code"):
                    continue
                w_vp = f"src/wasm/{Path(wm.get('filename', 'module.wasm')).stem}.decompiled.c"
                w_dst = out_dir / w_vp
                w_dst.parent.mkdir(parents=True, exist_ok=True)
                w_dst.write_text(wm["decompiled_code"], encoding="utf-8")
                wasm_written.append(w_vp)

            url_summary = {
                "ok": True, "url": args.url, "site_stats": site.get("stats"),
                "live_ui_ax": (site.get("live_ui") or {}).get("ax_controls", [])[:10],
                "focus_context": focus_ctx,
                "focus_refined_modules": focused_written,
                "cross_module_props_named": len(global_prop_renames),
                "jsdoc_injected": tot_jsdoc,
                "vendor_skipped": site.get("vendor_chunks"),
                "first_party_written": written, "wasm_written": wasm_written,
                "screenshot_path": site.get("screenshot_path"),
                "collisions": tot_cols,
                "formal_certified": f"{tot_formal_ok}/{len(records)}",
                "sourcemaps_chained": tot_chained, "total_tokens": tot_toks,
            }
            shutil.copytree(out_dir, requested_out_dir, dirs_exist_ok=True)
            if url_summary.get("screenshot_path"):
                url_summary["screenshot_path"] = str(url_summary["screenshot_path"]).replace(str(out_dir), str(requested_out_dir))
            if args.json:
                print(json.dumps(url_summary, indent=2))
            else:
                print(format_sourcemedic_report(url_summary), file=sys.stderr)
                print(json.dumps(url_summary, indent=2))
            return 0
        finally:
            client.close()
            site_stage.cleanup()

    if not args.input:
        ap.error("Provide either --input <file>, --url <url>, or --diagnose")
    raw_text = args.input.read_text(encoding="utf-8")
    mode = "unbundle" if args.unbundle_dir else args.mode
    if args.rewrite_reflection and (mode != "manifest" or args.input.suffix.lower() not in (".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx")):
        ap.error("--rewrite-reflection currently requires --input JavaScript in manifest mode")

    if mode in ("manifest", "unbundle"):
        client = UnifiedManifestClient(
            backend=args.backend,
            model=args.model,
            checkpoint=args.checkpoint,
            base_url=args.base_url,
            api_key=args.api_key,
            effort=args.effort,
        )
        try:
            if mode == "unbundle":
                out_dir = args.unbundle_dir or Path("unbundled_src")
                summary = deminify_unbundle_repo(
                    raw_text,
                    out_dir=out_dir,
                    client=client,
                    temperature=args.temperature,
                    max_tokens=args.max_tokens,
                    guided=not args.no_guided,
                    repair_collisions=not args.no_repair_collisions,
                    refine_low_conf=not args.no_refine_low_conf,
                    verify_rebundle=not args.no_verify_rebundle,
                    csp_rounds=args.csp_rounds,
                    z3_topk=args.z3_topk,
                    allow_retrace=not args.no_retrace,
                    retrace_rounds=max(1, args.retrace_rounds) if not args.no_retrace else 0,
                    verify_parity=args.verify_parity,
                    parity_harness=args.parity_harness.read_text() if args.parity_harness else "",
                    function_probes=json.loads(args.function_probes.read_text()) if args.function_probes else None,
                    screenshot_path=str(args.screenshot) if args.screenshot else None,
                    max_workers=args.chunk_workers,
                )
                if args.json:
                    print(json.dumps(summary, indent=2))
                else:
                    print(format_sourcemedic_report(summary))
                return 0

            is_js = args.input.suffix.lower() in (".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx")
            prev_code = args.sticky_prev.read_text(encoding="utf-8") if args.sticky_prev else None
            prev_mf = json.loads(args.sticky_prev_manifest.read_text(encoding="utf-8")) if args.sticky_prev_manifest else None

            out_code, manifest, sourcemaps, stats = deminify_manifest(
                raw_text,
                is_js_only=is_js,
                client=client,
                temperature=args.temperature,
                max_tokens=args.max_tokens,
                guided=not args.no_guided,
                repair_collisions=not args.no_repair_collisions,
                csp_rounds=args.csp_rounds,
                allow_retrace=not args.no_retrace,
                retrace_rounds=args.retrace_rounds,
                verify_parity=args.verify_parity,
                parity_harness=args.parity_harness.read_text() if args.parity_harness else "",
                function_probes=json.loads(args.function_probes.read_text()) if args.function_probes else None,
                z3_topk=args.z3_topk,
                screenshot_path=str(args.screenshot) if args.screenshot else None,
                emit_types=args.emit_types,
                sticky_prev_code=prev_code,
                sticky_prev_manifest=prev_mf,
                rewrite_reflection=args.rewrite_reflection,
            )
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(out_code, encoding="utf-8")
            else:
                sys.stdout.write(out_code)
            if args.manifest_out:
                args.manifest_out.parent.mkdir(parents=True, exist_ok=True)
                args.manifest_out.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
            if args.sourcemap_out and sourcemaps:
                args.sourcemap_out.parent.mkdir(parents=True, exist_ok=True)
                if len(sourcemaps) == 1:
                    args.sourcemap_out.write_text(json.dumps(sourcemaps[0]["map"], indent=2), encoding="utf-8")
                else:
                    # Multi-script HTML page: write per-script maps alongside an index manifest!
                    index_entries = []
                    for sm_item in sourcemaps:
                        sidx = sm_item.get("script_idx", 0)
                        per_path = args.sourcemap_out.with_name(f"{args.sourcemap_out.stem}.script_{sidx}{args.sourcemap_out.suffix or '.map'}")
                        per_path.write_text(json.dumps(sm_item["map"], indent=2), encoding="utf-8")
                        index_entries.append({"script_idx": sidx, "virtualPath": sm_item.get("virtualPath"), "map_file": per_path.name, "map": sm_item["map"]})
                    args.sourcemap_out.write_text(json.dumps({"version": 3, "multi_script": True, "scripts": index_entries}, indent=2), encoding="utf-8")
            report_payload = {
                "ok": True,
                "backend": args.backend,
                "manifest": manifest,
                "sourcemaps": sourcemaps,
                "sourcemap_path": str(args.sourcemap_out) if (args.sourcemap_out and sourcemaps) else "",
                "stats": stats,
            }
            if args.json:
                print(json.dumps(report_payload, indent=2), file=sys.stderr)
            else:
                print(format_sourcemedic_report(report_payload), file=sys.stderr)
            return 0
        finally:
            client.close()


if __name__ == "__main__":
    raise SystemExit(main())
