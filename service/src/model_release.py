"""Pinned SourceMedic release selection shared by the standalone CLI and server."""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

DEFAULT_RELEASE_MANIFEST = Path(__file__).resolve().parents[1] / "config/release_manifest.json"
DEFAULT_HF_MODEL = "Vitamin-Browser/athelas-26b"
DEFAULT_TINKER_BASE_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free"


def load_release_manifest(release_manifest: str | Path | None = None) -> dict[str, Any]:
    path = Path(release_manifest) if release_manifest else DEFAULT_RELEASE_MANIFEST
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, TypeError):
        return {}


def resolve_hf_model(model: str = "", *, release_manifest: str | Path | None = None) -> str:
    explicit = str(model or "").strip()
    if explicit and explicit.lower() != "auto":
        return explicit
    manifest = load_release_manifest(release_manifest)
    hf = manifest.get("huggingface") if isinstance(manifest.get("huggingface"), dict) else {}
    repo = str(hf.get("repo") or "").strip()
    return repo or DEFAULT_HF_MODEL


def resolve_default_effort(effort: float | None = None, *, release_manifest: str | Path | None = None) -> float:
    if effort is not None:
        return float(effort)
    manifest = load_release_manifest(release_manifest)
    defaults = manifest.get("defaults") if isinstance(manifest.get("defaults"), dict) else {}
    raw = defaults.get("effort")
    try:
        return float(raw) if raw is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def resolve_athelas_checkpoint(checkpoint: str = "", *, backend: str = "tinker",
                              release_manifest: str | Path | None = None,
                              allow_base_model: bool = False) -> str:
    explicit = str(checkpoint or "").strip()
    if not explicit and backend == "tinker" and not allow_base_model:
        explicit = (os.environ.get("SOURCEMEDIC_CHECKPOINT") or os.environ.get("TINKER_CHECKPOINT") or "").strip()
    if explicit or backend != "tinker" or allow_base_model:
        return explicit
    path = Path(release_manifest) if release_manifest else DEFAULT_RELEASE_MANIFEST
    try:
        value = json.loads(path.read_text(encoding="utf-8"))["checkpoints"]["athelas-26b"]
        if not isinstance(value, str) or not value.startswith("tinker://"):
            raise ValueError("invalid Athelas checkpoint")
        return value
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise ValueError(f"Cannot resolve released Athelas checkpoint from {path}; pass --checkpoint explicitly") from error
