"""HTTP contract of the standalone SourceMedic service, exercised in mock mode."""
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import server  # noqa: E402
from heal_service import HealService, verified_guard  # noqa: E402


class HttpHarness:
    def start(self, *argv, **env):
        with patch.dict('os.environ', env):
            runtime = server.ModelServerRuntime(server.parse_args(['--mock-mode', '--port', '0', *argv]))
            handler = server.make_handler_class(runtime)
        runtime.isolation = {'available': False, 'error': 'test'}
        httpd = server.ReusableThreadingHTTPServer(('127.0.0.1', 0), handler)
        threading.Thread(target=httpd.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return runtime, f'http://127.0.0.1:{httpd.server_address[1]}'

    def call(self, url, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(url, data=data, headers={'Content-Type': 'application/json', **(headers or {})})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, response.headers, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read().decode()


class ServerHttpTests(HttpHarness, unittest.TestCase):
    def test_health_reports_service_capabilities_and_request_id(self):
        _, url = self.start()
        status, headers, text = self.call(url + '/v1/health', headers={'X-Request-ID': 'abc-123'})
        body = json.loads(text)
        self.assertEqual(status, 200)
        self.assertEqual(headers['X-Request-ID'], 'abc-123')
        self.assertEqual(body['service'], 'sourcemedic')
        self.assertIn('athelas-26b', body['models'])
        self.assertIs(body['capabilities']['runtime_isolation'], False)
        status, headers, _ = self.call(url + '/v1/health', headers={'X-Request-ID': 'bad id\x7f'})
        self.assertRegex(headers['X-Request-ID'], r'^[0-9a-f]{32}$')

    def test_legacy_routes_are_gone(self):
        _, url = self.start()
        for path in ('/v1/plan', '/v1/eval-batch', '/v1/chat/completions'):
            self.assertEqual(self.call(url + path, {})[0], 404, path)

    def test_mock_heal_and_input_validation(self):
        _, url = self.start()
        status, _, text = self.call(url + '/v1/heal', {'code': 'function a(b){return b}'})
        self.assertEqual((status, json.loads(text)['status']), (200, 'mock'))
        for body in ({'code': 1}, {'code': 'x', 'verify_parity': 'yes'}, {'code': 'x', 'max_segments': 1.5},
                     {'code': 'x', 'function_probes': [{'target': 'f'}]}, {'code': 'x', 'pinned_v1_symbols': []}):
            self.assertEqual(self.call(url + '/v1/heal', body)[0], 400, body)
        status, _, text = self.call(url + '/v1/heal', {'code': 'x', 'html': '<p>'})
        self.assertEqual((status, json.loads(text)['error']), (422, 'provide_code_or_html'))

    def test_authentication_from_sourcemedic_and_legacy_env(self):
        for env in ({'SOURCEMEDIC_API_KEY': 'k1'}, {'SLIVERBACK_MODEL_API_KEY': 'k1'}):
            _, url = self.start(**env)
            self.assertEqual(self.call(url + '/v1/heal', {'code': 'x'})[0], 401)
            self.assertEqual(self.call(url + '/metrics')[0], 401)
            ok = {'Authorization': 'Bearer k1'}
            self.assertEqual(self.call(url + '/v1/heal', {'code': 'x'}, ok)[0], 200)
            self.assertEqual(self.call(url + '/metrics', headers=ok)[0], 200)

    def test_metrics_count_responses(self):
        _, url = self.start()
        self.call(url + '/v1/heal', {'code': 'x'})
        self.call(url + '/v1/heal', {'code': 1})
        status, headers, text = self.call(url + '/metrics')
        self.assertEqual(status, 200)
        self.assertIn('text/plain', headers['Content-Type'])
        self.assertIn('sourcemedic_http_responses_total{route="/v1/heal",status="200"} 1', text)
        self.assertIn('sourcemedic_http_responses_total{route="/v1/heal",status="400"} 1', text)
        self.assertIn('sourcemedic_runtime_isolation_available 0', text)

    def test_draining_rejects_new_work(self):
        runtime, url = self.start()
        runtime.draining = True
        status, _, text = self.call(url + '/v1/heal', {'code': 'x'})
        self.assertEqual((status, json.loads(text)['error']), (503, 'server_draining'))

    def test_isolation_failure_rejects_parity_before_inference(self):
        service = HealService(get_client=lambda: None, isolation={'available': False, 'error': 'bwrap missing'})
        out = service.heal({'code': 'x', 'verify_parity': True})
        self.assertEqual(out['error'], 'runtime_isolation_unavailable: bwrap missing')


class OpenApiParityTests(HttpHarness, unittest.TestCase):
    spec = json.loads((Path(__file__).resolve().parents[2] / 'docs/openapi.json').read_text())

    def test_documented_paths_are_exactly_the_served_ones(self):
        self.assertEqual(set(self.spec['paths']), {'/v1/health', '/v1/heal', '/metrics'})

    def test_documented_field_types_match_server_validation(self):
        _, url = self.start()
        wrong = {'string': 7, 'boolean': 'yes', 'integer': 1.5, 'object': [], 'array': {}}
        props = self.spec['components']['schemas']['HealRequest']['properties']
        for name, schema in props.items():
            if name in ('code', 'html'):
                continue
            body = {'code': 'x', name: wrong[schema['type']]}
            self.assertEqual(self.call(url + '/v1/heal', body)[0], 400, name)

    def test_health_has_every_documented_required_field(self):
        _, url = self.start()
        schema = self.spec['paths']['/v1/health']['get']['responses']['200']['content']['application/json']['schema']
        body = json.loads(self.call(url + '/v1/health')[2])
        for name in [*schema['required'], *schema['properties']]:
            self.assertIn(name, body)


class VerifiedGuardTests(unittest.TestCase):
    def test_marks_incomplete_verification_rejected(self):
        verified = {'ok': True, 'status': 'verified', 'complete': True, 'code': 'x',
                    'verification': {'static_rename_checks': 'passed', 'runtime_parity': 'not_run'}}
        self.assertIs(verified_guard({}, verified), verified)
        out = verified_guard({'verify_parity': True}, verified)
        self.assertEqual((out['ok'], out['error']), (False, 'verification_incomplete: runtime_parity'))
        self.assertNotIn('code', out)
        failed = {**verified, 'verification': {'static_rename_checks': 'failed'}}
        self.assertEqual(verified_guard({}, failed)['status'], 'rejected')


class IsolationSelfCheckTests(unittest.TestCase):
    def test_reports_a_boolean_and_detail(self):
        result = server.check_runtime_isolation()  # re-exported for embedders
        self.assertIn(result['available'], (True, False))
        self.assertTrue(result.get('node') if result['available'] else result.get('error'))


if __name__ == '__main__':
    unittest.main()
