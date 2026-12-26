"""Canonical Top-Down, UI/DOM-Grounded, Cluster-Joint Structural Restoration Prompt & Parser.

Shared verbatim between production inference (`service/src/structural_restorer.py` via `/v1/map`)
and training data generation (`research/scripts/build_cluster_training_rows.py`), eliminating any
train/serve prompt or schema drift.
"""
from __future__ import annotations

import json
import re
from typing import Any

SYSTEM_CLUSTER_RESTORE = (
    "You are SourceMedic, a whole-bundle JavaScript/TypeScript structural restoration engine. "
    "Given a cohesive cluster of compiled/minified units along with page UI context (optional live "
    "screenshot, HTML/DOM outline, per-function DOM/JSX event triggers), call/callback/JSX/handler "
    "contexts, shared latent domain structs (TypeScript interfaces), connected already-restored names, "
    "and unresolved external callees, restore every unit in the cluster into clean, readable source code.\n"
    "How your code is checked (each unit separately, against the original):\n"
    "- Kept as written when it is provably equivalent: renaming any function, parameter or local is "
    "always fine, and so are these rewrites: `true`/`false` for `!0`/`!1`, `undefined` for `void 0`, "
    "`if` statements for `a && b()`, `a || b()` and `c ? x() : y()`, `if/else` returns for "
    "`return c ? x : y`, separate statements for comma sequences, one declaration per variable, "
    "early returns instead of `else`, `x += 1`, `a.b` for `a[\"b\"]`, `a?.b` and `a ?? b` for "
    "their lowered forms, template literals without substitutions.\n"
    "- Other restructuring is run against the original in a sandbox and kept only if results, "
    "calls into other code and argument mutation all match.\n"
    "- Otherwise only your names are kept, on the original structure. So never change behaviour: "
    "keep every string, number, regex, operator and exported name exactly; do not "
    "add, drop or reorder calls or side effects; give every variable its own name and never reuse "
    "the name of something defined outside the unit for a local.\n"
    "- Property keys a minifier shortened (`o.h`, `{h: 1}`, `_0x1a`, `$a`) may be given real names: use the "
    "same name for the same key everywhere. A key is renamed with the objects it belongs to, across "
    "the whole file (an imported module's export where it is defined too), only where the "
    "objects never leave the code (not serialized, sent, stored, reflected on or shared with the page); "
    "keep readable keys, DOM and library properties exactly.\n"
    "Rules:\n"
    "1. Names of things defined outside a unit (other units' functions, globals) are only proposals: "
    "use them consistently, and put the name you would give an unresolved callee in `callee_hints`.\n"
    "2. Use DOM/event triggers, page content, screenshots, call sites, argument shapes, and latent structs "
    "to choose clear domain names for functions, parameters, locals, and `type_names`. Never invent semantic "
    "names, types, or units for unused parameters that have no body references and no call-site evidence; "
    "keep their original minified name.\n"
    "3. Return ONLY valid JSON matching the requested schema: "
    '{"module_path":"src/...","module_summary":"...","units":{"<unit_id>":{"restored_name":"...","summary":"...","code":"..."}},'
    '"type_names":{},"callee_hints":{},"property_names":{}}.'
)

REPAIR_INSTRUCTIONS = (
    "Some units were not kept as you wrote them. For each one below you get what differs from the "
    "original (quoted from both), what a runtime comparison found, and which of your names were "
    "used. Fix only those problems: keep your names, undo the behaviour changes. Return the same "
    "JSON shape with `units` containing only these unit ids: {ids}."
)


SYSTEM_CLUSTER_RENAME_MANIFEST = (
    "You are SourceMedic, a whole-bundle JavaScript/TypeScript semantic restoration engine. "
    "Given a cohesive cluster of compiled/minified units along with page UI context (optional live "
    "screenshot, HTML/DOM outline, per-function DOM/JSX event triggers), enclosing state bindings, "
    "call/callback/JSX/handler contexts, shared latent domain structs, connected already-restored names, "
    "and safe renamable property families, propose clear, idiomatic domain names for EVERY unit and its "
    "minified parameters, locals, outer bindings, and internal property families.\n"
    "Rules:\n"
    "1. Do NOT rewrite the JavaScript code body—return ONLY the compact rename manifest JSON so "
    "SourceMedic's AST engine applies every rename with 100% guaranteed alpha-equivalence.\n"
    "2. You MUST include an entry in `units` for EVERY unit ID listed under `## Units To Restore Jointly` "
    "(using the exact `<unit_id>` key!). For each unit, set `restored_name`, a concise `summary`, and "
    "`renames`: map EVERY listed local/param binding ID in `Bindings to rename` (in order) to a "
    "CONCISE, natural, idiomatic JavaScript identifier—the exact short 1–2 word name a developer "
    "actually writes in source code (e.g. `item`, `row`, `card`, `el`, `ev`, `btn`, `idx`, `i`, `key`, "
    "`val`, `list`, `data`, `state`, `count`, `total`, `err`, `res`, `node`, `cfg`, `opts`). Avoid "
    "over-engineered 3–4 word names like `currentReleaseCardContainerElement`. Never map two different "
    "bindings in the same unit to the same name, never collide a local with a global or outer reference, "
    "and never invent semantic names, types, or units for unused parameters that have no body references "
    "and no call-site evidence (keep their original minified name).\n"
    "3. Put names for unresolved external callees and outer state variables in `callee_hints`, shared "
    "struct names in `type_names`, and concise idiomatic internal property family names (keyed by family "
    "ID e.g. `f0`, `f1`, using the object-literal `sample` hints) in `property_names`.\n"
    "4. Return ONLY valid JSON matching the schema: "
    '{"module_path":"src/...","module_summary":"...","units":{"<unit_id>":{"restored_name":"...","summary":"...","renames":{"e_1":"item","t":"total"}}},'
    '"type_names":{},"callee_hints":{},"property_names":{}}.'
)


def build_repair_message(feedback_blocks: list[str], unit_ids: list[str]) -> str:
    """The user turn of a repair round: located, per-unit feedback for the units that fell short."""
    return REPAIR_INSTRUCTIONS.format(ids=", ".join(unit_ids)) + "\n\n" + "\n\n".join(b for b in feedback_blocks if b)


def _compact_json(obj: Any, max_chars: int = 12000) -> str:
    txt = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return txt if len(txt) <= max_chars else txt[: max_chars - 3] + "..."


def build_cluster_messages(cluster_pack: dict[str, Any], *, mode: str = "rewrite") -> list[dict[str, Any]]:
    """Build the canonical [system, user] messages for a `GlobalBeliefPropagator` cluster pack.

    Sections are strictly ordered from most static -> most dynamic to maximize KV prefix cache
    hit rates across clusters, multi-file waves, and repair turns on Tinker and on
    OpenAI-compatible servers (vLLM, SGLang, llama.cpp, OpenAI, Gemini):
      1. Page-level context (`## Page & UI Context`) — identical across every file & cluster on the page
      2. File-level context (`## Entry / Bootstrap Context`) — identical across clusters in one file
      3. Module-level context (`## Module`) — identical across clusters in one module
      4. Cluster-specific static & dynamic propagation context + units to restore
    """
    sections: list[str] = []

    header = cluster_pack.get("app_context_header") or {}
    ui_ctx = header.get("ui_context") or {}
    if ui_ctx:
        sections.append("## Page & UI Context\n" + _compact_json(ui_ctx, 2600))

    entry_ctx = cluster_pack.get("entry_context") or []
    if entry_ctx:
        sections.append("## Entry / Bootstrap Context\n```js\n" + "\n".join(str(s) for s in entry_ctx[:4]) + "\n```")

    mod = cluster_pack.get("module") or {}
    mod_neighbors = mod.get("neighbors") or []
    sections.append(
        f"## Module\npath: {mod.get('path') or 'src/app.js'}\n"
        f"exports: {json.dumps(mod.get('exports') or [])}\n"
        + (f"summary: {mod['summary']}\n" if mod.get("summary") else "")
        + (f"neighbors: {_compact_json(mod_neighbors[:4], 480)}\n" if mod_neighbors else "")
    )

    fw_hints = cluster_pack.get("framework_hints") or []
    if fw_hints:
        sections.append("## Framework / Bundler Pattern Hints\n" + "\n".join(f"- {h}" for h in fw_hints[:4]))

    dom_trigs = cluster_pack.get("dom_event_triggers") or []
    if dom_trigs:
        lines = []
        for t in dom_trigs[:20]:
            lbl = t.get("label") or t.get("element") or t.get("selector") or "element"
            lines.append(f"- `{t.get('emitted') or t.get('symbol')}` <- `{t.get('event')}` on {lbl} ({t.get('source')})")
        sections.append("## DOM / JSX Event Triggers\n" + "\n".join(lines))

    latent = cluster_pack.get("latent_types") or []
    if latent:
        ifaces = [f"// {t['id']} (shared across {t.get('shared_across_units', 1)} units)\n{t['ts_interface']}" for t in latent[:8]]
        sections.append("## Latent Domain Structs\n```ts\n" + "\n".join(ifaces) + "\n```")

    enclosing = cluster_pack.get("enclosing_bindings") or {}
    if enclosing:
        sections.append("## Enclosing State & Module Bindings (non-function declarations referenced by this cluster)\n" + _compact_json(enclosing, 2600))

    renamable_props = cluster_pack.get("renamable_properties") or []
    if renamable_props:
        compact_props = [
            {k: v for k, v in p.items() if k in ("family", "key", "sites", "peer_family", "alias_hint", "sample")}
            for p in renamable_props[:24]
            if isinstance(p, dict) and p.get("key")
        ]
        if compact_props:
            sections.append(
                "## Safe Renamable Property Keys (internal to this bundle; rename consistently in code or map family IDs in `property_names`, keep all other keys exact)\n"
                + _compact_json(compact_props, 4800)
            )

    cross_imports = cluster_pack.get("cross_file_imports") or {}
    if cross_imports:
        sections.append("## Cross-File Imports & Provider Signatures\n" + _compact_json(cross_imports, 2400))

    connected = cluster_pack.get("connected_names") or {}
    if connected:
        sections.append("## Connected Known Symbols\n" + _compact_json(connected, 2000))

    known_props = cluster_pack.get("known_prop_names") or {}
    if known_props:
        sections.append("## Already-Restored Property Keys (reuse these exact names)\n" + _compact_json(known_props, 1200))

    inbox = cluster_pack.get("propagation_inbox") or []
    if inbox:
        sections.append("## Recent Global Discoveries\n" + _compact_json(inbox[-6:], 1200))

    ext_callees = cluster_pack.get("external_callees_to_name") or []
    if ext_callees:
        sections.append("## Unresolved External Callees (propose `callee_hints`)\n" + _compact_json(ext_callees[:16], 3000))

    unit_blocks: list[str] = []
    for u in cluster_pack.get("units") or []:
        meta: dict[str, Any] = {
            "unit_id": u["unit_id"],
            "emitted_name": u["emitted_name"],
            "exports": u.get("exports") or [],
        }
        if u.get("dom_event_triggers"):
            meta["dom_triggers"] = [
                f"{t.get('event')} on {t.get('label') or t.get('element') or t.get('selector')}"
                for t in u["dom_event_triggers"][:5]
            ]
        if u.get("inherited_dom_triggers"):
            meta["inherited_dom_triggers"] = [
                f"via {t.get('via_caller_restored') or t.get('via_caller')}: {t.get('event')} on {t.get('label') or t.get('element') or t.get('selector')}"
                for t in u["inherited_dom_triggers"][:5]
            ]
        if u.get("caller_sites"):
            meta["caller_sites"] = u["caller_sites"][:10]
        if u.get("caller_context_2hop"):
            meta["caller_context_2hop"] = u["caller_context_2hop"][:3]
        if u.get("caller_arg_shapes"):
            meta["caller_arg_shapes"] = u["caller_arg_shapes"]
        if u.get("return_value_props"):
            meta["return_value_props"] = u["return_value_props"]
        if u.get("incoming_top_down_hints"):
            meta["top_down_hint"] = u["incoming_top_down_hints"]
        if u.get("exported_as"):
            meta["exported_as"] = u["exported_as"]
        if u.get("webpack_runtime_role"):
            meta["webpack_runtime_role"] = u["webpack_runtime_role"]
        if u.get("top_down_refine_note"):
            meta["top_down_refine_note"] = u["top_down_refine_note"]
        if mode == "rename_manifest" and u.get("literal_previews"):
            meta["literal_previews"] = u["literal_previews"]

        display_code = (u.get("elided_code") if mode == "rename_manifest" else None) or u.get("code") or ""
        block = (
            f"### Unit `{u['unit_id']}` (emitted: `{u['emitted_name']}`)\n"
            f"Context: {_compact_json(meta, 2400)}\n"
            f"```js\n{display_code}\n```"
        )
        if mode == "rename_manifest":
            ids_info = u.get("identifiers") or {}
            ordered = ids_info.get("ordered_bindings") or []
            if ordered:
                lines = [
                    f"- `{b['id']}` ({b.get('kind') or 'local'}): `{b['hint']}`" if b.get("hint") else f"- `{b['id']}` ({b.get('kind') or 'local'})"
                    for b in ordered[:160]
                ]
                block += "\nBindings to rename (in execution order):\n" + "\n".join(lines)
            outer_refs = ids_info.get("outer_refs") or []
            if outer_refs:
                block += f"\nOuter referenced bindings: {json.dumps(outer_refs[:32])}"
        # Known code that resembles the unit (a library function, an earlier recovery): the
        # shipped code may differ, so it guides names and shape and is never copied blindly.
        similar = u.get("similar_known") or {}
        for i, hint in enumerate(([similar] if similar.get("code") else []) + list(similar.get("nested") or [])):
            ref = hint.get("ref") or {}
            where = f" from `{ref.get('package')}@{ref.get('version')}` `{ref.get('file')}`" if ref.get("package") else ""
            what = "Similar known code" if i == 0 and similar.get("code") else "Known code matching a function inside this unit"
            block += f"\n{what}{where} ({hint.get('level')} match):\n```js\n{hint['code']}\n```"
        unit_blocks.append(block)

    sections.append("## Units To Restore Jointly\n" + "\n\n".join(unit_blocks))

    sys_prompt = SYSTEM_CLUSTER_RENAME_MANIFEST if mode == "rename_manifest" else SYSTEM_CLUSTER_RESTORE
    return [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": "\n\n".join(sections)},
    ]


_SALVAGE_NONEMPTY_DICT_KEYS = ("units", "property_names", "callee_hints", "type_names", "subsystems")


def _salvage_truncated_json(text: str) -> dict[str, Any] | None:
    """Recover completed entries from a cluster JSON object truncated near max_tokens."""
    start = text.find("{")
    if start < 0:
        return None
    in_str = False
    escape = False
    stack: list[str] = []
    candidates: list[tuple[int, list[str]]] = []
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{" or ch == "[":
            stack.append(ch)
        elif ch == "}" or ch == "]":
            if not stack:
                break
            expected = "{" if ch == "}" else "["
            if stack[-1] != expected:
                break
            stack.pop()
            if stack:
                candidates.append((i + 1, list(stack)))
        elif ch == "," and len(stack) >= 2:
            candidates.append((i, list(stack)))
    if not candidates:
        return None
    for pos, st in reversed(candidates[-32:]):
        prefix = text[start:pos].rstrip()
        if prefix.endswith(","):
            prefix = prefix[:-1].rstrip()
        suffix = "".join("}" if c == "{" else "]" for c in reversed(st))
        try:
            obj = json.loads(prefix + suffix)
        except ValueError:
            continue
        if isinstance(obj, dict) and any(isinstance(obj.get(k), dict) and len(obj[k]) > 0 for k in _SALVAGE_NONEMPTY_DICT_KEYS):
            return obj
    return None


def parse_cluster_json(raw: str) -> tuple[dict[str, Any], bool]:
    """Parse a model's JSON cluster-restoration response, stripping optional markdown fences."""
    text = str(raw or "").strip()
    if not text:
        return {}, False
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.IGNORECASE)
    if fence:
        text = fence.group(1).strip()
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj, True
    except ValueError:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        try:
            obj = json.loads(text[start : end + 1])
            if isinstance(obj, dict):
                return obj, True
        except ValueError:
            pass
    salvaged = _salvage_truncated_json(text)
    if salvaged is not None:
        return salvaged, True
    return {}, False
