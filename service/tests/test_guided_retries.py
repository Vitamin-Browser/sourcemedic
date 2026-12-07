import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from guided_inference import UnifiedManifestClient  # noqa: E402


class Overloaded(BaseHTTPRequestHandler):
    calls = 0

    def do_POST(self):
        Overloaded.calls += 1
        self.send_response(503)
        self.send_header("Retry-After", "0")
        self.end_headers()
        self.wfile.write(b'{"error":"overloaded"}')

    def log_message(self, *args):
        pass


class RetryTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Overloaded)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1/chat/completions"
        Overloaded.calls = 0

    def client(self, **kw):
        return UnifiedManifestClient(backend="vllm", base_url=f"http://127.0.0.1:{self.server.server_port}", **kw)

    def test_overload_is_retried_with_backoff(self):
        with patch("guided_inference.time.sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "HTTP 503"):
                self.client(max_retries=2)._http_post_json(self.url, {})
        self.assertEqual((Overloaded.calls, sleep.call_count), (3, 2))

    def test_a_pass_through_does_not_retry(self):
        with self.assertRaisesRegex(RuntimeError, "HTTP 503"):
            self.client(max_retries=0)._http_post_json(self.url, {})
        self.assertEqual(Overloaded.calls, 1)


if __name__ == "__main__":
    unittest.main()
