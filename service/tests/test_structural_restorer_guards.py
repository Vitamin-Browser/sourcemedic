"""Tests for webpack runtime `tested`-tier guard and `SOURCEMEDIC_HARD_CLUSTER_SAMPLES`."""
from __future__ import annotations

import json
import os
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
        payload = {
            "webpack_cases": [{"name": n, "code": c} for n, c, _ in WEBPACK_GUARD_CASES],
            "cluster_cases": [
                {"name": "simple", "pack": SIMPLE_PACK, "deobfuscated": False},
                {"name": "simple_deobf", "pack": SIMPLE_PACK, "deobfuscated": True},
                {"name": "hex_obf", "pack": HEX_OBF_PACK, "deobfuscated": False},
                {"name": "cff", "pack": CFF_PACK, "deobfuscated": False},
                {"name": "high_density", "pack": HIGH_DENSITY_PACK, "deobfuscated": False},
                {"name": "jsconfuser", "pack": JSCONFUSER_PACK, "deobfuscated": False},
            ],
        }
        node_script = """
        import { isWebpackRuntimeOrExportGetter, isHardOrObfuscatedCluster, clusterSampleCount } from './src/structural_restorer.mjs';
        const data = JSON.parse(process.argv[1]);
        const out = {
          webpack: Object.fromEntries(data.webpack_cases.map((c) => [c.name, isWebpackRuntimeOrExportGetter(c.code)])),
          hard: Object.fromEntries(data.cluster_cases.map((c) => [c.name, isHardOrObfuscatedCluster(c.pack, { deobfuscated: c.deobfuscated })])),
          samples: Object.fromEntries(data.cluster_cases.map((c) => [c.name, clusterSampleCount(c.pack, { deobfuscated: c.deobfuscated, consensusN: 1, hardClusterSamples: 3 })])),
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
        py_out = {
            "webpack": {c["name"]: is_webpack_runtime_or_export_getter(c["code"]) for c in payload["webpack_cases"]},
            "hard": {c["name"]: is_hard_or_obfuscated_cluster(c["pack"], deobfuscated=c["deobfuscated"]) for c in payload["cluster_cases"]},
            "samples": {c["name"]: cluster_sample_count(c["pack"], deobfuscated=c["deobfuscated"], consensus_n=1, hard_cluster_samples=3) for c in payload["cluster_cases"]},
        }
        self.assertEqual(py_out, node_out)


if __name__ == "__main__":
    unittest.main()
