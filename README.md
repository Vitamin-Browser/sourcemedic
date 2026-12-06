# SourceMedic

**SourceMedic is an agentic JavaScript restoration harness** that turns minified, bundled, compiled, or obfuscated production scripts into readable, debuggable source code—complete with **verified, byte-accurate Source Map v3 files**.

Rather than trusting a single LLM prompt to rewrite code unchecked, SourceMedic wraps model inference in an automated analysis, repair, and verification harness. It combines deterministic compiler-inverse lifting, whole-bundle call/DOM/UI indexing, an iterative top-down LLM restoration and repair loop, formal AST equivalence proofs, and sandboxed differential testing—so unverified model hallucinations never silently corrupt your code or maps.

---

## Why SourceMedic?

When you need to debug, audit, or understand a web app you only have the shipped JavaScript for:

- **Drop-in DevTools debugging:** Every output `.map` targets the exact shipped script bytes. Attach the maps or load the annotated scripts in browser DevTools to get readable stack traces, breakpoints, and variable inspection.
- **Grounded in real app context:** Pass the page HTML (and optionally a live screenshot) so the harness links buttons, forms, and DOM/JSX events directly to the functions they trigger.
- **Verified, never blindly trusted:** Every rewritten unit passes through a 5-tier verification ratchet (formal AST equivalence → sandboxed property-based differential testing → statement-level proven merge → token-aligned rename salvage → original fallback). Every output source map is validated back against the shipped bytes before it is returned.
- **Stable across deploys:** Give it the previous build and its map (`prior`, or `--prior <earlier-output>`): every unit the new build did not change reuses its previous recovery once it verifies again, so names stay put and unchanged code costs no model calls.
- **Works with or without an LLM:** Keeps valid native source maps unchanged, runs full agentic restoration when an inference backend is connected, and falls back to zero-LLM deterministic lifting when running offline or in `--mock-mode`.

---

## How the Agentic Harness Works

```text
Shipped JS (+ optional HTML & screenshot)
  │
  ├─► 1. Native Map Check ───────► Valid shipped map? Return unchanged (`native`)
  │
  ├─► 2. Layer-1 Deterministic Lifting (0 LLM tokens)
  │      Deobfuscation (sandboxed string decoders, dead-code pruning),
  │      constant folding, control-flow lifting, JSX reconstruction
  │      └─► Fallback exit when offline / mock mode (`normalized`)
  │
  ├─► 3. Whole-Bundle & UI/DOM Indexing
  │      DOM/JSX event-trigger graph + page/screenshot context +
  │      call/callback graph + latent domain types + Louvain module partitioning
  │
  ├─► 4. Top-Down Agentic Restoration & Repair Loop
  │      ┌──────────────────────────────────────────────────────────────┐
  │      │ Pop highest-priority cluster (DOM roots & exports first)     │
  │      │   ─► Guided JSON-schema / multimodal LLM inference           │
  │      │   ─► Per-unit 5-tier verification ratchet                    │
  │      │   ─► Located solver/counterexample feedback ─► Repair turn   │
  │      │   ─► Propagate verified names, types & callee hints to       │
  │      │      neighboring clusters until fixed point                  │
  │      └──────────────────────────────────────────────────────────────┘
  │
  └─► 5. Whole-File Safety & Source Map v3 Assembly (`recovered`)
         Scope-checked program renames + value-flow escape analysis for
         minified property keys + optional Bubblewrap runtime parity +
         byte-validated Source Map v3
```

### Key Harness Stages

1. **Deterministic Lifting (0 LLM tokens):** Before the model sees any code, SourceMedic inverts mechanical compiler and obfuscator patterns—resolving string-array decoders in an isolated sandbox, pruning dead/self-defending code, folding constants (`!0`, `!1`, `void 0`), splitting comma sequences, lifting short-circuit guards and ternaries into `if`/`else` blocks, and reconstructing JSX from `jsx`/`createElement` calls.
2. **Whole-Bundle & Multimodal Context Indexing:** Builds a cross-bundle call graph, infers shared latent domain structs, links HTML/DOM selectors and JSX event props directly to handler functions, optionally attaches a page screenshot, and partitions bundles into cohesive modules via hub-dampened Louvain clustering.
3. **Iterative Cluster-Joint Restoration & Repair:** Visits clusters top-down (starting from DOM event handlers and exports). For each cluster, the harness requests schema-constrained JSON output from the model, evaluates every unit independently, and sends concrete diagnostics (quoted AST diffs, scope hazards, or sandbox counterexamples) back to the model for surgical repair on any unit that fell short. Verified symbols, type names, and top-down callee hints propagate to neighboring clusters and wake them for follow-up passes.
4. **5-Tier Verification Ratchet & Value-Flow Safety:**
   - **`proven`** — Exact or canonical AST alpha-equivalence; kept as written.
   - **`tested`** — Executed against the original inside a Bubblewrap `node:vm` sandbox with `fast-check` generated inputs; kept only if return values, thrown error types, stubbed external calls, and argument mutations all match.
   - **`partial`** — Statement-level proven merge keeping verified statements and reverting unverified ones.
   - **`names_only`** — Original structure preserved with the model's scope-safe renames applied via token alignment.
   - **`original`** — Unchanged fallback.
   - Across the full file, whole-file Andersen value-flow analysis ensures minified property keys are renamed only where objects never escape the file or undergo reflection.
5. **Validated Source Map v3 Output:** Pairs tokens between the readable output and the exact shipped bytes, verifying that every mapped token lands on the same token kind and (aside from renamed identifiers) the same text. Maps that fail validation are never returned.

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

**Option A — Zero-LLM Mock Mode (try the full pipeline immediately):**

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

> **Model status:** SourceMedic's fine-tuned **Athelas** checkpoint and its Hugging Face release are currently in progress. Until release, point `--backend` at your own vLLM / OpenAI-compatible / `llama.cpp` / Ollama server (see [deployment guide](docs/deployment.md)).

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
- `--prior <dir>` — Output of an earlier run: unchanged code keeps its recovery and names (scripts matched by path, ignoring content hashes in file names).
- `--concurrency <n>` — Map scripts in parallel (default `2`).
- `sourcemedic health` — Check service reachability, backend status, and Bubblewrap isolation availability.

Environment variables: `SOURCEMEDIC_URL` (default `http://127.0.0.1:47822`), `SOURCEMEDIC_API_KEY`, `SOURCEMEDIC_TIMEOUT_MS` (default `120000`).

---

## Programmatic Usage

### Node.js SDK (Node.js 22+, ESM, TypeScript types included)

```js
import { createClient } from '@vitamin-browser/sourcemedic';
import { collectFromUrl, loadPriorOutput, mapAssets, writeMapOutput } from '@vitamin-browser/sourcemedic/app';

const client = createClient({
  baseUrl: process.env.SOURCEMEDIC_URL,
  apiKey: process.env.SOURCEMEDIC_API_KEY,
});

// Map an entire web app
const { assets, page } = await collectFromUrl('https://app.example.com/');
const results = await mapAssets(client, assets, { page, concurrency: 4 /* , prior: await loadPriorOutput('maps-previous') */ });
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
| `POST /v1/map` | Map one shipped JS asset (`code`, optional `filename`, `sourcemap`, `page`, `screenshot_data_url`, `mode`, `prior`, `max_repairs`, `allow_tested`, `verify_parity`, `function_probes`, `parity_harness`). Returns `sourcemedic.map.v1`. |
| `GET /v1/health` | Service status, backend info, and `capabilities.runtime_isolation`. |
| `GET /metrics` | Prometheus metrics (requests, latencies, readiness, isolation, drain state). |

See the [OpenAPI 3.1 specification](docs/openapi.json) and [integration guide](docs/integration.md) for full request/response schemas and authentication details.

---

## Baseline Map Coverage & Guarantees

Every returned map is checked token-for-token against the shipped bytes before leaving the service. On the frozen synthetic benchmark (33 scripts), even the **zero-LLM deterministic `normalized` fallback** achieves:

| Input type | Shipped tokens mapped | Shipped identifiers mapped |
| --- | ---: | ---: |
| Minified | 97% | 99.7% |
| Compiled (TypeScript / JSX output) | 97% | 99.7% |
| Obfuscated | 39% | 46% |

- **Obfuscated scripts:** Unmapped bytes are the string arrays, decoder calls, and dead/self-defending code removed by deobfuscation. SourceMedic leaves deleted scaffolding unmapped rather than emitting approximate mappings.
- **Compiled inputs:** Without a native source map, compiled TypeScript/JSX is recovered to readable JavaScript/JSX (with inferred domain struct names), not the original TypeScript type annotations.

For full details on formal equivalence checks, sandboxed differentials, and runtime parity, see [What SourceMedic verifies](docs/verification.md).

---

## Repository Layout

| Path | Description |
| --- | --- |
| `index.js`, `app.js`, `cli.js` | Published `@vitamin-browser/sourcemedic` npm package: typed HTTP client, whole-app collector/writer, and `sourcemedic` CLI |
| `service/` | Python + Node.js restoration service: HTTP server, `StructuralRestorer` agentic loop, Layer-1 lifter, DOM/bundle analyzers, formal verifier, Bubblewrap sandbox, and Dockerfile |
| `benchmarks/` | Frozen synthetic benchmark runner, qualification harness, and evaluation results |
| `research/` | Training pipelines, dataset builders, and RL/fixup scripts sharing the exact `service/src/` harness |
| `docs/` | Integration, verification, deployment, OpenAPI spec, and research design documents |

---

## Limits & Security Notes

- **Static URL discovery:** `sourcemedic map <url>` follows `<script src>`, module preloads, and same-origin static or literal `import()` specifiers. Chunks loaded via dynamically computed URLs (e.g., many webpack runtimes) require a browser capture. Inline `<script>` blocks are counted in the report but not mapped.
- **Request limits:** Single HTTP requests are capped at **16 MiB** for the JSON body (`SOURCEMEDIC_MAX_BODY_BYTES`) and **1.5 MiB** for `screenshot_data_url` (resized to `<= 640×400`). CLI collection defaults to at most 200 scripts per URL or 500 scripts per directory (`--max-assets`).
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
