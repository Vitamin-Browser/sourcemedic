# SourceMedic

**SourceMedic recovers readable source code and verified, byte-accurate Source Map v3 files from minified, bundled, or obfuscated JavaScript.**

Every output `.map` targets the exact shipped bytes for drop-in browser DevTools debugging. Model rewrites are checked per function via formal AST equivalence and sandboxed differential testing before acceptance—unverified changes never reach recovered sources or maps.

- **Verified source maps:** Every emitted map is validated token-for-token against the shipped script (`100%` strict-valid across all 272 benchmark assets).
- **Whole-page recovery:** Multi-file apps (`assets: [...]`) run page-wide value-flow analysis, cross-file consumer-to-provider belief propagation, joint classic-global renaming, and cross-file property & ES-export renaming across all scripts on the page.
- **Reflection-aware lexical renaming:** Snapshots resolved `.name` / `.toString()` reads and lowers `Function("return this")()` to `globalThis` (with chained source maps) so reflection no longer blocks renaming across whole chunks, while value-flow escape analysis keeps external wire/DOM/storage keys untouched.
- **UI & DOM context:** Optional page HTML and viewport screenshots link buttons, forms, and DOM/JSX listeners directly to handler functions.
- **Incremental & offline-ready:** Preserves valid shipped maps (`native`), reuses verified recoveries across deploys (`--prior`), and falls back to zero-LLM deterministic deobfuscation and lifting (`normalized`).

---

## Benchmarks (SourceMedic vs. Tooled `opencode` and `pi`)

Evaluated on **Wide Bench**: 20 web apps compiled across 14 minifier, bundler, and obfuscator profiles (272 assets total; 42 stratified assets—3 per profile, 2,589 grounded bindings, 215 mangled properties—for the LLM comparison). All three harnesses ran the **same unadapted base model** (`thinkingmachines/Inkling-2-Mini`, `effort=0.5`, 300 s per-asset cap, no caches or library indexes). Both `opencode` and `pi` were given a dedicated CLI toolkit (`inspect-bundle`, `deobfuscate` via `webcrack`, scope-safe `emit-map`, and `verify-map`) and clean agent instructions.

![Wide Bench Harness Comparison: SourceMedic vs tooled opencode and pi on Base Inkling-2-Mini](docs/assets/harness-comparison.png)

| Metric (42 assets, identical base `Inkling-2-Mini`) | **SourceMedic** | **`opencode`** *(tooled)* | **`pi`** *(tooled)* | **SourceMedic `normalized`** *(272 assets, 0 LLM)* |
| --- | ---: | ---: | ---: | ---: |
| **Byte-Exact Valid Map (0 mismatches)** | **42 / 42 (100.0%)** | 36 / 42 (85.7%) | 30 / 42 (71.4%) | **272 / 272 (100.0%)** |
| **Parseable Recovered Sources** | **42 / 42 (100.0%)** | 36 / 42 (85.7%) | 30 / 42 (71.4%) | **272 / 272 (100.0%)** |
| **Runtime Loadable (Stub DOM)** | **90.5%** *(38/38 loadable)* | 85.7% | 71.4% | **95.2%** *(259 / 272)* |
| **Grounded Bindings Mapped** | **98.1%** | 64.5% | 53.6% | **98.5%** *(17,402 bindings)* |
| **Grounded Bindings Renamed** | **93.7%** | 48.4% | 40.6% | 0.0% |
| **Verified Subtoken F1 (`vF1`)** | **46.0%** *(2.6× / 2.7×)* | 17.9% | 17.3% | 0.0% |
| **Exact Identifier Match** | **32.3%** *(3.0×–3.1×)* | 10.4% | 10.8% | 0.0% |
| **Mangled Properties Renamed / Prop F1** | **79.5% / 31.3%** *(4.4×–4.5×)* | 29.3% / 6.9% | 29.3% / 7.1% | 0.0% / 0.0% |
| **Mean Prompt Tokens / Asset** | **45.9k** *(6.0× less than opencode)* | 274.9k | 212.6k | **0** |
| **Mean Total Tokens / Asset** | **68.0k** *(4.1× less than opencode)* | 281.0k | 219.5k | **0** |
| **Mean Wall Time / Timeouts** | **68.8s** *(0 timeouts)* | 144.9s *(3 timeouts)* | 71.1s *(0 timeouts)* | **1.0s** *(0 timeouts)* |

![Wide Bench Verified Subtoken F1 Across All 14 Compiler and Obfuscation Profiles](docs/assets/wide-bench-profiles.png)

**Key takeaways:**
- **Obfuscated bundles:** Deterministic deobfuscation chained back to shipped bytes yields `50–57%` vF1 across `javascript-obfuscator` profiles (vs `6–29%` for general agents) and `100%` valid maps on `js-confuser` (vs `0%`).
- **Mangled properties & compilers:** Reaches `64.4%` vF1 on Closure `SIMPLE`, `44.6%` on `esbuild`, `44.3%` on SWC ES5, and `42.5%` vF1 / `35.7%` prop F1 on `terser --mangle-props` (vs `14.8%` / `0%` valid).
- **UI-grounded apps:** On the 12 screenshot-equipped apps, HTML/DOM and screenshot grounding reaches `48.3%` vF1 at `47.1k` prompt tokens vs `21.4%` (`183.7k`) for `opencode` and `20.6%` (`154.1k`) for `pi`.
- **Cost & trade-offs:** Small graph-indexed clusters cut prompt tokens `4.6×–6.0×` with zero timeouts. On small webpack bundles (`webpack5_mangle_exports`), `opencode` achieved higher vF1 (`35.7%` vs `21.7%`) by spending `17×` more prompt tokens iterating over the full file.

> Corpus builder, baseline agent tools, grader, chart script, and aggregate JSON results live in [benchmarks/wide_bench/](benchmarks/wide_bench/), [wide-bench-v1-base-inkling-mini.json](benchmarks/results/wide-bench-v1-base-inkling-mini.json), and [wide-bench-normalized-272.json](benchmarks/results/wide-bench-normalized-272.json). All numbers above use the unadapted base model, prior to the fine-tuned **Athelas-26B** release.

---

## Quick Start

SourceMedic runs as a local HTTP service (`http://127.0.0.1:47822`) driven by the CLI, Node.js SDK, or HTTP API.

### 1. Start the Service

**Try immediately (no LLM required):**

```sh
# From a clone (requires Python 3.10+ and Node.js 22+ with `cd service && npm ci`)
python3 service/serve.py --mock-mode

# Or with Docker
docker build -t sourcemedic service
docker run --rm -p 127.0.0.1:47822:47822 sourcemedic --mock-mode
```

Mock mode validates shipped native maps and runs deterministic deobfuscation and lifting end-to-end without model credentials.

**With an LLM backend (vLLM / Hugging Face, Tinker, Ollama, llama.cpp, or API):**

```sh
cd service && npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

# vLLM / SGLang (auto-detects --backend vllm on :8000 and queries GET /v1/models):
.venv/bin/python serve.py --base-url http://127.0.0.1:8000

# Hosted Tinker (requires `pip install -r requirements-tinker.txt` and TINKER_API_KEY):
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker

# Ollama, llama.cpp, Gemini, or OpenAI-compatible:
.venv/bin/python serve.py --backend ollama --model athelas-26b
GEMINI_API_KEY=... .venv/bin/python serve.py --backend gemini --model gemini-2.5-flash
```

**With Docker Compose:**

```sh
# Local GPU vLLM sidecar (defaults to Vitamin-Browser/athelas-26b):
SOURCEMEDIC_API_KEY=... docker compose -f service/compose.yaml --profile vllm up --build

# Zero-GPU hosted Tinker:
SOURCEMEDIC_API_KEY=... TINKER_API_KEY=... docker compose -f service/compose.yaml --profile tinker up --build
```

> **Model status:** The fine-tuned **Athelas-26B** Hugging Face weights (`Vitamin-Browser/athelas-26b`) are pending upload. Until then, point `--base-url` / `--model` at any compatible vLLM / OpenAI / Gemini / Ollama / llama.cpp model, or use Tinker with `--checkpoint` / `--allow-base-model`. See [deployment](docs/deployment.md).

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
| `--max-assets <n>` | Cap discovered scripts (default `200` for URLs, `500` for directories) |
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
```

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
| `service/` | Python + Node.js restoration service, Layer-1 lifters, static/differential verifiers, Bubblewrap sandbox, Dockerfile, Compose |
| `benchmarks/` | Wide Bench corpus builder, baseline agent toolkit, grader, chart script, and aggregate results |
| `research/` | Athelas training pipelines, dataset builders, and evaluations sharing `service/src/` |
| `docs/` | Integration, verification, deployment, OpenAPI spec, and charts |

---

## Limits & Security

- **Static URL discovery:** `sourcemedic map <url>` follows `<script src>`, module preloads, and literal same-origin `import()` specifiers. Dynamically computed chunk URLs require a browser capture; inline `<script>` blocks are counted in the report but not mapped.
- **Request limits:** Default HTTP body cap is **16 MiB** (`SOURCEMEDIC_MAX_BODY_BYTES`) and **1.5 MiB** for `screenshot_data_url` (resized to `<= 640×400`). CLI discovery defaults to 200 scripts per URL / 500 per directory (`--max-assets`).
- **Runtime isolation:** Differential testing and `--verify-parity` require Linux with Bubblewrap (`bwrap`) and unprivileged user namespaces. See [deployment](docs/deployment.md) for Ubuntu 24.04 AppArmor and Docker flags.
- **Data handling:** Recovered sources are embedded in `sourcesContent`, and code/context snippets are sent to the configured inference backend.

---

## Docs & Support

- [Integration guide](docs/integration.md) · [Verification contract](docs/verification.md) · [Deployment & backends](docs/deployment.md)
- [OpenAPI spec](docs/openapi.json) · [Changelog](CHANGELOG.md) · [Release guide](docs/releases.md) · [Security policy](SECURITY.md)

Issues and bug reports: [GitHub Issues](https://github.com/Vitamin-Browser/sourcemedic/issues).
