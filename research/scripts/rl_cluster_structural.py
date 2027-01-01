#!/usr/bin/env python3
"""Stage 2 / 3 — Unified 4-Tier Structural Verifier & Solver-Feedback Fixup RL Trainer (Tinker GRPO).

Zero train/serve drift with production `/v1/map` (`service/src/structural_restorer.py`):
  - Exact same cluster prompt & repair prompt (`cluster_prompt.py`: `build_repair_message`)
  - Exact same 5-tier verifier RPC (`ast_rpc_daemon.mjs`: `structural-verify-unit` -> `assessUnit` + `unitFeedback`)
    covering:
      * `proven`     (exact or canonical AST alpha-equivalence via `js_canonicalizer.mjs` + `formal_equivalence_checker.mjs`)
      * `tested`     (sandboxed Bubblewrap `fast-check` differential via `unit_differential.mjs`)
      * `partial`    (statement-level proven merge)
      * `names_only` (token-aligned local/program renames salvaged onto original structure)
      * `original`   (unusable/unparseable)
  - Anti-copy-hacking gate: echoing `orig_code` verbatim when the target has a real name cannot collect `proven` reward.
  - Multi-turn Fixup RL (`--enable-fixup`): whenever a Pass-1 rollout has weak units (`original`/`names_only`/`partial`),
    feeds verbatim `unitFeedback()` back in and runs GRPO on the Pass-2 repair turn (`tier_after - tier_before`).

Modes:
  --score-targets : Self-check reward + 5-tier verifier on ground-truth targets (0 model calls)
  --dry-run       : Validate dataset, curriculum, and Tinker renderer setup (0 network calls)
  --run           : Live Tinker GRPO training (Pass 1 + optional Pass 2 Fixup RL)
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import random
import re
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "service" / "src"))
sys.path.insert(0, str(REPO_ROOT / "research" / "benchmarks" / "source_project"))

from cluster_prompt import build_repair_message, parse_cluster_json  # noqa: E402
from frontier_curriculum import FrontierCurriculum  # noqa: E402
from guided_inference import extract_rendered_text  # noqa: E402
from node_rpc_pool import get_rpc_pool  # noqa: E402
from semantic_naming_metrics import soft_ident_f1  # noqa: E402
from structural_restorer import TIER_RANK, tier_of  # noqa: E402

DEFAULT_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"

PLACEHOLDER_NAMES = frozenset({
    "fn", "func", "helper", "handler", "process", "dowork", "run", "exec", "util", "utils",
    "temp", "tmp", "val", "value", "data", "item", "obj", "arg", "res", "result", "foo", "bar", "_",
})
LOCAL_GENERIC_NAMES = frozenset({"item", "val", "value", "data", "temp", "tmp", "obj", "arg", "foo", "bar", "_"})
EXT_CALLEES_RE = re.compile(r"## Unresolved External Callees[^\n]*\n(\[[^\n]+\])")


def extract_prompt_callees_from_row(row: dict[str, Any]) -> set[str]:
    msgs = row.get("messages") or []
    user_text = ""
    for m in msgs:
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, str):
                user_text = c
            elif isinstance(c, list):
                user_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
            break
    m = EXT_CALLEES_RE.search(user_text)
    if not m:
        return set()
    try:
        arr = json.loads(m.group(1))
        return {str(c["emitted"]) for c in arr if isinstance(c, dict) and c.get("emitted")}
    except Exception:
        return set()

TIER_SCORE: dict[str, float] = {
    "original": 0.00,
    "names_only": 0.25,
    "partial": 0.65,
    "tested": 0.85,
    "proven": 1.00,
}

UNIT_BLOCK_RE = re.compile(
    r"### Unit `([^`]+)` \(emitted: `[^`]*`\)\nContext: [^\n]*\n```js\n(.*?)\n```",
    re.DOTALL,
)
RENAMABLE_PROPS_RE = re.compile(
    r"## Safe Renamable Property Keys[^\n]*\n(\[[^\n]+\])",
)


def detect_cluster_mode(row: dict[str, Any]) -> str:
    """Detect whether a cluster row uses `rename_manifest` or `rewrite` mode."""
    cm = str(row.get("cluster_mode") or "").strip()
    if cm in ("rename_manifest", "rewrite"):
        return cm
    msgs = row.get("messages") or []
    if msgs and msgs[0].get("role") == "system":
        sys_txt = str(msgs[0].get("content") or "")
        if "compact rename manifest JSON" in sys_txt or "Do NOT rewrite the JavaScript code body" in sys_txt:
            return "rename_manifest"
    return "rewrite"


def extract_renamable_family_sites_from_row(row: dict[str, Any]) -> dict[str, int]:
    """Extract `{family_id: site_count}` from the cluster prompt for occurrence-weighted prop RL rewards."""
    entries: list[dict[str, Any]] = []
    if isinstance(row.get("renamable_properties"), list):
        entries = [p for p in row["renamable_properties"] if isinstance(p, dict)]
    else:
        msgs = row.get("messages") or []
        user_text = ""
        for m in msgs:
            if m.get("role") == "user":
                c = m.get("content")
                if isinstance(c, str):
                    user_text = c
                elif isinstance(c, list):
                    user_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
                break
        m = RENAMABLE_PROPS_RE.search(user_text)
        if m:
            try:
                arr = json.loads(m.group(1))
                entries = [p for p in arr if isinstance(p, dict)]
            except Exception:
                entries = []
    return {
        str(p["family"]): max(1, int(p.get("sites") or 1))
        for p in entries
        if p.get("family")
    }


def extract_renamable_families_from_row(row: dict[str, Any]) -> dict[str, str]:
    """Extract `{family_id: mangled_key}` (e.g. `{'f0': 'h'}`) from the cluster prompt."""
    entries: list[dict[str, Any]] = []
    if isinstance(row.get("renamable_properties"), list):
        entries = [p for p in row["renamable_properties"] if isinstance(p, dict)]
    else:
        msgs = row.get("messages") or []
        user_text = ""
        for m in msgs:
            if m.get("role") == "user":
                c = m.get("content")
                if isinstance(c, str):
                    user_text = c
                elif isinstance(c, list):
                    user_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
                break
        m = RENAMABLE_PROPS_RE.search(user_text)
        if m:
            try:
                arr = json.loads(m.group(1))
                entries = [p for p in arr if isinstance(p, dict)]
            except Exception:
                entries = []
    return {
        str(p["family"]): str(p["key"])
        for p in entries
        if p.get("family") and p.get("key")
    }


def extract_renamable_keys_from_row(row: dict[str, Any]) -> set[str]:
    """Extract the set of value-flow-safe renamable property keys exposed in the cluster prompt."""
    if isinstance(row.get("renamable_properties"), list):
        return {str(p["key"]) for p in row["renamable_properties"] if isinstance(p, dict) and p.get("key")}
    msgs = row.get("messages") or []
    user_text = ""
    for m in msgs:
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, str):
                user_text = c
            elif isinstance(c, list):
                user_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
            break
    m = RENAMABLE_PROPS_RE.search(user_text)
    if not m:
        return set()
    try:
        arr = json.loads(m.group(1))
        return {str(p["key"]) for p in arr if isinstance(p, dict) and p.get("key")}
    except Exception:
        return set()


DISAMBIG_IDENT_RE = re.compile(r"\b([a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+)\b")


def get_gold_local_renames(row: dict[str, Any], target_units: dict[str, Any], orig_units: dict[str, str], rpc: Any) -> dict[str, dict[str, str]]:
    """Cache `{unit_id: {orig_local: gold_local}}` for `rewrite` rows using `structural-verify-unit`."""
    cached = row.get("_gold_local_renames")
    if isinstance(cached, dict):
        return cached
    out: dict[str, dict[str, str]] = {}
    for uid, tspec in target_units.items():
        if isinstance(tspec, dict) and isinstance(tspec.get("renames"), dict) and tspec["renames"]:
            out[uid] = dict(tspec["renames"])
            continue
        orig_code = orig_units.get(uid, "")
        tcode = str((tspec or {}).get("code") or "").strip() if isinstance(tspec, dict) else ""
        if not orig_code or not tcode:
            out[uid] = {}
            continue
        v = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig_code, "cand_code": tcode, "allow_tested": False})
        out[uid] = dict(v.get("local_renames") or {})
    row["_gold_local_renames"] = out
    return out


def get_gold_prop_proposals(row: dict[str, Any], target_units: dict[str, Any], orig_units: dict[str, str], rpc: Any) -> dict[str, dict[str, str]]:
    """Cache `{unit_id: {mangled_key: gold_prop_name}}` for a row using `structural-verify-unit`."""
    cached = row.get("_gold_prop_proposals")
    if isinstance(cached, dict):
        return cached
    out: dict[str, dict[str, str]] = {}
    for uid, tspec in target_units.items():
        orig_code = orig_units.get(uid, "")
        tcode = str((tspec or {}).get("code") or "").strip() if isinstance(tspec, dict) else ""
        if not orig_code or not tcode:
            out[uid] = {}
            continue
        v = rpc.call("structural-verify-unit", {"unit_id": uid, "orig_code": orig_code, "cand_code": tcode, "allow_tested": False})
        out[uid] = dict(v.get("prop_proposals") or {})
    row["_gold_prop_proposals"] = out
    return out


def load_api_key() -> str:
    if os.environ.get("TINKER_API_KEY"):
        return os.environ["TINKER_API_KEY"].strip()
    for fn in ("tinker2", "tinker"):
        p = Path.home() / fn
        if p.is_file():
            raw = p.read_text(encoding="utf-8").strip()
            key = raw.split("=", 1)[-1].strip().strip("\"'")
            os.environ["TINKER_API_KEY"] = key
            return key
    raise RuntimeError("No TINKER_API_KEY found in environment or ~/tinker2")


def _subtokens(ident: str) -> set[str]:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(ident or ""))
    return {tok for tok in re.split(r"[^A-Za-z0-9]+", s.lower()) if len(tok) >= 2}


def _ident_f1(pred: str, truth: str) -> float:
    a, b = _subtokens(pred), _subtokens(truth)
    if not a or not b:
        return 1.0 if (pred == truth and pred) else 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    p = inter / len(a)
    r = inter / len(b)
    return (2 * p * r) / (p + r)


def _norm_ws(code: str) -> str:
    return re.sub(r"\s+", " ", str(code or "")).strip()


def extract_original_units_from_row(row: dict[str, Any]) -> dict[str, str]:
    """Extract `{unit_id: orig_code}` from row metadata or the first user prompt."""
    if isinstance(row.get("original_units"), dict) and row["original_units"]:
        return {str(k): str(v) for k, v in row["original_units"].items()}
    msgs = row.get("messages") or []
    user_text = ""
    for m in msgs:
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, str):
                user_text = c
            elif isinstance(c, list):
                user_text = "\n".join(str(p.get("text") or "") for p in c if isinstance(p, dict) and p.get("type") == "text")
            break
    return {m.group(1): m.group(2) for m in UNIT_BLOCK_RE.finditer(user_text)}


def assess_cluster_response(
    parsed: dict[str, Any],
    row: dict[str, Any],
    *,
    rpc: Any = None,
    allow_tested: bool = True,
    unit_subset: list[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Run production `structural-verify-unit` (rewrite) or `structural-apply-unit-renames` (rename_manifest)."""
    target = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else (row.get("assistant_target") or {})
    target_units: dict[str, Any] = target.get("units") or {}
    pred_units: dict[str, Any] = parsed.get("units") if isinstance(parsed.get("units"), dict) else {}
    orig_units = extract_original_units_from_row(row)
    mode = detect_cluster_mode(row)
    family_to_key = extract_renamable_families_from_row(row)
    fam_entries: list[dict[str, Any]] = []
    if isinstance(row.get("renamable_properties"), list):
        fam_entries = [p for p in row["renamable_properties"] if isinstance(p, dict)]
    fam_unit_occs: dict[str, set[str]] = {
        str(p["family"]): set(p["unit_occs"].keys())
        for p in fam_entries
        if p.get("family") and isinstance(p.get("unit_occs"), dict)
    }
    key_fam_counts: dict[str, int] = {}
    for _fid, _mk in family_to_key.items():
        key_fam_counts[_mk] = key_fam_counts.get(_mk, 0) + 1
    pred_family_props = parsed.get("property_names") if isinstance(parsed.get("property_names"), dict) else {}

    def _unit_prop_renames_from_families(uid: str) -> dict[str, str]:
        """Resolve family-level `property_names` for `uid` without overwriting disjoint same-key families."""
        by_key: dict[str, list[str]] = {}
        for fid, raw_pname in pred_family_props.items():
            sfid = str(fid)
            mangled = family_to_key.get(sfid)
            pname_str = raw_pname.get("name") if isinstance(raw_pname, dict) else raw_pname
            if not mangled or not isinstance(pname_str, str) or not pname_str.strip():
                continue
            if fam_unit_occs:
                occs = fam_unit_occs.get(sfid)
                if occs is not None and uid not in occs:
                    continue
            elif key_fam_counts.get(mangled, 0) >= 2:
                # Multiple disjoint families share the same 1-letter key without unit_occs:
                # avoid clobbering one family's name with another's in flat unit prop_renames.
                continue
            by_key.setdefault(mangled, []).append(pname_str.strip())
        # Only forward unambiguous single-family key renames into per-unit manifest prop_renames.
        return {k: vals[0] for k, vals in by_key.items() if len(vals) == 1}

    rpc = rpc or get_rpc_pool(size=2)

    uids = list(unit_subset) if unit_subset is not None else list(target_units.keys())
    out: dict[str, dict[str, Any]] = {}
    for uid in uids:
        emitted = uid.split("::", 1)[-1].split("@", 1)[0]
        orig_code = orig_units.get(uid, "")
        pspec = pred_units.get(uid) or pred_units.get(emitted)
        if mode == "rename_manifest":
            if not isinstance(pspec, dict) or (not str(pspec.get("restored_name") or "").strip() and not isinstance(pspec.get("renames"), dict)):
                out[uid] = {
                    "ok": False,
                    "tier": "original",
                    "effective_tier": "original",
                    "feedback": f"### {uid} (original)\n- Missing unit manifest entry for `{uid}`.",
                    "issues": [{"kind": "missing", "message": "missing unit manifest"}],
                    "pred_name": "",
                    "pred_code": "",
                    "orig_code": orig_code,
                    "pred_renames": {},
                }
                continue
            pname = str(pspec.get("restored_name") or "").strip()
            prenames = pspec.get("renames") if isinstance(pspec.get("renames"), dict) else {}
            v = rpc.call(
                "structural-apply-unit-renames",
                {
                    "unit_id": uid,
                    "orig_code": orig_code,
                    "manifest": {
                        "restored_name": pname,
                        "renames": prenames,
                        "prop_renames": _unit_prop_renames_from_families(uid),
                    },
                    "renamable_keys": sorted(extract_renamable_keys_from_row(row)),
                },
            )
            eff_tier = tier_of(v)
            v["effective_tier"] = eff_tier
            v["pred_name"] = pname
            v["pred_code"] = str(v.get("code") or "")
            v["orig_code"] = orig_code
            v["pred_renames"] = dict(prenames)
            # Synthesize actionable feedback if any binding was rejected by scope collision/shadowing
            if v.get("rejected_names") and not v.get("feedback"):
                rej_lines = [
                    f"- Rejected rename `{k}` -> `{info.get('proposed')}`: `{info.get('reason')}`."
                    for k, info in list((v.get("rejected_names") or {}).items())[:6]
                    if isinstance(info, dict)
                ]
                if rej_lines:
                    v["feedback"] = f"### {uid} ({eff_tier})\n" + "\n".join(rej_lines)
            out[uid] = v
            continue

        if not isinstance(pspec, dict) or not str(pspec.get("code") or "").strip():
            out[uid] = {
                "ok": False,
                "tier": "original",
                "effective_tier": "original",
                "feedback": f"### {uid} (original)\n- Missing unit output for `{uid}`.",
                "issues": [{"kind": "missing", "message": "missing unit output"}],
                "pred_name": "",
                "pred_code": "",
                "orig_code": orig_code,
            }
            continue
        pcode = str(pspec.get("code") or "").strip()
        pname = str(pspec.get("restored_name") or "").strip()
        ren_keys = sorted(extract_renamable_keys_from_row(row))
        v = rpc.call(
            "structural-verify-unit",
            {
                "unit_id": uid,
                "orig_code": orig_code,
                "cand_code": pcode,
                "allow_tested": bool(allow_tested),
                "renamable_keys": ren_keys,
            },
        )
        # Merge family-ID `property_names` proposals alongside inline `prop_proposals`
        prop_renames_from_families = _unit_prop_renames_from_families(uid)
        if prop_renames_from_families:
            merged_props = dict(v.get("prop_proposals") or {})
            for mk, mv in prop_renames_from_families.items():
                merged_props.setdefault(mk, mv)
            v["prop_proposals"] = merged_props
        eff_tier = tier_of(v)
        v["effective_tier"] = eff_tier
        v["pred_name"] = pname
        v["pred_code"] = pcode
        v["orig_code"] = orig_code
        out[uid] = v
    return out


def score_cluster_rollout(
    raw_text: str,
    row: dict[str, Any],
    *,
    rpc: Any = None,
    allow_tested: bool = True,
    return_assessments: bool = False,
    soft_reward_weight: float = 0.50,
    exact_reward_weight: float = 0.45,
    local_cov_weight: float = 0.30,
    local_f1_weight: float = 1.35,
    prop_f1_weight: float = 1.15,
) -> dict[str, Any]:
    """Compute a dense, verifier-grounded reward in `[-1.0, +2.0]` using production `structural-verify-unit`."""
    parsed, ok = parse_cluster_json(raw_text)
    if not ok or not isinstance(parsed, dict):
        res: dict[str, Any] = {
            "reward": -1.0,
            "json_ok": False,
            "tier_score": 0.0,
            "pass_frac": 0.0,
            "proven_tested_frac": 0.0,
            "copy_rate": 0.0,
            "weak_units": [],
            "feedback_blocks": [],
        }
        if return_assessments:
            res["assessments"] = {}
        return res

    target = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else (row.get("assistant_target") or {})
    target_units: dict[str, Any] = target.get("units") or {}
    if not target_units:
        return {"reward": 0.0, "json_ok": True, "tier_score": 0.0, "pass_frac": 0.0, "proven_tested_frac": 0.0, "copy_rate": 0.0, "weak_units": [], "feedback_blocks": []}

    mode = detect_cluster_mode(row)
    assessments = assess_cluster_response(parsed, row, rpc=rpc, allow_tested=allow_tested)
    orig_units = extract_original_units_from_row(row)
    renamable_keys = extract_renamable_keys_from_row(row)
    family_to_key = extract_renamable_families_from_row(row)
    family_to_sites = extract_renamable_family_sites_from_row(row)
    family_peer_of: dict[str, str] = {}
    if isinstance(row.get("renamable_properties"), list):
        for p in row["renamable_properties"]:
            if isinstance(p, dict) and p.get("family") and p.get("peer_family"):
                family_peer_of[str(p["family"])] = str(p["peer_family"])
    else:
        for m in (row.get("messages") or []):
            if m.get("role") == "user":
                c = m.get("content")
                utxt = c if isinstance(c, str) else "\n".join(str(p.get("text") or "") for p in (c or []) if isinstance(p, dict) and p.get("type") == "text")
                mm = RENAMABLE_PROPS_RE.search(utxt)
                if mm:
                    try:
                        for p in json.loads(mm.group(1)):
                            if isinstance(p, dict) and p.get("family") and p.get("peer_family"):
                                family_peer_of[str(p["family"])] = str(p["peer_family"])
                    except Exception:
                        pass
                break
    taken_prop_names: set[str] = {
        str(x).strip() for x in (row.get("taken_prop_names") or [])
        if isinstance(x, str) and x.strip()
    }
    prompt_callees = extract_prompt_callees_from_row(row)
    target_family_props: dict[str, str] = target.get("property_names") if isinstance(target.get("property_names"), dict) else {}
    pred_family_props: dict[str, str] = parsed.get("property_names") if isinstance(parsed.get("property_names"), dict) else {}
    gold_props_by_unit = {} if (mode == "rename_manifest" or target_family_props) else get_gold_prop_proposals(row, target_units, orig_units, rpc or get_rpc_pool(size=2))
    gold_locals_by_unit = get_gold_local_renames(row, target_units, orig_units, rpc or get_rpc_pool(size=2))
    total = len(target_units)

    tier_scores: list[float] = []
    proven_or_tested = 0
    non_original = 0
    name_f1s: list[float] = []
    soft_name_f1s: list[float] = []
    exact_hits: list[float] = []
    verbose_hits = 0
    disambig_leak_hits = 0
    local_f1s: list[float] = []
    local_soft_f1s: list[float] = []
    local_covs: list[float] = []
    prop_f1s: list[float] = []
    soft_prop_f1s: list[float] = []
    prop_exact_hits: list[float] = []
    prop_cov_hits: list[float] = []
    bare_str_prop_hits = 0
    bare_str_prop_total = 0
    bad_prop_hits = 0
    dup_prop_family_hits = 0
    taken_prop_hits = 0
    scope_collision_count = 0
    local_generic_hits = 0
    clean_rename_hits = 0
    placeholder_hits = 0
    copy_hits = 0
    rejected_hits = 0
    weak_units: list[str] = []
    feedback_blocks: list[str] = []
    tier_counts: dict[str, int] = {}

    for uid, tspec in target_units.items():
        emitted = uid.split("::", 1)[-1].split("@", 1)[0]
        tname = str(tspec.get("restored_name") or "").strip()
        a = assessments[uid]
        eff_tier = a["effective_tier"]
        tier_counts[eff_tier] = tier_counts.get(eff_tier, 0) + 1
        pname = a.get("pred_name") or ""
        pcode = a.get("pred_code") or ""
        orig_code = a.get("orig_code") or ""

        local_renames = a.get("local_renames") or {}
        own_renames = a.get("own_renames") or {}
        n_renames = len(local_renames) + len(own_renames)
        rejected_map = a.get("rejected_names") or {}
        n_rejected = len([k for k in rejected_map if k != "*"])

        # Per-binding scope collision count: count each binding rejected due to scope collision
        # or capture, plus any binding-kind issues reported when rejected_names is empty (rewrite mode).
        unit_scope_collisions = 0
        for rk, rv in rejected_map.items():
            if rk == "*":
                continue
            reason_s = str(rv.get("reason") if isinstance(rv, dict) else rv).lower()
            if any(tok in reason_s for tok in ("name_in_use", "capture", "shadow", "collision", "duplicate", "free_global", "escaped_to_free")):
                unit_scope_collisions += 1
        if unit_scope_collisions == 0:
            unit_scope_collisions = sum(1 for iss in (a.get("issues") or []) if (iss or {}).get("kind") == "binding")
        scope_collision_count += unit_scope_collisions

        gold_renames = (tspec.get("renames") if isinstance(tspec.get("renames"), dict) else None) or gold_locals_by_unit.get(uid) or {}
        if mode == "rename_manifest":
            is_lazy_copy = bool(n_renames == 0 and (len(gold_renames) > 0 or (tname and tname != emitted)))
        else:
            is_lazy_copy = bool(orig_code and pcode and _norm_ws(pcode) == _norm_ws(orig_code) and tname and tname != emitted)

        # Penalize leaking raw Layer-1 disambiguation suffixes (`e_1`, `t_2`, `i_1`) into output!
        orig_disambigs = set(DISAMBIG_IDENT_RE.findall(orig_code))
        if orig_disambigs:
            applied_keys = set(own_renames.keys()) | set(local_renames.keys())
            if any(d not in applied_keys for d in orig_disambigs):
                disambig_leak_hits += 1
            elif any(DISAMBIG_IDENT_RE.fullmatch(str(v)) for v in local_renames.values()):
                disambig_leak_hits += 1

        # Score per-binding local/param naming accuracy & coverage when gold `renames` is present (`rename_manifest` mode)
        if gold_renames:
            applied_map = {**own_renames, **local_renames}
            u_lf1: list[float] = []
            u_lsf1: list[float] = []
            hit_cnt = 0
            for gk, gv in gold_renames.items():
                pv = str(applied_map.get(gk) or "").strip()
                if pv and pv != gk:
                    hit_cnt += 1
                    u_lf1.append(_ident_f1(pv, str(gv)))
                    u_lsf1.append(soft_ident_f1(pv, str(gv)))
                    exact_hits.append(1.0 if pv.lower() == str(gv).lower() else 0.0)
                    if len(_subtokens(pv)) >= 4 and len(_subtokens(str(gv))) <= 2:
                        verbose_hits += 1
                else:
                    u_lf1.append(0.0)
                    u_lsf1.append(0.0)
                    exact_hits.append(0.0)
            local_f1s.append(sum(u_lf1) / len(gold_renames))
            local_soft_f1s.append(sum(u_lsf1) / len(gold_renames))
            local_covs.append(hit_cnt / len(gold_renames))

        # Local generic-stub penalty (e.g., naming multiple locals `item`/`val`/`_`)
        if local_renames:
            n_gen = sum(1 for v in local_renames.values() if str(v).lower() in LOCAL_GENERIC_NAMES)
            if n_gen / max(1, len(local_renames)) >= 0.45:
                local_generic_hits += 1

        # Property-key renaming reward & escaped-key / split-brain mutation penalty
        gold_props = gold_props_by_unit.get(uid) or {}
        pred_props = a.get("prop_proposals") or {}
        if gold_props and not target_family_props:
            u_prop_scores = []
            u_soft_prop_scores = []
            for gk, gname in gold_props.items():
                p_prop = pred_props.get(gk, "")
                u_prop_scores.append(_ident_f1(str(p_prop), str(gname)) if p_prop else 0.0)
                u_soft_prop_scores.append(soft_ident_f1(str(p_prop), str(gname)) if p_prop else 0.0)
            prop_f1s.append(sum(u_prop_scores) / len(gold_props))
            soft_prop_f1s.append(sum(u_soft_prop_scores) / len(gold_props))
        # Penalize unauthorized property mutations, prop_split_brain, OR renaming keys outside safe renamable set
        has_prop_issue = any((iss or {}).get("kind") in ("property", "prop_split_brain") for iss in (a.get("issues") or []))
        unsafe_proposed = bool(renamable_keys and any(k not in renamable_keys and k not in gold_props for k in pred_props))
        if has_prop_issue or unsafe_proposed:
            bad_prop_hits += 1
        if taken_prop_names and pred_props:
            for mk, pval in pred_props.items():
                ps = str(pval or "").strip()
                if ps and ps != str(mk) and ps in taken_prop_names:
                    taken_prop_hits += 1

        t_sc = TIER_SCORE.get(eff_tier, 0.0)
        if is_lazy_copy and n_renames == 0 and not pred_props and not pred_family_props:
            # Close the verbatim-echo loophole: minified copy is trivially `proven`, so cap its tier credit.
            t_sc = min(t_sc, 0.15)
            copy_hits += 1
        elif pname == emitted and tname != emitted and n_renames == 0 and not pred_props and not pred_family_props:
            copy_hits += 1

        tier_scores.append(t_sc)
        if eff_tier in ("proven", "tested"):
            proven_or_tested += 1
        if eff_tier != "original":
            non_original += 1
            if pname:
                name_f1s.append(_ident_f1(pname, tname))
                soft_name_f1s.append(soft_ident_f1(pname, tname))
                exact_hits.append(1.0 if pname.lower() == tname.lower() else 0.0)
                if len(_subtokens(pname)) >= 4 and len(_subtokens(tname)) <= 2:
                    verbose_hits += 1
                if pname.lower() in PLACEHOLDER_NAMES or (len(pname) <= 2 and len(tname) >= 4):
                    placeholder_hits += 1
            if (n_renames > 0 or pred_props or pred_family_props) and n_rejected == 0:
                clean_rename_hits += 1
        if n_rejected > 0:
            rejected_hits += 1

        if (eff_tier in ("original", "names_only", "partial") or (mode == "rename_manifest" and n_rejected > 0)) and a.get("feedback"):
            weak_units.append(uid)
            feedback_blocks.append(str(a["feedback"]))

    # Family-ID `property_names` scoring (`{"f0": "rowHeight"}`) across the cluster — occurrence-weighted
    # by `log1p(sites)` so high-frequency core state properties cannot be sacrificed for 1-site leaves!
    if target_family_props:
        f_strict_num = 0.0
        f_soft_num = 0.0
        f_wt_den = 0.0
        score_key_fam_counts: dict[str, int] = {}
        for _fk in family_to_key.values():
            score_key_fam_counts[_fk] = score_key_fam_counts.get(_fk, 0) + 1
        for fid, gname in target_family_props.items():
            raw_p = pred_family_props.get(fid)
            if raw_p is not None:
                bare_str_prop_total += 1
                if isinstance(raw_p, str):
                    bare_str_prop_hits += 1
            pval = str(raw_p.get("name") if isinstance(raw_p, dict) else (raw_p or "")).strip()
            if not pval and family_to_key.get(fid):
                # Fall back to inline `prop_proposals` for that family's mangled key in rewrite mode
                # only when no other disjoint family shares that key.
                mkey = family_to_key[fid]
                if score_key_fam_counts.get(mkey, 0) == 1:
                    for a in assessments.values():
                        if mkey in (a.get("prop_proposals") or {}):
                            pval = str(a["prop_proposals"][mkey])
                            break
            wt = math.log1p(float(family_to_sites.get(str(fid), 1)))
            f_wt_den += wt
            if pval:
                prop_cov_hits.append(1.0)
                f_strict_num += wt * _ident_f1(pval, str(gname))
                f_soft_num += wt * soft_ident_f1(pval, str(gname))
                is_ex = 1.0 if pval.lower() == str(gname).lower() else 0.0
                exact_hits.append(is_ex)
                prop_exact_hits.append(is_ex)
                if len(_subtokens(pval)) >= 4 and len(_subtokens(str(gname))) <= 2:
                    verbose_hits += 1
            else:
                prop_cov_hits.append(0.0)
                prop_exact_hits.append(0.0)
        if f_wt_den > 0.0:
            prop_f1s.append(f_strict_num / f_wt_den)
            soft_prop_f1s.append(f_soft_num / f_wt_den)
    if pred_family_props and family_to_key:
        unknown_fams = [fid for fid in pred_family_props if str(fid) not in family_to_key and str(fid) not in target_family_props]
        if unknown_fams:
            bad_prop_hits += 1

    # Explicit penalties for duplicate target names across distinct non-peer property families
    # (`f0 == f1`) and target names colliding with `taken_prop_names`.
    if pred_family_props:
        fams_by_target: dict[str, list[str]] = {}
        for fid, raw_p in pred_family_props.items():
            sfid = str(fid)
            pval = str(raw_p.get("name") if isinstance(raw_p, dict) else (raw_p or "")).strip()
            if not pval:
                continue
            mkey = family_to_key.get(sfid, "")
            if mkey and pval == mkey:
                continue
            if taken_prop_names and pval in taken_prop_names:
                taken_prop_hits += 1
            fams_by_target.setdefault(pval, []).append(sfid)

        def _peer_root(fid_s: str) -> str:
            cur = fid_s
            seen_p: set[str] = set()
            while cur in family_peer_of and cur not in seen_p:
                seen_p.add(cur)
                cur = family_peer_of[cur]
            return cur

        for _pval, fids in fams_by_target.items():
            if len(fids) >= 2:
                distinct_roots = {_peer_root(f) for f in fids}
                if len(distinct_roots) >= 2:
                    dup_prop_family_hits += len(distinct_roots) - 1

    mean_tier = sum(tier_scores) / total
    proven_tested_frac = proven_or_tested / total
    pass_frac = non_original / total
    mean_name_f1 = sum(name_f1s) / total if name_f1s else 0.0
    mean_soft_name_f1 = sum(soft_name_f1s) / total if soft_name_f1s else 0.0
    has_gold_locals = bool(local_f1s)
    mean_local_f1 = sum(local_f1s) / len(local_f1s) if local_f1s else 0.0
    mean_local_soft_f1 = sum(local_soft_f1s) / len(local_soft_f1s) if local_soft_f1s else 0.0
    mean_local_cov = sum(local_covs) / len(local_covs) if local_covs else 0.0
    has_gold_props = bool(prop_f1s)
    mean_prop_f1 = sum(prop_f1s) / len(prop_f1s) if prop_f1s else 0.0
    mean_soft_prop_f1 = sum(soft_prop_f1s) / len(soft_prop_f1s) if soft_prop_f1s else 0.0
    prop_exact_rate = sum(prop_exact_hits) / len(prop_exact_hits) if prop_exact_hits else 0.0
    prop_cov_rate = sum(prop_cov_hits) / len(prop_cov_hits) if prop_cov_hits else 0.0
    bad_prop_rate = min(1.0, bad_prop_hits / total)
    local_generic_rate = local_generic_hits / total
    clean_rename_rate = clean_rename_hits / total
    placeholder_rate = placeholder_hits / total
    copy_rate = copy_hits / total
    rejected_rate = rejected_hits / total

    # Top-down `callee_hints` reward + anti-hallucination/loop penalty for unprompted excess keys
    target_hints: dict[str, Any] = target.get("callee_hints") or {}
    pred_hints: dict[str, Any] = parsed.get("callee_hints") if isinstance(parsed.get("callee_hints"), dict) else {}
    excess_callee_penalty = 0.0
    if pred_hints:
        if prompt_callees:
            unprompted = [k for k in pred_hints if k not in prompt_callees and k not in target_hints]
            if len(unprompted) >= 3:
                excess_callee_penalty = min(0.30, 0.05 * len(unprompted))
        elif len(pred_hints) > max(12, len(target_hints) + 8):
            excess_callee_penalty = 0.25
    inline_callee_props: dict[str, str] = {}
    for a in assessments.values():
        for k, v in (a.get("callee_proposals") or {}).items():
            inline_callee_props.setdefault(k, str(v))
    callee_f1 = 0.0
    if target_hints:
        scores = []
        for sym, th in target_hints.items():
            ph = pred_hints.get(sym)
            pname = ph.get("name") if isinstance(ph, dict) else (ph if isinstance(ph, str) else "")
            if not pname and sym in inline_callee_props:
                pname = inline_callee_props[sym]
            tname = th.get("name") if isinstance(th, dict) else str(th)
            scores.append(0.5 * _ident_f1(str(pname), str(tname)) + 0.5 * soft_ident_f1(str(pname), str(tname)))
        callee_f1 = sum(scores) / len(target_hints)

    # Latent domain struct `type_names` reward
    target_types: dict[str, Any] = target.get("type_names") or {}
    pred_types: dict[str, Any] = parsed.get("type_names") if isinstance(parsed.get("type_names"), dict) else {}
    type_f1 = 0.0
    if target_types:
        scores = []
        for tid, tt in target_types.items():
            pt = pred_types.get(tid)
            pname = pt.get("name") if isinstance(pt, dict) else (pt if isinstance(pt, str) else "")
            tname = tt.get("name") if isinstance(tt, dict) else str(tt)
            scores.append(0.5 * _ident_f1(str(pname), str(tname)) + 0.5 * soft_ident_f1(str(pname), str(tname)))
        type_f1 = sum(scores) / len(target_types)

    path_score = _ident_f1(str(parsed.get("module_path") or ""), str(target.get("module_path") or ""))
    sw = max(0.0, min(1.0, float(soft_reward_weight)))
    blended_name_f1 = (1.0 - sw) * mean_name_f1 + sw * mean_soft_name_f1
    blended_local_f1 = (1.0 - sw) * mean_local_f1 + sw * mean_local_soft_f1
    blended_prop_f1 = (1.0 - sw) * mean_prop_f1 + sw * mean_soft_prop_f1

    has_any_pred_props = bool(pred_family_props) or any(bool((a.get("prop_proposals") or {})) for a in assessments.values())
    empty_prop_penalty = 0.45 if (has_gold_props and not has_any_pred_props) else 0.0
    partial_prop_drop_penalty = 0.20 * max(0.0, 1.0 - prop_cov_rate) if (has_gold_props and has_any_pred_props and prop_cov_hits) else 0.0
    empty_local_penalty = 0.35 if (has_gold_locals and float(local_cov_weight) >= 0.30 and mean_local_cov < 0.05) else 0.0
    exact_match_rate = sum(exact_hits) / len(exact_hits) if exact_hits else 0.0
    verbose_rate = min(1.0, verbose_hits / max(1, len(exact_hits)))
    disambig_leak_rate = disambig_leak_hits / total
    bare_str_prop_bonus = 0.08 * (bare_str_prop_hits / bare_str_prop_total) if bare_str_prop_total else 0.0

    dup_prop_family_penalty = min(0.45, 0.15 * dup_prop_family_hits)
    taken_prop_penalty = min(0.45, 0.15 * taken_prop_hits)
    scope_collision_penalty = min(0.50, 0.10 * scope_collision_count)

    reward = (
        1.10 * mean_tier
        + 0.80 * blended_name_f1
        + float(exact_reward_weight) * exact_match_rate
        + (float(local_f1_weight) * blended_local_f1 + float(local_cov_weight) * mean_local_cov - empty_local_penalty if has_gold_locals else 0.0)
        + (float(prop_f1_weight) * blended_prop_f1 + 0.35 * prop_exact_rate + 0.45 * prop_cov_rate - partial_prop_drop_penalty if has_gold_props else 0.0)
        + bare_str_prop_bonus
        + 0.15 * clean_rename_rate
        + 0.25 * callee_f1
        + 0.30 * type_f1
        + 0.10 * path_score
        - 0.40 * placeholder_rate
        - 0.25 * local_generic_rate
        - 0.20 * verbose_rate
        - 0.40 * disambig_leak_rate
        - 0.45 * copy_rate
        - 0.35 * rejected_rate
        - 0.35 * bad_prop_rate
        - dup_prop_family_penalty
        - taken_prop_penalty
        - scope_collision_penalty
        - empty_prop_penalty
        - excess_callee_penalty
    )
    if pass_frac == 0.0:
        reward = min(reward, -0.5)

    out: dict[str, Any] = {
        "reward": round(reward, 4),
        "cluster_mode": mode,
        "json_ok": True,
        "tier_score": round(mean_tier, 4),
        "proven_tested_frac": round(proven_tested_frac, 4),
        "pass_frac": round(pass_frac, 4),
        "name_f1": round(mean_name_f1, 4),
        "soft_name_f1": round(mean_soft_name_f1, 4),
        "has_gold_locals": has_gold_locals,
        "local_f1": round(mean_local_f1, 4),
        "local_soft_f1": round(mean_local_soft_f1, 4),
        "local_cov": round(mean_local_cov, 4),
        "has_gold_props": has_gold_props,
        "prop_f1": round(mean_prop_f1, 4),
        "soft_prop_f1": round(mean_soft_prop_f1, 4),
        "bad_prop_rate": round(bad_prop_rate, 4),
        "dup_prop_family_hits": dup_prop_family_hits,
        "taken_prop_hits": taken_prop_hits,
        "scope_collision_count": scope_collision_count,
        "callee_f1": round(callee_f1, 4),
        "type_f1": round(type_f1, 4),
        "path_score": round(path_score, 4),
        "placeholder_rate": round(placeholder_rate, 4),
        "local_generic_rate": round(local_generic_rate, 4),
        "copy_rate": round(copy_rate, 4),
        "rejected_rate": round(rejected_rate, 4),
        "tiers": tier_counts,
        "weak_units": weak_units,
        "feedback_blocks": feedback_blocks,
    }
    if return_assessments:
        out["assessments"] = assessments
    return out


def score_fixup_rollout(
    raw_repair_text: str,
    row: dict[str, Any],
    weak_units: list[str],
    prior_assessments: dict[str, dict[str, Any]],
    *,
    rpc: Any = None,
    allow_tested: bool = True,
) -> dict[str, Any]:
    """Score a Pass-2 solver-feedback repair completion against the prior Pass-1 assessment."""
    parsed, ok = parse_cluster_json(raw_repair_text)
    if not ok or not isinstance(parsed, dict) or not weak_units:
        return {"reward": -1.0, "json_ok": False, "tier_gain": 0.0, "resolved_frac": 0.0}

    target = json.loads(row["assistant_target"]) if isinstance(row.get("assistant_target"), str) else (row.get("assistant_target") or {})
    target_units: dict[str, Any] = target.get("units") or {}
    after = assess_cluster_response(parsed, row, rpc=rpc, allow_tested=allow_tested, unit_subset=weak_units)

    gains: list[float] = []
    resolved = 0
    regressed = 0
    name_f1s: list[float] = []
    copy_hits = 0

    for uid in weak_units:
        emitted = uid.split("::", 1)[-1].split("@", 1)[0]
        tname = str((target_units.get(uid) or {}).get("restored_name") or "").strip()
        b_tier = (prior_assessments.get(uid) or {}).get("effective_tier", "original")
        a = after[uid]
        a_tier = a["effective_tier"]

        b_sc = TIER_SCORE.get(b_tier, 0.0)
        a_sc = TIER_SCORE.get(a_tier, 0.0)
        is_lazy_copy = bool(a.get("orig_code") and a.get("pred_code") and _norm_ws(a["pred_code"]) == _norm_ws(a["orig_code"]) and tname and tname != emitted)
        n_renames = len(a.get("local_renames") or {}) + len(a.get("own_renames") or {})
        if is_lazy_copy and n_renames == 0:
            a_sc = min(a_sc, 0.15)
            copy_hits += 1

        gains.append(a_sc - b_sc)
        if a_tier in ("proven", "tested") and not (is_lazy_copy and n_renames == 0):
            resolved += 1
        if TIER_RANK.get(a_tier, 0) < TIER_RANK.get(b_tier, 0):
            regressed += 1
        if a_tier != "original" and a.get("pred_name"):
            name_f1s.append(_ident_f1(a["pred_name"], tname))

    n = len(weak_units)
    mean_gain = sum(gains) / n
    resolved_frac = resolved / n
    regressed_frac = regressed / n
    mean_name_f1 = sum(name_f1s) / n if name_f1s else 0.0
    copy_rate = copy_hits / n

    reward = (
        1.25 * mean_gain
        + 0.55 * resolved_frac
        + 0.30 * mean_name_f1
        - 0.50 * regressed_frac
        - 0.45 * copy_rate
    )
    return {
        "reward": round(reward, 4),
        "json_ok": True,
        "tier_gain": round(mean_gain, 4),
        "resolved_frac": round(resolved_frac, 4),
        "regressed_frac": round(regressed_frac, 4),
        "name_f1": round(mean_name_f1, 4),
        "copy_rate": round(copy_rate, 4),
    }


_RL_NOISY_SECTION_RE = re.compile(
    r"(\n\n## (?:Connected Known Symbols|Already-Restored Property Keys \(reuse these exact names\)|Recent Global Discoveries)\n)([\s\S]*?)(?=\n\n## |\Z)"
)


def _apply_rl_context_dropout(messages: list[dict[str, Any]], prob: float, rng: random.Random) -> list[dict[str, Any]]:
    if prob <= 0.0:
        return messages
    out = [dict(m) for m in messages]
    for m in out:
        if m.get("role") != "user" or not isinstance(m.get("content"), str) or "## " not in m["content"]:
            continue

        def _drop(match: re.Match[str]) -> str:
            header, body = match.group(1), match.group(2)
            if rng.random() < prob:
                return ""
            stripped = body.strip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    obj = json.loads(stripped)
                    if isinstance(obj, dict) and len(obj) >= 2:
                        kept = {k: v for k, v in obj.items() if rng.random() >= prob}
                        return (header + json.dumps(kept, ensure_ascii=False, separators=(",", ":"))) if kept else ""
                except Exception:
                    pass
            return match.group(0)

        m["content"] = _RL_NOISY_SECTION_RE.sub(_drop, m["content"])
    return out


def _attach_screenshot(messages: list[dict[str, Any]], shot: str | None) -> list[dict[str, Any]]:
    msgs = [dict(m) for m in messages]
    if shot and Path(shot).is_file():
        from PIL import Image

        with Image.open(shot) as im:
            pil_img = im.convert("RGB")
            if pil_img.width > 640 or pil_img.height > 400:
                pil_img.thumbnail((640, 400))
        u_idx = next((i for i, m in enumerate(msgs) if m.get("role") == "user"), -1)
        if u_idx >= 0 and isinstance(msgs[u_idx].get("content"), str):
            msgs[u_idx]["content"] = [
                {"type": "image", "image": pil_img},
                {"type": "text", "text": msgs[u_idx]["content"]},
            ]
    return msgs


def _make_grpo_datum(
    prompt_mi: Any,
    comp_tokens: list[int],
    comp_logprobs: list[float],
    advantage: float,
    types_mod: Any,
    *,
    ref_logprobs: list[float | None] | None = None,
    kl_coef: float = 0.0,
) -> tuple[Any | None, float]:
    """Build an `importance_sampling` RL Datum preserving multimodal `ImageChunk`s in `prompt_mi`.

    When `ref_logprobs` and `kl_coef > 0` are supplied, folds per-token KL divergence
    `kl_t = clip(pi_lp_t - ref_lp_t, -5.0, 5.0)` into the token-level advantage
    `adv_t = advantage - kl_coef * kl_t` to anchor PPO to the SFT reference policy.
    """
    if not comp_tokens or (abs(advantage) < 1e-6 and not (ref_logprobs and kl_coef > 0.0)):
        return None, 0.0
    full_chunks = list(prompt_mi.chunks) + [types_mod.EncodedTextChunk(tokens=list(comp_tokens))]
    # Right-shifted input / left-shifted target tokens via cookbook utility
    from tinker_cookbook.supervised.common import create_rightshifted_model_input_and_leftshifted_targets

    input_mi, target_tokens = create_rightshifted_model_input_and_leftshifted_targets(full_chunks)
    prompt_len = prompt_mi.length
    n_targets = len(target_tokens)
    comp_start = max(0, prompt_len - 1)
    comp_len = min(len(comp_tokens), n_targets - comp_start)
    if comp_len <= 0:
        return None, 0.0

    adv_arr = [0.0] * n_targets
    lp_arr = [0.0] * n_targets
    kl_sum = 0.0
    kl_cnt = 0
    for i in range(comp_len):
        pi_lp = float(comp_logprobs[i]) if i < len(comp_logprobs) else 0.0
        tok_adv = float(advantage)
        if ref_logprobs is not None and kl_coef > 0.0 and i < len(ref_logprobs) and ref_logprobs[i] is not None:
            kl_t = max(-5.0, min(5.0, pi_lp - float(ref_logprobs[i])))
            tok_adv -= float(kl_coef) * kl_t
            kl_sum += kl_t
            kl_cnt += 1
        adv_arr[comp_start + i] = tok_adv
        lp_arr[comp_start + i] = pi_lp

    datum = types_mod.Datum(
        model_input=input_mi,
        loss_fn_inputs={
            "target_tokens": types_mod.TensorData(data=target_tokens, dtype="int64", shape=[n_targets]),
            "logprobs": types_mod.TensorData(data=lp_arr, dtype="float32", shape=[n_targets]),
            "advantages": types_mod.TensorData(data=adv_arr, dtype="float32", shape=[n_targets]),
        },
    )
    return datum, (kl_sum / kl_cnt if kl_cnt else 0.0)


def _decode_completion(renderer: Any, tokens: list[int], tokenizer: Any = None) -> str:
    return extract_rendered_text(renderer, tokens, tokenizer=tokenizer)


def _rl_call_with_retry(fn: Any, *, timeout: float = 1200.0, attempts: int = 3, label: str = "tinker_rl") -> Any:
    last_err: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            return fn().result(timeout=timeout)
        except Exception as exc:
            last_err = exc
            is_retryable = isinstance(exc, (TimeoutError, ConnectionError, OSError)) or any(
                tok in type(exc).__name__.lower() or tok in str(exc).lower()
                for tok in ("timeout", "timed out", "502", "503", "504", "429", "connection", "unavailable")
            )
            if not is_retryable or attempt >= attempts:
                raise
            wait_s = min(60.0, 5.0 * attempt)
            print(
                json.dumps({"event": "retry", "label": label, "attempt": attempt, "wait_s": wait_s, "error": f"{type(exc).__name__}: {exc}"}),
                flush=True,
            )
            time.sleep(wait_s)
    raise RuntimeError(f"{label} failed after {attempts} attempts: {last_err}")


def run_tinker_grpo(args: argparse.Namespace, rows: list[dict[str, Any]]) -> None:
    import tinker
    from tinker import types
    from tinker_cookbook import image_processing_utils, model_info
    from tinker_cookbook.renderers import get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer

    if ":free" not in str(args.model) and not getattr(args, "allow_paid", False):
        raise RuntimeError(f"Refusing non-free model {args.model!r} without --allow-paid")

    load_api_key()
    t0 = time.time()
    tokenizer = get_tokenizer(args.model)
    try:
        img_proc = image_processing_utils.get_image_processor(args.model)
    except Exception:
        img_proc = None
    r_kwargs = {"image_processor": img_proc} if img_proc is not None else {}
    renderer = get_renderer(model_info.get_recommended_renderer_name(args.model), tokenizer, **r_kwargs)
    stop_seqs = renderer.get_stop_sequences()

    sc = tinker.ServiceClient()
    if args.init_state:
        if getattr(args, "fresh_optimizer", False):
            tc = _rl_call_with_retry(
                lambda: sc.create_training_client_from_state(args.init_state, base_model=args.model),
                timeout=600.0,
                label="rl_resume_state_fresh_opt",
            )
        else:
            tc = _rl_call_with_retry(
                lambda: sc.create_training_client_from_state_with_optimizer(args.init_state),
                timeout=600.0,
                label="rl_resume_state",
            )
    else:
        tc = _rl_call_with_retry(
            lambda: sc.create_lora_training_client(base_model=args.model, rank=args.rank),
            timeout=600.0,
            label="rl_create_lora",
        )

    # Optional frozen SFT reference policy for per-token KL regularization
    ref_sampler: Any | None = None
    kl_coef = float(getattr(args, "kl_coef", 0.0) or 0.0)
    if kl_coef > 0.0:
        if getattr(args, "ref_sampler", None):
            ref_sampler = sc.create_sampling_client(model_path=args.ref_sampler)
            if hasattr(ref_sampler, "result"):
                ref_sampler = ref_sampler.result(timeout=300.0)
        else:
            ref_sampler = _rl_call_with_retry(
                lambda: tc.save_weights_and_get_sampling_client(),
                timeout=600.0,
                label="rl_ref_sampler_init",
            )
        print(json.dumps({"event": "kl_anchor_enabled", "kl_coef": kl_coef, "ref_sampler": getattr(args, "ref_sampler", None) or "step0_snapshot"}), flush=True)

    for idx, r in enumerate(rows):
        r.setdefault("id", f"{r.get('repo','r')}:{r.get('cluster_id','c')}:{idx}")
    no_repeat = bool(getattr(args, "no_repeat", False))
    prop_batch_frac = float(getattr(args, "prop_batch_fraction", 0.0) or 0.0)
    rng_stream = random.Random(args.seed)
    stream_rows = list(rows)
    prop_stream: list[dict[str, Any]] = []
    other_stream: list[dict[str, Any]] = []
    if no_repeat:
        if prop_batch_frac > 0.0:
            for r in stream_rows:
                t_obj = json.loads(r["assistant_target"]) if isinstance(r.get("assistant_target"), str) else (r.get("assistant_target") or {})
                if (r.get("prop_family_count") or 0) > 0 or bool(t_obj.get("property_names")):
                    prop_stream.append(r)
                else:
                    other_stream.append(r)
            rng_stream.shuffle(prop_stream)
            rng_stream.shuffle(other_stream)
        else:
            rng_stream.shuffle(stream_rows)
    stream_cursor = 0
    prop_cursor = 0
    other_cursor = 0
    curriculum = FrontierCurriculum(rows, base_weight=lambda r: 1.4 if r.get("screenshot_path") else 1.0, seed=args.seed)
    rpc = get_rpc_pool(size=max(2, args.rpc_workers))

    history: list[dict[str, Any]] = []
    for step in range(1, args.steps + 1):
        # Use ephemeral anonymous sampler (`name=None`) so intermediate steps consume 0 GB persistent quota!
        sampler = _rl_call_with_retry(
            lambda: tc.save_weights_and_get_sampling_client(),
            timeout=600.0,
            label=f"step{step}_sampler",
        )
        if no_repeat:
            if prop_batch_frac > 0.0:
                want_prop = min(len(prop_stream) - prop_cursor, max(1, round(args.batch_size * prop_batch_frac)))
                want_other = min(len(other_stream) - other_cursor, args.batch_size - want_prop)
                # Backfill from whichever pool still has unseen rows
                if want_prop + want_other < args.batch_size:
                    extra_p = min(len(prop_stream) - prop_cursor - want_prop, args.batch_size - want_prop - want_other)
                    want_prop += max(0, extra_p)
                if want_prop + want_other < args.batch_size:
                    extra_o = min(len(other_stream) - other_cursor - want_other, args.batch_size - want_prop - want_other)
                    want_other += max(0, extra_o)
                if want_prop + want_other == 0:
                    print(json.dumps({"event": "stream_exhausted", "step": step, "consumed": prop_cursor + other_cursor}), flush=True)
                    break
                batch = prop_stream[prop_cursor : prop_cursor + want_prop] + other_stream[other_cursor : other_cursor + want_other]
                prop_cursor += want_prop
                other_cursor += want_other
            else:
                if stream_cursor >= len(stream_rows):
                    print(json.dumps({"event": "stream_exhausted", "step": step, "consumed": stream_cursor}), flush=True)
                    break
                batch = stream_rows[stream_cursor : stream_cursor + args.batch_size]
                stream_cursor += len(batch)
        else:
            batch = curriculum.sample_batch(args.batch_size)

        datums: list[Any] = []
        p1_rewards: list[float] = []
        p1_proven_tested: list[float] = []
        p1_prop_f1s: list[float] = []
        p1_kls: list[float] = []
        p2_rewards: list[float] = []
        p2_resolved: list[float] = []

        # Submit all Pass-1 sampling futures in parallel across the batch
        p1_jobs: list[tuple[dict[str, Any], list[dict[str, Any]], Any, Any]] = []
        ctx_drop = float(getattr(args, "context_dropout", 0.0) or 0.0)
        drop_rng = random.Random(args.seed + step * 997)
        for b_idx, row in enumerate(batch):
            raw_msgs = _apply_rl_context_dropout(row["messages"], ctx_drop, drop_rng) if ctx_drop > 0.0 else row["messages"]
            base_msgs = _attach_screenshot(raw_msgs, row.get("screenshot_path"))
            if getattr(args, "hybrid_effort", False):
                row_eff = float(row["train_effort"]) if row.get("train_effort") is not None else (0.5 if (b_idx % 2 == 0) else 0.0)
            else:
                row_eff = args.effort
            pmi = renderer.build_generation_prompt(base_msgs, effort=row_eff)
            if pmi.length > args.max_prompt_tokens:
                continue
            eff_max_tok = max(args.max_tokens, 6144) if row_eff > 0.0 else args.max_tokens
            fut = sampler.sample(
                prompt=pmi,
                num_samples=args.group_size,
                sampling_params=types.SamplingParams(
                    max_tokens=eff_max_tok,
                    temperature=args.temperature,
                    stop=stop_seqs,
                ),
            )
            p1_jobs.append((row, base_msgs, pmi, fut))

        p2_jobs: list[tuple[dict[str, Any], dict[str, Any], Any, Any]] = []
        for row, base_msgs, pmi, fut in p1_jobs:
            try:
                sres = fut.result(timeout=600.0)
            except Exception as exc:
                print(json.dumps({"event": "sample_skip", "step": step, "row_id": row.get("id"), "error": f"{type(exc).__name__}: {exc}"}), flush=True)
                continue
            seqs = list(sres.sequences)
            raws = [_decode_completion(renderer, list(s.tokens)) for s in seqs]
            scored = [
                score_cluster_rollout(
                    txt,
                    row,
                    rpc=rpc,
                    allow_tested=args.allow_tested,
                    return_assessments=args.enable_fixup,
                    soft_reward_weight=float(getattr(args, "soft_reward_weight", 0.50)),
                    exact_reward_weight=float(getattr(args, "exact_reward_weight", 0.45)),
                    local_cov_weight=float(getattr(args, "local_cov_weight", 0.30)),
                    local_f1_weight=float(getattr(args, "local_f1_weight", 1.35)),
                    prop_f1_weight=float(getattr(args, "prop_f1_weight", 1.15)),
                )
                for txt in raws
            ]
            # Mild concise-output regularizer so effort=0.5 CoT stays sharp & fast instead of rambling.
            for seq, s in zip(seqs, scored):
                n_tok = len(seq.tokens)
                if n_tok > 1800:
                    s["reward"] = round(float(s["reward"]) - min(0.18, 0.06 * (n_tok - 1800) / 1000.0), 4)

            rs = [s["reward"] for s in scored]
            mean_r = sum(rs) / max(1, len(rs))
            std_r = math.sqrt(sum((x - mean_r) ** 2 for x in rs) / max(1, len(rs)))
            p1_rewards.extend(rs)
            p1_proven_tested.extend([s["proven_tested_frac"] for s in scored])
            p1_prop_f1s.extend([s["prop_f1"] for s in scored if s.get("has_gold_props")])

            curriculum.update(
                row["id"],
                pass_rate=sum(s["proven_tested_frac"] for s in scored) / max(1, len(scored)),
                sp_rate=sum(s["copy_rate"] for s in scored) / max(1, len(scored)),
            )

            if std_r > 1e-4:
                ref_futs: list[Any | None] = []
                if ref_sampler is not None and kl_coef > 0.0:
                    for seq in seqs:
                        toks = list(seq.tokens)
                        if toks:
                            full_mi = types.ModelInput(chunks=list(pmi.chunks) + [types.EncodedTextChunk(tokens=toks)])
                            ref_futs.append(ref_sampler.compute_logprobs(full_mi, prompt_logprobs_last_n=len(toks)))
                        else:
                            ref_futs.append(None)
                else:
                    ref_futs = [None] * len(seqs)

                for seq, s, rf in zip(seqs, scored, ref_futs):
                    adv = (s["reward"] - mean_r) / (std_r + 1e-6)
                    lps = list(seq.logprobs) if seq.logprobs is not None else [0.0] * len(seq.tokens)
                    ref_lps: list[float | None] | None = None
                    if rf is not None:
                        try:
                            raw_ref_lps = list(rf.result(timeout=300.0))
                            tok_n = len(seq.tokens)
                            ref_lps = raw_ref_lps[-tok_n:] if tok_n > 0 else []
                        except Exception as exc:
                            print(json.dumps({"event": "ref_lp_skip", "step": step, "error": f"{type(exc).__name__}: {exc}"}), flush=True)
                            ref_lps = None
                    d, mean_kl = _make_grpo_datum(
                        pmi, list(seq.tokens), lps, adv, types, ref_logprobs=ref_lps, kl_coef=kl_coef
                    )
                    if d is not None:
                        datums.append(d)
                        if ref_lps is not None:
                            p1_kls.append(mean_kl)

            # Queue Pass-2 Solver-Feedback Fixup GRPO in parallel on the first weak Pass-1 attempt
            if args.enable_fixup:
                weak_cand = next(
                    ((raw, s) for raw, s in zip(raws, scored) if s.get("json_ok") and s.get("weak_units") and s.get("feedback_blocks")),
                    None,
                )
                if weak_cand is not None:
                    raw1, s1 = weak_cand
                    repair_user = build_repair_message(s1["feedback_blocks"], s1["weak_units"])
                    repair_msgs = base_msgs + [
                        {"role": "assistant", "content": raw1},
                        {"role": "user", "content": repair_user},
                    ]
                    rpmi = renderer.build_generation_prompt(repair_msgs, effort=args.fixup_effort)
                    if rpmi.length <= args.max_prompt_tokens + 2048:
                        rfut = sampler.sample(
                            prompt=rpmi,
                            num_samples=args.fixup_group_size,
                            sampling_params=types.SamplingParams(
                                max_tokens=args.max_tokens,
                                temperature=args.temperature,
                                stop=stop_seqs,
                            ),
                        )
                        p2_jobs.append((row, s1, rpmi, rfut))

        for row, s1, rpmi, rfut in p2_jobs:
            try:
                rsres = rfut.result(timeout=600.0)
            except Exception as exc:
                print(json.dumps({"event": "p2_sample_skip", "step": step, "row_id": row.get("id"), "error": f"{type(exc).__name__}: {exc}"}), flush=True)
                continue
            rseqs = list(rsres.sequences)
            rraws = [_decode_completion(renderer, list(s.tokens)) for s in rseqs]
            rsc = [
                score_fixup_rollout(
                    txt, row, s1["weak_units"], s1.get("assessments") or {}, rpc=rpc, allow_tested=args.allow_tested
                )
                for txt in rraws
            ]
            rrs = [x["reward"] for x in rsc]
            rmean = sum(rrs) / max(1, len(rrs))
            rstd = math.sqrt(sum((x - rmean) ** 2 for x in rrs) / max(1, len(rrs)))
            p2_rewards.extend(rrs)
            p2_resolved.extend([x["resolved_frac"] for x in rsc])
            if rstd > 1e-4:
                for seq, x in zip(rseqs, rsc):
                    adv = (x["reward"] - rmean) / (rstd + 1e-6)
                    lps = list(seq.logprobs) if seq.logprobs is not None else [0.0] * len(seq.tokens)
                    d, _ = _make_grpo_datum(rpmi, list(seq.tokens), lps, adv, types)
                    if d is not None:
                        datums.append(d)

        step_lr = float(args.lr)
        if getattr(args, "lr_schedule", "constant") == "cosine" and args.steps > 1:
            prog = (step - 1) / float(args.steps - 1)
            step_lr = float(args.lr) * (0.25 + 0.75 * 0.5 * (1.0 + math.cos(math.pi * prog)))
        if datums:
            _rl_call_with_retry(
                lambda d=datums: tc.forward_backward(d, loss_fn=args.loss_fn),
                timeout=1200.0,
                label=f"step{step}_fb",
            )
            _rl_call_with_retry(
                lambda lr_val=step_lr: tc.optim_step(types.AdamParams(learning_rate=lr_val)),
                timeout=1200.0,
                label=f"step{step}_optim",
            )

        if args.save_every > 0 and step < args.steps and step % args.save_every == 0:
            mid_sampler = _rl_call_with_retry(
                lambda s=step: tc.save_weights_for_sampler(name=f"{args.prefix}-step{s}-sampler"),
                timeout=900.0,
                label=f"step{step}_save_sampler",
            ).path
            mid_state = _rl_call_with_retry(
                lambda s=step: tc.save_state(name=f"{args.prefix}-step{s}-state"),
                timeout=900.0,
                label=f"step{step}_save_state",
            ).path
            print(json.dumps({"checkpoint_step": step, "sampler_path": mid_sampler, "state_path": mid_state}), flush=True)

        rec = {
            "step": step,
            "steps": args.steps,
            "lr": round(step_lr, 8),
            "datums": len(datums),
            "p1_reward": round(sum(p1_rewards) / max(1, len(p1_rewards)), 4),
            "p1_proven_tested": round(sum(p1_proven_tested) / max(1, len(p1_proven_tested)), 4),
            "p1_prop_f1": round(sum(p1_prop_f1s) / len(p1_prop_f1s), 4) if p1_prop_f1s else None,
            "p1_kl": round(sum(p1_kls) / len(p1_kls), 5) if p1_kls else None,
            "p2_count": len(p2_rewards),
            "p2_reward": round(sum(p2_rewards) / max(1, len(p2_rewards)), 4) if p2_rewards else None,
            "p2_resolved": round(sum(p2_resolved) / max(1, len(p2_resolved)), 4) if p2_resolved else None,
            "elapsed_s": round(time.time() - t0, 1),
        }
        history.append(rec)
        print(json.dumps(rec), flush=True)

    def _safe_save_named(call_fn, label: str) -> str:
        try:
            return _rl_call_with_retry(call_fn, timeout=900.0, label=label).path
        except Exception as exc:
            m = re.search(r"(tinker://\S+)", str(exc))
            if "already exists" in str(exc).lower() and m:
                return m.group(1).rstrip(".,;\"'")
            raise

    sampler_path = _safe_save_named(
        lambda: tc.save_weights_for_sampler(name=f"{args.prefix}-sampler"),
        "rl_final_sampler",
    )
    state_path = _safe_save_named(
        lambda: tc.save_state(name=f"{args.prefix}-state"),
        "rl_final_state",
    )
    summary = {
        "ok": True,
        "prefix": args.prefix,
        "sampler_path": sampler_path,
        "state_path": state_path,
        "steps": args.steps,
        "curriculum": curriculum.summary(),
        "history_tail": history[-10:],
    }
    runs_dir = Path(".local/sourcemedic-v2-runs")
    runs_dir.mkdir(parents=True, exist_ok=True)
    (runs_dir / f"{args.prefix}.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dataset", required=True, type=Path, help="Path to train.jsonl from build_cluster_training_rows.py")
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--init-state", default=None, help="Tinker training state URI (Stage 1 / 1b SFT state)")
    ap.add_argument("--prefix", default="sourcemedic-v2-cluster-rl")
    ap.add_argument("--rank", type=int, default=32)
    ap.add_argument("--steps", type=int, default=20, help="Short final RL polish steps (default 20)")
    ap.add_argument("--batch-size", type=int, default=6)
    ap.add_argument("--group-size", type=int, default=4)
    ap.add_argument("--fixup-group-size", type=int, default=2)
    ap.add_argument("--lr", type=float, default=2e-5)
    ap.add_argument("--lr-schedule", default="cosine", choices=["constant", "cosine"], help="LR schedule across RL steps (default: cosine decay to 0.25*lr)")
    ap.add_argument("--prop-batch-fraction", type=float, default=0.35, help="Target fraction of prop-bearing clusters per no-repeat RL batch (0 disables stratification)")
    ap.add_argument("--loss-fn", default="importance_sampling", choices=["importance_sampling", "ppo", "cispo", "gspo"], help="Tinker RL loss function")
    ap.add_argument("--kl-coef", type=float, default=0.0, help="Per-token KL penalty coefficient against SFT reference policy (e.g. 0.04)")
    ap.add_argument("--ref-sampler", default=None, help="Optional frozen reference sampler URI for KL regularization (defaults to step-0 snapshot)")
    ap.add_argument("--no-repeat", action="store_true", help="Stream RL rows strictly without replacement (1.0 pass max, zero repeated prompts)")
    ap.add_argument("--fresh-optimizer", action="store_true", help="Load init-state weights with a fresh Adam optimizer instead of SFT optimizer moments")
    ap.add_argument("--save-every", type=int, default=0, help="Optional intermediate sampler+state checkpoint cadence (steps)")
    ap.add_argument("--allow-paid", action="store_true", help="Explicit opt-in required to use any non-:free Tinker model")
    ap.add_argument("--temperature", type=float, default=0.7)
    ap.add_argument("--effort", type=float, default=0.0)
    ap.add_argument("--hybrid-effort", action="store_true", help="Sample 50%% effort=0.5 CoT + 50%% effort=0.0 direct rollouts per batch")
    ap.add_argument("--fixup-effort", type=float, default=0.0)
    ap.add_argument("--max-prompt-tokens", type=int, default=9000)
    ap.add_argument("--max-tokens", type=int, default=3072)
    ap.add_argument("--rpc-workers", type=int, default=4)
    ap.add_argument("--seed", type=int, default=20261222)
    ap.add_argument("--enable-fixup", action="store_true", help="Run Pass-2 solver-feedback Fixup GRPO on weak Pass-1 units")
    ap.add_argument("--context-dropout", type=float, default=0.0, help="Stochastic upstream symbol/property hint dropout prob during RL rollouts")
    ap.add_argument("--soft-reward-weight", type=float, default=0.50, help="Weight of softIdentF1 vs strict identF1 in semantic reward blend")
    ap.add_argument("--exact-reward-weight", type=float, default=0.45, help="Weight of exact_match_rate in RL reward")
    ap.add_argument("--local-cov-weight", type=float, default=0.30, help="Weight of local/param rename_coverage in RL reward")
    ap.add_argument("--local-f1-weight", type=float, default=1.35, help="Weight of blended_local_f1 in RL reward (default: 1.35)")
    ap.add_argument("--prop-f1-weight", type=float, default=1.15, help="Weight of blended_prop_f1 in RL reward (default: 1.15)")
    ap.add_argument("--static-only", action="store_true", help="Disable Bubblewrap differential `tested` tier during scoring (faster)")
    ap.add_argument("--score-targets", action="store_true", help="Self-check 5-tier reward scorer on ground-truth targets (0 model calls)")
    ap.add_argument("--dry-run", action="store_true", help="Audit dataset & curriculum setup without network calls")
    ap.add_argument("--run", action="store_true", help="Launch live Tinker GRPO training")
    ap.add_argument("--limit", type=int, default=30)
    args = ap.parse_args()
    args.allow_tested = not args.static_only

    with args.dataset.open("r", encoding="utf-8") as fh_ds:
        rows = [json.loads(l) for l in fh_ds if l.strip()]
    if args.score_targets:
        rpc = get_rpc_pool(size=2)
        subset = rows[: args.limit]
        for idx, r in enumerate(subset):
            r.setdefault("id", f"{r['repo']}:{r['cluster_id']}:{idx}")
        curriculum = FrontierCurriculum(subset, base_weight=lambda _r: 1.0)
        rewards = []
        tier_totals: dict[str, int] = {}
        weak_total = 0
        for row in subset:
            sc = score_cluster_rollout(
                row["assistant_target"],
                row,
                rpc=rpc,
                allow_tested=args.allow_tested,
                soft_reward_weight=args.soft_reward_weight,
                exact_reward_weight=args.exact_reward_weight,
                local_cov_weight=args.local_cov_weight,
                local_f1_weight=args.local_f1_weight,
                prop_f1_weight=args.prop_f1_weight,
            )
            rewards.append(sc["reward"])
            weak_total += len(sc.get("weak_units") or [])
            for k, v in (sc.get("tiers") or {}).items():
                tier_totals[k] = tier_totals.get(k, 0) + v
            curriculum.update(row["id"], pass_rate=sc["proven_tested_frac"], sp_rate=sc["copy_rate"])
        print(json.dumps({
            "checked": len(rewards),
            "allow_tested": args.allow_tested,
            "tier_totals": tier_totals,
            "weak_units_needing_fixup": weak_total,
            "mean_target_reward": round(sum(rewards) / max(1, len(rewards)), 4),
            "min_target_reward": round(min(rewards), 4) if rewards else 0.0,
            "curriculum_summary": curriculum.summary(),
        }, indent=2))
        return

    if args.dry_run or not args.run:
        print(json.dumps({
            "mode": "dry_run",
            "dataset_rows": len(rows),
            "prefix": args.prefix,
            "init_state": args.init_state,
            "steps": args.steps,
            "batch_size": args.batch_size,
            "group_size": args.group_size,
            "enable_fixup": args.enable_fixup,
            "allow_tested": args.allow_tested,
            "effort": args.effort,
            "fixup_effort": args.fixup_effort,
        }, indent=2))
        return

    run_tinker_grpo(args, rows)


if __name__ == "__main__":
    main()
