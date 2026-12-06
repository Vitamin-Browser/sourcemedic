"""End-to-end heal through the real verification pipeline with a deterministic OpenAI-compatible fixture."""
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import server  # noqa: E402

PROPOSALS = {'s0:a': 'addOne', 's1:b': 'amount'}


class FixtureUpstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        manifest = {'virtualPath': 'src/app.js', 'summary': 'fixture', 'bindings': PROPOSALS}
        raw = json.dumps({'choices': [{'message': {'content': json.dumps(manifest)}}]}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def serve(httpd, test):
    threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
    test.addCleanup(httpd.server_close)
    test.addCleanup(httpd.shutdown)
    return f'http://127.0.0.1:{httpd.server_address[1]}'


class EndToEndTests(unittest.TestCase):
    def setUp(self):
        upstream = serve(ThreadingHTTPServer(('127.0.0.1', 0), FixtureUpstream), self)
        runtime = server.ModelServerRuntime(server.parse_args(
            ['--backend', 'vllm', '--base-url', upstream, '--model', 'fixture']))
        self.addCleanup(runtime.close)
        runtime.isolation = server.check_runtime_isolation()
        self.isolated = runtime.isolation['available']
        self.url = serve(server.ReusableThreadingHTTPServer(('127.0.0.1', 0), server.make_handler_class(runtime)), self)

    def heal(self, body):
        request = urllib.request.Request(self.url + '/v1/heal', data=json.dumps(body).encode(),
                                         headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def test_static_verification(self):
        status, body = self.heal({'code': 'function a(b){return b+1}module.exports=a'})
        self.assertEqual((status, body['status']), (200, 'verified'), body)
        self.assertEqual(body['verification']['static_rename_checks'], 'passed')
        self.assertIn('addOne', body['code'])
        # The map's generated file is the shipped input; its source is the recovered file.
        self.assertEqual(body['verification']['source_map'], 'passed', body.get('source_map_report'))
        self.assertEqual(body['source_map']['sources'], ['src/app.js'])
        self.assertEqual(body['source_map']['sourcesContent'], [body['code']])
        self.assertIn('addOne', body['source_map']['names'])
        self.assertEqual(body['source_map_report']['identifier_coverage'], 1)
        self.assertEqual(body['sourcemaps'][0]['anchored_to'], 'shipped_input')

    def test_runtime_parity(self):
        if not self.isolated:
            self.skipTest('Bubblewrap isolation unavailable on this host')
        status, body = self.heal({'code': 'function a(b){return b+1}module.exports=a', 'verify_parity': True,
                                  'function_probes': [{'target': 'module.exports', 'args': [4]}]})
        self.assertEqual((status, body['verification']['runtime_parity']), (200, 'passed'), body)


if __name__ == '__main__':
    unittest.main()
