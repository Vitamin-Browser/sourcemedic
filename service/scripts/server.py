#!/usr/bin/env python3
"""SourceMedic HTTP service (default `127.0.0.1:47822`).

Routes: `GET /v1/health`, `GET /metrics` and `POST /v1/heal`. Inference uses
Tinker, vLLM / SGLang / OpenAI-compatible servers, llama.cpp or Ollama, or the
deterministic zero-network `--mock-mode` for connectivity checks and CI.
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from model_release import resolve_athelas_checkpoint  # noqa: E402

SERVICE_NAME = "sourcemedic"
MODEL_ALIAS = "athelas-26b"
DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"


def _env(name: str, legacy: str | None = None, default: str = "") -> str:
    """Read SOURCEMEDIC_<name>, falling back to the legacy SLIVERBACK_<legacy> variable."""
    value = os.environ.get(f"SOURCEMEDIC_{name}")
    if value is None and legacy:
        value = os.environ.get(f"SLIVERBACK_{legacy}")
    return str(value if value is not None else default).strip()


def _env_number(name: str, legacy: str | None, default: float) -> float:
    raw = _env(name, legacy)
    try:
        return float(raw) if raw else default
    except ValueError as error:
        raise SystemExit(f"SOURCEMEDIC_{name} must be a number, got {raw!r}") from error


MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB hard cap on HTTP JSON bodies -> 413 on oversize
MAX_SCREENSHOT_DATA_URL_BYTES = int(1.5 * 1024 * 1024)  # 1.5 MiB hard cap on base64 screenshot data URLs
MAX_SCREENSHOT_PIXELS = 4096 * 4096
MAX_CONCURRENT_REQUESTS = max(2, int(_env_number("MAX_CONCURRENT_REQUESTS", "MAX_CONCURRENT_REQUESTS", 16)))
# Connection threads are separate from heal slots so idle keep-alive clients cannot starve health checks.
MAX_CONNECTIONS = max(MAX_CONCURRENT_REQUESTS * 4, int(_env_number("MAX_CONNECTIONS", None, 64)))
REQUEST_SOCKET_TIMEOUT_S = _env_number("REQUEST_TIMEOUT_S", "REQUEST_TIMEOUT_S", 30)
DRAIN_TIMEOUT_S = _env_number("DRAIN_TIMEOUT_S", None, 60)
UNBUNDLE_THRESHOLD_CHARS = 40_000
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
ALLOWED_CORS_ORIGIN_RE = re.compile(
    r"^(?:https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?|(?:chrome|moz)-extension://[A-Za-z0-9_-]{8,64})$",
    re.IGNORECASE,
)
ISOLATION_PROBE = """
import { runIsolated } from './src/isolated_execution.mjs';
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
        proc = subprocess.run(["node", "--input-type=module", "-e", ISOLATION_PROBE], cwd=ROOT,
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


def _normalize_backend_name(backend: str) -> str:
    b = str(backend or "tinker").strip().lower()
    if b == "openai_compat":
        return "openai"
    return b


def _decode_data_url_to_temp_png(data_url: str) -> str | None:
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



def _extract_binding_inventory_from_code(code: str, css: str = "", html: str = "") -> tuple[list[dict[str, Any]], dict[str, Any]]:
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



def _extract_warm_pins(payload: dict[str, Any]) -> tuple[dict[str, str], str | None]:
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


def _mock_heal_manifest(payload: dict[str, Any]) -> dict[str, Any]:
    """Deterministic pre-named SourceMedic / Athelas manifest in `--mock-mode`."""
    code = str(payload.get("code") or "")
    css = str(payload.get("css") or "")
    html = str(payload.get("html") or "")
    filename = str(payload.get("filename") or "src/app.js")
    js_bindings, css_inv = _extract_binding_inventory_from_code(code, css, html)
    warm_pins, pinned_vp = _extract_warm_pins(payload)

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



class ModelServerRuntime:
    """Thread-safe inference client, request handler and metrics collector."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.backend = str(args.backend).lower()
        self.client_backend = _normalize_backend_name(self.backend)
        self.mock_mode = bool(args.mock_mode)
        self.bind_host = str(getattr(args, "host", "127.0.0.1") or "127.0.0.1").strip()
        self.is_loopback = self.bind_host in ("127.0.0.1", "localhost", "::1")
        self.inbound_api_key = str(
            getattr(args, "inbound_api_key", "") or _env("API_KEY", "MODEL_API_KEY")
        ).strip()
        self.base_model = str(args.model or DEFAULT_MODEL)
        self.base_url = str(args.base_url or "http://127.0.0.1:8080")
        self.api_key = str(args.api_key or "")
        self.effort = float(getattr(args, "effort", 0.0) or 0.0)
        self.max_tokens = max(256, int(getattr(args, "max_tokens", 2048) or 2048))
        self.release_manifest_path = str(getattr(args, "release_manifest", "") or "")
        self.release_manifest: dict[str, Any] | None = None
        if self.release_manifest_path and Path(self.release_manifest_path).is_file():
            try:
                self.release_manifest = json.loads(Path(self.release_manifest_path).read_text(encoding="utf-8"))
            except Exception:
                self.release_manifest = None
        self.checkpoint = str(args.athelas_checkpoint or "")
        if not self.mock_mode:
            if self.client_backend == "tinker" and self.base_model != DEFAULT_MODEL and not self.checkpoint:
                raise ValueError("A custom Tinker model requires an explicit --athelas-checkpoint")
            self.checkpoint = resolve_athelas_checkpoint(
                self.checkpoint, backend=self.client_backend,
                release_manifest=self.release_manifest_path or None,
                allow_base_model=bool(getattr(args, "allow_base_model", False)))
        self._client: Any = None
        self._client_lock = threading.Lock()
        self._stats_lock = threading.Lock()
        self._model_ready = False
        self.request_semaphore = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        self.stats = {"requests": 0, "errors": 0, "total_latency_ms": 0.0}
        self.responses: dict[tuple[str, int], int] = {}
        self.in_flight = 0
        self.draining = False
        self.isolation: dict[str, Any] = {"available": None, "error": "not_checked"}

        if not self.mock_mode:
            # Initialize the inference client eagerly so authentication or configuration errors fail at startup.
            self.get_client()

    def is_request_authorized(self, headers: Any) -> tuple[bool, str]:
        if not self.inbound_api_key:
            if self.is_loopback:
                return True, ""
            return False, "inbound_api_key_required"
        hdr_key = str(headers.get("X-Sliverback-Key") or "").strip()
        auth = str(headers.get("Authorization") or "").strip()
        bearer = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        candidate = bearer or hdr_key
        if candidate and hmac.compare_digest(candidate.encode(), self.inbound_api_key.encode()):
            return True, ""
        return False, "unauthorized"

    def get_client(self) -> Any:
        if self.mock_mode:
            return None
        with self._client_lock:
            if self._client is None:
                from guided_inference import UnifiedManifestClient

                self._client = UnifiedManifestClient(
                    backend=self.client_backend,
                    model=self.base_model,
                    checkpoint=self.checkpoint,
                    base_url=self.base_url,
                    api_key=self.api_key,
                    effort=self.effort,
                )
            return self._client

    def close(self) -> None:
        with self._client_lock:
            if self._client is not None:
                try:
                    self._client.close()
                except Exception:
                    pass
            self._client = None

    def record_metric(self, latency_ms: float, is_error: bool = False, *, route: str = "other", status: int = 0) -> None:
        with self._stats_lock:
            self.stats["requests"] += 1
            if is_error:
                self.stats["errors"] += 1
            self.stats["total_latency_ms"] += float(latency_ms)
            self.responses[(route, status)] = self.responses.get((route, status), 0) + 1

    def record_inference(self, succeeded: bool) -> None:
        with self._stats_lock:
            self._model_ready = bool(succeeded)

    def begin_request(self) -> None:
        with self._stats_lock:
            self.in_flight += 1

    def end_request(self) -> None:
        with self._stats_lock:
            self.in_flight -= 1

    def health_payload(self, *, authenticated: bool = True) -> dict[str, Any]:
        with self._stats_lock:
            reqs = self.stats["requests"]
            errs = self.stats["errors"]
            avg_ms = round(self.stats["total_latency_ms"] / reqs, 2) if reqs > 0 else 0.0
            ready = self._model_ready
            in_flight = self.in_flight
        with self._client_lock:
            loaded = self._client is not None
        # Hide checkpoint URIs on unauthenticated health requests when an inbound key is configured.
        redact_uris = bool(self.inbound_api_key and not authenticated)
        ckpt = self.checkpoint
        model_info = {
            "model": self.base_model,
            "checkpoint": None if redact_uris else ckpt,
            "checkpoint_uri": None if redact_uris else (ckpt or None),
            "has_checkpoint": bool(ckpt),
            "loaded": True if self.mock_mode else loaded,
            "ready": self.mock_mode or ready,
            "backend": self.backend,
        }
        return {
            "ok": True,
            "service": SERVICE_NAME,
            "backend": self.backend,
            "mock_mode": self.mock_mode,
            "draining": self.draining,
            "auth_required": bool(self.inbound_api_key or not self.is_loopback),
            "checkpoints": {MODEL_ALIAS: bool(ckpt) if redact_uris else ckpt},
            "distinct_checkpoints": 1 if ckpt else 0,
            "loaded_clients": int(loaded),
            "inference_budget": {"effort": self.effort, "max_tokens": self.max_tokens},
            "capabilities": {
                "runtime_isolation": self.isolation.get("available"),
                "runtime_isolation_error": None if self.isolation.get("available") else self.isolation.get("error"),
            },
            "release_manifest": (
                {
                    "release_id": self.release_manifest.get("release_id"),
                    "prompt_version": self.release_manifest.get("prompt_version"),
                    "renderer": self.release_manifest.get("renderer"),
                }
                if isinstance(self.release_manifest, dict)
                else None
            ),
            "models": {MODEL_ALIAS: model_info},
            "stats": {"requests": reqs, "errors": errs, "avg_latency_ms": avg_ms, "in_flight": in_flight},
        }

    def metrics_text(self) -> str:
        with self._stats_lock:
            responses = dict(self.responses)
            stats = dict(self.stats)
            in_flight = self.in_flight
            ready = self._model_ready or self.mock_mode
        lines = [
            "# HELP sourcemedic_http_responses_total HTTP responses by route and status.",
            "# TYPE sourcemedic_http_responses_total counter",
        ]
        for (route, status), count in sorted(responses.items()):
            lines.append(f'sourcemedic_http_responses_total{{route="{route}",status="{status}"}} {count}')
        lines += [
            "# HELP sourcemedic_request_duration_seconds_sum Total time spent serving counted requests.",
            "# TYPE sourcemedic_request_duration_seconds_sum counter",
            f"sourcemedic_request_duration_seconds_sum {stats['total_latency_ms'] / 1000:.6f}",
            "# HELP sourcemedic_requests_in_flight Requests currently being served.",
            "# TYPE sourcemedic_requests_in_flight gauge",
            f"sourcemedic_requests_in_flight {in_flight}",
            "# HELP sourcemedic_model_ready 1 when the most recent heal inference succeeded.",
            "# TYPE sourcemedic_model_ready gauge",
            f"sourcemedic_model_ready {int(bool(ready))}",
            "# HELP sourcemedic_runtime_isolation_available 1 when the Bubblewrap self-check passed.",
            "# TYPE sourcemedic_runtime_isolation_available gauge",
            f"sourcemedic_runtime_isolation_available {int(bool(self.isolation.get('available')))}",
            "# HELP sourcemedic_draining 1 while the service is shutting down.",
            "# TYPE sourcemedic_draining gauge",
            f"sourcemedic_draining {int(self.draining)}",
        ]
        return "\n".join(lines) + "\n"

    def _decode_http_screenshot(self, body: dict[str, Any]) -> str | None:
        """Reject raw `screenshot_path` over HTTP and decode a bounded `screenshot_data_url` (<= 1.5 MiB)."""
        if body.get("screenshot_path"):
            raise BadRequestError("screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths")
        raw_url = body.get("screenshot_data_url")
        if not raw_url:
            return None
        url_str = str(raw_url)
        if len(url_str.encode("utf-8")) > MAX_SCREENSHOT_DATA_URL_BYTES:
            raise PayloadTooLargeError(f"screenshot_data_url exceeds {MAX_SCREENSHOT_DATA_URL_BYTES} bytes limit")
        tmp_path = _decode_data_url_to_temp_png(url_str)
        if tmp_path is None:
            raise BadRequestError("invalid_screenshot_data_url")
        return tmp_path


    def handle_heal(self, body: dict[str, Any]) -> dict[str, Any]:
        """Versioned, complete-or-rejected SourceMedic integration surface."""
        t0 = time.monotonic()
        for field in ("code", "html", "filename", "parity_harness", "pinned_virtual_path", "screenshot_data_url"):
            if field in body and not isinstance(body[field], str):
                raise BadRequestError(f"{field}_must_be_string")
        for field in ("manifest_only", "verify_parity", "rewrite_reflection", "use_csp", "allow_retrace"):
            if field in body and not isinstance(body[field], bool):
                raise BadRequestError(f"{field}_must_be_boolean")
        for field in ("max_segments", "max_sub_slices", "csp_rounds", "z3_topk"):
            if field in body and type(body[field]) is not int:
                raise BadRequestError(f"{field}_must_be_integer")
        for field in ("pinned_v1_symbols", "fuzzy_warm_priors"):
            if field in body and not isinstance(body[field], dict):
                raise BadRequestError(f"{field}_must_be_object")
        probes = body.get("function_probes", [])
        if not isinstance(probes, list) or not all(
                isinstance(p, dict) and isinstance(p.get("target"), str) and isinstance(p.get("args"), list)
                and isinstance(p.get("resultArgs", []), list) for p in probes):
            raise BadRequestError("function_probes_must_be_array_of_target_args_objects")
        shot = self._decode_http_screenshot(body)
        manifest_only = bool(body.get("manifest_only", False))
        base = {"schema_version": "sourcemedic.heal.v1", "model": MODEL_ALIAS,
                "manifest_only": manifest_only}
        def finish(result: dict[str, Any]) -> dict[str, Any]:
            return {**base, **result, "latency_ms": round((time.monotonic() - t0) * 1000, 2)}
        try:
            if ("code" in body) == ("html" in body) or not (body.get("code") or body.get("html") or "").strip():
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "provide_code_or_html"})
            if body.get("html") and body.get("verify_parity"):
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "html_runtime_checks_require_browser_tests"})
            if body.get("verify_parity") and self.isolation.get("available") is False and not self.mock_mode:
                return finish({"ok": False, "status": "rejected", "complete": False,
                    "error": "runtime_isolation_unavailable: " + str(self.isolation.get("error") or "")})
            explicit_pins, _ = _extract_warm_pins({"pinned_v1_symbols": body.get("pinned_v1_symbols")})
            soft_hints, _ = _extract_warm_pins({"fuzzy_warm_priors": body.get("fuzzy_warm_priors")})
            pinned_vp = str(body.get("pinned_virtual_path") or "").strip() or None
            if self.mock_mode:
                manifest = _mock_heal_manifest(body)
                return finish({"ok": True, "status": "mock", "complete": True, "manifest": manifest,
                    "fuzzy_warm_used": bool(soft_hints or explicit_pins),
                    "verification": {"static_rename_checks": "not_run", "runtime_parity": "not_run"},
                    "tokens": max(20, len(json.dumps(manifest)) // 4)})
            from csp_refinement_harness import CSPRefinementHarness
            code = str(body.get("code") or "")
            html = str(body.get("html") or "")
            if not (code.strip() or html.strip()) or (code.strip() and html.strip()):
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "provide_code_or_html"})
            if html.strip() and body.get("verify_parity"):
                return finish({"ok": False, "status": "rejected", "complete": False, "error": "html_runtime_checks_require_browser_tests"})
            rewrite_reflection = bool(body.get("rewrite_reflection", False))
            if rewrite_reflection and (html.strip() or len(code) > UNBUNDLE_THRESHOLD_CHARS):
                return finish({"ok": False, "status": "rejected", "complete": False,
                    "error": "reflection_rewrite_requires_single_js_module_or_browser_workspace"})
            use_csp = bool(body.get("use_csp", True))
            csp_rounds = min(max(0, int(body.get("csp_rounds", 2))), 3) if use_csp else 0
            z3_topk = min(max(1, int(body.get("z3_topk", 1))), 3)
            harness = CSPRefinementHarness(client=self.get_client(),
                max_csp_rounds=csp_rounds, z3_topk=z3_topk, guided=False,
                auto_escalate=use_csp, refine_low_conf=use_csp,
                allow_retrace=bool(body.get("allow_retrace", False)),
                max_retrace_rounds=1 if body.get("allow_retrace") else 0,
                temperature=0.0, max_tokens=self.max_tokens,
                verify_parity=bool(body.get("verify_parity", False)) and len(code) <= UNBUNDLE_THRESHOLD_CHARS,
                parity_harness=str(body.get("parity_harness") or ""), function_probes=body.get("function_probes") or [])
            provenance = {"checkpoint": self.checkpoint or None,
                          "backend": self.backend, "base_model": self.base_model}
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
                    "provenance": provenance, "fuzzy_warm_used": bool(soft_hints), "tokens": result["total_tokens"]}
                if not manifest_only:
                    out["code"] = rebundle["rebundled_code"]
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


def _verified_guard(body: dict[str, Any], out: dict[str, Any]) -> dict[str, Any]:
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


def make_handler_class(runtime: ModelServerRuntime) -> type[BaseHTTPRequestHandler]:
    extra_cors = {
        o.strip()
        for o in _env("CORS_ORIGINS", "CORS_ORIGINS").split(",")
        if o.strip()
    }
    access_log = _env("ACCESS_LOG", None, "1").lower() not in ("0", "false", "no", "off")
    log_lock = threading.Lock()

    class SourceMedicHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "SourceMedic"
        sys_version = ""

        def setup(self) -> None:
            self.request.settimeout(REQUEST_SOCKET_TIMEOUT_S)
            super().setup()

        def log_message(self, format: str, *args: Any) -> None:
            # Replaced by one structured access-log line per request; never log request bodies.
            return

        def _start(self) -> None:
            supplied = str(self.headers.get("X-Request-ID") or "").strip()
            self.request_id = supplied if REQUEST_ID_RE.match(supplied) else uuid.uuid4().hex
            self.t0 = time.monotonic()
            self.error_code = None

        def _log(self, status: int, route: str) -> None:
            if not access_log:
                return
            entry = {"ts": round(time.time(), 3), "level": "info" if status < 500 else "error",
                     "request_id": self.request_id, "method": self.command, "route": route,
                     "status": status, "latency_ms": round((time.monotonic() - self.t0) * 1000, 1)}
            if self.error_code:
                entry["error"] = str(self.error_code)[:200]
            with log_lock:
                print(json.dumps(entry), file=sys.stderr, flush=True)

        def _allowed_cors_origin(self) -> str | None:
            origin = str(self.headers.get("Origin") or "").strip()
            if not origin:
                return None
            if origin in extra_cors or ALLOWED_CORS_ORIGIN_RE.match(origin):
                return origin
            return None

        def _write_cors_headers(self) -> None:
            # Never emit `Access-Control-Allow-Origin: *` on loopback or sensitive inference endpoints.
            allowed = self._allowed_cors_origin()
            if allowed:
                self.send_header("Access-Control-Allow-Origin", allowed)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Sliverback-Key, X-Request-ID")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Expose-Headers", "X-Request-ID")

        def _send(self, status: int, raw: bytes, content_type: str, route: str, close_conn: bool = False,
                  count: bool = True) -> None:
            if runtime.draining:
                close_conn = True
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("X-Request-ID", self.request_id)
            self.send_header("Cache-Control", "no-store")
            if close_conn:
                self.close_connection = True
                self.send_header("Connection", "close")
            self._write_cors_headers()
            self.end_headers()
            self.wfile.write(raw)
            if count:
                runtime.record_metric((time.monotonic() - self.t0) * 1000.0, is_error=status >= 400, route=route, status=status)
            self._log(status, route)

        def _send_json(self, status: int, payload: dict[str, Any], route: str, close_conn: bool = False,
                       count: bool = True) -> None:
            if payload.get("ok") is False and isinstance(payload.get("error"), str):
                self.error_code = payload["error"].split(":", 1)[0]
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self._send(status, raw, "application/json; charset=utf-8", route, close_conn, count)

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length")
            if raw_len is None:
                # Without a length, an HTTP/1.1 body cannot be delimited on a persistent connection.
                raise BadRequestError("content_length_required")
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise BadRequestError("invalid_content_length") from exc
            if length < 0:
                raise BadRequestError("negative_content_length")
            if length > MAX_BODY_BYTES:
                raise PayloadTooLargeError(f"Request body {length} exceeds {MAX_BODY_BYTES} bytes")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            obj = json.loads(raw.decode("utf-8") or "{}")
            if not isinstance(obj, dict):
                raise BadRequestError("JSON body must be an object")
            return obj

        def do_OPTIONS(self) -> None:
            self._start()
            allowed = self._allowed_cors_origin()
            if self.headers.get("Origin") and not allowed:
                self._send_json(403, {"ok": False, "error": "cors_origin_forbidden"}, "options", close_conn=True)
                return
            self._send(204, b"", "text/plain", "options", count=False)

        def do_GET(self) -> None:
            self._start()
            path = self.path.split("?", 1)[0]
            authed, auth_err = runtime.is_request_authorized(self.headers)
            if path == "/v1/health":
                self._send_json(200, runtime.health_payload(authenticated=authed), "/v1/health")
            elif path == "/metrics":
                if runtime.inbound_api_key and not authed:
                    self._send_json(401, {"ok": False, "error": auth_err}, "/metrics")
                    return
                self._send(200, runtime.metrics_text().encode(), "text/plain; version=0.0.4; charset=utf-8", "/metrics",
                           count=False)
            else:
                self._send_json(404, {"ok": False, "error": "not_found"}, "other")

        def do_POST(self) -> None:
            self._start()
            path = self.path.split("?", 1)[0]
            authed, auth_err = runtime.is_request_authorized(self.headers)
            if not authed:
                self._send_json(401, {"ok": False, "error": auth_err}, "other", close_conn=True)
                return
            if path != "/v1/heal":
                self._send_json(404, {"ok": False, "error": "not_found"}, "other", close_conn=True)
                return
            route = "/v1/heal"
            if runtime.draining:
                self._send_json(503, {"ok": False, "error": "server_draining"}, route, close_conn=True)
                return
            hosted_request = self.headers.get("X-Vitamin-Production-Inference") == "1"
            if hosted_request and (runtime.mock_mode or not runtime.inbound_api_key):
                self._send_json(503, {"ok": False, "error": "hosted_inference_unavailable"}, route, close_conn=True)
                return
            try:
                body = self._read_json_body()
            except PayloadTooLargeError as exc:
                self._send_json(413, {"ok": False, "error": f"payload_too_large: {exc}"}, route, close_conn=True)
                return
            except BadRequestError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, route, close_conn=True)
                return
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": f"invalid_json: {exc}"}, route)
                return

            if not runtime.request_semaphore.acquire(timeout=2.0):
                self._send_json(503, {"ok": False, "error": "server_busy"}, route, close_conn=True)
                return
            runtime.begin_request()
            try:
                out = _verified_guard(body, runtime.handle_heal(body))
                succeeded = out.get("ok") is not False
                if not runtime.mock_mode:
                    runtime.record_inference(succeeded)
                self._send_json(200 if succeeded else 422, out, route)
            except PayloadTooLargeError as exc:
                self._send_json(413, {"ok": False, "error": f"payload_too_large: {exc}"}, route, close_conn=True)
            except BadRequestError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, route)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                self.error_code = "client_disconnected"
                self._log(499, route)
            except Exception as exc:
                runtime.record_inference(False)
                self._send_json(500, {"ok": False, "error": str(exc)}, route)
            finally:
                runtime.end_request()
                runtime.request_semaphore.release()

    return SourceMedicHandler


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], RequestHandlerClass: type[BaseHTTPRequestHandler], max_workers: int = MAX_CONNECTIONS) -> None:
        self._executor = ThreadPoolExecutor(max_workers=max(2, int(max_workers)), thread_name_prefix="sourcemedic-http")
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request: Any, client_address: Any) -> None:
        self._executor.submit(self.process_request_thread, request, client_address)

    def server_close(self) -> None:
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass
        super().server_close()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=47822, help="Bind port (default: 47822)")
    ap.add_argument(
        "--backend",
        choices=["tinker", "openai_compat", "openai", "vllm", "sglang", "llamacpp", "ollama"],
        default="tinker",
        help="Inference backend (default: tinker)",
    )
    ap.add_argument("--model", default=DEFAULT_MODEL, help="Base model identifier, or the served model name for HTTP backends")
    ap.add_argument("--athelas-only", action="store_true", help=argparse.SUPPRESS)  # accepted for compatibility; always on
    ap.add_argument("--athelas-checkpoint", "--checkpoint", default="", help="Tinker checkpoint URI for the Athelas adapter")
    ap.add_argument("--allow-base-model", action="store_true", help="Explicitly use the unadapted Tinker base when no Athelas checkpoint is supplied")
    ap.add_argument("--base-url", default="", help="Upstream base URL for openai_compat/vllm/sglang/llamacpp/ollama, without /v1")
    ap.add_argument("--api-key", default="", help="Optional API key for upstream HTTP backends")
    ap.add_argument(
        "--inbound-api-key",
        default="",
        help="Bearer key required on POST routes (default: $SOURCEMEDIC_API_KEY; open only on loopback when unset)",
    )
    ap.add_argument("--effort", type=float, default=0.0, help="Reasoning effort (default: 0.0)")
    ap.add_argument("--max-tokens", type=int, default=2048, help="Max generation tokens (default: 2048)")
    ap.add_argument("--release-manifest", default="", help="Optional path to config/release_manifest.json for provenance exposure")
    ap.add_argument("--require-isolation", action="store_true",
                    help="Exit at startup unless the Bubblewrap runtime-isolation self-check passes")
    ap.add_argument("--skip-isolation-check", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--mock-mode", action="store_true", help="Zero-network deterministic mock mode for CI/testing")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    runtime = ModelServerRuntime(args)
    if not args.skip_isolation_check:
        runtime.isolation = check_runtime_isolation()
        if not runtime.isolation.get("available"):
            print(json.dumps({"level": "warning", "event": "runtime_isolation_unavailable",
                              "error": runtime.isolation.get("error"),
                              "effect": "verify_parity requests will be rejected"}), file=sys.stderr, flush=True)
            if args.require_isolation:
                runtime.close()
                return 2
    server = ReusableThreadingHTTPServer((args.host, args.port), make_handler_class(runtime))
    bound_host, bound_port = server.server_address[:2]
    stopping = threading.Event()

    def _shutdown(_sig: int, _frame: Any) -> None:
        if stopping.is_set():
            return
        stopping.set()
        runtime.draining = True
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    print(
        json.dumps(
            {
                "ok": True,
                "service": SERVICE_NAME,
                "url": f"http://{bound_host}:{bound_port}",
                "host": bound_host,
                "port": bound_port,
                "backend": runtime.backend,
                "mock_mode": runtime.mock_mode,
                "model": runtime.base_model,
                "runtime_isolation": runtime.isolation.get("available"),
            }
        ),
        flush=True,
    )
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        # Stop accepting, then let in-flight heals finish before the inference client closes.
        deadline = time.monotonic() + DRAIN_TIMEOUT_S
        while runtime.in_flight > 0 and time.monotonic() < deadline:
            time.sleep(0.1)
        if runtime.in_flight:
            print(json.dumps({"level": "warning", "event": "drain_timeout", "in_flight": runtime.in_flight}),
                  file=sys.stderr, flush=True)
        server.server_close()
        runtime.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
