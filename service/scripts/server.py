#!/usr/bin/env python3
"""SourceMedic HTTP service (default `127.0.0.1:47822`).

Routes: `GET /v1/health`, `GET /metrics`, `POST /v1/map` (whole-bundle structural restoration
and validated Source Map v3 generation), and `POST /v1/map/verify` (static check of a contributed map). Inference uses any OpenAI-compatible server
(`--backend openai_compat`: vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI), Tinker (`--backend tinker`),
or zero-network `--mock-mode` (native + Layer-1 lifted maps).
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hmac
import socketserver
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
import sys
import threading
import time
from typing import Any
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from map_service import (  # noqa: E402
    MODEL_ALIAS,
    BadRequestError,
    MapService,
    PayloadTooLargeError,
    check_runtime_isolation,
    is_read_only_namespace,
)
from guided_inference import BACKENDS, make_model_client  # noqa: E402
from model_release import (  # noqa: E402
    DEFAULT_TINKER_BASE_MODEL,
    resolve_athelas_checkpoint,
    resolve_default_effort,
)

SERVICE_NAME = "sourcemedic"
DEFAULT_MODEL = DEFAULT_TINKER_BASE_MODEL


def _resolve_backend(
    raw_backend: str,
    *,
    base_url: str = "",
    checkpoint: str = "",
    provider: str = "",
    pi_accounts_dir: str = "",
) -> str:
    """`openai_compat`, `pi` or `tinker`. `auto` picks `pi` when `--provider` / `--pi-accounts-dir` is
    set, `tinker` when no `--base-url` is given and a Tinker key or checkpoint is, otherwise an
    OpenAI-compatible server (by default vLLM on :8000)."""
    b = str(raw_backend or "auto").strip().lower()
    if b and b != "auto":
        if b not in BACKENDS:
            raise ValueError(f"Unsupported --backend {raw_backend!r}: use openai_compat (with --base-url), pi, or tinker")
        return b
    if not base_url and (
        provider or pi_accounts_dir or os.environ.get("SOURCEMEDIC_PROVIDER") or os.environ.get("SOURCEMEDIC_PI_ACCOUNTS_DIR")
    ):
        return "pi"
    if not base_url and (checkpoint or os.environ.get("SOURCEMEDIC_CHECKPOINT") or os.environ.get("TINKER_CHECKPOINT")
                         or os.environ.get("TINKER_API_KEY")):
        return "tinker"
    return "openai_compat"


DEFAULT_BASE_URL = "http://127.0.0.1:8000"


def _env(name: str, legacy: str | None = None, default: str = "") -> str:
    """Read SOURCEMEDIC_<name>, falling back to the legacy SLIVERBACK_<legacy> variable."""
    value = os.environ.get(f"SOURCEMEDIC_{name}")
    if value is None and legacy:
        value = os.environ.get(f"SLIVERBACK_{legacy}")
    return str(value if value is not None else default).strip()


def default_library_index() -> Path:
    """The default library index (`build_library_index.mjs --default` writes it)."""
    explicit = os.environ.get("SOURCEMEDIC_LIBRARY_INDEX")
    if explicit:
        return Path(explicit)
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    return cache / "sourcemedic" / "library-index.jsonl.gz"


def index_specs(args: Any) -> list[dict[str, Any]]:
    """Resolvers of known units from `--library-index` (read) and `--recovery-cache` (read and
    publish), each a JSONL index path or the URL of an index service. The default library index
    is read whenever it exists, unless `--no-default-index`."""
    key = str(getattr(args, "index_api_key", "") or _env("INDEX_API_KEY") or "") or None
    out: list[dict[str, Any]] = []
    libraries = [str(s) for s in getattr(args, "library_index", None) or []]
    default = default_library_index()
    if not getattr(args, "no_default_index", False) and default.exists() and "default" not in libraries \
            and str(default.resolve()) not in {str(Path(s).resolve()) for s in libraries if not re.match(r"^https?://", s)}:
        libraries.insert(0, "default")
    for spec, publish in [*((s, False) for s in libraries),
                          *((s, True) for s in getattr(args, "recovery_cache", None) or [])]:
        spec = str(spec).strip()
        if spec == "default":
            spec = str(default)
            if not default.exists():
                continue
        if not spec:
            continue
        if re.match(r"^https?://", spec):
            out.append({"kind": "remote", "url": spec, "api_key": key, "publish": publish})
        else:
            out.append({"kind": "file", "path": str(Path(spec).resolve()), "publish": publish, **({"origin": "cache"} if publish else {})})
    return out


INDEX_NAMESPACE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def _env_number(name: str, legacy: str | None, default: float) -> float:
    raw = _env(name, legacy)
    try:
        return float(raw) if raw else default
    except ValueError as error:
        raise SystemExit(f"SOURCEMEDIC_{name} must be a number, got {raw!r}") from error


# Only a guard against a body that would exhaust the machine's memory, not a policy limit: a JSON body
# is held about five times over while it is read, decoded and parsed (Python keeps non-ASCII text at
# 2-4 bytes a character), so 256 MiB already costs over a gigabyte per request. A whole page of real
# bundles (tens of MiB, twice over with `prior`) is far below it. Beyond it: a 413 with the limit, the
# size and the remedy (SOURCEMEDIC_MAX_BODY_BYTES raises it).
MAX_BODY_BYTES = max(1 << 20, int(_env_number("MAX_BODY_BYTES", None, 256 * 1024 * 1024)))
BODY_TOO_LARGE_REMEDY = ("Map fewer scripts per request (the SourceMedic client falls back to one per request and reports it), "
                         "or raise SOURCEMEDIC_MAX_BODY_BYTES on this server.")
MAX_CONCURRENT_REQUESTS = max(2, int(_env_number("MAX_CONCURRENT_REQUESTS", "MAX_CONCURRENT_REQUESTS", 16)))
# Connection threads are separate from request slots so idle keep-alive clients cannot starve health checks.
MAX_CONNECTIONS = max(MAX_CONCURRENT_REQUESTS * 4, int(_env_number("MAX_CONNECTIONS", None, 64)))
REQUEST_SOCKET_TIMEOUT_S = _env_number("REQUEST_TIMEOUT_S", "REQUEST_TIMEOUT_S", 30)
DRAIN_TIMEOUT_S = _env_number("DRAIN_TIMEOUT_S", None, 60)
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
ALLOWED_CORS_ORIGIN_RE = re.compile(
    r"^(?:https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?|(?:chrome|moz)-extension://[A-Za-z0-9_-]{8,64})$",
    re.IGNORECASE,
)

class ModelServerRuntime:
    """Thread-safe inference client, request handler and metrics collector."""

    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.mock_mode = bool(args.mock_mode)
        # The host the socket really binds: an empty host is every interface, so not loopback.
        self.bind_host = str(getattr(args, "host", "127.0.0.1")).strip()
        self.is_loopback = self.bind_host in ("127.0.0.1", "localhost", "::1")
        self.inbound_api_key = str(
            getattr(args, "inbound_api_key", "") or _env("API_KEY", "MODEL_API_KEY")
        ).strip()
        self.release_manifest_path = str(getattr(args, "release_manifest", "") or "")
        self.release_manifest: dict[str, Any] | None = None
        if self.release_manifest_path and Path(self.release_manifest_path).is_file():
            try:
                self.release_manifest = json.loads(Path(self.release_manifest_path).read_text(encoding="utf-8"))
            except Exception:
                self.release_manifest = None
        raw_base_url = str(getattr(args, "base_url", "") or os.environ.get("SOURCEMEDIC_BASE_URL") or "").strip()
        raw_ckpt = str(getattr(args, "athelas_checkpoint", "") or "").strip()
        self.provider = str(getattr(args, "provider", "") or os.environ.get("SOURCEMEDIC_PROVIDER") or "").strip()
        self.pi_accounts_dir = str(
            getattr(args, "pi_accounts_dir", "")
            or os.environ.get("SOURCEMEDIC_PI_ACCOUNTS_DIR")
            or os.environ.get("VITAMIN_PI_ACCOUNTS_DIR")
            or ""
        ).strip()
        self.backend = _resolve_backend(
            str(getattr(args, "backend", "auto") or "auto"),
            base_url=raw_base_url,
            checkpoint=raw_ckpt,
            provider=self.provider,
            pi_accounts_dir=self.pi_accounts_dir,
        )
        self.base_url = raw_base_url or (DEFAULT_BASE_URL if self.backend == "openai_compat" else "")
        self.api_key = str(getattr(args, "api_key", "") or os.environ.get("SOURCEMEDIC_UPSTREAM_API_KEY") or "").strip()
        raw_model = str(getattr(args, "model", "") or os.environ.get("SOURCEMEDIC_MODEL") or "").strip()
        # OpenAI-compatible and Pi backends discover the model automatically when omitted (`auto`).
        self.base_model = raw_model or (DEFAULT_MODEL if self.backend == "tinker" else "auto")
        raw_effort = getattr(args, "effort", None)
        if raw_effort is None:
            env_eff = os.environ.get("SOURCEMEDIC_EFFORT", "").strip()
            raw_effort = float(env_eff) if env_eff else None
        self.effort = resolve_default_effort(raw_effort, release_manifest=self.release_manifest_path or None)
        self.max_tokens = max(256, int(getattr(args, "max_tokens", 8192) or 8192))
        self.checkpoint = raw_ckpt
        if not self.mock_mode:
            if self.backend == "tinker" and self.base_model != DEFAULT_MODEL and not self.checkpoint:
                raise ValueError("A custom Tinker model requires an explicit --athelas-checkpoint")
            self.checkpoint = resolve_athelas_checkpoint(
                self.checkpoint, backend=self.backend,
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
        self.indexes = index_specs(args)
        # Hosting an index service: namespaces are `<dir>/<namespace>.jsonl`; `public` and any
        # `--index-read-only` namespace cannot be published to over HTTP.
        self.index_dir = str(getattr(args, "serve_index", "") or "")
        self.index_read_only = set(getattr(args, "index_read_only", None) or ["public"])
        self.cluster_mode = str(getattr(args, "cluster_mode", "") or os.environ.get("SOURCEMEDIC_CLUSTER_MODE") or "auto")
        self.map_service = MapService(
            get_client=self.get_client, mock_mode=self.mock_mode, max_tokens=self.max_tokens, indexes=self.indexes,
            index_dir=self.index_dir, index_read_only=self.index_read_only, cluster_mode=self.cluster_mode,
            provenance={
                "checkpoint": self.checkpoint or None,
                "backend": self.backend,
                "base_model": self.base_model,
                **({"provider": self.provider} if self.provider else {}),
            })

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
                self._client = make_model_client(
                    backend=self.backend,
                    provider=self.provider,
                    model=self.base_model,
                    checkpoint=self.checkpoint,
                    base_url=self.base_url,
                    api_key=self.api_key,
                    pi_accounts_dir=self.pi_accounts_dir,
                    effort=self.effort,
                )
                if getattr(self._client, "provider", ""):
                    self.provider = str(self._client.provider)
                    if hasattr(self, "map_service") and isinstance(self.map_service.provenance, dict):
                        self.map_service.provenance["provider"] = self.provider
                if getattr(self._client, "model", "") and (self.base_model == "auto" or self.backend == "pi"):
                    self.base_model = str(self._client.model)
                    if hasattr(self, "map_service") and isinstance(self.map_service.provenance, dict):
                        self.map_service.provenance["base_model"] = self.base_model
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
            **({"provider": self.provider} if self.provider else {}),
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
                "app_mapping": True,
                "library_indexes": sum(1 for i in self.indexes if not i.get("publish")),
                "recovery_caches": sum(1 for i in self.indexes if i.get("publish")),
                "index_hosting": bool(self.index_dir),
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
            "# HELP sourcemedic_model_ready 1 when the most recent recovery inference succeeded.",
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
    @property
    def isolation(self) -> dict[str, Any]:
        return self.map_service.isolation

    @isolation.setter
    def isolation(self, value: dict[str, Any]) -> None:
        self.map_service.isolation = value

    def handle_index(self, route: str, body: dict[str, Any]) -> dict[str, Any]:
        """A hosted index: `lookup {fingerprints, namespaces?}` reads the namespaces (default
        `public`); `publish {entries, namespace}` appends to a writable namespace."""
        from node_rpc_pool import get_rpc_pool
        if not isinstance(body, dict):
            raise BadRequestError("body must be a JSON object")
        root = Path(self.index_dir)

        def file_of(ns: Any) -> Path:
            if not isinstance(ns, str) or not INDEX_NAMESPACE_RE.match(ns) or ns.startswith("."):
                raise BadRequestError("namespace must match [A-Za-z0-9_.-]{1,64}")
            gz = root / f"{ns}.jsonl.gz"
            return gz if gz.exists() else root / f"{ns}.jsonl"

        if route == "/v1/index/files":
            keys = body.get("keys")
            if not isinstance(keys, list) or len(keys) > 256 or not all(isinstance(k, str) and len(k) < 512 for k in keys):
                raise BadRequestError("keys must be an array of at most 256 file keys")
            namespaces = body.get("namespaces", ["public"])
            if not isinstance(namespaces, list) or not namespaces or len(namespaces) > 16:
                raise BadRequestError("namespaces must be a nonempty array of at most 16")
            files = [str(f) for f in (file_of(ns) for ns in namespaces) if f.exists()]
            out = get_rpc_pool().call("index-files", {"files": files, "keys": keys})
            return {"ok": True, "files": out.get("files") or {}}
        if route == "/v1/index/lookup":
            fps = body.get("fingerprints")
            if not isinstance(fps, list):
                raise BadRequestError("fingerprints must be an array")
            namespaces = body.get("namespaces", ["public"])
            if not isinstance(namespaces, list) or not namespaces or len(namespaces) > 16:
                raise BadRequestError("namespaces must be a nonempty array of at most 16")
            files = [str(f) for f in (file_of(ns) for ns in namespaces) if f.exists()]
            out = get_rpc_pool().call("index-lookup", {"files": files, "fingerprints": fps})
            return {"ok": True, "results": out.get("results") or [[] for _ in fps]}
        ns = body.get("namespace")
        if is_read_only_namespace(self.index_read_only, ns):
            raise PermissionError(f"namespace_read_only:{ns}")
        entries = body.get("entries")
        if not isinstance(entries, list):
            raise BadRequestError("entries must be an array")
        target = file_of(ns)
        root.mkdir(parents=True, exist_ok=True)
        out = get_rpc_pool().call("index-publish", {"file": str(target), "entries": entries})
        return {"ok": bool(out.get("ok")), "added": int(out.get("added") or 0)}

    def handle_verify(self, body: dict[str, Any]) -> dict[str, Any]:
        """`POST /v1/map/verify {request, response}`: a contributed map, checked statically by the
        Node side (`verify-contribution`, the code the Node server runs). `{ok: false, error}` is a
        malformed body (HTTP 400)."""
        from node_rpc_pool import get_rpc_pool
        return get_rpc_pool().call("verify-contribution", body)

    def handle_map(self, body: dict[str, Any]) -> dict[str, Any]:
        # `{assets: [...]}` maps an app's scripts together; otherwise one asset.
        if isinstance(body, dict) and "assets" in body:
            return self.map_service.map_app(body)
        return self.map_service.map_asset(body)

    def handle_skeleton(self, body: dict[str, Any]) -> dict[str, Any]:
        return self.map_service.skeleton_asset(body)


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
            # Count before writing: a client that reads /metrics right after this response sees it.
            if count:
                runtime.record_metric((time.monotonic() - self.t0) * 1000.0, is_error=status >= 400, route=route, status=status)
            self.wfile.write(raw)
            self._log(status, route)

        def _send_json(self, status: int, payload: dict[str, Any], route: str, close_conn: bool = False,
                       count: bool = True) -> None:
            if payload.get("ok") is False and isinstance(payload.get("error"), str):
                self.error_code = payload["error"].split(":", 1)[0]
            try:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            except UnicodeEncodeError:
                raw = json.dumps(payload, ensure_ascii=True).encode("utf-8")
            self._send(status, raw, "application/json; charset=utf-8", route, close_conn, count)

        def _drain_body(self, length: int) -> None:
            """Read and discard a refused body, so the client gets the 413 instead of a reset connection."""
            remaining = length
            try:
                while remaining > 0:
                    chunk = self.rfile.read(min(remaining, 1 << 20))
                    if not chunk:
                        break
                    remaining -= len(chunk)
            except OSError:
                pass

        def _payload_too_large(self, exc: PayloadTooLargeError, route: str) -> None:
            details = exc.details() if hasattr(exc, "details") else {}
            self._send_json(413, {"ok": False, "error": f"payload_too_large: {exc}", **details}, route, close_conn=True)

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
                self._drain_body(length)
                raise PayloadTooLargeError(
                    f"Request body of {length} bytes exceeds the server limit of {MAX_BODY_BYTES} bytes",
                    limit=MAX_BODY_BYTES, actual=length, remedy=BODY_TOO_LARGE_REMEDY)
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

        def _handle_index(self, route: str) -> None:
            try:
                body = self._read_json_body()
                out = runtime.handle_index(route, body)
            except PayloadTooLargeError as exc:
                self._payload_too_large(exc, route)
                return
            except (BadRequestError, ValueError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, route)
                return
            except PermissionError as exc:
                self._send_json(403, {"ok": False, "error": str(exc)}, route)
                return
            self._send_json(200, out, route)

        def do_POST(self) -> None:
            self._start()
            path = self.path.split("?", 1)[0]
            authed, auth_err = runtime.is_request_authorized(self.headers)
            if not authed:
                self._send_json(401, {"ok": False, "error": auth_err}, "other", close_conn=True)
                return
            if not runtime.inbound_api_key and self.headers.get("Origin") and not self._allowed_cors_origin():
                # Open on loopback: without this, any site the user visits could spend their model quota or
                # publish to a hosted index (a `text/plain` POST needs no preflight).
                self._send_json(403, {"ok": False, "error": "cors_origin_forbidden"}, "other", close_conn=True)
                return
            if path in ("/v1/index/lookup", "/v1/index/publish", "/v1/index/files") and runtime.index_dir:
                self._handle_index(path)
                return
            if path not in ("/v1/map", "/v1/map/verify", "/v1/skeleton"):
                self._send_json(404, {"ok": False, "error": "not_found"}, "other", close_conn=True)
                return
            route = path
            verify = route == "/v1/map/verify"
            is_skeleton = route == "/v1/skeleton"
            if runtime.draining:
                self._send_json(503, {"ok": False, "error": "server_draining"}, route, close_conn=True)
                return
            hosted_request = self.headers.get("X-Vitamin-Production-Inference") == "1"
            if not verify and hosted_request and (runtime.mock_mode or not runtime.inbound_api_key):
                self._send_json(503, {"ok": False, "error": "hosted_inference_unavailable"}, route, close_conn=True)
                return
            try:
                body = self._read_json_body()
            except PayloadTooLargeError as exc:
                self._payload_too_large(exc, route)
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
            if verify:
                # Static checks only: no model call, nothing counted as inference.
                try:
                    out = runtime.handle_verify(body)
                    self._send_json(400 if out.get("ok") is False else 200, out, route)
                except PayloadTooLargeError as exc:
                    self._payload_too_large(exc, route)
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True
                    self.error_code = "client_disconnected"
                    self._log(499, route)
                except Exception as exc:
                    err_msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
                    self._send_json(500, {"ok": False, "error": err_msg}, route)
                finally:
                    runtime.end_request()
                    runtime.request_semaphore.release()
                return
            if is_skeleton:
                try:
                    out = runtime.handle_skeleton(body)
                    self._send_json(422 if out.get("ok") is False else 200, out, route)
                except PayloadTooLargeError as exc:
                    self._payload_too_large(exc, route)
                except BadRequestError as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)}, route)
                except Exception as exc:
                    err_msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
                    self._send_json(500, {"ok": False, "error": err_msg}, route)
                finally:
                    runtime.end_request()
                    runtime.request_semaphore.release()
                return
            try:
                out = runtime.handle_map(body)
                # An app request succeeds when any of its assets was mapped; each result says which.
                succeeded = out.get("ok") is not False or any(r.get("ok") for r in out.get("results") or [])
                if not runtime.mock_mode:
                    runtime.record_inference(succeeded)
                self._send_json(200 if succeeded else 422, out, route)
            except PayloadTooLargeError as exc:
                self._payload_too_large(exc, route)
            except BadRequestError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, route)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                self.error_code = "client_disconnected"
                self._log(499, route)
            except Exception as exc:
                runtime.record_inference(False)
                err_msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
                self._send_json(500, {"ok": False, "error": err_msg}, route)
            finally:
                runtime.end_request()
                runtime.request_semaphore.release()

    return SourceMedicHandler


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def server_bind(self) -> None:
        # http.server looks up the host's fully qualified name here (socket.getfqdn), a reverse DNS
        # query that can take ~30 s (e.g. behind Tailscale's resolver) for a name nothing uses.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = port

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
        choices=["auto", *BACKENDS],
        default=os.environ.get("SOURCEMEDIC_BACKEND", "auto"),
        help="openai_compat: any OpenAI-compatible server at --base-url (vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI); "
             "pi: Pi provider accounts (Claude, ChatGPT, Copilot, ... via ~/.sliverback/pi-accounts); "
             "tinker: Tinker sampling. Default auto: pi when --provider/--pi-accounts-dir is set, tinker when "
             "TINKER_API_KEY or a checkpoint is set and no --base-url, else openai_compat (vLLM on :8000)",
    )
    ap.add_argument("--provider", default="", help="Pi provider ID for --backend pi (e.g. anthropic, openai, github-copilot; default: Vitamin's cloud.json / connected pi-accounts)")
    ap.add_argument("--pi-accounts-dir", default="", help="Directory holding Pi provider credentials for --backend pi (default: $SLIVERBACK_HOME/pi-accounts or ~/.sliverback/pi-accounts)")
    ap.add_argument("--model", default="", help="Served model name (default: asked from the server's /v1/models, Vitamin's light/main model on Pi, or Inkling-2-Mini on Tinker; supports provider/model and Anthropic aliases haiku/sonnet/opus)")
    ap.add_argument("--athelas-only", action="store_true", help=argparse.SUPPRESS)  # accepted for compatibility; always on
    ap.add_argument("--athelas-checkpoint", "--checkpoint", default="", help="Tinker checkpoint URI for the Athelas adapter (or SOURCEMEDIC_CHECKPOINT / TINKER_CHECKPOINT)")
    ap.add_argument("--allow-base-model", action="store_true", help="Explicitly use the unadapted Tinker base when no Athelas checkpoint is supplied")
    ap.add_argument("--base-url", default="", help="OpenAI-compatible server (or SOURCEMEDIC_BASE_URL), with or without /v1: e.g. http://127.0.0.1:8000 (vLLM, the default), http://127.0.0.1:8080 (llama.cpp), http://127.0.0.1:11434/v1 (Ollama), https://generativelanguage.googleapis.com/v1beta/openai (Gemini), https://api.openai.com/v1")
    ap.add_argument("--api-key", default="", help="API key for the OpenAI-compatible server (or SOURCEMEDIC_UPSTREAM_API_KEY)")
    ap.add_argument(
        "--inbound-api-key",
        default="",
        help="Bearer key required on POST routes (default: $SOURCEMEDIC_API_KEY; open only on loopback when unset)",
    )
    ap.add_argument("--effort", type=float, default=None, help="Reasoning effort (default: from release_manifest.json or SOURCEMEDIC_EFFORT, currently 0.0)")
    ap.add_argument("--max-tokens", type=int, default=8192, help="Max generation tokens per cluster (default: 8192)")
    ap.add_argument(
        "--cluster-mode",
        choices=["auto", "rewrite", "rename_manifest"],
        default=os.environ.get("SOURCEMEDIC_CLUSTER_MODE", "auto"),
        help="Cluster decoding mode: unified auto (default: rewrite + manifest on literal-heavy & repair units), rewrite, or rename_manifest",
    )
    ap.add_argument("--release-manifest", default="", help="Optional path to config/release_manifest.json for provenance exposure")
    ap.add_argument("--require-isolation", action="store_true",
                    help="Exit at startup unless the Bubblewrap runtime-isolation self-check passes")
    ap.add_argument("--skip-isolation-check", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--mock-mode", action="store_true", help="Zero-network deterministic mock mode for CI/testing")
    ap.add_argument("--library-index", action="append", default=[],
                    help="Index of known units (library-of-libraries JSONL path, or an index service URL); repeatable")
    ap.add_argument("--no-default-index", action="store_true",
                    help="Do not read the default library index (~/.cache/sourcemedic/library-index.jsonl.gz)")
    ap.add_argument("--recovery-cache", action="append", default=[],
                    help="Index that also receives every unit recovery proves or tests (JSONL path or service URL); repeatable")
    ap.add_argument("--index-api-key", default="", help="Bearer key for index service URLs (or SOURCEMEDIC_INDEX_API_KEY)")
    ap.add_argument("--serve-index", default="", help="Host /v1/index/lookup and /v1/index/publish from <dir>/<namespace>.jsonl[.gz]")
    ap.add_argument("--index-read-only", action="append", default=None,
                    help="Hosted namespace that cannot be published to over HTTP (default: public); repeatable")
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
        # Stop accepting, then let in-flight requests finish before the inference client closes.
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
