#!/usr/bin/env python3
"""Local OpenAI-compatible Chat Completions proxy backed by Tinker (`TmlV0Renderer`).

Allows off-the-shelf agent harnesses (`pi`, `opencode`, etc.) to run against the exact same
Tinker base model (`thinkingmachines/Inkling-2-Mini:peft:65536:free`) as SourceMedic,
with full native tool calling, streaming SSE support, and per-tag token/call accounting.
"""
from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
import time
import traceback
from typing import Any
import uuid


def _ensure_tinker_key() -> None:
    if os.environ.get("TINKER_API_KEY"):
        return
    for fn in ("tinker2", "tinker"):
        p = Path.home() / fn
        if p.is_file():
            os.environ["TINKER_API_KEY"] = p.read_text(encoding="utf-8").strip()
            return


class TinkerOpenAIBridge:
    def __init__(self, model: str, effort: float = 0.5, default_max_tokens: int = 8192, timeout_s: float = 120.0) -> None:
        _ensure_tinker_key()
        import tinker
        from tinker import types
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer

        self.model = model
        self.effort = float(effort)
        self.default_max_tokens = int(default_max_tokens)
        self.timeout_s = float(timeout_s)
        self._types = types
        self._tokenizer = get_tokenizer(model)
        rname = model_info.get_recommended_renderer_name(model)
        self._renderer = get_renderer(rname, self._tokenizer)
        self._stop_seqs = self._renderer.get_stop_sequences()
        self._sc = tinker.ServiceClient()
        self._sampler = self._sc.create_sampling_client(base_model=model)
        self._stats_lock = threading.Lock()
        self._stats: dict[str, dict[str, int]] = {}

    def record_usage(self, tag: str, prompt_tokens: int, completion_tokens: int) -> None:
        with self._stats_lock:
            entry = self._stats.setdefault(tag, {"calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "errors": 0})
            entry["calls"] += 1
            entry["prompt_tokens"] += int(prompt_tokens)
            entry["completion_tokens"] += int(completion_tokens)

    def record_error(self, tag: str) -> None:
        with self._stats_lock:
            entry = self._stats.setdefault(tag, {"calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "errors": 0})
            entry["errors"] += 1

    def get_stats(self, reset: bool = False) -> dict[str, Any]:
        with self._stats_lock:
            snap = json.loads(json.dumps(self._stats))
            if reset:
                self._stats.clear()
            return snap

    def _convert_openai_request(self, body: dict[str, Any]) -> list[dict[str, Any]]:
        raw_messages = body.get("messages") or []
        raw_tools = body.get("tools") or []

        system_parts: list[str] = []
        non_system: list[dict[str, Any]] = []
        for m in raw_messages:
            role = m.get("role", "user")
            content = m.get("content")
            if role in ("system", "developer"):
                if isinstance(content, str):
                    system_parts.append(content)
                elif isinstance(content, list):
                    texts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
                    system_parts.append("\n".join(texts))
            else:
                non_system.append(m)

        out: list[dict[str, Any]] = []
        if system_parts:
            out.append({"role": "system", "content": "\n\n".join(p for p in system_parts if p)})
        if raw_tools:
            # Normalize OpenAI tool specs for tml_renderers
            norm_tools = []
            for t in raw_tools:
                if not isinstance(t, dict):
                    continue
                fn = t.get("function") or {}
                norm_tools.append({
                    "type": t.get("type") or "function",
                    "function": {
                        "name": fn.get("name", ""),
                        "description": fn.get("description") or "",
                        "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
                    },
                })
            if norm_tools:
                out.append({"role": "tool_declare", "content": json.dumps(norm_tools, separators=(",", ":"))})

        # Track tool_call_id -> name so tool responses always carry name
        call_id_to_name: dict[str, str] = {}
        for m in non_system:
            role = m.get("role", "user")
            content = m.get("content")
            if isinstance(content, list):
                parts: list[dict[str, Any]] = []
                for p in content:
                    if not isinstance(p, dict):
                        continue
                    ptype = p.get("type")
                    if ptype in ("text", "output_text", "input_text"):
                        parts.append({"type": "text", "text": str(p.get("text") or "")})
                    elif ptype in ("thinking", "reasoning"):
                        if role == "assistant":
                            parts.append({"type": "thinking", "thinking": str(p.get("thinking") or p.get("text") or "")})
                    elif ptype == "image_url":
                        parts.append(p)
                norm_content: Any = parts if parts else ""
            elif content is None:
                norm_content = ""
            else:
                norm_content = str(content)

            msg: dict[str, Any] = {"role": role, "content": norm_content}
            if role == "assistant":
                reasoning = m.get("reasoning_content") or m.get("reasoning")
                if reasoning and isinstance(norm_content, str):
                    parts_a: list[dict[str, Any]] = [{"type": "thinking", "thinking": str(reasoning)}]
                    if norm_content:
                        parts_a.append({"type": "text", "text": norm_content})
                    msg["content"] = parts_a
                tcs = m.get("tool_calls") or []
                if tcs:
                    norm_tcs = []
                    for tc in tcs:
                        tc_id = str(tc.get("id") or f"call_{uuid.uuid4().hex[:8]}")
                        fn = tc.get("function") or {}
                        fn_name = str(fn.get("name") or "")
                        fn_args = fn.get("arguments")
                        if not isinstance(fn_args, str):
                            fn_args = json.dumps(fn_args or {})
                        # Validate JSON object for tml_renderers
                        try:
                            parsed_args = json.loads(fn_args)
                            if not isinstance(parsed_args, dict):
                                fn_args = "{}"
                        except Exception:
                            fn_args = "{}"
                        call_id_to_name[tc_id] = fn_name
                        norm_tcs.append({
                            "type": "function",
                            "id": tc_id,
                            "function": {"name": fn_name, "arguments": fn_args},
                        })
                    msg["tool_calls"] = norm_tcs
            elif role == "tool":
                tc_id = str(m.get("tool_call_id") or "")
                msg["tool_call_id"] = tc_id
                name = m.get("name") or call_id_to_name.get(tc_id) or "tool"
                msg["name"] = str(name)
                if not isinstance(msg["content"], str):
                    msg["content"] = "".join(p.get("text", "") for p in msg["content"] if p.get("type") == "text")
            out.append(msg)
        return out

    def complete(self, body: dict[str, Any], tag: str = "default") -> dict[str, Any]:
        messages = self._convert_openai_request(body)
        effort = self.effort
        re_val = body.get("reasoning_effort")
        if re_val in ("none", "off"):
            effort = 0.0
        elif re_val == "low":
            effort = 0.25
        elif re_val == "medium":
            effort = 0.5
        elif re_val == "high":
            effort = 0.85

        model_input = self._renderer.build_generation_prompt(messages, effort=effort)
        prompt_tokens = model_input.length

        max_tokens = body.get("max_completion_tokens") or body.get("max_tokens") or self.default_max_tokens
        max_tokens = max(64, min(int(max_tokens), 24576))
        # Stay inside 65536 context window; raise ValueError (HTTP 400) if prompt itself exceeds window
        if prompt_tokens >= 65400:
            raise ValueError(f"context_length_exceeded: prompt has {prompt_tokens} tokens (limit 65536)")
        available = max(64, 65450 - prompt_tokens)
        max_tokens = min(max_tokens, available)

        temperature = body.get("temperature")
        temperature = 0.0 if temperature is None else float(temperature)
        top_p = float(body.get("top_p", 1.0))

        params = self._types.SamplingParams(
            max_tokens=max_tokens,
            temperature=temperature,
            top_p=top_p,
            stop=self._stop_seqs,
        )
        res = self._sampler.sample(prompt=model_input, num_samples=1, sampling_params=params).result(timeout=self.timeout_s)
        seq = res.sequences[0]
        tokens = list(seq.tokens)
        completion_tokens = len(tokens)
        self.record_usage(tag, prompt_tokens, completion_tokens)

        parsed_msg, termination = self._renderer.parse_response(tokens)
        content_raw = parsed_msg.get("content")
        text_parts: list[str] = []
        thinking_parts: list[str] = []
        if isinstance(content_raw, str):
            text_parts.append(content_raw)
        elif isinstance(content_raw, list):
            for part in content_raw:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    text_parts.append(str(part.get("text") or ""))
                elif part.get("type") == "thinking":
                    thinking_parts.append(str(part.get("thinking") or ""))

        text = "".join(text_parts)
        thinking = "".join(thinking_parts)

        tool_calls_out = []
        for idx, tc in enumerate(parsed_msg.get("tool_calls") or []):
            tc_id = getattr(tc, "id", None) or f"call_{uuid.uuid4().hex[:10]}"
            fn = getattr(tc, "function", None)
            fn_name = getattr(fn, "name", "") if fn is not None else ""
            fn_args = getattr(fn, "arguments", "{}") if fn is not None else "{}"
            if not isinstance(fn_args, str):
                fn_args = json.dumps(fn_args)
            tool_calls_out.append({
                "index": idx,
                "id": tc_id,
                "type": "function",
                "function": {"name": fn_name, "arguments": fn_args},
            })

        finish_reason = "tool_calls" if tool_calls_out else ("length" if completion_tokens >= max_tokens else "stop")
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex[:16]}",
            "created": int(time.time()),
            "model": body.get("model") or "inkling-2-mini",
            "text": text,
            "thinking": thinking,
            "tool_calls": tool_calls_out,
            "finish_reason": finish_reason,
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
        }


def make_handler(bridge: TinkerOpenAIBridge):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            pass

        def _send_json(self, code: int, obj: Any) -> None:
            data = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path.startswith("/v1/models") or self.path == "/models":
                self._send_json(200, {
                    "object": "list",
                    "data": [{
                        "id": "inkling-2-mini",
                        "object": "model",
                        "created": 1700000000,
                        "owned_by": "thinkingmachines",
                    }],
                })
                return
            if self.path.startswith("/stats"):
                reset = "reset=1" in self.path
                self._send_json(200, bridge.get_stats(reset=reset))
                return
            if self.path == "/health":
                self._send_json(200, {"ok": True, "model": bridge.model, "effort": bridge.effort})
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            if not self.path.startswith("/v1/chat/completions") and not self.path.startswith("/chat/completions"):
                self._send_json(404, {"error": "not_found"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b"{}"
            # Allow callers to tag runs via Bearer token or X-Eval-Tag header
            auth = self.headers.get("Authorization") or ""
            tag = self.headers.get("X-Eval-Tag") or (auth[7:].strip() if auth.lower().startswith("bearer ") else "default")
            try:
                body = json.loads(raw.decode("utf-8"))
                out = bridge.complete(body, tag=tag)
            except ValueError as exc:
                bridge.record_error(tag)
                self._send_json(400, {"error": {"message": str(exc), "type": "invalid_request_error", "code": "context_length_exceeded"}})
                return
            except Exception as exc:
                bridge.record_error(tag)
                traceback.print_exc(file=sys.stderr)
                self._send_json(500, {"error": {"message": str(exc), "type": type(exc).__name__}})
                return

            stream = bool(body.get("stream"))
            if not stream:
                msg: dict[str, Any] = {"role": "assistant", "content": out["text"] or (None if out["tool_calls"] else "")}
                if out["thinking"]:
                    msg["reasoning_content"] = out["thinking"]
                if out["tool_calls"]:
                    msg["tool_calls"] = [
                        {"id": tc["id"], "type": "function", "function": tc["function"]}
                        for tc in out["tool_calls"]
                    ]
                self._send_json(200, {
                    "id": out["id"],
                    "object": "chat.completion",
                    "created": out["created"],
                    "model": out["model"],
                    "choices": [{"index": 0, "message": msg, "finish_reason": out["finish_reason"]}],
                    "usage": out["usage"],
                })
                return

            # Streaming SSE response (OpenAI Chat Completions format)
            chunks: list[dict[str, Any]] = []
            base = {"id": out["id"], "object": "chat.completion.chunk", "created": out["created"], "model": out["model"]}
            # First chunk with role
            chunks.append({**base, "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}]})
            if out["thinking"]:
                chunks.append({**base, "choices": [{"index": 0, "delta": {"reasoning_content": out["thinking"]}, "finish_reason": None}]})
            if out["text"]:
                chunks.append({**base, "choices": [{"index": 0, "delta": {"content": out["text"]}, "finish_reason": None}]})
            if out["tool_calls"]:
                chunks.append({**base, "choices": [{"index": 0, "delta": {"tool_calls": out["tool_calls"]}, "finish_reason": None}]})
            chunks.append({
                **base,
                "choices": [{"index": 0, "delta": {}, "finish_reason": out["finish_reason"]}],
                "usage": out["usage"],
            })

            payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
            data = payload.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=47999)
    ap.add_argument("--model", default="thinkingmachines/Inkling-2-Mini:peft:65536:free")
    ap.add_argument("--effort", type=float, default=0.5)
    ap.add_argument("--max-tokens", type=int, default=8192)
    args = ap.parse_args()

    bridge = TinkerOpenAIBridge(model=args.model, effort=args.effort, default_max_tokens=args.max_tokens)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(bridge))
    print(json.dumps({"ok": True, "url": f"http://{args.host}:{args.port}", "model": args.model, "effort": args.effort}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
