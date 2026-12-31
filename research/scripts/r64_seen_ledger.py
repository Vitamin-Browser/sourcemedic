#!/usr/bin/env python3
"""Strict cross-wave zero-repeat ledger & held-out eval guard for Athelas Rank-64 waves.

Guarantees strictly <= 1.00x epoch across the entire Rank-64 lineage by tracking:
  1. Exact SHA-256 of normalized user prompt (`prompt_hashes`)
  2. Exact SHA-256 of normalized user prompt + canonical repo/asset key (`composite_hashes`)
  3. Canonical repo/asset/cluster/variant/task keys (`item_keys`) when metadata is present

Also enforces strict 0% contamination against all 4 held-out eval corpora:
  - `.local/sourcemedic-architect-v1/eval_architect.jsonl` (+ `.local/sourcemedic-architect-spas/eval/`)
  - `.local/bench-v2-corpus`
  - `.local/wide-bench-corpus`
  - `.local/benchmark-corpus-v10`

Reusable Python API:
  - `load_ledger(path=DEFAULT_LEDGER_PATH)`
  - `save_ledger(ledger, path=DEFAULT_LEDGER_PATH)`
  - `load_eval_forbidden(repo_root=REPO_ROOT)`
  - `filter_unseen(rows, ledger, eval_forbidden=None, *, return_stats=False)`
  - `record_seen(rows, ledger, *, wave="unspecified", source_file="")`

CLI modes:
  - `python3 research/scripts/r64_seen_ledger.py init`
  - `python3 research/scripts/r64_seen_ledger.py stats`
  - `python3 research/scripts/r64_seen_ledger.py audit <file1.jsonl> [file2.jsonl ...] [--fail-on-overlap]`
  - `python3 research/scripts/r64_seen_ledger.py record --wave <wave_name> <file1.jsonl> [...]`
"""
from __future__ import annotations

import argparse
from collections import Counter
import datetime as dt
import glob
import hashlib
import json
from pathlib import Path
import re
import sys
from typing import Any, Iterable

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_LEDGER_PATH = REPO_ROOT / ".local" / "seen_r64_ledger.json"
BLIND_LOCKBOX_FORBIDDEN_PATH = REPO_ROOT / "research" / "benchmarks" / "blind_lockbox_v1_forbidden.json"
SCHEMA_VERSION = "sourcemedic.r64_seen_ledger.v1"

# Default Rank-64 wave directories on disk (ingested by `init`)
DEFAULT_R64_WAVE_GLOBS: tuple[str, ...] = (
    ".local/sourcemedic-v29*/*.jsonl",
    ".local/sourcemedic-v30-r64*/*.jsonl",
    ".local/sourcemedic-v31-r64*/*.jsonl",
    ".local/sourcemedic-v31b-r64*/*.jsonl",
    ".local/sourcemedic-v32-r64*/*.jsonl",
)

# Additional early Rank-64 lineage files (v29d..v29h) outside the v29..v32 directories
DEFAULT_R64_LINEAGE_EXTRA_FILES: tuple[tuple[str, str], ...] = (
    ("v29d-r64-dual-merge", ".local/sourcemedic-v26-dual-merge/train.jsonl"),
    ("v29d-r64-dual-merge", ".local/sourcemedic-v26-dual-merge/dev.jsonl"),
    ("v29e-r64-multimod-rl", ".local/sourcemedic-architect-v1/train_rl_wave24_multimod.jsonl"),
    ("v29f-r64-split-rl", ".local/sourcemedic-architect-v1/train_rl_v29f_fresh.jsonl"),
    ("v29g-r64-split-rl", ".local/sourcemedic-architect-v1/train_rl_v29g_unused.jsonl"),
    ("v29h-r64-split-rl", ".local/sourcemedic-architect-v1/train_rl_v29h_unused.jsonl"),
)

# Extra known held-out repo aliases (mirrors build_oss_v5_clusters.py FORBIDDEN_REPOS)
STATIC_EVAL_FORBIDDEN: frozenset[str] = frozenset({
    "docmost", "docmost__docmost",
    "svg-path-editor", "yqnn__svg-path-editor",
    "telegram-tt", "ajaxy__telegram-tt",
    "chartdb", "chartdb__chartdb",
    "gramps-web",
    "immer", "immerjs__immer",
    "lemmy-ui", "lemmynet__lemmy-ui",
    "dashy", "lissy93__dashy",
    "uptime-kuma", "louislam__uptime-kuma",
    "nerimity", "nerimity-web", "nerimity__nerimity-web",
    "pinafore", "nolanlawson__pinafore",
    "opensheetmusicdisplay", "opensheetmusicdisplay__opensheetmusicdisplay",
    "photoview", "photoview__photoview",
    "redoc",
    "wealthfolio", "wealthfolio__wealthfolio",
    "b2-jsx-incident-triage", "b2-ledger-reconciler",
    "b2-svg-dag-editor", "b2-synth-sequencer",
    "dev-flight-dispatch", "dev-marina-berths", "dev-microgrid-inverter",
    "dev-podcast-chapters", "dev-spectroscopy-peaks", "dev-warehouse-slotting",
    "v2-analytics-api-latency", "v2-canvas-circuit-bench", "v2-kanban-release-train",
    "v2-scheduler-nurse-shifts", "v2-table-pharmacy-dispensary", "v2-wizard-cloud-sizing",
})

_PREFIX_RE = re.compile(r"^(?:npm__|spa__|oss__|webapp__|w\d+(?:app|spa|arch)__|v\d+app__|oss-|lockbox__|lb-)", re.I)
_VARIANT_TAIL_RE = re.compile(
    r"(?:--|\.)(?:esbuild|terser|webpack|rollup|vite|closure|swc|babel|obf|js[-_]confuser|iife|esm|cjs|min|bundle|compiled|minified|obfuscated).*$",
    re.I,
)
_TRAILING_NUM_RE = re.compile(r"-\d+$")
_GENERIC_STEMS: frozenset[str] = frozenset({
    "app", "api", "audio", "bundle", "cables", "checkout", "chunk", "components",
    "dist", "entry", "floor", "index", "kds", "lib", "live", "main", "manifest",
    "planner", "qualification", "rack", "shared", "src", "state", "styles",
    "timetables", "utils", "vendor",
})


def normalize_user_prompt(text: str) -> str:
    """Deterministic whitespace normalization for exact user prompt hashing."""
    s = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    lines = [ln.rstrip() for ln in s.split("\n")]
    return "\n".join(lines).strip()


def _message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if item.get("type") == "text" or "text" in item:
                    parts.append(str(item.get("text") or ""))
        return "\n".join(parts)
    return str(content or "")


def extract_user_prompt(row: dict[str, Any]) -> str:
    """Extract the normalized user prompt string from SFT, Architect RL, or Cluster RL rows."""
    msgs = row.get("prompt_messages") or row.get("messages") or []
    if isinstance(msgs, list):
        for msg in reversed(msgs):
            if isinstance(msg, dict) and msg.get("role") == "user":
                txt = _message_text(msg.get("content"))
                if txt:
                    return normalize_user_prompt(txt)
    if row.get("prompt"):
        return normalize_user_prompt(str(row["prompt"]))
    return ""


def canonical_repo_token(raw: str) -> str:
    """Normalize a repo/asset/slug token for consistent comparison across waves."""
    s = str(raw or "").strip().lower()
    if not s:
        return ""
    s = s.replace("\\", "/")
    if "/" in s and not s.startswith("@"):
        # Strip path prefixes like `dist/repo/file.js` -> keep repo if obvious, else basename
        parts = [p for p in s.split("/") if p]
        if len(parts) >= 2 and parts[0] in ("dist", "src", "variants"):
            s = parts[1]
        else:
            s = parts[-1]
    s = re.sub(r"\.(?:m?js|cjs|ts|tsx|jsx|json|map)$", "", s)
    s = _PREFIX_RE.sub("", s)
    s = _VARIANT_TAIL_RE.sub("", s)
    s = s.replace("@", "").replace("/", "__")
    s = re.sub(r"[^a-z0-9._-]+", "-", s).strip("-._")
    return s


def _normalize_repo_url(raw: str) -> str:
    """Normalize a GitHub/git URL for exact comparison (lowercase, no scheme/.git/trailing slash)."""
    s = str(raw or "").strip().lower()
    if not s:
        return ""
    s = re.sub(r"^https?://", "", s)
    s = re.sub(r"^git@", "", s).replace("github.com:", "github.com/")
    s = re.sub(r"^www\.", "", s)
    s = s.rstrip("/")
    if s.endswith(".git"):
        s = s[:-4]
    return s


def _github_repo_from_url(raw: str) -> str:
    """Extract `owner/repo` from a GitHub URL if present."""
    norm = _normalize_repo_url(raw)
    m = re.match(r"^github\.com/([^/]+/[^/]+?)(?:/.*)?$", norm)
    return m.group(1) if m else ""


def _expand_token_variants(raw: str) -> set[str]:
    """Generate canonical variants (with/without owner prefix, __ vs -) for repo matching."""
    out: set[str] = set()
    s = str(raw or "").strip().lower()
    if not s:
        return out
    gh_repo = _github_repo_from_url(s)
    if gh_repo:
        s = gh_repo
    out.add(s)
    if "/" in s and not s.startswith("@"):
        parts = [p for p in s.replace("\\", "/").split("/") if p]
        if len(parts) == 2 and parts[0] not in ("dist", "src", "variants"):
            owner, repo = parts
            out.add(f"{owner}/{repo}")
            out.add(f"{owner}__{repo}")
            out.add(f"{owner}-{repo}")
            out.add(repo)
    c = canonical_repo_token(s)
    if c:
        out.add(c)
        out.add(c.replace("__", "-"))
        out.add(c.replace("_", "-"))
        if "__" in c:
            tail = c.split("__")[-1].strip("-._")
            if tail:
                out.add(tail)
                out.add(tail.replace("_", "-"))
        stripped_num = _TRAILING_NUM_RE.sub("", c)
        if stripped_num and len(stripped_num) >= 4:
            out.add(stripped_num)
    return {t for t in out if t and t not in _GENERIC_STEMS}


def extract_repo_asset_key(row: dict[str, Any]) -> str:
    """Return a canonical `repo|asset|cluster_id|variant|task` key when metadata is present."""
    repo = str(row.get("repo") or "").strip().lower()
    asset = str(row.get("asset") or row.get("filename") or row.get("bundle_stem") or "").strip().lower()
    cluster_id = str(row.get("cluster_id") or "").strip().lower()
    variant = str(row.get("compiler_variant") or row.get("profile") or row.get("variant") or "").strip().lower()
    task = str(row.get("task") or "").strip().lower()
    if not any((repo, asset, cluster_id, variant, task)):
        return ""
    return f"{repo}|{asset}|{cluster_id}|{variant}|{task}"


def compute_prompt_hash(row: dict[str, Any]) -> str:
    """Exact SHA-256 hex digest of the normalized user prompt."""
    prompt = extract_user_prompt(row)
    return hashlib.sha256(prompt.encode("utf-8", errors="replace")).hexdigest()


def compute_composite_hash(row: dict[str, Any]) -> str:
    """Exact SHA-256 hex digest of normalized user prompt + canonical repo/asset key."""
    prompt = extract_user_prompt(row)
    ra_key = extract_repo_asset_key(row)
    payload = f"{prompt}\n@@repo_asset={ra_key}"
    return hashlib.sha256(payload.encode("utf-8", errors="replace")).hexdigest()


def empty_ledger() -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "updated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "prompt_hashes": {},
        "composite_hashes": {},
        "item_keys": {},
        "ingested_sources": [],
    }


def load_ledger(path: Path | str = DEFAULT_LEDGER_PATH) -> dict[str, Any]:
    """Load `.local/seen_r64_ledger.json`, returning an empty ledger if it does not exist."""
    p = Path(path)
    if not p.exists():
        return empty_ledger()
    data = json.loads(p.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Invalid ledger format in {p}")
    data.setdefault("schema_version", SCHEMA_VERSION)
    data.setdefault("prompt_hashes", {})
    data.setdefault("composite_hashes", {})
    data.setdefault("item_keys", {})
    data.setdefault("ingested_sources", [])
    return data


def save_ledger(ledger: dict[str, Any], path: Path | str = DEFAULT_LEDGER_PATH) -> None:
    """Atomically write the ledger JSON to disk."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    ledger["schema_version"] = SCHEMA_VERSION
    ledger["updated_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(ledger, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(p)


def load_eval_forbidden(
    repo_root: Path | str = REPO_ROOT,
    *,
    include_blind_lockbox: bool = True,
    blind_lockbox_forbidden_path: Path | str | None = None,
) -> dict[str, Any]:
    """Collect forbidden repo/slug tokens, URLs, and exact hashes from ALL held-out eval corpora + Blind Lockbox."""
    root = Path(repo_root)
    exact_tokens: set[str] = set()
    substring_tokens: set[str] = set()
    eval_prompt_hashes: set[str] = set()
    eval_composite_hashes: set[str] = set()
    eval_urls: set[str] = set()

    def _add_token(raw: str) -> None:
        for tok in _expand_token_variants(raw):
            exact_tokens.add(tok)
            if len(tok) >= 5:
                substring_tokens.add(tok)

    def _add_url(raw: str) -> None:
        norm = _normalize_repo_url(raw)
        if norm:
            eval_urls.add(norm)
        gh = _github_repo_from_url(raw)
        if gh:
            _add_token(gh)

    for s in STATIC_EVAL_FORBIDDEN:
        _add_token(s)

    # 1. Architect held-out eval (`eval_architect.jsonl` + `architect-spas/eval/`)
    eval_arch = root / ".local" / "sourcemedic-architect-v1" / "eval_architect.jsonl"
    if eval_arch.exists():
        with eval_arch.open("r", encoding="utf-8") as fh:
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                ph = compute_prompt_hash(r)
                if ph:
                    eval_prompt_hashes.add(ph)
                if r.get("repo"):
                    _add_token(str(r["repo"]))
                fn = str(r.get("filename") or "")
                # e.g. `dist/dexie/bundle.js` -> extract directory repo token
                parts = [x for x in fn.replace("\\", "/").split("/") if x]
                if len(parts) >= 2 and parts[0] == "dist":
                    _add_token(parts[1])

    eval_spas_dir = root / ".local" / "sourcemedic-architect-spas" / "eval"
    if eval_spas_dir.exists():
        for ch in eval_spas_dir.iterdir():
            if ch.is_dir():
                _add_token(ch.name)
                _add_token(f"spa__{ch.name}")

    # 2. Bench-v2, Wide Bench, Chrome v0 corpora
    for rel_dir in (
        ".local/bench-v2-corpus",
        ".local/wide-bench-corpus",
        ".local/benchmark-corpus-v10",
    ):
        bdir = root / rel_dir
        if not bdir.exists():
            continue
        man_path = bdir / "manifest.json"
        if man_path.exists():
            try:
                man = json.loads(man_path.read_text(encoding="utf-8"))
            except Exception:
                man = {}
            for s in man.get("forbidden_train_repos") or []:
                _add_token(str(s))
            for app in man.get("apps") or []:
                if isinstance(app, dict):
                    for k in ("id", "domain", "repo", "sourceRepo", "slug"):
                        if app.get(k):
                            _add_token(str(app[k]))
            for case in man.get("cases") or []:
                if isinstance(case, dict):
                    for k in ("family", "domain", "sourceRepo", "repo", "slug", "id"):
                        if case.get(k):
                            _add_token(str(case[k]))
        for sub_name in ("grader", "_js_sources"):
            sub = bdir / sub_name
            if sub.exists():
                for ch in sub.iterdir():
                    if ch.is_dir():
                        _add_token(ch.name)

    # 3. Permanent Blind Lockbox Contamination Guard (tracked JSON + local corpus if present)
    if include_blind_lockbox:
        lb_forb_path = (
            Path(blind_lockbox_forbidden_path)
            if blind_lockbox_forbidden_path is not None
            else (root / "research" / "benchmarks" / "blind_lockbox_v1_forbidden.json")
        )
        if lb_forb_path.is_file():
            try:
                lb_data = json.loads(lb_forb_path.read_text(encoding="utf-8"))
            except Exception:
                lb_data = {}
            for tok in lb_data.get("repo_tokens") or []:
                _add_token(str(tok))
            for u in lb_data.get("repo_urls") or []:
                _add_url(str(u))
            for rec in lb_data.get("repos") or []:
                if isinstance(rec, dict):
                    for k in ("full_name", "slug", "repo_name", "case_id"):
                        if rec.get(k):
                            _add_token(str(rec[k]))
                    if rec.get("url"):
                        _add_url(str(rec["url"]))
            for ph in lb_data.get("prompt_hashes") or []:
                if ph:
                    eval_prompt_hashes.add(str(ph))
            for ch in lb_data.get("composite_hashes") or []:
                if ch:
                    eval_composite_hashes.add(str(ch))

        # Defense-in-depth: also read local blind-lockbox-v1 artifacts if present
        lb_local_arch = root / ".local" / "blind-lockbox-v1" / "blind_lockbox_arch.jsonl"
        if lb_local_arch.is_file():
            with lb_local_arch.open("r", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    ph = compute_prompt_hash(r)
                    ch = compute_composite_hash(r)
                    if ph:
                        eval_prompt_hashes.add(ph)
                    if ch:
                        eval_composite_hashes.add(ch)
                    for k in ("repo", "source_repo"):
                        if r.get(k):
                            _add_token(str(r[k]))
                    if r.get("repo_url"):
                        _add_url(str(r["repo_url"]))

        lb_local_deobf_man = root / ".local" / "blind-lockbox-v1" / "deobf-corpus" / "manifest.json"
        if lb_local_deobf_man.is_file():
            try:
                dman = json.loads(lb_local_deobf_man.read_text(encoding="utf-8"))
                for s in dman.get("forbidden_train_repos") or []:
                    _add_token(str(s))
                for c in dman.get("cases") or []:
                    if isinstance(c, dict):
                        for k in ("sourceRepo", "family", "domain", "id"):
                            if c.get(k):
                                _add_token(str(c[k]))
                        if c.get("repoUrl"):
                            _add_url(str(c["repoUrl"]))
            except Exception:
                pass

    return {
        "exact_tokens": frozenset(exact_tokens),
        "substring_tokens": frozenset(substring_tokens),
        "eval_prompt_hashes": frozenset(eval_prompt_hashes),
        "eval_composite_hashes": frozenset(eval_composite_hashes),
        "eval_urls": frozenset(eval_urls),
    }


def is_eval_contaminated(row: dict[str, Any], eval_forbidden: dict[str, Any] | Iterable[str] | None) -> tuple[bool, str]:
    """Return `(True, reason)` if `row` overlaps any held-out eval corpus or Blind Lockbox."""
    if eval_forbidden is None:
        return False, ""

    if isinstance(eval_forbidden, dict):
        exact_tokens = eval_forbidden.get("exact_tokens") or set()
        substring_tokens = eval_forbidden.get("substring_tokens") or set()
        eval_prompt_hashes = eval_forbidden.get("eval_prompt_hashes") or set()
        eval_composite_hashes = eval_forbidden.get("eval_composite_hashes") or set()
        eval_urls = eval_forbidden.get("eval_urls") or set()
    else:
        exact_tokens = set()
        substring_tokens = set()
        for raw in eval_forbidden:
            for tok in _expand_token_variants(str(raw)):
                exact_tokens.add(tok)
                if len(tok) >= 5:
                    substring_tokens.add(tok)
        eval_prompt_hashes = set()
        eval_composite_hashes = set()
        eval_urls = set()

    ph = compute_prompt_hash(row)
    if ph in eval_prompt_hashes:
        return True, f"eval_prompt_hash:{ph[:12]}"

    ch = compute_composite_hash(row)
    if ch in eval_composite_hashes:
        return True, f"eval_composite_hash:{ch[:12]}"

    # Check URL fields explicitly against forbidden repo URLs
    fields_to_check: list[tuple[str, str]] = []
    for k in ("repo_url", "repoUrl", "url", "source_url", "github_url", "homepage"):
        if row.get(k):
            raw_u = str(row[k])
            norm_u = _normalize_repo_url(raw_u)
            if norm_u and norm_u in eval_urls:
                return True, f"eval_url:{k}={norm_u}"
            gh = _github_repo_from_url(raw_u)
            if gh:
                fields_to_check.append((k, gh))

    # Check repo / asset / bundle_stem / filename metadata
    for k in ("repo", "source_repo", "sourceRepo", "slug"):
        if row.get(k):
            fields_to_check.append((k, str(row[k])))
    for k in ("asset", "bundle_stem"):
        if row.get(k):
            v = str(row[k])
            if canonical_repo_token(v) not in _GENERIC_STEMS:
                fields_to_check.append((k, v))
    if row.get("filename"):
        parts = [x for x in str(row["filename"]).replace("\\", "/").split("/") if x]
        if len(parts) >= 2 and parts[0] == "dist":
            fields_to_check.append(("filename_dir", parts[1]))

    for field, raw_val in fields_to_check:
        variants = _expand_token_variants(raw_val)
        for v in variants:
            if v in exact_tokens:
                return True, f"eval_exact:{field}={v}"
        norm_val = canonical_repo_token(raw_val).replace("__", "-").replace("_", "-")
        if norm_val and len(norm_val) >= 5:
            for sub in substring_tokens:
                # Match on whole-token or delimiter boundary to avoid spurious partial hits
                if norm_val == sub:
                    return True, f"eval_sub:{field}={sub}"
                if f"-{sub}-" in f"-{norm_val}-" or f"__{sub}__" in f"__{raw_val.lower()}__":
                    return True, f"eval_boundary:{field}={sub}"
    return False, ""


def is_row_seen(row: dict[str, Any], ledger: dict[str, Any]) -> tuple[bool, str]:
    """Check whether `row` was already seen in `ledger` via prompt hash, composite hash, or item key."""
    ph = compute_prompt_hash(row)
    p_hashes = ledger.get("prompt_hashes") or {}
    if ph in p_hashes:
        return True, f"prompt_hash:{p_hashes[ph]}"

    ch = compute_composite_hash(row)
    c_hashes = ledger.get("composite_hashes") or {}
    if ch in c_hashes:
        return True, f"composite_hash:{c_hashes[ch]}"

    ra_key = extract_repo_asset_key(row)
    i_keys = ledger.get("item_keys") or {}
    # Only check item_key when it uniquely identifies an item (has repo AND (cluster_id or task or asset))
    if ra_key and ra_key in i_keys:
        return True, f"item_key:{i_keys[ra_key]}"

    return False, ""


def filter_unseen(
    rows: Iterable[dict[str, Any]],
    ledger: dict[str, Any],
    eval_forbidden: dict[str, Any] | Iterable[str] | None = None,
    *,
    return_stats: bool = False,
) -> list[dict[str, Any]] | tuple[list[dict[str, Any]], dict[str, Any]]:
    """Filter `rows` to strictly unseen, zero-eval-contamination, within-batch-deduped rows.

    Args:
        rows: Iterable of row dicts (SFT, Architect RL, or Cluster RL format).
        ledger: Ledger dict returned by `load_ledger()`.
        eval_forbidden: Forbidden spec from `load_eval_forbidden()` or iterable of repo strings.
            If `None`, automatically loads all 4 held-out eval corpora.
        return_stats: If True, returns `(kept_rows, stats_dict)`; otherwise returns `kept_rows`.
    """
    if eval_forbidden is None:
        eval_forbidden = load_eval_forbidden()

    kept: list[dict[str, Any]] = []
    batch_prompt_hashes: set[str] = set()
    batch_item_keys: set[str] = set()
    overlap_waves: Counter[str] = Counter()
    eval_reasons: Counter[str] = Counter()

    total = 0
    empty_prompt = 0
    seen_in_ledger = 0
    eval_contaminated = 0
    within_batch_dupes = 0

    for row in rows:
        total += 1
        prompt = extract_user_prompt(row)
        if not prompt:
            empty_prompt += 1
            continue

        ev_hit, ev_reason = is_eval_contaminated(row, eval_forbidden)
        if ev_hit:
            eval_contaminated += 1
            eval_reasons[ev_reason] += 1
            continue

        seen_hit, seen_reason = is_row_seen(row, ledger)
        if seen_hit:
            seen_in_ledger += 1
            wave_name = seen_reason.split(":", 1)[1] if ":" in seen_reason else seen_reason
            overlap_waves[wave_name] += 1
            continue

        ph = compute_prompt_hash(row)
        ra_key = extract_repo_asset_key(row)
        has_unique_item_key = bool(row.get("repo") and (row.get("cluster_id") or row.get("task")))

        if ph in batch_prompt_hashes or (has_unique_item_key and ra_key in batch_item_keys):
            within_batch_dupes += 1
            continue

        batch_prompt_hashes.add(ph)
        if has_unique_item_key:
            batch_item_keys.add(ra_key)
        kept.append(row)

    stats = {
        "total": total,
        "kept": len(kept),
        "empty_prompt": empty_prompt,
        "eval_contaminated": eval_contaminated,
        "seen_in_ledger": seen_in_ledger,
        "within_batch_dupes": within_batch_dupes,
        "overlap_waves": dict(overlap_waves.most_common()),
        "eval_reasons_top": dict(eval_reasons.most_common(10)),
    }
    if return_stats:
        return kept, stats
    return kept


def record_seen(
    rows: Iterable[dict[str, Any]],
    ledger: dict[str, Any],
    *,
    wave: str = "unspecified",
    source_file: str = "",
) -> dict[str, int]:
    """Record every row's prompt hash, composite hash, and unique item key into `ledger` in-place."""
    p_hashes: dict[str, str] = ledger.setdefault("prompt_hashes", {})
    c_hashes: dict[str, str] = ledger.setdefault("composite_hashes", {})
    i_keys: dict[str, str] = ledger.setdefault("item_keys", {})

    total_rows = 0
    added_p = 0
    added_c = 0
    added_i = 0

    for row in rows:
        prompt = extract_user_prompt(row)
        if not prompt:
            continue
        total_rows += 1
        ph = compute_prompt_hash(row)
        if ph not in p_hashes:
            p_hashes[ph] = wave
            added_p += 1
        ch = compute_composite_hash(row)
        if ch not in c_hashes:
            c_hashes[ch] = wave
            added_c += 1
        # Only record item_key when it unambiguously specifies a single cluster or architect task
        if row.get("repo") and (row.get("cluster_id") or row.get("task")):
            ra_key = extract_repo_asset_key(row)
            if ra_key and ra_key not in i_keys:
                i_keys[ra_key] = wave
                added_i += 1

    sources: list[dict[str, Any]] = ledger.setdefault("ingested_sources", [])
    sources.append({
        "wave": wave,
        "source_file": source_file,
        "rows": total_rows,
        "added_prompt_hashes": added_p,
        "added_composite_hashes": added_c,
        "added_item_keys": added_i,
        "recorded_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    })
    return {
        "total_rows": total_rows,
        "added_prompt_hashes": added_p,
        "added_composite_hashes": added_c,
        "added_item_keys": added_i,
    }


def _iter_jsonl(path: Path) -> Iterable[dict[str, Any]]:
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                yield json.loads(line)


def _wave_name_from_path(p: Path) -> str:
    parent = p.parent.name
    if parent.startswith("sourcemedic-"):
        return parent[len("sourcemedic-"):]
    return parent


def init_ledger_from_disk(
    repo_root: Path = REPO_ROOT,
    *,
    include_v29_lineage: bool = True,
) -> dict[str, Any]:
    """Initialize a fresh Rank-64 ledger by ingesting all prior Rank-64 waves on disk."""
    ledger = empty_ledger()
    seen_files: set[Path] = set()

    for pat in DEFAULT_R64_WAVE_GLOBS:
        for match in sorted(glob.glob(str(repo_root / pat))):
            fp = Path(match).resolve()
            if fp in seen_files or not fp.is_file():
                continue
            seen_files.add(fp)
            rel = str(fp.relative_to(repo_root))
            wave = _wave_name_from_path(fp)
            record_seen(_iter_jsonl(fp), ledger, wave=wave, source_file=rel)

    if include_v29_lineage:
        for wave, rel in DEFAULT_R64_LINEAGE_EXTRA_FILES:
            fp = (repo_root / rel).resolve()
            if fp in seen_files or not fp.is_file():
                continue
            seen_files.add(fp)
            record_seen(_iter_jsonl(fp), ledger, wave=wave, source_file=rel)

    return ledger


def _cmd_init(args: argparse.Namespace) -> int:
    ledger = init_ledger_from_disk(
        REPO_ROOT,
        include_v29_lineage=not args.strict_globs_only,
    )
    save_ledger(ledger, args.ledger)
    by_wave = Counter(ledger["prompt_hashes"].values())
    print(json.dumps({
        "event": "ledger_initialized",
        "ledger_path": str(args.ledger),
        "unique_prompt_hashes": len(ledger["prompt_hashes"]),
        "unique_composite_hashes": len(ledger["composite_hashes"]),
        "unique_item_keys": len(ledger["item_keys"]),
        "sources_count": len(ledger["ingested_sources"]),
        "first_seen_by_wave": dict(by_wave.most_common()),
    }, indent=2))
    return 0


def _cmd_stats(args: argparse.Namespace) -> int:
    ledger = load_ledger(args.ledger)
    by_wave = Counter(ledger["prompt_hashes"].values())
    print(json.dumps({
        "ledger_path": str(args.ledger),
        "schema_version": ledger.get("schema_version"),
        "updated_at": ledger.get("updated_at"),
        "unique_prompt_hashes": len(ledger["prompt_hashes"]),
        "unique_composite_hashes": len(ledger["composite_hashes"]),
        "unique_item_keys": len(ledger["item_keys"]),
        "ingested_sources": len(ledger["ingested_sources"]),
        "first_seen_by_wave": dict(by_wave.most_common()),
    }, indent=2))
    return 0


def _cmd_audit(args: argparse.Namespace) -> int:
    ledger = load_ledger(args.ledger)
    eval_forbidden = load_eval_forbidden(
        REPO_ROOT,
        include_blind_lockbox=not getattr(args, "exclude_blind_lockbox", False),
    )
    any_fail = False
    reports = []
    for fpath_str in args.files:
        fp = Path(fpath_str)
        if not fp.exists():
            print(f"ERROR: file not found: {fp}", file=sys.stderr)
            return 2
        kept, stats = filter_unseen(_iter_jsonl(fp), ledger, eval_forbidden, return_stats=True)
        clean = (stats["eval_contaminated"] == 0 and stats["seen_in_ledger"] == 0 and stats["within_batch_dupes"] == 0)
        if not clean:
            any_fail = True
        reports.append({
            "file": str(fp),
            "zero_repeat_and_eval_clean": clean,
            **stats,
        })
    print(json.dumps({"ledger_path": str(args.ledger), "reports": reports}, indent=2))
    if args.fail_on_overlap and any_fail:
        return 1
    return 0


def _cmd_record(args: argparse.Namespace) -> int:
    ledger = load_ledger(args.ledger)
    results = []
    for fpath_str in args.files:
        fp = Path(fpath_str)
        if not fp.exists():
            print(f"ERROR: file not found: {fp}", file=sys.stderr)
            return 2
        try:
            rel = str(fp.resolve().relative_to(REPO_ROOT))
        except Exception:
            rel = str(fp)
        st = record_seen(_iter_jsonl(fp), ledger, wave=args.wave, source_file=rel)
        results.append({"file": rel, **st})
    save_ledger(ledger, args.ledger)
    print(json.dumps({
        "event": "ledger_recorded",
        "ledger_path": str(args.ledger),
        "wave": args.wave,
        "unique_prompt_hashes": len(ledger["prompt_hashes"]),
        "unique_composite_hashes": len(ledger["composite_hashes"]),
        "files": results,
    }, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER_PATH, help="Path to seen_r64_ledger.json")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="Initialize ledger from all prior Rank-64 waves on disk")
    p_init.add_argument("--strict-globs-only", action="store_true", help="Only scan sourcemedic-v29..v32 directories (skip v29d..v29h lineage files)")
    p_init.set_defaults(func=_cmd_init)

    p_stats = sub.add_parser("stats", help="Print ledger statistics")
    p_stats.set_defaults(func=_cmd_stats)

    p_audit = sub.add_parser("audit", help="Audit JSONL files against ledger + all held-out eval corpora + Blind Lockbox")
    p_audit.add_argument("files", nargs="+", help="JSONL files to audit")
    p_audit.add_argument("--fail-on-overlap", action="store_true", help="Exit 1 if any seen/eval/dupe rows exist")
    p_audit.add_argument(
        "--exclude-blind-lockbox",
        action="store_true",
        help="Exclude blind_lockbox_v1_forbidden.json (ONLY for auditing the lockbox itself against prior waves/evals)",
    )
    p_audit.set_defaults(func=_cmd_audit)

    p_rec = sub.add_parser("record", help="Record newly trained JSONL files into the ledger")
    p_rec.add_argument("--wave", required=True, help="Wave name (e.g. v32b-r64-fresh-rl)")
    p_rec.add_argument("files", nargs="+", help="JSONL files to record")
    p_rec.set_defaults(func=_cmd_record)

    args = ap.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
