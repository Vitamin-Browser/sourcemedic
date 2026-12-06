"""Compare identifier matching on paired acceptable names and hard negatives."""
import argparse
from collections import Counter
import gzip
from hashlib import file_digest, sha256
import json
from pathlib import Path
import re
from statistics import fmean

CASES = Path(__file__).with_name("identifier-calibration.json")
POTION = "minishlab/potion-base-8M"
POTION_REVISION = "bf8b056651a2c21b8d2565580b8569da283cab23"
CUTOFFS = (0.50, 0.60, 0.70, 0.80, 0.90)

# Lexical conventions for code. Keep these small and independent of scored cases.
ALIAS_GROUPS = (
    ("minimum", "min"), ("maximum", "max"), ("quantity", "qty", "quantities"),
    ("count", "cnt"), ("remaining", "remain"), ("attempt", "attempts", "try", "tries"),
    ("config", "configuration", "cfg"), ("timestamp", "timeStamp", "ts"),
    ("start", "started", "begin"), ("end", "ended", "finish"),
    ("input", "incoming"), ("output", "outgoing"),
    ("source", "src"), ("target", "destination", "dest", "dst"),
    ("enabled", "enable"), ("disabled", "disable"),
    ("identifier", "id"), ("index", "idx"), ("message", "msg"),
    ("error", "err"), ("milliseconds", "ms"), ("seconds", "sec"),
    ("length", "len"), ("previous", "prev"), ("number", "num"),
    ("selected", "selection"), ("available", "availableCount"),
    ("total", "sum"), ("remove", "delete"), ("retry", "retries"),
)
PHRASES = {
    ("price", "floor"): ("minimum", "price"),
    ("price", "ceiling"): ("maximum", "price"),
    ("time", "stamp"): ("timestamp",),
    ("tries", "left"): ("attempt", "remaining"),
    ("attempts", "left"): ("attempt", "remaining"),
}
CONTRASTS = (
    ("minimum", "maximum"), ("open", "closed"), ("remaining", "used"),
    ("start", "end"), ("input", "output"), ("source", "target"),
    ("enabled", "disabled"), ("milliseconds", "seconds"), ("previous", "next"),
    ("ascending", "descending"), ("before", "after"), ("include", "exclude"),
    ("read", "write"), ("public", "private"), ("success", "failure"),
    ("left", "right"), ("add", "remove"), ("local", "remote"),
)
ALIASES = {alias.lower(): group[0] for group in ALIAS_GROUPS for alias in group}


def terms(name):
    name = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", name)
    name = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", name)
    return re.findall(r"[^\W_]+", name.lower())


def canonicalize(tokens):
    result = []
    position = 0
    while position < len(tokens):
        pair = tuple(tokens[position:position + 2])
        if pair in PHRASES:
            result.extend(PHRASES[pair])
            position += 2
        else:
            term = tokens[position]
            result.append(ALIASES.get(term, term))
            position += 1
    return result


def roles(tokens):
    markers = [i for i, token in enumerate(tokens) if token in {"to", "from"}]
    if len(markers) == 1 and 0 < markers[0] < len(tokens) - 1:
        i = markers[0]
        before, after = tokens[i - 1], tokens[i + 1]
        return (before, after) if tokens[i] == "to" else (after, before)
    return None


def conflict(a, b):
    lhs, rhs = set(a), set(b)
    for left, right in CONTRASTS:
        if ((left in lhs - rhs and right in rhs - lhs) or
                (right in lhs - rhs and left in rhs - lhs)):
            return f"{left}:{right}"
    first, second = roles(a), roles(b)
    if first and second and first[0] != first[1] and first == second[::-1]:
        return "direction-reversal"
    return None


def f1(a, b, weight):
    return 2 * weight / (len(a) + len(b)) if a or b else 0.0


def score(a, b, use_lexicon, vectors=None, cutoff=None):
    if use_lexicon:
        a, b = canonicalize(a), canonicalize(b)
        blocked = conflict(a, b)
        if blocked:
            return 0.0, blocked
    a, b = set(a), set(b)
    shared = a & b
    weight = float(len(shared))
    if vectors is not None:
        left = sorted((a - shared) & vectors.keys())
        right = sorted((b - shared) & vectors.keys())
        if left and right:
            import numpy as np
            from scipy.optimize import linear_sum_assignment

            cosines = np.stack([vectors[term] for term in left]) @ np.stack([vectors[term] for term in right]).T
            weights = np.clip((cosines - cutoff) / (1 - cutoff), 0, 1)
            rows, columns = linear_sum_assignment(weights, maximize=True)
            weight += float(weights[rows, columns].sum())
    return f1(a, b, weight), None


def normalized_vectors(rows):
    import numpy as np

    vectors = {}
    for term, vector in rows:
        length = np.linalg.norm(vector)
        if np.isfinite(vector).all() and length > 0:
            vectors[term] = vector / length
    return vectors


def load_fasttext(source, vocabulary):
    import numpy as np

    opener = gzip.open if source.suffix == ".gz" else open
    found = {}
    with opener(source, "rb") as stream:
        _, dimension = [int(x) for x in stream.readline().split()]
        for line in stream:
            word, _, values = line.partition(b" ")
            term = word.decode("utf-8", errors="replace")
            if term in vocabulary and term not in found:
                vector = np.fromstring(values.decode("ascii"), sep=" ", dtype=np.float32)
                if vector.size != dimension:
                    raise ValueError(f"Invalid vector for {term}")
                found[term] = vector
                if found.keys() == vocabulary:
                    break
    return normalized_vectors(found.items())


def load_potion(vocabulary, download):
    from huggingface_hub import snapshot_download
    from model2vec import StaticModel

    path = snapshot_download(POTION, revision=POTION_REVISION, local_files_only=not download,
                             allow_patterns=["config.json", "model.safetensors", "tokenizer.json"])
    model = StaticModel.from_pretrained(path)
    ordered = sorted(vocabulary)
    return normalized_vectors(zip(ordered, model.encode(ordered), strict=True))


def rank_cases(cases, use_lexicon, vectors=None, cutoff=None):
    rows = []
    for case in cases:
        reference, acceptable, wrong = (terms(case[key]) for key in ("reference", "acceptable", "wrong"))
        good, good_conflict = score(reference, acceptable, use_lexicon, vectors, cutoff)
        bad, bad_conflict = score(reference, wrong, use_lexicon, vectors, cutoff)
        margin = good - bad
        outcome = "win" if margin > 1e-8 else "loss" if margin < -1e-8 else "tie"
        rows.append({"id": case["id"], "category": case["category"], "acceptableScore": good,
                     "wrongScore": bad, "margin": margin, "outcome": outcome,
                     "acceptableConflict": good_conflict, "wrongConflict": bad_conflict})
    return rows


def summary(rows):
    counts = Counter(row["outcome"] for row in rows)
    return {
        "count": len(rows),
        "wins": counts["win"], "ties": counts["tie"], "losses": counts["loss"],
        "meanMargin": fmean(row["margin"] for row in rows),
        "acceptableVetoes": sum(bool(row["acceptableConflict"]) for row in rows),
        "wrongVetoes": sum(bool(row["wrongConflict"]) for row in rows),
    }


def evaluate(cases, use_lexicon=False, vectors=None):
    development = [case for case in cases if case["split"] == "development"]
    holdout = [case for case in cases if case["split"] == "holdout"]
    cutoff = None
    if vectors is not None:
        def dev_rank(value):
            stats = summary(rank_cases(development, use_lexicon, vectors, value))
            return stats["wins"], -stats["losses"], value
        cutoff = max(CUTOFFS, key=dev_rank)
    rows = rank_cases(holdout, use_lexicon, vectors, cutoff)
    return {
        "cutoff": cutoff,
        "development": summary(rank_cases(development, use_lexicon, vectors, cutoff)),
        "holdout": summary(rows),
        "holdoutByCategory": {
            name: summary([row for row in rows if row["category"] == name])
            for name in sorted({row["category"] for row in rows})
        },
        "holdoutRows": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", type=Path, default=CASES)
    parser.add_argument("--fasttext-vectors", type=Path, help="Pretrained fastText .vec or .vec.gz file")
    parser.add_argument("--potion", action="store_true", help="Compare the pinned local Model2Vec baseline")
    parser.add_argument("--download-potion", action="store_true", help="Download and compare Model2Vec")
    parser.add_argument("--output", type=Path, help="Write a new JSON comparison report")
    args = parser.parse_args()
    raw = args.cases.read_bytes()
    cases = json.loads(raw)
    if len({case["id"] for case in cases}) != len(cases):
        parser.error("Case IDs must be unique")
    if {case["split"] for case in cases} != {"development", "holdout"}:
        parser.error("Both development and holdout cases are required")
    vocabulary = set()
    for case in cases:
        for field in ("reference", "acceptable", "wrong"):
            tokens = terms(case[field])
            vocabulary.update(tokens)
            vocabulary.update(canonicalize(tokens))

    report = {"caseSha256": sha256(raw).hexdigest(),
              "scorerSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
              "metric": "diagnostic-only",
              "methods": {"subtokenF1": evaluate(cases), "reviewedLexicon": evaluate(cases, use_lexicon=True)}}
    models = {}
    if args.fasttext_vectors:
        with args.fasttext_vectors.open("rb") as stream:
            digest = file_digest(stream, "sha256").hexdigest()
        models["fastText"] = (load_fasttext(args.fasttext_vectors, vocabulary),
                              {"weightsSha256": digest, "oov": "unscored"})
    if args.potion or args.download_potion:
        models["potion"] = (load_potion(vocabulary, args.download_potion),
                            {"model": POTION, "revision": POTION_REVISION})
    for name, (vectors, metadata) in models.items():
        report["methods"][name] = {
            **evaluate(cases, vectors=vectors), "embedding": metadata,
            "vocabulary": len(vocabulary), "embedded": len(vectors),
        }
        report["methods"][f"lexicon+{name}"] = {
            **evaluate(cases, use_lexicon=True, vectors=vectors), "embedding": metadata,
            "vocabulary": len(vocabulary), "embedded": len(vectors),
        }
    output = json.dumps(report, indent=2, allow_nan=False) + "\n"
    if args.output:
        with args.output.open("x") as stream:
            stream.write(output)
    else:
        print(output, end="")


if __name__ == "__main__":
    main()
