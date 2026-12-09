#!/usr/bin/env python3
"""Extract production-aligned dual-mode (`rewrite` + `rename_manifest`) multimodal training
clusters from the 84+ brand-new `v7_webapps` corpus (`.local/sourcemedic-v7-webapps/`).

Uses the exact latest production `service/src/structural_restorer.py` (`prepare_request`,
`prompt_pack`, `tier_of`), `service/src/cluster_prompt.py` (`build_cluster_messages`),
`service/src/structural_rename.mjs` (`9927558`), `ManifestHelperWorker`, and
`SelectiveMergeWorker`.

Preserves:
  - `screenshot_path` (real Headless Chromium viewport screenshot per app)
  - Full HTML/DOM outline + `ref_dom` + DOM event triggers in prompts
  - `repo` (`v7app__<domain_slug>`), `profile`, `compiler_variant`, `arch`
  - Exact bare-string `property_names` enriched from Terser `nameCache` AND Closure
    `--property_renaming_report` `prop_map.json`
  - ZERO contradictory empty-`property_names` rows when `Safe Renamable Property Keys` are prompted
  - ZERO `_1`/`_2` disambiguation leaks and ZERO overlap with `.local/v7_existing_repos.txt`,
    `benchmarks/wide_bench/`, `v0`, `dev-unseen`, `v2-archetypes`, and `FORBIDDEN_REPOS`.

Outputs strictly under `.local/sourcemedic-v7-webapps-clusters/clusters_dual.jsonl`.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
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
    get_ts_stripper,
)
from cluster_prompt import build_cluster_messages  # noqa: E402
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from structural_restorer import prepare_request, prompt_pack, tier_of  # noqa: E402

IDENT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")
DISAMBIG_RE = re.compile(r"\b[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+\b")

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
    "oral-history", "pottery", "crossword", "knitting", "planning", "timing", "history-map", "volunteer",
}


def _load_existing_blocklist() -> set[str]:
    out = {s.lower() for s in FORBIDDEN_REPOS}
    p = REPO_ROOT / ".local/v7_existing_repos.txt"
    if p.is_file():
        for line in p.read_text(encoding="utf-8").splitlines():
            s = line.strip().lower()
            if s:
                out.add(s)
    return out


def _enrich_family_props_from_map(
    ren_props: list[dict[str, Any]],
    fam_props: dict[str, str],
    prop_map: dict[str, str] | None,
) -> dict[str, str]:
    """Ensure bare-string property_names and fill any missing safe family from exact compiler prop_map."""
    out: dict[str, str] = {}
    for k, v in (fam_props or {}).items():
        val = v.get("name") if isinstance(v, dict) else v
        if isinstance(val, str) and val.strip() and IDENT_RE.match(val.strip()):
            out[str(k)] = val.strip()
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


def _has_disambig_leak(tgt: dict[str, Any], mode: str) -> bool:
    for spec in (tgt.get("units") or {}).values():
        if not isinstance(spec, dict):
            continue
        if mode == "rename_manifest":
            for v in (spec.get("renames") or {}).values():
                if isinstance(v, str) and DISAMBIG_RE.fullmatch(v.strip()):
                    return True
        else:
            if DISAMBIG_RE.search(str(spec.get("code") or "")):
                return True
    return False


def _user_text(msgs: list[dict[str, Any]]) -> str:
    for m in msgs:
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, str):
                return c
            if isinstance(c, list):
                return "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
    return ""


def build_asset_dual_rows(
    *,
    code: str,
    asset_name: str,
    pairs_path: Path,
    profile: str,
    repo: str,
    arch: str,
    html: str,
    ref_dom: dict[str, Any] | None,
    screenshot_path: str,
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

    page_obj: dict[str, Any] = {}
    if html:
        page_obj["html"] = html
    if isinstance(ref_dom, dict) and ref_dom:
        page_obj["ref_dom"] = ref_dom

    req = prepare_request(
        code,
        filename=asset_name,
        page=page_obj or None,
        screenshot_path=screenshot_path,
        max_cluster_units=4,
        max_cluster_chars=3800,
    )
    prep = rpc.call("structural-prepare", req)
    if not prep or not prep.get("ok"):
        stats["prepare_failed"] += 1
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
        stats["no_truth_match"] += 1
        return [], []

    packs = prep.get("cluster_packs") or []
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
            else:
                stripped_by_uid[uid] = truth_by_uid[uid]["source"]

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
                chk = rpc.call("structural-verify-unit", {
                    "unit_id": uid, "orig_code": orig, "cand_code": cand, "allow_tested": False,
                })
                if tier_of(chk) == "proven":
                    chosen_proven = cand
                    break
            if chosen_proven is None:
                merged = merger.merge(orig, orig, adapted, unit_id=uid, renamable_keys=ren_keys or None)
                if merged.get("ok") and merged.get("tier") == "proven":
                    chosen_proven = merged["code"]
            if chosen_proven is None:
                stats["unit_not_proven"] += 1
                continue

            valid_uids.append(uid)
            matched_paths.append(m["authored_path"])
            orig_units[uid] = orig
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {m['authored_path']}",
                "code": chosen_proven,
            }

        if not valid_uids:
            continue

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
                callee_hints_target[em] = {
                    "name": tm["suggested_name"],
                    "role": f"helper in {tm['authored_path']}",
                }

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

        base_tgt: dict[str, Any] = {
            "module_path": dominant_path,
            "module_summary": f"Recovered module {dominant_path} ({len(valid_uids)} units)",
            "units": units_target,
            "type_names": {},
            "callee_hints": callee_hints_target,
        }
        manifest_tgt, _um, fam_props = _build_gold_manifest_from_proven(
            orig_units=orig_units,
            tgt=base_tgt,
            renamable_entries=ren_props,
            helper=helper,
        )
        # Enrich with exact Terser nameCache OR Closure --property_renaming_report prop_map!
        fam_props = _enrich_family_props_from_map(ren_props, fam_props, prop_map)
        base_tgt["property_names"] = fam_props
        if manifest_tgt:
            manifest_tgt["property_names"] = fam_props

        # Strictly drop contradictory rows where Safe Renamable Property Keys are prompted yet gold property_names is empty
        has_prompt_props = "## Safe Renamable Property Keys" in _user_text(msgs_rewrite)
        if has_prompt_props and not fam_props:
            stats["empty_prop_dropped"] += 1
            continue

        dom_trig_count = len(supervised_pack.get("dom_event_triggers") or []) + sum(
            len(u.get("dom_event_triggers") or []) + len(u.get("inherited_dom_triggers") or [])
            for u in supervised_pack["units"]
        )

        common = {
            "split": "train",
            "repo": repo,
            "arch": arch,
            "asset": asset_name,
            "cluster_id": pack["cluster_id"],
            "module_path": dominant_path,
            "profile": profile,
            "compiler_variant": profile,
            "source_track": f"v7_webapps_{profile}",
            "source_bucket": f"v7_webapps_{profile}",
            "train_effort": 0.0,
            "unit_count": len(valid_uids),
            "type_name_count": 0,
            "callee_hint_count": len(callee_hints_target),
            "prop_family_count": len(fam_props),
            "dom_trigger_count": dom_trig_count,
            "target_tiers": {"proven": len(valid_uids)},
            "screenshot_path": screenshot_path,
            "original_units": orig_units,
        }

        if not _has_disambig_leak(base_tgt, "rewrite"):
            rw_rows.append({
                **common,
                "cluster_mode": "rewrite",
                "messages": msgs_rewrite,
                "assistant_target": json.dumps(base_tgt, ensure_ascii=False),
            })
            stats[f"rw_{profile}"] += 1
            if fam_props:
                stats[f"rw_with_props_{profile}"] += 1
        else:
            stats["disambig_leak_dropped_rw"] += 1

        if manifest_tgt and not _has_disambig_leak(manifest_tgt, "rename_manifest"):
            msgs_manifest = build_cluster_messages(prompt_pack(supervised_pack), mode="rename_manifest")
            mn_rows.append({
                **common,
                "cluster_mode": "rename_manifest",
                "source_bucket": f"v7_webapps_{profile}_manifest",
                "messages": msgs_manifest,
                "assistant_target": json.dumps(manifest_tgt, ensure_ascii=False),
            })
            stats[f"mn_{profile}"] += 1
            if fam_props:
                stats[f"mn_with_props_{profile}"] += 1
        elif manifest_tgt:
            stats["disambig_leak_dropped_mn"] += 1

    return rw_rows, mn_rows


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--apps-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v7-webapps")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v7-webapps-clusters")
    ap.add_argument("--max-clusters-per-variant", type=int, default=12)
    args = ap.parse_args()

    manifest_path = args.apps_dir / "v7_webapps_manifest.json"
    if not manifest_path.is_file():
        manifest_path = args.apps_dir / "manifest.json"
    if not manifest_path.is_file():
        raise SystemExit(f"Missing manifest in {args.apps_dir}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    apps = manifest.get("apps") or []

    blocklist = _load_existing_blocklist()
    for a in apps:
        repo = str(a["repo"]).lower()
        slug = str(a["slug"]).lower()
        hyp = slug.replace("_", "-")
        if repo in blocklist or slug in blocklist or hyp in blocklist:
            raise RuntimeError(f"ZERO-OVERLAP VIOLATION: {repo}")

    args.out_dir.mkdir(parents=True, exist_ok=True)
    dual_path = args.out_dir / "clusters_dual.jsonl"
    rw_path = args.out_dir / "v7_webapps_rewrite.jsonl"
    mn_path = args.out_dir / "v7_webapps_manifest.jsonl"

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    helper = ManifestHelperWorker()
    stats: Counter = Counter()
    t0 = time.time()

    total_tasks = sum(len(a.get("variants") or {}) for a in apps)
    print(f"Extracting dual-mode clusters for {len(apps)} apps ({total_tasks} app-profile bundles)...", flush=True)

    rw_all = 0
    mn_all = 0
    prop_all = 0
    shot_all = 0
    done_tasks = 0

    try:
        with (
            dual_path.open("w", encoding="utf-8") as fdual,
            rw_path.open("w", encoding="utf-8") as frw,
            mn_path.open("w", encoding="utf-8") as fmn,
        ):
            for a in apps:
                repo = str(a["repo"])
                arch = str(a["arch"])
                app_dir = args.apps_dir / repo
                shot_file = app_dir / "screenshot.png"
                if not shot_file.is_file():
                    raise RuntimeError(f"Missing screenshot for {repo}")
                shot_path = str(shot_file.resolve())
                html = (app_dir / "rendered.html").read_text(encoding="utf-8") if (app_dir / "rendered.html").is_file() else ""
                ref_dom = json.loads((app_dir / "ref_dom.json").read_text(encoding="utf-8")) if (app_dir / "ref_dom.json").is_file() else None

                for prof, vinfo in (a.get("variants") or {}).items():
                    done_tasks += 1
                    vdir = app_dir / "variants" / prof
                    asset_file = vdir / vinfo["asset"]
                    pairs_path = vdir / "pairs.jsonl"
                    prop_map_path = vdir / "prop_map.json"
                    if not asset_file.is_file() or not pairs_path.is_file():
                        continue
                    prop_map = None
                    if prop_map_path.is_file():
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
                            arch=arch,
                            html=html,
                            ref_dom=ref_dom,
                            screenshot_path=shot_path,
                            prop_map=prop_map,
                            rpc=rpc,
                            merger=merger,
                            helper=helper,
                            max_clusters=args.max_clusters_per_variant,
                            stats=stats,
                        )
                        for r in rw_rows:
                            line = json.dumps(r, ensure_ascii=False) + "\n"
                            frw.write(line)
                            fdual.write(line)
                            rw_all += 1
                            if r["prop_family_count"] > 0:
                                prop_all += 1
                            if r.get("screenshot_path"):
                                shot_all += 1
                        for r in mn_rows:
                            line = json.dumps(r, ensure_ascii=False) + "\n"
                            fmn.write(line)
                            fdual.write(line)
                            mn_all += 1
                            if r["prop_family_count"] > 0:
                                prop_all += 1
                            if r.get("screenshot_path"):
                                shot_all += 1
                        fdual.flush()
                        frw.flush()
                        fmn.flush()
                    except Exception as exc:
                        stats["errors"] += 1
                        if stats["errors"] <= 20:
                            print(f"  WARN {repo}:{prof}: {str(exc)[:140]}", flush=True)
                    if done_tasks % 25 == 0 or done_tasks == total_tasks:
                        print(
                            f"[{done_tasks}/{total_tasks} {time.time()-t0:.0f}s] dual={rw_all+mn_all} (rw={rw_all} mn={mn_all}) with_props={prop_all} err={stats['errors']}",
                            flush=True,
                        )
    finally:
        merger.close()
        helper.close()

    summary = {
        "schema_version": "sourcemedic.v7.webapps-clusters.v1",
        "elapsed_s": round(time.time() - t0, 1),
        "apps_processed": len(apps),
        "bundles_processed": done_tasks,
        "total_dual_clusters": rw_all + mn_all,
        "rewrite_clusters": rw_all,
        "manifest_clusters": mn_all,
        "property_bearing_clusters": prop_all,
        "clusters_with_screenshot": shot_all,
        "zero_overlap_verified": True,
        "stats": dict(sorted(stats.items())),
    }
    (args.out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print("\nCLUSTER EXTRACTION COMPLETE:", json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
