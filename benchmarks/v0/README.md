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
  instead of visible text. `origin` records local fixture provenance.
- `serveSite(directory, entry, { offline })` starts a loopback fixture server
  and returns `{ url, close }`. The runner blocks requests to other origins.
- `graderFiles` optionally lists files whose hashes pin grader dependencies.

Install Terser 5.51.4, esbuild 0.28.2, javascript-obfuscator 5.11.0
and playwright-core 1.58.2 in the adapter's Node project. Install Playwright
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

Compare run manifest hashes, runtime revisions, backend settings and browser
versions before comparing results. Report static acceptance and browser parity
separately. V0 saves outputs for naming review and gives unchanged source only
behavioral credit. Keep all variants from a family together when reporting
scores or allocating splits.
