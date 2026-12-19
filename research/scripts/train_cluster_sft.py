#!/usr/bin/env python3
"""Stage 1 / Stage 1b — Multimodal Cluster-Joint & Solver-Feedback Fixup SFT Trainer (Tinker).

Trains directly on `.local/sourcemedic-v2-cluster-dataset/{train.jsonl, dev.jsonl}` produced by
`build_cluster_training_rows.py`, and optionally mixes in Stage-1b on-policy solver-feedback
fixup rows produced by `harvest_cluster_fixup_data.py`.

Uses:
  - Exact `/v1/map` cluster prompt + production `build_repair_message()` multi-turn schema
  - `TmlV0Renderer(..., image_processor=...)` with explicit `effort` (default `0.0` for fast Pass-1/Pass-2)
  - `TrainOnWhat.LAST_ASSISTANT_MESSAGE` (cleanly masks out failed Pass-1 attempts on multi-turn fixup rows)
  - `datum_from_model_input_weights` (properly handles `ImageChunk` multimodal `ModelInput`s)

Supports `--dry-run` (0 network calls) and `--run` (live Tinker LoRA SFT).
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import math
import os
from pathlib import Path
import random
import re
import time
from typing import Any

_NOISY_SECTION_RE = re.compile(
    r"(\n\n## (?:Connected Known Symbols|Already-Restored Property Keys \(reuse these exact names\)|Recent Global Discoveries)\n)([\s\S]*?)(?=\n\n## |\Z)"
)


def apply_context_dropout(messages: list[dict[str, Any]], prob: float, rng: random.Random) -> list[dict[str, Any]]:
    """Stochastically drop upstream symbol/property hints during training to combat bottom-up exposure bias."""
    if prob <= 0.0:
        return messages
    out = [dict(m) for m in messages]
    for m in out:
        if m.get("role") != "user":
            continue
        content = m.get("content")
        if not isinstance(content, str) or "## " not in content:
            continue

        def _drop_sec(match: re.Match[str]) -> str:
            header, body = match.group(1), match.group(2)
            if rng.random() < prob:
                return ""
            stripped = body.strip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    obj = json.loads(stripped)
                    if isinstance(obj, dict) and len(obj) >= 2:
                        kept = {k: v for k, v in obj.items() if rng.random() >= prob}
                        if not kept:
                            return ""
                        return header + json.dumps(kept, ensure_ascii=False, separators=(",", ":"))
                except Exception:
                    pass
            return match.group(0)

        m["content"] = _NOISY_SECTION_RE.sub(_drop_sec, content)
    return out

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"


def load_api_key() -> str:
    if os.environ.get("TINKER_API_KEY"):
        return os.environ["TINKER_API_KEY"].strip()
    for fn in ("tinker2", "tinker"):
        p = Path.home() / fn
        if p.is_file():
            raw = p.read_text(encoding="utf-8").strip()
            key = raw.split("=", 1)[-1].strip().strip("\"'")
            os.environ["TINKER_API_KEY"] = key
            return key
    raise RuntimeError("No TINKER_API_KEY found in environment or ~/tinker2")


def load_and_filter_rows(
    path: Path,
    *,
    max_prompt_chars: int = 24000,
    max_target_chars: int = 18000,
    multimodal_target_share: float = 0.30,
    extra_jsonl: Path | None = None,
    extra_target_share: float = 0.45,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    with path.open("r", encoding="utf-8") as fh:
        raw = [json.loads(l) for l in fh if l.strip()]
    kept: list[dict[str, Any]] = []
    dropped_len = 0
    missing_shots = 0

    def _keep(rows: list[dict[str, Any]], track_tag: str) -> list[dict[str, Any]]:
        nonlocal dropped_len, missing_shots
        out: list[dict[str, Any]] = []
        for r in rows:
            p_chars = sum(len(str(m.get("content") or "")) for m in (r.get("messages") or []))
            t_chars = len(str(r.get("assistant_target") or ""))
            if p_chars > max_prompt_chars or t_chars > max_target_chars:
                dropped_len += 1
                continue
            shot = r.get("screenshot_path")
            if shot and not Path(shot).is_file():
                missing_shots += 1
                continue
            r_copy = dict(r)
            r_copy["_track"] = track_tag
            out.append(r_copy)
        return out

    primary = _keep(raw, "primary")
    extra: list[dict[str, Any]] = []
    if extra_jsonl and extra_jsonl.is_file():
        with extra_jsonl.open("r", encoding="utf-8") as fh_ex:
            extra_raw = [json.loads(l) for l in fh_ex if l.strip()]
        extra = _keep(extra_raw, "fixup")

    kept = primary + extra

    # Assign balanced weights:
    # - Primary rows: exact `multimodal_target_share` vs OSS share (equal-repo within each)
    # - Extra (fixup) rows (when present): exact `extra_target_share` of total gradient mass
    mm_rows = [r for r in primary if r.get("screenshot_path")]
    oss_rows = [r for r in primary if not r.get("screenshot_path")]
    mm_repos = Counter(r.get("repo", "unknown") for r in mm_rows)
    oss_repos = Counter(r.get("repo", "unknown") for r in oss_rows)
    fix_repos = Counter(r.get("repo", "unknown") for r in extra)

    fix_share = min(0.85, max(0.05, extra_target_share)) if (extra and primary) else (1.0 if extra else 0.0)
    prim_share = 1.0 - fix_share
    has_both_prim = bool(mm_rows and oss_rows)
    mm_share = prim_share * (min(0.95, max(0.05, multimodal_target_share)) if has_both_prim else (1.0 if mm_rows else 0.0))
    oss_share = prim_share - mm_share

    weights: list[float] = []
    for r in kept:
        repo = r.get("repo", "unknown")
        if r["_track"] == "fixup":
            w = fix_share / (max(1, len(fix_repos)) * max(1, fix_repos[repo]))
        elif r.get("screenshot_path"):
            w = mm_share / (max(1, len(mm_repos)) * max(1, mm_repos[repo]))
        else:
            w = oss_share / (max(1, len(oss_repos)) * max(1, oss_repos[repo]))
        weights.append(w)

    mean_w = sum(weights) / max(1, len(weights))
    for r, w in zip(kept, weights):
        r["_loss_weight"] = round(w / max(1e-9, mean_w), 6)

    total_w = max(1e-9, sum(r["_loss_weight"] for r in kept))
    mm_mass = sum(r["_loss_weight"] for r in kept if r["_track"] == "primary" and r.get("screenshot_path")) / total_w
    fix_mass = sum(r["_loss_weight"] for r in kept if r["_track"] == "fixup") / total_w

    stats = {
        "raw_rows": len(raw),
        "kept_rows": len(kept),
        "primary_rows": len(primary),
        "fixup_rows": len(extra),
        "dropped_over_cap": dropped_len,
        "missing_screenshots": missing_shots,
        "repos": len(set(mm_repos) | set(oss_repos) | set(fix_repos)),
        "oss_repos": len(oss_repos),
        "multimodal_repos": len(mm_repos),
        "multimodal_rows": len(mm_rows),
        "multimodal_effective_loss_share": round(mm_mass, 4),
        "fixup_effective_loss_share": round(fix_mass, 4),
    }
    return kept, stats


def build_multimodal_messages(
    row: dict[str, Any],
    *,
    context_dropout: float = 0.0,
    rng: random.Random | None = None,
) -> list[dict[str, Any]]:
    """Convert a dataset row into chat messages, attaching PIL screenshot to the first user turn."""
    msgs = [dict(m) for m in row["messages"]]
    if context_dropout > 0.0 and rng is not None:
        msgs = apply_context_dropout(msgs, context_dropout, rng)
    shot = row.get("screenshot_path")
    if shot and Path(shot).is_file():
        from PIL import Image

        with Image.open(shot) as im:
            pil_img = im.convert("RGB")
            if pil_img.width > 640 or pil_img.height > 400:
                pil_img.thumbnail((640, 400))
        # Attach screenshot to the FIRST user turn (stays aligned on multi-turn repair histories)
        u_idx = next((i for i, m in enumerate(msgs) if m.get("role") == "user"), -1)
        if u_idx >= 0 and isinstance(msgs[u_idx].get("content"), str):
            msgs[u_idx]["content"] = [
                {"type": "image", "image": pil_img},
                {"type": "text", "text": msgs[u_idx]["content"]},
            ]
    thinking = str(row.get("thinking") or "").strip()
    if thinking:
        msgs.append({
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": thinking},
                {"type": "text", "text": row["assistant_target"]},
            ],
        })
    else:
        msgs.append({"role": "assistant", "content": row["assistant_target"]})
    return msgs


def _build_datum(
    row: dict[str, Any],
    renderer: Any,
    *,
    effort: float,
    max_seq_tokens: int,
    train_on_what: Any,
    context_dropout: float = 0.0,
    rng: random.Random | None = None,
) -> Any | None:
    from tinker_cookbook.supervised.common import datum_from_model_input_weights

    msgs = build_multimodal_messages(row, context_dropout=context_dropout, rng=rng)
    row_effort = (
        float(row["train_effort"])
        if row.get("train_effort") is not None
        else (0.5 if str(row.get("thinking") or "").strip() else effort)
    )
    model_input, weights = renderer.build_supervised_example(
        msgs,
        train_on_what=train_on_what,
        effort=row_effort,
    )
    if model_input.length < 4:
        return None
    w_scale = float(row.get("_loss_weight", 1.0))
    scaled_weights = weights * w_scale
    datum = datum_from_model_input_weights(
        model_input,
        scaled_weights,
        max_length=max_seq_tokens,
        reduction="none",
    )
    if float(sum(datum.loss_fn_inputs["weights"].data)) <= 0.0:
        return None
    return datum


def _call_with_retry(fn: Any, *, timeout: float = 1200.0, attempts: int = 3, label: str = "tinker") -> Any:
    last_err: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            return fn().result(timeout=timeout)
        except Exception as exc:
            last_err = exc
            is_retryable = isinstance(exc, (TimeoutError, ConnectionError, OSError)) or any(
                tok in type(exc).__name__.lower() or tok in str(exc).lower()
                for tok in ("timeout", "timed out", "502", "503", "504", "429", "connection", "unavailable")
            )
            if not is_retryable or attempt >= attempts:
                raise
            wait_s = min(60.0, 5.0 * attempt)
            print(
                json.dumps({"event": "retry", "label": label, "attempt": attempt, "wait_s": wait_s, "error": f"{type(exc).__name__}: {exc}"}),
                flush=True,
            )
            time.sleep(wait_s)
    raise RuntimeError(f"{label} failed after {attempts} attempts: {last_err}")


def _eval_dev_loss(
    tc: Any,
    dev_rows: list[dict[str, Any]],
    renderer: Any,
    *,
    effort: float,
    max_seq_tokens: int,
    train_on_what: Any,
    max_eval: int = 32,
) -> float | None:
    sample = dev_rows[:max_eval]
    datums = []
    for row in sample:
        r_eval = dict(row)
        r_eval["_loss_weight"] = 1.0
        d = _build_datum(r_eval, renderer, effort=effort, max_seq_tokens=max_seq_tokens, train_on_what=train_on_what)
        if d is not None:
            datums.append(d)
    if not datums:
        return None
    total_loss = 0.0
    total_w = 0.0
    for i in range(0, len(datums), 8):
        chunk = datums[i : i + 8]
        fwd = _call_with_retry(lambda c=chunk: tc.forward(c, loss_fn="cross_entropy"), timeout=900.0, attempts=3, label="dev_forward")
        m = fwd.metrics or {}
        total_loss += float(m.get("loss:sum", 0.0))
        chunk_w = float(m.get("weights:sum", 0.0)) or sum(float(sum(d.loss_fn_inputs["weights"].data)) for d in chunk)
        total_w += chunk_w
    return round(total_loss / max(1.0, total_w), 4) if total_w > 0 else None


def run_tinker_sft(args: argparse.Namespace, train_rows: list[dict[str, Any]], dev_rows: list[dict[str, Any]]) -> None:
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import TrainOnWhat, get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    if ":free" not in str(args.model) and not getattr(args, "allow_paid", False):
        raise RuntimeError(f"Refusing non-free model {args.model!r} without --allow-paid")

    load_api_key()
    t0 = time.time()
    tokenizer = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer, **r_kwargs)
    train_on_what = TrainOnWhat.LAST_ASSISTANT_MESSAGE

    sc = tinker.ServiceClient()
    rc = sc.create_rest_client()
    if args.init_state:
        tc = _call_with_retry(
            lambda: (
                sc.create_training_client_from_state(args.init_state)
                if args.fresh_optimizer
                else sc.create_training_client_from_state_with_optimizer(args.init_state)
            ),
            timeout=600.0,
            label="resume_state",
        )
    else:
        tc = _call_with_retry(
            lambda: sc.create_lora_training_client(base_model=args.model, rank=args.rank),
            timeout=600.0,
            label="create_lora",
        )

    rng = random.Random(args.seed)
    order = list(train_rows)
    total_steps = math.ceil((len(order) * args.epochs) / args.batch_size)
    step = 0
    resume_step = max(0, int(getattr(args, "resume_step", 0) or 0))
    history: list[dict[str, Any]] = []

    dev_start = _eval_dev_loss(
        tc, dev_rows, renderer, effort=args.effort, max_seq_tokens=args.max_seq_tokens, train_on_what=train_on_what
    )
    print(json.dumps({"event": "dev_eval", "step": resume_step, "dev_nll": dev_start}), flush=True)

    dev_best = dev_start if dev_start is not None else float("inf")
    best_sampler_path: str | None = None
    best_state_path: str | None = None
    last_mid_state_path: str | None = None
    dev_ep = dev_start

    for epoch in range(args.epochs):
        rng.shuffle(order)
        for i in range(0, len(order), args.batch_size):
            batch = order[i : i + args.batch_size]
            step += 1
            if step <= resume_step:
                continue
            datums = []
            for row in batch:
                d = _build_datum(
                    row,
                    renderer,
                    effort=args.effort,
                    max_seq_tokens=args.max_seq_tokens,
                    train_on_what=train_on_what,
                    context_dropout=float(getattr(args, "context_dropout", 0.0) or 0.0),
                    rng=rng,
                )
                if d is not None:
                    datums.append(d)
            if not datums:
                continue

            if step <= args.warmup:
                lr = args.lr * (step / max(1, args.warmup))
            else:
                prog = (step - args.warmup) / max(1, total_steps - args.warmup)
                lr = args.lr * 0.5 * (1.0 + math.cos(math.pi * min(1.0, prog)))

            fwd = _call_with_retry(
                lambda d=datums: tc.forward_backward(d, loss_fn="cross_entropy"),
                timeout=1200.0,
                attempts=3,
                label=f"step{step}_fb",
            )
            _call_with_retry(
                lambda cur_lr=lr: tc.optim_step(types.AdamParams(learning_rate=cur_lr)),
                timeout=1200.0,
                attempts=3,
                label=f"step{step}_optim",
            )
            m = fwd.metrics or {}
            w_sum = float(m.get("weights:sum", 0.0)) or sum(float(sum(d.loss_fn_inputs["weights"].data)) for d in datums)
            loss_val = float(m.get("loss:sum", 0.0)) / max(1.0, w_sum)
            rec = {
                "epoch": epoch + 1,
                "step": step,
                "total_steps": total_steps,
                "batch_datums": len(datums),
                "lr": round(lr, 7),
                "loss": round(loss_val, 4),
                "elapsed_s": round(time.time() - t0, 1),
            }
            history.append(rec)
            print(json.dumps(rec), flush=True)

            if args.eval_every > 0 and step % args.eval_every == 0 and step < total_steps:
                dev_mid = _eval_dev_loss(
                    tc, dev_rows, renderer, effort=args.effort, max_seq_tokens=args.max_seq_tokens, train_on_what=train_on_what
                )
                print(json.dumps({"event": "dev_eval", "epoch": epoch + 1, "step": step, "dev_nll": dev_mid}), flush=True)

            if args.save_every > 0 and step % args.save_every == 0 and step < total_steps:
                new_mid_state = _call_with_retry(
                    lambda s=step: tc.save_state(name=f"{args.prefix}-step{s}-state"),
                    timeout=900.0,
                    attempts=3,
                    label=f"step{step}_save_state",
                ).path
                print(json.dumps({"event": "mid_checkpoint", "step": step, "state_path": new_mid_state}), flush=True)
                if last_mid_state_path and last_mid_state_path != new_mid_state:
                    try:
                        rc.delete_checkpoint_from_tinker_path(last_mid_state_path).result(timeout=60.0)
                    except Exception:
                        pass
                last_mid_state_path = new_mid_state

        dev_ep = _eval_dev_loss(
            tc, dev_rows, renderer, effort=args.effort, max_seq_tokens=args.max_seq_tokens, train_on_what=train_on_what
        )
        print(json.dumps({"event": "dev_eval", "epoch": epoch + 1, "step": step, "dev_nll": dev_ep}), flush=True)
        if args.save_per_epoch and args.epochs > 1 and epoch + 1 < args.epochs and dev_ep is not None and dev_ep < dev_best:
            dev_best = dev_ep
            best_sampler_path = _call_with_retry(
                lambda ep=epoch + 1: tc.save_weights_for_sampler(name=f"{args.prefix}-ep{ep}-sampler"),
                timeout=900.0,
                label="ep_sampler",
            ).path
            best_state_path = _call_with_retry(
                lambda ep=epoch + 1: tc.save_state(name=f"{args.prefix}-ep{ep}-state"),
                timeout=900.0,
                label="ep_state",
            ).path
            print(json.dumps({"event": "epoch_checkpoint", "epoch": epoch + 1, "dev_nll": dev_ep, "sampler_path": best_sampler_path, "state_path": best_state_path}), flush=True)

    sampler_path = _call_with_retry(
        lambda: tc.save_weights_for_sampler(name=f"{args.prefix}-sampler"),
        timeout=900.0,
        label="final_sampler",
    ).path
    state_path = _call_with_retry(
        lambda: tc.save_state(name=f"{args.prefix}-state"),
        timeout=900.0,
        label="final_state",
    ).path
    if last_mid_state_path and last_mid_state_path != state_path:
        try:
            rc.delete_checkpoint_from_tinker_path(last_mid_state_path).result(timeout=60.0)
        except Exception:
            pass
    result = {
        "ok": True,
        "prefix": args.prefix,
        "model": args.model,
        "init_state": args.init_state,
        "effort": args.effort,
        "sampler_path": sampler_path,
        "state_path": state_path,
        "best_epoch_sampler_path": best_sampler_path,
        "best_epoch_state_path": best_state_path,
        "steps": step,
        "dev_nll_start": dev_start,
        "dev_nll_final": dev_ep,
        "elapsed_s": round(time.time() - t0, 1),
        "history_tail": history[-10:],
    }
    runs_dir = Path(".local/sourcemedic-v2-runs")
    runs_dir.mkdir(parents=True, exist_ok=True)
    (runs_dir / f"{args.prefix}.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2), flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dataset-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset"))
    ap.add_argument("--extra-jsonl", type=Path, default=None, help="Optional Stage-1b solver-feedback fixup JSONL to mix in")
    ap.add_argument("--extra-share", type=float, default=0.45, help="Effective gradient share for --extra-jsonl fixup rows")
    ap.add_argument("--init-state", default=None, help="Optional Tinker training state URI to resume from (for Stage 1b)")
    ap.add_argument("--fresh-optimizer", action="store_true", help="Load only weights from --init-state and reset Adam optimizer state")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--prefix", default="sourcemedic-v2-cluster-sft")
    ap.add_argument("--rank", type=int, default=32)
    ap.add_argument("--epochs", type=int, default=1)
    ap.add_argument("--batch-size", type=int, default=16)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--warmup", type=int, default=8)
    ap.add_argument("--eval-every", type=int, default=40, help="Run mid-epoch dev NLL check every N steps (0 = epoch end only)")
    ap.add_argument("--save-every", type=int, default=0, help="Save rolling mid-run resumable state checkpoint every N steps (prunes previous mid-run state)")
    ap.add_argument("--resume-step", type=int, default=0, help="Skip batches <= resume-step when resuming from --init-state")
    ap.add_argument("--allow-paid", action="store_true", help="Explicit opt-in required to use any non-:free Tinker model")
    ap.add_argument("--save-per-epoch", action="store_true", help="Save intermediate epoch checkpoints if dev_nll improves")
    ap.add_argument("--effort", type=float, default=0.0, help="TmlV0 reasoning effort (0.0 = no reasoning)")
    ap.add_argument("--max-seq-tokens", type=int, default=12288)
    ap.add_argument("--seed", type=int, default=20261221)
    ap.add_argument("--max-prompt-chars", type=int, default=24000)
    ap.add_argument("--max-target-chars", type=int, default=18000)
    ap.add_argument("--multimodal-target-share", type=float, default=0.30, help="Effective gradient share for multimodal track")
    ap.add_argument("--context-dropout", type=float, default=0.0, help="Stochastic upstream symbol/property hint dropout prob (e.g. 0.20) to reduce exposure bias")
    ap.add_argument("--dry-run", action="store_true", help="Audit dataset, weights, and screenshots with 0 network calls")
    ap.add_argument("--run", action="store_true", help="Launch live Tinker SFT")
    args = ap.parse_args()

    train_rows, train_stats = load_and_filter_rows(
        args.dataset_dir / "train.jsonl",
        max_prompt_chars=args.max_prompt_chars,
        max_target_chars=args.max_target_chars,
        multimodal_target_share=args.multimodal_target_share,
        extra_jsonl=args.extra_jsonl,
        extra_target_share=args.extra_share,
    )
    dev_rows, dev_stats = load_and_filter_rows(
        args.dataset_dir / "dev.jsonl",
        max_prompt_chars=args.max_prompt_chars,
        max_target_chars=args.max_target_chars,
        multimodal_target_share=0.0,
    )
    summary = {
        "mode": "run" if args.run else "dry_run",
        "model": args.model,
        "prefix": args.prefix,
        "init_state": args.init_state,
        "effort": args.effort,
        "hyperparams": {
            "rank": args.rank,
            "epochs": args.epochs,
            "batch_size": args.batch_size,
            "lr": args.lr,
            "warmup": args.warmup,
            "max_seq_tokens": args.max_seq_tokens,
            "seed": args.seed,
        },
        "planned_steps": math.ceil((len(train_rows) * args.epochs) / args.batch_size),
        "train": train_stats,
        "dev": dev_stats,
    }
    print(json.dumps(summary, indent=2), flush=True)
    if args.run:
        run_tinker_sft(args, train_rows, dev_rows)


if __name__ == "__main__":
    main()
