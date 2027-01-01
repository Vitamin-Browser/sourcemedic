#!/usr/bin/env python3
"""Wave-14 Joint Multi-Task KL-Anchored GRPO Trainer for Athelas-26B (`:free`).

Trains Phase-1 Module Architect (`sourcemedic.architect.v1`, including Stage-A Subsystem
Grouping, split/merge, and OSS libraries) AND Phase-2 Structural Cluster Restoration
(identifier naming + mangled property recovery) **jointly in every optimizer step** so both
capabilities improve simultaneously with zero seesaw regression.

Key properties:
  - Strictly 1.00 epoch (`no_repeat=True`) over both pools; never loops back on seen rows.
  - Ephemeral anonymous samplers (`save_weights_and_get_sampling_client()` with `name=None`)
    so intermediate steps consume 0 GB persistent Tinker checkpoint quota.
  - Frozen-reference per-token KL regularization (`kl_coef = 0.05`) to the starting champion.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import random
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))

from eval_architect import grade_batch  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    DEFAULT_MODEL,
    _attach_screenshot,
    _decode_completion,
    _make_grpo_datum,
    _rl_call_with_retry,
    load_api_key,
    score_cluster_rollout,
)
from node_rpc_pool import get_rpc_pool  # noqa: E402


def _has_props(row: dict[str, Any]) -> bool:
    if (row.get("prop_family_count") or 0) > 0:
        return True
    at = row.get("assistant_target")
    if isinstance(at, str):
        try:
            at = json.loads(at)
        except Exception:
            at = {}
    return bool(isinstance(at, dict) and at.get("property_names"))


def _resolve_arch_max_tokens(row: dict[str, Any], arch_max_tokens: int) -> int:
    """Resolve per-prompt Architect max_tokens.

    When `arch_max_tokens <= 0`, computes dynamic budget matching production
    `runModuleArchitect` (`min(6144, max(3600, len(non_lib) * 115 + 700))`) so
    valid large Architect plans never truncate at 2400.
    """
    if int(arch_max_tokens) > 0:
        return int(arch_max_tokens)
    pre_mods = row.get("pre_modules") or []
    non_lib = [m for m in pre_mods if isinstance(m, dict) and not m.get("library")]
    return min(6144, max(3600, len(non_lib) * 115 + 700))


def _compute_arch_len_scale(
    tok_len: int,
    *,
    mode: str,
    no_length_norm: bool = False,
    length_norm_ref: float = 256.0,
) -> float:
    """Per-sequence token-length normalization for Architect rollouts and SFT anchor datums."""
    if no_length_norm or mode == "none":
        return 1.0
    if mode == "sqrt":
        return min(1.25, math.sqrt(512.0 / max(1.0, float(tok_len))))
    if mode == "linear":
        return min(1.5, float(length_norm_ref) / max(1.0, float(tok_len)))
    return min(1.5, float(length_norm_ref) / max(1.0, float(tok_len)))


def _flatten_model_input_tokens(mi: Any) -> list[int]:
    toks: list[int] = []
    for ch in getattr(mi, "chunks", ()) or ():
        if hasattr(ch, "tokens"):
            toks.extend(int(t) for t in ch.tokens)
    return toks


def _extract_sft_completion_tokens(pmi_sft: Any, mi_full: Any) -> tuple[list[int] | None, str | None]:
    """Extract contiguous completion tokens `all_toks[pmi_sft.length:]` after prefix verification.

    Returns `(comp_toks, None)` when `mi_full` begins with `pmi_sft`'s exact prompt tokens;
    otherwise returns `(None, reason)` so mismatched rows are skipped cleanly instead of
    corrupting completion token boundaries.
    """
    prompt_toks = _flatten_model_input_tokens(pmi_sft)
    all_toks = _flatten_model_input_tokens(mi_full)
    plen = int(getattr(pmi_sft, "length", len(prompt_toks)))
    if plen != len(prompt_toks):
        return None, f"prompt_length_mismatch:{plen}!={len(prompt_toks)}"
    if len(all_toks) <= plen:
        return None, f"no_completion_tokens:{len(all_toks)}<={plen}"
    if all_toks[:plen] != prompt_toks:
        return None, "prompt_prefix_mismatch"
    comp_toks = all_toks[plen:]
    if not comp_toks:
        return None, "empty_completion_tokens"
    return comp_toks, None


def _compute_group_advantages(
    rewards: list[float],
    valid_flags: list[bool],
    token_lens: list[int],
    *,
    max_tokens: int,
    clamp_invalid_positive: bool = True,
    all_invalid_neg_adv: float = 0.0,
) -> tuple[list[float] | None, int, bool]:
    """Compute clipped GRPO group advantages with anti-collapse invalid/truncation guard.

    Returns (advantages_or_None, num_clamped_invalid, skipped_all_invalid).
    When clamp_invalid_positive=True:
      - If zero rollouts in the group are valid (and under max_tokens):
          - If all_invalid_neg_adv > 0, return uniform negative advantage [-all_invalid_neg_adv]
            so persistent invalid prompts (e.g. .ts / invalid_split_entry) receive a clean
            repulsive gradient instead of zero signal.
          - Otherwise skip the group entirely so all-garbage/truncated prompts never produce
            positive updates.
      - Any individual rollout that is invalid or hit max_tokens truncation is clamped to adv <= 0.0.
      - After clamping, prevent negative-sum bombing on shared valid JSON tokens by scaling down
        negative advantages (preferentially invalid negatives first) so `sum(advs) >= 0.0` (or
        skipping the group if zero positive advantage remains).
    """
    if not rewards:
        return None, 0, False
    effective_valid = [
        bool(v) and int(tl) < max(1, int(max_tokens) - 4)
        for v, tl in zip(valid_flags, token_lens)
    ]
    if clamp_invalid_positive and not any(effective_valid):
        if all_invalid_neg_adv > 0.0:
            neg = -abs(float(all_invalid_neg_adv))
            return [neg] * len(rewards), 0, False
        return None, 0, True
    mean_r = sum(rewards) / max(1, len(rewards))
    std_r = math.sqrt(sum((x - mean_r) ** 2 for x in rewards) / max(1, len(rewards)))
    if std_r < 1e-4:
        return None, 0, False
    advs: list[float] = []
    clamped = 0
    for rw, ok in zip(rewards, effective_valid):
        adv = max(-2.5, min(2.5, (rw - mean_r) / (std_r + 1e-6)))
        if clamp_invalid_positive and not ok and adv > 0.0:
            adv = 0.0
            clamped += 1
        advs.append(adv)
    if clamp_invalid_positive:
        pos_sum = sum(a for a in advs if a > 0.0)
        neg_sum = sum(a for a in advs if a < 0.0)
        if pos_sum <= 1e-8:
            return None, clamped, False
        if pos_sum + neg_sum < -1e-8:
            valid_neg_sum = sum(a for a, ok in zip(advs, effective_valid) if ok and a < 0.0)
            invalid_neg_sum = sum(a for a, ok in zip(advs, effective_valid) if not ok and a < 0.0)
            if pos_sum + valid_neg_sum >= 0.0 and invalid_neg_sum < -1e-8:
                inv_scale = (pos_sum + valid_neg_sum) / abs(invalid_neg_sum)
                advs = [
                    (a * inv_scale if (not ok and a < 0.0) else a)
                    for a, ok in zip(advs, effective_valid)
                ]
            else:
                neg_scale = pos_sum / abs(neg_sum)
                advs = [(a * neg_scale if a < 0.0 else a) for a in advs]
    if all(abs(a) < 1e-8 for a in advs):
        return None, clamped, False
    return advs, clamped, False


def _resolve_arch_sft_kl_coef(kl_coef: float, *, no_kl_on_arch_sft: bool = True, has_ref: bool = False) -> float:
    """Resolve effective KL penalty coefficient for gold Architect SFT anchor datums.

    By default (`no_kl_on_arch_sft=True`), gold SFT anchor datums are exempt from KL opposition
    so the reference policy cannot fight gold target tokens with negative token advantages.
    """
    if no_kl_on_arch_sft or not has_ref:
        return 0.0
    return max(0.0, float(kl_coef))


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--arch-rl", type=Path, default=Path(".local/sourcemedic-architect-v1/train_rl.jsonl"))
    ap.add_argument("--arch-sft-anchor", type=Path, default=None, help="Optional separate JSONL for gold-target Arch SFT anchor (defaults to --arch-rl when unset)")
    ap.add_argument("--cluster-rl", type=Path, required=True)
    ap.add_argument("--model", type=str, default=DEFAULT_MODEL)
    ap.add_argument("--init-state", type=str, required=True)
    ap.add_argument("--ref-sampler", type=str, default="")
    ap.add_argument("--prefix", type=str, default="athelas-v14-joint-rl")
    ap.add_argument("--steps", type=int, default=24)
    ap.add_argument("--arch-batch-size", type=int, default=3)
    ap.add_argument("--cluster-batch-size", type=int, default=4)
    ap.add_argument("--prop-batch-fraction", type=float, default=0.25)
    ap.add_argument("--group-size", type=int, default=4)
    ap.add_argument("--lr", type=float, default=8.0e-6)
    ap.add_argument("--kl-coef", type=float, default=0.05)
    ap.add_argument(
        "--no-kl-on-arch-sft",
        dest="no_kl_on_arch_sft",
        action="store_true",
        default=True,
        help="Exempt gold Architect SFT anchor datums from KL penalty (default: True)",
    )
    ap.add_argument(
        "--kl-on-arch-sft",
        dest="no_kl_on_arch_sft",
        action="store_false",
        help="Apply --kl-coef penalty to gold Architect SFT anchor datums (disables default exemption)",
    )
    ap.add_argument("--temperature", type=float, default=0.75)
    ap.add_argument("--arch-temperature", type=float, default=0.40, help="Sampling temperature for Architect rollouts (default: 0.40; Cluster uses --temperature)")
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=2400)
    ap.add_argument("--arch-max-tokens", type=int, default=0, help="Max completion tokens for Architect rollouts (0: dynamic min(6144, max(3600, len(non_lib)*115+700)))")
    ap.add_argument("--max-prompt-tokens", type=int, default=14000)
    ap.add_argument("--exact-reward-weight", type=float, default=0.55)
    ap.add_argument("--soft-reward-weight", type=float, default=0.45)
    ap.add_argument("--local-cov-weight", type=float, default=0.30, help="Reward weight on local/param rename_coverage (bump to ~0.60 to cure empty_renames)")
    ap.add_argument("--local-f1-weight", type=float, default=1.35, help="Reward weight on cluster blended_local_f1 (default: 1.35)")
    ap.add_argument("--prop-f1-weight", type=float, default=1.15, help="Reward weight on cluster blended_prop_f1 (default: 1.15)")
    ap.add_argument("--no-allow-tested", action="store_true", help="Require proven tier (do not credit risky tested tier rewrites)")
    ap.add_argument("--split-invalid-penalty", type=float, default=0.60, help="Extra negative reward for invalid split entries including split_too_few_groups (default: 0.60)")
    ap.add_argument("--ext-invalid-penalty", type=float, default=0.45, help="Extra negative reward for wrong_extension/split_wrong_extension (.ts slips) (default: 0.45)")
    ap.add_argument("--dup-path-invalid-penalty", type=float, default=0.65, help="Extra negative reward for duplicate_path:* violations (default: 0.65)")
    ap.add_argument("--generic-path-penalty", type=float, default=0.08, help="Extra RL reward penalty multiplied by generic_rate on valid non-perturbed Arch rollouts (default: 0.08)")
    ap.add_argument("--perturbed-split-generic-penalty", type=float, default=0.20, help="Extra RL reward penalty multiplied by generic_rate on valid perturbed_split Arch rollouts (default: 0.20)")
    ap.add_argument("--oss-arch-fraction", type=float, default=0.65, help="Target fraction of Architect RL/SFT draws prioritized from real multi-module OSS / browser_oss non-SPA bundles (default: 0.65)")
    ap.add_argument("--closure-prop-fraction", type=float, default=0.35, help="Target fraction of prop-bearing Cluster RL draws prioritized from Closure ADVANCED bundles when available (default: 0.35)")
    ap.add_argument("--arch-sft-anchor-weight", type=float, default=0.0, help="Off-policy positive advantage weight for gold Architect SFT anchor datums folded into the single GRPO importance_sampling step (0: off; e.g. 0.15..0.50 anchors Arch validity without a second Adam optim_step)")
    ap.add_argument("--arch-sft-anchor-lr", type=float, default=0.0, help="[Deprecated] Legacy flag mapped automatically to --arch-sft-anchor-weight (single-step importance_sampling anchor; never runs a separate cross_entropy optim_step)")
    ap.add_argument("--arch-sft-batch-size", type=int, default=0, help="Dedicated per-step batch size for Arch SFT anchor (0: reuse step arch_batch; >0: draw independently so --arch-batch-size 0 + --arch-sft-anchor-lr > 0 trains pure Arch SFT anchor without Arch GRPO rollouts)")
    ap.add_argument("--fresh-optimizer", action="store_true", help="Load weights only with fresh Adam optimizer moments (recommended when starting a new wave)")
    ap.add_argument("--rpc-workers", type=int, default=4)
    ap.add_argument("--save-every", type=int, default=8)
    ap.add_argument("--seed", type=int, default=20261218)
    ap.add_argument("--max-arch-chars", type=int, default=80000)
    ap.add_argument("--max-arch-target-chars", type=int, default=6000, help="Skip Architect RL rows whose GT JSON exceeds this char count (prevents max_tokens truncation noise)")
    ap.add_argument("--arch-adv-scale", type=float, default=0.35, help="Relative advantage multiplier for Architect rollouts vs Cluster naming rollouts")
    ap.add_argument("--arch-all-invalid-neg-adv", type=float, default=0.0, help="Uniform negative advantage applied to all-invalid Arch groups (default: 0.0 so all-invalid groups do not uniformly penalize valid JSON tokens)")
    ap.add_argument("--arch-length-norm-mode", dest="arch_len_norm_mode", choices=("sqrt", "linear", "none"), default="sqrt", help="Token-length normalization mode for Architect rollouts & SFT anchors (default: sqrt -> min(1.25, sqrt(512 / len(toks))))")
    ap.add_argument("--no-arch-length-norm", dest="arch_len_norm_mode", action="store_const", const="none", help="Disable token-length normalization for Architect rollouts & SFT anchors (compat alias for --arch-length-norm-mode none)")
    ap.add_argument("--arch-length-norm", dest="arch_len_norm_mode", action="store_const", const="linear", help="Use linear token-length normalization for Architect rollouts & SFT anchors (compat alias for --arch-length-norm-mode linear)")
    ap.add_argument("--no-length-norm", action="store_true", help="Disable Dr.GRPO-style per-sequence token-length normalization of advantages")
    ap.add_argument("--length-norm-ref", type=float, default=256.0, help="Reference completion token count for length normalization (scale = min(1.5, ref / len(toks)))")
    ap.add_argument("--no-clamp-invalid-positive-adv", action="store_true", help="Disable anti-collapse clamping of positive advantages on invalid or max_tokens-truncated rollouts")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--log-out", type=Path, default=Path(".local/v14-joint-rl.json"))
    ap.add_argument("--consumed-out", type=Path, default=None, help="Optional JSONL path recording the exact rows actually sampled/trained across steps 1..N")
    return ap


def main() -> None:
    args = build_arg_parser().parse_args()

    if ":free" not in str(args.model):
        raise RuntimeError(f"Refusing non-free model {args.model!r}")

    with args.arch_rl.open("r", encoding="utf-8") as fh:
        arch_rows = [json.loads(line) for line in fh if line.strip()]
    arch_rows = [
        r for r in arch_rows
        if sum(len(str(m.get("content") or "")) for m in (r.get("prompt_messages") or [])) <= args.max_arch_chars
        and len(str(r.get("assistant_target") or json.dumps(r.get("gt_plan") or {}))) <= args.max_arch_target_chars
    ]
    if args.arch_sft_anchor is not None:
        with args.arch_sft_anchor.open("r", encoding="utf-8") as fh:
            arch_sft_rows = [json.loads(line) for line in fh if line.strip()]
        arch_sft_rows = [
            r for r in arch_sft_rows
            if sum(len(str(m.get("content") or "")) for m in (r.get("prompt_messages") or [])) <= args.max_arch_chars
            and len(str(r.get("assistant_target") or json.dumps(r.get("gt_plan") or {}))) <= args.max_arch_target_chars
        ]
    else:
        arch_sft_rows = list(arch_rows)
    with args.cluster_rl.open("r", encoding="utf-8") as fh:
        cluster_rows = [json.loads(line) for line in fh if line.strip()]

    eff_sft_anchor_weight = float(args.arch_sft_anchor_weight)
    if eff_sft_anchor_weight <= 0.0 and float(args.arch_sft_anchor_lr) > 0.0:
        eff_sft_anchor_weight = max(0.05, min(1.0, float(args.arch_sft_anchor_lr) / max(float(args.lr), 1e-9)))
        print(
            json.dumps({
                "event": "deprecated_arch_sft_anchor_lr",
                "arch_sft_anchor_lr": args.arch_sft_anchor_lr,
                "mapped_arch_sft_anchor_weight": round(eff_sft_anchor_weight, 4),
            }),
            flush=True,
        )

    print(
        json.dumps({
            "event": "loaded_pools",
            "arch_rows": len(arch_rows),
            "arch_stage_a": sum(1 for r in arch_rows if r.get("task") == "subsystem_stage_a"),
            "arch_sft_rows": len(arch_sft_rows),
            "arch_sft_batch_size": args.arch_sft_batch_size,
            "arch_sft_anchor_weight": round(eff_sft_anchor_weight, 4),
            "no_kl_on_arch_sft": bool(args.no_kl_on_arch_sft),
            "local_f1_weight": float(args.local_f1_weight),
            "prop_f1_weight": float(args.prop_f1_weight),
            "cluster_rows": len(cluster_rows),
            "cluster_prop_rows": sum(1 for r in cluster_rows if _has_props(r)),
        }),
        flush=True,
    )

    if args.dry_run:
        rpc = get_rpc_pool(size=2)
        ag = grade_batch([
            {
                "task": r.get("task"),
                "raw_plan": r.get("gt_plan"),
                "pre_modules": r.get("pre_modules") or [],
                "unit_gt_paths": r.get("unit_gt_paths") or {},
                "ext": r.get("ext") or ".js",
                "bundle_stem": r.get("bundle_stem") or "",
                "sub_gt_dirs": r.get("sub_gt_dirs") or {},
            }
            for r in arch_rows[:6]
        ])
        cg = [
            score_cluster_rollout(
                r["assistant_target"],
                r,
                rpc=rpc,
                allow_tested=not args.no_allow_tested,
                soft_reward_weight=args.soft_reward_weight,
                exact_reward_weight=args.exact_reward_weight,
                local_cov_weight=args.local_cov_weight,
                local_f1_weight=args.local_f1_weight,
                prop_f1_weight=args.prop_f1_weight,
            )["reward"]
            for r in cluster_rows[:4]
        ]
        print(json.dumps({"dry_run_ok": True, "arch_gt_rewards": [g["reward"] for g in ag], "cluster_gt_rewards": cg}), flush=True)
        return

    load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    rng = random.Random(args.seed)
    tokenizer = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer, **r_kwargs)
    stop_seqs = renderer.get_stop_sequences()

    svc = tinker.ServiceClient()
    tc = _rl_call_with_retry(
        lambda: (
            svc.create_training_client_from_state(args.init_state)
            if args.fresh_optimizer
            else svc.create_training_client_from_state_with_optimizer(args.init_state)
        ),
        timeout=600.0,
        label="v14_resume_state",
    )
    if args.ref_sampler:
        ref_sampler = svc.create_sampling_client(model_path=args.ref_sampler)
        if hasattr(ref_sampler, "result"):
            ref_sampler = ref_sampler.result(timeout=300.0)
    else:
        ref_sampler = _rl_call_with_retry(
            lambda: tc.save_weights_and_get_sampling_client(),
            timeout=600.0,
            label="v14_ref_sampler",
        )

    def _is_oss_non_spa_arch(r: dict[str, Any]) -> bool:
        sk = str(r.get("source_kind") or "").lower()
        ak = str(r.get("arch_kind") or "").lower()
        if "browser_oss" in sk or "oss_wave" in sk or ak == "oss":
            return True
        if ak == "spa" or "spa" in sk or bool(r.get("has_dom_context")):
            return False
        return True

    def _is_closure_prop_row(r: dict[str, Any]) -> bool:
        cv = str(r.get("compiler_variant") or r.get("compilerVariant") or "").lower()
        asset = str(r.get("asset") or r.get("asset_name") or "").lower()
        return "closure" in cv or "closure" in asset

    def _build_interleaved_arch_stream(rows_in: list[dict[str, Any]], oss_frac: float = 0.65) -> list[dict[str, Any]]:
        sa = [r for r in rows_in if r.get("task") == "subsystem_stage_a"]
        ao = [r for r in rows_in if r.get("task") != "subsystem_stage_a"]
        oss_ao = [r for r in ao if _is_oss_non_spa_arch(r)]
        spa_ao = [r for r in ao if not _is_oss_non_spa_arch(r)]
        rng.shuffle(sa)
        rng.shuffle(oss_ao)
        rng.shuffle(spa_ao)
        # Interleave OSS and SPA according to oss_frac so real OSS/browser_oss bundles lead
        merged_ao: list[dict[str, Any]] = []
        oi = si_spa = 0
        clamped_frac = max(0.0, min(1.0, float(oss_frac)))
        while oi < len(oss_ao) or si_spa < len(spa_ao):
            need_oss = (oi / max(1, oi + si_spa)) < clamped_frac
            if oi < len(oss_ao) and (need_oss or si_spa >= len(spa_ao)):
                merged_ao.append(oss_ao[oi])
                oi += 1
            elif si_spa < len(spa_ao):
                merged_ao.append(spa_ao[si_spa])
                si_spa += 1
        if not sa:
            return merged_ao
        stream: list[dict[str, Any]] = []
        stride = max(2, len(merged_ao) // max(1, len(sa)))
        si = 0
        for idx_o, r in enumerate(merged_ao):
            stream.append(r)
            if (idx_o + 1) % stride == 0 and si < len(sa):
                stream.append(sa[si])
                si += 1
        while si < len(sa):
            stream.append(sa[si])
            si += 1
        return stream

    def _extract_arch_sft_messages(r: dict[str, Any]) -> list[dict[str, Any]]:
        msgs = list(r.get("messages") or [])
        if len(msgs) >= 2 and msgs[-1].get("role") == "assistant" and str(msgs[-1].get("content") or "").strip():
            return msgs
        pmsgs = list(r.get("prompt_messages") or [m for m in msgs if m.get("role") != "assistant"])
        tgt = str(r.get("assistant_target") or "").strip()
        if not tgt and isinstance(r.get("gt_plan"), dict) and r["gt_plan"]:
            tgt = json.dumps(r["gt_plan"], ensure_ascii=False)
        if pmsgs and tgt:
            return pmsgs + [{"role": "assistant", "content": tgt}]
        return []

    arch_stream = _build_interleaved_arch_stream(arch_rows, oss_frac=args.oss_arch_fraction)
    eligible_sft_rows = [r for r in arch_sft_rows if _extract_arch_sft_messages(r)]
    arch_sft_stream = _build_interleaved_arch_stream(eligible_sft_rows, oss_frac=args.oss_arch_fraction) if (eff_sft_anchor_weight > 0.0 and eligible_sft_rows) else []

    closure_prop_stream = [r for r in cluster_rows if _has_props(r) and _is_closure_prop_row(r)]
    terser_prop_stream = [r for r in cluster_rows if _has_props(r) and not _is_closure_prop_row(r)]
    other_cluster_stream = [r for r in cluster_rows if not _has_props(r)]
    rng.shuffle(closure_prop_stream)
    rng.shuffle(terser_prop_stream)
    rng.shuffle(other_cluster_stream)
    # Interleave Closure ADVANCED prop rows into prop_stream according to --closure-prop-fraction
    prop_stream: list[dict[str, Any]] = []
    ci = ti = 0
    cl_frac = max(0.0, min(1.0, float(args.closure_prop_fraction)))
    while ci < len(closure_prop_stream) or ti < len(terser_prop_stream):
        need_cl = (ci / max(1, ci + ti)) < cl_frac
        if ci < len(closure_prop_stream) and (need_cl or ti >= len(terser_prop_stream)):
            prop_stream.append(closure_prop_stream[ci])
            ci += 1
        elif ti < len(terser_prop_stream):
            prop_stream.append(terser_prop_stream[ti])
            ti += 1

    arch_cursor = 0
    arch_sft_cursor = 0
    prop_cursor = 0
    other_cursor = 0
    rpc = get_rpc_pool(size=max(2, args.rpc_workers))

    saved_checkpoints: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    consumed_row_ids: set[int] = set()
    consumed_total = 0
    if args.consumed_out is not None:
        args.consumed_out.parent.mkdir(parents=True, exist_ok=True)
        args.consumed_out.write_text("", encoding="utf-8")

    def _record_consumed(row_obj: dict[str, Any], step_buf: list[dict[str, Any]]) -> None:
        rid = id(row_obj)
        if rid not in consumed_row_ids:
            consumed_row_ids.add(rid)
            step_buf.append(row_obj)

    def _arch_len_scale(tok_len: int) -> float:
        return _compute_arch_len_scale(
            tok_len,
            mode=args.arch_len_norm_mode,
            no_length_norm=args.no_length_norm,
            length_norm_ref=args.length_norm_ref,
        )

    for step in range(1, args.steps + 1):
        t0 = time.monotonic()
        step_consumed_rows: list[dict[str, Any]] = []

        # Draw strictly non-repeating batches from both pools
        arch_batch = arch_stream[arch_cursor : arch_cursor + args.arch_batch_size]
        arch_cursor += len(arch_batch)

        if args.cluster_batch_size <= 0:
            cluster_batch = []
        else:
            want_prop = min(len(prop_stream) - prop_cursor, max(1, round(args.cluster_batch_size * args.prop_batch_fraction)))
            want_other = min(len(other_cluster_stream) - other_cursor, args.cluster_batch_size - want_prop)
            if want_prop + want_other < args.cluster_batch_size:
                extra_p = min(len(prop_stream) - prop_cursor - want_prop, args.cluster_batch_size - want_prop - want_other)
                want_prop += max(0, extra_p)
            if want_prop + want_other < args.cluster_batch_size:
                extra_o = min(len(other_cluster_stream) - other_cursor - want_other, args.cluster_batch_size - want_prop - want_other)
                want_other += max(0, extra_o)
            cluster_batch = prop_stream[prop_cursor : prop_cursor + want_prop] + other_cluster_stream[other_cursor : other_cursor + want_other]
            prop_cursor += want_prop
            other_cursor += want_other

        if not arch_batch and not cluster_batch and not (eff_sft_anchor_weight > 0.0 and arch_sft_stream):
            print(json.dumps({"event": "streams_exhausted", "step": step}), flush=True)
            break

        sampler = _rl_call_with_retry(
            lambda: tc.save_weights_and_get_sampling_client(),
            timeout=600.0,
            label=f"step{step}_sampler",
        )
        cluster_sp = types.SamplingParams(max_tokens=args.max_tokens, temperature=args.temperature, stop=stop_seqs)

        # Fire ALL Phase-1 Architect & Phase-2 Cluster sampling futures concurrently
        arch_jobs = []
        for r in arch_batch:
            pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
            pmi = renderer.build_generation_prompt(pmsgs, effort=args.effort)
            if pmi.length > args.max_prompt_tokens:
                continue
            row_arch_max_tokens = _resolve_arch_max_tokens(r, args.arch_max_tokens)
            arch_sp = types.SamplingParams(
                max_tokens=row_arch_max_tokens,
                temperature=args.arch_temperature,
                stop=stop_seqs,
            )
            fut = sampler.sample(prompt=pmi, num_samples=args.group_size, sampling_params=arch_sp)
            arch_jobs.append((r, pmi, row_arch_max_tokens, fut))

        cluster_jobs = []
        for r in cluster_batch:
            base_msgs = _attach_screenshot(r["messages"], r.get("screenshot_path"))
            pmi = renderer.build_generation_prompt(base_msgs, effort=args.effort)
            if pmi.length > args.max_prompt_tokens:
                continue
            fut = sampler.sample(prompt=pmi, num_samples=args.group_size, sampling_params=cluster_sp)
            cluster_jobs.append((r, pmi, fut))

        # Collect & grade Phase-1 Architect rollouts
        arch_rollouts: list[tuple[int, Any, list[int], list[float]]] = []
        arch_grade_inputs: list[dict[str, Any]] = []
        arch_max_tok_by_bi: dict[int, int] = {}
        for bi, (r, pmi, row_arch_max_tokens, fut) in enumerate(arch_jobs):
            arch_max_tok_by_bi[bi] = row_arch_max_tokens
            try:
                resp = fut.result(timeout=360.0)
            except Exception as exc:
                print(json.dumps({"event": "arch_sample_skip", "step": step, "error": str(exc)}), flush=True)
                continue
            _record_consumed(r, step_consumed_rows)
            for seq in (resp.sequences or []):
                toks = list(seq.tokens)
                lps = [float(x) for x in (seq.logprobs or [0.0] * len(toks))]
                txt = _decode_completion(renderer, toks, tokenizer=tokenizer)
                arch_rollouts.append((bi, pmi, toks, lps))
                arch_grade_inputs.append({
                    "task": r.get("task"),
                    "raw_plan": txt,
                    "pre_modules": r.get("pre_modules") or [],
                    "unit_gt_paths": r.get("unit_gt_paths") or {},
                    "ext": r.get("ext") or ".js",
                    "bundle_stem": r.get("bundle_stem") or "",
                    "sub_gt_dirs": r.get("sub_gt_dirs") or {},
                })
        arch_grades = grade_batch(arch_grade_inputs) if arch_grade_inputs else []
        for gi, g in enumerate(arch_grades):
            task_name = str((arch_grade_inputs[gi] if gi < len(arch_grade_inputs) else {}).get("task") or "")
            if not g.get("valid"):
                reason = str(g.get("reason") or "")
                base_invalid_pen = 0.20
                if args.split_invalid_penalty > 0.0 and (
                    reason in ("invalid_split_entry", "invalid_split_shape", "invalid_split_group")
                    or reason.startswith((
                        "unknown_split_mod_id:",
                        "split_too_few_groups:",
                        "unknown_split_unit_id:",
                        "unknown_split_subgroup_id:",
                        "split_path_traversal:",
                    ))
                ):
                    pen = max(base_invalid_pen, args.split_invalid_penalty)
                elif args.ext_invalid_penalty > 0.0 and (
                    reason.startswith("wrong_extension:")
                    or reason.startswith("split_wrong_extension:")
                ):
                    pen = max(base_invalid_pen, args.ext_invalid_penalty)
                elif args.dup_path_invalid_penalty > 0.0 and reason.startswith("duplicate_path:"):
                    pen = max(base_invalid_pen, args.dup_path_invalid_penalty)
                elif reason == "missing_rename_object":
                    pen = max(base_invalid_pen, args.split_invalid_penalty, args.ext_invalid_penalty, args.dup_path_invalid_penalty)
                else:
                    pen = base_invalid_pen
                g["reward"] = round(float(g.get("reward", 0.0)) - pen, 4)
            else:
                gen_rate = float(g.get("generic_rate") or 0.0)
                if gen_rate > 0.0:
                    gen_pen = (
                        args.perturbed_split_generic_penalty
                        if task_name == "architect_v1_perturbed_split"
                        else args.generic_path_penalty
                    )
                    if gen_pen > 0.0:
                        g["reward"] = round(max(0.0, float(g.get("reward", 0.0)) - gen_pen * gen_rate), 4)

        # Collect & grade Phase-2 Cluster rollouts
        pending_items: list[tuple[str, Any, list[int], list[float], float]] = []
        arch_by_prompt: dict[int, list[int]] = {}
        for idx, (bi, *_rest) in enumerate(arch_rollouts):
            arch_by_prompt.setdefault(bi, []).append(idx)
        arch_clamped_invalid = 0
        arch_skipped_invalid_groups = 0
        clamp_inv = not args.no_clamp_invalid_positive_adv
        for bi, idxs in arch_by_prompt.items():
            rews = [float(arch_grades[i].get("reward", 0.0)) for i in idxs]
            vflags = [bool(arch_grades[i].get("valid")) for i in idxs]
            tlens = [len(arch_rollouts[i][2]) for i in idxs]
            advs, n_clamped, skipped_inv = _compute_group_advantages(
                rews,
                vflags,
                tlens,
                max_tokens=arch_max_tok_by_bi.get(bi, args.max_tokens),
                clamp_invalid_positive=clamp_inv,
                all_invalid_neg_adv=args.arch_all_invalid_neg_adv,
            )
            arch_clamped_invalid += n_clamped
            if skipped_inv:
                arch_skipped_invalid_groups += 1
            if advs is None:
                continue
            for i, adv in zip(idxs, advs):
                _, pmi, toks, lps = arch_rollouts[i]
                pending_items.append(("arch", pmi, toks, lps, adv))

        c_rewards: list[float] = []
        c_proven: list[float] = []
        c_prop_f1s: list[float] = []
        c_local_covs: list[float] = []
        cluster_clamped_invalid = 0
        cluster_skipped_invalid_groups = 0
        for r, pmi, fut in cluster_jobs:
            try:
                resp = fut.result(timeout=480.0)
            except Exception as exc:
                print(json.dumps({"event": "cluster_sample_skip", "step": step, "error": str(exc)}), flush=True)
                continue
            _record_consumed(r, step_consumed_rows)
            seqs = list(resp.sequences or [])
            raws = [_decode_completion(renderer, list(s.tokens), tokenizer=tokenizer) for s in seqs]
            scored = [
                score_cluster_rollout(
                    txt,
                    r,
                    rpc=rpc,
                    allow_tested=not args.no_allow_tested,
                    return_assessments=False,
                    soft_reward_weight=args.soft_reward_weight,
                    exact_reward_weight=args.exact_reward_weight,
                    local_cov_weight=args.local_cov_weight,
                    local_f1_weight=args.local_f1_weight,
                    prop_f1_weight=args.prop_f1_weight,
                )
                for txt in raws
            ]
            rs = [float(s["reward"]) for s in scored]
            c_rewards.extend(rs)
            c_proven.extend([float(s["proven_tested_frac"]) for s in scored])
            c_prop_f1s.extend([float(s["prop_f1"]) for s in scored if s.get("has_gold_props")])
            c_local_covs.extend([float(s["local_cov"]) for s in scored if s.get("has_gold_locals")])
            vflags = [
                bool(s.get("json_ok") and float(s.get("pass_frac", 0.0)) > 0.0 and float(s.get("reward", 0.0)) > 0.0)
                for s in scored
            ]
            tlens = [len(list(s.tokens)) for s in seqs]
            advs, n_clamped, skipped_inv = _compute_group_advantages(
                rs, vflags, tlens, max_tokens=args.max_tokens, clamp_invalid_positive=clamp_inv
            )
            cluster_clamped_invalid += n_clamped
            if skipped_inv:
                cluster_skipped_invalid_groups += 1
            if advs is None:
                continue
            for seq, adv in zip(seqs, advs):
                toks = list(seq.tokens)
                lps = [float(x) for x in (seq.logprobs or [0.0] * len(toks))]
                pending_items.append(("cluster", pmi, toks, lps, adv))

        # Prepare gold Architect SFT anchor batch to fold as clean off-policy positive-advantage
        # datums into the SINGLE GRPO `importance_sampling` step (zero shared-Adam moment corruption).
        arch_sft_items: list[tuple[Any, list[int], Any, Any | None]] = []
        if eff_sft_anchor_weight > 0.0 and (arch_sft_stream or arch_batch):
            from tinker_cookbook.renderers import TrainOnWhat

            def _try_enqueue_sft_row(r: dict[str, Any]) -> bool:
                msgs = _extract_arch_sft_messages(r)
                if len(msgs) < 2:
                    return False
                pmsgs = msgs[:-1]
                pmi_sft = renderer.build_generation_prompt(pmsgs, effort=0.0)
                if pmi_sft.length > args.max_prompt_tokens:
                    return False
                mi_full, _wts = renderer.build_supervised_example(
                    msgs,
                    train_on_what=TrainOnWhat.LAST_ASSISTANT_MESSAGE,
                    effort=0.0,
                )
                comp_toks, mismatch_reason = _extract_sft_completion_tokens(pmi_sft, mi_full)
                if comp_toks is None:
                    print(
                        json.dumps({
                            "event": "arch_sft_prefix_mismatch_skip",
                            "step": step,
                            "reason": mismatch_reason,
                        }),
                        flush=True,
                    )
                    return False
                full_sft_mi = types.ModelInput(chunks=list(pmi_sft.chunks) + [types.EncodedTextChunk(tokens=comp_toks)])
                lp_fut = sampler.compute_logprobs(full_sft_mi, prompt_logprobs_last_n=len(comp_toks))
                sft_ref_fut = (
                    ref_sampler.compute_logprobs(full_sft_mi, prompt_logprobs_last_n=len(comp_toks))
                    if (not args.no_kl_on_arch_sft and args.kl_coef > 0.0 and ref_sampler is not None)
                    else None
                )
                arch_sft_items.append((pmi_sft, comp_toks, lp_fut, sft_ref_fut))
                _record_consumed(r, step_consumed_rows)
                return True

            want_sft_n = (
                args.arch_sft_batch_size
                if args.arch_sft_batch_size > 0
                else max(1, len(arch_batch) if arch_batch else args.arch_batch_size)
            )
            use_dedicated_sft = (args.arch_sft_batch_size > 0 or args.arch_sft_anchor is not None) and bool(arch_sft_stream)
            if not use_dedicated_sft:
                for r in arch_batch:
                    _try_enqueue_sft_row(r)
            # Draw from the cycling anchor stream when dedicated anchor mode is enabled OR if
            # reusing `arch_batch` yielded 0 eligible items (so anchor never drops to 0/step).
            if arch_sft_stream and (use_dedicated_sft or not arch_sft_items):
                attempts = 0
                max_attempts = len(arch_sft_stream)
                while len(arch_sft_items) < want_sft_n and attempts < max_attempts:
                    if arch_sft_cursor >= len(arch_sft_stream):
                        arch_sft_stream = _build_interleaved_arch_stream(eligible_sft_rows)
                        arch_sft_cursor = 0
                    row_sft = arch_sft_stream[arch_sft_cursor]
                    arch_sft_cursor += 1
                    attempts += 1
                    _try_enqueue_sft_row(row_sft)

        # Reference logprobs for all non-zero-advantage rollouts (both tasks in parallel)
        ref_futs: list[Any | None] = []
        if args.kl_coef > 0.0 and ref_sampler is not None:
            for _kind, pmi, toks, _lps, _adv in pending_items:
                if toks:
                    full_mi = types.ModelInput(chunks=list(pmi.chunks) + [types.EncodedTextChunk(tokens=list(toks))])
                    ref_futs.append(ref_sampler.compute_logprobs(full_mi, prompt_logprobs_last_n=len(toks)))
                else:
                    ref_futs.append(None)
        else:
            ref_futs = [None] * len(pending_items)

        datums = []
        kl_vals: list[float] = []
        n_arch_d = 0
        n_cluster_d = 0
        arch_toks_sum = 0
        cluster_toks_sum = 0
        for (kind, pmi, toks, lps, adv), rfut in zip(pending_items, ref_futs):
            ref_lps = None
            if rfut is not None:
                try:
                    full_ref = list(rfut.result(timeout=240.0))
                    if full_ref and len(full_ref) >= len(toks):
                        ref_lps = full_ref[-len(toks) :]
                except Exception:
                    ref_lps = None
            eff_adv = float(adv)
            if kind == "arch":
                eff_adv *= _arch_len_scale(len(toks))
                eff_adv *= float(args.arch_adv_scale)
            elif not args.no_length_norm:
                eff_adv *= min(1.5, float(args.length_norm_ref) / max(1.0, float(len(toks))))
            d, kl_v = _make_grpo_datum(pmi, toks, lps, eff_adv, types, ref_logprobs=ref_lps, kl_coef=args.kl_coef)
            if d is not None:
                datums.append(d)
                kl_vals.append(kl_v)
                if kind == "arch":
                    n_arch_d += 1
                    arch_toks_sum += len(toks)
                else:
                    n_cluster_d += 1
                    cluster_toks_sum += len(toks)

        arch_sft_n = 0
        arch_sft_loss = None
        sft_nll_sum = 0.0
        sft_tok_cnt = 0
        for pmi_sft, comp_toks, lp_fut, sft_ref_fut in arch_sft_items:
            try:
                raw_cur_lps = list(lp_fut.result(timeout=240.0))
                if not raw_cur_lps or len(raw_cur_lps) < len(comp_toks):
                    continue
                cur_lps = [float(x) if x is not None else 0.0 for x in raw_cur_lps[-len(comp_toks) :]]
            except Exception:
                continue
            sft_ref_lps = None
            if sft_ref_fut is not None:
                try:
                    full_sft_ref = list(sft_ref_fut.result(timeout=240.0))
                    if full_sft_ref and len(full_sft_ref) >= len(comp_toks):
                        sft_ref_lps = full_sft_ref[-len(comp_toks) :]
                except Exception:
                    sft_ref_lps = None
            sft_adv = eff_sft_anchor_weight * _arch_len_scale(len(comp_toks))
            eff_sft_kl_coef = _resolve_arch_sft_kl_coef(
                args.kl_coef,
                no_kl_on_arch_sft=args.no_kl_on_arch_sft,
                has_ref=(sft_ref_lps is not None),
            )
            d_sft, sft_kl_v = _make_grpo_datum(
                pmi_sft,
                comp_toks,
                cur_lps,
                sft_adv,
                types,
                ref_logprobs=(sft_ref_lps if eff_sft_kl_coef > 0.0 else None),
                kl_coef=eff_sft_kl_coef,
            )
            if d_sft is not None:
                datums.append(d_sft)
                if eff_sft_kl_coef > 0.0 and sft_ref_lps is not None:
                    kl_vals.append(sft_kl_v)
                arch_sft_n += 1
                sft_nll_sum += sum(-lp for lp in cur_lps)
                sft_tok_cnt += len(cur_lps)
        if sft_tok_cnt > 0:
            arch_sft_loss = round(sft_nll_sum / sft_tok_cnt, 4)

        if datums:
            fb = tc.forward_backward(datums, loss_fn="importance_sampling")
            opt = tc.optim_step(types.AdamParams(learning_rate=args.lr, beta1=0.9, beta2=0.95, eps=1e-8))
            fb.result(timeout=480.0)
            opt.result(timeout=480.0)

        if args.consumed_out is not None and step_consumed_rows:
            with args.consumed_out.open("a", encoding="utf-8") as cfh:
                for crow in step_consumed_rows:
                    cfh.write(json.dumps(crow, ensure_ascii=False) + "\n")
            consumed_total += len(step_consumed_rows)

        tot_toks = arch_toks_sum + cluster_toks_sum
        arch_fail_reasons: dict[str, int] = {}
        for g in arch_grades:
            if not g.get("valid"):
                cat = str(g.get("reason") or "unknown").split(":", 1)[0]
                arch_fail_reasons[cat] = arch_fail_reasons.get(cat, 0) + 1
        rec = {
            "step": step,
            "arch_datums": n_arch_d,
            "cluster_datums": n_cluster_d,
            "arch_tok_share": round(arch_toks_sum / max(1, tot_toks), 4),
            "arch_mean_toks": round(arch_toks_sum / max(1, n_arch_d), 1) if n_arch_d else 0.0,
            "cluster_mean_toks": round(cluster_toks_sum / max(1, n_cluster_d), 1) if n_cluster_d else 0.0,
            "arch_reward": round(sum(float(g.get("reward", 0.0)) for g in arch_grades) / max(1, len(arch_grades)), 4),
            "arch_valid": round(sum(1 for g in arch_grades if g.get("valid")) / max(1, len(arch_grades)), 4),
            "arch_ari": round(sum(float(g.get("ari", 0.0)) for g in arch_grades) / max(1, len(arch_grades)), 4),
            "arch_path_f1": round(sum(float(g.get("path_f1", 0.0)) for g in arch_grades) / max(1, len(arch_grades)), 4),
            "arch_merges": sum(int(g.get("merged_count", 0)) for g in arch_grades if g.get("valid")),
            "arch_splits": sum(int(g.get("split_count", 0)) for g in arch_grades if g.get("valid")),
            "arch_fail_reasons": arch_fail_reasons,
            "cluster_reward": round(sum(c_rewards) / max(1, len(c_rewards)), 4),
            "cluster_proven": round(sum(c_proven) / max(1, len(c_proven)), 4),
            "cluster_prop_f1": round(sum(c_prop_f1s) / max(1, len(c_prop_f1s)), 4) if c_prop_f1s else None,
            "cluster_local_cov": round(sum(c_local_covs) / max(1, len(c_local_covs)), 4) if c_local_covs else None,
            "arch_clamped_invalid": arch_clamped_invalid,
            "arch_skipped_invalid_groups": arch_skipped_invalid_groups,
            "cluster_clamped_invalid": cluster_clamped_invalid,
            "cluster_skipped_invalid_groups": cluster_skipped_invalid_groups,
            "arch_sft_datums": arch_sft_n,
            "arch_sft_loss": arch_sft_loss,
            "mean_kl": round(sum(kl_vals) / max(1, len(kl_vals)), 4),
            "elapsed_s": round(time.monotonic() - t0, 1),
        }
        history.append(rec)
        print(json.dumps(rec), flush=True)

        if step % args.save_every == 0 or step == args.steps:
            cname = f"{args.prefix}-step{step}"
            samp_uri = _rl_call_with_retry(
                lambda c=cname: tc.save_weights_for_sampler(name=c),
                timeout=360.0,
                label=f"save_{cname}",
            ).path
            st_name = f"{args.prefix}-step{step}-state"
            st_uri = _rl_call_with_retry(
                lambda c=st_name: tc.save_state(name=c),
                timeout=360.0,
                label=f"save_{st_name}",
            ).path
            saved_checkpoints.append({"step": step, "sampler_uri": samp_uri, "state_uri": st_uri})
            print(json.dumps({"event": "saved_checkpoint", "name": cname, "sampler_uri": samp_uri, "state_uri": st_uri}), flush=True)

    if saved_checkpoints and history and saved_checkpoints[-1]["step"] == history[-1]["step"]:
        state_uri = saved_checkpoints[-1]["state_uri"]
    else:
        state_uri = _rl_call_with_retry(
            lambda: tc.save_state(name=f"{args.prefix}-state"),
            timeout=360.0,
            label="save_final_state",
        ).path
    summary = {
        "prefix": args.prefix,
        "init_state": args.init_state,
        "ref_sampler": args.ref_sampler,
        "final_state_uri": state_uri,
        "checkpoints": saved_checkpoints,
        "history": history,
        "consumed": {"arch": arch_cursor, "arch_sft": arch_sft_cursor, "cluster_prop": prop_cursor, "cluster_other": other_cursor, "unique_sampled_rows": consumed_total},
    }
    args.log_out.parent.mkdir(parents=True, exist_ok=True)
    args.log_out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps({"event": "done", "final_state_uri": state_uri}), flush=True)


if __name__ == "__main__":
    main()
