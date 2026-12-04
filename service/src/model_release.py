"""Pinned SourceMedic release selection shared by the standalone CLI and server."""
from __future__ import annotations

import json
from pathlib import Path

DEFAULT_RELEASE_MANIFEST = Path(__file__).resolve().parents[1] / "config/release_manifest.json"


def resolve_athelas_checkpoint(checkpoint: str = "", *, backend: str = "tinker",
                              release_manifest: str | Path | None = None,
                              allow_base_model: bool = False) -> str:
    if checkpoint or backend != "tinker" or allow_base_model:
        return checkpoint
    path = Path(release_manifest) if release_manifest else DEFAULT_RELEASE_MANIFEST
    try:
        value = json.loads(path.read_text(encoding="utf-8"))["checkpoints"]["athelas-26b"]
        if not isinstance(value, str) or not value.startswith("tinker://"):
            raise ValueError("invalid Athelas checkpoint")
        return value
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise ValueError(f"Cannot resolve released Athelas checkpoint from {path}; pass --checkpoint explicitly") from error
