# SourceMedic

**SourceMedic is an agentic JavaScript restoration harness** that turns minified, bundled, compiled, or obfuscated production scripts into readable, debuggable source code—complete with **verified, byte-accurate Source Map v3 files**.

General-purpose coding agents struggle when asked to reverse-engineer shipped bundles and emit valid DevTools source maps: they burn hundreds of thousands of context tokens scripting ad-hoc AST transforms, lose byte alignment, or silently break semantics. SourceMedic wraps model inference in a specialized restoration, repair, and formal-verification harness—combining deterministic compiler-inverse lifting, whole-bundle DOM/UI indexing, wave-parallel cluster restoration with solver-guided repair, formal AST equivalence proofs, and Bubblewrap differential testing—so unverified hallucinations never reach your code or maps.

---

## Why a Dedicated Harness? (SourceMedic vs. `pi` and `opencode`)

To isolate the value of the harness itself, we evaluated **SourceMedic**, **`pi`**, and **`opencode`** head-to-head on the **exact same unadapted base model** (`thinkingmachines/Inkling-2-Mini` via Tinker), given the exact same shipped JavaScript + `index.html` page context and pre-installed Babel / `@jridgewell/*` / `esbuild` / `terser` libraries, across **4 web apps × 3 compiler profiles** (12 scripts, 888 grounded identifier bindings, 240s per-asset cap for coding agents):

![Agentic Harness Comparison: SourceMedic vs pi vs opencode on Base Inkling-2-Mini](docs/assets/harness-comparison.png)

| Metric (same base `Inkling-2-Mini` via Tinker) | **SourceMedic** | **`pi`** | **`opencode`** | **SourceMedic `normalized`** *(0 LLM)* |
| --- | ---: | ---: | ---: | ---: |
| **Produced Source Map v3** | **12 / 12 (100%)** | 1 / 12 (8.3%) | 0 / 12 (0%) | 12 / 12 (100%) |
| **Byte-Exact Valid Map (0 token mismatches)** | **12 / 12 (100%)** | 0 / 12 (0%) | 0 / 12 (0%) | 12 / 12 (100%) |
| **Parseable Recovered Sources** | **12 / 12 (100%)** | 1 / 12 (8.3%) | 0 / 12 (0%) | 12 / 12 (100%) |
| **Shipped Identifier Coverage (overall)** | **77.7%** *(92.0% min / 92.6% comp / 48.5% obf)* | 8.3% | 0.0% | 81.5% *(33-script avg)* |
| **Grounded Bindings Renamed** | **60.4%** *(536 / 888)* | 7.1% *(63 / 888)* | 0.0% | 0.0% |
| **Grounded Subtoken F1 (raw / verified)** | **28.1% / 28.1%** *(31.0% on obfuscated)* | 4.0% / **0.0%** | 0.0% / **0.0%** | 0.0% |
| **Exact Identifier Match** | **17.7%** | 3.8% | 0.0% | 0.0% |
| **Mean Wall Time / Timeouts** | **164.5s** *(0 timeouts)* | 221.1s *(9/12 timed out)* | 240.0s *(12/12 timed out)* | **0.7s** *(0 timeouts)* |
| **Mean Completion Tokens (Prompt Tokens)** | **23.5k** *(bounded per-cluster)* | 14.4k *(190.2k prompt)* | 22.2k *(626.1k prompt)* | **0** |

**What drives the gap:**
- **Zero-token deterministic lifting first:** SourceMedic cracks string-array obfuscation, folds constants, splits comma/declaration chains, and lifts control flow/JSX deterministically before spending a single LLM token.
- **Bounded, graph-indexed clusters:** Instead of dumping a whole bundle into an ever-growing chat history (`190k–626k` prompt tokens in `pi`/`opencode`), SourceMedic indexes call sites, DOM/JSX event triggers, and latent domain structs, then dispatches small cohesive clusters in parallel waves.
- **Automated solver-guided repair:** Across the 12 benchmark scripts (145 function units), the verifier drove **68 targeted repair turns** with located AST diffs and counterexamples, landing **95.9% of units as formally `proven` or sandbox-`tested`** with zero unverified rewrites shipped.
- **Byte-accurate map construction:** SourceMedic aligns every token back to the exact shipped bytes and validates every segment before returning; the single map `pi` produced had 9 token mismatches and only 44.8% token coverage.

> Evaluation harness, prompts, Tinker OpenAI-compatible bridge, grader, and raw JSON results live in [benchmarks/harness_comparison/](benchmarks/harness_comparison/) and [benchmarks/results/harness-comparison-v0-base-inkling-mini.json](benchmarks/results/harness-comparison-v0-base-inkling-mini.json). Note that these numbers use the **unadapted base `Inkling-2-Mini`** model—before fine-tuning Athelas.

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

![SourceMedic 5-Tier Verification Breakdown and Byte-Exact Map Coverage](docs/assets/verification-and-coverage.png)

Every unit passes through a strict verification ladder before assembly:

1. **`proven`** — Exact or canonical AST alpha-equivalence; kept as written (**93.1%** of units on base `Inkling-2-Mini`).
2. **`tested`** — Executed against the original inside a Bubblewrap `node:vm` sandbox with `fast-check` generated inputs; kept only when return values, thrown error types, stubbed external calls, and argument mutations all match (**2.8%**).
3. **`partial`** — Statement-level proven merge keeping verified statements and reverting unverified ones (**0.7%**).
4. **`names_only`** — Original structure preserved with the model's scope-safe renames applied via token alignment (**0.7%**).
5. **`original`** — Unchanged fallback (**2.8%**).

Every returned map is then verified token-for-token against the shipped bytes (failing maps are never returned). On the frozen synthetic v0 benchmark:

| Input type | **Recovered** *(base Inkling-2-Mini, 12 scripts)* Tokens / IDs mapped | **Normalized** *(0 LLM, all 33 scripts)* Tokens / IDs mapped |
| --- | ---: | ---: |
| **Minified** (Terser) | **92.6%** / **92.0%** *(100% strict valid)* | **96.6%** / **99.4%** *(100% strict valid, 0.25s avg)* |
| **Compiled** (esbuild + Terser) | **92.7%** / **92.6%** *(100% strict valid)* | **96.5%** / **99.4%** *(100% strict valid, 0.29s avg)* |
| **Obfuscated** (js-obfuscator) | **35.9%** / **48.5%** *(100% strict valid)* | **38.5%** / **45.6%** *(100% strict valid, 1.45s avg)* |

- **Obfuscated scripts:** Unmapped bytes are the string arrays, decoder calls, and self-defending scaffolding removed by deobfuscation. SourceMedic leaves deleted scaffolding unmapped rather than emitting approximate mappings (`100%` of grounded app bindings remain mapped in `normalized` mode; `83.2%` in `recovered` mode).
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

**Option B — Full Agentic Recovery (with an inference server):**

Connect SourceMedic to any vLLM, SGLang, OpenAI-compatible, `llama.cpp`, Ollama, or Tinker backend:

```sh
cd service
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

.venv/bin/python serve.py \
  --backend vllm \
  --base-url http://127.0.0.1:8000 \
  --model YOUR_SERVED_MODEL
```

> **Model status:** SourceMedic's fine-tuned **Athelas** checkpoint and its Hugging Face release are currently in progress. Until release, point `--backend` at your own vLLM / OpenAI-compatible / `llama.cpp` / Ollama server (or Tinker with `--allow-base-model`; see [deployment guide](docs/deployment.md)).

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
| `benchmarks/` | Frozen synthetic v0 benchmark runner, 3-harness comparison (`SourceMedic` vs `pi` vs `opencode`), chart generator, and evaluation results |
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
