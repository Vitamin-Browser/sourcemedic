"""Sample name disagreements from matched benchmark runs for private blind review."""
import argparse
from collections import defaultdict, deque
from hashlib import sha256
import json
from pathlib import Path
import random
import re

PAIR_FIELDS = ("manifestSha256", "qualificationSha256", "runtime", "browser", "request")


def read_run(directory):
    summary = json.loads((directory / "summary.json").read_text())
    raw = (directory / "results.jsonl").read_bytes()
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    ids = {row["id"] for row in rows}
    if len(ids) != len(rows) or len(rows) != summary["cases"]:
        raise ValueError(f"Incomplete or duplicate case results in {directory}")
    bindings = {}
    for row in rows:
        if row.get("browserParity") is not True:
            continue
        for asset in row["bindingDetails"]:
            for score in asset["scores"]:
                key = (row["id"], asset["filename"], score["id"])
                if key in bindings:
                    raise ValueError(f"Duplicate binding {key}")
                if score["renamed"] and score.get("referenceChunk"):
                    bindings[key] = {"family": row["family"], "profile": row["profile"], **score}
    return summary, ids, bindings, sha256(raw).hexdigest()


def sample_pairs(left, right, seed, per_family):
    rng = random.Random(seed)
    buckets = defaultdict(lambda: defaultdict(list))
    seen = set()
    eligible = 0
    for key in sorted(left.keys() & right.keys()):
        a, b = left[key], right[key]
        for field in ("family", "profile", "input", "reference", "referenceChunk"):
            if a[field] != b[field]:
                raise ValueError(f"Different {field} for shared binding {key}")
        if a["output"] == b["output"]:
            continue
        eligible += 1
        duplicate = (a["family"], a["reference"], *sorted([a["output"], b["output"]]))
        if duplicate in seen:
            continue
        seen.add(duplicate)
        buckets[a["family"]][a["profile"]].append((key, a, b))

    chosen = []
    for family in sorted(buckets):
        queues = []
        for profile in sorted(buckets[family]):
            candidates = buckets[family][profile]
            rng.shuffle(candidates)
            queues.append(deque(candidates))
        for _ in range(per_family):
            if not queues:
                break
            queue = queues.pop(0)
            chosen.append(queue.popleft())
            if queue:
                queues.append(queue)
    rng.shuffle(chosen)
    return rng, chosen, eligible


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("left", type=Path, help="First completed benchmark report directory")
    parser.add_argument("right", type=Path, help="Second completed benchmark report directory")
    parser.add_argument("output", type=Path, help="New directory for blinded review and its separate key")
    parser.add_argument("--seed", type=int, default=20261204)
    parser.add_argument("--per-family", type=int, default=4)
    args = parser.parse_args()
    if args.per_family < 1:
        parser.error("--per-family must be positive")
    a_summary, a_ids, a_rows, a_hash = read_run(args.left)
    b_summary, b_ids, b_rows, b_hash = read_run(args.right)
    if a_ids != b_ids or any(a_summary[key] != b_summary[key] for key in PAIR_FIELDS):
        raise ValueError("Runs must use the same cases, artifacts, browser and runtime settings")
    rng, chosen, eligible = sample_pairs(a_rows, b_rows, args.seed, args.per_family)
    review, key = [], []
    for index, (binding, a, b) in enumerate(chosen, 1):
        aid = f"R{index:03d}"
        swap = bool(rng.getrandbits(1))
        first, second = (b, a) if swap else (a, b)
        pattern = rf"(?<![\w$]){re.escape(a['reference'])}(?![\w$])"
        context = re.sub(pattern, "[binding]", a["referenceChunk"])
        review.append({"id": aid, "context": context, "A": first["output"], "B": second["output"],
                       "verdict": None})
        labels = (b_summary["model"], a_summary["model"]) if swap else (a_summary["model"], b_summary["model"])
        key.append({"id": aid, "binding": binding, "family": a["family"], "profile": a["profile"],
                    "reference": a["reference"], "A": labels[0], "B": labels[1]})
    args.output.mkdir(mode=0o700)
    instructions = "Choose A, B, tie, neither, or unclear for each name in its code context."
    reports = {
        "review.json": {"instructions": instructions, "items": review},
        "private-key.json": {"seed": args.seed, "models": [a_summary["model"], b_summary["model"]],
                             "resultsSha256": [a_hash, b_hash], "eligible": eligible, "items": key},
    }
    for filename, report in reports.items():
        (args.output / filename).write_text(json.dumps(report, indent=2) + "\n")
    print(f"Sampled {len(review)} blinded comparisons from {eligible} eligible disagreements")


if __name__ == "__main__":
    main()
