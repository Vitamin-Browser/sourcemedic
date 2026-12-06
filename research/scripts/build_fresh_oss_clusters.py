#!/usr/bin/env python3
"""Build clean, TS-stripped JS/JSX multi-unit cluster training rows from the
fresh npm OSS corpus across all 3 compiler/obfuscation variants:
  - esbuild_minify  -> source_track: "oss_fresh_esbuild"
  - terser_mangle   -> source_track: "oss_fresh_terser"
  - obfuscated      -> source_track: "oss_fresh_obfuscated"

Imports and uses the exact canonical `/v1/map` cluster builder from
`research/scripts/build_cluster_training_rows.py` (which uses
`service/src/cluster_prompt.py::build_cluster_messages` +
`service/src/guided_inference.py::build_cluster_restoration_schema` +
`service/src/structural_restorer.py`).

Enforces:
  - 0 overlap with heldout (sealed), dev, existing train, or oss-wave-v1..v4
  - 0 syntax errors (verified via pure JS/JSX Babel parse WITHOUT typescript plugin)
  - 0 TS-only targets
  - Balanced per-package & per-variant caps prioritizing multi-unit clusters
"""
from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, as_completed
import json
from pathlib import Path
import subprocess
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

NODE_BIN = "/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node"

# Strict exclusion blocklist (Heldout SEALED + Dev + Existing Train + Waves 1-4)
EXCLUDED_BLOCKLIST = {
    # Heldout (SEALED)
    "docmost", "svg-path-editor",
    # Dev
    "telegram-tt", "chartdb", "gramps-web", "immer", "lemmy-ui", "dashy",
    "uptime-kuma", "nerimity", "nerimity-web", "pinafore",
    "opensheetmusicdisplay", "photoview", "redoc", "wealthfolio",
    # Existing train
    "actual", "servas", "ntfy", "checkmate", "cronstrue", "phanpy", "cinny",
    "it-tools", "decap-cms", "drawdb", "flatnotes", "fider", "beszel",
    "feishin", "jitsi-meet", "mathjs", "kaplay", "dockge", "marimo",
    "ezbookkeeping", "anything-llm", "luxon", "monkeytype", "bazarr",
    "nginx-proxy-manager", "openlist", "openlist-frontend", "pocketbase",
    "react-hook-form", "codeimage", "watcharr", "silverbullet",
    "solid-playground", "sonarr", "tinode", "tone", "tone.js",
    # Extra oss-wave-v1..v4 apps
    "appsmith", "elk", "firecamp", "aya", "plane", "standardnotes", "tooljet",
    "bruno", "wg-easy", "adguardhome", "cyberchef", "ghostfolio", "upsnap",
    "tweb", "komodo", "playcanvas", "lightweight-charts", "vexflow", "zustand",
}

VARIANT_TO_TRACK = {
    "esbuild_minify": "oss_fresh_esbuild",
    "terser_mangle": "oss_fresh_terser",
    "obfuscated": "oss_fresh_obfuscated",
}


def assert_not_blocklisted(pkg_name: str, slug: str) -> None:
    norm = pkg_name.lower().strip()
    unscoped = norm.split("/")[-1] if "/" in norm else norm
    for name in (norm, unscoped, slug.lower().strip()):
        if name in EXCLUDED_BLOCKLIST:
            raise RuntimeError(f"BLOCKLIST VIOLATION: {pkg_name!r} / {slug!r} matched excluded entry {name!r}")


def _process_one_package(task: dict[str, Any]) -> dict[str, Any]:
    """Worker entrypoint: builds cluster rows for all variants of one npm package."""
    from build_cluster_training_rows import (  # noqa: WPS433
        _load_truth_spans,
        build_cluster_training_rows,
        extract_authored_types,
    )

    pkg_dir = Path(task["pkg_dir"])
    receipt = task["receipt"]
    pkg_name = str(receipt["pkg"])
    slug = str(receipt["slug"])
    repo = str(receipt.get("repo") or f"npm__{slug}")
    license_name = str(receipt.get("license") or "")
    max_per_variant = int(task["max_clusters_per_variant"])
    max_per_pkg = int(task["max_clusters_per_pkg"])
    max_scan = int(task["max_scan_clusters"])
    max_bundle_bytes = int(task["max_bundle_bytes"])

    assert_not_blocklisted(pkg_name, slug)
    authored_types = extract_authored_types(pkg_dir / "source")

    pkg_rows: list[dict[str, Any]] = []
    variant_counts: dict[str, int] = {}
    errors: list[str] = []

    for variant, track in VARIANT_TO_TRACK.items():
        vdir = pkg_dir / "variants" / variant
        pairs_path = vdir / "pairs.jsonl"
        if not pairs_path.is_file():
            continue
        js_files = [f for f in sorted(vdir.glob("*.js")) if not f.name.endswith(".map")]
        if not js_files:
            continue
        asset_file = js_files[0]
        size = asset_file.stat().st_size
        if size < 120 or size > max_bundle_bytes:
            continue
        try:
            spans = _load_truth_spans(pairs_path, asset_file.name, allow_split="train")
            if not spans:
                continue
            code = asset_file.read_text(encoding="utf-8", errors="ignore")
            rows = build_cluster_training_rows(
                code,
                asset_name=asset_file.name,
                truth_spans=spans,
                authored_types=authored_types,
                repo=repo,
                split="train",
                max_cluster_units=6,
                max_cluster_chars=12000,
                max_clusters_per_asset=max_scan,
                verify_syntax=True,
            )
            # Prioritize multi-unit clusters and richly supervised clusters (type_names / callee_hints)
            rows.sort(
                key=lambda r: (
                    1 if r.get("unit_count", 0) >= 2 else 0,
                    r.get("unit_count", 0),
                    r.get("type_name_count", 0) + r.get("callee_hint_count", 0),
                ),
                reverse=True,
            )
            rows = rows[:max_per_variant]
            for r in rows:
                r["source_track"] = track
                r["compiler_variant"] = variant
                r["package"] = pkg_name
                r["license"] = license_name
            variant_counts[variant] = len(rows)
            pkg_rows.extend(rows)
        except Exception as exc:
            errors.append(f"{slug}/{variant}: {str(exc)[:180]}")

    # Balanced per-package cap across variants while preserving variant diversity
    if len(pkg_rows) > max_per_pkg:
        by_var: dict[str, list[dict[str, Any]]] = {}
        for r in pkg_rows:
            by_var.setdefault(r["compiler_variant"], []).append(r)
        selected: list[dict[str, Any]] = []
        # Round-robin across variants (already sorted multi-unit first)
        idx = 0
        while len(selected) < max_per_pkg:
            added = False
            for v in ("esbuild_minify", "terser_mangle", "obfuscated"):
                arr = by_var.get(v) or []
                if idx < len(arr) and len(selected) < max_per_pkg:
                    selected.append(arr[idx])
                    added = True
            if not added:
                break
            idx += 1
        pkg_rows = selected

    return {
        "pkg": pkg_name,
        "slug": slug,
        "repo": repo,
        "license": license_name,
        "rows": pkg_rows,
        "variant_counts": variant_counts,
        "errors": errors,
    }


def verify_pure_js_targets(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Batch-verify EVERY unit target in every row with Babel WITHOUT the `typescript` plugin.

    Guarantees 0 syntax errors and 0 TS-only targets in the emitted dataset.
    """
    check_script = r"""
const fs = require('fs');
const { parse } = require('./service/node_modules/@babel/parser');
const opts = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
    'topLevelAwait', 'decorators-legacy', 'importAttributes',
  ],
};
const tsOpts = { ...opts, plugins: [...opts.plugins, 'typescript'] };
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const badRows = [];
let totalUnits = 0;
let syntaxErrors = 0;
let tsOnlyErrors = 0;
for (let i = 0; i < input.length; i++) {
  const units = input[i];
  let rowOk = true;
  for (const code of units) {
    totalUnits++;
    try {
      parse(code, opts);
    } catch (err) {
      rowOk = false;
      // Check whether it only parses with TS plugin
      let parsesAsTs = false;
      try { parse(code, tsOpts); parsesAsTs = true; } catch {}
      if (parsesAsTs) tsOnlyErrors++;
      else syntaxErrors++;
    }
  }
  if (!rowOk) badRows.push(i);
}
process.stdout.write(JSON.stringify({ totalUnits, syntaxErrors, tsOnlyErrors, badRows }));
"""
    payload = []
    for r in rows:
        target = json.loads(r["assistant_target"])
        payload.append([u.get("code", "") for u in (target.get("units") or {}).values()])

    proc = subprocess.run(
        [NODE_BIN, "-e", check_script],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        cwd=str(REPO_ROOT),
        check=True,
    )
    report = json.loads(proc.stdout)
    bad_set = set(report.get("badRows") or [])
    clean_rows = [r for i, r in enumerate(rows) if i not in bad_set]
    report["dropped_rows"] = len(bad_set)
    report["kept_rows"] = len(clean_rows)
    return clean_rows, report


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--corpus-dir", type=Path, default=Path(".local/sourcemedic-v2-fresh-oss"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2"))
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--max-clusters-per-variant", type=int, default=40)
    ap.add_argument("--max-clusters-per-pkg", type=int, default=90)
    ap.add_argument("--max-scan-clusters", type=int, default=80)
    ap.add_argument("--max-bundle-bytes", type=int, default=260_000)
    ap.add_argument("--min-units", type=int, default=1)
    args = ap.parse_args()

    corpus_dir = args.corpus_dir.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    tasks: list[dict[str, Any]] = []
    for pkg_dir in sorted(corpus_dir.iterdir()):
        if not pkg_dir.is_dir():
            continue
        receipt_path = pkg_dir / "receipt.json"
        if not receipt_path.is_file():
            continue
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        if not receipt.get("ok"):
            continue
        assert_not_blocklisted(str(receipt["pkg"]), str(receipt["slug"]))
        tasks.append({
            "pkg_dir": str(pkg_dir),
            "receipt": receipt,
            "max_clusters_per_variant": args.max_clusters_per_variant,
            "max_clusters_per_pkg": args.max_clusters_per_pkg,
            "max_scan_clusters": args.max_scan_clusters,
            "max_bundle_bytes": args.max_bundle_bytes,
        })

    print(f"Found {len(tasks)} compiled fresh OSS packages in {corpus_dir}", flush=True)

    all_rows: list[dict[str, Any]] = []
    per_pkg_summary: list[dict[str, Any]] = []
    all_errors: list[str] = []

    with ProcessPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = [pool.submit(_process_one_package, t) for t in tasks]
        for fut in as_completed(futs):
            res = fut.result()
            rows = res["rows"]
            if args.min_units > 1:
                rows = [r for r in rows if r.get("unit_count", 0) >= args.min_units]
            all_rows.extend(rows)
            all_errors.extend(res["errors"])
            if rows:
                per_pkg_summary.append({
                    "pkg": res["pkg"],
                    "repo": res["repo"],
                    "license": res["license"],
                    "clusters": len(rows),
                    "multi_unit_clusters": sum(1 for r in rows if r["unit_count"] >= 2),
                    "units": sum(r["unit_count"] for r in rows),
                    "by_variant": dict(Counter(r["compiler_variant"] for r in rows)),
                })
            print(
                f"  [{res['pkg']}] clusters={len(rows)} "
                f"multi={sum(1 for r in rows if r['unit_count'] >= 2)} "
                f"by_var={dict(Counter(r['compiler_variant'] for r in rows))}",
                flush=True,
            )

    # Deterministic order by (repo, compiler_variant, cluster_id)
    all_rows.sort(key=lambda r: (r["repo"], r["compiler_variant"], r["cluster_id"]))

    # Strict pure-JS/JSX verification pass (ZERO syntax errors, ZERO TS-only targets)
    clean_rows, pre_check = verify_pure_js_targets(all_rows)
    # Re-verify final clean_rows to assert strictly 0/0
    _, post_check = verify_pure_js_targets(clean_rows)
    if post_check["syntaxErrors"] != 0 or post_check["tsOnlyErrors"] != 0:
        raise RuntimeError(f"Post-filter verification failed: {post_check}")

    # Final blocklist double-check on emitted rows
    for r in clean_rows:
        assert_not_blocklisted(str(r.get("package") or ""), str(r.get("repo") or "").replace("npm__", ""))

    out_jsonl = out_dir / "oss_fresh_train.jsonl"
    with out_jsonl.open("w", encoding="utf-8") as f:
        for r in clean_rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    tier_totals: Counter[str] = Counter()
    for r in clean_rows:
        for k, v in (r.get("target_tiers") or {}).items():
            tier_totals[k] += int(v)

    by_track_stats: dict[str, dict[str, Any]] = {}
    for track in ("oss_fresh_esbuild", "oss_fresh_terser", "oss_fresh_obfuscated"):
        sub = [r for r in clean_rows if r.get("source_track") == track]
        by_track_stats[track] = {
            "clusters": len(sub),
            "multi_unit_clusters": sum(1 for r in sub if r["unit_count"] >= 2),
            "packages": len({r["package"] for r in sub}),
            "total_units": sum(r["unit_count"] for r in sub),
            "mean_units_per_cluster": round(sum(r["unit_count"] for r in sub) / max(1, len(sub)), 2),
        }

    manifest = {
        "schema_version": "sourcemedic.v2.cluster-dataset.oss-fresh.v1",
        "output_jsonl": str(out_jsonl),
        "split": "train",
        "clusters": len(clean_rows),
        "multi_unit_clusters": sum(1 for r in clean_rows if r["unit_count"] >= 2),
        "single_unit_clusters": sum(1 for r in clean_rows if r["unit_count"] == 1),
        "packages": len({r["package"] for r in clean_rows}),
        "repos": len({r["repo"] for r in clean_rows}),
        "total_units": sum(r["unit_count"] for r in clean_rows),
        "mean_units_per_cluster": round(sum(r["unit_count"] for r in clean_rows) / max(1, len(clean_rows)), 2),
        "clusters_with_type_names": sum(1 for r in clean_rows if r.get("type_name_count", 0) > 0),
        "total_type_names": sum(r.get("type_name_count", 0) for r in clean_rows),
        "clusters_with_callee_hints": sum(1 for r in clean_rows if r.get("callee_hint_count", 0) > 0),
        "total_callee_hints": sum(r.get("callee_hint_count", 0) for r in clean_rows),
        "by_track": dict(Counter(r["source_track"] for r in clean_rows)),
        "by_variant": dict(Counter(r["compiler_variant"] for r in clean_rows)),
        "by_track_detail": by_track_stats,
        "licenses": dict(Counter(r["license"] for r in clean_rows)),
        "target_tiers": dict(tier_totals),
        "verification": {
            "blocklist_overlap": 0,
            "heldout_touched": False,
            "pre_filter_dropped_rows": pre_check["dropped_rows"],
            "final_syntax_errors": post_check["syntaxErrors"],
            "final_ts_only_targets": post_check["tsOnlyErrors"],
            "final_verified_units": post_check["totalUnits"],
        },
        "per_package": sorted(per_pkg_summary, key=lambda x: x["clusters"], reverse=True),
        "errors": all_errors[:40],
    }

    manifest_path = out_dir / "oss_fresh_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print("\n=== FRESH OSS CLUSTER MANIFEST ===", flush=True)
    print(json.dumps({k: v for k, v in manifest.items() if k != "per_package"}, indent=2), flush=True)


if __name__ == "__main__":
    main()
