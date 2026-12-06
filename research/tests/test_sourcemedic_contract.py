"""Standalone acceptance tests: real Babel/Z3, a local inference double, no paid requests."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "scripts")]
from csp_refinement_harness import CSPRefinementHarness
from model_release import resolve_athelas_checkpoint
from node_rpc_pool import get_rpc_pool
import deminify
import sliverback_model_server as server
import heal_service
from heal_service import HealService
from train_rl_grpo_manifest import _score_wasm_rollout


class Client:
    backend = "vllm"

    def __init__(self, manifest=None):
        self.manifest = manifest or {"virtualPath": "src/named.js", "bindings": {"s0:a": "value"}}
        self.calls = 0

    def sample_manifest(self, **kwargs):
        self.calls += 1
        return [{"manifest": self.manifest, "json_ok": True, "confidences": {}, "tokens": 1}
                for _ in range(kwargs.get("num_samples", 1))]

    def close(self):
        pass


BUNDLE = """(()=>{var modules={
1:function(module){const a=1;module.exports=a;},
2:function(module){const a=2;console.log(a);module.exports=a;}
};function require(id){const module={exports:{}};modules[id](module,module.exports,require);return module.exports;}require(1);require(2);})();"""


class Contracts(unittest.TestCase):
    def runtime(self, client):
        runtime = server.ModelServerRuntime(server.parse_args(["--mock-mode", "--athelas-only"]))
        runtime.heal_service = HealService(get_client=lambda: client, provenance={"backend": "vllm"})
        return runtime

    def test_pinned_release_and_explicit_base(self):
        expected = json.loads((ROOT / "config/release_manifest.json").read_text())["checkpoints"]["athelas-26b"]
        self.assertEqual(resolve_athelas_checkpoint(), expected)
        self.assertEqual(resolve_athelas_checkpoint("tinker://explicit"), "tinker://explicit")
        self.assertEqual(resolve_athelas_checkpoint(allow_base_model=True), "")
        with self.assertRaises(ValueError):
            resolve_athelas_checkpoint(release_manifest="/nonexistent-release.json")

    def test_failed_static_verification_rejects_candidate(self):
        code = "const a={h:1};const b=Object.assign({},a);console.log(a.h,b.h);"
        rpc = get_rpc_pool()
        ext = rpc.call("extract-js", {"code": code, "closure_mode": True, "min_prop_refs": 1})
        client = Client({"virtualPath": "src/value.js", "prop_renames": {"h": "value"}})
        harness = CSPRefinementHarness(client, auto_escalate=False, max_csp_rounds=0,
                                       refine_low_conf=False, allow_retrace=False)
        result = harness.run_module_or_page(code, is_js_only=True, pre_extracted=ext)
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "rejected")
        self.assertEqual(result["code"], code)
        self.assertEqual(result["manifest"], {})
        self.assertEqual(result["sourcemaps"], [])
        self.assertFalse(result["stats"]["formal_certificate"]["formally_equivalent"])

    def test_cli_writes_nothing_on_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "output"
            target.mkdir()
            (target / "keep").write_text("existing")
            with patch.object(deminify, "_deminify_unbundle_repo_staged", side_effect=RuntimeError("rejected")):
                with self.assertRaises(RuntimeError):
                    deminify.deminify_unbundle_repo("const a=1", out_dir=target)
            self.assertEqual([p.name for p in target.iterdir()], ["keep"])

    def test_api_checks_html_even_without_repairs(self):
        response = self.runtime(Client()).handle_heal({"html": "<html><script>const a=1;console.log(a)</script></html>", "use_csp": False})
        self.assertTrue(response["ok"], response)
        self.assertEqual(response["verification"]["static_rename_checks"], "passed")
        self.assertIn("sourcemaps", response)

    def test_exported_function_probes_reach_the_verifier(self):
        client = Client({"virtualPath": "src/add.js", "bindings": {"s0:a": "increment", "s1:b": "amount"}})
        response = self.runtime(client).handle_heal({"code": "function a(b){return b+1}module.exports=a",
            "use_csp": False, "verify_parity": True,
            "function_probes": [{"target": "module.exports", "args": [4]}]})
        self.assertTrue(response["ok"], response)
        self.assertEqual(response["verification"]["runtime_parity"], "passed")

    def test_reflection_rewrite_reaches_cli_and_api(self):
        code = 'function a( b ){return b+1}console.log(a.name,a.toString(),a(4));'
        client = Client({"virtualPath": "src/add.js", "bindings": {"s0:a": "increment", "s1:b": "amount"}})
        response = self.runtime(client).handle_heal({"code": code, "use_csp": False, "rewrite_reflection": True})
        self.assertTrue(response["ok"], response)
        self.assertIn("function increment", response["code"])
        self.assertEqual(response["reflection_original_runtime"]["status"], "passed")
        self.assertEqual(response["static_verification_input"], "reflection_prepared_code")
        self.assertTrue(response["sourcemaps"])
        output, _, maps, stats = deminify.deminify_manifest(code, is_js_only=True, client=client,
            temperature=0, max_tokens=1024, repair_collisions=False, allow_retrace=False, rewrite_reflection=True)
        self.assertIn("function increment", output)
        self.assertTrue(maps)
        self.assertTrue(stats["reflection_runtime_verified"])
        self.assertIn("Original runtime agreement: passed", deminify.format_sourcemedic_report({"ok": True, "stats": stats}))

    def test_reflection_rewrite_requires_successful_original_runtime(self):
        client = Client({"virtualPath": "src/add.js", "bindings": {"s0:a": "increment"}})
        response = self.runtime(client).handle_heal({"code": 'function a(){}console.log(a.name);throw Error("broken");',
            "use_csp": False, "rewrite_reflection": True})
        self.assertFalse(response["ok"], response)
        self.assertEqual(response["reflection_original_runtime"]["status"], "excluded")
        self.assertNotIn("code", response)
        self.assertNotIn("manifest", response)
        with patch.object(heal_service, "UNBUNDLE_THRESHOLD_CHARS", 1):
            response = self.runtime(client).handle_heal({"code": 'function a(){}console.log(a.name)', "rewrite_reflection": True})
        self.assertEqual(response["error"], "reflection_rewrite_requires_single_js_module_or_browser_workspace")

    def test_api_complete_bundle_and_scoped_manifests(self):
        with patch.object(heal_service, "UNBUNDLE_THRESHOLD_CHARS", 100):
            response = self.runtime(Client()).handle_heal({"code": BUNDLE, "use_csp": False})
        self.assertTrue(response["ok"], response)
        self.assertTrue(response["complete"])
        self.assertEqual(response["verification"]["rebundle"], "passed")
        self.assertFalse(response["truncated_segments"])
        self.assertEqual(len(response["modules"]), 2)
        self.assertNotIn("manifest", response)
        self.assertEqual(len(response["manifests_by_module"]), 2)
        for manifest in response["manifests_by_module"].values():
            self.assertEqual(manifest["bindings"]["s0:a"], "value")
        self.assertTrue(get_rpc_pool().call("extract-js", {"code": response["code"], "deobfuscate": False})["ok"])
        # One map for the shipped bundle, with every recovered module as a source.
        self.assertEqual(response["verification"]["source_map"], "passed", response.get("source_map_report"))
        self.assertEqual(sorted(response["source_map"]["sources"]), sorted(m["virtualPath"] for m in response["modules"]))
        self.assertGreater(response["source_map_report"]["coverage"], 0.5)
        self.assertTrue(all(m["sourcemap"] for m in response["modules"]))
        with patch.object(heal_service, "UNBUNDLE_THRESHOLD_CHARS", 100):
            response = self.runtime(Client()).handle_heal({"code": BUNDLE, "use_csp": False, "manifest_only": True})
        self.assertTrue(response["ok"], response)
        self.assertNotIn("code", response)
        self.assertTrue(all("code" not in m for m in response["modules"]))

    def test_bundle_budget_rejects_before_model_sampling(self):
        client = Client()
        with patch.object(heal_service, "UNBUNDLE_THRESHOLD_CHARS", 100):
            response = self.runtime(client).handle_heal({"code": BUNDLE, "max_segments": 1})
        self.assertFalse(response["ok"], response)
        self.assertFalse(response["complete"])
        self.assertEqual(response["error"], "bundle_budget_exceeded")
        self.assertEqual(client.calls, 0)
        for key in ("code", "manifest", "modules"):
            self.assertNotIn(key, response)

    def test_athelas_only_health_and_mock_disclosure(self):
        runtime = server.ModelServerRuntime(server.parse_args(["--mock-mode", "--athelas-only"]))
        self.assertEqual(set(runtime.health_payload()["models"]), {"athelas-26b"})
        response = runtime.handle_heal({"code": "const a=1"})
        self.assertEqual(response["status"], "mock")
        self.assertEqual(response["verification"]["static_rename_checks"], "not_run")

    def test_wasm_lift_requires_vectors_before_inference(self):
        proc = subprocess.run([sys.executable, str(ROOT / "scripts/deminify.py"), "--wasm", "missing.wasm",
            "--experimental-wasm-lift"], capture_output=True, text=True, timeout=10)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("requires --wasm and --wasm-test-specs", proc.stderr)

    def test_http_rejection_and_disabled_routes(self):
        runtime = self.runtime(Client())
        httpd = server.ReusableThreadingHTTPServer(("127.0.0.1", 0), server.make_handler_class(runtime))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            for route, status in (("heal", 422), ("plan", 404)):
                request = urllib.request.Request(f"http://127.0.0.1:{httpd.server_port}/v1/{route}",
                    data=json.dumps({"code": "const ???"}).encode(), headers={"Content-Type": "application/json"})
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    urllib.request.urlopen(request, timeout=10)
                self.assertEqual(caught.exception.code, status)
                response = json.loads(caught.exception.read())
                caught.exception.close()
                self.assertFalse(response["ok"])
                self.assertNotIn("code", response)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=3)

    def test_wasm_cli_checks_actual_lift_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            wat, wasm, vectors, output, manifest = [root / name for name in ("add.wat", "add.wasm", "vectors.json", "lift.js", "manifest.json")]
            wat.write_text('(module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))')
            subprocess.run(["wat2wasm", str(wat), "-o", str(wasm)], check=True)
            vectors.write_text(json.dumps([{"exportName": "add", "args": [3, 4]}]))
            output.write_text("previous output")
            manifest.write_text("previous manifest")
            args = ["deminify", "--backend", "vllm", "--wasm", str(wasm), "--experimental-wasm-lift",
                    "--wasm-test-specs", str(vectors), "--output", str(output), "--manifest-out", str(manifest)]
            wrong = Client({"lifted_js": "export function add(a,b){return a-b}"})
            with patch.object(sys, "argv", args), patch.object(deminify, "UnifiedManifestClient", return_value=wrong):
                with self.assertRaisesRegex(RuntimeError, "wasm_lift_verification_failed"):
                    deminify.main()
            self.assertEqual(output.read_text(), "previous output")
            self.assertEqual(manifest.read_text(), "previous manifest")
            good = Client({"lifted_js": "export function add(a,b){return a+b|0}"})
            with patch.object(sys, "argv", args), patch.object(deminify, "UnifiedManifestClient", return_value=good):
                self.assertEqual(deminify.main(), 0)
            self.assertTrue(json.loads(manifest.read_text())["verification"]["ok"])

    def test_wasm_reward_has_no_syntax_only_credit(self):
        score = _score_wasm_rollout({"lifted_js": "export function add(a,b){return a-b}", "functions": {}},
                                   True, {"wasm_mode": "lift", "gt_manifest": {}})
        self.assertEqual(score["reward"], 0)


if __name__ == "__main__":
    unittest.main()
