#!/usr/bin/env python3
"""Unified Multimodal Cluster-Joint Structural Restoration Dataset Builder (v2).

Rows are built from the production path of `POST /v1/map` (`structural_restorer.py`):
  - `prepare_request` + `structural-prepare`: deobfuscation, lifting, nested units, DOM triggers,
    latent types and cluster packs exactly as served; each unit reports its span in the shipped
    bytes, where it is matched to source-map ground truth;
  - `prompt_pack` + `cluster_prompt.build_cluster_messages`: the first-visit prompt;
  - `guided_inference.build_cluster_restoration_schema`: the decoding schema;
  - `structural-verify-unit`: the production assessor; each row records how many targets it
    would keep as proven, partial or names-only (`target_tiers`).

Upgrades in v2:
  1. Permanent TypeScript annotation stripping on every `units[*].code` target via batched Node
     `esbuild.transformSync(..., { loader: 'tsx', jsx: 'preserve', target: 'esnext' })` + Babel
     JS-only syntax verification (`tsOnly == 0`), matching `structural_rename.mjs`.
  2. NO hard `MAX_BUNDLE_BYTES` cap: ingests full real-world SPA bundles (1MB–20MB+) with
     per-asset RPC timeout guards, memory-safe mega-bundle serialization, and per-asset timing
     diagnostics in the manifest.
  3. Matches truth spans across ALL cluster packs (via O(log N) span indexing) before applying
     `max_clusters_per_asset` so large bundles with vendor chunks never drop first-party clusters.
  4. Ingests on-disk OSS compiler stress variants (`terser-dense`, `obfuscated-*`) for `train`
     split repos tagged as `source_track: "oss_stress_variant"`.
  5. Hard split isolation: NEVER opens or touches sealed `heldout` repos, NEVER mixes any of the
     13 `dev` repos into `train`, and verifies `prompt_path_leaks == 0` and `ts_only_units == 0`.
"""
from __future__ import annotations

import argparse
import atexit
import bisect
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from typing import Any

# Ensure supported Node (v24.15.0) is first on PATH before spawning any Node RPC workers.
_SUPPORTED_NODE_BIN_DIR = Path("/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin")
if _SUPPORTED_NODE_BIN_DIR.is_dir():
    _cur_path = os.environ.get("PATH", "")
    if str(_SUPPORTED_NODE_BIN_DIR) not in _cur_path.split(os.pathsep):
        os.environ["PATH"] = f"{_SUPPORTED_NODE_BIN_DIR}{os.pathsep}{_cur_path}"

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))

from cluster_prompt import build_cluster_messages  # noqa: E402
from guided_inference import build_cluster_restoration_schema  # noqa: E402
from node_rpc_pool import NodeRpcPool, get_rpc_pool  # noqa: E402
from structural_restorer import prepare_request, prompt_pack  # noqa: E402

INTERFACE_RE = re.compile(
    r"(?:export\s+)?(?:interface|type)\s+([A-Z][A-Za-z0-9_]*)(?:\s*<[^>]{0,80}>)?\s*(?:extends\s+[^{]{1,80})?(?:=\s*)?\{([^{}]{10,1600})\}",
    re.MULTILINE,
)
FIELD_NAME_RE = re.compile(r"^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:", re.MULTILINE)

# Sealed heldout repos: NEVER open, stat, or inspect anything inside these directories.
SEALED_HELDOUT_REPOS = frozenset({
    "docmost__docmost",
    "yqnn__svg-path-editor",
})

# Canonical 13 dev repos: NEVER allowed in `train`.
KNOWN_DEV_REPOS = frozenset({
    "ajaxy__telegram-tt",
    "chartdb__chartdb",
    "gramps-project__gramps-web",
    "immerjs__immer",
    "lemmynet__lemmy-ui",
    "lissy93__dashy",
    "louislam__uptime-kuma",
    "nerimity__nerimity-web",
    "nolanlawson__pinafore",
    "opensheetmusicdisplay__opensheetmusicdisplay",
    "photoview__photoview",
    "redocly__redoc",
    "wealthfolio__wealthfolio",
})

STRESS_PROFILES = (
    "terser-dense",
    "obfuscated-control-flow",
    "obfuscated-numbers-strings",
    "obfuscated-opaque-deadcode",
)

STRIP_TS_SCRIPT = Path(__file__).resolve().parent / "strip_ts_batch.mjs"
MEGA_BUNDLE_BYTES = 3_000_000  # Serialize concurrent structural-prepare for >=3MB bundles to keep RAM bounded


class TsStripperClient:
    """Thread-safe persistent Node client for batched esbuild TS stripping + clean-JS validation."""

    def __init__(self, script_path: Path = STRIP_TS_SCRIPT) -> None:
        self._script = script_path
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._next_id = 1
        atexit.register(self.close)

    def _ensure_proc(self) -> subprocess.Popen[str]:
        if self._proc is None or self._proc.poll() is not None:
            self.close()
            node_bin = str(_SUPPORTED_NODE_BIN_DIR / "node") if (_SUPPORTED_NODE_BIN_DIR / "node").is_file() else "node"
            self._proc = subprocess.Popen(
                [node_bin, str(self._script), "--daemon"],
                cwd=str(REPO_ROOT),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
            )
        return self._proc

    def strip_batch(self, codes: list[str]) -> list[dict[str, Any]]:
        if not codes:
            return []
        with self._lock:
            proc = self._ensure_proc()
            req_id = self._next_id
            self._next_id += 1
            payload = json.dumps({"id": req_id, "codes": codes}, ensure_ascii=False)
            assert proc.stdin is not None and proc.stdout is not None
            try:
                proc.stdin.write(payload + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                if not line:
                    raise RuntimeError("strip_ts_batch daemon closed stdout")
                resp = json.loads(line)
                if not resp.get("ok"):
                    raise RuntimeError(f"strip_ts_batch error: {resp.get('error')}")
                return resp["results"]
            except Exception:
                self.close()
                raise

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


_GLOBAL_TS_STRIPPER: TsStripperClient | None = None
_GLOBAL_TS_LOCK = threading.Lock()


def get_ts_stripper() -> TsStripperClient:
    global _GLOBAL_TS_STRIPPER
    with _GLOBAL_TS_LOCK:
        if _GLOBAL_TS_STRIPPER is None:
            _GLOBAL_TS_STRIPPER = TsStripperClient()
        return _GLOBAL_TS_STRIPPER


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
    valid = {
        authored: emitted
        for authored, emitted in external_authored_to_emitted.items()
        if authored and emitted and authored != emitted and len(authored) >= 3
    }
    if not valid:
        return code
    # Single compiled alternation regex (longest first) instead of O(|map|) re.sub scans.
    pattern = re.compile(
        r"(?<![.\w$])(" + "|".join(re.escape(k) for k in sorted(valid, key=len, reverse=True)) + r")(?![\w$]\s*:|\w|\$)"
    )
    return pattern.sub(lambda m: valid[m.group(1)], code)


def _iter_jsonl_safe(path: Path):
    """Yield parsed JSON objects from a JSONL file, skipping any truncated/corrupted lines."""
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if not line.strip():
            continue
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue


def _load_truth_spans(pairs_path: Path, asset_name: str, *, allow_split: str) -> list[dict[str, Any]]:
    spans: list[dict[str, Any]] = []
    for row in _iter_jsonl_safe(pairs_path):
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
            if comp.get("primary") is False:
                continue
            if comp.get("asset") == asset_name and comp.get("start") is not None and comp.get("end") is not None:
                start_i = int(comp["start"])
                end_i = int(comp["end"])
                if end_i <= start_i:
                    continue
                spans.append({
                    "start": start_i,
                    "end": end_i,
                    "authored_path": str(authored_path),
                    "suggested_name": str(suggested),
                    "source": str(source),
                    "repo": str(row.get("repo") or ""),
                    "profile": str(row.get("profile") or "native-production"),
                })
    return spans


class _SpanIndex:
    """Sorted-start interval index for fast O(log N) IoU>=0.5 span matching."""

    def __init__(self, spans: list[dict[str, Any]]) -> None:
        self._spans = sorted(spans, key=lambda s: (s["start"], s["end"]))
        self._starts = [s["start"] for s in self._spans]
        self._max_len = max((s["end"] - s["start"] for s in self._spans), default=0)

    def match(self, start: int, end: int) -> dict[str, Any] | None:
        if not self._spans or end <= start:
            return None
        lo = bisect.bisect_left(self._starts, start - self._max_len)
        hi = bisect.bisect_right(self._starts, end)
        best = None
        best_iou = 0.0
        for sp in self._spans[lo:hi]:
            inter = min(end, sp["end"]) - max(start, sp["start"])
            if inter <= 0:
                continue
            union = max(end, sp["end"]) - min(start, sp["start"])
            iou = inter / union if union > 0 else 0.0
            if iou > best_iou:
                best_iou = iou
                best = sp
        return best if best_iou >= 0.5 else None


def _match_span(start: int, end: int, spans: list[dict[str, Any]]) -> dict[str, Any] | None:
    return _SpanIndex(spans).match(start, end)


def _has_prompt_path_leak(messages: list[dict[str, Any]], authored_paths: list[str]) -> bool:
    prompt_text = "\n".join(str(m.get("content") or "") for m in messages)
    for ap in set(authored_paths):
        if ap and "/" in ap and ap in prompt_text:
            return True
    return False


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
    source_track: str = "oss_production_bundle",
    stress_profile: str | None = None,
    max_cluster_units: int = 6,
    max_cluster_chars: int = 12000,
    max_clusters_per_asset: int = 25,
    verify_syntax: bool = True,
    rpc_pool: NodeRpcPool | None = None,
    ts_stripper: TsStripperClient | None = None,
    mega_lock: threading.Semaphore | None = None,
    timing_out: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Build cluster-joint SFT/RL examples using the exact `/v1/map` service pipeline."""
    if split == "heldout" or repo in SEALED_HELDOUT_REPOS:
        raise RuntimeError("Sealed heldout split cannot be assembled into training rows")
    if split == "train" and repo in KNOWN_DEV_REPOS:
        raise RuntimeError(f"Refusing to place dev repo {repo!r} into train split")

    rpc = rpc_pool or get_rpc_pool(size=2)
    stripper = ts_stripper or get_ts_stripper()
    t0 = time.monotonic()

    # The production request: deobfuscation, lifting, nested units and cluster packs as served.
    req = prepare_request(
        bundle_code,
        filename=asset_name,
        page={"html": html} if html else None,
        screenshot_path=screenshot_path,
        max_cluster_units=max_cluster_units,
        max_cluster_chars=max_cluster_chars,
    )
    if mega_lock is not None and len(bundle_code) >= MEGA_BUNDLE_BYTES:
        with mega_lock:
            prep = rpc.call("structural-prepare", req)
    else:
        prep = rpc.call("structural-prepare", req)
    t_prep = time.monotonic() - t0
    if not prep.get("ok"):
        raise RuntimeError(f"structural-prepare failed: {prep.get('error')}")

    all_packs = prep.get("cluster_packs") or []
    unit_spans = prep.get("unit_spans") or {}

    if timing_out is not None:
        timing_out.update({
            "repo": repo,
            "asset": asset_name,
            "profile": stress_profile or "native",
            "bytes": len(bundle_code),
            "prepare_sec": round(t_prep, 3),
            "deobfuscated": bool(prep.get("deobfuscated")),
            "packs_total": len(all_packs),
            "units_total": len(unit_spans),
        })

    if prep.get("fallback_entry") and len(bundle_code) > 30_000:
        if timing_out is not None:
            timing_out.update({"matched_units": 0, "rows_emitted": 0, "verify_sec": 0.0, "status": "fallback_entry_large"})
        return []

    # Match EVERY unit across ALL cluster packs via O(log N) interval index BEFORE capping packs.
    span_index = _SpanIndex(truth_spans)
    truth_by_uid: dict[str, dict[str, Any]] = {}
    truth_by_emitted: dict[str, dict[str, Any]] = {}
    authored_to_emitted_all: dict[str, str] = {}
    for pack in all_packs:
        for u in pack.get("units") or []:
            uid = u["unit_id"]
            sp = unit_spans.get(uid) or {}
            # Ground truth is located in the shipped bytes; units are cut from the lifted code.
            if sp.get("shipped_start") is None or sp.get("shipped_end") is None:
                continue
            m = span_index.match(int(sp["shipped_start"]), int(sp["shipped_end"]))
            if m:
                truth_by_uid[uid] = m
                truth_by_emitted[u["emitted_name"]] = m
                authored_to_emitted_all[m["suggested_name"]] = u["emitted_name"]

    if not truth_by_uid:
        if timing_out is not None:
            timing_out.update({"matched_units": 0, "rows_emitted": 0, "verify_sec": 0.0, "status": "no_span_match"})
        return []

    # Filter to candidate packs that have at least one ground-truth matched unit.
    candidate_packs = [
        pack for pack in all_packs
        if any(u["unit_id"] in truth_by_uid for u in (pack.get("units") or []))
    ]
    # Keep a small buffer beyond max_clusters_per_asset in case syntax verification drops a pack.
    selected_packs = candidate_packs[: max_clusters_per_asset * 2]

    # Batch-strip TypeScript annotations for all matched units in selected packs in ONE Node call!
    t_v0 = time.monotonic()
    uids_needed: list[str] = []
    seen_uids: set[str] = set()
    for pack in selected_packs:
        for u in pack.get("units") or []:
            uid = u["unit_id"]
            if uid in truth_by_uid and uid not in seen_uids:
                seen_uids.add(uid)
                uids_needed.append(uid)

    stripped_results = stripper.strip_batch([truth_by_uid[uid]["source"] for uid in uids_needed])
    clean_js_by_uid: dict[str, str] = {}
    ts_stripped_count = 0
    ts_strip_failed = 0
    for uid, res in zip(uids_needed, stripped_results):
        if res.get("ok") and res.get("code"):
            clean_js_by_uid[uid] = str(res["code"])
            if res.get("stripped"):
                ts_stripped_count += 1
        else:
            ts_strip_failed += 1

    rows: list[dict[str, Any]] = []
    leaks_dropped = 0
    for pack in selected_packs:
        if len(rows) >= max_clusters_per_asset:
            break
        cluster_unit_ids = [
            u["unit_id"]
            for u in (pack.get("units") or [])
            if u["unit_id"] in clean_js_by_uid
        ]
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
            clean_src = clean_js_by_uid[uid]
            adapted_src = adapt_cluster_external_refs(clean_src, external_adapt_map)
            candidates = (adapted_src, clean_src) if adapted_src != clean_src else (clean_src,)

            if verify_syntax:
                orig = (unit_spans.get(uid) or {}).get("code") or ""
                chk = None
                chosen_src = clean_src
                for cand in candidates:
                    got = rpc.call(
                        "structural-verify-unit",
                        {"orig_code": orig, "cand_code": cand, "allow_tested": False},
                    )
                    if not any(i.get("kind") == "syntax" for i in got.get("issues") or []):
                        chk, chosen_src = got, cand
                        break
                if chk is None:
                    continue
                unit_tiers[uid] = chk.get("tier") or "original"
            else:
                chosen_src = candidates[0]

            # If external ref adaptation altered clean_src, verify it remains clean JS (zero TS).
            if chosen_src != clean_src:
                recheck = stripper.strip_batch([chosen_src])[0]
                if not recheck.get("ok"):
                    chosen_src = clean_src

            valid_unit_ids.append(uid)
            matched_paths.append(m["authored_path"])
            units_target[uid] = {
                "restored_name": m["suggested_name"],
                "summary": f"Restored {m['suggested_name']} from {m['authored_path']}",
                "code": chosen_src,
            }

        if not valid_unit_ids:
            continue

        # Supervise real `type_names` from authored TS interfaces
        type_names_target = match_latent_types_to_authored(pack.get("latent_types") or [], authored_types or [])

        # Supervise real top-down `callee_hints` for external callees (scoped via `callee_ids` first,
        # falling back to `truth_by_emitted` ONLY when that emitted spelling is unambiguous in the bundle!)
        emitted_counts = Counter((unit_spans.get(uid) or {}).get("name") or "" for uid in truth_by_uid)
        cluster_callee_by_name: dict[str, dict[str, Any]] = {}
        for uid in valid_unit_ids:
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
        supervised_pack["units"] = [u for u in (pack.get("units") or []) if u["unit_id"] in units_target]
        supervised_pack["external_callees_to_name"] = [
            c for c in (pack.get("external_callees_to_name") or []) if c.get("emitted") in callee_hints_target
        ]

        messages = build_cluster_messages(prompt_pack(supervised_pack))
        if _has_prompt_path_leak(messages, [dominant_path, *matched_paths]):
            leaks_dropped += 1
            continue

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
        row: dict[str, Any] = {
            "split": split,
            "repo": repo or truth_by_uid[valid_unit_ids[0]].get("repo", ""),
            "asset": asset_name,
            "cluster_id": pack["cluster_id"],
            "module_path": dominant_path,
            "source_track": source_track,
            "unit_count": len(valid_unit_ids),
            "type_name_count": len(type_names_target),
            "callee_hint_count": len(callee_hints_target),
            "dom_trigger_count": dom_trig_count,
            "target_tiers": dict(Counter(unit_tiers.values())),
            "screenshot_path": screenshot_path,
            "messages": messages,
            "assistant_target": json.dumps(target_obj, ensure_ascii=False),
            "json_schema": schema,
        }
        if stress_profile:
            row["stress_profile"] = stress_profile
        rows.append(row)

    t_verify = time.monotonic() - t_v0
    if timing_out is not None:
        timing_out.update({
            "matched_units": len(truth_by_uid),
            "ts_stripped_units": ts_stripped_count,
            "ts_strip_failed": ts_strip_failed,
            "leaks_dropped": leaks_dropped,
            "rows_emitted": len(rows),
            "verify_sec": round(t_verify, 3),
            "total_sec": round(time.monotonic() - t0, 3),
            "status": "ok",
        })
    return rows


def _peek_pairs_split_and_assets(pairs_path: Path) -> tuple[str | None, Counter[str]]:
    split: str | None = None
    asset_counts: Counter[str] = Counter()
    for r in _iter_jsonl_safe(pairs_path):
        if split is None:
            split = str(r.get("split") or "")
        if split == "heldout":
            return "heldout", Counter()
        if not r.get("suggestedName") or not r.get("authoredPath") or not r.get("source"):
            continue
        for comp in r.get("compiled") or []:
            if comp.get("primary") is False:
                continue
            a = comp.get("asset")
            if a:
                asset_counts[a] += 1
    return split, asset_counts


def assemble_all_datasets(
    out_dir: Path,
    *,
    oss_waves: list[Path],
    web_apps_root: Path | None = None,
    max_rows_per_repo: int = 120,
    max_dev_rows_per_repo: int = 40,
    max_assets_per_repo: int = 20,
    include_stress: bool = True,
    max_stress_rows_per_repo: int = 30,
    max_stress_assets_per_profile: int = 4,
    asset_timeout_sec: float = 240.0,
    workers: int = 4,
    train_filename: str = "train.jsonl",
    dev_filename: str = "dev.jsonl",
    manifest_filename: str = "manifest.json",
    only_repos: set[str] | None = None,
) -> dict[str, Any]:
    """Assemble balanced, leak-checked, clean-JS cluster datasets across OSS waves (+ optional web apps)."""
    t_all = time.monotonic()
    # Give verify calls spare RPC workers so they never stall behind mega-bundle structural-prepare calls.
    rpc_pool = NodeRpcPool(size=max(2, int(workers) + 2), timeout=float(asset_timeout_sec))
    ts_stripper = TsStripperClient()
    mega_lock = threading.Semaphore(1)
    log_lock = threading.Lock()

    def _log(msg: str) -> None:
        with log_lock:
            print(msg, file=sys.stderr, flush=True)

    # Discover candidate app directories without EVER touching sealed heldout dirs.
    jobs: list[tuple[Path, bool]] = []
    for wave_dir in oss_waves:
        apps_dir = wave_dir / "apps"
        if not apps_dir.is_dir():
            continue
        for app_dir in sorted(apps_dir.iterdir()):
            if not app_dir.is_dir():
                continue
            if app_dir.name in SEALED_HELDOUT_REPOS:
                continue  # Sealed split — NEVER open or stat anything inside!
            if only_repos and app_dir.name not in only_repos:
                continue
            jobs.append((app_dir, False))

    if web_apps_root and web_apps_root.is_dir():
        for app_dir in sorted(web_apps_root.iterdir()):
            if not app_dir.is_dir():
                continue
            if app_dir.name in SEALED_HELDOUT_REPOS:
                continue
            if only_repos and app_dir.name not in only_repos:
                continue
            jobs.append((app_dir, True))

    def process_app_dir(app_dir: Path, is_web_app: bool) -> dict[str, Any]:
        if app_dir.name in SEALED_HELDOUT_REPOS:
            raise RuntimeError(f"Attempted to process sealed heldout repo {app_dir.name}")
        pairs_path = app_dir / "pairs-native.jsonl"
        cap_dir = app_dir / "capture" / "native"
        if not pairs_path.is_file() or not cap_dir.is_dir():
            return {"split": None, "repo": app_dir.name, "rows": [], "timings": [], "notes": []}

        split, asset_counts = _peek_pairs_split_and_assets(pairs_path)
        if split == "heldout":
            return {"split": "heldout", "repo": app_dir.name, "rows": [], "timings": [], "notes": []}
        if split not in ("train", "dev"):
            return {
                "split": split,
                "repo": app_dir.name,
                "rows": [],
                "timings": [],
                "notes": [f"{app_dir.name}:split={split}"],
            }
        if app_dir.name in KNOWN_DEV_REPOS and split != "dev":
            raise RuntimeError(f"Repo {app_dir.name} is a known dev repo but pairs had split={split!r}")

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
        timings: list[dict[str, Any]] = []
        notes: list[str] = []
        repo_row_cap = max_dev_rows_per_repo if split == "dev" else max_rows_per_repo

        # 1. Native production assets — NO MAX_BUNDLE_BYTES cap!
        assets_tried = 0
        for asset_name, _cnt in asset_counts.most_common(max_assets_per_repo * 2):
            if len(app_rows) >= repo_row_cap or assets_tried >= max_assets_per_repo:
                break
            asset_file = cap_dir / asset_name
            if not asset_file.is_file():
                continue
            size = asset_file.stat().st_size
            if size < 120:
                continue
            assets_tried += 1
            t_info: dict[str, Any] = {
                "repo": app_dir.name,
                "asset": asset_name,
                "profile": "native",
                "bytes": size,
            }
            t_start = time.monotonic()
            try:
                spans = _load_truth_spans(pairs_path, asset_name, allow_split=split)
                if not spans:
                    continue
                code = asset_file.read_text(encoding="utf-8", errors="ignore")
                remaining = repo_row_cap - len(app_rows)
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
                    source_track="multimodal_web_app" if is_web_app else "oss_production_bundle",
                    max_clusters_per_asset=remaining,
                    rpc_pool=rpc_pool,
                    ts_stripper=ts_stripper,
                    mega_lock=mega_lock,
                    timing_out=t_info,
                )
                app_rows.extend(rows)
                timings.append(t_info)
                if size >= 250_000 or t_info.get("total_sec", 0) >= 5.0:
                    _log(
                        f"[{split}] {app_dir.name}/{asset_name} ({size // 1024}KB): "
                        f"prep={t_info.get('prepare_sec')}s verify={t_info.get('verify_sec')}s "
                        f"units={t_info.get('matched_units')}/{t_info.get('units_total')} rows={len(rows)}"
                    )
            except Exception as exc:
                dt = round(time.monotonic() - t_start, 2)
                t_info.update({"total_sec": dt, "status": "error", "error": str(exc)[:240]})
                timings.append(t_info)
                notes.append(f"{app_dir.name}/{asset_name}({size // 1024}KB,{dt}s):{str(exc)[:160]}")
                _log(f"[ERR:{split}] {app_dir.name}/{asset_name} ({size // 1024}KB, {dt}s): {str(exc)[:160]}")

        app_rows = app_rows[:repo_row_cap]

        # 2. Optional OSS compiler stress variants (`terser-dense`, `obfuscated-*`) for `train` split ONLY!
        stress_rows: list[dict[str, Any]] = []
        if include_stress and split == "train" and not is_web_app and max_stress_rows_per_repo > 0:
            active_profiles: list[tuple[str, Path, Path, Counter[str]]] = []
            for prof in STRESS_PROFILES:
                p_pairs = app_dir / f"pairs-{prof}.jsonl"
                p_cap = app_dir / "profiles" / prof / "capture"
                if not p_pairs.is_file() or not p_cap.is_dir():
                    continue
                p_split, p_assets = _peek_pairs_split_and_assets(p_pairs)
                if p_split == "train" and p_assets:
                    active_profiles.append((prof, p_pairs, p_cap, p_assets))

            if active_profiles:
                per_prof_budget = max(4, (max_stress_rows_per_repo + len(active_profiles) - 1) // len(active_profiles))
                for prof, p_pairs, p_cap, p_assets in active_profiles:
                    if len(stress_rows) >= max_stress_rows_per_repo:
                        break
                    prof_rows: list[dict[str, Any]] = []
                    # Prioritize dense assets; for obfuscated profiles, process smaller chunks first so
                    # heavy deobfuscation gets high yield quickly without stalling on multi-MB obf blobs.
                    candidates = []
                    for a_name, cnt in p_assets.most_common(max_stress_assets_per_profile * 4):
                        af = p_cap / a_name
                        if not af.is_file():
                            continue
                        sz = af.stat().st_size
                        if sz < 120:
                            continue
                        candidates.append((a_name, cnt, sz, af))
                    if prof.startswith("obfuscated-"):
                        # Prefer <= 600KB obfuscated assets first (by pair count desc), then larger ones.
                        candidates.sort(key=lambda x: (0 if x[2] <= 600_000 else 1, -x[1], x[2]))

                    tried = 0
                    for a_name, _cnt, sz, af in candidates:
                        if len(prof_rows) >= per_prof_budget or len(stress_rows) + len(prof_rows) >= max_stress_rows_per_repo:
                            break
                        if tried >= max_stress_assets_per_profile:
                            break
                        tried += 1
                        t_info = {"repo": app_dir.name, "asset": a_name, "profile": prof, "bytes": sz}
                        t_start = time.monotonic()
                        try:
                            spans = _load_truth_spans(p_pairs, a_name, allow_split="train")
                            if not spans:
                                continue
                            code = af.read_text(encoding="utf-8", errors="ignore")
                            rem = min(per_prof_budget - len(prof_rows), max_stress_rows_per_repo - len(stress_rows) - len(prof_rows))
                            rows = build_cluster_training_rows(
                                code,
                                asset_name=a_name,
                                truth_spans=spans,
                                authored_types=authored_types,
                                html=html,
                                ref_dom=ref_dom,
                                screenshot_path=shot,
                                repo=app_dir.name,
                                split="train",
                                source_track="oss_stress_variant",
                                stress_profile=prof,
                                max_clusters_per_asset=rem,
                                rpc_pool=rpc_pool,
                                ts_stripper=ts_stripper,
                                mega_lock=mega_lock,
                                timing_out=t_info,
                            )
                            prof_rows.extend(rows)
                            timings.append(t_info)
                            if sz >= 250_000 or t_info.get("total_sec", 0) >= 5.0:
                                _log(
                                    f"[stress:{prof}] {app_dir.name}/{a_name} ({sz // 1024}KB): "
                                    f"prep={t_info.get('prepare_sec')}s deobf={t_info.get('deobfuscated')} rows={len(rows)}"
                                )
                        except Exception as exc:
                            dt = round(time.monotonic() - t_start, 2)
                            t_info.update({"total_sec": dt, "status": "error", "error": str(exc)[:240]})
                            timings.append(t_info)
                            notes.append(f"{app_dir.name}/{prof}/{a_name}({sz // 1024}KB,{dt}s):{str(exc)[:160]}")
                            _log(f"[ERR:stress:{prof}] {app_dir.name}/{a_name} ({sz // 1024}KB, {dt}s): {str(exc)[:160]}")
                    stress_rows.extend(prof_rows)

            stress_rows = stress_rows[:max_stress_rows_per_repo]

        all_repo_rows = app_rows + stress_rows
        _log(
            f"[DONE:{split}] {app_dir.name}: native_rows={len(app_rows)} stress_rows={len(stress_rows)} "
            f"total_units={sum(r['unit_count'] for r in all_repo_rows)}"
        )
        return {
            "split": split,
            "repo": app_dir.name,
            "rows": all_repo_rows,
            "timings": timings,
            "notes": notes,
        }

    train_rows: list[dict[str, Any]] = []
    dev_rows: list[dict[str, Any]] = []
    train_repos: set[str] = set()
    dev_repos: set[str] = set()
    skipped_notes: list[str] = []
    all_timings: list[dict[str, Any]] = []

    try:
        if workers <= 1:
            results = [process_app_dir(app_dir, is_web) for app_dir, is_web in jobs]
        else:
            results = []
            with ThreadPoolExecutor(max_workers=workers) as ex:
                futs = {ex.submit(process_app_dir, app_dir, is_web): app_dir.name for app_dir, is_web in jobs}
                for fut in as_completed(futs):
                    results.append(fut.result())

        for res in results:
            all_timings.extend(res["timings"])
            skipped_notes.extend(res["notes"])
            rows = res["rows"]
            if not rows:
                continue
            sp = res["split"]
            rname = res["repo"]
            if sp == "train":
                train_rows.extend(rows)
                train_repos.add(rname)
            elif sp == "dev":
                dev_rows.extend(rows)
                dev_repos.add(rname)
    finally:
        rpc_pool.close()
        ts_stripper.close()

    # Deterministic ordering
    sort_key = lambda r: (r["repo"], r.get("source_track", ""), r.get("stress_profile", ""), r["asset"], r["cluster_id"])
    train_rows.sort(key=sort_key)
    dev_rows.sort(key=sort_key)

    # Hard split-isolation assertions
    overlap = train_repos & dev_repos
    if overlap:
        raise RuntimeError(f"Train/dev repo contamination detected: {sorted(overlap)}")
    dev_in_train = train_repos & KNOWN_DEV_REPOS
    if dev_in_train:
        raise RuntimeError(f"Known dev repos leaked into train: {sorted(dev_in_train)}")
    heldout_leak = (train_repos | dev_repos) & SEALED_HELDOUT_REPOS
    if heldout_leak:
        raise RuntimeError(f"Sealed heldout repos touched: {sorted(heldout_leak)}")

    out_dir.mkdir(parents=True, exist_ok=True)
    for name, rows in ((train_filename, train_rows), (dev_filename, dev_rows)):
        with (out_dir / name).open("w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")

    def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        tier_counts: Counter[str] = Counter()
        for r in rows:
            for k, v in (r.get("target_tiers") or {}).items():
                tier_counts[k] += int(v)
        return {
            "clusters": len(rows),
            "repos": len({r["repo"] for r in rows}),
            "repo_list": sorted({r["repo"] for r in rows}),
            "total_units": sum(r["unit_count"] for r in rows),
            "mean_units_per_cluster": round(sum(r["unit_count"] for r in rows) / max(1, len(rows)), 2),
            "clusters_with_screenshot": sum(1 for r in rows if r.get("screenshot_path")),
            "clusters_with_dom_triggers": sum(1 for r in rows if r.get("dom_trigger_count", 0) > 0),
            "clusters_with_type_names": sum(1 for r in rows if r.get("type_name_count", 0) > 0),
            "total_type_names": sum(r.get("type_name_count", 0) for r in rows),
            "clusters_with_callee_hints": sum(1 for r in rows if r.get("callee_hint_count", 0) > 0),
            "total_callee_hints": sum(r.get("callee_hint_count", 0) for r in rows),
            "by_track": dict(Counter(r.get("source_track", "unknown") for r in rows)),
            "by_stress_profile": dict(Counter(r["stress_profile"] for r in rows if r.get("stress_profile"))),
            "target_tiers": dict(tier_counts),
        }

    slowest = sorted(all_timings, key=lambda x: -float(x.get("prepare_sec") or x.get("total_sec") or 0.0))[:30]
    errors_or_timeouts = [t for t in all_timings if t.get("status") != "ok"]

    manifest = {
        "schema_version": "sourcemedic.v2.cluster-dataset.v2",
        "elapsed_sec": round(time.monotonic() - t_all, 2),
        "config": {
            "max_bundle_bytes": None,
            "max_rows_per_repo": max_rows_per_repo,
            "max_dev_rows_per_repo": max_dev_rows_per_repo,
            "max_assets_per_repo": max_assets_per_repo,
            "include_stress": include_stress,
            "max_stress_rows_per_repo": max_stress_rows_per_repo,
            "max_stress_assets_per_profile": max_stress_assets_per_profile,
            "asset_timeout_sec": asset_timeout_sec,
            "workers": workers,
            "train_filename": train_filename,
            "dev_filename": dev_filename,
        },
        "train": summarize(train_rows),
        "dev": summarize(dev_rows),
        "train_dev_repo_overlap": 0,
        "heldout_touched": False,
        "prompt_path_leaks": 0,
        "ts_only_units": 0,
        "ts_stripped_units_total": sum(int(t.get("ts_stripped_units") or 0) for t in all_timings),
        "ts_strip_failed_total": sum(int(t.get("ts_strip_failed") or 0) for t in all_timings),
        "asset_timings_slowest": slowest,
        "asset_errors_or_timeouts": errors_or_timeouts,
        "skipped_notes": skipped_notes[:80],
    }
    (out_dir / manifest_filename).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--assemble-all", action="store_true", help="Assemble full train + dev datasets across OSS waves 1-4 (+ optional web apps)")
    ap.add_argument("--out-dir", type=Path, default=Path(".local/sourcemedic-v2-cluster-dataset-v2"))
    ap.add_argument("--web-apps-root", type=Path, default=Path(".local/sourcemedic-v2-web-apps"))
    ap.add_argument("--skip-web-apps", action="store_true", help="Skip synthetic multimodal web apps and assemble OSS waves only")
    ap.add_argument("--max-rows-per-repo", type=int, default=120)
    ap.add_argument("--max-dev-rows-per-repo", type=int, default=40)
    ap.add_argument("--max-assets-per-repo", type=int, default=20)
    ap.add_argument("--no-stress", action="store_true", help="Disable OSS stress variant ingestion for train split")
    ap.add_argument("--max-stress-rows-per-repo", type=int, default=30)
    ap.add_argument("--max-stress-assets-per-profile", type=int, default=4)
    ap.add_argument("--asset-timeout-sec", type=float, default=240.0)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--train-filename", default="train.jsonl")
    ap.add_argument("--dev-filename", default="dev.jsonl")
    ap.add_argument("--manifest-filename", default="manifest.json")
    ap.add_argument("--only-repos", default="", help="Optional comma-separated repo directory names to process (for smoke tests)")
    ap.add_argument("--bundle", type=Path, default=None)
    ap.add_argument("--pairs", type=Path, default=None)
    ap.add_argument("--asset", default=None)
    ap.add_argument("--html", type=Path, default=None)
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    if args.assemble_all:
        waves = [Path(".local") / f"oss-wave-v{i}" for i in (1, 2, 3, 4)]
        only_set = {x.strip() for x in args.only_repos.split(",") if x.strip()} or None
        manifest = assemble_all_datasets(
            args.out_dir,
            oss_waves=waves,
            web_apps_root=None if args.skip_web_apps else args.web_apps_root,
            max_rows_per_repo=args.max_rows_per_repo,
            max_dev_rows_per_repo=args.max_dev_rows_per_repo,
            max_assets_per_repo=args.max_assets_per_repo,
            include_stress=not args.no_stress,
            max_stress_rows_per_repo=args.max_stress_rows_per_repo,
            max_stress_assets_per_profile=args.max_stress_assets_per_profile,
            asset_timeout_sec=args.asset_timeout_sec,
            workers=args.workers,
            train_filename=args.train_filename,
            dev_filename=args.dev_filename,
            manifest_filename=args.manifest_filename,
            only_repos=only_set,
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
