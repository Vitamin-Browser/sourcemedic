#!/usr/bin/env python3
"""Shared prompt templates, JSON manifest schema, and verifier helpers for Synthetic Source-Map v6.

Upgrades over v5:
  - Explicit lexical scope parent (`p`) on every JS binding to crush cross-scope collisions.
  - Optional `1-hop_imported_signatures` from topological dependency modules (bottom-up graph naming).
  - Rich Display Context Pack (a11y tree, intercepted fetch/XHR JSON schemas, component hints, rendered text).
  - Native 2nd-pass AST-verified Collision Repair prompt (`build_collision_repair_prompt`) driving collisions -> 0%.
  - Upgraded v6 GRPO reward with stronger collision penalty (-0.25/collision), full CSS/var coverage,
    exact subtoken F1 + virtualPath F1, sticky preservation, and cross-scope uniqueness.
"""

from __future__ import annotations

import json
import re
from typing import Any

SYSTEM_WASM_DECOMPILE = (
    "You are a WebAssembly (.wasm) decompilation and semantic recovery engine. "
    "Given `wasm-decompile` C-like pseudocode, host JS imports, WASM exports, and decoded linear-memory data strings "
    "(plus an optional live rendered screenshot when WASM drives a Canvas/WebGL app), recover clean semantic names "
    "for stripped functions (`f_a`, `f_b`, ...), globals (`g_a`, ...), and optional clean editable TypeScript/JavaScript.\n"
    'In manifest mode, output ONLY valid JSON: {"virtualPath":"src/wasm/...","summary":"...","functions":{"f_a":"semanticName"},"globals":{"g_a":"globalName"}}\n'
    'In lift mode, output ONLY valid JSON: {"virtualPath":"src/wasm/...","summary":"...","functions":{...},"globals":{...},"lifted_js":"export function ..."}'
)

SYSTEM_MANIFEST = (
    "You are a UI-conditioned JavaScript/CSS/HTML/Closure/Shadow-DOM unminifier inside a Synthetic Source-Map engine. "
    "You NEVER rewrite raw source code tokens. Instead, given deterministically normalized/de-obfuscated code, "
    "a Display Context Pack from the rendered UI (headings, controls, accessibility tree, closed Shadow DOM controls, "
    "Canvas2D text, WebGL uniforms, API JSON schemas, rendered text, optional live screenshot), optional `1-hop_imported_signatures`, "
    "a list of lexically scoped mangled symbols (`bindings` with scope parent `p`, `prop_renames` including polymorphic Closure `Owner.a` keys, "
    "`ambiguous_sites`, `classes`, `css_prefixes`, `ids`, `css_vars`, `keyframes`), and optional `pinned_v1_symbols`, output ONLY a single "
    "valid JSON rename manifest:\n"
    '{"virtualPath":"src/...","summary":"...","bindings":{"s0:a":"semanticName"},"prop_renames":{},"site_resolutions":{},"classes":{},"css_prefixes":{},"ids":{},"css_vars":{},"keyframes":{}}\n'
    "Rules:\n"
    "1. Preserve every `pinned_v1_symbols` entry verbatim (zero drift on unchanged upstream code).\n"
    "2. Use idiomatic camelCase/PascalCase for JS bindings & properties, kebab-case for CSS classes/IDs/keyframes, and `--kebab-case` for CSS vars.\n"
    "3. For polymorphic Closure properties (`OwnerA.a`, `OwnerB.a`), name each owner's property independently from its class/usage context; for `ambiguous_sites`, assign the matching owner key.\n"
    "4. Never output JS reserved words, browser globals (`window`, `document`, `fetch`, `Math`, `Date`, `Object`, `Array`, `Error`), "
    "or duplicate names within the same scope or referenced ancestor scope `p`.\n"
    "5. Cover ALL prompted `bindings`, `prop_renames`, `site_resolutions`, `classes`, `css_prefixes`, `ids`, `css_vars`, and `keyframes` keys.\n"
    "6. If semantic evidence is insufficient, keep the original binding or short property name as explicit abstention; do not invent domain meaning. "
    "Use `keep` for unresolved ambiguous sites.\n"
    "7. Output ONLY valid JSON with no markdown prose or extra text."
)

SYSTEM_COLLISION_REPAIR = (
    "You are the 2nd-pass AST Scope-Collision Repair agent in a Synthetic Source-Map v6 engine. "
    "Given a short list of JS bindings whose pass-1 semantic names collided with existing or planned names "
    "in their lexical scope chain, along with each binding's exact `forbidden` name list and usage snippet, "
    "choose a fresh, idiomatic, distinct semantic camelCase identifier NOT in `forbidden` and NOT a JS reserved word/global. "
    'Output ONLY valid JSON: {"bindings":{"s3:e":"freshSemanticName",...}}'
)

SYSTEM_CSP_SOLVER = (
    "You are the Formal Equivalence Constraint Satisfaction (CSP) Repair agent inside Web-Deminify. "
    "A static formal verifier (De Bruijn alpha-equivalence, Closure property bijection/escape analysis, "
    "and CSS/Shadow DOM selector conservation) found specific UNSAT constraint violations in a candidate rename manifest. "
    "Given ONLY the minimal UNSAT clauses and current conflicting assignments, output a minimal JSON patch "
    '(`{"bindings":{...},"prop_renames":{...},"classes":{...},"css_prefixes":{...}}`) that resolves EVERY UNSAT '
    "clause while keeping semantic, idiomatic developer names. Output ONLY valid JSON."
)

_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*\n([\s\S]*?)```", re.IGNORECASE)
_VALID_JS_ID_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")
_SPLIT_TOK_RE = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z]|$)|[0-9]+")


def group_bindings_by_scope_clusters(
    js_bindings: list[dict[str, Any]],
    max_per_slice: int = 38,
) -> list[list[dict[str, Any]]]:
    """Partition bindings into scope-coherent clusters of <= `max_per_slice` bindings.

    Keeps bindings from the same scope (and sibling scopes sharing a parent) together so
    the model never splits a scope mid-way and output manifests stay well under token caps.
    """
    if not js_bindings:
        return []
    if len(js_bindings) <= max_per_slice:
        return [js_bindings]

    # Group by scope_id preserving encounter order, sorted by parent_scope cluster
    by_scope: dict[str, list[dict[str, Any]]] = {}
    scope_parent: dict[str, str] = {}
    for b in js_bindings:
        sid = str(b.get("scope_id") or (b["key"].split(":")[0] if ":" in str(b.get("key", "")) else "s0"))
        by_scope.setdefault(sid, []).append(b)
        if sid not in scope_parent:
            scope_parent[sid] = str(b.get("parent_scope") or "")

    # Order scopes so children immediately follow their parent cluster
    ordered_sids: list[str] = []
    seen_sids: set[str] = set()
    children_map: dict[str, list[str]] = {}
    for sid, par in scope_parent.items():
        children_map.setdefault(par, []).append(sid)

    def _dfs(sid: str) -> None:
        if sid in seen_sids or sid not in by_scope:
            return
        seen_sids.add(sid)
        ordered_sids.append(sid)
        for ch in children_map.get(sid, []):
            _dfs(ch)

    for sid in by_scope:
        if scope_parent.get(sid, "") not in by_scope:
            _dfs(sid)
    for sid in by_scope:
        _dfs(sid)

    slices: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    for sid in ordered_sids:
        grp = by_scope[sid]
        if len(grp) > max_per_slice:
            if cur:
                slices.append(cur)
                cur = []
            for i in range(0, len(grp), max_per_slice):
                slices.append(grp[i : i + max_per_slice])
        elif len(cur) + len(grp) > max_per_slice:
            slices.append(cur)
            cur = list(grp)
        else:
            cur.extend(grp)
    if cur:
        slices.append(cur)
    return slices


def slice_code_around_bindings(
    code_s: str,
    js_bindings: list[dict[str, Any]] | None = None,
    mangled_props: list[dict[str, Any]] | None = None,
    max_code_chars: int = 56000,
) -> str:
    """AST-guided usage-site code slicer (JSNeat / Context2Name style).

    When a module fits within `max_code_chars`, returns it untouched.
    When longer than `max_code_chars`, instead of blindly dropping the middle, packs:
      1. All `import` / `export` lines and top/bottom framing lines
      2. Every declaration line (`b["line"]`) and ranked use-site lines (`b["use_lines"]`, `mp["lines"]`)
         with ±2 lines of enclosing context
      3. Enclosing function/class headers & string-bearing lines up to `max_code_chars`
    """
    if len(code_s) <= max_code_chars:
        return code_s
    lines = code_s.splitlines()
    n = len(lines)
    if n <= 40:
        half = max_code_chars // 2 - 40
        return code_s[:half] + "\n/* ... [middle omitted for context budget] ... */\n" + code_s[-half:]

    keep: set[int] = set()
    for i in range(min(18, n)):
        keep.add(i)
    for i in range(max(0, n - 18), n):
        keep.add(i)
    for i, ln in enumerate(lines):
        if ln.lstrip().startswith(("import ", "export ")):
            keep.add(i)

    anchor_lines: list[int] = []
    for b in (js_bindings or []):
        dl = int(b.get("line") or 0)
        if 1 <= dl <= n:
            anchor_lines.append(dl - 1)
        for ul in (b.get("use_lines") or [])[:4]:
            u = int(ul or 0)
            if 1 <= u <= n:
                anchor_lines.append(u - 1)
    for mp in (mangled_props or []):
        for pl in (mp.get("lines") or [])[:4]:
            p_idx = int(pl or 0)
            if 1 <= p_idx <= n:
                anchor_lines.append(p_idx - 1)

    cur_chars = sum(len(lines[i]) + 1 for i in keep)
    for ln_idx in anchor_lines:
        for delta in (0, -1, 1, -2, 2):
            j = ln_idx + delta
            if 0 <= j < n and j not in keep:
                add_len = len(lines[j]) + 1
                if cur_chars + add_len <= max_code_chars - 240:
                    keep.add(j)
                    cur_chars += add_len

    if cur_chars < max_code_chars - 400:
        for i, ln in enumerate(lines):
            if i in keep:
                continue
            s = ln.lstrip()
            if s.startswith(("function ", "async function ", "class ")) or '"/api/' in ln or "fetch(" in ln:
                add_len = len(ln) + 1
                if cur_chars + add_len <= max_code_chars - 240:
                    keep.add(i)
                    cur_chars += add_len

    sorted_keep = sorted(keep)
    out_lines: list[str] = []
    prev = -1
    for idx in sorted_keep:
        if prev >= 0 and idx > prev + 1:
            out_lines.append(f"/* ... [lines {prev + 2}-{idx} omitted] ... */")
        out_lines.append(lines[idx])
        prev = idx
    if prev < n - 1:
        out_lines.append(f"/* ... [lines {prev + 2}-{n} omitted] ... */")
    sliced = "\n".join(out_lines)
    if len(sliced) > max_code_chars:
        sliced = sliced[: max_code_chars - 48] + "\n/* ... [trimmed to budget] ... */"
    return sliced


def build_manifest_user_prompt(
    *,
    code_excerpt: str,
    ui_context: dict[str, Any],
    js_bindings: list[dict[str, Any]],
    css_inventory: dict[str, Any] | None = None,
    mangled_props: list[dict[str, Any]] | None = None,
    ambiguous_sites: list[dict[str, Any]] | None = None,
    closure_mode: bool = False,
    pinned_v1_symbols: dict[str, str] | None = None,
    pinned_virtual_path: str | None = None,
    imported_signatures: dict[str, Any] | None = None,
    emit_types: bool = False,
    max_code_chars: int = 56000,
    max_bindings: int = 95,
) -> str:
    """Build tight, high-signal prompt for the UI-conditioned manifest predictor (v6–v10 full-65K ctx)."""
    parts: list[str] = []

    if ui_context:
        parts.append("UI Display Context Pack:\n```json\n" + json.dumps(ui_context, ensure_ascii=False) + "\n```")

    if imported_signatures:
        parts.append(
            "1-Hop Imported Module Signatures:\n```json\n"
            + json.dumps(imported_signatures, ensure_ascii=False)[:2400]
            + "\n```"
        )

    if pinned_virtual_path or pinned_v1_symbols:
        pin_obj: dict[str, Any] = {}
        if pinned_virtual_path:
            pin_obj["virtualPath"] = pinned_virtual_path
        if pinned_v1_symbols:
            pin_obj["bindings"] = dict(list(pinned_v1_symbols.items())[:85])
        parts.append("Pinned v1 Symbols (MUST preserve verbatim):\n```json\n" + json.dumps(pin_obj, ensure_ascii=False) + "\n```")

    # Compact symbol inventory (scope parent `p`, forbidden names `forb`, usage features, ranked use sites,
    # polymorphic Closure prop owners & siblings, ambiguous sites, and CSS-in-JS/Shadow DOM dynamic prefixes!)
    inv: dict[str, Any] = {}
    if closure_mode:
        inv["closure_advanced"] = True
    if js_bindings:
        b_list = []
        for b in js_bindings[:max_bindings]:
            entry: dict[str, Any] = {
                "k": b["key"],
                "kind": b.get("kind", "var"),
                "refs": b.get("refs", 0),
                "ctx": str(b.get("snippet", ""))[:110],
            }
            if b.get("parent_scope"):
                entry["p"] = b["parent_scope"]
            forb = b.get("forbidden_names") or b.get("taken_in_scope")
            if forb:
                entry["forb"] = [str(x) for x in forb[:8]]
            if b.get("calls"):
                entry["calls"] = b["calls"][:4]
            if b.get("props"):
                entry["props"] = b["props"][:4]
            if b.get("from"):
                entry["from"] = b["from"]
            if b.get("uses"):
                entry["uses"] = [str(u)[:88] for u in b["uses"][:2]]
            b_list.append(entry)
        inv["bindings"] = b_list
    if mangled_props:
        p_list = []
        for mp in mangled_props[:56]:
            pe: dict[str, Any] = {"p": mp["name"], "refs": mp.get("refs", 1), "ctx": str(mp.get("snippet", ""))[:85]}
            if mp.get("polymorphic"):
                pe["poly"] = True
            if mp.get("owner"):
                pe["owner"] = str(mp["owner"])[:56]
            if mp.get("siblings"):
                pe["sibs"] = [str(s)[:24] for s in mp["siblings"][:5]]
            if mp.get("uses"):
                pe["uses"] = [str(u)[:88] for u in mp["uses"][:3]]
            p_list.append(pe)
        inv["prop_renames"] = p_list
    if ambiguous_sites:
        inv["ambiguous_sites"] = [
            {
                "id": a["site_id"],
                "prop": a["prop"],
                "cands": a.get("candidates", [])[:6],
                "ctx": str(a.get("snippet", ""))[:95],
            }
            for a in ambiguous_sites[:20]
        ]
    if css_inventory:
        for bucket in ("classes", "ids", "css_vars", "keyframes"):
            sub = css_inventory.get(bucket) or {}
            if sub:
                inv[bucket] = {k: str(v)[:80] for k, v in list(sub.items())[:55]}
        if css_inventory.get("dynamic_prefixes"):
            inv["css_prefixes"] = {k: str(v)[:85] for k, v in list(css_inventory["dynamic_prefixes"].items())[:25]}
        if css_inventory.get("style_snippets"):
            inv["style_snippets"] = [str(s)[:150] for s in css_inventory["style_snippets"][:6]]

    parts.append("Mangled Symbol Inventory:\n```json\n" + json.dumps(inv, ensure_ascii=False) + "\n```")

    code_s = slice_code_around_bindings(
        code_excerpt.strip(),
        js_bindings=js_bindings,
        mangled_props=mangled_props,
        max_code_chars=max_code_chars,
    )
    parts.append("Normalized Code:\n```\n" + code_s + "\n```")
    if emit_types:
        parts.append(
            "Predict the JSON rename manifest (also include optional `\"types\": {\"fnName\": {\"params\": {\"arg\": \"Type\"}, \"returns\": \"Type\"}}` for exported/key functions):"
        )
    else:
        parts.append("Predict the JSON rename manifest:")
    return "\n\n".join(parts)


def build_wasm_user_prompt(
    *,
    decompiled_code: str,
    exports: list[dict[str, Any]] | None = None,
    imports: list[dict[str, Any]] | None = None,
    data_strings: list[str] | None = None,
    functions: list[dict[str, Any]] | None = None,
    globals_list: list[dict[str, Any]] | None = None,
    ui_context: dict[str, Any] | None = None,
    lift_to_js: bool = False,
    max_code_chars: int = 44000,
) -> str:
    """Build prompt for WebAssembly (.wasm) decompilation manifest & editable JS/TS lifting."""
    parts: list[str] = []
    meta: dict[str, Any] = {}
    if exports:
        meta["exports"] = [f"{e.get('name')}({e.get('kind')})" for e in exports[:35]]
    if imports:
        meta["imports"] = [f"{i.get('module')}.{i.get('name')}" for i in imports[:30]]
    if data_strings:
        meta["data_strings"] = data_strings[:25]
    if ui_context:
        meta["ui_context"] = ui_context
    if meta:
        parts.append("WASM Binary Metadata:\n```json\n" + json.dumps(meta, ensure_ascii=False) + "\n```")

    inv: dict[str, Any] = {}
    if functions:
        inv["functions"] = [
            {
                "name": f["name"],
                "exported": bool(f.get("exported")),
                "params": [f"{p['name']}:{p['type']}" for p in (f.get("params") or [])[:8]],
                "ret": f.get("returns", "void"),
                "calls": (f.get("calls") or [])[:6],
                "mem": (f.get("mem_offsets") or [])[:6],
            }
            for f in functions[:60]
        ]
    if globals_list:
        inv["globals"] = globals_list[:20]
    parts.append("Stripped WASM Symbol Inventory:\n```json\n" + json.dumps(inv, ensure_ascii=False) + "\n```")

    code_s = decompiled_code.strip()
    if len(code_s) > max_code_chars:
        code_s = code_s[:max_code_chars] + "\n/* ... [trimmed] ... */"
    parts.append("Decompiled WASM Pseudocode (`wasm-decompile`):\n```c\n" + code_s + "\n```")
    if lift_to_js:
        parts.append(
            "Predict the JSON manifest AND clean, functionally equivalent editable JS (`lifted_js`) implementing all exported functions:"
        )
    else:
        parts.append("Predict the JSON WASM rename manifest (`virtualPath`, `summary`, `functions`, `globals`):")
    return "\n\n".join(parts)


def build_collision_repair_prompt(
    *,
    collision_details: list[dict[str, Any]],
    ui_context: dict[str, Any] | None = None,
) -> str:
    """Build ultra-compact 2nd-pass collision repair prompt for AST-verified zero-collision renaming."""
    parts: list[str] = []
    if ui_context:
        slim_ui = {k: ui_context[k] for k in ("title", "headings", "ui_strings", "ax_controls") if k in ui_context}
        if slim_ui:
            parts.append("UI Context:\n```json\n" + json.dumps(slim_ui, ensure_ascii=False)[:600] + "\n```")
    items = []
    for cd in collision_details[:35]:
        items.append({
            "k": cd["key"],
            "kind": cd.get("kind", "var"),
            "p": cd.get("parent_scope"),
            "attempted": cd.get("attempted_name", ""),
            "reason": cd.get("reason", "collision"),
            "forbidden": (cd.get("forbidden_names") or [])[:25],
            "ctx": str(cd.get("snippet", ""))[:130],
        })
    parts.append("Colliding Bindings to Disambiguate:\n```json\n" + json.dumps(items, ensure_ascii=False) + "\n```")
    parts.append("Return ONLY JSON `{\"bindings\":{...}}` with collision-free semantic names:")
    return "\n\n".join(parts)


def build_csp_repair_prompt(
    *,
    unsat_clauses: list[dict[str, Any]],
    current_manifest: dict[str, Any],
    ui_context: dict[str, Any] | None = None,
) -> str:
    """Build minimal UNSAT-core Constraint Satisfaction repair prompt from formal_equivalence_checker."""
    parts: list[str] = []
    if ui_context:
        slim = {k: ui_context[k] for k in ("title", "headings", "ax_controls") if k in ui_context}
        if slim:
            parts.append("UI Context:\n```json\n" + json.dumps(slim, ensure_ascii=False)[:500] + "\n```")
    parts.append("Formal UNSAT Constraint Violations:\n```json\n" + json.dumps(unsat_clauses[:25], ensure_ascii=False) + "\n```")
    slim_mf = {
        k: dict(list(v.items())[:40])
        for k, v in (current_manifest or {}).items()
        if k in ("bindings", "prop_renames", "classes", "css_prefixes") and isinstance(v, dict) and v
    }
    parts.append("Current Manifest Subset:\n```json\n" + json.dumps(slim_mf, ensure_ascii=False)[:1800] + "\n```")
    parts.append("Return ONLY JSON patch resolving every UNSAT clause:")
    return "\n\n".join(parts)


def parse_manifest_json(raw_text: str) -> tuple[dict[str, Any] | None, bool]:
    """Robustly parse JSON manifest from model output (tolerating optional ```json fence)."""
    s = (raw_text or "").strip()
    if not s:
        return None, False
    # Strip any thinking blocks if reasoning effort > 0 emitted them
    if "</think>" in s:
        s = s.split("</think>")[-1].strip()
    m = _JSON_FENCE_RE.search(s)
    if m:
        s = m.group(1).strip()
    try:
        obj = json.loads(s)
        if isinstance(obj, dict):
            return obj, True
    except Exception:
        pass
    l = s.find("{")
    r = s.rfind("}")
    if l >= 0 and r > l:
        try:
            obj = json.loads(s[l : r + 1])
            if isinstance(obj, dict):
                return obj, True
        except Exception:
            pass
    return None, False


def identifier_subtokens(name: str) -> set[str]:
    """Split camelCase / snake_case / kebab-case / path into lowercase semantic subtokens."""
    toks: set[str] = set()
    for part in re.split(r"[^A-Za-z0-9]+", str(name or "")):
        if not part:
            continue
        for sub in _SPLIT_TOK_RE.findall(part):
            sl = sub.lower()
            if len(sl) >= 2:
                toks.add(sl)
    return toks


def subtoken_f1(pred_name: str, gt_name: str) -> float:
    """Sub-token F1 between two semantic identifier names or virtual paths."""
    p_s = str(pred_name or "").strip()
    g_s = str(gt_name or "").strip()
    if not p_s or not g_s:
        return 0.0
    if p_s.lower() == g_s.lower():
        return 1.0
    pt = identifier_subtokens(p_s)
    gt = identifier_subtokens(g_s)
    if not pt or not gt:
        return 0.0
    inter = len(pt & gt)
    if inter == 0:
        return 0.0
    return (2.0 * inter) / float(len(pt) + len(gt))


def score_manifest_prediction(
    pred_manifest: dict[str, Any] | None,
    gt_manifest: dict[str, Any],
    *,
    pinned_v1_symbols: dict[str, str] | None = None,
    apply_stats: dict[str, Any] | None = None,
    strict_v6: bool = True,
    selective_v9: bool = False,
) -> dict[str, float]:
    """Compute the v6 composite reward:
      - R_valid     : JSON validity + legal identifiers + HARD zero-collision verifier (-0.25/collision)
      - R_semantic  : sub-token F1 against developer-authored ground-truth names + virtualPath F1
      - R_sticky    : exact preservation of pinned v1 symbols on (commit N -> N+1) pairs
      - R_coherence : FULL JS + CSS/ID/var/keyframe coverage + non-generic names + scope uniqueness
    """
    if not isinstance(pred_manifest, dict):
        return {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 0.0, "r_coherence": 0.0}

    # 1. R_valid (stronger collision penalty in v6 + strict bucket type validation so malformed lists NEVER score high!)
    r_valid = 1.0
    schema_type_error = False
    for bucket in ("bindings", "prop_renames", "classes", "ids", "css_vars", "keyframes"):
        raw_val = pred_manifest.get(bucket)
        if raw_val is not None and not isinstance(raw_val, dict):
            schema_type_error = True
            break
    col_pen = 0.25 if strict_v6 else 0.12
    inv_pen = 0.25 if strict_v6 else 0.15
    if schema_type_error:
        r_valid = 0.0
    elif apply_stats:
        cols = int(apply_stats.get("collisions", apply_stats.get("js_collisions", 0)))
        invs = int(apply_stats.get("invalid_names", apply_stats.get("js_invalid_names", 0)))
        if apply_stats.get("syntax_verified") is False:
            r_valid = 0.0
        else:
            r_valid = max(0.0, 1.0 - (cols * col_pen) - (invs * inv_pen))
    else:
        pb = pred_manifest.get("bindings") or {}
        if isinstance(pb, dict) and pb:
            bad = sum(1 for v in pb.values() if not _VALID_JS_ID_RE.match(str(v or "")))
            r_valid = max(0.0, 1.0 - (bad / max(1, len(pb))))

    # 2. R_semantic (scores what ACTUALLY LANDED in the AST when `apply_stats.applied_map` / `applied_prop_map`
    #    are provided, otherwise falls back to pred_manifest; never skips malformed/missing buckets!)
    #    In `selective_v9=True` mode, applies a selective-prediction reward:
    #      - Accurate rename (f1 >= 0.50): full +f1 credit
    #      - Hallucinated wrong domain rename (renamed != orig and f1 < 0.25): penalty (clamped at 0 per item, -0.25 drag)
    #      - Abstaining (keeping `orig`) on truly short/generic GT symbols (<=2 chars or generic id): neutral +0.35
    #      - Abstaining on rich domain GT symbols (>=4 chars): 0.0 (prevents collapse-to-abstain!)
    _GENERIC_GT = {"val", "item", "arg", "fn", "el", "cb", "err", "res", "req", "obj", "arr", "str", "num", "idx", "key", "tmp"}
    applied_b_map = apply_stats.get("applied_map") if isinstance(apply_stats, dict) and isinstance(apply_stats.get("applied_map"), dict) else None
    applied_p_map = apply_stats.get("applied_prop_map") if isinstance(apply_stats, dict) and isinstance(apply_stats.get("applied_prop_map"), dict) else None

    sem_scores: list[float] = []
    landed_hits = 0
    landed_total = 0
    for bucket in ("bindings", "prop_renames", "classes", "ids", "css_vars", "keyframes"):
        gt_b = gt_manifest.get(bucket)
        if not isinstance(gt_b, dict) or not gt_b:
            continue
        raw_pr = pred_manifest.get(bucket)
        pr_b = raw_pr if isinstance(raw_pr, dict) else {}
        use_landed = (
            (bucket == "bindings" and applied_b_map is not None and not schema_type_error)
            or (bucket == "prop_renames" and applied_p_map is not None and not schema_type_error)
        )
        landed_src = applied_b_map if bucket == "bindings" else (applied_p_map if bucket == "prop_renames" else pr_b)
        for k, gt_v in gt_b.items():
            if bucket == "bindings" and pinned_v1_symbols and k in pinned_v1_symbols:
                continue
            landed_total += 1
            orig_tok = k.split(":", 1)[1] if (bucket == "bindings" and ":" in k) else k
            if use_landed:
                pr_v = landed_src.get(k)
                if pr_v is None and pr_b.get(k) == orig_tok:
                    pr_v = pr_b.get(k)
            else:
                pr_v = pr_b.get(k)
            gt_s = str(gt_v)
            if not pr_v or not isinstance(pr_v, str):
                if selective_v9 and (len(gt_s) <= 2 or gt_s.lower() in _GENERIC_GT):
                    sem_scores.append(0.35)
                else:
                    sem_scores.append(0.0)
            else:
                landed_hits += 1
                f1_val = subtoken_f1(pr_v, gt_s)
                if selective_v9:
                    if pr_v == orig_tok:
                        # Explicit abstention: neutral credit ONLY if GT itself was short/generic
                        sem_scores.append(0.35 if (len(gt_s) <= 2 or gt_s.lower() in _GENERIC_GT) else 0.0)
                    elif f1_val < 0.25:
                        # Hallucinated wrong domain name: penalize below abstention!
                        sem_scores.append(-0.20)
                    else:
                        sem_scores.append(f1_val)
                else:
                    sem_scores.append(f1_val)

    gt_vp = str(gt_manifest.get("virtualPath") or "")
    pr_vp = str(pred_manifest.get("virtualPath") or "")
    vp_score = subtoken_f1(pr_vp, gt_vp) if (gt_vp and pr_vp) else (0.5 if pr_vp else 0.0)
    if sem_scores:
        mean_sym = max(0.0, sum(sem_scores) / len(sem_scores))
        r_semantic = 0.85 * mean_sym + 0.15 * vp_score
    else:
        r_semantic = vp_score
    landed_coverage = (landed_hits / landed_total) if landed_total > 0 else 1.0

    # 3. R_sticky
    if pinned_v1_symbols:
        pr_b = pred_manifest.get("bindings") if isinstance(pred_manifest.get("bindings"), dict) else {}
        kept = sum(
            1 for k, v in pinned_v1_symbols.items()
            if str(pr_b.get(k, "")).strip() == str(v).strip()
        )
        r_sticky = kept / max(1, len(pinned_v1_symbols))
    else:
        r_sticky = 1.0

    # 4. R_coherence (FULL JS + prop_renames + CSS/var coverage + distinct non-generic names + scope uniqueness)
    total_gt_keys = 0
    total_cov_keys = 0
    for bucket in ("bindings", "prop_renames", "classes", "ids", "css_vars", "keyframes"):
        gt_d = gt_manifest.get(bucket) if isinstance(gt_manifest.get(bucket), dict) else {}
        pr_d = pred_manifest.get(bucket) if isinstance(pred_manifest.get(bucket), dict) else {}
        if gt_d:
            total_gt_keys += len(gt_d)
            total_cov_keys += sum(1 for k in gt_d if k in pr_d and isinstance(pr_d[k], str) and pr_d[k].strip())
    covered = (total_cov_keys / total_gt_keys) if total_gt_keys > 0 else 1.0

    pb_dict = pred_manifest.get("bindings") if isinstance(pred_manifest.get("bindings"), dict) else {}
    gt_has_bindings = isinstance(gt_manifest.get("bindings"), dict) and bool(gt_manifest.get("bindings"))
    if pb_dict:
        vals = [str(v).strip() for v in pb_dict.values() if isinstance(v, str) and v.strip()]
        generic_cnt = sum(1 for v in vals if re.match(r"^(?:var|val|tmp|temp|foo|bar|baz|arg|param|fn|func|semanticVar)\d*$", v, re.I))
        non_generic = (1.0 - (generic_cnt / max(1, len(vals)))) if vals else 0.0
        by_scope: dict[str, list[str]] = {}
        for k, v in pb_dict.items():
            sc = k.split(":")[0] if ":" in k else "s0"
            by_scope.setdefault(sc, []).append(str(v).strip())
        uniq_ratios = [len(set(vs)) / max(1, len(vs)) for vs in by_scope.values()]
        scope_uniq = sum(uniq_ratios) / max(1, len(uniq_ratios))
        r_coherence = 0.45 * covered + 0.30 * non_generic + 0.25 * scope_uniq
    elif gt_has_bindings:
        r_coherence = 0.45 * covered
    else:
        r_coherence = covered

    if pinned_v1_symbols:
        reward = 0.25 * r_valid + 0.35 * r_semantic + 0.25 * r_sticky + 0.15 * r_coherence
    else:
        reward = 0.30 * r_valid + 0.50 * r_semantic + 0.20 * r_coherence

    return {
        "reward": round(reward, 4),
        "r_valid": round(r_valid, 4),
        "r_semantic": round(r_semantic, 4),
        "r_sticky": round(r_sticky, 4),
        "r_coherence": round(r_coherence, 4),
        "landed_coverage": round(landed_coverage, 4),
    }
