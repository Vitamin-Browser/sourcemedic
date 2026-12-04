"""Authentication headers for local Sliverback daemon clients."""

import os
from pathlib import Path


def _resolve_auth_token() -> str:
    env_tok = (os.environ.get("SLIVERBACK_AUTH_TOKEN") or os.environ.get("SLIVERBACK_DAEMON_TOKEN") or "").strip()
    if env_tok:
        return env_tok
    home = Path(os.environ.get("SLIVERBACK_AUTH_HOME") or os.environ.get("SLIVERBACK_HOME") or (Path.home() / ".sliverback")).expanduser()
    for fname in ("auth.token", "daemon.token"):
        p = home / fname
        try:
            if p.is_file():
                tok = p.read_text(encoding="utf-8").strip()
                if tok:
                    return tok
        except OSError:
            pass
    return ""


def daemon_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = dict(extra or {})
    for setting, header in (("SLIVERBACK_CONTAINER", "X-Vitamin-Container"), ("SLIVERBACK_PROFILE", "X-Vitamin-Profile")):
        if os.environ.get(setting):
            headers[header] = os.environ[setting]
    tok = _resolve_auth_token()
    if tok:
        headers["X-Sliverback-Token"] = tok
    return headers
