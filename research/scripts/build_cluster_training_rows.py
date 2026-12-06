#!/usr/bin/env python3
"""Unified Multimodal Cluster-Joint Structural Restoration Dataset Builder.

Rows are built from the production path of `POST /v1/map` (`structural_restorer.py`):
  - `prepare_request` + `structural-prepare`: deobfuscation, lifting, nested units, DOM triggers,
    latent types and cluster packs exactly as served; each unit reports its span in the shipped
    bytes, where it is matched to source-map ground truth;
  - `prompt_pack` + `cluster_prompt.build_cluster_messages`: the first-visit prompt;
  - `guided_inference.build_cluster_restoration_schema`: the decoding schema;
  - `structural-verify-unit`: the production assessor; each row records how many targets it
    would keep as proven, partial or names-only (`target_tiers`).

Upgrades over single-unit v1/v3 training:
  1. Real authored TypeScript `interface`/`type` extraction -> supervises `type_names`!
  2. Real ground-truth top-down `callee_hints` supervision for external callees!
  3. Cluster-consistent linkage adaptation: intra-cluster calls use restored authored names;
     external non-cluster calls whose emitted name differs are adapted to emitted names!
  4. Native multimodal support: attaches `rendered.html`, `ref_dom.json`, and `screenshot.png`
     so the exact same `AppContextHeader` + `DomEventGraph` runs in training and serving!
  5. Hard split isolation (`train` vs `dev`, NEVER opens `heldout`!) + balanced per-repo caps.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))

from cluster_prompt import build_cluster_messages  # noqa: E402
from guided_inference import build_cluster_restoration_schema  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from structural_restorer import prepare_request, prompt_pack  # noqa: E402

INTERFACE_RE = re.compile(
    r"(?:export\s+)?(?:interface|type)\s+([A-Z][A-Za-z0-9_]*)(?:\s*<[^>]{0,80}>)?\s*(?:extends\s+[^{]{1,80})?(?:=\s*)?\{([^{}]{10,1600})\}",
    re.MULTILINE,
)
FIELD_NAME_RE = re.compile(r"^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:", re.MULTILINE)
MAX_BUNDLE_BYTES = 260_000  # Keep cluster indexing fast and focused on first-party app bundles


def extract_authored_types(source_dir: Path | None) -> list[dict[str, Any]]:
    """Extract authored TypeScript `interface` / `type` field sets from an app's `source/` tree."""
    if not source_dir or not source_dir.is_dir():
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    files = list(source_dir.rglob("*.ts")) + list(source_dir.rglob("*.tsx"))
    for fp in files[:250]:
        if "node_modules" in fp.parts or fp.name.endswith(".d.ts"):
            continue
        try:
            txt = fp.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for m in INTERFACE_RE.finditer(txt):
            tname = m.group(1)
            if tname in seen:
                continue
            fields = set(FIELD_NAME_RE.findall(m.group(2)))
            if len(fields) >= 2:
                seen.add(tname)
                rel = str(fp.relative_to(source_dir))
                out.append({"name": tname, "fields": fields, "path": rel})
    return out


def match_latent_types_to_authored(
    latent_types: list[dict[str, Any]],
    authored_types: list[dict[str, Any]],
) -> dict[str, dict[str, str]]:
    """Match recovered `LatentType_k` field sets against authored TS interfaces by Jaccard/containment."""
    if not latent_types or not authored_types:
        return {}
    matched: dict[str, dict[str, str]] = {}
    used_names: set[str] = set()
    for lt in latent_types:
        lf = set(lt.get("fields") or [])
        if len(lf) < 2:
            continue
        best = None
        best_score = 0.0
        for at in authored_types:
            if at["name"] in used_names:
                continue
            af = at["fields"]
            inter = len(lf & af)
            if inter < 2:
                continue
            jacc = inter / len(lf | af)
            cont = inter / min(len(lf), len(af))
            score = max(jacc, 0.5 * cont + 0.5 * jacc if cont >= 0.7 else 0.0)
            if score >= 0.45 and score > best_score:
                best_score = score
                best = at
        if best:
            used_names.add(best["name"])
            matched[lt["id"]] = {
                "name": best["name"],
                "summary": f"Domain struct {best['name']} from {best['path']}",
            }
    return matched


def adapt_cluster_external_refs(code: str, external_authored_to_emitted: dict[str, str]) -> str:
    """Adapt references to non-cluster bundle helpers from authored spelling -> emitted spelling."""
    if not external_authored_to_emitted:
        return code
    out = code
    for authored, emitted in external_authored_to_emitted.items():
        if not authored or not emitted or authored == emitted or len(authored) < 3:
            continue
        # Only rewrite standalone call/reference identifiers (not object property names `.foo` or keys `foo:`)
        out = re.sub(rf"(?<![.\w$]){re.escape(authored)}(?![\w$]\s*:|\w|\$)", emitted, out)
    return out


def _load_truth_spans(pairs_path: Path, asset_name: str, *, allow_split: str) -> list[dict[str, Any]]:
    spans: list[dict[str, Any]] = []
    for line in pairs_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        split = str(row.get("split") or "")
        if split == "heldout":
            raise RuntimeError(f"Refusing to touch sealed heldout split in {pairs_path}")
        if allow_split and split != allow_split:
            continue
        authored_path = row.get("authoredPath")
        source = row.get("source")
        suggested = row.get("suggestedName")
        if not authored_path or not source or not suggested:
            continue
        for comp in row.get("compiled") or []:
            if comp.get("asset") == asset_name and comp.get("start") is not None and comp.get("end") is not None:
                spans.append({
                    "start": int(comp["start"]),
                    "end": int(comp["end"]),
                    "authored_path": str(authored_path),
                    "suggested_name": str(suggested),
                    "source": str(source),
                    "repo": str(row.get("repo") or ""),
                    "profile": str(row.get("profile") or "native-production"),
                })
    return spans


def _match_span(start: int, end: int, spans: list[dict[str, Any]]) -> dict[str, Any] | None:
    best = None
    best_iou = 0.0
    for sp in spans:
        inter = max(0, min(end, sp["end"]) - max(start, sp["start"]))
        if inter <= 0:
            continue
        union = max(end, sp["end"]) - min(start, sp["start"])
        iou = inter / union if union > 0 else 0.0
        if iou > best_iou:
            best_iou = iou
            best = sp
    return best if best_iou >= 0.5 else None


def build_cluster_training_rows(
    bundle_code: str,
    *,
    asset_name: str,
    truth_spans: list[dict[str, Any]],
    authored_types: list[dict[str, Any]] | None = None,
    html: str = "",
    ref_dom: dict[str, Any] | None = None,
    screenshot_path: str | None = None,
    repo: str = "",
    split: str = "train",
    max_cluster_units: int = 6,
    max_cluster_chars: int = 12000,
    max_clusters_per_asset: int = 25,
    verify_syntax: bool = True,
) -> list[dict[str, Any]]:
    """Build cluster-joint SFT/RL examples using the exact `/v1/map` service pipeline."""
    if split == "heldout":
        raise RuntimeError("Sealed heldout split cannot be assembled into training rows")

    rpc = get_rpc_pool(size=2)
    # The production request: deobfuscation, lifting, nested units and cluster packs as served.
    prep = rpc.call("structural-prepare", prepare_request(
        bundle_code, filename=asset_name, page={"html": html} if html else None, screenshot_path=screenshot_path,
        max_cluster_units=max_cluster_units, max_cluster_chars=max_cluster_chars))
    if not prep.get("ok"):
        raise RuntimeError(f"structural-prepare failed: {prep.get('error')}")
    unit_spans = prep.get("unit_spans") or {}
    cl_res = {"cluster_packs": (prep.get("cluster_packs") or [])[:max_clusters_per_asset]}

    # Map every unit_id and emitted_name across the bundle to its source-map ground truth
    truth_by_uid: dict[str, dict[str, Any]] = {}
    truth_by_emitted: dict[str, dict[str, Any]] = {}
    authored_to_emitted_all: dict[str, str] = {}
    for pack in cl_res.get("cluster_packs") or []:
        for u in pack.get("units") or []:
            uid = u["unit_id"]
            sp = unit_spans.get(uid) or {}
            # Ground truth is located in the shipped bytes; units are cut from the lifted code.
            if sp.get("shipped_start") is None:
                continue
            m = _match_span(int(sp["shipped_start"]), int(sp["shipped_end"]), truth_spans)
            if m:
                truth_by_uid[uid] = m
                truth_by_emitted[u["emitted_name"]] = m
                authored_to_emitted_all[m["suggested_name"]] = u["emitted_name"]

    rows: list[dict[str, Any]] = []
    for pack in cl_res.get("cluster_packs") or []:
        cluster_unit_ids = [u["unit_id"] for u in (pack.get("units") or []) if u["unit_id"] in truth_by_uid]
        if not cluster_unit_ids:
            continue

        intra_authored = {truth_by_uid[uid]["suggested_name"] for uid in cluster_unit_ids}
        connected_restored = {
            v.get("restored_name") for v in (pack.get("connected_names") or {}).values() if isinstance(v, dict)
        }
        external_adapt_map = {
            auth: emit
            for auth, emit in authored_to_emitted_all.items()
            if auth not in intra_authored and auth not in connected_restored and auth != emit
        }

        units_target: dict[str, dict[str, Any]] = {}
        matched_paths: list[str] = []
        valid_unit_ids: list[str] = []

        unit_tiers: dict[str, str] = {}
        for uid in cluster_unit_ids:
            m = truth_by_uid[uid]
            adapted_src = adapt_cluster_external_refs(m["source"], external_adapt_map)
            if verify_syntax:
                # The production assessor: how much of this target the service would keep.
                orig = (unit_spans.get(uid) or {}).get("code") or ""
                chk = None
                for cand in (adapted_src, m["source"]):
                    got = rpc.call("structural-verify-unit", {"orig_code": orig, "cand_code": cand, "allow_tested": False})
                    if not any(i.get("kind") == "syntax" for i in got.get("issues") or []):
                        chk, adapted_src = got, cand
                        break
                if chk is None:
                    continue
                unit_tiers[uid] = chk.get("tier") or "original"
            valid_unit_ids.append(uid)
            matched_paths.append(m["authored_path"])
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {m['authored_path']}",
                "code": adapted_src,
            }

        if not valid_unit_ids:
            continue

        # Supervise real `type_names` from authored TS interfaces
        type_names_target = match_latent_types_to_authored(pack.get("latent_types") or [], authored_types or [])

        # Supervise real top-down `callee_hints` for external callees
        callee_hints_target: dict[str, dict[str, str]] = {}
        for ext in pack.get("external_callees_to_name") or []:
            em = ext.get("emitted")
            tm = truth_by_emitted.get(em or "")
            if em and tm and tm["suggested_name"] != em:
                callee_hints_target[em] = {
                    "name": tm["suggested_name"],
                    "role": f"helper in {tm['authored_path']}",
                }

        dominant_path = Counter(matched_paths).most_common(1)[0][0]
        supervised_pack = dict(pack)
        supervised_pack["units"] = [u for u in (pack.get("units") or []) if u["unit_id"] in units_target]
        supervised_pack["external_callees_to_name"] = [
            c for c in (pack.get("external_callees_to_name") or []) if c.get("emitted") in callee_hints_target
        ]

        messages = build_cluster_messages(prompt_pack(supervised_pack))
        target_obj = {
            "module_path": dominant_path,
            "module_summary": f"Recovered module {dominant_path} ({len(valid_unit_ids)} functions)",
            "units": units_target,
            "type_names": type_names_target,
            "callee_hints": callee_hints_target,
        }
        schema = build_cluster_restoration_schema(
            unit_ids=valid_unit_ids,
            latent_type_ids=list(type_names_target.keys()),
            callee_symbols=list(callee_hints_target.keys()),
        )
        dom_trig_count = len(supervised_pack.get("dom_event_triggers") or []) + sum(
            len(u.get("dom_event_triggers") or []) + len(u.get("inherited_dom_triggers") or [])
            for u in supervised_pack["units"]
        )
        rows.append({
            "split": split,
            "repo": repo or truth_by_uid[valid_unit_ids[0]].get("repo", ""),
            "asset": asset_name,
            "cluster_id": pack["cluster_id"],
            "module_path": dominant_path,
            "unit_count": len(valid_unit_ids),
            "type_name_count": len(type_names_target),
            "callee_hint_count": len(callee_hints_target),
            "dom_trigger_count": dom_trig_count,
            "target_tiers": dict(Counter(unit_tiers.values())),
            "screenshot_path": screenshot_path,
            "messages": messages,
            "assistant_target": json.dumps(target_obj, ensure_ascii=False),
            "json_schema": schema,
        })
    return rows


def assemble_all_datasets(
    out_dir: Path,
    *,
    oss_waves: list[Path],
    web_apps_root: Path | None = None,
    max_rows_per_repo: int = 40,
    max_assets_per_repo: int = 8,
) -> dict[str, Any]:
    """Assemble balanced, leak-checked `train.jsonl` and `dev.jsonl` across all OSS waves + multimodal web apps."""
    train_rows: list[dict[str, Any]] = []
    dev_rows: list[dict[str, Any]] = []
    train_repos: set[str] = set()
    dev_repos: set[str] = set()
    skipped_apps: list[str] = []

    def process_app_dir(app_dir: Path, *, is_web_app: bool = False) -> None:
        pairs_path = app_dir / "pairs-native.jsonl"
        cap_dir = app_dir / "capture" / "native"
        if not pairs_path.is_file() or not cap_dir.is_dir():
            return

        # Peek split and available assets
        split = None
        asset_counts: Counter[str] = Counter()
        for line in pairs_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            if split is None:
                split = str(r.get("split") or "")
            if split == "heldout":
                return  # Sealed split — never read further!
            for comp in r.get("compiled") or []:
                a = comp.get("asset")
                if a:
                    asset_counts[a] += 1

        if split not in ("train", "dev"):
            skipped_apps.append(f"{app_dir.name}:split={split}")
            return

        authored_types = extract_authored_types(app_dir / "source")
        html = ""
        for cand in (app_dir / "rendered.html", cap_dir / "index.html"):
            if cand.is_file():
                html = cand.read_text(encoding="utf-8", errors="ignore")
                break
        ref_dom = None
        if (app_dir / "ref_dom.json").is_file():
            try:
                ref_dom = json.loads((app_dir / "ref_dom.json").read_text(encoding="utf-8"))
            except Exception:
                ref_dom = None
        shot = str(app_dir / "screenshot.png") if (app_dir / "screenshot.png").is_file() else None

        app_rows: list[dict[str, Any]] = []
        # Pick highest-pair-density assets under MAX_BUNDLE_BYTES
        for asset_name, _cnt in asset_counts.most_common(max_assets_per_repo * 2):
            if len(app_rows) >= max_rows_per_repo:
                break
            asset_file = cap_dir / asset_name
            if not asset_file.is_file():
                continue
            size = asset_file.stat().st_size
            if size < 120 or size > MAX_BUNDLE_BYTES:
                continue
            try:
                spans = _load_truth_spans(pairs_path, asset_name, allow_split=split)
                if not spans:
                    continue
                code = asset_file.read_text(encoding="utf-8", errors="ignore")
                rows = build_cluster_training_rows(
                    code,
                    asset_name=asset_name,
                    truth_spans=spans,
                    authored_types=authored_types,
                    html=html,
                    ref_dom=ref_dom,
                    screenshot_path=shot,
                    repo=app_dir.name,
                    split=split,
                    max_clusters_per_asset=max(4, max_rows_per_repo - len(app_rows)),
                )
                for row in rows:
                    row["source_track"] = "multimodal_web_app" if is_web_app else "oss_production_bundle"
                app_rows.extend(rows)
            except Exception as exc:
                skipped_apps.append(f"{app_dir.name}/{asset_name}:{exc}")

        app_rows = app_rows[:max_rows_per_repo]
        if not app_rows:
            return
        if split == "train":
            train_rows.extend(app_rows)
            train_repos.add(app_dir.name)
        else:
            dev_rows.extend(app_rows)
            dev_repos.add(app_dir.name)

    for wave_dir in oss_waves:
        apps_dir = wave_dir / "apps"
        if not apps_dir.is_dir():
            continue
        for app_dir in sorted(apps_dir.iterdir()):
            if app_dir.is_dir():
                process_app_dir(app_dir, is_web_app=False)

    if web_apps_root and web_apps_root.is_dir():
        for app_dir in sorted(web_apps_root.iterdir()):
            if app_dir.is_dir():
                process_app_dir(app_dir, is_web_app=True)

    # Hard split-overlap assertion
    overlap = train_repos & dev_repos
    if overlap:
        raise RuntimeError(f"Train/dev repo contamination detected: {sorted(overlap)}")

    out_dir.mkdir(parents=True, exist_ok=True)
    for name, rows in (("train.jsonl", train_rows), ("dev.jsonl", dev_rows)):
        with (out_dir / name).open("w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")

    def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "clusters": len(rows),
            "repos": len({r["repo"] for r in rows}),
            "total_units": sum(r["unit_count"] for r in rows),
            "mean_units_per_cluster": round(sum(r["unit_count"] for r in rows) / max(1, len(rows)), 2),
            "clusters_with_screenshot": sum(1 for r in rows if r.get("screenshot_path")),
            "clusters_with_dom_triggers": sum(1 for r in rows if r.get("dom_trigger_count", 0) > 0),
            "clusters_with_type_names": sum(1 for r in rows if r.get("type_name_count", 0) > 0),
            "total_type_names": sum(r.get("type_name_count", 0) for r in rows),
            "clusters_with_callee_hints": sum(1 for r in rows if r.get("callee_hint_count", 0) > 0),
            "total_callee_hints": sum(r.get("callee_hint_count", 0) for r in rows),
            "by_track": dict(Counter(r.get("source_track", "unknown") for r in rows)),
        }

    manifest = {
        "schema_version": "sourcemedic.v2.cluster-dataset.v1",
        "train": summarize(train_rows),
        "dev": summarize(dev_rows),
        "train_dev_repo_overlap": 0,
        "heldout_touched": False,
        "skipped_notes": skipped_apps[:40],
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--assemble-all", action="store_true", help="Assemble full train.jsonl + dev.jsonl across OSS waves 1-4 + train web apps")
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset"))
    ap.add_argument("--web-apps-root", type=Path, default=Path(".local/sourcemedic-v2-web-apps"))
    ap.add_argument("--max-rows-per-repo", type=int, default=40)
    ap.add_argument("--bundle", type=Path, default=None)
    ap.add_argument("--pairs", type=Path, default=None)
    ap.add_argument("--asset", default=None)
    ap.add_argument("--html", type=Path, default=None)
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    if args.assemble_all:
        waves = [Path(".local") / f"oss-wave-v{i}" for i in (1, 2, 3, 4)]
        manifest = assemble_all_datasets(
            args.out_dir,
            oss_waves=waves,
            web_apps_root=args.web_apps_root,
            max_rows_per_repo=args.max_rows_per_repo,
        )
        print(json.dumps(manifest, indent=2))
        return

    if not (args.bundle and args.pairs and args.asset and args.out):
        raise SystemExit("Pass --assemble-all or --bundle/--pairs/--asset/--out")
    spans = _load_truth_spans(args.pairs, args.asset, allow_split="train")
    if not spans:
        raise SystemExit(f"Refusing to build training rows: 0 split=='train' spans found for asset {args.asset!r}")
    code = args.bundle.read_text(encoding="utf-8")
    html = args.html.read_text(encoding="utf-8") if args.html and args.html.is_file() else ""
    rows = build_cluster_training_rows(code, asset_name=args.asset, truth_spans=spans, html=html)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"Wrote {len(rows)} unified cluster training rows to {args.out}")


if __name__ == "__main__":
    main()
