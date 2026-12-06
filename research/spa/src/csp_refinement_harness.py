#!/usr/bin/env python3
"""Unified 4-Stage Multimodal Subtree-Locked CSP & Iterative Refinement Harness (Web-Deminify v10).

Unifies every verification, constraint-solving, and multimodal conditioning primitive into one
production-grade orchestrator:

  0. Always-On Multimodal App Context Header (`AppContextHeader`):
       - Live `640x400` PNG screenshot (`ImageChunk` / base64 PNG across all 4 backends)
       - Compact rendered DOM / AXTree / Closed Shadow DOM / Canvas2D / WebGL / API schema summary
       Passed to EVERY stage so the model always knows what kind of application it is naming.

  1. Stage 1 — Initial Wave / Scope-Clustered Proposal (Top-K + Logprobs):
       - Scope-clustered 38-binding slices with `1-hop_imported_signatures`, `ambiguous_sites`,
         `mangled_props`, `css_inventory` (including CSS-in-JS / Closed Shadow DOM / `css_prefixes`),
         guided JSON Schema / GBNF, and `--z3-topk K` parallel candidate sampling.

  2. Stage 2 — Collision resolution (no model calls):
       - Picks one name per symbol so that no two symbols that share a scope (or an ancestor that
         would capture) receive the same name. With `solver="z3"` it maximises the joint
         likelihood of the assignment (sum of log-probabilities) via `z3.Optimize()`; with
         `solver="greedy"` it assigns the most confident symbols first. The result records how
         many symbols were coupled by a conflict and how many Z3 named differently from greedy.
         At top-1 most symbols have one candidate, so this stage is mostly collision tie-breaking.

  3. Stage 3 — LLM repair and re-prompting (each step costs model calls; off unless requested):
       - Static verification (`verify-formal` + `verify-incremental` + optional runtime parity).
       - Repair rounds (`repair_rounds`): re-prompt the model with the collisions, the static
         check's unsatisfied clauses and the solver's mechanical fallbacks, and keep the result
         only when the checks do not regress.
       - Re-request (`refine`): re-prompt the model for the least confident names (a rank-based
         share, not an absolute threshold, because the confidences are not calibrated) with the
         more confident names as context; keep a new name only when its joint probability in the
         new answer beats the old name's and the checks do not regress. The two probabilities
         come from different prompts, so this acceptance test is a heuristic; measure it before
         enabling it by default.
       - Retrace rounds (`retrace_rounds`): optional whole-manifest re-prompting, same gate.

Confidence: a name's confidence is its joint probability under the model, exp(sum of the
log-probabilities of its tokens). A name whose tokens carry no log-probabilities has unknown
confidence (`None`), never a made-up default.
"""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import re
from typing import Any

from guided_inference import (
    LiveSymbolDictionary,
    UnifiedManifestClient,
    build_manifest_gbnf,
    build_manifest_json_schema,
)
from manifest_prompt import (
    SYSTEM_COLLISION_REPAIR,
    SYSTEM_CSP_SOLVER,
    SYSTEM_MANIFEST,
    build_collision_repair_prompt,
    build_csp_repair_prompt,
    build_manifest_user_prompt,
    group_bindings_by_scope_clusters,
)
from node_rpc_pool import get_rpc_pool
from z3_maxsmt_solver import build_constraints_from_extraction, solve_maxsmt_assignment

SYSTEM_COUNTEREXAMPLE_REPAIR = (
    "You are a Differential Behavioral Repair agent inside Web-Deminify. "
    "A property-based fuzzer (`fast-check`) or WebAssembly runtime parity verifier found a minimal shrunk "
    "counterexample where a transformed/lifted JS function returned a different result than the original. "
    "Given the original code, the current transformed function, the exact shrunk counterexample (`args`, `orig`, `ren`), "
    "and optional app context/screenshot, return ONLY valid JSON: "
    '{"fixed_code":"export function ...","explanation":"..."} '
    "fixing ONLY the semantic bug while preserving clean, idiomatic readable code."
)

SYSTEM_RETRACE_REFACTOR = (
    "You are a Semantic Retracing & Refactoring agent inside Web-Deminify. "
    "You have the full rendered App Context (screenshot + DOM outline), caller/imported signatures, "
    "the current deminified code, and the current settled symbol manifest. "
    "You are FREE to retrace and refactor ANY already-settled binding, property, CSS class, or virtualPath "
    "(except explicit hard-pinned v1 commit symbols) whenever broader context reveals a clearer, more domain-accurate "
    "name — even if an earlier pass assigned it high confidence. "
    "Do NOT churn equivalent synonyms; only refactor symbols where domain clarity genuinely improves. "
    "Every change you propose is automatically verified by our Z3 + static formal equivalence prover and rolled back "
    "if it introduces any collision or semantic regression. "
    "Return ONLY valid JSON containing ONLY the keys you want to change (empty `{}` if no refactor is needed): "
    '{"virtualPath":"...","bindings":{"s0:a":"betterName"},"prop_renames":{"a":"betterProp"},"classes":{},"reasons":{"s0:a":"..."}}'
)


def _manifest_fingerprint(mf: dict[str, Any]) -> str:
    """Deterministic hash of semantic rename assignments for cycle detection (prevents A -> B -> A oscillation)."""
    canon = {
        "virtualPath": mf.get("virtualPath", ""),
        "bindings": sorted((str(k), str(v)) for k, v in (mf.get("bindings") or {}).items()),
        "prop_renames": sorted((str(k), str(v)) for k, v in (mf.get("prop_renames") or {}).items()),
        "site_resolutions": sorted((str(k), str(v)) for k, v in (mf.get("site_resolutions") or {}).items()),
        "classes": sorted((str(k), str(v)) for k, v in (mf.get("classes") or {}).items()),
        "css_prefixes": sorted((str(k), str(v)) for k, v in (mf.get("css_prefixes") or {}).items()),
    }
    return hashlib.sha256(json.dumps(canon, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:16]


def _find_affected_unit_indices(
    inc_cert: dict[str, Any] | None,
    orig_code: str,
    ren_code: str,
    mutated_keys: set[str],
    old_manifest: dict[str, Any],
    new_manifest: dict[str, Any],
) -> set[int]:
    """Identify ONLY the top-level AST units touched by a retraced symbol edit (selective Merkle cache invalidation).
    Untouched verified units stay cached in `locked_units` so re-verification is O(affected) instead of O(whole file)!
    """
    unit_idx_list = (inc_cert or {}).get("unit_index") or []
    if not isinstance(unit_idx_list, list) or not unit_idx_list:
        return set()
    # Collect original + old + new identifier names associated with mutated keys
    tokens: set[str] = set()
    old_b = old_manifest.get("bindings") or {}
    new_b = new_manifest.get("bindings") or {}
    old_p = old_manifest.get("prop_renames") or {}
    new_p = new_manifest.get("prop_renames") or {}
    for k in mutated_keys:
        if ":" in k:
            tokens.add(k.split(":", 1)[1])
        else:
            tokens.add(k)
        for src in (old_b, new_b, old_p, new_p):
            if k in src and src[k]:
                tokens.add(str(src[k]))
    tokens = {t for t in tokens if t and re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", t)}
    if not tokens:
        return {int(u["unit_idx"]) for u in unit_idx_list if "unit_idx" in u}
    pat = re.compile(r"\b(?:" + "|".join(re.escape(t) for t in sorted(tokens, key=len, reverse=True)) + r")\b")
    orig_lines = orig_code.splitlines()
    affected: set[int] = set()
    for u in unit_idx_list:
        idx = int(u.get("unit_idx", -1))
        if idx < 0:
            continue
        sym_names = set(str(s) for s in (u.get("symbol_names") or []))
        if sym_names & tokens:
            affected.add(idx)
            continue
        s_line = max(0, int(u.get("start_line", 1)) - 1)
        e_line = int(u.get("end_line", len(orig_lines)))
        snippet = str(u.get("orig_label") or "") + "\n" + "\n".join(orig_lines[s_line:e_line])
        if pat.search(snippet):
            affected.add(idx)
    if not affected:
        return {int(u["unit_idx"]) for u in unit_idx_list if "unit_idx" in u}
    return affected


def compact_rendered_html_outline(html: str, max_chars: int = 900) -> str:
    """Extract a ultra-compact structural outline of rendered HTML landmarks (headings, forms, buttons, canvas)."""
    if not html:
        return ""
    # Strip <script> and <style> bodies first
    clean = re.sub(r"<(script|style)\b[^>]*>[\s\S]*?</\1>", "", html, flags=re.IGNORECASE)
    tags = re.findall(r"<(?:h[1-3]|nav|main|header|footer|form|button|input|select|canvas|section|dialog|a)\b[^>]{0,120}>[^<]{0,60}", clean, flags=re.IGNORECASE)
    outline = " | ".join(re.sub(r"\s+", " ", t).strip() for t in tags[:20])
    return outline[:max_chars]


def build_app_context_header(
    *,
    ui_context: dict[str, Any] | None = None,
    screenshot_path: str | Path | None = None,
    rendered_html: str = "",
    focus_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build the always-on multimodal App Context Header reused across all CSP/refinement passes."""
    ctx = dict(ui_context or {})
    if rendered_html and "rendered_outline" not in ctx:
        outline = compact_rendered_html_outline(rendered_html)
        if outline:
            ctx["rendered_outline"] = outline
    if focus_context:
        ctx["focused_widget"] = focus_context
    shot = str(screenshot_path) if screenshot_path and Path(str(screenshot_path)).is_file() else None
    if shot:
        ctx["has_live_screenshot"] = True
    return {"ui_context": ctx, "screenshot_path": shot}


# Solver weight for a candidate whose confidence is unknown: a neutral, even-odds prior. It only
# matters when such a candidate competes with another one; it never gates refinement.
UNKNOWN_CONFIDENCE_WEIGHT = 0.5
BUNDLE_LOCK_PROBABILITY = 0.85


def name_confidence(sample: dict[str, Any], key: str) -> float | None:
    """Joint probability of the name the sample proposed for `key`, or None when unknown.

    Prefers `name_logprobs` (sum of the name's token log-probabilities). Falls back to a
    `confidences` entry for clients that only report that, and otherwise returns None.
    """
    entry = (sample.get("name_logprobs") or {}).get(key)
    if isinstance(entry, dict) and entry.get("logp") is not None:
        return float(math.exp(min(0.0, float(entry["logp"]))))
    legacy = (sample.get("confidences") or {}).get(key)
    if legacy is None or (isinstance(legacy, float) and math.isnan(legacy)):
        return None
    return min(1.0, max(0.0, float(legacy)))


def select_refinement_targets(
    js_bindings: list[dict[str, Any]],
    names: dict[str, str],
    confs: dict[str, float],
    unknown: set[str],
    pins: dict[str, str],
    *,
    fraction: float,
    limit: int,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Choose the names to re-request and the names to show as settled context.

    Uncalibrated confidences still rank names within one answer, so the selection is rank-based:
    the least confident `fraction` of the names with a known confidence, plus every name with an
    unknown confidence, at most `limit`. Names at or above the median known confidence are the
    settled context.
    """
    candidates = [b for b in js_bindings if b["key"] not in pins and b["key"] in names]
    known = sorted((b for b in candidates if b["key"] in confs), key=lambda b: (confs[b["key"]], b["key"]))
    unknown_objs = [b for b in candidates if b["key"] in unknown and b["key"] not in confs]
    share = int(math.ceil(len(known) * fraction)) if fraction > 0 else 0
    targets = (unknown_objs + known[:share])[:limit]
    if known:
        ordered = sorted(confs[b["key"]] for b in known)
        median = ordered[len(ordered) // 2]
    else:
        median = math.inf
    chosen = {b["key"] for b in targets}
    settled = {k: v for k, v in names.items()
               if k not in chosen and (k in pins or confs.get(k, -math.inf) >= median)}
    return targets, settled


class CSPRefinementHarness:
    """4-stage multimodal, subtree-locked CSP & iterative refinement orchestrator."""

    def __init__(
        self,
        client: UnifiedManifestClient,
        *,
        rpc_pool: Any = None,
        guided: bool = True,
        z3_topk: int = 1,
        max_csp_rounds: int = 3,
        refine_low_conf: bool = True,
        refine_fraction: float = 0.25,
        max_refine_symbols: int = 28,
        upgrade_margin: float = 0.0,
        solver: str = "z3",
        allow_retrace: bool = True,
        max_retrace_rounds: int = 0,
        auto_escalate: bool = True,
        verify_parity: bool = False,
        parity_harness: str = "",
        function_probes: list[dict[str, Any]] | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
    ) -> None:
        self.client = client
        self.rpc = rpc_pool or get_rpc_pool(size=4)
        self.guided = guided
        self.z3_topk = max(1, int(z3_topk))
        self.max_csp_rounds = max(0, int(max_csp_rounds))
        self.refine_low_conf = refine_low_conf
        self.refine_fraction = min(1.0, max(0.0, float(refine_fraction)))
        self.max_refine_symbols = max(0, int(max_refine_symbols))
        self.upgrade_margin = float(upgrade_margin)
        if solver not in ("z3", "greedy"):
            raise ValueError(f"Unknown solver: {solver}")
        self.solver = solver
        self.allow_retrace = bool(allow_retrace)
        self.max_retrace_rounds = max(0, int(max_retrace_rounds))
        self.auto_escalate = bool(auto_escalate)
        self.verify_parity = verify_parity
        self.parity_harness = parity_harness
        self.function_probes = function_probes or []
        self.temperature = temperature
        self.max_tokens = max_tokens

    def run_module_or_page(
        self,
        raw_input: str,
        *,
        is_js_only: bool,
        ui_context: dict[str, Any] | None = None,
        screenshot_path: str | Path | None = None,
        rendered_html: str = "",
        focus_context: dict[str, Any] | None = None,
        pinned_v1: dict[str, str] | None = None,
        pinned_vp: str | None = None,
        soft_hints: dict[str, str] | None = None,
        imported_signatures: dict[str, Any] | None = None,
        emit_types: bool = False,
        pre_extracted: dict[str, Any] | None = None,
        max_retrace_rounds_override: int | None = None,
    ) -> dict[str, Any]:
        """Execute full 4-stage multimodal CSP & subtree-locked refinement loop."""
        trace: list[dict[str, Any]] = []
        total_tokens = 0

        # 0. Build Always-On Multimodal App Context Header
        header = build_app_context_header(
            ui_context=ui_context,
            screenshot_path=screenshot_path,
            rendered_html=rendered_html or ("" if is_js_only else raw_input),
            focus_context=focus_context,
        )
        app_ui = header["ui_context"]
        shot_path = header["screenshot_path"]

        # Deterministic extraction (unless already provided by caller)
        if pre_extracted is not None:
            ext = pre_extracted
        elif is_js_only:
            ext = self.rpc.call("extract-js", {"code": raw_input, "prename": True, "chain_sourcemap": True, "min_prop_refs": 1})
        else:
            ext = self.rpc.call("extract-page", {"html": raw_input})

        if is_js_only and not ext.get("ok"):
            raise RuntimeError(f"Failed to parse input JavaScript: {ext.get('error', 'parse_error')}")

        norm_code = ext["normalized_code"] if is_js_only else ext["normalized_html"]
        norm_sm = ext.get("norm_sourcemap") if is_js_only else None
        pre_renames = dict(ext.get("pre_renames") or {}) if is_js_only else {}
        all_pins = {**pre_renames, **(pinned_v1 or {})}
        js_bindings = ext.get("bindings") or ext.get("js_bindings") or []
        mangled_props = ext.get("mangled_props") or []
        ambiguous_sites = ext.get("ambiguous_sites") or []
        css_inv = None if is_js_only else (ext.get("css_inventory") or {})
        closure_mode = bool(ext.get("closure_mode"))

        # Soft warm priors (e.g. fuzzy cache): strictly weight <= 0.45 and NEVER added to `all_pins`
        # so both the LLM and Z3 MaxSMT can freely override stale priors!
        clean_soft_hints: dict[str, str] = {}
        if isinstance(soft_hints, dict):
            for hk, hv in soft_hints.items():
                hks, hvs = str(hk or "").strip(), str(hv or "").strip()
                if hks and hvs and hks not in all_pins:
                    clean_soft_hints[hks] = hvs
        if clean_soft_hints:
            app_ui["soft_warm_hints"] = dict(list(clean_soft_hints.items())[:30])

        merged_manifest: dict[str, Any] = {
            "virtualPath": pinned_vp or ("src/module.js" if is_js_only else "src/index.html"),
            "summary": "",
            "bindings": dict(all_pins),
            "prop_renames": {},
            "site_resolutions": {},
            "classes": {},
            "css_prefixes": {},
            "ids": {},
            "css_vars": {},
            "keyframes": {},
            "types": {},
        }
        # Joint name probability per symbol; pinned names are given, unknown confidences stay absent.
        symbol_confs: dict[str, float] = {k: 1.0 for k in all_pins}
        unknown_conf: set[str] = set()
        model_calls: dict[str, int] = {}

        def _sample(stage: str, **kwargs: Any) -> list[dict[str, Any]]:
            model_calls[stage] = model_calls.get(stage, 0) + 1
            return self.client.sample_manifest(**kwargs)
        cand_weights: dict[str, list[dict[str, Any]]] = {
            k: [{"name": v, "weight": 0.99}] for k, v in all_pins.items()
        }
        SOFT_HINT_WEIGHT = 0.40
        for hk, hv in clean_soft_hints.items():
            cand_weights.setdefault(hk, []).append({"name": hv, "weight": SOFT_HINT_WEIGHT})

        # === STAGE 1: Scope-Clustered + Owner-Clustered Top-K Multimodal Proposal ===
        unpinned_b = [b for b in js_bindings if b["key"] not in all_pins]
        # Exclude wire-tainted properties from LLM renaming prompts (Z3 pins them to orig_name!)
        renameable_props = [mp for mp in mangled_props if not mp.get("wire_tainted")]

        # Automatic Difficulty-Triggered CSP Escalation:
        # Escalate to z3_topk >= 2, max_csp_rounds >= 2, and retrace_rounds >= 1 whenever
        # Closure ADVANCED, polymorphic properties, ambiguous sites, heavy prop mangling, or obfuscation are detected!
        escalation_reasons: list[str] = []
        if closure_mode:
            escalation_reasons.append("closure_mode")
        if any(mp.get("polymorphic") for mp in mangled_props):
            escalation_reasons.append("polymorphic_props")
        if ambiguous_sites:
            escalation_reasons.append("ambiguous_sites")
        if len(renameable_props) >= 12:
            escalation_reasons.append("heavy_mangled_props")
        if re.search(r"_0x[0-9a-f]{4,}|\\x[0-9a-f]{2}", norm_code, re.I) or len(unpinned_b) >= 55:
            escalation_reasons.append("obfuscated_or_large_bundle")

        eff_z3_topk = self.z3_topk
        eff_csp_rounds = self.max_csp_rounds
        eff_allow_retrace = self.allow_retrace
        eff_retrace_rounds = (
            max(0, int(max_retrace_rounds_override))
            if max_retrace_rounds_override is not None
            else self.max_retrace_rounds
        )
        if self.auto_escalate and escalation_reasons:
            eff_z3_topk = max(eff_z3_topk, 2)
            eff_csp_rounds = max(eff_csp_rounds, 2)
            if max_retrace_rounds_override is None:
                eff_allow_retrace = True
                eff_retrace_rounds = max(eff_retrace_rounds, 1)
        difficulty_escalation = {
            "triggered": bool(self.auto_escalate and escalation_reasons),
            "reasons": escalation_reasons,
            "z3_topk": eff_z3_topk,
            "csp_rounds": eff_csp_rounds,
            "retrace_rounds": eff_retrace_rounds,
        }
        if difficulty_escalation["triggered"]:
            trace.append({"stage": "difficulty_escalation", **difficulty_escalation})

        has_work = bool(
            unpinned_b
            or renameable_props
            or ambiguous_sites
            or (css_inv and any(css_inv.get(k) for k in ("classes", "ids", "css_vars", "keyframes", "dynamic_prefixes")))
        )
        if has_work:
            slices = group_bindings_by_scope_clusters(unpinned_b, max_per_slice=38) or [[]]
            # Owner-clustered partitioning of mangled_props (max 28 props per slice so large Closure bundles never truncate!)
            prop_chunks: list[list[dict[str, Any]]] = []
            if renameable_props:
                by_own: dict[str, list[dict[str, Any]]] = {}
                for mp in renameable_props:
                    own_k = str((mp.get("owners") or [mp.get("owner") or "global"])[0])
                    by_own.setdefault(own_k, []).append(mp)
                cur_chunk: list[dict[str, Any]] = []
                for own_props in by_own.values():
                    if cur_chunk and len(cur_chunk) + len(own_props) > 28:
                        prop_chunks.append(cur_chunk)
                        cur_chunk = []
                    cur_chunk.extend(own_props)
                if cur_chunk:
                    prop_chunks.append(cur_chunk)
            while len(slices) < len(prop_chunks):
                slices.append([])
            for ci, b_slice in enumerate(slices):
                slice_pins = dict(all_pins)
                if ci > 0 and merged_manifest["bindings"]:
                    for pk, pv in list(merged_manifest["bindings"].items())[:25]:
                        slice_pins.setdefault(pk, pv)
                slice_css = css_inv if ci == 0 else None
                slice_props = prop_chunks[ci] if ci < len(prop_chunks) else None
                slice_amb = ambiguous_sites if ci == 0 else None
                u_msg = build_manifest_user_prompt(
                    code_excerpt=norm_code,
                    ui_context=app_ui,
                    js_bindings=b_slice,
                    css_inventory=slice_css,
                    mangled_props=slice_props or None,
                    ambiguous_sites=slice_amb or None,
                    closure_mode=closure_mode,
                    pinned_v1_symbols=slice_pins or None,
                    pinned_virtual_path=pinned_vp if ci == 0 else None,
                    imported_signatures=imported_signatures,
                    emit_types=bool(emit_types and ci == 0),
                )
                use_schema = self.guided and not emit_types and self.client.backend in ("vllm", "sglang", "openai", "llamacpp", "ollama")
                schema = (
                    build_manifest_json_schema(
                        js_bindings=b_slice,
                        css_inventory=slice_css,
                        mangled_props=slice_props or None,
                        ambiguous_sites=slice_amb or None,
                        pinned_v1_symbols=slice_pins or None,
                        pinned_virtual_path=pinned_vp if ci == 0 else None,
                    )
                    if use_schema
                    else None
                )
                gbnf = (
                    build_manifest_gbnf(
                        js_bindings=b_slice,
                        css_inventory=slice_css,
                        mangled_props=slice_props or None,
                        pinned_v1_symbols=slice_pins or None,
                        pinned_virtual_path=pinned_vp if ci == 0 else None,
                    )
                    if (self.guided and not emit_types and not slice_amb and self.client.backend == "llamacpp")
                    else None
                )
                stage1_kwargs = dict(
                    messages=[{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": u_msg}],
                    json_schema=schema,
                    gbnf_grammar=gbnf,
                    image_path=shot_path,
                    max_tokens=self.max_tokens,
                )
                # The primary answer is always decoded at the configured temperature, so top-K only
                # adds alternatives; it never changes the top-1 answer it is compared against.
                samples = _sample("proposal", temperature=self.temperature, num_samples=1, **stage1_kwargs)[:1]
                if eff_z3_topk > 1:
                    samples = samples + _sample("proposal_alternatives", temperature=max(0.7, self.temperature),
                                                num_samples=eff_z3_topk - 1, **stage1_kwargs)
                for s_item in samples:
                    total_tokens += int(s_item.get("tokens", 0))
                    pm = s_item.get("manifest")
                    if s_item.get("json_ok") and isinstance(pm, dict):
                        for bucket, prefix in (("bindings", ""), ("prop_renames", "prop::")):
                            if not isinstance(pm.get(bucket), dict):
                                continue
                            for nk, nv in pm[bucket].items():
                                conf = name_confidence(s_item, nk)
                                w = UNKNOWN_CONFIDENCE_WEIGHT if conf is None else conf
                                cand_weights.setdefault(prefix + nk, []).append({"name": str(nv), "weight": w})
                                if s_item is samples[0]:
                                    if conf is None:
                                        unknown_conf.add(nk)
                                        symbol_confs.pop(nk, None)
                                    else:
                                        unknown_conf.discard(nk)
                                        symbol_confs[nk] = conf
                primary = samples[0]
                pred_obj = primary.get("manifest")
                if primary.get("json_ok") and isinstance(pred_obj, dict):
                    if ci == 0:
                        if pred_obj.get("virtualPath"):
                            merged_manifest["virtualPath"] = str(pred_obj["virtualPath"])
                        if pred_obj.get("summary"):
                            merged_manifest["summary"] = str(pred_obj["summary"])
                    for bucket in ("bindings", "prop_renames", "site_resolutions", "classes", "css_prefixes", "ids", "css_vars", "keyframes", "types"):
                        if isinstance(pred_obj.get(bucket), dict):
                            merged_manifest[bucket].update(pred_obj[bucket])
            if all_pins:
                merged_manifest["bindings"].update(all_pins)
            trace.append({"stage": "stage1_proposal", "slices": len(slices), "topk": eff_z3_topk, "has_screenshot": bool(shot_path), "tokens": total_tokens})

        # === STAGE 2: Zero-LLM Global Constraint Resolution via Z3 MaxSMT ===
        z3_stats: dict[str, Any] = {"ran": False}
        z3_unsat_core: list[str] = []
        if js_bindings or mangled_props:
            z3_syms, z3_neq = build_constraints_from_extraction(
                js_bindings=js_bindings,
                mangled_props=mangled_props,
                candidate_map=cand_weights,
                pinned_v1=all_pins,
            )
            # First try strict Z3 solve WITHOUT suffix fallbacks so we know if pure LLM candidates are SAT!
            z3_strict = solve_maxsmt_assignment(
                symbols=z3_syms,
                pairwise_neq=z3_neq,
                allow_auto_suffix_fallback=False,
                allow_keep_original=False,
                solver=self.solver,
            )
            if z3_strict.get("sat"):
                z3_res = z3_strict
            else:
                z3_unsat_core = list(z3_strict.get("unsat_core") or [])
                # Fall back to Z3 with suffix/keep enabled to obtain a safe starting assignment while UNSAT core feeds Branch A!
                z3_res = solve_maxsmt_assignment(
                    symbols=z3_syms,
                    pairwise_neq=z3_neq,
                    allow_auto_suffix_fallback=True,
                    allow_keep_original=True,
                    solver=self.solver,
                )
            z3_stats = {
                "ran": True,
                "solver": self.solver,
                "coupled_symbols": int(z3_res.get("coupled_symbols", 0)),
                "greedy_differences": int(z3_res.get("greedy_differences", 0)),
                "multi_candidate_symbols": sum(
                    1 for sym in z3_syms if len({str(c.get("name")) for c in sym.get("candidates") or []}) > 1),
                "strict_sat": bool(z3_strict.get("sat")),
                "sat": bool(z3_res.get("sat")),
                "timed_out": bool(z3_res.get("timed_out")),
                "constraints": int(z3_res.get("constraint_count", 0)),
                "fallbacks_used": len(z3_res.get("used_fallbacks") or []),
                "used_fallbacks": list(z3_res.get("used_fallbacks") or [])[:15],
                "strict_unsat_core": z3_unsat_core[:15],
            }
            if (z3_res.get("sat") or z3_res.get("timed_out")) and isinstance(z3_res.get("assignment"), dict):
                for k, v in z3_res["assignment"].items():
                    if k.startswith("prop::"):
                        merged_manifest["prop_renames"][k[6:]] = v
                    else:
                        merged_manifest["bindings"][k] = v
            trace.append({"stage": "stage2_z3_maxsmt", **z3_stats})

        # Helper to apply manifest + run Tier-1 formal + incremental verification!
        def _apply_and_verify(mf: dict[str, Any], locked_units: set[int]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
            if is_js_only:
                app = self.rpc.call("apply-js", {
                    "code": norm_code,
                    "manifest": mf,
                    "already_normalized": True,
                    "norm_sourcemap": norm_sm,
                    "closure_mode": closure_mode,
                    "verify_parity": self.verify_parity,
                    "parity_harness": self.parity_harness,
                    "function_probes": self.function_probes,
                })
                code_out = app.get("code") or ""
                fcert = self.rpc.call("verify-formal", {
                    "mode": "js",
                    "orig_code": norm_code,
                    "ren_code": code_out,
                    "prop_renames": mf.get("prop_renames") or {},
                })
                icert = self.rpc.call("verify-incremental", {
                    "orig_code": norm_code,
                    "ren_code": code_out,
                    "locked_units": sorted(locked_units),
                })
                return app, fcert, icert
            else:
                app = self.rpc.call("apply-page", {"html": raw_input, "manifest": mf})
                html_out = app.get("deminified_html") or ""
                fcert = self.rpc.call("verify-formal", {
                    "mode": "page",
                    "orig_html": raw_input,
                    "ren_html": html_out,
                    "manifest": mf,
                })
                return app, fcert, None

        locked_units: set[int] = set()
        applied, formal_cert, inc_cert = _apply_and_verify(merged_manifest, locked_units)
        if inc_cert and inc_cert.get("verified_unit_ids"):
            locked_units.update(int(u) for u in inc_cert["verified_unit_ids"])

        # === STAGE 3A: Hard Formal UNSAT Core, Property/Binding Collision, & Z3-Fallback Repair (Subtree-Locked!) ===
        csp_rounds_used = 0
        z3_fallbacks_list = list((z3_stats.get("used_fallbacks") or []) if isinstance(z3_stats, dict) else [])
        binding_context = {str(binding['key']): binding for binding in js_bindings}
        property_context = {'prop::' + str(prop['name']): prop for prop in mangled_props}
        for r_idx in range(eff_csp_rounds):
            col_details = (applied.get("stats") or {}).get("collision_details") or []
            unsat_clauses = list(formal_cert.get("unsat_clauses") or [])
            if inc_cert and inc_cert.get("unverified_units"):
                for uv in inc_cert["unverified_units"]:
                    for u in uv.get("unsat") or []:
                        unsat_clauses.append({"unit": uv.get("orig_label"), **u})
            if z3_unsat_core and r_idx == 0 and not formal_cert.get("formally_equivalent"):
                unsat_clauses.extend({"kind": "z3_unsat_core", "clause": c} for c in z3_unsat_core[:10])
            # Also repair mechanical Z3 fallbacks (`foo2` or unrenamed `a -> a`) on round 0!
            if r_idx == 0 and z3_fallbacks_list:
                for fb in z3_fallbacks_list[:10]:
                    key = str(fb.get('key') or '')
                    context = binding_context.get(key) or property_context.get(key) or {}
                    unsat_clauses.append({
                        "kind": "z3_fallback_needs_semantic_name",
                        "key": fb.get("key"),
                        "fallback_used": fb.get("chosen"),
                        "original_proposal": fb.get("orig_top"),
                        "namespace": "prop_renames" if key.startswith('prop::') else 'bindings',
                        "manifest_key": key[6:] if key.startswith('prop::') else key,
                        "source_context": context.get('snippet') or context.get('uses') or '',
                        "forbidden_names": list(context.get('forbidden_names') or context.get('existing_props') or [])[:40],
                        "capture_conflicts": list(context.get('capture_conflicts') or [])[:20],
                    })

            if not col_details and not unsat_clauses:
                break
            csp_rounds_used += 1
            prev_fscore = float(formal_cert.get("formal_score", 0.0))

            cand_mf = {k: (dict(v) if isinstance(v, dict) else v) for k, v in merged_manifest.items()}
            if col_details:
                rep_prompt = build_collision_repair_prompt(collision_details=col_details, ui_context=app_ui)
                r_res = _sample("repair_collisions",
                    messages=[{"role": "system", "content": SYSTEM_COLLISION_REPAIR}, {"role": "user", "content": rep_prompt}],
                    image_path=shot_path,
                    temperature=0.0,
                    max_tokens=768,
                )[0]
                total_tokens += int(r_res.get("tokens", 0))
                rep_obj = r_res.get("manifest")
                if r_res.get("json_ok") and isinstance(rep_obj, dict):
                    rep_b = rep_obj.get("bindings") if isinstance(rep_obj.get("bindings"), dict) else rep_obj
                    rep_p = rep_obj.get("prop_renames") if isinstance(rep_obj.get("prop_renames"), dict) else rep_obj
                    for cd in col_details:
                        k = cd["key"]
                        forb_s = set(cd.get("forbidden_names") or [])
                        if cd.get("kind") == "prop":
                            v = str(rep_p.get(k, "")).strip()
                            if v and v not in forb_s:
                                cand_mf["prop_renames"][k] = v
                        else:
                            v = str(rep_b.get(k, "")).strip()
                            if v and v not in forb_s:
                                cand_mf["bindings"][k] = v
            if unsat_clauses:
                csp_prompt = build_csp_repair_prompt(unsat_clauses=unsat_clauses, current_manifest=cand_mf, ui_context=app_ui)
                c_res = _sample("repair_clauses",
                    messages=[{"role": "system", "content": SYSTEM_CSP_SOLVER}, {"role": "user", "content": csp_prompt}],
                    image_path=shot_path,
                    temperature=0.0,
                    max_tokens=768,
                )[0]
                total_tokens += int(c_res.get("tokens", 0))
                patch = c_res.get("manifest")
                if c_res.get("json_ok") and isinstance(patch, dict):
                    for bucket in ("bindings", "prop_renames", "site_resolutions", "classes", "css_prefixes", "ids", "css_vars"):
                        if isinstance(patch.get(bucket), dict):
                            for k, v in patch[bucket].items():
                                if isinstance(v, str) and v.strip():
                                    cand_mf[bucket][k] = v.strip()

            new_app, new_fcert, new_inc = _apply_and_verify(cand_mf, locked_units)
            new_fscore = float(new_fcert.get("formal_score", 0.0))
            # Monotonic acceptance: NEVER allow collisions to increase; accept if formal/collision/fallback improves!
            old_cols = int((applied.get("stats") or {}).get("collisions", (applied.get("stats") or {}).get("js_collisions", 0)))
            new_cols = int((new_app.get("stats") or {}).get("collisions", (new_app.get("stats") or {}).get("js_collisions", 0)))
            old_props_app = int((applied.get("stats") or {}).get("props_applied", 0))
            new_props_app = int((new_app.get("stats") or {}).get("props_applied", 0))
            improved_fallbacks = bool(r_idx == 0 and z3_fallbacks_list and new_fscore >= prev_fscore and new_cols <= old_cols and new_props_app >= old_props_app)
            accepted = bool(
                new_app.get("ok")
                and new_cols <= old_cols
                and (
                    new_fscore > prev_fscore
                    or (new_fscore >= prev_fscore and new_cols < old_cols)
                    or (len(new_fcert.get("unsat_clauses") or []) < len(formal_cert.get("unsat_clauses") or []))
                    or improved_fallbacks
                )
            )
            if accepted:
                merged_manifest = cand_mf
                applied, formal_cert, inc_cert = new_app, new_fcert, new_inc
                if inc_cert and inc_cert.get("verified_unit_ids"):
                    locked_units.update(int(u) for u in inc_cert["verified_unit_ids"])
            trace.append({
                "stage": f"stage3a_csp_round_{r_idx + 1}",
                "accepted": accepted,
                "formal_score": float(formal_cert.get("formal_score", 0.0)),
                "locked_units": len(locked_units),
                "remaining_unsat": len(formal_cert.get("unsat_clauses") or []),
            })
            if not accepted:
                break

        # === STAGE 3B: Low-Confidence & Soft-Pinned Retraceable Semantic Refinement ===
        seen_states: set[str] = {_manifest_fingerprint(merged_manifest)}
        semantic_upgrades = 0
        retraced_symbols = 0
        retrace_rollbacks = 0
        retrace_cycles_blocked = 0

        def _try_transactional_commit(
            cand_mf: dict[str, Any],
            mutated_keys: set[str],
        ) -> tuple[bool, str, set[int], set[int]]:
            """Transactional formal soundness gate:
            1. Cycle guard (`seen_states`) prevents A -> B -> A oscillation.
            2. Selective Merkle cache invalidation unlocks ONLY units touching `mutated_keys`.
            3. Strict formal soundness gate commits ONLY if formal_score, collisions, UNSAT clauses,
               and runtime parity do NOT regress; otherwise atomically rolls back!
            """
            nonlocal merged_manifest, applied, formal_cert, inc_cert, locked_units, retrace_rollbacks, retrace_cycles_blocked
            fp = _manifest_fingerprint(cand_mf)
            if fp in seen_states:
                retrace_cycles_blocked += 1
                return False, "cycle_detected", set(), set(locked_units)
            cur_code = (applied.get("code") if is_js_only else applied.get("deminified_html")) or ""
            affected = _find_affected_unit_indices(inc_cert, norm_code, cur_code, mutated_keys, merged_manifest, cand_mf)
            preserved_locked = set(locked_units) - affected
            new_app, new_fcert, new_inc = _apply_and_verify(cand_mf, preserved_locked)
            old_fscore = float(formal_cert.get("formal_score", 0.0))
            new_fscore = float(new_fcert.get("formal_score", 0.0))
            old_cols = int((applied.get("stats") or {}).get("collisions", (applied.get("stats") or {}).get("js_collisions", 0)))
            new_cols = int((new_app.get("stats") or {}).get("collisions", (new_app.get("stats") or {}).get("js_collisions", 0)))
            old_unsat = len(formal_cert.get("unsat_clauses") or [])
            new_unsat = len(new_fcert.get("unsat_clauses") or [])
            parity_regressed = bool(
                self.verify_parity
                and (new_app.get("stats") or {}).get("parity_reverted_props")
                and not (applied.get("stats") or {}).get("parity_reverted_props")
            )
            sound = bool(
                new_app.get("ok")
                and new_fscore >= old_fscore
                and new_cols <= old_cols
                and new_unsat <= old_unsat
                and not parity_regressed
            )
            if not sound:
                retrace_rollbacks += 1
                reason = (
                    "parity_regressed" if parity_regressed
                    else "collision_introduced" if new_cols > old_cols
                    else "formal_score_regressed" if new_fscore < old_fscore
                    else "unsat_introduced"
                )
                return False, reason, affected, preserved_locked
            # Commit transaction atomically!
            merged_manifest = cand_mf
            applied, formal_cert, inc_cert = new_app, new_fcert, new_inc
            seen_states.add(fp)
            if inc_cert and inc_cert.get("verified_unit_ids"):
                locked_units = set(int(u) for u in inc_cert["verified_unit_ids"])
            return True, "committed", affected, preserved_locked

        if self.refine_low_conf and js_bindings:
            low_objs, locked_neighbors = select_refinement_targets(
                js_bindings, merged_manifest["bindings"], symbol_confs, unknown_conf, all_pins,
                fraction=self.refine_fraction, limit=self.max_refine_symbols)
            if low_objs and (locked_neighbors or focus_context):
                ref_msg = build_manifest_user_prompt(
                    code_excerpt=norm_code,
                    ui_context=app_ui,
                    js_bindings=low_objs,
                    pinned_v1_symbols=dict(list(locked_neighbors.items())[:45]) or None,
                    pinned_virtual_path=merged_manifest.get("virtualPath"),
                    imported_signatures=imported_signatures,
                )
                ref_res = _sample("rerequest_low_confidence",
                    messages=[{"role": "system", "content": SYSTEM_MANIFEST}, {"role": "user", "content": ref_msg}],
                    image_path=shot_path,
                    temperature=0.0,
                    max_tokens=1024,
                )[0]
                total_tokens += int(ref_res.get("tokens", 0))
                rmf = ref_res.get("manifest")
                rnames = rmf.get("bindings") if isinstance(rmf, dict) and isinstance(rmf.get("bindings"), dict) else {}
                rconfs = {k: c for k in rnames if (c := name_confidence(ref_res, k)) is not None}
                stage3b_status = "no_change"
                stage3b_retraced = 0
                if ref_res.get("json_ok") and isinstance(rmf, dict) and isinstance(rmf.get("bindings"), dict):
                    cand_mf = {k: (dict(v) if isinstance(v, dict) else v) for k, v in merged_manifest.items()}
                    proposed_ups = 0
                    mutated_keys: set[str] = set()
                    low_key_set = {b["key"] for b in low_objs}
                    for b in low_objs:
                        k = b["key"]
                        cand_n = str(rmf["bindings"].get(k, "")).strip()
                        new_c = rconfs.get(k)
                        old_c = symbol_confs.get(k)
                        # A known probability beats an unknown one; two unknowns give no evidence.
                        better = new_c is not None and (old_c is None or new_c > old_c + self.upgrade_margin)
                        if cand_n and cand_n != cand_mf["bindings"].get(k) and (better or self.allow_retrace):
                            cand_mf["bindings"][k] = cand_n
                            proposed_ups += 1
                            mutated_keys.add(k)
                    # Optional inline soft-retracing of settled symbols (via `refactor` or non-hard-pinned overrides)
                    if self.allow_retrace:
                        extra_ref = rmf.get("refactor") if isinstance(rmf.get("refactor"), dict) else {}
                        for k, v in {**rmf["bindings"], **extra_ref}.items():
                            cand_n = str(v or "").strip()
                            if (
                                k not in all_pins
                                and k not in low_key_set
                                and k in cand_mf["bindings"]
                                and cand_n
                                and cand_n != cand_mf["bindings"][k]
                                and re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", cand_n)
                            ):
                                cand_mf["bindings"][k] = cand_n
                                mutated_keys.add(k)
                                stage3b_retraced += 1
                    if mutated_keys:
                        ok_commit, stage3b_status, affected_u, cached_u = _try_transactional_commit(cand_mf, mutated_keys)
                        if ok_commit:
                            for k in mutated_keys:
                                if k in rconfs:
                                    symbol_confs[k] = float(rconfs[k])
                                    unknown_conf.discard(k)
                            semantic_upgrades = proposed_ups
                            retraced_symbols += stage3b_retraced
                trace.append({
                    "stage": "stage3b_semantic_refinement",
                    "low_conf_queried": len(low_objs),
                    "unknown_confidence_queried": sum(1 for b in low_objs if b["key"] in unknown_conf),
                    "settled_neighbors": len(locked_neighbors),
                    "accepted_upgrades": semantic_upgrades,
                    "inline_retraced": stage3b_retraced if stage3b_status == "committed" else 0,
                    "status": stage3b_status,
                    "formal_score": float(formal_cert.get("formal_score", 0.0)),
                })

        # === STAGE 3D: Dedicated Soft-Pinned Retraceable Refactoring Pass (Transactional + Cycle-Guarded!) ===
        if eff_allow_retrace and eff_retrace_rounds > 0:
            for rt_idx in range(eff_retrace_rounds):
                cur_code = (applied.get("code") if is_js_only else applied.get("deminified_html")) or norm_code
                editable_bindings = {k: v for k, v in (merged_manifest.get("bindings") or {}).items() if k not in all_pins}
                editable_props = dict(merged_manifest.get("prop_renames") or {})
                editable_classes = dict(merged_manifest.get("classes") or {})
                if not editable_bindings and not editable_props and not editable_classes:
                    break
                retrace_prompt = (
                    f"App Context:\n```json\n{json.dumps(app_ui, ensure_ascii=False)[:1400]}\n```\n\n"
                    + (f"Imported / Caller Signatures:\n```json\n{json.dumps(imported_signatures, ensure_ascii=False)[:800]}\n```\n\n" if imported_signatures else "")
                    + (f"Hard-Pinned v1 Symbols (DO NOT change):\n```json\n{json.dumps(all_pins, ensure_ascii=False)[:600]}\n```\n\n" if all_pins else "")
                    + f"Current Settled Manifest (editable soft defaults):\n```json\n{json.dumps({'virtualPath': merged_manifest.get('virtualPath'), 'bindings': editable_bindings, 'prop_renames': editable_props, 'classes': editable_classes}, ensure_ascii=False)[:2400]}\n```\n\n"
                    + f"Current Deminified Code:\n```\n{cur_code[:8000]}\n```\n\n"
                    + "If broader context reveals more accurate domain names for ANY settled symbol, return ONLY the JSON diff to refactor (or `{}` if already optimal):"
                )
                rt_res = _sample("retrace",
                    messages=[{"role": "system", "content": SYSTEM_RETRACE_REFACTOR}, {"role": "user", "content": retrace_prompt}],
                    image_path=shot_path,
                    temperature=0.0,
                    max_tokens=1024,
                )[0]
                total_tokens += int(rt_res.get("tokens", 0))
                patch = rt_res.get("manifest")
                if not rt_res.get("json_ok") or not isinstance(patch, dict) or not patch:
                    trace.append({"stage": f"stage3d_retrace_round_{rt_idx + 1}", "status": "no_changes", "retraced": 0})
                    break
                cand_mf = {k: (dict(v) if isinstance(v, dict) else v) for k, v in merged_manifest.items()}
                mutated_keys: set[str] = set()
                if isinstance(patch.get("virtualPath"), str) and patch["virtualPath"].strip() and not pinned_vp:
                    if patch["virtualPath"].strip() != cand_mf.get("virtualPath"):
                        cand_mf["virtualPath"] = patch["virtualPath"].strip()
                        mutated_keys.add("__virtualPath__")
                for bucket, valid_pat in (
                    ("bindings", r"^[A-Za-z_$][A-Za-z0-9_$]*$"),
                    ("prop_renames", r"^[A-Za-z_$][A-Za-z0-9_$]*$"),
                    ("classes", r"^[A-Za-z_-][A-Za-z0-9_-]*$"),
                    ("css_prefixes", r"^[A-Za-z_-][A-Za-z0-9_-]*$"),
                ):
                    if isinstance(patch.get(bucket), dict):
                        for k, v in patch[bucket].items():
                            if bucket == "bindings" and k in all_pins:
                                continue
                            cand_v = str(v or "").strip()
                            if (
                                k in cand_mf.get(bucket, {})
                                and cand_v
                                and cand_v != cand_mf[bucket].get(k)
                                and re.match(valid_pat, cand_v)
                            ):
                                cand_mf[bucket][k] = cand_v
                                mutated_keys.add(k)
                if not mutated_keys:
                    trace.append({"stage": f"stage3d_retrace_round_{rt_idx + 1}", "status": "no_effective_diff", "retraced": 0})
                    break
                ok_commit, status, affected_u, cached_u = _try_transactional_commit(cand_mf, mutated_keys)
                if ok_commit:
                    retraced_symbols += len(mutated_keys)
                trace.append({
                    "stage": f"stage3d_retrace_round_{rt_idx + 1}",
                    "status": status,
                    "committed": ok_commit,
                    "rolled_back": (not ok_commit and status != "cycle_detected"),
                    "mutated_keys": sorted(mutated_keys),
                    "invalidated_units": sorted(affected_u),
                    "preserved_cached_units": sorted(cached_u),
                    "formal_score": float(formal_cert.get("formal_score", 0.0)),
                })
                if not ok_commit:
                    break

        out_code = applied["code"] if is_js_only else applied["deminified_html"]
        sourcemaps = (
            ([{"script_idx": 0, "virtualPath": merged_manifest["virtualPath"], "map": applied["sourcemap"]}] if applied.get("sourcemap") else [])
            if is_js_only
            else (applied.get("sourcemaps") or [])
        )
        stats = {
            **(applied.get("stats") or {}),
            "total_tokens": total_tokens,
            "pinned_v1_count": len(all_pins),
            "z3_maxsmt": z3_stats,
            "formal_certificate": formal_cert,
            "incremental_certificate": (
                {
                    "fully_corresponding": inc_cert.get("fully_corresponding"),
                    "partial_correspondence_score": inc_cert.get("partial_correspondence_score"),
                    "verified_units": inc_cert.get("verified_units"),
                    "total_units": inc_cert.get("total_units"),
                }
                if inc_cert
                else None
            ),
            "csp_rounds_used": csp_rounds_used,
            "difficulty_escalation": difficulty_escalation,
            "csp": {
                "solver": self.solver,
                "topk": eff_z3_topk,
                "repair_rounds": eff_csp_rounds,
                "refine": bool(self.refine_low_conf),
                "retrace_rounds": eff_retrace_rounds if eff_allow_retrace else 0,
                "auto_escalate": bool(self.auto_escalate),
                "escalated": bool(difficulty_escalation["triggered"]),
                "model_calls": sum(model_calls.values()),
                "model_calls_by_stage": dict(model_calls),
            },
            "name_confidence": {
                "known": sum(1 for k in symbol_confs if k not in all_pins),
                "unknown": len(unknown_conf),
                "by_key": {k: round(v, 4) for k, v in symbol_confs.items() if k not in all_pins},
            },
            "semantic_upgrades": semantic_upgrades,
            "retraced_symbols": retraced_symbols,
            "retrace_rollbacks": retrace_rollbacks,
            "retrace_cycles_blocked": retrace_cycles_blocked,
            "has_screenshot_conditioning": bool(shot_path),
            "refinement_trace": trace,
        }
        verified = bool(applied.get("ok") and formal_cert.get("formally_equivalent"))
        if is_js_only and ext.get("reflection_rewritten"):
            rewrite = ext.get("reflection") or {}
            if hashlib.sha256(raw_input.encode()).hexdigest() != rewrite.get("inputSha256"):
                raise ValueError("Reflection rewrite certificate does not match deployed input")
            reflection_runtime = self.rpc.call("verify-runtime", {
                "orig_code": raw_input, "ren_code": out_code,
                "options": {"harness": self.parity_harness, "functionProbes": self.function_probes,
                            "allowDynamicCode": True},
            })
            stats["reflection_rewrite"] = rewrite
            stats["reflection_original_runtime"] = reflection_runtime
            stats["static_verification_input"] = "reflection_prepared_code"
            stats["reflection_runtime_verified"] = reflection_runtime.get("status") == "passed"
            verified = verified and reflection_runtime.get("status") == "passed"
        # Static and runtime checks compare against the deobfuscated text. Deobfuscation itself is only
        # covered when runtime parity is requested, by comparing the raw input with the returned code.
        input_deobfuscated = bool(ext.get("deobfuscated") or ext.get("deobfuscated_scripts"))
        deobfuscation_check = None
        if input_deobfuscated:
            stats["static_verification_input"] = "deobfuscated_input"
            deobfuscation_check = "unverified"
            if self.verify_parity and is_js_only:
                raw_runtime = self.rpc.call("verify-runtime", {
                    "orig_code": raw_input, "ren_code": out_code,
                    "options": {"harness": self.parity_harness, "functionProbes": self.function_probes},
                })
                stats["deobfuscation_runtime"] = raw_runtime
                deobfuscation_check = "runtime_parity_passed" if raw_runtime.get("status") == "passed" else "failed"
                verified = verified and deobfuscation_check == "runtime_parity_passed"
        if self.verify_parity:
            verified = verified and bool(stats.get("runtime_parity_verified"))
        stats["verification"] = {
            "static_rename_checks": "passed" if formal_cert.get("formally_equivalent") else "failed",
            "runtime_parity": ("passed" if stats.get("runtime_parity_verified") else "failed") if self.verify_parity else "not_run",
            **({"reflection_original_runtime": (stats.get("reflection_original_runtime") or {}).get("status", "excluded")}
               if ext.get("reflection_rewritten") else {}),
            **({"deobfuscation": deobfuscation_check} if deobfuscation_check else {}),
        }
        if not verified:
            stats["error"] = "verification_failed"
            return {"ok": False, "status": "rejected", "error": "verification_failed",
                    "code": raw_input, "manifest": {}, "sourcemaps": [], "stats": stats}
        # Return only landed assignments; proposed but rejected names are not an integration contract.
        if is_js_only:
            merged_manifest = {**merged_manifest,
                "bindings": {**(stats.get("kept_map") or {}), **(stats.get("applied_map") or {})},
                "prop_renames": {**(stats.get("kept_prop_map") or {}), **(stats.get("applied_prop_map") or {})}}
            stats["abstained"] = len(stats.get("kept_map") or {}) + len(stats.get("kept_prop_map") or {})
        return {
            "ok": True, "status": "verified", "code": out_code,
            "manifest": merged_manifest, "sourcemaps": sourcemaps, "stats": stats,
        }

    def refine_function_with_counterexample(
        self,
        orig_code: str,
        candidate_code: str,
        fn_pairs: list[tuple[str, str]],
        *,
        ui_context: dict[str, Any] | None = None,
        screenshot_path: str | Path | None = None,
        max_rounds: int = 3,
    ) -> dict[str, Any]:
        """Stage 3C — Tier-2 `fast-check` Shrunk Counterexample Repair for Non-Isomorphic Code / WASM Lifts."""
        cur_code = candidate_code
        cur_beh = self.rpc.call("verify-behavioral", {"orig_code": orig_code, "ren_code": cur_code, "fn_pairs": fn_pairs})
        trace = [{"round": 0, "behavioral_score": cur_beh.get("behavioral_score", 0.0), "ok": cur_beh.get("ok")}]
        tot_toks = 0

        for rd in range(1, max_rounds + 1):
            if cur_beh.get("ok"):
                break
            failing = [d for d in (cur_beh.get("details") or []) if not d.get("ok")]
            if not failing:
                break
            prompt = (
                (f"App Context:\n```json\n{json.dumps(ui_context, ensure_ascii=False)[:600]}\n```\n\n" if ui_context else "")
                + f"Original Code:\n```js\n{orig_code[:6000]}\n```\n\n"
                + f"Current Transformed Code:\n```js\n{cur_code[:6000]}\n```\n\n"
                + f"fast-check Minimal Shrunk Counterexamples:\n```json\n{json.dumps(failing[:4], ensure_ascii=False)}\n```\n\n"
                + "Return ONLY JSON `{\"fixed_code\":\"...\",\"explanation\":\"...\"}` fixing the failing function(s):"
            )
            res = self.client.sample_manifest(
                messages=[{"role": "system", "content": SYSTEM_COUNTEREXAMPLE_REPAIR}, {"role": "user", "content": prompt}],
                image_path=str(screenshot_path) if screenshot_path else None,
                temperature=0.0,
                max_tokens=1536,
            )[0]
            tot_toks += int(res.get("tokens", 0))
            obj = res.get("manifest")
            fixed = str((obj or {}).get("fixed_code") or "").strip() if isinstance(obj, dict) else ""
            if not fixed:
                break
            nxt_beh = self.rpc.call("verify-behavioral", {"orig_code": orig_code, "ren_code": fixed, "fn_pairs": fn_pairs})
            improved = float(nxt_beh.get("behavioral_score", 0.0)) > float(cur_beh.get("behavioral_score", 0.0)) or (nxt_beh.get("ok") and not cur_beh.get("ok"))
            trace.append({"round": rd, "improved": improved, "behavioral_score": nxt_beh.get("behavioral_score", 0.0), "ok": nxt_beh.get("ok")})
            if improved:
                cur_code = fixed
                cur_beh = nxt_beh
            else:
                break

        return {
            "ok": bool(cur_beh.get("ok")),
            "code": cur_code,
            "behavioral": cur_beh,
            "total_tokens": tot_toks,
            "trace": trace,
        }

    def run_unbundled_codebase(
        self,
        bundle_code: str,
        *,
        ui_context: dict[str, Any] | None = None,
        screenshot_path: str | Path | None = None,
        rendered_html: str = "",
        soft_hints: dict[str, str] | None = None,
        max_module_chars: int = 16000,
        min_split_chars: int = 16000,
        max_retrace_segments: int = 2,
        max_cross_csp_rounds: int = 2,
        pre_unbundled: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Intelligent Multi-Segment CSP Search & Soft-Pinned Retracing for >65K / Heavily Obfuscated Codebases.

        1. Runs 4-Layer Hierarchical Segmenter (`unbundle` -> peeling, declarator splitting, sandboxed
           decoder glossary, Tarjan SCC + affinity clustering, Layer 4 oversized unit sub-slicing,
           and top-3 strongly-coupled neighbor skeletons).
        2. Executes topological waves (leaves first) injecting Coupled-Neighbor Context + Decoder Glossary
           + Multimodal AppContextHeader into every segment's 4-stage `run_module_or_page(...)` CSP loop.
        3. Runs global `LiveSymbolDictionary(allow_retrace=True)` reconciliation + `verify-multi-chunk`
           cross-file formal equivalence prover + targeted Cross-Segment CSP collision repair.
        4. Ranks settled segments by Information-Gain (`callers + coupling + uncertainty`) and runs
           transactional Soft-Pinned Retraceable Refactoring with bidirectional caller/neighbor context
           and retroactive cross-segment propagation guarded by `verify-multi-chunk`!
        """
        trace: list[dict[str, Any]] = []
        total_tokens = 0
        ub = pre_unbundled or self.rpc.call("unbundle", {
            "code": bundle_code,
            "max_module_chars": max_module_chars,
            "min_split_chars": min_split_chars,
        })
        mods = ub.get("modules") or []
        is_flat = str(ub.get("bundler", "")) == "rollup_vite_dag"

        # Compute topological wave depth + reverse-caller map
        depth_by_id: dict[str, int] = {}
        callers_by_id: dict[str, list[str]] = {str(m["id"]): [] for m in mods}
        for m in mods:
            mid = str(m["id"])
            deps = [str(d) for d in (m.get("deps") or []) if str(d) in depth_by_id]
            depth_by_id[mid] = (max(depth_by_id[d] for d in deps) + 1) if deps else 0
            for d in (m.get("deps") or []):
                if str(d) in callers_by_id:
                    callers_by_id[str(d)].append(mid)
        waves: dict[int, list[dict[str, Any]]] = {}
        for m in mods:
            waves.setdefault(depth_by_id[str(m["id"])], []).append(m)

        # Cross-module names lock at a joint name probability of 0.85. Like the refinement gate, this
        # threshold is not calibrated; it only applies to multi-module bundles.
        live_dict = LiveSymbolDictionary(lock_threshold=BUNDLE_LOCK_PROBABILITY, upgrade_margin=self.upgrade_margin, allow_retrace=self.allow_retrace)
        records_by_id: dict[str, dict[str, Any]] = {}
        named_by_id: dict[str, tuple[str, list[str]]] = {}

        # === WAVE-BY-WAVE TOPOLOGICAL CSP EXECUTION ===
        for w_idx in sorted(waves.keys()):
            for mod in waves[w_idx]:
                mid = str(mod["id"])
                ext = self.rpc.call("extract-js", {
                    "code": mod["code"],
                    "deobfuscate": False,
                    "prename": True,
                    "chain_sourcemap": True,
                })
                pre_renames = dict(ext.get("pre_renames") or {})
                js_b = ext.get("bindings") or []
                local_to_canon = (
                    {b["key"]: f"flat_s0:{b['name']}" for b in js_b if b.get("scope_id") == "s0"}
                    if is_flat
                    else {b["key"]: f"mod:{mid}:{b['key']}" for b in js_b}
                )
                pinned_locked, prov_hints = live_dict.get_constraints_for_module(local_to_canon)

                # Build rich Coupled-Neighbor Context Pack + 1-hop imported signatures + Decoder Glossary!
                imp_sigs: dict[str, Any] = {}
                for dep_id in (mod.get("deps") or []):
                    if str(dep_id) in named_by_id:
                        dvp, dexps = named_by_id[str(dep_id)]
                        if dexps:
                            imp_sigs[dvp] = dexps[:10]
                coupled_ctx = []
                for nb in (mod.get("coupled_neighbors") or [])[:3]:
                    nid = str(nb.get("id", ""))
                    if nid in named_by_id:
                        nvp, nexps = named_by_id[nid]
                        coupled_ctx.append({
                            "neighbor": nvp,
                            "direction": nb.get("direction"),
                            "shared_symbols": nb.get("shared_symbols") or [],
                            "named_exports": nexps[:8],
                        })
                    else:
                        coupled_ctx.append({
                            "neighbor": nid,
                            "direction": nb.get("direction"),
                            "shared_symbols": nb.get("shared_symbols") or [],
                            "skeleton": nb.get("skeleton", ""),
                        })
                seg_ui = dict(ui_context or {})
                if coupled_ctx:
                    seg_ui["coupled_neighbors"] = coupled_ctx
                if mod.get("decoder_glossary"):
                    seg_ui["decoded_strings"] = dict(list(mod["decoder_glossary"].items())[:24])
                if prov_hints:
                    seg_ui["provisional_symbol_hints"] = {k: v["guess"] for k, v in list(prov_hints.items())[:15]}

                # Run per-segment 4-stage CSP harness with local `max_retrace_rounds_override=0` (thread-safe, never mutates `self`!)
                # Layer 5A: If Layer 4 subdivided an oversized >65K unit (`sub_slices`), execute Sub-Slice Map-Reduce!
                sub_slices = mod.get("sub_slices") or []
                if len(sub_slices) >= 2:
                    merged_mf: dict[str, Any] = {
                        "virtualPath": f"src/{mid}.js",
                        "summary": "",
                        "bindings": dict(pre_renames),
                        "prop_renames": {},
                        "site_resolutions": {},
                        "classes": {},
                        "css_prefixes": {},
                        "ids": {},
                        "css_vars": {},
                        "keyframes": {},
                        "types": {},
                    }
                    # Preserve full scope-qualified keys (`sN:orig`) across sub-slices AND keep
                    # lower-weight orig-name fallback candidates ONLY when sub-slice scope IDs differ!
                    full_key_set = {str(b["key"]) for b in js_b}
                    exact_cands: dict[str, list[dict[str, Any]]] = {}
                    orig_fallback_cands: dict[str, list[dict[str, Any]]] = {}
                    prop_cands: dict[str, list[dict[str, Any]]] = {}
                    slice_summaries: list[str] = []
                    sub_toks = 0
                    for s_idx, sl in enumerate(sub_slices):
                        sl_ui = {
                            **seg_ui,
                            "sub_slice_info": {
                                "index": s_idx,
                                "total": len(sub_slices),
                                "kind": sl.get("kind"),
                                "skeleton": str(sl.get("skeleton") or "")[:400],
                                "prior_slice_summaries": slice_summaries[-4:],
                            },
                        }
                        sl_res = self.run_module_or_page(
                            sl["code"],
                            is_js_only=True,
                            ui_context=sl_ui,
                            screenshot_path=screenshot_path,
                            rendered_html=rendered_html,
                            imported_signatures=imp_sigs or None,
                            max_retrace_rounds_override=0,
                        )
                        sub_toks += int((sl_res.get("stats") or {}).get("total_tokens", 0))
                        sl_mf = sl_res.get("manifest") or {}
                        if s_idx == 0 and sl_mf.get("virtualPath"):
                            merged_mf["virtualPath"] = str(sl_mf["virtualPath"])
                        if sl_mf.get("summary"):
                            slice_summaries.append(str(sl_mf["summary"])[:100])
                        for bk, bv in (sl_mf.get("bindings") or {}).items():
                            bks = str(bk or "").strip()
                            bvs = str(bv or "").strip()
                            if not bks or not bvs:
                                continue
                            if bks in full_key_set:
                                exact_cands.setdefault(bks, []).append({"name": bvs, "weight": 0.88})
                            orig_n = bks.split(":", 1)[1] if ":" in bks else bks
                            if orig_n:
                                orig_fallback_cands.setdefault(orig_n, []).append({"name": bvs, "weight": 0.65})
                        for pk, pv in (sl_mf.get("prop_renames") or {}).items():
                            pks, pvs = str(pk or "").strip(), str(pv or "").strip()
                            if pks and pvs:
                                prop_cands.setdefault(f"prop::{pks}", []).append({"name": pvs, "weight": 0.85})
                                merged_mf["prop_renames"][pks] = pvs
                        for bucket in ("site_resolutions", "classes", "css_prefixes"):
                            if isinstance(sl_mf.get(bucket), dict):
                                merged_mf[bucket].update(sl_mf[bucket])

                    # Build scope-qualified merged candidate table for Z3 MaxSMT before `apply-js`!
                    unit_pins = {**pre_renames, **pinned_locked}
                    merged_cand_map: dict[str, list[dict[str, Any]]] = {
                        k: [{"name": v, "weight": 0.99}] for k, v in unit_pins.items()
                    }
                    for b in js_b:
                        k = str(b["key"])
                        if k in unit_pins:
                            continue
                        if k in exact_cands:
                            merged_cand_map[k] = list(exact_cands[k])
                        elif b.get("name") in orig_fallback_cands:
                            merged_cand_map[k] = list(orig_fallback_cands[b["name"]])
                    for pk_key, pc_list in prop_cands.items():
                        merged_cand_map[pk_key] = list(pc_list)

                    unit_mangled_props = ext.get("mangled_props") or []
                    z3_unit_stats: dict[str, Any] = {"ran": False}
                    if js_b or unit_mangled_props:
                        z3_syms, z3_neq = build_constraints_from_extraction(
                            js_bindings=js_b,
                            mangled_props=unit_mangled_props,
                            candidate_map=merged_cand_map,
                            pinned_v1=unit_pins,
                        )
                        z3_strict = solve_maxsmt_assignment(
                            symbols=z3_syms,
                            pairwise_neq=z3_neq,
                            allow_auto_suffix_fallback=False,
                            allow_keep_original=False,
                        )
                        if z3_strict.get("sat"):
                            z3_unit_res = z3_strict
                        else:
                            z3_unit_res = solve_maxsmt_assignment(
                                symbols=z3_syms,
                                pairwise_neq=z3_neq,
                                allow_auto_suffix_fallback=True,
                                allow_keep_original=True,
                            )
                        z3_unit_stats = {
                            "ran": True,
                            "strict_sat": bool(z3_strict.get("sat")),
                            "sat": bool(z3_unit_res.get("sat")),
                            "timed_out": bool(z3_unit_res.get("timed_out")),
                            "constraints": int(z3_unit_res.get("constraint_count", 0)),
                            "fallbacks_used": len(z3_unit_res.get("used_fallbacks") or []),
                        }
                        if isinstance(z3_unit_res.get("assignment"), dict) and z3_unit_res["assignment"]:
                            for ak, av in z3_unit_res["assignment"].items():
                                if ak.startswith("prop::"):
                                    merged_mf["prop_renames"][ak[6:]] = av
                                else:
                                    merged_mf["bindings"][ak] = av
                    merged_mf["bindings"].update(unit_pins)
                    merged_mf["summary"] = " | ".join(slice_summaries)[:180] or f"Sub-sliced {mod.get('kind', 'unit')}"
                    full_app = self.rpc.call("apply-js", {
                        "code": ext["normalized_code"],
                        "already_normalized": True,
                        "norm_sourcemap": ext.get("norm_sourcemap"),
                        "manifest": merged_mf,
                    })
                    full_fcert = self.rpc.call("verify-formal", {
                        "mode": "js",
                        "orig_code": ext["normalized_code"],
                        "ren_code": full_app.get("code") or ext["normalized_code"],
                        "prop_renames": merged_mf.get("prop_renames") or {},
                    })
                    seg_res = {
                        "ok": bool(full_app.get("ok") and full_fcert.get("formally_equivalent")),
                        "code": full_app.get("code") or ext["normalized_code"],
                        "manifest": merged_mf,
                        "stats": {
                            **(full_app.get("stats") or {}),
                            "total_tokens": sub_toks,
                            "sub_slices_mapped": len(sub_slices),
                            "z3_maxsmt": z3_unit_stats,
                            "formal_certificate": full_fcert,
                        },
                    }
                else:
                    seg_res = self.run_module_or_page(
                        mod["code"],
                        is_js_only=True,
                        ui_context=seg_ui,
                        screenshot_path=screenshot_path,
                        rendered_html=rendered_html,
                        pinned_v1=pinned_locked or None,
                        soft_hints=soft_hints or None,
                        imported_signatures=imp_sigs or None,
                        pre_extracted=ext,
                        max_retrace_rounds_override=0,
                    )

                if not seg_res.get("ok"):
                    raise RuntimeError(f"segment_verification_failed: {mid}")
                total_tokens += int((seg_res.get("stats") or {}).get("total_tokens", 0))
                mf = seg_res["manifest"]
                # Observe discovered bindings into LiveSymbolDictionary
                seg_confs = ((seg_res.get("stats") or {}).get("name_confidence") or {}).get("by_key") or {}
                for bk, bv in (mf.get("bindings") or {}).items():
                    cid = local_to_canon.get(bk)
                    if cid and bv:
                        # Deterministic pre-renames are certain; model names carry their joint probability,
                        # and a name of unknown confidence enters as provisional (never locked).
                        conf = 1.0 if bk in pre_renames else float(seg_confs.get(bk, UNKNOWN_CONFIDENCE_WEIGHT))
                        live_dict.observe(cid, bv, conf, source=mid)
                s0_exps = [v for k, v in (mf.get("bindings") or {}).items() if k.startswith("s0:")][:10]
                named_by_id[mid] = (mf.get("virtualPath") or f"src/{mid}.js", s0_exps)
                records_by_id[mid] = {
                    "mod": mod,
                    "ext": ext,
                    "pre_renames": pre_renames,
                    "local_to_canon": local_to_canon,
                    "manifest": mf,
                    "code": seg_res["code"],
                    "stats": seg_res["stats"],
                    "sourcemaps": seg_res.get("sourcemaps") or [],
                    "ui_context": seg_ui,
                }
            trace.append({"stage": f"wave_{w_idx}", "modules": [str(m["id"]) for m in waves[w_idx]]})

        # Helper: reconcile all segments via LiveSymbolDictionary + apply-js + verify-multi-chunk!
        def _reconcile_and_verify_all() -> tuple[dict[str, str], dict[str, Any]]:
            # Build global flat s0 map so cross-chunk free references stay 100% synced!
            flat_global_map: dict[str, str] = {}
            if is_flat:
                for rec in records_by_id.values():
                    rec["manifest"] = live_dict.reconcile_manifest(rec["manifest"], rec["local_to_canon"])
                    for bk, bv in (rec["manifest"].get("bindings") or {}).items():
                        if bk.startswith("s0:"):
                            orig_s0 = bk.split(":", 1)[1]
                            if orig_s0 not in flat_global_map and bv:
                                flat_global_map[orig_s0] = bv

            mc_modules = []
            apply_failed: list[str] = []
            ordered_recs = sorted(records_by_id.values(), key=lambda r: int(r["mod"].get("orig_index", 0)))
            for rec in ordered_recs:
                app = self.rpc.call("apply-js", {
                    "code": rec["ext"]["normalized_code"],
                    "already_normalized": True,
                    "norm_sourcemap": rec["ext"].get("norm_sourcemap"),
                    "manifest": rec["manifest"],
                    "cross_chunk_global_renames": flat_global_map if is_flat else None,
                })
                if app.get("ok"):
                    rec["code"] = app["code"]
                    rec["apply_stats"] = app.get("stats") or {}
                else:
                    # The reconciled manifest no longer describes rec["code"]; never certify the pair.
                    apply_failed.append(str(rec["mod"]["id"]))
                mc_modules.append({
                    "id": str(rec["mod"]["id"]),
                    "virtualPath": rec["manifest"].get("virtualPath") or f"src/{rec['mod']['id']}.js",
                    "orig_code": rec["ext"]["normalized_code"],
                    "ren_code": rec["code"],
                    "prop_renames": rec["manifest"].get("prop_renames") or {},
                    "cross_chunk_global_renames": flat_global_map if is_flat else None,
                })
            mc_cert = self.rpc.call("verify-multi-chunk", {
                "modules": mc_modules,
                "bundler": "rollup_vite_dag" if is_flat else "webpack",
            })
            if apply_failed:
                mc_cert = {**mc_cert, "formally_equivalent": False, "formal_score": 0.0, "apply_failed_modules": apply_failed}
            return flat_global_map, mc_cert

        flat_map, mc_cert = _reconcile_and_verify_all()

        # === CROSS-SEGMENT CSP COLLISION REPAIR ===
        cross_repairs = 0
        for cr_idx in range(max_cross_csp_rounds):
            col_clauses = [u for u in (mc_cert.get("unsat_clauses") or []) if u.get("kind") == "cross_chunk_root_collision"]
            if not col_clauses:
                break
            fixed_any = False
            for cl in col_clauses:
                col_name = str(cl.get("name", ""))
                col_mods = cl.get("modules") or []
                if len(col_mods) < 2:
                    continue
                target_mid = str(col_mods[1])
                rec = records_by_id.get(target_mid)
                if not rec:
                    continue
                # Find the s0 binding in target_mid that mapped to `col_name`
                hit_keys = [k for k, v in (rec["manifest"].get("bindings") or {}).items() if k.startswith("s0:") and v == col_name]
                if not hit_keys:
                    continue
                taken_global = set(flat_map.values()) | {col_name}
                cd_list = [{"key": hk, "current": col_name, "forbidden_names": sorted(taken_global)[:30], "scope": "s0"} for hk in hit_keys]
                rep_prompt = build_collision_repair_prompt(collision_details=cd_list, ui_context=rec["ui_context"])
                rep_res = self.client.sample_manifest(
                    messages=[{"role": "system", "content": SYSTEM_COLLISION_REPAIR}, {"role": "user", "content": rep_prompt}],
                    image_path=str(screenshot_path) if screenshot_path else None,
                    temperature=0.0,
                    max_tokens=512,
                )[0]
                total_tokens += int(rep_res.get("tokens", 0))
                rep_obj = rep_res.get("manifest") or {}
                rep_b = rep_obj.get("bindings") if isinstance(rep_obj.get("bindings"), dict) else rep_obj
                for hk in hit_keys:
                    cand = str((rep_b or {}).get(hk, "")).strip()
                    if not cand or cand in taken_global or not re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", cand):
                        # Deterministic fallback suffix guarantees 0 residual flat collision!
                        suf = 2
                        while f"{col_name}_{suf}" in taken_global:
                            suf += 1
                        cand = f"{col_name}_{suf}"
                    rec["manifest"]["bindings"][hk] = cand
                    cid = rec["local_to_canon"].get(hk)
                    if cid:
                        live_dict.retrace(cid, cand, source="cross_chunk_csp_repair", reason="resolve flat s0 collision", force=True)
                    taken_global.add(cand)
                    cross_repairs += 1
                    fixed_any = True
            if not fixed_any:
                break
            flat_map, mc_cert = _reconcile_and_verify_all()
            trace.append({
                "stage": f"cross_segment_csp_repair_{cr_idx + 1}",
                "repairs": cross_repairs,
                "multi_chunk_formal_ok": bool(mc_cert.get("formally_equivalent")),
                "multi_chunk_score": float(mc_cert.get("formal_score", 0.0)),
            })

        # === LAYER 5B: Hierarchical Codebase Architecture Map-Reduce Rollup ===
        arch_cards = []
        for mid_a, rec_a in sorted(records_by_id.items(), key=lambda kv: int(kv[1]["mod"].get("orig_index", 0))):
            vp_a = rec_a["manifest"].get("virtualPath") or f"src/{mid_a}.js"
            sum_a = str(rec_a["manifest"].get("summary") or "").strip()[:90]
            exps_a = [v for k, v in (rec_a["manifest"].get("bindings") or {}).items() if k.startswith("s0:")][:6]
            arch_cards.append({
                "id": mid_a,
                "wave": depth_by_id.get(mid_a, 0),
                "path": vp_a,
                "summary": sum_a,
                "exports": exps_a,
                "deps": rec_a["mod"].get("deps") or [],
            })
        architecture_map = {
            "total_segments": len(arch_cards),
            "waves": len(waves),
            "segments": arch_cards[:32],
        }
        trace.append({"stage": "layer5_architecture_rollup", "total_segments": len(arch_cards), "waves": len(waves)})

        # === INTELLIGENT INFORMATION-GAIN RANKED SOFT-PINNED RETRACE SEARCH ===
        global_retraces = 0
        global_rollbacks = 0
        if self.allow_retrace and max_retrace_segments > 0 and len(records_by_id) >= 2:
            # Rank segments by information gain: leaf/early segments whose downstream callers are now named!
            ranked: list[tuple[float, str]] = []
            for mid, rec in records_by_id.items():
                callers = callers_by_id.get(mid) or []
                coupled = rec["mod"].get("coupled_neighbors") or []
                gain = 2.5 * len(callers) + 1.0 * len(coupled) + (1.5 if depth_by_id.get(mid, 0) == 0 else 0.0)
                if gain > 0:
                    ranked.append((gain, mid))
            ranked.sort(key=lambda x: x[0], reverse=True)

            seen_global_fps: set[str] = {
                hashlib.sha256(json.dumps({mid: _manifest_fingerprint(r["manifest"]) for mid, r in sorted(records_by_id.items())}).encode()).hexdigest()[:16]
            }
            for _gain, mid in ranked[:max_retrace_segments]:
                rec = records_by_id[mid]
                # Assemble FULL bidirectional context (both deps AND newly-named downstream callers!)
                bidir_ctx: dict[str, Any] = {}
                for cid_mod in (callers_by_id.get(mid) or []):
                    if cid_mod in records_by_id:
                        cr = records_by_id[cid_mod]
                        bidir_ctx[f"caller:{cr['manifest'].get('virtualPath', cid_mod)}"] = {
                            "summary": cr["manifest"].get("summary", ""),
                            "exports": [v for k, v in (cr["manifest"].get("bindings") or {}).items() if k.startswith("s0:")][:8],
                            "snippet": cr["code"][:500],
                        }
                for nb in (rec["mod"].get("coupled_neighbors") or [])[:3]:
                    nid = str(nb.get("id", ""))
                    if nid in records_by_id and nid not in (callers_by_id.get(mid) or []):
                        nr = records_by_id[nid]
                        bidir_ctx[f"coupled:{nr['manifest'].get('virtualPath', nid)}"] = {
                            "direction": nb.get("direction"),
                            "exports": [v for k, v in (nr["manifest"].get("bindings") or {}).items() if k.startswith("s0:")][:8],
                        }
                editable_b = {k: v for k, v in (rec["manifest"].get("bindings") or {}).items() if k not in rec["pre_renames"]}
                if not editable_b:
                    continue
                rt_prompt = (
                    f"App Context:\n```json\n{json.dumps(rec['ui_context'], ensure_ascii=False)[:1000]}\n```\n\n"
                    + f"Global Codebase Architecture Map (Layer 5 Rollup):\n```json\n{json.dumps(architecture_map, ensure_ascii=False)[:1200]}\n```\n\n"
                    + f"Downstream Callers & Strongly-Coupled Neighbor Segments (now named!):\n```json\n{json.dumps(bidir_ctx, ensure_ascii=False)[:1600]}\n```\n\n"
                    + f"Current Settled Segment Manifest (`{rec['manifest'].get('virtualPath')}`):\n```json\n{json.dumps({'virtualPath': rec['manifest'].get('virtualPath'), 'bindings': editable_b, 'prop_renames': rec['manifest'].get('prop_renames') or {}}, ensure_ascii=False)[:1600]}\n```\n\n"
                    + f"Current Segment Code:\n```js\n{rec['code'][:5000]}\n```\n\n"
                    + "Now that the full app architecture, callers & coupled segments are named, return ONLY the JSON diff to refactor any settled symbol whose true domain became clearer (or `{}` if already optimal):"
                )
                rt_res = self.client.sample_manifest(
                    messages=[{"role": "system", "content": SYSTEM_RETRACE_REFACTOR}, {"role": "user", "content": rt_prompt}],
                    image_path=str(screenshot_path) if screenshot_path else None,
                    temperature=0.0,
                    max_tokens=768,
                )[0]
                total_tokens += int(rt_res.get("tokens", 0))
                patch = rt_res.get("manifest")
                if not rt_res.get("json_ok") or not isinstance(patch, dict) or not patch:
                    trace.append({"stage": f"global_retrace:{mid}", "status": "no_changes"})
                    continue

                # Snapshot state for atomic multi-chunk rollback!
                snap_manifests = {k: json.loads(json.dumps(r["manifest"])) for k, r in records_by_id.items()}
                snap_codes = {k: r["code"] for k, r in records_by_id.items()}
                snap_entries = json.loads(json.dumps(live_dict.entries))
                old_mc_score = float(mc_cert.get("formal_score", 0.0))
                old_mc_unsat = len(mc_cert.get("unsat_clauses") or [])

                mutated = []
                if isinstance(patch.get("bindings"), dict):
                    for bk, bv in patch["bindings"].items():
                        bv_s = str(bv or "").strip()
                        if (
                            bk in rec["manifest"]["bindings"]
                            and bk not in rec["pre_renames"]
                            and bv_s
                            and bv_s != rec["manifest"]["bindings"][bk]
                            and re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", bv_s)
                        ):
                            cid = rec["local_to_canon"].get(bk)
                            if cid and cid in live_dict.entries:
                                if not live_dict.retrace(cid, bv_s, source=f"global_retrace:{mid}", reason=str((patch.get("reasons") or {}).get(bk, ""))):
                                    continue
                            rec["manifest"]["bindings"][bk] = bv_s
                            mutated.append(bk)
                if not mutated:
                    continue

                gfp = hashlib.sha256(json.dumps({k: _manifest_fingerprint(r["manifest"]) for k, r in sorted(records_by_id.items())}).encode()).hexdigest()[:16]
                if gfp in seen_global_fps:
                    # Roll back cycle
                    for k, r in records_by_id.items():
                        r["manifest"] = snap_manifests[k]
                        r["code"] = snap_codes[k]
                    live_dict.entries = snap_entries
                    trace.append({"stage": f"global_retrace:{mid}", "status": "cycle_blocked"})
                    continue

                new_flat_map, new_mc_cert = _reconcile_and_verify_all()
                sound = float(new_mc_cert.get("formal_score", 0.0)) >= old_mc_score and len(new_mc_cert.get("unsat_clauses") or []) <= old_mc_unsat
                if sound:
                    flat_map, mc_cert = new_flat_map, new_mc_cert
                    seen_global_fps.add(gfp)
                    global_retraces += len(mutated)
                    trace.append({
                        "stage": f"global_retrace:{mid}",
                        "status": "committed",
                        "mutated": mutated,
                        "multi_chunk_formal_ok": bool(mc_cert.get("formally_equivalent")),
                        "multi_chunk_score": float(mc_cert.get("formal_score", 0.0)),
                    })
                else:
                    # Atomic multi-chunk rollback!
                    for k, r in records_by_id.items():
                        r["manifest"] = snap_manifests[k]
                        r["code"] = snap_codes[k]
                    live_dict.entries = snap_entries
                    global_rollbacks += 1
                    trace.append({
                        "stage": f"global_retrace:{mid}",
                        "status": "rolled_back",
                        "mutated": mutated,
                        "attempted_unsat": len(new_mc_cert.get("unsat_clauses") or []),
                    })

        ordered_out = [
            {
                "id": str(r["mod"]["id"]),
                "orig_index": r["mod"].get("orig_index", 0),
                "virtualPath": r["manifest"].get("virtualPath") or f"src/{r['mod']['id']}.js",
                "code": r["code"],
                "manifest": r["manifest"],
                "deps": r["mod"].get("deps") or [],
                "coupled_neighbors": r["mod"].get("coupled_neighbors") or [],
                "decoder_glossary": r["mod"].get("decoder_glossary") or {},
                "sourcemaps": r.get("sourcemaps") or [],
            }
            for r in sorted(records_by_id.values(), key=lambda x: int(x["mod"].get("orig_index", 0)))
        ]
        if not mc_cert.get("formally_equivalent"):
            return {"ok": False, "status": "rejected", "error": "multi_chunk_verification_failed",
                    "modules": [], "multi_chunk_certificate": mc_cert, "total_tokens": total_tokens, "trace": trace}
        return {
            "ok": True,
            "bundler": ub.get("bundler"),
            "deobfuscated": bool(ub.get("deobfuscated")),
            "segmentation_stats": ub.get("segmentation_stats") or {},
            "architecture_map": architecture_map,
            "modules": ordered_out,
            "multi_chunk_certificate": mc_cert,
            "cross_segment_repairs": cross_repairs,
            "global_retraces": global_retraces,
            "global_rollbacks": global_rollbacks,
            "live_dict_stats": live_dict.stats(),
            "total_tokens": total_tokens,
            "trace": trace,
        }
