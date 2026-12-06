"""SourceMedic `POST /v1/heal`: request validation, inference, verification and the response contract.

The standalone service (`scripts/server.py`) and servers that embed SourceMedic next to other models
both call `HealService.heal`, so the heal contract lives in one place. HTTP concerns such as
authentication, body limits, status codes and metrics stay with the embedding server: map
`BadRequestError` to 400, `PayloadTooLargeError` to 413, and a result with `ok: false` to 422.
"""

from __future__ import annotations

import base64
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import time
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
SCHEMA_VERSION = "sourcemedic.heal.v1"
MODEL_ALIAS = "athelas-26b"
UNBUNDLE_THRESHOLD_CHARS = 40_000
MAX_SCREENSHOT_DATA_URL_BYTES = int(1.5 * 1024 * 1024)  # 1.5 MiB hard cap on base64 screenshot data URLs
MAX_SCREENSHOT_PIXELS = 4096 * 4096
ISOLATION_PROBE = """
import { runIsolated } from './isolated_execution.mjs';
const result = runIsolated('decoder', { preambleCode: '', calls: [], maxCalls: 0, timeoutMs: 100 }, { timeoutMs: 10000 });
if (!result || typeof result.glossary !== 'object') throw new Error('unexpected isolated worker reply');
process.stdout.write(JSON.stringify({ node: process.version }));
"""


class PayloadTooLargeError(ValueError):
    """Raised when an HTTP request body or embedded data URL exceeds size limits (HTTP 413)."""


class BadRequestError(ValueError):
    """Raised when an HTTP request violates API input safety constraints (HTTP 400)."""


def check_runtime_isolation(timeout_s: float = 20.0) -> dict[str, Any]:
    """Run one no-op job through the same Bubblewrap boundary used for runtime parity checks."""
    t0 = time.monotonic()
    try:
        proc = subprocess.run(["node", "--input-type=module", "-e", ISOLATION_PROBE], cwd=HERE,
                              capture_output=True, text=True, timeout=timeout_s)
    except (OSError, subprocess.TimeoutExpired) as error:
        return {"available": False, "error": f"{type(error).__name__}: {error}"[:300]}
    if proc.returncode != 0:
        lines = [line.strip() for line in (proc.stderr or "").splitlines() if line.strip()]
        errors = [line for line in lines if "Error" in line or "error" in line] or lines
        return {"available": False, "error": (errors[-1] if errors else f"exit {proc.returncode}")[:300]}
    try:
        node = json.loads(proc.stdout).get("node")
    except ValueError:
        node = None
    return {"available": True, "node": node, "checked_ms": round((time.monotonic() - t0) * 1000, 1)}


def decode_screenshot_data_url(data_url: str) -> str | None:
    """Decode `data:image/...;base64,...` into a temporary PNG resized <= 640x400."""
    raw = str(data_url or "").strip()
    if not raw.startswith("data:image/"):
        return None
    comma_idx = raw.find(",")
    if comma_idx < 0:
        return None
    header = raw[:comma_idx].lower()
    b64_part = raw[comma_idx + 1 :]
    if ";base64" not in header:
        return None
    try:
        img_bytes = base64.b64decode(b64_part, validate=False)
    except ValueError:
        return None
    fd, tmp_path = tempfile.mkstemp(prefix="sourcemedic-shot-", suffix=".png")
    os.close(fd)
    try:
        import io
        from PIL import Image

        with Image.open(io.BytesIO(img_bytes)) as im:
            # Check dimensions from the header before decoding: a small PNG can expand to gigabytes.
            if im.width * im.height > MAX_SCREENSHOT_PIXELS:
                raise ValueError("screenshot dimensions too large")
            im.thumbnail((640, 400))
            im.convert("RGB").save(tmp_path, format="PNG", optimize=True)
        return tmp_path
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        return None



def extract_binding_inventory(code: str, css: str = "", html: str = "") -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Lightweight deterministic extraction of mangled JS/CSS keys for `/v1/heal`."""
    js_bindings: list[dict[str, Any]] = []
    seen: set[str] = set()
    fn_idx = 0
    for m in re.finditer(r"\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)", code or ""):
        fn_idx += 1
        fn_name = m.group(1)
        if fn_name not in seen and len(fn_name) <= 3:
            seen.add(fn_name)
            js_bindings.append({
                "key": f"s0:{fn_name}",
                "name": fn_name,
                "kind": "hoisted",
                "refs": max(1, len(re.findall(rf"\b{re.escape(fn_name)}\b", code))),
                "snippet": m.group(0)[:90],
            })
        for p in [x.strip() for x in m.group(2).split(",") if x.strip()]:
            if re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", p) and len(p) <= 3 and p not in seen:
                seen.add(p)
                js_bindings.append({
                    "key": f"s{fn_idx}:{p}",
                    "name": p,
                    "kind": "param",
                    "refs": max(1, len(re.findall(rf"\b{re.escape(p)}\b", code))),
                    "snippet": m.group(0)[:90],
                })
    for m in re.finditer(r"\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=", code or ""):
        vn = m.group(1)
        if vn not in seen and len(vn) <= 3:
            seen.add(vn)
            js_bindings.append({
                "key": f"s0:{vn}",
                "name": vn,
                "kind": "var",
                "refs": max(1, len(re.findall(rf"\b{re.escape(vn)}\b", code))),
                "snippet": code[max(0, m.start()) : m.end() + 40][:90],
            })

    classes: dict[str, str] = {}
    ids: dict[str, str] = {}
    css_vars: dict[str, str] = {}
    keyframes: dict[str, str] = {}
    css_blob = f"{css or ''}\n{html or ''}"
    for m in re.finditer(r"\.([a-zA-Z_-][a-zA-Z0-9_-]{1,24})\b", css or ""):
        classes.setdefault(m.group(1), m.group(0))
    for m in re.finditer(r"#([a-zA-Z_-][a-zA-Z0-9_-]{1,24})\b", css or ""):
        ids.setdefault(m.group(1), m.group(0))
    for m in re.finditer(r"(--[a-zA-Z0-9_-]{2,32})\s*:", css_blob):
        css_vars.setdefault(m.group(1), m.group(0))
    for m in re.finditer(r"@keyframes\s+([a-zA-Z0-9_-]{2,32})", css_blob):
        keyframes.setdefault(m.group(1), m.group(0))

    return js_bindings, {"classes": classes, "ids": ids, "css_vars": css_vars, "keyframes": keyframes}



def extract_warm_pins(payload: dict[str, Any]) -> tuple[dict[str, str], str | None]:
    """Merge optional `fuzzy_warm_priors` and `pinned_v1_symbols` passed by Vitamin Cloud gateway."""
    merged: dict[str, str] = {}
    pinned_vp: str | None = None
    warm = payload.get("fuzzy_warm_priors")
    if isinstance(warm, dict):
        vp_cand = warm.get("virtualPath")
        if isinstance(vp_cand, str) and vp_cand.strip():
            pinned_vp = vp_cand.strip()
        warm_bindings = warm.get("bindings")
        if isinstance(warm_bindings, dict):
            for k, v in warm_bindings.items():
                if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip():
                    merged[k.strip()] = v.strip()
    pins = payload.get("pinned_v1_symbols")
    if isinstance(pins, dict):
        for k, v in pins.items():
            if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip():
                merged[k.strip()] = v.strip()
    return merged, pinned_vp


def mock_heal_manifest(payload: dict[str, Any]) -> dict[str, Any]:
    """Deterministic pre-named SourceMedic / Athelas manifest in `--mock-mode`."""
    code = str(payload.get("code") or "")
    css = str(payload.get("css") or "")
    html = str(payload.get("html") or "")
    filename = str(payload.get("filename") or "src/app.js")
    js_bindings, css_inv = extract_binding_inventory(code, css, html)
    warm_pins, pinned_vp = extract_warm_pins(payload)

    bindings: dict[str, str] = {}
    used_names: set[str] = set()
    for i, b in enumerate(js_bindings):
        k = b["key"]
        raw_name = b.get("name", "")
        if k in warm_pins:
            cand = warm_pins[k]
        elif raw_name and raw_name in warm_pins:
            cand = warm_pins[raw_name]
        else:
            snip = b.get("snippet", "").lower()
            if "render" in code.lower() and b["kind"] == "hoisted" and i == 0:
                cand = "renderComponent"
            elif "fetch" in snip:
                cand = "fetchData"
            elif "price" in snip or "total" in snip:
                cand = "calculateTotal"
            elif b["kind"] == "param":
                cand = f"inputParam{i + 1}"
            else:
                cand = f"healedSymbol{i + 1}"
            while cand in used_names:
                cand = f"{cand}_{i + 1}"
        used_names.add(cand)
        bindings[k] = cand

    classes = {k: f"sliverback-{k.lower()}" for k in css_inv["classes"]}
    ids = {k: f"sliverback-{k.lower()}" for k in css_inv["ids"]}
    css_vars = {k: k for k in css_inv["css_vars"]}
    keyframes = {k: f"anim-{k.lower()}" for k in css_inv["keyframes"]}

    vp = filename if filename.startswith("src/") else (pinned_vp or f"src/{Path(filename).name or 'app.js'}")
    return {
        "virtualPath": vp,
        "summary": f"Deterministically healed {len(bindings)} JS bindings and {len(classes) + len(ids)} CSS tokens.",
        "bindings": bindings,
        "classes": classes,
        "ids": ids,
        "css_vars": css_vars,
        "keyframes": keyframes,
    }



def decode_http_screenshot(body: dict[str, Any]) -> str | None:
    """Reject raw `screenshot_path` over HTTP and decode a bounded `screenshot_data_url` (<= 1.5 MiB)."""
    if body.get("screenshot_path"):
        raise BadRequestError("screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths")
    raw_url = body.get("screenshot_data_url")
    if not raw_url:
        return None
    url_str = str(raw_url)
    if len(url_str.encode("utf-8")) > MAX_SCREENSHOT_DATA_URL_BYTES:
        raise PayloadTooLargeError(f"screenshot_data_url exceeds {MAX_SCREENSHOT_DATA_URL_BYTES} bytes limit")
    tmp_path = decode_screenshot_data_url(url_str)
    if tmp_path is None:
        raise BadRequestError("invalid_screenshot_data_url")
    return tmp_path


def verified_guard(body: dict[str, Any], out: dict[str, Any]) -> dict[str, Any]:
    """Last line of defence: a response marked verified must carry the checks the request asked for."""
    if out.get("ok") is not True or out.get("status") != "verified":
        return out
    verification = out.get("verification") or {}
    missing = None
    if verification.get("static_rename_checks") != "passed":
        missing = "static_rename_checks"
    elif body.get("verify_parity") and verification.get("runtime_parity") != "passed":
        missing = "runtime_parity"
    if missing is None:
        return out
    kept = {k: out[k] for k in ("schema_version", "model", "manifest_only", "latency_ms", "provenance", "verification") if k in out}
    return {**kept, "ok": False, "status": "rejected", "complete": False, "error": f"verification_incomplete: {missing}"}


CSP_SOLVERS = ("z3", "greedy")
# `use_csp` selects one of these presets; the individual fields override it. `use_csp: true` adds
# LLM repair and re-request rounds, which cost extra model calls.
CSP_PRESETS = {
    True: {"solver": "z3", "z3_topk": 1, "csp_rounds": 2, "refine": True, "auto_escalate": True},
    False: {"solver": "z3", "z3_topk": 1, "csp_rounds": 0, "refine": False, "auto_escalate": False},
}
DEFAULT_USE_CSP = True


CSP_FIELDS = ("use_csp", "solver", "z3_topk", "csp_rounds", "refine", "auto_escalate")


def resolve_csp_options(body: dict[str, Any], overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Effective collision-resolution and refinement settings for one request.

    `overrides` are operator settings that win over the request, for example to cap model calls
    or to run an ablation through an unchanged client. `use_csp` there selects the preset.
    """
    merged = {**body, **(overrides or {})}
    use_csp = bool(merged.get("use_csp", DEFAULT_USE_CSP))
    options = {"use_csp": use_csp, **CSP_PRESETS[use_csp]}
    for field in ("solver", "refine", "auto_escalate"):
        if field in merged:
            options[field] = merged[field]
    if "csp_rounds" in merged:
        options["csp_rounds"] = min(max(0, int(merged["csp_rounds"])), 3)
    if "z3_topk" in merged:
        options["z3_topk"] = min(max(1, int(merged["z3_topk"])), 3)
    if overrides:
        options["operator_overrides"] = sorted(overrides)
    return options


def validate_csp_overrides(overrides: dict[str, Any]) -> dict[str, Any]:
    """Check operator CSP overrides with the request rules; raises ValueError."""
    unknown = sorted(set(overrides) - set(CSP_FIELDS))
    if unknown:
        raise ValueError("unknown CSP override fields: " + ", ".join(unknown))
    try:
        validate_heal_request(overrides)
    except BadRequestError as error:
        raise ValueError(str(error)) from error
    return dict(overrides)


def first_map(sourcemaps: Any) -> dict[str, Any] | None:
    """The map of a single-entry `sourcemaps` list, else None."""
    if isinstance(sourcemaps, list) and len(sourcemaps) == 1 and isinstance(sourcemaps[0], dict):
        return sourcemaps[0].get("map") if isinstance(sourcemaps[0].get("map"), dict) else None
    return None


def attach_source_maps(rpc: Any, out: dict[str, Any], *, shipped: str, filename: str,
                       modules: list[dict[str, str]]) -> list[dict[str, Any]]:
    """Add `source_map` (for the shipped asset) and its check to a heal response.

    The map's generated file is the shipped input and its sources are the recovered files, so it
    can be attached to the deployed asset. `sourcemaps` becomes one readable map per recovered file
    back to the shipped input. Returns the readable maps in module order.
    """
    built = rpc.call("shipped-map", {"shipped": shipped, "file": Path(filename).name or "shipped.js", "modules": modules})
    report = built.get("report") or {}
    verification = out.setdefault("verification", {}) or {}
    out["verification"] = verification
    if built.get("map"):
        out["source_map"] = built["map"]
        verification["source_map"] = "passed" if report.get("ok") else "failed"
    else:
        verification["source_map"] = "unavailable"
    out["source_map_report"] = {k: report.get(k) for k in (
        "coverage", "tokens", "mapped", "identifier_coverage", "identifiers", "identifiers_mapped", "mismatches", "error")
        if k in report}
    readable = built.get("readable") or []
    if len(modules) == 1 and readable and readable[0].get("map"):
        out["sourcemaps"] = [{"script_idx": 0, "virtualPath": modules[0]["path"], "map": readable[0]["map"],
                              "anchored_to": "shipped_input"}]
    return readable


def validate_heal_request(body: dict[str, Any]) -> None:
    """Reject wrongly typed fields with `BadRequestError`; unknown fields are ignored."""
    for field in ("code", "html", "filename", "parity_harness", "pinned_virtual_path", "screenshot_data_url"):
        if field in body and not isinstance(body[field], str):
            raise BadRequestError(f"{field}_must_be_string")
    for field in ("manifest_only", "verify_parity", "rewrite_reflection", "use_csp", "allow_retrace", "refine",
                  "auto_escalate"):
        if field in body and not isinstance(body[field], bool):
            raise BadRequestError(f"{field}_must_be_boolean")
    for field in ("max_segments", "max_sub_slices", "csp_rounds", "z3_topk"):
        if field in body and type(body[field]) is not int:
            raise BadRequestError(f"{field}_must_be_integer")
    if "solver" in body and body["solver"] not in CSP_SOLVERS:
        raise BadRequestError("solver_must_be_z3_or_greedy")
    for field in ("pinned_v1_symbols", "fuzzy_warm_priors"):
        if field in body and not isinstance(body[field], dict):
            raise BadRequestError(f"{field}_must_be_object")
    probes = body.get("function_probes", [])
    if not isinstance(probes, list) or not all(
            isinstance(p, dict) and isinstance(p.get("target"), str) and isinstance(p.get("args"), list)
            and isinstance(p.get("resultArgs", []), list) for p in probes):
        raise BadRequestError("function_probes_must_be_array_of_target_args_objects")


class HealService:
    """Complete-or-rejected healing for one inference client.

    `get_client` returns the inference client (called per request, so the embedder may create it
    lazily). `provenance` is echoed in responses, for example the checkpoint, backend and base model.
    `isolation` holds the `check_runtime_isolation()` result; when it reports the sandbox unavailable,
    runtime parity requests are rejected before inference.
    """

    def __init__(self, *, get_client: Callable[[], Any], mock_mode: bool = False, max_tokens: int = 2048,
                 provenance: dict[str, Any] | None = None, isolation: dict[str, Any] | None = None,
                 csp_overrides: dict[str, Any] | None = None) -> None:
        self.get_client = get_client
        self.csp_overrides = validate_csp_overrides(csp_overrides or {})
        self.mock_mode = bool(mock_mode)
        self.max_tokens = int(max_tokens)
        self.provenance = dict(provenance or {})
        self.isolation: dict[str, Any] = dict(isolation or {"available": None, "error": "not_checked"})

    def heal(self, body: dict[str, Any]) -> dict[str, Any]:
        """Return a `sourcemedic.heal.v1` result. Raises `BadRequestError` or `PayloadTooLargeError`."""
        validate_heal_request(body)
        return verified_guard(body, self._heal(body))

    def _heal(self, body: dict[str, Any]) -> dict[str, Any]:
        t0 = time.monotonic()
        shot = decode_http_screenshot(body)
        manifest_only = bool(body.get("manifest_only", False))
        base = {"schema_version": SCHEMA_VERSION, "model": MODEL_ALIAS,
                "manifest_only": manifest_only}
        def finish(result: dict[str, Any]) -> dict[str, Any]:
            return {**base, **result, "latency_ms": round((time.monotonic() - t0) * 1000, 2)}
        try:
            code = str(body.get("code") or "")
            html = str(body.get("html") or "")
            if bool(code.strip()) == bool(html.strip()):
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "provide_code_or_html"})
            if html.strip() and body.get("verify_parity"):
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "html_runtime_checks_require_browser_tests"})
            if body.get("verify_parity") and self.isolation.get("available") is False and not self.mock_mode:
                return finish({"ok": False, "status": "rejected", "complete": False,
                    "error": "runtime_isolation_unavailable: " + str(self.isolation.get("error") or "")})
            explicit_pins, _ = extract_warm_pins({"pinned_v1_symbols": body.get("pinned_v1_symbols")})
            soft_hints, _ = extract_warm_pins({"fuzzy_warm_priors": body.get("fuzzy_warm_priors")})
            pinned_vp = str(body.get("pinned_virtual_path") or "").strip() or None
            if self.mock_mode:
                manifest = mock_heal_manifest(body)
                return finish({"ok": True, "status": "mock", "complete": True, "manifest": manifest,
                    "fuzzy_warm_used": bool(soft_hints or explicit_pins),
                    "verification": {"static_rename_checks": "not_run", "runtime_parity": "not_run"},
                    "tokens": max(20, len(json.dumps(manifest)) // 4)})
            from csp_refinement_harness import CSPRefinementHarness
            rewrite_reflection = bool(body.get("rewrite_reflection", False))
            if rewrite_reflection and (html.strip() or len(code) > UNBUNDLE_THRESHOLD_CHARS):
                return finish({"ok": False, "status": "rejected", "complete": False,
                    "error": "reflection_rewrite_requires_single_js_module_or_browser_workspace"})
            csp = resolve_csp_options(body, self.csp_overrides)
            harness = CSPRefinementHarness(client=self.get_client(),
                max_csp_rounds=csp["csp_rounds"], z3_topk=csp["z3_topk"], guided=False, solver=csp["solver"],
                auto_escalate=csp["auto_escalate"], refine_low_conf=csp["refine"],
                allow_retrace=bool(body.get("allow_retrace", False)),
                max_retrace_rounds=1 if body.get("allow_retrace") else 0,
                temperature=0.0, max_tokens=self.max_tokens,
                verify_parity=bool(body.get("verify_parity", False)) and len(code) <= UNBUNDLE_THRESHOLD_CHARS,
                parity_harness=str(body.get("parity_harness") or ""), function_probes=body.get("function_probes") or [])
            provenance = dict(self.provenance)
            ui_context = {"filename": str(body.get("filename") or "src/app.js")}
            if len(code) > UNBUNDLE_THRESHOLD_CHARS:
                # Reject an incomplete job before inference; never discard requested segments or slices.
                max_segments = min(max(1, int(body.get("max_segments", 6))), 10)
                max_sub_slices = min(max(1, int(body.get("max_sub_slices", 4))), 6)
                ub = harness.rpc.call("unbundle", {"code": code, "max_module_chars": 16000, "min_split_chars": 16000})
                raw_mods = ub.get("modules") or []
                if not ub.get("ok") or not raw_mods:
                    raise RuntimeError("unbundle_failed")
                if len(raw_mods) > max_segments or any(len(m.get("sub_slices") or []) > max_sub_slices for m in raw_mods):
                    return finish({"ok": False, "status": "rejected", "complete": False,
                        "error": "bundle_budget_exceeded", "truncated_segments": False,
                        "required_segments": len(raw_mods), "max_segments": max_segments, "provenance": provenance})
                if explicit_pins or pinned_vp:
                    return finish({"ok": False, "status": "rejected", "complete": False,
                        "error": "bundle_pins_require_single_module_requests"})
                result = harness.run_unbundled_codebase(code, ui_context=ui_context, screenshot_path=shot,
                    soft_hints=soft_hints or None, max_module_chars=16000, min_split_chars=16000,
                    max_retrace_segments=0, max_cross_csp_rounds=1, pre_unbundled=ub)
                if not result.get("ok"):
                    return finish({"ok": False, "status": "rejected", "complete": False,
                        "error": result.get("error") or "verification_failed",
                        "multi_chunk_certificate": result.get("multi_chunk_certificate"), "provenance": provenance})
                metadata = {str(m["id"]): m for m in raw_mods}
                modules = [{**metadata.get(str(m["id"]), {}), **m} for m in result["modules"]]
                # Return an executable bundle built by the bundler, never concatenated module fragments.
                with tempfile.TemporaryDirectory(prefix="sourcemedic-rebundle-") as stage:
                    rebundle = harness.rpc.call("rebundle", {"bundler": result["bundler"], "out_dir": stage, "modules": modules})
                    if not rebundle.get("ok"):
                        raise RuntimeError("rebundle_verification_failed")
                    if rebundle.get("external_imports"):
                        raise RuntimeError("external_bundle_dependencies_unsupported")
                    bundle_parity = None
                    if body.get("verify_parity"):
                        bundle_parity = harness.rpc.call("verify-runtime", {"orig_code": code,
                            "ren_code": rebundle["rebundled_code"], "options": {"harness": str(body.get("parity_harness") or ""), "functionProbes": body.get("function_probes") or []}})
                        if not bundle_parity.get("identical"):
                            raise RuntimeError("bundle_runtime_parity_not_verified")
                    module_outputs = []
                    for mod, virtual_path in zip(modules, rebundle["written_files"], strict=True):
                        item = {"id": mod["id"], "virtualPath": virtual_path,
                                "manifest": {**mod["manifest"], "virtualPath": virtual_path}}
                        if not manifest_only:
                            item["code"] = (Path(stage) / virtual_path).read_text(encoding="utf-8")
                        module_outputs.append(item)
                out = {"ok": True, "status": "verified", "complete": True, "unbundled": True,
                    "truncated_segments": False, "modules": module_outputs,
                    "manifests_by_module": {str(m["id"]): m["manifest"] for m in module_outputs},
                    "multi_chunk_certificate": result["multi_chunk_certificate"],
                    "verification": {"static_rename_checks": "passed", "rebundle": "passed", "runtime_parity": "passed" if bundle_parity else "not_run"},
                    "provenance": provenance, "fuzzy_warm_used": bool(soft_hints), "tokens": result["total_tokens"], "csp": csp}
                if not manifest_only:
                    out["code"] = rebundle["rebundled_code"]
                    readable = attach_source_maps(harness.rpc, out, shipped=code, filename=ui_context["filename"],
                        modules=[{"path": item["virtualPath"], "code": item["code"], "map": first_map(mod.get("sourcemaps"))}
                                 for item, mod in zip(module_outputs, modules, strict=True)])
                    for item, entry in zip(module_outputs, readable, strict=True):
                        item["sourcemap"] = entry.get("map")
                return finish(out)
            reflection_input = harness.rpc.call("extract-js", {"code": code, "rewrite_reflection": True}) if rewrite_reflection else None
            result = harness.run_module_or_page(html or code, is_js_only=not bool(html.strip()),
                ui_context=ui_context, screenshot_path=shot, pinned_v1=explicit_pins or None,
                pinned_vp=pinned_vp, soft_hints=soft_hints or None, pre_extracted=reflection_input)
            stats = result.get("stats") or {}
            out = {"ok": bool(result.get("ok")), "status": result.get("status", "rejected"),
                "complete": bool(result.get("ok")), "formal_certificate": stats.get("formal_certificate"),
                "verification": stats.get("verification"), "z3_maxsmt": stats.get("z3_maxsmt"),
                "csp_rounds_used": int(stats.get("csp_rounds_used", 0)), "tokens": int(stats.get("total_tokens", 0)),
                "csp": {**csp, **(stats.get("csp") or {})}, "name_confidence": stats.get("name_confidence"),
                "fuzzy_warm_used": bool(soft_hints), "provenance": provenance}
            if rewrite_reflection:
                out["reflection_rewrite"] = (reflection_input or {}).get("reflection")
                out["reflection_original_runtime"] = stats.get("reflection_original_runtime")
                out["static_verification_input"] = stats.get("static_verification_input", "normalized_input")
            if result.get("ok"):
                out["manifest"] = result["manifest"]
                if not manifest_only:
                    out["code"] = result["code"]
                    out["sourcemaps"] = result.get("sourcemaps") or []
                    if not html.strip():
                        virtual_path = str(result["manifest"].get("virtualPath") or "src/app.js")
                        attach_source_maps(harness.rpc, out, shipped=code, filename=ui_context["filename"],
                                           modules=[{"path": virtual_path, "code": result["code"],
                                                     "map": first_map(result.get("sourcemaps"))}])
            else:
                out["error"] = result.get("error") or "verification_failed"
            return finish(out)
        except Exception as error:
            return finish({"ok": False, "status": "rejected", "complete": False, "error": f"csp_heal_failed: {error}"})
        finally:
            if shot:
                try:
                    os.unlink(shot)
                except OSError:
                    pass


