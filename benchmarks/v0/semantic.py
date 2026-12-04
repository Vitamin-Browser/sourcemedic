"""Offline diagnostic for source-map-aligned code and identifier similarity."""
import argparse
from collections import defaultdict
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import re
import sqlite3
import sys
from statistics import fmean

REPO = "google/embeddinggemma-2"
REVISION = "f9972ac22e696a105c482202646979e33e4b5a1e"
PROMPT = "SentenceSimilarity"
DIMENSION = 256
CALIBRATION = Path(__file__).with_name("semantic-calibration.json")


def identifier(text):
    text = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", text)
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    return " ".join(re.sub(r"[\W_]+", " ", text.lower()).split())


def mean(values):
    return fmean(values) if values else None


class Encoder:
    def __init__(self, path, threads, cache_dir=None):
        import torch
        from sentence_transformers import SentenceTransformer

        torch.set_num_threads(threads)
        self.model = SentenceTransformer(
            str(path),
            local_files_only=True,
            trust_remote_code=False,
            device="cpu",
            config_kwargs={"vision_config": None, "audio_config": None},
            model_kwargs={"torch_dtype": torch.float32},
        )
        self.vectors = {}
        self.cache=None
        if cache_dir is not None:
            cache_dir=Path(cache_dir);cache_dir.mkdir(parents=True,exist_ok=True)
            identity=json.dumps({'repo':REPO,'revision':REVISION,'prompt':PROMPT,'dimension':DIMENSION,
                'dtype':'float32','configuration':'text-only','versions':{name:version(name)for name in ['torch','transformers','sentence-transformers']}},sort_keys=True)
            self.cache=sqlite3.connect(cache_dir/(sha256(identity.encode()).hexdigest()+'.sqlite'),timeout=120)
            self.cache.execute('CREATE TABLE IF NOT EXISTS vectors (digest TEXT PRIMARY KEY, vector BLOB NOT NULL)')

    def add(self, texts):
        import numpy as np

        ordered = sorted(set(texts) - self.vectors.keys())
        pending=[]
        for text in ordered:
            row=self.cache.execute('SELECT vector FROM vectors WHERE digest=?',(sha256(text.encode()).hexdigest(),)).fetchone()if self.cache else None
            if row is not None:
                vector=np.frombuffer(row[0],dtype='<f4').copy()
                if vector.shape!=(DIMENSION,)or not np.isfinite(vector).all():raise ValueError('Invalid cached embedding')
                self.vectors[text]=vector
            else:pending.append(text)
        ordered=sorted(pending,key=lambda text:(-len(text),text))
        if not ordered:
            return
        for start in range(0,len(ordered),128):
            batch=ordered[start:start+128]
            vectors = self.model.encode(batch, prompt_name=PROMPT, truncate_dim=DIMENSION,
                normalize_embeddings=True, batch_size=16, show_progress_bar=False)
            if vectors.shape != (len(batch), DIMENSION) or not np.isfinite(vectors).all():
                raise ValueError("Unexpected or non-finite embeddings")
            self.vectors.update(zip(batch, vectors, strict=True))
            if self.cache:
                with self.cache:self.cache.executemany('INSERT OR REPLACE INTO vectors VALUES (?,?)',
                    [(sha256(text.encode()).hexdigest(),np.asarray(vector,dtype='<f4').tobytes())for text,vector in zip(batch,vectors,strict=True)])
            print(json.dumps({'embedding_texts_completed':min(start+128,len(ordered)),'uncached_texts':len(ordered)}),file=sys.stderr,flush=True)

    def cosine(self, a, b):
        if a == b:
            return 1.0
        return min(1.0, max(-1.0, float(self.vectors[a] @ self.vectors[b])))


def load_comparisons(results):
    comparisons = []
    counts = defaultdict(int)
    for line in results.read_text().splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        for asset in row["bindingDetails"]:
            for score in asset["scores"]:
                counts["grounded"] += 1
                if row.get("browserParity") is not True:
                    counts["excludedByBrowser"] += 1
                    continue
                chunks = [score.get(key) for key in ("referenceChunk", "inputChunk", "outputChunk")]
                if not all(isinstance(chunk, str) and chunk for chunk in chunks):
                    counts["unobserved"] += 1
                    continue
                comparisons.append({
                    "case": row["id"], "family": row["family"], "profile": row["profile"],
                    "asset": asset["filename"], "binding": score["id"], "renamed": score["renamed"],
                    "reference": chunks[0], "input": chunks[1], "output": chunks[2],
                    "identifierPair": [identifier(score["reference"]), identifier(score["output"])],
                })
    return comparisons, counts


def summarize(rows):
    renamed = [row for row in rows if row["renamed"]]
    return {
        "scored": len(rows),
        "meanInputCosine": mean([row["inputCosine"] for row in rows]),
        "meanOutputCosine": mean([row["outputCosine"] for row in rows]),
        "meanDelta": mean([row["delta"] for row in rows]),
        "renamed": len(renamed),
        "meanRenamedDelta": mean([row["delta"] for row in renamed]),
        "meanRenamedIdentifierCosine": mean([row["identifierCosine"] for row in renamed
                                            if row["identifierCosine"] is not None]),
        "meanIdentifierCosine": mean([row["identifierCosine"] for row in rows if row["identifierCosine"]is not None]),
    }


def score_results(encoder, results):
    comparisons, counts = load_comparisons(results)
    encoder.add(
        text for row in comparisons
        for text in [row["reference"], row["input"], row["output"], *row["identifierPair"]]
        if text
    )
    rows = []
    by_family = defaultdict(list)
    by_profile = defaultdict(list)
    for item in comparisons:
        row = {key: item[key] for key in ("case", "family", "profile", "asset", "binding", "renamed")}
        before = encoder.cosine(item["reference"], item["input"])
        after = encoder.cosine(item["reference"], item["output"])
        a, b = item["identifierPair"]
        row.update(inputCosine=before, outputCosine=after, delta=after - before,
                   identifierCosine=encoder.cosine(a, b) if a and b else None)
        rows.append(row)
        by_family[row["family"]].append(row)
        by_profile[row["profile"]].append(row)
    families = {key: summarize(group) for key, group in sorted(by_family.items())}
    return {
        "summary": {
            "grounded": counts["grounded"],
            "excludedByBrowser": counts["excludedByBrowser"],
            "unobserved": counts["unobserved"],
            **summarize(rows),
            "familyMacroDelta": mean([family["meanDelta"] for family in families.values()]),
            "byFamily": families,
            "byProfile": {key: summarize(group) for key, group in sorted(by_profile.items())},
        },
        "bindings": rows,
    }


def calibrate(encoder, source):
    raw = source.read_bytes()
    items = json.loads(raw)
    for item in items:
        if item["kind"] == "identifier":
            for key in ("reference", "acceptable", "wrong"):
                item[key] = identifier(item[key])
    encoder.add(item[key] for item in items for key in ("reference", "acceptable", "wrong"))
    rows = []
    for item in items:
        good = encoder.cosine(item["reference"], item["acceptable"])
        bad = encoder.cosine(item["reference"], item["wrong"])
        rows.append({"id": item["id"], "kind": item["kind"], "acceptableCosine": good,
                     "wrongCosine": bad, "margin": good - bad, "rankedCorrectly": good > bad})
    return {"sha256": sha256(raw).hexdigest(),
            "rankedCorrectly": sum(row["rankedCorrectly"] for row in rows),
            "total": len(rows), "pairs": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results", type=Path, help="Benchmark results.jsonl")
    parser.add_argument("--calibrate", action="store_true", help="Run the authored sanity pairs")
    parser.add_argument("--calibration-file", type=Path, help="Run a separate reviewed calibration set")
    parser.add_argument("--download", action="store_true", help="Fetch the pinned model into the Hugging Face cache")
    parser.add_argument("--output", type=Path, help="Write a separate semantic report")
    parser.add_argument("--threads", type=int, default=4, help="CPU inference threads")
    parser.add_argument('--cache-dir',type=Path,help='Private, resumable embedding cache keyed by model revision and library versions')
    args = parser.parse_args()
    calibrating = args.calibrate or args.calibration_file is not None
    if not (args.download or calibrating or args.results):
        parser.error("Choose --download, --calibrate or --results")
    if args.threads < 1:
        parser.error("--threads must be positive")

    from huggingface_hub import snapshot_download

    path = snapshot_download(REPO, revision=REVISION, local_files_only=not args.download)
    if not (calibrating or args.results):
        print(path)
        return
    encoder = Encoder(path, args.threads,args.cache_dir)
    report = {"model": REPO, "revision": REVISION, "configuration": "270M text-only",
              "dtype": "float32", "device": "cpu", "prompt": PROMPT, "dimensions": DIMENSION,
              "versions": {package: version(package) for package in ("sentence-transformers", "transformers", "torch")},
              "metric": "diagnostic-only"}
    if calibrating:
        report["calibration"] = calibrate(encoder, args.calibration_file or CALIBRATION)
    if args.results:
        report["resultsSha256"] = sha256(args.results.read_bytes()).hexdigest()
        report.update(score_results(encoder, args.results))
    output = json.dumps(report, indent=2, allow_nan=False) + "\n"
    if args.output:
        with args.output.open("x") as stream:
            stream.write(output)
    else:
        print(output, end="")


if __name__ == "__main__":
    main()
