#!/usr/bin/env python3
"""Build SourceMedic v2 Multimodal Cluster-Joint Training Corpus (v2: 64 diverse web apps).

Uses the exact production `/v1/map` service pipeline:
  - `structural_restorer.prepare_request` + `structural-prepare` RPC
  - `structural_restorer.prompt_pack` + `cluster_prompt.build_cluster_messages`
  - `guided_inference.build_cluster_restoration_schema`
  - `structural-verify-unit` RPC (`structural_restorer.tier_of`)

Reads the 64 fresh train-only web apps from `.local/sourcemedic-v2-web-apps-v2/` and writes:
  - `.local/sourcemedic-v2-cluster-dataset-v2/multimodal_v2_train.jsonl`
  - `.local/sourcemedic-v2-cluster-dataset-v2/multimodal_v2_manifest.json`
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
from structural_restorer import TIER_RANK, prepare_request, prompt_pack, tier_of  # noqa: E402

INTERFACE_RE = re.compile(
    r"(?:export\s+)?(?:interface|type)\s+([A-Z][A-Za-z0-9_]*)(?:\s*<[^>]{0,80}>)?\s*(?:extends\s+[^{]{1,80})?(?:=\s*)?\{([^{}]{10,1600})\}",
    re.MULTILINE,
)
FIELD_NAME_RE = re.compile(r"^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:", re.MULTILINE)


def extract_authored_types(source_dir: Path | None) -> list[dict[str, Any]]:
    """Extract authored TypeScript `interface` / `type` field sets from an app's `source/` tree."""
    if not source_dir or not source_dir.is_dir():
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    files = sorted(list(source_dir.rglob("*.ts")) + list(source_dir.rglob("*.tsx")))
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
        out = re.sub(rf"(?<![.\w$]){re.escape(authored)}(?![\w$]\s*:|\w|\$)", emitted, out)
    return out


def load_truth_spans(pairs_path: Path, asset_name: str) -> list[dict[str, Any]]:
    spans: list[dict[str, Any]] = []
    for line in pairs_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        split = str(row.get("split") or "")
        if split != "train":
            raise RuntimeError(f"Refusing non-train split ({split!r}) in {pairs_path}")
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


def match_span(start: int, end: int, spans: list[dict[str, Any]]) -> dict[str, Any] | None:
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


def build_app_cluster_rows(
    rpc: Any,
    app_dir: Path,
    *,
    family: str,
    compiler: str,
    max_cluster_units: int = 6,
    max_cluster_chars: int = 12000,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    asset_name = "app.min.js"
    asset_file = app_dir / "capture" / "native" / asset_name
    pairs_path = app_dir / "pairs-native.jsonl"
    shot_file = app_dir / "screenshot.png"
    html_file = app_dir / "rendered.html"
    ref_dom_file = app_dir / "ref_dom.json"

    if not asset_file.is_file() or not pairs_path.is_file():
        raise RuntimeError(f"Missing bundle or pairs in {app_dir}")
    if not shot_file.is_file() or shot_file.stat().st_size < 2000:
        raise RuntimeError(f"Missing or empty screenshot in {app_dir}")

    bundle_code = asset_file.read_text(encoding="utf-8")
    html = html_file.read_text(encoding="utf-8") if html_file.is_file() else ""
    ref_dom = json.loads(ref_dom_file.read_text(encoding="utf-8")) if ref_dom_file.is_file() else None
    truth_spans = load_truth_spans(pairs_path, asset_name)
    authored_types = extract_authored_types(app_dir / "source")
    screenshot_path = str(shot_file.resolve())

    req = prepare_request(
        bundle_code,
        filename=asset_name,
        page={"html": html} if html else None,
        screenshot_path=screenshot_path,
        max_cluster_units=max_cluster_units,
        max_cluster_chars=max_cluster_chars,
    )
    if ref_dom is not None:
        req["ref_dom"] = ref_dom

    prep = rpc.call("structural-prepare", req)
    if not prep.get("ok"):
        raise RuntimeError(f"structural-prepare failed for {app_dir.name}: {prep.get('error')}")

    unit_spans = prep.get("unit_spans") or {}
    cluster_packs = prep.get("cluster_packs") or []

    truth_by_uid: dict[str, dict[str, Any]] = {}
    truth_by_emitted: dict[str, dict[str, Any]] = {}
    authored_to_emitted_all: dict[str, str] = {}
    for pack in cluster_packs:
        for u in pack.get("units") or []:
            uid = u["unit_id"]
            sp = unit_spans.get(uid) or {}
            if sp.get("shipped_start") is None:
                continue
            m = match_span(int(sp["shipped_start"]), int(sp["shipped_end"]), truth_spans)
            if m:
                truth_by_uid[uid] = m
                truth_by_emitted[u["emitted_name"]] = m
                authored_to_emitted_all[m["suggested_name"]] = u["emitted_name"]

    rows: list[dict[str, Any]] = []
    syntax_errors = 0
    non_proven_samples: list[dict[str, Any]] = []

    for pack in cluster_packs:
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
            orig = (unit_spans.get(uid) or {}).get("code") or ""

            candidates = [adapted_src] if adapted_src == m["source"] else [adapted_src, m["source"]]
            best_chk = None
            best_cand = None
            best_rank = -1
            for cand in candidates:
                got = rpc.call("structural-verify-unit", {"orig_code": orig, "cand_code": cand, "allow_tested": False})
                has_syntax = any(i.get("kind") == "syntax" for i in got.get("issues") or [])
                if has_syntax:
                    continue
                t = tier_of(got)
                rank = TIER_RANK.get(t, 0)
                if rank > best_rank:
                    best_rank = rank
                    best_chk = got
                    best_cand = cand
                if t == "proven":
                    break

            if best_chk is None or best_cand is None:
                syntax_errors += 1
                continue

            t = tier_of(best_chk)
            unit_tiers[uid] = t
            if t != "proven" and len(non_proven_samples) < 5:
                non_proven_samples.append({
                    "app": app_dir.name,
                    "compiler": compiler,
                    "unit": m["suggested_name"],
                    "tier": t,
                    "issues": (best_chk.get("issues") or [])[:2],
                })
            valid_unit_ids.append(uid)
            matched_paths.append(m["authored_path"])
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {m['authored_path']}",
                "code": best_cand,
            }

        if not valid_unit_ids:
            continue

        type_names_target = match_latent_types_to_authored(pack.get("latent_types") or [], authored_types)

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
            "split": "train",
            "repo": app_dir.name,
            "asset": asset_name,
            "source_track": "multimodal_web_app_v2",
            "family": family,
            "compiler": compiler,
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

    diag = {
        "deobfuscated": bool(prep.get("deobfuscated")),
        "truth_spans": len(truth_spans),
        "matched_units": len(truth_by_uid),
        "syntax_errors": syntax_errors,
        "non_proven_samples": non_proven_samples,
    }
    return rows, diag


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--apps-root", type=Path, default=Path(".local/sourcemedic-v2-web-apps-v2"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2"))
    ap.add_argument("--max-cluster-units", type=int, default=6)
    ap.add_argument("--max-cluster-chars", type=int, default=12000)
    args = ap.parse_args()

    manifest_path = args.apps_root / "manifest.json"
    if not manifest_path.is_file():
        raise SystemExit(f"Missing apps manifest: {manifest_path}")
    apps_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    app_entries = apps_manifest.get("apps") or []

    # Verify zero overlap with v1 web apps
    v1_root = Path(".local/sourcemedic-v2-web-apps")
    v1_names = {p.name for p in v1_root.iterdir() if p.is_dir()} if v1_root.is_dir() else set()
    for ent in app_entries:
        if ent["id"] in v1_names:
            raise RuntimeError(f"Slug overlap detected with v1 web apps: {ent['id']}")

    rpc = get_rpc_pool(size=4)
    all_rows: list[dict[str, Any]] = []
    tier_totals: Counter[str] = Counter()
    tiers_by_compiler: dict[str, Counter[str]] = {}
    tiers_by_family: dict[str, Counter[str]] = {}
    clusters_by_compiler: Counter[str] = Counter()
    clusters_by_family: Counter[str] = Counter()
    total_syntax_errors = 0
    missing_screenshots = 0
    deobf_apps = 0
    non_proven_samples: list[dict[str, Any]] = []

    for ent in app_entries:
        app_id = ent["id"]
        family = ent["family"]
        compiler = ent["compiler"]
        app_dir = args.apps_root / app_id
        if not (app_dir / "screenshot.png").is_file():
            missing_screenshots += 1
        rows, diag = build_app_cluster_rows(
            rpc,
            app_dir,
            family=family,
            compiler=compiler,
            max_cluster_units=args.max_cluster_units,
            max_cluster_chars=args.max_cluster_chars,
        )
        if diag["deobfuscated"]:
            deobf_apps += 1
        total_syntax_errors += diag["syntax_errors"]
        if len(non_proven_samples) < 20:
            non_proven_samples.extend(diag["non_proven_samples"][: max(0, 20 - len(non_proven_samples))])

        tiers_by_compiler.setdefault(compiler, Counter())
        tiers_by_family.setdefault(family, Counter())
        for r in rows:
            clusters_by_compiler[compiler] += 1
            clusters_by_family[family] += 1
            for k, v in (r.get("target_tiers") or {}).items():
                tier_totals[k] += v
                tiers_by_compiler[compiler][k] += v
                tiers_by_family[family][k] += v
        all_rows.extend(rows)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    out_jsonl = args.out_dir / "multimodal_v2_train.jsonl"
    with out_jsonl.open("w", encoding="utf-8") as f:
        for r in all_rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    total_units = sum(r["unit_count"] for r in all_rows)
    proven_units = tier_totals.get("proven", 0)
    proven_rate = round(proven_units / max(1, total_units), 4)

    def rate_map(m: dict[str, Counter[str]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, cnt in sorted(m.items()):
            tot = sum(cnt.values())
            out[k] = {
                "total_units": tot,
                "tiers": dict(cnt),
                "proven_rate": round(cnt.get("proven", 0) / max(1, tot), 4),
            }
        return out

    manifest = {
        "schema_version": "sourcemedic.v2.multimodal-cluster-dataset-v2.v1",
        "apps_total": len(app_entries),
        "apps_with_rows": len({r["repo"] for r in all_rows}),
        "clusters": len(all_rows),
        "total_units": total_units,
        "mean_units_per_cluster": round(total_units / max(1, len(all_rows)), 2),
        "missing_screenshots": missing_screenshots,
        "syntax_errors": total_syntax_errors,
        "deobfuscated_apps": deobf_apps,
        "target_tiers": dict(tier_totals),
        "proven_rate": proven_rate,
        "clusters_with_screenshot": sum(1 for r in all_rows if r.get("screenshot_path") and Path(r["screenshot_path"]).is_file()),
        "clusters_with_dom_triggers": sum(1 for r in all_rows if r.get("dom_trigger_count", 0) > 0),
        "total_dom_triggers": sum(r.get("dom_trigger_count", 0) for r in all_rows),
        "clusters_with_type_names": sum(1 for r in all_rows if r.get("type_name_count", 0) > 0),
        "total_type_names": sum(r.get("type_name_count", 0) for r in all_rows),
        "clusters_with_callee_hints": sum(1 for r in all_rows if r.get("callee_hint_count", 0) > 0),
        "total_callee_hints": sum(r.get("callee_hint_count", 0) for r in all_rows),
        "clusters_by_family": dict(clusters_by_family),
        "clusters_by_compiler": dict(clusters_by_compiler),
        "tiers_by_compiler": rate_map(tiers_by_compiler),
        "tiers_by_family": rate_map(tiers_by_family),
        "non_proven_samples": non_proven_samples,
        "heldout_touched": False,
        "v1_slug_overlap": 0,
    }
    manifest_out = args.out_dir / "multimodal_v2_manifest.json"
    manifest_out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
