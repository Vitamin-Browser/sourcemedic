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

Keep similarity outside the primary scores until it agrees with blind reviewers
on short identifiers. The 270M text-only EmbeddingGemma 2 configuration is small
enough to try offline. Compare normalized identifier subtokens with the symmetric
similarity prompt, pin the model and revision, and record the cosine score
separately. Include acceptable synonyms and hard negatives such as
`isOpen` / `isClosed` and `minPrice` / `maxPrice` in calibration. Sample across
app families and add blinded context for human judgments. Report calibration
agreement before considering thresholds. Embeddings cannot override binding
identity, browser parity, or abstention. [EmbeddingGemma 2 model card](https://huggingface.co/google/embeddinggemma-2)
