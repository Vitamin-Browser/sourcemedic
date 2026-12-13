"""Tests for SourceMedic's native Pi provider backend (`--backend pi` / `PiClient`)."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "scripts"))

import server  # noqa: E402
from guided_inference import make_model_client  # noqa: E402
from map_service import MapService  # noqa: E402


def _anthropic_sse_response(text: str, model: str = "claude-haiku-5-5") -> bytes:
    events = [
        ("message_start", {
            "type": "message_start",
            "message": {
                "id": "msg_test_1",
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 42, "output_tokens": 0},
            },
        }),
        ("content_block_start", {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "text", "text": ""},
        }),
        ("content_block_delta", {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": text},
        }),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": 19},
        }),
        ("message_stop", {"type": "message_stop"}),
    ]
    return "".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events).encode("utf-8")


def _extract_unit_ids(user_text: str) -> list[str]:
    ids = re.findall(r"### Unit\s+`([^`]+)`", user_text)
    if ids:
        return list(dict.fromkeys(ids))
    return list(dict.fromkeys(re.findall(r"\bu_\d+\b", user_text)))


def _build_cluster_reply(user_text: str) -> str:
    unit_ids = _extract_unit_ids(user_text) or ["u_0"]
    units = {}
    for idx, uid in enumerate(unit_ids):
        if "Bindings to rename" in user_text:
            units[uid] = {
                "restored_name": f"computeSum{idx or ''}",
                "summary": "Adds two numbers",
                "renames": {"b": "left", "c": "right"},
            }
        else:
            units[uid] = {
                "restored_name": f"computeSum{idx or ''}",
                "summary": "Adds two numbers",
                "code": "function computeSum(left, right) {\n  return left + right;\n}",
            }
    return json.dumps({
        "module_path": "src/math.js",
        "module_summary": "Arithmetic helpers",
        "units": units,
        "type_names": {},
        "callee_hints": {},
        "property_names": {},
    })


class PiBackendTests(unittest.TestCase):
    def test_resolve_backend_supports_pi(self):
        clean_env = {
            "TINKER_API_KEY": "",
            "SOURCEMEDIC_CHECKPOINT": "",
            "TINKER_CHECKPOINT": "",
            "SOURCEMEDIC_PROVIDER": "",
            "SOURCEMEDIC_PI_ACCOUNTS_DIR": "",
        }
        with patch.dict("os.environ", clean_env, clear=False):
            self.assertEqual(server._resolve_backend("pi"), "pi")
            self.assertEqual(server._resolve_backend("auto", provider="anthropic"), "pi")
            self.assertEqual(server._resolve_backend("auto", pi_accounts_dir="/tmp/pi-accounts"), "pi")
            self.assertEqual(server._resolve_backend("auto"), "openai_compat")
            # Explicit --base-url still prefers openai_compat in auto mode.
            self.assertEqual(server._resolve_backend("auto", base_url="http://127.0.0.1:8000", provider="anthropic"), "openai_compat")

    def test_pi_client_reads_vitamin_claude_oauth_switches_haiku_sonnet_and_maps(self):
        seen_requests: list[tuple[dict[str, str], dict]] = []

        class AnthropicMockHandler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                seen_requests.append((hdrs, body))
                user_texts = []
                for m in body.get("messages") or []:
                    if m.get("role") != "user":
                        continue
                    c = m.get("content")
                    if isinstance(c, str):
                        user_texts.append(c)
                    elif isinstance(c, list):
                        user_texts.extend(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text")
                joined = "\n".join(user_texts)
                reply = '{"ok": true}' if "PING_JSON" in joined else _build_cluster_reply(joined)
                raw = _anthropic_sse_response(reply, model=body.get("model", "claude-haiku-5-5"))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), AnthropicMockHandler)
        threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        mock_base = f"http://127.0.0.1:{httpd.server_address[1]}"

        with tempfile.TemporaryDirectory(prefix="sm-pi-test-") as tmp:
            home = Path(tmp)
            accounts_dir = home / "pi-accounts"
            accounts_dir.mkdir(parents=True)
            (accounts_dir / "anthropic.json").write_text(json.dumps({
                "type": "oauth",
                "access": "sk-ant-oat-fixture-claude-sub",
                "refresh": "fixture-refresh",
                "expires": int((time.time() + 3600) * 1000),
                "vitaminAccountId": "acct-test-1",
            }), encoding="utf-8")
            (home / "cloud.json").write_text(json.dumps({
                "provider": "anthropic",
                "model": "claude-opus-5-5",
                "lightModel": "claude-haiku-5-5",
            }), encoding="utf-8")

            # 1. Auto-resolve from Vitamin's cloud.json + pi-accounts -> anthropic / claude-haiku-5-5
            client = make_model_client(
                "pi",
                model="auto",
                base_url=mock_base,
                pi_accounts_dir=str(accounts_dir),
            )
            self.addCleanup(client.close)
            self.assertEqual(client.provider, "anthropic")
            self.assertEqual(client.model, "claude-haiku-5-5")

            # Create a tiny valid PNG for multimodal grounding check.
            from PIL import Image
            shot = home / "shot.png"
            Image.new("RGB", (64, 40), color=(20, 40, 80)).save(shot, format="PNG")

            samples = client.sample_json(
                messages=[
                    {"role": "system", "content": "Return JSON."},
                    {"role": "user", "content": "PING_JSON turn 1"},
                    {"role": "assistant", "content": '{"draft": 1}'},
                    {"role": "user", "content": "PING_JSON turn 2"},
                ],
                image_path=str(shot),
                max_tokens=512,
            )
            self.assertEqual(samples[0]["parsed"], {"ok": True})
            hdrs, req_body = seen_requests[-1]
            self.assertEqual(hdrs.get("authorization"), "Bearer sk-ant-oat-fixture-claude-sub")
            self.assertEqual(req_body["model"], "claude-haiku-5-5")
            self.assertEqual(len(req_body["messages"]), 3)  # user, assistant, user
            first_user_blocks = req_body["messages"][0]["content"]
            self.assertTrue(any(isinstance(b, dict) and b.get("type") == "image" for b in first_user_blocks))

            # 2. Explicit Sonnet alias (`sonnet`) resolves to claude-sonnet-5-5 and works end-to-end in MapService!
            sonnet_client = make_model_client(
                "pi",
                provider="anthropic",
                model="sonnet",
                base_url=mock_base,
                pi_accounts_dir=str(accounts_dir),
            )
            self.addCleanup(sonnet_client.close)
            self.assertEqual(sonnet_client.provider, "anthropic")
            self.assertEqual(sonnet_client.model, "claude-sonnet-5-5")

            svc = MapService(
                get_client=lambda: sonnet_client,
                provenance={"backend": "pi", "provider": sonnet_client.provider, "base_model": sonnet_client.model},
            )
            res = svc.map_asset({
                "code": "function a(b,c){return b+c}console.log(a(1,2));",
                "filename": "app.js",
                "mode": "recovered",
            })
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["origin"], "recovered")
            self.assertEqual(res["provenance"]["backend"], "pi")
            self.assertEqual(res["provenance"]["provider"], "anthropic")
            self.assertEqual(res["provenance"]["base_model"], "claude-sonnet-5-5")
            self.assertEqual(seen_requests[-1][1]["model"], "claude-sonnet-5-5")
            sources_joined = "\n".join(res["source_map"].get("sourcesContent") or [])
            self.assertIn("computeSum", sources_joined)


if __name__ == "__main__":
    unittest.main()
