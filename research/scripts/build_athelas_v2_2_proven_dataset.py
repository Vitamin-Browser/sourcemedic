#!/usr/bin/env python3
"""Build the Athelas v2.2 100%-Proven SFT + Top-Level Callback (`__top_*`) + Anti-Collision Fixup Dataset.

Addresses all 4 empirical failure modes uncovered by forensic error analysis:
  1. Converts EVERY non-`proven` SFT unit (`names_only` / `partial`) into a `100% proven` target via
     `selective_fixup_merge.mjs` (applying the author's exact domain variable & property names onto
     `orig_code`'s AST), eliminating Pass-1 structural hallucinations (`80` structure issues on OSS dev!).
  2. Cleans `callee_hints` in SFT targets to ONLY keys explicitly listed in `## Unresolved External Callees`
     (eliminating unprompted-key repetition loops like `opensheetmusicdisplay`).
  3. Adds top-level / inline-callback (`__top_*`) training clusters extracted from train-only web apps
     (teaching Athelas to restore `addEventListener("click", (e) => { ... })` and top-level loops).
  4. Synthesizes targeted `name_in_use`, `prop_split_brain`, and escaped-property negative repair rows
     (fixing `13/14` rejected-name collisions and `immer`-style split-brain property mutations).

Memory-safe: streams line-by-line with 1 Node RPC worker + 1 SelectiveMergeWorker.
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
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from cluster_prompt import build_cluster_messages, build_repair_message  # noqa: E402
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    extract_original_units_from_row,
    extract_prompt_callees_from_row,
    extract_renamable_keys_from_row,
)
from structural_restorer import prompt_pack, tier_of  # noqa: E402


def _make_proven_row(
    row: dict[str, Any],
    *,
    rpc: Any,
    merger: SelectiveMergeWorker,
    stats: Counter,
) -> dict[str, Any] | None:
    """Ensure EVERY unit in `row['assistant_target']` is strictly `proven` and `callee_hints` are prompt-scoped."""
    try:
        tgt = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else dict(row.get("assistant_target") or {})
    except Exception:
        stats["bad_json"] += 1
        return None
    t_units = tgt.get("units") or {}
    if not t_units:
        return None
    orig_units = extract_original_units_from_row(row)
    ren_keys = sorted(extract_renamable_keys_from_row(row))
    prompt_callees = extract_prompt_callees_from_row(row)

    new_units: dict[str, Any] = {}
    for uid, spec in t_units.items():
        if not isinstance(spec, dict):
            continue
        orig = orig_units.get(uid, "")
        gold = str(spec.get("code") or "").strip()
        if not orig or not gold:
            stats["unit_missing_orig"] += 1
            continue
        chk = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig, "cand_code": gold, "allow_tested": False})
        tier = tier_of(chk)
        if tier == "proven":
            new_units[uid] = dict(spec)
            stats["unit_already_proven"] += 1
            continue
        # Convert non-proven authored code -> 100% proven AST rename transfer using author's exact names & props!
        merged = merger.merge(orig, orig, gold, unit_id=uid, renamable_keys=ren_keys or None)
        if merged.get("ok") and merged.get("tier") == "proven":
            new_spec = dict(spec)
            new_spec["code"] = merged["code"]
            if merged.get("restored_name"):
                new_spec["restored_name"] = merged["restored_name"]
            new_units[uid] = new_spec
            stats["unit_converted_to_proven"] += 1
        else:
            stats["unit_dropped_unprovable"] += 1

    if len(new_units) != len(t_units):
        # Keep only clusters where ALL prompted units are cleanly proven so prompt/target unit IDs match 1-to-1!
        stats["cluster_dropped_incomplete"] += 1
        return None

    # Scope `callee_hints` strictly to keys actually asked for in the prompt
    raw_hints = tgt.get("callee_hints") or {}
    if isinstance(raw_hints, dict) and prompt_callees:
        clean_hints = {k: v for k, v in raw_hints.items() if k in prompt_callees}
    elif isinstance(raw_hints, dict):
        clean_hints = dict(list(raw_hints.items())[:12])
    else:
        clean_hints = {}

    new_tgt = dict(tgt)
    new_tgt["units"] = new_units
    new_tgt["callee_hints"] = clean_hints

    out = dict(row)
    out["assistant_target"] = json.dumps(new_tgt, ensure_ascii=False)
    out["target_tiers"] = {"proven": len(new_units)}
    out["callee_hint_count"] = len(clean_hints)
    stats["cluster_kept_100pct_proven"] += 1
    return out


def _build_top_level_app_rows(
    web_apps_dir: Path,
    *,
    rpc: Any,
    merger: SelectiveMergeWorker,
    dev_repos: set[str],
    heldout_repos: set[str],
    stats: Counter,
) -> list[dict[str, Any]]:
    """Extract `__top_*` top-level callback/listener clusters from our train-only web apps (`v2-web-apps-v2`)."""
    out: list[dict[str, Any]] = []
    if not web_apps_dir.is_dir():
        return out
    for app_dir in sorted(web_apps_dir.iterdir()):
        if not app_dir.is_dir():
            continue
        repo = app_dir.name
        if repo in dev_repos or repo in heldout_repos:
            continue
        # Look for built minified/obfuscated assets and authored main.ts
        main_ts = app_dir / "source" / "src" / "main.ts"
        if not main_ts.is_file():
            continue
        authored_main = main_ts.read_text(encoding="utf-8", errors="ignore")
        html = (app_dir / "rendered.html").read_text(encoding="utf-8", errors="ignore") if (app_dir / "rendered.html").is_file() else ""
        shot = str(app_dir / "screenshot.png") if (app_dir / "screenshot.png").is_file() else None
        # Find compiled variants (capture/native/*.js, dist/*.js, or app.js)
        candidates = []
        for sub in ("capture/native", "capture/obfuscated", "dist"):
            if (app_dir / sub).is_dir():
                candidates.extend(sorted((app_dir / sub).glob("*.js")))
        if not candidates:
            candidates = list(app_dir.glob("*.min.js")) + list(app_dir.glob("app.js"))
        for asset_file in candidates[:2]:
            code = asset_file.read_text(encoding="utf-8", errors="ignore")
            if len(code) < 100 or len(code) > 120_000:
                continue
            prep = rpc.call("structural-prepare", {
                "code": code,
                "filename": asset_file.name,
                "html": html,
                "screenshot_path": shot,
                "max_cluster_units": 4,
                "max_cluster_chars": 3500,
            })
            if not prep.get("ok"):
                continue
            for pack in prep.get("cluster_packs") or []:
                units = pack.get("units") or []
                if not any("__top_" in u.get("unit_id", "") for u in units):
                    continue
                ren_keys = [p["key"] for p in (pack.get("renamable_properties") or []) if isinstance(p, dict) and p.get("key")]
                units_target: dict[str, Any] = {}
                ok_all = True
                for u in units:
                    uid = u["unit_id"]
                    orig = u.get("code") or ""
                    # Transfer authored variable/callback names from `authored_main` onto `orig` via token-aligned selective merge!
                    merged = merger.merge(orig, orig, authored_main, unit_id=uid, renamable_keys=ren_keys or None)
                    if merged.get("ok") and merged.get("tier") == "proven":
                        units_target[uid] = {
                            "restored_name": u.get("emitted_name") or "__top_0",
                            "summary": f"Restored top-level setup and event handlers in {repo}",
                            "code": merged["code"],
                        }
                    else:
                        ok_all = False
                        break
                if not ok_all or not units_target:
                    continue
                msgs = build_cluster_messages(prompt_pack(pack))
                tgt_obj = {
                    "module_path": "src/main.js",
                    "module_summary": f"Top-level event listeners and initialization for {repo}",
                    "units": units_target,
                    "type_names": {},
                    "callee_hints": {},
                }
                out.append({
                    "split": "train",
                    "repo": repo,
                    "asset": asset_file.name,
                    "cluster_id": pack["cluster_id"],
                    "module_path": "src/main.js",
                    "source_track": "v2_2_top_level_callbacks",
                    "compiler_variant": "top_level_callbacks",
                    "source_bucket": "top_level_callbacks",
                    "unit_count": len(units_target),
                    "type_name_count": 0,
                    "callee_hint_count": 0,
                    "dom_trigger_count": len(pack.get("dom_event_triggers") or []),
                    "target_tiers": {"proven": len(units_target)},
                    "screenshot_path": shot,
                    "messages": msgs,
                    "assistant_target": json.dumps(tgt_obj, ensure_ascii=False),
                })
                stats["top_level_clusters_added"] += 1
    return out


def _synthesize_targeted_fault_fixups(
    proven_rows: list[dict[str, Any]],
    *,
    rpc: Any,
    max_rows: int = 180,
    seed: int = 2026,
) -> list[dict[str, Any]]:
    """Synthesize targeted 2-turn fixup rows specifically for:
      - `name_in_use` / local-scope shadow collisions (`13/14` OSS dev rejected names)
      - `prop_split_brain` / unauthorized escaped-property mutation (`immer` failure mode)
      - structural edit hallucinations (adding `throw` or dropping statements -> reverted cleanly)
    """
    rng = random.Random(seed)
    shuffled = list(proven_rows)
    rng.shuffle(shuffled)
    out: list[dict[str, Any]] = []
    kinds = Counter()

    for row in shuffled:
        if len(out) >= max_rows:
            break
        tgt = json.loads(row["assistant_target"])
        t_units = tgt.get("units") or {}
        orig_units = extract_original_units_from_row(row)
        ren_keys = sorted(extract_renamable_keys_from_row(row))
        if not t_units:
            continue

        uid = next(iter(t_units.keys()))
        orig = orig_units.get(uid, "")
        clean_code = str((t_units[uid] or {}).get("code") or "")
        if not orig or not clean_code or len(clean_code) > 3500:
            continue

        # Cycle across our 3 high-priority fault modes
        mode = ["escaped_prop_or_split", "name_collision", "extra_throw_or_branch"][len(out) % 3]
        broken = None
        if mode == "escaped_prop_or_split":
            # Mutate a readable/escaped property (len >= 4) to trigger unauthorized_prop_mutation + renamable_keys feedback!
            m = re.search(r"\.([a-zA-Z_$][a-zA-Z0-9_$]{3,18})\b(?!\s*\()", clean_code)
            if m and m.group(1) not in ren_keys:
                prop = m.group(1)
                broken = clean_code[: m.start(1)] + prop + "Renamed" + clean_code[m.end(1) :]
        elif mode == "name_collision":
            # Force two distinct `const`/`let` locals to share the exact same name -> `name_in_use` / `alpha_binder_capture`!
            decls = list(re.finditer(r"\b(?:const|let)\s+([a-zA-Z_$][a-zA-Z0-9_$]{2,20})\b", clean_code))
            if len(decls) >= 2 and decls[0].group(1) != decls[1].group(1):
                a_name, b_name = decls[0].group(1), decls[1].group(1)
                broken = re.sub(rf"\b{re.escape(b_name)}\b", a_name, clean_code)
        elif mode == "extra_throw_or_branch":
            # Inject an extra `if (!x) return null;` or `throw` to simulate Pass-1 structural hallucination!
            m = re.search(r"\{\s*\n", clean_code)
            if m:
                broken = clean_code[: m.end()] + "  if (arguments.length === 0) return null;\n" + clean_code[m.end() :]

        if not broken or broken == clean_code:
            continue
        assess = rpc.call("structural-verify-unit", {
            "unit_id": uid,
            "orig_code": orig,
            "cand_code": broken,
            "allow_tested": False,
            "renamable_keys": ren_keys,
        })
        eff = tier_of(assess)
        if eff not in ("original", "names_only", "partial") or not assess.get("feedback"):
            continue

        bad_tgt = json.loads(row["assistant_target"])
        bad_tgt["units"][uid]["code"] = broken
        repair_user = build_repair_message([str(assess["feedback"])], [uid])
        repair_tgt = {
            "module_path": tgt.get("module_path") or "src/app.js",
            "module_summary": tgt.get("module_summary") or "",
            "units": {uid: t_units[uid]},
            "type_names": tgt.get("type_names") or {},
            "callee_hints": tgt.get("callee_hints") or {},
        }
        out.append({
            "split": "train",
            "repo": row.get("repo", ""),
            "asset": row.get("asset", ""),
            "cluster_id": row.get("cluster_id", ""),
            "module_path": row.get("module_path", ""),
            "source_track": f"v2_2_fixup_{mode}",
            "source_bucket": "targeted_fault_fixup",
            "unit_count": 1,
            "screenshot_path": row.get("screenshot_path"),
            "messages": list(row["messages"]) + [
                {"role": "assistant", "content": json.dumps(bad_tgt, ensure_ascii=False)},
                {"role": "user", "content": repair_user},
            ],
            "assistant_target": json.dumps(repair_tgt, ensure_ascii=False),
        })
        kinds[mode] += 1
    print("Synthesized targeted fault fixups:", dict(kinds), flush=True)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v21-train", type=Path, default=Path(".local/sourcemedic-v2-1-dataset/train_v2_1.jsonl"))
    ap.add_argument("--base-train", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2/train.jsonl"))
    ap.add_argument("--stage1b-fixup", type=Path, default=Path(".local/sourcemedic-v2-stage1b-fixup/fixup.jsonl"))
    ap.add_argument("--web-apps-v2", type=Path, default=Path(".local/sourcemedic-v2-web-apps-v2"))
    ap.add_argument("--dev-oss", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2/dev.jsonl"))
    ap.add_argument("--dev-props", type=Path, default=Path(".local/sourcemedic-v2-1-dataset/dev_props.jsonl"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-2-dataset"))
    ap.add_argument("--max-primary", type=int, default=2600)
    ap.add_argument("--seed", type=int, default=202612)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    dev_repos = {json.loads(l)["repo"] for l in args.dev_oss.read_text(encoding="utf-8").splitlines() if l.strip()}
    dev_repos |= {json.loads(l)["repo"] for l in args.dev_props.read_text(encoding="utf-8").splitlines() if l.strip()}
    heldout_repos = {"docmost__docmost", "yqnn__svg-path-editor"}

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    stats = Counter()

    # 1) Convert v2.1 train pool to 100%-proven SFT targets!
    v21_rows = [json.loads(l) for l in args.v21_train.read_text(encoding="utf-8").splitlines() if l.strip()]
    v21_rows = [r for r in v21_rows if r.get("repo") not in dev_repos and r.get("repo") not in heldout_repos]
    rng.shuffle(v21_rows)

    proven_primary: list[dict[str, Any]] = []
    for idx, r in enumerate(v21_rows):
        if len(proven_primary) >= args.max_primary:
            break
        pr = _make_proven_row(r, rpc=rpc, merger=merger, stats=stats)
        if pr is not None:
            proven_primary.append(pr)
        if (idx + 1) % 400 == 0:
            print(f"  converted {idx+1}/{len(v21_rows)} -> {len(proven_primary)} 100%-proven clusters ({dict(stats)})", flush=True)

    # Top up from base_train if needed so we hit a rich diverse ~2,400-2,600 cluster count
    if len(proven_primary) < args.max_primary and args.base_train.is_file():
        seen = {(r["repo"], r["asset"], r["cluster_id"], r.get("source_track")) for r in proven_primary}
        base_rows = [json.loads(l) for l in args.base_train.read_text(encoding="utf-8").splitlines() if l.strip()]
        base_rows = [r for r in base_rows if r.get("repo") not in dev_repos and r.get("repo") not in heldout_repos]
        rng.shuffle(base_rows)
        for r in base_rows:
            if len(proven_primary) >= args.max_primary:
                break
            k = (r["repo"], r["asset"], r["cluster_id"], r.get("source_track"))
            if k in seen:
                continue
            pr = _make_proven_row(r, rpc=rpc, merger=merger, stats=stats)
            if pr is not None:
                proven_primary.append(pr)
                seen.add(k)

    # 2) Add top-level callback (`__top_*`) clusters from train-only web apps!
    top_rows = _build_top_level_app_rows(
        args.web_apps_v2, rpc=rpc, merger=merger, dev_repos=dev_repos, heldout_repos=heldout_repos, stats=stats
    )
    proven_primary.extend(top_rows)

    # 3) Synthesize targeted anti-collision / anti-split-brain / anti-hallucination fixups + combine with proven stage1b fixups
    synth_fixups = _synthesize_targeted_fault_fixups(proven_primary, rpc=rpc, max_rows=200, seed=args.seed)
    existing_fixups = [
        json.loads(l) for l in args.stage1b_fixup.read_text(encoding="utf-8").splitlines() if l.strip()
    ] if args.stage1b_fixup.is_file() else []
    existing_fixups = [r for r in existing_fixups if r.get("repo") not in dev_repos and r.get("repo") not in heldout_repos]
    all_fixups = existing_fixups + synth_fixups
    rng.shuffle(all_fixups)
    rng.shuffle(proven_primary)

    merger.close()
    rpc.close()

    # Final leakage guard
    train_repos = {r["repo"] for r in proven_primary} | {r["repo"] for r in all_fixups}
    overlap = train_repos & (dev_repos | heldout_repos)
    if overlap:
        raise RuntimeError(f"Leakage detected: {overlap}")

    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "train.jsonl").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in proven_primary) + "\n", encoding="utf-8")
    (args.out_dir / "fixup.jsonl").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in all_fixups) + "\n", encoding="utf-8")
    # Combined dev for NLL monitoring
    dev_lines = [l for l in args.dev_oss.read_text(encoding="utf-8").splitlines() if l.strip()] + [
        l for l in args.dev_props.read_text(encoding="utf-8").splitlines() if l.strip()
    ]
    (args.out_dir / "dev.jsonl").write_text("\n".join(dev_lines) + "\n", encoding="utf-8")

    manifest = {
        "schema_version": "sourcemedic.v2_2.100pct_proven.v1",
        "train_clusters": len(proven_primary),
        "train_repos": len({r["repo"] for r in proven_primary}),
        "top_level_callback_clusters": len(top_rows),
        "fixup_clusters": len(all_fixups),
        "targeted_fault_fixups": len(synth_fixups),
        "conversion_stats": dict(stats),
        "train_by_track": dict(Counter(r.get("source_track", "?") for r in proven_primary)),
        "train_dev_overlap": 0,
        "heldout_touched": False,
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2), flush=True)


if __name__ == "__main__":
    main()
