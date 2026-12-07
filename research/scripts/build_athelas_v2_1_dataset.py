#!/usr/bin/env python3
"""Build the Athelas v2.1 Targeted Reach Dataset (`train_v2_1.jsonl` + `dev_props.jsonl`).

Closes all model gaps unlocked by the expanded harness (`value_flow.mjs` per-family escape analysis,
Webpack 4/5 linking, `flow.aliases()`, `renamable_properties` prompts, cross-wave `known_prop_names`,
and `prior_build.mjs` incremental reuse):

  1. Real Webpack 5 (`mangleExports: 'size'`, `concatenateModules: false`) + `webpack_mangle_props`
     train clusters (with live screenshots, DOM triggers, and `renamable_properties` + `alias_hint`).
  2. Re-prepared Track 4 `closure_advanced` & `terser_mangle_props` clusters (enriched with live
     `value_flow.mjs` `renamable_properties` + `alias_hint` sections).
  3. Synthesized `prior_build` / Wave-2 consistency clusters (dense `connected_names` from sibling
     units + `known_prop_names` from earlier clusters in the same bundle).
  4. High-`type_names` focus slice + stratified 10-compiler/multimodal replay from `train.jsonl`
     (zero forgetting, zero dev/heldout leakage).
  5. Unseen `dev_props.jsonl` benchmark across 6 completely disjoint dev apps x 3 profiles
     (`webpack_mangle_exports`, `terser_mangle_props`, `closure_advanced`) with both safe internal
     keys and intentional escaped wire/DOM keys.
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

from build_cluster_training_rows import (  # noqa: E402
    _load_truth_spans,
    build_cluster_training_rows,
    extract_authored_types,
)
from cluster_prompt import build_cluster_messages  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import extract_original_units_from_row, extract_renamable_keys_from_row  # noqa: E402
from structural_restorer import prompt_pack  # noqa: E402

IDENT_RE = re.compile(r"[A-Za-z_$][\w$]*")


def _build_rows_from_manifest(
    corpus_dir: Path,
    items: list[dict[str, Any]],
    *,
    profiles_allow: set[str] | None,
    split: str,
    max_clusters_per_variant: int,
    source_bucket: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    rows: list[dict[str, Any]] = []
    errors: list[str] = []
    for item in items:
        slug = item["slug"]
        repo = item["repo"]
        item_dir = corpus_dir / slug
        authored_types = extract_authored_types(item_dir / "source") if (item_dir / "source").is_dir() else []
        html = (item_dir / "rendered.html").read_text(encoding="utf-8", errors="ignore") if (item_dir / "rendered.html").is_file() else ""
        ref_dom = None
        if (item_dir / "ref_dom.json").is_file():
            try:
                ref_dom = json.loads((item_dir / "ref_dom.json").read_text(encoding="utf-8"))
            except Exception:
                ref_dom = None
        shot = str(item_dir / "screenshot.png") if (item_dir / "screenshot.png").is_file() else None

        for profile, vinfo in (item.get("variants") or {}).items():
            if profiles_allow is not None and profile not in profiles_allow:
                continue
            v_dir = item_dir / "variants" / profile
            asset = vinfo["asset"]
            asset_file = v_dir / asset
            pairs_file = v_dir / "pairs.jsonl"
            if not asset_file.is_file() or not pairs_file.is_file():
                continue
            try:
                spans = _load_truth_spans(pairs_file, asset, allow_split=split)
                if not spans:
                    continue
                code = asset_file.read_text(encoding="utf-8", errors="ignore")
                built = build_cluster_training_rows(
                    code,
                    asset_name=asset,
                    truth_spans=spans,
                    authored_types=authored_types,
                    html=html,
                    ref_dom=ref_dom,
                    screenshot_path=shot,
                    repo=repo,
                    split=split,
                    max_clusters_per_asset=max_clusters_per_variant,
                )
                for r in built:
                    r["source_track"] = f"v2_1_{profile}"
                    r["compiler_variant"] = profile
                    r["source_bucket"] = source_bucket
                rows.extend(built)
            except Exception as exc:
                errors.append(f"{slug}/{profile}:{str(exc)[:120]}")
    return rows, errors


def _synthesize_prior_and_wave2_rows(
    bundle_rows: list[dict[str, Any]],
    *,
    rpc: Any,
    max_rows: int,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """Synthesize realistic `prior_build` / Wave-2 rows by injecting sibling clusters' restored
    symbols into `Connected Known Symbols` and earlier clusters' gold `prop_proposals` into
    `Already-Restored Property Keys`.
    """
    rng = random.Random(seed)
    by_asset: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in bundle_rows:
        by_asset.setdefault((r["repo"], r["asset"]), []).append(r)

    synth: list[dict[str, Any]] = []
    asset_keys = [k for k, v in by_asset.items() if len(v) >= 2]
    rng.shuffle(asset_keys)

    for key in asset_keys:
        if len(synth) >= max_rows:
            break
        group = by_asset[key]
        # Collect true symbol names & gold property proposals per cluster
        cluster_syms: list[dict[str, dict[str, Any]]] = []
        cluster_props: list[dict[str, str]] = []
        for r in group:
            tgt = json.loads(r["assistant_target"])
            orig_units = extract_original_units_from_row(r)
            syms: dict[str, dict[str, Any]] = {}
            props: dict[str, str] = {}
            for uid, spec in (tgt.get("units") or {}).items():
                emitted = uid.split("::", 1)[-1].split("@", 1)[0]
                rname = str(spec.get("restored_name") or "").strip()
                if emitted and rname and emitted != rname:
                    syms[emitted] = {"restored_name": rname, "summary": spec.get("summary") or "", "verified": True}
                orig = orig_units.get(uid, "")
                tcode = str(spec.get("code") or "")
                if orig and tcode:
                    v = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig, "cand_code": tcode, "allow_tested": False})
                    for pk, pv in (v.get("prop_proposals") or {}).items():
                        props[pk] = pv
            cluster_syms.append(syms)
            cluster_props.append(props)

        # Pick 1-2 target clusters in this asset and inject sibling clusters' known symbols & props!
        for idx in range(1, len(group)):
            if len(synth) >= max_rows:
                break
            r = group[idx]
            known_syms: dict[str, dict[str, Any]] = {}
            known_props: dict[str, str] = {}
            for j in range(len(group)):
                if j == idx:
                    continue
                known_syms.update(cluster_syms[j])
                known_props.update(cluster_props[j])
            user_text = r["messages"][1]["content"]
            mentioned = set(IDENT_RE.findall(user_text))
            rel_syms = {k: v for k, v in known_syms.items() if k in mentioned}
            ren_keys = extract_renamable_keys_from_row(r)
            rel_props = {k: v for k, v in known_props.items() if k in (ren_keys | mentioned)}
            if not rel_syms and not rel_props:
                continue

            # Inject the exact canonical sections right before `## Units To Restore Jointly`
            marker = "## Units To Restore Jointly"
            pos = user_text.find(marker)
            if pos < 0:
                continue
            extra_blocks: list[str] = []
            if rel_syms and "## Connected Known Symbols" not in user_text:
                extra_blocks.append(
                    "## Connected Known Symbols\n"
                    + json.dumps(dict(list(rel_syms.items())[:40]), ensure_ascii=False, separators=(",", ":"))
                )
            if rel_props and "## Already-Restored Property Keys" not in user_text:
                extra_blocks.append(
                    "## Already-Restored Property Keys (reuse these exact names)\n"
                    + json.dumps(dict(list(rel_props.items())[:24]), ensure_ascii=False, separators=(",", ":"))
                )
            if not extra_blocks:
                continue
            new_user = user_text[:pos] + "\n\n".join(extra_blocks) + "\n\n" + user_text[pos:]
            new_row = dict(r)
            new_row["messages"] = [dict(r["messages"][0]), {"role": "user", "content": new_user}]
            new_row["source_track"] = "v2_1_prior_wave2"
            new_row["source_bucket"] = "prior_wave2_consistency"
            new_row["prior_sym_count"] = len(rel_syms)
            new_row["prior_prop_count"] = len(rel_props)
            synth.append(new_row)
    return synth


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--webpack-dir", type=Path, default=Path(".local/sourcemedic-v2-webpack-corpus"))
    ap.add_argument("--hard-dir", type=Path, default=Path(".local/sourcemedic-v2-hard-compilers"))
    ap.add_argument("--base-train", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2/train.jsonl"))
    ap.add_argument("--base-dev", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2/dev.jsonl"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-1-dataset"))
    ap.add_argument("--seed", type=int, default=2026)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    dev_repos = {json.loads(l)["repo"] for l in args.base_dev.read_text(encoding="utf-8").splitlines() if l.strip()}
    heldout_repos = {"docmost__docmost", "yqnn__svg-path-editor"}

    wp_manifest = json.loads((args.webpack_dir / "manifest.json").read_text(encoding="utf-8"))
    hard_manifest = json.loads((args.hard_dir / "hard_manifest.json").read_text(encoding="utf-8"))

    # 1) Build unseen dev_props.jsonl
    dev_prop_rows, dev_errs = _build_rows_from_manifest(
        args.webpack_dir / "dev",
        wp_manifest.get("dev_items") or [],
        profiles_allow=None,
        split="dev",
        max_clusters_per_variant=16,
        source_bucket="dev_props_webpack",
    )
    dev_repos |= {r["repo"] for r in dev_prop_rows}
    print(f"[1/5] dev_props: {len(dev_prop_rows)} clusters, errors={len(dev_errs)}", flush=True)

    # 2) Build train Webpack 5 + webpack_mangle_props clusters
    wp_train_rows, wp_errs = _build_rows_from_manifest(
        args.webpack_dir / "train",
        wp_manifest.get("train_items") or [],
        profiles_allow=None,
        split="train",
        max_clusters_per_variant=16,
        source_bucket="webpack_mangle",
    )
    wp_train_rows = [r for r in wp_train_rows if r["repo"] not in dev_repos and r["repo"] not in heldout_repos]
    print(f"[2/5] webpack train: {len(wp_train_rows)} clusters, errors={len(wp_errs)}", flush=True)

    # 3) Re-prepare Track 4 `closure_advanced` & `terser_mangle_props` with live `renamable_properties`
    hard_prop_rows, hard_errs = _build_rows_from_manifest(
        args.hard_dir,
        hard_manifest.get("items") or [],
        profiles_allow={"closure_advanced", "terser_mangle_props"},
        split="train",
        max_clusters_per_variant=16,
        source_bucket="hard_props_enriched",
    )
    hard_prop_rows = [r for r in hard_prop_rows if r["repo"] not in dev_repos and r["repo"] not in heldout_repos]
    print(f"[3/5] enriched closure_advanced + terser_mangle_props: {len(hard_prop_rows)} clusters, errors={len(hard_errs)}", flush=True)

    # 4) Synthesize `prior_build` / Wave-2 consistency rows across Webpack + property-mangled + base bundles
    base_train_all = [json.loads(l) for l in args.base_train.read_text(encoding="utf-8").splitlines() if l.strip()]
    base_train_all = [r for r in base_train_all if r["repo"] not in dev_repos and r["repo"] not in heldout_repos]

    rpc = get_rpc_pool(size=1)
    prior_pool = list(wp_train_rows) + list(hard_prop_rows) + rng.sample(base_train_all, min(600, len(base_train_all)))
    prior_rows = _synthesize_prior_and_wave2_rows(prior_pool, rpc=rpc, max_rows=360, seed=args.seed)
    rpc.close()
    print(f"[4/5] synthesized prior/wave-2 consistency: {len(prior_rows)} clusters", flush=True)

    # 5) High-`type_names` focus slice + balanced 10-compiler / multimodal replay from base v2 train
    type_rich = [r for r in base_train_all if int(r.get("type_name_count") or 0) > 0]
    rng.shuffle(type_rich)
    type_slice = type_rich[:420]
    type_ids = {(r["repo"], r["asset"], r["cluster_id"]) for r in type_slice}

    by_track: dict[str, list[dict[str, Any]]] = {}
    for r in base_train_all:
        if (r["repo"], r["asset"], r["cluster_id"]) in type_ids:
            continue
        by_track.setdefault(r.get("source_track") or "other", []).append(r)
    replay_rows: list[dict[str, Any]] = []
    # Keep proportional representation across all compiler/obfuscator families
    for tr, rlist in sorted(by_track.items()):
        rng.shuffle(rlist)
        cap = 95 if tr in ("oss_production_bundle", "oss_fresh_esbuild", "oss_fresh_terser", "multimodal_web_app_v2") else 65
        replay_rows.extend(rlist[:cap])
    print(f"[5/5] type_rich={len(type_slice)}, replay={len(replay_rows)}", flush=True)

    # Combine, verify zero dev/heldout overlap, and shuffle
    combined = wp_train_rows + hard_prop_rows + prior_rows + type_slice + replay_rows
    overlap = {r["repo"] for r in combined} & (dev_repos | heldout_repos)
    if overlap:
        raise RuntimeError(f"Leakage detected: {overlap}")
    rng.shuffle(combined)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    train_out = args.out_dir / "train_v2_1.jsonl"
    dev_props_out = args.out_dir / "dev_props.jsonl"
    train_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in combined) + "\n", encoding="utf-8")
    dev_props_out.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in dev_prop_rows) + "\n", encoding="utf-8")

    # Summary stats
    n_renamable_train = sum(1 for r in combined if "## Safe Renamable Property Keys" in r["messages"][1]["content"])
    n_known_props_train = sum(1 for r in combined if "## Already-Restored Property Keys" in r["messages"][1]["content"])
    n_renamable_dev = sum(1 for r in dev_prop_rows if "## Safe Renamable Property Keys" in r["messages"][1]["content"])

    manifest = {
        "schema_version": "sourcemedic.v2_1.dataset.v1",
        "train_jsonl": str(train_out),
        "dev_props_jsonl": str(dev_props_out),
        "train_clusters": len(combined),
        "train_repos": len({r["repo"] for r in combined}),
        "train_with_renamable_properties_prompt": n_renamable_train,
        "train_with_known_prop_names_prompt": n_known_props_train,
        "train_with_type_names": sum(1 for r in combined if int(r.get("type_name_count") or 0) > 0),
        "train_with_screenshot": sum(1 for r in combined if r.get("screenshot_path")),
        "train_by_track": dict(Counter(r.get("source_track", "?") for r in combined)),
        "dev_props_clusters": len(dev_prop_rows),
        "dev_props_repos": sorted({r["repo"] for r in dev_prop_rows}),
        "dev_props_with_renamable_properties_prompt": n_renamable_dev,
        "dev_props_by_profile": dict(Counter(r.get("compiler_variant", "?") for r in dev_prop_rows)),
        "train_dev_overlap": 0,
        "heldout_touched": False,
        "errors": (dev_errs + wp_errs + hard_errs)[:25],
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2), flush=True)


if __name__ == "__main__":
    main()
