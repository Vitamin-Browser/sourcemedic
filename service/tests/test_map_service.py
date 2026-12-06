"""`/v1/map`: native, recovered and normalized source maps for one shipped asset."""
import json
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import server  # noqa: E402

SHIPPED = 'function a(b){return b+1}console.log(a(2));\n'
AUTHORED = 'export function addOne(amount: number): number {\n  return amount + 1;\n}\nconsole.log(addOne(2));\n'


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        manifest = {'virtualPath': 'src/app.js', 'summary': 'fixture', 'bindings': {'s0:a': 'addOne', 's1:b': 'amount'}}
        raw = json.dumps({'choices': [{'message': {'content': json.dumps(manifest)}}]}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def build_with_map(source, filename):
    """Minify TypeScript with esbuild, as a real build would, returning code and its map."""
    script = ("const {transformSync}=require('esbuild');const r=transformSync(process.argv[1],"
              "{loader:'ts',minify:true,sourcemap:'external',sourcefile:process.argv[2]});"
              "process.stdout.write(JSON.stringify({code:r.code,map:r.map}))")
    out = subprocess.run(['node', '-e', script, source, filename], cwd=Path(__file__).resolve().parents[1],
                         check=True, capture_output=True, text=True)
    return json.loads(out.stdout)


def serve(httpd, test):
    threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
    test.addCleanup(httpd.server_close)
    test.addCleanup(httpd.shutdown)
    return f'http://127.0.0.1:{httpd.server_address[1]}'


class MapTests(unittest.TestCase):
    def start(self, args):
        runtime = server.ModelServerRuntime(server.parse_args(args))
        self.addCleanup(runtime.close)
        runtime.isolation = server.check_runtime_isolation()
        return serve(server.ReusableThreadingHTTPServer(('127.0.0.1', 0), server.make_handler_class(runtime)), self)

    def post(self, url, body):
        request = urllib.request.Request(url + '/v1/map', data=json.dumps(body).encode(),
                                         headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def test_recovered_map_for_the_shipped_bytes(self):
        upstream = serve(ThreadingHTTPServer(('127.0.0.1', 0), Upstream), self)
        url = self.start(['--backend', 'vllm', '--base-url', upstream, '--model', 'fixture'])
        status, body = self.post(url, {'code': SHIPPED, 'filename': 'app.min.js', 'use_csp': False})
        self.assertEqual(status, 200, body)
        self.assertEqual((body['schema_version'], body['origin']), ('sourcemedic.map.v1', 'recovered'))
        self.assertEqual(body['source_map']['sources'], ['src/app.js'])
        self.assertIn('addOne', body['source_map']['sourcesContent'][0])
        self.assertIn('addOne', body['source_map']['names'])
        self.assertEqual(body['report']['identifier_coverage'], 1)

    def test_native_map_is_checked_and_kept(self):
        url = self.start(['--mock-mode'])
        built = build_with_map(AUTHORED, 'app.ts')
        status, body = self.post(url, {'code': built['code'], 'filename': 'app.js', 'sourcemap': built['map']})
        self.assertEqual(status, 200, body)
        self.assertEqual(body['origin'], 'native')
        self.assertEqual(body['source_map']['sources'], json.loads(built['map'])['sources'])
        # A map for a different asset falls through to the deterministic map in mock mode.
        status, body = self.post(url, {'code': SHIPPED, 'filename': 'app.js', 'sourcemap': built['map']})
        self.assertEqual((status, body['origin']), (200, 'normalized'))
        self.assertEqual(body['attempts'][0]['origin'], 'native')
        status, body = self.post(url, {'code': SHIPPED, 'sourcemap': built['map'], 'mode': 'native'})
        self.assertEqual((status, body['error']), (422, 'native_map_rejected'))

    def test_normalized_map_without_a_model(self):
        url = self.start(['--mock-mode'])
        status, body = self.post(url, {'code': SHIPPED, 'filename': 'dist/app.min.js', 'mode': 'normalized'})
        self.assertEqual(status, 200, body)
        self.assertEqual(body['origin'], 'normalized')
        self.assertEqual(body['source_map']['sources'], ['src/app.min.js'])
        self.assertEqual(body['report']['coverage'], 1)
        status, body = self.post(url, {'code': SHIPPED, 'mode': 'guess'})
        self.assertEqual(status, 400)


if __name__ == '__main__':
    unittest.main()
