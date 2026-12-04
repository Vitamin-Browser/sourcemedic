#!/usr/bin/env python3
"""Deterministic multi-dimensional verifier for web page de-minification.

Grades any candidate de-minified HTML5 page against:
  1. HTML validity (lxml) + JavaScript AST validity (Node.js Acorn)
  2. Visual rendering fidelity in headless Chrome (SSIM + pixel L1 vs ground truth)
  3. DOM & runtime fidelity in headless Chrome (0 JS errors, visible text & structural tag match)
  4. De-minification formatting quality (multi-line HTML/CSS/JS, indentation, line length, terser idioms unpacked)
  5. Semantic identifier & selector recovery (JS meaningful identifiers, CSS class/var de-mangling, semantic word overlap)
"""

from __future__ import annotations

from collections import Counter
from difflib import SequenceMatcher
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from typing import Any

from lxml import html as lxml_html
import numpy as np
from PIL import Image

CHROME_BIN = "/usr/bin/google-chrome"
NODE_BIN = "/usr/bin/node"
JS_ANALYZE = Path(__file__).resolve().parent / "js_analyze.mjs"

_STYLE_RE = re.compile(r"<style\b[^>]*>([\s\S]*?)</style>", re.IGNORECASE)
_SCRIPT_RE = re.compile(r"<script\b([^>]*)>([\s\S]*?)</script>", re.IGNORECASE)
_FENCE_RE = re.compile(r"```(?:html|htm)?\s*\n([\s\S]*?)```", re.IGNORECASE)

_STRUCTURAL_TAGS = frozenset({
    "h1", "h2", "h3", "h4", "h5", "h6", "p", "a", "button", "input", "select",
    "textarea", "form", "label", "table", "tr", "td", "th", "ul", "ol", "li",
    "nav", "header", "footer", "main", "section", "article", "aside", "canvas",
    "svg", "img", "video", "audio", "dialog", "details",
})


def extract_html(raw_text: str) -> str:
    """Extract clean HTML document from model output (stripping markdown fences if present)."""
    s = (raw_text or "").strip()
    if not s:
        return ""
    m = _FENCE_RE.search(s)
    if m:
        s = m.group(1).strip()
    # If there is leading prose before <!doctype or <html, slice from document start
    doc_m = re.search(r"<!doctype\s+html\b|<html\b", s, flags=re.IGNORECASE)
    if doc_m and doc_m.start() > 0:
        s = s[doc_m.start():].strip()
    return s


def _extract_inline_scripts(html_str: str) -> list[str]:
    scripts: list[str] = []
    for m in _SCRIPT_RE.finditer(html_str):
        attrs, body = m.group(1) or "", m.group(2) or ""
        if "src=" in attrs.lower() or not body.strip():
            continue
        type_m = re.search(r"""type\s*=\s*["']?([^"'\s>]+)["']?""", attrs, re.IGNORECASE)
        if type_m and type_m.group(1).lower() not in ("text/javascript", "application/javascript", "module"):
            continue
        scripts.append(body)
    return scripts


def _extract_inline_styles(html_str: str) -> list[str]:
    return [m.group(1) for m in _STYLE_RE.finditer(html_str) if m.group(1).strip()]


def analyze_js_blocks(html_str: str, timeout_s: int = 10) -> dict[str, Any]:
    """Run Acorn AST analysis on all inline <script> blocks in html_str."""
    scripts = _extract_inline_scripts(html_str)
    if not scripts:
        return {
            "syntax_ok": True,
            "errors": [],
            "script_count": 0,
            "total_declared": 0,
            "unique_declared": 0,
            "counted_ids": 0,
            "meaningful_ids": 0,
            "meaningful_ratio": 1.0,
            "semantic_words": [],
            "terser_artifacts": {"void0": 0, "bang_bool": 0, "seq_chains": 0, "total": 0},
        }
    proc = subprocess.run(
        [NODE_BIN, str(JS_ANALYZE)],
        input=json.dumps({"scripts": scripts}),
        capture_output=True,
        text=True,
        timeout=timeout_s,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return {
            "syntax_ok": False,
            "errors": [f"js_analyze failed: {proc.stderr[-200:]}"],
            "script_count": len(scripts),
            "total_declared": 0,
            "unique_declared": 0,
            "counted_ids": 0,
            "meaningful_ids": 0,
            "meaningful_ratio": 0.0,
            "semantic_words": [],
            "terser_artifacts": {"void0": 0, "bang_bool": 0, "seq_chains": 0, "total": 0},
        }
    return json.loads(proc.stdout)


_VENDOR_DIR_URI = (Path(__file__).resolve().parents[1] / "vendor").as_uri()


def _inject_head_guard(html_str: str, guard_script: str) -> str:
    # Map local /vendor/<name>.js scripts to local file:// URIs for offline Chrome execution
    html_str = re.sub(
        r"""(<script\b[^>]*\bsrc\s*=\s*["'])/vendor/([^"']+)(["'])""",
        lambda m: f"{m.group(1)}{_VENDOR_DIR_URI}/{m.group(2)}{m.group(3)}",
        html_str,
        flags=re.IGNORECASE,
    )
    low = html_str.lower()
    idx = low.find("<head>")
    if idx != -1:
        pos = idx + len("<head>")
        return html_str[:pos] + guard_script + html_str[pos:]
    idx2 = re.search(r"<head\b[^>]*>", html_str, flags=re.IGNORECASE)
    if idx2:
        pos = idx2.end()
        return html_str[:pos] + guard_script + html_str[pos:]
    return guard_script + html_str


_DETERMINISTIC_SHIM = (
    "window.alert=window.confirm=window.prompt=function(){};"
    "Math.random=(function(){var s=123456789;return function(){s=(s*1664525+1013904223)%4294967296;return s/4294967296;};})();"
    "(function(){var F=1781524800000,OD=Date;function FD(){if(arguments.length===0){return new OD(F);}return new (Function.prototype.bind.apply(OD,[null].concat(Array.prototype.slice.call(arguments))))();}"
    "FD.UTC=OD.UTC;FD.parse=OD.parse;FD.now=function(){return F;};FD.prototype=OD.prototype;window.Date=FD;})();"
)


def render_html_screenshot(
    html_str: str,
    out_png: Path,
    *,
    width: int = 640,
    height: int = 480,
    virtual_time_ms: int = 1000,
    timeout_s: int = 25,
) -> Path:
    """Render HTML to a deterministic RGB PNG of exact dimensions (width, height)."""
    out_png.parent.mkdir(parents=True, exist_ok=True)
    guard = f"<script>{_DETERMINISTIC_SHIM}</script>"
    safe_html = _inject_head_guard(html_str, guard)
    chrome_h_pad = 128
    with tempfile.TemporaryDirectory(prefix="wdm_png_", ignore_cleanup_errors=True) as td:
        td_path = Path(td)
        html_file = td_path / "page.html"
        profile_dir = td_path / "profile"
        raw_png = td_path / "shot.png"
        html_file.write_text(safe_html, encoding="utf-8")
        cmd = [
            CHROME_BIN,
            "--headless=new",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--metrics-recording-only",
            "--no-first-run",
            "--force-device-scale-factor=1",
            "--font-render-hinting=none",
            f"--window-size={width},{height + chrome_h_pad}",
            "--hide-scrollbars",
            f"--virtual-time-budget={virtual_time_ms}",
            f"--user-data-dir={profile_dir}",
            f"--screenshot={raw_png}",
            html_file.as_uri(),
        ]
        if os.environ.get("WEB_DEMINIFY_CHROME_NO_SANDBOX") == "1":
            cmd.insert(2, "--no-sandbox")
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)
        if res.returncode != 0 or not raw_png.is_file():
            raise RuntimeError(f"Chrome screenshot failed (rc={res.returncode}): {res.stderr[-250:]}")
        with Image.open(raw_png) as im:
            rgb = im.convert("RGB")
            if rgb.size[0] >= width and rgb.size[1] >= height:
                rgb = rgb.crop((0, 0, width, height))
            elif rgb.size != (width, height):
                rgb = rgb.resize((width, height), Image.Resampling.LANCZOS)
            rgb.save(out_png, format="PNG", optimize=True)
    return out_png


def inspect_dom_in_chrome(
    html_str: str,
    *,
    width: int = 640,
    height: int = 480,
    virtual_time_ms: int = 1200,
    timeout_s: int = 25,
) -> dict[str, Any]:
    """Load HTML in headless Chrome, capture runtime JS errors, visible text, and DOM tag profile."""
    head_guard = (
        "<script>"
        "window.__wdm_errors=[];"
        "window.addEventListener('error',function(e){window.__wdm_errors.push(String(e.message||e.error||'error'));});"
        "window.addEventListener('unhandledrejection',function(e){window.__wdm_errors.push(String(e.reason||'rejection'));});"
        f"{_DETERMINISTIC_SHIM}"
        "</script>"
    )
    tail_probe = (
        "<script>"
        "(function(){"
        "function __run(){"
        "  var tags={};"
        "  var els=document.body?document.body.querySelectorAll('*'):[];"
        "  for(var i=0;i<els.length;i++){"
        "    var t=els[i].tagName.toLowerCase();"
        "    if(t==='script'||t==='style') continue;"
        "    tags[t]=(tags[t]||0)+1;"
        "  }"
        "  var txt=(document.body&&document.body.innerText?document.body.innerText:'').replace(/\\s+/g,' ').trim();"
        "  var initErrs=(window.__wdm_errors||[]).slice(0,10);"
        "  var errStart=(window.__wdm_errors||[]).length;"
        "  var acts=0;"
        "  try{"
        "    var cands=document.querySelectorAll('button:not([disabled]),[role=\"tab\"],[role=\"button\"],summary,input[type=\"checkbox\"]:not([disabled]),input[type=\"text\"]:not([disabled])');"
        "    for(var j=0;j<cands.length&&acts<4;j++){"
        "      var el=cands[j];"
        "      var r=el.getBoundingClientRect?el.getBoundingClientRect():{width:0,height:0};"
        "      if(r.width<=0||r.height<=0) continue;"
        "      if(el.tagName.toLowerCase()==='input'&&el.type==='text'){"
        "        el.focus();el.value='test';"
        "        el.dispatchEvent(new Event('input',{bubbles:true}));"
        "        el.dispatchEvent(new Event('change',{bubbles:true}));"
        "        acts++;"
        "      }else{"
        "        if(el.type==='submit'&&el.closest&&el.closest('form')){el.closest('form').addEventListener('submit',function(ev){ev.preventDefault();},{once:true});}"
        "        el.click();acts++;"
        "      }"
        "    }"
        "  }catch(e){window.__wdm_errors.push(String(e));}"
        "  setTimeout(function(){"
        "    var postTxt=(document.body&&document.body.innerText?document.body.innerText:'').replace(/\\s+/g,' ').trim();"
        "    var postErrs=(window.__wdm_errors||[]).slice(errStart,errStart+10);"
        "    var out={"
        "      ok:true,"
        "      errors:initErrs,"
        "      interact_actions:acts,"
        "      interact_errors:postErrs,"
        "      text:txt.slice(0,20000),"
        "      post_text:postTxt.slice(0,20000),"
        "      tags:tags,"
        "      el_count:els.length,"
        "      scroll_h:document.documentElement?document.documentElement.scrollHeight:0"
        "    };"
        "    var pre=document.createElement('pre');"
        "    pre.id='__wdm_probe__';"
        "    pre.textContent=JSON.stringify(out);"
        "    (document.body||document.documentElement).appendChild(pre);"
        "  },acts>0?60:0);"
        "}"
        "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){setTimeout(__run,50);});}"
        "else{setTimeout(__run,50);}"
        "})();"
        "</script>"
    )
    safe_html = _inject_head_guard(html_str, head_guard)
    low = safe_html.lower()
    if "</body>" in low:
        idx = low.rfind("</body>")
        safe_html = safe_html[:idx] + tail_probe + safe_html[idx:]
    else:
        safe_html = safe_html + tail_probe

    with tempfile.TemporaryDirectory(prefix="wdm_dom_", ignore_cleanup_errors=True) as td:
        td_path = Path(td)
        html_file = td_path / "page.html"
        profile_dir = td_path / "profile"
        html_file.write_text(safe_html, encoding="utf-8")
        cmd = [
            CHROME_BIN,
            "--headless=new",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--no-first-run",
            f"--window-size={width},{height + 128}",
            f"--virtual-time-budget={virtual_time_ms}",
            f"--user-data-dir={profile_dir}",
            "--dump-dom",
            html_file.as_uri(),
        ]
        if os.environ.get("WEB_DEMINIFY_CHROME_NO_SANDBOX") == "1":
            cmd.insert(2, "--no-sandbox")
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)
        if res.returncode != 0:
            return {"ok": False, "errors": [f"chrome rc={res.returncode}"], "text": "", "tags": {}, "el_count": 0}
        m = re.search(r'<pre id="__wdm_probe__">(.*?)</pre>', res.stdout, flags=re.S)
        if not m:
            return {"ok": False, "errors": ["missing probe output"], "text": "", "tags": {}, "el_count": 0}
        raw = (
            m.group(1)
            .replace("&quot;", '"')
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&#39;", "'")
        )
        try:
            return json.loads(raw)
        except Exception as exc:
            return {"ok": False, "errors": [f"bad probe json: {exc}"], "text": "", "tags": {}, "el_count": 0}


# ---------------------------------------------------------------------------
# Pure-NumPy Image Metrics (SSIM & L1)
# ---------------------------------------------------------------------------

def _load_rgb_float(path_or_arr: Path | np.ndarray) -> np.ndarray:
    if isinstance(path_or_arr, np.ndarray):
        arr = path_or_arr.astype(np.float32)
        return np.clip(arr / 255.0 if arr.max() > 1.5 else arr, 0.0, 1.0)
    with Image.open(path_or_arr) as im:
        return np.asarray(im.convert("RGB"), dtype=np.float32) / 255.0


def _box_blur_2d(channel: np.ndarray, win: int = 11) -> np.ndarray:
    r = win // 2
    padded = np.pad(channel.astype(np.float64), ((r, r), (r, r)), mode="reflect")
    cs_x = np.pad(np.cumsum(padded, axis=1), ((0, 0), (1, 0)), mode="constant")
    horiz = (cs_x[:, win:] - cs_x[:, :-win]) / float(win)
    cs_y = np.pad(np.cumsum(horiz, axis=0), ((1, 0), (0, 0)), mode="constant")
    return (cs_y[win:, :] - cs_y[:-win, :]) / float(win)


def compute_image_metrics(img_a: Path | np.ndarray, img_b: Path | np.ndarray) -> tuple[float, float]:
    """Return (ssim, pixel_l1) between two RGB images."""
    a = _load_rgb_float(img_a)
    b = _load_rgb_float(img_b)
    if a.shape != b.shape:
        im_a = Image.fromarray((np.clip(a, 0, 1) * 255).astype(np.uint8)).resize(
            (b.shape[1], b.shape[0]), Image.Resampling.LANCZOS
        )
        a = np.asarray(im_a, dtype=np.float32) / 255.0
    l1 = float(np.mean(np.abs(a - b)))
    c1, c2 = 0.01 ** 2, 0.03 ** 2
    ssims = []
    for ch in range(3):
        x, y = a[:, :, ch], b[:, :, ch]
        mx = _box_blur_2d(x)
        my = _box_blur_2d(y)
        vx = np.maximum(0.0, _box_blur_2d(x * x) - mx * mx)
        vy = np.maximum(0.0, _box_blur_2d(y * y) - my * my)
        cxy = _box_blur_2d(x * y) - mx * my
        num = (2.0 * mx * my + c1) * (2.0 * cxy + c2)
        den = (mx * mx + my * my + c1) * (vx + vy + c2)
        ssims.append(float(np.mean(num / np.maximum(den, 1e-12))))
    return float(np.clip(np.mean(ssims), -1.0, 1.0)), l1


# ---------------------------------------------------------------------------
# Formatting & Semantic De-Minification Scoring
# ---------------------------------------------------------------------------

def _split_semantic_words(tokens: list[str]) -> set[str]:
    words: set[str] = set()
    for t in tokens:
        s = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", t)
        for w in re.split(r"[^a-zA-Z0-9]+", s.lower()):
            if len(w) >= 2 and not w.isdigit():
                words.add(w)
    return words


def _extract_css_tokens(html_str: str) -> tuple[set[str], set[str], set[str], set[str]]:
    """Extract (css_classes, css_vars, html_ids, keyframes) from HTML+CSS."""
    stripped_ss = re.sub(r"<(?:script|style)\b[^>]*>[\s\S]*?</(?:script|style)>", "", html_str, flags=re.IGNORECASE)
    classes: set[str] = set()
    for m in re.finditer(r"""\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", stripped_ss, flags=re.IGNORECASE):
        raw = m.group(1) or m.group(2) or m.group(3) or ""
        for tok in raw.split():
            if tok:
                classes.add(tok)
    html_ids: set[str] = set()
    for m in re.finditer(r"""\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", stripped_ss, flags=re.IGNORECASE):
        val = (m.group(1) or m.group(2) or m.group(3) or "").strip()
        if val:
            html_ids.add(val)
    styles = "\n".join(_extract_inline_styles(html_str))
    css_vars = set(re.findall(r"--[a-zA-Z][a-zA-Z0-9_-]*", styles))
    keyframes = set(re.findall(r"@(?:-webkit-)?keyframes\s+([a-zA-Z][a-zA-Z0-9_-]*)", styles))
    return classes, css_vars, html_ids, keyframes


def compute_format_score(pred_html: str, min_html: str, js_info: dict[str, Any]) -> dict[str, Any]:
    """Score how cleanly the page is formatted & unpacked (0.0 to 1.0)."""
    lines = [ln for ln in pred_html.splitlines() if ln.strip()]
    min_lines = max(1, len([ln for ln in min_html.splitlines() if ln.strip()]))
    n_lines = len(lines)

    # 1. Multi-line expansion check
    expected_min_lines = max(12, int(len(pred_html) / 90))
    line_ratio_score = min(1.0, n_lines / max(1, min(expected_min_lines, 35)))
    if n_lines <= min_lines + 2 and len(pred_html) > 400:
        line_ratio_score = 0.0

    # 2. Indentation check (fraction of lines starting with spaces/tabs)
    indented = sum(1 for ln in lines if ln.startswith(("  ", "\t")))
    indent_ratio = indented / max(1, n_lines)
    indent_score = min(1.0, indent_ratio / 0.35)

    # 3. Line length check (ignoring SVG path/data URI lines)
    measurable = [
        len(ln) for ln in lines
        if "data:image" not in ln and "<path" not in ln.lower() and "xmlns=" not in ln
    ]
    if measurable:
        measurable.sort()
        p95 = measurable[min(len(measurable) - 1, int(0.95 * len(measurable)))]
        max_len = measurable[-1]
    else:
        p95, max_len = 80, 80
    # p95 <= 120 -> 1.0, p95 >= 350 -> 0.0
    if p95 <= 120:
        len_score = 1.0
    elif p95 >= 350:
        len_score = 0.0
    else:
        len_score = 1.0 - (p95 - 120) / 230.0

    # 4. CSS multi-line formatting check
    styles = _extract_inline_styles(pred_html)
    if styles:
        all_css = "\n".join(styles)
        css_lines = [ln for ln in all_css.splitlines() if ln.strip()]
        # Count semicolons per line in CSS (minified CSS packs many `;` on 1 line)
        semi_count = all_css.count(";")
        if semi_count >= 5:
            semis_per_line = semi_count / max(1, len(css_lines))
            css_fmt_score = 1.0 if semis_per_line <= 1.35 else max(0.0, 1.0 - (semis_per_line - 1.35) / 3.0)
        else:
            css_fmt_score = 1.0 if len(css_lines) >= 2 else 0.5
    else:
        css_fmt_score = 1.0

    # 5. JS multi-line formatting + terser idiom unpacking
    scripts = _extract_inline_scripts(pred_html)
    if scripts:
        all_js = "\n".join(scripts)
        js_lines = [ln for ln in all_js.splitlines() if ln.strip()]
        avg_js_len = len(all_js) / max(1, len(js_lines))
        js_line_score = 1.0 if avg_js_len <= 75 else max(0.0, 1.0 - (avg_js_len - 75) / 140.0)
        t_arts = int((js_info.get("terser_artifacts") or {}).get("total", 0))
        terser_clean_score = max(0.0, 1.0 - 0.15 * t_arts)
        js_fmt_score = 0.65 * js_line_score + 0.35 * terser_clean_score
    else:
        js_fmt_score = 1.0

    score = (
        0.25 * line_ratio_score
        + 0.20 * indent_score
        + 0.20 * len_score
        + 0.175 * css_fmt_score
        + 0.175 * js_fmt_score
    )
    return {
        "format_score": round(float(score), 4),
        "n_lines": n_lines,
        "p95_line_len": int(p95),
        "max_line_len": int(max_len),
        "indent_ratio": round(float(indent_ratio), 3),
        "css_fmt_score": round(float(css_fmt_score), 3),
        "js_fmt_score": round(float(js_fmt_score), 3),
    }


def compute_naming_score(
    pred_html: str,
    orig_html: str,
    pred_js_info: dict[str, Any],
    orig_js_info: dict[str, Any],
    mangled_classes: dict[str, str],
    mangled_vars: dict[str, str],
    mangled_ids: dict[str, str] | None = None,
    mangled_keyframes: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Score semantic identifier & mangled CSS/ID/keyframe selector recovery (0.0 to 1.0)."""
    has_js_ids = pred_js_info.get("counted_ids", 0) > 0 or orig_js_info.get("counted_ids", 0) > 0
    js_meaningful = float(pred_js_info.get("meaningful_ratio", 1.0))

    pred_classes, pred_vars, pred_ids, pred_kfs = _extract_css_tokens(pred_html)
    orig_classes, orig_vars, orig_ids, orig_kfs = _extract_css_tokens(orig_html)

    mangled_cls_keys = set(mangled_classes.keys())
    mangled_var_keys = set(mangled_vars.keys())
    mangled_id_keys = set((mangled_ids or {}).keys())
    mangled_kf_keys = set((mangled_keyframes or {}).keys())
    total_mangled = len(mangled_cls_keys) + len(mangled_var_keys) + len(mangled_id_keys) + len(mangled_kf_keys)

    if total_mangled > 0:
        still_mangled = (
            len(pred_classes & mangled_cls_keys)
            + len(pred_vars & mangled_var_keys)
            + len(pred_ids & mangled_id_keys)
            + len(pred_kfs & mangled_kf_keys)
        )
        demangled_rate = 1.0 - still_mangled / float(total_mangled)
        new_cls = pred_classes - mangled_cls_keys
        readable_new_cls = sum(
            1 for c in new_cls
            if len(c) >= 3 and not re.match(r"^(?:[a-z][0-9]|_[a-z]|_[0-9a-f]{4,5}|(?:sc|css)-[0-9a-f]{4,5})$", c)
        )
        cls_readability = readable_new_cls / max(1, len(new_cls)) if new_cls else 1.0
        css_demangle_score = 0.75 * demangled_rate + 0.25 * cls_readability
    else:
        demangled_rate = 1.0
        css_demangle_score = 1.0

    pred_words = (
        set(pred_js_info.get("semantic_words") or [])
        | _split_semantic_words(list(pred_classes))
        | _split_semantic_words(list(pred_vars))
        | _split_semantic_words(list(pred_ids))
        | _split_semantic_words(list(pred_kfs))
    )
    orig_words = (
        set(orig_js_info.get("semantic_words") or [])
        | _split_semantic_words(list(orig_classes))
        | _split_semantic_words(list(orig_vars))
        | _split_semantic_words(list(orig_ids))
        | _split_semantic_words(list(orig_kfs))
    )
    if orig_words and pred_words:
        inter = len(pred_words & orig_words)
        prec = inter / len(pred_words)
        rec = inter / len(orig_words)
        vocab_f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    elif not orig_words:
        vocab_f1 = 1.0
    else:
        vocab_f1 = 0.0

    if has_js_ids and total_mangled > 0:
        naming_score = 0.45 * js_meaningful + 0.45 * css_demangle_score + 0.10 * vocab_f1
    elif has_js_ids:
        naming_score = 0.85 * js_meaningful + 0.15 * vocab_f1
    elif total_mangled > 0:
        naming_score = 0.85 * css_demangle_score + 0.15 * vocab_f1
    else:
        naming_score = 0.70 + 0.30 * vocab_f1

    return {
        "naming_score": round(float(naming_score), 4),
        "js_meaningful_ratio": round(js_meaningful, 4),
        "css_demangle_rate": round(float(demangled_rate), 4),
        "total_mangled_tokens": total_mangled,
        "vocab_f1": round(float(vocab_f1), 4),
    }


def _tag_similarity(tags_a: dict[str, int], tags_b: dict[str, int]) -> float:
    ca = Counter({k: int(v) for k, v in tags_a.items() if k in _STRUCTURAL_TAGS})
    cb = Counter({k: int(v) for k, v in tags_b.items() if k in _STRUCTURAL_TAGS})
    total = sum(ca.values()) + sum(cb.values())
    if total == 0:
        return 1.0
    inter = sum((ca & cb).values())
    return (2.0 * inter) / float(total)


def verify_deminification(
    pred_raw: str,
    *,
    orig_html: str,
    min_html: str,
    ref_png: Path,
    ref_dom: dict[str, Any],
    orig_js_info: dict[str, Any],
    mangled_classes: dict[str, str] | None = None,
    mangled_vars: dict[str, str] | None = None,
    mangled_ids: dict[str, str] | None = None,
    mangled_keyframes: dict[str, str] | None = None,
    width: int = 640,
    height: int = 480,
) -> dict[str, Any]:
    """Full end-to-end deterministic verification of a de-minified web page."""
    pred_html = extract_html(pred_raw)
    if not pred_html or len(pred_html) < 40:
        return {
            "passed": False,
            "score": 0.0,
            "error": "empty_or_too_short_output",
            "html_valid": False,
            "js_syntax_ok": False,
            "runtime_errors": 1,
            "ssim": 0.0,
            "pixel_l1": 1.0,
            "text_similarity": 0.0,
            "dom_tag_similarity": 0.0,
            "format_score": 0.0,
            "naming_score": 0.0,
        }

    # 1. HTML parse check
    html_valid = False
    try:
        doc = lxml_html.fromstring(pred_html)
        html_valid = doc is not None and len(pred_html) >= 50
    except Exception:
        html_valid = False

    # 2. JS AST check
    pred_js_info = analyze_js_blocks(pred_html)
    js_syntax_ok = bool(pred_js_info.get("syntax_ok"))

    # 3. Chrome visual render + DOM inspection
    ssim, pixel_l1 = 0.0, 1.0
    pred_dom: dict[str, Any] = {"ok": False, "errors": ["render_not_run"], "text": "", "tags": {}}
    chrome_err = None
    with tempfile.TemporaryDirectory(prefix="wdm_ver_", ignore_cleanup_errors=True) as td:
        cand_png = Path(td) / "cand.png"
        try:
            render_html_screenshot(pred_html, cand_png, width=width, height=height)
            ssim, pixel_l1 = compute_image_metrics(cand_png, ref_png)
        except Exception as exc:
            chrome_err = f"render_err: {exc}"
        try:
            pred_dom = inspect_dom_in_chrome(pred_html, width=width, height=height)
        except Exception as exc:
            pred_dom = {"ok": False, "errors": [f"dom_err: {exc}"], "text": "", "tags": {}}

    runtime_errors = len(pred_dom.get("errors") or []) if pred_dom.get("ok") else max(1, len(pred_dom.get("errors") or []))
    interact_errors = len(pred_dom.get("interact_errors") or []) if pred_dom.get("ok") else 0
    # Only fail on interact_errors if ref_dom itself had zero interact_errors (or didn't record interact_errors)
    ref_interact_errs = len(ref_dom.get("interact_errors") or [])
    effective_interact_errs = interact_errors if ref_interact_errs == 0 else 0

    ref_text = str(ref_dom.get("text") or "")
    pred_text = str(pred_dom.get("text") or "")
    if not ref_text and not pred_text:
        text_sim = 1.0
    else:
        text_sim = float(SequenceMatcher(None, ref_text[:4000], pred_text[:4000]).ratio())

    if "post_text" in ref_dom and "post_text" in pred_dom:
        ref_pt = str(ref_dom.get("post_text") or "")
        pred_pt = str(pred_dom.get("post_text") or "")
        post_text_sim = 1.0 if (not ref_pt and not pred_pt) else float(SequenceMatcher(None, ref_pt[:4000], pred_pt[:4000]).ratio())
    else:
        post_text_sim = text_sim
    tag_sim = _tag_similarity(pred_dom.get("tags") or {}, ref_dom.get("tags") or {})

    # 4. Format & Naming scores
    fmt = compute_format_score(pred_html, min_html, pred_js_info)
    naming = compute_naming_score(
        pred_html,
        orig_html,
        pred_js_info,
        orig_js_info,
        mangled_classes or {},
        mangled_vars or {},
        mangled_ids or {},
        mangled_keyframes or {},
    )

    # 5. Composite dense score (also used as RL reward)
    visual_term = max(0.0, ssim)
    dom_term = 0.45 * text_sim + 0.25 * post_text_sim + 0.30 * tag_sim
    total_rt_errs = runtime_errors + effective_interact_errs
    syntax_term = 1.0 if (html_valid and js_syntax_ok and total_rt_errs == 0) else (
        0.5 if (html_valid and js_syntax_ok) else 0.0
    )
    score = (
        0.25 * visual_term
        + 0.12 * dom_term
        + 0.13 * syntax_term
        + 0.25 * fmt["format_score"]
        + 0.25 * naming["naming_score"]
    )
    # Heavy penalty if output is broken syntax, visually collapsed, or still minified/mangled
    if not js_syntax_ok or total_rt_errs > 0:
        score *= 0.60
    if ssim < 0.85:
        score *= 0.60
    if fmt["format_score"] < 0.45:
        score *= 0.55
    if naming["naming_score"] < 0.40:
        score *= 0.65

    passed = bool(
        html_valid
        and js_syntax_ok
        and total_rt_errs == 0
        and ssim >= 0.96
        and text_sim >= 0.95
        and post_text_sim >= 0.92
        and tag_sim >= 0.90
        and fmt["format_score"] >= 0.80
        and naming["naming_score"] >= 0.72
    )

    return {
        "passed": passed,
        "score": round(float(score), 4),
        "html_valid": html_valid,
        "js_syntax_ok": js_syntax_ok,
        "js_errors": (pred_js_info.get("errors") or [])[:3],
        "runtime_errors": total_rt_errs,
        "interact_errors": effective_interact_errs,
        "post_text_similarity": round(float(post_text_sim), 4),
        "runtime_error_msgs": (pred_dom.get("errors") or [])[:3],
        "chrome_err": chrome_err,
        "ssim": round(float(ssim), 4),
        "pixel_l1": round(float(pixel_l1), 4),
        "text_similarity": round(float(text_sim), 4),
        "dom_tag_similarity": round(float(tag_sim), 4),
        **fmt,
        **naming,
    }
