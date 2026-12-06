#!/usr/bin/env python3
"""Run from the repository root: python3 examples/map.py INPUT.js [PREVIOUS.js PREVIOUS.js.map].

Writes INPUT.js.map. With a previous build and the map SourceMedic returned for it, unchanged code
keeps its recovery and names.
"""
import json
import os
import sys
import urllib.error
import urllib.request


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 4):
        print("Usage: python3 examples/map.py INPUT.js [PREVIOUS.js PREVIOUS.js.map]", file=sys.stderr)
        return 1
    filename = argv[1]
    with open(filename, encoding="utf-8") as f:
        body = {"code": f.read(), "filename": filename}
    if len(argv) == 4:
        with open(argv[2], encoding="utf-8") as code, open(argv[3], encoding="utf-8") as source_map:
            body["prior"] = {"code": code.read(), "source_map": json.load(source_map)}
    base_url = os.environ.get("SOURCEMEDIC_URL", "http://127.0.0.1:47822").rstrip("/")
    headers = {"Content-Type": "application/json"}
    if os.environ.get("SOURCEMEDIC_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["SOURCEMEDIC_API_KEY"]
    request = urllib.request.Request(base_url + "/v1/map", data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        print(f"HTTP {error.code}: {error.read().decode(errors='replace')[:300]}", file=sys.stderr)
        return 1
    if result.get("ok") is not True or (result.get("source_map") or {}).get("version") != 3:
        print("No map: " + str(result.get("error")), file=sys.stderr)
        return 1
    with open(filename + ".map", "w", encoding="utf-8") as f:
        json.dump(result["source_map"], f)
    units = (result.get("verification") or {}).get("units") or {}
    print(f"{filename}.map: origin {result['origin']}, coverage {(result.get('report') or {}).get('coverage')}, units {units}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
