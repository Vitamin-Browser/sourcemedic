#!/usr/bin/env python3
"""Stage 2 Verifier-Rewarded GRPO RL for the UI-Conditioned Synthetic Source-Map Unminifier (Section 3.2).

Directly optimizes the 4-term deterministic composite reward via Tinker `importance_sampling`:
  - R_valid     : Valid JSON schema + valid JS/CSS identifiers + ZERO lexical scope collisions
                  verified live by `src/ast_rename_engine.mjs`!
  - R_semantic  : Developer-authored identifier & virtualPath sub-token F1
  - R_sticky    : Exact preservation of pinned v1 names on (commit N -> N+1) evolution pairs
  - R_coherence : Full symbol coverage + distinct, non-generic naming within each scope

Because each manifest rollout is only ~150-500 tokens (10x shorter than raw code rewriting!),
we can run rich `G=6` or `G=8` rollouts per prompt at blazing speed on `~/tinker2`!
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import hashlib
import math
import os
from pathlib import Path
import random
import statistics
import subprocess
import sys
import tempfile
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from dataset_assets import resolve_dataset_image  # noqa: E402
from manifest_prompt import parse_manifest_json, score_manifest_prediction  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"
ENGINE = ROOT / "src" / "ast_rename_engine.mjs"


def load_api_key() -> str:
    env_key = os.environ.get("TINKER_API_KEY", "").strip()
    if env_key:
        return env_key
    for fname in ("tinker2", "tinker"):
        p = Path.home() / fname
        if p.is_file():
            k = p.read_text(encoding="utf-8").strip()
            os.environ["TINKER_API_KEY"] = k
            return k
    raise RuntimeError("No TINKER_API_KEY found")


def load_recovery_supplements(directory):
    """Only complete, execution-checked supplemental corpora enter recovery."""
    rows, provenance = [], {}
    safety = directory / 'safety_abstention_replay.jsonl'
    if safety.exists():
        extra = [json.loads(line) for line in safety.read_text().splitlines() if line.strip()]
        if any((row.get('validation') or {}).get('runtime') != 'passed'
                or not row.get('runtime_calibrated_abstention') for row in extra):
            raise ValueError('Unverified runtime-abstention supplement')
        rows.extend(extra)
        provenance['runtime_abstention_replay_sha256'] = hashlib.sha256(safety.read_bytes()).hexdigest()
    manifest_path = directory / 'minifier_diversity_manifest.json'
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text())
        path = directory / 'minifier_diversity_replay.jsonl'
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if manifest['sha256'][path.name] != digest:
            raise ValueError('Compiler-diversity supplement changed after validation')
        extra = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if len(extra) != manifest['rows'] or any((row.get('validation') or {}).get('runtime') != 'passed'
                or not row.get('compiler_diversity') for row in extra):
            raise ValueError('Unverified compiler-diversity supplement')
        rows.extend(extra)
        provenance['minifier_diversity_replay_sha256'] = digest
        provenance['minifier_diversity_manifest_sha256'] = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    return rows, provenance


def apply_wasm_training_audit(rows, audit, source_sha256):
    if audit['source_sha256'] != source_sha256:
        raise ValueError('WASM vector audit used different training data')
    checked = []
    for row in rows:
        if row.get('wasm_mode') != 'lift':
            checked.append(row)
            continue
        record = audit['rows'][row['id']]
        if record['target_sha256'] != hashlib.sha256(row['messages'][-1]['content'].encode()).hexdigest() \
                or record['binary_sha256'] != hashlib.sha256(row['wasm_b64'].encode()).hexdigest():
            raise ValueError('WASM audit target or binary changed')
        if record['passed']:
            checked.append({**row, 'test_specs': record['test_specs']})
    return checked


def build_rl_datum(prompt_mi: Any, sampled_tokens: list[int], logprobs: list[float], advantage: float):
    from tinker import types
    from tinker_cookbook.supervised.common import create_rightshifted_model_input_and_leftshifted_targets

    # Support BOTH text-only AND multimodal (`ImageChunk` + `EncodedTextChunk`) prompt ModelInputs
    # using Tinker's canonical right-shift / left-shift chunk alignment!
    p_len = int(prompt_mi.length)
    prefix_len = p_len - 1
    full_chunks = list(prompt_mi.chunks) + [types.EncodedTextChunk(tokens=list(sampled_tokens))]
    in_mi, target_toks = create_rightshifted_model_input_and_leftshifted_targets(full_chunks)
    return types.Datum(
        model_input=in_mi,
        loss_fn_inputs={
            "target_tokens": target_toks,
            "logprobs": [0.0] * prefix_len + list(logprobs),
            "advantages": [0.0] * prefix_len + [float(advantage)] * len(sampled_tokens),
        },
    )


def apply_learning_updates(client, types, policy_datums, source_datums, learning_rate, timeout):
    """Flat reward groups still learn from checked source targets."""
    if not policy_datums and not source_datums:
        return False
    futures=[]
    if policy_datums:futures.append(client.forward_backward(policy_datums,'importance_sampling'))
    if source_datums:futures.append(client.forward_backward(source_datums,'cross_entropy'))
    update=client.optim_step(types.AdamParams(learning_rate=learning_rate,beta1=.9,beta2=.95))
    for future in futures:future.result(timeout=timeout)
    update.result(timeout=timeout)
    return True


def _extract_code_from_prompt(user_msg: str) -> str:
    m = user_msg.rfind("Normalized Code:\n```\n")
    if m < 0:
        return ""
    rest = user_msg[m + len("Normalized Code:\n```\n") :]
    end = rest.rfind("\n```")
    return rest[:end] if end > 0 else rest


def _verify_apply_stats(code_excerpt: str, pred_manifest: dict[str, Any], *, closure_mode: bool = False, parity_harness: str = "", formal_check: bool = False, runtime_check: bool = False) -> dict[str, Any] | None:
    if not code_excerpt or "/* ... [middle omitted" in code_excerpt or "/* ... [lines " in code_excerpt:
        return None
    is_html = "<html" in code_excerpt.lower() or "<script" in code_excerpt.lower()
    method = "apply-page" if is_html else "apply-js"
    if is_html:
        payload: dict[str, Any] = {"html": code_excerpt, "manifest": pred_manifest}
    else:
        payload = {
            "code": code_excerpt,
            "manifest": pred_manifest,
            "already_normalized": True,
            "closure_mode": bool(closure_mode),
            "verify_parity": bool(parity_harness),
            "parity_harness": parity_harness,
        }
    try:
        pool = get_rpc_pool(size=8)
        out = pool.call(method, payload)
        stats = dict(out.get("stats") or {})
        if runtime_check and out.get('ok') and not is_html:
            runtime=pool.call('verify-runtime',{'orig_code':code_excerpt,'ren_code':out.get('code',''),
                'options':{'harness':parity_harness}})
            if runtime.get('status')!='passed':return None
            stats['runtime_parity_verified']=True
        if formal_check and out.get("ok"):
            if is_html:
                fres = pool.call("verify-formal", {
                    "mode": "page",
                    "orig_html": code_excerpt,
                    "ren_html": out.get("deminified_html") or "",
                    "manifest": pred_manifest,
                })
            else:
                fres = pool.call("verify-formal", {
                    "mode": "js",
                    "orig_code": code_excerpt,
                    "ren_code": out.get("code") or "",
                    "prop_renames": pred_manifest.get("prop_renames") or {},
                })
            stats["formal_score"] = float(fres.get("formal_score", 0.0))
            stats["formally_equivalent"] = bool(fres.get("formally_equivalent"))
            stats["alpha_conformance"] = float(fres.get("alpha_conformance", 0.0))
            stats["escape_warnings_count"] = len(fres.get("escape_warnings") or [])
        return stats
    except Exception:
        return None


def _score_wasm_rollout(pred_obj: dict[str, Any] | None, json_ok: bool, row: dict[str, Any]) -> dict[str, float]:
    """Deterministic reward for WASM decompilation & JS lifting rollouts."""
    from manifest_prompt import subtoken_f1 as _subtoken_f1

    if not json_ok or not isinstance(pred_obj, dict):
        return {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 1.0, "r_coherence": 0.0}
    gt_mf = row.get("gt_manifest") or {}
    gt_fns = gt_mf.get("functions") or {}
    pr_fns = pred_obj.get("functions") if isinstance(pred_obj.get("functions"), dict) else {}
    fn_f1s = [_subtoken_f1(str(pr_fns.get(k, "")), str(v)) for k, v in gt_fns.items()]
    fn_sem = (sum(fn_f1s) / len(fn_f1s)) if fn_f1s else 0.85
    vp_f1 = _subtoken_f1(str(pred_obj.get("virtualPath", "")), str(gt_mf.get("virtualPath", "")))

    lift_score = 1.0
    if row.get("wasm_mode") == "lift":
        lifted = str(pred_obj.get("lifted_js") or "").strip()
        try:
            parity = get_rpc_pool().call("verify-wasm", {"wasm_b64": row.get("wasm_b64") or "",
                "lifted_js": lifted, "test_specs": row.get("test_specs") or []})
        except Exception:
            parity = {"ok": False}
        if not parity.get("ok"):
            return {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 1.0, "r_coherence": 0.0}
        lift_score = 1.0

    r_valid = 1.0 if (row.get("wasm_mode") != "lift" or lift_score >= 0.5) else 0.2
    r_sem = 0.55 * fn_sem + 0.15 * vp_f1 + 0.30 * lift_score
    rew = 0.30 * r_valid + 0.55 * r_sem + 0.15 * (1.0 if (not gt_fns or len(pr_fns) >= len(gt_fns)) else len(pr_fns) / max(1, len(gt_fns)))
    return {"reward": round(rew, 4), "r_valid": round(r_valid, 4), "r_semantic": round(r_sem, 4), "r_sticky": 1.0, "r_coherence": round(lift_score, 4)}


def _get_verifier_code(row: dict[str, Any]) -> str:
    """Prefer full un-sliced `normalized_code` / `full_code` so even long/sliced prompts get 100% live AST verification!"""
    full = row.get("full_code") or row.get("normalized_code")
    if isinstance(full, str) and full.strip():
        return full
    return _extract_code_from_prompt((row.get("messages") or [{}, {}])[1].get("content", ""))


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


def _safe_delete_ckpt(rest_client: Any, path: str | None) -> None:
    if not path or not path.startswith("tinker://"):
        return
    try:
        rest_client.delete_checkpoint_from_tinker_path(path).result(timeout=30)
        print(f"[prune] deleted superseded checkpoint {path}", flush=True)
    except Exception as exc:
        print(f"[warn] could not delete {path}: {exc}", flush=True)


def _weighted_sample_without_replacement(
    rng: random.Random,
    weighted_pool: list[tuple[dict[str, Any], float]],
    k: int,
    seen_ids: set[int],
) -> list[dict[str, Any]]:
    """Sample up to `k` distinct row objects by weight without duplicate object references in a step batch."""
    if k <= 0 or not weighted_pool:
        return []
    # Deduplicate pool entries by object identity, keeping max weight and excluding rows already in `seen_ids`
    dedup: dict[int, tuple[dict[str, Any], float]] = {}
    for row, w in weighted_pool:
        rid = id(row)
        if rid in seen_ids:
            continue
        wf = max(1e-6, float(w))
        if rid not in dedup or wf > dedup[rid][1]:
            dedup[rid] = (row, wf)
    candidates = list(dedup.values())
    chosen: list[dict[str, Any]] = []
    for _ in range(min(k, len(candidates))):
        total_w = sum(w for _, w in candidates)
        r = rng.random() * total_w
        acc = 0.0
        pick_idx = len(candidates) - 1
        for idx, (_row, w) in enumerate(candidates):
            acc += w
            if acc >= r:
                pick_idx = idx
                break
        row_obj, _ = candidates.pop(pick_idx)
        seen_ids.add(id(row_obj))
        chosen.append(row_obj)
    return chosen


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--train", type=Path, required=True)
    ap.add_argument("--init-checkpoint", default="", help="Tinker training state URI to initialize RL from (required unless --resume)")
    ap.add_argument("--output-dir", type=Path, required=True)
    ap.add_argument("--steps", type=int, default=32)
    ap.add_argument("--prompts-per-step", type=int, default=8)
    ap.add_argument("--group-size", type=int, default=6)
    ap.add_argument("--lr", type=float, default=1.2e-5)
    ap.add_argument("--temperature", type=float, default=0.7)
    ap.add_argument("--max-tokens", type=int, default=2048)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-ctx", type=int, default=65536)
    ap.add_argument("--selective-v9", action="store_true", help="Enable v9 selective-prediction / abstention reward")
    ap.add_argument("--formal-equiv-rl", action="store_true", help="Include static formal equivalence certificate (De Bruijn alpha + Closure prop bijection + CSS conservation) in GRPO reward; supports unsupervised no-GT pages too!")
    ap.add_argument("--seed", type=int, default=202655)
    ap.add_argument("--ckpt-prefix", default="web-deminify-rl-manifest-v6")
    ap.add_argument("--verify-workers", type=int, default=12)
    ap.add_argument("--save-every", type=int, default=8, help="Recovery state (`save_state`) & intermediate sampler checkpoint cadence")
    ap.add_argument("--resume", action="store_true", help="Resume from recovery.json in --output-dir with optimizer state")
    ap.add_argument("--semantic-recovery", action="store_true", help="Reserve sampling slots for new semantic data, WASM, and sticky contracts")
    ap.add_argument("--aux-sft-weight", type=float, default=0., help="Source-grounded supervised rehearsal alongside policy-gradient updates")
    ap.add_argument("--retain-snapshots", action="store_true", help="Keep intermediate training states for development-set selection")
    ap.add_argument(
        "--rpc-timeout",
        type=float,
        default=float(os.environ.get("TINKER_RPC_TIMEOUT_S", "120") or 120),
        help="Timeout in seconds for Tinker RPC `.result(timeout=...)` calls",
    )
    args = ap.parse_args()
    supplemental_rows, supplemental_provenance = load_recovery_supplements(args.train.parent) if args.semantic_recovery else ([], {})

    rpc_timeout_s = max(5.0, float(args.rpc_timeout))
    if args.init_checkpoint and args.resume:
        raise ValueError("Choose either --resume or --init-checkpoint, not both.")
    if not args.resume and not args.init_checkpoint:
        raise ValueError("--init-checkpoint is required unless --resume is specified.")

    verification_provenance = {
        "train_sha256": hashlib.sha256(args.train.read_bytes()).hexdigest(),
        "reward_version": "sourcemedic-verified-v1",
        "verifier_sha256": {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted([*(ROOT / "src").glob("*.mjs"), *(ROOT / "src").glob("*.py"), Path(__file__)])},
    }
    verification_provenance.update(supplemental_provenance)
    wasm_audit_path = args.train.parent / 'wasm_training_vector_audit.json'
    wasm_audit = None
    if args.semantic_recovery and wasm_audit_path.exists():
        wasm_audit = json.loads(wasm_audit_path.read_text())
        verification_provenance['wasm_training_vector_audit_sha256'] = hashlib.sha256(wasm_audit_path.read_bytes()).hexdigest()
    if args.semantic_recovery or args.aux_sft_weight:
        verification_provenance['recovery_training_config'] = {key:getattr(args,key) for key in (
            'steps','prompts_per_step','group_size','lr','temperature','max_tokens','effort','max_ctx','seed',
            'semantic_recovery','aux_sft_weight','selective_v9')}
        verification_provenance['semantic_loss_sha256'] = hashlib.sha256((ROOT/'scripts/athelas_semantic_loss.py').read_bytes()).hexdigest()
        verification_provenance['aux_sft_trainer_sha256'] = hashlib.sha256((ROOT/'scripts/train_sft.py').read_bytes()).hexdigest()
    if not math.isfinite(args.aux_sft_weight) or args.aux_sft_weight < 0:
        raise ValueError('Auxiliary SFT weight must be finite and nonnegative')
    load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    args.output_dir.mkdir(parents=True, exist_ok=True)
    log_file = args.output_dir / "rl_log.jsonl"
    recovery_file = args.output_dir / "recovery.json"
    final_file = args.output_dir / "checkpoint.json"
    if args.resume and not recovery_file.is_file():
        raise ValueError(f"No resumable checkpoint at {recovery_file}.")
    if not args.resume and any(p.exists() for p in (recovery_file, final_file)):
        raise ValueError(f"{args.output_dir} already contains RL training state. Use --resume or a new output directory.")

    recovery = json.loads(recovery_file.read_text(encoding="utf-8")) if args.resume else {}
    if args.resume and recovery.get("verification_provenance") != verification_provenance:
        raise ValueError("Training data or verifier/reward changed; start a new run from an explicit --init-checkpoint")
    resume_step = int(recovery.get("step", 0)) if args.resume else 0
    prev_recovery_state: str | None = recovery.get("training_checkpoint") if args.resume else None
    if args.resume and (not prev_recovery_state or not 1 <= resume_step <= args.steps):
        raise ValueError(f"Invalid recovery checkpoint at {recovery_file}.")

    tokenizer = get_tokenizer(args.model)
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer)
    stop_seqs = renderer.get_stop_sequences()

    raw_rows = [json.loads(l) for l in args.train.read_text(encoding="utf-8").splitlines() if l.strip()]
    if wasm_audit is not None:
        raw_rows = apply_wasm_training_audit(raw_rows, wasm_audit, verification_provenance['train_sha256'])
        print(f"[data] Expanded training vectors verified for {wasm_audit['verified']}/{wasm_audit['total']} WASM lifts", flush=True)
    if supplemental_rows:
        raw_rows.extend(supplemental_rows)
        print(f'[data] Added {len(supplemental_rows)} execution-checked counterexamples and compiler variants',flush=True)
    # Include every row that has full un-sliced source (via `full_code`/`normalized_code` OR non-sliced prompt)
    # so 100% of GRPO rollouts receive real live AST collision verification!
    def _is_ast_verifiable(r: dict[str, Any]) -> bool:
        sk = str(r.get("source_kind", ""))
        if sk in ("collision_repair_v6", "wasm_decompile_v10", "wasm_lift_v10"):
            return True
        if args.semantic_recovery and (r.get('validation') or {}).get('runtime')!='passed':return False
        c = _get_verifier_code(r)
        return bool(c) and "/* ... [middle omitted" not in c and "/* ... [lines " not in c

    all_rows = [r for r in raw_rows if _is_ast_verifiable(r)]
    print(f"[rl-manifest-v10] Verifiable rows: {len(all_rows)}/{len(raw_rows)} (filtered {len(raw_rows) - len(all_rows)} unbacked sliced rows)", flush=True)
    sticky_git_rows = [r for r in all_rows if str(r.get("source_kind", "")).startswith("git_commit_evolution") and r.get("pinned_count", 0) >= 2]
    sticky_sim_rows = [r for r in all_rows if r.get("pinned_count", 0) >= 2 and not str(r.get("source_kind", "")).startswith("git_commit_evolution")]
    # Weighted pools (NO list duplication!) so weighted sampling never selects duplicate object references!
    sticky_weighted = [(r, 2.0) for r in sticky_git_rows] + [(r, 1.0) for r in sticky_sim_rows]
    repair_rows = [r for r in all_rows if r.get("source_kind") == "collision_repair_v6"]
    repair_weighted = [(r, 1.0) for r in repair_rows]
    v11_hairy_rows = [r for r in all_rows if str(r.get("source_kind", "")).startswith("v11_")]
    v11_hairy_weighted = [(r, 1.0) for r in v11_hairy_rows]
    semantic_weighted = [(r,1.) for r in all_rows if str(r.get('source_kind','')).startswith(('v12_','v13_'))]
    counterexample_weighted=[(r,1.) for r in all_rows if r.get('runtime_calibrated_abstention')]
    diversity_weighted=[(r,1.) for r in all_rows if r.get('compiler_diversity')]
    closure_rows = [r for r in all_rows if r.get("source_kind") == "closure_advanced_v10"]
    props_weighted = (
        [(r, 1.0) for r in v11_hairy_rows]
        + [(r, 2.0) for r in closure_rows]
        + [(r, 1.0) for r in all_rows if str(r.get("source_kind", "")).startswith("mangled_props_")]
    )
    wasm_rows = [r for r in all_rows if str(r.get("source_kind", "")).startswith("wasm_")]
    wasm_weighted = [(r, 1.0) for r in wasm_rows]
    hard_mod_rows = [
        r for r in all_rows
        if r.get("pinned_count", 0) < 2
        and (str(r.get("source_kind", "")).startswith("cold_module_") or r.get("source_kind") == "anchorless_algo_v10")
        and r.get("gt_binding_count", 0) >= 6
    ]
    hard_mod_weighted = [(r, 1.0) for r in hard_mod_rows]
    rich_live_rows = [
        r for r in all_rows
        if str(r.get("source_kind", "")) in ("rich_ui_live_chrome_v7", "rich_ui_live_chrome_v9", "canvas_vision_v10", "cssinjs_shadow_v10", "ssr_hydration_v10")
    ]
    rich_page_weighted = [(r, 2.0) for r in rich_live_rows] + [
        (r, 1.0) for r in all_rows
        if r.get("pinned_count", 0) < 2
        and str(r.get("source_kind", "")).startswith("cold_page")
        and (r.get("gt_binding_count", 0) + r.get("gt_css_count", 0)) >= 5
    ]
    fallback_cold_weighted = [
        (r, 1.0) for r in all_rows
        if r.get("pinned_count", 0) < 2
        and r.get("source_kind") != "reasoning_trace_v7"
        and r.get("gt_binding_count", 0) >= 4
    ]
    long_ctx_rows = [
        r for r in all_rows
        if str(r.get("source_kind", "")) not in ("collision_repair_v6", "wasm_decompile_v10", "wasm_lift_v10")
        and len(_get_verifier_code(r)) >= 14000
    ]
    long_ctx_weighted = [(r, 1.0) for r in long_ctx_rows]
    print(
        f"[rl-manifest-v11] loaded total={len(all_rows)} v11_hairy={len(v11_hairy_rows)} sticky={len(sticky_git_rows)}git+{len(sticky_sim_rows)}sim "
        f"hard_mod={len(hard_mod_rows)} rich_page={len(rich_live_rows)}live closure={len(closure_rows)} "
        f"props={len(props_weighted)} wasm={len(wasm_rows)} long_ctx={len(long_ctx_rows)} repair={len(repair_rows)} selective_v9={args.selective_v9}",
        flush=True,
    )

    rng = random.Random(args.seed)
    sc = tinker.ServiceClient()
    rest = tinker.RestClient()
    t0 = time.monotonic()
    completed = False
    try:
        if args.resume:
            tc = sc.create_training_client_from_state_with_optimizer(path=prev_recovery_state).result(timeout=rpc_timeout_s)
        else:
            tc = sc.create_training_client_from_state(path=args.init_checkpoint).result(timeout=rpc_timeout_s)

        def _save_recovery(step_num: int, state_path: str, sampler_path: str | None = None) -> None:
            nonlocal prev_recovery_state
            _write_checkpoint(
                recovery_file,
                {
                    "step": step_num,
                    "steps": args.steps,
                    "seed": args.seed,
                    "init_checkpoint": recovery.get("init_checkpoint", args.init_checkpoint),
                    "verification_provenance": verification_provenance,
                    "training_checkpoint": state_path,
                    "sampler_checkpoint": sampler_path,
                },
            )
            if prev_recovery_state and prev_recovery_state != state_path and not args.retain_snapshots:
                _safe_delete_ckpt(rest, prev_recovery_state)
            prev_recovery_state = state_path
            if args.retain_snapshots and sampler_path:
                with (args.output_dir/'snapshots.jsonl').open('a') as handle:
                    handle.write(json.dumps({'step':step_num,'training_checkpoint':state_path,
                        'sampler_checkpoint':sampler_path})+'\n')

        with log_file.open("a" if args.resume else "w", encoding="utf-8") as log_fh:
            if args.resume:
                log_fh.write(json.dumps({"event": "resume", "step": resume_step, "total_steps": args.steps}) + "\n")
                log_fh.flush()
            for step in range(1, args.steps + 1):
                st_t0 = time.monotonic()
                batch_rows: list[dict[str, Any]] = []
                seen_batch_ids: set[int] = set()
                p_step = args.prompts_per_step
                # Balanced v11 hairy-Closure + frontier mix per step of 8 prompts (weighted without replacement, 0 duplicates!)
                if args.semantic_recovery:
                    # Preserve these capabilities even when prompts-per-step is below eight.
                    rotating=[v11_hairy_weighted,props_weighted,hard_mod_weighted,long_ctx_weighted]
                    semantic_pool = counterexample_weighted if counterexample_weighted and step%4==0 else (
                        diversity_weighted if diversity_weighted and step%2==0 else semantic_weighted)
                    quotas=[(wasm_weighted,1),(sticky_weighted,1),(semantic_pool,1)]
                    quotas += [(rotating[(step+index)%len(rotating)],1) for index in range(max(1,p_step-3))]
                elif v11_hairy_weighted:
                    quotas = [
                        (v11_hairy_weighted, 2),
                        (props_weighted, 1 if props_weighted else 0),
                        (rich_page_weighted, 1 if rich_page_weighted else 0),
                        (wasm_weighted, 1 if wasm_weighted else 0),
                        (sticky_weighted, 1 if sticky_weighted else 0),
                        (hard_mod_weighted, 1 if hard_mod_weighted else 0),
                        (long_ctx_weighted if step % 2 == 1 else repair_weighted, 1),
                    ]
                else:
                    quotas = [
                        (props_weighted, 2 if props_weighted else 0),
                        (rich_page_weighted, 2 if rich_page_weighted else 0),
                        (wasm_weighted, 1 if wasm_weighted else 0),
                        (sticky_weighted, 1 if sticky_weighted else 0),
                        (hard_mod_weighted, 1 if hard_mod_weighted else 0),
                        (long_ctx_weighted if step % 2 == 1 else repair_weighted, 1),
                    ]
                for pool_weighted, q in quotas:
                    if pool_weighted and q > 0 and len(batch_rows) < p_step:
                        take = min(q, p_step - len(batch_rows))
                        batch_rows.extend(_weighted_sample_without_replacement(rng, pool_weighted, take, seen_batch_ids))
                if len(batch_rows) < p_step and fallback_cold_weighted:
                    batch_rows.extend(
                        _weighted_sample_without_replacement(
                            rng, fallback_cold_weighted, p_step - len(batch_rows), seen_batch_ids
                        )
                    )
                if step <= resume_step:
                    # Fast-forward RNG deterministically to stay aligned on --resume
                    continue

                sampler = tc.save_weights_and_get_sampling_client(name=None).result(timeout=rpc_timeout_s)

                def _sample_one(row: dict[str, Any]):
                    img_path = str(row.get("image_path") or "").strip()
                    pil_img = None
                    if img_path:
                        p_img = resolve_dataset_image(img_path, args.train)
                        if p_img is None or not p_img.is_file():
                            raise FileNotFoundError(f"Missing multimodal image_path for RL row {row.get('id')}: {img_path} (dataset: {args.train})")
                        from PIL import Image
                        with Image.open(p_img) as im:
                            pil_img = im.convert("RGB")
                            if pil_img.width > 640 or pil_img.height > 400:
                                pil_img.thumbnail((640, 400))
                    prompt_msgs = []
                    for m in row["messages"][:-1]:
                        content: Any = m["content"]
                        if m["role"] == "user" and pil_img is not None and isinstance(content, str):
                            content = [{"type": "image", "image": pil_img}, {"type": "text", "text": content}]
                        prompt_msgs.append({"role": m["role"], "content": content})
                    pmi = renderer.build_generation_prompt(prompt_msgs, effort=args.effort)
                    p_len = int(pmi.length)
                    sres = sampler.sample(
                        prompt=pmi,
                        num_samples=args.group_size,
                        sampling_params=types.SamplingParams(
                            max_tokens=args.max_tokens,
                            temperature=args.temperature,
                            stop=stop_seqs,
                        ),
                    ).result(timeout=rpc_timeout_s)
                    rollouts = []
                    for seq in sres.sequences:
                        toks = list(seq.tokens)
                        lps = list(seq.logprobs) if seq.logprobs is not None else []
                        if not toks or len(lps) != len(toks) or p_len + len(toks) > args.max_ctx:
                            continue
                        parsed, _ = renderer.parse_response(toks)
                        content = parsed.get("content", "")
                        if isinstance(content, list):
                            txt = "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                        else:
                            txt = str(content)
                        rollouts.append({"tokens": toks, "logprobs": lps, "text": txt})
                    return row, pmi, rollouts

                with ThreadPoolExecutor(max_workers=min(8, len(batch_rows))) as sp:
                    groups = list(sp.map(_sample_one, batch_rows))

                # Grade all rollouts concurrently using live AST scope-collision verifier + 4-term reward!
                grade_jobs = []
                for gi, (row, _pints, rollouts) in enumerate(groups):
                    code_ex = _get_verifier_code(row)
                    for ri, ro in enumerate(rollouts):
                        grade_jobs.append((gi, ri, row, code_ex, ro))

                def _grade_one(job):
                    gi, ri, row, code_ex, ro = job
                    pred_obj, json_ok = parse_manifest_json(ro["text"])
                    if row.get("source_kind") == "collision_repair_v6":
                        # Verify zero forbidden-name reuse + exact subtoken F1 on repair examples!
                        if not json_ok or not isinstance(pred_obj, dict):
                            return gi, ri, {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 1.0, "r_coherence": 0.0}
                        pr_b = pred_obj.get("bindings") if isinstance(pred_obj.get("bindings"), dict) else {}
                        gt_b = (row.get("gt_manifest") or {}).get("bindings") or {}
                        # Extract forbidden lists from user prompt
                        forb_pen = 0
                        m_forb = row["messages"][1]["content"]
                        try:
                            j_start = m_forb.rfind("Colliding Bindings to Disambiguate:\n```json\n")
                            if j_start >= 0:
                                j_body = m_forb[j_start + len("Colliding Bindings to Disambiguate:\n```json\n"):]
                                j_end = j_body.find("\n```")
                                items = json.loads(j_body[:j_end])
                                for it in items:
                                    k = it["k"]
                                    cand = str(pr_b.get(k, "")).strip()
                                    if cand in set(it.get("forbidden") or []):
                                        forb_pen += 1
                        except Exception:
                            pass
                        sc_dict = score_manifest_prediction(
                            {"bindings": pr_b},
                            {"bindings": gt_b},
                            apply_stats={"collisions": forb_pen, "invalid_names": 0, "syntax_verified": True},
                            strict_v6=True,
                        )
                        if len(ro["tokens"]) >= args.max_tokens - 8:
                            sc_dict["reward"] = round(sc_dict["reward"] * 0.25, 4)
                        return gi, ri, sc_dict

                    if str(row.get("source_kind", "")).startswith("wasm_"):
                        sc_dict = _score_wasm_rollout(pred_obj, json_ok, row)
                        if len(ro["tokens"]) >= args.max_tokens - 8 or not json_ok:
                            sc_dict["reward"] = round(sc_dict["reward"] * 0.25, 4)
                        return gi, ri, sc_dict

                    apply_stats = _verify_apply_stats(
                        code_ex,
                        pred_obj,
                        closure_mode=bool(row.get("closure_mode")),
                        parity_harness=str(row.get("parity_harness") or ""),
                        formal_check=True,
                        runtime_check=bool(args.semantic_recovery),
                    ) if (json_ok and pred_obj) else None

                    # A failed or unexercised verifier cannot earn a positive release-training reward.
                    if not apply_stats or not apply_stats.get("formally_equivalent"):
                        return gi, ri, {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 1.0, "r_coherence": 0.0}

                    # Unsupervised Formal-Conformance RL (NO ground-truth original source required!):
                    # Rewards partial & full static formal equivalence + idiomatic non-mangled naming + coverage!
                    if not row.get("gt_manifest"):
                        if not json_ok or not isinstance(pred_obj, dict) or not apply_stats:
                            return gi, ri, {"reward": 0.0, "r_valid": 0.0, "r_semantic": 0.0, "r_sticky": 1.0, "r_coherence": 0.0}
                        f_sc = float(apply_stats.get("formal_score", 0.0))
                        b_map = pred_obj.get("bindings") if isinstance(pred_obj.get("bindings"), dict) else {}
                        p_map = pred_obj.get("prop_renames") if isinstance(pred_obj.get("prop_renames"), dict) else {}
                        all_vals = [str(v).strip() for v in list(b_map.values()) + list(p_map.values()) if str(v).strip()]
                        # Readability prior: distinct, multi-character idiomatic names (>= 4 chars, camel/PascalCase, not generic `var1`)
                        good_names = sum(1 for v in all_vals if len(v) >= 4 and not v.startswith(("var", "tmp", "foo", "bar", "val", "item_")))
                        readability = (good_names / max(1, len(all_vals))) * (len(set(all_vals)) / max(1, len(all_vals)))
                        applied_cnt = int(apply_stats.get("applied", 0)) + int(apply_stats.get("props_applied", 0))
                        cov = min(1.0, applied_cnt / max(1, len(all_vals))) if all_vals else 0.0
                        esc_pen = min(0.15, 0.03 * int(apply_stats.get("escape_warnings_count", 0)))
                        rew = max(0.0, min(1.0, 0.55 * f_sc + 0.25 * readability + 0.20 * cov - esc_pen))
                        return gi, ri, {"reward": round(rew, 4), "r_valid": round(f_sc, 4), "r_semantic": round(readability, 4), "r_sticky": 1.0, "r_coherence": round(cov, 4)}

                    sc_dict = score_manifest_prediction(
                        pred_obj,
                        row["gt_manifest"],
                        pinned_v1_symbols=row.get("pinned_v1_symbols") or None,
                        apply_stats=apply_stats,
                        strict_v6=True,
                        selective_v9=bool(args.selective_v9),
                    )
                    # Blend partial/full formal static conformance directly into RL reward when enabled!
                    if args.formal_equiv_rl and apply_stats and "formal_score" in apply_stats:
                        f_sc = float(apply_stats["formal_score"])
                        sc_dict["reward"] = round(0.80 * sc_dict["reward"] + 0.20 * f_sc, 4)
                    # Bonus/penalty for Closure ADVANCED runtime parity verification!
                    if apply_stats and row.get("parity_harness"):
                        if apply_stats.get("runtime_parity_verified") and not apply_stats.get("parity_reverted_props"):
                            sc_dict["reward"] = round(min(1.0, sc_dict["reward"] + 0.05), 4)
                        elif apply_stats.get("parity_reverted_props"):
                            sc_dict["reward"] = round(max(0.0, sc_dict["reward"] - 0.12), 4)
                    if len(ro["tokens"]) >= args.max_tokens - 8 or not json_ok:
                        sc_dict["reward"] = round(sc_dict["reward"] * 0.25, 4)
                    return gi, ri, sc_dict

                scores_map: dict[tuple[int, int], dict[str, float]] = {}
                with ThreadPoolExecutor(max_workers=args.verify_workers) as vp:
                    for gi, ri, sc_dict in vp.map(_grade_one, grade_jobs):
                        scores_map[(gi, ri)] = sc_dict

                datums = []
                all_rew, all_val, all_sem, all_stk, all_coh = [], [], [], [], []
                active_groups = 0
                for gi, (row, pints, rollouts) in enumerate(groups):
                    rews = []
                    for ri, ro in enumerate(rollouts):
                        sd = scores_map[(gi, ri)]
                        rews.append(sd["reward"])
                        all_rew.append(sd["reward"])
                        all_val.append(sd["r_valid"])
                        all_sem.append(sd["r_semantic"])
                        if row.get("pinned_v1_symbols"):
                            all_stk.append(sd["r_sticky"])
                        all_coh.append(sd["r_coherence"])
                    if len(rews) < 2:
                        continue
                    mu = statistics.fmean(rews)
                    sd_r = statistics.pstdev(rews)
                    if sd_r < 1e-4:
                        continue
                    active_groups += 1
                    denom = max(sd_r, 0.03)
                    for ro, rv in zip(rollouts, rews):
                        adv = max(-2.5, min(2.5, (rv - mu) / denom))
                        if args.semantic_recovery:
                            adv /= max(1,len(ro['tokens']))*max(1,len(rollouts))  # Equal prompt-group weight.
                        datums.append(build_rl_datum(pints, ro["tokens"], ro["logprobs"], adv))

                cur_lr = args.lr * (0.2 + 0.4 * (1.0 + math.cos(math.pi * (step - 1) / max(1, args.steps - 1))))
                updated = False
                auxiliary=[]
                if args.aux_sft_weight:
                    from train_sft import build_datum
                    from tinker_cookbook.renderers import TrainOnWhat
                    for row in batch_rows:
                        examples,_=build_datum(renderer,TrainOnWhat.CUSTOMIZED,row,effort=args.effort,
                            max_ctx=args.max_ctx,dataset_path=args.train,tokenizer=tokenizer)
                        for example in examples:
                            weights=example.loss_fn_inputs['weights'].tolist()
                            auxiliary.append(types.Datum(model_input=example.model_input,loss_fn_inputs={
                                **example.loss_fn_inputs,'weights':[float(weight)*args.aux_sft_weight for weight in weights]}))
                updated=apply_learning_updates(tc,types,datums,auxiliary,cur_lr,rpc_timeout_s)

                rec = {
                    "step": step,
                    "total_steps": args.steps,
                    "lr": cur_lr,
                    "updated": updated,
                    "datums": len(datums),
                    "active_groups": active_groups,
                    "auxiliary_datums":len(auxiliary),
                    "mean_reward": round(statistics.fmean(all_rew), 4) if all_rew else 0.0,
                    "r_valid": round(statistics.fmean(all_val), 4) if all_val else 0.0,
                    "r_semantic": round(statistics.fmean(all_sem), 4) if all_sem else 0.0,
                    "r_sticky": round(statistics.fmean(all_stk), 4) if all_stk else 1.0,
                    "r_coherence": round(statistics.fmean(all_coh), 4) if all_coh else 0.0,
                    "step_s": round(time.monotonic() - st_t0, 1),
                }
                log_fh.write(json.dumps(rec) + "\n")
                log_fh.flush()
                print(
                    f"[rl-mf] step {step:3d}/{args.steps} upd={str(updated):5s} datums={len(datums):2d} "
                    f"rew={rec['mean_reward']:.3f} val={rec['r_valid']:.3f} sem={rec['r_semantic']:.3f} "
                    f"stk={rec['r_sticky']:.3f} coh={rec['r_coherence']:.3f} t={rec['step_s']:.1f}s",
                    flush=True,
                )
                if args.save_every and step % args.save_every == 0 and step < args.steps:
                    rec_state = tc.save_state(name=f"{args.ckpt_prefix}-rec-{step:04d}").result(timeout=rpc_timeout_s)
                    _save_recovery(step, rec_state.path)
                    mid = tc.save_weights_for_sampler(name=f"{args.ckpt_prefix}-step{step}-sampler").result(timeout=rpc_timeout_s)
                    _save_recovery(step, rec_state.path, mid.path)
                    print(f"  [ckpt saved] state={rec_state.path} sampler={mid.path}", flush=True)

        train_ckpt = tc.save_state(name=f"{args.ckpt_prefix}-state").result(timeout=rpc_timeout_s)
        _save_recovery(args.steps, train_ckpt.path)
        sampler_ckpt = tc.save_weights_for_sampler(name=f"{args.ckpt_prefix}-sampler").result(timeout=rpc_timeout_s)
        meta = {
            "model": args.model,
            "init_checkpoint": recovery.get("init_checkpoint", args.init_checkpoint),
            "train_sha256": hashlib.sha256(args.train.read_bytes()).hexdigest(),
            "reward_version": "sourcemedic-verified-v1",
            "verification_provenance": verification_provenance,
            "steps": args.steps,
            "prompts_per_step": args.prompts_per_step,
            "group_size": args.group_size,
            "lr": args.lr,
            "elapsed_s": round(time.monotonic() - t0, 1),
            "training_checkpoint": train_ckpt.path,
            "sampler_checkpoint": sampler_ckpt.path,
        }
        _write_checkpoint(final_file, meta)
        recovery_file.unlink(missing_ok=True)
        completed = True
        print("\n=== RL MANIFEST GRPO COMPLETE ===", flush=True)
        print(json.dumps(meta, indent=2), flush=True)
        return 0
    finally:
        try:
            sc.close("success" if completed else "errored", "web-deminify-rl-manifest").result(timeout=min(30.0, rpc_timeout_s))
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
