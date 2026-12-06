#!/usr/bin/env python3
"""Track 4 Cluster Builder — Convert Hard Compilers & Extreme Obfuscation Corpus into Training Rows.

Reads `.local/sourcemedic-v2-hard-compilers/` (built by `build_hard_compilers_corpus.mjs`) covering:
  - `closure_simple`       (Google Closure Compiler SIMPLE_OPTIMIZATIONS)
  - `closure_advanced`     (Google Closure Compiler ADVANCED_OPTIMIZATIONS — property mangling + inlining)
  - `terser_mangle_props`  (Terser internal property mangling)
  - `es5_downleveled_swc`  (SWC ES5 downleveling: async state machines, `_create_class`, `var` hoisting)
  - `obfuscated_extreme`   (Heavy `javascript-obfuscator`: `_0x` + RC4 + splitStrings + CFF 0.75 + deadCode)
  - `js_confuser`          (Distinct 2nd obfuscator engine: dispatcher + opaque predicates + string concealing)

Uses the exact production `/v1/map` cluster pipeline (`build_cluster_training_rows.py`) and writes:
  - `.local/sourcemedic-v2-cluster-dataset-v2/hard_compilers_train.jsonl`
  - `.local/sourcemedic-v2-cluster-dataset-v2/hard_compilers_manifest.json`
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "scripts"))

from build_cluster_training_rows import (  # noqa: E402
    build_cluster_training_rows,
    extract_authored_types,
    _load_truth_spans,
)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--corpus-dir", type=Path, default=Path(".local/sourcemedic-v2-hard-compilers"))
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2"))
    ap.add_argument("--max-clusters-per-variant", type=int, default=16)
    args = ap.parse_args()

    manifest_path = args.corpus_dir / "hard_manifest.json"
    if not manifest_path.is_file():
        raise SystemExit(f"Missing {manifest_path}; run build_hard_compilers_corpus.mjs first.")

    src_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    all_rows: list[dict[str, Any]] = []
    by_profile = Counter()
    by_kind = Counter()
    errors: list[str] = []

    for item in src_manifest.get("items") or []:
        slug = item["slug"]
        repo = item["repo"]
        item_dir = args.corpus_dir / slug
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
            v_dir = item_dir / "variants" / profile
            asset = vinfo["asset"]
            asset_file = v_dir / asset
            pairs_file = v_dir / "pairs.jsonl"
            if not asset_file.is_file() or not pairs_file.is_file():
                continue
            try:
                spans = _load_truth_spans(pairs_file, asset, allow_split="train")
                if not spans:
                    continue
                code = asset_file.read_text(encoding="utf-8", errors="ignore")
                rows = build_cluster_training_rows(
                    code,
                    asset_name=asset,
                    truth_spans=spans,
                    authored_types=authored_types,
                    html=html,
                    ref_dom=ref_dom,
                    screenshot_path=shot,
                    repo=repo,
                    split="train",
                    max_clusters_per_asset=args.max_clusters_per_variant,
                )
                for r in rows:
                    r["source_track"] = f"hard_{profile}"
                    r["compiler_variant"] = profile
                    r["source_bucket"] = "hard_compilers"
                    by_profile[profile] += 1
                    by_kind[item.get("kind", "unknown")] += 1
                all_rows.extend(rows)
            except Exception as exc:
                errors.append(f"{slug}/{profile}:{str(exc)[:120]}")

    args.out_dir.mkdir(parents=True, exist_ok=True)
    out_jsonl = args.out_dir / "hard_compilers_train.jsonl"
    out_jsonl.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in all_rows) + ("\n" if all_rows else ""), encoding="utf-8")

    out_manifest = {
        "schema_version": "sourcemedic.v2.hard-compilers-clusters.v1",
        "output_jsonl": str(out_jsonl),
        "clusters": len(all_rows),
        "repos": len({r["repo"] for r in all_rows}),
        "total_units": sum(int(r.get("unit_count") or 0) for r in all_rows),
        "clusters_with_screenshot": sum(1 for r in all_rows if r.get("screenshot_path")),
        "clusters_with_dom_triggers": sum(1 for r in all_rows if int(r.get("dom_trigger_count") or 0) > 0),
        "clusters_with_type_names": sum(1 for r in all_rows if int(r.get("type_name_count") or 0) > 0),
        "clusters_with_callee_hints": sum(1 for r in all_rows if int(r.get("callee_hint_count") or 0) > 0),
        "by_profile": dict(by_profile),
        "by_kind": dict(by_kind),
        "error_count": len(errors),
        "errors": errors[:30],
    }
    (args.out_dir / "hard_compilers_manifest.json").write_text(json.dumps(out_manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(out_manifest, indent=2), flush=True)


if __name__ == "__main__":
    main()
