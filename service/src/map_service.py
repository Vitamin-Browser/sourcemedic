"""SourceMedic `POST /v1/map`: whole-bundle structural restoration -> validated Source Map v3.

One request maps one shipped JavaScript asset (with optional page HTML/URL and live screenshot).
The response's `source_map` is a Source Map v3 whose generated file is the shipped asset, byte for
byte, and whose `sources` (with `sourcesContent`) are the recovered, readable source files:

- `native`: the asset shipped with a valid source map passing `check-native-map`; returned unchanged.
- `recovered`: whole-bundle top-down cluster-joint structural restoration (`StructuralRestorer`:
  Layer-1 deterministic lifting + `DomEventGraph` + `BundleContextEngine` + `LatentTypeRegistry` +
  `partitionBundle` + guided multimodal cluster restoration + per-unit verification ratchet +
  `source_map_tools.mjs::buildShippedMap`).
- `normalized`: deterministic Layer-1 lifted & formatted map with zero LLM tokens (used when
  `mode == "normalized"`, in `--mock-mode`, or as an `auto` fallback if recovery fails).
"""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
import time
from typing import Any, Callable, Iterable, Iterator

from structural_restorer import StructuralRestorer

HERE = Path(__file__).resolve().parent
MAP_SCHEMA_VERSION = "sourcemedic.map.v1"
MODEL_ALIAS = "athelas-26b"
MAP_MODES = ("auto", "native", "recovered", "normalized")

ALLOWED_MAP_FIELDS = frozenset({
    "code",
    "filename",
    "mode",
    "sourcemap",
    "native_min_coverage",
    "page",
    "screenshot_data_url",
    "verify_parity",
    "parity_harness",
    "function_probes",
    "max_cluster_units",
    "max_revisits",
    "max_repairs",
    "allow_tested",
    "cluster_mode",
    "prior",
    "index",
    "module_plan",
    "priority_module_id",
})
INDEX_NAMESPACE_RE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$")


def is_read_only_namespace(read_only: Iterable[str], ns: Any) -> bool:
    """On a case-insensitive file system `Public` is the file of `public`."""
    return isinstance(ns, str) and ns.lower() in {str(r).lower() for r in read_only}


ISOLATION_PROBE = """
import { runIsolated } from './isolated_execution.mjs';
const result = runIsolated('unit-differential', { origCode: 'function f(x){return x+1}', candCode: 'function f(x){return x+1}', options: { functions: ['f'], numRuns: 1, timeoutMs: 200 } }, { timeoutMs: 10000 });
if (!result || result.ok !== true) throw new Error('unexpected isolated worker reply');
process.stdout.write(JSON.stringify({ node: process.version }));
"""


class PayloadTooLargeError(ValueError):
    """Raised when a request is too large to handle safely (HTTP 413). Carries the limit, the size seen
    and the remedy, which the HTTP servers put in the response beside the message."""

    def __init__(self, message: str, *, limit: int | None = None, actual: int | None = None,
                 remedy: str | None = None, unit: str = "bytes") -> None:
        super().__init__(message)
        self.limit, self.actual, self.remedy, self.unit = limit, actual, remedy, unit

    def details(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.limit is not None:
            out[f"limit_{self.unit}"] = self.limit
        if self.actual is not None:
            out[f"actual_{self.unit}"] = self.actual
        if self.remedy:
            out["remedy"] = self.remedy
        return out


class BadRequestError(ValueError):
    """Raised when an HTTP request violates API input safety constraints (HTTP 400)."""


def check_runtime_isolation(timeout_s: float = 20.0) -> dict[str, Any]:
    """Run one no-op job through the Bubblewrap boundary used for runtime parity checks."""
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", ISOLATION_PROBE],
            cwd=HERE,
            capture_output=True,
            text=True,
            timeout=timeout_s,
        )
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

        try:
            im = Image.open(io.BytesIO(img_bytes))
        except Image.DecompressionBombError as error:
            # Pillow's own guard against images that would exhaust memory when decoded; the only bound.
            raise PayloadTooLargeError(
                f"screenshot_data_url is too large to decode: {error}",
                limit=2 * int(Image.MAX_IMAGE_PIXELS or 0) or None, unit="pixels",
                remedy="Send a viewport screenshot; it is reduced to 640x400 anyway.") from error
        with im:
            im.thumbnail((640, 400))
            im.convert("RGB").save(tmp_path, format="PNG", optimize=True)
        return tmp_path
    except PayloadTooLargeError:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        return None


def decode_http_screenshot(body: dict[str, Any]) -> str | None:
    """Reject raw `screenshot_path` over HTTP and decode `screenshot_data_url` (any size the body limit allows)."""
    if body.get("screenshot_path"):
        raise BadRequestError("screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths")
    raw_url = body.get("screenshot_data_url")
    if not raw_url:
        return None
    url_str = str(raw_url)
    tmp_path = decode_screenshot_data_url(url_str)
    if tmp_path is None:
        raise BadRequestError("invalid_screenshot_data_url")
    return tmp_path


def virtual_path_for(filename: str) -> str:
    """`src/<asset stem>.js` for the normalized fallback's single source."""
    stem = PurePosixPath(str(filename or "app.js").replace("\\", "/")).name or "app.js"
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", stem)
    if not stem.endswith((".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx")):
        stem += ".js"
    return "src/" + stem


def validate_map_request(body: dict[str, Any]) -> None:
    if not isinstance(body, dict):
        raise BadRequestError("body must be a JSON object")
    if "screenshot_path" in body:
        raise BadRequestError("screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths")
    unknown = set(body) - ALLOWED_MAP_FIELDS
    if unknown:
        raise BadRequestError("unknown map option: " + ", ".join(sorted(unknown)))
    if not isinstance(body.get("code"), str) or not body["code"].strip():
        raise BadRequestError("code must be a nonempty string")
    for field in ("filename", "parity_harness", "screenshot_data_url", "cluster_mode"):
        if field in body and not isinstance(body[field], str):
            raise BadRequestError(f"{field}_must_be_string")
    if "cluster_mode" in body and body["cluster_mode"] not in ("rewrite", "rename_manifest", "auto"):
        raise BadRequestError("cluster_mode must be one of rewrite, rename_manifest, auto")
    for field in ("verify_parity", "allow_tested"):
        if field in body and not isinstance(body[field], bool):
            raise BadRequestError(f"{field}_must_be_boolean")
    if "max_repairs" in body and (type(body["max_repairs"]) is not int or not 0 <= body["max_repairs"] <= 3):
        raise BadRequestError("max_repairs_must_be_integer_0_to_3")
    for field in ("max_cluster_units", "max_revisits"):
        if field in body and (type(body[field]) is not int or body[field] < 1):
            raise BadRequestError(f"{field}_must_be_positive_integer")
    if "native_min_coverage" in body:
        v = body["native_min_coverage"]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not (0.0 <= float(v) <= 1.0):
            raise BadRequestError("native_min_coverage_must_be_number_0_to_1")
    mode = body.get("mode", "auto")
    if mode not in MAP_MODES:
        raise BadRequestError("mode must be one of " + ", ".join(MAP_MODES))
    native = body.get("sourcemap")
    if native is not None and not isinstance(native, (str, dict)):
        raise BadRequestError("sourcemap must be a Source Map v3 object or its JSON text")
    if mode == "native" and native is None:
        raise BadRequestError("mode native requires sourcemap")
    if "prior" in body:
        prior = body["prior"]
        if not isinstance(prior, dict) or set(prior) - {"code", "source_map"}:
            raise BadRequestError("prior must be an object with code and source_map")
        if not isinstance(prior.get("code"), str) or not prior["code"].strip():
            raise BadRequestError("prior_code_must_be_nonempty_string")
        if not isinstance(prior.get("source_map"), (dict, str)):
            raise BadRequestError("prior_source_map_must_be_source_map_v3")
    if "index" in body:
        index = body["index"]
        if not isinstance(index, dict) or set(index) - {"namespaces", "publish"}:
            raise BadRequestError("index must be an object with namespaces and publish")
        spaces = index.get("namespaces", [])
        if not isinstance(spaces, list) or len(spaces) > 16 or not all(isinstance(n, str) and INDEX_NAMESPACE_RE.match(n) for n in spaces):
            raise BadRequestError("index_namespaces_must_be_up_to_16_names")
        if "publish" in index and not (isinstance(index["publish"], str) and INDEX_NAMESPACE_RE.match(index["publish"])):
            raise BadRequestError("index_publish_must_be_a_namespace")
    if "page" in body:
        page = body["page"]
        if not isinstance(page, dict):
            raise BadRequestError("page_must_be_object")
        for k in page:
            if k not in ("html", "url", "ref_dom"):
                raise BadRequestError(f"unknown_page_field:{k}")
            if k == "ref_dom":
                if not isinstance(page[k], dict):
                    raise BadRequestError("page_ref_dom_must_be_object")
            elif not isinstance(page[k], str):
                raise BadRequestError(f"page_{k}_must_be_string")
    if "priority_module_id" in body and body["priority_module_id"] is not None and not isinstance(body["priority_module_id"], str):
        raise BadRequestError("priority_module_id_must_be_string")
    if "module_plan" in body and body["module_plan"] is not None and not isinstance(body["module_plan"], (list, dict)):
        raise BadRequestError("module_plan_must_be_array_or_object")
    if "function_probes" in body:
        probes = body["function_probes"]
        if not isinstance(probes, list) or not all(
            isinstance(p, dict)
            and isinstance(p.get("target"), str)
            and isinstance(p.get("args"), list)
            and isinstance(p.get("resultArgs", []), list)
            for p in probes
        ):
            raise BadRequestError("function_probes_must_be_array_of_target_args_objects")


class MapService:
    """Whole-bundle structural restoration & Source Map v3 service (`POST /v1/map`)."""

    def __init__(
        self,
        *,
        get_client: Callable[[], Any],
        mock_mode: bool = False,
        max_tokens: int = 4096,
        provenance: dict[str, Any] | None = None,
        isolation: dict[str, Any] | None = None,
        indexes: list[dict[str, Any]] | None = None,
        index_dir: str = "",
        index_read_only: set[str] | None = None,
        cluster_mode: str = "auto",
    ) -> None:
        self.get_client = get_client
        self.mock_mode = bool(mock_mode)
        self.max_tokens = int(max_tokens)
        self.cluster_mode = str(cluster_mode or "auto")
        self.provenance = dict(provenance or {})
        self.isolation: dict[str, Any] = dict(isolation or {"available": None, "error": "not_checked"})
        # Resolvers of known units (library indexes, recovery caches): see `StructuralRestorer`.
        self.indexes = list(indexes or [])
        # A hosted index (`--serve-index`): requests may name its namespaces to read and one to
        # publish to (the gateway picks them per account: `public`, `shared`, a tenant's own).
        self.index_dir = str(index_dir or "")
        self.index_read_only = set(index_read_only or {"public"})

    def indexes_for(self, body: dict[str, Any]) -> list[dict[str, Any]]:
        """The configured resolvers, plus the hosted namespaces the request names."""
        index = body.get("index") or {}
        # Without a hosted index there are no namespaces to read: the request maps as usual.
        if not index or not self.index_dir:
            return self.indexes
        root = Path(self.index_dir)

        def file_of(ns: str) -> Path:
            gz = root / f"{ns}.jsonl.gz"
            return gz if gz.exists() else root / f"{ns}.jsonl"

        out = list(self.indexes)
        for ns in index.get("namespaces") or []:
            if file_of(ns).exists() and ns != index.get("publish"):
                out.append({"kind": "file", "path": str(file_of(ns)), "publish": False})
        if index.get("publish"):
            ns = index["publish"]
            if is_read_only_namespace(self.index_read_only, ns):
                raise BadRequestError(f"namespace_read_only:{ns}")
            root.mkdir(parents=True, exist_ok=True)
            out.append({"kind": "file", "path": str(file_of(ns)), "publish": True, "origin": "cache"})
        return out

    def map_app(self, body: dict[str, Any], rpc: Any = None) -> dict[str, Any]:
        """Map every script of one app together: `{assets: [...], page?, mode?, ...}`.

        Each asset's map is decided as `map_asset` decides it, except that recovery sees the whole
        app: property keys and exports are renamed in every file that touches them when all of them
        are present (the page's inline scripts and assets kept as shipped are read, never edited),
        and top-level names classic scripts share keep their names. Returns `{results: [...]}`, one
        `sourcemedic.map.v1` result per asset, in order.
        """
        t0 = time.monotonic()
        requests = validate_app_request(body)
        if rpc is None:
            from node_rpc_pool import get_rpc_pool
            rpc = get_rpc_pool()
        mode = body.get("mode", "auto")
        results: list[dict[str, Any] | None] = [None] * len(requests)
        recover: list[int] = []
        mapped_codes = {str(r.get("code") or "").strip() for r in requests}
        read_only = [
            s for s in inline_scripts(str((body.get("page") or {}).get("html") or ""))
            if str(s.get("code") or "").strip() not in mapped_codes
        ]
        native_attempts: dict[int, list[dict[str, Any]]] = {}
        for i, req in enumerate(requests):
            # Without recovery (or with only a native map to try) an asset is mapped on its own;
            # its script is still read by the others' analysis.
            if mode in ("native", "normalized") or self.mock_mode \
                    or (req.get("verify_parity") and self.isolation.get("available") is False):
                results[i] = self.map_asset({**req, "mode": mode}, rpc=rpc)
                read_only.append({"code": req["code"], "filename": req.get("filename")})
                continue
            if req.get("sourcemap") is not None:
                res = self.map_asset({**req, "mode": "native"}, rpc=rpc)
                if res.get("ok"):
                    results[i] = res
                    read_only.append({"code": req["code"], "filename": req.get("filename")})
                    continue
                native_attempts[i] = res.get("attempts") or []
            recover.append(i)
        if recover:
            shot_path = decode_http_screenshot(body)
            try:
                restorer = StructuralRestorer(
                    self.get_client(),
                    rpc_pool=rpc,
                    max_tokens=self.max_tokens,
                    max_cluster_units=int(body.get("max_cluster_units", 4)),
                    max_revisits=int(body.get("max_revisits", 2)),
                    max_repairs=int(body.get("max_repairs", 1)),
                    allow_tested=bool(body.get("allow_tested", True)),
                    indexes=self.indexes_for(body),
                    cluster_mode=str(body.get("cluster_mode") or self.cluster_mode),
                )
                restored = restorer.restore_app(
                    [{"code": requests[i]["code"], "filename": str(requests[i].get("filename") or "app.js"),
                      "prior": requests[i].get("prior"),
                      "module_plan": requests[i].get("module_plan"),
                      "priority_module_id": requests[i].get("priority_module_id"),
                      "verify_parity": bool(requests[i].get("verify_parity")),
                      "parity_harness": requests[i].get("parity_harness"), "function_probes": requests[i].get("function_probes")}
                     for i in recover],
                    page=body.get("page"), screenshot_path=shot_path, screenshot_data_url=body.get("screenshot_data_url"),
                    read_only=read_only,
                )
            finally:
                if shot_path:
                    try:
                        os.unlink(shot_path)
                    except OSError:
                        pass
            for i, res in zip(recover, restored):
                req = requests[i]
                filename = str(req.get("filename") or "app.js")
                base = {"schema_version": MAP_SCHEMA_VERSION, "filename": filename, "model": MODEL_ALIAS}
                if res.get("ok") and res.get("source_map") and (res.get("verification") or {}).get("source_map") == "passed":
                    mods = [
                        {
                            "id": m.get("id"),
                            "virtualPath": m.get("path"),
                            "summary": m.get("summary"),
                            "parentAsset": m.get("parentAsset") or filename,
                            "lineCount": m.get("lineCount"),
                            "charCount": m.get("charCount"),
                            **({"code": m["code"]} if isinstance(m.get("code"), str) else {}),
                            **({"slots": m["slots"]} if isinstance(m.get("slots"), list) else {}),
                        }
                        for m in (res.get("modules") or [])
                    ]
                    results[i] = {**base, "ok": True, "origin": "recovered", "source_map": res["source_map"],
                                  "report": res.get("source_map_report") or {}, "verification": res.get("verification") or {},
                                  "stats": res.get("stats") or {}, "provenance": dict(self.provenance),
                                  **({"modules": mods} if mods else {}), "attempts": native_attempts.get(i, [])}
                    continue
                attempts = [*native_attempts.get(i, []), {"origin": "recovered", "error": res.get("error") or "recovery_failed"}]
                if mode == "recovered":
                    results[i] = {**base, "ok": False, "error": attempts[-1]["error"], "attempts": attempts}
                    continue
                fallback = self.map_asset({**req, "mode": "normalized"}, rpc=rpc)
                fallback["attempts"] = [*attempts, *(fallback.get("attempts") or [])]
                results[i] = fallback
        return {"ok": all(r and r.get("ok") for r in results), "results": results,
                "latency_ms": round((time.monotonic() - t0) * 1000, 2)}

    def map_asset(self, body: dict[str, Any], rpc: Any = None) -> dict[str, Any]:
        """Return a `sourcemedic.map.v1` result for one shipped JS asset."""
        t0 = time.monotonic()
        validate_map_request(body)
        if rpc is None:
            from node_rpc_pool import get_rpc_pool
            rpc = get_rpc_pool()

        code = body["code"]
        filename = str(body.get("filename") or "app.js")
        mode = body.get("mode", "auto")
        base = {"schema_version": MAP_SCHEMA_VERSION, "filename": filename, "model": MODEL_ALIAS}
        attempts: list[dict[str, Any]] = []

        def finish(payload: dict[str, Any]) -> dict[str, Any]:
            return {**base, **payload, "latency_ms": round((time.monotonic() - t0) * 1000, 2)}

        # 1. Native source map check
        native = body.get("sourcemap")
        if native is not None and mode in ("auto", "native"):
            try:
                parsed = json.loads(native) if isinstance(native, str) else native
                check = None if isinstance(parsed, dict) else {"ok": False, "error": "invalid_source_map: not a JSON object"}
            except ValueError as exc:
                check = {"ok": False, "error": f"invalid_source_map: {exc}"}
            if check is None:
                check = rpc.call(
                    "check-native-map",
                    {"shipped": code, "map": parsed, "min_coverage": float(body.get("native_min_coverage", 0.5))},
                )
            if check.get("ok"):
                return finish({"ok": True, "origin": "native", "source_map": parsed, "report": check, "attempts": attempts})
            attempts.append({"origin": "native", "error": check.get("error"), "report": check})
            if mode == "native":
                return finish({"ok": False, "error": "native_map_rejected", "attempts": attempts})

        # 2. Whole-bundle top-down structural restoration (`StructuralRestorer`)
        if mode in ("auto", "recovered"):
            if body.get("verify_parity") and self.isolation.get("available") is False and not self.mock_mode:
                err = "runtime_isolation_unavailable: " + str(self.isolation.get("error") or "")
                attempts.append({"origin": "recovered", "error": err})
                if mode == "recovered":
                    return finish({"ok": False, "error": err, "attempts": attempts})
            elif self.mock_mode:
                attempts.append({"origin": "recovered", "error": "mock_mode"})
                if mode == "recovered":
                    return finish({"ok": False, "error": "recovery_unavailable_in_mock_mode", "attempts": attempts})
            else:
                shot_path = decode_http_screenshot(body)
                try:
                    client = self.get_client()
                    restorer = StructuralRestorer(
                        client,
                        rpc_pool=rpc,
                        max_tokens=self.max_tokens,
                        max_cluster_units=int(body.get("max_cluster_units", 4)),
                        max_revisits=int(body.get("max_revisits", 2)),
                        max_repairs=int(body.get("max_repairs", 1)),
                        allow_tested=bool(body.get("allow_tested", True)),
                        indexes=self.indexes_for(body),
                        cluster_mode=str(body.get("cluster_mode") or self.cluster_mode),
                    )
                    res = restorer.restore_asset(
                        code,
                        filename=filename,
                        page=body.get("page"),
                        screenshot_path=shot_path,
                        screenshot_data_url=body.get("screenshot_data_url"),
                        verify_parity=bool(body.get("verify_parity", False)),
                        parity_harness=str(body.get("parity_harness") or ""),
                        function_probes=body.get("function_probes") or [],
                        prior=body.get("prior"),
                        module_plan=body.get("module_plan"),
                        priority_module_id=body.get("priority_module_id"),
                    )
                finally:
                    if shot_path:
                        try:
                            os.unlink(shot_path)
                        except OSError:
                            pass

                if res.get("ok") and res.get("source_map") and (res.get("verification") or {}).get("source_map") == "passed":
                    mods = [
                        {
                            "id": m.get("id"),
                            "virtualPath": m.get("path"),
                            "summary": m.get("summary"),
                            "parentAsset": m.get("parentAsset") or filename,
                            "lineCount": m.get("lineCount"),
                            "charCount": m.get("charCount"),
                            **({"code": m["code"]} if isinstance(m.get("code"), str) else {}),
                            **({"slots": m["slots"]} if isinstance(m.get("slots"), list) else {}),
                        }
                        for m in (res.get("modules") or [])
                    ]
                    return finish({
                        "ok": True,
                        "origin": "recovered",
                        "source_map": res["source_map"],
                        "report": res.get("source_map_report") or {},
                        "verification": res.get("verification") or {},
                        "stats": res.get("stats") or {},
                        "provenance": dict(self.provenance),
                        **({"modules": mods} if mods else {}),
                        "attempts": attempts,
                    })
                attempts.append({"origin": "recovered", "error": res.get("error") or "recovery_failed"})
                if mode == "recovered":
                    return finish({"ok": False, "error": res.get("error") or "recovery_failed", "attempts": attempts})

        # 3. Deterministic Layer-1 lifted fallback (`origin: "normalized"`, 0 LLM tokens)
        fallback = rpc.call(
            "normalized-map",
            {"code": code, "file": PurePosixPath(filename).name, "virtual_path": virtual_path_for(filename)},
        )
        if fallback.get("ok") and (fallback.get("report") or {}).get("ok"):
            return finish({
                "ok": True,
                "origin": "normalized",
                "source_map": fallback["map"],
                "report": fallback.get("report") or {},
                "deobfuscated": bool(fallback.get("deobfuscated")),
                "lifted_stages": fallback.get("lifted_stages") or [],
                "attempts": attempts,
            })
        attempts.append({"origin": "normalized", "error": fallback.get("error") or (fallback.get("report") or {}).get("error")})
        return finish({"ok": False, "error": "no_source_map", "attempts": attempts})

    def skeleton_asset(self, body: dict[str, Any], rpc: Any = None) -> dict[str, Any]:
        """Fast Phase-1 structural skeleton (`POST /v1/skeleton`) matching Node `MapService.skeletonAsset`."""
        t0 = time.monotonic()
        if not isinstance(body, dict):
            raise BadRequestError("body must be a JSON object")
        assets = body["assets"] if isinstance(body.get("assets"), list) else [{"code": body.get("code"), "filename": body.get("filename")}]
        if not assets or not all(isinstance(a, dict) and isinstance(a.get("code"), str) and a["code"].strip() for a in assets):
            raise BadRequestError("code or assets must be nonempty")
        if rpc is None:
            from node_rpc_pool import get_rpc_pool
            rpc = get_rpc_pool()
        use_architect = body.get("architect") is not False and not self.mock_mode
        client = None
        if use_architect:
            try:
                client = self.get_client()
            except Exception:
                client = None
        page = body.get("page") if isinstance(body.get("page"), dict) else None
        all_filenames = [str(a.get("filename") or "app.js") for a in assets]
        site_used_paths: list[str] = []
        results: list[dict[str, Any]] = []
        for idx, a in enumerate(assets):
            filename = all_filenames[idx]
            sibling_bundles = [f for j, f in enumerate(all_filenames) if j != idx]
            skel = rpc.call("structural-skeleton", {
                "code": a["code"],
                "filename": filename,
                "html": str((page or {}).get("html") or ""),
                "ref_dom": (page or {}).get("ref_dom"),
                "rebalance": body.get("rebalance") is not False,
                "max_units_per_module": body.get("max_units_per_module"),
                "max_chars_per_module": body.get("max_chars_per_module"),
            })
            modules = list(skel.get("modules") or [])
            prior_plan = a.get("prior_module_plan") if isinstance(a.get("prior_module_plan"), list) else (
                body.get("prior_module_plan") if isinstance(body.get("prior_module_plan"), list) and len(assets) == 1 else None
            )
            carried_forward = 0
            if prior_plan and modules:
                carried = rpc.call("architect-prior", {
                    "modules": modules,
                    "prior_plan": prior_plan,
                    "filename": filename,
                    "used_paths": site_used_paths,
                })
                modules = list(carried.get("modules") or modules)
                carried_forward = int(carried.get("matchedCount") or 0)
                site_used_paths = list(carried.get("used_paths") or site_used_paths)
            architect_applied = False
            unmatched = [m for m in modules if not m.get("library") and not m.get("_carriedForward")]
            if client is not None and unmatched and (len(modules) > 1 or carried_forward > 0):
                arch_req = rpc.call("architect-messages", {
                    "modules": unmatched,
                    "filename": filename,
                    "page_url": str((page or {}).get("url") or ""),
                    "dom_summary": str((page or {}).get("html") or "")[:1200],
                    "sibling_bundles": sibling_bundles,
                })
                if arch_req.get("ok") and arch_req.get("messages"):
                    try:
                        samples = client.sample_json(
                            messages=arch_req["messages"],
                            json_schema=arch_req.get("schema"),
                            temperature=0.0,
                            max_tokens=2400,
                            num_samples=1,
                        )
                        first = samples[0] if samples else {}
                        plan = first.get("parsed") if isinstance(first, dict) else None
                        if isinstance(plan, dict) and isinstance(plan.get("rename"), dict):
                            applied = rpc.call("architect-apply", {
                                "modules": unmatched,
                                "plan": plan,
                                "filename": filename,
                                "used_paths": site_used_paths,
                                "unit_snippets": skel.get("unit_snippets"),
                            })
                            if applied.get("applied") and applied.get("modules"):
                                carried_mods = [m for m in modules if m.get("library") or m.get("_carriedForward")]
                                modules = [{**m, "id": f"mod_{i}"} for i, m in enumerate([*carried_mods, *applied["modules"]])]
                                site_used_paths = list(applied.get("used_paths") or site_used_paths)
                                architect_applied = True
                    except Exception:
                        pass
            for m in modules:
                m.pop("_carriedForward", None)
                m.pop("_planMutated", None)
                if m.get("path") and m["path"] not in site_used_paths:
                    site_used_paths.append(m["path"])
            stats = dict(skel.get("stats") or {})
            stats["module_count"] = len(modules)
            results.append({
                "ok": bool(skel.get("ok")),
                "filename": filename,
                "bundle_stem": skel.get("bundle_stem") or "",
                "architect_applied": architect_applied,
                "carried_forward": carried_forward,
                "modules": modules,
                "stats": stats,
            })
        latency_ms = round((time.monotonic() - t0) * 1000, 2)
        if isinstance(body.get("assets"), list):
            return {"ok": all(r.get("ok") for r in results), "results": results, "latency_ms": latency_ms}
        return {**results[0], "latency_ms": latency_ms}


APP_ASSET_FIELDS = frozenset({
    "code", "filename", "sourcemap", "prior", "module_plan", "priority_module_id",
    "verify_parity", "parity_harness", "function_probes",
})
_SCRIPT_OPEN_RE = re.compile(r"<script\b", re.IGNORECASE)
_SCRIPT_CLOSE_RE = re.compile(r"</script\s*>", re.IGNORECASE)
_NON_JS_TYPE_RE = re.compile(r"""\btype\s*=\s*["']?(?!(?:module|text/javascript|application/javascript)\b)[^"'\s>]+""", re.IGNORECASE)


def _script_elements(html: str) -> Iterator[tuple[str, str]]:
    """Attributes and body of each `<script>`, in one pass: a single pattern would rescan the rest of
    the page from every tag that is not closed."""
    at = 0
    while (tag := _SCRIPT_OPEN_RE.search(html, at)) and (gt := html.find(">", tag.end())) >= 0:
        close = _SCRIPT_CLOSE_RE.search(html, gt + 1)
        if not close:
            return
        yield html[tag.end():gt], html[gt + 1:close.start()]
        at = close.end()


def inline_scripts(html: str) -> list[dict[str, Any]]:
    """The page's inline JavaScript (no `src`, no data or template types), in document order."""
    out = []
    for i, (attrs, body) in enumerate(_script_elements(html or "")):
        if re.search(r"\bsrc\s*=", attrs, re.IGNORECASE) or _NON_JS_TYPE_RE.search(attrs) or not body.strip():
            continue
        out.append({"code": body, "filename": f"inline-script-{i}.js"})
    return out


def validate_app_request(body: dict[str, Any]) -> list[dict[str, Any]]:
    """Validate an app request; return each asset's request (shared options merged in)."""
    if not isinstance(body, dict):
        raise BadRequestError("body must be a JSON object")
    assets = body.get("assets")
    if not isinstance(assets, list) or not assets:
        raise BadRequestError("assets must be a nonempty array")
    shared = {k: v for k, v in body.items() if k != "assets"}
    if set(shared) & APP_ASSET_FIELDS:
        raise BadRequestError("per-asset options belong in assets: " + ", ".join(sorted(set(shared) & APP_ASSET_FIELDS)))
    out = []
    names = set()
    for a in assets:
        if not isinstance(a, dict):
            raise BadRequestError("each asset must be an object")
        if set(a) - APP_ASSET_FIELDS:
            raise BadRequestError("unknown asset option: " + ", ".join(sorted(set(a) - APP_ASSET_FIELDS)))
        req = {**shared, **a}
        validate_map_request(req)
        name = str(req.get("filename") or "app.js")
        if name in names:
            raise BadRequestError(f"duplicate_asset_filename:{name}")
        names.add(name)
        out.append(req)
    return out


def map_asset(service: MapService, body: dict[str, Any], rpc: Any = None) -> dict[str, Any]:
    return service.map_asset(body, rpc=rpc)
