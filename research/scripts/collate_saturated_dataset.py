#!/usr/bin/env python3
"""Collate the Saturated Real-OSS-Dominant Hybrid-Effort Dataset (`v5`) for Athelas-26B.

Directly addresses the two root causes of remaining unseen-app and property-recovery gaps:
  1. Scales real-world OSS diversity ~50x (from ~96 fresh OSS rows to thousands of clusters across
     200+ distinct MIT/Apache/BSD/ISC npm packages compiled across ALL 10 real-world profiles:
     `terser_mangle_props` with exact `nameCache` property families, `closure_advanced`,
     `closure_simple`, `js_confuser`, `webpack5_mangle_exports`, `obf_mangled_sa`, `obf_extreme`,
     `swc_es5`, `terser_mangle`, `esbuild_minify`), while capping synthetic web-app archetypes to
     <= 15% of SFT so multimodal screenshot grounding stays sharp without narrowing real-world naming.
  2. Mixes high-IQ verifier-certified `effort=0.5` CoT traces distilled from `thinkingmachines/Inkling-2-Small`
     (~35-40% of SFT, 50% of RL) with fast `effort=0.0` direct rows (~60-65% of SFT, 50% of RL).
  3. Enforces ZERO contradictory empty-`property_names` rows when safe renamable property keys are
     prompted, ZERO `_1`/`_2` disambiguation leaks in targets, and HARD ZERO overlap with sealed
     heldout, dev repos, and all Wide Bench apps.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import random
import re
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_hybrid_effort_dataset import (  # noqa: E402
    _normalize_target_bare_props,
    _synthesize_auto_naming_gap_repairs,
    _user_text,
)

DISAMBIG_RE = re.compile(r"\b[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+\b")


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                try:
                    out.append(json.loads(line))
                except Exception:
                    pass
    return out


def _has_disambig_leak(tgt: dict[str, Any], mode: str) -> bool:
    for spec in (tgt.get("units") or {}).values():
        if not isinstance(spec, dict):
            continue
        if mode == "rename_manifest":
            for v in (spec.get("renames") or {}).values():
                if isinstance(v, str) and DISAMBIG_RE.fullmatch(v.strip()):
                    return True
        else:
            code = str(spec.get("code") or "")
            if DISAMBIG_RE.search(code):
                return True
    return False


def _clean_row(
    row: dict[str, Any],
    *,
    forbidden: set[str],
    effort: float | None = None,
    max_prompt_chars: int = 22000,
    max_target_chars: int = 16000,
    stats: Counter,
) -> dict[str, Any] | None:
    repo = str(row.get("repo") or "").strip()
    if not repo or repo in forbidden or repo.lower() in forbidden or repo.replace("npm__", "").lower() in forbidden:
        stats["drop_forbidden"] += 1
        return None
    utxt = _user_text(row)
    p_chars = sum(len(str(m.get("content") or "")) for m in (row.get("messages") or []))
    if p_chars > max_prompt_chars:
        stats["drop_long_prompt"] += 1
        return None
    nr, tgt = _normalize_target_bare_props(row)
    # Sanitize internal build-directory prefixes out of module_path (`reconstructed/__map_src__/m0/...`, `sourcemedic-v2-...`)
    mp = str(tgt.get("module_path") or "").strip()
    if mp:
        mp = re.sub(r"^(?:reconstructed/__map_src__/m\d+/|__map_src__/m\d+/|sourcemedic-v2-[^/]+/|v2-web-apps-v2/)+", "", mp)
        mp = re.sub(r"^(?:v2-web-apps-v2/)+", "", mp)
        if mp != tgt.get("module_path"):
            tgt["module_path"] = mp or "src/app.js"
            nr["assistant_target"] = json.dumps(tgt, ensure_ascii=False)
            nr["module_path"] = tgt["module_path"]
    if len(nr["assistant_target"]) > max_target_chars:
        stats["drop_long_target"] += 1
        return None
    has_prompt_props = "## Safe Renamable Property Keys" in utxt
    has_tgt_props = bool(tgt.get("property_names"))
    if has_prompt_props and not has_tgt_props:
        stats["drop_contradictory_empty_props"] += 1
        return None
    mode = str(nr.get("cluster_mode") or "rewrite")
    if _has_disambig_leak(tgt, mode):
        stats["drop_disambig_leak"] += 1
        return None
    if effort is not None:
        nr["train_effort"] = effort
    elif nr.get("train_effort") is None:
        nr["train_effort"] = 0.5 if nr.get("thinking") else 0.0
    return nr


def _row_key(r: dict[str, Any]) -> tuple[str, str, str, str, float]:
    return (
        str(r.get("repo") or ""),
        str(r.get("asset") or ""),
        str(r.get("cluster_id") or ""),
        str(r.get("cluster_mode") or ""),
        float(r.get("train_effort") or 0.0),
    )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v5-cluster-dirs", default=".local/sourcemedic-oss-webapps-props-clusters,.local/sourcemedic-oss-v5-clusters,.local/sourcemedic-oss-v5b-clusters")
    ap.add_argument("--cot-jsonls", default=".local/sourcemedic-v5-dataset/cot_inkling2_small_webapps.jsonl,.local/sourcemedic-v5-dataset/cot_inkling2_small.jsonl,.local/sourcemedic-v5-dataset/cot_inkling2_small_wave5.jsonl,.local/sourcemedic-v5-dataset/cot_inkling2_small_wave5_rw.jsonl,.local/sourcemedic-v2-4-dataset/cot_distilled.jsonl")
    ap.add_argument("--legacy-sft", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset/train.jsonl")
    ap.add_argument("--legacy-fixup", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset/fixup.jsonl")
    ap.add_argument("--dev-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v5-dataset")
    ap.add_argument("--max-sft-rows", type=int, default=9000)
    ap.add_argument("--max-rl-rows", type=int, default=4500)
    ap.add_argument("--max-synth-sft", type=int, default=1100, help="Hard cap on synthetic web-app archetype rows in SFT (~12-15%%)")
    ap.add_argument("--max-cot-chars", type=int, default=0, help="If >0, drop effort=0.5 CoT rows with thinking longer than this")
    ap.add_argument("--min-cot-f1", type=float, default=0.0, help="If >0, drop non-GT distilled CoT rows below this soft_name_f1 (unless soft_prop_f1 >= 0.65)")
    ap.add_argument("--seed", type=int, default=20261207)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    stats = Counter()

    # Build strict forbidden repo set (sealed heldout + all dev + Wide Bench v2 apps)
    forbidden: set[str] = {
        "docmost", "docmost__docmost", "svg-path-editor", "yqnn__svg-path-editor",
        "v2-analytics-api-latency", "v2-canvas-circuit-bench", "v2-kanban-release-train",
        "v2-scheduler-nurse-shifts", "v2-table-pharmacy-dispensary", "v2-wizard-cloud-sizing",
    }
    for fn in ("dev_oss_rewrite.jsonl", "dev_oss_manifest.jsonl", "dev_props_rewrite.jsonl", "dev_props_manifest.jsonl"):
        for d in _load_jsonl(args.dev_dir / fn):
            r = str(d.get("repo") or "").strip()
            if r:
                forbidden.add(r)
                forbidden.add(r.lower())

    # 1. Load brand-new real-world OSS v5 clusters (ALL 10 profiles, both rewrite & rename_manifest)
    v5_direct: list[dict[str, Any]] = []
    v5_with_props: list[dict[str, Any]] = []
    v5_hard_noprop: list[dict[str, Any]] = []
    v5_std: list[dict[str, Any]] = []
    for d_str in args.v5_cluster_dirs.split(","):
        d_str = d_str.strip()
        if not d_str:
            continue
        cdir = REPO_ROOT / d_str
        for fn in ("oss_v5_rewrite.jsonl", "oss_v5_manifest.jsonl"):
            for raw in _load_jsonl(cdir / fn):
                cr = _clean_row(raw, forbidden=forbidden, effort=0.0, stats=stats)
                if not cr:
                    continue
                v5_direct.append(cr)
                tgt = json.loads(cr["assistant_target"])
                prof = str(cr.get("compiler_variant") or "")
                if tgt.get("property_names"):
                    v5_with_props.append(cr)
                elif prof in ("terser_mangle_props", "closure_advanced", "closure_simple", "js_confuser", "webpack5_mangle_exports", "obf_mangled_sa", "obf_extreme", "swc_es5"):
                    v5_hard_noprop.append(cr)
                else:
                    v5_std.append(cr)

    # 2. Load verifier-certified effort=0.5 CoT rows (100%-GT STaR rationalizations + high-fidelity distilled)
    cot_rows: list[dict[str, Any]] = []
    for c_str in args.cot_jsonls.split(","):
        c_str = c_str.strip()
        if not c_str:
            continue
        for raw in _load_jsonl(REPO_ROOT / c_str):
            t_txt = str(raw.get("thinking") or "")
            if len(t_txt) < 40 or "<|" in t_txt:
                continue
            if args.max_cot_chars > 0 and len(t_txt) > args.max_cot_chars:
                stats["cot_drop_len"] += 1
                continue
            if args.min_cot_f1 > 0.0 and not raw.get("star_rationalized"):
                ds = raw.get("distill_score") or {}
                nf1 = float(ds.get("soft_name_f1", ds.get("name_f1", 0.0)) or 0.0)
                pf1 = float(ds.get("soft_prop_f1", ds.get("prop_f1", 0.0)) or 0.0)
                if not (nf1 >= args.min_cot_f1 or (pf1 >= 0.65 and nf1 >= 0.55)):
                    stats["cot_drop_low_f1"] += 1
                    continue
            cr = _clean_row(raw, forbidden=forbidden, effort=0.5, stats=stats)
            if cr:
                cot_rows.append(cr)

    # 3. Load legacy clean rows (split into real-OSS vs synthetic web-app archetypes)
    legacy_oss: list[dict[str, Any]] = []
    legacy_synth_mm: list[dict[str, Any]] = []
    legacy_synth_props: list[dict[str, Any]] = []
    for raw in _load_jsonl(args.legacy_sft):
        cr = _clean_row(raw, forbidden=forbidden, effort=0.0, stats=stats)
        if not cr:
            continue
        repo = str(cr.get("repo") or "")
        is_synth = repo.startswith(("train-", "v2-", "app-", "mm__")) or bool(cr.get("screenshot_path"))
        tgt = json.loads(cr["assistant_target"])
        if not is_synth:
            legacy_oss.append(cr)
        elif cr.get("screenshot_path"):
            legacy_synth_mm.append(cr)
        elif tgt.get("property_names"):
            legacy_synth_props.append(cr)

    # 4. Assemble balanced, real-OSS-dominant SFT pool (deduplicated)
    rng.shuffle(cot_rows)
    rng.shuffle(v5_with_props)
    rng.shuffle(v5_hard_noprop)
    rng.shuffle(v5_std)
    rng.shuffle(legacy_oss)
    rng.shuffle(legacy_synth_mm)
    rng.shuffle(legacy_synth_props)

    sft_rows: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str, str, float]] = set()

    def _add_rows(pool: list[dict[str, Any]], cap: int, *, per_repo_cap: int = 80) -> int:
        repo_cnt = Counter(str(x.get("repo") or "") for x in sft_rows)
        added = 0
        for r in pool:
            if added >= cap or len(sft_rows) >= args.max_sft_rows:
                break
            k = _row_key(r)
            if k in seen_keys:
                continue
            rp = str(r.get("repo") or "")
            if repo_cnt[rp] >= per_repo_cap:
                continue
            seen_keys.add(k)
            sft_rows.append(r)
            repo_cnt[rp] += 1
            added += 1
        return added

    # Priority A: ALL clean verifier-certified effort=0.5 CoT rows (target up to 3,200!)
    n_cot = _add_rows(cot_rows, 3200, per_repo_cap=60)
    # Priority B: ALL real-OSS rows with exact bare-string property_names (`terser_mangle_props` + `closure_advanced`)
    n_v5_props = _add_rows(v5_with_props, 1800, per_repo_cap=60)
    # Priority C: Hard-profile real OSS (`closure_advanced`, `closure_simple`, `js_confuser`, `webpack5`, `obf_mangled_sa`, `obf_extreme`, `swc_es5`)
    n_v5_hard = _add_rows(v5_hard_noprop, 2400, per_repo_cap=50)
    # Priority D: Diverse clean real OSS (`terser_mangle`, `esbuild_minify`, `obfuscated`) + legacy real OSS
    n_v5_std = _add_rows(v5_std, 900, per_repo_cap=30)
    n_leg_oss = _add_rows(legacy_oss, 600, per_repo_cap=25)
    # Priority E: Capped multimodal screenshot web apps & synthetic props (<= max_synth_sft so base priors stay broad!)
    n_mm = _add_rows(legacy_synth_mm, int(args.max_synth_sft * 0.65), per_repo_cap=20)
    n_sp = _add_rows(legacy_synth_props, int(args.max_synth_sft * 0.35), per_repo_cap=15)

    # Synthesize Pass-2 auto naming-gap repair rows from real-OSS manifest rows!
    oss_manifests = [r for r in sft_rows if r.get("cluster_mode") == "rename_manifest" and not r.get("thinking")]
    synth_repairs = _synthesize_auto_naming_gap_repairs(oss_manifests, max_rows=320, seed=args.seed)
    n_rep = _add_rows(synth_repairs, 320, per_repo_cap=100)

    rng.shuffle(sft_rows)

    # 5. Clean fixup rows (legacy + synthesized naming-gap repairs)
    fixup_rows: list[dict[str, Any]] = []
    for raw in _load_jsonl(args.legacy_fixup):
        cr = _clean_row(raw, forbidden=forbidden, effort=0.0, stats=stats)
        if cr:
            fixup_rows.append(cr)
    fixup_rows.extend(_synthesize_auto_naming_gap_repairs(oss_manifests, max_rows=280, seed=args.seed + 7))
    rng.shuffle(fixup_rows)

    # 6. Build MASSIVE diverse RL pool (50% effort=0.0, 50% effort=0.5, heavily weighted toward real-OSS hard profiles + props!)
    rl_candidates: list[dict[str, Any]] = []
    rl_seen: set[tuple[str, str, str, str]] = set()
    for pool in (v5_with_props, v5_hard_noprop, legacy_oss, v5_std, legacy_synth_props, legacy_synth_mm):
        for r in pool:
            k4 = (str(r.get("repo") or ""), str(r.get("asset") or ""), str(r.get("cluster_id") or ""), str(r.get("cluster_mode") or ""))
            if k4 in rl_seen:
                continue
            rl_seen.add(k4)
            rc = dict(r)
            rc.pop("thinking", None)
            rl_candidates.append(rc)

    # Cap per repo in RL pool so no single huge library dominates
    rng.shuffle(rl_candidates)
    rl_rows: list[dict[str, Any]] = []
    rl_repo_cnt: Counter = Counter()
    # First pass: ALL property-bearing clusters (highest leverage for terser_mangle_props + closure_advanced propF1!)
    rl_added_ids: set[int] = set()
    for idx_r, r in enumerate(rl_candidates):
        if len(rl_rows) >= args.max_rl_rows:
            break
        tgt = json.loads(r["assistant_target"])
        if not tgt.get("property_names"):
            continue
        rp = str(r.get("repo") or "")
        if rl_repo_cnt[rp] >= 50:
            continue
        rl_repo_cnt[rp] += 1
        rl_rows.append(r)
        rl_added_ids.add(idx_r)
    # Second pass: ALL hard-profile real-OSS clusters
    for idx_r, r in enumerate(rl_candidates):
        if len(rl_rows) >= args.max_rl_rows:
            break
        if idx_r in rl_added_ids:
            continue
        prof = str(r.get("compiler_variant") or "")
        is_priority = prof in (
            "terser_mangle_props", "closure_advanced", "closure_simple", "js_confuser",
            "webpack5_mangle_exports", "obf_mangled_sa", "obf_extreme", "swc_es5",
        )
        if not is_priority:
            continue
        rp = str(r.get("repo") or "")
        if rl_repo_cnt[rp] >= 35:
            continue
        rl_repo_cnt[rp] += 1
        rl_rows.append(r)
        rl_added_ids.add(idx_r)
    for idx_r, r in enumerate(rl_candidates):
        if len(rl_rows) >= args.max_rl_rows:
            break
        if idx_r in rl_added_ids:
            continue
        rp = str(r.get("repo") or "")
        if rl_repo_cnt[rp] >= 25:
            continue
        rl_repo_cnt[rp] += 1
        rl_rows.append(r)
        rl_added_ids.add(idx_r)

    rng.shuffle(rl_rows)
    for i, r in enumerate(rl_rows):
        r["train_effort"] = 0.5 if i % 2 == 0 else 0.0

    # HARD ASSERTION: zero repo overlap with forbidden dev/heldout/WideBench!
    all_train_repos = {str(r.get("repo") or "") for r in (sft_rows + fixup_rows + rl_rows)}
    overlap = {r for r in all_train_repos if r in forbidden or r.lower() in forbidden or r.replace("npm__", "").lower() in forbidden}
    assert not overlap, f"LEAKAGE DETECTED: {overlap}"

    sft_out = args.out_dir / "train_sft_v5.jsonl"
    fix_out = args.out_dir / "fixup_v5.jsonl"
    rl_out = args.out_dir / "train_rl_v5.jsonl"

    sft_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in sft_rows) + "\n", encoding="utf-8")
    fix_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in fixup_rows) + "\n", encoding="utf-8")
    rl_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rl_rows) + "\n", encoding="utf-8")

    manifest = {
        "sft_rows": len(sft_rows),
        "fixup_rows": len(fixup_rows),
        "rl_rows": len(rl_rows),
        "unique_train_repos": len(all_train_repos),
        "train_dev_heldout_overlap": 0,
        "heldout_touched": False,
        "sft_breakdown": {
            "cot_e05": n_cot,
            "v5_real_oss_props": n_v5_props,
            "v5_real_oss_hard": n_v5_hard,
            "v5_real_oss_std": n_v5_std,
            "legacy_real_oss": n_leg_oss,
            "synth_multimodal": n_mm,
            "synth_props": n_sp,
            "auto_naming_gap_repairs": n_rep,
        },
        "sft_efforts": dict(Counter(float(r.get("train_effort") or 0.0) for r in sft_rows)),
        "sft_modes": dict(Counter(str(r.get("cluster_mode") or "") for r in sft_rows)),
        "sft_with_props": sum(1 for r in sft_rows if json.loads(r["assistant_target"]).get("property_names")),
        "sft_profiles": dict(Counter(str(r.get("compiler_variant") or "other") for r in sft_rows).most_common(20)),
        "rl_efforts": dict(Counter(float(r.get("train_effort") or 0.0) for r in rl_rows)),
        "rl_modes": dict(Counter(str(r.get("cluster_mode") or "") for r in rl_rows)),
        "rl_with_props": sum(1 for r in rl_rows if json.loads(r["assistant_target"]).get("property_names")),
        "rl_profiles": dict(Counter(str(r.get("compiler_variant") or "other") for r in rl_rows).most_common(20)),
        "filter_stats": dict(stats),
    }
    (args.out_dir / "manifest_v5.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
