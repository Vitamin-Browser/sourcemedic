#!/usr/bin/env python3
"""Record what the Python service produces, for `tests/test_prompt_parity.mjs` to check the Node port against.

Run by hand from `service/` whenever `cluster_prompt.py` or `guided_inference.py` changes:

    python3 tests/fixtures/generate_prompt_parity.py

It writes `tests/fixtures/prompt_parity.json` (and the test images under `tests/fixtures/images/`):
  - the prompt constants, `_compact_json`, `build_cluster_messages` (hand-written and seeded random
    packs, every mode, non-ASCII, emoji, control characters, packs large enough to be truncated),
    `build_repair_message` and `parse_cluster_json` (fences, prose, malformed JSON, NaN, ...);
  - `build_cluster_restoration_schema` and the confidence helpers on hand-written and random token streams;
  - `_image_rgb` on PNGs of every color type / bit depth, interlaced, and resized;
  - the exact HTTP requests `OpenAICompatClient` sends to a local fake server (bodies, headers, paths,
    retries and their waits, staged 400 fallbacks, discovery) and the samples it returns;
  - the parameters `PiClient` hands its worker and the samples it returns.

Random inputs avoid two things JavaScript values cannot express: integral floats (`1.0`) and dict keys
that look like array indices (`"0"`, `"12"`), which JS objects reorder.
"""
from __future__ import annotations

import hashlib
import json
import math
import random
import re
import struct
import sys
import threading
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SERVICE = HERE.parents[1]
sys.path.insert(0, str(SERVICE / "src"))

import cluster_prompt as cp  # noqa: E402
import guided_inference as gi  # noqa: E402
import PIL  # noqa: E402
from PIL import Image  # noqa: E402

OUT = HERE / "prompt_parity.json"
IMAGES = HERE / "images"
rng = random.Random(20261214)


def outcome(fn, *args, **kwargs):
    try:
        return {"output": fn(*args, **kwargs)}
    except Exception as exc:  # recorded: the Node port must fail too
        return {"error": type(exc).__name__, "message": str(exc)}


# --- random JSON-like values ---------------------------------------------------------------------

ALPHABET = (
    list("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$ ")
    + list("\"\\'`{}[]:,.;!?/<>=+-*#@%&|~^()")
    + ["\n", "\t", "\r", "\x00", "\x01", "\x1b", "\x1f", "\x7f", "\x85", "\x1c", "\u00a0", "\u2028", "\u2029", "\ufeff",
       "\u200b", "é", "ü", "ß", "ſ", "İ", "漢", "字", "ж", "\u0301", "€", "😀", "🚀", "👩\u200d💻", "𝔘", "\U0010fffd"]
)


def rstr(lo=0, hi=12, alphabet=ALPHABET):
    return "".join(rng.choice(alphabet) for _ in range(rng.randint(lo, hi)))


def rkey():
    while True:
        k = rstr(1, 10)
        if not (k.isascii() and k.isdigit() and (k == "0" or not k.startswith("0"))):
            return k


def rfloat():
    while True:  # never integral (JS cannot tell 1.0 from 1); beyond 2**53 every float is integral
        v = rng.uniform(-1, 1) * 10 ** rng.randint(-9, 15)
        if v != int(v):
            return v


def rscalar():
    kind = rng.randint(0, 9)
    if kind == 0:
        return None
    if kind == 1:
        return rng.choice([True, False])
    if kind == 2:
        return rng.choice([0, 1, -1, 7, 42, -273, 2 ** 31, 2 ** 53 - 1, -(2 ** 40)])
    if kind == 3:
        return rfloat()
    return rstr()


def rvalue(depth=0):
    if depth >= 3 or rng.random() < 0.55:
        return rscalar()
    if rng.random() < 0.5:
        return [rvalue(depth + 1) for _ in range(rng.randint(0, 4))]
    return {rkey(): rvalue(depth + 1) for _ in range(rng.randint(0, 4))}


def maybe(p, value_fn):
    return value_fn() if rng.random() < p else None


def rtrigger():
    t = {}
    for key in ("label", "element", "selector", "emitted", "symbol", "event", "source", "via_caller", "via_caller_restored"):
        r = rng.random()
        if r < 0.45:
            t[key] = rstr(0, 10)
        elif r < 0.55:
            t[key] = rng.choice([None, "", 0, [], {}, 3, ["x"]])
    return t


def runit(i, big=False):
    u = {"unit_id": rng.choice([f"app.js::u{i}@{rng.randint(0, 900)}", rstr(1, 8), f"m/{rstr(1, 5)}::{i}"]),
         "emitted_name": rng.choice([rstr(1, 3, list("abcdefgh$_")), rstr(0, 6)])}
    opt = {
        "exports": lambda: [rstr(1, 6) for _ in range(rng.randint(0, 3))],
        "dom_event_triggers": lambda: [rtrigger() for _ in range(rng.randint(0, 8))],
        "inherited_dom_triggers": lambda: [rtrigger() for _ in range(rng.randint(0, 8))],
        "caller_sites": lambda: [rstr(0, 30) for _ in range(rng.randint(0, 14))],
        "caller_context_2hop": lambda: [rvalue(1) for _ in range(rng.randint(0, 5))],
        "caller_arg_shapes": lambda: rvalue(),
        "return_value_props": lambda: [rstr(1, 6) for _ in range(rng.randint(0, 4))],
        "incoming_top_down_hints": lambda: rvalue(),
        "exported_as": lambda: rstr(0, 8),
        "webpack_runtime_role": lambda: rng.choice(["", "require", "chunk_loader", None]),
        "top_down_refine_note": lambda: rstr(0, 40),
        "literal_previews": lambda: [rstr(0, 20) for _ in range(rng.randint(0, 3))],
        "elided_code": lambda: rstr(0, 80),
        "code": lambda: rstr(0, 2000 if big else 120),
        "identifiers": lambda: {
            "ordered_bindings": [
                {k: v for k, v in (("id", rstr(1, 4)), ("kind", rng.choice(["param", "local", "", None])),
                                   ("hint", rng.choice([rstr(0, 8), None, ""]))) if k == "id" or rng.random() < 0.7}
                for _ in range(rng.randint(0, 45))
            ],
            "outer_refs": [rstr(1, 6) for _ in range(rng.randint(0, 24))],
        },
        "similar_known": lambda: {
            k: v for k, v in (
                ("code", rng.choice([rstr(0, 60), "", None])),
                ("ref", rng.choice([{"package": rstr(0, 6), "version": rstr(0, 5), "file": rstr(0, 8)}, {}, None,
                                    {"package": "", "file": "x.js"}])),
                ("level", rng.choice(["exact", "alpha", "shape", None])),
                ("nested", [{"code": rstr(1, 30), "level": rng.choice(["alpha", "shape"]),
                             "ref": rng.choice([{}, {"package": "lodash", "version": "4.17.21", "file": "debounce.js"}])}
                            for _ in range(rng.randint(0, 3))]),
            ) if rng.random() < 0.8
        },
    }
    for key, fn in opt.items():
        if rng.random() < 0.5:
            u[key] = fn()
    return u


def rpack(big=False):
    n = 4000 if big else 40
    pack = {}
    opt = {
        "app_context_header": lambda: rng.choice([{}, {"ui_context": {}}, {"ui_context": {rkey(): rstr(0, n) for _ in range(rng.randint(1, 6))}}]),
        "entry_context": lambda: [rstr(0, 30) for _ in range(rng.randint(0, 7))],
        "module": lambda: {k: v for k, v in (("path", rng.choice([rstr(0, 12), "", None])),
                                             ("exports", rng.choice([[rstr(1, 6) for _ in range(rng.randint(0, 4))], [], None])),
                                             ("summary", rng.choice([rstr(0, 30), "", None]))) if rng.random() < 0.7},
        "framework_hints": lambda: [rstr(0, 20) for _ in range(rng.randint(0, 6))],
        "dom_event_triggers": lambda: [rtrigger() for _ in range(rng.randint(0, 24))],
        "latent_types": lambda: [
            {"id": rstr(1, 5), "ts_interface": rstr(0, 60), **({"shared_across_units": rng.choice([2, 3, None, "x"])} if rng.random() < 0.6 else {})}
            for _ in range(rng.randint(0, 10))
        ],
        "enclosing_bindings": lambda: {rkey(): rvalue() for _ in range(rng.randint(0, 6 if not big else 80))},
        "renamable_properties": lambda: [
            rng.choice([
                {"family": f"f{i}", "key": rng.choice([rstr(1, 4), "", None]), "sites": rng.randint(0, 9), "peer_family": rng.choice([None, "f2"]),
                 "alias_hint": rstr(0, 6), "sample": rvalue(), "extra": rstr(0, 5)},
                "not-a-dict", None, {"key": rstr(1, 3)},
            ])
            for i in range(rng.randint(0, 30))
        ],
        "cross_file_imports": lambda: {rkey(): rvalue() for _ in range(rng.randint(0, 5 if not big else 60))},
        "connected_names": lambda: {rkey(): rstr(0, n // 10) for _ in range(rng.randint(0, 8))},
        "known_prop_names": lambda: {rkey(): rstr(0, 12) for _ in range(rng.randint(0, 8 if not big else 200))},
        "propagation_inbox": lambda: [rvalue() for _ in range(rng.randint(0, 10))],
        "external_callees_to_name": lambda: [{"emitted": rstr(1, 3), "calls": rvalue()} for _ in range(rng.randint(0, 20 if not big else 200))],
    }
    for key, fn in opt.items():
        if rng.random() < 0.6:
            pack[key] = fn()
    if rng.random() < 0.95:
        pack["units"] = [runit(i, big) for i in range(rng.randint(0, 5))]
    return pack


HAND_PACKS = [
    ("empty", {}),
    ("minimal", {"units": [{"unit_id": "app.js::a@0", "emitted_name": "a", "code": "function a(b,c){return b+c}"}]}),
    ("full", {
        "app_context_header": {"ui_context": {"title": "Planner — Café ☕", "page_url": "https://example.test/ü?q=1&x=😀",
                                              "has_live_screenshot": True, "score": 0.25, "count": 3, "nil": None}},
        "entry_context": ["initApp();", "render(<App/>)", "x", "y", "dropped"],
        "module": {"path": "src/ui.js", "exports": ["render", "Ünïcode"], "summary": "Rendering 🚀"},
        "framework_hints": ["React 18", "webpack 5", "esbuild", "vite", "dropped"],
        "dom_event_triggers": [
            {"emitted": "r", "event": "click", "label": "Save", "source": "jsx"},
            {"symbol": "s", "event": "input", "element": "input#q", "source": "dom"},
            {"event": "submit", "selector": "form.main"},
            {},
        ],
        "latent_types": [{"id": "T0", "ts_interface": "interface T0 { id: string; }", "shared_across_units": 2},
                         {"id": "T1", "ts_interface": "interface T1 {}"}, {"id": "T2", "ts_interface": "x", "shared_across_units": None}],
        "enclosing_bindings": {"state": {"items": [], "ratio": 1.5e-7, "big": 1e22, "neg": -0.0001}},
        "renamable_properties": [{"family": "f0", "key": "h", "sites": 3, "sample": {"h": 1}, "ignored": True}, {"family": "f1"}, "x"],
        "cross_file_imports": {"./api.js": ["fetchItems"]},
        "connected_names": {"app.js::b@10": "loadItems"},
        "known_prop_names": {"h": "handler"},
        "propagation_inbox": list(range(10)),
        "external_callees_to_name": [{"emitted": "n", "count": i} for i in range(20)],
        "units": [
            {"unit_id": "app.js::r@0", "emitted_name": "r", "exports": ["render"], "code": "function r(x){return x}",
             "elided_code": "function r(x){/*…*/}",
             "dom_event_triggers": [{"event": "click", "label": "Go"}] * 7,
             "inherited_dom_triggers": [{"via_caller": "q", "event": "keydown", "selector": "#k"}],
             "caller_sites": [f"r({i})" for i in range(12)], "caller_context_2hop": ["a", "b", "c", "d"],
             "caller_arg_shapes": [{"0": "string"}], "return_value_props": ["id"], "incoming_top_down_hints": {"r": "render"},
             "exported_as": "render", "webpack_runtime_role": "module", "top_down_refine_note": "note",
             "literal_previews": ["'Save'"],
             "identifiers": {"ordered_bindings": [{"id": "x", "kind": "param", "hint": "item"}, {"id": "e_1"}],
                             "outer_refs": ["window", "document", "ü"]},
             "similar_known": {"code": "function render(x){return x}", "level": "exact",
                               "ref": {"package": "preact", "version": "10.0.0", "file": "render.js"},
                               "nested": [{"code": "function f(){}", "level": "alpha"}]}},
            {"unit_id": 7, "emitted_name": None, "code": None, "similar_known": {"nested": [{"code": "x", "level": None, "ref": {"package": "p"}}]}},
        ],
    }),
    ("falsy_values", {"app_context_header": {"ui_context": []}, "entry_context": "", "module": None, "framework_hints": [],
                      "dom_event_triggers": None, "latent_types": [], "enclosing_bindings": {}, "renamable_properties": [{"key": ""}],
                      "units": [{"unit_id": "", "emitted_name": "", "exports": None, "code": ""}]}),
    ("string_entry_context", {"entry_context": "abcdef😀ghi", "framework_hints": "x😀yz", "units": []}),
    ("missing_unit_id", {"units": [{"emitted_name": "a"}]}),
    ("missing_latent_iface", {"latent_types": [{"id": "T"}]}),
    ("missing_similar_code", {"units": [{"unit_id": "u", "emitted_name": "e", "similar_known": {"nested": [{"level": "x"}]}}]}),
    ("non_dict_trigger", {"dom_event_triggers": ["click"]}),
    ("truncation_emoji", {"app_context_header": {"ui_context": {"t": "😀" * 3000}},
                          "connected_names": {"k": "a" + "🚀" * 2500},
                          "units": [{"unit_id": "u", "emitted_name": "e", "caller_arg_shapes": "é😀" * 1500}]}),
]

# Cut exactly at, before and after a non-BMP character.
COMPACT_CASES = [
    ({"a": "x" * 50}, 20), ({"a": "😀" * 50}, 20), ({"a": "a😀" * 50}, 21), ({"a": "a😀" * 50}, 22), ({"k": "é\u2028\x00\"\\"}, 12000),
    ([1, 2.5, -0.0, 1e-05, 1e16, 1.5e+300, 0.1, 1 / 3, None, True, "ü"], 12000), ({}, 3), ("x" * 10, 10), ("x" * 11, 10),
    ({"lone": "\ud800x\udfff"}, 100), ({"nan": float("nan"), "inf": float("inf"), "ninf": float("-inf")}, 100),
]

PARSE_CASES = [
    None, "", "   ", "{}", '{"a": 1}', "[1, 2]", '"str"', "42", '```json\n{"a": 1}\n```', '```JSON {"a": [1, 2]}```',
    "```\n{\"b\": true}\n```", "Here you go:\n```json\n{\"c\": \"ü😀\"}\n```\nThanks", 'Sure! {"d": {"e": 1}} hope that helps',
    '{"a": 1', '{"a": 1}}', '{bad json}', 'text { "x": } more }', '{"a": NaN, "b": Infinity, "c": -Infinity}', '{"a": nan}',
    "\ufeff{\"a\": 1}", "\x1c\x1d{\"a\": 1}\x85", "\u00a0{\"a\": 1}\u3000", '{"a": "\\ud83d\\ude00", "b": "\\ud800"}',
    '{"a": 1, "a": 2, "b": 3}', '{"__proto__": {"x": 1}, "y": 2}', '{"a": 1.0, "b": 1e400, "c": -0.0, "d": 12345678901234567}',
    '```json\n[1]\n``` then {"z": 1}', '``` ```', '```json```', '{"a": "\x01"}', '{"a": 1}\n{"b": 2}', "{'a': 1}",
    '{"a": 01}', '{"a": .5}', '{"a": 1.}', '{"a": -}', ' \n\t{"x": [true, false, null]}\r\n', '{"k": "\\u00e9\\n\\t\\/"}',
    "ſ", "```ſon\n{\"a\": 1}\n```", "```jſon\n{\"a\": 1}\n```", 123, ["not", "a", "string"], True,
]

REPAIR_CASES = [
    (["Unit a: differs", "", "Unit b: 😀 differs"], ["app.js::a@0", "app.js::b@1"]),
    ([], []),
    (["only"], ["x"]),
    (["{ids} and $& and $1"], ["$&", "{ids}"]),
]

SCHEMA_CASES = [
    {"unit_ids": ["u1", "u2"]},
    {"unit_ids": [], "latent_type_ids": [], "callee_symbols": [], "property_families": []},
    {"unit_ids": ["a.js::x@0"], "latent_type_ids": ["T0", "T1"], "callee_symbols": ["n", "$e"], "property_families": ["f0", "f1"]},
    {"unit_ids": ["u1", "u2", "u3"], "unit_bindings": {"u1": ["e_1", "t"], "u2": []}, "mode": "rename_manifest",
     "property_families": ["f0"]},
    {"unit_ids": ["u1"], "mode": "rename_manifest"},
    {"unit_ids": ["u1", "u1"], "latent_type_ids": ["T", "T"], "mode": "other"},
    {"unit_ids": ["ü😀"], "callee_symbols": ["ж"], "unit_bindings": {"ü😀": ["😀"]}, "mode": "rename_manifest"},
]


def tokenize(text):
    """Split text into random token pieces (1-4 code points)."""
    pieces, i = [], 0
    while i < len(text):
        n = rng.randint(1, 4)
        pieces.append(text[i:i + n])
        i += n
    return pieces


def rlogprob():
    r = rng.random()
    if r < 0.05:
        return None
    if r < 0.1:
        return rng.choice([0, -0.0, 0.5, -45.0, -1e-9, -10.000001])
    return -rng.random() * rng.choice([0.1, 1, 5, 40])


def manifest_text():
    names = ["total", "item", "isOpen", "😀x", "ü", "$el", "_a", "row", "e" * 70, 'q"x']
    obj = {"module_path": "src/a.js", "module_summary": "Sums 😀 things", "units": {
        f"u{i}": {"restored_name": rng.choice(names), "summary": rstr(0, 10, list("ab 😀ü")),
                  "renames": {rng.choice(["e_1", "t", "virtualPath", "ü"]): rng.choice(names) for _ in range(rng.randint(0, 3))}}
        for i in range(rng.randint(1, 3))}}
    return json.dumps(obj, ensure_ascii=rng.random() < 0.3, indent=rng.choice([None, 1]))


def token_case():
    text = manifest_text()
    pieces = tokenize(text)
    lps = [rlogprob() for _ in pieces]
    items = []
    for piece, lp in zip(pieces, lps):
        it = {"token": piece}
        if lp is not None or rng.random() < 0.5:
            it["logprob"] = lp
        if rng.random() < 0.6:
            it["top_logprobs"] = [
                {"token": rng.choice([" total\"", "item\",", "is", "x\"", "\u00a0row\"", "😀\"", "a" * 60 + "\"", "q\"", piece]),
                 "logprob": rng.choice([rlogprob(), None, -0.001, -4.0])}
                for _ in range(rng.randint(0, 6))
            ]
        items.append(it)
    return pieces, lps, items


HAND_TOKENS = [
    (['{"', 'units', '": {"', 'u1', '": {"', 'restored', '_name', '": "', 'total', '", "', 'summary', '": "', 'Adds', '"}}}'],
     [-0.1, -0.2, -0.01, -0.3, -0.05, -0.4, -0.5, -0.02, -0.7, -0.03, -0.1, -0.2, -0.3, -0.01]),
    (['{"a": "', '😀😀', 'b', '"}'], [-0.5, -1.0, -2.0, -0.25]),
    (['{"a": "x"}'], [0.0]),
    ([], []),
    (['{"a": "x"}'], []),
]


# --- PNG fixtures ----------------------------------------------------------------------------

def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def filter_rows(raw_rows, bpp):
    out, prev = bytearray(), None
    for y, row in enumerate(raw_rows):
        ft = y % 5
        line = bytearray(len(row))
        for x in range(len(row)):
            a = row[x - bpp] if x >= bpp else 0
            b = prev[x] if prev is not None else 0
            c = prev[x - bpp] if prev is not None and x >= bpp else 0
            if ft == 0:
                pred = 0
            elif ft == 1:
                pred = a
            elif ft == 2:
                pred = b
            elif ft == 3:
                pred = (a + b) >> 1
            else:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
            line[x] = (row[x] - pred) & 0xFF
        out += bytes([ft]) + line
        prev = row
    return bytes(out)


def pack_row(samples, bits):
    if bits == 8:
        return bytes(samples)
    if bits == 16:
        return b"".join(struct.pack(">H", s) for s in samples)
    out, acc, n = bytearray(), 0, 0
    for s in samples:
        acc = (acc << bits) | s
        n += bits
        if n == 8:
            out.append(acc)
            acc, n = 0, 0
    if n:
        out.append(acc << (8 - n))
    return bytes(out)


def write_png(path, width, height, color_type, bits, interlace=False, palette_size=0):
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    maxv = (1 << bits) - 1 if color_type != 3 else palette_size - 1
    pix = [[[rng.randint(0, maxv) for _ in range(channels)] for _ in range(width)] for _ in range(height)]
    bpp = max(1, channels * bits // 8)

    def encode(x0, y0, dx, dy):
        rows = []
        for y in range(y0, height, dy):
            samples = [s for x in range(x0, width, dx) for s in pix[y][x]]
            if samples:
                rows.append(pack_row(samples, bits))
        return filter_rows(rows, bpp) if rows else b""

    if interlace:
        data = b"".join(encode(*p) for p in ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)))
    else:
        data = encode(0, 0, 1, 1)
    chunks = [png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, bits, color_type, 0, 0, 1 if interlace else 0))]
    if color_type == 3:
        chunks.append(png_chunk(b"PLTE", bytes(rng.randint(0, 255) for _ in range(3 * palette_size))))
    comp = zlib.compress(data, 9)
    chunks += [png_chunk(b"IDAT", comp[: len(comp) // 2]), png_chunk(b"IDAT", comp[len(comp) // 2:]), png_chunk(b"IEND", b"")]
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"".join(chunks))


def make_images():
    IMAGES.mkdir(exist_ok=True)
    specs = [
        ("rgb8.png", 37, 23, 2, 8, False, 0), ("rgba8.png", 31, 17, 6, 8, False, 0), ("gray1.png", 19, 13, 0, 1, False, 0),
        ("gray2.png", 19, 13, 0, 2, False, 0), ("gray4.png", 19, 13, 0, 4, False, 0), ("gray8.png", 19, 13, 0, 8, False, 0),
        ("gray16.png", 19, 13, 0, 16, False, 0), ("graya8.png", 15, 9, 4, 8, False, 0), ("graya16.png", 15, 9, 4, 16, False, 0),
        ("rgb16.png", 11, 7, 2, 16, False, 0), ("rgba16.png", 11, 7, 6, 16, False, 0), ("pal1.png", 21, 5, 3, 1, False, 2),
        ("pal2.png", 21, 5, 3, 2, False, 4), ("pal4.png", 21, 5, 3, 4, False, 16), ("pal8.png", 21, 5, 3, 8, False, 256),
        ("interlaced_rgba8.png", 29, 21, 6, 8, True, 0), ("interlaced_gray2.png", 13, 11, 0, 2, True, 0),
        ("interlaced_tiny.png", 3, 2, 2, 8, True, 0),
        ("noise_160x90.png", 160, 90, 2, 8, False, 0), ("noise_rgba_90x120.png", 90, 120, 6, 8, False, 0),
        ("wide_300x40.png", 300, 40, 2, 8, False, 0), ("tall_40x300.png", 40, 300, 2, 8, False, 0),
    ]
    for name, w, h, ct, bits, inter, pal in specs:
        write_png(IMAGES / name, w, h, ct, bits, inter, pal)
    grad = Image.new("RGB", (1500, 420))
    grad.putdata([((x * 255) // 1499, (y * 255) // 419, ((x + y) // 7) % 256) for y in range(420) for x in range(1500)])
    grad.save(IMAGES / "gradient_1500x420.png", format="PNG", optimize=True)
    Image.new("RGB", (50, 30), (200, 10, 90)).save(IMAGES / "photo_50x30.jpg", format="JPEG", quality=90)
    image_cases = [(name, 1280) for name, *_ in specs] + [
        ("noise_160x90.png", 100), ("noise_160x90.png", 41), ("noise_160x90.png", 159), ("noise_rgba_90x120.png", 50),
        ("wide_300x40.png", 200), ("tall_40x300.png", 200), ("gradient_1500x420.png", 1280), ("rgb8.png", 10),
    ]
    out = []
    for name, max_dim in image_cases:
        rgb = gi._image_rgb(str(IMAGES / name), max_dim=max_dim)
        out.append({"file": f"images/{name}", "max_dim": max_dim, "width": rgb.width, "height": rgb.height,
                    "sha256": hashlib.sha256(rgb.tobytes()).hexdigest()})
    return out


# --- HTTP requests from OpenAICompatClient ----------------------------------------------------

class FakeServer:
    def __init__(self):
        self.requests, self.get_q, self.post_q = [], [], []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _serve(self, queue):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                outer.requests.append({"method": self.command, "path": self.path,
                                       "headers": {k.lower(): v for k, v in self.headers.items() if k.lower() != "host"},
                                       "body": body.decode("utf-8")})
                spec = queue.pop(0) if queue else {"status": 500, "body": "no more canned responses"}
                raw = spec.get("body", "").encode("utf-8")
                self.send_response(spec["status"])
                for k, v in (spec.get("headers") or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                self._serve(outer.get_q)

            def do_POST(self):
                self._serve(outer.post_q)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def ok(content, *, logprobs=None, usage=None, n=1, reasoning=None, extra_choices=()):
    choice = {"index": 0, "message": {"role": "assistant", "content": content}}
    if reasoning is not None:
        choice["message"]["reasoning_content"] = reasoning
    if logprobs is not None:
        choice["logprobs"] = {"content": logprobs}
    body = {"choices": [choice] * n + list(extra_choices)}
    if usage is not None:
        body["usage"] = usage
    return {"status": 200, "headers": {"Content-Type": "application/json"}, "body": json.dumps(body)}


def err(status, body="", headers=None):
    return {"status": status, "headers": headers or {}, "body": body}


MANIFEST = '{"module_path": "src/m.js", "module_summary": "Math", "units": {"u1": {"restored_name": "total", "summary": "Sum", "code": "x"}}}'
_pieces, _lps, LP_ITEMS = token_case()
LP_ITEMS2 = [{"token": p, "logprob": -0.05 * (i % 7), "top_logprobs": [{"token": "sum\"", "logprob": -1.2}, {"token": p, "logprob": -0.1}]}
             for i, p in enumerate(tokenize(MANIFEST))]
SCHEMA = gi.build_cluster_restoration_schema(unit_ids=["u1"], latent_type_ids=["T0"], callee_symbols=["n"], property_families=["f0"])
MSGS = [{"role": "system", "content": "Return JSON. ü"}, {"role": "user", "content": "Restore 😀 \"this\" \\ \x01\u2028 code\n"},
        {"role": "assistant", "content": "{}"}, {"role": "user", "content": "again"}]

HTTP_SCENARIOS = [
    {"name": "basic_schema_logprobs", "client": {"model": "athelas-test"},
     "call": {"messages": MSGS, "json_schema": SCHEMA},
     "post": [ok(MANIFEST, logprobs=LP_ITEMS, usage={"prompt_tokens": 120, "completion_tokens": 33})]},
    {"name": "top_logprobs_low_effort", "client": {"model": "m", "effort": 0.2},
     "call": {"messages": MSGS, "json_schema": SCHEMA, "top_logprobs": 30, "temperature": 0.7, "max_tokens": 900},
     "post": [ok(MANIFEST, logprobs=LP_ITEMS2, usage={"prompt_tokens": 5})]},
    {"name": "medium_effort_n_ignored", "client": {"model": "m", "effort": 0.5},
     "call": {"messages": MSGS, "num_samples": 3, "top_logprobs": 2},
     "post": [ok(MANIFEST, usage={"prompt_tokens": 7, "completion_tokens": 9}), ok("```json\n" + MANIFEST + "\n```"), ok(None, reasoning=MANIFEST)]},
    {"name": "high_effort_n_honoured", "client": {"model": "m", "effort": 0.9},
     "call": {"messages": MSGS, "num_samples": 2},
     "post": [ok("prose 😀 " + MANIFEST, n=2, usage={"prompt_tokens": 70, "completion_tokens": 18})]},
    {"name": "more_choices_than_asked", "client": {"model": "m"},
     "call": {"messages": MSGS}, "post": [ok("{}", n=3, usage={"completion_tokens": 4})]},
    {"name": "staged_400_fallbacks", "client": {"model": "m", "effort": 0.4},
     "call": {"messages": MSGS, "json_schema": SCHEMA, "top_logprobs": 3},
     "post": [err(400, '{"error": "logprobs is not supported"}'), err(400, '{"error": "bad request"}'),
              err(400, "reasoning_effort: unknown"), err(400, "Invalid response_format"), ok(MANIFEST)]},
    {"name": "staged_400_exhausted", "client": {"model": "m"},
     "call": {"messages": MSGS, "json_schema": SCHEMA},
     "post": [err(400, "no")] * 6},
    {"name": "named_field_word_boundary", "client": {"model": "m"},
     "call": {"messages": MSGS, "json_schema": SCHEMA},
     "post": [err(400, "x_response_format_y and top_logprobsz"), err(400, "top_logprobs"), ok("{}")]},
    {"name": "retry_after_503", "client": {"model": "m", "max_retries": 2},
     "call": {"messages": MSGS}, "post": [err(503, "busy", {"Retry-After": "0"}), err(503, "", {"Retry-After": "2.5"}), ok("{}")]},
    {"name": "backoff_429_exhausted", "client": {"model": "m", "max_retries": 3},
     "call": {"messages": MSGS},
     "post": [err(429, "slow"), err(502, ""), err(504, "x", {"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}), err(429, "ü" * 600)]},
    {"name": "retry_after_large_and_nan", "client": {"model": "m", "max_retries": 2},
     "call": {"messages": MSGS}, "post": [err(503, "", {"Retry-After": "120"}), err(503, "", {"Retry-After": "nan"}), ok("{}")]},
    {"name": "no_retry_on_500", "client": {"model": "m"}, "call": {"messages": MSGS}, "post": [err(500, "boom ü")]},
    {"name": "reason_phrase_when_no_body", "client": {"model": "m", "max_retries": 0}, "call": {"messages": MSGS}, "post": [err(502, "")]},
    {"name": "redirect_307_post", "client": {"model": "m"}, "call": {"messages": MSGS},
     "post": [err(307, "", {"Location": "/v1/elsewhere"})]},
    {"name": "no_choices", "client": {"model": "m"}, "call": {"messages": MSGS},
     "post": [{"status": 200, "body": '{"choices": [], "usage": {}}'}]},
    {"name": "invalid_json_response", "client": {"model": "m"}, "call": {"messages": MSGS}, "post": [{"status": 200, "body": "not json"}]},
    {"name": "null_logprob_raises", "client": {"model": "m"}, "call": {"messages": MSGS},
     "post": [ok("{}", logprobs=[{"token": "{}", "logprob": None}])]},
    {"name": "discovery_with_api_key", "client": {"model": "auto", "api_key": " sk-test ", "base_url_suffix": "/"},
     "call": {"messages": MSGS},
     "get": [{"status": 200, "body": json.dumps({"data": [{"id": "other"}, {"id": ""}, {"id": " Vitamin-Browser/Athelas-26b:65536 "}]})}],
     "post": [ok("{}")]},
    {"name": "discovery_first_model", "client": {"model": "", "base_url_suffix": "/v1"},
     "call": {"messages": MSGS}, "get": [{"status": 200, "body": json.dumps({"data": [{"id": "qwen"}, {"id": "llama"}]})}], "post": [ok("{}")]},
    {"name": "discovery_fails_release_default", "client": {"model": "AUTO", "base_url_suffix": "/v1beta/openai//"},
     "call": {"messages": MSGS}, "get": [{"status": 404, "body": ""}], "post": [ok("{}")]},
    {"name": "image_attached_first_user", "client": {"model": "vl"},
     "call": {"messages": MSGS, "image_path": "tests/fixtures/images/rgba8.png", "json_schema": SCHEMA}, "post": [ok(MANIFEST)]},
    {"name": "image_resized", "client": {"model": "vl"},
     "call": {"messages": MSGS, "image_path": "tests/fixtures/images/gradient_1500x420.png"}, "post": [ok(MANIFEST)]},
    {"name": "image_not_attached_to_list_content", "client": {"model": "vl"},
     "call": {"messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}], "image_path": "tests/fixtures/images/rgb8.png"},
     "post": [ok("{}")]},
    {"name": "image_missing_file", "client": {"model": "vl"},
     "call": {"messages": MSGS, "image_path": "tests/fixtures/images/nope.png"}, "post": [ok("{}")]},
    {"name": "temperature_and_tokens_without_schema", "client": {"model": "m"},
     "call": {"messages": MSGS, "temperature": 1.25, "max_tokens": 64, "json_schema": None}, "post": [ok("{\"a\": 1}", usage={"completion_tokens": 0})]},
]


def run_http():
    results = []
    for sc in HTTP_SCENARIOS:
        srv = FakeServer()
        srv.get_q = list(sc.get("get") or [])
        srv.post_q = list(sc.get("post") or [])
        kwargs = dict(sc["client"])
        suffix = kwargs.pop("base_url_suffix", "")
        sleeps = []
        rec = {"name": sc["name"]}
        try:
            with patch("guided_inference.time.sleep", side_effect=lambda s: sleeps.append(s)), \
                    patch("guided_inference.random.uniform", side_effect=lambda a, b: a):
                client = gi.make_model_client("openai_compat", base_url=srv.origin + suffix, **kwargs)
                rec["client_fields"] = {"model": client.model, "context_window": client.context_window,
                                        "base_url": client.base_url.replace(srv.origin, "{ORIGIN}"),
                                        "max_retries": client.max_retries, "effort": client.effort}
                rec.update(outcome(client.sample_json, **sc["call"]))
        finally:
            srv.close()
        if "message" in rec:
            rec["message"] = rec["message"].replace(srv.origin, "{ORIGIN}")
        rec["sleeps"] = sleeps
        rec["requests"] = srv.requests
        results.append({**sc, "expected": rec})
    return results


# --- Pi client ---------------------------------------------------------------------------------

PI_SCENARIOS = [
    {"name": "plain", "client": {"effort": 0.0, "timeout_s": 240.0}, "call": {"messages": MSGS},
     "results": [{"text": MANIFEST, "prompt_tokens": 42, "completion_tokens": 19}]},
    {"name": "image_and_samples", "client": {"effort": 0.6, "timeout_s": 2},
     "call": {"messages": MSGS, "image_path": "tests/fixtures/images/noise_rgba_90x120.png", "num_samples": 3, "temperature": 1,
              "max_tokens": 77, "json_schema": SCHEMA, "top_logprobs": 4},
     "results": [{"text": "```json\n" + MANIFEST + "\n```", "prompt_tokens": 9}, {"text": "😀" * 9 + " nope", "completion_tokens": 0},
                 {"text": "", "prompt_tokens": "12"}]},
]


def run_pi():
    results = []
    for sc in PI_SCENARIOS:
        client = object.__new__(gi.PiClient)
        client.effort = float(sc["client"]["effort"] or 0.0)
        client.timeout_s = max(5.0, float(sc["client"]["timeout_s"]))
        calls, queue = [], list(sc["results"])

        def fake_rpc(method, params, *, timeout_s, _calls=calls, _queue=queue):
            _calls.append({"method": method, "params": json.loads(json.dumps(params, ensure_ascii=False)), "timeout_s": timeout_s})
            return _queue.pop(0)

        client._rpc = fake_rpc
        rec = outcome(client.sample_json, **sc["call"])
        rec["calls"] = calls
        results.append({**sc, "expected": rec})
    return results


def main():
    data = {
        "generated_by": "tests/fixtures/generate_prompt_parity.py",
        "python": sys.version.split()[0], "pillow": PIL.__version__,
        "constants": {k: getattr(cp, k) for k in ("SYSTEM_CLUSTER_RESTORE", "REPAIR_INSTRUCTIONS", "SYSTEM_CLUSTER_RENAME_MANIFEST")}
        | {"JS_ID_PATTERN": gi.JS_ID_PATTERN, "BACKENDS": list(gi.BACKENDS), "DEFAULT_CHAT_MAX_TOKENS": gi.DEFAULT_CHAT_MAX_TOKENS,
           "OPTIONAL_FIELD_STAGES": [list(s) for s in gi.OPTIONAL_FIELD_STAGES]},
        "compact_json": [{"obj": o, "max_chars": m, **outcome(cp._compact_json, o, m)} for o, m in COMPACT_CASES],
        "cluster_messages": [],
        "repair": [{"feedback_blocks": f, "unit_ids": u, **outcome(cp.build_repair_message, f, u)} for f, u in REPAIR_CASES],
        "parse": [{"raw": r, **outcome(lambda x: list(cp.parse_cluster_json(x)), r)} for r in PARSE_CASES],
        "schema": [{"kwargs": k, **outcome(gi.build_cluster_restoration_schema, **k)} for k in SCHEMA_CASES],
        "context_window": [{"model": m, "output": gi.model_context_window(m)} for m in
                           ("thinkingmachines/Inkling-2-Mini:peft:65536:free", "gpt-4o", "x:123", "x:12345678", "m:4096\n", "m:4096\n\n", None, "a:8192:b:16384")],
        "tokens": [],
        "images": make_images(),
    }
    for name, pack in HAND_PACKS:
        for mode in (None, "rewrite", "rename_manifest", "other"):
            kw = {} if mode is None else {"mode": mode}
            data["cluster_messages"].append({"name": name, "pack": pack, "mode": mode, **outcome(cp.build_cluster_messages, pack, **kw)})
    for i in range(60):
        pack = rpack(big=i % 6 == 0)
        mode = rng.choice([None, "rewrite", "rename_manifest"])
        kw = {} if mode is None else {"mode": mode}
        data["cluster_messages"].append({"name": f"random_{i}", "pack": pack, "mode": mode, **outcome(cp.build_cluster_messages, pack, **kw)})
    token_inputs = [(p, l, [{"token": t, "logprob": x} for t, x in zip(p, l)]) for p, l in HAND_TOKENS] + [token_case() for _ in range(30)]
    for pieces, lps, items in token_inputs:
        max_alts = rng.choice([4, 1, 2])
        data["tokens"].append({
            "pieces": pieces, "lps": lps, "items": items, "max_alts": max_alts,
            "confidences": outcome(gi.extract_symbol_confidences_from_pieces, pieces, lps),
            "logprobs": outcome(gi.extract_symbol_logprobs, pieces, lps),
            "alternatives": outcome(gi.extract_symbol_alternatives, items, max_alts=max_alts),
        })
    data["attach"] = [{"messages": m, "blocks": b, **outcome(gi._attach_to_first_user, m, b)} for m, b in (
        (MSGS, [{"type": "image_url", "image_url": {"url": "data:x"}}]),
        ([{"role": "system", "content": "s"}], [{"type": "x"}]),
        ([{"role": "user"}], [{"type": "x"}]),
        ([{"role": "user", "content": None}, {"role": "user", "content": "b"}], [{"type": "x"}]),
    )]
    data["http"] = run_http()
    data["pi"] = run_pi()
    # UTF-8, with the lone surrogates some cases hold written as `\uXXXX` escapes (valid JSON; not encodable as UTF-8).
    text = re.sub(r"[\ud800-\udfff]", lambda m: f"\\u{ord(m.group()):04x}", json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    OUT.write_text(text + "\n", encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KiB): {len(data['cluster_messages'])} cluster packs, "
          f"{len(data['tokens'])} token streams, {len(data['images'])} images, {len(data['http'])} HTTP and {len(data['pi'])} Pi scenarios")


if __name__ == "__main__":
    main()
