"""Source maps for shipped JavaScript assets: the `/v1/map` contract.

One request maps one asset. The response's `source_map` is a Source Map v3 whose generated file is
the shipped asset, byte for byte, and whose sources (with `sourcesContent`) are the best readable
code SourceMedic has for it. `origin` says where that code came from:

- `native`: the asset shipped with its own map and the map passed `check-native-map`; it is
  returned unchanged and points at the authored sources.
- `recovered`: the asset was healed (renamed, deobfuscated, unbundled into modules, verified);
  the map points at the recovered files and its `names` carry the recovered identifiers.
- `normalized`: healing was not requested or did not verify; the map points at deobfuscated and
  normalized code with the shipped names. No model is involved.

`report` gives token and identifier coverage of the shipped asset. Tokens a transformation removed
(decoded string-array calls, dead code) are unmapped rather than mapped approximately.
"""
from __future__ import annotations

import json
from pathlib import PurePosixPath
import re
from typing import Any

from heal_service import BadRequestError, HealService, SCHEMA_VERSION as HEAL_SCHEMA_VERSION  # noqa: F401

MAP_SCHEMA_VERSION = "sourcemedic.map.v1"
MAP_MODES = ("auto", "native", "recovered", "normalized")
# Heal options a map request may pass through to `/v1/heal`.
HEAL_PASSTHROUGH = ("use_csp", "csp_rounds", "z3_topk", "solver", "refine", "auto_escalate", "max_segments",
                    "max_sub_slices", "pinned_v1_symbols", "pinned_virtual_path", "verify_parity",
                    "function_probes", "parity_harness")


def virtual_path_for(filename: str) -> str:
    """`src/<asset stem>.js` for the normalized fallback's single source."""
    stem = PurePosixPath(str(filename or "app.js").replace("\\", "/")).name or "app.js"
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", stem)
    if not stem.endswith((".js", ".mjs", ".cjs")):
        stem += ".js"
    return "src/" + stem


def validate_map_request(body: dict[str, Any]) -> None:
    if not isinstance(body, dict):
        raise BadRequestError("body must be a JSON object")
    if not isinstance(body.get("code"), str) or not body["code"].strip():
        raise BadRequestError("code must be a nonempty string")
    if "filename" in body and not isinstance(body["filename"], str):
        raise BadRequestError("filename must be a string")
    mode = body.get("mode", "auto")
    if mode not in MAP_MODES:
        raise BadRequestError("mode must be one of " + ", ".join(MAP_MODES))
    native = body.get("sourcemap")
    if native is not None and not isinstance(native, (str, dict)):
        raise BadRequestError("sourcemap must be a Source Map v3 object or its JSON text")
    if mode == "native" and native is None:
        raise BadRequestError("mode native requires sourcemap")
    unknown = set(body) - {"code", "filename", "mode", "sourcemap", "native_min_coverage", *HEAL_PASSTHROUGH}
    if unknown:
        raise BadRequestError("unknown map option: " + ", ".join(sorted(unknown)))


def map_asset(service: HealService, body: dict[str, Any], rpc: Any = None) -> dict[str, Any]:
    """Return a `sourcemedic.map.v1` result for one shipped asset."""
    validate_map_request(body)
    if rpc is None:
        from node_rpc_pool import get_rpc_pool
        rpc = get_rpc_pool()
    code = body["code"]
    filename = str(body.get("filename") or "app.js")
    mode = body.get("mode", "auto")
    base = {"schema_version": MAP_SCHEMA_VERSION, "filename": filename}
    attempts: list[dict[str, Any]] = []

    native = body.get("sourcemap")
    if native is not None and mode in ("auto", "native"):
        try:
            parsed = json.loads(native) if isinstance(native, str) else native
        except ValueError as exc:
            parsed, check = None, {"ok": False, "error": f"invalid_source_map: {exc}"}
        if parsed is not None:
            check = rpc.call("check-native-map", {"shipped": code, "map": parsed,
                                                  "min_coverage": float(body.get("native_min_coverage", 0.5))})
        if check.get("ok"):
            return {**base, "ok": True, "origin": "native", "source_map": parsed, "report": check, "attempts": attempts}
        attempts.append({"origin": "native", "error": check.get("error"), "report": check})
        if mode == "native":
            return {**base, "ok": False, "error": "native_map_rejected", "attempts": attempts}

    if mode in ("auto", "recovered"):
        heal_body = {"code": code, "filename": filename, **{k: body[k] for k in HEAL_PASSTHROUGH if k in body}}
        healed = service.heal(heal_body)
        if healed.get("ok") and healed.get("source_map") and (healed.get("verification") or {}).get("source_map") == "passed":
            summary = {k: healed.get(k) for k in ("status", "model", "unbundled", "bundler", "verification", "csp",
                                                   "name_confidence", "tokens", "latency_ms") if k in healed}
            modules = [{"virtualPath": m.get("virtualPath"), "id": m.get("id")} for m in healed.get("modules") or []]
            return {**base, "ok": True, "origin": "recovered", "source_map": healed["source_map"],
                    "report": healed.get("source_map_report") or {}, "heal": summary,
                    **({"modules": modules} if modules else {}), "attempts": attempts}
        attempts.append({"origin": "recovered", "error": healed.get("error") or ("mock_mode" if healed.get("status") == "mock" else "source_map_unavailable"),
                         "status": healed.get("status")})
        if mode == "recovered":
            return {**base, "ok": False, "error": "recovery_failed", "attempts": attempts}

    fallback = rpc.call("normalized-map", {"code": code, "file": PurePosixPath(filename).name,
                                           "virtual_path": virtual_path_for(filename)})
    if fallback.get("ok") and (fallback.get("report") or {}).get("ok"):
        return {**base, "ok": True, "origin": "normalized", "source_map": fallback["map"],
                "report": fallback.get("report") or {}, "deobfuscated": bool(fallback.get("deobfuscated")),
                "attempts": attempts}
    attempts.append({"origin": "normalized", "error": fallback.get("error") or (fallback.get("report") or {}).get("error")})
    return {**base, "ok": False, "error": "no_source_map", "attempts": attempts}
