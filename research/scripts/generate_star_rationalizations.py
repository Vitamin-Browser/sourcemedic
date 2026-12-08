#!/usr/bin/env python3
"""Generate concise, 100%-ground-truth-exact STaR CoT rationalizations strictly on Tinker `:free`.

Given verified ground-truth `(messages, assistant_target)` cluster rows from:
  1. `.local/sourcemedic-oss-webapps-props-clusters-v6/` (real OSS web apps with `// used:` property clues)
  2. `.local/sourcemedic-v5-dataset/train_sft_v5.jsonl` (hard real OSS profiles + browser web-app archetypes)
  3. `.local/sourcemedic-v2-3-dataset/train.jsonl` (rich browser UI web-app archetypes)

Uses STRICTLY `thinkingmachines/Inkling-2-Mini:peft:65536:free` at `effort=0.0` to synthesize a crisp,
concise analytical scratchpad (`350–1,500` chars) explaining how the minified code's DOM/UI clues,
control flow, and `// used:` property snippets lead directly to the EXACT ground-truth author names.

Then emits clean `effort=0.5` SFT rows where:
  - `messages` = exact production `/v1/map` user prompt (zero oracle leakage)
  - `thinking` = concise analytical scratchpad
  - `assistant_target` = 100% exact ground-truth author JSON (`name_f1=1.0`, `prop_f1=1.0`)
  - `train_effort` = 0.5
"""
from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import random
import re
import sys
import time
from typing import Any

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"
REPO_ROOT = Path(__file__).resolve().parents[2]


def load_api_key() -> str:
    if os.environ.get("TINKER_API_KEY"):
        return os.environ["TINKER_API_KEY"].strip()
    p = Path.home() / "tinker2"
    if p.is_file():
        raw = p.read_text(encoding="utf-8").strip()
        key = raw.split("=", 1)[-1].strip().strip("\"'")
        os.environ["TINKER_API_KEY"] = key
        return key
    raise RuntimeError("No TINKER_API_KEY in env or ~/tinker2")


RATIONALIZE_SYS = (
    "You are writing a concise internal reasoning scratchpad for JavaScript decompilation. "
    "Given the minified JS prompt and its exact target JSON output, write a brief, crisp 4-to-7 bullet "
    "technical reasoning trace (strictly 350 to 1,300 characters total, plain text, no JSON block) "
    "deriving each restored function name, key local variable name, and internal property name directly "
    "from the code's DOM/HTML clues, string literals, arithmetic, and `// used:` usage snippets. "
    "Write in first-person present analytical style ('Looking at unit...', 'The DOM label shows...'). "
    "NEVER mention 'target', 'ground truth', 'oracle', or 'given answer'."
)

LEAK_PAT = re.compile(
    r"\b(ground[\s_-]?truth|oracle|given answer|target json|provided output|expected output|gold label)\b",
    re.IGNORECASE,
)


def _select_candidates(
    v6_webapps_dir: Path,
    v5_sft_path: Path,
    legacy_sft_path: Path,
    *,
    n_webapps: int,
    n_hard_oss: int,
    n_browser_ui: int,
    seed: int,
) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    seen: set[tuple[str, str, str, str]] = set()

    def _k(r: dict[str, Any]) -> tuple[str, str, str, str]:
        return (
            str(r.get("repo") or ""),
            str(r.get("compiler_variant") or ""),
            str(r.get("cluster_id") or ""),
            str(r.get("cluster_mode") or ""),
        )

    def _is_clean_gt(r: dict[str, Any]) -> bool:
        if r.get("thinking"):
            return False  # only pure ground-truth rows, never teacher outputs
        u = r["messages"][-1]["content"] if r.get("messages") else ""
        if not isinstance(u, str) or len(u) > 18000:
            return False
        at = str(r.get("assistant_target") or "")
        if not at or len(at) > 10000:
            return False
        try:
            obj = json.loads(at)
            return isinstance(obj, dict) and bool(obj.get("units"))
        except Exception:
            return False

    # 1. Real OSS web apps with `// used:` property clues (highest priority!)
    wa_props: list[dict[str, Any]] = []
    wa_other: list[dict[str, Any]] = []
    for p in sorted(v6_webapps_dir.glob("*.jsonl")):
        with p.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                if not _is_clean_gt(r):
                    continue
                tgt = json.loads(r["assistant_target"])
                if tgt.get("property_names"):
                    wa_props.append(r)
                else:
                    wa_other.append(r)
    rng.shuffle(wa_props)
    rng.shuffle(wa_other)
    # Prioritize `// used:` rows first
    wa_props.sort(key=lambda r: 0 if "// used:" in r["messages"][-1]["content"] else 1)

    picked: list[dict[str, Any]] = []
    for r in wa_props + wa_other:
        if len(picked) >= n_webapps:
            break
        k = _k(r)
        if k in seen:
            continue
        seen.add(k)
        r["_star_bucket"] = "v6_webapp_props"
        picked.append(r)

    # 2. Hard real OSS profiles (from v5 ground-truth rows)
    hard_profs = {
        "terser_mangle_props", "closure_advanced", "closure_simple", "js_confuser",
        "webpack5_mangle_exports", "obf_mangled_sa", "obf_extreme", "swc_es5", "terser_mangle",
    }
    hard_pool: list[dict[str, Any]] = []
    with v5_sft_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            r = json.loads(line)
            if not _is_clean_gt(r):
                continue
            if r.get("screenshot_path"):
                continue
            if str(r.get("compiler_variant") or "") in hard_profs:
                hard_pool.append(r)
    rng.shuffle(hard_pool)
    hard_picked = 0
    prof_cnt: Counter = Counter()
    for r in hard_pool:
        if hard_picked >= n_hard_oss:
            break
        k = _k(r)
        if k in seen:
            continue
        prof = str(r.get("compiler_variant") or "")
        if prof_cnt[prof] >= max(70, n_hard_oss // 5):
            continue
        seen.add(k)
        prof_cnt[prof] += 1
        r["_star_bucket"] = f"hard_oss_{prof}"
        picked.append(r)
        hard_picked += 1

    # 3. Browser UI / multimodal web apps (from legacy v2.3 ground-truth rows)
    ui_pool: list[dict[str, Any]] = []
    if legacy_sft_path.is_file():
        with legacy_sft_path.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                if not _is_clean_gt(r):
                    continue
                if r.get("screenshot_path") or "v2" in str(r.get("repo") or "") or "web" in str(r.get("source_track") or ""):
                    ui_pool.append(r)
    rng.shuffle(ui_pool)
    ui_picked = 0
    repo_cnt: Counter = Counter()
    for r in ui_pool:
        if ui_picked >= n_browser_ui:
            break
        k = _k(r)
        if k in seen:
            continue
        rp = str(r.get("repo") or "")
        if repo_cnt[rp] >= 8:
            continue
        seen.add(k)
        repo_cnt[rp] += 1
        r["_star_bucket"] = "browser_ui"
        picked.append(r)
        ui_picked += 1

    rng.shuffle(picked)
    return picked


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--v6-webapps-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-oss-webapps-props-clusters-v6")
    ap.add_argument("--v5-sft", type=Path, default=REPO_ROOT / ".local/sourcemedic-v5-dataset/train_sft_v5.jsonl")
    ap.add_argument("--legacy-sft", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset/train.jsonl")
    ap.add_argument("--out", type=Path, default=REPO_ROOT / ".local/sourcemedic-v6-dataset/star_cot_gt.jsonl")
    ap.add_argument("--n-webapps", type=int, default=380)
    ap.add_argument("--n-hard-oss", type=int, default=420)
    ap.add_argument("--n-browser-ui", type=int, default=350)
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--seed", type=int, default=20261208)
    args = ap.parse_args()

    if ":free" not in str(args.model):
        raise RuntimeError(f"STRICT FREE-ONLY GUARD: refusing non-free model {args.model!r}")

    load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    args.out.parent.mkdir(parents=True, exist_ok=True)
    done_keys: set[tuple[str, str, str, str]] = set()
    if args.out.is_file():
        with args.out.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                done_keys.add((
                    str(r.get("repo") or ""),
                    str(r.get("compiler_variant") or ""),
                    str(r.get("cluster_id") or ""),
                    str(r.get("cluster_mode") or ""),
                ))

    cands = _select_candidates(
        args.v6_webapps_dir,
        args.v5_sft,
        args.legacy_sft,
        n_webapps=args.n_webapps,
        n_hard_oss=args.n_hard_oss,
        n_browser_ui=args.n_browser_ui,
        seed=args.seed,
    )
    todo = [
        r for r in cands
        if (str(r.get("repo") or ""), str(r.get("compiler_variant") or ""), str(r.get("cluster_id") or ""), str(r.get("cluster_mode") or "")) not in done_keys
    ]
    print(f"Selected {len(cands)} GT rows ({len(done_keys)} already done, {len(todo)} remaining)", flush=True)
    if not todo:
        return

    tokenizer = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer, **r_kwargs)
    stop_seqs = renderer.get_stop_sequences()

    sc = tinker.ServiceClient()
    sampler = sc.create_sampling_client(base_model=args.model).result(timeout=120.0)

    drop_reasons: Counter = Counter()

    def _run_one(row: dict[str, Any]) -> dict[str, Any] | None:
        user_txt = str(row["messages"][-1]["content"])
        tgt_txt = str(row["assistant_target"])
        # Compact target summary for rationalization prompt so we stay well inside prompt budget
        prompt_u = (
            "## Minified Cluster Prompt\n"
            + user_txt[:12000]
            + "\n\n## Exact Restored Output\n```json\n"
            + tgt_txt[:5500]
            + "\n```\n\nWrite the concise 4-to-7 bullet analytical scratchpad (350-1,400 chars, plain text, no JSON)."
        )
        pmi = renderer.build_generation_prompt(
            [{"role": "system", "content": RATIONALIZE_SYS}, {"role": "user", "content": prompt_u}],
            effort=0.0,
        )
        if pmi.length > 10000:
            drop_reasons["prompt_too_long"] += 1
            return None
        res = sampler.sample(
            prompt=pmi,
            num_samples=1,
            sampling_params=types.SamplingParams(max_tokens=2048, temperature=0.35, stop=stop_seqs),
        ).result(timeout=240.0)
        if not res.sequences:
            drop_reasons["no_seq"] += 1
            return None
        parsed_msg, parse_ok = renderer.parse_response(list(res.sequences[0].tokens))
        if getattr(parse_ok, "value", parse_ok) not in (True, "stop_sequence"):
            drop_reasons[f"parse_{getattr(parse_ok, 'value', parse_ok)}"] += 1
            return None
        content = parsed_msg.get("content", "")
        if isinstance(content, list):
            txt = "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text")
        else:
            txt = str(content or "")
        txt = txt.strip()
        if "<|" in txt or "|>" in txt:
            drop_reasons["ctrl_token"] += 1
            return None
        if len(txt) < 180 or len(txt) > 2200:
            drop_reasons["len_oob"] += 1
            return None
        if LEAK_PAT.search(txt) or "```json" in txt.lower():
            drop_reasons["leak_or_json"] += 1
            return None
        out = dict(row)
        out["thinking"] = txt
        out["train_effort"] = 0.5
        out["star_rationalized"] = True
        return out

    t0 = time.time()
    ok = 0
    drop = 0
    err = 0
    buckets: Counter = Counter()
    with args.out.open("a", encoding="utf-8") as fout, ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(_run_one, r) for r in todo]
        for idx, fut in enumerate(as_completed(futs), 1):
            try:
                res = fut.result()
                if res is not None:
                    fout.write(json.dumps(res, ensure_ascii=False) + "\n")
                    fout.flush()
                    ok += 1
                    buckets[res.get("_star_bucket", "?")] += 1
                else:
                    drop += 1
            except Exception as exc:
                err += 1
                if err <= 10:
                    print(f"  WARN: {type(exc).__name__}: {str(exc)[:120]}", flush=True)
            if idx % 50 == 0 or idx == len(todo):
                print(f"[{idx}/{len(todo)} {time.time()-t0:.0f}s] ok={ok} drop={drop} err={err} buckets={dict(buckets.most_common(5))}", flush=True)

    print(json.dumps({"ok": ok, "drop": drop, "err": err, "elapsed_s": round(time.time() - t0, 1), "buckets": dict(buckets)}, indent=2), flush=True)


if __name__ == "__main__":
    main()
