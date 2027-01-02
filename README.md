# SourceMedic

**SourceMedic recovers readable source code and verified, byte-accurate Source Map v3 files from minified, bundled, or obfuscated JavaScript.**

Every output `.map` targets the exact shipped bytes for drop-in browser DevTools debugging. Model rewrites are checked per function via formal AST equivalence and sandboxed differential testing before acceptance—unverified changes never reach recovered sources or maps.

- **Athelas-26B open model:** Fine-tuned rank-64 LoRA adapter on [`thinkingmachines/Inkling-2-Mini`](https://huggingface.co/thinkingmachines/Inkling-2-Mini), published on [Hugging Face (`vitamin-browser/athelas-26b`)](https://huggingface.co/vitamin-browser/athelas-26b) and as a **public zero-GPU Tinker checkpoint** (`tinker://0eb57ad5-6761-5373-ba65-3293f216d584:train:0/sampler_weights/athelas-v136-r64-h15-oss-closure-joint2s-step2`, `v136`, Harness-15; see [docs/athelas-resume-handover.md](docs/athelas-resume-handover.md)).
- **Verified source maps:** Every emitted map is validated token-for-token against the shipped script (`100%` strict-valid across all 272 benchmark assets).
- **Whole-page recovery:** Multi-file apps (`assets: [...]`) run page-wide value-flow analysis, cross-file consumer-to-provider belief propagation, joint classic-global renaming, and cross-file property & ES-export renaming across all scripts on the page.
- **Reflection-aware lexical renaming:** Snapshots resolved `.name` / `.toString()` reads and lowers `Function("return this")()` to `globalThis` (with chained source maps) so reflection no longer blocks renaming across whole chunks, while value-flow escape analysis keeps external wire/DOM/storage keys untouched.
- **UI & DOM context:** Optional page HTML and viewport screenshots link buttons, forms, and DOM/JSX listeners directly to handler functions.
- **Incremental & offline-ready:** Preserves valid shipped maps (`native`), reuses verified recoveries across deploys (`--prior`), and falls back to zero-LLM deterministic deobfuscation and lifting (`normalized`).

---

## Benchmarks

### Athelas-26B vs. Base `Inkling-2-Mini` and Tooled Agents

Evaluated on **Wide Bench**: 20 web apps compiled across 14 minifier, bundler, and obfuscator profiles (272 assets total; 42 stratified assets—3 per profile, 2,589 grounded bindings, 215 mangled properties—for the LLM comparison, default `effort=0.0` for Athelas-26B and `effort=0.5` for base `Inkling-2-Mini`, 300 s per-asset cap, no caches or library indexes). Both `opencode` and `pi` ran the same unadapted base model (`thinkingmachines/Inkling-2-Mini`) with a dedicated CLI toolkit (`inspect-bundle`, `deobfuscate` via `webcrack`, scope-safe `emit-map`, and `verify-map`).

| Metric (42 stratified assets) | **SourceMedic + Athelas-26B** | **SourceMedic** *(base `Inkling-2-Mini`)* | **`opencode`** *(tooled, base)* | **`pi`** *(tooled, base)* | **SourceMedic `normalized`** *(272 assets, 0 LLM)* |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Byte-Exact Valid Map (0 mismatches)** | **42 / 42 (100.0%)** | **42 / 42 (100.0%)** | 36 / 42 (85.7%) | 30 / 42 (71.4%) | **272 / 272 (100.0%)** |
| **Runtime Load Parity** | **42 / 42 (100.0%)** | — | — | — | — |
| **Grounded Bindings Renamed** | **95.7%** | 93.7% | 48.4% | 40.6% | 0.0% |
| **Verified Subtoken F1 (`vF1`)** | **55.5%** *(+9.5 vs base; **60.1% softF1**)* | 46.0% *(2.6× / 2.7×)* | 17.9% | 17.3% | 0.0% |
| **Exact Identifier Match** | **44.8%** *(+12.5 vs base)* | 32.3% *(3.0×–3.1×)* | 10.4% | 10.8% | 0.0% |
| **Mangled Property F1 (`propF1`)** | **44.2%** *(51.2% softPropF1, **52.5% Terser**, 87.0% cov)* | 31.3% | 0.0% | 0.0% | 0.0% |
| **Repair Turns Required** | **90** *(1.8× fewer)* | 164 | — | — | 0 |
| **Mean Wall Time / Timeouts** | **32.2s** *(2.1× faster, 0 timeouts)* | 68.8s *(0 timeouts)* | 144.9s *(3 timeouts)* | 71.1s *(0 timeouts)* | **1.0s** *(0 timeouts)* |

- **Bench-v2 (51 zero-contamination held-out production SPA, multi-chunk & hard-compiler assets, `SAMPLES=1`):** **51 / 51 (100.0%)** strict-valid, rename-check & runtime load parity, **32 / 32 (100.0%) Headless Chromium behavioral parity**, **`57.28%` vF1 / `59.51%` vF1|ren** (all-time record, `+1.57 pp` from Harness-3b+4+5), **`42.45%` exact (`+1.18 pp`)**, **`96.25%` renamed**, **`37.85%` propF1 (`+6.56 pp`, `46.69%` uPropF1 `+9.89 pp`, `54.72%` propCov `+7.89 pp` / `97.68%` of renamable props)**, `118` repairs, `0` timeouts.
- **24-app headless Chrome `/v1/map` parity (`SAMPLES=1`):** **24 / 24 (100.0%, 0 errors)** runtime parity, **`98.69%`** renamed (`2,329 / 2,360`), **`52.46%`** micro exact match, **`59.36%`** strict micro subtoken F1 (`+3.24 pp`, `57.70%` family macro F1 — obfuscated **`62.56%` (`+4.91 pp`)**, minified **`58.50%`**, compiled **`57.55%`**).
- **Module Architect (80 unseen cases across held-out repos, incl. Stage-A subsystem grouping):** **`0.5563` mean reward (all-time record, `+0.0118` vs `v54`)**, `0.4870` ARI, `0.4774` pathF1, **`0.955s` mean latency (`2.26×` faster)**.
- **Wide Bench (42 assets, 100% strict, 0 timeouts, `SAMPLES=1`):** **`55.58%` vF1 (`+1.39 pp`)**, **`57.23%` vF1|ren (`+1.02 pp`)**, **`43.88%` exact (`+1.04 pp`)**, **`97.10%` renamed (`+0.69 pp`)**, **`91.63%` propCov (`+1.86 pp`, `39.32%` propF1)**, `88` repairs (`-8`).

![Wide Bench Harness Comparison: SourceMedic vs tooled opencode and pi on Base Inkling-2-Mini](docs/assets/harness-comparison.png)

![Wide Bench Verified Subtoken F1 Across All 14 Compiler and Obfuscation Profiles](docs/assets/wide-bench-profiles.png)

**Harness takeaways (same base model):**
- **Obfuscated bundles:** Deterministic deobfuscation chained back to shipped bytes yields `50–57%` vF1 across `javascript-obfuscator` profiles (vs `6–29%` for general agents) and `100%` valid maps on `js-confuser` (vs `0%`).
- **Mangled properties & compilers:** Reaches `64.4%` vF1 on Closure `SIMPLE`, `44.6%` on `esbuild`, `44.3%` on SWC ES5, and `42.5%` vF1 / `35.7%` prop F1 on `terser --mangle-props` (vs `14.8%` / `0%` valid).
- **UI-grounded apps:** On the 12 screenshot-equipped apps, HTML/DOM and screenshot grounding reaches `48.3%` vF1 at `47.1k` prompt tokens vs `21.4%` (`183.7k`) for `opencode` and `20.6%` (`154.1k`) for `pi`.
- **Cost & speed:** Small graph-indexed clusters cut prompt tokens `4.6×–6.0×` vs agent loops (45.9k vs 274.9k/212.6k), and fine-tuning Athelas-26B cuts end-to-end wall time another `2.6×` (68.8s → 26.5s).

> Corpus builder, baseline agent tools, grader, chart script, and aggregate JSON results live in [benchmarks/wide_bench/](benchmarks/wide_bench/), [wide-bench-v1-base-inkling-mini.json](benchmarks/results/wide-bench-v1-base-inkling-mini.json), [wide-bench-normalized-272.json](benchmarks/results/wide-bench-normalized-272.json), and [athelas_26b_launch_results.json](research/experiments/athelas_26b_launch_results.json).

---

## Quick Start

SourceMedic runs as a local HTTP service (`http://127.0.0.1:47822`) driven by the CLI, Node.js SDK, or HTTP API.

### 1. Start the Service with Athelas-26B (or Any Compatible Backend)

**Option A — Hosted Athelas-26B on Tinker (zero local GPU, fastest way to start):**

Athelas-26B is publicly published on Tinker (`tinker://0eb57ad5-6761-5373-ba65-3293f216d584:train:0/sampler_weights/athelas-v136-r64-h15-oss-closure-joint2s-step2`) and pre-wired in [service/config/release_manifest.json](service/config/release_manifest.json):

```sh
cd service && npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt -r requirements-tinker.txt

# Start SourceMedic with the public Athelas-26B checkpoint (default --effort 0.0: highest accuracy & speed):
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker

# Optional: enable inspectable chain-of-thought reasoning traces (--effort 0.5):
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker --effort 0.5
```

Or run hosted Tinker with **Docker Compose**:

```sh
SOURCEMEDIC_API_KEY=... TINKER_API_KEY=... \
  docker compose -f service/compose.yaml --profile tinker up --build
```

**Option B — Hugging Face weights & local GPU / API backends:**

The Athelas-26B rank-64 LoRA adapter (`adapter_config.json` + `adapter_model.safetensors`, Apache 2.0) is published at **[huggingface.co/vitamin-browser/athelas-26b](https://huggingface.co/vitamin-browser/athelas-26b)** on top of [`thinkingmachines/Inkling-2-Mini`](https://huggingface.co/thinkingmachines/Inkling-2-Mini). Download it with:

```sh
hf download vitamin-browser/athelas-26b --local-dir ./athelas-26b-lora
```

Anything else goes through one OpenAI-compatible interface (`--backend openai_compat`, the default when `--base-url` is given): vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI, or any server speaking `/v1/chat/completions`:

```sh
# Local GPU vLLM / SGLang (e.g. thinkingmachines/Inkling-2-Mini via vLLM nightly recipe):
.venv/bin/python serve.py --base-url http://127.0.0.1:8000

# Docker Compose with local GPU vLLM sidecar (defaults to thinkingmachines/Inkling-2-Mini):
SOURCEMEDIC_API_KEY=... docker compose -f service/compose.yaml --profile vllm up --build

# Ollama, llama.cpp, Gemini, or OpenAI (their OpenAI-compatible endpoints):
.venv/bin/python serve.py --base-url http://127.0.0.1:11434/v1 --model inkling-2-mini
.venv/bin/python serve.py --base-url http://127.0.0.1:8080
.venv/bin/python serve.py --base-url https://generativelanguage.googleapis.com/v1beta/openai --api-key "$GEMINI_API_KEY" --model gemini-2.5-flash
.venv/bin/python serve.py --base-url https://api.openai.com/v1 --api-key "$OPENAI_API_KEY" --model gpt-4.1-mini
```

**Option C — Try immediately with zero LLM (`--mock-mode`):**

```sh
# From a clone (requires Python 3.10+ and Node.js 22+ with `cd service && npm ci`)
python3 service/serve.py --mock-mode

# Or with Docker
docker build -t sourcemedic service
docker run --rm -p 127.0.0.1:47822:47822 sourcemedic --mock-mode
```

Mock mode validates shipped native maps and runs deterministic deobfuscation and lifting end-to-end without model credentials. See [deployment & backends](docs/deployment.md) for effort tuning, direct Tinker SDK sampling, self-hosting notes, and Docker isolation flags.

### 2. Map a Live App, Build Directory, or Script

```sh
npm install @vitamin-browser/sourcemedic@next

npx sourcemedic map https://app.example.com/ -o maps/
npx sourcemedic map dist/ -o maps/
npx sourcemedic map bundle.min.js -o maps/
```

From a local clone without npm, replace `npx sourcemedic` with `node cli.js`.

### 3. Output & CLI Options

```text
maps/
  assets/index-4f2a.js                     # Shipped script with sourceMappingURL
  assets/index-4f2a.js.map                 # Validated Source Map v3 targeting shipped bytes
  sources/assets/index-4f2a.js/src/...     # Recovered readable source files
  sourcemedic-report.json                  # Per-script origin, coverage, and fallback reasons
```

| Flag / Command | Purpose |
| --- | --- |
| `--mode <auto\|native\|recovered\|normalized>` | Pin a single map origin instead of falling back (`auto` default) |
| `--prior <dir>` | Reuse verified recoveries from an earlier output directory for unchanged functions |
| `--verify-parity` | Require Bubblewrap runtime parity (`--probes <file.json>` or `--harness <file.js>`) |
| `--concurrency <n>` | Parallel script mappings (default `2`) |
| `--max-assets <n>` | Cap discovered scripts (default: all of them; skipped scripts are reported) |
| `sourcemedic health` | Check service reachability, active backend, and Bubblewrap isolation |

Client env vars: `SOURCEMEDIC_URL` (`http://127.0.0.1:47822`), `SOURCEMEDIC_API_KEY`, `SOURCEMEDIC_TIMEOUT_MS` (`120000`).

---

## How It Works

```text
Shipped JS (+ optional HTML & screenshot)
  │
  ├─► 1. Native Map Check ──────► Valid shipped map? Return unchanged (`native`)
  ├─► 2. Deterministic Lifting ──► Deobfuscation, reflection snapshotting, constant folding,
  │                                control-flow & JSX lifting (zero-LLM fallback: `normalized`)
  ├─► 3. Page & UI Indexing ─────► Whole-page value flow, DOM/JSX triggers, cross-file call
  │                                graph, latent structs, known-unit cache/prior, module cutting
  ├─► 4. Cluster Restore Loop ───► Wave-parallel guided JSON inference (code rewrite or
  │                                literal-elided rename manifest) → 5-tier verification →
  │                                repair turn → intra- & cross-file belief propagation
  └─► 5. Verified Assembly ──────► Whole-page joint global, property & export renaming +
                                   optional runtime parity + byte-validated Source Map v3 (`recovered`)
```

### Verification Ladder & Zero-LLM Coverage

![SourceMedic 5-Tier Verification Breakdown and 272-Asset Normalized Coverage](docs/assets/verification-and-coverage.png)

Every function unit passes through five ordered acceptance tiers (548 units across the 42-asset Wide Bench; 42/42 whole-file rename checks passed):

1. **`proven` (88.7%, 486/548)** — Exact or canonical AST alpha-equivalence; kept as written.
2. **`tested` (1.8%, 10/548)** — Verified in a Bubblewrap `node:vm` sandbox via property-based differential testing (return values, errors, stubbed external calls, and argument mutations match).
3. **`partial` (2.2%, 12/548)** — Statement-level merge keeping only proven statements.
4. **`names_only` (4.4%, 24/548)** — Original AST kept with scope-safe recovered names applied.
5. **`original` (2.9%, 16/548)** — Unchanged fallback.

Zero-LLM deterministic mapping (`--mode normalized`) across all **272 Wide Bench assets** (17,402 grounded bindings):

| Profile Group (272 assets, 0 LLM) | Strict Valid | Grounded Bindings Mapped | Raw Shipped Tokens Mapped | Mean Wall Time |
| --- | ---: | ---: | ---: | ---: |
| **Minifiers** *(Terser, Terser Props, esbuild, SWC — 80 assets)* | **100%** | **99.9%** | **93.5%** | **0.22s** |
| **Closure & Webpack 5** *(Simple, Advanced, Mangled Exports — 52 assets)* | **100%** | **100.0%** | **96.9%** | **0.18s** |
| **`javascript-obfuscator`** *(6 profiles — 120 assets)* | **100%** | **97.1%** | **22.8%\*** | **2.00s** |
| **`js-confuser`** *(Medium preset — 20 assets)* | **100%** | **100.0%** | **14.4%\*** | **0.60s** |

*\*On obfuscated scripts, unmapped raw bytes are stripped decoder, string-pool, and control-flow scaffolding; real app bindings remain 97.1–100.0% mapped (98.5% overall). Compiled TypeScript without a native map recovers readable JS/JSX, not erased type annotations. See [verification contract](docs/verification.md).*

### Map Origins (`--mode auto`)

| Origin | Returned when | Map target |
| --- | --- | --- |
| `native` | A valid shipped map passes structural and coverage checks | Original authored sources, unchanged |
| `recovered` | Inference backend succeeds and passes verification | Restored modules, identifiers, properties, and lifted control flow/JSX |
| `normalized` | `--mock-mode`, offline, or recovery fails | Deterministically deobfuscated and lifted code with shipped names (0 LLM) |

---

## Programmatic Usage

### Node.js SDK (Node.js 22+, ESM + TypeScript types)

```js
import { createClient } from '@vitamin-browser/sourcemedic';
import { collectFromUrl, mapAssets, writeMapOutput } from '@vitamin-browser/sourcemedic/app';

const client = createClient({
  baseUrl: process.env.SOURCEMEDIC_URL,
  apiKey: process.env.SOURCEMEDIC_API_KEY,
});

// Map an entire web app in one request (shared exports and property keys stay consistent across files)
const { assets, page } = await collectFromUrl('https://app.example.com/');
const results = await mapAssets(client, assets, { page });
await writeMapOutput('maps', assets, results);

// Or map a single script
const { origin, source_map, report } = await client.map({
  code,
  filename: 'app.min.js',
  page: { html, url: 'https://app.example.com/' },
  // screenshotDataUrl: 'data:image/png;base64,...',
});

// Turn a map result into files to write (prefix-stripped, traversal-safe paths)
import { extractSources } from '@vitamin-browser/sourcemedic';
const extracted = extractSources(results[0], 'app.js'); // { files: { 'src/App.jsx': '...' }, primaryCode, virtualPath, sourceMap, origin } or null
```

`createClient({ headers })` and per-call `{ signal, headers }` options forward extra request
headers (for example, gateway routing headers). `mapAssets` accepts `signal`, `headers`,
`screenshotDataUrl`, a `prior` lookup function, and an optional client-side `maxAppBytes` cap (none by
default: the whole page is sent and the service's limit decides). A page above that cap, a 413, or a service without
whole-page support (404, 405, or a 400 refusing `assets`) is mapped one request per asset instead, and
that fallback is reported: the returned array and each of its results carry `wholePage: false`,
`fallbackReason` (`exceeds_max_app_bytes`, `payload_too_large`, `whole_page_unsupported`) and
`fallbackDetail`. Any other error fails the assets with that error. The CLI prints the fallback as a
warning and records it in `sourcemedic-report.json` (`whole_page_fallback`).

### HTTP API

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/map` | Map one asset (`code`, optional `filename`, `sourcemap`, `page`, `screenshot_data_url`, `mode`, `cluster_mode`, `prior`, `verify_parity`, `function_probes`, `parity_harness`) or a multi-file app (`assets: [...]`). |
| `GET /v1/health` | Service status, active backend/model, `capabilities.runtime_isolation`, and `capabilities.app_mapping`. |
| `GET /metrics` | Prometheus metrics (requests, latency, readiness, isolation, drain state). |

Full schemas and authentication details: [OpenAPI 3.1 spec](docs/openapi.json) · [Integration guide](docs/integration.md).

---

## Repository Layout

| Path | Contents |
| --- | --- |
| `index.js`, `app.js`, `cli.js` | `@vitamin-browser/sourcemedic` npm package (typed HTTP client, app collector/writer, CLI) |
| `js-ast/` | `@vitamin-browser/js-ast` npm package: the JavaScript normalizer, scope-safe renamer and shipped-map builder shared by SourceMedic, Sliverback and Vitamin |
| `service/` | Python + Node.js restoration service, Layer-1 lifters, static/differential verifiers, Bubblewrap sandbox, Dockerfile, Compose |
| `benchmarks/` | Wide Bench corpus builder, baseline agent toolkit, grader, chart script, and aggregate results |
| `research/` | Athelas training pipelines, dataset builders, and evaluations sharing `service/src/` |
| `docs/` | Integration, verification, deployment, OpenAPI spec, and charts |

---

## Limits & Security

- **Static URL discovery:** `sourcemedic map <url>` follows `<script src>`, module preloads, and literal same-origin `import()` specifiers. Dynamically computed chunk URLs require a browser capture; inline `<script>` blocks are counted in the report but not mapped.
- **Request limits:** The HTTP body cap, **256 MiB** by default (`SOURCEMEDIC_MAX_BODY_BYTES`), only guards against exhausting memory; a whole page of real bundles is one request, with any number of scripts. `screenshot_data_url` takes any size the body allows (resized to `<= 640×400`; Pillow's decompression-bomb guard is the only bound). Over a limit the service answers 413 with the limit, the size and a remedy.
- **Runtime isolation:** Differential testing and `--verify-parity` require Linux with Bubblewrap (`bwrap`) and unprivileged user namespaces. See [deployment](docs/deployment.md) for Ubuntu 24.04 AppArmor and Docker flags.
- **Data handling:** Recovered sources are embedded in `sourcesContent`, and code/context snippets are sent to the configured inference backend.

---

## Docs & Support

- [Integration guide](docs/integration.md) · [Verification contract](docs/verification.md) · [Deployment & backends](docs/deployment.md)
- [OpenAPI spec](docs/openapi.json) · [Changelog](CHANGELOG.md) · [Release guide](docs/releases.md) · [Security policy](SECURITY.md)

Issues and bug reports: [GitHub Issues](https://github.com/Vitamin-Browser/sourcemedic/issues).
