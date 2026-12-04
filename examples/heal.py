#!/usr/bin/env python3
"""Run from the repository root: python3 examples/heal.py INPUT.js."""
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request


def main():
    if len(sys.argv) != 2:
        raise ValueError("Usage: python3 examples/heal.py INPUT.js")
    filename = sys.argv[1]
    base_url = os.environ.get("SOURCEMEDIC_URL", "http://127.0.0.1:47822").rstrip("/")
    headers = {"Content-Type": "application/json"}
    if api_key := os.environ.get("SOURCEMEDIC_API_KEY"):
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(
        f"{base_url}/v1/heal",
        data=json.dumps({"code": Path(filename).read_text(encoding="utf-8"),
                         "filename": filename}).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        with error:
            detail = json.load(error)
        raise RuntimeError(f"HTTP {error.code}: {detail.get('error', 'request failed')}") from error
    if (result.get("schema_version") != "sourcemedic.heal.v1"
            or result.get("ok") is not True or result.get("status") != "verified"
            or result.get("complete") is not True
            or (result.get("verification") or {}).get("static_rename_checks") != "passed"
            or not isinstance(result.get("code"), str)):
        raise RuntimeError(f"No complete verified output (status={result.get('status', 'unknown')})")
    # Keep manifests, provenance, source maps, and verification together with the code.
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"SourceMedic: {error}", file=sys.stderr)
        sys.exit(1)
