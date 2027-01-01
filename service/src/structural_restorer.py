"""Whole-Bundle Structural Restoration Orchestrator (`service/src/structural_restorer.py`).

The ONE canonical inference orchestrator powering `POST /v1/map` (and sharing its exact cluster
context packs, prompts, and JSON Schema with `research/` training):
  1. Layer 1: Deterministic deobfuscation + AST/control-flow/JSX lifting (`structural-prepare`).
  2. Global Indexing: `DomEventGraph` (HTML + JSX + `addEventListener` + multimodal `AppContextHeader`
     with live screenshot) + `BundleContextEngine` (ALL call/callback/JSX/handler contexts) +
     `LatentTypeRegistry` (TypeScript domain structs) + `partitionBundle` + top-down
     `buildTranslationClusters`.
  3. Top-Down Bidirectional Cluster-Joint Loop:
     - Pops highest-priority dirty cluster (DOM/JSX event roots & exports first)
     - Builds canonical multimodal prompt (`build_cluster_messages`) + strict JSON Schema
       (`build_cluster_restoration_schema`)
     - Calls the model client's `sample_json(...)` with optional live screenshot
     - Assesses every unit (`structural-verify-unit`): a rewrite is kept when it is proven
       equivalent (exactly or modulo canonical form) or passes the sandboxed differential; otherwise
       the model's names are kept on the original structure. Units that fell short get one repair
       round with located feedback.
     - Publishes verified names, `type_names`, and top-down `callee_hints`, propagating discoveries
       to neighboring clusters until fixed point
  4. Optional isolated runtime parity verification (`verify-runtime` in Bubblewrap sandbox)
  5. Reconstructs multi-module source files + byte-accurate validated Source Map v3 (`structural-assemble`).
"""
from __future__ import annotations

from pathlib import PurePosixPath
import json
import os
import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from cluster_prompt import build_cluster_messages, build_repair_message
from guided_inference import build_cluster_restoration_schema
from node_rpc_pool import get_rpc_pool


def _default_virtual_path(filename: str) -> str:
    stem = PurePosixPath(str(filename or "app.js").replace("\\", "/")).name or "app.js"
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", stem)
    if not stem.endswith((".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx")):
        stem += ".js"
    return "src/" + stem


def sanitize_module_path_via_rpc(
    rpc: Any,
    raw_path: str,
    *,
    ext: str = ".js",
    bundle_stem: str = "",
    fallback_name: str = "module",
    used_paths: list[str] | None = None,
) -> tuple[str, list[str] | None]:
    """Delegate module path sanitization to canonical Node `sanitizeModulePath` via RPC."""
    req: dict[str, Any] = {
        "raw_path": str(raw_path or ""),
        "ext": ext,
        "bundle_stem": bundle_stem,
        "fallback_name": fallback_name,
    }
    if used_paths is not None:
        req["used_paths"] = list(used_paths)
    try:
        res = rpc.call("architect-sanitize-path", req)
        if isinstance(res, dict) and res.get("ok") and isinstance(res.get("path"), str):
            next_used = list(res["used_paths"]) if isinstance(res.get("used_paths"), list) else used_paths
            return res["path"], next_used
    except Exception:
        pass
    clean = str(raw_path or "").strip() or f"src/{fallback_name}{ext}"
    if used_paths is not None and clean not in used_paths:
        used_paths.append(clean)
    return clean, used_paths


def _run_architect_group_via_rpc(
    rpc: Any,
    client: Any,
    target_mods: list[dict[str, Any]],
    *,
    filename: str,
    page_url: str,
    dom_summary: str,
    target_ext: str,
    subsystem_dir: str = "",
    sibling_bundles: list[str] | None = None,
    temperature: float = 0.0,
    min_tokens: int = 2400,
) -> dict[str, Any] | None:
    """Run one Architect prompt + canonical Node salvage/coverage/validation retries."""
    non_lib = [m for m in target_mods if not m.get("library")]
    if not non_lib:
        return None
    arch_req = rpc.call("architect-messages", {
        "modules": target_mods,
        "filename": filename,
        "page_url": page_url,
        "dom_summary": dom_summary,
        "ext": target_ext,
        **({"subsystem_dir": subsystem_dir} if subsystem_dir else {}),
        **({"sibling_bundles": sibling_bundles} if sibling_bundles else {}),
    })
    if not arch_req.get("ok") or not arch_req.get("messages"):
        return None
    messages = list(arch_req["messages"])
    schema = arch_req.get("schema")
    eff_max_tokens = min(6144, max(min_tokens, len(non_lib) * 115 + 700))

    def _sample_once(msgs: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, str]:
        samples = client.sample_json(
            messages=msgs,
            json_schema=schema,
            temperature=temperature,
            max_tokens=eff_max_tokens,
            num_samples=1,
        )
        first = samples[0] if samples else {}
        if not isinstance(first, dict):
            return None, ""
        parsed = first.get("parsed") if isinstance(first.get("parsed"), dict) else None
        raw_text = str(first.get("raw") or (json.dumps(parsed) if parsed else ""))
        return parsed, raw_text

    parsed0, raw0 = _sample_once(messages)
    pv = rpc.call("architect-parse-validate", {
        "modules": target_mods,
        "parsed": parsed0,
        "raw_text": raw0,
        "filename": filename,
        "ext": target_ext,
    })
    plan = pv.get("plan") if pv.get("usable") else None
    raw_text = raw0
    cov0 = float(pv.get("coverage") or 0.0)
    salvaged0 = bool(pv.get("salvaged"))

    if pv.get("needs_retry"):
        missing_ids = [str(m) for m in (pv.get("missing_mod_ids") or [])][:16]
        missing_note = f" Missing modules: {', '.join(missing_ids)}." if missing_ids else ""
        reason_hint = (
            f"Your previous reply was truncated mid-JSON.{missing_note}"
            if salvaged0
            else (
                "Your previous reply was truncated or invalid JSON."
                if plan is None
                else f"Your previous reply only covered {round(cov0 * 100)}% of non-library modules.{missing_note}"
            )
        )
        retry_msgs = [
            *messages,
            {"role": "assistant", "content": (raw_text or "{}")[:400]},
            {
                "role": "user",
                "content": (
                    f"{reason_hint} Return ONLY valid compact JSON matching "
                    '{"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]} '
                    "covering ALL non-library modules with concise 1-sentence summaries."
                ),
            },
        ]
        parsed1, raw1 = _sample_once(retry_msgs)
        pv1 = rpc.call("architect-parse-validate", {
            "modules": target_mods,
            "parsed": parsed1,
            "raw_text": raw1,
            "filename": filename,
            "ext": target_ext,
        })
        if pv1.get("usable"):
            cov1 = float(pv1.get("coverage") or 0.0)
            if plan is None or (not pv1.get("salvaged") and salvaged0) or cov1 > cov0:
                plan = pv1.get("plan")
                raw_text = raw1
                pv = pv1

    if not isinstance(plan, dict) or not isinstance(plan.get("rename"), dict):
        return None

    # Always run 1-shot corrective retry if Node's `validateArchitectPlan` reports any violations.
    violations = list(pv.get("violations") or [])
    if violations:
        orig_cov = float(pv.get("coverage") or 0.0)
        dup_pat = re.compile(
            r'^duplicate target path "([^"]+)" used by both '
            r'(rename\["([^"]+)"\]|split\["([^"]+)"\]\.groups\[\d+\]) and '
            r'(rename\["([^"]+)"\]|split\["([^"]+)"\]\.groups\[\d+\])$'
        )

        def _format_violation(v: str) -> str:
            m = dup_pat.match(v)
            if not m:
                return v
            dup_path, owner_a, ren_a, split_a, owner_b, ren_b, split_b = m.groups()
            mod_a = ren_a or split_a
            mod_b = ren_b or split_b
            if mod_a and mod_b and mod_a != mod_b:
                return (
                    f'{v} — colliding pair ({mod_a}, {mod_b}): if same source file, '
                    f'use "merge": [["{mod_a}", "{mod_b}"]] (and omit "{mod_b}" from "rename"); '
                    f'otherwise give "{mod_a}" and "{mod_b}" distinct leaf filenames instead of "{dup_path}".'
                )
            return f'{v} — give {owner_a} and {owner_b} distinct leaf filenames instead of "{dup_path}".'

        formatted_violations = [_format_violation(v) for v in violations[:6]]
        corr_msgs = [
            *messages,
            {"role": "assistant", "content": (raw_text or json.dumps(plan))[:6000]},
            {
                "role": "user",
                "content": (
                    "Your previous Architect plan has validation violation(s):\n- "
                    + "\n- ".join(formatted_violations)
                    + '\nFix these violation(s) and return ONLY valid JSON matching {"rename":{...},"merge":[],"split":[]} '
                    + f'(every surviving path must be unique and end with "{target_ext}" — use "merge": [[keepModId, dropModId]] if two modules belong to the same source file — '
                    + "every split entry must have >= 2 distinct non-empty groups, and every mod_id/unit_id/subgroup_id must exist in the input)."
                ),
            },
        ]
        parsed_c, raw_c = _sample_once(corr_msgs)
        pv_c = rpc.call("architect-parse-validate", {
            "modules": target_mods,
            "parsed": parsed_c,
            "raw_text": raw_c,
            "filename": filename,
            "ext": target_ext,
        })
        cov_c = float(pv_c.get("coverage") or 0.0)
        if pv_c.get("usable") and len(pv_c.get("violations") or []) < len(violations) and cov_c >= min(0.8, orig_cov):
            plan = pv_c.get("plan")
    return plan


def run_architect_via_rpc(
    rpc: Any,
    client: Any,
    modules: list[dict[str, Any]],
    *,
    filename: str = "app.js",
    page_url: str = "",
    dom_summary: str = "",
    target_ext: str = ".js",
    sibling_bundles: list[str] | None = None,
    used_paths: list[str] | None = None,
    unit_snippets: dict[str, str] | None = None,
    temperature: float = 0.0,
) -> tuple[bool, list[dict[str, Any]], list[str]]:
    """Run Phase-1 Module Architect delegating all prompt/salvage/validation/apply/reindex logic to Node RPCs."""
    used = list(used_paths or [])
    non_lib = [m for m in modules if not m.get("library")]
    if not non_lib or client is None:
        return False, modules, used
    try:
        if len(non_lib) <= 48:
            plan = _run_architect_group_via_rpc(
                rpc,
                client,
                modules,
                filename=filename,
                page_url=page_url,
                dom_summary=dom_summary,
                target_ext=target_ext,
                sibling_bundles=sibling_bundles,
                temperature=temperature,
                min_tokens=2400,
            )
            if not plan:
                return False, modules, used
            applied = rpc.call("architect-apply", {
                "modules": modules,
                "plan": plan,
                "filename": filename,
                "ext": target_ext,
                "used_paths": used,
                **({"unit_snippets": unit_snippets} if unit_snippets else {}),
            })
            if applied.get("applied") and applied.get("modules"):
                return True, list(applied["modules"]), list(applied.get("used_paths") or used)
            return False, modules, used

        # Hierarchical > 48 modules: delegate Stage-A subsystem clustering/messages & Stage-B apply/reindex to Node.
        sub_req = rpc.call("architect-subsystem-messages", {
            "modules": modules,
            "filename": filename,
            "page_url": page_url,
        })
        if not sub_req.get("ok") or not sub_req.get("subsystems"):
            return False, modules, used
        sub_dirs: dict[str, Any] = {}
        try:
            stage_a_samples = client.sample_json(
                messages=sub_req["messages"],
                json_schema=sub_req.get("schema"),
                temperature=temperature,
                max_tokens=1600,
                num_samples=1,
            )
            sa_first = stage_a_samples[0] if stage_a_samples else {}
            sa_parsed = sa_first.get("parsed") if isinstance(sa_first, dict) else None
            if not (isinstance(sa_parsed, dict) and isinstance(sa_parsed.get("subsystems"), dict)) and isinstance(sa_first, dict) and sa_first.get("raw"):
                sa_parsed, _ = parse_cluster_json(str(sa_first.get("raw") or ""))
            if isinstance(sa_parsed, dict) and isinstance(sa_parsed.get("subsystems"), dict):
                sub_dirs = sa_parsed["subsystems"]
        except Exception:
            sub_dirs = {}

        mod_lookup = {str(m["id"]): m for m in modules}
        resolved_mods: list[dict[str, Any]] = [m for m in modules if m.get("library")]
        any_applied = False
        sub_bundle_stem = str(sub_req.get("bundle_stem") or "app") or "app"
        for sub in sub_req["subsystems"]:
            sub_mods = [mod_lookup[mid] for mid in (sub.get("module_ids") or []) if mid in mod_lookup]
            if not sub_mods:
                continue
            assigned_dir = str((sub_dirs.get(sub["id"]) or {}).get("dir") or f"src/{sub_bundle_stem}/{sub.get('layer') or 'core'}").rstrip("/")
            plan = _run_architect_group_via_rpc(
                rpc,
                client,
                sub_mods,
                filename=filename,
                page_url=page_url,
                dom_summary="",
                target_ext=target_ext,
                subsystem_dir=assigned_dir,
                sibling_bundles=sibling_bundles,
                temperature=temperature,
                min_tokens=1800,
            )
            if plan:
                sub_applied = rpc.call("architect-apply", {
                    "modules": sub_mods,
                    "plan": plan,
                    "filename": filename,
                    "ext": target_ext,
                    "bundle_stem": assigned_dir.removeprefix("src/"),
                    "used_paths": used,
                    **({"unit_snippets": unit_snippets} if unit_snippets else {}),
                })
                if sub_applied.get("applied") and sub_applied.get("modules"):
                    resolved_mods.extend(sub_applied["modules"])
                    used = list(sub_applied.get("used_paths") or used)
                    any_applied = True
                    continue
            resolved_mods.extend(sub_mods)
        if not any_applied:
            return False, modules, used
        reindexed = rpc.call("architect-reindex", {"modules": resolved_mods})
        out_mods = list(reindexed.get("modules") or resolved_mods) if isinstance(reindexed, dict) else resolved_mods
        return True, out_mods, used
    except Exception:
        return False, modules, used


TIER_RANK = {"original": 0, "names_only": 1, "partial": 2, "tested": 3, "proven": 4}


def tier_of(assessment: dict[str, Any]) -> str:
    """`partial` for a proven merge that kept the original structure in places."""
    return "partial" if assessment.get("tier") == "proven" and assessment.get("proof") == "partial" else assessment.get("tier", "original")
IDENT_RE = re.compile(r"[A-Za-z_$][\w$]*")
MAX_CONNECTED = 60

_DISAMBIG_RE = re.compile(r"^[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+$")
_MINIFIED_RE = re.compile(
    r"^(?:[a-zA-Z_$][a-zA-Z0-9_$]?|_0x[0-9a-f]{3,}|[$_][A-Za-z0-9]{0,2}\$?|[a-z0-9_]+_0x[0-9a-f]{3,}|__(?:globalObject|String|Array|Buffer|Uint8Array|TextDecoder))$",
    re.IGNORECASE,
)
_JSCONFUSER_GIBBERISH_RE = re.compile(
    r"^(?=.{5,10}$)(?=.*[A-Z])(?=.*[a-z])(?:(?=.*[0-9])(?:[A-Za-z0-9_]*[0-9][A-Z]|[A-Za-z0-9_]*[A-Z][0-9]|[A-Z][a-z][0-9])|(?:[A-Za-z_]*[A-Z][a-z][A-Z][a-z][A-Z]|[A-Za-z_]*[a-z][A-Z][a-z][A-Z][A-Z]))"
)

_WEBPACK_RUNTIME_GUARD_RES = (
    re.compile(r"\b(?:__webpack_require__|__webpack_modules__|__webpack_module_cache__|__webpack_exports__|webpackChunk[A-Za-z0-9_$]*)\b"),
    re.compile(r"\bObject\.defineProperty\s*\([^)]*['\"]__esModule['\"]"),
    re.compile(r"\bObject\.defineProperty\s*\(\s*(?:exports\b|[A-Za-z_$][A-Za-z0-9_$]*\.exports\b)"),
    re.compile(r"\bObject\.defineProperty\s*\([^;]*(?:\benumerable\s*:\s*(?:true|!0)\b[^;]*\bget\s*:|\bget\s*:[^;]*\benumerable\s*:\s*(?:true|!0)\b)"),
    re.compile(r"\bObject\.defineProperty\s*\([^;]*\bSymbol\.toStringTag\b[^;]*['\"]Module['\"]"),
    re.compile(r"\{\s*exports\s*:\s*\{\s*\}\s*\}[\s\S]*?\.exports\b"),
)

_HARD_CLUSTER_OBF_RES = (
    re.compile(r"\b_0x[0-9a-f]{3,}\b", re.IGNORECASE),
    re.compile(r"\bwhile\s*\(\s*(?:true|!0|1)\s*\)\s*\{[\s\S]{0,160}\bswitch\s*\("),
    re.compile(r"\.split\(\s*['\"]\|['\"]\s*\)"),
)


def _is_minified_or_obf(name: str) -> bool:
    return bool(_MINIFIED_RE.match(name) or _JSCONFUSER_GIBBERISH_RE.match(name))


_IDIOMATIC_TWO_CHAR_IDENTS = frozenset({"id", "el", "ok", "fn", "cb", "db", "ui", "dx", "dy"})
_IDIOMATIC_LOOP_IDENTS = frozenset({"i", "j", "k"})
_IDIOMATIC_COORD_IDENTS = frozenset({"x", "y", "z"})
_IDIOMATIC_COUNT_IDENTS = frozenset({"n"})
_IDIOMATIC_SHORT_IDENTS = (
    _IDIOMATIC_TWO_CHAR_IDENTS
    | _IDIOMATIC_LOOP_IDENTS
    | _IDIOMATIC_COORD_IDENTS
    | _IDIOMATIC_COUNT_IDENTS
)
_COORD_HINT_RE = re.compile(
    r"\b(?:Math\.|clientX|clientY|pageX|pageY|offsetX|offsetY|width|height|left|top|dx|dy|translate|moveTo|lineTo|rect)\b|\.(?:x|y|z)\b"
)
_DOM_EVENT_OBJECT_HINT_RE = re.compile(
    r"\.(?:addEventListener|querySelector|querySelectorAll|getElementById|appendChild|classList|target|currentTarget|preventDefault)\b"
)
_COUNT_NUMERIC_HINT_RE = re.compile(
    r"(?:<=|>=|<|>|\+\+|--|\+=|-=|[+\-*/%]=?|===\s*0\b|!==\s*0\b|=\s*[01]\b)|\b(?:Math\.|Number|parseInt|parseFloat|Array)\b"
)


def is_idiomatic_short_binding(
    bid: str,
    binding: dict[str, Any] | None = None,
    cand: dict[str, Any] | None = None,
    *,
    unit_binding_ids: set[str] | frozenset[str] | None = None,
) -> bool:
    """Return True if a 1-2 char binding is a standard idiomatic JS name that should NOT trigger
    a wasteful Pass-2 repair call.

    Never exempts real minified letters (`e, t, r, a, o, s, c, l, u, d, f, p, h, m, g, v, b, w`)
    or disambiguated suffixes (`i_1`, `x_2`). Requires either:
      1. The model explicitly kept `bid -> bid` in a `rename_manifest` response, OR
      2. Concrete idiomatic role evidence (loop counter `i/j/k`, coordinate `x/y/z`, numeric count
         `n`, or standard 2-char domain idiom `id/el/ok/fn/cb/db/ui/dx/dy` outside giant mangled
         scopes or explicitly kept in a valid rewrite).
    """
    if not isinstance(bid, str) or bid not in _IDIOMATIC_SHORT_IDENTS:
        return False
    # 1. Explicit identity keep in rename_manifest: {"renames": {"i": "i", ...}}
    raw_renames = cand.get("renames") if isinstance(cand, dict) and isinstance(cand.get("renames"), dict) else None
    if raw_renames is not None and str(raw_renames.get(bid) or "").strip() == bid:
        return True

    hint = str((binding or {}).get("hint") or "")
    ids_set = set(unit_binding_ids or ())
    esc = re.escape(bid)
    is_member_or_call = bool(re.search(rf"\b{esc}\s*(?:\.|\()", hint))

    # 2. Standard 2-char idiomatic bindings (`id, el, ok, fn, cb, db, ui, dx, dy`)
    if bid in _IDIOMATIC_TWO_CHAR_IDENTS:
        has_rewrite_code = isinstance(cand, dict) and isinstance(cand.get("code"), str) and bool(cand["code"].strip())
        if has_rewrite_code:
            return True
        # Outside giant (>20 binding) Terser scopes where 2-char mangled names occur, these are
        # genuine idiomatic identifiers (and inside giant scopes, explicit keep above still works).
        if len(ids_set) < 20:
            return True
        return False

    # 3. Loop/index counters (`i, j, k`)
    if bid in _IDIOMATIC_LOOP_IDENTS:
        loop_pat = re.compile(
            rf"\b{esc}\s*(?:=\s*0\b|<=|>=|<|>|\+\+|--|\+=|-=)|(?:\+\+|--)\s*{esc}\b|\[\s*{esc}\s*\]"
        )
        if loop_pat.search(hint):
            return True
        return False

    # 4. Coordinates (`x, y, z`)
    if bid in _IDIOMATIC_COORD_IDENTS:
        if "x" in ids_set and "y" in ids_set and not _DOM_EVENT_OBJECT_HINT_RE.search(hint):
            return True
        if not is_member_or_call:
            if _COORD_HINT_RE.search(hint):
                return True
            if re.search(rf"\b{esc}\s*[+\-*/]|(?<!\.)[+\-*/]\s*{esc}\b", hint):
                return True
        return False

    # 5. Numeric count (`n`) — guard against Terser's frequent mangled object param `n`
    if bid in _IDIOMATIC_COUNT_IDENTS:
        if not is_member_or_call and _COUNT_NUMERIC_HINT_RE.search(hint):
            return True
        return False

    return False


def _is_short_or_minified_prop(name: Any) -> bool:
    return isinstance(name, str) and bool(name) and name != "id" and (len(name) <= 2 or _is_minified_or_obf(name))


_DOM_PROP_GROUND_RE = re.compile(
    r"\b(?:textContent|innerText|innerHTML|ariaLabel|placeholder|getAttribute|setAttribute|querySelector|getElementById|createElement|dataset)\b|aria-[a-z-]+"
)
_CONCRETE_LITERAL_VAL_RE = re.compile(r"""^\s*(?:['"`]|-?\d|\b(?:true|false)\b|\[)""")


def _score_prop_cluster_grounding(
    pack: dict[str, Any],
    units: list[dict[str, Any]],
    unit_spans: dict[str, dict[str, Any]],
    orig_k: str,
    u_occs: dict[str, Any],
    finfo: dict[str, Any],
) -> int:
    key_pat = re.compile(rf"(?:^|[{{,\s]){re.escape(orig_k)}\s*:\s*([^,}}\n]{{1,48}})", re.MULTILINE)
    touch_units = [u for u in (units or []) if u.get("unit_id") in u_occs] if u_occs else list(units or [])
    has_concrete_obj_lit = False
    has_any_obj_lit = False
    has_dom_ground = False
    has_export_or_alias = bool(finfo.get("alias_hint"))
    for u in touch_units:
        uid = u.get("unit_id")
        code = str((unit_spans.get(uid) or {}).get("code") or u.get("code") or "")
        if code:
            m = key_pat.search(code)
            if m:
                has_any_obj_lit = True
                if _CONCRETE_LITERAL_VAL_RE.match(m.group(1) or ""):
                    has_concrete_obj_lit = True
            if not has_dom_ground and _DOM_PROP_GROUND_RE.search(code):
                has_dom_ground = True
        if not has_dom_ground and (u.get("dom_event_triggers") or u.get("inherited_dom_triggers")):
            has_dom_ground = True
        if not has_export_or_alias and (u.get("exports") or []):
            has_export_or_alias = True
    score = 0
    if has_concrete_obj_lit:
        score += 4
    elif has_any_obj_lit:
        score += 2
    if has_dom_ground:
        score += 1
    if has_export_or_alias:
        score += 1
    return score


def _parse_positive_int_env(name: str, default: int = 1) -> int:
    raw = str(os.environ.get(name) or "").strip()
    if not raw:
        return max(1, int(default))
    try:
        return max(1, int(raw))
    except ValueError:
        return max(1, int(default))


def is_webpack_runtime_or_export_getter(code: str | None) -> bool:
    """Return True if a unit looks like webpack runtime / export-getter plumbing.

    Differential fuzzing (`tested` tier) is disallowed on these units because subtle
    descriptor/cache/export-getter mutations can pass unit-level fuzzing yet break
    whole-bundle module loading in Chrome. Require formal proof (`proven` tier) or
    fall back cleanly.
    """
    if not isinstance(code, str) or not code:
        return False
    return any(rx.search(code) for rx in _WEBPACK_RUNTIME_GUARD_RES)


def is_hard_or_obfuscated_cluster(pack: dict[str, Any] | None, *, deobfuscated: bool = False) -> bool:
    """Return True when a cluster warrants Best-of-N verifier consensus sampling."""
    if deobfuscated:
        return True
    if not isinstance(pack, dict):
        return False
    total_bindings = 0
    minified_bindings = 0
    gibberish_bindings = 0
    for u in pack.get("units") or []:
        if not isinstance(u, dict):
            continue
        code = str(u.get("code") or "")
        if code and any(rx.search(code) for rx in _HARD_CLUSTER_OBF_RES):
            return True
        uid = str(u.get("unit_id") or "")
        ids = u.get("identifiers") if isinstance(u.get("identifiers"), dict) else {}
        own = ids.get("own")
        if own and "__top_" not in uid:
            s_own = str(own)
            total_bindings += 1
            if _JSCONFUSER_GIBBERISH_RE.match(s_own):
                gibberish_bindings += 1
            if _is_minified_or_obf(s_own) or _DISAMBIG_RE.match(s_own):
                minified_bindings += 1
        for b in ids.get("ordered_bindings") or []:
            if not isinstance(b, dict) or not b.get("id"):
                continue
            bid = str(b["id"])
            total_bindings += 1
            if _JSCONFUSER_GIBBERISH_RE.match(bid):
                gibberish_bindings += 1
            if _is_minified_or_obf(bid) or _DISAMBIG_RE.match(bid):
                minified_bindings += 1
    if gibberish_bindings >= 2:
        return True
    if minified_bindings >= 10:
        return True
    if minified_bindings >= 6 and total_bindings > 0 and (minified_bindings / total_bindings) >= 0.70:
        return True
    renamable_props = [p for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("key")]
    if len(renamable_props) >= 4 and minified_bindings >= 4:
        return True
    return False


def cluster_sample_count(
    pack: dict[str, Any] | None,
    *,
    deobfuscated: bool = False,
    consensus_n: int = 1,
    hard_cluster_samples: int = 1,
) -> int:
    """Compute effective sample count for a cluster given global and hard-cluster settings."""
    base = max(1, int(consensus_n))
    hard = max(1, int(hard_cluster_samples))
    if hard > base and is_hard_or_obfuscated_cluster(pack, deobfuscated=deobfuscated):
        return hard
    return base


def prepare_request(code: str, *, filename: str = "app.js", page: dict[str, Any] | None = None,
                    screenshot_path: str | None = None, screenshot_data_url: str | None = None,
                    max_cluster_units: int = 8, max_cluster_chars: int = 3500) -> dict[str, Any]:
    """The `structural-prepare` request for an asset. Training data is built from the same request."""
    html = str((page or {}).get("html") or "")
    page_url = str((page or {}).get("url") or "")
    ref_dom = (page or {}).get("ref_dom")
    # Keep `ui_context` page-scoped (omit per-file `filename`) so `## Page & UI Context` stays
    # bit-for-bit identical across every cluster and every file on the page for KV prefix caching.
    ui_ctx: dict[str, Any] = {}
    if page_url:
        ui_ctx["page_url"] = page_url
    return {
        "code": code,
        "filename": filename,
        "default_virtual_path": _default_virtual_path(filename),
        "html": html,
        "ui_context": ui_ctx,
        **({"ref_dom": ref_dom} if isinstance(ref_dom, dict) and ref_dom else {}),
        "screenshot_path": screenshot_path,
        "screenshot_data_url": screenshot_data_url,
        "max_cluster_units": max_cluster_units,
        "max_cluster_chars": max_cluster_chars,
    }


def prompt_pack(pack: dict[str, Any], *, rewritten: dict[str, str] | None = None,
                callee_votes: dict[str, list[dict[str, Any]]] | None = None,
                callee_votes_by_uid: dict[str, list[dict[str, Any]]] | None = None,
                known_connected: dict[str, dict[str, Any]] | None = None,
                unit_known: dict[str, dict[str, Any]] | None = None,
                unit_spans: dict[str, dict[str, Any]] | None = None,
                known_prop_names: dict[str, str] | None = None,
                inbox: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """The cluster pack as the model sees it on a visit (training rows use the first visit)."""
    pack = dict(pack)
    units = []
    for u in pack.get("units") or []:
        u_copy = dict(u)
        if rewritten and u["unit_id"] in rewritten:
            u_copy["code"] = rewritten[u["unit_id"]]
            u_copy.pop("elided_code", None)
            u_copy.pop("literal_previews", None)
        if unit_known:
            if u_copy.get("caller_sites"):
                enriched_sites = []
                for cs in u_copy["caller_sites"]:
                    if isinstance(cs, dict) and cs.get("caller_id") in unit_known and not cs.get("caller_restored_name"):
                        rn = (unit_known.get(cs["caller_id"]) or {}).get("restored_name")
                        if rn:
                            cs = {**cs, "caller_restored_name": rn}
                    enriched_sites.append(cs)
                u_copy["caller_sites"] = enriched_sites
            if u_copy.get("caller_context_2hop"):
                enriched_2hop = []
                for h2 in u_copy["caller_context_2hop"]:
                    if isinstance(h2, dict) and h2.get("via_caller_id") in unit_known and not h2.get("via_caller_restored"):
                        rn = (unit_known.get(h2["via_caller_id"]) or {}).get("restored_name")
                        if rn:
                            h2 = {**h2, "via_caller_restored": rn}
                    enriched_2hop.append(h2)
                u_copy["caller_context_2hop"] = enriched_2hop
        votes = (callee_votes_by_uid or {}).get(u["unit_id"]) or (callee_votes or {}).get(u.get("emitted_name") or "")
        if votes:
            name, count = Counter(v["name"] for v in votes).most_common(1)[0]
            roles = [v.get("role") for v in votes if v["name"] == name and v.get("role")]
            u_copy["incoming_top_down_hints"] = {"name": name, "role": roles[0] if roles else None, "votes": count, "of": len(votes)}
        units.append(u_copy)
    pack["units"] = units
    # Only names this cluster mentions: the prompt does not grow with the bundle.
    mentioned = set(IDENT_RE.findall(" ".join(u.get("code") or "" for u in units) + json.dumps(
        [u.get("caller_sites") for u in units] + [pack.get("external_callees_to_name")], default=str)))
    connected = {**(pack.get("connected_names") or {}), **(known_connected or {})}
    if unit_known and unit_spans:
        pack_uids = {u["unit_id"] for u in units}
        pack_scopes = {(unit_spans.get(uid) or {}).get("scope") for uid in pack_uids if uid in unit_spans}
        scoped_candidates: dict[str, set[str]] = {}
        for uid in pack_uids:
            sp = unit_spans.get(uid) or {}
            callee_exprs = sp.get("callee_exprs") or {}
            for tid in sp.get("callee_ids") or []:
                if tid not in pack_uids and tid in unit_known:
                    expr_nm = callee_exprs.get(tid)
                    nm = expr_nm or (unit_spans.get(tid) or {}).get("name")
                    if nm:
                        scoped_candidates.setdefault(nm, set()).add(tid)
        for sid, sp in unit_spans.items():
            if sid in pack_uids or sid not in unit_known:
                continue
            if sp.get("scope") in pack_scopes and sp.get("name"):
                scoped_candidates.setdefault(sp["name"], set()).add(sid)
        for nm, tids in scoped_candidates.items():
            if len(tids) == 1:
                connected[nm] = unit_known[next(iter(tids))]

    def _is_mentioned(key: str) -> bool:
        if key in mentioned:
            return True
        parts = IDENT_RE.findall(key)
        return bool(parts) and all(part in mentioned for part in parts)

    pack["connected_names"] = dict(list({k: v for k, v in connected.items() if _is_mentioned(k)}.items())[:MAX_CONNECTED])
    renamable_keys = {p["key"] for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("key")}
    renamable_fams = {p["family"] for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("family")}
    prop_scope = renamable_keys | renamable_fams | mentioned
    merged_props = {**(pack.get("known_prop_names") or {}), **(known_prop_names or {})}
    if merged_props:
        pack["known_prop_names"] = dict(list({k: v for k, v in merged_props.items() if k in prop_scope}.items())[:32])
    pack["propagation_inbox"] = (inbox or [])[-8:]
    return pack


class StructuralRestorer:
    """Whole-bundle top-down cluster-joint structural restoration -> validated Source Map v3."""

    def __init__(
        self,
        client: Any,
        *,
        rpc_pool: Any = None,
        max_tokens: int = 8192,
        max_cluster_units: int = 8,
        max_cluster_chars: int = 3500,
        max_revisits: int = 2,
        max_repairs: int = 1,
        allow_tested: bool = True,
        temperature: float = 0.0,
        indexes: list[Any] | None = None,
        cluster_mode: str | None = None,
    ) -> None:
        """`indexes`: resolvers of known units (`unit_fingerprint.createResolver` specs): library
        index files, recovery caches, remote index services. A spec with `publish: true` receives
        the units this restorer proves or tests."""
        self.client = client
        self.indexes = list(indexes or [])
        self.rpc = rpc_pool or get_rpc_pool(size=4)
        self.max_tokens = int(max_tokens)
        self.max_cluster_units = max(1, int(max_cluster_units))
        self.max_cluster_chars = max(2000, int(max_cluster_chars))
        self.max_revisits = max(1, int(max_revisits))
        self.max_repairs = max(0, int(max_repairs))
        self.allow_tested = bool(allow_tested)
        self.temperature = float(temperature)
        self.use_guided = bool(getattr(client, "guided_decoding", False))
        raw_mode = str(cluster_mode or os.environ.get("SOURCEMEDIC_CLUSTER_MODE") or "auto").strip().lower()
        self.cluster_mode = raw_mode if raw_mode in ("auto", "rewrite", "rename_manifest") else "auto"

    def _effective_cluster_mode(self, pack: dict[str, Any]) -> str:
        if self.cluster_mode == "rename_manifest":
            return "rename_manifest"
        if self.cluster_mode == "rewrite":
            return "rewrite"
        # Unified `auto` mode: use compact `rename_manifest` up front when a cluster contains
        # long elided static strings/HTML templates or top-level `__top_*` data/listener chunks
        # (avoiding verbatim array/HTML copying & drift while renaming every top-level binding),
        # and use `rewrite` everywhere else for full in-context code naming quality (falling
        # back to `rename_manifest` automatically on repair turns for any unit that drifts or
        # leaves minified/disambiguated bindings untouched!).
        for u in pack.get("units") or []:
            code_s = str(u.get("code") or "").lstrip()
            is_whole_class = bool(
                re.match(r"^(?:export\s+(?:default\s+)?)?(?:class\s+(?!__SM_Class__\b)|[A-Za-z_$][\w$]*\s*=\s*(?:new\s+)?class\b)", code_s)
            )
            if u.get("elide_map") or "__top_" in str(u.get("unit_id") or "") or is_whole_class:
                return "rename_manifest"
        return "rewrite"

    def _sample(self, messages: list[dict[str, Any]], unit_ids: list[str], pack: dict[str, Any], screenshot_path: str | None, *, mode: str = "rewrite", temperature: float | None = None, num_samples: int = 1) -> dict[str, Any]:
        samples_list = self._sample_many(
            messages, unit_ids, pack, screenshot_path,
            mode=mode, temperature=temperature, num_samples=num_samples,
        )
        return samples_list[0] if samples_list else {"parsed": {}, "raw": "", "prompt_tokens": 0, "tokens": 0}

    def _sample_many(self, messages: list[dict[str, Any]], unit_ids: list[str], pack: dict[str, Any], screenshot_path: str | None, *, mode: str = "rewrite", temperature: float | None = None, num_samples: int = 1) -> list[dict[str, Any]]:
        unit_bindings = {
            str(u["unit_id"]): [
                str(b["id"]) for b in ((u.get("identifiers") or {}).get("ordered_bindings") or [])
                if isinstance(b, dict) and b.get("id")
            ]
            for u in (pack.get("units") or [])
            if isinstance(u, dict) and u.get("unit_id")
        }
        schema = (
            build_cluster_restoration_schema(
                unit_ids=unit_ids,
                latent_type_ids=[t["id"] for t in (pack.get("latent_types") or [])],
                callee_symbols=[c["emitted"] for c in (pack.get("external_callees_to_name") or [])],
                property_families=[p["family"] for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("family")],
                unit_bindings=unit_bindings if mode == "rename_manifest" else None,
                mode=mode,
            )
            if self.use_guided
            else None
        )
        requested = set(unit_ids)
        unit_chars = sum(len(u.get("elided_code") or u.get("code") or "") for u in (pack.get("units") or []) if u.get("unit_id") in requested)
        total_bindings = sum(len(unit_bindings.get(str(uid), [])) for uid in unit_ids)
        if mode == "rename_manifest":
            call_max_tokens = min(self.max_tokens, max(3584, 512 * len(unit_ids) + 28 * total_bindings + 1800))
        else:
            call_max_tokens = min(self.max_tokens, max(2560, int(unit_chars * 1.5) + 1800))
        eff_temp = self.temperature if temperature is None else float(temperature)
        try:
            samples = self.client.sample_json(
                messages=messages,
                json_schema=schema,
                image_path=screenshot_path,
                temperature=eff_temp,
                max_tokens=call_max_tokens,
                num_samples=max(1, int(num_samples)),
            )
        except (TimeoutError, ConnectionError):
            return [{"parsed": {}, "raw": "", "prompt_tokens": 0, "tokens": 0}]
        out: list[dict[str, Any]] = []
        for s in (samples or []):
            raw_parsed = s.get("parsed") if isinstance(s.get("parsed"), dict) else {}
            parsed = dict(raw_parsed)
            for dict_key in ("units", "property_names", "callee_hints", "type_names"):
                val = parsed.get(dict_key)
                if val is not None and not isinstance(val, dict):
                    parsed[dict_key] = {}
            if isinstance(parsed.get("units"), dict):
                clean_units: dict[str, Any] = {}
                for uk, uv in parsed["units"].items():
                    if isinstance(uv, dict):
                        u_copy = dict(uv)
                        for sub_key in ("renames", "prop_renames"):
                            if u_copy.get(sub_key) is not None and not isinstance(u_copy.get(sub_key), dict):
                                u_copy[sub_key] = {}
                        clean_units[uk] = u_copy
                    else:
                        clean_units[uk] = uv
                parsed["units"] = clean_units
            out.append({
                "parsed": parsed,
                "raw": str(s.get("raw") or json.dumps(parsed)),
                "prompt_tokens": int(s.get("prompt_tokens") or 0),
                "tokens": int(s.get("tokens") or 0),
            })
        return out or [{"parsed": {}, "raw": "", "prompt_tokens": 0, "tokens": 0}]

    @staticmethod
    def _unit_allows_unused_param_renames(unit: dict[str, Any]) -> bool:
        return bool(
            unit.get("caller_sites")
            or unit.get("caller_context_2hop")
            or unit.get("caller_arg_shapes")
            or unit.get("dom_event_triggers")
            or unit.get("inherited_dom_triggers")
            or unit.get("similar_known")
        )

    def _assess(
        self,
        unit: dict[str, Any],
        original: str,
        candidate: Any,
        *,
        renamable_keys: list[str] | None = None,
        allow_unused_param_renames: bool | None = None,
    ) -> dict[str, Any]:
        if allow_unused_param_renames is None:
            allow_unused_param_renames = self._unit_allows_unused_param_renames(unit)
        cand_code = candidate.get("code") if isinstance(candidate, dict) else (candidate if isinstance(candidate, str) else None)
        cand_renames = candidate.get("renames") if isinstance(candidate, dict) and isinstance(candidate.get("renames"), dict) else None
        if (not isinstance(cand_code, str) or not cand_code.strip()) and (cand_renames is not None or (isinstance(candidate, dict) and candidate.get("restored_name"))):
            req: dict[str, Any] = {
                "unit_id": unit["unit_id"],
                "orig_code": original,
                "allow_unused_param_renames": bool(allow_unused_param_renames),
                "manifest": {
                    "restored_name": candidate.get("restored_name"),
                    "renames": cand_renames or {},
                    "prop_renames": candidate.get("prop_renames") if isinstance(candidate.get("prop_renames"), dict) else {},
                },
            }
            if renamable_keys is not None:
                req["renamable_keys"] = renamable_keys
            v = self.rpc.call("structural-apply-unit-renames", req)
            if not v.get("ok"):
                return {"tier": "original", "code": original, "verified_code": original, "own_renames": {}, "callee_proposals": {},
                        "local_renames": {}, "rejected_names": {}, "issues": [{"kind": "internal", "message": str(v.get("error"))}],
                        "feedback": ""}
            v["summary"] = candidate.get("summary") if isinstance(candidate, dict) else None
            return v
        if not isinstance(cand_code, str) or not cand_code.strip():
            message = "No code or rename manifest was returned for this unit."
            return {"tier": "original", "code": original, "verified_code": original, "own_renames": {}, "callee_proposals": {},
                    "local_renames": {}, "rejected_names": {}, "issues": [{"kind": "missing", "message": message}],
                    "feedback": f"### {unit['unit_id']} (original)\n- {message}"}
        disallow_tested = is_webpack_runtime_or_export_getter(original) or is_webpack_runtime_or_export_getter(cand_code)
        req: dict[str, Any] = {
            "unit_id": unit["unit_id"],
            "orig_code": original,
            "cand_code": cand_code,
            "allow_tested": bool(self.allow_tested and not disallow_tested),
            "allow_unused_param_renames": bool(allow_unused_param_renames),
        }
        if renamable_keys is not None:
            req["renamable_keys"] = renamable_keys
        v = self.rpc.call("structural-verify-unit", req)
        if not v.get("ok"):
            return {"tier": "original", "code": original, "verified_code": original, "own_renames": {}, "callee_proposals": {},
                    "local_renames": {}, "rejected_names": {}, "issues": [{"kind": "internal", "message": str(v.get("error"))}],
                    "feedback": ""}
        if disallow_tested and tier_of(v) == "tested":
            fallback_code = v.get("verified_code") if isinstance(v.get("verified_code"), str) and v.get("verified_code") and v.get("verified_code") != v.get("code") else original
            has_names = bool(
                v.get("local_renames") or v.get("own_renames") or v.get("callee_proposals") or v.get("prop_proposals")
            )
            v = {
                **v,
                "tier": "names_only" if has_names else "original",
                "proof": None,
                "code": fallback_code,
                "verified_code": fallback_code,
            }
            v.pop("tested", None)
        v["summary"] = candidate.get("summary") if isinstance(candidate, dict) else None
        return v

    def restore_asset(
        self,
        code: str,
        *,
        filename: str = "app.js",
        page: dict[str, Any] | None = None,
        screenshot_path: str | None = None,
        screenshot_data_url: str | None = None,
        verify_parity: bool = False,
        parity_harness: str = "",
        function_probes: list[dict[str, Any]] | None = None,
        prior: dict[str, Any] | None = None,
        module_plan: Any = None,
        priority_module_id: str | None = None,
    ) -> dict[str, Any]:
        """Run whole-bundle structural restoration on `code` and build a validated Source Map v3.

        `prior` ({code, source_map}) is a previous build of the same asset and its map: units the
        new build did not change take their previous recovery when it verifies, without a model call.
        A lone asset is not closed: its exports and chunks may be used by code it does not see.
        """
        ctx = self.recover_asset(
            code,
            filename=filename,
            page=page,
            screenshot_path=screenshot_path,
            screenshot_data_url=screenshot_data_url,
            prior=prior,
            module_plan=module_plan,
            priority_module_id=priority_module_id,
        )
        if not ctx.get("ok"):
            return ctx
        assembled = self.rpc.call("structural-assemble", ctx["assemble"])
        return self._complete(ctx, assembled, verify_parity=verify_parity, parity_harness=parity_harness,
                              function_probes=function_probes)

    def restore_app(
        self,
        assets: list[dict[str, Any]],
        *,
        page: dict[str, Any] | None = None,
        screenshot_path: str | None = None,
        screenshot_data_url: str | None = None,
        read_only: list[dict[str, Any]] | None = None,
        workers: int = 4,
    ) -> list[dict[str, Any]]:
        """Restore every script of one app together with whole-page context and cross-file belief propagation.

        1. Prepares all editable assets concurrently (Layer-1 deobf, reflection rewrite, lifting, indexing).
        2. Runs page-wide `app-analyze-context` across all editable + read-only scripts and page HTML:
           discovers cross-file safe property families, ES import/export links, cross-file call sites,
           read-only globals (inline `<script>` / HTML `on*` handlers / native assets), editable shared
           classic globals, and consumer-first file waves.
        3. Executes file waves in topological order (UI/consumer scripts first, providers next),
           propagating discovered export/global names, top-down `callee_hints`, cross-file property
           names, and domain structs across files.
        4. Jointly renames editable shared classic globals atomically (`app-global-rename`) and
           renames cross-file property & export families (`app-property-plan`) before final assembly.
        """
        read_only = [r for r in (read_only or []) if isinstance(r, dict) and r.get("code")]
        html_str = str((page or {}).get("html") or "")

        def _prep_one(a: dict[str, Any]) -> dict[str, Any]:
            return self.rpc.call("structural-prepare", {
                **prepare_request(
                    a["code"],
                    filename=a.get("filename") or "app.js",
                    page=page,
                    screenshot_path=screenshot_path,
                    screenshot_data_url=screenshot_data_url,
                    max_cluster_units=self.max_cluster_units,
                    max_cluster_chars=self.max_cluster_chars,
                ),
                "indexes": self.indexes,
                **({"prior": a["prior"]} if a.get("prior") else {}),
            })

        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(assets) or 1))) as pool:
            preps = list(pool.map(_prep_one, assets))

        # Page-wide pre-analysis across all lifted editable scripts + read-only scripts + page HTML.
        app_files = [
            {"code": preps[i]["lifted_code"] if preps[i].get("ok") else assets[i]["code"],
             "path": assets[i].get("filename") or f"asset_{i}.js",
             "editable": bool(preps[i].get("ok"))}
            for i in range(len(assets))
        ] + [
            {"code": r["code"], "path": r.get("filename") or f"inline_{j}.js", "editable": False}
            for j, r in enumerate(read_only)
        ]
        unit_spans_by_file = [
            preps[i].get("unit_spans") or {} if preps[i].get("ok") else {}
            for i in range(len(assets))
        ] + [{} for _ in read_only]

        app_ctx = self.rpc.call("app-analyze-context", {
            "files": app_files,
            "unit_spans_by_file": unit_spans_by_file,
            "html": html_str,
        }) if len(app_files) > 1 else {}
        app_props = (app_ctx.get("properties") or {}) if app_ctx.get("ok") else {}
        app_graph = (app_ctx.get("graph") or {}) if app_ctx.get("ok") else {}
        app_families = app_props.get("families") or []
        by_file_unit_props = app_props.get("byFileUnit") or []
        cross_callers_by_file = app_graph.get("cross_file_callers") or []
        cross_callers_by_uid_by_file = app_graph.get("cross_file_callers_by_uid") or []
        provider_previews_by_file = app_graph.get("provider_previews_by_file") or []
        es_links = app_graph.get("es_links") or []
        shared_editable_globals = app_graph.get("shared_editable_globals") or []
        shared_global_names = {g["name"] for g in shared_editable_globals if isinstance(g, dict) and g.get("name")}
        readonly_globals = set(app_graph.get("readonly_globals") or [])
        file_waves = app_graph.get("file_waves") or [[i for i in range(len(assets)) if preps[i].get("ok")]]

        # Cross-file belief state propagated across waves (consumers -> providers -> consumer refinement).
        ctxs: list[dict[str, Any]] = [
            {"ok": False, "error": preps[i].get("error") or "structural_prepare_failed"}
            for i in range(len(assets))
        ]
        app_known_symbols: dict[str, dict[str, Any]] = {}
        app_callee_votes_by_file: dict[int, dict[str, list[dict[str, Any]]]] = {}
        app_callee_votes_by_file_uid: dict[int, dict[str, list[dict[str, Any]]]] = {}
        app_dom_triggers_by_file: dict[int, dict[str, list[dict[str, Any]]]] = {}
        app_dom_triggers_by_file_uid: dict[int, dict[str, list[dict[str, Any]]]] = {}
        app_known_props: dict[str, str] = {}
        app_inbox_notes: list[dict[str, Any]] = []
        app_consumer_inbox_by_file: dict[int, list[dict[str, Any]]] = {}
        links_by_consumer: dict[int, list[dict[str, Any]]] = {}
        for lk in es_links:
            links_by_consumer.setdefault(int(lk["consumer_file"]), []).append(lk)
        decl_files_by_global: dict[str, list[int]] = {
            g["name"]: [int(fi) for fi in (g.get("declaring_files") or [])]
            for g in shared_editable_globals
            if isinstance(g, dict) and g.get("name")
        }

        def _recover_one(i: int) -> tuple[int, dict[str, Any]]:
            a = assets[i]
            ext_votes = dict(app_callee_votes_by_file.get(i) or {})
            ext_votes_uid = dict(app_callee_votes_by_file_uid.get(i) or {})
            merged_inbox = [*app_inbox_notes[-6:], *(app_consumer_inbox_by_file.get(i) or [])[-4:]][-8:]
            return i, self.recover_asset(
                a["code"],
                filename=a.get("filename") or "app.js",
                page=page,
                screenshot_path=screenshot_path,
                screenshot_data_url=screenshot_data_url,
                prior=a.get("prior"),
                module_plan=a.get("module_plan"),
                priority_module_id=a.get("priority_module_id"),
                prep=preps[i],
                external_connected=dict(app_known_symbols),
                external_callee_votes=ext_votes,
                external_callee_votes_by_uid=ext_votes_uid,
                external_prop_names=dict(app_known_props),
                external_prop_families=app_families,
                external_by_unit_props=by_file_unit_props[i] if i < len(by_file_unit_props) else None,
                cross_file_callers=cross_callers_by_file[i] if i < len(cross_callers_by_file) else None,
                cross_file_callers_by_uid=cross_callers_by_uid_by_file[i] if i < len(cross_callers_by_uid_by_file) else None,
                cross_file_provider_previews=provider_previews_by_file[i] if i < len(provider_previews_by_file) else None,
                cross_file_dom_triggers=app_dom_triggers_by_file.get(i),
                cross_file_dom_triggers_by_uid=app_dom_triggers_by_file_uid.get(i),
                external_inbox=merged_inbox,
            )

        for wave in file_waves:
            valid_wave = [i for i in wave if 0 <= i < len(assets) and preps[i].get("ok")]
            if not valid_wave:
                continue
            with ThreadPoolExecutor(max_workers=max(1, min(workers, len(valid_wave)))) as pool:
                wave_out = list(pool.map(_recover_one, valid_wave))
            for i, c in wave_out:
                ctxs[i] = c
                if not c.get("ok"):
                    continue
                fname = assets[i].get("filename") or f"asset_{i}.js"
                # 1. Propagate verified shared-global and exported names across files.
                for sym, rec in (c.get("discovered_symbols") or {}).items():
                    if not isinstance(rec, dict) or not rec.get("restored_name"):
                        continue
                    if sym in shared_global_names:
                        app_known_symbols.setdefault(sym, rec)
                        for decl_fi in decl_files_by_global.get(sym, []):
                            if decl_fi != i:
                                app_callee_votes_by_file.setdefault(decl_fi, {}).setdefault(sym, []).append(
                                    {"name": rec["restored_name"], "role": rec.get("summary") or f"from {fname}"}
                                )
                        app_inbox_notes.append({"from_file": fname, "symbol": sym, "restored_name": rec["restored_name"]})
                # 2. Propagate consumer `callee_hints` across ES/Webpack import edges & shared globals into provider files
                #    (keyed by exact `provider_unit_id` when available so colliding Webpack module names never mix!).
                for sym, votes in (c.get("discovered_callee_hints") or {}).items():
                    if not votes:
                        continue
                    if sym in shared_global_names:
                        for decl_fi in decl_files_by_global.get(sym, []):
                            if decl_fi != i:
                                app_callee_votes_by_file.setdefault(decl_fi, {}).setdefault(sym, []).extend(votes)
                    for lk in links_by_consumer.get(i, []):
                        if lk.get("consumer_local") == sym and lk.get("provider_local"):
                            prov_fi = int(lk["provider_file"])
                            prov_uid = lk.get("provider_unit_id")
                            if prov_uid:
                                app_callee_votes_by_file_uid.setdefault(prov_fi, {}).setdefault(prov_uid, []).extend(votes)
                            else:
                                app_callee_votes_by_file.setdefault(prov_fi, {}).setdefault(lk["provider_local"], []).extend(votes)
                # 3. Propagate cross-file property names so downstream files converge on the same key names.
                for k, v in (c.get("discovered_props") or {}).items():
                    if isinstance(v, str) and v.strip():
                        app_known_props.setdefault(k, v)
                # 4. Propagate named domain structs to later waves' inbox.
                for tid, trec in ((c.get("assemble") or {}).get("type_registry") or {}).get("types", {}).items():
                    if isinstance(trec, dict) and trec.get("name"):
                        app_inbox_notes.append({"from_file": fname, "type": tid, "name": trec["name"]})
                # 5. Propagate DOM/UI event triggers across ES/Webpack links and shared globals into provider files.
                for sym, trig_list in (c.get("discovered_callee_dom_triggers") or {}).items():
                    if not trig_list:
                        continue
                    if sym in shared_global_names:
                        for decl_fi in decl_files_by_global.get(sym, []):
                            if decl_fi != i:
                                dst = app_dom_triggers_by_file.setdefault(decl_fi, {}).setdefault(sym, [])
                                for tr in trig_list:
                                    dst.append({**tr, "via_caller": f"[{fname}] {tr.get('via_caller') or ''}".strip()})
                    for lk in links_by_consumer.get(i, []):
                        if (lk.get("consumer_local") == sym or lk.get("consumer_var") == sym) and lk.get("provider_local"):
                            prov_fi = int(lk["provider_file"])
                            prov_uid = lk.get("provider_unit_id")
                            if prov_uid:
                                dst = app_dom_triggers_by_file_uid.setdefault(prov_fi, {}).setdefault(prov_uid, [])
                            else:
                                dst = app_dom_triggers_by_file.setdefault(prov_fi, {}).setdefault(lk["provider_local"], [])
                            for tr in trig_list:
                                dst.append({**tr, "via_caller": f"[{fname}] {tr.get('via_caller') or ''}".strip()})
                # 6. Propagate concise consumer->provider domain & import usage clues into linked shared/provider chunks.
                consumer_links = links_by_consumer.get(i, [])
                if consumer_links:
                    by_prov: dict[int, list[dict[str, Any]]] = {}
                    for lk in consumer_links:
                        prov_fi = int(lk["provider_file"])
                        if prov_fi != i:
                            by_prov.setdefault(prov_fi, []).append(lk)
                    if by_prov:
                        _wp_runtime_noise = {
                            "__webpack_exports__", "__webpack_module_cache__", "__webpack_modules__", "__webpack_require__",
                            "chunkLoadingGlobal", "deferred", "deferredModules", "checkDeferredModules", "installedChunks",
                            "webpackJsonpCallback", "webpackModules", "webpackModuleCache", "webpackRequire",
                            "hasOwnProp", "defineExports",
                        }
                        def _is_domain_sym(rn: str) -> bool:
                            return len(rn) >= 3 and not _is_minified_or_obf(rn) and rn not in _wp_runtime_noise and not rn.startswith("__webpack_")
                        sym_set: set[str] = set()
                        for rec in (c.get("unit_known") or {}).values():
                            rn = str((rec or {}).get("restored_name") or "").strip() if isinstance(rec, dict) else ""
                            if _is_domain_sym(rn):
                                sym_set.add(rn)
                        for rec in (c.get("discovered_symbols") or {}).values():
                            rn = str((rec or {}).get("restored_name") or "").strip() if isinstance(rec, dict) else ""
                            if _is_domain_sym(rn):
                                sym_set.add(rn)
                        consumer_symbols = sorted(sym_set)[:8]
                        consumer_modules: list[dict[str, str]] = []
                        for m in ((c.get("assemble") or {}).get("modules") or []):
                            if not isinstance(m, dict):
                                continue
                            m_sum = str(m.get("summary") or "").strip()
                            m_path = str(m.get("path") or "").strip()
                            if m_sum and m_path and len(consumer_modules) < 3:
                                consumer_modules.append({"path": m_path, "summary": m_sum[:100]})
                        c_hints = c.get("discovered_callee_hints") or {}
                        c_packs = c.get("packs_by_cid") or {}
                        c_unit_known = c.get("unit_known") or {}
                        for prov_fi in sorted(by_prov.keys()):
                            p_links = by_prov[prov_fi]
                            imports_used: list[dict[str, Any]] = []
                            seen_imp: set[str] = set()
                            ref_syms: list[str] = []
                            seen_ref_sym: set[str] = set()
                            for lk in p_links:
                                c_local = str(lk.get("consumer_local") or "")
                                c_var = str(lk.get("consumer_var") or "")
                                for s in (c_local, c_var):
                                    if s and s not in seen_ref_sym:
                                        seen_ref_sym.add(s)
                                        ref_syms.append(s)
                                sig = f"{str(lk.get('exported') or '')}|{str(lk.get('provider_local') or '')}|{c_local}|{str(lk.get('webpack_mod_id') or '')}"
                                if sig in seen_imp or len(imports_used) >= 8:
                                    continue
                                seen_imp.add(sig)
                                ns_hint: str | None = None
                                if c_var and c_var in c_hints:
                                    votes = c_hints.get(c_var) or []
                                    cands = [
                                        str((v.get("name") if isinstance(v, dict) else v) or "").strip()
                                        for v in votes
                                    ]
                                    cands = [n for n in cands if len(n) >= 3 and re.fullmatch(r"[A-Za-z_$][\w$]*", n)]
                                    if cands:
                                        ns_hint = cands[0]
                                entry: dict[str, Any] = {
                                    "exported": lk.get("exported"),
                                    "provider_local": lk.get("provider_local"),
                                    "imported_as": c_local or None,
                                }
                                if lk.get("provider_unit_id"):
                                    entry["provider_unit_id"] = lk["provider_unit_id"]
                                if lk.get("webpack_mod_id"):
                                    entry["webpack_mod_id"] = lk["webpack_mod_id"]
                                if ns_hint:
                                    entry["namespace_hint"] = ns_hint
                                imports_used.append(entry)
                            ref_pats = [
                                re.compile(r"(?<![A-Za-z0-9_$])" + re.escape(s) + r"(?![A-Za-z0-9_$])")
                                for s in ref_syms
                            ]
                            consumer_callers: list[dict[str, str]] = []
                            seen_callers: set[str] = set()
                            for cid in sorted(c_packs.keys()):
                                pk = c_packs[cid]
                                for u in (pk.get("units") or []):
                                    uid = u.get("unit_id")
                                    rec = c_unit_known.get(uid) if isinstance(c_unit_known.get(uid), dict) else {}
                                    rn = str(rec.get("restored_name") or "").strip()
                                    if not _is_domain_sym(rn) or rn in seen_callers:
                                        continue
                                    outer = set((u.get("identifiers") or {}).get("outer_refs") or [])
                                    code_str = str(u.get("code") or "")
                                    touches = any(s in outer for s in ref_syms) or any(pat.search(code_str) for pat in ref_pats)
                                    if not touches:
                                        continue
                                    seen_callers.add(rn)
                                    c_sum = str(rec.get("summary") or "").strip()
                                    caller_rec: dict[str, str] = {"unit": rn}
                                    if c_sum:
                                        caller_rec["summary"] = c_sum[:100]
                                    consumer_callers.append(caller_rec)
                                    if len(consumer_callers) >= 4:
                                        break
                                if len(consumer_callers) >= 4:
                                    break
                            if consumer_symbols or consumer_modules or consumer_callers or imports_used:
                                note: dict[str, Any] = {
                                    "direction": "consumer_to_provider",
                                    "from_file": fname,
                                }
                                if consumer_symbols:
                                    note["consumer_symbols"] = consumer_symbols
                                if consumer_modules:
                                    note["consumer_modules"] = consumer_modules
                                if consumer_callers:
                                    note["consumer_callers"] = consumer_callers
                                if imports_used:
                                    note["imports_used"] = imports_used
                                app_consumer_inbox_by_file.setdefault(prov_fi, []).append(note)

        # Bidirectional Pass 2 (Providers -> Consumers):
        # Now that provider chunks have verified restored names for their exported functions/classes,
        # propagate those concrete names BACK into consumer files:
        #   1) Synchronize mangled ESM import locals (`import { a as x }`) directly with provider names.
        #   2) Run a targeted cross-file refinement pass on consumer clusters referencing newly-named
        #      ESM or Webpack 5 provider exports (`c.a`, `s.b`, etc.), keeping original lifted code
        #      anchored and ratcheting strictly on verification tier & binding coverage.
        if es_links:
            for consumer_fi, links in links_by_consumer.items():
                c_ctx = ctxs[consumer_fi] if 0 <= consumer_fi < len(ctxs) else None
                if not c_ctx or not c_ctx.get("ok"):
                    continue
                resolved_imports: dict[str, dict[str, Any]] = {}
                wp_namespaces: dict[str, dict[str, Any]] = {}
                esm_sync_renames: dict[str, str] = {}
                for lk in links:
                    prov_fi = int(lk["provider_file"])
                    p_ctx = ctxs[prov_fi] if 0 <= prov_fi < len(ctxs) else None
                    if not p_ctx or not p_ctx.get("ok"):
                        continue
                    prov_uid = lk.get("provider_unit_id")
                    prov_local = str(lk.get("provider_local") or "")
                    prov_rec = None
                    if prov_uid:
                        prov_rec = (p_ctx.get("unit_known") or {}).get(prov_uid)
                    if not prov_rec and prov_local:
                        prov_rec = (p_ctx.get("discovered_symbols") or {}).get(prov_local)
                    rname = str((prov_rec or {}).get("restored_name") or "").strip()
                    if len(rname) < 3 or rname == prov_local or not re.fullmatch(r"[A-Za-z_$][\w$]*", rname):
                        continue
                    p_fname = assets[prov_fi].get("filename") or f"asset_{prov_fi}.js"
                    c_local = str(lk.get("consumer_local") or "")
                    c_var = str(lk.get("consumer_var") or "")
                    summary = (prov_rec or {}).get("summary")
                    if c_local:
                        resolved_imports[c_local] = {
                            "restored_name": rname,
                            "from_file": p_fname,
                            **({"webpack_mod_id": lk["webpack_mod_id"]} if lk.get("webpack_mod_id") else {}),
                            **({"summary": summary} if summary else {}),
                        }
                    if lk.get("webpack_mod_id") and c_var:
                        ns = wp_namespaces.setdefault(c_var, {
                            "kind": "webpack_module_namespace",
                            "from_file": p_fname,
                            "webpack_mod_id": lk["webpack_mod_id"],
                            "exports": {},
                        })
                        ns["exports"][str(lk.get("exported") or "")] = rname
                    elif not lk.get("webpack_mod_id") and c_local and len(c_local) <= 2:
                        sync_name = rname
                        if c_local[0].isupper() and sync_name[0].islower():
                            sync_name = sync_name[0].upper() + sync_name[1:]
                        esm_sync_renames[c_local] = sync_name

                # 1) Synchronize mangled ESM import local bindings from verified provider names (rank 3 beats Wave-1 guesses).
                if esm_sync_renames:
                    sym_map = c_ctx.get("symbol_renames_map")
                    if isinstance(sym_map, dict):
                        for orig_imp, sync_name in esm_sync_renames.items():
                            key = f"imp_sync|{orig_imp}"
                            sym_map[key] = {
                                "key": key,
                                "unit": None,
                                "from": orig_imp,
                                "to": sync_name,
                                "rank": 3,
                            }
                        c_ctx["assemble"]["symbol_renames"] = list(sym_map.values())

                # 2) Targeted Pass-2 consumer refinement with verified provider export names.
                merged_resolved = {**resolved_imports, **wp_namespaces}
                if merged_resolved:
                    self._refine_consumer_from_providers(
                        c_ctx,
                        resolved_imports=merged_resolved,
                        app_known_props=app_known_props,
                        screenshot_path=screenshot_path,
                    )

        # Keep read-only globals AND editable shared globals frozen during per-file assembly so
        # no single file diverges unilaterally; editable shared globals are renamed jointly right below.
        texts = [c["lifted_code"] if c.get("ok") else a["code"] for a, c in zip(assets, ctxs)] + [r["code"] for r in read_only]
        shared = [self.rpc.call("script-globals", {"code": t}) for t in texts]
        names = [set(g.get("declared") or []) | set(g.get("free") or []) for g in shared]
        prepared: dict[int, dict[str, Any]] = {}
        for i, c in enumerate(ctxs):
            if not c.get("ok"):
                continue
            foreign = set().union(*(n for j, n in enumerate(names) if j != i)) if len(names) > 1 else None
            if foreign is not None:
                foreign |= readonly_globals
            elif readonly_globals:
                foreign = set(readonly_globals)
            c["assemble"]["foreign_globals"] = sorted(foreign) if foreign is not None else None
            prep_asm = self.rpc.call("structural-assemble-prepare", c["assemble"])
            if prep_asm.get("ok"):
                prepared[i] = prep_asm

        # Jointly rename editable shared classic globals across ALL editable files atomically!
        shared_global_applied: dict[str, str] = {}
        if shared_global_names and len(prepared) >= 2:
            votes_by_global: dict[str, dict[str, tuple[int, int]]] = {}
            for i, c in enumerate(ctxs):
                if i not in prepared or not c.get("ok"):
                    continue
                for rec in (c.get("assemble") or {}).get("symbol_renames") or []:
                    orig = rec.get("from")
                    to = rec.get("to")
                    if orig in shared_global_names and isinstance(to, str) and to and to != orig:
                        rk = int(rec.get("rank") or 0)
                        bucket = votes_by_global.setdefault(orig, {})
                        prev_rk, prev_cnt = bucket.get(to, (-1, 0))
                        bucket[to] = (max(prev_rk, rk), prev_cnt + 1)
                for orig, votes in (c.get("discovered_callee_hints") or {}).items():
                    if orig not in shared_global_names:
                        continue
                    for v in votes or []:
                        to = v.get("name")
                        if isinstance(to, str) and to and to != orig:
                            bucket = votes_by_global.setdefault(orig, {})
                            prev_rk, prev_cnt = bucket.get(to, (-1, 0))
                            bucket[to] = (max(prev_rk, 2), prev_cnt + 1)

            consensus_globals: dict[str, str] = {}
            used_targets: set[str] = set()
            for orig in sorted(votes_by_global):
                ranked = sorted(votes_by_global[orig].items(), key=lambda kv: (-kv[1][0], -kv[1][1], kv[0]))
                for cand, _score in ranked:
                    if cand not in used_targets:
                        consensus_globals[orig] = cand
                        used_targets.add(cand)
                        break

            if consensus_globals:
                g_files = [
                    {"code": prepared[i]["display_code"] if i in prepared else assets[i]["code"],
                     "path": assets[i].get("filename"), "editable": i in prepared}
                    for i in range(len(assets))
                ] + [
                    {"code": r["code"], "path": r.get("filename"), "editable": False}
                    for r in read_only
                ]
                where_by_file = [prepared[i]["where"] if i in prepared else {} for i in range(len(assets))] + [{} for _ in read_only]
                props_by_file = [prepared[i].get("property_proposals") or [] if i in prepared else [] for i in range(len(assets))] + [[] for _ in read_only]
                g_res = self.rpc.call("app-global-rename", {
                    "files": g_files,
                    "renames": consensus_globals,
                    "where_by_file": where_by_file,
                    "property_proposals_by_file": props_by_file,
                })
                if g_res.get("ok") and g_res.get("applied"):
                    shared_global_applied = dict(g_res["applied"])
                    out_files = g_res.get("files") or []
                    for i in range(len(assets)):
                        if i in prepared and i < len(out_files):
                            prepared[i]["display_code"] = out_files[i]["code"]
                            prepared[i]["where"] = out_files[i]["where"]
                            prepared[i]["property_proposals"] = out_files[i]["property_proposals"]
                            prepared[i].setdefault("whole_file", {})["shared_globals_renamed"] = shared_global_applied

        # Keys across the app: recovered assets in their renamed form, the rest as shipped, read-only.
        files: list[dict[str, Any]] = []
        proposals: list[dict[str, Any]] = []
        for i, a in enumerate(assets):
            if i in prepared:
                files.append({"code": prepared[i]["display_code"], "path": a.get("filename"), "editable": True})
                proposals += [{**p, "file": len(files) - 1} for p in prepared[i].get("property_proposals") or []]
            else:
                files.append({"code": a["code"], "path": a.get("filename"), "editable": False})
        for r in read_only:
            files.append({"code": r["code"], "path": r.get("filename"), "editable": False})
        plan = self.rpc.call("app-property-plan", {"files": files, "proposals": proposals}) if prepared else {}
        results: list[dict[str, Any]] = []
        for i, (a, c) in enumerate(zip(assets, ctxs)):
            if not c.get("ok"):
                results.append(c)
                continue
            if i not in prepared:
                results.append({"ok": False, "error": "structural_assemble_failed"})
                continue
            edits = (plan.get("edits") or [])[i] if plan.get("ok") else []
            mine = {f["from"]: f["to"] for f in plan.get("families") or [] if i in (f.get("files") or [])} if plan.get("ok") else {}
            assembled = self.rpc.call("structural-assemble-finish", {
                **c["assemble"], "prepared": prepared[i], "property_edits": edits,
                "properties": {"applied": mine, "families": [f for f in plan.get("families") or [] if i in (f.get("files") or [])],
                               "skipped": plan.get("skipped") or {}},
            })
            results.append(self._complete(c, assembled, verify_parity=bool(a.get("verify_parity")),
                                          parity_harness=str(a.get("parity_harness") or ""),
                                          function_probes=a.get("function_probes") or []))
        return results

    def _refine_consumer_from_providers(
        self,
        c_ctx: dict[str, Any],
        *,
        resolved_imports: dict[str, dict[str, Any]],
        app_known_props: dict[str, str],
        screenshot_path: str | None = None,
        max_clusters: int = 4,
    ) -> None:
        """Bidirectional Pass 2: refine consumer clusters whose imported ESM/Webpack provider symbols
        now have verified domain names, keeping original lifted code anchored and ratcheting strictly."""
        packs_by_cid = c_ctx.get("packs_by_cid") or {}
        unit_spans = c_ctx.get("unit_spans") or {}
        unit_results = c_ctx.get("unit_results") or {}
        unit_known = c_ctx.get("unit_known") or {}
        known_connected = dict(c_ctx.get("discovered_symbols") or {})
        known_prop_names = {**(c_ctx.get("discovered_props") or {}), **(app_known_props or {})}
        sym_map = c_ctx.get("symbol_renames_map")
        prop_map = c_ctx.get("property_renames_map")
        family_info = c_ctx.get("family_info") or {}
        stats = c_ctx.get("stats")

        # Match consumer clusters that reference any resolved import symbol (`c.a`, `c`, or ESM local `x`).
        sym_patterns = {
            sym: re.compile(r"(?<![A-Za-z0-9_$])" + re.escape(sym) + r"(?![A-Za-z0-9_$])")
            for sym in resolved_imports
            if sym
        }
        target_cids: list[tuple[str, dict[str, dict[str, Any]]]] = []
        for cid, pk in packs_by_cid.items():
            matched: dict[str, dict[str, Any]] = {}
            for u in pk.get("units") or []:
                code_str = str(u.get("code") or "")
                outer = set((u.get("identifiers") or {}).get("outer_refs") or [])
                for sym, pat in sym_patterns.items():
                    if sym in outer or pat.search(code_str):
                        matched[sym] = resolved_imports[sym]
            if matched:
                target_cids.append((cid, matched))
        if not target_cids:
            return

        connected_plus = {**known_connected}
        for sym, info in resolved_imports.items():
            if info.get("restored_name"):
                connected_plus[sym] = {
                    "restored_name": info["restored_name"],
                    "summary": info.get("summary") or f"exported from {info.get('from_file')}",
                    "verified": True,
                }
            elif info.get("kind") == "webpack_module_namespace":
                connected_plus[sym] = {
                    "restored_name": sym,
                    "summary": f"webpack module {info.get('webpack_mod_id')} ({info.get('from_file')}) exports {info.get('exports')}",
                    "verified": True,
                }

        for cid, matched in target_cids[:max_clusters]:
            base_pk = packs_by_cid[cid]
            units = base_pk.get("units") or []
            if not units:
                continue
            ref_pk = prompt_pack(
                {**base_pk, "cross_file_imports": {**(base_pk.get("cross_file_imports") or {}), **matched}},
                rewritten={},
                callee_votes={},
                callee_votes_by_uid={},
                known_connected=connected_plus,
                unit_known=unit_known,
                unit_spans=unit_spans,
                known_prop_names=known_prop_names,
                inbox=[{"direction": "provider_to_consumer", "resolved_imports": matched}],
            )
            unit_ids = [u["unit_id"] for u in units]
            c_mode = self._effective_cluster_mode(ref_pk)
            messages = build_cluster_messages(ref_pk, mode=c_mode)
            sample = self._sample(messages, unit_ids, ref_pk, screenshot_path, mode=c_mode)
            if stats is not None:
                stats["model_calls"] += 1
                stats["prompt_tokens"] += sample.get("prompt_tokens", 0)
                stats["tokens"] += sample.get("tokens", 0)
            parsed = sample.get("parsed") or {}
            got = parsed.get("units") if isinstance(parsed.get("units"), dict) else {}
            renamable_keys = [p["key"] for p in (ref_pk.get("renamable_properties") or []) if isinstance(p, dict) and p.get("key")]
            for u in units:
                uid = u["unit_id"]
                cand = got.get(uid) or got.get(u.get("emitted_name"))
                if cand is None:
                    continue
                orig_code = (unit_spans.get(uid) or {}).get("code") or u.get("code") or ""
                old_a = unit_results.get(uid) or {}
                assess_cand = cand
                if c_mode == "rename_manifest" and isinstance(cand, dict):
                    prior_own = dict(old_a.get("own_renames") or {})
                    prior_locals = dict(old_a.get("local_renames") or {})
                    prior_renames = {**prior_own, **prior_locals}
                    if prior_renames:
                        emitted_nm = str(u.get("emitted_name") or "")
                        has_new_restored = bool(cand.get("restored_name"))
                        cur_renames = dict(cand.get("renames") or {}) if isinstance(cand.get("renames"), dict) else {}
                        for pk, pv in prior_renames.items():
                            if not cur_renames.get(pk) and not (pk == emitted_nm and has_new_restored):
                                cur_renames[pk] = pv
                        prior_restored = prior_own.get(emitted_nm) if emitted_nm else None
                        merged = {**cand, "renames": cur_renames}
                        if not has_new_restored and prior_restored:
                            merged["restored_name"] = prior_restored
                        assess_cand = merged
                new_a = self._assess(u, orig_code, assess_cand, renamable_keys=renamable_keys)
                if assess_cand is not cand and TIER_RANK[tier_of(new_a)] < TIER_RANK["proven"]:
                    raw_a = self._assess(u, orig_code, cand, renamable_keys=renamable_keys)
                    raw_cnt = len(raw_a.get("local_renames") or {}) + len(raw_a.get("own_renames") or {})
                    cur_cnt = len(new_a.get("local_renames") or {}) + len(new_a.get("own_renames") or {})
                    if TIER_RANK[tier_of(raw_a)] > TIER_RANK[tier_of(new_a)] or (
                        TIER_RANK[tier_of(raw_a)] == TIER_RANK[tier_of(new_a)] and raw_cnt > cur_cnt
                    ):
                        new_a = raw_a
                new_t = tier_of(new_a)
                old_t = tier_of(old_a)
                if TIER_RANK[new_t] < TIER_RANK[old_t]:
                    continue
                new_cnt = len(new_a.get("local_renames") or {}) + len(new_a.get("own_renames") or {})
                old_cnt = len(old_a.get("local_renames") or {}) + len(old_a.get("own_renames") or {})
                # Keep refined consumer output when tier improves OR binding coverage stays >= old (with richer provider names).
                if TIER_RANK[new_t] > TIER_RANK[old_t] or (new_cnt >= old_cnt and new_cnt > 0):
                    unit_results[uid] = {
                        "code": new_a["code"],
                        "verified_code": new_a["verified_code"],
                        "tier": new_t,
                        "summary": new_a.get("summary") if new_a.get("summary") is not None else old_a.get("summary"),
                        "proof": new_a.get("proof"),
                        "own_renames": new_a.get("own_renames") or {},
                        "local_renames": new_a.get("local_renames") or {},
                    }
                    rank = TIER_RANK[new_t]
                    if isinstance(sym_map, dict):
                        for orig, new in (new_a.get("own_renames") or {}).items():
                            key = f"{uid}|{orig}"
                            sym_map[key] = {"key": key, "unit": uid, "from": orig, "to": new, "rank": rank}
                        for orig, new in (new_a.get("callee_proposals") or {}).items():
                            if rank >= 1:
                                ext_key = f"ext|{uid}|{orig}"
                                sym_map[ext_key] = {"key": ext_key, "unit": uid, "from": orig, "to": new, "rank": max(0, rank - 1)}
                    if stats is not None:
                        stats["cross_file_refined_units"] = stats.get("cross_file_refined_units", 0) + 1
            if isinstance(prop_map, dict):
                for fid, raw_pname in (parsed.get("property_names") or {}).items():
                    finfo = family_info.get(str(fid))
                    pname = raw_pname.get("name") if isinstance(raw_pname, dict) else raw_pname
                    if finfo and isinstance(pname, str) and re.fullmatch(r"[A-Za-z_$][\w$]*", pname) and pname != finfo["key"]:
                        orig_k = finfo["key"]
                        u_occs = finfo.get("unit_occs") or {}
                        if u_occs:
                            for f_uid, occs in u_occs.items():
                                prop_map[f"fam|{fid}|{f_uid}|{orig_k}"] = {
                                    "from": orig_k, "to": pname, "rank": 5, "unit": f_uid, "family": str(fid), "key_occs": occs,
                                }
                        else:
                            prop_map[f"fam|{fid}|{orig_k}"] = {"from": orig_k, "to": pname, "rank": 5, "family": str(fid)}

        if isinstance(sym_map, dict):
            c_ctx["assemble"]["symbol_renames"] = list(sym_map.values())
        if isinstance(prop_map, dict):
            c_ctx["assemble"]["property_renames"] = list(prop_map.values())

    def recover_asset(
        self,
        code: str,
        *,
        filename: str = "app.js",
        page: dict[str, Any] | None = None,
        screenshot_path: str | None = None,
        screenshot_data_url: str | None = None,
        prior: dict[str, Any] | None = None,
        prep: dict[str, Any] | None = None,
        module_plan: Any = None,
        priority_module_id: str | None = None,
        external_connected: dict[str, dict[str, Any]] | None = None,
        external_callee_votes: dict[str, list[dict[str, Any]]] | None = None,
        external_callee_votes_by_uid: dict[str, list[dict[str, Any]]] | None = None,
        external_prop_names: dict[str, str] | None = None,
        external_prop_families: list[dict[str, Any]] | None = None,
        external_by_unit_props: dict[str, list[dict[str, Any]]] | None = None,
        cross_file_callers: dict[str, list[dict[str, Any]]] | None = None,
        cross_file_callers_by_uid: dict[str, list[dict[str, Any]]] | None = None,
        cross_file_provider_previews: dict[str, dict[str, Any]] | None = None,
        cross_file_dom_triggers: dict[str, list[dict[str, Any]]] | None = None,
        cross_file_dom_triggers_by_uid: dict[str, list[dict[str, Any]]] | None = None,
        external_inbox: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Everything before assembly: lift, cluster, ask the model, assess every unit."""
        asset_started = time.monotonic()
        budget_s = float(os.environ.get("SOURCEMEDIC_ASSET_BUDGET_S") or 210.0)
        default_vp = _default_virtual_path(filename)
        if prep is None:
            prep = self.rpc.call("structural-prepare", {**prepare_request(
                code, filename=filename, page=page, screenshot_path=screenshot_path, screenshot_data_url=screenshot_data_url,
                max_cluster_units=self.max_cluster_units, max_cluster_chars=self.max_cluster_chars),
                "indexes": self.indexes, **({"prior": prior} if prior else {})})
        if not prep.get("ok"):
            return {"ok": False, "error": prep.get("error") or "structural_prepare_failed"}

        lifted_code = prep["lifted_code"]
        modules = list(prep.get("modules") or [])
        unit_spans = prep.get("unit_spans") or {}
        valid_unit_ids = set(unit_spans.keys())
        ext_m = re.search(r"\.(m?js|cjs|jsx|ts|tsx)$", filename, re.IGNORECASE)
        target_ext = f".{ext_m.group(1).lower()}" if ext_m else ".js"

        locked_entries = (
            module_plan
            if isinstance(module_plan, list)
            else (module_plan.get("modules") if isinstance(module_plan, dict) and isinstance(module_plan.get("modules"), list) else None)
        )
        has_locked_plan = False
        if locked_entries:
            used_locked: list[str] = []
            locked_with_units = [
                e for e in locked_entries
                if isinstance(e, dict) and isinstance(e.get("path"), str) and e["path"].strip()
                and isinstance(e.get("unitIds"), list) and any(u in valid_unit_ids for u in e["unitIds"])
            ]
            if locked_with_units:
                assigned_uids: set[str] = set()
                rebuilt: list[dict[str, Any]] = []
                for idx, entry in enumerate(locked_with_units):
                    uids = []
                    for u in entry["unitIds"]:
                        if u in valid_unit_ids and u not in assigned_uids:
                            assigned_uids.add(u)
                            uids.append(u)
                    if not uids:
                        continue
                    mid = str(entry.get("id") or f"mod_{idx}").strip() or f"mod_{idx}"
                    locked_sum = entry["summary"].strip() if isinstance(entry.get("summary"), str) and entry["summary"].strip() else None
                    clean_path, used_locked_next = sanitize_module_path_via_rpc(
                        self.rpc, entry["path"].strip(), ext=target_ext, fallback_name=mid, used_paths=used_locked
                    )
                    if used_locked_next is not None:
                        used_locked = used_locked_next
                    rebuilt.append({
                        "id": mid,
                        "path": clean_path,
                        "summary": locked_sum,
                        "library": bool(entry.get("library")),
                        "unitIds": uids,
                        "exports": list(entry.get("exports") or []),
                        "strings": list(entry.get("strings") or []),
                        "latentTypes": list(entry.get("latentTypes") or []),
                        "_lockedPath": True,
                        **({"_lockedSummary": True} if locked_sum else {}),
                    })
                for orig_mod in modules:
                    extras = [u for u in (orig_mod.get("unitIds") or []) if u in valid_unit_ids and u not in assigned_uids]
                    if not extras:
                        continue
                    orig_set = set(orig_mod.get("unitIds") or [])
                    best_target = None
                    best_ov = 0
                    for rm in rebuilt:
                        ov = sum(1 for u in rm["unitIds"] if u in orig_set)
                        if ov > best_ov:
                            best_ov = ov
                            best_target = rm
                    if best_target and not best_target.get("library"):
                        best_target["unitIds"].extend(extras)
                    else:
                        rebuilt.append({**orig_mod, "unitIds": extras})
                    assigned_uids.update(extras)
                if rebuilt:
                    modules = rebuilt
                    has_locked_plan = True
            else:
                by_locked_id = {str(e["id"]): e for e in locked_entries if isinstance(e, dict) and e.get("id")}
                new_mods = []
                for m in modules:
                    hit = by_locked_id.get(str(m.get("id")))
                    if hit and isinstance(hit.get("path"), str) and hit["path"].strip():
                        has_locked_plan = True
                        clean_path, used_locked_next = sanitize_module_path_via_rpc(
                            self.rpc, hit["path"].strip(), ext=target_ext, fallback_name=str(m.get("id") or "module"), used_paths=used_locked
                        )
                        if used_locked_next is not None:
                            used_locked = used_locked_next
                        new_mods.append({
                            **m,
                            "path": clean_path,
                            "summary": hit["summary"].strip() if isinstance(hit.get("summary"), str) and hit["summary"].strip() else m.get("summary"),
                            "_lockedPath": True,
                        })
                    else:
                        new_mods.append(m)
                modules = new_mods

        # Phase-1 Module Architect (delegated to canonical Node `module_architect.mjs` via RPC).
        architect_applied = False
        if not has_locked_plan and len(modules) > 1 and self.client is not None and getattr(self, "enable_architect", True) is not False:
            applied_ok, arch_mods, _ = run_architect_via_rpc(
                self.rpc,
                self.client,
                modules,
                filename=filename,
                page_url=str((page or {}).get("url") or ""),
                dom_summary=str((page or {}).get("html") or "")[:1200],
                target_ext=target_ext,
                temperature=self.temperature,
            )
            if applied_ok and arch_mods:
                modules = [
                    {
                        **m,
                        "_lockedPath": True,
                        **({"_lockedSummary": True} if isinstance(m.get("summary"), str) and m["summary"].strip() else {}),
                    }
                    for m in arch_mods
                ]
                architect_applied = True

        mod_by_id = {str(m["id"]): m for m in modules}
        unit_to_mod: dict[str, dict[str, Any]] = {}
        for m in modules:
            for uid in (m.get("unitIds") or []):
                unit_to_mod[str(uid)] = m

        def _resolve_mod_for_units(uids: list[Any], fallback_mid: Any) -> dict[str, Any] | None:
            counts: dict[str, int] = {}
            best: dict[str, Any] | None = None
            best_n = 0
            for uid in (uids or []):
                m = unit_to_mod.get(str(uid))
                if not m:
                    continue
                mid = str(m["id"])
                counts[mid] = counts.get(mid, 0) + 1
                if counts[mid] > best_n:
                    best_n = counts[mid]
                    best = m
            return best or mod_by_id.get(str(fallback_mid or ""))

        clusters = []
        for c in (prep.get("clusters") or []):
            resolved = _resolve_mod_for_units(c.get("unitIds") or [], c.get("moduleId"))
            clusters.append({**c, "moduleId": resolved["id"]} if resolved else dict(c))
        def _neighbors_for_mod(m: dict[str, Any] | None) -> list[dict[str, Any]]:
            if not m or (not has_locked_plan and not architect_applied):
                return []
            out: list[dict[str, Any]] = []
            seen = {str(m.get("id") or "")}
            for edges, rel in ((m.get("callsModules") or [], "calls"), (m.get("calledByModules") or [], "called_by")):
                for e in edges:
                    nid = str(e.get("id") if isinstance(e, dict) else e)
                    if not nid or nid in seen:
                        continue
                    nm = mod_by_id.get(nid)
                    if not nm or not nm.get("path"):
                        continue
                    seen.add(nid)
                    entry: dict[str, Any] = {"rel": rel, "path": nm["path"]}
                    if nm.get("summary"):
                        entry["summary"] = str(nm["summary"])[:96]
                    out.append(entry)
                    if len(out) >= 4:
                        return out
            return out

        packs_by_cid = {}
        for p in (prep.get("cluster_packs") or []):
            mid = str((p.get("module") or {}).get("id") or "")
            pk_uids = [u.get("unit_id") for u in (p.get("units") or []) if isinstance(u, dict) and u.get("unit_id")]
            updated_mod = _resolve_mod_for_units(pk_uids, mid)
            pack_copy = dict(p)
            if updated_mod and isinstance(pack_copy.get("module"), dict):
                nbrs = _neighbors_for_mod(updated_mod)
                pack_copy["module"] = {
                    **pack_copy["module"],
                    "id": updated_mod["id"],
                    "path": updated_mod.get("path"),
                    "summary": updated_mod.get("summary") if updated_mod.get("summary") is not None else pack_copy["module"].get("summary"),
                    **({"neighbors": nbrs} if nbrs else {}),
                }
            packs_by_cid[p["cluster_id"]] = pack_copy
        type_registry = prep.get("type_registry") or {"types": {}}

        # Pre-count how many units share each emitted name so cross-file bare-name fallbacks never
        # mix colliding Webpack module symbols (e.g. mod 1::s vs mod 632::s).
        _name_counts: Counter = Counter(str(sp.get("name") or "") for sp in unit_spans.values() if sp.get("name"))
        _preview_patterns = {
            sym: re.compile(r"(?<![A-Za-z0-9_$])" + re.escape(sym) + r"(?![A-Za-z0-9_$])")
            for sym in (cross_file_provider_previews or {})
            if sym
        }

        # Merge page-wide cross-file safe property families, unit-precise caller snippets, provider previews,
        # and inherited DOM triggers into cluster packs.
        if (external_by_unit_props or cross_file_callers or cross_file_callers_by_uid
                or cross_file_dom_triggers or cross_file_dom_triggers_by_uid or cross_file_provider_previews):
            for cid, pk in packs_by_cid.items():
                pk_units = []
                seen_fams = {p.get("family") for p in (pk.get("renamable_properties") or []) if isinstance(p, dict)}
                seen_keys_occs = {
                    (p.get("key"), tuple(p.get("unit_occs") or []))
                    for p in (pk.get("renamable_properties") or [])
                    if isinstance(p, dict)
                }
                merged_props = list(pk.get("renamable_properties") or [])
                cluster_dom_trigs = list(pk.get("dom_event_triggers") or [])
                cluster_cross_imports: dict[str, dict[str, Any]] = dict(pk.get("cross_file_imports") or {})
                for u in pk.get("units") or []:
                    u_copy = dict(u)
                    uid = u_copy["unit_id"]
                    if external_by_unit_props and uid in external_by_unit_props:
                        for rec in external_by_unit_props[uid]:
                            sig = (rec.get("key"), tuple(rec.get("unit_occs") or []))
                            if rec.get("family") not in seen_fams and sig not in seen_keys_occs:
                                seen_fams.add(rec.get("family"))
                                seen_keys_occs.add(sig)
                                merged_props.append(rec)
                    emitted = u_copy.get("emitted_name")
                    # Prefer exact `provider_unit_id` cross-file callers; fall back to bare name ONLY if unique in file.
                    matched_callers = None
                    if cross_file_callers_by_uid and uid in cross_file_callers_by_uid:
                        matched_callers = cross_file_callers_by_uid[uid]
                    elif cross_file_callers and emitted and emitted in cross_file_callers and _name_counts.get(emitted, 0) <= 1:
                        matched_callers = cross_file_callers[emitted]
                    if matched_callers:
                        existing_callers = list(u_copy.get("caller_sites") or [])
                        existing_snips = {c.get("snippet") if isinstance(c, dict) else str(c) for c in existing_callers}
                        for cs in matched_callers:
                            tag = f"[{cs.get('from_file')}] {cs.get('snippet')}"
                            if tag not in existing_snips:
                                existing_callers.append({"caller": cs.get("from_file") or "cross_file", "snippet": tag})
                                existing_snips.add(tag)
                        u_copy["caller_sites"] = existing_callers[:12]
                    matched_dom = None
                    if cross_file_dom_triggers_by_uid and uid in cross_file_dom_triggers_by_uid:
                        matched_dom = cross_file_dom_triggers_by_uid[uid]
                    elif cross_file_dom_triggers and emitted and emitted in cross_file_dom_triggers and _name_counts.get(emitted, 0) <= 1:
                        matched_dom = cross_file_dom_triggers[emitted]
                    if matched_dom:
                        inh = list(u_copy.get("inherited_dom_triggers") or [])
                        for tr in matched_dom[:5]:
                            inh.append(tr)
                            cluster_dom_trigs.append({**tr, "emitted": emitted, "source": tr.get("source") or "cross_file_dom"})
                        u_copy["inherited_dom_triggers"] = inh[:8]
                    if cross_file_provider_previews:
                        u_code = str(u_copy.get("code") or "")
                        u_outer = set((u_copy.get("identifiers") or {}).get("outer_refs") or [])
                        for sym, pat in _preview_patterns.items():
                            if sym not in cluster_cross_imports and (sym in u_outer or pat.search(u_code)):
                                cluster_cross_imports[sym] = cross_file_provider_previews[sym]
                    pk_units.append(u_copy)
                merged_props.sort(key=lambda r: (-int(r.get("sites") or 0), str(r.get("key") or "")))
                pk["units"] = pk_units
                pk["renamable_properties"] = merged_props[:24]
                if cluster_dom_trigs:
                    pk["dom_event_triggers"] = cluster_dom_trigs[:20]
                if cluster_cross_imports:
                    pk["cross_file_imports"] = cluster_cross_imports

        # Surface referenced mangled ESM imports into each cluster's `external_callees_to_name`
        # (with source stem, deterministic AST framework idiom hint, and concise call-site sample)
        # so the model actively names imported runtime/component helpers in `callee_hints`.
        # Prioritize imports that lack any deterministic fallback (`idiom_hint` or `single_from_chunk`)
        # so they are never pushed off the prompt slice by already-auto-hinted runtime helpers.
        mangled_imp_by_local: dict[str, dict[str, Any]] = {
            str(m["local"]): m
            for m in (prep.get("mangled_imports") or [])
            if isinstance(m, dict) and m.get("local")
        }
        decomposed_owners: list[dict[str, Any]] = [
            o for o in (prep.get("decomposed_owners") or [])
            if isinstance(o, dict) and o.get("name")
        ]
        if mangled_imp_by_local or decomposed_owners:
            for pk in packs_by_cid.values():
                existing_ext = list(pk.get("external_callees_to_name") or [])
                seen_ext = {
                    str(e.get("emitted") or "")
                    for e in existing_ext
                    if isinstance(e, dict) and e.get("emitted")
                }
                pk_uids = {str(u.get("unit_id") or "") for u in (pk.get("units") or [])}
                pk_outer_refs_list: list[str] = []
                pk_outer_refs: set[str] = set()
                for u in pk.get("units") or []:
                    for ref in ((u.get("identifiers") or {}).get("outer_refs") or []):
                        rs = str(ref or "")
                        if rs and rs not in pk_outer_refs:
                            pk_outer_refs.add(rs)
                            pk_outer_refs_list.append(rs)
                # Surface minified decomposed container owners (e.g. `var J = { mixins: [...], methods: {...} }`)
                # in clusters containing their methods or referencing them so the model names them in `callee_hints`.
                for owner in decomposed_owners:
                    oname = str(owner["name"])
                    if oname in seen_ext:
                        continue
                    touches = oname in pk_outer_refs or any(str(muid) in pk_uids for muid in (owner.get("method_uids") or []))
                    if not touches:
                        continue
                    seen_ext.add(oname)
                    item: dict[str, Any] = {
                        "emitted": oname,
                        "kind": str(owner.get("kind") or "container"),
                    }
                    if owner.get("snippet"):
                        item["usage"] = str(owner["snippet"])
                    existing_ext.append(item)
                cluster_refs: list[str] = []
                seen_ref: set[str] = set()
                for rs in pk_outer_refs_list:
                    if rs in mangled_imp_by_local and rs not in seen_ext and rs not in seen_ref:
                        seen_ref.add(rs)
                        cluster_refs.append(rs)
                if cluster_refs:
                    # Prioritize imports WITHOUT a deterministic auto-hint so they get prompt slots first.
                    def _imp_key(r: str) -> tuple[int, int, int, str]:
                        im = mangled_imp_by_local[r]
                        has_auto = bool(im.get("idiom_hint") or (im.get("single_from_chunk") and im.get("clean_stem")))
                        return (
                            1 if has_auto else 0,
                            0 if im.get("usage_sample") else 1,
                            0 if im.get("idiom_hint") else 1,
                            r,
                        )
                    cluster_refs.sort(key=_imp_key)
                    for r in cluster_refs[:40]:
                        im = mangled_imp_by_local[r]
                        item = {
                            "emitted": r,
                            "imported_from": im.get("source"),
                        }
                        if im.get("clean_stem"):
                            item["clean_stem"] = im["clean_stem"]
                        if im.get("idiom_hint"):
                            item["idiom_hint"] = im["idiom_hint"]
                        if im.get("usage_sample"):
                            item["usage"] = im["usage_sample"]
                        existing_ext.append(item)
                if existing_ext:
                    pk["external_callees_to_name"] = existing_ext[:40]

        unit_results: dict[str, dict[str, Any]] = {}
        unit_outcomes: dict[str, dict[str, Any]] = {}
        library_refs: dict[str, dict[str, Any]] = {}  # unit -> the known file it was matched to
        # Name proposals per (unit, identifier as the unit sees it); assembly resolves each to its
        # binding from the unit's position and pools proposals for the same binding.
        symbol_renames: dict[str, dict[str, Any]] = {}
        # Property keys the model restored, per (unit, key); pooled per key file-wide at assembly.
        property_renames: dict[str, dict[str, Any]] = {}
        known_prop_names: dict[str, str] = dict(external_prop_names or {})
        known_prop_rank: dict[str, int] = {k: 3 for k in known_prop_names}
        known_prop_sites: dict[str, int] = {}
        known_prop_grounding: dict[str, int] = {}
        known_prop_cluster: dict[str, str] = {}
        known_prop_wave: dict[str, int] = {}
        waves_done = 0
        family_info: dict[str, dict[str, Any]] = {
            f["family"]: f
            for f in [*(prep.get("renamable_property_families") or []), *(external_prop_families or [])]
            if isinstance(f, dict) and f.get("family") and f.get("key")
        }
        known_connected: dict[str, dict[str, Any]] = dict(external_connected or {})
        unit_known: dict[str, dict[str, Any]] = {}
        callee_hints_store: dict[str, list[dict[str, Any]]] = {
            k: list(v) for k, v in (external_callee_votes or {}).items() if isinstance(v, list)
        }
        callee_hints_by_uid: dict[str, list[dict[str, Any]]] = {
            k: list(v) for k, v in (external_callee_votes_by_uid or {}).items() if isinstance(v, list)
        }

        uid_to_cid: dict[str, str] = {}
        sym_to_cids: dict[str, set[str]] = {}
        name_to_uids: dict[str, list[str]] = {}
        scope_name_to_uids: dict[tuple[str | None, str], list[str]] = {}
        callers_of_uid: dict[str, set[str]] = {}
        for uid, sp in unit_spans.items():
            nm = sp.get("name")
            if nm:
                name_to_uids.setdefault(nm, []).append(uid)
                scope_name_to_uids.setdefault((sp.get("scope"), nm), []).append(uid)
            for tid in sp.get("callee_ids") or []:
                callers_of_uid.setdefault(tid, set()).add(uid)
        for c in clusters:
            for uid in c.get("unitIds") or []:
                uid_to_cid[uid] = c["id"]
                sp = unit_spans.get(uid)
                if sp and sp.get("name"):
                    sym_to_cids.setdefault(sp["name"], set()).add(c["id"])

        def is_top_level_unique(name: str) -> bool:
            cands = name_to_uids.get(name) or []
            if not cands:
                return True
            if len(cands) > 1:
                return False
            return str((unit_spans.get(cands[0]) or {}).get("scope") or "").endswith("::0")

        def resolve_callee_uid(from_uid: str | None, name: str) -> str | None:
            if not name:
                return None
            if from_uid and from_uid in unit_spans:
                cands = [tid for tid in (unit_spans[from_uid].get("callee_ids") or [])
                         if (unit_spans.get(tid) or {}).get("name") == name]
                if len(cands) == 1:
                    return cands[0]
                if cands:
                    return None
                same_scope = scope_name_to_uids.get((unit_spans[from_uid].get("scope"), name), [])
                if len(same_scope) == 1:
                    return same_scope[0]
                global_cands = name_to_uids.get(name, [])
                if len(global_cands) == 1 and str((unit_spans[global_cands[0]].get("scope") or "")).endswith("::0"):
                    return global_cands[0]
                return None
            global_cands = name_to_uids.get(name, [])
            return global_cands[0] if len(global_cands) == 1 else None

        for emitted, rec in ((prep.get("symbol_table") or {}).get("entries") or {}).items():
            if rec.get("restoredName"):
                entry_rec = {"restored_name": rec["restoredName"], "summary": rec.get("summary"), "pinned": bool(rec.get("pinned"))}
                cands = name_to_uids.get(emitted) or []
                if len(cands) == 1:
                    unit_known[cands[0]] = entry_rec
                if is_top_level_unique(emitted):
                    known_connected[emitted] = entry_rec
                # Pinned readable export aliases for decomposed/non-unit top-level bindings (e.g.
                # `var l = new class { ... }(); export { l as addonDevManager };`).
                if not cands and rec.get("pinned") and rec.get("kind") == "export" and rec["restoredName"] != emitted:
                    exp_key = f"exp|{emitted}"
                    symbol_renames.setdefault(exp_key, {"key": exp_key, "unit": None, "from": emitted, "to": rec["restoredName"], "rank": 1})

        dirty: dict[str, dict[str, Any]] = {
            c["id"]: {
                "priority": float(c.get("initialPriority", 0.0)) + (1000.0 if priority_module_id and str(c.get("moduleId") or "") == str(priority_module_id) else 0.0),
                "inbox": list(external_inbox or []),
            }
            for c in clusters
        }
        visits: dict[str, int] = {}
        stats = Counter()

        # Names a module exported its functions under (`__export`, `n.d`, `export {o as name}`):
        # a proposal for the unit's own name, outranked by any verified rewrite that names it.
        for uid, exported in (prep.get("export_names") or {}).items():
            sp = unit_spans.get(uid) or {}
            if sp.get("name") and sp["name"] != exported:
                key = f"{uid}|{sp['name']}"
                symbol_renames[key] = {"key": key, "unit": uid, "from": sp["name"], "to": exported, "rank": 1}
                unit_known.setdefault(uid, {"restored_name": exported, "summary": None, "verified": False})
                if is_top_level_unique(sp["name"]):
                    known_connected.setdefault(sp["name"], {"restored_name": exported, "summary": None, "verified": False})
                stats["export_names"] += 1


        def wake(target_cid: str, source_cid: str, priority: float, note: dict[str, Any]) -> None:
            if target_cid == source_cid or visits.get(target_cid, 0) >= self.max_revisits:
                return
            if visits.get(target_cid, 0) > 0:
                # Skip redundant revisits when every unit in the target cluster is already proven
                # and no top-down hint is targeting an unrenamed short symbol.
                target_units = (packs_by_cid.get(target_cid) or {}).get("units") or []
                all_proven = bool(target_units) and all((unit_results.get(u["unit_id"]) or {}).get("tier") == "proven" for u in target_units)
                if all_proven:
                    tgt_uid = note.get("target_uid")
                    tgt_sym = note.get("target") if note.get("direction") == "top_down" else None
                    cur_rec = unit_known.get(tgt_uid) if tgt_uid else (known_connected.get(tgt_sym) if tgt_sym else None)
                    cur_name = (cur_rec or {}).get("restored_name")
                    if not tgt_sym or (cur_name and len(cur_name) > 2 and cur_name != tgt_sym):
                        return
            entry = dirty.setdefault(target_cid, {"priority": priority, "inbox": []})
            entry["priority"] = max(entry["priority"], priority) + 0.1
            entry["inbox"].append(note)

        def record(cid: str, uid: str, a: dict[str, Any]) -> bool:
            """Keep a unit's assessment if it is at least as good as what the unit has; share its names."""
            tier = tier_of(a)
            rank = TIER_RANK[tier]
            prev = unit_results.get(uid)
            prev_rank = -1 if prev is None else TIER_RANK[prev["tier"]]
            new_rc = len(a.get("local_renames") or {}) + len(a.get("own_renames") or {})
            prev_rc = (len(prev.get("local_renames") or {}) + len(prev.get("own_renames") or {})) if prev is not None else -1
            if prev is None or rank > prev_rank or (rank == prev_rank and new_rc >= prev_rc):
                unit_results[uid] = {
                    "code": a["code"],
                    "verified_code": a.get("verified_code") or a["code"],
                    "tier": tier,
                    "summary": a.get("summary") if a.get("summary") is not None else (prev.get("summary") if prev else None),
                    "own_renames": dict(a.get("own_renames") or {}),
                    "local_renames": dict(a.get("local_renames") or {}),
                }
            stats[f"units_{tier}"] += 1
            unit_outcomes[uid] = {
                "tier": tier, "proof": a.get("proof"),
                **({"kept_statements": a.get("kept_statements"), "reverted_statements": a.get("reverted_statements")} if tier == "partial" else {}),
                "issues": sorted({i.get("kind") for i in a.get("issues") or []})[:6],
                "names": len(a.get("local_renames") or {}) + len(a.get("own_renames") or {}),
                "rejected_names": len(a.get("rejected_names") or {}),
                **({"known": a["known_origin"]} if a.get("known_origin") else {}),
            }
            gain = False
            for orig, new in (a.get("own_renames") or {}).items():
                key = f"{uid}|{orig}"
                if (symbol_renames.get(key) or {}).get("to") != new:
                    symbol_renames[key] = {"key": key, "unit": uid, "from": orig, "to": new, "rank": rank}
                    rec_info = {"restored_name": new, "summary": a.get("summary"), "verified": tier in ("proven", "partial", "tested")}
                    if orig == (unit_spans.get(uid) or {}).get("name"):
                        unit_known[uid] = rec_info
                    if is_top_level_unique(orig):
                        known_connected[orig] = rec_info
                    gain = True
            for orig, new in (a.get("prop_proposals") or {}).items():
                property_renames[f"{uid}|{orig}"] = {"from": orig, "to": new, "rank": rank, "unit": uid}
                if rank >= known_prop_rank.get(orig, -1):
                    known_prop_names[orig] = new
                    known_prop_rank[orig] = rank
                    if waves_done > 0:
                        known_prop_cluster[orig] = cid
                        known_prop_wave[orig] = waves_done
                # Propagate inline rewrite property renames to linked copy-through peer families of the same mangled key
                for fid, finfo in family_info.items():
                    if finfo.get("key") != orig:
                        continue
                    u_occs = finfo.get("unit_occs") or {}
                    if uid not in u_occs:
                        continue
                    # Propagate ONLY one-way: concrete literal source family -> blind copy-through peer family
                    peers = [
                        ofid for ofid, oinfo in family_info.items() if oinfo.get("peer_family") == fid
                    ]
                    for pfid in peers:
                        pinfo = family_info.get(pfid)
                        if not pinfo or pinfo.get("key") != orig or known_prop_rank.get(pfid, 0) >= 2:
                            continue
                        p_occs = pinfo.get("unit_occs") or {}
                        if p_occs:
                            for f_uid, occs in p_occs.items():
                                property_renames.setdefault(f"fam|{pfid}|{f_uid}|{orig}", {
                                    "from": orig, "to": new, "rank": max(1, rank - 1), "unit": f_uid, "family": pfid, "key_occs": occs,
                                })
                        else:
                            property_renames.setdefault(f"fam|{pfid}|{orig}", {
                                "from": orig, "to": new, "rank": max(1, rank - 1), "family": pfid,
                            })
                        known_prop_names.setdefault(pfid, new)
                        known_prop_rank[pfid] = max(known_prop_rank.get(pfid, 0), max(1, rank - 1))
            # Names given to other units' functions are top-down evidence for them;
            # names given to non-function module-scope bindings (e.g. DOM refs, state vars)
            # are pooled into whole-file scoped renames (gated by `checkWholeFile`).
            for orig, new in (a.get("callee_proposals") or {}).items():
                target_uid = resolve_callee_uid(uid, orig)
                if target_uid:
                    callee_hints_by_uid.setdefault(target_uid, []).append({"from": cid, "name": new, "role": None})
                    target_cid = uid_to_cid.get(target_uid)
                    if target_cid:
                        wake(target_cid, cid, 3.0, {"direction": "top_down", "from": cid, "target": orig, "target_uid": target_uid, "proposed_name": new})
                elif not (name_to_uids.get(orig) or []):
                    callee_hints_store.setdefault(orig, []).append({"from": cid, "name": new, "role": None})
                    if rank >= 1:
                        ext_key = f"ext|{uid}|{orig}"
                        symbol_renames[ext_key] = {"key": ext_key, "unit": uid, "from": orig, "to": new, "rank": max(0, rank - 1)}
                elif rank >= 1:
                    # `orig` collides with another module's unit name, yet resolves to a non-unit lexical
                    # binding in `uid` (e.g. an imported module var or outer-scope array): rename only `uid`'s binding.
                    ext_key = f"ext|{uid}|{orig}"
                    symbol_renames[ext_key] = {"key": ext_key, "unit": uid, "from": orig, "to": new, "rank": max(0, rank - 1)}
            return gain

        # Known units (library code, an earlier recovery, the previous build), matched by
        # fingerprint when the asset was prepared and verified here like model answers. A unit a
        # candidate proves (or tests, where allowed) is done; one it only names keeps those names
        # until the model does better.
        settled: set[str] = set()
        known = prep.get("known_candidates") or {}
        known_names = prep.get("known_names") or {}
        library_cands: dict[str, dict[str, Any]] = {}  # unit -> the library candidate that settled it
        if known or known_names:
            cid_of = {uid: c["id"] for c in clusters for uid in c.get("unitIds") or []}

            def settle(uid: str) -> tuple[str, dict[str, Any] | None, dict[str, Any] | None]:
                span = unit_spans.get(uid) or {}
                if not span.get("code"):
                    return uid, None, None
                fallback = None
                for cand in (known.get(uid) or [])[:3]:
                    a = self._assess({"unit_id": uid}, span["code"], cand.get("code"), allow_unused_param_renames=True)
                    a["known_origin"] = cand.get("origin") or "library"
                    if cand.get("ref"):
                        a["known_ref"] = cand["ref"]
                    if tier_of(a) in ("proven", "tested"):
                        return uid, a, cand
                    if fallback is None and tier_of(a) == "names_only" and (a.get("local_renames") or a.get("own_renames")):
                        fallback = a
                # Names adopted from similar known code and from matches of nested functions: a
                # rename-only rewrite, kept as a floor of names (the code differs from what is
                # known, so the model still rewrites the unit, with the known code in its prompt).
                adopted = known_names.get(uid)
                if adopted and adopted.get("code"):
                    a = self._assess({"unit_id": uid}, span["code"], adopted["code"], allow_unused_param_renames=True)
                    a["known_origin"] = (fallback or {}).get("known_origin") or "library"
                    if tier_of(a) != "original" and (a.get("local_renames") or a.get("own_renames")):
                        names = len(a.get("local_renames") or {}) + len(a.get("own_renames") or {})
                        floor = len((fallback or {}).get("local_renames") or {}) + len((fallback or {}).get("own_renames") or {})
                        if names > floor:
                            return uid, {**a, "tier": "names_only", "proof": None}, None
                return uid, fallback, None

            with ThreadPoolExecutor(max_workers=8) as pool:
                outcomes = list(pool.map(settle, [uid for uid in {*known, *known_names} if uid in unit_spans]))
            for uid, a, cand in outcomes:
                if a is None:
                    continue
                origin = a["known_origin"]
                stats[f"{origin}_units_matched"] += 1
                if cand is not None:
                    record(cid_of.get(uid, origin), uid, a)
                    settled.add(uid)
                    stats[f"{origin}_units_reused"] += 1
                    if cand.get("ref"):
                        library_refs[uid] = cand["ref"]
                        if cand.get("pos"):
                            library_cands[uid] = cand
                else:
                    record(cid_of.get(uid, origin), uid, a)
                    if uid in known_names:
                        stats[f"{origin}_units_named"] += 1
            if prior:
                stats["prior_units_changed"] = max(0, len(unit_spans) - stats.get("prior_units_reused", 0))
            for c in clusters:
                pack = packs_by_cid.get(c["id"])
                if pack is not None:
                    packs_by_cid[c["id"]] = {**pack, "units": [u for u in pack.get("units") or [] if u["unit_id"] not in settled]}
            for c in clusters:
                if not packs_by_cid.get(c["id"], {}).get("units"):
                    dirty.pop(c["id"], None)

        _SUBTOK_RE = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\d|$)|\d+")

        def _subtoks(ident: str) -> list[str]:
            return [tok.lower() for tok in _SUBTOK_RE.findall(str(ident or "")) if tok]

        def _pair_f1(a: str, b: str) -> float:
            if a == b:
                return 1.0
            ta, tb = _subtoks(a), _subtoks(b)
            if not ta or not tb:
                return 0.0
            ca, cb = Counter(ta), Counter(tb)
            ov = sum((ca & cb).values())
            return (2.0 * ov) / (len(ta) + len(tb))

        def _consensus_pick(names: list[str]) -> str:
            """Pick majority-vote or subtoken-F1 medoid across N candidate names (index 0 = greedy anchor)."""
            clean = [n for n in names if isinstance(n, str) and n.strip()]
            if not clean:
                return ""
            if len(clean) == 1:
                return clean[0]
            counts = Counter(clean)
            top_name, top_cnt = counts.most_common(1)[0]
            if top_cnt * 2 > len(clean):
                return top_name
            best_name = clean[0]
            best_score = -1.0
            for idx, cand in enumerate(clean):
                sc = sum(_pair_f1(cand, other) for other in clean) + (0.05 if idx == 0 else 0.0)
                if sc > best_score:
                    best_score = sc
                    best_name = cand
            return best_name

        consensus_n = _parse_positive_int_env("SOURCEMEDIC_CONSENSUS_N", 1)
        hard_cluster_samples = _parse_positive_int_env("SOURCEMEDIC_HARD_CLUSTER_SAMPLES", 1)
        consensus_temp = float(os.environ.get("SOURCEMEDIC_CONSENSUS_TEMP") or 0.50)
        asset_deobfuscated = bool(prep.get("deobfuscated"))

        def process_cluster(cid: str, pack: dict[str, Any]) -> dict[str, Any]:
            units = pack["units"]
            unit_ids = [u["unit_id"] for u in units]
            c_mode = self._effective_cluster_mode(pack)
            messages = build_cluster_messages(pack, mode=c_mode)
            effective_samples = cluster_sample_count(
                pack,
                deobfuscated=asset_deobfuscated,
                consensus_n=consensus_n,
                hard_cluster_samples=hard_cluster_samples,
            )
            if effective_samples > 1:
                # Sample 1 greedy anchor + (N-1) batched low-temp draws concurrently for subtoken-medoid consensus
                with ThreadPoolExecutor(max_workers=2) as cpool:
                    f_greedy = cpool.submit(self._sample_many, messages, unit_ids, pack, screenshot_path, mode=c_mode, temperature=0.0, num_samples=1)
                    f_div = cpool.submit(self._sample_many, messages, unit_ids, pack, screenshot_path, mode=c_mode, temperature=consensus_temp, num_samples=effective_samples - 1)
                    all_samples = f_greedy.result() + f_div.result()
                sample = all_samples[0]
                local_calls = 2
                local_prompt_tokens = sum(s.get("prompt_tokens", 0) for s in all_samples)
                local_tokens = sum(s.get("tokens", 0) for s in all_samples)
            else:
                sample = self._sample(messages, unit_ids, pack, screenshot_path, mode=c_mode)
                all_samples = [sample]
                local_calls = 1
                local_prompt_tokens = sample.get("prompt_tokens", 0)
                local_tokens = sample["tokens"]
            local_repairs = 0
            parsed = dict(sample["parsed"]) if isinstance(sample.get("parsed"), dict) else {}

            def candidates(resp: dict[str, Any]) -> dict[str, Any]:
                got = resp.get("units") if isinstance(resp.get("units"), dict) else {}
                return {u["unit_id"]: got.get(u["unit_id"]) or got.get(u["emitted_name"]) for u in units}

            originals = {u["unit_id"]: (unit_spans.get(u["unit_id"]) or {}).get("code") or u["code"] for u in units}
            by_id = {u["unit_id"]: u for u in units}
            renamable_keys = [p["key"] for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("key")]
            cands = candidates(parsed)
            latest_cands: dict[str, Any] = dict(cands)
            assessed = {uid: self._assess(by_id[uid], originals[uid], cands[uid], renamable_keys=renamable_keys) for uid in unit_ids}

            if len(all_samples) > 1:
                # Assess diverse draws and form per-binding & per-property subtoken-medoid consensus
                per_uid_pool: dict[str, list[dict[str, Any]]] = {uid: [assessed[uid]] for uid in unit_ids}
                for extra_s in all_samples[1:]:
                    ec = candidates(extra_s.get("parsed") or {})
                    for uid in unit_ids:
                        if ec.get(uid) is not None:
                            per_uid_pool[uid].append(self._assess(by_id[uid], originals[uid], ec[uid], renamable_keys=renamable_keys))
                for uid in unit_ids:
                    pool_a = per_uid_pool[uid]
                    best_rank = max(TIER_RANK[tier_of(a)] for a in pool_a)
                    top_a = [a for a in pool_a if TIER_RANK[tier_of(a)] == best_rank]
                    if len(top_a) >= 2 and best_rank >= TIER_RANK["names_only"]:
                        emitted = by_id[uid].get("emitted_name") or ""
                        own_votes = [(a.get("own_renames") or {}).get(emitted) for a in top_a if (a.get("own_renames") or {}).get(emitted)]
                        cons_own = _consensus_pick(own_votes) if own_votes else None
                        all_loc_keys: list[str] = []
                        for a in top_a:
                            for k in (a.get("local_renames") or {}):
                                if k not in all_loc_keys:
                                    all_loc_keys.append(k)
                        cons_renames = {}
                        for k in all_loc_keys:
                            votes = [(a.get("local_renames") or {}).get(k) for a in top_a if (a.get("local_renames") or {}).get(k)]
                            if votes:
                                cons_renames[k] = _consensus_pick(votes)
                        all_prop_keys: list[str] = []
                        for a in top_a:
                            for k in (a.get("prop_proposals") or {}):
                                if k not in all_prop_keys:
                                    all_prop_keys.append(k)
                        cons_props = {}
                        for k in all_prop_keys:
                            votes = [(a.get("prop_proposals") or {}).get(k) for a in top_a if (a.get("prop_proposals") or {}).get(k)]
                            if votes:
                                cons_props[k] = _consensus_pick(votes)
                        cons_cand = {"restored_name": cons_own, "renames": cons_renames, "prop_renames": cons_props}
                        cons_a = self._assess(by_id[uid], originals[uid], cons_cand, renamable_keys=renamable_keys)
                        best_single = max(top_a, key=lambda a: (len(a.get("local_renames") or {}) + len(a.get("own_renames") or {}), 1 if a is pool_a[0] else 0))
                        cons_cnt = len(cons_a.get("local_renames") or {}) + len(cons_a.get("own_renames") or {})
                        best_cnt = len(best_single.get("local_renames") or {}) + len(best_single.get("own_renames") or {})
                        if TIER_RANK[tier_of(cons_a)] >= TIER_RANK[tier_of(best_single)] and cons_cnt >= best_cnt:
                            # Preserve callee_proposals consensus from top_a
                            cal_keys = []
                            for a in top_a:
                                for k in (a.get("callee_proposals") or {}):
                                    if k not in cal_keys:
                                        cal_keys.append(k)
                            cons_cals = {k: _consensus_pick([(a.get("callee_proposals") or {}).get(k) for a in top_a if (a.get("callee_proposals") or {}).get(k)]) for k in cal_keys}
                            if cons_cals:
                                cons_a["callee_proposals"] = {**cons_cals, **(cons_a.get("callee_proposals") or {})}
                            assessed[uid] = cons_a
                        elif best_single is not assessed[uid]:
                            assessed[uid] = best_single
                    elif len(top_a) == 1 and top_a[0] is not assessed[uid]:
                        assessed[uid] = top_a[0]
                # Consensus over cluster-level `property_names` and `callee_hints`
                prop_votes: dict[str, list[str]] = {}
                for s_item in all_samples:
                    for fid, raw_pn in ((s_item.get("parsed") or {}).get("property_names") or {}).items():
                        pn = raw_pn.get("name") if isinstance(raw_pn, dict) else raw_pn
                        if isinstance(pn, str) and pn.strip():
                            prop_votes.setdefault(str(fid), []).append(pn.strip())
                if prop_votes:
                    parsed["property_names"] = {fid: _consensus_pick(vs) for fid, vs in prop_votes.items()}
                callee_votes_map: dict[str, list[str]] = {}
                for s_item in all_samples:
                    for csym, raw_h in ((s_item.get("parsed") or {}).get("callee_hints") or {}).items():
                        cn = raw_h.get("name") if isinstance(raw_h, dict) else raw_h
                        if isinstance(cn, str) and cn.strip():
                            callee_votes_map.setdefault(str(csym), []).append(cn.strip())
                if callee_votes_map:
                    parsed["callee_hints"] = {csym: _consensus_pick(vs) for csym, vs in callee_votes_map.items()}

            first_tiers = {uid: tier_of(a) for uid, a in assessed.items()}

            def _missed_minified(uid: str, a: dict[str, Any]) -> tuple[list[str], list[str], int, bool]:
                """Return (all_missed_minified, leaked_disambig_ids, total_minified_bindings, missed_top_binding) for a unit."""
                u = by_id.get(uid) or {}
                ids = u.get("identifiers") or {}
                renamed_own = a.get("own_renames") or {}
                renamed_loc = a.get("local_renames") or {}
                renamed_all = set(renamed_own.keys()) | set(renamed_loc.keys())
                missed: list[str] = []
                leaked: list[str] = []
                total_min = 0
                missed_top = False
                own = ids.get("own")
                if own and "__top_" not in uid and (_is_minified_or_obf(str(own)) or _DISAMBIG_RE.match(str(own))):
                    total_min += 1
                    if own not in renamed_own:
                        missed.append(str(own))
                allow_unused_u = self._unit_allows_unused_param_renames(u)
                ordered_b = [b for b in (ids.get("ordered_bindings") or []) if isinstance(b, dict) and b.get("id")]
                unit_binding_ids = {str(b["id"]) for b in ordered_b}
                unit_cand = latest_cands.get(uid)
                for b in ordered_b:
                    bid = str(b.get("id") or "")
                    if not bid:
                        continue
                    if b.get("protected"):
                        continue
                    if b.get("unused") and not allow_unused_u:
                        continue
                    is_dis = bool(_DISAMBIG_RE.match(bid))
                    if is_dis or _is_minified_or_obf(bid):
                        if not is_dis and is_idiomatic_short_binding(
                            bid, b, unit_cand, unit_binding_ids=unit_binding_ids
                        ):
                            continue
                        total_min += 1
                        if bid not in renamed_all:
                            missed.append(bid)
                            if is_dis:
                                leaked.append(bid)
                            if b.get("kind") == "top_binding":
                                missed_top = True
                return missed, leaked, total_min, missed_top

            # Repair: units whose rewrite was not kept OR that left minified / `_1` disambiguated
            # bindings untouched OR clusters that left safe `renamable_properties` unnamed/colliding/still-minified
            # get targeted feedback and one more try.
            # In unified `auto` mode, weak units repair via deterministic `rename_manifest`
            # (ordered bindings + property_names) seeded with accurate Pass-1 names.
            history = messages + [{"role": "assistant", "content": sample["raw"]}]
            taken_props = set(pack.get("taken_prop_names") or []) | set(prep.get("taken_prop_names") or [])
            pack_props = [p for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("family")]
            max_repair_rounds = self.max_repairs + (1 if self.max_repairs >= 1 and self.cluster_mode == "auto" else 0)
            for repair_round in range(max_repair_rounds):
                if budget_s > 0 and (time.monotonic() - asset_started) >= budget_s:
                    break
                is_giant_gap_pass = repair_round >= self.max_repairs
                weak = []
                naming_gaps: dict[str, list[str]] = {}
                for uid in unit_ids:
                    a = assessed[uid]
                    t_cur = tier_of(a)
                    if is_giant_gap_pass:
                        if t_cur in ("proven", "tested", "partial", "names_only"):
                            missed, _leaked, total_min, _missed_top = _missed_minified(uid, a)
                            if total_min >= 20 and len(missed) >= 1:
                                weak.append(uid)
                                naming_gaps[uid] = missed
                        continue
                    if t_cur in ("names_only", "original", "partial") and a.get("feedback"):
                        weak.append(uid)
                        continue
                    if t_cur in ("proven", "tested"):
                        missed, _leaked, _total_min, _missed_top = _missed_minified(uid, a)
                        if len(missed) >= 1:
                            weak.append(uid)
                            naming_gaps[uid] = missed
                # Check for unnamed, taken-colliding, intra-cluster duplicate, or still-minified safe property families
                cur_pnames = parsed.get("property_names") if isinstance(parsed.get("property_names"), dict) else {}
                inline_by_uid = {
                    uid: (assessed[uid].get("prop_proposals") or {})
                    for uid in unit_ids
                }
                fams_per_uid_key: dict[tuple[str, str], int] = {}
                key_fam_count: dict[str, int] = {}
                has_any_unit_occs = False
                for prec in pack_props:
                    pkey0 = str(prec.get("key") or "")
                    key_fam_count[pkey0] = key_fam_count.get(pkey0, 0) + 1
                    u_occs0 = prec.get("unit_occs")
                    if isinstance(u_occs0, dict) and u_occs0:
                        has_any_unit_occs = True
                        for occ_uid in u_occs0:
                            fams_per_uid_key[(str(occ_uid), pkey0)] = fams_per_uid_key.get((str(occ_uid), pkey0), 0) + 1
                missing_props: list[dict[str, Any]] = []
                colliding_props: list[tuple[dict[str, Any], str]] = []
                short_props: list[tuple[dict[str, Any], str]] = []
                dup_props: list[tuple[dict[str, Any], str, list[str]]] = []
                proposed_by_target: dict[str, list[dict[str, Any]]] = {}
                if not is_giant_gap_pass:
                    for prec in pack_props:
                        fid = str(prec["family"])
                        pkey = str(prec.get("key") or "")
                        raw_pn = cur_pnames.get(fid)
                        pn = (raw_pn.get("name") if isinstance(raw_pn, dict) else raw_pn)
                        pn = pn.strip() if isinstance(pn, str) else ""
                        if pn and pn != pkey:
                            if pn in taken_props:
                                colliding_props.append((prec, pn))
                            elif _is_short_or_minified_prop(pn):
                                short_props.append((prec, pn))
                            else:
                                proposed_by_target.setdefault(pn, []).append(prec)
                            continue
                        u_occs = prec.get("unit_occs") if isinstance(prec.get("unit_occs"), dict) else {}
                        bad_inline = ""
                        short_inline = ""
                        good_inline = ""
                        covered_inline = False
                        if u_occs:
                            fam_uids = [uid for uid in unit_ids if uid in u_occs]
                            for uid in fam_uids:
                                raw_ipn = inline_by_uid[uid].get(pkey)
                                ipn = raw_ipn.strip() if isinstance(raw_ipn, str) else ""
                                if not ipn or ipn == pkey:
                                    continue
                                if ipn in taken_props:
                                    if not bad_inline:
                                        bad_inline = ipn
                                elif _is_short_or_minified_prop(ipn):
                                    if not short_inline:
                                        short_inline = ipn
                                elif fams_per_uid_key.get((uid, pkey), 0) == 1:
                                    covered_inline = True
                                    if not good_inline:
                                        good_inline = ipn
                        elif not has_any_unit_occs:
                            for uid in unit_ids:
                                raw_ipn = inline_by_uid[uid].get(pkey)
                                ipn = raw_ipn.strip() if isinstance(raw_ipn, str) else ""
                                if not ipn or ipn == pkey:
                                    continue
                                if ipn in taken_props:
                                    if not bad_inline:
                                        bad_inline = ipn
                                elif _is_short_or_minified_prop(ipn):
                                    if not short_inline:
                                        short_inline = ipn
                                elif key_fam_count.get(pkey, 0) == 1:
                                    covered_inline = True
                                    if not good_inline:
                                        good_inline = ipn
                        if bad_inline:
                            colliding_props.append((prec, bad_inline))
                        elif short_inline and not covered_inline:
                            short_props.append((prec, short_inline))
                        elif covered_inline:
                            if good_inline:
                                proposed_by_target.setdefault(good_inline, []).append(prec)
                        elif fid not in known_prop_names:
                            missing_props.append(prec)

                    # Detect intra-cluster duplicate target property names assigned to distinct non-peer families.
                    def _are_peer_fams(a_rec: dict[str, Any], b_rec: dict[str, Any]) -> bool:
                        fa = str(a_rec.get("family") or "")
                        fb = str(b_rec.get("family") or "")
                        ia = family_info.get(fa) or {}
                        ib = family_info.get(fb) or {}
                        return (
                            a_rec.get("peer_family") == fb
                            or b_rec.get("peer_family") == fa
                            or ia.get("peer_family") == fb
                            or ib.get("peer_family") == fa
                        )

                    for target_name, precs in proposed_by_target.items():
                        if len(precs) < 2:
                            continue
                        distinct: list[dict[str, Any]] = []
                        for pr in precs:
                            if not any(str(d.get("family")) == str(pr.get("family")) or _are_peer_fams(d, pr) for d in distinct):
                                distinct.append(pr)
                        if len(distinct) >= 2:
                            all_fids = [str(d["family"]) for d in distinct]
                            for pr in distinct:
                                fid = str(pr["family"])
                                others = [x for x in all_fids if x != fid]
                                dup_props.append((pr, target_name, others))
                prop_gap = bool(missing_props or colliding_props or short_props or dup_props)
                if not weak and not prop_gap:
                    break
                # When a repair call is already triggered for this cluster, piggyback any sibling
                # proven unit that still has >=1 missed minified binding (additive merge keeps Pass-1 names).
                if not is_giant_gap_pass and (weak or prop_gap):
                    for uid in unit_ids:
                        if uid in weak:
                            continue
                        a = assessed[uid]
                        if tier_of(a) in ("proven", "tested"):
                            missed, _leaked, _total_min, _missed_top = _missed_minified(uid, a)
                            if missed:
                                weak.append(uid)
                                naming_gaps[uid] = missed
                prop_feedback_parts: list[str] = []
                if missing_props:
                    lines_mp = [
                        f"- `{p['family']}` (mangled key `.{p['key']}`, {p.get('sites', 1)} sites): `{str(p.get('sample') or '')[:90]}`"
                        for p in missing_props[:16]
                    ]
                    prop_feedback_parts.append(
                        "### Missing Safe Property Names\n"
                        "You left these safe internal property families unnamed. Provide a concise domain camelCase name for EVERY ONE in `property_names`:\n"
                        + "\n".join(lines_mp)
                    )
                if short_props:
                    lines_sp = [
                        f"- `{p['family']}` (key `.{p['key']}`): proposed `{bad}` is still minified (<=2 chars) — replace with a descriptive camelCase domain property name."
                        for p, bad in short_props[:12]
                    ]
                    prop_feedback_parts.append(
                        "### Still-Minified Property Names (MUST expand)\n"
                        + "\n".join(lines_sp)
                    )
                if colliding_props or dup_props:
                    lines_cp = [
                        *[
                            f"- `{p['family']}` (key `.{p['key']}`): proposed `{bad}` collides with an existing string/property in this file — pick a distinct camelCase synonym (e.g. add a domain qualifier like `Code`, `Amt`, `Label`, `Val`, `Text`, `Flag`)."
                            for p, bad in colliding_props[:12]
                        ],
                        *[
                            f"- `{p['family']}` (key `.{p['key']}`): proposed `{bad}` duplicates property family {', '.join(f'`{x}`' for x in others)} in this cluster — assign distinct domain camelCase names to each distinct property family."
                            for p, bad, others in dup_props[:12]
                        ],
                    ]
                    prop_feedback_parts.append(
                        "### Colliding Property Names (MUST avoid)\n"
                        + "\n".join(lines_cp)
                    )
                if self.cluster_mode == "auto" and (c_mode == "rewrite" or bool(naming_gaps) or prop_gap):
                    target_uids = weak if weak else unit_ids[:2]
                    weak_units = []
                    for uid in target_uids:
                        if uid not in by_id:
                            continue
                        u_obj = by_id[uid]
                        if is_giant_gap_pass and uid in naming_gaps:
                            missed_set = set(naming_gaps[uid])
                            u_ids = dict(u_obj.get("identifiers") or {})
                            u_ids["ordered_bindings"] = [
                                b for b in (u_ids.get("ordered_bindings") or [])
                                if isinstance(b, dict) and str(b.get("id") or "") in missed_set
                            ]
                            u_obj = {**u_obj, "identifiers": u_ids}
                        weak_units.append(u_obj)
                    weak_pack = {**pack, "units": weak_units}
                    repair_msgs = build_cluster_messages(weak_pack, mode="rename_manifest")
                    feedback_parts = []
                    for uid in weak:
                        a = assessed[uid]
                        if a.get("feedback") and not is_giant_gap_pass:
                            feedback_parts.append(a["feedback"])
                        if uid in naming_gaps:
                            feedback_parts.append(
                                f"### {uid} (incomplete renaming)\n"
                                f"- These minified/disambiguated bindings were left unrenamed: {', '.join(f'`{x}`' for x in naming_gaps[uid][:48])}. "
                                f"You MUST provide concise, idiomatic camelCase domain names for EVERY ONE of them (never keep `_1`/`_2` suffixes)."
                            )
                        prior_names = {}
                        prior_names.update(a.get("own_renames") or {})
                        prior_names.update(a.get("local_renames") or {})
                        if prior_names:
                            feedback_parts.append(
                                f"Concise Pass-1 names already proposed for `{uid}` (keep these exact concise names where accurate and fill in any missing bindings): "
                                + json.dumps(prior_names, ensure_ascii=False, separators=(",", ":"))
                            )
                    feedback_parts.extend(prop_feedback_parts)
                    if feedback_parts and repair_msgs:
                        repair_msgs[-1] = {
                            **repair_msgs[-1],
                            "content": repair_msgs[-1]["content"]
                            + "\n\n## Previous Attempt Feedback\n"
                            + "Your previous attempt either changed behaviour, left minified/disambiguated bindings unrenamed, or left safe `property_names` missing/colliding. "
                            + "Return ONLY a compact rename manifest (`restored_name`, `renames`, and `property_names`) using concise idiomatic JS names:\n\n"
                            + "\n\n".join(feedback_parts),
                        }
                    retry = self._sample(repair_msgs, target_uids, weak_pack, screenshot_path, mode="rename_manifest")
                else:
                    target_uids = weak if weak else unit_ids[:2]
                    fb_list = [
                        *[
                            assessed[uid].get("feedback")
                            or (f"### {uid}\n- Rename all remaining minified bindings: {', '.join(naming_gaps.get(uid, [])[:48])}")
                            for uid in weak
                        ],
                        *prop_feedback_parts,
                    ]
                    history = history + [{"role": "user", "content": build_repair_message(fb_list, target_uids)}]
                    retry = self._sample(history, target_uids, pack, screenshot_path, mode=c_mode)
                    history = history + [{"role": "assistant", "content": retry["raw"]}]
                local_calls += 1
                local_repairs += 1
                local_prompt_tokens += retry.get("prompt_tokens", 0)
                local_tokens += retry["tokens"]
                retry_cands = candidates(retry["parsed"])
                for uid in weak:
                    rcand = retry_cands.get(uid)
                    if rcand is None:
                        continue
                    latest_cands[uid] = rcand
                    prev_a = assessed[uid]
                    cands_to_try = [rcand]
                    if tier_of(prev_a) in ("proven", "tested", "partial", "names_only") and isinstance(rcand, dict) and not rcand.get("code"):
                        prev_locals = prev_a.get("local_renames") or {}
                        prev_own_map = prev_a.get("own_renames") or {}
                        prev_props = prev_a.get("prop_proposals") or {}
                        new_renames = rcand.get("renames") if isinstance(rcand.get("renames"), dict) else {}
                        new_props = rcand.get("prop_renames") if isinstance(rcand.get("prop_renames"), dict) else {}
                        # Strictly additive merge: preserve Pass-1's accurate in-context non-minified
                        # names (`keep_prev`) and let Pass-2's manifest fill in missed/short bindings.
                        keep_prev = {
                            k: v for k, v in prev_locals.items()
                            if isinstance(v, str) and not _is_minified_or_obf(v) and not _DISAMBIG_RE.match(v)
                        }
                        merged_renames = {**prev_locals, **new_renames, **keep_prev}
                        merged_props = {**prev_props, **new_props}
                        emitted = by_id[uid].get("emitted_name") or ""
                        prev_own = prev_own_map.get(emitted)
                        merged_cand = {**rcand, "renames": merged_renames}
                        if merged_props:
                            merged_cand["prop_renames"] = merged_props
                        if prev_own and not _is_minified_or_obf(str(prev_own)) and not _DISAMBIG_RE.match(str(prev_own)):
                            merged_cand["restored_name"] = prev_own
                        elif not merged_cand.get("restored_name") and prev_own:
                            merged_cand["restored_name"] = prev_own
                        if merged_renames != new_renames or merged_props != new_props or merged_cand.get("restored_name") != rcand.get("restored_name"):
                            cands_to_try.insert(0, merged_cand)
                    best_a = prev_a
                    for cand_item in cands_to_try:
                        again = self._assess(by_id[uid], originals[uid], cand_item, renamable_keys=renamable_keys)
                        if TIER_RANK[tier_of(again)] > TIER_RANK[tier_of(best_a)] or (
                                TIER_RANK[tier_of(again)] == TIER_RANK[tier_of(best_a)]
                                and len(again.get("local_renames") or {}) + len(again.get("own_renames") or {})
                                > len(best_a.get("local_renames") or {}) + len(best_a.get("own_renames") or {})):
                            best_a = again
                    assessed[uid] = best_a
                for callee_sym, hinfo in (retry["parsed"].get("callee_hints") or {}).items():
                    parsed.setdefault("callee_hints", {}).setdefault(callee_sym, hinfo)
                repair_prop_fams = {
                    *(str(p["family"]) for p, _bad in colliding_props),
                    *(str(p["family"]) for p, _bad in short_props),
                    *(str(p["family"]) for p, _bad, _others in dup_props),
                    *(str(p["family"]) for p in missing_props),
                }
                for fam_id, raw_prop_name in (retry["parsed"].get("property_names") or {}).items():
                    prop_name = raw_prop_name.get("name") if isinstance(raw_prop_name, dict) else raw_prop_name
                    if isinstance(prop_name, str) and prop_name.strip():
                        clean_pn = prop_name.strip()
                        prev_pn = (parsed.get("property_names") or {}).get(fam_id)
                        prev_s = (prev_pn.get("name") if isinstance(prev_pn, dict) else prev_pn) or ""
                        prev_needs_fix = (
                            not prev_s
                            or prev_s in taken_props
                            or _is_short_or_minified_prop(prev_s)
                            or str(fam_id) in repair_prop_fams
                        )
                        clean_ok = clean_pn not in taken_props and (not prev_s or not _is_short_or_minified_prop(clean_pn))
                        if prev_needs_fix and clean_ok:
                            parsed.setdefault("property_names", {})[fam_id] = clean_pn
            # Filter hallucinated / repeated callee_hints keys to prompt-listed external callees when available
            prompt_callees = {c["emitted"] for c in (pack.get("external_callees_to_name") or []) if isinstance(c, dict) and c.get("emitted")}
            if isinstance(parsed.get("callee_hints"), dict):
                if prompt_callees:
                    parsed["callee_hints"] = {k: v for k, v in parsed["callee_hints"].items() if k in prompt_callees}
                elif len(parsed["callee_hints"]) > 24:
                    parsed["callee_hints"] = dict(list(parsed["callee_hints"].items())[:24])

            return {
                "cid": cid, "pack": pack, "units": units, "unit_ids": unit_ids, "parsed": parsed,
                "assessed": assessed, "first_tiers": first_tiers,
                "calls": local_calls, "repairs": local_repairs,
                "prompt_tokens": local_prompt_tokens, "tokens": local_tokens,
            }

        base_wave_width = 6 if len(clusters) > 6 else 3
        unit_wave_index: dict[str, int] = {}
        while dirty:
            if waves_done > 0 and budget_s > 0 and (time.monotonic() - asset_started) >= budget_s:
                stats["budget_cutoff"] += 1
                break
            # Harness-13: Anchor-first Wave 1 for small multi-cluster bundles (<= 4 clusters).
            # Run the highest-priority anchor cluster alone on Wave 1 so verified names, `callee_hints`,
            # `type_names`, and `known_prop_names` propagate before remaining clusters run.
            wave_width = 1 if (len(clusters) <= 4 and waves_done == 0) else base_wave_width
            waves_done += 1
            # Pop up to `wave_width` highest-priority dirty clusters and sample/verify them in parallel,
            # then merge their verified discoveries in deterministic priority order.
            wave_items: list[tuple[str, dict[str, Any]]] = []
            while dirty and len(wave_items) < wave_width:
                cid = max(dirty, key=lambda k: dirty[k]["priority"])
                entry = dirty.pop(cid)
                visits[cid] = visits.get(cid, 0) + 1
                if not packs_by_cid[cid].get("units"):
                    continue
                pack = prompt_pack(packs_by_cid[cid], rewritten={k: v["code"] for k, v in unit_results.items()},
                                   callee_votes=callee_hints_store, callee_votes_by_uid=callee_hints_by_uid,
                                   known_connected=known_connected, unit_known=unit_known, unit_spans=unit_spans,
                                   known_prop_names=known_prop_names, inbox=entry["inbox"])
                wave_items.append((cid, pack))
            if not wave_items:
                break

            if len(wave_items) == 1:
                wave_results = [process_cluster(wave_items[0][0], wave_items[0][1])]
            else:
                with ThreadPoolExecutor(max_workers=len(wave_items)) as pool:
                    wave_results = list(pool.map(lambda item: process_cluster(item[0], item[1]), wave_items))

            for res in wave_results:
                cid = res["cid"]
                pack = res["pack"]
                units = res["units"]
                unit_ids = res["unit_ids"]
                parsed = res["parsed"]
                assessed = res["assessed"]
                first_tiers = res["first_tiers"]
                stats["model_calls"] += res["calls"]
                stats["repair_calls"] += res["repairs"]
                stats["prompt_tokens"] += res.get("prompt_tokens", 0)
                stats["tokens"] += res["tokens"]

                mod_rec = mod_by_id.get((pack.get("module") or {}).get("id"))
                for key, field in (("module_path", "path"), ("module_summary", "summary")):
                    if field == "path" and mod_rec and mod_rec.get("_lockedPath"):
                        continue
                    if field == "summary" and mod_rec and mod_rec.get("_lockedSummary"):
                        continue
                    if mod_rec and isinstance(parsed.get(key), str) and parsed[key].strip():
                        if field == "path":
                            clean_p, _ = sanitize_module_path_via_rpc(
                                self.rpc, parsed[key].strip(), ext=target_ext, fallback_name=str(mod_rec.get("id") or "module")
                            )
                            mod_rec[field] = clean_p
                        else:
                            mod_rec[field] = parsed[key].strip()

                newly_named_types: list[str] = []
                for tid, tinfo in (parsed.get("type_names") or {}).items():
                    trec = (type_registry.get("types") or {}).get(tid)
                    tname = tinfo.get("name") if isinstance(tinfo, dict) else (tinfo if isinstance(tinfo, str) else None)
                    if trec and tname and trec.get("name") != tname and re.fullmatch(r"[A-Za-z_$][\w$]*", str(tname)):
                        trec["name"] = str(tname)
                        if isinstance(tinfo, dict) and tinfo.get("summary"):
                            trec["summary"] = str(tinfo["summary"])
                        newly_named_types.append(str(tname))
                        stats["types_named"] += 1

                res_taken_props = set(pack.get("taken_prop_names") or []) | set(prep.get("taken_prop_names") or [])
                pack_prop_sites = {
                    str(p["family"]): int(p.get("sites") or 0)
                    for p in (pack.get("renamable_properties") or [])
                    if isinstance(p, dict) and p.get("family")
                }
                for fid, raw_pname in (parsed.get("property_names") or {}).items():
                    fid_s = str(fid)
                    finfo = family_info.get(fid_s)
                    pname = raw_pname.get("name") if isinstance(raw_pname, dict) else raw_pname
                    if not finfo or not isinstance(pname, str) or not re.fullmatch(r"[A-Za-z_$][\w$]*", pname):
                        continue
                    orig_k = finfo["key"]
                    if pname == orig_k:
                        continue
                    if res_taken_props and pname in res_taken_props:
                        continue
                    u_occs = finfo.get("unit_occs") or {}
                    if isinstance(u_occs, dict) and u_occs:
                        cluster_sites = sum(
                            len(u_occs[u]) if isinstance(u_occs[u], (list, tuple)) else int(u_occs[u] or 1)
                            for u in unit_ids if u in u_occs
                        )
                    else:
                        cluster_sites = pack_prop_sites.get(fid_s, int(finfo.get("sites") or 1))
                    prev_rank = known_prop_rank.get(fid_s, 0)
                    prev_sites = known_prop_sites.get(fid_s, -1)
                    prev_ground = known_prop_grounding.get(fid_s, -1)
                    prev_name = known_prop_names.get(fid_s, "")
                    cluster_ground = _score_prop_cluster_grounding(
                        pack, units, unit_spans, orig_k, u_occs if isinstance(u_occs, dict) else {}, finfo
                    )
                    prev_is_min = _is_short_or_minified_prop(prev_name)
                    cur_is_min = _is_short_or_minified_prop(pname)
                    if prev_rank >= 5:
                        if not prev_is_min and cur_is_min:
                            continue
                        if not prev_is_min or cur_is_min:
                            if cluster_ground < prev_ground and not (prev_ground < 4 and cluster_sites >= max(2, prev_sites * 2)):
                                continue
                            if cluster_ground > prev_ground and cluster_ground < 4 and prev_sites >= max(2, cluster_sites * 2):
                                continue
                            if cluster_ground == prev_ground and cluster_sites < prev_sites:
                                continue
                    known_prop_grounding[fid_s] = max(prev_ground, cluster_ground)
                    known_prop_sites[fid_s] = (
                        cluster_sites if (cluster_ground > prev_ground or (prev_is_min and not cur_is_min)) else max(prev_sites, cluster_sites)
                    )
                    if u_occs:
                        for f_uid, occs in u_occs.items():
                            property_renames[f"fam|{fid}|{f_uid}|{orig_k}"] = {
                                "from": orig_k, "to": pname, "rank": 5, "unit": f_uid, "family": fid_s, "key_occs": occs,
                            }
                    else:
                        property_renames[f"fam|{fid}|{orig_k}"] = {"from": orig_k, "to": pname, "rank": 5, "family": fid_s}
                    known_prop_names[fid_s] = pname
                    known_prop_rank[fid_s] = 5
                    known_prop_cluster[fid_s] = cid
                    known_prop_wave[fid_s] = waves_done
                    # Propagate consistent naming across linked copy-through peer families (e.g. `{ i: b.i }` <-> `{ i: "PIER-A4" }`)
                    # at rank 2 (so a direct rank-3 proposal on the peer still takes precedence).
                    for other_fid, other_info in family_info.items():
                        if other_fid == str(fid):
                            continue
                        is_peer = (
                            other_info.get("peer_family") == str(fid)
                            or finfo.get("peer_family") == other_fid
                        )
                        if is_peer and known_prop_rank.get(other_fid, 0) < 2 and other_info.get("key") == orig_k:
                            o_occs = other_info.get("unit_occs") or {}
                            if o_occs:
                                for f_uid, occs in o_occs.items():
                                    property_renames.setdefault(f"fam|{other_fid}|{f_uid}|{orig_k}", {
                                        "from": orig_k, "to": pname, "rank": 2, "unit": f_uid, "family": other_fid, "key_occs": occs,
                                    })
                            else:
                                property_renames.setdefault(f"fam|{other_fid}|{orig_k}", {
                                    "from": orig_k, "to": pname, "rank": 2, "family": other_fid,
                                })
                            known_prop_names.setdefault(other_fid, pname)
                            known_prop_rank[other_fid] = max(known_prop_rank.get(other_fid, 0), 2)

                cluster_gain = bool(newly_named_types)
                for uid in unit_ids:
                    unit_wave_index.setdefault(uid, waves_done)
                    if record(cid, uid, assessed[uid]):
                        cluster_gain = True
                    if tier_of(assessed[uid]) != first_tiers[uid]:
                        stats["units_improved_by_repair"] += 1

                ext_uid_by_emitted = {
                    c["emitted"]: c["unit_id"]
                    for c in (pack.get("external_callees_to_name") or [])
                    if isinstance(c, dict) and c.get("emitted") and c.get("unit_id")
                }
                for callee_sym, hinfo in (parsed.get("callee_hints") or {}).items():
                    hname = hinfo.get("name") if isinstance(hinfo, dict) else (hinfo if isinstance(hinfo, str) else None)
                    if not hname:
                        continue
                    hrole = hinfo.get("role") if isinstance(hinfo, dict) else None
                    targets_uid = {t for uid in unit_ids for t in [resolve_callee_uid(uid, callee_sym)] if t}
                    if not targets_uid and callee_sym in ext_uid_by_emitted:
                        targets_uid = {ext_uid_by_emitted[callee_sym]}
                    stats["callee_hints_emitted"] += 1
                    if targets_uid:
                        for tid in targets_uid:
                            callee_hints_by_uid.setdefault(tid, []).append({"from": cid, "name": str(hname), "role": hrole})
                            unit_known.setdefault(tid, {"restored_name": str(hname), "role": hrole, "verified": False})
                            tcid = uid_to_cid.get(tid)
                            if tcid:
                                wake(tcid, cid, 3.0, {"direction": "top_down", "from": cid, "target": callee_sym, "target_uid": tid, "proposed_name": str(hname), "role": hrole})
                    elif not (name_to_uids.get(callee_sym) or []):
                        callee_hints_store.setdefault(callee_sym, []).append({"from": cid, "name": str(hname), "role": hrole})
                        known_connected.setdefault(callee_sym, {"restored_name": str(hname), "role": hrole, "verified": False})

                if cluster_gain and len(clusters) > 1:
                    for u in units:
                        uid = u["unit_id"]
                        restored_u = (unit_known.get(uid) or known_connected.get(u["emitted_name"]) or {}).get("restored_name")
                        cids_done: set[str] = set()
                        for caller_uid in callers_of_uid.get(uid, ()):
                            tcid = uid_to_cid.get(caller_uid)
                            if tcid and tcid not in cids_done:
                                cids_done.add(tcid)
                                wake(tcid, cid, 2.0, {"direction": "bottom_up", "from": u["emitted_name"], "from_unit": uid, "restored": restored_u})
                        if not callers_of_uid.get(uid):
                            for cs in (u.get("caller_sites") or []):
                                for target in sym_to_cids.get(cs.get("caller") or "", ()):
                                    if target not in cids_done:
                                        cids_done.add(target)
                                        wake(target, cid, 2.0, {"direction": "bottom_up", "from": u["emitted_name"], "from_unit": uid, "restored": restored_u})

        # Targeted Top-Down Refinement Pass:
        # Early bottom-up leaf helpers often had only mangled caller names in Pass-1 and picked generic
        # names (`helper`, `compute`, `process`, `format`, etc.). Now that their callers have been restored
        # in later waves, re-run up to 4 high-impact leaf clusters with restored caller names & context,
        # accepting updates ONLY when verification tier is preserved/improved and naming becomes more specific.
        _GENERIC_UNIT_NAMES = frozenset({
            "fn", "func", "function", "helper", "util", "utils", "handler",
            "process", "compute", "calculate", "calc", "run", "exec", "execute",
            "action", "callback", "cb", "item", "data", "obj",
            "val", "value", "result", "wrapper", "noop",
        })
        enable_td_refine = os.environ.get("SOURCEMEDIC_TOP_DOWN_REFINE", "1").strip().lower() not in ("0", "false", "no")
        has_cross_cluster_decoded_props = len(clusters) > 1 and len(known_prop_names) >= 1 and bool(known_prop_cluster)
        has_decoded_props = len(known_prop_names) >= 3 or has_cross_cluster_decoded_props
        if enable_td_refine and (waves_done >= 2 or has_decoded_props or len(clusters) >= 2) and (budget_s <= 0 or (time.monotonic() - asset_started) < budget_s * 0.80):
            refine_cands: list[tuple[int, str, dict[str, list[str]]]] = []
            for cid, pk in packs_by_cid.items():
                pk_units = pk.get("units") or []
                if not pk_units:
                    continue
                pk_prop_fids = [
                    str(p.get("family")) for p in (pk.get("renamable_properties") or [])
                    if isinstance(p, dict) and p.get("family")
                ]
                unit_callers_map: dict[str, list[str]] = {}
                score = 0
                for u in pk_units:
                    uid = u["unit_id"]
                    u_wave = unit_wave_index.get(uid, 999)
                    cur_name = str((unit_known.get(uid) or {}).get("restored_name") or u.get("emitted_name") or "")
                    cur_tier = tier_of(unit_results.get(uid) or {})
                    is_weak_name = (
                        len(cur_name) <= 2
                        or cur_name.lower() in _GENERIC_UNIT_NAMES
                        or cur_tier in ("names_only", "original")
                    )
                    if not is_weak_name:
                        continue
                    has_cross_props_for_unit = (
                        len(clusters) > 1
                        and len(known_prop_names) >= 1
                        and (
                            any(
                                fid in known_prop_names and (
                                    (fid in known_prop_cluster and known_prop_cluster[fid] != cid)
                                    or known_prop_wave.get(fid, 0) > u_wave
                                )
                                for fid in pk_prop_fids
                            )
                            or any(
                                (k in known_prop_cluster and known_prop_cluster[k] != cid)
                                or known_prop_wave.get(k, 0) > u_wave
                                for k in known_prop_names
                            )
                        )
                    )
                    later_callers: list[str] = []
                    for caller_uid in callers_of_uid.get(uid, ()):
                        caller_cid = uid_to_cid.get(caller_uid)
                        caller_wave = unit_wave_index.get(caller_uid, 0)
                        unseen_caller = caller_wave > u_wave or (
                            bool(caller_cid) and caller_cid != cid and (caller_wave >= u_wave or has_cross_props_for_unit)
                        )
                        if not unseen_caller:
                            continue
                        cname = str((unit_known.get(caller_uid) or {}).get("restored_name") or "")
                        if len(cname) >= 4 and cname.lower() not in _GENERIC_UNIT_NAMES and cname not in later_callers:
                            later_callers.append(cname)
                    if later_callers:
                        unit_callers_map[uid] = later_callers[:5]
                        score += len(later_callers) + (2 if cur_tier in ("names_only", "original") else 1) + (1 if has_cross_props_for_unit else 0)
                    elif has_cross_props_for_unit or (has_decoded_props and (pk.get("renamable_properties") or [])):
                        # Property-informed Pass-2 refinement: now that mangled object properties are decoded
                        # across waves/clusters, revisit weak/generic units so variable/function names reflect
                        # the decoded domain schema.
                        unit_callers_map[uid] = []
                        score += 2
                if unit_callers_map:
                    refine_cands.append((score, cid, unit_callers_map))
            refine_cands.sort(key=lambda x: (-x[0], x[1]))
            td_picked = refine_cands[:4]
            if td_picked:
                td_items: list[tuple[str, dict[str, Any], dict[str, list[str]]]] = []
                for _sc, cid, u_callers in td_picked:
                    # Keep original lifted unit code (`rewritten={}`) so `process_cluster` assesses
                    # against original mangled bindings and `own_renames`/`local_renames` stay anchored!
                    pk_td = prompt_pack(
                        packs_by_cid[cid],
                        rewritten={},
                        callee_votes=callee_hints_store,
                        callee_votes_by_uid=callee_hints_by_uid,
                        known_connected=known_connected,
                        unit_known=unit_known,
                        unit_spans=unit_spans,
                        known_prop_names=known_prop_names,
                        inbox=[{"direction": "top_down_refine", "restored_callers": u_callers}],
                    )
                    for u in pk_td.get("units") or []:
                        uid = u["unit_id"]
                        if uid in u_callers:
                            if u_callers[uid]:
                                u["top_down_refine_note"] = (
                                    f"Callers now restored as {', '.join(u_callers[uid])}; "
                                    "replace any generic helper/param/property names with specific domain names matching these callers."
                                )
                            else:
                                u["top_down_refine_note"] = (
                                    "Mangled object properties in this bundle are now decoded in the property map above; "
                                    "replace any generic helper/param/local names with specific domain names matching those decoded properties."
                                )
                    td_items.append((cid, pk_td, u_callers))
                # Run top-down refinement clusters sequentially or in a small pool
                if len(td_items) == 1:
                    td_results = [(td_items[0][2], process_cluster(td_items[0][0], td_items[0][1]))]
                else:
                    with ThreadPoolExecutor(max_workers=min(3, len(td_items))) as pool:
                        td_results = list(pool.map(lambda it: (it[2], process_cluster(it[0], it[1])), td_items))
                for u_callers, res in td_results:
                    cid = res["cid"]
                    parsed = res["parsed"]
                    assessed = res["assessed"]
                    stats["model_calls"] += res["calls"]
                    stats["repair_calls"] += res["repairs"]
                    stats["prompt_tokens"] += res["prompt_tokens"]
                    stats["tokens"] += res["tokens"]
                    for uid in res["unit_ids"]:
                        if uid not in u_callers:
                            continue
                        new_a = assessed.get(uid)
                        old_a = unit_results.get(uid) or {}
                        if not new_a:
                            continue
                        new_tier = tier_of(new_a)
                        old_tier = tier_of(old_a)
                        if TIER_RANK[new_tier] < TIER_RANK[old_tier]:
                            continue
                        emitted = next((u["emitted_name"] for u in res["units"] if u["unit_id"] == uid), "")
                        new_name = str((new_a.get("own_renames") or {}).get(emitted) or new_a.get("pred_name") or "")
                        old_name = str((unit_known.get(uid) or {}).get("restored_name") or emitted)
                        old_is_generic = len(old_name) <= 2 or old_name.lower() in _GENERIC_UNIT_NAMES
                        new_is_specific = len(new_name) >= 4 and new_name.lower() not in _GENERIC_UNIT_NAMES and new_name != old_name
                        more_locals = (
                            len(new_a.get("local_renames") or {}) + len(new_a.get("own_renames") or {})
                            > len(old_a.get("local_renames") or {}) + len(old_a.get("own_renames") or {})
                        )
                        if TIER_RANK[new_tier] > TIER_RANK[old_tier] or (old_is_generic and new_is_specific) or more_locals:
                            if record(cid, uid, new_a):
                                stats["top_down_refined_units"] = stats.get("top_down_refined_units", 0) + 1
                    # Also absorb any newly discovered family property names from top-down refinement
                    for fid, raw_pname in (parsed.get("property_names") or {}).items():
                        finfo = family_info.get(str(fid))
                        pname = raw_pname.get("name") if isinstance(raw_pname, dict) else raw_pname
                        if finfo and isinstance(pname, str) and re.fullmatch(r"[A-Za-z_$][\w$]*", pname) and pname != finfo["key"]:
                            if str(fid) not in known_prop_names:
                                orig_k = finfo["key"]
                                u_occs = finfo.get("unit_occs") or {}
                                if u_occs:
                                    for f_uid, occs in u_occs.items():
                                        property_renames[f"fam|{fid}|{f_uid}|{orig_k}"] = {
                                            "from": orig_k, "to": pname, "rank": 5, "unit": f_uid, "family": str(fid), "key_occs": occs,
                                        }
                                else:
                                    property_renames[f"fam|{fid}|{orig_k}"] = {"from": orig_k, "to": pname, "rank": 5, "family": str(fid)}
                                known_prop_names[str(fid)] = pname
                                known_prop_rank[str(fid)] = 5

        def _has_top_level_unit(nm: str) -> bool:
            return any(str((unit_spans.get(uid) or {}).get("scope") or "").endswith("::0") for uid in (name_to_uids.get(nm) or []))

        # Apply safe local renames for mangled ESM import bindings (`import { t as y } from "./PercentageChart-BpId3ijo.js"`)
        # using model `callee_hints` (rank 2) or descriptive single-specifier chunk stems (rank 1).
        # `applyScopedRenames` preserves the imported export key & module specifier verbatim and verifies whole-file equivalence.
        for imp_meta in (prep.get("mangled_imports") or []):
            local = str(imp_meta.get("local") or "")
            if not local or _has_top_level_unit(local):
                continue
            target_name: str | None = None
            target_rank = 1
            votes = callee_hints_store.get(local) or []
            if votes:
                vote_counts: dict[str, int] = {}
                for v in votes:
                    cand = str((v.get("name") if isinstance(v, dict) else v) or "").strip()
                    if len(cand) >= 3 and cand != local and re.fullmatch(r"[A-Za-z_$][\w$]*", cand):
                        vote_counts[cand] = vote_counts.get(cand, 0) + 1
                if vote_counts:
                    target_name = sorted(vote_counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
                    target_rank = 2
            idiom_rank = int(imp_meta.get("idiom_rank") or 1)
            if imp_meta.get("idiom_hint"):
                ih = str(imp_meta["idiom_hint"]).strip()
                if len(ih) >= 3 and ih != local and re.fullmatch(r"[A-Za-z_$][\w$]*", ih) and (not target_name or idiom_rank >= 2):
                    target_name = ih
                    target_rank = max(1, idiom_rank)
            if not target_name and imp_meta.get("single_from_chunk") and imp_meta.get("clean_stem"):
                stem = str(imp_meta["clean_stem"])
                if len(stem) >= 3 and stem != local and re.fullmatch(r"[A-Za-z_$][\w$]*", stem):
                    target_name = stem
                    target_rank = 1
            if target_name:
                # Preserve uppercase first letter when original local binding was capitalized
                # (prevents JSX component `<Ne />` from becoming intrinsic lowercase `<canvas />`),
                # without distorting known lowercase/underscore runtime helper names.
                _LOWER_RUNTIME = frozenset({
                    "createSignal", "createMemo", "createEffect", "onMount", "onCleanup",
                    "createContext", "useContext", "batch", "untrack",
                    "useState", "useEffect", "useMemo", "useCallback", "useRef", "styled",
                })
                if (
                    local[0].isupper()
                    and target_name[0].islower()
                    and not target_name.startswith("_")
                    and target_name not in _LOWER_RUNTIME
                ):
                    target_name = target_name[0].upper() + target_name[1:]
                symbol_renames.setdefault(f"imp|{local}", {
                    "key": f"imp|{local}",
                    "unit": None,
                    "from": local,
                    "to": target_name,
                    "rank": target_rank,
                })

        # Apply model `callee_hints` to minified decomposed container owners (e.g. `var J = { ... }`
        # in Vue SFCs or `var l = new class { ... }()` whose methods were decomposed into separate units).
        for owner in decomposed_owners:
            oname = str(owner.get("name") or "")
            if not oname or _has_top_level_unit(oname):
                continue
            votes = callee_hints_store.get(oname) or []
            if not votes:
                continue
            vote_counts = {}
            for v in votes:
                cand = str((v.get("name") if isinstance(v, dict) else v) or "").strip()
                if len(cand) >= 3 and cand != oname and re.fullmatch(r"[A-Za-z_$][\w$]*", cand):
                    vote_counts[cand] = vote_counts.get(cand, 0) + 1
            if vote_counts:
                target_name = sorted(vote_counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
                symbol_renames.setdefault(f"owner|{oname}", {
                    "key": f"owner|{oname}",
                    "unit": None,
                    "from": oname,
                    "to": target_name,
                    "rank": 2,
                })

        # Collect DOM/UI triggers from units that invoke external callees/globals so `restore_app`
        # propagates inherited DOM triggers into provider files in subsequent waves.
        callee_dom_triggers: dict[str, list[dict[str, Any]]] = {}
        for pk in packs_by_cid.values():
            for u in pk.get("units") or []:
                uid = u.get("unit_id")
                trigs = [*(u.get("dom_event_triggers") or []), *(u.get("inherited_dom_triggers") or [])]
                if not trigs:
                    continue
                caller_restored = (unit_known.get(uid) or {}).get("restored_name") or u.get("emitted_name") or uid
                outer_refs = ((u.get("identifiers") or {}).get("outer_refs") or [])
                for ext in outer_refs:
                    if not isinstance(ext, str) or not ext:
                        continue
                    dst = callee_dom_triggers.setdefault(ext, [])
                    for tr in trigs[:3]:
                        if len(dst) < 6:
                            dst.append({
                                "event": tr.get("event"),
                                "label": tr.get("label"),
                                "element": tr.get("element"),
                                "selector": tr.get("selector"),
                                "source": tr.get("source") or "cross_file_dom",
                                "via_caller": caller_restored,
                                "via_caller_restored": caller_restored,
                            })

        return {
            "ok": True,
            "code": code,
            "lifted_code": lifted_code,
            "prep": prep,
            "clusters": clusters,
            "packs_by_cid": packs_by_cid,
            "unit_results": unit_results,
            "unit_outcomes": unit_outcomes,
            "unit_known": unit_known,
            "family_info": family_info,
            "symbol_renames_map": symbol_renames,
            "property_renames_map": property_renames,
            "library_refs": library_refs,
            "unit_spans": unit_spans,
            "stats": stats,
            "prior": bool(prior),
            "discovered_symbols": known_connected,
            "discovered_callee_hints": callee_hints_store,
            "discovered_callee_dom_triggers": callee_dom_triggers,
            "discovered_props": known_prop_names,
            "assemble": {
                "shipped": code,
                "filename": filename,
                "default_virtual_path": default_vp,
                "lifted_code": lifted_code,
                "deobf_code": prep.get("deobf_code"),
                "deobf_map": prep.get("deobf_map"),
                "modules": modules,
                "unit_results": unit_results,
                "unit_spans": unit_spans,
                "symbol_renames": list(symbol_renames.values()),
                "property_renames": list(property_renames.values()),
                "type_registry": type_registry,
                "library_modules": self._library_modules(modules, library_cands, prep.get("library_files") or {}),
            },
        }

    @staticmethod
    def _library_modules(modules: list[dict[str, Any]], cands: dict[str, dict[str, Any]], files: dict[str, str]) -> list[dict[str, Any]]:
        """Modules every unit of which was settled from one file of a package that the index holds:
        assembly shows each as that file."""
        out = []
        for m in modules:
            uids = m.get("unitIds") or []
            if not m.get("library") or not uids or any(uid not in cands for uid in uids):
                continue
            keys = {f"{c['ref'].get('package')}@{c['ref'].get('version') or ''}/{c['ref'].get('file')}" for c in (cands[u] for u in uids)}
            if len(keys) != 1 or next(iter(keys)) not in files:
                continue
            key = next(iter(keys))
            out.append({"module_id": m["id"], "key": key, "source": files[key],
                        "units": [{"uid": u, "code": cands[u]["code"], "pos": cands[u]["pos"]} for u in uids]})
        return out

    def _publish(self, ctx: dict[str, Any], renames: dict[str, str]) -> int:
        """Give the units the model's rewrites proved or tested to every index that takes them (a
        recovery cache): the next asset containing the same unit reuses it without a model call.
        Units that came from an index are not given back."""
        targets = [spec for spec in self.indexes if isinstance(spec, dict) and spec.get("publish")]
        if not targets:
            return 0
        spans = ctx.get("unit_spans") or {}
        units = [{"code": spans[uid]["code"], "readable": r["code"], "origin": "cache",
                  "names": {k.split("|", 1)[1]: v for k, v in renames.items() if k.startswith(f"{uid}|")}}
                 for uid, r in (ctx.get("unit_results") or {}).items()
                 if r.get("tier") in ("proven", "tested") and (spans.get(uid) or {}).get("code")
                 and not (ctx.get("unit_outcomes") or {}).get(uid, {}).get("known")
                 and r["code"] != spans[uid]["code"]]
        if not units:
            return 0
        added = 0
        for spec in targets:
            if spec.get("url"):
                fps = self.rpc.call("fingerprint", {"codes": [u["code"] for u in units]}).get("fingerprints") or []
                entries = [{"fp": fp, "code": u["readable"], "origin": "cache"} for fp, u in zip(fps, units) if fp]
                out = self.rpc.call("index-publish-remote", {"spec": spec, "entries": entries})
            else:
                out = self.rpc.call("index-publish", {"file": spec.get("path"), "units": units})
            added += int(out.get("added") or 0)
        return added

    def _complete(self, ctx: dict[str, Any], assembled: dict[str, Any], *, verify_parity: bool = False,
                  parity_harness: str = "", function_probes: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        """The result for an assembled asset: verification, optional runtime parity, stats."""
        code, prep, clusters, unit_results = ctx["code"], ctx["prep"], ctx["clusters"], ctx["unit_results"]
        unit_outcomes, stats, prior = ctx["unit_outcomes"], ctx["stats"], ctx["prior"]
        if not assembled.get("ok") or not assembled.get("source_map"):
            return {"ok": False, "error": assembled.get("error") or "source_map_assembly_failed"}

        whole = assembled.get("whole_file") or {}
        tiers = Counter(r["tier"] for r in unit_results.values())
        verification: dict[str, Any] = {
            # Units are proven (exactly or modulo canonical form), tested in the sandbox, or keep
            # their original structure; program renames are checked over the whole file.
            "units": {t: tiers.get(t, 0) for t in ("proven", "partial", "tested", "names_only", "original")},
            "rename_check": whole.get("rename_check"),
            "source_map": "passed" if (assembled.get("source_map_report") or {}).get("ok") else "failed",
            "runtime_parity": "not_run",
        }

        if verify_parity:
            parity = self.rpc.call(
                "verify-runtime",
                {"orig_code": code, "ren_code": assembled["code"], "options": {"harness": parity_harness, "functionProbes": function_probes or []}},
            )
            if not (parity.get("status") == "passed" and parity.get("identical") and parity.get("exercised")):
                verification["runtime_parity"] = "failed"
                reason = parity.get("error") or parity.get("reason") or (
                    "not_exercised" if parity.get("status") == "passed" and not parity.get("exercised") else parity.get("status"))
                return {"ok": False, "error": f"runtime_parity_failed: {reason}", "verification": verification, "parity": parity}
            verification["runtime_parity"] = "passed"

        published = self._publish(ctx, assembled.get("renames") or {})
        if published:
            stats["units_published"] = published
        return {
            "ok": True,
            "code": assembled["code"],
            "modules": assembled["modules"],
            "source_map": assembled["source_map"],
            "source_map_report": assembled.get("source_map_report") or {},
            "verification": verification,
            "stats": {
                **{k: stats.get(k, 0) for k in ("model_calls", "repair_calls", "prompt_tokens", "tokens", "types_named", "callee_hints_emitted", "units_improved_by_repair")},
                **({k: stats.get(k, 0) for k in ("prior_units_matched", "prior_units_reused", "prior_units_changed")} if prior else {}),
                **{k: v for k, v in stats.items() if k.endswith(("_units_matched", "_units_reused")) and not k.startswith("prior_")},
                "known_match": prep.get("known_stats") or None,
                **({"units_published": stats.get("units_published", 0)} if any(isinstance(i, dict) and i.get("publish") for i in self.indexes) else {}),
                "library_modules": sorted({m.get("path") for m in assembled.get("modules") or [] if str(m.get("path", "")).startswith("node_modules/")})[:50],
                "library_files_shown": sum(1 for m in assembled.get("modules") or [] if m.get("library")),
                "clusters": len(clusters),
                "renames_applied": whole.get("renames_applied", 0),
                "renames_skipped": len(whole.get("renames_skipped") or {}),
                "properties_renamed": len(whole.get("properties_renamed") or {}),
                "properties_skipped": whole.get("properties_skipped") or {},
                "deobfuscated": bool(prep.get("deobfuscated")),
                "lifted_stages": prep.get("lifted_stages") or [],
                "dom_triggers": ((prep.get("dom_event_graph") or {}).get("stats") or {}).get("total_triggers", 0),
                "unit_outcomes": dict(list(unit_outcomes.items())[:300]),
            },
        }
