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

## Identifier comparison

The offline identifier comparison ranks an acceptable name against a plausible
wrong answer for the same binding. It compares exact subtoken overlap, a small
reviewed code lexicon, and static term embeddings with and without that lexicon.
The lexicon expands common aliases and handles explicit role conflicts and
direction reversals. The embedding variants align unmatched terms one to one,
so a single term cannot explain several missing terms.

The authored suite has 12 development and 24 holdout triplets. The development
examples select each embedding method's cosine cutoff from a fixed grid. The
holdout reports wins, ties, losses and ranking margins. It deliberately contains
wrong answers that share terms with the reference, so these results describe
a stress test. Keep them separate from real benchmark naming scores.

| Method | Wins | Ties | Losses |
| --- | ---: | ---: | ---: |
| Subtoken F1 | 0 | 9 | 15 |
| Reviewed lexicon | 11 | 7 | 6 |
| fastText terms | 0 | 9 | 15 |
| Lexicon plus fastText | 11 | 7 | 6 |
| Model2Vec terms | 0 | 9 | 15 |
| Lexicon plus Model2Vec | 14 | 4 | 6 |

The hybrid broke three lexicon ties in the expected direction. It still lost the
same six cases, including `currentTab` versus `selectedPanel` or `tabCount`.
The fastText cutoff selected on development was 0.90 and produced the same
holdout rankings as lexical matching. These results support testing the hybrid
with blinded reviewers before adding it to a model scorecard.

```sh
python3 benchmarks/v0/identifier_terms.py --output /tmp/identifier-lexical.json

# In an environment with model2vec and scipy installed:
python3 benchmarks/v0/identifier_terms.py --download-potion \
  --fasttext-vectors /path/to/wiki.simple.vec \
  --output /tmp/identifier-comparison.json
```

The optional fastText baseline uses [Simple English Wikipedia vectors](https://fasttext.cc/docs/en/pretrained-vectors.html)
in text format. Terms missing from the file receive no embedding match. The
compact Model2Vec baseline uses a pinned [Potion 8M snapshot](https://huggingface.co/minishlab/potion-base-8M/tree/bf8b056651a2c21b8d2565580b8569da283cab23).
Embedding artifacts stay outside the repository. The report records hashes and
vector coverage.

To prepare a real-output review, point the sampler at two completed, matched
runs. It samples different landed names for the same binding from pages that
passed browser replay in both runs. It limits repeats across build variants,
balances by family where possible, and randomizes A/B ordering.

```sh
python3 benchmarks/v0/identifier_review.py /path/to/run-a /path/to/run-b /tmp/identifier-review
```

Give reviewers `review.json` and keep `private-key.json` separate. The review
context masks the original name. Reviewers choose A, B, tie, neither, or unclear.
Use the key to evaluate ranking agreement after collecting judgments. Review
coverage and the primary benchmark metrics separately, since this sample only
contains mutually verified, observable name disagreements.

## Evaluation configuration

`evaluate` accepts `--config csp-off|csp-on` (or `SOURCEMEDIC_BENCHMARK_CONFIG`).
`csp-off` sends `use_csp: false`. `csp-on` sends `use_csp: true` for the
naming-track CSP experiment, and adds `csp_rounds` only when the adapter sets
`benchmark.settings.cspRounds`. Both configurations grade the same naming track.
Neither is a source-project result, and the run records say so. `build` and
`qualify` take no `--config`.

The default is `csp-off`, which reproduces the earlier request bytes and
timeouts, so existing comparisons stay comparable. Use a new report directory for
each configuration, and do not mix configurations in one comparison.

The adapter may export `benchmark = { wave, split }`. Those labels are recorded
in the manifest and are otherwise null. `build` writes a schema 2 manifest whose
`run` block records the adapter's benchmark metadata (wave, split, protocol,
compiler profiles, settings), the adapter name and hash, the runner hash and
the Node version. `graderHashes.runner` covers `run.mjs`, `naming.mjs` and
`config.mjs`, so a runner change requires a rebuild and requalification.
`evaluate` writes `run-manifest.json` beside the results, and `summary.json`
repeats the effective run (`configuration`, `track`, `experiment`,
`sourceProjectResult`, `label` and `run`) next to the original `request` block.
