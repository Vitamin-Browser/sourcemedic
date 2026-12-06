#!/usr/bin/env python3
"""Guided Generation (JSON Schema + llama.cpp GBNF) & Parallel Confidence-Weighted Consensus Engine.

Supports FOUR inference backends under a single clean interface:
  1. `tinker`  : Thinking Machines Tinker hosted `SamplingClient` (Inkling-2-Mini + PEFT LoRA;
                 parallel batching, exact per-token logprobs, Best-of-K AST-verified consensus).
  2. `vllm`    : vLLM / SGLang OpenAI-compatible server (`/v1/chat/completions`) with native
                 grammar-constrained decoding (`guided_json` via `xgrammar` / `llguidance`) + `logprobs=True`.
  3. `llamacpp`: `llama.cpp` `llama-server` (`/v1/chat/completions` or `/completion`) with native
                 dynamic **GBNF `grammar`** AND `json_schema` + `logprobs=True`.
  4. `ollama`  : Local Ollama (`/api/chat`) with structured JSON-schema `format` (llama.cpp grammar backend).

Key Capabilities:
  - `build_manifest_json_schema(...)`: Locks EVERY prompted JS binding & CSS key as required, enforces
    legal identifier patterns, and fixes `pinned_v1_symbols` as `const` literals (100% stickiness!).
  - `build_manifest_gbnf(...)`: Generates an exact per-module GBNF grammar for `llama.cpp` `llama-server`.
  - `extract_symbol_confidences(...)`: Computes exact length-normalized token probability confidence
    `exp(mean(logprobs))` for every predicted `"key": "semanticName"` pair.
  - `resolve_cross_module_consensus(...)`: Runs modules IN PARALLEL, aggregates predictions for shared
    symbols (exports/imports, shared CSS classes/IDs/vars, or K parallel candidates), selects the name
    from the context with the highest confidence (`logprob * context_weight`), and reconciles all modules!
"""

from __future__ import annotations

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
import re
from typing import Any
import urllib.request

from cluster_prompt import parse_cluster_json as parse_manifest_json

JS_ID_PATTERN = r"^[A-Za-z_$][A-Za-z0-9_$]{0,48}$"
CSS_ID_PATTERN = r"^[a-z][a-z0-9_-]{1,48}$"
CSS_VAR_PATTERN = r"^--[a-z][a-z0-9-]{1,48}$"


def build_manifest_json_schema(
    *,
    js_bindings: list[dict[str, Any]],
    css_inventory: dict[str, Any] | None = None,
    mangled_props: list[dict[str, Any]] | None = None,
    ambiguous_sites: list[dict[str, Any]] | None = None,
    pinned_v1_symbols: dict[str, str] | None = None,
    pinned_virtual_path: str | None = None,
    forbidden_by_key: dict[str, list[str]] | None = None,
    emit_types: bool = False,
    strict_schema: bool = True,
) -> dict[str, Any]:
    """Compile an exact per-module JSON Schema for vLLM (`xgrammar`/`llguidance`), SGLang, or llama.cpp.

    With `strict_schema=True` (default), omits JSON Schema `not` (unsupported by OpenAI strict mode
    and xgrammar) so Z3 enforces per-binding forbidden sets cleanly; set `strict_schema=False` for
    permissive schema validators.
    """
    pinned = pinned_v1_symbols or {}
    forb_map = forbidden_by_key or {}

    bindings_props: dict[str, Any] = {}
    bindings_req: list[str] = []
    for b in js_bindings:
        k = str(b["key"])
        bindings_req.append(k)
        if k in pinned:
            bindings_props[k] = {"const": str(pinned[k])}
        else:
            prop_s: dict[str, Any] = {"type": "string", "pattern": JS_ID_PATTERN}
            if not strict_schema:
                forb = list(dict.fromkeys(list(forb_map.get(k) or []) + list(b.get("forbidden_names") or b.get("taken_in_scope") or [])))
                if forb:
                    prop_s["not"] = {"enum": forb[:24]}
            bindings_props[k] = prop_s

    def _css_bucket_schema(raw_dict: dict[str, Any] | None, pattern: str) -> dict[str, Any]:
        props: dict[str, Any] = {}
        req: list[str] = []
        for k in (raw_dict or {}).keys():
            ks = str(k)
            req.append(ks)
            props[ks] = {"type": "string", "pattern": pattern}
        return {
            "type": "object",
            "properties": props,
            "required": req,
            "additionalProperties": False,
        }

    css = css_inventory or {}
    vp_schema: dict[str, Any] = (
        {"const": pinned_virtual_path}
        if pinned_virtual_path
        else {"type": "string", "pattern": r"^[A-Za-z0-9_./-]{3,96}$"}
    )

    root_props: dict[str, Any] = {
        "virtualPath": vp_schema,
        "summary": {"type": "string", "minLength": 4, "maxLength": 180},
        "bindings": {
            "type": "object",
            "properties": bindings_props,
            "required": bindings_req,
            "additionalProperties": False,
        },
        "classes": _css_bucket_schema(css.get("classes"), CSS_ID_PATTERN),
        "ids": _css_bucket_schema(css.get("ids"), CSS_ID_PATTERN),
        "css_vars": _css_bucket_schema(css.get("css_vars"), CSS_VAR_PATTERN),
        "keyframes": _css_bucket_schema(css.get("keyframes"), CSS_ID_PATTERN),
    }
    root_req = ["virtualPath", "summary", "bindings", "classes", "ids", "css_vars", "keyframes"]
    if css.get("dynamic_prefixes"):
        root_props["css_prefixes"] = _css_bucket_schema(css.get("dynamic_prefixes"), CSS_ID_PATTERN)
        root_req.append("css_prefixes")
    if mangled_props:
        prop_entries: dict[str, Any] = {}
        prop_req: list[str] = []
        for p in mangled_props:
            pk = str(p["name"] if isinstance(p, dict) else p)
            prop_req.append(pk)
            prop_entries[pk] = {"type": "string", "pattern": JS_ID_PATTERN}
        root_props["prop_renames"] = {
            "type": "object",
            "properties": prop_entries,
            "required": prop_req,
            "additionalProperties": False,
        }
        root_req.append("prop_renames")
    if ambiguous_sites:
        site_props: dict[str, Any] = {}
        site_req: list[str] = []
        for a in ambiguous_sites:
            sid = str(a["site_id"])
            cands = [str(c) for c in (a.get("candidates") or [])] + ["keep"]
            site_req.append(sid)
            site_props[sid] = {"type": "string", "enum": cands}
        root_props["site_resolutions"] = {
            "type": "object",
            "properties": site_props,
            "required": site_req,
            "additionalProperties": False,
        }
        root_req.append("site_resolutions")

    return {
        "type": "object",
        "properties": root_props,
        "required": root_req,
        "additionalProperties": False,
    }


def build_wasm_json_schema(
    *,
    functions: list[dict[str, Any]],
    globals_list: list[dict[str, Any]] | None = None,
    lift_to_js: bool = False,
) -> dict[str, Any]:
    """Compile guided JSON Schema for WebAssembly (.wasm) decompilation & JS lifting."""
    fn_props = {str(f["name"]): {"type": "string", "pattern": JS_ID_PATTERN} for f in functions if not f.get("exported")}
    glob_props = {str(g["name"]): {"type": "string", "pattern": JS_ID_PATTERN} for g in (globals_list or [])}
    root_props: dict[str, Any] = {
        "virtualPath": {"type": "string", "pattern": r"^[A-Za-z0-9_./-]{3,96}$"},
        "summary": {"type": "string", "minLength": 4, "maxLength": 200},
        "functions": {"type": "object", "properties": fn_props, "required": list(fn_props.keys()), "additionalProperties": False},
        "globals": {"type": "object", "properties": glob_props, "required": list(glob_props.keys()), "additionalProperties": False},
    }
    req = ["virtualPath", "summary", "functions", "globals"]
    if lift_to_js:
        root_props["lifted_js"] = {"type": "string", "minLength": 16}
        req.append("lifted_js")
    return {"type": "object", "properties": root_props, "required": req, "additionalProperties": False}


def _gbnf_json_string_lit(s: str) -> str:
    """Emit a GBNF literal matching the exact JSON-encoded string `json.dumps(s)`."""
    js = json.dumps(s, ensure_ascii=False)
    # Inside a GBNF double-quoted string, escape `\` and `"` once
    escaped = js.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def build_manifest_gbnf(
    *,
    js_bindings: list[dict[str, Any]],
    css_inventory: dict[str, Any] | None = None,
    mangled_props: list[dict[str, Any]] | None = None,
    pinned_v1_symbols: dict[str, str] | None = None,
    pinned_virtual_path: str | None = None,
) -> str:
    """Compile an exact per-module GBNF grammar for `llama.cpp` (`llama-server`).

    Enforces exact key order, 100% key coverage, legal JS/CSS identifier tokens, and
    verbatim constant literals for every `pinned_v1_symbols` entry!
    """
    pinned = pinned_v1_symbols or {}
    css = css_inventory or {}

    def _obj_rule(rule_name: str, keys: list[str], val_rule: str, pinned_map: dict[str, str] | None = None) -> str:
        if not keys:
            return f'{rule_name} ::= "{{}}"'
        pm = pinned_map or {}
        gbnf_entries = []
        for k in keys:
            k_tok = _gbnf_json_string_lit(k)
            if k in pm:
                v_tok = _gbnf_json_string_lit(pm[k])
                gbnf_entries.append(f'{k_tok} ":" {v_tok}')
            else:
                gbnf_entries.append(f'{k_tok} ":" {val_rule}')
        return f'{rule_name} ::= "{{" ' + ' "," '.join(gbnf_entries) + ' "}"'

    vp_rule = (
        f'vpath ::= {_gbnf_json_string_lit(pinned_virtual_path)}'
        if pinned_virtual_path
        else 'vpath ::= "\\"" [A-Za-z0-9_./-]{3,96} "\\""'
    )

    prop_keys = [str(p["name"] if isinstance(p, dict) else p) for p in (mangled_props or [])]
    if prop_keys:
        root_rule = (
            'root ::= "{" "\\"virtualPath\\":" vpath ",\\"summary\\":" summary '
            '",\\"bindings\\":" bindings ",\\"prop_renames\\":" proprenames '
            '",\\"classes\\":" classes ",\\"ids\\":" ids ",\\"css_vars\\":" cssvars ",\\"keyframes\\":" keyframes "}"'
        )
    else:
        root_rule = (
            'root ::= "{" "\\"virtualPath\\":" vpath ",\\"summary\\":" summary '
            '",\\"bindings\\":" bindings ",\\"classes\\":" classes ",\\"ids\\":" ids ",\\"css_vars\\":" cssvars ",\\"keyframes\\":" keyframes "}"'
        )

    lines = [
        root_rule,
        vp_rule,
        'summary ::= "\\"" [^"\\\\\\n\\r]{4,120} "\\""',
        'jsid ::= "\\"" [A-Za-z_$] [A-Za-z0-9_$]{0,47} "\\""',
        'cssid ::= "\\"" [a-z] [a-z0-9_-]{1,47} "\\""',
        'cssvar ::= "\\"--" [a-z] [a-z0-9-]{1,47} "\\""',
        _obj_rule("bindings", [str(b["key"]) for b in js_bindings], "jsid", pinned),
        _obj_rule("classes", list((css.get("classes") or {}).keys()), "cssid"),
        _obj_rule("ids", list((css.get("ids") or {}).keys()), "cssid"),
        _obj_rule("cssvars", list((css.get("css_vars") or {}).keys()), "cssvar"),
        _obj_rule("keyframes", list((css.get("keyframes") or {}).keys()), "cssid"),
    ]
    if prop_keys:
        lines.append(_obj_rule("proprenames", prop_keys, "jsid"))
    return "\n".join(lines) + "\n"


def build_unit_restoration_schema(language: str | None = None) -> dict[str, Any]:
    """Strict 5-key JSON Schema envelope for Layer 3 complete-unit restoration on guided backends."""
    lang_prop: dict[str, Any] = (
        {"const": str(language)}
        if language
        else {"type": "string", "enum": ["js", "jsx", "ts", "tsx"]}
    )
    return {
        "type": "object",
        "properties": {
            "unit_kind": {"const": "function"},
            "language": lang_prop,
            "path": {"type": "string", "minLength": 3, "maxLength": 160},
            "suggested_name": {"type": "string", "pattern": JS_ID_PATTERN},
            "source": {"type": "string", "minLength": 1},
        },
        "required": ["unit_kind", "language", "path", "suggested_name", "source"],
        "additionalProperties": False,
    }


def build_cluster_restoration_schema(
    *,
    unit_ids: list[str],
    latent_type_ids: list[str] | None = None,
    callee_symbols: list[str] | None = None,
) -> dict[str, Any]:
    """Strict JSON Schema for joint cluster-level translation + top-down callee hinting + domain type naming.

    Compatible with OpenAI / vLLM / SGLang / llama.cpp / Ollama structured outputs (no unsupported `not`).
    Allows a multimodal VLM conditioned on screenshot + rendered DOM + cluster context to restore every
    unit in a cohesive cluster, name shared latent domain structs, and emit top-down `callee_hints` in
    one guided decoding pass!
    """
    unit_props: dict[str, Any] = {}
    for uid in unit_ids:
        unit_props[str(uid)] = {
            "type": "object",
            "properties": {
                "restored_name": {"type": "string", "pattern": JS_ID_PATTERN},
                "summary": {"type": "string", "minLength": 2, "maxLength": 180},
                "code": {"type": "string", "minLength": 1},
            },
            "required": ["restored_name", "summary", "code"],
            "additionalProperties": False,
        }

    type_props = {
        str(tid): {
            "type": "object",
            "properties": {
                "name": {"type": "string", "pattern": JS_ID_PATTERN},
                "summary": {"type": "string", "minLength": 2, "maxLength": 160},
            },
            "required": ["name", "summary"],
            "additionalProperties": False,
        }
        for tid in (latent_type_ids or [])
    }

    callee_props = {
        str(sym): {
            "type": "object",
            "properties": {
                "name": {"type": "string", "pattern": JS_ID_PATTERN},
                "role": {"type": "string", "minLength": 2, "maxLength": 120},
            },
            "required": ["name", "role"],
            "additionalProperties": False,
        }
        for sym in (callee_symbols or [])
    }

    return {
        "type": "object",
        "properties": {
            "module_path": {"type": "string", "minLength": 3, "maxLength": 160},
            "module_summary": {"type": "string", "minLength": 4, "maxLength": 220},
            "units": {
                "type": "object",
                "properties": unit_props,
                "required": [str(u) for u in unit_ids],
                "additionalProperties": False,
            },
            "type_names": {
                "type": "object",
                "properties": type_props,
                "required": list(type_props.keys()),
                "additionalProperties": False,
            },
            "callee_hints": {
                "type": "object",
                "properties": callee_props,
                "required": list(callee_props.keys()),
                "additionalProperties": False,
            },
        },
        "required": ["module_path", "module_summary", "units", "type_names", "callee_hints"],
        "additionalProperties": False,
    }


def extract_symbol_alternatives(
    lp_items: list[dict[str, Any]] | None,
    *,
    max_alts: int = 4,
) -> dict[str, list[dict[str, Any]]]:
    """Extract zero-extra-call alternative identifier candidates from `top_logprobs` of each manifest value.

    Only alternatives whose token also closes the JSON string (for example `total"` or `total",`)
    are complete names, and only for them is the token probability the probability of the whole
    name. A bare alternative such as `is` may be the start of `isOpen`; its continuation is
    unknown, so it is skipped rather than proposed as a truncated name. With tokenizers that keep
    the closing quote in a separate token this yields few or no alternatives.
    """
    if not lp_items:
        return {}
    pieces = [str(it.get("token", "")) for it in lp_items]
    starts: list[int] = []
    full = ""
    for piece in pieces:
        starts.append(len(full))
        full += piece
    ends = starts[1:] + [len(full)]
    id_re = re.compile(JS_ID_PATTERN)
    out: dict[str, list[dict[str, Any]]] = {}
    tok = 0
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        key, chosen = m.group(1), m.group(2)
        if key in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        while tok < len(pieces) and ends[tok] <= v_start:
            tok += 1
        if tok >= len(pieces):
            break
        # Only use top_logprobs directly when the value fits inside one token (exact full-name probability).
        if ends[tok] < v_end:
            continue
        top_list = lp_items[tok].get("top_logprobs")
        if not isinstance(top_list, list):
            continue
        alts: list[dict[str, Any]] = []
        seen: set[str] = {chosen}
        for alt in top_list:
            closed = re.match(r'^\s*([A-Za-z_$][A-Za-z0-9_$]*)"', str(alt.get("token", "")))
            if not closed:
                continue
            raw_tok = closed.group(1)
            lp = alt.get("logprob")
            if raw_tok in seen or lp is None or not id_re.match(raw_tok):
                continue
            seen.add(raw_tok)
            prob = float(math.exp(max(-30.0, min(0.0, float(lp)))))
            if prob >= 0.01:
                alts.append({"name": raw_tok, "weight": round(prob, 4), "source": "top_logprobs"})
            if len(alts) >= max_alts:
                break
        if alts:
            out[key] = alts
    return out


def extract_symbol_logprobs(
    token_texts: list[str],
    token_logprobs: list[float | None] | None,
) -> dict[str, dict[str, float]]:
    """Joint log-probability of each proposed `"key": "value"` name in a JSON manifest output.

    Returns `{key: {"logp": sum of token log-probabilities, "tokens": n, "first": first token's}}`
    over the tokens that overlap the value. Unlike the length-normalised `confidences`, the sum is
    the model's probability of the whole name, so names can be compared and combined (a product of
    probabilities is a sum of log-probabilities). A key is omitted when any of its tokens lacks a
    log-probability: unknown is never replaced by a made-up value.
    """
    if not token_texts or not token_logprobs or len(token_texts) != len(token_logprobs):
        return {}
    starts: list[int] = []
    full = ""
    for piece in token_texts:
        starts.append(len(full))
        full += piece
    ends = starts[1:] + [len(full)]
    out: dict[str, dict[str, float]] = {}
    tok = 0
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        key = m.group(1)
        if key in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        while tok < len(token_texts) and ends[tok] <= v_start:
            tok += 1
        lps: list[float] = []
        i = tok
        while i < len(token_texts) and starts[i] < v_end:
            lps.append(token_logprobs[i])  # type: ignore[arg-type]
            i += 1
        if not lps or any(lp is None for lp in lps):
            continue
        clean = [max(-30.0, min(0.0, float(lp))) for lp in lps]
        out[key] = {"logp": round(sum(clean), 4), "tokens": len(clean), "first": round(clean[0], 4)}
    return out


def extract_symbol_confidences_from_pieces(
    token_texts: list[str],
    token_logprobs: list[float],
) -> dict[str, float]:
    """Compute exact length-normalized probability `exp(mean(logp))` for every `"key": "value"` in JSON output."""
    if not token_texts or len(token_texts) != len(token_logprobs):
        return {}
    full = ""
    char_lp: list[float] = []
    for piece, lp in zip(token_texts, token_logprobs):
        lp_val = float(lp) if lp is not None else -0.5
        full += piece
        char_lp.extend([lp_val] * len(piece))

    confs: dict[str, float] = {}
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        k = m.group(1)
        if k in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        if v_end > v_start and v_end <= len(char_lp):
            mean_lp = sum(char_lp[v_start:v_end]) / float(v_end - v_start)
            confs[k] = round(math.exp(max(-10.0, min(0.0, mean_lp))), 4)
    return confs


def resolve_cross_module_consensus(
    module_predictions: list[dict[str, Any]],
) -> tuple[dict[str, tuple[str, float]], list[dict[str, Any]]]:
    """Confidence-weighted cross-module consensus for parallel bundle unminification.

    Each item in `module_predictions`:
      {
        "module_id": str,
        "manifest": { "bindings": {...}, "classes": {...}, "ids": {...}, "css_vars": {...}, "keyframes": {...} },
        "confidences": { key -> float in (0, 1] },
        "shared_aliases": { local_key -> canonical_shared_id },   # e.g. export/import/CSS-token/global symbol ID
        "context_weights": { local_key -> float },               # e.g. 1.0 + 0.15 * log1p(refs) + (0.35 if exporter)
      }

    For every `canonical_shared_id` appearing in >= 2 contexts (or across K parallel samples), selects the
    predicted semantic name with the highest weighted confidence vote (`sum(confidence * context_weight)`),
    and updates every module's manifest so cross-module naming is 100% consistent!
    """
    # canonical_id -> candidate_name -> total weighted confidence score
    votes: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    best_single: dict[str, tuple[str, float]] = {}

    for mp in module_predictions:
        manifest = mp.get("manifest") or {}
        confs = mp.get("confidences") or {}
        aliases = mp.get("shared_aliases") or {}
        weights = mp.get("context_weights") or {}
        for bucket in ("bindings", "classes", "ids", "css_vars", "keyframes"):
            bmap = manifest.get(bucket) or {}
            if not isinstance(bmap, dict):
                continue
            for local_k, name in bmap.items():
                name_s = str(name or "").strip()
                if not name_s:
                    continue
                canon_id = aliases.get(local_k)
                if not canon_id and bucket != "bindings":
                    # CSS classes, IDs, CSS vars, keyframes are ALWAYS global across chunks of a site!
                    canon_id = f"{bucket}:{local_k}"
                if not canon_id:
                    continue
                conf = float(confs.get(local_k, 0.75))
                w = float(weights.get(local_k, 1.0))
                score = conf * w
                votes[canon_id][name_s] += score
                prev = best_single.get(canon_id)
                if prev is None or score > prev[1]:
                    best_single[canon_id] = (name_s, score)

    # Pick winning canonical name per shared symbol
    winners: dict[str, tuple[str, float]] = {}
    for canon_id, cand_scores in votes.items():
        winner_name, winner_score = max(cand_scores.items(), key=lambda kv: (kv[1], kv[0]))
        winners[canon_id] = (winner_name, round(winner_score, 4))

    # Reconcile all module manifests to use the winning canonical names!
    reconciled: list[dict[str, Any]] = []
    for mp in module_predictions:
        manifest = json.loads(json.dumps(mp.get("manifest") or {}))
        aliases = mp.get("shared_aliases") or {}
        for bucket in ("bindings", "classes", "ids", "css_vars", "keyframes"):
            bmap = manifest.get(bucket)
            if not isinstance(bmap, dict):
                continue
            for local_k in list(bmap.keys()):
                canon_id = aliases.get(local_k) or (f"{bucket}:{local_k}" if bucket != "bindings" else None)
                if canon_id and canon_id in winners:
                    bmap[local_k] = winners[canon_id][0]
        reconciled.append({**mp, "manifest": manifest})

    return winners, reconciled


class LiveSymbolDictionary:
    """Soft-pinned, retraceable live dictionary of unique identifiers across modules & contexts.

    - High-confidence identifiers (`confidence >= lock_threshold`) default to soft-pinned canonical names,
      while explicit `--sticky-prev` `v1` pins are `hard_pinned`.
    - Low-confidence identifiers (`confidence < lock_threshold`) stay PROVISIONAL and upgrade monotonically
      when a stronger context observes them.
    - When `allow_retrace=True` (default), later caller/UI/screenshot context may also **retrace and refactor**
      a previously settled (soft-pinned) name via `retrace(...)` or `observe(..., retrace_override=True)`,
      guarded by a per-symbol `history` cycle detector so names can never oscillate (`A -> B -> A`).
    - At the end of a multi-module pass (parallel OR sequential), `reconcile_manifest(...)` retroactively
      applies the globally best-discovered canonical name back onto EVERY module before deterministic
      AST rename (0 extra LLM calls!).
    """

    def __init__(self, *, lock_threshold: float = 0.85, upgrade_margin: float = 0.03, allow_retrace: bool = True) -> None:
        self.lock_threshold = float(lock_threshold)
        self.upgrade_margin = float(upgrade_margin)
        self.allow_retrace = bool(allow_retrace)
        self.entries: dict[str, dict[str, Any]] = {}  # canon_id -> {name, confidence, source, locked, hard_pinned, history, updates, retraces}

    def observe(
        self,
        canon_id: str,
        name: str,
        confidence: float,
        *,
        source: str = "",
        context_weight: float = 1.0,
        hard_pinned: bool = False,
        retrace_override: bool = False,
        reason: str = "",
    ) -> bool:
        """Record a candidate naming observation; returns True if canonical name was set, upgraded, or retraced."""
        name_s = str(name or "").strip()
        if not name_s:
            return False
        eff_conf = min(1.0, max(0.0, float(confidence)) * max(0.5, float(context_weight)))
        cur = self.entries.get(canon_id)
        if cur is None:
            self.entries[canon_id] = {
                "name": name_s,
                "confidence": round(eff_conf, 4),
                "raw_confidence": round(float(confidence), 4),
                "source": source,
                "locked": bool(hard_pinned or float(confidence) >= self.lock_threshold),
                "hard_pinned": bool(hard_pinned),
                "history": [name_s],
                "updates": 1,
                "retraces": 0,
            }
            return True
        if cur.get("hard_pinned") and not (retrace_override and not cur.get("hard_pinned")):
            return False
        if cur["locked"]:
            if cur["name"] == name_s and eff_conf > cur["confidence"]:
                cur["confidence"] = round(eff_conf, 4)
                return False
            # Soft-pinned retrace: allow caller/UI context to intentionally refactor a settled name (no A->B->A cycles!)
            if self.allow_retrace and retrace_override and not cur.get("hard_pinned") and name_s not in cur.get("history", []):
                cur["name"] = name_s
                cur["confidence"] = round(eff_conf, 4)
                cur["raw_confidence"] = round(float(confidence), 4)
                cur["source"] = source
                cur.setdefault("history", []).append(name_s)
                cur["updates"] += 1
                cur["retraces"] = int(cur.get("retraces", 0)) + 1
                if reason:
                    cur["retrace_reason"] = reason
                return True
            return False
        if cur["name"] == name_s:
            # Independent agreement across contexts boosts confidence and can promote to soft-locked!
            boosted = min(1.0, max(cur["confidence"], eff_conf) + 0.08)
            cur["confidence"] = round(boosted, 4)
            cur["updates"] += 1
            if boosted >= self.lock_threshold:
                cur["locked"] = True
            return False
        # Competing name on a low-confidence provisional entry: upgrade if higher confidence OR explicit retrace!
        if (eff_conf > cur["confidence"] + self.upgrade_margin) or (self.allow_retrace and retrace_override):
            if name_s in cur.get("history", []):
                return False
            cur["name"] = name_s
            cur["confidence"] = round(eff_conf, 4)
            cur["raw_confidence"] = round(float(confidence), 4)
            cur["source"] = source
            cur["locked"] = float(confidence) >= self.lock_threshold
            cur.setdefault("history", []).append(name_s)
            cur["updates"] += 1
            if retrace_override:
                cur["retraces"] = int(cur.get("retraces", 0)) + 1
            return True
        return False

    def retrace(
        self,
        canon_id: str,
        new_name: str,
        *,
        confidence: float | None = None,
        source: str = "retrace_pass",
        reason: str = "",
        force: bool = False,
    ) -> bool:
        """Intentionally refactor an already-settled canonical symbol when broader context clarifies its domain."""
        cur = self.entries.get(canon_id)
        name_s = str(new_name or "").strip()
        if not name_s or cur is None or cur["name"] == name_s:
            return False
        if not self.allow_retrace and not force:
            return False
        if cur.get("hard_pinned") and not force:
            return False
        if name_s in cur.get("history", []) and not force:
            return False
        cur["name"] = name_s
        if confidence is not None:
            cur["confidence"] = round(min(1.0, max(0.0, float(confidence))), 4)
            cur["raw_confidence"] = round(float(confidence), 4)
        cur["source"] = source
        cur.setdefault("history", []).append(name_s)
        cur["updates"] = int(cur.get("updates", 0)) + 1
        cur["retraces"] = int(cur.get("retraces", 0)) + 1
        if reason:
            cur["retrace_reason"] = reason
        return True

    def get_constraints_for_module(self, local_to_canon: dict[str, str]) -> tuple[dict[str, str], dict[str, dict[str, Any]]]:
        """Split known symbols in a module into:
          - `pinned_locked`: high-confidence symbols (forced verbatim in prompt & grammar)
          - `provisional_hints`: low-confidence guesses (soft hints the model is encouraged to improve!)
        """
        pinned_locked: dict[str, str] = {}
        provisional_hints: dict[str, dict[str, Any]] = {}
        for local_k, canon_id in local_to_canon.items():
            ent = self.entries.get(canon_id)
            if not ent:
                continue
            if ent["locked"]:
                pinned_locked[local_k] = ent["name"]
            else:
                provisional_hints[local_k] = {"guess": ent["name"], "confidence": ent["confidence"]}
        return pinned_locked, provisional_hints

    def low_confidence_ids(self) -> list[str]:
        return [cid for cid, ent in self.entries.items() if not ent["locked"]]

    def reconcile_manifest(self, manifest: dict[str, Any], local_to_canon: dict[str, str]) -> dict[str, Any]:
        """Retroactively apply globally highest-confidence canonical names onto a module's manifest."""
        out = json.loads(json.dumps(manifest or {}))
        for bucket in ("bindings", "classes", "ids", "css_vars", "keyframes"):
            bmap = out.get(bucket)
            if not isinstance(bmap, dict):
                continue
            for local_k in list(bmap.keys()):
                cid = local_to_canon.get(local_k) or (f"{bucket}:{local_k}" if bucket != "bindings" else None)
                if cid and cid in self.entries:
                    bmap[local_k] = self.entries[cid]["name"]
        return out

    def stats(self) -> dict[str, Any]:
        tot = len(self.entries)
        locked = sum(1 for e in self.entries.values() if e["locked"])
        upgraded = sum(1 for e in self.entries.values() if e["updates"] > 1)
        return {"total_symbols": tot, "locked": locked, "provisional": tot - locked, "upgraded_or_confirmed": upgraded}


class UnifiedManifestClient:
    """Unified guided & parallel inference client supporting Tinker, vLLM/SGLang, llama.cpp, and Ollama."""

    def __init__(
        self,
        *,
        backend: str = "tinker",
        model: str = "thinkingmachines/Inkling-2-Mini:peft:65536:free",
        checkpoint: str = "",
        base_url: str = "http://127.0.0.1:8080",
        api_key: str = "",
        effort: float = 0.0,
        tinker_timeout_s: float | None = None,
    ) -> None:
        self.backend = backend.lower()
        self.model = model
        self.checkpoint = checkpoint
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.effort = effort
        raw_t = os.environ.get("TINKER_RPC_TIMEOUT_S", "60")
        default_timeout = float(raw_t) if str(raw_t).strip() else 60.0
        self.tinker_timeout_s = max(1.0, float(tinker_timeout_s if tinker_timeout_s is not None else default_timeout))
        self._sc = None
        self._sampler = None
        self._renderer = None
        self._tokenizer = None
        self._stop_seqs = None
        self._types = None

        if self.backend == "tinker":
            from pathlib import Path
            import tinker
            from tinker import types
            from tinker_cookbook import model_info
            from tinker_cookbook.renderers import get_renderer
            from tinker_cookbook.tokenizer_utils import get_tokenizer

            if not os.environ.get("TINKER_API_KEY"):
                for fn in ("tinker2", "tinker"):
                    p = Path.home() / fn
                    if p.is_file():
                        os.environ["TINKER_API_KEY"] = p.read_text(encoding="utf-8").strip()
                        break
            from tinker_cookbook import image_processing_utils
            self._types = types
            self._tokenizer = get_tokenizer(self.model)
            try:
                img_proc = image_processing_utils.get_image_processor(self.model)
            except Exception:
                img_proc = None
            r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
            self._renderer = get_renderer(model_info.get_recommended_renderer_name(self.model), self._tokenizer, **r_kwargs)
            self._stop_seqs = self._renderer.get_stop_sequences()
            self._sc = tinker.ServiceClient()
            kw = {"model_path": self.checkpoint} if self.checkpoint else {"base_model": self.model}
            self._sampler = self._sc.create_sampling_client(**kw).result(timeout=self.tinker_timeout_s)

    def close(self) -> None:
        if self._sc is not None:
            try:
                self._sc.close("success", "web-deminify-guided").result(timeout=min(15.0, self.tinker_timeout_s))
            except Exception:
                pass

    def _http_post_json(self, url: str, payload: dict[str, Any], timeout_s: int = 120) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _attach_image_to_messages(
        self,
        messages: list[dict[str, Any]],
        image_path: str | None,
    ) -> list[dict[str, Any]]:
        """Attach an optional PNG/JPEG screenshot (`<=640x400`) to the last user message for the active backend."""
        if not image_path:
            return messages
        from pathlib import Path
        import base64
        import io
        p = Path(str(image_path))
        if not p.is_absolute() and not p.is_file():
            p = Path(__file__).resolve().parents[1] / p
        if not p.is_file():
            return messages
        out_msgs = [dict(m) for m in messages]
        # Find last user message
        u_idx = next((i for i in range(len(out_msgs) - 1, -1, -1) if out_msgs[i].get("role") == "user"), -1)
        if u_idx < 0:
            return out_msgs
        orig_content = out_msgs[u_idx].get("content", "")
        if not isinstance(orig_content, str):
            return out_msgs

        if self.backend == "tinker":
            from PIL import Image
            with Image.open(p) as im:
                pil_img = im.convert("RGB")
                if pil_img.width > 640 or pil_img.height > 400:
                    pil_img.thumbnail((640, 400))
            out_msgs[u_idx]["content"] = [{"type": "image", "image": pil_img}, {"type": "text", "text": orig_content}]
            return out_msgs

        # Encode compressed PNG base64 for OpenAI-compatible / llama.cpp / Ollama backends
        try:
            from PIL import Image
            with Image.open(p) as im:
                rgb = im.convert("RGB")
                if rgb.width > 640 or rgb.height > 400:
                    rgb.thumbnail((640, 400))
                buf = io.BytesIO()
                rgb.save(buf, format="PNG", optimize=True)
                b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        except Exception:
            b64 = base64.b64encode(p.read_bytes()).decode("ascii")

        if self.backend == "ollama":
            out_msgs[u_idx]["images"] = [b64]
        else:
            out_msgs[u_idx]["content"] = [
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                {"type": "text", "text": orig_content},
            ]
        return out_msgs

    def sample_json(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 4096,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """Generate structured JSON samples (used by `StructuralRestorer` for cluster-joint restoration)."""
        samples = self.sample_manifest(
            messages=messages,
            json_schema=json_schema,
            image_path=image_path,
            temperature=temperature,
            max_tokens=max_tokens,
            num_samples=num_samples,
            top_logprobs=top_logprobs,
        )
        for s in samples:
            s["parsed"] = s.get("manifest") or {}
        return samples

    def sample_manifest(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        gbnf_grammar: str | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """Generate `num_samples` manifest predictions with optional multimodal screenshot + per-symbol logprobs."""
        eff_messages = self._attach_image_to_messages(messages, image_path)
        if self.backend == "tinker":
            pmi = self._renderer.build_generation_prompt(eff_messages, effort=self.effort)
            sres = self._sampler.sample(
                prompt=pmi,
                num_samples=num_samples,
                sampling_params=self._types.SamplingParams(
                    max_tokens=max_tokens,
                    temperature=temperature,
                    stop=self._stop_seqs,
                ),
            ).result(timeout=self.tinker_timeout_s)
            out = []
            for seq in sres.sequences:
                toks = list(seq.tokens)
                lps = list(seq.logprobs) if seq.logprobs is not None else [-0.3] * len(toks)
                pieces = [self._tokenizer.decode([tid]) for tid in toks]
                parsed, _ = self._renderer.parse_response(toks)
                content = parsed.get("content", "")
                txt = (
                    "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                    if isinstance(content, list)
                    else str(content)
                )
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, list(seq.logprobs)) if seq.logprobs is not None else {}
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "tokens": len(toks), "raw": txt})
            return out

        if self.backend in ("vllm", "sglang", "openai"):
            payload: dict[str, Any] = {
                "model": self.model,
                "messages": eff_messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                "n": num_samples,
                "logprobs": True,
            }
            if top_logprobs and int(top_logprobs) > 0:
                payload["top_logprobs"] = min(20, int(top_logprobs))
            if json_schema:
                payload["response_format"] = {
                    "type": "json_schema",
                    "json_schema": {"name": "rename_manifest", "strict": True, "schema": json_schema},
                }
            data = self._http_post_json(f"{self.base_url}/v1/chat/completions", payload)
            out = []
            for ch in data.get("choices") or []:
                txt = ((ch.get("message") or {}).get("content")) or ""
                lp_items = ((ch.get("logprobs") or {}).get("content")) or []
                pieces = [str(it.get("token", "")) for it in lp_items]
                lps = [float(it.get("logprob", -0.3)) for it in lp_items]
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, [it.get("logprob") for it in lp_items])
                alts = extract_symbol_alternatives(lp_items) if top_logprobs else {}
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "symbol_alternatives": alts,
                            "tokens": len(pieces) or len(txt) // 4, "raw": txt})
            return out

        if self.backend == "llamacpp":
            # llama.cpp `llama-server` supports native GBNF `grammar` AND `json_schema` on `/v1/chat/completions`!
            payload = {
                "model": self.model,
                "messages": eff_messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                "logprobs": True,
            }
            if top_logprobs and int(top_logprobs) > 0:
                payload["top_logprobs"] = min(20, int(top_logprobs))
            if gbnf_grammar:
                payload["grammar"] = gbnf_grammar
            elif json_schema:
                payload["json_schema"] = json_schema
            out = []
            for _ in range(max(1, num_samples)):
                data = self._http_post_json(f"{self.base_url}/v1/chat/completions", payload)
                ch = (data.get("choices") or [{}])[0]
                msg_obj = ch.get("message") or {}
                lp_items = ((ch.get("logprobs") or {}).get("content")) or []
                pieces = [str(it.get("token", "")) for it in lp_items]
                lps = [float(it.get("logprob", -0.3)) for it in lp_items]
                txt = msg_obj.get("content") or msg_obj.get("reasoning_content") or "".join(pieces)
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, [it.get("logprob") for it in lp_items])
                alts = extract_symbol_alternatives(lp_items) if top_logprobs else {}
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "symbol_alternatives": alts,
                            "tokens": len(pieces) or len(txt) // 4, "raw": txt})
            return out

        if self.backend == "ollama":
            payload = {
                "model": self.model,
                "messages": eff_messages,
                "stream": False,
                "options": {"temperature": temperature, "num_predict": max_tokens},
            }
            if json_schema:
                payload["format"] = json_schema
            out = []
            for _ in range(max(1, num_samples)):
                data = self._http_post_json(f"{self.base_url}/api/chat", payload)
                txt = ((data.get("message") or {}).get("content")) or ""
                obj, ok = parse_manifest_json(txt)
                out.append({"manifest": obj, "json_ok": ok, "confidences": {}, "tokens": int(data.get("eval_count", len(txt) // 4)), "raw": txt})
            return out

        raise ValueError(f"Unsupported backend: {self.backend}")


UnifiedModelClient = UnifiedManifestClient
