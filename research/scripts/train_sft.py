#!/usr/bin/env python3
"""Stage 1 LoRA SFT Trainer for web page de-minification on Thinking Machines' Tinker API.

Uses SDK pipelining (submitting forward_backward + optim_step together before waiting)
to complete each update in a single Tinker clock cycle, with automatic periodic checkpointing
and cleanup of superseded intermediate checkpoints.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import random
import sys
import tempfile
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"
DEFAULT_TRAIN = ROOT / "data_v2" / "train.jsonl"
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "scripts")]
from dataset_assets import resolve_dataset_image


def load_api_key() -> str:
    env_key = os.environ.get("TINKER_API_KEY", "").strip()
    if env_key:
        return env_key
    for fname in ("tinker2", "tinker"):
        key_file = Path.home() / fname
        if key_file.is_file():
            key = key_file.read_text(encoding="utf-8").strip()
            os.environ["TINKER_API_KEY"] = key
            return key
    raise RuntimeError("TINKER_API_KEY not found in environment, ~/tinker2, or ~/tinker")


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            s = line.strip()
            if s:
                rows.append(json.loads(s))
    return rows


def build_datum(
    renderer: Any, train_on_what: Any, row: dict[str, Any], *,
    effort: float, max_ctx: int, dataset_path: Path = DEFAULT_TRAIN, tokenizer: Any = None,
):
    img_path = str(row.get("image_path") or "").strip()
    pil_img = None
    if img_path:
        p_img = resolve_dataset_image(img_path, dataset_path)
        if p_img is None or not p_img.is_file():
            raise FileNotFoundError(
                f"Missing multimodal image_path for example {row.get('id')}: {img_path} (dataset: {dataset_path})"
            )
        from PIL import Image
        with Image.open(p_img) as im:
            pil_img = im.convert("RGB")
            if pil_img.width > 640 or pil_img.height > 400:
                pil_img.thumbnail((640, 400))

    from tinker_cookbook.supervised.common import datum_from_model_input_weights

    msgs = []
    img_attached = False
    for m in row["messages"]:
        content: Any = m["content"]
        if m["role"] == "user" and pil_img is not None and not img_attached and isinstance(content, str):
            content = [{"type": "image", "image": pil_img}, {"type": "text", "text": content}]
            img_attached = True
        trainable = bool(m["trainable"]) if "trainable" in m else (m["role"] == "assistant")
        msgs.append({"role": m["role"], "content": content, "trainable": trainable})
    row_effort = float(row.get("effort", effort))
    rendered = renderer.build_supervised_examples(msgs, train_on_what=train_on_what, effort=row_effort)
    if not rendered:
        raise ValueError(f"Empty rendered example for {row.get('id')}")
    datums = []
    total_toks = 0
    for mi, weights in rendered:
        n_tok = int(mi.length)
        if n_tok > max_ctx:
            raise ValueError(f"Row {row.get('id')} length {n_tok} > max_ctx {max_ctx}")
        total_toks += n_tok
        if row.get("loss_weights"):
            from athelas_semantic_loss import reweight_rendered
            if tokenizer is None:
                raise ValueError("Tokenizer required for semantic loss weighting")
            weights = reweight_rendered(mi, weights, tokenizer, row["messages"][-1]["content"], row["loss_weights"])
        example_weight=float(row.get('example_weight',1.))
        if not math.isfinite(example_weight) or example_weight<=0:
            raise ValueError('Example weight must be finite and positive')
        weights=weights*example_weight
        datums.append(datum_from_model_input_weights(mi, weights, max_length=None))
    return datums, total_toks


def _safe_delete_ckpt(rest_client: Any, path: str | None) -> None:
    if not path or not path.startswith("tinker://"):
        return
    try:
        rest_client.delete_checkpoint_from_tinker_path(path).result(timeout=30)
        print(f"[prune] deleted superseded checkpoint {path}", flush=True)
    except Exception as exc:
        print(f"[warn] could not delete {path}: {exc}", flush=True)


def _write_checkpoint(path: Path, data: dict[str, Any]) -> None:
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            json.dump(data, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        except Exception:
            temp.unlink(missing_ok=True)
            raise
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def train_sft(
    *,
    train_path: Path,
    output_dir: Path,
    model: str,
    lora_rank: int,
    epochs: int,
    batch_size: int,
    lr: float,
    warmup_steps: int,
    effort: float,
    max_ctx: int,
    seed: int,
    ckpt_prefix: str,
    save_every: int,
    max_batch_tokens: int = 180000,
    init_checkpoint: str = "",
    resume: bool = False,
    retain_snapshots: bool = False,
) -> dict[str, Any]:
    load_api_key()
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    import tinker
    from tinker import types
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import TrainOnWhat, get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    output_dir.mkdir(parents=True, exist_ok=True)
    log_file = output_dir / "train_log.jsonl"
    recovery_file = output_dir / "recovery.json"
    final_file = output_dir / "checkpoint.json"
    if init_checkpoint and resume:
        raise ValueError("Choose either --resume or --init-checkpoint.")
    if not resume and any(path.exists() for path in (log_file, recovery_file, final_file)):
        raise ValueError(f"{output_dir} already contains training progress. Use --resume or a new output directory.")
    if resume and not recovery_file.is_file():
        raise ValueError(f"No resumable checkpoint at {recovery_file}.")

    tokenizer = get_tokenizer(model)
    rname = model_info.get_recommended_renderer_name(model)
    renderer = get_renderer(rname, tokenizer)
    train_on_what = TrainOnWhat.CUSTOMIZED

    raw_rows = load_jsonl(train_path)
    image_hashes = {}
    for row in raw_rows:
        image = resolve_dataset_image(row.get("image_path"), train_path)
        if image and image not in image_hashes:
            image_hashes[image] = _file_hash(image)
    prepared: list[tuple[str, list[Any], int, float]] = []
    skipped = 0
    for r in raw_rows:
        try:
            ds, n_tok = build_datum(renderer, train_on_what, r, effort=effort, max_ctx=max_ctx, dataset_path=train_path, tokenizer=tokenizer)
            w_toks = 0.0
            for d in ds:
                w_arr = d.loss_fn_inputs.get("weights")
                if w_arr is not None:
                    vals = w_arr.tolist() if hasattr(w_arr, "tolist") else list(w_arr)
                    w_toks += sum(float(v) for v in vals)
            prepared.append((str(r["id"]), ds, n_tok, max(1.0, w_toks)))
        except Exception as exc:
            if r.get("loss_weights"):
                raise ValueError(f"Invalid semantic training row {r.get('id')}: {exc}") from exc
            skipped += 1
            print(f"[warn] skip {r.get('id')}: {exc}", flush=True)

    if not prepared:
        raise ValueError(f"No usable training examples in {train_path}.")
    max_tok = max(x[2] for x in prepared)
    mean_tok = sum(x[2] for x in prepared) / max(1, len(prepared))

    rng = random.Random(seed)
    # Pre-build epoch batches respecting BOTH batch_size and max_batch_tokens (prevents OOM spikes on 60KB pages)
    epoch_batches: list[list[list[tuple[str, list[Any], int, float]]]] = []
    for _ in range(epochs):
        order = list(prepared)
        rng.shuffle(order)
        batches: list[list[tuple[str, list[Any], int, float]]] = []
        cur: list[tuple[str, list[Any], int, float]] = []
        cur_toks = 0
        for item in order:
            if cur and (len(cur) >= batch_size or cur_toks + item[2] > max_batch_tokens):
                batches.append(cur)
                cur = []
                cur_toks = 0
            cur.append(item)
            cur_toks += item[2]
        if cur:
            batches.append(cur)
        epoch_batches.append(batches)
    total_steps = sum(len(b) for b in epoch_batches)
    recovery = json.loads(recovery_file.read_text(encoding="utf-8")) if resume else {}
    parent_checkpoint = recovery.get("config", {}).get("init_checkpoint", "") if resume else init_checkpoint
    config = {
        "train_sha256": _file_hash(train_path),
        "image_hashes": list(image_hashes.values()),
        "prepared": [[item[0], item[2]] for item in prepared],
        "model": model, "lora_rank": lora_rank, "epochs": epochs, "batch_size": batch_size,
        "max_batch_tokens": max_batch_tokens, "lr": lr, "warmup_steps": warmup_steps,
        "effort": effort, "max_ctx": max_ctx, "seed": seed, "ckpt_prefix": ckpt_prefix,
        "init_checkpoint": parent_checkpoint,
    }
    if any(r.get("loss_weights") for r in raw_rows):
        config["semantic_loss_sha256"] = _file_hash(ROOT / "scripts/athelas_semantic_loss.py")
    if retain_snapshots:
        config['retain_snapshots']=True
    if recovery and recovery.get("config") != config:
        raise ValueError("Training data or batch schedule changed since the checkpoint.")
    resume_step = recovery.get("step", 0)
    if resume and (not recovery.get("training_checkpoint") or not isinstance(resume_step, int)
                   or not 1 <= resume_step <= total_steps):
        raise ValueError(f"Invalid recovery checkpoint at {recovery_file}.")

    print(
        f"[sft] prepared={len(prepared)} skipped={skipped} mean_tok={mean_tok:.0f} max_tok={max_tok} "
        f"epochs={epochs} batch_size={batch_size} max_batch_tok={max_batch_tokens} total_steps={total_steps} lr={lr:.2e} rank={lora_rank} effort={effort}",
        flush=True,
    )

    sc = tinker.ServiceClient()
    rest = tinker.RestClient()
    t0 = time.monotonic()
    prev_recovery_state = recovery.get("training_checkpoint")
    completed = False
    try:
        if resume:
            tc = sc.create_training_client_from_state_with_optimizer(path=prev_recovery_state).result()
        elif init_checkpoint:
            tc = sc.create_training_client_from_state(path=init_checkpoint).result()
        else:
            tc = sc.create_lora_training_client(base_model=model, rank=lora_rank, seed=seed).result()
        print(f"[sft] TrainingClient ready in {time.monotonic() - t0:.1f}s", flush=True)

        step = 0

        def save_progress(state_path: str) -> None:
            nonlocal prev_recovery_state
            _write_checkpoint(recovery_file, {"config": config, "step": step, "training_checkpoint": state_path})
            if prev_recovery_state and prev_recovery_state != state_path and not retain_snapshots:
                _safe_delete_ckpt(rest, prev_recovery_state)
            prev_recovery_state = state_path

        with log_file.open("a" if resume else "x", encoding="utf-8") as log_fh:
            if resume:
                log_fh.write(json.dumps({"event": "resume", "step": resume_step, "total_steps": total_steps}) + "\n")
            for ep, batches in enumerate(epoch_batches, 1):
                for batch in batches:
                    step += 1
                    if step <= resume_step:
                        continue
                    st_t0 = time.monotonic()
                    datums = [d for _, ds, _, _ in batch for d in ds]
                    batch_toks = sum(t for _, _, t, _ in batch)
                    batch_w_toks = sum(wt for _, _, _, wt in batch)

                    if step <= warmup_steps and warmup_steps > 0:
                        cur_lr = lr * (step / float(warmup_steps))
                    else:
                        prog = (step - warmup_steps) / max(1, total_steps - warmup_steps)
                        cur_lr = lr * (0.1 + 0.45 * (1.0 + math.cos(math.pi * min(1.0, prog))))

                    # Pipeline forward_backward + optim_step together in one Tinker clock cycle
                    fb_fut = tc.forward_backward(datums, "cross_entropy")
                    opt_fut = tc.optim_step(
                        types.AdamParams(learning_rate=cur_lr, beta1=0.9, beta2=0.95, weight_decay=0.01)
                    )
                    fb = fb_fut.result()
                    opt_fut.result()

                    metrics = dict(fb.metrics or {})
                    loss_sum = float(metrics.get("loss:sum", 0.0))
                    loss_mean = float(metrics["loss:mean"]) if "loss:mean" in metrics else (loss_sum / max(1.0, batch_w_toks))

                    rec = {
                        "step": step,
                        "total_steps": total_steps,
                        "epoch": ep,
                        "lr": cur_lr,
                        "batch_examples": len(batch),
                        "batch_tokens": batch_toks,
                        "loss_mean": round(loss_mean, 5),
                        "loss_sum": round(loss_sum, 3),
                        "step_s": round(time.monotonic() - st_t0, 2),
                    }
                    log_fh.write(json.dumps(rec) + "\n")
                    log_fh.flush()
                    print(
                        f"[sft] ep {ep}/{epochs} step {step:3d}/{total_steps} "
                        f"lr={cur_lr:.2e} loss={loss_mean:.4f} toks={batch_toks:5d} t={rec['step_s']:.1f}s",
                        flush=True,
                    )

                    if save_every > 0 and step % save_every == 0 and step < total_steps:
                        rec_saved = tc.save_state(name=f"{ckpt_prefix}-rec-{step:04d}").result()
                        print(f"[sft] saved recovery state: {rec_saved.path}", flush=True)
                        save_progress(rec_saved.path)
                        if retain_snapshots:
                            sampler=tc.save_weights_for_sampler(name=f'{ckpt_prefix}-step{step}-sampler').result()
                            with (output_dir/'snapshots.jsonl').open('a') as handle:
                                handle.write(json.dumps({'step':step,'training_checkpoint':rec_saved.path,
                                    'sampler_checkpoint':sampler.path})+'\n')

        train_ckpt = tc.save_state(name=f"{ckpt_prefix}-state").result()
        save_progress(train_ckpt.path)
        sampler_ckpt = tc.save_weights_for_sampler(name=f"{ckpt_prefix}-sampler").result()

        meta = {
            "model": model,
            "lora_rank": lora_rank,
            "effort": effort,
            "epochs": epochs,
            "batch_size": batch_size,
            "lr": lr,
            "total_steps": step,
            "train_examples": len(prepared),
            "train_sha256": _file_hash(train_path),
            "init_checkpoint": parent_checkpoint,
            "elapsed_s": round(time.monotonic() - t0, 1),
            "training_checkpoint": train_ckpt.path,
            "sampler_checkpoint": sampler_ckpt.path,
        }
        _write_checkpoint(final_file, meta)
        recovery_file.unlink(missing_ok=True)
        completed = True
        print("\n=== SFT COMPLETE ===", flush=True)
        print(json.dumps(meta, indent=2), flush=True)
        return meta
    finally:
        try:
            sc.close("success" if completed else "errored", "web-deminify-sft").result()
        except Exception:
            pass


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--train", type=Path, default=DEFAULT_TRAIN)
    ap.add_argument("--output-dir", type=Path, default=ROOT / "runs" / "sft-v2")
    ap.add_argument("--lora-rank", type=int, default=32)
    ap.add_argument("--epochs", type=int, default=2)
    ap.add_argument("--batch-size", type=int, default=16)
    ap.add_argument("--lr", type=float, default=1.5e-4)
    ap.add_argument("--warmup-steps", type=int, default=6)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-ctx", type=int, default=65536)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--ckpt-prefix", default="web-deminify-sft-v2")
    ap.add_argument("--save-every", type=int, default=30)
    ap.add_argument("--max-batch-tokens", type=int, default=180000)
    ap.add_argument("--init-checkpoint", default="", help="Optional Tinker training state URI for continual SFT")
    ap.add_argument("--resume", action="store_true", help="Resume from recovery.json in --output-dir.")
    ap.add_argument("--retain-snapshots", action="store_true", help="Keep saved states and samplers for development-set selection")
    args = ap.parse_args()

    train_sft(
        train_path=args.train,
        output_dir=args.output_dir,
        model=args.model,
        lora_rank=args.lora_rank,
        epochs=args.epochs,
        batch_size=args.batch_size,
        lr=args.lr,
        warmup_steps=args.warmup_steps,
        effort=args.effort,
        max_ctx=args.max_ctx,
        seed=args.seed,
        ckpt_prefix=args.ckpt_prefix,
        save_every=args.save_every,
        max_batch_tokens=args.max_batch_tokens,
        init_checkpoint=args.init_checkpoint,
        resume=args.resume,
        retain_snapshots=args.retain_snapshots,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
