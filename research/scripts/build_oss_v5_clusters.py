#!/usr/bin/env python3
"""Build production-aligned dual-mode (`rewrite` + `rename_manifest`) training clusters from the
expanded real-world OSS v5 corpora:
  1. `.local/sourcemedic-oss-hard-v5/` (8 hard profiles across ~250 real OSS packages:
     `terser_mangle_props` WITH exact `prop_map.json`, `closure_advanced`, `closure_simple`,
     `js_confuser`, `obf_mangled_sa`, `obf_extreme`, `swc_es5`, `webpack5_mangle_exports`)
  2. `.local/sourcemedic-oss-wave5/` and `.local/sourcemedic-oss-wave5b/` (`esbuild_minify`,
     `terser_mangle`, `obfuscated`)

Uses the EXACT latest production `structural-prepare` RPC, `ManifestHelperWorker`, and
`SelectiveMergeWorker`, and resolves `terser_mangle_props` property families directly against
Terser's exact `nameCache` (`prop_map.json`) when AST alignment alone omits any family.

Strictly enforces ZERO overlap with sealed heldout, dev repos, and Wide Bench apps.
Memory-safe: single-process streaming JSONL output, resumable per repo+profile.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_athelas_v2_3_dataset import (  # noqa: E402
    ManifestHelperWorker,
    _build_gold_manifest_from_proven,
)
from build_cluster_training_rows import (  # noqa: E402
    _SpanIndex,
    _has_prompt_path_leak,
    _load_truth_spans,
    adapt_cluster_external_refs,
    extract_authored_types,
    get_ts_stripper,
    match_latent_types_to_authored,
)
from cluster_prompt import build_cluster_messages  # noqa: E402
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from structural_restorer import prompt_pack, tier_of  # noqa: E402

IDENT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")

# Hard exclusion blocklist (sealed heldout + all dev repos + Wide Bench v2 apps)
FORBIDDEN_REPOS = {
    "docmost", "docmost__docmost", "svg-path-editor", "yqnn__svg-path-editor",
    "telegram-tt", "ajaxy__telegram-tt", "chartdb", "chartdb__chartdb",
    "gramps-web", "immer", "immerjs__immer", "lemmy-ui", "lemmynet__lemmy-ui",
    "dashy", "lissy93__dashy", "uptime-kuma", "louislam__uptime-kuma",
    "nerimity", "nerimity-web", "nerimity__nerimity-web", "pinafore", "nolanlawson__pinafore",
    "opensheetmusicdisplay", "opensheetmusicdisplay__opensheetmusicdisplay",
    "photoview", "photoview__photoview", "redoc", "wealthfolio", "wealthfolio__wealthfolio",
    "dev-flight-dispatch", "dev-marina-berths", "dev-microgrid-inverter",
    "dev-podcast-chapters", "dev-spectroscopy-peaks", "dev-warehouse-slotting",
    "v2-analytics-api-latency", "v2-canvas-circuit-bench", "v2-kanban-release-train",
    "v2-scheduler-nurse-shifts", "v2-table-pharmacy-dispensary", "v2-wizard-cloud-sizing",
}


def _is_forbidden(repo: str, slug: str) -> bool:
    for s in (repo.lower().strip(), slug.lower().strip()):
        unpref = s.replace("npm__", "")
        if s in FORBIDDEN_REPOS or unpref in FORBIDDEN_REPOS:
            return True
    return False


_TEMP_PATH_RE = re.compile(
    r"^(?:.*/)?(?:\.local/[^/]+/[^/]+/(?:source|src|pkg|package)/|(?:tmp|work|pkg|package)/)+",
    re.I,
)


def _clean_authored_path(raw: str) -> str:
    """Strip local build/staging wrapper prefixes (e.g. `home/werg/.../.local/sourcemedic-wave15-oss/<pkg>/source/`) so module paths stay repo-relative."""
    s = str(raw or "").replace("\\", "/").lstrip("/")
    s = _TEMP_PATH_RE.sub("", s)
    while s.startswith("./") or s.startswith("../"):
        s = s.split("/", 1)[1] if "/" in s else s
    if not s:
        return "src/index.js"
    if "/" not in s:
        return f"src/{s}"
    return s


_SM_EXP_LHS_RE = re.compile(r"\bwindow\.__sm_exp_[A-Za-z0-9_$]+\s*=")
_TRAIL_EXPORT_RE = re.compile(r"\bexport\s*\{[^}]*\}\s*;?\s*$", re.S)


def _close_world_for_prop_analysis(code: str, profile: str) -> str:
    """Zero-offset-shift transform removing synthetic `window.__sm_exp_*` keep-alive stubs and trailing
    ESM `export {...}` tails on `closure_advanced` / `terser_mangle_props` library bundles so
    `analyzeRenamableProperties` models closed-world browser app bundles without shifting any byte
    offsets in `pairs.jsonl`. Replacing only the LHS (`window.__sm_exp_*=` -> `var _kN=` padded to
    identical length) preserves valid syntax even when Closure inlines multi-statement functions."""
    if profile not in ("terser_mangle_props", "closure_advanced"):
        return code
    counter = [0]

    def _lhs_repl(m: re.Match[str]) -> str:
        counter[0] += 1
        stub = f"var _k{counter[0]}="
        raw = m.group(0)
        return stub.ljust(len(raw)) if len(stub) <= len(raw) else raw

    out = _SM_EXP_LHS_RE.sub(_lhs_repl, code)
    out = _TRAIL_EXPORT_RE.sub(lambda m: " " * len(m.group(0)), out)
    return out


def _enrich_family_props_from_namecache(
    ren_props: list[dict[str, Any]],
    fam_props: dict[str, str],
    prop_map: dict[str, str] | None,
) -> dict[str, str]:
    """Fill missing safe property families from exact Terser `nameCache` reverse map (`mangled -> orig`)."""
    out = dict(fam_props or {})
    if not prop_map or not ren_props:
        return out
    for entry in ren_props:
        if not isinstance(entry, dict):
            continue
        fam = str(entry.get("family") or "").strip()
        key = str(entry.get("key") or "").strip()
        if not fam or not key or fam in out:
            continue
        orig = prop_map.get(key)
        if isinstance(orig, str) and len(orig) >= 2 and orig != key and IDENT_RE.match(orig):
            out[fam] = orig
    return out


def build_asset_dual_rows(
    *,
    code: str,
    asset_name: str,
    pairs_path: Path,
    profile: str,
    repo: str,
    authored_types: list[dict[str, Any]],
    prop_map: dict[str, str] | None,
    rpc: Any,
    merger: SelectiveMergeWorker,
    helper: ManifestHelperWorker,
    max_clusters: int,
    stats: Counter,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    spans = _load_truth_spans(pairs_path, asset_name, allow_split="train")
    if not spans:
        return [], []
    span_idx = _SpanIndex(spans)
    prep_code = _close_world_for_prop_analysis(code, profile)
    prep = rpc.call("structural-prepare", {
        "code": prep_code,
        "asset_name": asset_name,
        "max_cluster_units": 4,
        "max_cluster_chars": 3500,
    })
    if not prep or not prep.get("ok"):
        return [], []

    raw_spans = prep.get("unit_spans") or {}
    unit_spans = raw_spans if isinstance(raw_spans, dict) else {u["unit_id"]: u for u in raw_spans}
    truth_by_uid: dict[str, dict[str, Any]] = {}
    truth_by_emitted: dict[str, dict[str, Any]] = {}
    emitted_counts: Counter = Counter()

    for uid, us in unit_spans.items():
        em = us.get("name") or ""
        if em:
            emitted_counts[em] += 1
        s_start = us.get("shipped_start") if us.get("shipped_start") is not None else us.get("start")
        s_end = us.get("shipped_end") if us.get("shipped_end") is not None else us.get("end")
        if s_start is None or s_end is None:
            continue
        m = span_idx.match(int(s_start), int(s_end))
        if m is None and us.get("start") is not None and us.get("end") is not None:
            m = span_idx.match(int(us["start"]), int(us["end"]))
        if m:
            truth_by_uid[uid] = m
            if em:
                truth_by_emitted[em] = m

    if not truth_by_uid:
        return [], []

    packs = prep.get("cluster_packs") or []
    # Prioritize packs with renamable_properties (especially for terser_mangle_props & closure_advanced!)
    scored_packs = []
    for p in packs:
        p_units = p.get("units") or []
        matched = sum(1 for u in p_units if u["unit_id"] in truth_by_uid)
        if not matched:
            continue
        n_props = len(p.get("renamable_properties") or [])
        scored_packs.append((1 if n_props > 0 else 0, n_props, matched, len(p_units), p))
    scored_packs.sort(key=lambda t: (t[0], t[1], t[2], t[3]), reverse=True)

    stripper = get_ts_stripper()
    needed_uids: list[str] = []
    seen_u: set[str] = set()
    for _, _, _, _, pack in scored_packs[: max_clusters * 2]:
        for u in pack.get("units") or []:
            uid = u["unit_id"]
            if uid in truth_by_uid and uid not in seen_u:
                seen_u.add(uid)
                needed_uids.append(uid)

    stripped_by_uid: dict[str, str] = {}
    if needed_uids:
        res_list = stripper.strip_batch([truth_by_uid[uid]["source"] for uid in needed_uids])
        for uid, res in zip(needed_uids, res_list):
            if res.get("ok") and res.get("code"):
                stripped_by_uid[uid] = res["code"]

    rw_rows: list[dict[str, Any]] = []
    mn_rows: list[dict[str, Any]] = []

    for _, _, _, _, pack in scored_packs:
        if len(rw_rows) >= max_clusters:
            break
        p_units = pack.get("units") or []
        cluster_uids = {u["unit_id"] for u in p_units}
        external_authored_to_emitted: dict[str, str] = {}
        for other_uid, m in truth_by_uid.items():
            if other_uid in cluster_uids:
                continue
            em = (unit_spans.get(other_uid) or {}).get("name") or ""
            if em and m["suggested_name"] != em:
                external_authored_to_emitted[m["suggested_name"]] = em

        ren_props = pack.get("renamable_properties") or []
        ren_keys = [p["key"] for p in ren_props if isinstance(p, dict) and p.get("key")]

        units_target: dict[str, Any] = {}
        orig_units: dict[str, str] = {}
        matched_paths: list[str] = []
        valid_uids: list[str] = []

        for u in p_units:
            uid = u["unit_id"]
            orig = u.get("code") or ""
            m = truth_by_uid.get(uid)
            clean_src = stripped_by_uid.get(uid)
            if not m or not clean_src or not orig:
                continue
            adapted = adapt_cluster_external_refs(clean_src, external_authored_to_emitted)
            chosen_proven = None
            for cand in ([adapted, clean_src] if adapted != clean_src else [clean_src]):
                chk = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig, "cand_code": cand, "allow_tested": False})
                if tier_of(chk) == "proven":
                    chosen_proven = cand
                    break
            if chosen_proven is None:
                merged = merger.merge(orig, orig, adapted, unit_id=uid, renamable_keys=ren_keys or None)
                if merged.get("ok") and merged.get("tier") == "proven":
                    chosen_proven = merged["code"]
            if chosen_proven is None:
                continue

            valid_uids.append(uid)
            clean_ap = _clean_authored_path(m["authored_path"])
            matched_paths.append(clean_ap)
            orig_units[uid] = orig
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {clean_ap}",
                "code": chosen_proven,
            }

        if not valid_uids:
            continue

        type_names_target = match_latent_types_to_authored(pack.get("latent_types") or [], authored_types or [])
        cluster_callee_by_name: dict[str, dict[str, Any]] = {}
        for uid in valid_uids:
            for cid_target in (unit_spans.get(uid) or {}).get("callee_ids") or []:
                tm = truth_by_uid.get(cid_target)
                cname = (unit_spans.get(cid_target) or {}).get("name")
                if tm and cname:
                    cluster_callee_by_name[cname] = tm

        callee_hints_target: dict[str, dict[str, str]] = {}
        for ext in pack.get("external_callees_to_name") or []:
            em = ext.get("emitted")
            if not em:
                continue
            tm = cluster_callee_by_name.get(em)
            if tm is None and emitted_counts.get(em, 0) == 1:
                tm = truth_by_emitted.get(em)
            if tm and tm["suggested_name"] != em:
                callee_hints_target[em] = {"name": tm["suggested_name"], "role": f"helper in {_clean_authored_path(tm['authored_path'])}"}

        dominant_path = Counter(matched_paths).most_common(1)[0][0]
        supervised_pack = dict(pack)
        supervised_pack["units"] = [u for u in p_units if u["unit_id"] in units_target]
        supervised_pack["external_callees_to_name"] = [
            c for c in (pack.get("external_callees_to_name") or []) if c.get("emitted") in callee_hints_target
        ]

        msgs_rewrite = build_cluster_messages(prompt_pack(supervised_pack), mode="rewrite")
        if _has_prompt_path_leak(msgs_rewrite, [dominant_path, *matched_paths]):
            stats["leak_dropped"] += 1
            continue

        base_tgt = {
            "module_path": dominant_path,
            "module_summary": f"Recovered module {dominant_path} ({len(valid_uids)} functions)",
            "units": units_target,
            "type_names": type_names_target,
            "callee_hints": callee_hints_target,
        }
        manifest_tgt, _um, fam_props = _build_gold_manifest_from_proven(
            orig_units=orig_units,
            tgt=base_tgt,
            renamable_entries=ren_props,
            helper=helper,
        )
        # Enrich with exact Terser nameCache ground-truth property mappings!
        fam_props = _enrich_family_props_from_namecache(ren_props, fam_props, prop_map)
        base_tgt["property_names"] = fam_props
        if manifest_tgt:
            manifest_tgt["property_names"] = fam_props

        # Drop contradictory rows where Safe Renamable Property Keys are prompted yet we have zero gold property_names
        if ren_props and not fam_props and profile in ("terser_mangle_props", "closure_advanced"):
            stats["empty_prop_dropped"] += 1
            continue

        common = {
            "split": "train",
            "repo": repo,
            "asset": asset_name,
            "cluster_id": pack["cluster_id"],
            "module_path": dominant_path,
            "source_track": f"oss_v5_{profile}",
            "compiler_variant": profile,
            "source_bucket": f"oss_v5_{profile}",
            "unit_count": len(valid_uids),
            "type_name_count": len(type_names_target),
            "callee_hint_count": len(callee_hints_target),
            "prop_family_count": len(fam_props),
            "target_tiers": {"proven": len(valid_uids)},
            "screenshot_path": None,
            "original_units": orig_units,
        }
        rw_rows.append({
            **common,
            "cluster_mode": "rewrite",
            "messages": msgs_rewrite,
            "assistant_target": json.dumps(base_tgt, ensure_ascii=False),
        })
        stats[f"rw_{profile}"] += 1
        if fam_props:
            stats[f"rw_with_props_{profile}"] += 1

        if manifest_tgt:
            msgs_manifest = build_cluster_messages(prompt_pack(supervised_pack), mode="rename_manifest")
            mn_rows.append({
                **common,
                "cluster_mode": "rename_manifest",
                "source_bucket": f"oss_v5_{profile}_manifest",
                "messages": msgs_manifest,
                "assistant_target": json.dumps(manifest_tgt, ensure_ascii=False),
            })
            stats[f"mn_{profile}"] += 1
            if fam_props:
                stats[f"mn_with_props_{profile}"] += 1

    return rw_rows, mn_rows


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hard-dirs", default=".local/sourcemedic-oss-hard-v5,.local/sourcemedic-oss-hard-v5b")
    ap.add_argument("--fresh-dirs", default=".local/sourcemedic-oss-wave5,.local/sourcemedic-oss-wave5b")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-oss-v5-clusters")
    ap.add_argument("--max-clusters-per-variant", type=int, default=10)
    ap.add_argument("--max-bundle-bytes", type=int, default=320_000)
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)
    rw_path = args.out_dir / "oss_v5_rewrite.jsonl"
    mn_path = args.out_dir / "oss_v5_manifest.jsonl"
    done_path = args.out_dir / "completed_keys.txt"

    completed: set[str] = set()
    if done_path.is_file():
        completed = {l.strip() for l in done_path.read_text(encoding="utf-8").splitlines() if l.strip()}

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    helper = ManifestHelperWorker()
    stats = Counter()
    t0 = time.time()

    # Collect tasks: (key, repo, slug, profile, asset_file, pairs_path, prop_map_path, source_dir, cap)
    tasks: list[tuple[str, str, str, str, Path, Path, Path | None, Path | None, int]] = []

    # 1. Hard-profile real OSS bundles (priority!)
    for hd_str in args.hard_dirs.split(","):
        hd_str = hd_str.strip()
        if not hd_str:
            continue
        hard_dir = REPO_ROOT / hd_str
        hard_manifest = hard_dir / "hard_v5_manifest.json"
        if not hard_manifest.is_file():
            continue
        hm = json.loads(hard_manifest.read_text(encoding="utf-8"))
        for item in hm.get("items") or []:
            slug = str(item["slug"])
            repo = str(item["repo"])
            if _is_forbidden(repo, slug):
                continue
            item_dir = hard_dir / slug
            src_dir = item_dir / "source" if (item_dir / "source").is_dir() else None
            for prof, vinfo in (item.get("variants") or {}).items():
                vdir = item_dir / "variants" / prof
                asset_file = vdir / vinfo["asset"]
                pairs_path = vdir / "pairs.jsonl"
                prop_map_path = vdir / "prop_map.json" if (vdir / "prop_map.json").is_file() else None
                if asset_file.is_file() and pairs_path.is_file():
                    cap = 14 if prof in ("terser_mangle_props", "closure_advanced", "js_confuser", "webpack5_mangle_exports") else args.max_clusters_per_variant
                    tasks.append((f"hard:{slug}:{prof}", repo, slug, prof, asset_file, pairs_path, prop_map_path, src_dir, cap))

    # 2. Fresh Wave 5 + Wave 5B esbuild / terser_mangle / obfuscated bundles
    for d_str in args.fresh_dirs.split(","):
        d_str = d_str.strip()
        if not d_str:
            continue
        fdir = REPO_ROOT / d_str
        fm_path = fdir / "corpus_manifest.json"
        if not fm_path.is_file():
            continue
        fm = json.loads(fm_path.read_text(encoding="utf-8"))
        for p in fm.get("packages") or []:
            if not p.get("ok"):
                continue
            slug = str(p["slug"])
            repo = str(p.get("repo") or f"npm__{slug}")
            if _is_forbidden(repo, slug):
                continue
            pdir = fdir / slug
            src_dir = pdir / "source" if (pdir / "source").is_dir() else None
            for vname in ("terser_mangle", "esbuild_minify", "obfuscated"):
                vdir = pdir / "variants" / vname
                pairs_path = vdir / "pairs.jsonl"
                if not pairs_path.is_file():
                    continue
                js_files = [f for f in sorted(vdir.glob("*.js")) if not f.name.endswith(".map")]
                if not js_files:
                    continue
                tasks.append((f"fresh:{slug}:{vname}", repo, slug, vname, js_files[0], pairs_path, None, src_dir, 6))

    print(f"Total asset-profile tasks: {len(tasks)} (already completed: {len(completed)})", flush=True)
    authored_cache: dict[str, list[dict[str, Any]]] = {}

    try:
        with rw_path.open("a", encoding="utf-8") as frw, mn_path.open("a", encoding="utf-8") as fmn, done_path.open("a", encoding="utf-8") as fdone:
            for idx, (tkey, repo, slug, prof, asset_file, pairs_path, prop_map_path, src_dir, cap) in enumerate(tasks, 1):
                if tkey in completed:
                    continue
                if asset_file.stat().st_size > args.max_bundle_bytes or asset_file.stat().st_size < 120:
                    fdone.write(tkey + "\n")
                    fdone.flush()
                    continue
                if slug not in authored_cache:
                    authored_cache[slug] = extract_authored_types(src_dir) if src_dir else []
                prop_map = None
                if prop_map_path and prop_map_path.is_file():
                    try:
                        prop_map = json.loads(prop_map_path.read_text(encoding="utf-8"))
                    except Exception:
                        prop_map = None
                try:
                    code = asset_file.read_text(encoding="utf-8", errors="ignore")
                    rw_rows, mn_rows = build_asset_dual_rows(
                        code=code,
                        asset_name=asset_file.name,
                        pairs_path=pairs_path,
                        profile=prof,
                        repo=repo,
                        authored_types=authored_cache[slug],
                        prop_map=prop_map,
                        rpc=rpc,
                        merger=merger,
                        helper=helper,
                        max_clusters=cap,
                        stats=stats,
                    )
                    for r in rw_rows:
                        frw.write(json.dumps(r, ensure_ascii=False) + "\n")
                    for r in mn_rows:
                        fmn.write(json.dumps(r, ensure_ascii=False) + "\n")
                    frw.flush()
                    fmn.flush()
                except Exception as exc:
                    stats["errors"] += 1
                    if stats["errors"] <= 20:
                        print(f"  WARN {tkey}: {str(exc)[:120]}", flush=True)
                fdone.write(tkey + "\n")
                fdone.flush()
                if idx % 25 == 0 or idx == len(tasks):
                    rw_tot = sum(v for k, v in stats.items() if k.startswith("rw_") and not k.startswith("rw_with_props_"))
                    mn_tot = sum(v for k, v in stats.items() if k.startswith("mn_") and not k.startswith("mn_with_props_"))
                    prop_tot = sum(v for k, v in stats.items() if k.startswith("rw_with_props_"))
                    print(f"[{idx}/{len(tasks)} {time.time()-t0:.0f}s] rw={rw_tot} mn={mn_tot} with_props={prop_tot} err={stats['errors']}", flush=True)
    finally:
        merger.close()
        helper.close()

    summary = {
        "elapsed_s": round(time.time() - t0, 1),
        "stats": dict(stats),
        "rewrite_rows": sum(1 for _ in rw_path.open("rb")) if rw_path.is_file() else 0,
        "manifest_rows": sum(1 for _ in mn_path.open("rb")) if mn_path.is_file() else 0,
    }
    (args.out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print("COMPLETE:", json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
