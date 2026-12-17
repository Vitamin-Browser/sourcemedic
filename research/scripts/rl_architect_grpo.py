#!/usr/bin/env python3
"""KL-Anchored GRPO RL Trainer for `sourcemedic.architect.v1` on Tinker (`:free`).

Optimizes the verifiable composite reward from `research/scripts/architect_grader.mjs`:
  - Hard schema/reference/extension/zero-dropped-unit gate
  - Partition quality (0.40): 0.5 * ARI + 0.5 * V-measure + delta_partition bonus
  - Hierarchical path & naming quality (0.35): dir F1 + leaf F1 - generic placeholder penalty
  - Size balance & summary grounding (0.25)

Anchors to the SFT reference checkpoint with per-token KL (`kl_coef = 0.05`) so cluster-level
renaming and property naming capabilities remain completely intact.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import random
import subprocess
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from rl_cluster_structural import DEFAULT_MODEL, _make_grpo_datum, load_api_key  # noqa: E402
from eval_architect import grade_batch  # noqa: E402


def _extract_text(renderer: Any, tokens: list[int]) -> str:
    parsed_msg, _ = renderer.parse_response(tokens)
    content = parsed_msg.get("content", "")
    if isinstance(content, list):
        return "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    return str(content or "")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--train-rl", type=Path, default=Path(".local/sourcemedic-architect-v1/train_rl.jsonl"))
    ap.add_argument("--model", type=str, default=DEFAULT_MODEL)
    ap.add_argument("--init-state", type=str, required=True, help="Tinker training state URI to resume from")
    ap.add_argument("--ref-sampler", type=str, default="", help="Optional Tinker sampler URI for KL reference (defaults to init-state snapshot)")
    ap.add_argument("--prefix", type=str, default="athelas-v13-arch-rl")
    ap.add_argument("--steps", type=int, default=24)
    ap.add_argument("--batch-size", type=int, default=6)
    ap.add_argument("--group-size", type=int, default=4)
    ap.add_argument("--lr", type=float, default=1.0e-5)
    ap.add_argument("--kl-coef", type=float, default=0.05)
    ap.add_argument("--temperature", type=float, default=0.75)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=2400)
    ap.add_argument("--save-every", type=int, default=12)
    ap.add_argument("--seed", type=int, default=20261217)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--log-out", type=Path, default=Path(".local/v13-arch-rl.log"))
    args = ap.parse_args()

    with args.train_rl.open("r", encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if line.strip()]
    # Filter overly long prompts to stay comfortably inside context window
    rows = [
        r for r in rows
        if sum(len(str(m.get("content") or "")) for m in (r.get("prompt_messages") or [])) <= 28000
    ]
    print(f"Loaded {len(rows)} RL rows from {args.train_rl}", flush=True)
    if args.dry_run:
        # Verify batch grader on ground truth plans of first 8 rows
        sample = rows[:8]
        gs = grade_batch([
            {
                "task": r.get("task"),
                "raw_plan": r.get("gt_plan"),
                "pre_modules": r.get("pre_modules") or [],
                "unit_gt_paths": r.get("unit_gt_paths") or {},
                "ext": r.get("ext") or ".js",
                "bundle_stem": r.get("bundle_stem") or "",
                "sub_gt_dirs": r.get("sub_gt_dirs") or {},
            }
            for r in sample
        ])
        print("DRY RUN GT grades:", [g["reward"] for g in gs])
        return

    load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    rng = random.Random(args.seed)
    svc = tinker.ServiceClient()
    tokenizer = get_tokenizer(args.model)
    renderer = get_renderer("tml_v0", tokenizer)
    stop_seqs = renderer.get_stop_sequences()

    tc = svc.create_training_client_from_state_with_optimizer(args.init_state)
    if args.ref_sampler:
        ref_sampler = svc.create_sampling_client(model_path=args.ref_sampler)
    else:
        ref_uri = tc.save_weights_for_sampler(name=f"{args.prefix}-ref-tmp").result(timeout=300).path
        ref_sampler = svc.create_sampling_client(model_path=ref_uri)

    # Single-epoch shuffled iterator over RL rows (no multi-epoch memorization)
    pool = list(rows)
    rng.shuffle(pool)
    cursor = 0
    saved_checkpoints: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []

    for step in range(1, args.steps + 1):
        t0 = time.monotonic()
        if cursor + args.batch_size > len(pool):
            rng.shuffle(pool)
            cursor = 0
        batch = pool[cursor : cursor + args.batch_size]
        cursor += args.batch_size

        sampler = tc.save_weights_and_get_sampling_client(name=f"{args.prefix}-step{step}-tmp")
        sp = tinker.SamplingParams(max_tokens=args.max_tokens, temperature=args.temperature, stop=stop_seqs)

        prompt_mis = []
        futs = []
        for r in batch:
            pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
            pmi = renderer.build_generation_prompt(pmsgs, effort=args.effort)
            prompt_mis.append(pmi)
            futs.append(sampler.sample(prompt=pmi, num_samples=args.group_size, sampling_params=sp))

        rollouts = []  # (row_idx, prompt_mi, comp_tokens, comp_logprobs, text)
        grade_inputs = []
        for bi, (r, pmi, fut) in enumerate(zip(batch, prompt_mis, futs)):
            resp = fut.result(timeout=240)
            for seq in (resp.sequences or []):
                toks = list(seq.tokens)
                lps = [float(x) for x in (seq.logprobs or [0.0] * len(toks))]
                txt = _extract_text(renderer, toks)
                rollouts.append((bi, pmi, toks, lps, txt))
                grade_inputs.append({
                    "task": r.get("task"),
                    "raw_plan": txt,
                    "pre_modules": r.get("pre_modules") or [],
                    "unit_gt_paths": r.get("unit_gt_paths") or {},
                    "ext": r.get("ext") or ".js",
                    "bundle_stem": r.get("bundle_stem") or "",
                    "sub_gt_dirs": r.get("sub_gt_dirs") or {},
                })

        grades = grade_batch(grade_inputs)

        # Group rewards per prompt
        by_prompt: dict[int, list[int]] = {}
        for idx, (bi, *_rest) in enumerate(rollouts):
            by_prompt.setdefault(bi, []).append(idx)

        # Compute reference logprobs for non-zero-advantage rollouts when kl_coef > 0
        advantages: dict[int, float] = {}
        for bi, idxs in by_prompt.items():
            rews = [float(grades[i].get("reward", 0.0)) for i in idxs]
            mean_r = sum(rews) / max(1, len(rews))
            std_r = math.sqrt(sum((x - mean_r) ** 2 for x in rews) / max(1, len(rews)))
            if std_r < 1e-4:
                continue
            for i, rw in zip(idxs, rews):
                advantages[i] = max(-2.5, min(2.5, (rw - mean_r) / (std_r + 1e-6)))

        ref_lp_futs: dict[int, Any] = {}
        if args.kl_coef > 0.0 and advantages:
            for i in advantages:
                _, pmi, toks, _, _ = rollouts[i]
                full_mi = types.ModelInput(chunks=list(pmi.chunks) + [types.EncodedTextChunk(tokens=list(toks))])
                ref_lp_futs[i] = ref_sampler.compute_logprobs(full_mi)

        datums = []
        kl_vals = []
        for i, adv in advantages.items():
            _, pmi, toks, lps, _ = rollouts[i]
            ref_lps = None
            if i in ref_lp_futs:
                full_ref = ref_lp_futs[i].result(timeout=180)
                if full_ref and len(full_ref) >= pmi.length + len(toks):
                    ref_lps = list(full_ref[pmi.length : pmi.length + len(toks)])
            d, kl_v = _make_grpo_datum(pmi, toks, lps, adv, types, ref_logprobs=ref_lps, kl_coef=args.kl_coef)
            if d is not None:
                datums.append(d)
                kl_vals.append(kl_v)

        if datums:
            fb = tc.forward_backward(datums, loss_fn="importance_sampling")
            opt = tc.optim_step(types.AdamParams(learning_rate=args.lr, beta1=0.9, beta2=0.95, eps=1e-8))
            fb.result(timeout=300)
            opt.result(timeout=300)

        mean_rew = sum(float(g.get("reward", 0.0)) for g in grades) / max(1, len(grades))
        valid_rate = sum(1 for g in grades if g.get("valid")) / max(1, len(grades))
        mean_path = sum(float(g.get("path_f1", 0.0)) for g in grades) / max(1, len(grades))
        mean_ari = sum(float(g.get("ari", 0.0)) for g in grades) / max(1, len(grades))
        mean_kl = sum(kl_vals) / max(1, len(kl_vals))
        rec = {
            "step": step,
            "datums": len(datums),
            "mean_reward": round(mean_rew, 4),
            "valid_rate": round(valid_rate, 4),
            "mean_path_f1": round(mean_path, 4),
            "mean_ari": round(mean_ari, 4),
            "mean_kl": round(mean_kl, 4),
            "elapsed_s": round(time.monotonic() - t0, 1),
        }
        history.append(rec)
        print(json.dumps(rec), flush=True)

        if step % args.save_every == 0 or step == args.steps:
            cname = f"{args.prefix}-step{step}"
            samp_uri = tc.save_weights_for_sampler(name=cname).result(timeout=300).path
            saved_checkpoints.append({"step": step, "sampler_uri": samp_uri})
            print(f"SAVED {cname}: {samp_uri}", flush=True)

    state_uri = tc.save_state(name=f"{args.prefix}-state").result(timeout=300).path
    summary = {
        "prefix": args.prefix,
        "init_state": args.init_state,
        "final_state_uri": state_uri,
        "checkpoints": saved_checkpoints,
        "history": history,
    }
    args.log_out.parent.mkdir(parents=True, exist_ok=True)
    args.log_out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"FINAL_STATE: {state_uri}", flush=True)


if __name__ == "__main__":
    main()
