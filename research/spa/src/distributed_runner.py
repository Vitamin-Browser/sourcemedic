#!/usr/bin/env python3
"""Distributed Parallel De-Minification Engine for Large Production Web Pages (12 KB - 1 MB+).

Executes the 4-phase distributed pipeline on Tinker:
  Phase 1: Static AST/CSS/DOM split + mangled symbol inventory extraction (0 LLM calls, <50ms)
  Phase 2: Global Symbol-Map Planning (1 fast Tinker call -> canonical JSON rename map)
  Phase 3: Parallel Fan-Out Chunk De-Minification across N concurrent Tinker workers
           (every chunk obeys the exact same shared canonical `symbol_map`)
  Phase 4: Lossless static reassembly into a clean, complete HTML5 document
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
import time
from typing import Any

from static_splitter import reassemble_webpage, split_webpage

SYSTEM_SYMBOL_PLAN = (
    "You are a front-end reverse-engineering planner for distributed web page de-minification. "
    "Given a minified web page's outline (title, headings) and a static inventory of mangled CSS "
    "class names, HTML IDs, CSS custom properties, @keyframes, and short top-level JS symbols with "
    "short usage snippets, return ONLY a valid JSON object mapping each mangled symbol to a clean, "
    "idiomatic, descriptive semantic name under keys `classes`, `ids`, `css_vars`, and `keyframes`."
)

SYSTEM_CHUNK_DEMINIFY = (
    "You are an expert front-end reverse-engineering worker in a distributed web page de-minification "
    "pipeline. Given a single statically-split minified chunk (`css`, `js`, or `html`) and a canonical "
    "page-wide JSON `symbol_map` (`classes`, `ids`, `css_vars`, `keyframes`), de-minify ONLY this chunk "
    "into clean, idiomatic, properly indented source code. You MUST apply every applicable rename in "
    "`symbol_map` consistently and restore meaningful local JS identifier names while preserving 100% "
    "exact semantics, syntax, and structure. Return ONLY the de-minified chunk with no explanation."
)

_FENCE_ANY_RE = re.compile(r"```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```")


def _strip_fence(text: str) -> str:
    s = (text or "").strip()
    m = _FENCE_ANY_RE.search(s)
    return m.group(1).strip() if m else s


def _sample_once(sampler: Any, renderer: Any, types_mod: Any, messages: list[dict[str, str]], *, effort: float, temperature: float, max_tokens: int) -> tuple[str, int]:
    prompt_mi = renderer.build_generation_prompt(messages, effort=effort)
    sres = sampler.sample(
        prompt=prompt_mi,
        num_samples=1,
        sampling_params=types_mod.SamplingParams(
            max_tokens=max_tokens,
            temperature=temperature,
            stop=renderer.get_stop_sequences(),
        ),
    ).result()
    toks = list(sres.sequences[0].tokens)
    parsed, _ = renderer.parse_response(toks)
    content = parsed.get("content", "")
    if isinstance(content, list):
        text = "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    else:
        text = str(content)
    return text, len(toks)


def _filter_symbol_map(sym_map: dict[str, dict[str, str]], chunk_text: str) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    for bucket in ("classes", "ids", "css_vars", "keyframes"):
        raw = sym_map.get(bucket)
        if isinstance(raw, dict):
            sub = {str(k): str(v) for k, v in raw.items() if str(k) in chunk_text}
            if sub:
                out[bucket] = sub
    return out


def distributed_deminify(
    minified_html: str,
    *,
    sampler: Any,
    renderer: Any,
    types_mod: Any,
    effort: float = 0.0,
    temperature: float = 0.0,
    chunk_workers: int = 8,
    max_chunk_tokens: int = 4096,
) -> tuple[str, dict[str, Any]]:
    """Run the 4-phase distributed parallel de-minification pipeline on any size minified HTML page."""
    t0 = time.monotonic()
    plan = split_webpage(minified_html)
    inv = plan["inventory"]
    chunks = plan["chunks"]
    total_tokens = 0

    # Phase 2: Global Symbol-Map Planning (only if mangled symbols were detected statically!)
    has_mangled = any(
        bool(inv.get(k)) for k in ("mangled_classes", "mangled_ids", "mangled_css_vars", "mangled_keyframes")
    )
    symbol_map: dict[str, dict[str, str]] = {"classes": {}, "ids": {}, "css_vars": {}, "keyframes": {}}
    if has_mangled:
        plan_user = (
            "Plan a canonical semantic rename map for the following minified web page's mangled symbols.\n\n"
            "```json\n" + json.dumps(inv, ensure_ascii=False, indent=2) + "\n```"
        )
        raw_plan, plan_toks = _sample_once(
            sampler, renderer, types_mod,
            [{"role": "system", "content": SYSTEM_SYMBOL_PLAN}, {"role": "user", "content": plan_user}],
            effort=effort, temperature=temperature, max_tokens=2048,
        )
        total_tokens += plan_toks
        try:
            parsed_map = json.loads(_strip_fence(raw_plan))
            if isinstance(parsed_map, dict):
                for b in ("classes", "ids", "css_vars", "keyframes"):
                    if isinstance(parsed_map.get(b), dict):
                        symbol_map[b] = {str(k): str(v) for k, v in parsed_map[b].items()}
        except Exception:
            pass
        # Enforce 100% bijective completeness: every detected mangled symbol gets a unique canonical name
        inv_keys = {
            "classes": ("mangled_classes", "cls"),
            "ids": ("mangled_ids", "el"),
            "css_vars": ("mangled_css_vars", "--var"),
            "keyframes": ("mangled_keyframes", "anim"),
        }
        for b, (inv_k, prefix) in inv_keys.items():
            used_vals: set[str] = set()
            clean_map: dict[str, str] = {}
            raw_b = symbol_map.get(b) or {}
            # First deduplicate planned targets
            for k, v in raw_b.items():
                val = str(v).strip()
                if not val:
                    continue
                if b == "css_vars" and not val.startswith("--"):
                    val = "--" + val.lstrip("-")
                orig_val = val
                suf = 2
                while val in used_vals:
                    val = f"{orig_val}-{suf}"
                    suf += 1
                used_vals.add(val)
                clean_map[str(k)] = val
            # Fill any mangled symbol present in static inventory that the planner omitted
            inv_items = inv.get(inv_k) or {}
            keys_iter = inv_items.keys() if isinstance(inv_items, dict) else inv_items
            for idx, mk in enumerate(keys_iter, 1):
                mk_s = str(mk)
                if mk_s not in clean_map:
                    cand = f"{prefix}-{idx}"
                    while cand in used_vals:
                        idx += 1
                        cand = f"{prefix}-{idx}"
                    used_vals.add(cand)
                    clean_map[mk_s] = cand
            symbol_map[b] = clean_map

    # Phase 3: Parallel Fan-Out Chunk De-Minification across N concurrent workers!
    lang_tag = {"css": "css", "js": "javascript", "html": "html"}

    def _run_chunk(ch: dict[str, Any]) -> tuple[str, str, int]:
        kind = ch["kind"]
        local_map = _filter_symbol_map(symbol_map, ch["content"])
        user_msg = (
            f"Chunk type: `{kind}`\n"
            f"Canonical page-wide `symbol_map`:\n```json\n{json.dumps(local_map, ensure_ascii=False)}\n```\n\n"
            f"Minified {kind.upper()} chunk:\n```{lang_tag[kind]}\n{ch['content']}\n```"
        )
        raw_out, toks = _sample_once(
            sampler, renderer, types_mod,
            [{"role": "system", "content": SYSTEM_CHUNK_DEMINIFY}, {"role": "user", "content": user_msg}],
            effort=effort, temperature=temperature, max_tokens=max_chunk_tokens,
        )
        return ch["id"], _strip_fence(raw_out), toks

    deminified_by_id: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=max(1, min(chunk_workers, len(chunks)))) as pool:
        futs = [pool.submit(_run_chunk, ch) for ch in chunks]
        for fut in as_completed(futs):
            cid, out_txt, toks = fut.result()
            deminified_by_id[cid] = out_txt
            total_tokens += toks

    # Phase 4: Lossless Static Reassembly
    final_html = reassemble_webpage(plan, deminified_by_id)
    stats = {
        "mode": "distributed",
        "num_chunks": len(chunks),
        "chunk_kinds": {k: sum(1 for c in chunks if c["kind"] == k) for k in ("css", "js", "html")},
        "symbol_map_size": sum(len(v) for v in symbol_map.values()),
        "total_tokens": total_tokens,
        "elapsed_s": round(time.monotonic() - t0, 2),
    }
    return final_html, stats
