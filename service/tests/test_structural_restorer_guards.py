"""Tests for webpack runtime `tested`-tier guard and `SOURCEMEDIC_HARD_CLUSTER_SAMPLES`."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

SERVICE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE_DIR / "src"))

from structural_restorer import (  # noqa: E402
    StructuralRestorer,
    cluster_sample_count,
    is_hard_or_obfuscated_cluster,
    is_webpack_runtime_or_export_getter,
    prepare_request,
)


WEBPACK_GUARD_CASES = [
    ("wp_require_d", "__webpack_require__.d(exports, { foo: () => bar });", True),
    ("wp_require_r", "function r(e) { __webpack_require__.r(e); }", True),
    ("wp_require_o", "const has = (o, k) => __webpack_require__.o(o, k);", True),
    ("wp_modules", "function load(id) { return __webpack_modules__[id](); }", True),
    ("wp_chunk", "(self.webpackChunkapp = self.webpackChunkapp || []).push([[1], {}]);", True),
    ("esmodule_double", 'function mark(t) { Object.defineProperty(t, "__esModule", { value: true }); }', True),
    ("esmodule_single", "function mark(t) { Object.defineProperty(t, '__esModule', { value: !0 }); }", True),
    ("exports_define", "function def(n) { Object.defineProperty(exports, 'x', { value: n }); }", True),
    ("mod_exports_define", "function def(m, n) { Object.defineProperty(m.exports, 'x', { value: n }); }", True),
    (
        "minified_wp5_d",
        "e.d = (t, n) => { for (var o in n) e.o(n, o) && !e.o(t, o) && Object.defineProperty(t, o, { enumerable: !0, get: n[o] }); };",
        True,
    ),
    (
        "minified_wp5_d_get_first",
        "e.d = (t, n) => { Object.defineProperty(t, 'a', { get: n.a, enumerable: true }); };",
        True,
    ),
    (
        "minified_wp5_r",
        "e.r = (t) => { typeof Symbol !== 'undefined' && Symbol.toStringTag && Object.defineProperty(t, Symbol.toStringTag, { value: 'Module' }); };",
        True,
    ),
    (
        "minified_wp5_require",
        "function e(o) { const r = n[o]; if (void 0 !== r) return r.exports; const u = n[o] = { exports: {} }; return t[o](u, u.exports, e), u.exports; }",
        True,
    ),
    ("plain_math", "function a(b, c) { return Math.round(b * c * 100) / 100; }", False),
    ("plain_define_prop", "function freezeId(o, v) { Object.defineProperty(o, 'id', { value: v, writable: false }); }", False),
    ("plain_dom", "function onClick(e) { e.preventDefault(); return document.querySelector('#ok'); }", False),
]

SIMPLE_PACK = {
    "units": [
        {
            "unit_id": "app.js::a@0",
            "emitted_name": "a",
            "code": "function a(b) { return b + 1; }",
            "identifiers": {"own": "a", "ordered_bindings": [{"id": "b"}]},
        }
    ],
    "renamable_properties": [],
}

HEX_OBF_PACK = {
    "units": [
        {
            "unit_id": "app.js::_0x1a2b@0",
            "emitted_name": "_0x1a2b",
            "code": "function _0x1a2b(_0x3c4d) { return _0x3c4d + 1; }",
            "identifiers": {"own": "_0x1a2b", "ordered_bindings": [{"id": "_0x3c4d"}]},
        }
    ],
}

CFF_PACK = {
    "units": [
        {
            "unit_id": "app.js::f@0",
            "emitted_name": "f",
            "code": "function f(x) { const s = '0|2|1'.split('|'); let i = 0; while (true) { switch (s[i++]) { case '0': break; } break; } }",
            "identifiers": {"own": "f", "ordered_bindings": [{"id": "x"}]},
        }
    ],
}

HIGH_DENSITY_PACK = {
    "units": [
        {
            "unit_id": "app.js::a@0",
            "emitted_name": "a",
            "code": "function a(b, c, d) { const e = b + c; const f = e * d; const g = f - 1; return g; }",
            "identifiers": {
                "own": "a",
                "ordered_bindings": [{"id": "b"}, {"id": "c"}, {"id": "d"}, {"id": "e"}, {"id": "f"}, {"id": "g"}],
            },
        }
    ],
}

JSCONFUSER_PACK = {
    "units": [
        {
            "unit_id": "app.js::aB3cD9@0",
            "emitted_name": "aB3cD9",
            "code": "function aB3cD9(xY7zQ2) { return xY7zQ2 + 1; }",
            "identifiers": {"own": "aB3cD9", "ordered_bindings": [{"id": "xY7zQ2"}]},
        }
    ],
}


class RecordingRpc:
    def __init__(self, reply: dict):
        self.calls: list[tuple[str, dict]] = []
        self.reply = reply

    def call(self, method: str, params: dict):
        self.calls.append((method, params))
        return dict(self.reply)


class StubClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls: list[dict] = []
        self.guided_decoding = False

    def sample_json(self, **kwargs):
        self.calls.append(kwargs)
        return self.handler(kwargs)


class StructuralRestorerGuardsTest(unittest.TestCase):
    def test_webpack_runtime_detector_cases(self):
        for name, code, expected in WEBPACK_GUARD_CASES:
            with self.subTest(case=name):
                self.assertEqual(is_webpack_runtime_or_export_getter(code), expected)

    def test_assess_disallows_tested_on_webpack_and_downgrades_mocked_tested(self):
        orig_wp = "function __webpack_require__(id) { return cache[id]; }"
        cand_wp = "function __webpack_require__(moduleId) { return cache[moduleId] || null; }"
        rpc = RecordingRpc({
            "ok": True,
            "tier": "tested",
            "proof": "differential",
            "code": cand_wp,
            "verified_code": "function __webpack_require__(moduleId) { return cache[moduleId]; }",
            "own_renames": {},
            "local_renames": {"id": "moduleId"},
            "callee_proposals": {},
            "prop_proposals": {},
            "rejected_names": {},
            "issues": [],
            "tested": [{"name": "__webpack_require__", "runs": 10}],
        })
        restorer = StructuralRestorer(StubClient(lambda kw: []), rpc_pool=rpc, allow_tested=True)
        res = restorer._assess({"unit_id": "wp.js::__webpack_require__@0"}, orig_wp, {"code": cand_wp})
        self.assertEqual(len(rpc.calls), 1)
        self.assertEqual(rpc.calls[0][0], "structural-verify-unit")
        self.assertFalse(rpc.calls[0][1]["allow_tested"])
        self.assertEqual(res["tier"], "names_only")
        self.assertIsNone(res["proof"])
        self.assertNotIn("tested", res)
        self.assertEqual(res["code"], "function __webpack_require__(moduleId) { return cache[moduleId]; }")

        # Normal unit still forwards allow_tested=True and keeps tested tier.
        orig_ok = "function a(b) { return b + 1; }"
        cand_ok = "function inc(n) { return 1 + n; }"
        rpc_ok = RecordingRpc({
            "ok": True,
            "tier": "tested",
            "proof": "differential",
            "code": cand_ok,
            "verified_code": orig_ok,
            "own_renames": {"a": "inc"},
            "local_renames": {"b": "n"},
            "callee_proposals": {},
            "prop_proposals": {},
            "rejected_names": {},
            "issues": [],
        })
        restorer_ok = StructuralRestorer(StubClient(lambda kw: []), rpc_pool=rpc_ok, allow_tested=True)
        res_ok = restorer_ok._assess({"unit_id": "app.js::a@0"}, orig_ok, {"code": cand_ok})
        self.assertTrue(rpc_ok.calls[0][1]["allow_tested"])
        self.assertEqual(res_ok["tier"], "tested")

    def test_assess_real_rpc_allows_proven_blocks_tested_on_webpack(self):
        orig_wp = "function d(e, t) { Object.defineProperty(e, '__esModule', { value: !0 }); return t; }"
        proven_cand = "function markEsModule(exportsObj, value) { Object.defineProperty(exportsObj, '__esModule', { value: !0 }); return value; }"
        non_proven_cand = "function markEsModule(exportsObj, value) { Object.defineProperty(exportsObj, '__esModule', { value: true }); return value || undefined; }"
        restorer = StructuralRestorer(StubClient(lambda kw: []), allow_tested=True)
        res_proven = restorer._assess({"unit_id": "wp.js::d@0"}, orig_wp, {"code": proven_cand})
        self.assertEqual(res_proven["tier"], "proven")
        res_non_proven = restorer._assess({"unit_id": "wp.js::d@0"}, orig_wp, {"code": non_proven_cand})
        self.assertNotEqual(res_non_proven["tier"], "tested")
        self.assertIn(res_non_proven["tier"], ("names_only", "original", "proven"))

    def test_hard_cluster_sample_count_selection(self):
        # Default (hard_cluster_samples=1) keeps 1 everywhere
        self.assertEqual(cluster_sample_count(SIMPLE_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=1), 1)
        self.assertEqual(cluster_sample_count(HEX_OBF_PACK, deobfuscated=True, consensus_n=1, hard_cluster_samples=1), 1)
        # When SOURCEMEDIC_HARD_CLUSTER_SAMPLES=3: simple stays 1, hard/obfuscated uses 3
        self.assertFalse(is_hard_or_obfuscated_cluster(SIMPLE_PACK, deobfuscated=False))
        self.assertEqual(cluster_sample_count(SIMPLE_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=3), 1)
        self.assertEqual(cluster_sample_count(SIMPLE_PACK, deobfuscated=True, consensus_n=1, hard_cluster_samples=3), 3)
        self.assertEqual(cluster_sample_count(HEX_OBF_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=3), 3)
        self.assertEqual(cluster_sample_count(CFF_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=3), 3)
        self.assertEqual(cluster_sample_count(HIGH_DENSITY_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=3), 3)
        self.assertEqual(cluster_sample_count(JSCONFUSER_PACK, deobfuscated=False, consensus_n=1, hard_cluster_samples=3), 3)
        # Global consensus_n takes precedence when larger
        self.assertEqual(cluster_sample_count(SIMPLE_PACK, deobfuscated=False, consensus_n=4, hard_cluster_samples=2), 4)
        self.assertEqual(cluster_sample_count(HEX_OBF_PACK, deobfuscated=False, consensus_n=4, hard_cluster_samples=2), 4)

    def test_recover_asset_env_hard_cluster_samples(self):
        simple_code = "function a(b) { return b + 1; }\nconsole.log(a(2));\n"
        hard_code = "function _0x1a2b(_0x3c4d) { return _0x3c4d + 1; }\nconsole.log(_0x1a2b(2));\n"

        def make_handler(uid_prefix: str):
            def handler(kw):
                n = kw.get("num_samples", 1)
                temp = kw.get("temperature", 0.0)
                if uid_prefix == "simple":
                    return [{"parsed": {"units": {"a": {"code": "function addOne(val) { return val + 1; }"}}}, "tokens": 10, "prompt_tokens": 10}]
                # For hard cluster: greedy (temp=0) returns broken syntax; diverse sample #2 returns proven!
                if temp == 0.0:
                    return [{"parsed": {"units": {"_0x1a2b": {"code": "function bad( {"}}}, "tokens": 10, "prompt_tokens": 10}]
                return [
                    {"parsed": {"units": {"_0x1a2b": {"code": "function addOne(val) { return val + 1; }"}}}, "tokens": 10, "prompt_tokens": 10}
                    for _ in range(n)
                ]
            return handler

        with mock.patch.dict(os.environ, {"SOURCEMEDIC_HARD_CLUSTER_SAMPLES": "3", "SOURCEMEDIC_CONSENSUS_N": "1"}):
            c_simple = StubClient(make_handler("simple"))
            r_simple = StructuralRestorer(c_simple, max_repairs=0, max_revisits=1)
            r_simple.recover_asset(simple_code, filename="simple.js")
            self.assertEqual([c["num_samples"] for c in c_simple.calls], [1])

            c_hard = StubClient(make_handler("hard"))
            r_hard = StructuralRestorer(c_hard, max_repairs=0, max_revisits=1)
            ctx_hard = r_hard.recover_asset(hard_code, filename="hard.js")
            self.assertEqual(sorted(c["num_samples"] for c in c_hard.calls), [1, 2])
            self.assertEqual(ctx_hard["stats"]["units_proven"], 1)

    def test_python_node_parity(self):
        giant_chars_pack = {
            "units": [{
                "unit_id": "app.js::big@0",
                "code": f'function big(a) {{ const s = "{"x" * 2800}"; return a + s.length; }}',
                "identifiers": {"own": "big", "ordered_bindings": [{"id": "a"}]},
            }],
        }
        giant_bindings_pack = {
            "units": [{
                "unit_id": "app.js::many@0",
                "code": "function many(a) { return a; }",
                "identifiers": {"own": "many", "ordered_bindings": [{"id": f"v{i}"} for i in range(30)]},
            }],
        }
        payload = {
            "webpack_cases": [{"name": n, "code": c} for n, c, _ in WEBPACK_GUARD_CASES],
            "cluster_cases": [
                {"name": "simple", "pack": SIMPLE_PACK, "deobfuscated": False},
                {"name": "simple_deobf", "pack": SIMPLE_PACK, "deobfuscated": True},
                {"name": "hex_obf", "pack": HEX_OBF_PACK, "deobfuscated": False},
                {"name": "cff", "pack": CFF_PACK, "deobfuscated": False},
                {"name": "high_density", "pack": HIGH_DENSITY_PACK, "deobfuscated": False},
                {"name": "jsconfuser", "pack": JSCONFUSER_PACK, "deobfuscated": False},
                {"name": "giant_chars", "pack": giant_chars_pack, "deobfuscated": False},
                {"name": "giant_bindings", "pack": giant_bindings_pack, "deobfuscated": False},
            ],
        }
        node_script = """
        import { StructuralRestorer, isWebpackRuntimeOrExportGetter, isHardOrObfuscatedCluster, clusterSampleCount, prepareRequest } from './src/structural_restorer.mjs';
        const data = JSON.parse(process.argv[1]);
        const restorer = new StructuralRestorer({ sampleJson: async () => [] }, { clusterMode: 'auto' });
        const req = prepareRequest('function a(x){return x+1;}');
        const out = {
          webpack: Object.fromEntries(data.webpack_cases.map((c) => [c.name, isWebpackRuntimeOrExportGetter(c.code)])),
          hard: Object.fromEntries(data.cluster_cases.map((c) => [c.name, isHardOrObfuscatedCluster(c.pack, { deobfuscated: c.deobfuscated })])),
          samples: Object.fromEntries(data.cluster_cases.map((c) => [c.name, clusterSampleCount(c.pack, { deobfuscated: c.deobfuscated, consensusN: 1, hardClusterSamples: 3 })])),
          modes: Object.fromEntries(data.cluster_cases.map((c) => [c.name, restorer._effectiveClusterMode(c.pack)])),
          defaults: {
            req_units: req.max_cluster_units,
            req_chars: req.max_cluster_chars,
            restorer_units: restorer.maxClusterUnits,
            restorer_chars: restorer.maxClusterChars,
          },
        };
        process.stdout.write(JSON.stringify(out));
        """
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, json.dumps(payload)],
            cwd=str(SERVICE_DIR),
            capture_output=True,
            text=True,
            check=True,
        )
        node_out = json.loads(proc.stdout)
        py_restorer = StructuralRestorer(StubClient(lambda kw: []), cluster_mode="auto")
        py_req = prepare_request("function a(x){return x+1;}")
        py_out = {
            "webpack": {c["name"]: is_webpack_runtime_or_export_getter(c["code"]) for c in payload["webpack_cases"]},
            "hard": {c["name"]: is_hard_or_obfuscated_cluster(c["pack"], deobfuscated=c["deobfuscated"]) for c in payload["cluster_cases"]},
            "samples": {c["name"]: cluster_sample_count(c["pack"], deobfuscated=c["deobfuscated"], consensus_n=1, hard_cluster_samples=3) for c in payload["cluster_cases"]},
            "modes": {c["name"]: py_restorer._effective_cluster_mode(c["pack"]) for c in payload["cluster_cases"]},
            "defaults": {
                "req_units": py_req["max_cluster_units"],
                "req_chars": py_req["max_cluster_chars"],
                "restorer_units": py_restorer.max_cluster_units,
                "restorer_chars": py_restorer.max_cluster_chars,
            },
        }
        self.assertEqual(py_out, node_out)
        self.assertEqual(py_out["defaults"], {"req_units": 8, "req_chars": 3500, "restorer_units": 8, "restorer_chars": 3500})
        self.assertEqual(py_out["modes"]["simple"], "rewrite")
        self.assertEqual(py_out["modes"]["giant_chars"], "rewrite")
        self.assertEqual(py_out["modes"]["giant_bindings"], "rewrite")

    def test_truncated_json_salvage_and_parity(self):
        from cluster_prompt import parse_cluster_json

        trunc_mid_unit = (
            '{"module_path":"src/app.js","units":{'
            '"u1":{"restored_name":"computeTotal","renames":{"a":"items","b":"tax"}},'
            '"u2":{"restored_name":"formatRow","renames":{"x":"row","y":"trunc'
        )
        obj, ok = parse_cluster_json(trunc_mid_unit)
        self.assertTrue(ok)
        self.assertEqual(obj["units"]["u1"]["restored_name"], "computeTotal")
        self.assertEqual(obj["units"]["u2"]["renames"]["x"], "row")
        self.assertNotIn("y", obj["units"]["u2"]["renames"])

        # Garbage incomplete JSON must still fail cleanly
        bad_obj, bad_ok = parse_cluster_json('{"a": 1')
        self.assertFalse(bad_ok)
        self.assertEqual(bad_obj, {})

        # Verify Python/Node parse parity on truncated payloads
        node_script = """
        import { parseClusterJson } from './src/cluster_prompt.mjs';
        const raw = process.argv[1];
        process.stdout.write(JSON.stringify(parseClusterJson(raw)));
        """
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, trunc_mid_unit],
            cwd=str(SERVICE_DIR),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual([obj, ok], json.loads(proc.stdout))

    def test_giant_unit_uncapped_repair_and_gap_fill(self):
        # Build a valid JS function with 56 distinct minified locals; stays in rewrite on Pass 1,
        # falls back to rename_manifest on Pass 2 with all bindings + scaled max_tokens + additive keep_prev,
        # and runs targeted giant gap-fill on Pass 3!
        letters = "abcdef"
        names = [f"{letters[i // 10]}{i % 10}" for i in range(56)]
        body = "\n  ".join([f"const {nm} = x + {i};" for i, nm in enumerate(names)])
        ret = " + ".join(names)
        code = f"function g(x) {{\n  {body}\n  return {ret};\n}}\nconsole.log(g(1));\n"
        pass1_names = [f"item{i}" if i < 30 else nm for i, nm in enumerate(names)]
        pass1_body = "\n  ".join([f"const {nm} = baseVal + {i};" for i, nm in enumerate(pass1_names)])
        pass1_code = f"function sumSeries(baseVal) {{\n  {pass1_body}\n  return {' + '.join(pass1_names)};\n}}"

        seen_prompts: list[str] = []
        seen_max_tokens: list[int] = []

        def handler(kw):
            seen_max_tokens.append(kw["max_tokens"])
            seen_prompts.append(kw["messages"][-1]["content"])
            call_idx = len(seen_prompts)
            if call_idx == 1:
                return [{"parsed": {"units": {"g": {"restored_name": "sumSeries", "code": pass1_code}}}, "tokens": 200, "prompt_tokens": 200}]
            if call_idx == 2:
                # Attempt to overwrite a0 (already accurately named `item0` in Pass 1!) + fill 30..49
                ren = {names[0]: "worseOverwrite", **{nm: f"item{i}" for i, nm in enumerate(names[30:50], start=30)}}
                return [{"parsed": {"units": {"g": {"restored_name": "genericFn", "renames": ren}}}, "tokens": 200, "prompt_tokens": 200}]
            ren = {nm: f"item{i}" for i, nm in enumerate(names[50:], start=50)}
            return [{"parsed": {"units": {"g": {"restored_name": "sumSeries", "renames": ren}}}, "tokens": 200, "prompt_tokens": 200}]

        client = StubClient(handler)
        restorer = StructuralRestorer(client, max_repairs=1, max_revisits=1)
        ctx = restorer.recover_asset(code, filename="giant.js")
        # Pass 2 repair falls back to rename_manifest with ALL 57 bindings and scaled max_tokens!
        self.assertIn("Bindings to rename (in execution order):", seen_prompts[1])
        self.assertIn(f"- `{names[-1]}`", seen_prompts[1])
        self.assertGreater(seen_max_tokens[1], 3584)
        # All 3 passes (Pass 1 + Pass 2 + giant gap-fill) should run
        self.assertEqual(len(seen_prompts), 3)
        # Giant gap-fill prompt should list ONLY the remaining 6 unrenamed bindings in ordered_bindings
        self.assertNotIn(f"- `{names[0]}`", seen_prompts[2])
        self.assertIn(f"- `{names[55]}`", seen_prompts[2])
        uid0, res0 = next(iter(ctx["unit_results"].items()))
        out_code = res0["code"]
        # Strictly additive keep_prev preserves Pass-1's accurate `item0` and `sumSeries`
        self.assertIn("item0", out_code)
        self.assertNotIn("worseOverwrite", out_code)
        self.assertEqual(ctx["unit_known"][uid0]["restored_name"], "sumSeries")
        self.assertIn("item55", out_code)

    def test_inline_prop_collision_and_distinct_family_missing_guard(self):
        prop_guard_code = "\n".join([
            "function a(x) { const o = { k: x }; return o.k + 1; }",
            "function b(y) { const p = { k: y, status: 1 }; return p.k * 2 + p.status; }",
            "console.log(a(1), b(2));",
        ])
        seen_prompts: list[str] = []

        def handler(kw):
            seen_prompts.append(kw["messages"][-1]["content"])
            if len(seen_prompts) == 1:
                return [{
                    "parsed": {
                        "units": {
                            "a": {"restored_name": "incItem", "code": "function incItem(val) { const rec = { status: val }; return rec.status + 1; }"},
                            "b": {"restored_name": "dblItem", "code": "function dblItem(val) { const rec = { k: val, status: 1 }; return rec.k * 2 + rec.status; }"},
                        }
                    },
                    "tokens": 100,
                    "prompt_tokens": 100,
                }]
            return [{
                "parsed": {
                    "units": {
                        "a": {"restored_name": "incItem", "renames": {"x": "val", "o": "rec"}},
                        "b": {"restored_name": "dblItem", "renames": {"y": "val", "p": "rec"}},
                    },
                    "property_names": {"f0": "itemScore", "f1": "factorValue"},
                },
                "tokens": 100,
                "prompt_tokens": 100,
            }]

        client = StubClient(handler)
        restorer = StructuralRestorer(client, max_repairs=1, max_revisits=1)
        restorer.recover_asset(prop_guard_code, filename="props_guard.js")
        self.assertGreaterEqual(len(seen_prompts), 2)
        repair_prompt = seen_prompts[1]
        self.assertIn("### Colliding Property Names (MUST avoid)", repair_prompt)
        self.assertIn("proposed `status` collides", repair_prompt)
        self.assertIn("### Missing Safe Property Names", repair_prompt)

    def test_tinker_transient_retry(self):
        from guided_inference import TinkerClient, _is_transient_tinker_error

        self.assertTrue(_is_transient_tinker_error(TimeoutError("rpc timeout")))
        self.assertTrue(_is_transient_tinker_error(ConnectionError("reset by peer")))
        self.assertTrue(_is_transient_tinker_error(RuntimeError("HTTP 503 Service Unavailable")))
        self.assertFalse(_is_transient_tinker_error(ValueError("invalid argument")))

        # Stub a TinkerClient instance without network init to verify 3-attempt retry on transient errors
        tc = object.__new__(TinkerClient)
        tc.tinker_timeout_s = 1.0
        tc.max_retries = 3
        tc.effort = 0.0
        tc._stop_seqs = []

        class _FakeTypes:
            class SamplingParams:
                def __init__(self, **kw):
                    self.kw = kw

        class _FakeSeq:
            tokens = [1]
            logprobs = [-0.1]

        class _FakeRes:
            sequences = [_FakeSeq()]

        calls = {"n": 0}

        class _FakeFuture:
            def __init__(self, idx):
                self.idx = idx

            def result(self, timeout=None):
                if self.idx == 1:
                    raise TimeoutError("slow queue")
                if self.idx == 2:
                    raise ConnectionError("connection reset by peer")
                return _FakeRes()

        class _FakeSampler:
            def sample(self, **kw):
                calls["n"] += 1
                return _FakeFuture(calls["n"])

        class _FakeRenderer:
            def build_generation_prompt(self, messages, effort=0.0):
                return [1, 2, 3]

            def parse_response(self, toks):
                return {"content": '{"units":{}}'}, None

        class _FakeTokenizer:
            def decode(self, toks):
                return '{"units":{}}'

        tc._types = _FakeTypes
        tc._sampler = _FakeSampler()
        tc._renderer = _FakeRenderer()
        tc._tokenizer = _FakeTokenizer()
        tc._model_input_length = lambda pmi: 3

        out = tc.sample_manifest(messages=[{"role": "user", "content": "hi"}], max_tokens=128)
        self.assertEqual(calls["n"], 3)
        self.assertTrue(out[0]["json_ok"])

    def test_harness6_decomposed_owner_export_and_small_unit_repair(self) -> None:
        pad = "/* " + ("x" * 1500) + " */"
        decomposed_code = "\n".join([
            "var l = new class {",
            f"  start(a) {{ {pad} return a + 1; }}",
            f"  stop(b) {{ {pad} return b + 2; }}",
            "}();",
            "export { l as addonDevManager };",
        ])

        class _NoopClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                return [{"parsed": {"units": {}}, "tokens": 10, "prompt_tokens": 10}]

        restorer = StructuralRestorer(_NoopClient(), max_repairs=0, max_revisits=1)
        res = restorer.restore_asset(decomposed_code, filename="addons.js")
        self.assertTrue(res["ok"])
        self.assertIn("addonDevManager = new class", res["code"])

        # 1/2 missed minified binding (50% >= 25%) triggers repair in Python too
        loop_code = "function helper() { return 1; }\nfor (const e of new Set(interviews.map(t => t.topic))) topic.add(new Option(e, e));"
        calls = {"n": 0}

        class _LoopClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                msgs = kwargs.get("messages") or []
                txt = str(msgs[-1].get("content") or "") if msgs else ""
                if "__top_0" not in txt:
                    return [{"parsed": {"units": {"helper": {"restored_name": "helper", "code": "function helper() { return 1; }"}}}, "tokens": 20, "prompt_tokens": 20}]
                calls["n"] += 1
                if calls["n"] == 1:
                    return [{"parsed": {"units": {"__top_0": {"restored_name": "populateTopics", "renames": {"t": "interview"}}}}, "tokens": 40, "prompt_tokens": 40}]
                return [{"parsed": {"units": {"__top_0": {"restored_name": "populateTopics", "renames": {"e": "subject", "t": "interview"}}}}, "tokens": 40, "prompt_tokens": 40}]

        r_loop = StructuralRestorer(_LoopClient(), max_repairs=1, max_revisits=1)
        res_loop = r_loop.restore_asset(loop_code, filename="archive.js")
        self.assertTrue(res_loop["ok"])
        self.assertGreaterEqual(calls["n"], 2)
        self.assertIn("const subject of", res_loop["code"])

    def test_harness8_zero_arg_identifiers_and_small_miss_repair(self) -> None:
        # 1) Zero-arg/zero-local unit populates `u.identifiers` and triggers repair when missed.
        zero_code = "function k() { return 42; }\nconsole.log(k());"
        zero_calls = {"n": 0}

        class _ZeroClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                zero_calls["n"] += 1
                if zero_calls["n"] == 1:
                    return [{"parsed": {"units": {"k": {"restored_name": "k", "code": "function k() { return 42; }"}}}, "tokens": 20, "prompt_tokens": 20}]
                return [{"parsed": {"units": {"k": {"restored_name": "getAnswer", "renames": {}}}}, "tokens": 20, "prompt_tokens": 20}]

        r_zero = StructuralRestorer(_ZeroClient(), max_repairs=1, max_revisits=1)
        res_zero = r_zero.restore_asset(zero_code, filename="zero.js")
        self.assertTrue(res_zero["ok"])
        self.assertEqual(zero_calls["n"], 2)
        self.assertIn("function getAnswer()", res_zero["code"])

        # 2) Small-miss repair on `proven` unit: 1/8 missed minified binding (<25% and <4)
        #    triggers targeted manifest repair when max_repairs >= 1 and respects max_repairs == 0.
        eight_var_code = "\n".join([
            "function f(a, b, c, d) {",
            "  const e = a + b;",
            "  const g = c + d;",
            "  const h = e * g;",
            "  return h + a;",
            "}",
            "console.log(f(1, 2, 3, 4));",
        ])
        miss_calls = {"n": 0}

        class _SmallMissClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                miss_calls["n"] += 1
                if miss_calls["n"] == 1:
                    return [{
                        "parsed": {
                            "units": {
                                "f": {
                                    "restored_name": "computeScore",
                                    "code": "function computeScore(alpha, beta, gamma, delta) { const leftSum = alpha + beta; const rightSum = gamma + delta; const h = leftSum * rightSum; return h + alpha; }",
                                }
                            }
                        },
                        "tokens": 60,
                        "prompt_tokens": 60,
                    }]
                return [{
                    "parsed": {
                        "units": {
                            "f": {
                                "restored_name": "computeScore",
                                "renames": {"a": "alpha", "b": "beta", "c": "gamma", "d": "delta", "e": "leftSum", "g": "rightSum", "h": "product"},
                            }
                        }
                    },
                    "tokens": 60,
                    "prompt_tokens": 60,
                }]

        r_miss = StructuralRestorer(_SmallMissClient(), max_repairs=1, max_revisits=1)
        res_miss = r_miss.restore_asset(eight_var_code, filename="score.js")
        self.assertTrue(res_miss["ok"])
        self.assertEqual(miss_calls["n"], 2)
        self.assertIn("const product = leftSum * rightSum", res_miss["code"])

        # Respects max_repairs=0 cap.
        no_rep_calls = {"n": 0}

        class _NoRepClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                no_rep_calls["n"] += 1
                return [{
                    "parsed": {
                        "units": {
                            "f": {
                                "restored_name": "computeScore",
                                "code": "function computeScore(alpha, beta, gamma, delta) { const leftSum = alpha + beta; const rightSum = gamma + delta; const h = leftSum * rightSum; return h + alpha; }",
                            }
                        }
                    },
                    "tokens": 60,
                    "prompt_tokens": 60,
                }]

        r_no_rep = StructuralRestorer(_NoRepClient(), max_repairs=0, max_revisits=1)
        r_no_rep.restore_asset(eight_var_code, filename="score.js")
        self.assertEqual(no_rep_calls["n"], 1)

    def test_harness9_cap40_alias_pass2_ratchet_and_consumer_context(self) -> None:
        # (1) Cap 40 + rank-2 Vue component alias (`_ -> ClipboardIcon`)
        locs = [chr(97 + (idx // 26)) + chr(97 + (idx % 26)) for idx in range(30)]
        imp_specs = ", ".join(f"e{idx} as {loc}" for idx, loc in enumerate(locs))
        body_calls = " + ".join(f"{loc}(x)" for loc in locs)
        cap_code = "\n".join([
            f'import {{ {imp_specs}, g as _ }} from "./index-Ab12Cd34.js";',
            f"var D = {{ components: {{ ClipboardIcon: _ }}, methods: {{ run(x) {{ return {body_calls}; }} }} }};",
            "export default D;",
        ])

        class _NoopClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                return [{"parsed": {"units": {}, "callee_hints": {}, "property_names": {}, "type_names": {}}, "tokens": 20, "prompt_tokens": 20}]

        r_cap = StructuralRestorer(_NoopClient(), max_repairs=0, max_revisits=1)
        cap_ctx = r_cap.recover_asset(cap_code, filename="Widget-Ab12Cd34.js")
        self.assertTrue(cap_ctx["ok"])
        ext_counts = [len(pk.get("external_callees_to_name") or []) for pk in (cap_ctx.get("packs_by_cid") or {}).values()]
        self.assertGreater(max(ext_counts or [0]), 24)
        clip_rename = (cap_ctx.get("symbol_renames_map") or {}).get("imp|_") or {}
        self.assertEqual(clip_rename.get("to"), "ClipboardIcon")
        self.assertEqual(clip_rename.get("rank"), 2)

        # (2) + (3) Multi-chunk ESM Pass-2 ratchet/merge, rank-3 esmSyncRenames, and consumer->provider context
        esm_main = "\n".join([
            'import { a as l, b as d } from "./chunk-FX123456.js";',
            "function i(r, t = 2.5) {",
            "  return r.map(e => {",
            "    let c = l(e.bookAmount, e.currencyCode);",
            "    let n = l(e.bankAmount, e.currencyCode);",
            "    let s = Number((n - c).toFixed(2));",
            "    let a = Math.abs(s) <= t;",
            "    return { ...e, bookUsd: c, bankUsd: n, varianceUsd: s, matched: a };",
            "  });",
            "}",
            'console.log(d(i([{ bookAmount: 10, bankAmount: 11, currencyCode: "EUR" }])[0].varianceUsd));',
        ])
        esm_chunk = "\n".join([
            "var r = { USD: 1, EUR: 1.085 };",
            'function o(t, e) { let n = r[String(e || "USD").toUpperCase()] || 1; return Number((Number(t || 0) * n).toFixed(2)); }',
            'function s(t) { return "$" + Math.abs(t).toFixed(2); }',
            "export { o as a, s as b };",
        ])
        flags = {"provider_saw": False, "pass2_ran": False}

        class _EsmClient:
            guided_decoding = False

            def sample_json(self, **kwargs):
                msgs = kwargs.get("messages") or []
                user = str(msgs[1].get("content") or "") if len(msgs) > 1 else ""
                if "### Unit `chunk-FX123456.js::" in user:
                    if "consumer_to_provider" in user and "reconcileEntries" in user:
                        flags["provider_saw"] = True
                    return [{
                        "parsed": {
                            "units": {
                                "o": {"restored_name": "convertToUsd", "renames": {"t": "amount", "e": "currencyCode", "n": "fxRate"}},
                                "s": {"restored_name": "formatUsd", "renames": {"t": "amountUsd"}},
                                "__top_0": {"renames": {"r": "exchangeRates"}},
                            },
                            "property_names": {}, "callee_hints": {}, "type_names": {},
                        },
                        "tokens": 50, "prompt_tokens": 50,
                    }]
                if "provider_to_consumer" in user:
                    flags["pass2_ran"] = True
                    return [{
                        "parsed": {
                            "units": {
                                "i": {"restored_name": "reconcileLedgerEntries", "renames": {}},
                            },
                            "property_names": {}, "callee_hints": {}, "type_names": {},
                        },
                        "tokens": 40, "prompt_tokens": 40,
                    }]
                return [{
                    "parsed": {
                        "units": {
                            "i": {
                                "restored_name": "reconcileEntries",
                                "renames": {"r": "entries", "t": "toleranceUsd", "e": "entry", "c": "bookUsd", "n": "bankUsd", "s": "varianceUsd", "a": "withinTolerance"},
                            }
                        },
                        "callee_hints": {"l": "wrongGuessA", "d": "wrongGuessB"},
                        "property_names": {}, "type_names": {},
                    },
                    "tokens": 60, "prompt_tokens": 60,
                }]

        r_esm = StructuralRestorer(_EsmClient(), max_repairs=0, max_revisits=1, cluster_mode="rename_manifest")
        esm_res = r_esm.restore_app([
            {"filename": "main.js", "code": esm_main},
            {"filename": "chunk-FX123456.js", "code": esm_chunk},
        ])
        self.assertTrue(esm_res[0]["ok"])
        self.assertTrue(esm_res[1]["ok"])
        self.assertTrue(flags["provider_saw"])
        self.assertTrue(flags["pass2_ran"])
        self.assertIn("function reconcileLedgerEntries(", esm_res[0]["code"])
        for kept in ("entries", "toleranceUsd", "entry", "bookUsd", "bankUsd", "varianceUsd", "withinTolerance"):
            self.assertIn(kept, esm_res[0]["code"])
        self.assertIn("convertToUsd", esm_res[0]["code"])
        self.assertIn("formatUsd", esm_res[0]["code"])

    def test_family_property_names_outrank_coarse_inline_prop_proposals(self):
        disjoint_prop_code = """
        function computeSummary(a, b) {
          const user = { t: a + "!" };
          const event = { t: b + 100 };
          console.log(user.t, event.t);
        }
        computeSummary("Alice", 5);
        """
        seen = {"count": 0}

        class _FamRankClient:
            guided_decoding = False

            def sample_json(self, *, messages, **kwargs):
                user = next((m["content"] for m in messages if m.get("role") == "user"), "")
                m_uid = re.search(r"### Unit `([^`]+)`", user)
                uid = m_uid.group(1) if m_uid else "summary.js::computeSummary@0"
                fams = re.findall(r'"family":"(f\d+)","key":"t"[^}]*"sample":"((?:\\.|[^"\\])*)"', user)
                seen["count"] = len(fams)
                prop_names = {}
                for fid, sample in fams:
                    prop_names[fid] = "displayName" if "!" in sample else "timestamp"
                return [{
                    "parsed": {
                        "module_path": "src/summary.js",
                        "module_summary": "Summary.",
                        "units": {
                            uid: {
                                "restored_name": "computeSummary",
                                "summary": "Prints user and event.",
                                "code": (
                                    'function computeSummary(label, offset) {\n'
                                    '  const user = { displayName: label + "!" };\n'
                                    '  const event = { displayName: offset + 100 };\n'
                                    '  console.log(user.displayName, event.displayName);\n'
                                    '}'
                                ),
                            }
                        },
                        "property_names": prop_names,
                        "callee_hints": {},
                        "type_names": {},
                    },
                    "tokens": 50,
                    "prompt_tokens": 50,
                }]

        r_fam = StructuralRestorer(_FamRankClient(), max_repairs=0, max_revisits=1, cluster_mode="rewrite")
        fam_res = r_fam.restore_asset(disjoint_prop_code, filename="summary.js")
        self.assertTrue(fam_res["ok"])
        self.assertEqual(seen["count"], 2)
        self.assertIn("displayName", fam_res["code"])
        self.assertIn("timestamp", fam_res["code"])

    def test_python_architect_corrective_retry_coverage_guard_and_merge_hint(self):
        from structural_restorer import _run_architect_group_via_rpc

        mods = [
            {"id": "mod_0", "path": "src/m0.js", "unitIds": ["u0", "u1"], "charCount": 1200},
            {"id": "mod_1", "path": "src/m1.js", "unitIds": ["u2", "u3"], "charCount": 1200},
            {"id": "mod_2", "path": "src/m2.js", "unitIds": ["u4", "u5"], "charCount": 1200},
            {"id": "mod_3", "path": "src/m3.js", "unitIds": ["u6", "u7"], "charCount": 1200},
        ]
        dup_plan = {
            "rename": {
                "mod_0": {"path": "src/audio/oscillator.js", "summary": "Oscillator core."},
                "mod_1": {"path": "src/audio/oscillator.js", "summary": "Oscillator helpers."},
                "mod_2": {"path": "src/audio/filter.js", "summary": "Filter."},
                "mod_3": {"path": "src/audio/envelope.js", "summary": "Envelope."},
            },
            "merge": [],
            "split": [],
        }
        collapsed_plan = {
            "rename": {"mod_0": {"path": "src/audio/oscillator.js", "summary": "Oscillator core."}},
            "merge": [],
            "split": [],
        }
        seen_prompts: list[str] = []

        class _FakeArchRpc:
            def __init__(self):
                self.parse_calls = 0

            def call(self, method: str, params: dict):
                if method == "architect-messages":
                    return {"ok": True, "messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "usr"}], "schema": {}}
                if method == "architect-parse-validate":
                    self.parse_calls += 1
                    if self.parse_calls == 1:
                        return {
                            "usable": True,
                            "plan": dup_plan,
                            "coverage": 1.0,
                            "needs_retry": False,
                            "salvaged": False,
                            "violations": ['duplicate target path "src/audio/oscillator.js" used by both rename["mod_0"] and rename["mod_1"]'],
                        }
                    return {
                        "usable": True,
                        "plan": collapsed_plan,
                        "coverage": 0.25,
                        "needs_retry": True,
                        "salvaged": False,
                        "violations": [],
                    }
                raise AssertionError(f"Unexpected RPC {method}")

        def handler(kw):
            seen_prompts.append(kw["messages"][-1]["content"])
            if len(seen_prompts) == 1:
                return [{"parsed": dup_plan, "raw": json.dumps(dup_plan)}]
            return [{"parsed": collapsed_plan, "raw": json.dumps(collapsed_plan)}]

        plan = _run_architect_group_via_rpc(
            _FakeArchRpc(),
            StubClient(handler),
            mods,
            filename="synth.js",
            page_url="",
            dom_summary="",
            target_ext=".js",
        )
        self.assertEqual(len(seen_prompts), 2)
        self.assertIn("(mod_0, mod_1)", seen_prompts[1])
        self.assertIn('"merge": [["mod_0", "mod_1"]]', seen_prompts[1])
        self.assertIn('"merge": [[keepModId, dropModId]]', seen_prompts[1])
        self.assertEqual(len(plan["rename"]), 4)

    def test_harness13_clustering_anchor_wave1_prop_repair_and_grounding_parity(self):
        import threading
        import time

        # 1) Cohesive 6-unit tiny bundle stays in 1 cluster with default max_cluster_units=8.
        tiny_six = "\n".join([
            "function a(x) { return b(x) + 1; }",
            "function b(x) { return c(x) + 2; }",
            "function c(x) { return d(x) + 3; }",
            "function d(x) { return e(x) + 4; }",
            "function e(x) { return f(x) + 5; }",
            "function f(x) { return x * 2; }",
            "console.log(a(1));",
        ])
        r_tiny = StructuralRestorer(
            StubClient(lambda kw: [{"parsed": {"units": {}}, "tokens": 10, "prompt_tokens": 10}]),
            max_repairs=0,
            max_revisits=1,
        )
        tiny_ctx = r_tiny.recover_asset(tiny_six, filename="tiny6.js")
        fn_clusters = [c for c in tiny_ctx["clusters"] if not str(c["id"]).startswith("cluster_top_")]
        self.assertEqual(len(fn_clusters), 1)
        self.assertEqual(len(fn_clusters[0]["unitIds"]), 6)

        # 2) Anchor-first Wave 1 (clusters <= 4): Wave 1 runs single anchor alone & propagates to Wave 2.
        def _pad_body(pfx: str) -> str:
            decls = " ".join(f'const {pfx}{i} = "{pfx}_segment_{i}_0123456789";' for i in range(45))
            logs = ", ".join(f"{pfx}{i}" for i in range(45))
            return f"{decls} console.log({logs});"

        wave_code = "\n".join([
            f'function a(x) {{ {_pad_body("wp")} const o = {{ k: "PIER-A4" }}; document.getElementById("dock").textContent = o.k; return b(o, x); }}',
            f'function b(r, y) {{ {_pad_body("wq")} return r.k + ":" + y; }}',
            'document.getElementById("btn").addEventListener("click", () => a(1));',
        ])
        lock = threading.Lock()
        state = {"active": 0, "max_w1": 0, "calls": 0, "saw_name": False, "saw_prop": False}

        def wave_handler(kw):
            with lock:
                state["calls"] += 1
                state["active"] += 1
                if state["calls"] == 1:
                    state["max_w1"] = max(state["max_w1"], state["active"])
            time.sleep(0.015)
            user = next((m["content"] for m in kw["messages"] if m.get("role") == "user"), "")
            has_a = "### Unit `wave.js::a@" in user
            has_b = "### Unit `wave.js::b@" in user
            m_fid = re.search(r'"family":"(f\d+)"', user)
            fid = m_fid.group(1) if m_fid else "f0"
            with lock:
                if has_b and not has_a:
                    if "renderDockStatus" in user or "formatDockLabel" in user:
                        state["saw_name"] = True
                    if "pierCode" in user:
                        state["saw_prop"] = True
                state["active"] -= 1
            if has_a:
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "renderDockStatus", "renames": {"x": "slotIndex", "o": "dockRecord"}}},
                        "property_names": {fid: "pierCode"},
                        "callee_hints": {"b": {"name": "formatDockLabel", "role": "formatter"}},
                        "type_names": {},
                    },
                    "tokens": 40,
                    "prompt_tokens": 40,
                }]
            return [{
                "parsed": {
                    "units": {"b": {"restored_name": "formatDockLabel", "renames": {"r": "dockRecord", "y": "slotIndex"}}},
                    "property_names": {fid: "pierCode"},
                    "callee_hints": {},
                    "type_names": {},
                },
                "tokens": 40,
                "prompt_tokens": 40,
            }]

        r_wave = StructuralRestorer(
            StubClient(wave_handler),
            max_cluster_units=1,
            max_cluster_chars=2000,
            max_repairs=0,
            max_revisits=1,
            cluster_mode="rename_manifest",
        )
        wave_ctx = r_wave.recover_asset(wave_code, filename="wave.js")
        self.assertGreaterEqual(len(wave_ctx["clusters"]), 2)
        self.assertLessEqual(len(wave_ctx["clusters"]), 4)
        self.assertEqual(state["max_w1"], 1)
        self.assertTrue(state["saw_name"])
        self.assertTrue(state["saw_prop"])

        # 3) Cross-cluster top_down_refine fires when known_prop_names populated across clusters (even 1 prop).
        td_code = "\n".join([
            f'function a(x) {{ {_pad_body("ta")} return b(x) + ":" + x.k; }}',
            f'function b(r) {{ {_pad_body("tb")} const rec = {{ k: "BERTH-9" }}; document.getElementById("out").textContent = rec.k; return r ? r.k : rec.k; }}',
            'document.getElementById("go").addEventListener("click", () => a({ k: "BERTH-9" }));',
        ])
        td_seen = {"refined": False}

        def td_handler(kw):
            user = next((m["content"] for m in kw["messages"] if m.get("role") == "user"), "")
            has_a = "### Unit `td.js::a@" in user
            m_fid = re.search(r'"family":"(f\d+)"', user)
            fid = m_fid.group(1) if m_fid else "f0"
            if has_a and "top_down_refine" in user and "berthCode" in user:
                td_seen["refined"] = True
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "loadBerthRecord", "renames": {"x": "berthEntry"}}},
                        "property_names": {}, "callee_hints": {}, "type_names": {},
                    },
                    "tokens": 40, "prompt_tokens": 40,
                }]
            if has_a:
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "helper", "renames": {"x": "arg"}}},
                        "property_names": {}, "callee_hints": {}, "type_names": {},
                    },
                    "tokens": 40, "prompt_tokens": 40,
                }]
            return [{
                "parsed": {
                    "units": {"b": {"restored_name": "renderBerthCode", "renames": {"r": "entry", "rec": "berth"}}},
                    "property_names": {fid: "berthCode"},
                    "callee_hints": {}, "type_names": {},
                },
                "tokens": 40, "prompt_tokens": 40,
            }]

        r_td = StructuralRestorer(
            StubClient(td_handler),
            max_cluster_units=1,
            max_cluster_chars=2000,
            max_repairs=0,
            max_revisits=1,
            cluster_mode="rename_manifest",
        )
        td_res = r_td.restore_asset(td_code, filename="td.js")
        self.assertTrue(td_res["ok"])
        self.assertTrue(td_seen["refined"])
        self.assertIn("function loadBerthRecord(", td_res["code"])

        # 4) Intra-cluster duplicate & still-minified (<=2-char) property repair.
        dup_code = "\n".join([
            "function a(x, y) {",
            '  const inv = { p: x + "USD", q: y + 10 };',
            '  return inv.p + ":" + inv.q;',
            "}",
            'console.log(a("100", 5));',
        ])
        dup_prompts: list[str] = []

        def dup_handler(kw):
            first_u = next((m["content"] for m in kw["messages"] if m.get("role") == "user"), "")
            last_u = kw["messages"][-1]["content"]
            dup_prompts.append(last_u)
            fids = dict(re.findall(r'"family":"(f\d+)","key":"([pq])"', first_u))
            fid_p = next((f for f, k in fids.items() if k == "p"), "f0")
            fid_q = next((f for f, k in fids.items() if k == "q"), "f1")
            if len(dup_prompts) == 1:
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "formatInvoice", "renames": {"x": "currencyText", "y": "baseFee", "inv": "invoice"}}},
                        "property_names": {fid_p: "invoiceField", fid_q: "invoiceField"},
                        "callee_hints": {}, "type_names": {},
                    },
                    "tokens": 50, "prompt_tokens": 50,
                }]
            return [{
                "parsed": {
                    "units": {"a": {"restored_name": "formatInvoice", "renames": {"x": "currencyText", "y": "baseFee", "inv": "invoice"}}},
                    "property_names": {fid_p: "currencyLabel", fid_q: "totalAmount"},
                    "callee_hints": {}, "type_names": {},
                },
                "tokens": 50, "prompt_tokens": 50,
            }]

        r_dup = StructuralRestorer(StubClient(dup_handler), max_repairs=1, max_revisits=1, cluster_mode="rename_manifest")
        dup_res = r_dup.restore_asset(dup_code, filename="dup_props.js")
        self.assertTrue(dup_res["ok"])
        self.assertEqual(len(dup_prompts), 2)
        self.assertIn("duplicates property family", dup_prompts[1])
        self.assertIn("currencyLabel", dup_res["code"])
        self.assertIn("totalAmount", dup_res["code"])

        short_prompts: list[str] = []

        def short_handler(kw):
            first_u = next((m["content"] for m in kw["messages"] if m.get("role") == "user"), "")
            last_u = kw["messages"][-1]["content"]
            short_prompts.append(last_u)
            fids = dict(re.findall(r'"family":"(f\d+)","key":"([pq])"', first_u))
            fid_p = next((f for f, k in fids.items() if k == "p"), "f0")
            fid_q = next((f for f, k in fids.items() if k == "q"), "f1")
            if len(short_prompts) == 1:
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "formatInvoice", "renames": {"x": "currencyText", "y": "baseFee", "inv": "invoice"}}},
                        "property_names": {fid_p: "iv", fid_q: "totalAmount"},
                        "callee_hints": {}, "type_names": {},
                    },
                    "tokens": 50, "prompt_tokens": 50,
                }]
            return [{
                "parsed": {
                    "units": {"a": {"restored_name": "formatInvoice", "renames": {"x": "currencyText", "y": "baseFee", "inv": "invoice"}}},
                    "property_names": {fid_p: "currencyLabel", fid_q: "totalAmount"},
                    "callee_hints": {}, "type_names": {},
                },
                "tokens": 50, "prompt_tokens": 50,
            }]

        r_short = StructuralRestorer(StubClient(short_handler), max_repairs=1, max_revisits=1, cluster_mode="rename_manifest")
        short_res = r_short.restore_asset(dup_code, filename="short_props.js")
        self.assertTrue(short_res["ok"])
        self.assertEqual(len(short_prompts), 2)
        self.assertIn("### Still-Minified Property Names", short_prompts[1])
        self.assertIn("currencyLabel", short_res["code"])
        self.assertIn("totalAmount", short_res["code"])

        # 5) Grounded (object-literal + DOM) cluster beats ungrounded 5-site bare reader.
        ground_code = "\n".join([
            f'function a() {{ {_pad_body("ga")} const rec = {{ k: "PIER-A4" }}; document.getElementById("pier").textContent = rec.k; return b(rec); }}',
            f'function b(r) {{ {_pad_body("gb")} return r.k + "|" + r.k + "|" + r.k + "|" + r.k + "|" + r.k; }}',
            "console.log(a());",
        ])

        def ground_handler(kw):
            user = next((m["content"] for m in kw["messages"] if m.get("role") == "user"), "")
            m_fid = re.search(r'"family":"(f\d+)"', user)
            fid = m_fid.group(1) if m_fid else "f0"
            if "### Unit `ground.js::a@" in user:
                return [{
                    "parsed": {
                        "units": {"a": {"restored_name": "showPierAssignment", "renames": {"rec": "berth"}}},
                        "property_names": {fid: "pierCode"},
                        "callee_hints": {}, "type_names": {},
                    },
                    "tokens": 40, "prompt_tokens": 40,
                }]
            return [{
                "parsed": {
                    "units": {"b": {"restored_name": "repeatValue", "renames": {"r": "entry"}}},
                    "property_names": {fid: "bareReadGuess"},
                    "callee_hints": {}, "type_names": {},
                },
                "tokens": 40, "prompt_tokens": 40,
            }]

        r_ground = StructuralRestorer(
            StubClient(ground_handler),
            max_cluster_units=1,
            max_cluster_chars=2000,
            max_repairs=0,
            max_revisits=1,
            cluster_mode="rename_manifest",
        )
        ground_res = r_ground.restore_asset(ground_code, filename="ground.js")
        self.assertTrue(ground_res["ok"])
        self.assertIn("pierCode", ground_res["code"])
        self.assertNotIn("bareReadGuess", ground_res["code"])

    def test_idiomatic_short_binding_repair_hygiene_and_parity(self):
        from map_service import MapService
        from structural_restorer import is_idiomatic_short_binding

        # 1. Pure predicate checks + Python/Node parity
        cases = [
            # Real minified bindings MUST NOT be exempted
            ("e", {"id": "e", "hint": "e.target"}, {"renames": {"e": "e"}}, ["e"], False),
            ("t", {"id": "t", "hint": "t + 1"}, {"renames": {"t": "t"}}, ["t"], False),
            ("r", {"id": "r", "hint": "r.length"}, {"code": "function f(r){return r.length;}"}, ["r"], False),
            ("i_1", {"id": "i_1", "hint": "i_1 = 0"}, {"renames": {"i_1": "i_1"}}, ["i_1"], False),
            # Terser-mangled `i` / `n` used as objects MUST NOT be exempted unless explicitly kept in manifest
            ("i", {"id": "i", "hint": "i.appendChild(node)"}, {"code": "function f(i){i.appendChild(node);}"}, ["i"], False),
            ("n", {"id": "n", "hint": "n.title"}, {"code": "function f(n){return n.title;}"}, ["n"], False),
            # Explicit keep in rename_manifest exempts idiomatic bindings
            ("i", {"id": "i", "hint": "i.title"}, {"renames": {"i": "i"}}, ["i"], True),
            ("n", {"id": "n", "hint": "n + 1"}, {"renames": {"n": "n"}}, ["n"], True),
            # Standard loop / coord / count / 2-char idiomatic bindings are exempted
            ("i", {"id": "i", "hint": "i = 0"}, {"code": "function f(arr){for(let i=0;i<arr.length;i++) arr[i]=0;}"}, ["arr", "i"], True),
            ("j", {"id": "j", "hint": "j++"}, {"code": "function f(){let j=0;j++;}"}, ["j"], True),
            ("x", {"id": "x", "hint": "Math.hypot(x, y)"}, {"code": "function dist(x,y){return Math.hypot(x,y);}"}, ["x", "y"], True),
            ("y", {"id": "y", "hint": "y * 2"}, {"code": "function dist(x,y){return x + y * 2;}"}, ["x", "y"], True),
            ("n", {"id": "n", "hint": "n <= 1"}, {"code": "function fact(n){return n<=1?1:n;}"}, ["n"], True),
            ("id", {"id": "id", "hint": "map.get(id)"}, {"renames": {"e": "entry"}}, ["id", "e"], True),
            ("el", {"id": "el", "hint": "el.textContent"}, {"renames": {}}, ["el"], True),
            ("dx", {"id": "dx", "hint": "x + dx"}, {"renames": {}}, ["dx"], True),
            # Giant >20-binding Terser scope does NOT blindly exempt omitted 2-char names unless kept
            ("el", {"id": "el", "hint": "el.foo"}, {"renames": {"a0": "alpha"}}, [f"a{k}" for k in range(20)] + ["el"], False),
            ("el", {"id": "el", "hint": "el.foo"}, {"renames": {"el": "el"}}, [f"a{k}" for k in range(20)] + ["el"], True),
        ]
        py_results = [
            is_idiomatic_short_binding(bid, b, cand, unit_binding_ids=set(uids))
            for bid, b, cand, uids, _exp in cases
        ]
        expected = [exp for *_rest, exp in cases]
        self.assertEqual(py_results, expected)

        node_script = """
        import { isIdiomaticShortBinding } from './src/structural_restorer.mjs';
        const cases = JSON.parse(process.argv[1]);
        const out = cases.map(([bid, b, cand, uids]) => isIdiomaticShortBinding(bid, b, cand, { unitBindingIds: new Set(uids) }));
        process.stdout.write(JSON.stringify(out));
        """
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, json.dumps([[bid, b, cand, uids] for bid, b, cand, uids, _ in cases])],
            cwd=str(SERVICE_DIR),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(py_results, json.loads(proc.stdout))

        # 2. End-to-end: keeping idiomatic loop/coord/id bindings causes ZERO Pass-2 repair calls,
        # while omitting a real minified binding (`e`) still triggers Pass-2 repair!
        code_idiomatic = "function a(e, x, y) { let total = 0; for (let i = 0; i < e.length; i++) { total += e[i] + x + y; } return total; }\nconsole.log(a([1, 2], 3, 4));\n"
        c_keep = StubClient(lambda kw: [{
            "parsed": {"units": {"a": {"restored_name": "sumOffset", "renames": {"e": "values", "x": "x", "y": "y", "i": "i"}}}},
            "tokens": 20, "prompt_tokens": 20,
        }])
        r_keep = StructuralRestorer(c_keep, max_repairs=1, max_revisits=1, cluster_mode="rename_manifest")
        res_keep = r_keep.restore_asset(code_idiomatic, filename="idiomatic.js")
        self.assertTrue(res_keep["ok"])
        self.assertEqual(len(c_keep.calls), 1, "idiomatic x/y/i must not trigger wasteful Pass-2 repair")
        self.assertEqual(res_keep["stats"]["repair_calls"], 0)

        # Now omit real minified `e` -> MUST trigger Pass-2 repair!
        miss_calls = 0

        def miss_e_handler(kw):
            nonlocal miss_calls
            miss_calls += 1
            if miss_calls == 1:
                return [{"parsed": {"units": {"a": {"restored_name": "sumOffset", "renames": {"x": "x", "y": "y", "i": "i"}}}}, "tokens": 20, "prompt_tokens": 20}]
            return [{"parsed": {"units": {"a": {"restored_name": "sumOffset", "renames": {"e": "values", "x": "x", "y": "y", "i": "i"}}}}, "tokens": 20, "prompt_tokens": 20}]

        r_miss = StructuralRestorer(StubClient(miss_e_handler), max_repairs=1, max_revisits=1, cluster_mode="rename_manifest")
        res_miss = r_miss.restore_asset(code_idiomatic, filename="miss_e.js")
        self.assertTrue(res_miss["ok"])
        self.assertEqual(miss_calls, 2, "real minified binding `e` must still trigger Pass-2 repair")
        self.assertEqual(res_miss["stats"]["repair_calls"], 1)
        self.assertIn("values", res_miss["code"])

        # 3. MapService respects SOURCEMEDIC_CLUSTER_MODE when cluster_mode is not pinned
        with mock.patch.dict(os.environ, {"SOURCEMEDIC_CLUSTER_MODE": "rename_manifest"}):
            ms_env = MapService(get_client=lambda: None)
            self.assertEqual(ms_env.cluster_mode, "rename_manifest")
            ms_pin = MapService(get_client=lambda: None, cluster_mode="rewrite")
            self.assertEqual(ms_pin.cluster_mode, "rewrite")


if __name__ == "__main__":
    unittest.main()
