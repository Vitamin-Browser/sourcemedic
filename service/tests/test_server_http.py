"""HTTP contract of the standalone SourceMedic service (`/v1/health`, `/v1/map`, `/metrics`)."""
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import server  # noqa: E402
from map_service import BadRequestError, MapService, PayloadTooLargeError, decode_http_screenshot, inline_scripts  # noqa: E402


class HttpHarness:
    def start(self, *argv, **env):
        with patch.dict("os.environ", env):
            runtime = server.ModelServerRuntime(server.parse_args(["--mock-mode", "--no-default-index", "--port", "0", *argv]))
            handler = server.make_handler_class(runtime)
        runtime.isolation = {"available": False, "error": "test"}
        httpd = server.ReusableThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return runtime, f"http://127.0.0.1:{httpd.server_address[1]}"

    def call(self, url, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                return response.status, response.headers, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read().decode()


class ServerHttpTests(HttpHarness, unittest.TestCase):
    def test_health_reports_service_capabilities_and_request_id(self):
        _, url = self.start()
        status, headers, text = self.call(url + "/v1/health", headers={"X-Request-ID": "abc-123"})
        body = json.loads(text)
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Request-ID"], "abc-123")
        self.assertEqual(body["service"], "sourcemedic")
        self.assertIn("athelas-26b", body["models"])
        self.assertIs(body["capabilities"]["runtime_isolation"], False)
        status, headers, _ = self.call(url + "/v1/health", headers={"X-Request-ID": "bad id\x7f"})
        self.assertRegex(headers["X-Request-ID"], r"^[0-9a-f]{32}$")

    def test_legacy_and_manifest_heal_routes_are_gone(self):
        _, url = self.start()
        for path in ("/v1/heal", "/v1/plan", "/v1/eval-batch", "/v1/chat/completions"):
            self.assertEqual(self.call(url + path, {"code": "x"})[0], 404, path)

    def test_map_input_validation(self):
        _, url = self.start()
        status, _, text = self.call(url + "/v1/map", {"code": "function a(b){return b}"})
        self.assertEqual((status, json.loads(text)["origin"]), (200, "normalized"))
        for body in (
            {"code": 1},
            {"code": "x", "verify_parity": "yes"},
            {"code": "x", "max_cluster_units": 1.5},
            {"code": "x", "function_probes": [{"target": "f"}]},
            {"code": "x", "manifest_only": True},
            {"code": "x", "use_csp": False},
        ):
            self.assertEqual(self.call(url + "/v1/map", body)[0], 400, body)

    def test_an_open_loopback_service_refuses_posts_from_other_sites(self):
        with tempfile.TemporaryDirectory() as directory:
            _, url = self.start("--serve-index", directory)
            body = {"code": "function a(b){return b}"}
            for origin in ("https://evil.example", "null"):
                headers = {"Origin": origin, "Content-Type": "text/plain"}
                self.assertEqual(self.call(url + "/v1/map", body, headers)[0], 403, origin)
                self.assertEqual(self.call(url + "/v1/index/publish", {"namespace": "team", "entries": []}, headers)[0], 403, origin)
            self.assertEqual(self.call(url + "/v1/map", body, {"Origin": "http://localhost:5173"})[0], 200)
            # `Public` is the file of `public` where file names ignore case.
            self.assertEqual(self.call(url + "/v1/index/publish", {"namespace": "Public", "entries": []})[0], 403)

    def test_a_source_map_that_is_not_an_object_is_rejected(self):
        _, url = self.start()
        for sourcemap in ("null", "[]", "3", "{"):
            status, _, text = self.call(url + "/v1/map", {"code": "var a=1", "sourcemap": sourcemap})
            self.assertEqual(status, 200, text)
            self.assertRegex(json.loads(text)["attempts"][0]["error"], r"^invalid_source_map: ")

    def test_inline_scripts_are_found_in_one_pass(self):
        started = time.monotonic()
        for tag in ("<script>", "<script "):
            self.assertEqual(inline_scripts(tag * 25_000), [])
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(inline_scripts('<script>a()</script><script src=x></script><SCRIPT type="module">b()</script >'),
                         [{"code": "a()", "filename": "inline-script-0.js"}, {"code": "b()", "filename": "inline-script-2.js"}])

    def test_authentication_from_sourcemedic_and_legacy_env(self):
        for env in ({"SOURCEMEDIC_API_KEY": "k1"}, {"SLIVERBACK_MODEL_API_KEY": "k1"}):
            _, url = self.start(**env)
            self.assertEqual(self.call(url + "/v1/map", {"code": "function a(){return 1}"})[0], 401)
            self.assertEqual(self.call(url + "/metrics")[0], 401)
            ok = {"Authorization": "Bearer k1"}
            self.assertEqual(self.call(url + "/v1/map", {"code": "function a(){return 1}"}, ok)[0], 200)
            self.assertEqual(self.call(url + "/metrics", headers=ok)[0], 200)

    def test_metrics_count_responses(self):
        _, url = self.start()
        self.call(url + "/v1/map", {"code": "function a(){return 1}"})
        self.call(url + "/v1/map", {"code": 1})
        status, headers, text = self.call(url + "/metrics")
        self.assertEqual(status, 200)
        self.assertIn("text/plain", headers["Content-Type"])
        self.assertIn('sourcemedic_http_responses_total{route="/v1/map",status="200"} 1', text)
        self.assertIn('sourcemedic_http_responses_total{route="/v1/map",status="400"} 1', text)
        self.assertIn("sourcemedic_runtime_isolation_available 0", text)

    def test_a_contributed_map_is_verified_statically(self):
        _, url = self.start(SOURCEMEDIC_API_KEY="k1")
        auth = {"Authorization": "Bearer k1"}
        shipped = "function a(b){return b+1}console.log(a(2));\n"
        request = {"code": shipped, "filename": "app.min.js"}
        recovered = "function addOne(amount) {\n  return amount + 1;\n}\nconsole.log(addOne(2));"
        # A heal as a contributor's SourceMedic builds it: the recovered program and a map from the shipped code.
        script = ("import { buildShippedMap } from './src/source_map_tools.mjs';"
                  "const [s, r] = JSON.parse(process.argv[1]);"
                  "process.stdout.write(JSON.stringify(buildShippedMap({ shipped: s, file: 'app.min.js', modules: [{ path: 'src/app.js', code: r }] }).map));")
        source_map = json.loads(subprocess.run(["node", "--input-type=module", "-e", script, json.dumps([shipped, recovered])],
                                               cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, check=True).stdout)
        response = {"schema_version": "sourcemedic.map.v1", "filename": "app.min.js", "model": "athelas-26b", "ok": True,
                    "origin": "recovered", "source_map": source_map}
        self.assertEqual(self.call(url + "/v1/map/verify", {"request": request, "response": response})[0], 401)
        status, _, text = self.call(url + "/v1/map/verify", {"request": request, "response": response}, auth)
        body = json.loads(text)
        self.assertEqual((status, body["ok"], body["verified"]), (200, True, True), body.get("reasons"))
        self.assertEqual(body["response"]["source_map"]["sourcesContent"], [recovered])
        tampered = dict(response, source_map=dict(source_map, sourcesContent=[recovered.replace("+ 1", "- 1")]))
        status, _, text = self.call(url + "/v1/map/verify", {"request": request, "response": tampered}, auth)
        body = json.loads(text)
        self.assertEqual((status, body["ok"], body["verified"], "response" in body), (200, True, False, False))
        self.assertTrue(body["reasons"])
        for bad, error in (
            ({"request": request}, "response is required"), ({"request": "x", "response": response}, "request must be a JSON object"),
            ({"request": {"code": 1}, "response": response}, "request: code must be a nonempty string"),
            ({"request": request, "response": response, "x": 1}, "unknown verify field: x"),
        ):
            status, _, text = self.call(url + "/v1/map/verify", bad, auth)
            self.assertEqual((status, json.loads(text)), (400, {"ok": False, "error": error}), bad)

    def test_draining_rejects_new_work(self):
        runtime, url = self.start()
        runtime.draining = True
        status, _, text = self.call(url + "/v1/map", {"code": "function a(){return 1}"})
        self.assertEqual((status, json.loads(text)["error"]), (503, "server_draining"))

    def test_hosted_index_lookup_and_publish_by_namespace(self):
        import subprocess
        import tempfile
        directory = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, directory, True)
        _, url = self.start("--serve-index", directory)
        fp = json.loads(subprocess.run(
            ["node", "--input-type=module", "-e",
             "import {fingerprint} from './src/unit_fingerprint.mjs'; process.stdout.write(JSON.stringify(fingerprint('function a(b){return b*2}')))"],
            cwd=Path(__file__).resolve().parents[1], check=True, capture_output=True, text=True).stdout)
        entry = {"fp": fp, "code": "function double(value){return value*2}", "origin": "cache"}
        status, _, text = self.call(url + "/v1/index/publish", {"namespace": "public", "entries": [entry]})
        self.assertEqual(status, 403, text)
        self.assertEqual(self.call(url + "/v1/index/publish", {"namespace": "../x", "entries": [entry]})[0], 400)
        status, _, text = self.call(url + "/v1/index/publish", {"namespace": "tenant-1", "entries": [entry, {"fp": {"v": 0}, "code": "x"}]})
        self.assertEqual((status, json.loads(text)["added"]), (200, 1))
        status, _, text = self.call(url + "/v1/index/lookup", {"fingerprints": [fp], "namespaces": ["public", "tenant-1"]})
        hit = json.loads(text)["results"][0][0]
        self.assertEqual((status, hit["level"], hit["code"]), (200, "exact", entry["code"]))
        self.assertEqual(json.loads(self.call(url + "/v1/index/lookup", {"fingerprints": [fp]})[2])["results"], [[]])
        health = json.loads(self.call(url + "/v1/health")[2])
        self.assertIs(health["capabilities"]["index_hosting"], True)
        # Files of indexed packages, by key, from the namespaces asked for.
        source = "export function double(value) {\n  return value * 2;\n}\n"
        with open(Path(directory) / "public.jsonl", "w") as f:
            f.write(json.dumps({"file": {"package": "dbl", "version": "1.0.0", "path": "src/index.js", "source": source}}) + "\n")
        status, _, text = self.call(url + "/v1/index/files", {"keys": ["dbl@1.0.0/src/index.js", "dbl@9/none.js"]})
        self.assertEqual((status, json.loads(text)["files"]), (200, {"dbl@1.0.0/src/index.js": source}))
        self.assertEqual(self.call(url + "/v1/index/files", {"keys": "dbl@1.0.0/src/index.js"})[0], 400)
        # A map request reads the namespaces it names and publishes to a writable one only.
        service = MapService(get_client=lambda: None, index_dir=directory)
        specs = service.indexes_for({"index": {"namespaces": ["public", "tenant-1", "absent"], "publish": "tenant-2"}})
        self.assertEqual([(Path(x["path"]).name, x["publish"]) for x in specs],
                         [("public.jsonl", False), ("tenant-1.jsonl", False), ("tenant-2.jsonl", True)])
        with self.assertRaises(BadRequestError):
            service.indexes_for({"index": {"namespaces": [], "publish": "public"}})
        self.assertEqual(MapService(get_client=lambda: None).indexes_for({"index": {"namespaces": ["public"]}}), [])

    def test_isolation_failure_rejects_parity_before_inference(self):
        service = MapService(get_client=lambda: None, isolation={"available": False, "error": "bwrap missing"})
        out = service.map_asset({"code": "function a(){return 1}", "mode": "recovered", "verify_parity": True})
        self.assertEqual(out["error"], "runtime_isolation_unavailable: bwrap missing")


class RequestSizeTests(HttpHarness, unittest.TestCase):
    """Only catastrophically large input is refused, and then loudly; a whole page is one request."""

    def test_a_page_with_many_scripts_is_mapped_in_one_request(self):
        _, url = self.start()
        assets = [{"code": f"function f{i}(a){{return a+{i}}}", "filename": f"chunk-{i}.js"} for i in range(100)]
        status, _, text = self.call(url + "/v1/map", {"assets": assets, "page": {"html": "<p>"}})
        self.assertEqual(status, 200, text[:300])
        self.assertEqual(len(json.loads(text)["results"]), 100)

    def test_body_over_the_limit_gets_a_413_with_limit_size_and_remedy(self):
        _, url = self.start()
        with patch.object(server, "MAX_BODY_BYTES", 1 << 20):
            for _ in range(3):  # the refused body is drained, so the client reliably reads the 413
                status, _, text = self.call(url + "/v1/map", {"code": "x" * (8 << 20)})
                self.assertEqual(status, 413)
                body = json.loads(text)
                self.assertTrue(body["error"].startswith("payload_too_large: Request body of "))
                self.assertEqual(body["limit_bytes"], 1 << 20)
                self.assertGreater(body["actual_bytes"], 8 << 20)
                self.assertIn("SOURCEMEDIC_MAX_BODY_BYTES", body["remedy"])
        self.assertGreaterEqual(server.MAX_BODY_BYTES, 256 << 20)

    def test_large_screenshots_are_accepted_and_only_a_decompression_bomb_is_refused(self):
        import base64
        import io
        import os
        from PIL import Image

        buf = io.BytesIO()
        Image.frombytes("RGB", (1200, 900), os.urandom(1200 * 900 * 3)).save(buf, format="PNG")
        data_url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
        self.assertGreater(len(data_url), 2 << 20)  # over the old 1.5 MiB screenshot limit
        path = decode_http_screenshot({"screenshot_data_url": data_url})
        try:
            with Image.open(path) as im:
                self.assertLessEqual(im.size, (640, 400))
        finally:
            os.unlink(path)
        with patch.object(Image, "MAX_IMAGE_PIXELS", 1000):
            with self.assertRaises(PayloadTooLargeError) as caught:
                decode_http_screenshot({"screenshot_data_url": data_url})
        self.assertEqual(caught.exception.details()["limit_pixels"], 2000)
        self.assertIn("remedy", caught.exception.details())


class OpenApiParityTests(HttpHarness, unittest.TestCase):
    spec = json.loads((Path(__file__).resolve().parents[2] / "docs/openapi.json").read_text())

    def test_documented_paths_are_exactly_the_served_ones(self):
        self.assertEqual(set(self.spec["paths"]), {"/v1/health", "/v1/skeleton", "/v1/map", "/v1/map/verify", "/metrics", "/v1/index/lookup", "/v1/index/publish", "/v1/index/files"})

    def test_documented_field_types_match_server_validation(self):
        _, url = self.start()
        wrong = {"string": 7, "boolean": "yes", "integer": 1.5, "number": "nan", "object": [], "array": {}}
        props = self.spec["components"]["schemas"]["MapRequest"]["properties"]
        for name, schema in props.items():
            if name == "code":
                continue
            if "type" in schema:
                raw_types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
            else:
                raw_types = [
                    t
                    for alt in schema["oneOf"]
                    for t in (alt["type"] if isinstance(alt["type"], list) else [alt["type"]])
                ]
            types = set(raw_types)
            non_null = sorted(t for t in types if t != "null")
            # A value of a type the field does not accept (`sourcemap` takes an object or a string).
            value = wrong[non_null[0]] if len(non_null) == 1 and non_null[0] in wrong else next(v for k, v in {"number": 1.5, "boolean": True, "array": []}.items() if k not in types)
            body = {"code": "function a(){return 1}", name: value}
            self.assertEqual(self.call(url + "/v1/map", body)[0], 400, name)

    def test_health_has_every_documented_required_field(self):
        _, url = self.start()
        schema = self.spec["paths"]["/v1/health"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
        body = json.loads(self.call(url + "/v1/health")[2])
        for name in [*schema["required"], *schema["properties"]]:
            self.assertIn(name, body)


class IsolationSelfCheckTests(unittest.TestCase):
    def test_reports_a_boolean_and_detail(self):
        result = server.check_runtime_isolation()
        self.assertIn(result["available"], (True, False))
        self.assertTrue(result.get("node") if result["available"] else result.get("error"))


class ReleaseErgonomicsTests(unittest.TestCase):
    def test_backend_auto_resolution_and_model_release_helpers(self):
        from model_release import resolve_athelas_checkpoint, resolve_default_effort, resolve_hf_model

        self.assertEqual(resolve_hf_model(), "Vitamin-Browser/athelas-26b")
        self.assertEqual(resolve_default_effort(), 0.0)
        with patch.dict("os.environ", {"SOURCEMEDIC_CHECKPOINT": "tinker://custom/ckpt"}, clear=False):
            self.assertEqual(resolve_athelas_checkpoint(), "tinker://custom/ckpt")

        clean_env = {"TINKER_API_KEY": "", "GEMINI_API_KEY": "", "GOOGLE_API_KEY": "", "OPENAI_API_KEY": "", "SOURCEMEDIC_CHECKPOINT": "", "TINKER_CHECKPOINT": ""}
        with patch.dict("os.environ", clean_env, clear=False):
            self.assertEqual(server._resolve_backend("auto"), "openai_compat")
            self.assertEqual(server._resolve_backend("auto", base_url="http://127.0.0.1:8000"), "openai_compat")
            self.assertEqual(server._resolve_backend("auto", checkpoint="tinker://x"), "tinker")
            self.assertEqual(server._resolve_backend("openai_compat"), "openai_compat")
            with self.assertRaises(ValueError):
                server._resolve_backend("vllm")
        with patch.dict("os.environ", {**clean_env, "TINKER_API_KEY": "tk"}, clear=False):
            self.assertEqual(server._resolve_backend("auto"), "tinker")
            # A server named explicitly wins over a Tinker key in the environment.
            self.assertEqual(server._resolve_backend("auto", base_url="http://127.0.0.1:8000"), "openai_compat")

    def test_vllm_model_auto_discovery_and_staged_400_fallback_preserves_json_schema(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from guided_inference import make_model_client

        seen_payloads = []

        class StrictVllmFixture(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path == "/v1/models":
                    raw = json.dumps({"data": [{"id": "other-model"}, {"id": "Vitamin-Browser/athelas-26b"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen_payloads.append(req)
                # Reject chat_template_kwargs and logprobs, but accept strict json_schema!
                if "chat_template_kwargs" in req or "logprobs" in req:
                    raw = b'{"error":"unsupported field"}'
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                raw = json.dumps({
                    "choices": [{"message": {"content": json.dumps({"ok": True})}}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), StrictVllmFixture)
        threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        base_url = f"http://127.0.0.1:{httpd.server_address[1]}"

        client = make_model_client("openai_compat", model="auto", base_url=base_url, effort=0.0)
        self.assertEqual(client.model, "Vitamin-Browser/athelas-26b")
        schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"], "additionalProperties": False}
        out = client.sample_json(messages=[{"role": "user", "content": "hi"}], json_schema=schema)
        self.assertEqual(out[0]["parsed"], {"ok": True})
        # Staged fallback: 1) initial with chat_template_kwargs+logprobs, 2) without chat_template_kwargs, 3) without logprobs BUT keeping strict json_schema!
        self.assertEqual(len(seen_payloads), 3)
        self.assertIn("chat_template_kwargs", seen_payloads[0])
        self.assertNotIn("chat_template_kwargs", seen_payloads[1])
        self.assertIn("logprobs", seen_payloads[1])
        self.assertNotIn("logprobs", seen_payloads[2])
        self.assertEqual(seen_payloads[2]["response_format"]["type"], "json_schema")

    def test_prompt_prefix_caching_order_and_multiturn_image_stability(self):
        import tempfile
        from cluster_prompt import build_cluster_messages
        from guided_inference import _attach_to_first_user, _image_rgb

        ui_ctx = {"title": "Planner", "meta_description": "Release tracker", "page_url": "https://example.test/", "has_live_screenshot": True}
        pack_a = {
            "app_context_header": {"ui_context": ui_ctx},
            "entry_context": ["initApp();"],
            "module": {"path": "src/ui.js", "exports": ["render"]},
            "units": [{"unit_id": "ui.js::r@0", "emitted_name": "r", "code": "function r(x){return x}"}],
        }
        pack_b = {
            "app_context_header": {"ui_context": ui_ctx},
            "entry_context": ["initApp();"],
            "module": {"path": "src/math.js", "exports": ["calc"]},
            "units": [{"unit_id": "math.js::c@0", "emitted_name": "c", "code": "function c(y){return y*2}"}],
        }
        msgs_a = build_cluster_messages(pack_a, mode="rewrite")
        msgs_b = build_cluster_messages(pack_b, mode="rewrite")
        self.assertEqual(msgs_a[0], msgs_b[0])
        self.assertTrue(msgs_a[1]["content"].startswith("## Page & UI Context\n"))
        self.assertTrue(msgs_b[1]["content"].startswith("## Page & UI Context\n"))
        # Shared page + entry prefix is bit-for-bit identical before `## Module` diverges.
        prefix_a = msgs_a[1]["content"].split("## Module\n", 1)[0]
        prefix_b = msgs_b[1]["content"].split("## Module\n", 1)[0]
        self.assertEqual(prefix_a, prefix_b)

        # Multi-turn repair keeps the image on the FIRST user message (never busting Pass-1 prefix!).
        with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
            import base64
            tmp.write(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))
            tmp.flush()
            image = [{"type": "image_url", "image_url": {"url": "data:image/png;base64,x"}}]
            self.assertEqual(_image_rgb(tmp.name).size, (1, 1))
            pass1 = _attach_to_first_user(msgs_a, image)
            repair_hist = msgs_a + [{"role": "assistant", "content": "{}"}, {"role": "user", "content": "fix unit"}]
            pass2 = _attach_to_first_user(repair_hist, image)
            self.assertEqual(pass2[0], pass1[0])
            self.assertEqual(pass2[1], pass1[1])
            self.assertIsInstance(pass2[3]["content"], str)


class BindHostAuthTests(unittest.TestCase):
    def test_an_empty_host_binds_every_interface_so_post_routes_need_a_key(self):
        for host, loopback in (("127.0.0.1", True), ("localhost", True), ("::1", True), ("", False), ("0.0.0.0", False)):
            runtime = server.ModelServerRuntime(server.parse_args(["--mock-mode", "--no-default-index", "--port", "0", "--host", host]))
            self.assertEqual(runtime.is_loopback, loopback, host)
            self.assertEqual(runtime.is_request_authorized({})[0], loopback, host)


if __name__ == "__main__":
    unittest.main()
