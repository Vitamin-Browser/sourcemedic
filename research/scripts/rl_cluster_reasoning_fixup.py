#!/usr/bin/env python3
"""Stage 3 (A/B Prototype) — Budgeted Likelihood-Rewarded Reasoning RL Trainer (Tinker GRPO).

Tests whether short, budgeted reasoning traces (`z`, e.g. <= 160 tokens, `effort = 0.25`) improve
hard Pass-2 solver-feedback fixups (or hard frontier Pass-1 clusters) using a dense hybrid reward:

    R(z, y_hat) = w_ver * verifier_score(y_hat)
                + w_ll  * clamp(NLL_ref(y* | x) - NLL_ref(y* | x, z), -1.5, +1.5)
                - beta  * max(0, (len(z) - target_z_tokens) / target_z_tokens)
                - gamma * max(0, code_4gram_overlap(z, y*) - 0.15)

Key safeguards against classic latent-CoT RL failure modes:
  1. Frozen reference model (`ref_tc`, NEVER updated) computes `NLL_ref(y* | x, z)` so the policy
     cannot co-adapt a secret codebook inside `z`.
  2. Exact token-boundary masking computes `NLL_ref` strictly over `y*` tokens (`weights = 0` on
     prompt and `thinking` tokens).
  3. Length budget (`target_z_tokens`) + 4-gram code-copying penalty prevent draft-copying collapse
     (dumping raw JS code into `<think>` to game likelihood).
  4. Sparing rollouts (`--group-size 3`, default) since `ll_gain` gives dense continuous variance
     even when all rollouts partially fail.
  5. Optional `--distill-out`: writes every `proven`/`tested` `(x -> y_hat)` win to JSONL so
     reasoning-discovered fixes can be distilled back into the zero-latency `effort=0.0` model.

Modes:
  --dry-run : Verify exact thinking/text token masking, overlap guardrails, and dataset loading (0 network calls)
  --run     : Live Tinker GRPO training (with frozen reference likelihood scoring)
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import random
import re
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    DEFAULT_MODEL,
    _attach_screenshot,
    _make_grpo_datum,
    load_api_key,
    score_cluster_rollout,
    score_fixup_rollout,
)


def split_thinking_and_text(renderer: Any, tokens: list[int]) -> tuple[str, str]:
    """Extract `(thinking_trace, answer_text)` from a `TmlV0Renderer` completion."""
    parsed_msg, _ = renderer.parse_response(tokens)
    content = parsed_msg.get("content", "")
    if isinstance(content, str):
        return "", content
    thinking_parts: list[str] = []
    text_parts: list[str] = []
    if isinstance(content, list):
        for p in content:
            if not isinstance(p, dict):
                continue
            ptype = p.get("type")
            if ptype == "thinking":
                thinking_parts.append(str(p.get("thinking") or p.get("text") or ""))
            elif ptype == "text":
                text_parts.append(str(p.get("text") or ""))
    return "\n".join(thinking_parts).strip(), "\n".join(text_parts).strip()


def _code_tokens(text: str) -> list[str]:
    return re.findall(r"[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+|[{}()\[\];.,:=<>!+\-*/&|?]+", str(text or ""))


def code_4gram_overlap(thinking: str, target_json: str) -> float:
    """Fraction of 4-grams in `thinking` that copy code verbatim from `target_json` units."""
    if not thinking or len(thinking) < 24:
        return 0.0
    try:
        obj = json.loads(target_json)
        target_code = "\n".join(str((u or {}).get("code") or "") for u in (obj.get("units") or {}).values())
    except ValueError:
        target_code = target_json
    z_toks = _code_tokens(thinking)
    t_toks = _code_tokens(target_code)
    if len(z_toks) < 4 or len(t_toks) < 4:
        return 0.0
    z_grams = {tuple(z_toks[i : i + 4]) for i in range(len(z_toks) - 3)}
    t_grams = {tuple(t_toks[i : i + 4]) for i in range(len(t_toks) - 3)}
    if not z_grams:
        return 0.0
    return len(z_grams & t_grams) / len(z_grams)


def build_answer_only_nll_input(
    base_msgs: list[dict[str, Any]],
    thinking: str | None,
    target_text: str,
    renderer: Any,
    *,
    effort: float,
    max_seq_tokens: int,
) -> tuple[Any | None, int]:
    """Build `(ModelInput, n_answer_tokens)` so `SamplingClient.compute_logprobs(..., prompt_logprobs_last_n=n_answer_tokens)`
    scores strictly the ground-truth `target_text` tokens (zero on prompt & thinking)."""
    from tinker_cookbook.renderers import TrainOnWhat

    if thinking:
        full_content: Any = [
            {"type": "thinking", "thinking": thinking},
            {"type": "text", "text": target_text},
        ]
        empty_content: Any = [
            {"type": "thinking", "thinking": thinking},
            {"type": "text", "text": ""},
        ]
    else:
        full_content = target_text
        empty_content = ""

    mi_full, w_full = renderer.build_supervised_example(
        base_msgs + [{"role": "assistant", "content": full_content}],
        train_on_what=TrainOnWhat.LAST_ASSISTANT_MESSAGE,
        effort=effort if thinking else 0.0,
    )
    if mi_full.length < 4 or mi_full.length > max_seq_tokens:
        return None, 0

    if thinking:
        mi_prefix, _ = renderer.build_supervised_example(
            base_msgs + [{"role": "assistant", "content": empty_content}],
            train_on_what=TrainOnWhat.LAST_ASSISTANT_MESSAGE,
            effort=effort,
        )
        full_tail = list(getattr(mi_full.chunks[-1], "tokens", []))
        pref_tail = list(getattr(mi_prefix.chunks[-1], "tokens", []))
        div = 0
        limit = min(len(full_tail), len(pref_tail))
        while div < limit and full_tail[div] == pref_tail[div]:
            div += 1
        prefix_non_tail_len = sum(c.length for c in mi_full.chunks[:-1])
        y_start = prefix_non_tail_len + div
        n_answer_toks = max(0, mi_full.length - y_start)
    else:
        n_answer_toks = int(round(float(w_full.sum().item())))

    if n_answer_toks <= 0:
        return None, 0
    return mi_full, n_answer_toks


def compute_mean_nll(ref_sampler: Any, mi_full: Any, n_tokens: int) -> float:
    lps = ref_sampler.compute_logprobs(mi_full, prompt_logprobs_last_n=n_tokens).result(timeout=180.0)
    vals = [float(x) for x in (lps or []) if x is not None]
    if not vals:
        return 0.0
    return -sum(vals) / len(vals)


def compute_reasoning_reward(
    *,
    thinking: str,
    answer_text: str,
    target_text: str,
    z_token_count: int,
    ll_gain: float,
    verifier_score: float,
    w_verifier: float,
    w_ll: float,
    target_z_tokens: int,
    len_beta: float,
    copy_gamma: float,
) -> dict[str, Any]:
    clamped_ll = max(-1.5, min(1.5, ll_gain))
    over_frac = max(0.0, (z_token_count - target_z_tokens) / max(1, target_z_tokens))
    len_pen = len_beta * over_frac
    overlap = code_4gram_overlap(thinking, target_text)
    copy_pen = copy_gamma * max(0.0, overlap - 0.15)
    # Require non-empty thinking when `w_ll > 0` so trace doesn't collapse to empty string
    empty_pen = 0.15 if (w_ll > 0 and z_token_count < 6) else 0.0
    total = (w_verifier * verifier_score) + (w_ll * clamped_ll) - len_pen - copy_pen - empty_pen
    return {
        "reward": round(total, 4),
        "verifier_score": round(verifier_score, 4),
        "ll_gain": round(clamped_ll, 4),
        "z_tokens": z_token_count,
        "len_pen": round(len_pen, 4),
        "code_overlap": round(overlap, 4),
        "copy_pen": round(copy_pen, 4),
        "empty_pen": round(empty_pen, 4),
    }


def _score_row_answer(row: dict[str, Any], answer_text: str, rpc: Any, allow_tested: bool) -> dict[str, Any]:
    fmeta = row.get("fixup_meta")
    if isinstance(fmeta, dict) and fmeta.get("weak_units"):
        prior = {uid: {"effective_tier": t} for uid, t in (fmeta.get("before_tiers") or {}).items()}
        return score_fixup_rollout(
            answer_text,
            row,
            list(fmeta["weak_units"]),
            prior,
            rpc=rpc,
            allow_tested=allow_tested,
        )
    return score_cluster_rollout(answer_text, row, rpc=rpc, allow_tested=allow_tested)


def run_reasoning_rl(args: argparse.Namespace, rows: list[dict[str, Any]]) -> None:
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    load_api_key()
    t0 = time.time()
    tokenizer = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer, **r_kwargs)
    stop_seqs = renderer.get_stop_sequences()

    sc = tinker.ServiceClient()
    if args.init_state:
        tc = sc.create_training_client_from_state_with_optimizer(args.init_state).result(timeout=180.0)
    else:
        tc = sc.create_lora_training_client(base_model=args.model, rank=args.rank).result(timeout=180.0)

    # Frozen reference SamplingClient for `log p_ref(y* | x, z) - log p_ref(y* | x)` (holds 0 training slots!)
    if args.ref_sampler:
        ref_sampler = sc.create_sampling_client(model_path=args.ref_sampler).result(timeout=180.0)
    else:
        ref_sampler = tc.save_weights_and_get_sampling_client().result(timeout=180.0)

    rpc = get_rpc_pool(size=2)
    rng = random.Random(args.seed)
    base_nll_cache: dict[str, float] = {}
    distilled_rows: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []

    for step in range(1, args.steps + 1):
        # Use ephemeral anonymous sampler (`name=None`) so intermediate steps consume 0 GB persistent quota!
        sampler = tc.save_weights_and_get_sampling_client().result(timeout=180.0)
        batch = rng.sample(rows, k=min(args.batch_size, len(rows)))

        datums: list[Any] = []
        step_rewards: list[float] = []
        step_ll_gains: list[float] = []
        step_ver: list[float] = []
        step_z_len: list[int] = []

        # Submit all sampling futures + baseline logprob futures in parallel across the batch!
        sample_jobs: list[tuple[dict[str, Any], list[dict[str, Any]], Any, str, Any]] = []
        base_lp_futs: dict[str, tuple[Any, int]] = {}
        for idx, row in enumerate(batch):
            base_msgs = _attach_screenshot(row["messages"], row.get("screenshot_path"))
            pmi = renderer.build_generation_prompt(base_msgs, effort=args.effort)
            if pmi.length > args.max_prompt_tokens:
                continue
            row_key = f"{row.get('repo')}:{row.get('cluster_id')}:{len(row['messages'])}"
            if args.w_ll > 0.0 and row_key not in base_nll_cache and row_key not in base_lp_futs:
                base_mi, n_toks = build_answer_only_nll_input(
                    base_msgs, None, row["assistant_target"], renderer, effort=0.0, max_seq_tokens=args.max_seq_tokens
                )
                if base_mi is not None:
                    base_lp_futs[row_key] = (ref_sampler.compute_logprobs(base_mi, prompt_logprobs_last_n=n_toks), n_toks)
            fut = sampler.sample(
                prompt=pmi,
                num_samples=args.group_size,
                sampling_params=types.SamplingParams(
                    max_tokens=args.max_tokens,
                    temperature=args.temperature,
                    stop=stop_seqs,
                ),
            )
            sample_jobs.append((row, base_msgs, pmi, row_key, fut))

        for rk, (lpfut, _nt) in base_lp_futs.items():
            lps = lpfut.result(timeout=180.0)
            vals = [float(x) for x in (lps or []) if x is not None]
            if vals:
                base_nll_cache[rk] = -sum(vals) / len(vals)

        for row, base_msgs, pmi, row_key, fut in sample_jobs:
            nll_base = base_nll_cache.get(row_key)
            sres = fut.result(timeout=240.0)

            seqs = list(sres.sequences)
            parsed_seqs = []
            cond_lp_futs = []
            for seq in seqs:
                toks = list(seq.tokens)
                thinking, answer_text = split_thinking_and_text(renderer, toks)
                z_toks = len(tokenizer.encode(thinking, add_special_tokens=False)) if thinking else 0
                cfut = None
                if args.w_ll > 0.0 and nll_base is not None and thinking:
                    cond_mi, n_cond = build_answer_only_nll_input(
                        base_msgs, thinking, row["assistant_target"], renderer, effort=args.effort, max_seq_tokens=args.max_seq_tokens
                    )
                    if cond_mi is not None:
                        cfut = ref_sampler.compute_logprobs(cond_mi, prompt_logprobs_last_n=n_cond)
                parsed_seqs.append((seq, thinking, answer_text, z_toks))
                cond_lp_futs.append(cfut)

            scored: list[dict[str, Any]] = []
            for (seq, thinking, answer_text, z_toks), cfut in zip(parsed_seqs, cond_lp_futs):
                ver_res = _score_row_answer(row, answer_text, rpc, allow_tested=not args.static_only)
                ll_gain = 0.0
                if cfut is not None and nll_base is not None:
                    clps = cfut.result(timeout=180.0)
                    cvals = [float(x) for x in (clps or []) if x is not None]
                    if cvals:
                        ll_gain = nll_base - (-sum(cvals) / len(cvals))

                r_info = compute_reasoning_reward(
                    thinking=thinking,
                    answer_text=answer_text,
                    target_text=row["assistant_target"],
                    z_token_count=z_toks,
                    ll_gain=ll_gain,
                    verifier_score=float(ver_res["reward"]),
                    w_verifier=args.w_verifier,
                    w_ll=args.w_ll,
                    target_z_tokens=args.target_z_tokens,
                    len_beta=args.len_beta,
                    copy_gamma=args.copy_gamma,
                )
                r_info["resolved_frac"] = ver_res.get("resolved_frac", ver_res.get("proven_tested_frac", 0.0))
                r_info["answer_text"] = answer_text
                scored.append(r_info)

                # Optionally harvest clean verified wins for zero-reasoning distillation!
                if args.distill_out and r_info["resolved_frac"] >= 1.0 and answer_text:
                    distilled_rows.append({
                        "split": row.get("split", "train"),
                        "repo": row.get("repo", ""),
                        "cluster_id": row.get("cluster_id", ""),
                        "source_track": "reasoning_distilled_fixup",
                        "screenshot_path": row.get("screenshot_path"),
                        "messages": row["messages"],
                        "assistant_target": answer_text,
                    })

            rs = [x["reward"] for x in scored]
            mean_r = sum(rs) / max(1, len(rs))
            std_r = math.sqrt(sum((x - mean_r) ** 2 for x in rs) / max(1, len(rs)))
            step_rewards.extend(rs)
            step_ll_gains.extend([x["ll_gain"] for x in scored])
            step_ver.extend([x["verifier_score"] for x in scored])
            step_z_len.extend([x["z_tokens"] for x in scored])

            if std_r > 1e-4:
                for seq, x in zip(seqs, scored):
                    adv = (x["reward"] - mean_r) / (std_r + 1e-6)
                    toks = list(seq.tokens)
                    lps = list(seq.logprobs) if seq.logprobs is not None else [0.0] * len(toks)
                    if args.train_trace_only and x["z_tokens"] > 0:
                        # Zero out advantage past the reasoning trace tokens
                        cutoff = min(len(toks), x["z_tokens"] + 8)
                        d = _make_grpo_datum(pmi, toks[:cutoff], lps[:cutoff], adv, types)
                    else:
                        d = _make_grpo_datum(pmi, toks, lps, adv, types)
                    if d is not None:
                        datums.append(d)

        if datums:
            tc.forward_backward(datums, loss_fn="importance_sampling").result(timeout=240.0)
            tc.optim_step(types.AdamParams(learning_rate=args.lr)).result(timeout=120.0)

        rec = {
            "step": step,
            "steps": args.steps,
            "datums": len(datums),
            "mean_reward": round(sum(step_rewards) / max(1, len(step_rewards)), 4),
            "mean_ll_gain": round(sum(step_ll_gains) / max(1, len(step_ll_gains)), 4),
            "mean_verifier": round(sum(step_ver) / max(1, len(step_ver)), 4),
            "mean_z_tokens": round(sum(step_z_len) / max(1, len(step_z_len)), 1),
            "distilled_total": len(distilled_rows),
            "elapsed_s": round(time.time() - t0, 1),
        }
        history.append(rec)
        print(json.dumps(rec), flush=True)

    if args.distill_out and distilled_rows:
        args.distill_out.parent.mkdir(parents=True, exist_ok=True)
        args.distill_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in distilled_rows) + "\n", encoding="utf-8")

    sampler_path = tc.save_weights_for_sampler(name=f"{args.prefix}-sampler").result(timeout=180.0).path
    state_path = tc.save_state(name=f"{args.prefix}-state").result(timeout=180.0).path
    summary = {
        "ok": True,
        "prefix": args.prefix,
        "sampler_path": sampler_path,
        "state_path": state_path,
        "distilled_count": len(distilled_rows),
        "history_tail": history[-10:],
    }
    runs_dir = Path(".local/sourcemedic-v2-runs")
    runs_dir.mkdir(parents=True, exist_ok=True)
    (runs_dir / f"{args.prefix}.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)


def run_dry_check(args: argparse.Namespace, rows: list[dict[str, Any]]) -> None:
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    tok = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tok, **r_kwargs)

    sample_row = rows[0]
    base_msgs = _attach_screenshot(sample_row["messages"], sample_row.get("screenshot_path"))
    good_z = "The verifier flagged a renamed property and an inverted strict equality check. Revert both while keeping the descriptive variable names."
    copy_z = json.loads(sample_row["assistant_target"])["units"]
    copy_z_str = "\n".join(str(u.get("code") or "") for u in copy_z.values())

    base_mi, n_base = build_answer_only_nll_input(
        base_msgs, None, sample_row["assistant_target"], renderer, effort=0.0, max_seq_tokens=args.max_seq_tokens
    )
    cond_mi, n_cond = build_answer_only_nll_input(
        base_msgs, good_z, sample_row["assistant_target"], renderer, effort=args.effort, max_seq_tokens=args.max_seq_tokens
    )
    good_r = compute_reasoning_reward(
        thinking=good_z,
        answer_text=sample_row["assistant_target"],
        target_text=sample_row["assistant_target"],
        z_token_count=len(tok.encode(good_z, add_special_tokens=False)),
        ll_gain=0.35,
        verifier_score=1.4,
        w_verifier=args.w_verifier,
        w_ll=args.w_ll,
        target_z_tokens=args.target_z_tokens,
        len_beta=args.len_beta,
        copy_gamma=args.copy_gamma,
    )
    copy_r = compute_reasoning_reward(
        thinking=copy_z_str,
        answer_text=sample_row["assistant_target"],
        target_text=sample_row["assistant_target"],
        z_token_count=len(tok.encode(copy_z_str, add_special_tokens=False)),
        ll_gain=0.90,
        verifier_score=1.4,
        w_verifier=args.w_verifier,
        w_ll=args.w_ll,
        target_z_tokens=args.target_z_tokens,
        len_beta=args.len_beta,
        copy_gamma=args.copy_gamma,
    )
    print(json.dumps({
        "mode": "dry_run",
        "rows": len(rows),
        "effort": args.effort,
        "target_z_tokens": args.target_z_tokens,
        "answer_token_count_baseline": n_base,
        "answer_token_count_with_thinking": n_cond,
        "token_alignment_exact": abs(n_base - n_cond) <= 2,
        "sample_concise_reasoning_reward": good_r,
        "sample_code_copy_hack_reward": copy_r,
        "anti_copy_guardrail_blocks_hack": good_r["reward"] > copy_r["reward"] or copy_r["copy_pen"] > 0.25,
    }, indent=2))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dataset", required=True, type=Path, help="Fixup JSONL (`fixup_train.jsonl`) or cluster `train.jsonl`")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--init-state", default=None, help="Policy init Tinker state (Stage 1b / RL state)")
    ap.add_argument("--ref-sampler", default=None, help="Frozen reference Tinker sampler URI for `compute_logprobs` (0 extra training slots)")
    ap.add_argument("--prefix", default="sourcemedic-v2-reasoning-fixup-rl")
    ap.add_argument("--distill-out", type=Path, default=None, help="Optional JSONL path to export verified wins for effort=0 distillation")
    ap.add_argument("--rank", type=int, default=32)
    ap.add_argument("--steps", type=int, default=25)
    ap.add_argument("--batch-size", type=int, default=6)
    ap.add_argument("--group-size", type=int, default=3, help="Sparing rollouts per prompt (default 3)")
    ap.add_argument("--lr", type=float, default=1.5e-5)
    ap.add_argument("--temperature", type=float, default=0.7)
    ap.add_argument("--effort", type=float, default=0.25, help="Budgeted reasoning effort (default 0.25)")
    ap.add_argument("--target-z-tokens", type=int, default=128, help="Soft token budget for reasoning trace `z`")
    ap.add_argument("--w-verifier", type=float, default=0.65, help="Weight on 5-tier verifier reward")
    ap.add_argument("--w-ll", type=float, default=0.60, help="Weight on frozen-reference `log p_ref(y* | x, z) - log p_ref(y* | x)`")
    ap.add_argument("--len-beta", type=float, default=0.30, help="Over-budget reasoning length penalty")
    ap.add_argument("--copy-gamma", type=float, default=0.75, help="Penalty for copying raw JS 4-grams into `<think>`")
    ap.add_argument("--train-trace-only", action="store_true", help="Apply GRPO advantage strictly to reasoning tokens `z`")
    ap.add_argument("--static-only", action="store_true", help="Disable Bubblewrap `tested` differential tier during scoring")
    ap.add_argument("--max-prompt-tokens", type=int, default=10000)
    ap.add_argument("--max-seq-tokens", type=int, default=12288)
    ap.add_argument("--max-tokens", type=int, default=3072)
    ap.add_argument("--seed", type=int, default=20261224)
    ap.add_argument("--dry-run", action="store_true", help="Verify exact token masking and anti-copy guardrails (0 network calls)")
    ap.add_argument("--run", action="store_true", help="Launch live Tinker reasoning RL")
    args = ap.parse_args()

    rows = [json.loads(l) for l in args.dataset.read_text(encoding="utf-8").splitlines() if l.strip()]
    if args.dry_run or not args.run:
        run_dry_check(args, rows)
        return
    run_reasoning_rl(args, rows)


if __name__ == "__main__":
    main()
