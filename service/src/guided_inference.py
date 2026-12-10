#!/usr/bin/env python3
"""Guided Generation (JSON Schema + llama.cpp GBNF) & Parallel Confidence-Weighted Consensus Engine.

Supports FOUR inference backends under a single clean interface:
  1. `tinker`  : Thinking Machines Tinker hosted `SamplingClient` (Inkling-2-Mini + PEFT LoRA;
                 parallel batching, exact per-token logprobs, Best-of-K AST-verified consensus).
  2. `vllm`    : vLLM / SGLang OpenAI-compatible server (`/v1/chat/completions`) with native
                 grammar-constrained decoding (`guided_json` via `xgrammar` / `llguidance`) + `logprobs=True`.
  3. `llamacpp`: `llama.cpp` `llama-server` (`/v1/chat/completions` or `/completion`) with native
                 dynamic **GBNF `grammar`** AND `json_schema` + `logprobs=True`.
  4. `ollama`  : Local Ollama (`/api/chat`) with structured JSON-schema `format` (llama.cpp grammar backend).

Restoration answers are sampled under a JSON schema (`build_cluster_restoration_schema`) with
per-token logprobs; `extract_symbol_confidences_from_pieces` and `extract_symbol_logprobs` turn
them into per-name confidences, and `extract_symbol_alternatives` reads the runner-up names.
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
            **(
                {
                    "property_names": {
                        "type": "object",
                        "properties": {
                            str(fid): {"type": "string", "pattern": JS_ID_PATTERN}
                            for fid in property_families
                        },
                        "additionalProperties": False,
                    }
                }
                if property_families
                else {}
            ),
        },
        "required": ["module_path", "module_summary", "units", "type_names", "callee_hints"],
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


class UnifiedManifestClient:
    """Unified guided & parallel inference client supporting Tinker, vLLM/SGLang, llama.cpp, and Ollama."""

    def __init__(
        self,
        *,
        backend: str = "tinker",
        model: str = "thinkingmachines/Inkling-2-Mini:peft:65536:free",
        checkpoint: str = "",
        base_url: str = "http://127.0.0.1:8080",
        api_key: str = "",
        effort: float = 0.0,
        tinker_timeout_s: float | None = None,
        max_retries: int | None = None,
    ) -> None:
        self.backend = backend.lower()
        # Retries of an HTTP backend on 429/5xx and network errors, with backoff. A pass-through
        # (whose own caller retries) sets 0 so overload reaches the caller at once.
        self.max_retries = int(os.environ.get("SOURCEMEDIC_HTTP_RETRIES", "5") if max_retries is None else max_retries)
        self.checkpoint = checkpoint
        raw_base = str(base_url or "").strip().rstrip("/")
        if self.backend == "gemini" and (not raw_base or raw_base == "http://127.0.0.1:8080"):
            raw_base = "https://generativelanguage.googleapis.com"
        elif self.backend == "openai" and (not raw_base or raw_base == "http://127.0.0.1:8080"):
            raw_base = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com").rstrip("/")
        elif self.backend in ("vllm", "sglang") and not raw_base:
            raw_base = "http://127.0.0.1:8000"
        elif self.backend == "ollama" and not raw_base:
            raw_base = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
        self.base_url = raw_base or "http://127.0.0.1:8080"
        resolved_key = str(api_key or "").strip()
        if not resolved_key and self.backend == "gemini":
            resolved_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
        elif not resolved_key and self.backend == "openai":
            resolved_key = os.environ.get("OPENAI_API_KEY", "").strip()
        self.api_key = resolved_key
        if self.backend == "gemini" and not self.api_key:
            raise ValueError("Gemini backend requires --api-key or GEMINI_API_KEY / GOOGLE_API_KEY")
        raw_model = str(model or "").strip()
        if self.backend in ("vllm", "sglang", "openai", "llamacpp") and (not raw_model or raw_model.lower() == "auto"):
            raw_model = self._discover_served_model() or "Vitamin-Browser/athelas-26b"
        elif self.backend == "ollama" and (not raw_model or raw_model.lower() == "auto"):
            raw_model = "athelas-26b"
        self.model = raw_model or "thinkingmachines/Inkling-2-Mini:peft:65536:free"
        self.effort = effort
        raw_t = os.environ.get("TINKER_RPC_TIMEOUT_S", "90")
        default_timeout = float(raw_t) if str(raw_t).strip() else 90.0
        self.tinker_timeout_s = max(1.0, float(tinker_timeout_s if tinker_timeout_s is not None else default_timeout))
        self._sc = None
        self._sampler = None
        self._renderer = None
        self._tokenizer = None
        self._stop_seqs = None
        self._types = None

        if self.backend == "tinker":
            from pathlib import Path
            import tinker
            from tinker import types
            from tinker_cookbook import model_info
            from tinker_cookbook.renderers import get_renderer
            from tinker_cookbook.tokenizer_utils import get_tokenizer

            if not os.environ.get("TINKER_API_KEY"):
                for fn in ("tinker2", "tinker"):
                    p = Path.home() / fn
                    if p.is_file():
                        os.environ["TINKER_API_KEY"] = p.read_text(encoding="utf-8").strip()
                        break
            from tinker_cookbook import image_processing_utils
            self._types = types
            self._tokenizer = get_tokenizer(self.model)
            try:
                img_proc = image_processing_utils.get_image_processor(self.model)
            except Exception:
                img_proc = None
            r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
            self._renderer = get_renderer(model_info.get_recommended_renderer_name(self.model), self._tokenizer, **r_kwargs)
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
                        "--allow-base-model, or --backend vllm with the Hugging Face model."
                    ) from exc
                raise

    def _discover_served_model(self) -> str:
        """Query `{base_url}/v1/models` once so `--backend vllm` works without repeating `--model`."""
        models_url = f"{self.base_url}/models" if self.base_url.endswith(("/v1", "/openai")) else f"{self.base_url}/v1/models"
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(models_url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=3) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            items = data.get("data") if isinstance(data, dict) else None
            if isinstance(items, list):
                ids = [str(it.get("id") or "").strip() for it in items if isinstance(it, dict) and it.get("id")]
                if ids:
                    for mid in ids:
                        if "athelas" in mid.lower():
                            return mid
                    return ids[0]
        except Exception:
            pass
        return ""

    def close(self) -> None:
        if self._sc is not None:
            try:
                self._sc.close("success", "web-deminify-guided").result(timeout=min(15.0, self.tinker_timeout_s))
            except Exception:
                pass

    def _http_post_json(
        self,
        url: str,
        payload: dict[str, Any],
        timeout_s: int = 180,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:

        headers = {"Content-Type": "application/json", **(extra_headers or {})}
        if self.api_key and "x-goog-api-key" not in {k.lower() for k in headers}:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body = json.dumps(payload).encode("utf-8")
        max_retries = max(0, self.max_retries)
        for attempt in range(max_retries + 1):
            req = urllib.request.Request(
                url,
                data=body,
                headers=headers,
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=timeout_s) as resp:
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

    def _chat_completions_url(self) -> str:
        if self.base_url.endswith(("/v1", "/openai")):
            return f"{self.base_url}/chat/completions"
        return f"{self.base_url}/v1/chat/completions"

    def _openai_reasoning_effort(self) -> str | None:
        if self.effort <= 0:
            return None
        if self.effort <= 0.35:
            return "low"
        if self.effort <= 0.7:
            return "medium"
        return "high"

    def _gemini_thinking_level(self) -> str | None:
        if self.effort <= 0:
            return None
        if self.effort <= 0.25:
            return "LOW"
        if self.effort <= 0.5:
            return "MEDIUM"
        if self.effort <= 0.85:
            return "HIGH"
        return "XHIGH"

    def _attach_image_to_messages(
        self,
        messages: list[dict[str, Any]],
        image_path: str | None,
    ) -> list[dict[str, Any]]:
        """Attach an optional PNG/JPEG screenshot (`<=640x400`) to the last user message for the active backend."""
        if not image_path:
            return messages
        from pathlib import Path
        import base64
        import io
        p = Path(str(image_path))
        if not p.is_absolute() and not p.is_file():
            p = Path(__file__).resolve().parents[1] / p
        if not p.is_file():
            return messages
        out_msgs = [dict(m) for m in messages]
        # Attach to the FIRST user message so multi-turn repairs keep the exact `[system, image + user1, assistant1]`
        # KV prefix cache hot instead of re-encoding the image and busting the prefix on repair turns!
        u_idx = next((i for i, m in enumerate(out_msgs) if m.get("role") == "user"), -1)
        if u_idx < 0:
            return out_msgs
        orig_content = out_msgs[u_idx].get("content", "")
        if not isinstance(orig_content, str):
            return out_msgs

        if self.backend == "tinker":
            from PIL import Image
            with Image.open(p) as im:
                pil_img = im.convert("RGB")
                if pil_img.width > 640 or pil_img.height > 400:
                    pil_img.thumbnail((640, 400))
            out_msgs[u_idx]["content"] = [{"type": "image", "image": pil_img}, {"type": "text", "text": orig_content}]
            return out_msgs

        # Encode compressed PNG base64 for OpenAI-compatible / llama.cpp / Ollama backends
        try:
            from PIL import Image
            with Image.open(p) as im:
                rgb = im.convert("RGB")
                if rgb.width > 640 or rgb.height > 400:
                    rgb.thumbnail((640, 400))
                buf = io.BytesIO()
                rgb.save(buf, format="PNG", optimize=True)
                b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        except Exception:
            b64 = base64.b64encode(p.read_bytes()).decode("ascii")

        if self.backend == "ollama":
            out_msgs[u_idx]["images"] = [b64]
        else:
            out_msgs[u_idx]["content"] = [
                {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                {"type": "text", "text": orig_content},
            ]
        return out_msgs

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
        """Generate structured JSON samples (used by `StructuralRestorer` for cluster-joint restoration)."""
        samples = self.sample_manifest(
            messages=messages,
            json_schema=json_schema,
            image_path=image_path,
            temperature=temperature,
            max_tokens=max_tokens,
            num_samples=num_samples,
            top_logprobs=top_logprobs,
        )
        for s in samples:
            s["parsed"] = s.get("manifest") or {}
        return samples

    def sample_manifest(
        self,
        *,
        messages: list[dict[str, Any]],
        json_schema: dict[str, Any] | None = None,
        gbnf_grammar: str | None = None,
        image_path: str | None = None,
        temperature: float = 0.0,
        max_tokens: int = 2048,
        num_samples: int = 1,
        top_logprobs: int = 0,
    ) -> list[dict[str, Any]]:
        """Generate `num_samples` manifest predictions with optional multimodal screenshot + per-symbol logprobs."""
        eff_messages = self._attach_image_to_messages(messages, image_path)
        if self.backend == "tinker":
            pmi = self._renderer.build_generation_prompt(eff_messages, effort=self.effort)
            try:
                _len = getattr(pmi, "length", None)
                prompt_tokens = int(_len() if callable(_len) else _len)
            except Exception:
                prompt_tokens = sum(
                    int((getattr(c, "length")() if callable(getattr(c, "length", None)) else getattr(c, "length", 0)) or 0)
                    for c in getattr(pmi, "chunks", ())
                )
            sres = None
            last_exc: Exception | None = None
            for _attempt in range(2):
                try:
                    sres = self._sampler.sample(
                        prompt=pmi,
                        num_samples=num_samples,
                        sampling_params=self._types.SamplingParams(
                            max_tokens=max_tokens,
                            temperature=temperature,
                            stop=self._stop_seqs,
                        ),
                    ).result(timeout=self.tinker_timeout_s)
                    break
                except TimeoutError as exc:
                    last_exc = exc
                    if _attempt == 0:
                        time.sleep(3.0)
                        continue
                    raise
            if sres is None and last_exc is not None:
                raise last_exc
            out = []
            for idx, seq in enumerate(sres.sequences):
                toks = list(seq.tokens)
                lps = list(seq.logprobs) if seq.logprobs is not None else [-0.3] * len(toks)
                pieces = [self._tokenizer.decode([tid]) for tid in toks]
                parsed, _ = self._renderer.parse_response(toks)
                content = parsed.get("content", "")
                txt = (
                    "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                    if isinstance(content, list)
                    else str(content)
                )
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, list(seq.logprobs)) if seq.logprobs is not None else {}
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "prompt_tokens": prompt_tokens if idx == 0 else 0,
                            "tokens": len(toks), "raw": txt})
            return out

        if self.backend in ("vllm", "sglang", "openai"):
            payload: dict[str, Any] = {
                "model": self.model,
                "messages": eff_messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                "n": num_samples,
                "logprobs": True,
            }
            if top_logprobs and int(top_logprobs) > 0:
                payload["top_logprobs"] = min(20, int(top_logprobs))
            if self.backend in ("vllm", "sglang"):
                payload["chat_template_kwargs"] = {"enable_thinking": bool(self.effort > 0)}
                r_eff = self._openai_reasoning_effort()
                if r_eff:
                    payload["reasoning_effort"] = r_eff
            elif self.effort > 0:
                r_eff = self._openai_reasoning_effort()
                if r_eff:
                    payload["reasoning_effort"] = r_eff
            if json_schema:
                payload["response_format"] = {
                    "type": "json_schema",
                    "json_schema": {"name": "rename_manifest", "strict": True, "schema": json_schema},
                }
            endpoint = self._chat_completions_url()
            # Staged 400 fallback: preserve strict json_schema (xgrammar/llguidance) even when
            # a server rejects chat_template_kwargs, reasoning_effort, or logprobs.
            attempt_payload = dict(payload)
            try:
                data = self._http_post_json(endpoint, attempt_payload)
            except RuntimeError as exc:
                if "HTTP 400" not in str(exc):
                    raise
                if "chat_template_kwargs" in attempt_payload or "reasoning_effort" in attempt_payload:
                    attempt_payload = {k: v for k, v in attempt_payload.items() if k not in ("chat_template_kwargs", "reasoning_effort")}
                    try:
                        data = self._http_post_json(endpoint, attempt_payload)
                    except RuntimeError as exc2:
                        if "HTTP 400" not in str(exc2):
                            raise
                        attempt_payload = {k: v for k, v in attempt_payload.items() if k not in ("logprobs", "top_logprobs")}
                        try:
                            data = self._http_post_json(endpoint, attempt_payload)
                        except RuntimeError as exc3:
                            if "HTTP 400" not in str(exc3) or not json_schema:
                                raise
                            attempt_payload["response_format"] = {"type": "json_object"}
                            data = self._http_post_json(endpoint, attempt_payload)
                else:
                    attempt_payload = {k: v for k, v in attempt_payload.items() if k not in ("logprobs", "top_logprobs")}
                    try:
                        data = self._http_post_json(endpoint, attempt_payload)
                    except RuntimeError as exc2:
                        if "HTTP 400" not in str(exc2) or not json_schema:
                            raise
                        attempt_payload["response_format"] = {"type": "json_object"}
                        data = self._http_post_json(endpoint, attempt_payload)
            usage = data.get("usage") or {}
            prompt_tokens = int(usage.get("prompt_tokens") or 0)
            completion_tokens_total = int(usage.get("completion_tokens") or 0)
            out = []
            choices = data.get("choices") or []
            for idx, ch in enumerate(choices):
                txt = ((ch.get("message") or {}).get("content")) or ""
                lp_items = ((ch.get("logprobs") or {}).get("content")) or []
                pieces = [str(it.get("token", "")) for it in lp_items]
                lps = [float(it.get("logprob", -0.3)) for it in lp_items]
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, [it.get("logprob") for it in lp_items])
                alts = extract_symbol_alternatives(lp_items) if top_logprobs else {}
                comp_toks = (completion_tokens_total if len(choices) == 1 and completion_tokens_total > 0 else 0) or len(pieces) or max(1, len(txt) // 4)
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "symbol_alternatives": alts,
                            "prompt_tokens": prompt_tokens if idx == 0 else 0,
                            "tokens": comp_toks, "raw": txt})
            return out

        if self.backend == "gemini":
            sys_parts: list[dict[str, str]] = []
            contents: list[dict[str, Any]] = []
            for m in eff_messages:
                role = m.get("role", "user")
                c = m.get("content", "")
                if role == "system":
                    if isinstance(c, str) and c.strip():
                        sys_parts.append({"text": c})
                    continue
                parts: list[dict[str, Any]] = []
                if isinstance(c, str):
                    parts.append({"text": c})
                elif isinstance(c, list):
                    for block in c:
                        if not isinstance(block, dict):
                            continue
                        if block.get("type") == "text":
                            parts.append({"text": str(block.get("text") or "")})
                        elif block.get("type") == "image_url":
                            url_str = str(((block.get("image_url") or {}).get("url")) or "")
                            if url_str.startswith("data:") and ";base64," in url_str:
                                header, b64_data = url_str.split(";base64,", 1)
                                mime = header[5:] or "image/png"
                                parts.append({"inlineData": {"mimeType": mime, "data": b64_data}})
                if parts:
                    contents.append({"role": "model" if role == "assistant" else "user", "parts": parts})

            gen_cfg: dict[str, Any] = {
                "temperature": temperature,
                "maxOutputTokens": max_tokens,
                "responseMimeType": "application/json",
            }
            if json_schema:
                gen_cfg["responseJsonSchema"] = json_schema
            t_level = self._gemini_thinking_level()
            if t_level:
                gen_cfg["thinkingConfig"] = {"thinkingLevel": t_level}

            endpoint = f"{self.base_url}/v1beta/models/{self.model}:generateContent"
            headers = {"x-goog-api-key": self.api_key}
            out = []
            for _ in range(max(1, num_samples)):
                payload: dict[str, Any] = {"contents": contents, "generationConfig": dict(gen_cfg)}
                if sys_parts:
                    payload["systemInstruction"] = {"parts": sys_parts}
                try:
                    data = self._http_post_json(endpoint, payload, timeout_s=240, extra_headers=headers)
                except RuntimeError as exc:
                    if "HTTP 400" not in str(exc) or "responseJsonSchema" not in payload["generationConfig"]:
                        raise
                    payload["generationConfig"].pop("responseJsonSchema", None)
                    try:
                        data = self._http_post_json(endpoint, payload, timeout_s=240, extra_headers=headers)
                    except RuntimeError as exc2:
                        if "HTTP 400" not in str(exc2) or "thinkingConfig" not in payload["generationConfig"]:
                            raise
                        payload["generationConfig"].pop("thinkingConfig", None)
                        data = self._http_post_json(endpoint, payload, timeout_s=240, extra_headers=headers)
                cands = data.get("candidates") or []
                txt = ""
                if cands:
                    cand_parts = ((cands[0].get("content") or {}).get("parts")) or []
                    txt = "".join(str(p.get("text") or "") for p in cand_parts if isinstance(p, dict) and not p.get("thought"))
                usage = data.get("usageMetadata") or {}
                prompt_toks = int(usage.get("promptTokenCount") or 0)
                comp_toks = int(usage.get("candidatesTokenCount") or 0) + int(usage.get("thoughtsTokenCount") or 0)
                if comp_toks <= 0:
                    comp_toks = max(1, len(txt) // 4) if txt else 0
                obj, ok = parse_manifest_json(txt)
                out.append({
                    "manifest": obj, "json_ok": ok, "confidences": {}, "name_logprobs": {},
                    "prompt_tokens": prompt_toks, "tokens": comp_toks, "raw": txt,
                })
            return out

        if self.backend == "llamacpp":
            # llama.cpp `llama-server` supports native GBNF `grammar` AND `json_schema` on `/v1/chat/completions`!
            payload = {
                "model": self.model,
                "messages": eff_messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                "logprobs": True,
            }
            if top_logprobs and int(top_logprobs) > 0:
                payload["top_logprobs"] = min(20, int(top_logprobs))
            if gbnf_grammar:
                payload["grammar"] = gbnf_grammar
            elif json_schema:
                payload["json_schema"] = json_schema
            payload["chat_template_kwargs"] = {"enable_thinking": bool(self.effort > 0)}
            out = []
            for _ in range(max(1, num_samples)):
                try:
                    data = self._http_post_json(f"{self.base_url}/v1/chat/completions", payload)
                except RuntimeError as exc:
                    if "HTTP 400" not in str(exc) or "chat_template_kwargs" not in payload:
                        raise
                    payload = {k: v for k, v in payload.items() if k != "chat_template_kwargs"}
                    data = self._http_post_json(f"{self.base_url}/v1/chat/completions", payload)
                usage = data.get("usage") or {}
                ch = (data.get("choices") or [{}])[0]
                msg_obj = ch.get("message") or {}
                lp_items = ((ch.get("logprobs") or {}).get("content")) or []
                pieces = [str(it.get("token", "")) for it in lp_items]
                lps = [float(it.get("logprob", -0.3)) for it in lp_items]
                txt = msg_obj.get("content") or msg_obj.get("reasoning_content") or "".join(pieces)
                obj, ok = parse_manifest_json(txt)
                confs = extract_symbol_confidences_from_pieces(pieces, lps)
                name_lps = extract_symbol_logprobs(pieces, [it.get("logprob") for it in lp_items])
                alts = extract_symbol_alternatives(lp_items) if top_logprobs else {}
                out.append({"manifest": obj, "json_ok": ok, "confidences": confs, "name_logprobs": name_lps,
                            "symbol_alternatives": alts,
                            "prompt_tokens": int(usage.get("prompt_tokens") or 0),
                            "tokens": int(usage.get("completion_tokens") or len(pieces) or len(txt) // 4), "raw": txt})
            return out

        if self.backend == "ollama":
            payload = {
                "model": self.model,
                "messages": eff_messages,
                "stream": False,
                "think": bool(self.effort > 0),
                "options": {"temperature": temperature, "num_predict": max_tokens},
            }
            if json_schema:
                payload["format"] = json_schema
            out = []
            for _ in range(max(1, num_samples)):
                try:
                    data = self._http_post_json(f"{self.base_url}/api/chat", payload)
                except RuntimeError as exc:
                    if "HTTP 400" not in str(exc) or "think" not in payload:
                        raise
                    payload = {k: v for k, v in payload.items() if k != "think"}
                    data = self._http_post_json(f"{self.base_url}/api/chat", payload)
                txt = ((data.get("message") or {}).get("content")) or ""
                obj, ok = parse_manifest_json(txt)
                out.append({"manifest": obj, "json_ok": ok, "confidences": {},
                            "prompt_tokens": int(data.get("prompt_eval_count") or 0),
                            "tokens": int(data.get("eval_count", len(txt) // 4)), "raw": txt})
            return out

        raise ValueError(f"Unsupported backend: {self.backend}")


UnifiedModelClient = UnifiedManifestClient
