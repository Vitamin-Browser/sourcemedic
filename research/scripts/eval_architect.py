#!/usr/bin/env python3
"""Evaluate deterministic baseline or any Tinker checkpoint on `.local/sourcemedic-architect-v1/eval_architect.jsonl`.

Uses `service/src/module_architect.mjs` prompts verbatim and grades every rollout via
`research/scripts/architect_grader.mjs`.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import copy
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
from guided_inference import extract_rendered_text  # noqa: E402
from train_cluster_sft import DEFAULT_MODEL, load_api_key  # noqa: E402


def grade_batch(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    payload = "\n".join(json.dumps(it, ensure_ascii=False) for it in items) + "\n"
    proc = subprocess.run(
        ["node", str(REPO_ROOT / "research" / "scripts" / "architect_grader.mjs")],
        input=payload,
        text=True,
        capture_output=True,
        check=True,
        timeout=120,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


_EXT_RE = re.compile(r"\.(?:m?js|cjs|jsx|tsx?)$", re.IGNORECASE)
_VALID_TARGET_EXT_RE = re.compile(r"^\.(?:m?js|cjs|jsx|tsx?)$", re.IGNORECASE)


def effective_max_tokens(row: dict[str, Any], cli_max_tokens: int) -> int:
    """Match production `module_architect.mjs` dynamic budget when `--max-tokens 0`."""
    if cli_max_tokens > 0:
        return int(cli_max_tokens)
    if row.get("task") == "subsystem_stage_a":
        return 1600
    non_lib = [m for m in (row.get("pre_modules") or []) if isinstance(m, dict) and not m.get("library")]
    return min(6144, max(3600, len(non_lib) * 115 + 700))


def _parse_json_loose_py(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        return copy.deepcopy(raw)
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
        s = re.sub(r"\s*```\s*$", "", s)
    try:
        obj = json.loads(s)
        return obj if isinstance(obj, dict) else None
    except Exception:
        pass
    lo = s.find("{")
    hi = s.rfind("}")
    if lo >= 0 and hi > lo:
        try:
            obj = json.loads(s[lo : hi + 1])
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None
    return None


def normalize_plan_for_runtime_effective(raw_plan: Any, row: dict[str, Any]) -> Any:
    """Apply production `applyArchitectPlan` extension sanitization & 1-group-split normalization."""
    if row.get("task") == "subsystem_stage_a":
        return raw_plan
    plan = _parse_json_loose_py(raw_plan)
    if not isinstance(plan, dict) or not isinstance(plan.get("rename"), dict):
        return raw_plan

    raw_ext = str(row.get("ext") or ".js").strip().lower()
    target_ext = raw_ext if _VALID_TARGET_EXT_RE.match(raw_ext) else ".js"

    def _fix_ext(p: Any) -> Any:
        if not isinstance(p, str):
            return p
        s = p.strip()
        if not s or ".." in s:
            return p
        if _EXT_RE.search(s):
            return _EXT_RE.sub(target_ext, s)
        return s + target_ext

    rename = copy.deepcopy(plan["rename"])
    for mid, info in list(rename.items()):
        if isinstance(info, dict) and isinstance(info.get("path"), str) and info["path"].strip():
            info["path"] = _fix_ext(info["path"])

    new_splits: list[Any] = []
    if isinstance(plan.get("split"), list):
        for sp in plan["split"]:
            if isinstance(sp, dict) and isinstance(sp.get("mod_id"), str) and isinstance(sp.get("groups"), list):
                groups = sp["groups"]
                if len(groups) == 1:
                    grp = groups[0]
                    if isinstance(grp, dict) and isinstance(grp.get("path"), str) and grp["path"].strip():
                        if sp["mod_id"] not in rename:
                            entry: dict[str, Any] = {"path": _fix_ext(grp["path"])}
                            if isinstance(grp.get("summary"), str) and grp["summary"].strip():
                                entry["summary"] = grp["summary"].strip()
                            rename[sp["mod_id"]] = entry
                    continue
                sp_copy = copy.deepcopy(sp)
                for grp in sp_copy["groups"]:
                    if isinstance(grp, dict) and isinstance(grp.get("path"), str) and grp["path"].strip():
                        grp["path"] = _fix_ext(grp["path"])
                new_splits.append(sp_copy)
            else:
                new_splits.append(sp)
        plan["split"] = new_splits

    plan["rename"] = rename

    # Mirror runtime `normalizeArchitectPlan` path disambiguation across surviving `rename` and `split.groups`
    dropped_by_merge = {
        p[1] for p in (plan.get("merge") or [])
        if isinstance(p, list) and len(p) == 2 and isinstance(p[1], str)
    }
    valid_split_mods = {
        sp["mod_id"] for sp in (plan.get("split") or [])
        if isinstance(sp, dict) and isinstance(sp.get("mod_id"), str)
        and isinstance(sp.get("groups"), list) and len(sp["groups"]) >= 2
    }
    used_paths: set[str] = set()

    def _dedup_path(raw_p: str, tag: str) -> str:
        norm = raw_p.strip()
        if norm not in used_paths:
            used_paths.add(norm)
            return norm
        stem = norm[:-len(target_ext)] if norm.lower().endswith(target_ext) else norm
        clean_tag = re.sub(r"[^a-z0-9]+", "-", tag.lower()).strip("-")
        if clean_tag:
            cand = f"{stem}-{clean_tag}{target_ext}"
            if cand not in used_paths:
                used_paths.add(cand)
                return cand
        idx = 2
        while f"{stem}-{idx}{target_ext}" in used_paths:
            idx += 1
        cand = f"{stem}-{idx}{target_ext}"
        used_paths.add(cand)
        return cand

    for mid, info in list(rename.items()):
        if mid in dropped_by_merge or mid in valid_split_mods:
            continue
        if isinstance(info, dict) and isinstance(info.get("path"), str) and info["path"].strip():
            info["path"] = _dedup_path(info["path"], mid)

    if isinstance(plan.get("split"), list):
        for sp in plan["split"]:
            if isinstance(sp, dict) and isinstance(sp.get("groups"), list) and len(sp["groups"]) >= 2:
                mid = str(sp.get("mod_id") or "mod")
                for gi, grp in enumerate(sp["groups"]):
                    if isinstance(grp, dict) and isinstance(grp.get("path"), str) and grp["path"].strip():
                        grp["path"] = _dedup_path(grp["path"], f"{mid}-g{gi + 1}")

    return plan


def deterministic_plan_for(row: dict[str, Any]) -> dict[str, Any]:
    if row.get("task") == "subsystem_stage_a":
        sub_ids = list((row.get("sub_gt_dirs") or {}).keys())
        return {"subsystems": {sid: {"dir": f"src/{sid}", "summary": ""} for sid in sub_ids}}
    rename = {}
    for m in (row.get("pre_modules") or []):
        if m.get("library"):
            continue
        rename[m["id"]] = {"path": m.get("path") or f"src/{m['id']}.js", "summary": m.get("summary") or ""}
    return {"rename": rename, "merge": [], "split": []}


def summarize_results(rows: list[dict[str, Any]], grades: list[dict[str, Any]], latencies: list[float]) -> dict[str, Any]:
    def agg(indices: list[int]) -> dict[str, Any]:
        if not indices:
            return {"n": 0}
        gs = [grades[i] for i in indices]
        ls = [latencies[i] for i in indices]
        n = len(gs)
        valid_n = sum(1 for g in gs if g.get("valid"))
        out = {
            "n": n,
            "valid_rate": round(valid_n / n, 4),
            "mean_reward": round(sum(float(g.get("reward", 0.0)) for g in gs) / n, 4),
            "mean_latency_s": round(sum(ls) / n, 3),
        }
        arch_gs = [g for i, g in zip(indices, gs) if rows[i].get("task") != "subsystem_stage_a"]
        if arch_gs:
            an = len(arch_gs)
            out.update({
                "mean_ari": round(sum(float(g.get("ari", 0.0)) for g in arch_gs) / an, 4),
                "mean_v_measure": round(sum(float(g.get("v_measure", 0.0)) for g in arch_gs) / an, 4),
                "mean_delta_part": round(sum(float(g.get("delta_partition", 0.0)) for g in arch_gs) / an, 4),
                "mean_path_f1": round(sum(float(g.get("path_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_dir_f1": round(sum(float(g.get("dir_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_leaf_f1": round(sum(float(g.get("leaf_f1", 0.0)) for g in arch_gs) / an, 4),
                "mean_generic_rate": round(sum(float(g.get("generic_rate", 0.0)) for g in arch_gs) / an, 4),
                "mean_size_balance": round(sum(float(g.get("size_balance", 0.0)) for g in arch_gs) / an, 4),
                "mean_summary_score": round(sum(float(g.get("summary_score", 0.0)) for g in arch_gs) / an, 4),
                "total_merges": sum(int(g.get("merged_count", 0)) for g in arch_gs),
                "total_splits": sum(int(g.get("split_count", 0)) for g in arch_gs),
            })
        sub_gs = [g for i, g in zip(indices, gs) if rows[i].get("task") == "subsystem_stage_a"]
        if sub_gs:
            sn = len(sub_gs)
            out["stage_a_dir_f1"] = round(sum(float(g.get("dir_f1", 0.0)) for g in sub_gs) / sn, 4)
        return out

    by_task: dict[str, list[int]] = defaultdict(list)
    by_source: dict[str, list[int]] = defaultdict(list)
    for i, r in enumerate(rows):
        by_task[str(r.get("task") or "unknown")].append(i)
        sk = str(r.get("source_kind") or "unknown")
        bucket = "spa" if sk.startswith("architect_spa") else ("browser_oss" if sk == "architect_browser_oss" else "oss_wave")
        by_source[bucket].append(i)

    return {
        "overall": agg(list(range(len(rows)))),
        "by_task": {k: agg(v) for k, v in sorted(by_task.items())},
        "by_source": {k: agg(v) for k, v in sorted(by_source.items())},
    }


def load_live_architect_prompts() -> tuple[str, str]:
    """Read live `ARCHITECT_SYSTEM_PROMPT` and `SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT` from `service/src/module_architect.mjs`."""
    script = (
        "import * as m from './service/src/module_architect.mjs'; "
        "console.log(JSON.stringify({arch: m.ARCHITECT_SYSTEM_PROMPT, sub: m.SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT}));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        text=True,
        capture_output=True,
        check=True,
        timeout=30,
    )
    obj = json.loads(proc.stdout.strip())
    return str(obj["arch"]), str(obj["sub"])


def refresh_prompt_messages(
    pmsgs: list[dict[str, Any]],
    row: dict[str, Any],
    live_arch_sys: str,
    live_sub_sys: str,
) -> list[dict[str, Any]]:
    """Replace stale pre-baked system prompt & closing JSON instruction with live `module_architect.mjs` wording."""
    out = copy.deepcopy(pmsgs)
    is_sub = row.get("task") == "subsystem_stage_a"
    for msg in out:
        if msg.get("role") == "system":
            msg["content"] = live_sub_sys if is_sub else live_arch_sys
        elif msg.get("role") == "user" and not is_sub:
            raw_ext = str(row.get("ext") or ".js").strip().lower()
            ext = raw_ext if _VALID_TARGET_EXT_RE.match(raw_ext) else ".js"
            tail = (
                'Return ONLY JSON: {"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]}. '
                f'Every surviving "path" MUST be unique and end with "{ext}" (use "merge" instead of duplicate paths).'
            )
            content = str(msg.get("content") or "")
            msg["content"] = re.sub(
                r'Return ONLY JSON: \{"rename":\{"mod_0":\{"path":"src/\.\.\.","summary":"\.\.\."\}\},"merge":\[\],"split":\[\]\}.*$',
                tail,
                content,
                count=1,
            )
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--eval-jsonl", type=Path, default=Path(".local/sourcemedic-architect-v1/eval_architect.jsonl"))
    ap.add_argument("--checkpoint", type=str, default="", help="Tinker sampler checkpoint URI (omit with --deterministic-only)")
    ap.add_argument("--model", type=str, default=DEFAULT_MODEL)
    ap.add_argument("--deterministic-only", action="store_true")
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--max-tokens", type=int, default=0, help="Max output tokens (0 = dynamic production budget min(6144, max(3600, N*115+700)))")
    ap.add_argument("--use-live-prompts", action="store_true", help="Refresh pre-baked prompt_messages with live service/src/module_architect.mjs system prompt & closing instruction")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    live_arch_sys, live_sub_sys = load_live_architect_prompts() if args.use_live_prompts else ("", "")

    with args.eval_jsonl.open("r", encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if line.strip()]
    if args.limit > 0:
        rows = rows[: args.limit]

    raw_plans: list[Any] = []
    latencies: list[float] = []

    if args.deterministic_only:
        for r in rows:
            raw_plans.append(deterministic_plan_for(r))
            latencies.append(0.0)
    else:
        load_api_key()
        import tinker
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer

        svc = tinker.ServiceClient()
        tokenizer = get_tokenizer(args.model)
        renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer)
        sampler = svc.create_sampling_client(
            model_path=args.checkpoint if args.checkpoint else None,
            base_model=None if args.checkpoint else args.model,
        )
        stop_seqs = renderer.get_stop_sequences()

        # Fire in small concurrent batches of 6 to keep throughput high and memory low
        BATCH = 6
        for start in range(0, len(rows), BATCH):
            batch = rows[start : start + BATCH]
            t0 = time.monotonic()
            futs = []
            for r in batch:
                pmsgs = r.get("prompt_messages") or (r.get("messages") or [])[:-1]
                if args.use_live_prompts:
                    pmsgs = refresh_prompt_messages(pmsgs, r, live_arch_sys, live_sub_sys)
                model_input = renderer.build_generation_prompt(pmsgs, effort=args.effort)
                row_params = tinker.SamplingParams(
                    max_tokens=effective_max_tokens(r, args.max_tokens),
                    temperature=0.0,
                    stop=stop_seqs,
                )
                futs.append(sampler.sample(prompt=model_input, num_samples=1, sampling_params=row_params))
            for fut in futs:
                resp = fut.result(timeout=180)
                dt = time.monotonic() - t0
                toks = list(resp.sequences[0].tokens) if resp.sequences else []
                text = extract_rendered_text(renderer, toks, tokenizer=tokenizer)
                raw_plans.append(text)
                latencies.append(dt / max(1, len(batch)))
            print(f"  sampled {min(start + BATCH, len(rows))}/{len(rows)}", flush=True)

    grade_inputs = [
        {
            "task": r.get("task"),
            "raw_plan": p,
            "pre_modules": r.get("pre_modules") or [],
            "unit_gt_paths": r.get("unit_gt_paths") or {},
            "ext": r.get("ext") or ".js",
            "bundle_stem": r.get("bundle_stem") or "",
            "sub_gt_dirs": r.get("sub_gt_dirs") or {},
        }
        for r, p in zip(rows, raw_plans)
    ]
    grades = grade_batch(grade_inputs)
    summary = summarize_results(rows, grades, latencies)
    summary["label"] = "deterministic" if args.deterministic_only else (args.checkpoint or args.model)

    runtime_grade_inputs = [
        {
            **item,
            "raw_plan": normalize_plan_for_runtime_effective(p, r),
        }
        for item, r, p in zip(grade_inputs, rows, raw_plans)
    ]
    runtime_grades = grade_batch(runtime_grade_inputs)
    runtime_summary = summarize_results(rows, runtime_grades, latencies)
    summary["runtime_effective"] = runtime_summary

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({
        "summary": summary,
        "runtime_effective": runtime_summary,
        "rows": [
            {
                "repo": r.get("repo"),
                "task": r.get("task"),
                "source_kind": r.get("source_kind"),
                "grade": g,
                "runtime_grade": rg,
                "latency_s": round(l, 3),
            }
            for r, g, rg, l in zip(rows, grades, runtime_grades, latencies)
        ],
    }, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
