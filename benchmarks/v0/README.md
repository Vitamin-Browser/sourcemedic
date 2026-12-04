# SourceMedic synthetic benchmark runner

SourceMedic owns the build, replay and evaluation protocol. The v0 dataset consists
of eight synthetic apps with minified, compiled and obfuscated variants. Fixture
authors keep the source, browser exercises and grading artifacts in their own
workspace. Exposure claims depend on the training data available for each
contender.

Provide a local ES module with these exports:

- `sites` is the absolute directory containing one subdirectory per app family.
- `fixtures` lists unique `id` values and Playwright selectors for `ready`,
  `action` and `observe`. An optional `attribute` selects an observed attribute
  instead of visible text. An optional `checks` array adds follow-up actions
  with their own observations. A check with `reload: true` requires the observed
  value to survive a reload. `origin` records local fixture provenance.
- `serveSite(directory, entry, { offline })` starts a loopback fixture server
  and returns `{ url, close }`. The runner blocks requests to other origins.
- `graderFiles` optionally lists files whose hashes pin grader dependencies.

Install Terser 5.51.4, esbuild 0.28.2, javascript-obfuscator 5.11.0
and playwright-core 1.58.2 in the adapter's Node project, along with
@babel/parser 8.1.3, @babel/traverse 8.1.4 and @jridgewell/trace-mapping 0.3.31. Install Playwright
Chromium or set `CHROMIUM_PATH` to a compatible Chromium binary.

```sh
export SOURCEMEDIC_BENCHMARK_ADAPTER=/path/to/adapter.mjs
node benchmarks/v0/run.mjs build /tmp/sourcemedic-v0
node benchmarks/v0/run.mjs qualify /tmp/sourcemedic-v0
SOURCEMEDIC_URL=http://127.0.0.1:47822 \
SOURCEMEDIC_MODEL_LABEL=example-model-revision \
SOURCEMEDIC_RUNTIME_COMMIT=example-runtime-commit \
node benchmarks/v0/run.mjs evaluate /tmp/sourcemedic-v0 /tmp/sourcemedic-v0-example
```

Set `SOURCEMEDIC_API_KEY` for an authenticated service. Use a new directory for
each build and model report. Qualification confirms that originals and all
input variants behave the same on the configured browser exercises. Evaluation
sends only shipped scripts and generic names, then replays complete verified
output. Keep source maps, originals, local provenance and grader observations
outside of model requests and shared run artifacts.

## Read the scores

Compare manifest hashes, runtime revisions, backend settings and browser versions
before comparing results. V0 considers lexical bindings. It uses exact source-map
segments to trace each built binding to one original binding and to identify the
name that landed in verified output. Assets with ambiguous input mappings or
compiler-generated bindings have fewer grounded labels. The grader also checks
that each output map points to the exact input bytes. A map that only reaches
deobfuscated intermediate code leaves those names unobserved.

`summary.json` reports static acceptance, browser parity, exact-match rate,
subtoken F1 and rename coverage. Naming rates use all grounded labels as the
denominator. Identity, rejected output and unobserved names earn zero recovery
credit. Unobserved counts show when map coverage limits interpretation. Review
both profile and equally weighted family summaries. Preserve results for
individual bindings in private review artifacts.

## Semantic similarity experiment

The separate semantic scorer embeds bounded code excerpts centered on each
source-map-aligned lexical declaration. For each match, it compares the readable
source excerpt against both the minified input and landed output. The report
gives both cosine values and their difference, plus a separate identifier-only
score. Source maps provide anchors. The scorer sends no maps, source, or
identifiers to an external service.

Use a Python 3.12 environment with CPU PyTorch, matching Torchvision, Pillow,
SentenceTransformers 6.3.0 and Transformers 5.26.0. The Hugging Face processor
needs Torchvision during initialization even when the encoder runs in text-only
mode. The Hugging Face artifact contains the full
checkpoint. The scorer disables the vision and audio encoders and runs the
270M text-only configuration in float32. It hashes the scored results file
and records the model revision and library versions.

```sh
python benchmarks/v0/semantic.py --download
python benchmarks/v0/semantic.py --calibrate
python benchmarks/v0/semantic.py --results /tmp/sourcemedic-v0-example/results.jsonl \
  --output /tmp/sourcemedic-v0-example/semantic.json
```

Rebuild and qualify corpora created before the runner saved aligned excerpts.
Only results that pass the browser checks and have all three aligned excerpts
receive an embedding score. Inspect the excluded and unobserved counts when
comparing runs. Identical input and output excerpts have a delta of zero.
The report gives an equally weighted family mean alongside per-profile results.

The bundled calibration pairs are authored sanity checks. Expect some visually
similar wrong answers to rank above valid rewrites. Validate the metric against
a separate blinded review sample before interpreting it as naming quality.
Use `--calibration-file PATH` with reviewed pairs in the same format as
[the bundled examples](semantic-calibration.json).
The semantic report never changes the primary lexical or behavior scores.
[EmbeddingGemma 2 model card](https://huggingface.co/google/embeddinggemma-2)

The initial CPU sanity check ranked the acceptable alternative above the hard
negative in **1 of 7 pairs**. A known-good SourceMedic rename increased mean
chunk cosine from 0.941 to 0.977 across two aligned bindings. These small probes
show why delta is useful for inspection and why cosine should stay out of the
headline score. The sample is too small to estimate agreement with human review.
