#!/usr/bin/env bash
# Aggregate-only Blind Lockbox v1 evaluation wrapper (Anti-Overfitting Safeguard #2).
#
# Prints ONLY aggregate scalar metrics — NEVER dumps per-asset or per-repo failure
# diagnostics, per-case error strings, or raw model outputs:
#   - Deobf:     vF1, soft_vF1, renameCoverage, propF1, STRICT, collisions
#   - Architect: mean_reward, valid_rate, path_f1, ari
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

MODE="both" # deobf | arch | both
SM_URL="http://127.0.0.1:47823"
CHECKPOINT=""
MODEL=""
DETERMINISTIC_ONLY=0
CONCURRENCY=3
TIMEOUT_S=300
DRY_RUN=0
DEOBF_CORPUS="${REPO_ROOT}/.local/blind-lockbox-v1/deobf-corpus"
ARCH_JSONL="${REPO_ROOT}/.local/blind-lockbox-v1/blind_lockbox_arch.jsonl"
OUT_DIR=""

usage() {
  cat <<'EOF'
Usage: research/scripts/eval_blind_lockbox.sh [options]

Aggregate-only Blind Lockbox v1 evaluator (suppresses ALL per-asset diagnostics).

Options:
  --mode <deobf|arch|both>    Which lockbox suite(s) to evaluate (default: both)
  --sm-url <url>              SourceMedic service URL for Deobf (default: http://127.0.0.1:47823)
  --checkpoint <uri>          Tinker sampler checkpoint URI for Architect eval
  --model <model>             Base model name for Architect eval
  --deterministic-only        Run deterministic Architect baseline (no LLM sampling)
  --concurrency <n>           Deobf concurrency (default: 3)
  --timeout-s <n>             Per-asset timeout in seconds (default: 300)
  --deobf-corpus <dir>        Override Deobf corpus directory
  --arch-jsonl <path>         Override Architect JSONL path
  --out-dir <dir>             Save aggregate-only JSON report to this directory
  --dry-run                   Validate Lockbox corpora & print aggregate inventory only
  -h, --help                  Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --sm-url) SM_URL="$2"; shift 2 ;;
    --checkpoint) CHECKPOINT="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --deterministic-only) DETERMINISTIC_ONLY=1; shift ;;
    --concurrency) CONCURRENCY="$2"; shift 2 ;;
    --timeout-s) TIMEOUT_S="$2"; shift 2 ;;
    --deobf-corpus) DEOBF_CORPUS="$2"; shift 2 ;;
    --arch-jsonl) ARCH_JSONL="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

TMP_RUN_DIR="$(mktemp -d /tmp/blind-lockbox-eval.XXXXXX)"
cleanup() { rm -rf "${TMP_RUN_DIR}"; }
trap cleanup EXIT

if [[ "${DRY_RUN}" -eq 1 ]]; then
  python3 - "${DEOBF_CORPUS}" "${ARCH_JSONL}" "${MODE}" <<'PY'
import json, sys
from pathlib import Path

deobf_dir = Path(sys.argv[1])
arch_path = Path(sys.argv[2])
mode = sys.argv[3]
out = {"lockbox": "blind-lockbox-v1", "dry_run": True}

if mode in ("deobf", "both"):
    man = json.loads((deobf_dir / "manifest.json").read_text(encoding="utf-8"))
    wide_ids = set((man.get("slices") or {}).get("wideIds") or [])
    cases = [c for c in (man.get("cases") or []) if c.get("id") in wide_ids]
    missing = 0
    for c in cases:
        for asset in c.get("assets") or []:
            in_f = deobf_dir / "inputs" / c["id"] / asset
            or_f = deobf_dir / "grader" / c["family"] / c["profile"] / f"{asset}.oracle.json"
            if not (in_f.is_file() and or_f.is_file()):
                missing += 1
    out["deobf"] = {
        "assets": len(cases),
        "missing_files": missing,
        "ready": len(cases) == 30 and missing == 0,
    }

if mode in ("arch", "both"):
    rows = [json.loads(ln) for ln in arch_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    out["architect"] = {
        "n": len(rows),
        "ready": len(rows) == 40,
    }

print(json.dumps(out, indent=2))
if (mode in ("deobf", "both") and not out["deobf"]["ready"]) or (mode in ("arch", "both") and not out["architect"]["ready"]):
    sys.exit(1)
PY
  exit 0
fi

DEOBF_SUMMARY_PATH=""
ARCH_SUMMARY_PATH=""

if [[ "${MODE}" == "deobf" || "${MODE}" == "both" ]]; then
  DEOBF_TMP="${TMP_RUN_DIR}/deobf"
  mkdir -p "${DEOBF_TMP}"
  # Suppress ALL per-asset stdout/stderr diagnostics; read ONLY summary.json
  node "${REPO_ROOT}/benchmarks/wide_bench/run.mjs" \
    --corpus "${DEOBF_CORPUS}" \
    --slice wide \
    --harnesses sourcemedic \
    --sm-url "${SM_URL}" \
    --concurrency "${CONCURRENCY}" \
    --timeout-s "${TIMEOUT_S}" \
    --out "${DEOBF_TMP}" >/dev/null 2>&1
  # Immediately purge per-asset files so diagnostics cannot leak
  rm -f "${DEOBF_TMP}/results.jsonl" "${DEOBF_TMP}/rows.jsonl"
  DEOBF_SUMMARY_PATH="${DEOBF_TMP}/summary.json"
fi

if [[ "${MODE}" == "arch" || "${MODE}" == "both" ]]; then
  ARCH_TMP="${TMP_RUN_DIR}/arch_raw.json"
  ARCH_ARGS=(--eval-jsonl "${ARCH_JSONL}" --out "${ARCH_TMP}")
  if [[ "${DETERMINISTIC_ONLY}" -eq 1 ]]; then
    ARCH_ARGS+=(--deterministic-only)
  elif [[ -n "${CHECKPOINT}" ]]; then
    ARCH_ARGS+=(--checkpoint "${CHECKPOINT}")
  fi
  if [[ -n "${MODEL}" ]]; then
    ARCH_ARGS+=(--model "${MODEL}")
  fi
  PYTHON_BIN="${SOURCEMEDIC_PYTHON:-}"
  if [[ -z "${PYTHON_BIN}" ]]; then
    if [[ -x "/home/werg/lm.exe/.venv-tinker/bin/python" ]]; then
      PYTHON_BIN="/home/werg/lm.exe/.venv-tinker/bin/python"
    else
      PYTHON_BIN="python3"
    fi
  fi
  "${PYTHON_BIN}" "${REPO_ROOT}/research/scripts/eval_architect.py" "${ARCH_ARGS[@]}" >/dev/null 2>&1
  ARCH_SUMMARY_PATH="${ARCH_TMP}"
fi

AGG_JSON="$(python3 - "${DEOBF_SUMMARY_PATH}" "${ARCH_SUMMARY_PATH}" <<'PY'
import json, sys
from pathlib import Path

deobf_p = sys.argv[1]
arch_p = sys.argv[2]
out = {"lockbox": "blind-lockbox-v1", "aggregate_only": True}

if deobf_p:
    raw = json.loads(Path(deobf_p).read_text(encoding="utf-8"))
    ov = ((raw.get("summary") or {}).get("sourcemedic") or {}).get("overall") or {}
    out["deobf"] = {
        "assets": int(ov.get("assets", 0)),
        "vF1": round(float(ov.get("micro_verified_subtoken_f1", 0.0)), 4),
        "soft_vF1": round(float(ov.get("micro_verified_soft_subtoken_f1", 0.0)), 4),
        "renameCoverage": round(float(ov.get("rename_coverage", 0.0)), 4),
        "propF1": round(float(ov.get("micro_prop_subtoken_f1", 0.0)), 4),
        "STRICT": round(float(ov.get("strict_valid_rate", 0.0)), 4),
        "collisions": int(ov.get("collision_count", 0)),
    }

if arch_p:
    raw = json.loads(Path(arch_p).read_text(encoding="utf-8"))
    ov = (raw.get("summary") or {}).get("overall") or {}
    out["architect"] = {
        "n": int(ov.get("n", 0)),
        "mean_reward": round(float(ov.get("mean_reward", 0.0)), 4),
        "valid_rate": round(float(ov.get("valid_rate", 0.0)), 4),
        "path_f1": round(float(ov.get("mean_path_f1", 0.0)), 4),
        "ari": round(float(ov.get("mean_ari", 0.0)), 4),
    }

print(json.dumps(out, indent=2))
PY
)"

if [[ -n "${OUT_DIR}" ]]; then
  mkdir -p "${OUT_DIR}"
  printf '%s\n' "${AGG_JSON}" > "${OUT_DIR}/blind_lockbox_aggregate.json"
fi

printf '%s\n' "${AGG_JSON}"
