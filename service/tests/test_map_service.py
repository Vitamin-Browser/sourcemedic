"""`/v1/map`: native, whole-bundle structurally recovered, and Layer-1 normalized source maps."""
import json
import re
import shutil
import subprocess
import tempfile
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import server  # noqa: E402

SHIPPED = "function a(b){return b+1}console.log(a(2));\n"
AUTHORED = "export function addOne(amount: number): number {\n  return amount + 1;\n}\nconsole.log(addOne(2));\n"


class StructuralClusterUpstream(BaseHTTPRequestHandler):
    prompts: list[str] = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt_text = json.dumps(request.get("messages"))
        StructuralClusterUpstream.prompts.append(prompt_text)

        # Inspect requested schema unit_ids so the fixture responds with valid cluster JSON for any bundle
        schema = ((request.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
        unit_ids = list(((schema.get("properties") or {}).get("units") or {}).get("properties", {}).keys())
        if not unit_ids:
            unit_ids = re.findall(r"### Unit `([^`]+)`", prompt_text)

        units_out = {}
        for uid in unit_ids:
            emitted = uid.split("::", 1)[-1].split("@", 1)[0]
            if emitted == "a":
                units_out[uid] = {
                    "restored_name": "addOne",
                    "summary": "Increments amount by 1",
                    "code": "function addOne(amount) {\n  return amount + 1;\n}",
                }
            elif emitted == "g":
                units_out[uid] = {
                    "restored_name": "area",
                    "summary": "Area of a rectangle",
                    "code": "function area(rect) {\n  return rect.height * rect.width;\n}",
                }
            else:
                units_out[uid] = {
                    "restored_name": emitted,
                    "summary": f"Restored {emitted}",
                    "code": f"function {emitted}() {{ return 0; }}",
                }

        reply = {
            "module_path": "src/app.js",
            "module_summary": "Counter arithmetic module",
            "units": units_out,
            "type_names": {},
            "callee_hints": {},
        }
        raw = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def build_with_map(source, filename):
    """Minify TypeScript with esbuild, as a real build would, returning code and its map."""
    script = (
        "const {transformSync}=require('esbuild');const r=transformSync(process.argv[1],"
        "{loader:'ts',minify:true,sourcemap:'external',sourcefile:process.argv[2]});"
        "process.stdout.write(JSON.stringify({code:r.code,map:r.map}))"
    )
    out = subprocess.run(
        ["node", "-e", script, source, filename],
        cwd=Path(__file__).resolve().parents[1],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(out.stdout)


def serve(httpd, test):
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    test.addCleanup(httpd.server_close)
    test.addCleanup(httpd.shutdown)
    return f"http://127.0.0.1:{httpd.server_address[1]}"


class MapTests(unittest.TestCase):
    def start(self, args):
        runtime = server.ModelServerRuntime(server.parse_args(["--no-default-index", *args]))
        self.addCleanup(runtime.close)
        runtime.isolation = server.check_runtime_isolation()
        return runtime, serve(server.ReusableThreadingHTTPServer(("127.0.0.1", 0), server.make_handler_class(runtime)), self)

    def post(self, url, body, path="/v1/map"):
        request = urllib.request.Request(
            url + path,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def test_structural_recovered_map_for_the_shipped_bytes(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        status, body = self.post(url, {"code": SHIPPED, "filename": "app.min.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        self.assertEqual(body["source_map"]["sources"], ["src/app.js"])
        self.assertIn("function addOne(amount)", body["source_map"]["sourcesContent"][0])
        self.assertIn("console.log(addOne(2))", body["source_map"]["sourcesContent"][0])
        self.assertIn("addOne", body["source_map"]["names"])
        self.assertEqual(body["report"]["identifier_coverage"], 1)
        self.assertEqual(body["verification"]["units"]["proven"], 1)
        self.assertEqual(body["verification"]["rename_check"], "passed")

    def test_restored_property_keys_are_renamed_across_the_file(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        code = "function g(b){return b.h*b.w}var r={h:2,w:3};console.log(g(r));\n"
        status, body = self.post(url, {"code": code, "filename": "app.min.js"})
        self.assertEqual(status, 200, body)
        source = body["source_map"]["sourcesContent"][0]
        self.assertIn("return rect.height * rect.width", source)
        self.assertIn("height: 2", source)
        self.assertEqual(body["stats"]["properties_renamed"], 2)
        self.assertEqual(body["verification"]["rename_check"], "passed")

    def test_an_app_renames_keys_across_its_scripts(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        # `r` is made in one script and read by `g` in another; the page's inline script reads `g`.
        lib = "function g(b){return b.h*b.w}\n"
        main = "var r={h:2,w:3};console.log(g(r));\n"
        page = {"html": "<script src=lib.js></script><script src=main.js></script><script>window.ready=typeof g</script>"}
        status, body = self.post(url, {"assets": [{"code": lib, "filename": "lib.js"}, {"code": main, "filename": "main.js"}], "page": page})
        self.assertEqual(status, 200, body)
        lib_out, main_out = body["results"]
        self.assertEqual((lib_out["origin"], main_out["origin"]), ("recovered", "recovered"), body)
        self.assertIn("return rect.height * rect.width", lib_out["source_map"]["sourcesContent"][0])
        self.assertIn("height: 2", main_out["source_map"]["sourcesContent"][0])
        # The inline script names `g`: it keeps its name.
        self.assertIn("function g(rect)", lib_out["source_map"]["sourcesContent"][0])
        self.assertEqual(lib_out["verification"]["source_map"], "passed")
        # Without the reader, `g`'s argument comes from outside and its keys stay.
        status, alone = self.post(url, {"code": lib, "filename": "lib.js"})
        self.assertIn("rect.h * rect.w", alone["source_map"]["sourcesContent"][0])

    def test_app_requests_are_validated(self):
        _, url = self.start(["--mock-mode"])
        for body in ({"assets": []}, {"assets": [{"code": "x", "mode": "auto"}]}, {"assets": [{"code": "x"}], "filename": "a.js"},
                     {"assets": [{"code": "x", "filename": "a.js"}, {"code": "y", "filename": "a.js"}]}):
            self.assertEqual(self.post(url, body)[0], 400, body)
        status, body = self.post(url, {"assets": [{"code": "var a=1", "filename": "a.js"}, {"code": "var b=a", "filename": "b.js"}]})
        self.assertEqual(status, 200, body)
        self.assertEqual([r["origin"] for r in body["results"]], ["normalized", "normalized"])

    def test_library_units_come_from_the_index_without_the_model(self):
        # A package indexed ahead of time; a site that ships it minified with its own code.
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        pkg = tmp / "node_modules" / "tiny-fmt"
        (pkg / "src").mkdir(parents=True)
        (pkg / "package.json").write_text(json.dumps({"name": "tiny-fmt", "version": "1.2.3", "module": "src/index.js"}))
        (pkg / "src" / "index.js").write_text(
            "const UNITS = ['B', 'KB', 'MB', 'GB'];\n"
            "export function formatBytes(bytes, digits = 1) { let size = bytes; let unit = 0; while (size >= 1024 && unit < UNITS.length - 1) { size /= 1024; unit++; } return size.toFixed(unit ? digits : 0) + ' ' + UNITS[unit]; }\n"
            "export function padLeft(text, width, fill = ' ') { let out = String(text); while (out.length < width) out = fill + out; return out; }\n")
        index = tmp / "libs.jsonl.gz"
        service = Path(__file__).resolve().parents[1]
        subprocess.run(["node", "scripts/build_library_index.mjs", "-o", str(index), "--quick", "--min-free-mb", "0", "--package", str(pkg)],
                       cwd=service, check=True, capture_output=True)
        (tmp / "main.js").write_text("import { formatBytes, padLeft } from 'tiny-fmt';\nfunction a(b){return b+1}\nconsole.log(padLeft(formatBytes(a(2048)), 12));\n")
        built = subprocess.run(
            ["node", "-e", "const r=require('esbuild').buildSync({entryPoints:[process.argv[1]],bundle:true,minify:true,format:'iife',target:'es2015',write:false,absWorkingDir:process.argv[2]});process.stdout.write(r.outputFiles[0].text)",
             str(tmp / "main.js"), str(tmp)], cwd=service, check=True, capture_output=True, text=True).stdout
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture", "--library-index", str(index)])
        status, body = self.post(url, {"code": built, "filename": "site.min.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        self.assertEqual(body["stats"]["library_units_reused"], 2, body["stats"])
        self.assertIn("node_modules/tiny-fmt/src/index.js", body["stats"]["library_modules"])
        sources = "\n".join(body["source_map"]["sourcesContent"])
        self.assertIn("function formatBytes(bytes", sources)
        self.assertIn("function padLeft(text, width", sources)
        self.assertEqual(body["verification"]["source_map"], "passed")
        # The library module is shown as the package's file, as it was written.
        self.assertEqual(body["stats"]["library_files_shown"], 1, body["stats"])
        self.assertIn("export function formatBytes(bytes, digits = 1)", sources)

    def test_a_recovery_cache_serves_the_next_asset_with_the_same_units(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        cache = tmp / "cache.jsonl"
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture", "--recovery-cache", str(cache)])
        status, first = self.post(url, {"code": SHIPPED, "filename": "one.min.js"})
        self.assertEqual(status, 200, first)
        self.assertGreaterEqual(first["stats"]["units_published"], 1)
        # Another asset with the same unit, renamed by its minifier: no model call for it.
        other = SHIPPED.replace("a(b){return b+1}", "q(z){return z+1}").replace("a(2)", "q(2)")
        status, second = self.post(url, {"code": other, "filename": "two.min.js"})
        self.assertEqual(status, 200, second)
        self.assertEqual((second["stats"]["cache_units_reused"], second["stats"]["model_calls"]), (1, 0))
        self.assertIn("function addOne(amount)", second["source_map"]["sourcesContent"][0])

    def test_a_new_build_reuses_the_previous_recovery_of_unchanged_units(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        first = "function a(b){return b+1}function g(b){return b.h*b.w}console.log(a(2),g({h:1,w:2}));\n"
        status, one = self.post(url, {"code": first, "filename": "app.min.js"})
        self.assertEqual(status, 200, one)
        self.assertIn("function addOne(amount)", one["source_map"]["sourcesContent"][0])
        prior = {"code": first, "source_map": one["source_map"]}
        # The next deploy: the minifier picked other names; nothing else changed. The fixture model
        # does not know `q` or `k`, so their names can only come from the previous build.
        second = "function q(z){return z+1}function k(z){return z.h*z.w}console.log(q(2),k({h:1,w:2}));\n"
        status, two = self.post(url, {"code": second, "filename": "app.min.js", "prior": prior})
        self.assertEqual(status, 200, two)
        source = two["source_map"]["sourcesContent"][0]
        self.assertIn("function addOne(amount)", source)
        self.assertIn("return rect.height * rect.width", source)
        self.assertEqual((two["stats"]["prior_units_reused"], two["stats"]["model_calls"]), (2, 0))
        self.assertEqual(two["report"]["identifier_coverage"], 1)
        # A changed unit goes to the model; the unchanged one keeps its previous name.
        third = "function q(z){return z+2}function k(z){return z.h*z.w}console.log(q(2),k({h:1,w:2}));\n"
        status, three = self.post(url, {"code": third, "filename": "app.min.js", "prior": prior})
        self.assertEqual(status, 200, three)
        source = three["source_map"]["sourcesContent"][0]
        self.assertIn("function area(rect)", source)
        # The changed unit goes to the model, its previous names kept as a floor (verified: only
        # renames) and its previous code shown in the prompt.
        self.assertIn("amount + 2", source)
        self.assertGreaterEqual(three["stats"]["model_calls"], 1)
        self.assertIn("Similar known code", StructuralClusterUpstream.prompts[-1])
        self.assertEqual(three["stats"]["prior_units_reused"], 1)
        self.assertGreaterEqual(three["stats"]["prior_units_changed"], 1)
        status, bad = self.post(url, {"code": second, "prior": {"code": first}})
        self.assertEqual(status, 400)

    def test_a_rewrite_that_changes_behaviour_never_reaches_the_map(self):
        # The fixture model rewrites every unit other than `a` as `return 0`.
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        StructuralClusterUpstream.prompts.clear()
        code = "function a(b){return b+1}function c(d){return d*3}console.log(a(c(2)));\n"
        status, body = self.post(url, {"code": code, "filename": "app.min.js", "max_repairs": 1})
        self.assertEqual(status, 200, body)
        source = body["source_map"]["sourcesContent"][0]
        self.assertIn("function addOne(amount)", source)
        self.assertIn("d * 3", source)
        self.assertNotIn("return 0", source)
        units = body["verification"]["units"]
        self.assertEqual((units["proven"], units["original"] + units["names_only"]), (1, 1))
        outcome = body["stats"]["unit_outcomes"]
        self.assertIn("structure", {kind for o in outcome.values() for kind in o["issues"]})
        # The repair turn quoted the difference back to the model.
        self.assertEqual(body["stats"]["repair_calls"], 1)
        self.assertIn("d * 3", StructuralClusterUpstream.prompts[-1])
        self.assertIn("return 0", StructuralClusterUpstream.prompts[-1])

    def test_page_and_dom_trigger_evidence_reaches_the_cluster_prompt(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        StructuralClusterUpstream.prompts.clear()
        code = 'function a(b){return b+1}document.getElementById("add").addEventListener("click",function(){a(2)});'
        page = {"html": '<title>Counter</title><button id="add" aria-label="Add one">+</button>', "url": "https://example.test/"}
        status, body = self.post(url, {"code": code, "filename": "app.js", "page": page})
        self.assertEqual(status, 200, body)
        prompt = StructuralClusterUpstream.prompts[0]
        self.assertIn("Counter", prompt)
        self.assertIn("click", prompt)
        self.assertIn("Add one", prompt)
        status, body = self.post(url, {"code": code, "page": {"html": 1}})
        self.assertEqual(status, 400)

    def test_runtime_parity_through_structural_map(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        runtime, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        if not runtime.isolation.get("available"):
            self.skipTest("Bubblewrap isolation unavailable on this host")
        status, body = self.post(
            url,
            {
                "code": "function a(b){return b+1}module.exports=a;",
                "filename": "app.js",
                "mode": "recovered",
                "verify_parity": True,
                "function_probes": [{"target": "module.exports", "args": [4]}],
            },
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["verification"]["runtime_parity"], "passed")

    def test_native_map_is_checked_and_kept(self):
        _, url = self.start(["--mock-mode"])
        built = build_with_map(AUTHORED, "app.ts")
        status, body = self.post(url, {"code": built["code"], "filename": "app.js", "sourcemap": built["map"]})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "native")
        self.assertEqual(body["source_map"]["sources"], json.loads(built["map"])["sources"])
        # A map for a different asset falls through to Layer-1 normalized map in mock mode.
        status, body = self.post(url, {"code": SHIPPED, "filename": "app.js", "sourcemap": built["map"]})
        self.assertEqual((status, body["origin"]), (200, "normalized"))
        self.assertEqual(body["attempts"][0]["origin"], "native")
        status, body = self.post(url, {"code": SHIPPED, "sourcemap": built["map"], "mode": "native"})
        self.assertEqual((status, body["error"]), (422, "native_map_rejected"))

    def test_normalized_map_lifts_layer1_without_a_model(self):
        _, url = self.start(["--mock-mode"])
        status, body = self.post(url, {"code": "function a(){return !0}", "filename": "dist/app.min.js", "mode": "normalized"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "normalized")
        self.assertEqual(body["source_map"]["sources"], ["src/app.min.js"])
        self.assertIn("true", body["source_map"]["sourcesContent"][0])
        status, body = self.post(url, {"code": SHIPPED, "mode": "guess"})
        self.assertEqual(status, 400)

    def test_renamable_properties_and_known_props_in_prompt(self):
        from cluster_prompt import build_cluster_messages
        from structural_restorer import prompt_pack
        base_pack = {
            "cluster_id": "c0",
            "module": {"id": "m0", "path": "src/app.js", "exports": []},
            "units": [{"unit_id": "u0", "emitted_name": "a", "code": "function a(x){return x.h+x.i;}"}],
            "renamable_properties": [{"family": "f0", "key": "h", "sites": 4, "alias_hint": "height"}, {"family": "f1", "key": "i", "sites": 2}],
        }
        pp = prompt_pack(base_pack, known_prop_names={"h": "rowHeight", "unused": "ignored"})
        self.assertEqual(pp["known_prop_names"], {"h": "rowHeight"})
        msgs = build_cluster_messages(pp)
        user_text = msgs[1]["content"]
        self.assertIn("Safe Renamable Property Keys", user_text)
        self.assertIn('"alias_hint":"height"', user_text)
        self.assertIn("Already-Restored Property Keys", user_text)
        self.assertIn('"h":"rowHeight"', user_text)
        self.assertNotIn("unused", user_text)

    def test_gemini_openai_endpoint_fallbacks_and_token_accounting(self):
        """Gemini (like Ollama and llama.cpp) is reached through its OpenAI-compatible endpoint: the API
        root in --base-url is kept, fields it refuses are dropped, and it answering once for `n` is fine."""
        captured = []

        class GeminiOpenAIUpstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                captured.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": req})
                refused = next((k for k in ("chat_template_kwargs", "logprobs") if k in req), None)
                if refused:
                    raw = json.dumps({"error": {"message": f'Invalid JSON payload received. Unknown name "{refused}": Cannot find field.'}}).encode()
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                schema = ((req.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
                unit_ids = list(((schema.get("properties") or {}).get("units", {}).get("properties", {})).keys())
                if not unit_ids:
                    unit_ids = re.findall(r"### Unit `([^`]+)`", json.dumps(req.get("messages") or []))
                units_out = {}
                for uid in unit_ids:
                    emitted = uid.split("::", 1)[-1].split("@", 1)[0]
                    units_out[uid] = {
                        "restored_name": "addOne" if emitted == "a" else emitted,
                        "summary": f"Restored {emitted}",
                        "code": "function addOne(amount) {\n  return amount + 1;\n}" if emitted == "a" else f"function {emitted}() {{ return 0; }}",
                    }
                reply = {"module_path": "src/app.js", "module_summary": "Arithmetic module", "units": units_out,
                         "type_names": {}, "callee_hints": {}}
                raw = json.dumps({
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(reply)}}],
                    "usage": {"prompt_tokens": 321, "completion_tokens": 50},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), GeminiOpenAIUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream + "/v1beta/openai",
                             "--api-key", "gem-test-key", "--model", "gemini-4-hydrogen", "--effort", "0.25"])
        status, body = self.post(url, {"code": SHIPPED, "filename": "app.min.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        self.assertIn("function addOne(amount)", body["source_map"]["sourcesContent"][0])
        self.assertEqual(body["stats"]["prompt_tokens"], 321)
        self.assertEqual(body["stats"]["tokens"], 50)
        self.assertEqual(captured[0]["path"], "/v1beta/openai/chat/completions")
        self.assertEqual(captured[0]["auth"], "Bearer gem-test-key")
        accepted = captured[-1]["body"]
        self.assertEqual(accepted["reasoning_effort"], "low")
        self.assertEqual(accepted["response_format"]["type"], "json_schema")
        self.assertNotIn("logprobs", accepted)

    def test_colliding_webpack_modules_keep_isolated_names_and_high_token_coverage(self):
        wp_bundle = (
            '(()=>{"use strict";var t={396(t,n,e){'
            'function o(t,n){const o=t.baseCost*n;return Math.round(o*100)/100}'
            'function r(t,n){return o(t,n)}'
            'e.d(n,{a:()=>r})},'
            '490(t,n,e){'
            'function o(t){return "#"+String(t.id)}'
            'function r(t){return o(t)}'
            'e.d(n,{a:()=>r})}};const n={};'
            'function e(o){const r=n[o];if(void 0!==r)return r.exports;'
            'const u=n[o]={exports:{}};return t[o](u,u.exports,e),u.exports}'
            'e.d=(t,n)=>{for(var o in n)e.o(n,o)&&!e.o(t,o)&&Object.defineProperty(t,o,{enumerable:!0,get:n[o]})};'
            'e.o=(t,n)=>Object.prototype.hasOwnProperty.call(t,n);'
            'var o=e(396),r=e(490);function d(){return o.a({baseCost:12},1.1)+r.a({id:7})}window.runApp=d;})();'
        )
        seen_prompts = []

        class MockServer(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                msg_text = json.dumps(req.get("messages") or [])
                seen_prompts.append(msg_text)
                schema = ((req.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
                unit_ids = list(((schema.get("properties") or {}).get("units") or {}).get("properties", {}).keys())
                units_out = {}
                is_m396 = "baseCost" in msg_text and "loadModule" not in msg_text and "String(" not in msg_text
                is_m490 = "String(" in msg_text
                for uid in unit_ids:
                    sym = uid.split("::", 1)[-1].split("@", 1)[0]
                    if is_m396 and sym == "o":
                        units_out[uid] = {
                            "restored_name": "computeScaledCost",
                            "summary": "Scales base cost",
                            "code": "function computeScaledCost(item,rate){const scaled=item.baseCost*rate;return Math.round(scaled*100)/100}",
                        }
                    elif is_m396 and sym == "r":
                        units_out[uid] = {
                            "restored_name": "calculateItemPrice",
                            "summary": "Calculates price",
                            "code": "function calculateItemPrice(item,rate){return o(item,rate)}",
                        }
                    elif is_m490 and sym == "o":
                        units_out[uid] = {
                            "restored_name": "formatItemTag",
                            "summary": "Formats item id tag",
                            "code": 'function formatItemTag(item){return "#"+String(item.id)}',
                        }
                    elif is_m490 and sym == "r":
                        units_out[uid] = {
                            "restored_name": "renderTag",
                            "summary": "Renders item tag",
                            "code": "function renderTag(item){return o(item)}",
                        }
                    elif sym == "e":
                        units_out[uid] = {
                            "restored_name": "loadModule",
                            "summary": "Webpack module require",
                            "code": "function loadModule(modId){const cached=n[modId];if(undefined!==cached){return cached.exports;}const mod=n[modId]={exports:{}};t[modId](mod,mod.exports,loadModule);return mod.exports;}",
                        }
                    elif sym == "d":
                        units_out[uid] = {
                            "restored_name": "runInvoice",
                            "summary": "Runs invoice",
                            "code": "function runInvoice(){return o.a({baseCost:12},1.1)+r.a({id:7})}",
                        }
                raw = json.dumps({
                    "choices": [{"message": {"content": json.dumps({
                        "module_path": "src/mod.js", "module_summary": "Module", "units": units_out, "type_names": {}, "callee_hints": {},
                    })}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 50},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), MockServer), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "mock"])
        status, body = self.post(url, {"code": wp_bundle, "filename": "app.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        all_sources = "\n".join(body["source_map"]["sourcesContent"])
        self.assertIn("function computeScaledCost(", all_sources)
        self.assertIn("function formatItemTag(", all_sources)
        self.assertIn("function runInvoice(", all_sources)
        # Cluster 396's prompts must never be poisoned by module 490's `o -> formatItemTag`.
        m396_prompts = [p for p in seen_prompts if "baseCost" in p and "loadModule" not in p and "runApp" not in p]
        self.assertTrue(all("formatItemTag" not in p for p in m396_prompts))
        cov = body["report"]["coverage"]
        id_cov = body["report"]["identifier_coverage"]
        self.assertGreaterEqual(cov, 0.90, f"expected >=90% token coverage, got {cov}")
        self.assertGreaterEqual(id_cov, 0.95, f"expected >=95% identifier coverage, got {id_cov}")
        # Recovered sourcesContent must preserve enclosing Webpack IIFE/module closures and run identically.
        run_check = subprocess.run(
            ["node", "-e", "const w={}; const fn=new Function('window', process.argv[1]); fn(w); process.stdout.write(String(w.runApp()));", all_sources],
            check=True, capture_output=True, text=True,
        )
        self.assertEqual(run_check.stdout, "13.2#7")

    def test_rename_manifest_mode_and_family_property_names(self):
        code = "function f(w,h){var x={a:w};var y={a:h};return x.a+y.a;}console.log(f(3,4));"

        class ManifestUpstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                schema = ((req.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
                unit_ids = list(((schema.get("properties") or {}).get("units") or {}).get("properties", {}).keys())
                prop_fams = list((((schema.get("properties") or {}).get("property_names") or {}).get("properties") or {}).keys())
                units_out = {
                    uid: {
                        "restored_name": "sumDimensions",
                        "summary": "Sums width and height from two internal objects",
                        "renames": {"w": "widthVal", "h": "heightVal", "x": "widthBox", "y": "heightBox"},
                    }
                    for uid in unit_ids
                }
                prop_out = {}
                if len(prop_fams) >= 2:
                    prop_out[prop_fams[0]] = "width"
                    prop_out[prop_fams[1]] = "height"
                reply = {
                    "module_path": "src/dims.js",
                    "module_summary": "Dimension helper",
                    "units": units_out,
                    "type_names": {},
                    "callee_hints": {},
                    "property_names": prop_out,
                }
                raw = json.dumps({
                    "choices": [{"message": {"content": json.dumps(reply)}}],
                    "usage": {"prompt_tokens": 90, "completion_tokens": 35},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), ManifestUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "mock", "--cluster-mode", "rename_manifest"])
        status, body = self.post(url, {"code": code, "filename": "dims.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        src = body["source_map"]["sourcesContent"][0]
        self.assertIn("function sumDimensions(widthVal, heightVal)", src)
        self.assertIn("widthBox.width", src)
        self.assertIn("heightBox.height", src)
        self.assertEqual(body["stats"]["repair_calls"], 0)
        self.assertEqual(body["verification"]["units"]["proven"], 1)

    def test_auto_mode_repairs_drifting_rewrite_via_manifest_and_elides_long_literals(self):
        # Part 1: drifting Pass-1 rewrite automatically upgrades to `proven` via Pass-2 `rename_manifest`.
        calls = []

        class AutoUpstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                schema = ((req.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
                unit_props = ((schema.get("properties") or {}).get("units") or {}).get("properties", {})
                first_unit_schema = next(iter(unit_props.values()), {})
                is_manifest = "renames" in (first_unit_schema.get("properties") or {})
                calls.append({"is_manifest": is_manifest, "prompt": json.dumps(req.get("messages"))})
                units_out = {}
                for uid in unit_props:
                    if is_manifest:
                        units_out[uid] = {
                            "restored_name": "tripleValue",
                            "summary": "Triples the input value",
                            "renames": {"d": "value", "t": "label"},
                        }
                    else:
                        units_out[uid] = {
                            "restored_name": "tripleValue",
                            "summary": "Broken rewrite",
                            "code": "function tripleValue(value) { return 0; }",
                        }
                reply = {
                    "module_path": "src/math.js",
                    "module_summary": "Math helper",
                    "units": units_out,
                    "type_names": {},
                    "callee_hints": {},
                }
                raw = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), AutoUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "mock"])
        status, body = self.post(url, {"code": "function c(d){return d*3}console.log(c(2));\n", "filename": "math.js", "max_repairs": 1})
        self.assertEqual(status, 200, body)
        self.assertEqual([c["is_manifest"] for c in calls], [False, True])
        self.assertIn("function tripleValue(value)", body["source_map"]["sourcesContent"][0])
        self.assertIn("value * 3", body["source_map"]["sourcesContent"][0])
        self.assertEqual(body["verification"]["units"]["proven"], 1)
        self.assertEqual(body["stats"]["repair_calls"], 1)

        # Part 2: a unit with a long HTML string literal routes directly to `rename_manifest` on Pass 1.
        calls.clear()
        long_html = "<section class='card'>" + ("<span>status item</span>" * 8) + "</section>"
        status2, body2 = self.post(
            url,
            {"code": f'function r(t){{return "{long_html}" + t}}console.log(r("ok"));\n', "filename": "view.js"},
        )
        self.assertEqual(status2, 200, body2)
        self.assertEqual([c["is_manifest"] for c in calls], [True])
        self.assertIn("__SM_STR_0__", calls[0]["prompt"])
        self.assertIn("function tripleValue(label)", body2["source_map"]["sourcesContent"][0])
        self.assertIn(long_html, body2["source_map"]["sourcesContent"][0])
        self.assertEqual(body2["verification"]["units"]["proven"], 1)

    def test_reflection_rewriter_unlocks_name_toString_and_global_accessor_in_map(self):
        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), StructuralClusterUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "fixture"])
        code = (
            'const root = Function("return this")();\n'
            'function a(b){return b+1}\n'
            'console.log(root === globalThis, a.name, a.toString(), a(4));\n'
        )
        status, body = self.post(url, {"code": code, "filename": "reflect.js"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["origin"], "recovered")
        src = body["source_map"]["sourcesContent"][0]
        self.assertIn("function addOne(amount)", src)
        self.assertIn("globalThis", src)
        self.assertIn('(addOne, "a")', src)
        self.assertEqual(body["verification"]["source_map"], "passed")
        self.assertEqual(body["verification"]["rename_check"], "passed")

    def test_whole_page_map_propagates_across_files_and_jointly_renames_shared_globals(self):
        # Consumer `ui.js` calls shared classic global `g(x)` defined in `math.js`, while an inline
        # `<script>` in `page.html` calls `k()`. `ui.js` must run first, pass its top-down hint +
        # caller snippet to `math.js`, jointly rename `g` -> `computeArea` in BOTH files, and keep
        # inline-referenced `k` safely frozen!
        call_order = []
        prompts_by_file = {}

        class PageWideUpstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                prompt_text = json.dumps(req.get("messages"))
                schema = ((req.get("response_format") or {}).get("json_schema") or {}).get("schema") or {}
                unit_ids = list(((schema.get("properties") or {}).get("units") or {}).get("properties", {}).keys())
                is_ui = any(uid.startswith("ui.js::") for uid in unit_ids)
                fname = "ui.js" if is_ui else "math.js"
                call_order.append(fname)
                prompts_by_file[fname] = prompt_text

                units_out = {}
                callee_hints = {}
                for uid in unit_ids:
                    emitted = uid.split("::", 1)[-1].split("@", 1)[0]
                    if emitted == "r":
                        units_out[uid] = {
                            "restored_name": "renderBox",
                            "summary": "Renders computed area into DOM",
                            "code": "function renderBox(box) {\n  return g(box);\n}",
                        }
                        callee_hints["g"] = {"name": "computeArea", "role": "Computes rectangle area"}
                    elif emitted == "g":
                        units_out[uid] = {
                            "restored_name": "computeArea",
                            "summary": "Computes area of rectangle",
                            "code": "function computeArea(rect) {\n  return rect.w * rect.h;\n}",
                        }
                    elif emitted == "k":
                        units_out[uid] = {
                            "restored_name": "bootWidget",
                            "summary": "Inline boot hook",
                            "code": "function bootWidget() {\n  return 1;\n}",
                        }
                    else:
                        units_out[uid] = {"restored_name": emitted, "summary": emitted, "code": f"function {emitted}() {{}}"}

                reply = {
                    "module_path": f"src/{fname}",
                    "module_summary": f"Module {fname}",
                    "units": units_out,
                    "type_names": {},
                    "callee_hints": callee_hints,
                }
                raw = json.dumps({"choices": [{"message": {"content": json.dumps(reply)}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        upstream = serve(ThreadingHTTPServer(("127.0.0.1", 0), PageWideUpstream), self)
        _, url = self.start(["--backend", "openai_compat", "--base-url", upstream, "--model", "mock"])
        math_js = "function g(o){return o.w*o.h}function k(){return 1}\n"
        ui_js = 'function r(b){return g(b)}document.getElementById("calc").addEventListener("click",function(){console.log(r({w:3,h:4}))});\n'
        page = {"html": '<script>k();</script><button id="calc" aria-label="Calculate Area">Calc</button><div id="out"></div>', "url": "https://example.test/"}
        tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        status, body = self.post(
            url,
            {
                "assets": [
                    {"filename": "math.js", "code": math_js},
                    {"filename": "ui.js", "code": ui_js},
                ],
                "page": page,
                "screenshot_data_url": tiny_png,
            },
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(len(body["results"]), 2)
        math_res, ui_res = body["results"]
        self.assertEqual(math_res["origin"], "recovered")
        self.assertEqual(ui_res["origin"], "recovered")
        # Consumer `ui.js` ran in wave 1 before provider `math.js` in wave 2, and `math.js` saw `ui.js`'s caller, hint, DOM trigger, AND screenshot!
        self.assertEqual(call_order[0], "ui.js")
        self.assertIn("computeArea", prompts_by_file["math.js"])
        self.assertIn("[ui.js]", prompts_by_file["math.js"])
        self.assertIn("Calculate Area", prompts_by_file["math.js"])
        self.assertIn("image_url", prompts_by_file["ui.js"])
        self.assertIn("image_url", prompts_by_file["math.js"])
        # Shared classic global `g` was jointly renamed to `computeArea` in BOTH files!
        math_src = math_res["source_map"]["sourcesContent"][0]
        ui_src = ui_res["source_map"]["sourcesContent"][0]
        self.assertIn("function computeArea(rect)", math_src)
        self.assertIn("computeArea(box)", ui_src)
        # Global `k` referenced by read-only inline `<script>k();</script>` stayed safely frozen!
        self.assertIn("function k()", math_src)
        self.assertEqual(math_res["verification"]["source_map"], "passed")
        self.assertEqual(ui_res["verification"]["source_map"], "passed")


if __name__ == "__main__":
    unittest.main()
