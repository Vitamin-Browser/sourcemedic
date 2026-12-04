#!/usr/bin/env python3
"""Multi-regime real-world web page minifier (HTML + CSS + Terser JS + deep obfuscation).

Supports 5 realistic production minification regimes:
  1. standard          : HTML whitespace/comments + CSS minification + Terser --compress --mangle
  2. css_modules       : standard + hashed/short CSS class names + mangled CSS custom properties
  3. webpack_full      : css_modules + mangled HTML IDs (HTML/CSS/JS) + mangled @keyframes names
  4. aggressive_terser : css_modules + aggressive Terser (unsafe, booleans_as_integers, 3 passes, join/reduce vars)
  5. esbuild_strip     : webpack_full + unquoted HTML attributes, stripped optional type attrs, collapsed booleans, IIFE JS
"""

from __future__ import annotations

import hashlib
import re
import subprocess
from typing import Any

TERSER_BIN = "/usr/bin/terser"

_STYLE_RE = re.compile(r"(<style\b[^>]*>)([\s\S]*?)(</style>)", re.IGNORECASE)
_SCRIPT_RE = re.compile(r"(<script\b[^>]*>)([\s\S]*?)(</script>)", re.IGNORECASE)
_PRESERVE_TAG_RE = re.compile(
    r"(<(?:pre|code|textarea|script|style)\b[^>]*>[\s\S]*?</(?:pre|code|textarea|script|style)>)",
    re.IGNORECASE,
)
_INLINE_EVENT_RE = re.compile(r"""\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
_JS_IDENT_RE = re.compile(r"\b([A-Za-z_$][A-Za-z0-9_$]*)\b")
_HTML_COMMENT_RE = re.compile(r"<!--(?!\[if)[\s\S]*?-->")
_CSS_COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/")
_HEX6_SHORT_RE = re.compile(r"#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b")

_SKIP_CLASS_PREFIXES = ("fa-", "fas", "far", "fab", "bx", "ri-", "uil-", "bi-", "mdi-", "icon-", "material-", "nes-")
_JS_RESERVED = frozenset({
    "return", "this", "event", "window", "document", "console", "true", "false",
    "null", "undefined", "void", "typeof", "new", "var", "let", "const", "if", "else",
})

ALL_MODES = (
    "standard",
    "css_modules",
    "webpack_full",
    "aggressive_terser",
    "esbuild_strip",
    "obfuscated_js",
    "inline_minify",
)


def _extract_inline_event_idents(html: str) -> list[str]:
    idents: set[str] = set()
    for m in _INLINE_EVENT_RE.finditer(html):
        expr = m.group(1) or m.group(2) or ""
        for im in _JS_IDENT_RE.finditer(expr):
            tok = im.group(1)
            if tok not in _JS_RESERVED:
                idents.add(tok)
    return sorted(idents)


def minify_css(css: str) -> str:
    """Minify CSS cleanly without breaking calc(), media queries, or strings."""
    strings: list[str] = []

    def _hold_str(m: re.Match[str]) -> str:
        strings.append(m.group(0))
        return f"__CSSSTR_{len(strings) - 1}__"

    s = re.sub(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""", _hold_str, css)
    s = _CSS_COMMENT_RE.sub("", s)
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"\s*([{}:;,>~])\s*", r"\1", s)
    s = re.sub(r"\b(and|or|not)\(", r"\1 (", s)
    s = re.sub(r";}", "}", s)
    s = _HEX6_SHORT_RE.sub(r"#\1\2\3", s)
    s = re.sub(r"(?<![0-9.])0(?:px|em|rem|pt)\b", "0", s)
    s = s.strip()

    for idx, orig in enumerate(strings):
        s = s.replace(f"__CSSSTR_{idx}__", orig)
    return s


def minify_js_terser(
    js_code: str,
    *,
    toplevel: bool = True,
    reserved: list[str] | None = None,
    is_module: bool = False,
    aggressive: bool = False,
    wrap_iife: bool = False,
    timeout_s: int = 15,
) -> str:
    """Minify JavaScript using real /usr/bin/terser."""
    code = js_code.strip()
    if not code:
        return ""
    if wrap_iife and not is_module and not reserved:
        code_in = f"(()=>{{{code}}})();"
    else:
        code_in = code

    if aggressive:
        compress_opts = (
            "passes=3,unsafe=true,booleans=true,booleans_as_integers=true,"
            "conditionals=true,sequences=true,collapse_vars=true,reduce_vars=true,join_vars=true"
        )
    else:
        compress_opts = "passes=2,booleans=true,conditionals=true,sequences=true"

    cmd = [TERSER_BIN, "--compress", compress_opts]
    mangle_opts: list[str] = []
    if toplevel:
        mangle_opts.append("toplevel=true")
    if reserved:
        res_list = ",".join(f"'{r}'" for r in reserved if re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", r))
        if res_list:
            mangle_opts.append(f"reserved=[{res_list}]")
    if mangle_opts:
        cmd.extend(["--mangle", ",".join(mangle_opts)])
    else:
        cmd.append("--mangle")
    if toplevel:
        cmd.append("--toplevel")
    if is_module:
        cmd.append("--module")

    proc = subprocess.run(cmd, input=code_in, capture_output=True, text=True, timeout=timeout_s)
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip()
    if wrap_iife:
        return minify_js_terser(
            js_code, toplevel=toplevel, reserved=reserved, is_module=is_module,
            aggressive=aggressive, wrap_iife=False, timeout_s=timeout_s,
        )
    if aggressive:
        return minify_js_terser(
            js_code, toplevel=toplevel, reserved=reserved, is_module=is_module,
            aggressive=False, wrap_iife=False, timeout_s=timeout_s,
        )
    if toplevel:
        return minify_js_terser(
            js_code, toplevel=False, reserved=reserved, is_module=is_module,
            aggressive=False, wrap_iife=False, timeout_s=timeout_s,
        )
    return code


def minify_html_markup(html: str, *, strip_quotes: bool = False) -> str:
    """Collapse HTML whitespace, strip comments, and optionally strip redundant attribute quotes."""
    preserved: list[str] = []

    def _hold(m: re.Match[str]) -> str:
        preserved.append(m.group(0))
        return f"__HTMLRAW_{len(preserved) - 1}__"

    s = _PRESERVE_TAG_RE.sub(_hold, html)
    s = _HTML_COMMENT_RE.sub("", s)
    s = re.sub(r"[\r\n\t]+", " ", s)
    s = re.sub(r" {2,}", " ", s)

    if strip_quotes:
        # Strip optional type="text/css" and type="text/javascript"
        s = re.sub(r"""\s+type\s*=\s*["']text/(?:css|javascript)["']""", "", s, flags=re.IGNORECASE)
        # Collapse boolean attributes: disabled="" or disabled="disabled" -> disabled
        s = re.sub(
            r"""\b(disabled|checked|selected|readonly|required|hidden|autofocus|controls|loop|muted)\s*=\s*(?:""|''|"\1"|'\1')""",
            r"\1",
            s,
            flags=re.IGNORECASE,
        )
        # Strip quotes around simple safe single-token attribute values inside tags
        def _unquote_tag(tm: re.Match[str]) -> str:
            tag = tm.group(0)
            return re.sub(r"""(\s[a-zA-Z0-9_-]+)=["']([A-Za-z0-9_.:#-]+)["']""", r"\1=\2", tag)
        s = re.sub(r"<[a-zA-Z][^>]*>", _unquote_tag, s)

    block_tags = (
        "html|head|body|title|meta|link|style|script|div|section|article|header|footer|nav|main|"
        "aside|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|form|fieldset|legend|select|"
        "option|optgroup|figure|figcaption|blockquote|hr|br|h1|h2|h3|h4|h5|h6|p|svg|g|path|rect|"
        "circle|line|polygon|polyline|defs|linearGradient|stop|canvas|template|dialog|details|summary"
    )
    s = re.sub(rf">\s+(?=<(?:/)?(?:{block_tags})\b)", ">", s, flags=re.IGNORECASE)
    s = re.sub(rf"(</(?:{block_tags})>)\s+<", r"\1<", s, flags=re.IGNORECASE)
    s = re.sub(r"(<!doctype html>)\s+", r"\1", s, flags=re.IGNORECASE)
    s = s.strip()

    for idx, orig in enumerate(preserved):
        tag_head = orig[:10].lower()
        if tag_head.startswith(("<script", "<style")):
            s = re.sub(rf"\s*__HTMLRAW_{idx}__\s*", lambda _m, o=orig: o, s)
        else:
            s = s.replace(f"__HTMLRAW_{idx}__", orig)
    return s


def _gen_short_names(seed_str: str, count: int, kind: str) -> list[str]:
    """Generate varied real-world obfuscated names (CSS Modules hashes, webpack tokens, short prefixes)."""
    h = int(hashlib.sha256(seed_str.encode("utf-8")).hexdigest()[:12], 16)
    alphabet = "abcdefghijklmnopqrstuvwxyz"
    if kind == "var":
        prefix = ["--v", "--t", "--x", "--c", "--p"][h % 5]
        return [f"{prefix}{i}" for i in range(count)]
    if kind == "id":
        prefix = ["i", "e", "el", "_id"][h % 4]
        return [f"{prefix}{i}" for i in range(count)]
    if kind == "kf":
        prefix = ["a", "kf", "_k"][h % 3]
        return [f"{prefix}{i}" for i in range(count)]

    # CSS class name styles: short tokens + CSS Modules / styled-components hashes!
    style = h % 6
    out: list[str] = []
    for i in range(count):
        if style == 0:
            out.append(f"c{i}")
        elif style == 1:
            q, r = divmod(i, 26)
            out.append(f"_{alphabet[r]}" if q == 0 else f"_{alphabet[q - 1]}{alphabet[r]}")
        elif style == 2:
            out.append(f"x{i}")
        elif style == 3:
            # CSS Modules style short hash: _3a8f, _b1c2
            hh = hashlib.sha256(f"{seed_str}:{i}".encode()).hexdigest()[:5]
            out.append(f"_{hh}")
        elif style == 4:
            # styled-components / emotion style: sc-a1b2, css-9f3a
            hh = hashlib.sha256(f"{seed_str}:sc:{i}".encode()).hexdigest()[:5]
            out.append(f"sc-{hh}")
        else:
            hh = hashlib.sha256(f"{seed_str}:css:{i}".encode()).hexdigest()[:5]
            out.append(f"css-{hh}")
    return out


def _apply_mangling(
    html: str,
    seed_str: str,
    *,
    mangle_classes_vars: bool = True,
    mangle_ids_keyframes: bool = False,
) -> tuple[str, dict[str, dict[str, str]]]:
    """Consistently mangle CSS vars, CSS classes, and optionally HTML IDs & @keyframes across HTML/CSS/JS."""
    styles = [m.group(2) for m in _STYLE_RE.finditer(html)]
    scripts = [m.group(2) for m in _SCRIPT_RE.finditer(html)]
    all_css = "\n".join(styles)
    all_js = "\n".join(scripts)

    var_mangled_to_orig: dict[str, str] = {}
    cls_mangled_to_orig: dict[str, str] = {}
    id_mangled_to_orig: dict[str, str] = {}
    kf_mangled_to_orig: dict[str, str] = {}

    out = html

    if mangle_classes_vars:
        # 1. CSS custom properties
        css_vars = sorted({m.group(0) for m in re.finditer(r"--[a-zA-Z][a-zA-Z0-9_-]{2,}", all_css)})
        safe_vars = [
            v for v in css_vars
            if f"{v}-" not in all_js and not re.search(r"""['"`]--[^'"`]*\$\{""", all_js)
        ]
        safe_vars.sort(key=lambda x: (-len(x), x))
        var_targets = _gen_short_names(seed_str + ":var", len(safe_vars), "var")
        var_orig_to_mangled: dict[str, str] = {}
        used_vars = set(css_vars)
        for orig, target in zip(safe_vars, var_targets):
            if target in used_vars:
                continue
            var_orig_to_mangled[orig] = target
            var_mangled_to_orig[target] = orig
            used_vars.add(target)

        if var_orig_to_mangled:
            var_pat = re.compile(
                "|".join(re.escape(k) for k in var_orig_to_mangled.keys()) + r"(?![A-Za-z0-9_-])"
            )
            out = var_pat.sub(lambda m: var_orig_to_mangled[m.group(0)], out)

        # 2. CSS class names
        html_classes: set[str] = set()
        for m in re.finditer(r"""\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')""", out, flags=re.IGNORECASE):
            for tok in (m.group(1) or m.group(2) or "").split():
                if re.match(r"^[a-zA-Z][a-zA-Z0-9_-]{2,}$", tok):
                    html_classes.add(tok)

        css_no_str = _CSS_COMMENT_RE.sub("", re.sub(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""", "", all_css))
        css_classes = {
            m.group(1) for m in re.finditer(r"(?<![0-9a-zA-Z_-])\.([a-zA-Z][a-zA-Z0-9_-]{2,})\b", css_no_str)
        }
        has_dyn_cls_js = bool(
            re.search(r"""className\s*[+=]|classList\.\w+\([^)]*(?:\+|\$\{)|querySelector(?:All)?\([^)]*(?:\+|\$\{)""", all_js)
        )

        cand_cls: list[str] = []
        for cls in sorted(css_classes):
            if any(cls.startswith(p) for p in _SKIP_CLASS_PREFIXES):
                continue
            in_js = bool(re.search(rf"""(?<![A-Za-z0-9_-]){re.escape(cls)}(?![A-Za-z0-9_-])""", all_js))
            if in_js and has_dyn_cls_js:
                continue
            if cls in html_classes or in_js:
                cand_cls.append(cls)

        cand_cls.sort(key=lambda x: (-len(x), x))
        cls_targets = _gen_short_names(seed_str + ":cls", len(cand_cls), "cls")
        cls_orig_to_mangled: dict[str, str] = {}
        used_cls = html_classes | css_classes
        for orig, target in zip(cand_cls, cls_targets):
            if target in used_cls:
                continue
            cls_orig_to_mangled[orig] = target
            cls_mangled_to_orig[target] = orig
            used_cls.add(target)

        if cls_orig_to_mangled:
            cls_css_pat = re.compile(
                r"(?<![0-9a-zA-Z_-])\.(" + "|".join(re.escape(k) for k in cls_orig_to_mangled.keys()) + r")(?![A-Za-z0-9_-])"
            )

            def _rw_style(m: re.Match[str]) -> str:
                body = m.group(2)
                held: list[str] = []
                def _h(sm: re.Match[str]) -> str:
                    held.append(sm.group(0))
                    return f"__MSTR_{len(held) - 1}__"
                body = re.sub(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""", _h, body)
                body = cls_css_pat.sub(lambda cm: "." + cls_orig_to_mangled[cm.group(1)], body)
                for idx, orig_s in enumerate(held):
                    body = body.replace(f"__MSTR_{idx}__", orig_s)
                return m.group(1) + body + m.group(3)

            out = _STYLE_RE.sub(_rw_style, out)

            held_blocks: list[str] = []
            def _hold_ss(m: re.Match[str]) -> str:
                held_blocks.append(m.group(0))
                return f"__SSBLK_{len(held_blocks) - 1}__"

            out = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", _hold_ss, out, flags=re.IGNORECASE)
            out = re.sub(
                r"""\bclass\s*=\s*(["'])([^"']*)\1""",
                lambda m: f'class={m.group(1)}{" ".join(cls_orig_to_mangled.get(t, t) for t in m.group(2).split())}{m.group(1)}',
                out,
                flags=re.IGNORECASE,
            )
            for idx, blk in enumerate(held_blocks):
                out = out.replace(f"__SSBLK_{idx}__", blk)

            cls_js_dot_pat = re.compile(
                r"(?<![A-Za-z0-9_-])\.(" + "|".join(re.escape(k) for k in cls_orig_to_mangled.keys()) + r")(?![A-Za-z0-9_-])"
            )

            def _rw_script_str(sm: re.Match[str]) -> str:
                q, inner = sm.group(1), sm.group(2)
                if inner in cls_orig_to_mangled:
                    return f"{q}{cls_orig_to_mangled[inner]}{q}"
                if " " in inner and "." not in inner and not any(ch in inner for ch in "<>{}():;=/"):
                    parts = inner.split(" ")
                    if all(p in cls_orig_to_mangled for p in parts if p):
                        return f"{q}{' '.join(cls_orig_to_mangled.get(p, p) for p in parts)}{q}"
                if "." in inner:
                    return f"{q}{cls_js_dot_pat.sub(lambda cm: '.' + cls_orig_to_mangled[cm.group(1)], inner)}{q}"
                return sm.group(0)

            out = _SCRIPT_RE.sub(
                lambda m: m.group(1) + re.sub(r"""(["'])((?:\\.|[^"'\\\n])*)\1""", _rw_script_str, m.group(2)) + m.group(3),
                out,
            )

    if mangle_ids_keyframes:
        # 3. CSS @keyframes mangling
        cur_css = "\n".join(m.group(2) for m in _STYLE_RE.finditer(out))
        kfs = sorted({
            m.group(1) for m in re.finditer(r"@(?:-webkit-)?keyframes\s+([a-zA-Z][a-zA-Z0-9_-]{2,})\b", cur_css)
        })
        kfs.sort(key=lambda x: (-len(x), x))
        kf_targets = _gen_short_names(seed_str + ":kf", len(kfs), "kf")
        kf_orig_to_mangled: dict[str, str] = {}
        used_kf = set(kfs)
        for orig, target in zip(kfs, kf_targets):
            if target in used_kf:
                continue
            kf_orig_to_mangled[orig] = target
            kf_mangled_to_orig[target] = orig
            used_kf.add(target)

        if kf_orig_to_mangled:
            kf_pat = re.compile(
                r"(?<![A-Za-z0-9_-])(" + "|".join(re.escape(k) for k in kf_orig_to_mangled.keys()) + r")(?![A-Za-z0-9_-])"
            )

            def _rw_kf_style(m: re.Match[str]) -> str:
                body = m.group(2)
                # Replace in @keyframes declarations and animation(-name) values
                body = re.sub(
                    r"(@(?:-webkit-)?keyframes\s+)([a-zA-Z][a-zA-Z0-9_-]+)",
                    lambda km: km.group(1) + kf_orig_to_mangled.get(km.group(2), km.group(2)),
                    body,
                )
                body = re.sub(
                    r"(animation(?:-name)?\s*:[^;{}]+)",
                    lambda am: kf_pat.sub(lambda nm: kf_orig_to_mangled[nm.group(1)], am.group(1)),
                    body,
                )
                return m.group(1) + body + m.group(3)

            out = _STYLE_RE.sub(_rw_kf_style, out)

        # 4. Safe HTML ID mangling across HTML, CSS, and JS
        cur_js = "\n".join(m.group(2) for m in _SCRIPT_RE.finditer(out))
        has_dyn_id_js = bool(
            re.search(r"""getElementById\([^)]*(?:\+|\$\{)|querySelector(?:All)?\([^)]*#[^)]*(?:\+|\$\{)""", cur_js)
        )
        if not has_dyn_id_js:
            # Extract IDs from HTML outside script/style
            stripped_ss = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", "", out, flags=re.IGNORECASE)
            html_ids = sorted({
                m.group(2)
                for m in re.finditer(r"""\bid\s*=\s*(["'])([a-zA-Z][a-zA-Z0-9_-]{2,})\1""", stripped_ss, flags=re.IGNORECASE)
            })
            # Skip IDs referenced as bare global window properties in JS without getElementById/#
            safe_ids: list[str] = []
            for hid in html_ids:
                # Only mangle if not a bare JS identifier collision (skip if used as unquoted JS word outside strings)
                js_no_str = re.sub(r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)""", "", cur_js)
                if re.search(rf"\b{re.escape(hid)}\b", js_no_str):
                    continue
                safe_ids.append(hid)

            safe_ids.sort(key=lambda x: (-len(x), x))
            id_targets = _gen_short_names(seed_str + ":id", len(safe_ids), "id")
            id_orig_to_mangled: dict[str, str] = {}
            used_ids = set(html_ids)
            for orig, target in zip(safe_ids, id_targets):
                if target in used_ids:
                    continue
                id_orig_to_mangled[orig] = target
                id_mangled_to_orig[target] = orig
                used_ids.add(target)

            if id_orig_to_mangled:
                id_hash_pat = re.compile(
                    r"#(" + "|".join(re.escape(k) for k in id_orig_to_mangled.keys()) + r")(?![A-Za-z0-9_-])"
                )
                # Rewrite CSS `#id`
                out = _STYLE_RE.sub(
                    lambda m: m.group(1) + id_hash_pat.sub(lambda hm: "#" + id_orig_to_mangled[hm.group(1)], m.group(2)) + m.group(3),
                    out,
                )
                # Rewrite HTML id=, for=, href="#id", aria-controls=, aria-labelledby=
                held_blocks2: list[str] = []
                def _hold_ss2(m: re.Match[str]) -> str:
                    held_blocks2.append(m.group(0))
                    return f"__SS2_{len(held_blocks2) - 1}__"
                out = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", _hold_ss2, out, flags=re.IGNORECASE)
                out = re.sub(
                    r"""\b(id|for|aria-controls|aria-labelledby|aria-describedby)\s*=\s*(["'])([^"']+)\2""",
                    lambda m: f'{m.group(1)}={m.group(2)}{" ".join(id_orig_to_mangled.get(t, t) for t in m.group(3).split())}{m.group(2)}',
                    out,
                    flags=re.IGNORECASE,
                )
                out = re.sub(
                    r"""\bhref\s*=\s*(["'])#([^"']+)\1""",
                    lambda m: f'href={m.group(1)}#{id_orig_to_mangled.get(m.group(2), m.group(2))}{m.group(1)}',
                    out,
                    flags=re.IGNORECASE,
                )
                for idx, blk in enumerate(held_blocks2):
                    out = out.replace(f"__SS2_{idx}__", blk)

                # Rewrite JS string literals: getElementById('id'), '#id'
                def _rw_id_script(m: re.Match[str]) -> str:
                    body = m.group(2)
                    body = re.sub(
                        r"""(getElementById\s*\(\s*)(["'])([^"']+)\2""",
                        lambda gm: f"{gm.group(1)}{gm.group(2)}{id_orig_to_mangled.get(gm.group(3), gm.group(3))}{gm.group(2)}",
                        body,
                    )
                    body = re.sub(
                        r"""(["'])((?:\\.|[^"'\\\n])*#(?:\\.|[^"'\\\n])*)\1""",
                        lambda sm: f"{sm.group(1)}{id_hash_pat.sub(lambda hm: '#' + id_orig_to_mangled[hm.group(1)], sm.group(2))}{sm.group(1)}",
                        body,
                    )
                    return m.group(1) + body + m.group(3)

                out = _SCRIPT_RE.sub(_rw_id_script, out)

    return out, {
        "classes": cls_mangled_to_orig,
        "css_vars": var_mangled_to_orig,
        "ids": id_mangled_to_orig,
        "keyframes": kf_mangled_to_orig,
    }


def _light_obfuscate_js(js_code: str) -> str:
    """Apply realistic light JS obfuscation (hex integer literals + bracket DOM properties) on minified JS."""
    # Convert standalone decimal integers >= 16 (outside strings/hex/decimals) to hex literals like 0x64
    out_parts: list[str] = []
    i, n = 0, len(js_code)
    while i < n:
        ch = js_code[i]
        if ch in ('"', "'", "`"):
            q = ch
            j = i + 1
            while j < n:
                if js_code[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if js_code[j] == q:
                    j += 1
                    break
                j += 1
            out_parts.append(js_code[i:j])
            i = j
        else:
            j = i
            while j < n and js_code[j] not in ('"', "'", "`"):
                j += 1
            seg = js_code[i:j]
            # Convert safe standalone integer literals (16..65535) to 0x.. hex
            def _to_hex(m: re.Match[str]) -> str:
                val = int(m.group(0))
                return hex(val) if 16 <= val <= 65535 else m.group(0)
            seg = re.sub(r"(?<![A-Za-z0-9_.$])([1-9][0-9]{1,4})(?![A-Za-z0-9_.$])", _to_hex, seg)
            out_parts.append(seg)
            i = j
    return "".join(out_parts)


def _minify_inline_style_attrs(html: str) -> str:
    """Minify inline style=\"...\" attributes across HTML tags."""
    def _rw(m: re.Match[str]) -> str:
        q, body = m.group(1), m.group(2)
        return f"style={q}{minify_css(body)}{q}"
    return re.sub(r"""\bstyle\s*=\s*(["'])([^"']*)\1""", _rw, html, flags=re.IGNORECASE)


def minify_webpage(
    html: str,
    *,
    mode: str = "css_modules",
    seed_str: str = "default",
) -> tuple[str, dict[str, Any]]:
    """Minify a complete self-contained HTML5 page under one of 7 production minification regimes."""
    # Backwards-compatible alias
    if mode == "deep_mangle":
        mode = "css_modules"
    if mode not in ALL_MODES:
        raise ValueError(f"Unknown mode {mode!r}; expected one of {ALL_MODES}")

    working = html
    mangle_meta: dict[str, dict[str, str]] = {"classes": {}, "css_vars": {}, "ids": {}, "keyframes": {}}

    if mode in ("css_modules", "webpack_full", "aggressive_terser", "esbuild_strip", "obfuscated_js"):
        working, mangle_meta = _apply_mangling(
            working,
            seed_str,
            mangle_classes_vars=True,
            mangle_ids_keyframes=(mode in ("webpack_full", "esbuild_strip", "obfuscated_js")),
        )

    reserved = _extract_inline_event_idents(working)
    inline_scripts = [
        m for m in _SCRIPT_RE.finditer(working)
        if "src=" not in m.group(1).lower() and m.group(2).strip()
    ]
    use_toplevel = len(inline_scripts) == 1
    aggressive = mode in ("aggressive_terser", "obfuscated_js")
    wrap_iife = (mode in ("esbuild_strip", "obfuscated_js")) and use_toplevel and not reserved

    working = _STYLE_RE.sub(
        lambda m: m.group(1) + minify_css(m.group(2)) + m.group(3),
        working,
    )

    if mode in ("inline_minify", "esbuild_strip", "webpack_full"):
        working = _minify_inline_style_attrs(working)

    def _min_script(m: re.Match[str]) -> str:
        open_tag, body, close_tag = m.group(1), m.group(2), m.group(3)
        if "src=" in open_tag.lower() or not body.strip():
            return m.group(0)
        is_mod = bool(re.search(r"""type\s*=\s*["']?module["']?""", open_tag, re.IGNORECASE))
        type_m = re.search(r"""type\s*=\s*["']?([^"'\s>]+)["']?""", open_tag, re.IGNORECASE)
        if type_m and type_m.group(1).lower() not in ("text/javascript", "application/javascript", "module"):
            return m.group(0)
        min_js = minify_js_terser(
            body,
            toplevel=use_toplevel,
            reserved=reserved,
            is_module=is_mod,
            aggressive=aggressive,
            wrap_iife=wrap_iife,
        )
        if mode == "obfuscated_js":
            min_js = _light_obfuscate_js(min_js)
        return open_tag + min_js + close_tag

    working = _SCRIPT_RE.sub(_min_script, working)
    minified = minify_html_markup(working, strip_quotes=(mode in ("esbuild_strip", "inline_minify")))

    meta = {
        "mode": mode,
        "orig_chars": len(html),
        "minified_chars": len(minified),
        "orig_lines": len(html.splitlines()),
        "minified_lines": len(minified.splitlines()),
        "mangled_classes": mangle_meta["classes"],
        "mangled_vars": mangle_meta["css_vars"],
        "mangled_ids": mangle_meta["ids"],
        "mangled_keyframes": mangle_meta["keyframes"],
    }
    return minified, meta
