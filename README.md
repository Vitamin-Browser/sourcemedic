# SourceMedic

**SourceMedic is an agentic JavaScript restoration harness** that turns minified, bundled, compiled, or obfuscated production scripts into readable, debuggable source code—complete with **verified, byte-accurate Source Map v3 files**.

General-purpose coding agents struggle when asked to reverse-engineer shipped bundles and emit valid DevTools source maps: they burn hundreds of thousands of context tokens scripting ad-hoc AST transforms, lose byte alignment, or silently break semantics. SourceMedic wraps model inference in a specialized restoration, repair, and formal-verification harness—combining deterministic compiler-inverse lifting, whole-bundle DOM/UI indexing, wave-parallel cluster restoration with solver-guided repair, formal AST equivalence proofs, and Bubblewrap differential testing—so unverified hallucinations never reach your code or maps.

---

## Why a Dedicated Harness? (Wide Bench: SourceMedic vs. Tooled `pi` and `opencode`)

To isolate the value of the harness itself, we built **Wide Bench**—**20 web apps × 14 compiler and obfuscation profiles** (`272` total assets across `v0`, unseen `dev-unseen`, and multimodal `v2-archetypes` with live UI screenshots)—and ran a stratified **42-asset comparison** (`3` apps per profile, `2,589` grounded identifier bindings, `215` mangled properties) across **SourceMedic**, **`opencode`**, and **`pi`** on the **exact same unadapted base model** (`thinkingmachines/Inkling-2-Mini` via Tinker, `effort=0.5`, `300s` per-asset cap, zero library index / zero recovery cache).

To keep the comparison genuinely strong and honest, we gave **`pi`** and **`opencode`** a dedicated round of tooling and prompt engineering first: a standalone open-source CLI toolkit in `./tools/` (`inspect-bundle.mjs`, `deobfuscate.mjs` with `webcrack`, scope-safe `emit-map.mjs`, and `verify-map.mjs`), a concise `AGENTS.md` workflow, isolated `HOME`/`XDG_*` for `opencode` (eliminating personal skill/context bloat), and 65k-safe `maxTokens` for `pi`. That upgraded **`opencode`** from `0/12` valid (`12/12` timeouts) in our earlier v0 pilot to **`85.7%` strict-valid**, and **`pi`** from `0/12` strict-valid to **`71.4%` strict-valid**. Even against these well-tooled coding agents, SourceMedic's purpose-built harness still leads decisively on accuracy, reliability, mangled properties, obfuscated bundles, and token cost:

![Wide Bench Harness Comparison: SourceMedic vs tooled opencode and pi on Base Inkling-2-Mini](docs/assets/harness-comparison.png)

| Metric (42 stratified assets, same base `Inkling-2-Mini`) | **SourceMedic** | **`opencode`** *(tooled)* | **`pi`** *(tooled)* | **SourceMedic `normalized`** *(272 assets, 0 LLM)* |
| --- | ---: | ---: | ---: | ---: |
| **Byte-Exact Valid Map (0 token mismatches)** | **42 / 42 (100.0%)** | 36 / 42 (85.7%) | 30 / 42 (71.4%) | **272 / 272 (100.0%)** |
| **Parseable Recovered Sources** | **42 / 42 (100.0%)** | 36 / 42 (85.7%) | 30 / 42 (71.4%) | **272 / 272 (100.0%)** |
| **Runtime Loadable (Stub DOM)** | **90.5%** *(38/38 loadable inputs)* | 85.7% | 71.4% | **95.2%** *(259 / 272)* |
| **Grounded App Bindings Mapped** | **98.1%** | 64.5% | 53.6% | **98.5%** *(17,402 bindings)* |
| **Grounded Bindings Renamed** | **93.7%** | 48.4% | 40.6% | 0.0% |
| **Verified Subtoken F1 (`vF1`)** | **46.0%** *(2.6× opencode / 2.7× pi)* | 17.9% | 17.3% | 0.0% |
| **Exact Identifier Match** | **32.3%** *(3.0×–3.1×)* | 10.4% | 10.8% | 0.0% |
| **Mangled Property Keys Renamed / Prop F1** | **79.5% / 31.3%** *(4.4×–4.5×)* | 29.3% / 6.9% | 29.3% / 7.1% | 0.0% / 0.0% |
| **Mean Prompt Tokens / Asset** | **45.9k** *(6.0× less than opencode)* | 274.9k | 212.6k | **0** |
| **Mean Total Tokens / Asset (Prompt + Output)** | **68.0k** *(4.1× less than opencode)* | 281.0k | 219.5k | **0** |
| **Mean Wall Time / Timeouts** | **68.8s** *(0 timeouts; faster than pi & opencode)* | 144.9s *(3 timeouts)* | 71.1s *(0 timeouts)* | **1.0s** *(0 timeouts)* |

![Wide Bench Verified Subtoken F1 Across All 14 Compiler and Obfuscation Profiles](docs/assets/wide-bench-profiles.png)

**What drives the gap (and where coding agents remain competitive):**
- **Unified `auto` restoration + repair:** SourceMedic disambiguates shadowed local bindings in Layer 1, routes HTML/template-heavy clusters up front to literal-elided compact rename manifests (eliminating verbatim HTML copying), uses full in-context code rewriting elsewhere for idiomatic naming (`32.3%` exact match), and automatically repairs drifting units with Pass-1-seeded rename manifests—pushing `closure_simple` to **`64.4%` vF1** (vs `24.4%`/`22.9%`), `esbuild_es2015` to **`44.6%`** (vs `21.7%`/`29.3%`), and `swc_es5` to **`44.3%`** (vs `41.4%`/`26.4%`).
- **Hard obfuscation & source-map chaining:** Chaining recovered sources through Layer-1 deterministic lifters (`webcrack` + pure AST `js-confuser` base-91 lifting) back to shipped bytes yields **`57.2%` vF1** on `obf_extreme` (vs `13.1%`/`29.1%`), **`56.1%`** on `obf_rc4_split` (vs `11.2%`/`5.4%`), **`53.9%`** on `obf_self_defend` (vs `23.1%`/`23.5%`), **`51.7%`** on `obf_mangled_sa` (vs `8.0%`/`15.9%`), **`49.8%`** on `obf_cff_deadcode` (vs `5.9%`/`6.1%`), and **`6.9%`** on `js_confuser` (vs `0%`/`0%` valid).
- **Mangled properties & Closure `ADVANCED`:** Flow-sensitive local live-range splitting (mini-SSA) in `value_flow.mjs`, family-scoped property naming (`unit_occs`), object-literal family samples, and dead-slot splitting push `terser_mangle_props` to **`42.5%` vF1 / `35.7%` prop F1** (vs `14.8%`/`0%`) and `closure_advanced` to **`11.1%` vF1 / `22.5%` prop F1** (vs `1.9%`/`3.7%` vF1).
- **Multimodal UI grounding (`v2-archetypes` split, 12 assets with screenshots):** SourceMedic reaches **`48.3%` vF1** (`47.1k` prompt tokens, `0` unrenamed fallback units) versus `21.4%` (`183.7k`) for `opencode` and `20.6%` (`154.1k`) for `pi`.
- **Bounded prompt cost & reliability:** General coding agents accumulate full tool transcripts (`213k–275k` avg prompt tokens, spiking past **`1.07M–1.17M`** on `js_confuser`), whereas SourceMedic dispatches small graph-indexed clusters (`45.9k` avg prompt tokens, `68.8s` mean wall time) and guarantees `100%` byte-exact maps across all 14 profiles.
- **Where general agents stayed close:** On tiny single-file `terser_mangle` (`20.3%` SM vs `20.1%` OC vs `21.0%` PI) and `webpack5_mangle_exports` (`21.7%` SM vs `35.7%` OC vs `23.0%` PI), `opencode` edged ahead on small unseen webpack bundles by spending **17× more prompt tokens** (`179k` vs `10.5k` avg on `dev-unseen`) iterating over the full file in chat.

> Corpus builder, standalone `./tools/` baseline toolkit, multi-source + property grader, chart script, and raw JSON results live in [benchmarks/wide_bench/](benchmarks/wide_bench/), [benchmarks/results/wide-bench-v1-base-inkling-mini.json](benchmarks/results/wide-bench-v1-base-inkling-mini.json), and [benchmarks/results/wide-bench-normalized-272.json](benchmarks/results/wide-bench-normalized-272.json). Earlier v0 pilot results remain archived in [benchmarks/harness_comparison/](benchmarks/harness_comparison/). All numbers above use the **unadapted base `Inkling-2-Mini`** model—before fine-tuning Athelas.

---

## Core Strengths

- **Drop-in DevTools debugging:** Every output `.map` targets the exact shipped script bytes. Attach the maps or load the annotated scripts in browser DevTools for readable stack traces, breakpoints, and variable inspection.
- **Grounded in live UI & DOM context:** Pass the page HTML (and optionally a live screenshot) so the harness links buttons, inputs, forms, and DOM/JSX event listeners directly to the handler functions they invoke.
- **5-tier verification ratchet:** Every unit rewrite is formally checked or sandbox-tested before acceptance (`proven` → `tested` → `partial` → `names_only` → `original`), and whole-file Andersen value-flow analysis guarantees minified property keys are renamed only where objects never escape or undergo reflection.
- **Graceful offline & incremental operation:** Preserves valid shipped native maps unchanged, reuses verified recoveries for unchanged units across builds, and falls back cleanly to zero-LLM deterministic lifting (`normalized`) when offline or in `--mock-mode`.

---

## How the Agentic Harness Works

```text
Shipped JS (+ optional HTML & screenshot)
  │
  ├─► 1. Native Map Check ───────► Valid shipped map? Return unchanged (`native`)
  │
  ├─► 2. Layer-1 Deterministic Lifting (0 LLM tokens)
  │      Sandboxed deobfuscation (string-array decoding, dead-code pruning),
  │      constant folding, multi-declarator & comma splitting, control-flow & JSX lifting
  │      └─► Fallback exit when offline / mock mode (`normalized`)
  │
  ├─► 3. Whole-Bundle & UI/DOM Indexing
  │      DOM/JSX event-trigger graph + page/screenshot context +
  │      call/callback graph + latent domain types + known units from library
  │      indexes, recovery caches and the previous build + module cutting by
  │      bundler wrappers, library anchors and contiguous segments
  │
  ├─► 4. Wave-Parallel Agentic Restoration & Repair Loop
  │      ┌──────────────────────────────────────────────────────────────┐
  │      │ Pop top-priority dirty clusters (DOM roots & exports first)  │
  │      │   ─► Guided JSON-schema / multimodal LLM inference           │
  │      │   ─► Per-unit 5-tier verification ratchet                    │
  │      │   ─► Located solver/counterexample feedback ─► Repair turn   │
  │      │   ─► Propagate verified names, types & callee hints across   │
  │      │      neighboring clusters until fixed point                  │
  │      └──────────────────────────────────────────────────────────────┘
  │
  └─► 5. Whole-File Safety & Source Map v3 Assembly (`recovered`)
         Scope-checked program renames + value-flow escape analysis for
         minified property keys + optional Bubblewrap runtime parity +
         byte-validated Source Map v3
```

### Verification Ratchet & Coverage

![SourceMedic 5-Tier Verification Breakdown and 272-Asset Normalized Coverage](docs/assets/verification-and-coverage.png)

Every unit passes through a strict verification ladder before assembly (breakdown across all **548 function units** and **164 repair turns** on the 42-asset Wide Bench with base `Inkling-2-Mini`; **42/42** whole-file rename checks passed):

1. **`proven`** — Exact or canonical AST alpha-equivalence; kept as written (**88.7%**, `486/548`).
2. **`tested`** — Executed against the original inside a Bubblewrap `node:vm` sandbox with `fast-check` generated inputs; kept only when return values, thrown error types, stubbed external calls, and argument mutations all match (**1.8%**, `10/548`).
3. **`partial`** — Statement-level proven merge keeping verified statements and reverting unverified ones (**2.2%**, `12/548`).
4. **`names_only`** — Original structure preserved with the model's scope-safe renames applied via token alignment (**4.4%**, `24/548`).
5. **`original`** — Unchanged fallback (**2.9%**, `16/548`).

Every returned map is then verified token-for-token against the shipped bytes (failing maps are never returned). Across all **272 assets** (`17,402` grounded bindings) of Wide Bench in zero-LLM `normalized` mode:

| Profile Group (272 assets, `sourcemedic-normalized`, 0 LLM) | Strict Valid | Grounded Bindings Mapped | Raw Shipped Tokens Mapped | Mean Wall Time |
| --- | ---: | ---: | ---: | ---: |
| **Minifiers** *(Terser, Terser Props, esbuild ES2015, SWC ES5 — 80 assets)* | **100%** | **99.9%** | **93.5%** | **0.22s** |
| **Closure & Webpack 5** *(Simple, Advanced, Mangled Exports — 52 assets)* | **100%** | **100.0%** | **96.9%** | **0.18s** |
| **`javascript-obfuscator`** *(String Array, Mangled SA, RC4, CFF+Dead, Self-Defend, Extreme — 120 assets)* | **100%** | **97.1%** | **22.8%\*** | **2.00s** |
| **`js-confuser`** *(Medium preset — 20 assets)* | **100%** | **100.0%** | **14.4%\*** | **0.60s** |

- **\*Obfuscated scripts:** Unmapped raw bytes are the string pools, base-91 / RC4 decoders, CFF dispatchers, and self-defending scaffolding stripped during deterministic deobfuscation. SourceMedic leaves deleted scaffolding unmapped rather than emitting approximate mappings (`97.1%` of real app bindings remain mapped across the 120 `javascript-obfuscator` assets, `100.0%` across the 20 `js-confuser` assets, and `98.5%` across all 272 assets).
- **Compiled inputs:** Without a native source map, compiled TypeScript/JSX is recovered to readable JavaScript/JSX (with inferred domain struct names), not the original TypeScript type annotations.

See [What SourceMedic verifies](docs/verification.md) for the full verification contract.

---

## Map Resolution Order

By default (`--mode auto`), every script receives the highest-fidelity map available, recorded in `sourcemedic-report.json`:

| Origin | When it is used | What the map points to |
| --- | --- | --- |
| `native` | The script shipped a valid map (`sourceMappingURL`, `SourceMap` header, or sibling `.map`) that passes structural and coverage checks | The app's original authored sources, unchanged |
| `recovered` | An inference backend is configured and the agentic harness produces a verified result | Structurally restored code: model-proposed names, lifted control flow/JSX, deobfuscated logic, and split modules |
| `normalized` | Running in `--mock-mode`, no inference backend is available, or recovery failed | Deterministically deobfuscated, lifted, and formatted code with shipped names (0 LLM tokens) |

Pass `--mode native`, `--mode recovered`, or `--mode normalized` to require a specific origin and fail instead of falling back.

---

## Quick Start

SourceMedic runs as a local HTTP service (default `http://127.0.0.1:47822`) driven by the CLI, Node.js SDK, or direct HTTP calls.

### 1. Start the Service

**Option A — Zero-LLM Mock Mode (try the pipeline immediately):**

From a clone of this repository (requires Python 3.10+ and Node.js 22+ with `service` dependencies installed):

```sh
python3 service/serve.py --mock-mode
```

Or with Docker:

```sh
docker build -t sourcemedic service
docker run --rm -p 127.0.0.1:47822:47822 sourcemedic --mock-mode
```

Mock mode runs native map validation and Layer-1 deterministic lifting end-to-end with no model credentials required.

**Option B — Full Agentic Recovery (vLLM / Hugging Face, Tinker, Ollama, or API):**

SourceMedic auto-detects your backend (`--backend auto`) and served model (`GET /v1/models`) so setup takes two commands:

```sh
cd service
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

# Local GPU via vLLM (defaults to http://127.0.0.1:8000 and auto-detects the served model):
.venv/bin/python serve.py --base-url http://127.0.0.1:8000

# Or zero-GPU hosted inference on Tinker (requires requirements-tinker.txt + TINKER_API_KEY):
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker

# Or Google Gemini / Ollama / llama.cpp / OpenAI-compatible:
GEMINI_API_KEY=... .venv/bin/python serve.py --backend gemini --model gemini-2.5-flash
```

With Docker Compose (`--profile vllm` for a local GPU sidecar defaulting to `Vitamin-Browser/athelas-26b`, or `--profile tinker` for hosted Tinker):

```sh
SOURCEMEDIC_API_KEY=... docker compose -f service/compose.yaml --profile vllm up --build
```

> **Model status:** SourceMedic's fine-tuned **Athelas-26B** Hugging Face release (`Vitamin-Browser/athelas-26b`) is imminent. Everything above is pre-wired for it; until the weights upload completes, point `--base-url` / `--model` at any vLLM / OpenAI-compatible / Gemini (`GEMINI_API_KEY`) / `llama.cpp` / Ollama server, or run Tinker with `--checkpoint` / `--allow-base-model` (see [deployment guide](docs/deployment.md)).

### 2. Map a Live App, Build Directory, or Script

```sh
# Install the CLI & SDK (requires Node.js 22+)
npm install @vitamin-browser/sourcemedic@next

# Map a live web app, a local build directory, or a single script
npx sourcemedic map https://app.example.com/ -o maps/
npx sourcemedic map dist/ -o maps/
npx sourcemedic map bundle.min.js -o maps/
```

From a local clone without installing from npm, substitute `node cli.js` for `npx sourcemedic`.

### 3. Inspect the Output

```text
maps/
  assets/index-4f2a.js                     # Shipped script + sourceMappingURL comment
  assets/index-4f2a.js.map                 # Validated Source Map v3 targeting the shipped bytes
  sources/assets/index-4f2a.js/src/...     # Recovered readable source files
  sourcemedic-report.json                  # Per-script origin, coverage, and fallback reasons
```

Useful CLI flags:

- `--mode <auto|native|recovered|normalized>` — Pin a single resolution mode.
- `--verify-parity` — Require end-to-end runtime parity in an isolated Bubblewrap sandbox (pair with `--probes <file.json>` or `--harness <file.js>`).
- `--concurrency <n>` — Map scripts in parallel (default `2`).
- `sourcemedic health` — Check service reachability, backend status, and Bubblewrap isolation availability.

Environment variables: `SOURCEMEDIC_URL` (default `http://127.0.0.1:47822`), `SOURCEMEDIC_API_KEY`, `SOURCEMEDIC_TIMEOUT_MS` (default `120000`).

---

## Programmatic Usage

### Node.js SDK (Node.js 22+, ESM, TypeScript types included)

```js
import { createClient } from '@vitamin-browser/sourcemedic';
import { collectFromUrl, mapAssets, writeMapOutput } from '@vitamin-browser/sourcemedic/app';

const client = createClient({
  baseUrl: process.env.SOURCEMEDIC_URL,
  apiKey: process.env.SOURCEMEDIC_API_KEY,
});

// Map an entire web app (one request: keys and exports shared between scripts are restored in all of them)
const { assets, page } = await collectFromUrl('https://app.example.com/');
const results = await mapAssets(client, assets, { page });
await writeMapOutput('maps', assets, results);

// Or map a single script directly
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
| `POST /v1/map` | Map one shipped JS asset (`code`, optional `filename`, `sourcemap`, `page`, `screenshot_data_url`, `mode`, `verify_parity`, `function_probes`, `parity_harness`). Returns `sourcemedic.map.v1`. With `assets: [{code, filename, ...}]` instead of `code`, maps an app's scripts together and returns `results`, one per asset. |
| `GET /v1/health` | Service status, backend info, `capabilities.runtime_isolation` and `capabilities.app_mapping`. |
| `GET /metrics` | Prometheus metrics (requests, latencies, readiness, isolation, drain state). |

See the [OpenAPI 3.1 specification](docs/openapi.json) and [integration guide](docs/integration.md) for full request/response schemas and authentication details.

---

## Repository Layout

| Path | Description |
| --- | --- |
| `index.js`, `app.js`, `cli.js` | Published `@vitamin-browser/sourcemedic` npm package: typed HTTP client, whole-app collector/writer, and `sourcemedic` CLI |
| `service/` | Python + Node.js restoration service: HTTP server, `StructuralRestorer` agentic loop, Layer-1 lifter, DOM/bundle analyzers, formal verifier, Bubblewrap sandbox, and Dockerfile |
| `benchmarks/` | Wide Bench (20 web apps × 14 compiler/obfuscation profiles, standalone `./tools/` baseline toolkit for `pi` and `opencode`, grader, chart generator), v0 benchmark suite, and evaluation results |
| `research/` | Training pipelines, dataset builders, and RL/fixup scripts sharing the exact `service/src/` harness |
| `docs/` | Integration, verification, deployment, OpenAPI spec, charts, and research design documents |

---

## Limits & Security Notes

- **Static URL discovery:** `sourcemedic map <url>` follows `<script src>`, module preloads, and same-origin static or literal `import()` specifiers. Chunks loaded via dynamically computed URLs (e.g., many webpack runtimes) require a browser capture. Inline `<script>` blocks are counted in the report but not mapped.
- **Request limits:** Single HTTP requests are capped at **2 MiB** for the JSON body and **1.5 MiB** for `screenshot_data_url` (resized to `<= 640×400`). CLI collection defaults to at most 200 scripts per URL or 500 scripts per directory (`--max-assets`).
- **Runtime isolation:** Sandboxed differential testing and `--verify-parity` require Linux with Bubblewrap (`bwrap`) and unprivileged user namespaces enabled. See [deployment](docs/deployment.md) for Ubuntu 24.04 AppArmor and Docker configuration.
- **Sensitive source handling:** Generated source maps embed recovered code in `sourcesContent` and send input snippets/context to the configured inference backend. Treat generated maps and backend retention policies with the same care as the input assets.

---

## Documentation & Support

- [Integration guide (Node.js, CLI, HTTP)](docs/integration.md)
- [Verification guarantees & limits](docs/verification.md)
- [Service deployment, inference backends & sandboxing](docs/deployment.md)
- [OpenAPI specification](docs/openapi.json) · [Changelog](CHANGELOG.md) · [Maintainer release guide](docs/releases.md)

Found a bug or need help? Open a [GitHub issue](https://github.com/Vitamin-Browser/sourcemedic/issues).
To report a security vulnerability, see the [security policy](SECURITY.md).
