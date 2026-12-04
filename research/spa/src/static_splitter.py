#!/usr/bin/env python3
"""Static AST/CSS/DOM splitter, shared symbol inventory extractor, and lossless reassembler
for distributed parallel de-minification of large production web pages (12 KB - 1 MB+).

Pipeline:
  1. split_webpage(minified_html) -> SplitPlan:
     - Extracts a lossless HTML skeleton with placeholders
     - Splits <style> blocks strictly at top-level CSS rule/at-rule boundaries
     - Splits <script> blocks via Acorn AST (src/js_chunker.mjs) at valid statement boundaries
     - Splits large <body> markup at top-level element boundaries
     - Extracts a compact cross-page mangled symbol inventory (classes, IDs, CSS vars,
       @keyframes, top-level JS symbols) for Phase 1 Global Symbol-Map planning
  2. reassemble_webpage(plan, deminified_chunks_by_id) -> complete HTML5 document
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
from typing import Any

JS_CHUNKER = Path(__file__).resolve().parent / "js_chunker.mjs"
_STYLE_RE = re.compile(r"(<style\b[^>]*>)([\s\S]*?)(</style>)", re.IGNORECASE)
_SCRIPT_RE = re.compile(r"(<script\b[^>]*>)([\s\S]*?)(</script>)", re.IGNORECASE)
_BODY_RE = re.compile(r"(<body\b[^>]*>)([\s\S]*?)(</body>)", re.IGNORECASE)

_MANGLED_TOKEN_RE = re.compile(
    r"^(?:[a-zA-Z][0-9]{1,2}|_[a-zA-Z]{1,2}|_[0-9a-f]{4,6}|(?:sc|css|svelte)-[0-9a-zA-Z]{4,8}|el[0-9]{1,2}|i[0-9]{1,2}|a[0-9]{1,2}|kf[0-9]{1,2}|_id[0-9]{1,2})$"
)
_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
})


def split_css_rules(css: str, max_chunk_chars: int = 3800) -> list[str]:
    """Split CSS cleanly at top-level rule / @media / @keyframes boundaries (never mid-block!)."""
    rules: list[str] = []
    n = len(css)
    i = 0
    start = 0
    depth = 0
    in_str: str | None = None

    while i < n:
        ch = css[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_str = ch
            i += 1
            continue
        if ch == "/" and i + 1 < n and css[i + 1] == "*":
            end_c = css.find("*/", i + 2)
            i = (end_c + 2) if end_c != -1 else n
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth = max(0, depth - 1)
            if depth == 0:
                seg = css[start : i + 1].strip()
                if seg:
                    rules.append(seg)
                start = i + 1
        elif ch == ";" and depth == 0:
            # Top-level @import / @charset / @layer statement
            seg = css[start : i + 1].strip()
            if seg:
                rules.append(seg)
            start = i + 1
        i += 1

    tail = css[start:].strip()
    if tail:
        rules.append(tail)

    if not rules:
        return [css] if css.strip() else []

    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for r in rules:
        if cur and cur_len + len(r) + 1 > max_chunk_chars:
            chunks.append("\n".join(cur))
            cur = [r]
            cur_len = len(r)
        else:
            cur.append(r)
            cur_len += len(r) + 1
    if cur:
        chunks.append("\n".join(cur))
    return chunks


def split_js_ast(code: str, max_chunk_chars: int = 4200) -> dict[str, Any]:
    """Split JS via Acorn AST (src/js_chunker.mjs)."""
    proc = subprocess.run(
        ["node", str(JS_CHUNKER)],
        input=json.dumps({"code": code, "max_chunk_chars": max_chunk_chars}),
        capture_output=True, text=True, timeout=15,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return json.loads(proc.stdout)
    return {"ok": False, "wrapper_prefix": "", "wrapper_suffix": "", "chunks": [code], "top_symbols": []}


def split_html_body(body_inner: str, max_chunk_chars: int = 4000) -> list[str]:
    """Split inner <body> HTML at top-level element boundaries (never mid-tag or mid-subtree)."""
    if len(body_inner) <= max_chunk_chars:
        return [body_inner]

    # Walk tags while tracking depth (ignoring script/style/comment/quotes)
    tag_re = re.compile(r"<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?</script>|<style\b[^>]*>[\s\S]*?</style>|<(/?)([a-zA-Z][a-zA-Z0-9:-]*)\b([^>]*?)(/?)>", re.I)
    segments: list[str] = []
    depth = 0
    seg_start = 0

    for m in tag_re.finditer(body_inner):
        full = m.group(0)
        if full.startswith("<!--") or full.lower().startswith(("<script", "<style")):
            if depth == 0:
                seg = body_inner[seg_start : m.end()]
                if seg.strip():
                    segments.append(seg)
                    seg_start = m.end()
            continue
        is_close = bool(m.group(1))
        tag_name = (m.group(2) or "").lower()
        self_close = bool(m.group(4)) or tag_name in _VOID_TAGS
        if not is_close and not self_close:
            depth += 1
        elif is_close:
            depth = max(0, depth - 1)
        if depth == 0:
            seg = body_inner[seg_start : m.end()]
            if seg.strip():
                segments.append(seg)
                seg_start = m.end()

    tail = body_inner[seg_start:]
    if tail.strip():
        segments.append(tail)

    if not segments:
        return [body_inner]

    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for seg in segments:
        if cur and cur_len + len(seg) > max_chunk_chars:
            chunks.append("".join(cur))
            cur = [seg]
            cur_len = len(seg)
        else:
            cur.append(seg)
            cur_len += len(seg)
    if cur:
        chunks.append("".join(cur))
    return chunks


def extract_symbol_inventory(html: str, js_top_symbols: list[dict[str, str]]) -> dict[str, Any]:
    """Extract a compact inventory of mangled classes, IDs, CSS vars, @keyframes, and JS globals."""
    stripped_ss = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", "", html, flags=re.I)
    styles = "\n".join(m.group(2) for m in _STYLE_RE.finditer(html))

    classes: set[str] = set()
    for m in re.finditer(r"""\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", stripped_ss, re.I):
        for tok in (m.group(1) or m.group(2) or m.group(3) or "").split():
            if _MANGLED_TOKEN_RE.match(tok):
                classes.add(tok)

    ids: set[str] = set()
    for m in re.finditer(r"""\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", stripped_ss, re.I):
        val = (m.group(1) or m.group(2) or m.group(3) or "").strip()
        if _MANGLED_TOKEN_RE.match(val):
            ids.add(val)

    css_vars = sorted({
        m.group(0) for m in re.finditer(r"--(?:[a-z][0-9]{1,2}|[a-z])\b", styles)
    })
    keyframes = sorted({
        m.group(1) for m in re.finditer(r"@(?:-webkit-)?keyframes\s+([a-zA-Z0-9_-]+)", styles)
        if _MANGLED_TOKEN_RE.match(m.group(1))
    })

    # Grab short CSS snippets for each mangled class/id so the Symbol-Map planner knows its visual role!
    class_ctx: dict[str, str] = {}
    for cls in sorted(classes)[:60]:
        cm = re.search(rf"\.{re.escape(cls)}\b[^{{]*\{{[^}}]{{0,120}}", styles)
        class_ctx[cls] = cm.group(0).strip() if cm else ""

    id_ctx: dict[str, str] = {}
    for hid in sorted(ids)[:40]:
        hm = re.search(rf"<[a-zA-Z0-9]+\b[^>]*\bid\s*=\s*['\"]?{re.escape(hid)}['\"]?[^>]*>[^<]{{0,60}}", stripped_ss, re.I)
        id_ctx[hid] = hm.group(0).strip()[:120] if hm else ""

    title_m = re.search(r"<title[^>]*>([\s\S]*?)</title>", html, re.I)
    title = title_m.group(1).strip() if title_m else ""
    headings = [re.sub(r"<[^>]+>", "", m.group(1)).strip() for m in re.finditer(r"<h[1-3][^>]*>([\s\S]*?)</h[1-3]>", stripped_ss, re.I)][:10]

    return {
        "title": title,
        "headings": [h for h in headings if h],
        "mangled_classes": class_ctx,
        "mangled_ids": id_ctx,
        "mangled_css_vars": css_vars[:40],
        "mangled_keyframes": keyframes[:20],
        "js_top_symbols": js_top_symbols[:45],
    }


def split_webpage(
    minified_html: str,
    *,
    max_css_chars: int = 3800,
    max_js_chars: int = 4200,
    max_html_chars: int = 4000,
) -> dict[str, Any]:
    """Statically split a minified HTML5 page into parallelizable typed chunks + lossless skeleton."""
    chunks: list[dict[str, Any]] = []
    all_js_symbols: list[dict[str, str]] = []
    cid_counter = 0

    def _next_id(prefix: str) -> str:
        nonlocal cid_counter
        cid_counter += 1
        return f"{prefix}_{cid_counter:03d}"

    # 1. Replace <style> blocks with chunk placeholders
    def _rep_style(m: re.Match[str]) -> str:
        open_t, body, close_t = m.group(1), m.group(2), m.group(3)
        if not body.strip():
            return m.group(0)
        sub_chunks = split_css_rules(body, max_chunk_chars=max_css_chars)
        phs: list[str] = []
        for sc in sub_chunks:
            cid = _next_id("css")
            chunks.append({"id": cid, "kind": "css", "content": sc})
            phs.append(f"/*__WDM_CHUNK:{cid}__*/")
        return open_t + "\n" + "\n".join(phs) + "\n" + close_t

    skel = _STYLE_RE.sub(_rep_style, minified_html)

    # 2. Replace inline <script> blocks with AST chunk placeholders
    def _rep_script(m: re.Match[str]) -> str:
        open_t, body, close_t = m.group(1), m.group(2), m.group(3)
        if "src=" in open_t.lower() or not body.strip():
            return m.group(0)
        type_m = re.search(r"""type\s*=\s*["']?([^"'\s>]+)["']?""", open_t, re.I)
        if type_m and type_m.group(1).lower() not in ("text/javascript", "application/javascript", "module"):
            return m.group(0)
        res = split_js_ast(body, max_chunk_chars=max_js_chars)
        all_js_symbols.extend(res.get("top_symbols") or [])
        phs: list[str] = []
        for sc in res["chunks"]:
            cid = _next_id("js")
            chunks.append({"id": cid, "kind": "js", "content": sc})
            phs.append(f"//__WDM_CHUNK:{cid}__")
        pref = res.get("wrapper_prefix") or ""
        suff = res.get("wrapper_suffix") or ""
        if pref or suff:
            return f"{open_t}\n{pref}\n" + "\n".join(phs) + f"\n{suff}\n{close_t}"
        return f"{open_t}\n" + "\n".join(phs) + f"\n{close_t}"

    skel = _SCRIPT_RE.sub(_rep_script, skel)

    # 3. Replace <body> markup (excluding already-placeholdered <script>/<style>) with HTML chunks
    bm = _BODY_RE.search(skel)
    if bm:
        body_open, body_inner, body_close = bm.group(1), bm.group(2), bm.group(3)
        # Hold <script> and <style> blocks inside <body> verbatim so HTML chunks don't touch them
        held_ss: list[str] = []

        def _hold_in_body(sm: re.Match[str]) -> str:
            held_ss.append(sm.group(0))
            return f"<!--__WDM_HOLD_SS:{len(held_ss) - 1}__-->"

        body_markup_only = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", _hold_in_body, body_inner, flags=re.I)
        html_subs = split_html_body(body_markup_only, max_chunk_chars=max_html_chars)
        phs: list[str] = []
        for hs in html_subs:
            if not hs.strip():
                continue
            # If chunk is ONLY hold placeholders, keep verbatim in skeleton!
            if re.fullmatch(r"(?:\s|<!--__WDM_HOLD_SS:\d+__-->)+", hs):
                phs.append(hs)
                continue
            cid = _next_id("html")
            chunks.append({"id": cid, "kind": "html", "content": hs})
            phs.append(f"<!--__WDM_CHUNK:{cid}__-->")
        new_body_inner = "\n".join(phs)
        for idx, orig_blk in enumerate(held_ss):
            new_body_inner = new_body_inner.replace(f"<!--__WDM_HOLD_SS:{idx}__-->", "\n" + orig_blk + "\n")
        skel = skel[: bm.start()] + body_open + "\n" + new_body_inner + "\n" + body_close + skel[bm.end() :]

    inventory = extract_symbol_inventory(minified_html, all_js_symbols)
    return {
        "skeleton": skel,
        "chunks": chunks,
        "inventory": inventory,
    }


def reassemble_webpage(plan: dict[str, Any], deminified_by_id: dict[str, str]) -> str:
    """Losslessly reassemble de-minified chunks back into the full HTML5 document."""
    out = plan["skeleton"]
    for ch in plan["chunks"]:
        cid = ch["id"]
        kind = ch["kind"]
        replacement = deminified_by_id.get(cid, ch["content"])
        if kind == "css":
            out = out.replace(f"/*__WDM_CHUNK:{cid}__*/", replacement, 1)
        elif kind == "js":
            out = out.replace(f"//__WDM_CHUNK:{cid}__", replacement, 1)
        else:
            out = out.replace(f"<!--__WDM_CHUNK:{cid}__-->", replacement, 1)
    return out
