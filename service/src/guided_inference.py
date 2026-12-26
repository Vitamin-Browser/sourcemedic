#!/usr/bin/env python3
"""SourceMedic's model clients: guided JSON sampling with per-token confidences, Pi providers, and Tinker chat.

Three backends, one interface (`make_model_client`):
  1. `openai_compat`: any OpenAI-compatible `/v1/chat/completions` server: vLLM, SGLang, llama.cpp
                      `llama-server`, Ollama (`/v1`), Gemini's OpenAI endpoint, OpenAI, or Vitamin's
                      local model proxy. Strict `json_schema` response formats (grammar-constrained on
                      vLLM/SGLang/llama.cpp) and `logprobs`; a server that rejects an optional field gets
                      the request again without it (`OPTIONAL_FIELD_STAGES`).
  2. `pi`           : Pi (`@earendil-works/pi-ai`) providers via a persistent Node worker: Claude Pro/Max,
                      ChatGPT, GitHub Copilot, Gemini, xAI, DeepSeek, etc., reusing Vitamin's shared
                      `~/.sliverback/pi-accounts` OAuth/API-key credentials and `cloud.json` selection.
  3. `tinker`       : Thinking Machines Tinker `SamplingClient` (Inkling-2-Mini + PEFT LoRA; parallel
                      samples with exact per-token logprobs). It is the one backend that is not an HTTP
                      chat server, so it renders prompts itself with the model's cookbook renderer.

Restoration answers are sampled under a JSON schema (`build_cluster_restoration_schema`) with
per-token logprobs; `extract_symbol_confidences_from_pieces` and `extract_symbol_logprobs` turn
them into per-name confidences, and `extract_symbol_alternatives` reads the runner-up names.

`TinkerClient.sample_chat` runs an OpenAI chat completion with tools on Tinker: OpenAI messages and
`tools` are rendered in the cookbook renderer's own tool format and the reply is parsed back into
OpenAI `tool_calls` (see `openai_messages_to_cookbook` and `parse_chat_response`). An OpenAI-compatible
server takes chat requests as they are, so a server in front of one passes them through instead. That
rendering lives in `RenderedChatClient` (renderer from `load_cookbook_renderer`): another token-level
sampler of a cookbook model subclasses it and only supplies `_sample_sequence`.
"""

from __future__ import annotations

import json
import math
import os
import random
import re
import time
from typing import Any
import urllib.error
import urllib.request

from cluster_prompt import parse_cluster_json as parse_manifest_json
from model_release import DEFAULT_TINKER_BASE_MODEL as DEFAULT_TINKER_MODEL, resolve_hf_model

JS_ID_PATTERN = r"^[A-Za-z_$][A-Za-z0-9_$]{0,48}$"


def build_cluster_restoration_schema(
    *,
    unit_ids: list[str],
    latent_type_ids: list[str] | None = None,
    callee_symbols: list[str] | None = None,
    property_families: list[str] | None = None,
    unit_bindings: dict[str, list[str]] | None = None,
    mode: str = "rewrite",
) -> dict[str, Any]:
    """Strict JSON Schema for joint cluster-level translation + top-down callee hinting + domain type naming.

    Compatible with OpenAI / vLLM / SGLang / llama.cpp / Ollama structured outputs (no unsupported `not`).
    Allows a multimodal VLM conditioned on screenshot + rendered DOM + cluster context to restore every
    unit in a cohesive cluster, name shared latent domain structs, and emit top-down `callee_hints` in
    one guided decoding pass!
    """
    unit_props: dict[str, Any] = {}
    for uid in unit_ids:
        if mode == "rename_manifest":
            b_keys = (unit_bindings or {}).get(str(uid)) or []
            ren_schema: dict[str, Any] = {
                "type": "object",
                "additionalProperties": {"type": "string", "pattern": JS_ID_PATTERN},
            }
            if b_keys:
                ren_schema["properties"] = {str(k): {"type": "string", "pattern": JS_ID_PATTERN} for k in b_keys}
            unit_props[str(uid)] = {
                "type": "object",
                "properties": {
                    "restored_name": {"type": "string", "pattern": JS_ID_PATTERN},
                    "summary": {"type": "string", "minLength": 2, "maxLength": 180},
                    "renames": ren_schema,
                },
                "required": ["restored_name", "summary", "renames"],
                "additionalProperties": False,
            }
        else:
            unit_props[str(uid)] = {
                "type": "object",
                "properties": {
                    "restored_name": {"type": "string", "pattern": JS_ID_PATTERN},
                    "summary": {"type": "string", "minLength": 2, "maxLength": 180},
                    "code": {"type": "string", "minLength": 1},
                },
                "required": ["restored_name", "summary", "code"],
                "additionalProperties": False,
            }

    type_props = {
        str(tid): {
            "type": "object",
            "properties": {
                "name": {"type": "string", "pattern": JS_ID_PATTERN},
                "summary": {"type": "string", "minLength": 2, "maxLength": 160},
            },
            "required": ["name", "summary"],
            "additionalProperties": False,
        }
        for tid in (latent_type_ids or [])
    }

    callee_props = {
        str(sym): {
            "type": "object",
            "properties": {
                "name": {"type": "string", "pattern": JS_ID_PATTERN},
                "role": {"type": "string", "minLength": 2, "maxLength": 120},
            },
            "required": ["name", "role"],
            "additionalProperties": False,
        }
        for sym in (callee_symbols or [])
    }

    return {
        "type": "object",
        "properties": {
            "module_path": {"type": "string", "minLength": 3, "maxLength": 160},
            "module_summary": {"type": "string", "minLength": 4, "maxLength": 220},
            "units": {
                "type": "object",
                "properties": unit_props,
                "required": [str(u) for u in unit_ids],
                "additionalProperties": False,
            },
            "type_names": {
                "type": "object",
                "properties": type_props,
                "required": list(type_props.keys()),
                "additionalProperties": False,
            },
            "callee_hints": {
                "type": "object",
                "properties": callee_props,
                "required": list(callee_props.keys()),
                "additionalProperties": False,
            },
            "property_names": {
                "type": "object",
                "properties": {
                    str(fid): {"type": "string", "pattern": JS_ID_PATTERN}
                    for fid in (property_families or [])
                },
                "additionalProperties": False,
            },
        },
        "required": ["module_path", "module_summary", "units", "type_names", "callee_hints", "property_names"],
        "additionalProperties": False,
    }


def extract_symbol_alternatives(
    lp_items: list[dict[str, Any]] | None,
    *,
    max_alts: int = 4,
) -> dict[str, list[dict[str, Any]]]:
    """Extract zero-extra-call alternative identifier candidates from `top_logprobs` of each manifest value.

    Only alternatives whose token also closes the JSON string (for example `total"` or `total",`)
    are complete names, and only for them is the token probability the probability of the whole
    name. A bare alternative such as `is` may be the start of `isOpen`; its continuation is
    unknown, so it is skipped rather than proposed as a truncated name. With tokenizers that keep
    the closing quote in a separate token this yields few or no alternatives.
    """
    if not lp_items:
        return {}
    pieces = [str(it.get("token", "")) for it in lp_items]
    starts: list[int] = []
    full = ""
    for piece in pieces:
        starts.append(len(full))
        full += piece
    ends = starts[1:] + [len(full)]
    id_re = re.compile(JS_ID_PATTERN)
    out: dict[str, list[dict[str, Any]]] = {}
    tok = 0
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        key, chosen = m.group(1), m.group(2)
        if key in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        while tok < len(pieces) and ends[tok] <= v_start:
            tok += 1
        if tok >= len(pieces):
            break
        # Only use top_logprobs directly when the value fits inside one token (exact full-name probability).
        if ends[tok] < v_end:
            continue
        top_list = lp_items[tok].get("top_logprobs")
        if not isinstance(top_list, list):
            continue
        alts: list[dict[str, Any]] = []
        seen: set[str] = {chosen}
        for alt in top_list:
            closed = re.match(r'^\s*([A-Za-z_$][A-Za-z0-9_$]*)"', str(alt.get("token", "")))
            if not closed:
                continue
            raw_tok = closed.group(1)
            lp = alt.get("logprob")
            if raw_tok in seen or lp is None or not id_re.match(raw_tok):
                continue
            seen.add(raw_tok)
            prob = float(math.exp(max(-30.0, min(0.0, float(lp)))))
            if prob >= 0.01:
                alts.append({"name": raw_tok, "weight": round(prob, 4), "source": "top_logprobs"})
            if len(alts) >= max_alts:
                break
        if alts:
            out[key] = alts
    return out


def extract_symbol_logprobs(
    token_texts: list[str],
    token_logprobs: list[float | None] | None,
) -> dict[str, dict[str, float]]:
    """Joint log-probability of each proposed `"key": "value"` name in a JSON manifest output.

    Returns `{key: {"logp": sum of token log-probabilities, "tokens": n, "first": first token's}}`
    over the tokens that overlap the value. Unlike the length-normalised `confidences`, the sum is
    the model's probability of the whole name, so names can be compared and combined (a product of
    probabilities is a sum of log-probabilities). A key is omitted when any of its tokens lacks a
    log-probability: unknown is never replaced by a made-up value.
    """
    if not token_texts or not token_logprobs or len(token_texts) != len(token_logprobs):
        return {}
    starts: list[int] = []
    full = ""
    for piece in token_texts:
        starts.append(len(full))
        full += piece
    ends = starts[1:] + [len(full)]
    out: dict[str, dict[str, float]] = {}
    tok = 0
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        key = m.group(1)
        if key in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        while tok < len(token_texts) and ends[tok] <= v_start:
            tok += 1
        lps: list[float] = []
        i = tok
        while i < len(token_texts) and starts[i] < v_end:
            lps.append(token_logprobs[i])  # type: ignore[arg-type]
            i += 1
        if not lps or any(lp is None for lp in lps):
            continue
        clean = [max(-30.0, min(0.0, float(lp))) for lp in lps]
        out[key] = {"logp": round(sum(clean), 4), "tokens": len(clean), "first": round(clean[0], 4)}
    return out


def extract_symbol_confidences_from_pieces(
    token_texts: list[str],
    token_logprobs: list[float],
) -> dict[str, float]:
    """Compute exact length-normalized probability `exp(mean(logp))` for every `"key": "value"` in JSON output."""
    if not token_texts or len(token_texts) != len(token_logprobs):
        return {}
    full = ""
    char_lp: list[float] = []
    for piece, lp in zip(token_texts, token_logprobs):
        lp_val = float(lp) if lp is not None else -0.5
        full += piece
        char_lp.extend([lp_val] * len(piece))

    confs: dict[str, float] = {}
    for m in re.finditer(r'"([^"\\]{1,64})"\s*:\s*"([^"\\]{1,80})"', full):
        k = m.group(1)
        if k in ("virtualPath", "summary"):
            continue
        v_start, v_end = m.start(2), m.end(2)
        if v_end > v_start and v_end <= len(char_lp):
            mean_lp = sum(char_lp[v_start:v_end]) / float(v_end - v_start)
            confs[k] = round(math.exp(max(-10.0, min(0.0, mean_lp))), 4)
    return confs


# --- OpenAI chat completions with tools on the Tinker backend -------------------------------------
#
# `TinkerClient.sample_chat` takes an OpenAI chat request (messages with `tool_calls` and
# `tool` results, plus `tools`), renders it in the cookbook renderer's own tool format (for Inkling's
# `tml_v0`: a `tool_declare` system message and `invoke_tool_json` model messages), samples, and parses
# the reply back into an OpenAI assistant message. The helpers below are pure so they can be tested
# with the real renderer offline or with a stand-in.

# Output budget when the caller sets none: room for an agent to write a whole file, well inside a
# 65536-token context. A caller's `max_tokens` is honoured up to what the context window leaves.
DEFAULT_CHAT_MAX_TOKENS = 8192
# The ids tml-renderers makes up when parsing (`functions.<name>:<index>`): the same in every turn, so
# they are replaced with unique ids (an agent matches tool results to calls by id).
_SYNTHETIC_TOOL_CALL_ID = re.compile(r"^functions\.[^:]*:\d+$")
_SPECIAL_TOKEN_TEXT = re.compile(r"<\|[a-z0-9_]+\|>")
# One model message in the Inkling (TMLv0) format, as the tokenizer decodes it:
# `<|message_model|>HEADER<|content_KIND|>BODY<|end_message|>`.
_TML_MODEL_PART = re.compile(
    r"<\|message_model\|>([^<]*)<\|(content_[a-z_]+)\|>(.*?)"
    r"(?=<\|end_message\|>|<\|message_[a-z]+\|>|<\|content_model_end_sampling\|>|$)",
    re.S,
)
UNPARSED_TOOL_CALL_NOTE = "[The model wrote a tool call that could not be parsed, so it was not run: {raw}]"
TRUNCATED_TOOL_CALL_NOTE = "[The reply reached its token limit inside a tool call, so the call was not run: {raw}]"


class ContextWindowExceededError(ValueError):
    """The prompt alone fills the model's context window (worded like OpenAI's error, which agents detect)."""

    code = "context_length_exceeded"

    def __init__(self, prompt_tokens: int, context_window: int) -> None:
        self.prompt_tokens = int(prompt_tokens)
        self.context_window = int(context_window)
        super().__init__(
            f"This model's maximum context length is {self.context_window} tokens. However, your messages "
            f"resulted in {self.prompt_tokens} tokens. Please reduce the length of the messages.")


def model_context_window(model: str) -> int | None:
    """The context length a Tinker model id states (`...:peft:65536:free` -> 65536), else None."""
    m = re.search(r":(\d{4,7})(?=:|$)", str(model or ""))
    return int(m.group(1)) if m else None


def openai_tools_to_tool_specs(tools: list[Any] | None) -> list[dict[str, Any]]:
    """OpenAI `tools` (`{type: 'function', function: {name, description, parameters}}`) as cookbook ToolSpecs."""
    specs: list[dict[str, Any]] = []
    for tool in tools or []:
        if not isinstance(tool, dict) or tool.get("type", "function") != "function":
            continue
        fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = fn.get("name")
        if not isinstance(name, str) or not name:
            continue
        params = fn.get("parameters")
        specs.append({
            "name": name,
            "description": str(fn.get("description") or ""),
            "parameters": params if isinstance(params, dict) else {"type": "object", "properties": {}},
        })
    return specs


def _openai_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(p.get("text") or "") for p in content
            if isinstance(p, dict) and p.get("type") in (None, "text", "input_text", "output_text"))
    return ""


def _openai_user_content(content: Any) -> Any:
    """User content: a string, or text and image/audio parts (the renderer reads OpenAI image parts)."""
    if not isinstance(content, list):
        return _openai_text(content)
    parts: list[dict[str, Any]] = []
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind in (None, "text", "input_text"):
            parts.append({"type": "text", "text": str(part.get("text") or "")})
        elif kind in ("image_url", "input_audio", "image"):
            parts.append(dict(part))
    if all(p["type"] == "text" for p in parts):
        return "\n".join(p["text"] for p in parts)
    return parts


def _tool_call_arguments(raw: Any) -> str:
    """Arguments as the JSON text of an object (the renderer writes each argument separately)."""
    if isinstance(raw, dict):
        return json.dumps(raw, ensure_ascii=False)
    text = raw if isinstance(raw, str) else ""
    if not text.strip():
        return "{}"
    try:
        value = json.loads(text)
    except ValueError:
        value = None
    # A call whose arguments were not an object still goes back to the model, as the raw text.
    return text if isinstance(value, dict) else json.dumps({"_raw_arguments": text}, ensure_ascii=False)


def _cookbook_tool_call(call_id: str, name: str, arguments: str) -> Any:
    try:
        from tinker_cookbook.renderers.base import ToolCall
    except ImportError:
        return {"id": call_id, "type": "function", "function": {"name": name, "arguments": arguments}}
    return ToolCall(id=call_id, function=ToolCall.FunctionBody(name=name, arguments=arguments))


def openai_messages_to_cookbook(
    messages: list[dict[str, Any]],
    tools: list[Any] | None = None,
    *,
    renderer: Any,
    keep_reasoning: bool = False,
) -> list[dict[str, Any]]:
    """OpenAI chat messages (+ `tools`) as cookbook Messages for `renderer.build_generation_prompt`.

    The leading system/developer messages become the system prompt; with tools,
    `renderer.create_conversation_prefix_with_tools` places the renderer's tool declaration after it.
    Assistant `tool_calls` (and a legacy `function_call`) become cookbook ToolCalls; a `tool` result
    keeps its `tool_call_id` and gets the tool's `name` from the call it answers when it has none.
    With `keep_reasoning` (training data), an assistant message's `reasoning_content` becomes its
    thinking part, ahead of its text.
    """
    msgs = [m for m in messages or [] if isinstance(m, dict)]
    i = 0
    system_texts: list[str] = []
    while i < len(msgs) and msgs[i].get("role") in ("system", "developer"):
        text = _openai_text(msgs[i].get("content"))
        if text:
            system_texts.append(text)
        i += 1
    system_prompt = "\n\n".join(system_texts)
    specs = openai_tools_to_tool_specs(tools)
    out: list[dict[str, Any]] = []
    if specs:
        out.extend(renderer.create_conversation_prefix_with_tools(specs, system_prompt))
    elif system_prompt:
        out.append({"role": "system", "content": system_prompt})
    names_by_id: dict[str, str] = {}
    for idx, m in enumerate(msgs[i:], start=i):
        role = m.get("role")
        if role in ("system", "developer"):
            out.append({"role": "system", "content": _openai_text(m.get("content"))})
        elif role == "user":
            out.append({"role": "user", "content": _openai_user_content(m.get("content"))})
        elif role == "assistant":
            calls = [c for c in (m.get("tool_calls") or []) if isinstance(c, dict)]
            if not calls and isinstance(m.get("function_call"), dict):
                calls = [{"id": f"call_{idx}", "type": "function", "function": m["function_call"]}]
            converted = []
            for n, call in enumerate(calls):
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                name = str(fn.get("name") or "")
                call_id = str(call.get("id") or f"call_{idx}_{n}")
                names_by_id[call_id] = name
                converted.append(_cookbook_tool_call(call_id, name, _tool_call_arguments(fn.get("arguments"))))
            message: dict[str, Any] = {"role": "assistant", "content": _openai_text(m.get("content"))}
            reasoning = m.get("reasoning_content")
            if keep_reasoning and isinstance(reasoning, str) and reasoning:
                message["content"] = [{"type": "thinking", "thinking": reasoning}] + (
                    [{"type": "text", "text": message["content"]}] if message["content"] else [])
            if converted:
                message["tool_calls"] = converted
            out.append(message)
        elif role in ("tool", "function"):
            call_id = m.get("tool_call_id")
            name = m.get("name") or names_by_id.get(str(call_id or ""))
            message = {"role": "tool", "content": _openai_text(m.get("content"))}
            if call_id:
                message["tool_call_id"] = str(call_id)
            if name:
                message["name"] = str(name)
            out.append(message)
        else:
            raise ValueError(f"unsupported chat message role: {role!r}")
    return out


def _openai_tool_call(name: str, arguments: str, call_id: str | None = None) -> dict[str, Any]:
    if not call_id or _SYNTHETIC_TOOL_CALL_ID.match(call_id):
        call_id = "call_" + os.urandom(12).hex()
    return {"id": call_id, "type": "function", "function": {"name": name, "arguments": arguments}}


def _salvage_tml_response(raw: str) -> tuple[list[str], list[str], list[dict[str, Any]], list[str]]:
    """Read a response the renderer refused, part by part: (texts, thinking, tool calls, unparsed calls).

    A call whose JSON is whole is kept even if the renderer refused the turn (for example a header
    that names another tool than the JSON); a call with broken JSON or a free-text call is unparsed.
    """
    texts: list[str] = []
    thinking: list[str] = []
    calls: list[dict[str, Any]] = []
    unparsed: list[str] = []
    matched = False
    for m in _TML_MODEL_PART.finditer(raw):
        matched = True
        header, kind, body = m.group(1), m.group(2), m.group(3)
        if kind == "content_text":
            texts.append(body)
        elif kind == "content_thinking":
            thinking.append(body)
        elif kind == "content_invoke_tool_json":
            try:
                obj = json.loads(body)
            except ValueError:
                obj = None
            name = (obj.get("name") if isinstance(obj, dict) else None) or header.strip()
            args = obj.get("args", {}) if isinstance(obj, dict) else None
            if isinstance(name, str) and name and isinstance(args, dict):
                calls.append(_openai_tool_call(name, json.dumps(args, ensure_ascii=False)))
            else:
                unparsed.append((header.strip() + " " + body).strip())
        elif kind == "content_invoke_tool_text":
            unparsed.append(body.strip())
    if not matched:
        plain = _SPECIAL_TOKEN_TEXT.sub("", raw)
        if plain.strip():
            texts.append(plain)
    return texts, thinking, calls, unparsed


def _closing_suffixes(renderer: Any, tokenizer: Any) -> list[list[int]]:
    """Token suffixes that close a response cut off before its end marker (tried in order)."""
    try:
        stop = [int(t) for t in renderer.get_stop_sequences() if isinstance(t, int)]
    except Exception:
        stop = []
    if not stop:
        return []
    suffixes = [stop[:1]]
    tml = getattr(tokenizer, "tml_tokenizer", None)
    try:
        end_message = int(tml.encode_special("end_message")) if tml is not None else None
    except Exception:
        end_message = None
    if end_message is not None:
        suffixes.append([end_message, stop[0]])
    return suffixes


_LONE_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


def _escape_surrogates(text: str) -> str:
    if not _LONE_SURROGATE_RE.search(text):
        return text
    return _LONE_SURROGATE_RE.sub(lambda m: f"\\u{ord(m.group(0)):04x}", text)


def _sanitize_utf8_obj(obj: Any) -> Any:
    if isinstance(obj, str):
        return _escape_surrogates(obj)
    if isinstance(obj, list):
        return [_sanitize_utf8_obj(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _sanitize_utf8_obj(v) for k, v in obj.items()}
    return obj


def _sanitize_utf8_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Escape lone UTF-16 surrogates (`\\ud800`..`\\udfff`) in message strings before UTF-8 tokenization."""
    return [_sanitize_utf8_obj(m) for m in (messages or [])]


def extract_rendered_text(renderer: Any, tokens: list[int], tokenizer: Any = None) -> str:
    """Decode sampled tokens via `renderer.parse_response`, salvaging malformed/truncated replies
    via `_closing_suffixes` + `_salvage_tml_response`."""
    toks = [int(t) for t in tokens]
    parsed, termination = renderer.parse_response(toks)
    malformed = str(getattr(termination, "value", termination)).lower() == "malformed"

    def _content_to_text(msg: Any) -> str:
        content = msg.get("content", "") if isinstance(msg, dict) else ""
        if isinstance(content, list):
            return "\n".join(
                str(p.get("text") or "")
                for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            )
        return str(content or "")

    txt = _content_to_text(parsed)
    if malformed or (toks and not txt.strip()):
        tok_obj = tokenizer if tokenizer is not None else getattr(renderer, "tokenizer", None)
        suffixes = _closing_suffixes(renderer, tok_obj)
        if suffixes and not (toks and toks[-1] == suffixes[0][0]):
            for suffix in suffixes:
                try:
                    retry, retry_term = renderer.parse_response(toks + suffix)
                except Exception:
                    continue
                if str(getattr(retry_term, "value", retry_term)).lower() != "malformed":
                    retry_txt = _content_to_text(retry)
                    if retry_txt.strip() or malformed:
                        parsed, malformed, txt = retry, False, retry_txt
                        break
        if malformed or (toks and not txt.strip()):
            raw = ""
            if tok_obj is not None:
                try:
                    decoded = tok_obj.decode(toks)
                    raw = decoded if isinstance(decoded, str) else "".join(decoded)
                except Exception:
                    raw = ""
            source = raw or txt
            if source:
                texts, _thinking, _calls, _unparsed = _salvage_tml_response(source)
                salvaged = "".join(texts).strip()
                if salvaged:
                    return salvaged
    return txt


def _text_tool_calls(text: str, tool_names: set[str]) -> list[dict[str, Any]]:
    """Tool calls a model wrote as plain text in the native payload form: the whole reply (optionally in a
    ```json fence) is `{"name": ..., "args": {...}}` (or `arguments`), or a list of them, naming only offered
    tools. A model fine-tuned to answer in JSON (Smeagol) writes its calls this way; anything else is text."""
    body = text.strip()
    fence = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", body, re.S)
    if fence:
        body = fence.group(1).strip()
    if not body or body[0] not in "{[":
        return []
    try:
        value = json.loads(body)
    except ValueError:
        return []
    items = value if isinstance(value, list) else [value]
    calls: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or set(item) - {"name", "args", "arguments"}:
            return []
        name = item.get("name")
        args = item.get("args", item.get("arguments", {}))
        if not isinstance(name, str) or name not in tool_names:
            return []
        if isinstance(args, str):
            try:
                args = json.loads(args or "{}")
            except ValueError:
                return []
        if not isinstance(args, dict):
            return []
        calls.append(_openai_tool_call(name, json.dumps(args, ensure_ascii=False)))
    return calls


def parse_chat_response(
    renderer: Any,
    tokens: list[int],
    *,
    stop_reason: str | None = None,
    tokenizer: Any = None,
    tool_names: set[str] | None = None,
) -> dict[str, Any]:
    """Sampled tokens as an OpenAI assistant message: `{message, finish_reason, unparsed_tool_calls, raw}`.

    `finish_reason` is `length` when sampling hit `max_tokens` (`stop_reason == "length"`), else
    `tool_calls` when the reply calls tools, else `stop`. A reply the renderer refuses is closed and
    parsed again (a truncated reply has no end marker), then read part by part. A tool call that
    still cannot be parsed is not run: it is returned in the text, after a note saying so, so the
    agent and the user see what the model tried and can ask again. A reply that is nothing but tool calls
    written as text in the native payload form, naming offered tools (`tool_names`), is read as those
    calls (see `_text_tool_calls`).
    """
    toks = [int(t) for t in tokens]
    parsed, termination = renderer.parse_response(toks)
    malformed = str(getattr(termination, "value", termination)).lower() == "malformed"
    if malformed:
        suffixes = _closing_suffixes(renderer, tokenizer)
        # A reply that already ends with the stop token is malformed, not cut off: no suffix helps.
        if suffixes and not (toks and toks[-1] == suffixes[0][0]):
            for suffix in suffixes:
                retry, retry_term = renderer.parse_response(toks + suffix)
                if str(getattr(retry_term, "value", retry_term)).lower() != "malformed":
                    parsed, malformed = retry, False
                    break
    raw = ""
    try:
        decoded = tokenizer.decode(toks) if tokenizer is not None else ""
        raw = decoded if isinstance(decoded, str) else "".join(decoded)
    except Exception:
        raw = ""

    texts: list[str] = []
    thinking: list[str] = []
    tool_calls: list[dict[str, Any]] = []
    unparsed: list[str] = []
    if malformed:
        source = raw or _openai_text(parsed.get("content")) or str(parsed.get("content") or "")
        texts, thinking, tool_calls, unparsed = _salvage_tml_response(source)
    else:
        content = parsed.get("content")
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    texts.append(str(part.get("text") or ""))
                elif part.get("type") == "thinking":
                    thinking.append(str(part.get("thinking") or ""))
        for call in parsed.get("tool_calls") or []:
            fn = getattr(call, "function", None)
            if fn is not None:
                tool_calls.append(_openai_tool_call(fn.name, fn.arguments, getattr(call, "id", None)))
            elif isinstance(call, dict):
                f = call.get("function") or {}
                tool_calls.append(_openai_tool_call(str(f.get("name") or ""), _tool_call_arguments(f.get("arguments")), call.get("id")))
        for bad in parsed.get("unparsed_tool_calls") or []:
            unparsed.append(str(getattr(bad, "raw_text", None) or (bad.get("raw_text") if isinstance(bad, dict) else bad)))

    text = "".join(texts).strip()
    if not tool_calls and not unparsed and tool_names and stop_reason != "length":
        tool_calls = _text_tool_calls(text, tool_names)
        if tool_calls:
            text = ""
    if unparsed:
        note = TRUNCATED_TOOL_CALL_NOTE if stop_reason == "length" else UNPARSED_TOOL_CALL_NOTE
        notes = "\n".join(note.format(raw=_SPECIAL_TOKEN_TEXT.sub("", u)[:4000]) for u in unparsed)
        text = f"{text}\n\n{notes}" if text else notes
    message: dict[str, Any] = {"role": "assistant", "content": text or None}
    reasoning = "".join(thinking).strip()
    if reasoning:
        message["reasoning_content"] = reasoning
    if tool_calls:
        message["tool_calls"] = tool_calls
    if stop_reason == "length":
        finish_reason = "length"
    elif tool_calls:
        finish_reason = "tool_calls"
    else:
        finish_reason = "stop"
    if message["content"] is None and not tool_calls:
        message["content"] = ""
    return {"message": message, "finish_reason": finish_reason, "unparsed_tool_calls": unparsed, "raw": raw}


BACKENDS = ("openai_compat", "tinker", "pi")


def _image_rgb(image_path: str | None, max_dim: int = 1280) -> Any:
    """The screenshot at `image_path` as an RGB PIL image bounded by `max_dim` (40px-aligned for Inkling-2), or None."""
    if not image_path:
        return None
    from pathlib import Path
    p = Path(str(image_path))
    if not p.is_absolute() and not p.is_file():
        p = Path(__file__).resolve().parents[1] / p
    if not p.is_file():
        return None
    from PIL import Image
    with Image.open(p) as im:
        rgb = im.convert("RGB")
    dim = max(40, int(max_dim))
    if max(rgb.width, rgb.height) > dim:
        scale = float(dim) / float(max(rgb.width, rgb.height))
        nw = max(40, int(round((rgb.width * scale) / 40.0)) * 40)
        nh = max(40, int(round((rgb.height * scale) / 40.0)) * 40)
        rgb = rgb.resize((min(dim, nw), min(dim, nh)), Image.Resampling.BICUBIC)
    return rgb


def _attach_to_first_user(messages: list[dict[str, Any]], blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Put `blocks` before the FIRST user message's text, so repair turns keep the `[system, image + user1,
    assistant1]` prefix (and its KV cache) instead of re-encoding the image on every turn."""
    out = [dict(m) for m in messages]
    idx = next((i for i, m in enumerate(out) if m.get("role") == "user"), -1)
    if idx < 0 or not isinstance(out[idx].get("content", ""), str):
        return out
    out[idx]["content"] = [*blocks, {"type": "text", "text": out[idx]["content"]}]
    return out


class _ModelClient:
    """What `StructuralRestorer`, `MapService` and Vitamin's model server call: `sample_manifest`,
    `sample_json`, `close`, and the `backend` / `model` / `context_window` / `guided_decoding` fields."""

    backend = ""
    # Whether the server constrains answers to the JSON schema (the restorer then sends the schema).
    guided_decoding = False

    def close(self) -> None:
        return None

    def sample_manifest(self, **kwargs: Any) -> list[dict[str, Any]]:  # pragma: no cover - interface
        raise NotImplementedError

    def sample_json(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 4096,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """Structured JSON samples (`StructuralRestorer`'s cluster-joint restoration): `sample_manifest`
        with each answer also under `parsed`."""
        samples = self.sample_manifest(
            messages=messages, json_schema=json_schema, image_path=image_path, temperature=temperature,
            max_tokens=max_tokens, num_samples=num_samples, top_logprobs=top_logprobs,
        )
        for s in samples:
            s["parsed"] = s.get("manifest") or {}
        return samples


# Optional request fields an OpenAI-compatible server may refuse with HTTP 400: the group the error
# names is dropped, else the next in this order (each retry keeps the earlier removals). The strict `json_schema` format is kept longest: it is what
# makes vLLM/SGLang/llama.cpp decode under the schema; the last stage asks for plain JSON instead.
OPTIONAL_FIELD_STAGES: tuple[tuple[str, ...], ...] = (
    ("chat_template_kwargs",),
    ("reasoning_effort",),
    ("logprobs", "top_logprobs"),
    ("response_format",),
)


class OpenAICompatClient(_ModelClient):
    """Sampling from any OpenAI-compatible `/v1/chat/completions` server."""

    backend = "openai_compat"
    guided_decoding = True

    def __init__(
        self,
        *,
        model: str = "",
        base_url: str = "",
        api_key: str = "",
        effort: float = 0.0,
        max_retries: int | None = None,
        timeout_s: float = 240.0,
        **_ignored: Any,
    ) -> None:
        # Retries on 429/5xx and network errors, with backoff. A pass-through (whose own caller
        # retries) sets 0 so overload reaches the caller at once.
        self.max_retries = int(os.environ.get("SOURCEMEDIC_HTTP_RETRIES", "5") if max_retries is None else max_retries)
        self.base_url = str(base_url or "http://127.0.0.1:8000").strip().rstrip("/")
        self.api_key = str(api_key or "").strip()
        self.effort = float(effort or 0.0)
        self.timeout_s = float(timeout_s)
        raw_model = str(model or "").strip()
        if not raw_model or raw_model.lower() == "auto":
            raw_model = self._discover_served_model() or resolve_hf_model()
        self.model = raw_model
        self.context_window = model_context_window(self.model)

    def api_url(self, path: str) -> str:
        """`{base_url}/v1/{path}`, or `{base_url}/{path}` when the base already names the API root
        (`.../v1`, `.../v1beta/openai`, `.../openai`)."""
        if self.base_url.endswith(("/v1", "/openai")):
            return f"{self.base_url}/{path}"
        return f"{self.base_url}/v1/{path}"

    def _discover_served_model(self) -> str:
        """The served model from `/v1/models` (an `athelas` one when listed), so `--model` can be omitted."""
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(self.api_url("models"), headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=3) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            items = data.get("data") if isinstance(data, dict) else None
            ids = [str(it.get("id") or "").strip() for it in items or [] if isinstance(it, dict) and it.get("id")]
            return next((mid for mid in ids if "athelas" in mid.lower()), ids[0] if ids else "")
        except Exception:
            return ""

    def _http_post_json(self, url: str, payload: dict[str, Any]) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body = json.dumps(payload).encode("utf-8")
        max_retries = max(0, self.max_retries)
        for attempt in range(max_retries + 1):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", errors="replace")[:500]
                except Exception:
                    pass
                if exc.code in (429, 502, 503, 504) and attempt < max_retries:
                    retry_after = exc.headers.get("Retry-After") if exc.headers else None
                    try:
                        delay = float(retry_after) if retry_after else min(30.0, (2.0 ** attempt) * 1.5 + random.uniform(0.2, 1.0))
                    except ValueError:
                        delay = min(30.0, (2.0 ** attempt) * 1.5 + random.uniform(0.2, 1.0))
                    time.sleep(min(30.0, max(0.5, delay)))
                    continue
                raise RuntimeError(f"HTTP {exc.code} from {url}: {detail or exc.reason}") from exc
            except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
                if attempt < max_retries:
                    time.sleep(min(20.0, (2.0 ** attempt) * 1.2 + random.uniform(0.2, 0.8)))
                    continue
                raise RuntimeError(f"Network error from {url}: {exc}") from exc
        raise RuntimeError(f"No response from {url}")  # pragma: no cover - the loop returns or raises

    def _reasoning_effort(self) -> str | None:
        if self.effort <= 0:
            return None
        if self.effort <= 0.35:
            return "low"
        if self.effort <= 0.7:
            return "medium"
        return "high"

    def _post_with_fallbacks(self, payload: dict[str, Any]) -> dict[str, Any]:
        """POST the chat request; on HTTP 400 drop the next optional field group and try again."""
        url = self.api_url("chat/completions")
        attempt = dict(payload)
        stages = list(OPTIONAL_FIELD_STAGES)
        while True:
            try:
                return self._http_post_json(url, attempt)
            except RuntimeError as exc:
                if "HTTP 400" not in str(exc):
                    raise
                stages = [st for st in stages if any(k in attempt for k in st)]
                if not stages:
                    raise
                # Drop the field the server names (vLLM, OpenAI and Gemini do), else the next in order.
                named = next((st for st in stages if any(re.search(rf"\b{k}\b", str(exc)) for k in st)), stages[0])
                stages.remove(named)
                fields = named
                attempt = {k: v for k, v in attempt.items() if k not in fields}
                if fields == ("response_format",) and "response_format" in payload:
                    attempt["response_format"] = {"type": "json_object"}

    def sample_manifest(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """`num_samples` JSON answers with per-symbol confidences from the token logprobs."""
        rgb = _image_rgb(image_path)
        if rgb is not None:
            import base64
            import io
            buf = io.BytesIO()
            rgb.save(buf, format="PNG", optimize=True)
            url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
            messages = _attach_to_first_user(messages, [{"type": "image_url", "image_url": {"url": url}}])
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "logprobs": True,
            # vLLM, SGLang and llama.cpp switch the chat template's thinking with this.
            "chat_template_kwargs": {"enable_thinking": bool(self.effort > 0)},
        }
        if top_logprobs and int(top_logprobs) > 0:
            payload["top_logprobs"] = min(20, int(top_logprobs))
        r_eff = self._reasoning_effort()
        if r_eff:
            payload["reasoning_effort"] = r_eff
        if json_schema:
            payload["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": "rename_manifest", "strict": True, "schema": json_schema},
            }
        want = max(1, int(num_samples))
        out: list[dict[str, Any]] = []
        # Servers that ignore `n` (llama.cpp, Ollama, Gemini) answer once: ask again for the rest.
        while len(out) < want:
            request = dict(payload, n=want - len(out)) if want - len(out) > 1 else payload
            data = self._post_with_fallbacks(request)
            usage = data.get("usage") or {}
            prompt_tokens = int(usage.get("prompt_tokens") or 0)
            completion_total = int(usage.get("completion_tokens") or 0)
            choices = [ch for ch in (data.get("choices") or []) if isinstance(ch, dict)][: want - len(out)]
            if not choices:
                raise RuntimeError(f"No choices in the response from {self.api_url('chat/completions')}")
            for idx, ch in enumerate(choices):
                msg = ch.get("message") or {}
                lp_items = ((ch.get("logprobs") or {}).get("content")) or []
                pieces = [str(it.get("token", "")) for it in lp_items]
                lps = [float(it.get("logprob", -0.3)) for it in lp_items]
                txt = msg.get("content") or msg.get("reasoning_content") or ""
                obj, ok = parse_manifest_json(txt)
                tokens = (completion_total if len(choices) == 1 and completion_total > 0 else 0) \
                    or len(pieces) or max(1, len(txt) // 4)
                out.append({
                    "manifest": obj, "json_ok": ok,
                    "confidences": extract_symbol_confidences_from_pieces(pieces, lps),
                    "name_logprobs": extract_symbol_logprobs(pieces, [it.get("logprob") for it in lp_items]),
                    "symbol_alternatives": extract_symbol_alternatives(lp_items) if top_logprobs else {},
                    "prompt_tokens": prompt_tokens if idx == 0 else 0,
                    "tokens": tokens, "raw": txt,
                })
        return out


def load_cookbook_renderer(model: str) -> tuple[Any, Any]:
    """`(tokenizer, renderer)` for `model`: the model's recommended cookbook renderer (Inkling: `tml_v0`),
    with its image processor when it has one. The one place chat prompts get their renderer: the
    Tinker client, other samplers of the same model family (`RenderedChatClient`) and trainers that
    re-render a recorded prompt all build it here."""
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    tokenizer = get_tokenizer(model)
    try:
        img_proc = image_processing_utils.get_image_processor(model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    return tokenizer, get_renderer(model_info.get_recommended_renderer_name(model), tokenizer, **r_kwargs)


class RenderedChatClient(_ModelClient):
    """A client that renders chat prompts itself with the model's cookbook renderer and samples tokens:
    Tinker here; any other token-level sampler of a cookbook model (Vitamin's Fireworks backend) by
    subclassing. A subclass sets `_renderer`, `_tokenizer`, `_stop_seqs`, `context_window` and `effort`
    and implements `_sample_sequence`; `sample_chat` renders, budgets, samples and parses the same way
    for every one of them."""

    def _sample_sequence(self, prompt: Any, params: dict[str, Any]) -> Any:  # pragma: no cover - interface
        """One sampled sequence (`tokens`, `logprobs`, `stop_reason`) for the rendered `prompt` (a cookbook
        `ModelInput`) under `params` (`max_tokens`, `temperature`, `stop`, optional `top_p`)."""
        raise NotImplementedError

    @staticmethod
    def _model_input_length(pmi: Any) -> int:
        try:
            _len = getattr(pmi, "length", None)
            return int(_len() if callable(_len) else _len)
        except Exception:
            return sum(
                int((getattr(c, "length")() if callable(getattr(c, "length", None)) else getattr(c, "length", 0)) or 0)
                for c in getattr(pmi, "chunks", ())
            )

    def sample_chat(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        tool_choice: Any = None,
        temperature: float = 0.0,
        max_tokens: int | None = None,
        top_p: float | None = None,
        effort: float | None = None,
    ) -> dict[str, Any]:
        """One OpenAI chat completion, tools included (see `parse_chat_response`).

        `messages` and `tools` are in OpenAI form. `tool_choice: "none"` leaves the tools undeclared.
        A forced choice (`"required"` or a named function) cannot be enforced by sampling, so it is
        refused (`ValueError` with `code = "tool_choice_unsupported"`) rather than silently ignored.
        `max_tokens` (default `DEFAULT_CHAT_MAX_TOKENS`) is honoured up to what the context window
        leaves after the prompt; a prompt that fills the window raises `ContextWindowExceededError`.
        Returns `{message, finish_reason, prompt_tokens, completion_tokens, max_tokens, context_window,
        unparsed_tool_calls, raw, tokens, logprobs, effort, prompt_token_ids}` (`tokens`, `logprobs`,
        and `prompt_token_ids` enable zero-skew multi-turn RL directly on the exact served tokens).
        """
        if tool_choice not in (None, "auto", "none"):
            error = ValueError("tool_choice_unsupported: this model chooses its own tool calls; "
                               "send tool_choice \"auto\" or \"none\"")
            error.code = "tool_choice_unsupported"  # type: ignore[attr-defined]
            raise error
        offered = None if tool_choice == "none" else tools
        eff = self.effort if effort is None else max(0.0, min(1.0, float(effort)))
        conversation = openai_messages_to_cookbook(_sanitize_utf8_messages(messages), offered, renderer=self._renderer)
        pmi = self._renderer.build_generation_prompt(_sanitize_utf8_messages(conversation), effort=eff)
        prompt_tokens = self._model_input_length(pmi)
        budget = int(max_tokens) if isinstance(max_tokens, int) and not isinstance(max_tokens, bool) and max_tokens > 0 \
            else DEFAULT_CHAT_MAX_TOKENS
        if self.context_window:
            if prompt_tokens >= self.context_window:
                raise ContextWindowExceededError(prompt_tokens, self.context_window)
            budget = min(budget, self.context_window - prompt_tokens)
        params: dict[str, Any] = {"max_tokens": budget, "temperature": float(temperature), "stop": self._stop_seqs}
        if isinstance(top_p, (int, float)) and not isinstance(top_p, bool) and 0 < top_p <= 1:
            params["top_p"] = float(top_p)
        seq = self._sample_sequence(pmi, params)
        toks = list(seq.tokens)
        names = {spec["name"] for spec in openai_tools_to_tool_specs(offered)} if offered else None
        out = parse_chat_response(self._renderer, toks, stop_reason=getattr(seq, "stop_reason", None),
                                  tokenizer=self._tokenizer, tool_names=names)
        # Export exact text prompt token IDs when prompt is text-only (or None when images are embedded)
        chunks = list(getattr(pmi, "chunks", ()) or ())
        prompt_token_ids: list[int] | None = None
        if chunks and all(hasattr(c, "tokens") for c in chunks):
            prompt_token_ids = [int(t) for c in chunks for t in c.tokens]
        out.update(prompt_tokens=prompt_tokens, completion_tokens=len(toks), max_tokens=budget,
                   context_window=self.context_window, effort=eff, prompt_token_ids=prompt_token_ids,
                   # The sampled tokens and their logprobs, for callers that learn from the sample (RL).
                   tokens=toks, logprobs=[float(x) for x in (getattr(seq, "logprobs", None) or [])])
        return out


_TRANSIENT_TINKER_SUBSTRINGS = (
    "timeout", "timed out", "connection", "reset by peer", "broken pipe",
    "temporarily unavailable", "rate limit", "too many requests", "overloaded",
    "service unavailable", "bad gateway", "gateway timeout", "internal server error",
    "429", "502", "503", "504", "500",
)


def _is_transient_tinker_error(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True
    name = type(exc).__name__.lower()
    if any(tok in name for tok in ("timeout", "connection", "ratelimit", "internalserver", "serviceunavailable", "apistatus")):
        return True
    msg = str(exc).lower()
    return any(tok in msg for tok in _TRANSIENT_TINKER_SUBSTRINGS)


class TinkerClient(RenderedChatClient):
    """Sampling from a Tinker `SamplingClient`, prompts rendered with the model's cookbook renderer."""

    backend = "tinker"

    def __init__(
        self,
        *,
        model: str = "",
        checkpoint: str = "",
        effort: float = 0.0,
        tinker_timeout_s: float | None = None,
        max_retries: int = 3,
        **_ignored: Any,
    ) -> None:
        from pathlib import Path
        import tinker
        from tinker import types

        self.checkpoint = str(checkpoint or "")
        raw_model = str(model or "").strip()
        self.model = raw_model if raw_model and raw_model.lower() != "auto" else DEFAULT_TINKER_MODEL
        # Prompt + output tokens the model takes, when its id states it (`...:peft:65536:free`).
        self.context_window = model_context_window(self.model)
        self.effort = float(effort or 0.0)
        raw_t = os.environ.get("TINKER_RPC_TIMEOUT_S", "90")
        default_timeout = float(raw_t) if str(raw_t).strip() else 90.0
        self.tinker_timeout_s = max(1.0, float(tinker_timeout_s if tinker_timeout_s is not None else default_timeout))
        self.max_retries = max(1, int(max_retries))
        if not os.environ.get("TINKER_API_KEY"):
            for fn in ("tinker2", "tinker"):
                p = Path.home() / fn
                if p.is_file():
                    os.environ["TINKER_API_KEY"] = p.read_text(encoding="utf-8").strip()
                    break
        self._types = types
        self._tokenizer, self._renderer = load_cookbook_renderer(self.model)
        self._stop_seqs = self._renderer.get_stop_sequences()
        self._sc = tinker.ServiceClient()
        kw = {"model_path": self.checkpoint} if self.checkpoint else {"base_model": self.model}
        try:
            self._sampler = self._sc.create_sampling_client(**kw).result(timeout=self.tinker_timeout_s)
        except Exception as exc:
            if self.checkpoint:
                raise RuntimeError(
                    f"Failed to load Tinker checkpoint {self.checkpoint!r}: {exc}. "
                    "Verify TINKER_API_KEY and access to this checkpoint, or pass --checkpoint <your-tinker-uri>, "
                    "--allow-base-model, or --backend openai_compat with a server running the Hugging Face model."
                ) from exc
            raise

    def close(self) -> None:
        try:
            self._sc.close("success", "web-deminify-guided").result(timeout=min(15.0, self.tinker_timeout_s))
        except Exception:
            pass

    def _sample_sequence(self, prompt: Any, params: dict[str, Any]) -> Any:
        # A long reply takes longer than the RPC default; no retry (the first request is still running).
        timeout = max(self.tinker_timeout_s, 60.0 + int(params["max_tokens"]) * 0.05)
        sres = self._sampler.sample(
            prompt=prompt, num_samples=1, sampling_params=self._types.SamplingParams(**params),
        ).result(timeout=timeout)
        return sres.sequences[0]

    def sample_manifest(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """`num_samples` JSON answers with per-symbol confidences from the exact token logprobs.
        (Tinker has no constrained decoding: `json_schema` is not enforced, the prompt describes it.)"""
        rgb = _image_rgb(image_path)
        if rgb is not None:
            messages = _attach_to_first_user(messages, [{"type": "image", "image": rgb}])
        pmi = self._renderer.build_generation_prompt(_sanitize_utf8_messages(messages), effort=self.effort)
        prompt_tokens = self._model_input_length(pmi)
        eff_max_tokens = int(max_tokens)
        ctx_win = getattr(self, "context_window", None)
        if ctx_win:
            if prompt_tokens >= ctx_win:
                raise ContextWindowExceededError(prompt_tokens, ctx_win)
            eff_max_tokens = min(eff_max_tokens, ctx_win - prompt_tokens)
        call_timeout = (
            min(120.0, max(self.tinker_timeout_s, 60.0 + int(eff_max_tokens) * 0.03))
            if self.tinker_timeout_s >= 30.0
            else self.tinker_timeout_s
        )
        attempts = max(2, int(getattr(self, "max_retries", 3)))
        sres = None
        for attempt in range(attempts):
            attempt_t0 = time.monotonic()
            try:
                sres = self._sampler.sample(
                    prompt=pmi,
                    num_samples=num_samples,
                    sampling_params=self._types.SamplingParams(
                        max_tokens=eff_max_tokens, temperature=temperature, stop=self._stop_seqs),
                ).result(timeout=call_timeout)
                break
            except Exception as exc:
                elapsed = time.monotonic() - attempt_t0
                is_long_timeout = isinstance(exc, TimeoutError) and (call_timeout >= 30.0 or elapsed >= 25.0)
                if is_long_timeout or not _is_transient_tinker_error(exc) or attempt + 1 >= attempts:
                    if isinstance(exc, TimeoutError):
                        raise
                    if _is_transient_tinker_error(exc):
                        raise TimeoutError(f"Tinker transient failure after {attempt + 1} attempts: {exc}") from exc
                    raise
                delay = 0.05 if self.tinker_timeout_s < 5.0 else min(12.0, 2.0 * (2 ** attempt) + random.uniform(0.2, 0.8))
                time.sleep(delay)
        out = []
        for idx, seq in enumerate(sres.sequences):
            toks = list(seq.tokens)
            lps = list(seq.logprobs) if seq.logprobs is not None else [-0.3] * len(toks)
            pieces = [self._tokenizer.decode([tid]) for tid in toks]
            txt = extract_rendered_text(self._renderer, toks, tokenizer=self._tokenizer)
            obj, ok = parse_manifest_json(txt)
            out.append({
                "manifest": obj, "json_ok": ok,
                "confidences": extract_symbol_confidences_from_pieces(pieces, lps),
                "name_logprobs": extract_symbol_logprobs(pieces, list(seq.logprobs)) if seq.logprobs is not None else {},
                "prompt_tokens": prompt_tokens if idx == 0 else 0,
                "tokens": len(toks), "raw": txt,
            })
        return out


class PiClient(_ModelClient):
    """Sampling through `@earendil-works/pi-ai` via a persistent Node worker (`pi_inference_worker.mjs`).

    Reuses Vitamin's shared `pi-accounts` credentials (Claude Pro/Max, ChatGPT, Copilot, API keys, ...)
    with `proper-lockfile` locking so OAuth token refreshes stay safe alongside a running Vitamin daemon.
    """

    backend = "pi"
    guided_decoding = False

    def __init__(
        self,
        *,
        provider: str = "",
        model: str = "",
        api_key: str = "",
        base_url: str = "",
        pi_accounts_dir: str = "",
        effort: float = 0.0,
        timeout_s: float = 240.0,
        **_ignored: Any,
    ) -> None:
        from collections import deque
        from pathlib import Path
        import subprocess
        import threading

        self._lock = threading.Lock()
        self._next_id = 1
        self._proc: subprocess.Popen[str] | None = None
        self._errors: deque[str] = deque(maxlen=16)
        self.effort = float(effort or 0.0)
        self.timeout_s = max(5.0, float(timeout_s))
        self._worker_script = Path(__file__).resolve().parent / "pi_inference_worker.mjs"
        self._worker_cwd = Path(__file__).resolve().parents[1]
        self._worker_args = [
            "node",
            str(self._worker_script),
        ]
        if str(provider or "").strip():
            self._worker_args.extend(["--provider", str(provider).strip()])
        if str(model or "").strip():
            self._worker_args.extend(["--model", str(model).strip()])
        if str(api_key or "").strip():
            self._worker_args.extend(["--api-key", str(api_key).strip()])
        if str(base_url or "").strip():
            self._worker_args.extend(["--base-url", str(base_url).strip()])
        if str(pi_accounts_dir or "").strip():
            self._worker_args.extend(["--pi-accounts-dir", str(pi_accounts_dir).strip()])

        info = self._rpc("info", {}, timeout_s=30.0)
        self.provider = str(info.get("provider") or provider or "")
        self.model = str(info.get("model") or model or "")
        self.context_window = int(info.get("context_window") or 0)

    def _spawn(self) -> None:
        import subprocess
        import threading

        self._errors.clear()
        proc = subprocess.Popen(
            self._worker_args,
            cwd=str(self._worker_cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        self._proc = proc

        def _drain_stderr() -> None:
            assert proc.stderr is not None
            with proc.stderr:
                for line in proc.stderr:
                    self._errors.append(line.rstrip()[-500:])

        threading.Thread(target=_drain_stderr, name="pi-worker-stderr", daemon=True).start()

    def _rpc(self, method: str, params: dict[str, Any], *, timeout_s: float) -> dict[str, Any]:
        import queue
        import threading

        with self._lock:
            if self._proc is None or self._proc.poll() is not None:
                self._close_unlocked()
                self._spawn()
            proc = self._proc
            assert proc is not None and proc.stdin is not None and proc.stdout is not None
            req_id = self._next_id
            self._next_id += 1
            payload = json.dumps({"id": req_id, "method": method, "params": params}, ensure_ascii=False)
            try:
                payload.encode("utf-8")
            except UnicodeEncodeError:
                payload = json.dumps({"id": req_id, "method": method, "params": params}, ensure_ascii=True)
            reply_q: queue.Queue[str | Exception] = queue.Queue(maxsize=1)

            def _roundtrip() -> None:
                try:
                    proc.stdin.write(payload + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    reply_q.put(line if line else RuntimeError("Pi inference worker closed its output"))
                except Exception as exc:
                    reply_q.put(exc)

            t = threading.Thread(target=_roundtrip, name="pi-worker-rpc", daemon=True)
            t.start()
            try:
                line = reply_q.get(timeout=max(1.0, float(timeout_s)))
            except queue.Empty as exc:
                detail = "\n".join(self._errors)
                self._close_unlocked()
                raise TimeoutError(f"Pi inference {method!r} timed out" + (f": {detail}" if detail else "")) from exc
            if isinstance(line, Exception):
                detail = "\n".join(self._errors)
                self._close_unlocked()
                raise RuntimeError(f"Pi inference {method!r} failed: {line}" + (f"\n{detail}" if detail else "")) from line
            try:
                response = json.loads(line)
            except ValueError as exc:
                detail = "\n".join(self._errors)
                self._close_unlocked()
                raise RuntimeError(f"Invalid JSON from Pi inference worker: {exc}" + (f"\n{detail}" if detail else "")) from exc
            if response.get("id") != req_id:
                self._close_unlocked()
                raise RuntimeError("Mismatched Pi inference worker response ID")
            if not response.get("ok"):
                raise RuntimeError(str(response.get("error") or "pi_inference_failed"))
            result = response.get("result")
            return result if isinstance(result, dict) else {}

    def _close_unlocked(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=3.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def close(self) -> None:
        with self._lock:
            self._close_unlocked()

    def sample_manifest(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        rgb = _image_rgb(image_path)
        if rgb is not None:
            import base64
            import io
            buf = io.BytesIO()
            rgb.save(buf, format="PNG", optimize=True)
            url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
            messages = _attach_to_first_user(messages, [{"type": "image_url", "image_url": {"url": url}}])
        want = max(1, int(num_samples))
        out: list[dict[str, Any]] = []
        for idx in range(want):
            res = self._rpc(
                "complete",
                {
                    "messages": messages,
                    "temperature": float(temperature),
                    "max_tokens": int(max_tokens),
                    "effort": self.effort,
                    "timeout_ms": int(self.timeout_s * 1000),
                },
                timeout_s=self.timeout_s + 10.0,
            )
            txt = str(res.get("text") or "")
            obj, ok = parse_manifest_json(txt)
            prompt_tokens = int(res.get("prompt_tokens") or 0)
            completion_tokens = int(res.get("completion_tokens") or 0) or max(1, len(txt) // 4)
            out.append({
                "manifest": obj,
                "json_ok": ok,
                "confidences": {},
                "name_logprobs": {},
                "symbol_alternatives": {},
                "prompt_tokens": prompt_tokens if idx == 0 else 0,
                "tokens": completion_tokens,
                "raw": txt,
            })
        return out


def make_model_client(backend: str, **kwargs: Any) -> _ModelClient:
    """The client for `backend` (`openai_compat`, `pi` or `tinker`); keyword arguments a backend does not use
    are ignored (`provider`, `model`, `checkpoint`, `base_url`, `api_key`, `pi_accounts_dir`, `effort`, `max_retries`, `tinker_timeout_s`)."""
    name = str(backend or "").strip().lower()
    if name == "openai_compat":
        return OpenAICompatClient(**kwargs)
    if name == "pi":
        return PiClient(**kwargs)
    if name == "tinker":
        return TinkerClient(**kwargs)
    raise ValueError(
        f"Unsupported backend {backend!r}: use 'openai_compat' (vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI "
        "or any OpenAI-compatible server, with --base-url), 'pi' (Vitamin's Pi provider accounts, e.g. Claude, "
        "ChatGPT, Copilot), or 'tinker'")
