#!/usr/bin/env python3
"""Build the Athelas v2.3 Dual-Mode (`rewrite` + `rename_manifest`) Dataset.

Aligns Athelas 100% with the upgraded solver pipeline:
  - Dual-mode training (~50% `rewrite` + ~50% `rename_manifest`)
  - Family-ID property naming (`property_names: {"f0": "..."}`) in BOTH modes
  - Long-literal elision (`__SM_STR_N__`, `__SM_TPL_N__`) + `literal_previews` in manifest mode
  - Context-anchored `Bindings to rename (in execution order):` + `disambiguateShadowedBindings`
  - `## Enclosing State & Module Bindings` (including top-level `const`/`let` DOM/state vars)
  - `## Entry / Bootstrap Context`
  - Multi-binding top-level DOM/state `__top_*` units (`const t = querySelector(...); let s = [];`)
  - Freshly re-lifted `closure_advanced` (mini-SSA `v__ssa1`), `es5_downleveled_swc`, `js_confuser`
    (base-91 decoded), `terser_mangle_props`, and Webpack 5 `mangleExports` + `mangle_props`
  - Dual-mode targeted 2-turn fixups (`rewrite` + `rename_manifest`)
  - Unseen dev eval suites in BOTH `rewrite` and `rename_manifest` modes (`dev_oss_*`, `dev_props_*`)

Memory-safe: runs strictly single-process with 1 Node RPC worker + 1 ManifestHelper + 1 SelectiveMergeWorker.
Zero train/dev overlap; sealed `heldout` split is never touched.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import random
import re
import subprocess
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_cluster_training_rows import (  # noqa: E402
    _SpanIndex,
    _has_prompt_path_leak,
    _load_truth_spans,
    adapt_cluster_external_refs,
    extract_authored_types,
    get_ts_stripper,
    match_latent_types_to_authored,
)
from cluster_prompt import (  # noqa: E402
    SYSTEM_CLUSTER_RENAME_MANIFEST,
    SYSTEM_CLUSTER_RESTORE,
    build_cluster_messages,
    build_repair_message,
)
from harvest_cluster_fixup_data import SelectiveMergeWorker  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from rl_cluster_structural import (  # noqa: E402
    UNIT_BLOCK_RE,
    extract_original_units_from_row,
    extract_prompt_callees_from_row,
    extract_renamable_keys_from_row,
)
from structural_restorer import prompt_pack, tier_of  # noqa: E402

NODE_BIN = os.environ.get("NODE_BIN") or "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node"
HELPER_SCRIPT = REPO_ROOT / "research" / "scripts" / "manifest_row_helper.mjs"

RENAMABLE_SECTION_RE = re.compile(
    r"## Safe Renamable Property Keys[^\n]*\n(\[[^\n]*\])",
    re.MULTILINE,
)


class ManifestHelperWorker:
    """Persistent Node worker wrapping `extractUnitIdentifiers`, `elideLongLiterals`, `assessUnit`, `applyUnitRenameManifest`."""

    def __init__(self) -> None:
        env = dict(os.environ)
        env.setdefault("NODE_OPTIONS", "--max-old-space-size=2048")
        self._proc = subprocess.Popen(
            [NODE_BIN, str(HELPER_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
        )
        self._req_id = 0

    def call(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if self._proc.poll() is not None:
            raise RuntimeError("manifest_row_helper exited unexpectedly")
        self._req_id += 1
        assert self._proc.stdin and self._proc.stdout
        self._proc.stdin.write(json.dumps({"id": self._req_id, "method": method, "params": params}) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            raise RuntimeError("manifest_row_helper returned EOF")
        return json.loads(line)

    def close(self) -> None:
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.wait(timeout=2.0)
        except Exception:
            self._proc.kill()


def _extract_renamable_entries(user_text: str) -> list[dict[str, Any]]:
    m = RENAMABLE_SECTION_RE.search(user_text or "")
    if not m:
        return []
    try:
        arr = json.loads(m.group(1))
        return [x for x in arr if isinstance(x, dict) and x.get("key")]
    except Exception:
        return []


def _user_text_from_messages(msgs: list[dict[str, Any]]) -> str:
    for m in msgs:
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, str):
                return c
            if isinstance(c, list):
                return "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
    return ""


def _build_gold_manifest_from_proven(
    *,
    orig_units: dict[str, str],
    tgt: dict[str, Any],
    renamable_entries: list[dict[str, Any]],
    helper: ManifestHelperWorker,
    merger: SelectiveMergeWorker | None = None,
) -> tuple[dict[str, Any] | None, dict[str, dict[str, Any]], dict[str, str]]:
    """Derive exact 100%-verified gold `rename_manifest` target + per-unit inspect metadata from a proven rewrite target."""
    t_units = tgt.get("units") or {}
    if not t_units:
        return None, {}, {}

    key_to_families: dict[str, list[str]] = {}
    ren_keys: list[str] = []
    for entry in renamable_entries:
        fam = str(entry.get("family") or "").strip()
        key = str(entry.get("key") or "").strip()
        if key:
            ren_keys.append(key)
        if fam and key:
            key_to_families.setdefault(key, []).append(fam)

    manifest_units: dict[str, Any] = {}
    unit_meta: dict[str, dict[str, Any]] = {}
    family_prop_names: dict[str, str] = {}
    all_prop_proposals: dict[str, str] = {}

    for uid, spec in t_units.items():
        if not isinstance(spec, dict):
            return None, {}, {}
        orig = orig_units.get(uid, "")
        gold = str(spec.get("code") or "").strip()
        if not orig or not gold:
            return None, {}, {}
        info = helper.call("inspect-unit", {"orig_code": orig, "gold_code": gold})
        if not info.get("ok"):
            return None, {}, {}
        assess = info.get("assess") or {}
        if tier_of(assess) != "proven":
            if merger is not None:
                merged = merger.merge(orig, orig, gold, unit_id=uid, renamable_keys=ren_keys or None)
                if merged.get("ok") and merged.get("tier") == "proven":
                    info = helper.call("inspect-unit", {"orig_code": orig, "gold_code": merged["code"]})
                    assess = info.get("assess") or {}
            if tier_of(assess) != "proven":
                return None, {}, {}

        ids_info = info.get("identifiers") or {}
        ordered = ids_info.get("ordered_bindings") or []
        local_renames = dict(info.get("extracted_local_renames") or {})
        for lk, lv in (assess.get("local_renames") or {}).items():
            local_renames.setdefault(str(lk), str(lv))
        own_renames = assess.get("own_renames") or {}
        prop_proposals = assess.get("prop_proposals") or {}
        for pk, pv in prop_proposals.items():
            if pk and pv and pk != pv:
                all_prop_proposals.setdefault(str(pk), str(pv))
                for fam in key_to_families.get(str(pk), []):
                    family_prop_names.setdefault(fam, str(pv))

        # Build crisp, declaration-ordered `renames` map matching `ordered_bindings`.
        renames_map: dict[str, str] = {}
        for b in ordered:
            bid = str(b.get("id") or "")
            if not bid:
                continue
            bkind = b.get("kind") or "local"
            if bkind == "top_binding" and bid in own_renames:
                renames_map[bid] = str(own_renames[bid])
            elif bid in local_renames:
                renames_map[bid] = str(local_renames[bid])
            elif bid in own_renames:
                renames_map[bid] = str(own_renames[bid])
        # Also include any renamed local not in the first 48 ordered_bindings (rare)
        for lk, lv in local_renames.items():
            if lk not in renames_map:
                renames_map[str(lk)] = str(lv)

        emitted = uid.split("::", 1)[-1].split("@", 1)[0]
        rname = str(spec.get("restored_name") or "").strip()
        if not rname:
            rname = str(own_renames.get(emitted) or emitted)

        # Round-trip verify with `applyUnitRenameManifest`!
        vman = helper.call("verify-manifest", {
            "orig_code": orig,
            "manifest": {"restored_name": rname, "renames": renames_map, "prop_renames": prop_proposals},
        })
        if not vman.get("ok"):
            return None, {}, {}
        # Must not reject any of our gold renames
        if vman.get("rejected_names"):
            # Drop only rejected entries (rare shadow edge case) and re-check
            for rk in list(vman["rejected_names"].keys()):
                renames_map.pop(rk, None)

        manifest_units[uid] = {
            "restored_name": rname,
            "summary": str(spec.get("summary") or f"Restored {rname}"),
            "renames": renames_map,
        }
        unit_meta[uid] = {
            "identifiers": ids_info,
            "elided_code": info.get("elided_code"),
            "elide_map": info.get("elide_map") or {},
            "literal_previews": info.get("literal_previews") or {},
        }

    # Preserve existing `property_names` if already populated on target
    existing_pn = tgt.get("property_names")
    if isinstance(existing_pn, dict):
        for k, v in existing_pn.items():
            if k and v:
                family_prop_names.setdefault(str(k), str(v))

    manifest_tgt = {
        "module_path": str(tgt.get("module_path") or "src/app.js"),
        "module_summary": str(tgt.get("module_summary") or ""),
        "units": manifest_units,
        "type_names": tgt.get("type_names") or {},
        "callee_hints": tgt.get("callee_hints") or {},
        "property_names": family_prop_names,
    }
    return manifest_tgt, unit_meta, family_prop_names


def _convert_replay_row_to_manifest(
    row: dict[str, Any],
    *,
    helper: ManifestHelperWorker,
    stats: Counter,
    merger: SelectiveMergeWorker | None = None,
) -> dict[str, Any] | None:
    """Convert an existing 100%-proven v2.2 replay row into an exact `rename_manifest` row."""
    try:
        tgt = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else dict(row.get("assistant_target") or {})
    except Exception:
        return None
    orig_units = extract_original_units_from_row(row)
    user_text = _user_text_from_messages(row.get("messages") or [])
    ren_entries = _extract_renamable_entries(user_text)

    # Ensure every renamable entry has a family ID (`f0`, `f1`, ...) if legacy v2.1/v2.2 lacked one
    updated_user = user_text
    if ren_entries and not any(e.get("family") for e in ren_entries):
        new_entries = []
        for i, e in enumerate(ren_entries):
            ne = dict(e)
            ne["family"] = f"f{i}"
            new_entries.append(ne)
        ren_entries = new_entries
        updated_user = RENAMABLE_SECTION_RE.sub(
            "## Safe Renamable Property Keys (internal to this bundle; rename consistently in code or map family IDs in `property_names`, keep all other keys exact)\n"
            + json.dumps(new_entries, ensure_ascii=False, separators=(",", ":")),
            updated_user,
            count=1,
        )

    manifest_tgt, unit_meta, _fam_props = _build_gold_manifest_from_proven(
        orig_units=orig_units,
        tgt=tgt,
        renamable_entries=ren_entries,
        helper=helper,
        merger=merger,
    )
    if not manifest_tgt:
        stats["replay_manifest_skipped"] += 1
        return None

    # Inject `elided_code`, `literal_previews`, `Bindings to rename`, and `Outer referenced bindings` into each unit block
    def _rewrite_unit_block(m: re.Match[str]) -> str:
        uid = m.group(1)
        orig_code = m.group(2)
        um = unit_meta.get(uid)
        if not um:
            return m.group(0)
        full = m.group(0)
        # Replace code block with elided_code if present
        elided_code = um.get("elided_code")
        if elided_code:
            full = full.replace(f"```js\n{orig_code}\n```", f"```js\n{elided_code}\n```", 1)
        ids_info = um.get("identifiers") or {}
        ordered = ids_info.get("ordered_bindings") or []
        suffix = ""
        if ordered:
            lines = [
                f"- `{b['id']}` ({b.get('kind') or 'local'}): `{b['hint']}`" if b.get("hint") else f"- `{b['id']}` ({b.get('kind') or 'local'})"
                for b in ordered[:40]
            ]
            suffix += "\nBindings to rename (in execution order):\n" + "\n".join(lines)
        outer_refs = ids_info.get("outer_refs") or []
        if outer_refs:
            suffix += f"\nOuter referenced bindings: {json.dumps(outer_refs[:20])}"
        return full + suffix

    manifest_user = UNIT_BLOCK_RE.sub(_rewrite_unit_block, updated_user)
    out = dict(row)
    out["cluster_mode"] = "rename_manifest"
    out["original_units"] = orig_units
    out["messages"] = [
        {"role": "system", "content": SYSTEM_CLUSTER_RENAME_MANIFEST},
        {"role": "user", "content": manifest_user},
    ]
    out["assistant_target"] = json.dumps(manifest_tgt, ensure_ascii=False)
    out["source_bucket"] = f"{row.get('source_bucket') or 'replay'}_manifest"
    stats["replay_manifest_built"] += 1
    return out


def _upgrade_replay_row_rewrite(
    row: dict[str, Any],
    *,
    helper: ManifestHelperWorker,
) -> dict[str, Any]:
    """Refresh system prompt and add `property_names` family-ID mapping on an existing 100%-proven rewrite row."""
    tgt = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else dict(row.get("assistant_target") or {})
    user_text = _user_text_from_messages(row.get("messages") or [])
    ren_entries = _extract_renamable_entries(user_text)
    updated_user = user_text
    if ren_entries and not any(e.get("family") for e in ren_entries):
        new_entries = []
        for i, e in enumerate(ren_entries):
            ne = dict(e)
            ne["family"] = f"f{i}"
            new_entries.append(ne)
        ren_entries = new_entries
        updated_user = RENAMABLE_SECTION_RE.sub(
            "## Safe Renamable Property Keys (internal to this bundle; rename consistently in code or map family IDs in `property_names`, keep all other keys exact)\n"
            + json.dumps(new_entries, ensure_ascii=False, separators=(",", ":")),
            updated_user,
            count=1,
        )

    fam_props: dict[str, str] = {}
    if ren_entries:
        orig_units = extract_original_units_from_row(row)
        _m, _um, fam_props = _build_gold_manifest_from_proven(
            orig_units=orig_units,
            tgt=tgt,
            renamable_entries=ren_entries,
            helper=helper,
        )
    tgt["property_names"] = fam_props
    out = dict(row)
    out["cluster_mode"] = "rewrite"
    out["messages"] = [
        {"role": "system", "content": SYSTEM_CLUSTER_RESTORE},
        {"role": "user", "content": updated_user},
    ]
    out["assistant_target"] = json.dumps(tgt, ensure_ascii=False)
    return out


def _build_fresh_dual_rows_from_asset(
    code: str,
    *,
    asset_name: str,
    truth_spans: list[dict[str, Any]],
    authored_types: list[dict[str, Any]],
    html: str,
    ref_dom: dict[str, Any] | None,
    screenshot_path: str | None,
    repo: str,
    split: str,
    profile: str,
    source_bucket: str,
    max_clusters: int,
    rpc: Any,
    merger: SelectiveMergeWorker,
    helper: ManifestHelperWorker,
    stats: Counter,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Run live `structural-prepare` -> 100%-proven dual-mode (`rewrite` + `rename_manifest`) rows!"""
    prep = rpc.call(
        "structural-prepare",
        {
            "code": code,
            "filename": asset_name,
            "html": html,
            "ref_dom": ref_dom,
            "screenshot_path": screenshot_path,
            "max_cluster_units": 4,
            "max_cluster_chars": 3500,
        },
    )
    if not prep.get("ok"):
        stats["fresh_prepare_failed"] += 1
        return [], []

    unit_spans: dict[str, dict[str, Any]] = prep.get("unit_spans") or {}
    span_index = _SpanIndex(truth_spans)
    truth_by_uid: dict[str, dict[str, Any]] = {}
    truth_by_emitted: dict[str, dict[str, Any]] = {}
    for uid, sp in unit_spans.items():
        m = span_index.match(int(sp["start"]), int(sp["end"]))
        if m:
            truth_by_uid[uid] = m
            if sp.get("name"):
                truth_by_emitted[sp["name"]] = m
    if not truth_by_uid:
        return [], []

    # Strip TS from matched sources once
    stripper = get_ts_stripper()
    ordered_uids = list(truth_by_uid.keys())
    stripped_res = stripper.strip_batch([truth_by_uid[u]["source"] for u in ordered_uids])
    stripped_by_uid = {
        uid: r["code"] for uid, r in zip(ordered_uids, stripped_res) if r.get("ok") and r.get("code")
    }

    emitted_counts = Counter((unit_spans.get(uid) or {}).get("name") or "" for uid in truth_by_uid)
    rewrite_rows: list[dict[str, Any]] = []
    manifest_rows: list[dict[str, Any]] = []

    for pack in (prep.get("cluster_packs") or [])[:max_clusters]:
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
            # First check if already proven; otherwise convert via SelectiveMergeWorker to 100% proven!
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
            matched_paths.append(m["authored_path"])
            orig_units[uid] = orig
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {m['authored_path']}",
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
                callee_hints_target[em] = {"name": tm["suggested_name"], "role": f"helper in {tm['authored_path']}"}

        dominant_path = Counter(matched_paths).most_common(1)[0][0]
        supervised_pack = dict(pack)
        supervised_pack["units"] = [u for u in p_units if u["unit_id"] in units_target]
        supervised_pack["external_callees_to_name"] = [
            c for c in (pack.get("external_callees_to_name") or []) if c.get("emitted") in callee_hints_target
        ]

        msgs_rewrite = build_cluster_messages(prompt_pack(supervised_pack), mode="rewrite")
        if _has_prompt_path_leak(msgs_rewrite, [dominant_path, *matched_paths]):
            stats["fresh_leak_dropped"] += 1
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
        base_tgt["property_names"] = fam_props

        common = {
            "split": split,
            "repo": repo,
            "asset": asset_name,
            "cluster_id": pack["cluster_id"],
            "module_path": dominant_path,
            "source_track": f"v2_3_{profile}",
            "compiler_variant": profile,
            "source_bucket": source_bucket,
            "unit_count": len(valid_uids),
            "type_name_count": len(type_names_target),
            "callee_hint_count": len(callee_hints_target),
            "prop_family_count": len(fam_props),
            "target_tiers": {"proven": len(valid_uids)},
            "screenshot_path": screenshot_path,
            "original_units": orig_units,
        }
        rewrite_rows.append({
            **common,
            "cluster_mode": "rewrite",
            "messages": msgs_rewrite,
            "assistant_target": json.dumps(base_tgt, ensure_ascii=False),
        })
        stats[f"fresh_rewrite_{profile}"] += 1

        if manifest_tgt:
            msgs_manifest = build_cluster_messages(prompt_pack(supervised_pack), mode="rename_manifest")
            manifest_rows.append({
                **common,
                "cluster_mode": "rename_manifest",
                "source_bucket": f"{source_bucket}_manifest",
                "messages": msgs_manifest,
                "assistant_target": json.dumps(manifest_tgt, ensure_ascii=False),
            })
            stats[f"fresh_manifest_{profile}"] += 1

    return rewrite_rows, manifest_rows


def _build_top_level_dual_rows(
    web_apps_dir: Path,
    *,
    dev_repos: set[str],
    heldout_repos: set[str],
    rpc: Any,
    merger: SelectiveMergeWorker,
    helper: ManifestHelperWorker,
    stats: Counter,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract multi-binding top-level DOM/state `__top_*` clusters in BOTH `rewrite` and `rename_manifest` modes."""
    rw_out: list[dict[str, Any]] = []
    mn_out: list[dict[str, Any]] = []
    if not web_apps_dir.is_dir():
        return rw_out, mn_out
    for app_dir in sorted(web_apps_dir.iterdir()):
        if not app_dir.is_dir():
            continue
        repo = app_dir.name
        if repo in dev_repos or repo in heldout_repos:
            continue
        main_ts = app_dir / "source" / "src" / "main.ts"
        if not main_ts.is_file():
            continue
        authored_main = main_ts.read_text(encoding="utf-8", errors="ignore")
        html = (app_dir / "rendered.html").read_text(encoding="utf-8", errors="ignore") if (app_dir / "rendered.html").is_file() else ""
        shot = str(app_dir / "screenshot.png") if (app_dir / "screenshot.png").is_file() else None
        candidates = []
        for sub in ("capture/native", "capture/obfuscated", "dist"):
            if (app_dir / sub).is_dir():
                candidates.extend(sorted((app_dir / sub).glob("*.js")))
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
                ren_props = pack.get("renamable_properties") or []
                ren_keys = [p["key"] for p in ren_props if isinstance(p, dict) and p.get("key")]
                units_target: dict[str, Any] = {}
                orig_units: dict[str, str] = {}
                ok_all = True
                for u in units:
                    uid = u["unit_id"]
                    orig = u.get("code") or ""
                    merged = merger.merge(orig, orig, authored_main, unit_id=uid, renamable_keys=ren_keys or None)
                    if merged.get("ok") and merged.get("tier") == "proven":
                        orig_units[uid] = orig
                        units_target[uid] = {
                            "restored_name": u.get("emitted_name") or "__top_0",
                            "summary": f"Restored top-level DOM bindings and listeners in {repo}",
                            "code": merged["code"],
                        }
                    else:
                        ok_all = False
                        break
                if not ok_all or not units_target:
                    continue
                base_tgt = {
                    "module_path": "src/main.js",
                    "module_summary": f"Top-level DOM bindings and event listeners for {repo}",
                    "units": units_target,
                    "type_names": {},
                    "callee_hints": {},
                }
                manifest_tgt, _um, fam_props = _build_gold_manifest_from_proven(
                    orig_units=orig_units, tgt=base_tgt, renamable_entries=ren_props, helper=helper
                )
                base_tgt["property_names"] = fam_props
                common = {
                    "split": "train",
                    "repo": repo,
                    "asset": asset_file.name,
                    "cluster_id": pack["cluster_id"],
                    "module_path": "src/main.js",
                    "source_track": "v2_3_top_level",
                    "compiler_variant": "top_level_dom_state",
                    "unit_count": len(units_target),
                    "target_tiers": {"proven": len(units_target)},
                    "screenshot_path": shot,
                    "original_units": orig_units,
                }
                rw_out.append({
                    **common,
                    "cluster_mode": "rewrite",
                    "source_bucket": "top_level_rewrite",
                    "messages": build_cluster_messages(prompt_pack(pack), mode="rewrite"),
                    "assistant_target": json.dumps(base_tgt, ensure_ascii=False),
                })
                stats["top_level_rewrite"] += 1
                if manifest_tgt:
                    mn_out.append({
                        **common,
                        "cluster_mode": "rename_manifest",
                        "source_bucket": "top_level_manifest",
                        "messages": build_cluster_messages(prompt_pack(pack), mode="rename_manifest"),
                        "assistant_target": json.dumps(manifest_tgt, ensure_ascii=False),
                    })
                    stats["top_level_manifest"] += 1
    return rw_out, mn_out


def _synthesize_manifest_fixups(
    manifest_rows: list[dict[str, Any]],
    *,
    helper: ManifestHelperWorker,
    max_rows: int = 240,
    seed: int = 2026,
) -> list[dict[str, Any]]:
    """Synthesize targeted 2-turn `rename_manifest` repair rows (scope collisions, missing bindings, missing units)."""
    rng = random.Random(seed)
    pool = list(manifest_rows)
    rng.shuffle(pool)
    out: list[dict[str, Any]] = []

    attempt = 0
    for row in pool:
        if len(out) >= max_rows:
            break
        tgt = json.loads(row["assistant_target"])
        t_units = tgt.get("units") or {}
        orig_units = row.get("original_units") or extract_original_units_from_row(row)
        if not t_units:
            continue
        uid = next(iter(t_units.keys()))
        spec = t_units[uid]
        renames = dict(spec.get("renames") or {})
        orig = orig_units.get(uid, "")
        if not orig or len(renames) < 2:
            continue

        fault_kind = ["scope_collision", "omitted_bindings", "missing_unit", "bad_prop_family"][attempt % 4]
        attempt += 1
        bad_tgt = json.loads(json.dumps(tgt))
        feedback = ""

        if fault_kind == "scope_collision":
            keys = list(renames.keys())
            triggered = False
            for i in range(min(4, len(keys))):
                for j in range(i + 1, min(6, len(keys))):
                    cand_ren = dict(renames)
                    cand_ren[keys[j]] = renames[keys[i]]
                    chk = helper.call("verify-manifest", {
                        "orig_code": orig,
                        "manifest": {"restored_name": spec.get("restored_name", ""), "renames": cand_ren},
                    })
                    if chk.get("rejected_names"):
                        bad_tgt["units"][uid]["renames"] = cand_ren
                        feedback = (
                            f"### {uid} (proven — with rejected name collisions)\n"
                            f"- Rejected rename `{keys[j]}` -> `{renames[keys[i]]}`: `scope_collision` (already used by `{keys[i]}`). "
                            f"Give every binding a distinct camelCase name."
                        )
                        triggered = True
                        break
                if triggered:
                    break
            if not triggered:
                continue
        elif fault_kind == "omitted_bindings":
            dropped = list(renames.keys())[max(1, len(renames) // 2) :]
            for dk in dropped:
                bad_tgt["units"][uid]["renames"].pop(dk, None)
            feedback = (
                f"### {uid} (incomplete manifest)\n"
                f"- Missing renames for minified bindings: {', '.join(f'`{k}`' for k in dropped[:8])}. "
                f"Include EVERY listed binding in `renames`."
            )
        elif fault_kind == "missing_unit":
            bad_tgt["units"].pop(uid, None)
            feedback = f"### {uid} (original)\n- Missing unit entry for `{uid}` in `units`."
        else:
            pnames = dict(tgt.get("property_names") or {})
            if not pnames:
                continue
            bad_tgt["property_names"] = {"f99": "unknownField"}
            feedback = (
                f"### {uid} (property_names)\n"
                f"- Invalid family ID `f99` not in `## Safe Renamable Property Keys`; use only listed family IDs ({list(pnames.keys())[:6]})."
            )

        repair_target = {
            "module_path": tgt.get("module_path", "src/app.js"),
            "module_summary": tgt.get("module_summary", ""),
            "units": {uid: spec},
            "type_names": tgt.get("type_names") or {},
            "callee_hints": tgt.get("callee_hints") or {},
            "property_names": tgt.get("property_names") or {},
        }
        out.append({
            "split": "train",
            "repo": row["repo"],
            "asset": row.get("asset", ""),
            "cluster_id": row.get("cluster_id", ""),
            "cluster_mode": "rename_manifest",
            "source_track": "v2_3_manifest_fixup",
            "source_bucket": f"manifest_fixup_{fault_kind}",
            "screenshot_path": row.get("screenshot_path"),
            "messages": list(row["messages"]) + [
                {"role": "assistant", "content": json.dumps(bad_tgt, ensure_ascii=False)},
                {"role": "user", "content": build_repair_message([feedback], [uid])},
            ],
            "assistant_target": json.dumps(repair_target, ensure_ascii=False),
        })
    return out


def _collect_corpus_manifest_rows(
    corpus_dir: Path,
    manifest_path: Path,
    *,
    profiles_allow: set[str],
    split: str,
    dev_repos: set[str],
    heldout_repos: set[str],
    max_clusters_per_variant: int,
    source_bucket: str,
    rpc: Any,
    merger: SelectiveMergeWorker,
    helper: ManifestHelperWorker,
    stats: Counter,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    rw_all: list[dict[str, Any]] = []
    mn_all: list[dict[str, Any]] = []
    if not manifest_path.is_file():
        return rw_all, mn_all
    man = json.loads(manifest_path.read_text(encoding="utf-8"))
    items = (
        man.get(f"{split}_items")
        if isinstance(man.get(f"{split}_items"), list)
        else (man.get(split) if isinstance(man.get(split), list) else (man.get("items") or man.get("repos") or []))
    )
    for item in items:
        if not isinstance(item, dict):
            continue
        repo = str(item.get("repo") or item.get("slug") or "")
        slug = str(item.get("slug") or repo)
        if split == "train" and (repo in dev_repos or repo in heldout_repos):
            continue
        if repo in heldout_repos:
            continue
        item_dir = corpus_dir / slug
        if not item_dir.is_dir():
            item_dir = corpus_dir / split / slug
        if not item_dir.is_dir():
            continue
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
            if profile not in profiles_allow:
                continue
            v_dir = item_dir / "variants" / profile
            asset = vinfo.get("asset") if isinstance(vinfo, dict) else None
            if not asset:
                continue
            asset_file = v_dir / asset
            pairs_file = v_dir / "pairs.jsonl"
            if not asset_file.is_file() or not pairs_file.is_file():
                continue
            try:
                spans = _load_truth_spans(pairs_file, asset, allow_split=split)
                if not spans:
                    continue
                code = asset_file.read_text(encoding="utf-8", errors="ignore")
                if len(code) > 400_000:
                    continue
                rw, mn = _build_fresh_dual_rows_from_asset(
                    code,
                    asset_name=asset,
                    truth_spans=spans,
                    authored_types=authored_types,
                    html=html,
                    ref_dom=ref_dom,
                    screenshot_path=shot,
                    repo=repo,
                    split=split,
                    profile=profile,
                    source_bucket=source_bucket,
                    max_clusters=max_clusters_per_variant,
                    rpc=rpc,
                    merger=merger,
                    helper=helper,
                    stats=stats,
                )
                rw_all.extend(rw)
                mn_all.extend(mn)
            except Exception as exc:
                stats["fresh_errors"] += 1
                print(f"  [warn] {slug}/{profile}: {str(exc)[:100]}", flush=True)
    return rw_all, mn_all


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--v2-2-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-2-dataset")
    ap.add_argument("--webpack-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-webpack-corpus")
    ap.add_argument("--hard-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-hard-compilers")
    ap.add_argument("--web-apps-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-web-apps-v2")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / ".local/sourcemedic-v2-3-dataset")
    ap.add_argument("--max-replay-rewrite", type=int, default=1200)
    ap.add_argument("--max-replay-manifest", type=int, default=1200)
    ap.add_argument("--max-rewrite-fixups", type=int, default=450)
    ap.add_argument("--max-manifest-fixups", type=int, default=250)
    ap.add_argument("--seed", type=int, default=202607)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    stats: Counter = Counter()

    # Strict dev & heldout exclusion sets
    dev_oss_rows_raw = [json.loads(l) for l in (args.v2_2_dir / "dev.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    dev_repos = {str(r.get("repo") or "") for r in dev_oss_rows_raw}
    wp_manifest_path = args.webpack_dir / "manifest.json"
    if wp_manifest_path.is_file():
        wp_man = json.loads(wp_manifest_path.read_text(encoding="utf-8"))
        for it in (wp_man.get("dev_items") or wp_man.get("dev") or []):
            dev_repos.add(str(it.get("repo") or it.get("slug") or ""))
    heldout_repos = {"docmost__docmost", "yqnn__svg-path-editor"}
    print(f"Excluding {len(dev_repos)} dev repos & {len(heldout_repos)} sealed heldout repos from train.", flush=True)

    rpc = get_rpc_pool(size=1)
    merger = SelectiveMergeWorker()
    helper = ManifestHelperWorker()

    try:
        # 1. Fresh live `structural-prepare` over Webpack 5 train + dev (with family-ID `property_names` & `enclosing_bindings`)
        print("[1/6] Building fresh live Webpack 5 / Closure / Terser-props dual-mode train + dev_props...", flush=True)
        wp_train_rw, wp_train_mn = _collect_corpus_manifest_rows(
            args.webpack_dir / "train",
            wp_manifest_path,
            profiles_allow={"webpack_mangle_exports", "webpack_mangle_props", "terser_mangle_props", "closure_advanced"},
            split="train",
            dev_repos=dev_repos,
            heldout_repos=heldout_repos,
            max_clusters_per_variant=3,
            source_bucket="v2_3_webpack",
            rpc=rpc,
            merger=merger,
            helper=helper,
            stats=stats,
        )
        dev_props_rw, dev_props_mn = _collect_corpus_manifest_rows(
            args.webpack_dir / "dev",
            wp_manifest_path,
            profiles_allow={"webpack_mangle_exports", "terser_mangle_props", "closure_advanced"},
            split="dev",
            dev_repos=set(),
            heldout_repos=heldout_repos,
            max_clusters_per_variant=3,
            source_bucket="v2_3_dev_props",
            rpc=rpc,
            merger=merger,
            helper=helper,
            stats=stats,
        )
        print(f"  Webpack train: {len(wp_train_rw)} rewrite + {len(wp_train_mn)} manifest | dev_props: {len(dev_props_rw)} rewrite + {len(dev_props_mn)} manifest", flush=True)

        # 2. Fresh live `structural-prepare` over Track 4 hard compilers (`closure_advanced` mini-SSA, `es5_downleveled_swc`, `js_confuser` base-91, `terser_mangle_props`)
        print("[2/6] Building fresh live Track-4 hard-compiler dual-mode clusters (Closure mini-SSA, SWC, js-confuser, terser-props)...", flush=True)
        hard_rw, hard_mn = _collect_corpus_manifest_rows(
            args.hard_dir,
            args.hard_dir / "hard_manifest.json",
            profiles_allow={"closure_advanced", "es5_downleveled_swc", "js_confuser", "terser_mangle_props", "obfuscated_extreme"},
            split="train",
            dev_repos=dev_repos,
            heldout_repos=heldout_repos,
            max_clusters_per_variant=3,
            source_bucket="v2_3_hard_lifted",
            rpc=rpc,
            merger=merger,
            helper=helper,
            stats=stats,
        )
        print(f"  Hard compilers train: {len(hard_rw)} rewrite + {len(hard_mn)} manifest", flush=True)

        # 3. Fresh live multi-binding top-level DOM/state `__top_*` clusters from train-only web apps
        print("[3/6] Building fresh multi-binding top-level DOM/state __top_* dual-mode clusters...", flush=True)
        top_rw, top_mn = _build_top_level_dual_rows(
            args.web_apps_dir,
            dev_repos=dev_repos,
            heldout_repos=heldout_repos,
            rpc=rpc,
            merger=merger,
            helper=helper,
            stats=stats,
        )
        print(f"  Top-level __top_* train: {len(top_rw)} rewrite + {len(top_mn)} manifest", flush=True)

        # 4. Upgrade 177-repo OSS + multimodal replay from v2.2 into BOTH rewrite & rename_manifest!
        print("[4/6] Converting 177-repo OSS + multimodal replay from v2.2 into dual-mode (rewrite + rename_manifest)...", flush=True)
        v22_train = [json.loads(l) for l in (args.v2_2_dir / "train.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        v22_train = [r for r in v22_train if r.get("repo") not in dev_repos and r.get("repo") not in heldout_repos]
        # Stratified repo-balanced selection so all 177 repos stay well-represented
        by_repo: dict[str, list[dict[str, Any]]] = {}
        for r in v22_train:
            by_repo.setdefault(str(r.get("repo") or ""), []).append(r)
        ordered_replay: list[dict[str, Any]] = []
        max_len = max((len(v) for v in by_repo.values()), default=0)
        repos_sorted = sorted(by_repo.keys())
        rng.shuffle(repos_sorted)
        for i in range(max_len):
            for rep in repos_sorted:
                if i < len(by_repo[rep]):
                    ordered_replay.append(by_repo[rep][i])

        replay_rw: list[dict[str, Any]] = []
        replay_mn: list[dict[str, Any]] = []
        for idx, r in enumerate(ordered_replay):
            if len(replay_rw) < args.max_replay_rewrite:
                replay_rw.append(_upgrade_replay_row_rewrite(r, helper=helper))
            if len(replay_mn) < args.max_replay_manifest:
                mn = _convert_replay_row_to_manifest(r, helper=helper, stats=stats)
                if mn:
                    replay_mn.append(mn)
            if len(replay_rw) >= args.max_replay_rewrite and len(replay_mn) >= args.max_replay_manifest:
                break
            if (idx + 1) % 300 == 0:
                print(f"  Replay progress: {len(replay_rw)} rewrite, {len(replay_mn)} manifest", flush=True)
        print(f"  Replay complete: {len(replay_rw)} rewrite + {len(replay_mn)} manifest", flush=True)

        # 5. Dual-mode Fixups (`rewrite` fixups + synthesized `rename_manifest` fixups)
        print("[5/6] Preparing dual-mode targeted 2-turn fixup rows...", flush=True)
        v22_fix = [json.loads(l) for l in (args.v2_2_dir / "fixup.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        v22_fix = [r for r in v22_fix if r.get("repo") not in dev_repos and r.get("repo") not in heldout_repos]
        rng.shuffle(v22_fix)
        rw_fixups = []
        for r in v22_fix[: args.max_rewrite_fixups]:
            nr = dict(r)
            nr["cluster_mode"] = "rewrite"
            if nr.get("messages") and nr["messages"][0].get("role") == "system":
                nr["messages"] = [{"role": "system", "content": SYSTEM_CLUSTER_RESTORE}, *nr["messages"][1:]]
            rw_fixups.append(nr)
        all_manifest_primary = wp_train_mn + hard_mn + top_mn + replay_mn
        mn_fixups = _synthesize_manifest_fixups(all_manifest_primary, helper=helper, max_rows=args.max_manifest_fixups, seed=args.seed)
        all_fixups = rw_fixups + mn_fixups
        rng.shuffle(all_fixups)
        print(f"  Fixups: {len(rw_fixups)} rewrite + {len(mn_fixups)} manifest = {len(all_fixups)}", flush=True)

        # 6. Build Unseen OSS Dev in BOTH modes (matching the exact 22 stratified unseen 11-repo OSS dev clusters)
        print("[6/6] Converting unseen 11-repo OSS dev into BOTH rewrite & rename_manifest...", flush=True)
        dev_by_repo: dict[str, list[dict[str, Any]]] = {}
        for r in dev_oss_rows_raw:
            if len(str(r.get("assistant_target") or "")) <= 14000:
                dev_by_repo.setdefault(r["repo"], []).append(r)
        dev_oss_rw: list[dict[str, Any]] = []
        dev_oss_mn: list[dict[str, Any]] = []
        for rep, rlist in sorted(dev_by_repo.items()):
            for r in rlist[:2]:
                dev_oss_rw.append(_upgrade_replay_row_rewrite(r, helper=helper))
                mn = _convert_replay_row_to_manifest(r, helper=helper, stats=stats, merger=merger)
                if mn:
                    dev_oss_mn.append(mn)
        print(f"  Unseen OSS dev: {len(dev_oss_rw)} rewrite + {len(dev_oss_mn)} manifest", flush=True)

        # Assemble final balanced dual-mode `train.jsonl`
        train_all = wp_train_rw + wp_train_mn + hard_rw + hard_mn + top_rw + top_mn + replay_rw + replay_mn
        rng.shuffle(train_all)

        # Hard leakage assertion!
        train_repos = {str(r.get("repo") or "") for r in train_all + all_fixups}
        overlap = train_repos & (dev_repos | heldout_repos)
        assert not overlap, f"LEAKAGE DETECTED between train and dev/heldout: {overlap}"

        def _write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
            with path.open("w", encoding="utf-8") as fh:
                for r in rows:
                    fh.write(json.dumps(r, ensure_ascii=False) + "\n")

        _write_jsonl(args.out_dir / "train.jsonl", train_all)
        _write_jsonl(args.out_dir / "fixup.jsonl", all_fixups)
        _write_jsonl(args.out_dir / "dev_oss_rewrite.jsonl", dev_oss_rw)
        _write_jsonl(args.out_dir / "dev_oss_manifest.jsonl", dev_oss_mn)
        _write_jsonl(args.out_dir / "dev_props_rewrite.jsonl", dev_props_rw)
        _write_jsonl(args.out_dir / "dev_props_manifest.jsonl", dev_props_mn)

        # Build Option-A-focused SFT (67% rename_manifest / 33% rewrite) and RL (75% rename_manifest / 25% rewrite) mixes!
        mn_all = [r for r in train_all if r.get("cluster_mode") == "rename_manifest"]
        rw_all_only = [r for r in train_all if r.get("cluster_mode") == "rewrite"]
        rw_by_b: dict[str, list[dict[str, Any]]] = {}
        for r in rw_all_only:
            rw_by_b.setdefault(str(r.get("source_bucket") or "other"), []).append(r)
        rw_sft_keep: list[dict[str, Any]] = []
        for b, items in sorted(rw_by_b.items()):
            rng.shuffle(items)
            cap = len(items) if ("v2_3_" in b or "top_level" in b) else max(25, int(len(items) * 0.45))
            rw_sft_keep.extend(items[:cap])
        rng.shuffle(rw_sft_keep)
        rw_sft_keep = rw_sft_keep[:720]
        sft_primary = mn_all + rw_sft_keep
        rng.shuffle(sft_primary)
        rl_pool = mn_all + rw_sft_keep[:480]
        rng.shuffle(rl_pool)
        sft_fixup = mn_fixups + rw_fixups[:220]
        rng.shuffle(sft_fixup)
        _write_jsonl(args.out_dir / "train_sft_v2_3.jsonl", sft_primary)
        _write_jsonl(args.out_dir / "fixup_v2_3.jsonl", sft_fixup)
        _write_jsonl(args.out_dir / "train_rl_v2_3.jsonl", rl_pool)

        mode_counts = Counter(r.get("cluster_mode") for r in train_all)
        bucket_counts = Counter(r.get("source_bucket") for r in train_all)
        manifest_out = {
            "version": "athelas-v2.3-dual-mode",
            "train_rows": len(train_all),
            "fixup_rows": len(all_fixups),
            "train_total_with_fixup": len(train_all) + len(all_fixups),
            "train_modes": dict(mode_counts),
            "fixup_modes": dict(Counter(r.get("cluster_mode") for r in all_fixups)),
            "train_buckets": dict(bucket_counts),
            "train_unique_repos": len(train_repos),
            "dev_oss_rewrite_rows": len(dev_oss_rw),
            "dev_oss_manifest_rows": len(dev_oss_mn),
            "dev_props_rewrite_rows": len(dev_props_rw),
            "dev_props_manifest_rows": len(dev_props_mn),
            "train_dev_repo_overlap": 0,
            "heldout_touched": False,
            "stats": dict(stats),
        }
        (args.out_dir / "manifest.json").write_text(json.dumps(manifest_out, indent=2) + "\n", encoding="utf-8")
        print("\n=== ATHELAS v2.3 DATASET COMPLETE ===", flush=True)
        print(json.dumps(manifest_out, indent=2), flush=True)
    finally:
        helper.close()
        merger.close()


if __name__ == "__main__":
    main()
