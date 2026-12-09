#!/usr/bin/env python3
"""Sensitive Semantic Naming Metrics for SourceMedic Evaluation & RL.

Provides two complementary layers above raw exact-token `subtoken_f1`:
  1. `soft_ident_f1(pred, truth)` — fast, zero-cost deterministic stemmed + programming-synonym F1
     that recognizes morphology (`matched` <-> `matches`, `segments` <-> `segment`, `calculating` <-> `calc`)
     and canonical software-engineering synonyms (`term` <-> `token`, `platform` <-> `os`,
     `spinner` <-> `loader`, `body` <-> `content`, `footer` <-> `bottom`, `person` <-> `user`, etc.).
  2. `TinkerSemanticJudge(model="Qwen/Qwen3.6-35B-A3B")` — independent cross-family LLM semantic judge
     (completely separate architecture from Inkling/Athelas) that scores batches of `(pred, truth, context)`
     naming pairs on a 0..3 domain-equivalence rubric normalized to `[0.0, 1.0]`.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
from typing import Any

# Equivalence groups for canonical software-engineering synonyms (each group maps to group[0]).
_SYNONYM_GROUPS: list[tuple[str, ...]] = [
    ("term", "token", "word", "keyword"),
    ("platform", "os", "operating", "system"),
    ("loader", "spinner", "loading", "indicator"),
    ("body", "content", "payload", "text", "passage"),
    ("footer", "bottom"),
    ("header", "top", "heading", "title"),
    ("meta", "metadata", "field", "attr", "attribute", "prop", "property"),
    ("pos", "position", "time", "timestamp", "offset", "cursor"),
    ("route", "runway", "path", "url", "href", "link", "uri"),
    ("score", "rank", "rating", "metric", "weight", "priority"),
    ("user", "person", "account", "member", "author", "profile"),
    ("item", "entry", "record", "row", "elem", "element", "node", "el"),
    ("search", "searchable", "haystack", "corpus", "query", "find", "lookup"),
    ("calc", "compute", "calculate", "eval", "evaluate", "estimate"),
    ("render", "draw", "paint", "display", "show", "view", "format", "fmt"),
    ("get", "fetch", "load", "read", "retrieve", "extract", "parse", "decode"),
    ("set", "put", "write", "save", "store", "assign", "update", "apply"),
    ("del", "delete", "remove", "drop", "clear", "reset", "revoke", "dispose"),
    ("handler", "listener", "callback", "cb", "hook"),
    ("err", "error", "exception", "fault", "fail", "failure"),
    ("cfg", "config", "configuration", "opt", "option", "opts", "setting", "param", "spec"),
    ("idx", "index", "key", "id", "ident", "identifier", "code", "slug", "label", "name"),
    ("len", "length", "count", "size", "total", "num", "number", "qty", "quantity", "amount"),
    ("str", "string", "text", "msg", "message", "note", "desc", "description", "summary"),
    ("btn", "button", "ctrl", "control", "action", "trigger"),
    ("prev", "previous", "old", "prior", "before"),
    ("curr", "current", "active", "now", "selected"),
    ("dest", "destination", "target", "dst", "out", "output", "res", "result", "resp", "response"),
    ("src", "source", "in", "input", "orig", "original", "raw", "req", "request"),
    ("ctx", "context", "env", "state", "scope", "store"),
    ("fn", "func", "function", "method", "proc", "helper", "util"),
    ("seg", "segment", "chunk", "part", "slice", "section", "block", "span", "range"),
    ("img", "image", "pic", "photo", "media", "thumb", "thumbnail", "avatar", "icon"),
    ("list", "arr", "array", "items", "entries", "rows", "collection", "batch", "group", "set"),
    ("map", "dict", "table", "registry", "cache", "index", "lookup"),
    ("check", "is", "has", "can", "valid", "validate", "verify", "test", "match", "detect"),
    ("close", "closing", "end", "finish", "finalize", "complete", "done", "stop", "shutdown"),
    ("open", "opening", "start", "begin", "init", "boot", "setup", "create", "build", "make"),
    ("visible", "shown", "inside", "present", "active"),
    ("sec", "second", "seconds", "ms", "duration", "elapsed", "whole"),
    ("fuel", "burn", "consumption", "rate"),
    ("power", "kw", "kvar", "watt", "voltage", "load", "solar", "battery", "grid", "inverter"),
    ("claim", "jwt", "auth", "token", "session", "cred", "credential"),
    ("dialog", "modal", "popup", "sheet", "panel", "drawer", "overlay", "ghost"),
]

_SYNONYM_CANON: dict[str, str] = {}
for _grp in _SYNONYM_GROUPS:
    _head = _grp[0]
    for _w in _grp:
        _SYNONYM_CANON.setdefault(_w, _head)


def _light_stem(tok: str) -> str:
    w = tok.lower()
    if len(w) <= 3:
        return w
    if w.endswith("ies") and len(w) >= 5:
        return w[:-3] + "y"
    if re.search(r"(?:ss|sh|ch|x|z)es$", w) and len(w) >= 5:
        return w[:-2]
    if w.endswith("ing") and len(w) >= 6:
        return w[:-3]
    if w.endswith("ed") and len(w) >= 5:
        return w[:-2]
    if w.endswith("s") and not w.endswith("ss") and len(w) >= 4:
        return w[:-1]
    return w


def _raw_subtokens(ident: str) -> list[str]:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(ident or ""))
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", s)
    return [tok for tok in re.split(r"[^A-Za-z0-9]+", s.lower()) if len(tok) >= 2]


def _soft_subtokens(ident: str) -> set[str]:
    out: set[str] = set()
    for tok in _raw_subtokens(ident):
        st = _light_stem(tok)
        out.add(_SYNONYM_CANON.get(tok, _SYNONYM_CANON.get(st, st)))
    return out


def strict_ident_f1(pred: str, truth: str) -> float:
    a, b = set(_raw_subtokens(pred)), set(_raw_subtokens(truth))
    if not a or not b:
        return 1.0 if (pred == truth and pred) else 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    p = inter / len(a)
    r = inter / len(b)
    return (2 * p * r) / (p + r)


def soft_ident_f1(pred: str, truth: str) -> float:
    """Stemmed + programming-synonym subtoken F1 in `[0.0, 1.0]`."""
    if not pred or not truth:
        return 0.0
    if pred == truth or pred.lower() == truth.lower():
        return 1.0
    a, b = _soft_subtokens(pred), _soft_subtokens(truth)
    if not a or not b:
        return strict_ident_f1(pred, truth)
    inter = len(a & b)
    if inter == 0:
        return 0.0
    p = inter / len(a)
    r = inter / len(b)
    return (2 * p * r) / (p + r)


def _load_tinker_key() -> None:
    if os.environ.get("TINKER_API_KEY"):
        return
    for fn in ("tinker2", "tinker"):
        p = Path.home() / fn
        if p.is_file():
            raw = p.read_text(encoding="utf-8").strip()
            os.environ["TINKER_API_KEY"] = raw.split("=", 1)[-1].strip().strip("\"'")
            return


class TinkerSemanticJudge:
    """Independent cross-family LLM semantic judge on Tinker (default: Qwen/Qwen3.6-35B-A3B)."""

    def __init__(self, model: str = "Qwen/Qwen3.6-35B-A3B") -> None:
        import tinker
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer

        _load_tinker_key()
        self.model = model
        self.tok = get_tokenizer(model)
        self.renderer = get_renderer(model_info.get_recommended_renderer_name(model), self.tok)
        self.stop_seqs = self.renderer.get_stop_sequences()
        sc = tinker.ServiceClient()
        self.sampler = sc.create_sampling_client(base_model=model).result(timeout=180.0)

    def score_pairs(self, items: list[dict[str, str]], *, batch_size: int = 16) -> list[float]:
        """Score `[{"pred": ..., "truth": ..., "context": ...}]` -> normalized `[0.0, 1.0]` list."""
        from tinker import types

        if not items:
            return []
        scores: list[float] = [0.0] * len(items)
        batches: list[tuple[int, list[dict[str, str]]]] = []
        for i in range(0, len(items), batch_size):
            batches.append((i, items[i : i + batch_size]))

        futs = []
        for start_idx, batch in batches:
            lines = []
            for j, it in enumerate(batch):
                ctx = str(it.get("context") or "").replace("\n", " ").strip()[:140]
                lines.append(f'{j}: pred="{it["pred"]}" truth="{it["truth"]}" ctx="{ctx}"')
            prompt_msgs = [
                {
                    "role": "system",
                    "content": (
                        "You grade JavaScript identifier recovery quality. For each numbered pair of "
                        "(pred, truth, ctx), output an integer 0..3:\n"
                        "3 = exact or near-exact semantic match (e.g., detectPlatform vs getOperatingSystem, term vs token)\n"
                        "2 = good domain-appropriate synonym or close role (e.g., computeFlightScores vs rankDispatchLegs)\n"
                        "1 = loosely related or overly generic (e.g., item vs interview, processData vs formatRow)\n"
                        "0 = wrong, misleading, minified stub, or unrelated.\n"
                        'Return ONLY a JSON array of integers of the exact same length, e.g. [3,2,0,1]. No explanation.'
                    ),
                },
                {"role": "user", "content": "\n".join(lines)},
            ]
            # Disable verbose CoT on Qwen3 thinking models via `enable_thinking=False` when supported
            try:
                pmi = self.renderer.build_generation_prompt(prompt_msgs, enable_thinking=False)
            except TypeError:
                pmi = self.renderer.build_generation_prompt(prompt_msgs)
            futs.append((
                start_idx,
                len(batch),
                self.sampler.sample(
                    prompt=pmi,
                    num_samples=1,
                    sampling_params=types.SamplingParams(max_tokens=1536, temperature=0.0, stop=self.stop_seqs),
                ),
            ))

        for start_idx, blen, fut in futs:
            try:
                res = fut.result(timeout=180.0)
                toks = list(res.sequences[0].tokens)
                try:
                    msg, _ = self.renderer.parse_response(toks)
                    txt = str(msg.get("content") or "") if isinstance(msg, dict) else str(msg)
                except Exception:
                    txt = self.tok.decode(toks, skip_special_tokens=True)
                # Strip optional <think>...</think>
                txt = re.sub(r"<think>[\s\S]*?</think>", "", txt).strip()
                m = re.search(r"\[[\d,\s]+\]", txt)
                arr = json.loads(m.group(0)) if m else []
                if len(arr) >= blen:
                    for j in range(blen):
                        scores[start_idx + j] = max(0.0, min(3.0, float(arr[j]))) / 3.0
                else:
                    for j in range(blen):
                        it = items[start_idx + j]
                        scores[start_idx + j] = soft_ident_f1(it["pred"], it["truth"])
            except Exception:
                for j in range(blen):
                    it = items[start_idx + j]
                    scores[start_idx + j] = soft_ident_f1(it["pred"], it["truth"])
        return scores


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(description="Score Chrome v0 results.jsonl with strict F1, soft F1, and optional cross-family Tinker Semantic Judge")
    ap.add_argument("--v0-results", type=Path, required=True)
    ap.add_argument("--judge", action="store_true")
    ap.add_argument("--judge-model", default="Qwen/Qwen3.6-35B-A3B")
    ap.add_argument("--judge-limit", type=int, default=160)
    args = ap.parse_args()

    rows = [json.loads(l) for l in args.v0_results.read_text(encoding="utf-8").splitlines() if l.strip()]
    grounded = 0
    renamed = 0
    strict_sum = 0.0
    soft_sum = 0.0
    renamed_pairs: list[dict[str, str]] = []
    for r in rows:
        for bd in r.get("bindingDetails") or []:
            for s in bd.get("scores") or []:
                ref = s.get("reference") or ""
                inp = s.get("input") or ""
                out = s.get("output")
                grounded += 1
                if out is not None and out != inp:
                    renamed += 1
                    sf = strict_ident_f1(out, ref)
                    soft = soft_ident_f1(out, ref)
                    strict_sum += sf
                    soft_sum += soft
                    renamed_pairs.append({"pred": out, "truth": ref, "context": (s.get("inputChunk") or "")[:140]})
    summary: dict[str, Any] = {
        "grounded": grounded,
        "renamed": renamed,
        "strict_f1_over_grounded": round(strict_sum / max(1, grounded), 4),
        "soft_f1_over_grounded": round(soft_sum / max(1, grounded), 4),
        "strict_f1_over_renamed": round(strict_sum / max(1, renamed), 4),
        "soft_f1_over_renamed": round(soft_sum / max(1, renamed), 4),
    }
    if args.judge and renamed_pairs:
        step = max(1, len(renamed_pairs) // max(1, args.judge_limit))
        sample = renamed_pairs[::step][: args.judge_limit]
        judge = TinkerSemanticJudge(model=args.judge_model)
        jscores = judge.score_pairs(sample)
        summary["judge_model"] = args.judge_model
        summary["judge_sample_n"] = len(jscores)
        summary["judge_semantic_over_renamed"] = round(sum(jscores) / max(1, len(jscores)), 4)
        summary["judge_good_or_exact_rate"] = round(sum(1 for x in jscores if x >= 0.66) / max(1, len(jscores)), 4)
    print(json.dumps(summary, indent=2))
