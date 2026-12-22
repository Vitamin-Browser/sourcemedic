# Deploy the SourceMedic service

## Check connectivity locally

Use Python 3.10 or newer. From the repository root:

```sh
python3 service/serve.py --mock-mode
```

In another terminal, run `node cli.js health` or
`curl --fail-with-body http://127.0.0.1:47822/v1/health`. Health reports
`mock_mode` and the model status. Mock mode requires no inference credentials;
map requests return `native` or `normalized` maps, never `recovered`. It
exercises connectivity and the deterministic path only.

## Use an existing inference server

The service needs a Node.js version within the range in
[service/package.json](../service/package.json), Python 3.10+, and its Python
requirements. Install dependencies from a fresh checkout:

```sh
cd service
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

The Tinker backend also needs `requirements-tinker.txt`.

For isolated runtime verification, provide Linux with Bubblewrap, util-linux
and enabled unprivileged user namespaces. WASM tooling uses WABT when invoked.

For **zero-GPU hosted Athelas-26B inference on Tinker** (recommended), install `requirements-tinker.txt` and export `TINKER_API_KEY`:

```sh
.venv/bin/python -m pip install -r requirements-tinker.txt
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker
# Optional: enable inspectable chain-of-thought reasoning traces (--effort 0.5):
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker --effort 0.5
```

`--backend tinker` automatically resolves the public `tinker://` **Athelas-26B** checkpoint from `service/config/release_manifest.json` (`tinker://f43627e1-9152-5107-b9a1-925cae1a1892:train:0/sampler_weights/athelas-26b`). Override with `--checkpoint` / `SOURCEMEDIC_CHECKPOINT`, or pass `--allow-base-model` to run on the unadapted base model.

Every other model runs behind one OpenAI-compatible interface, `--backend openai_compat`: vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI, or any server with `/v1/chat/completions`. Give the server with `--base-url` (with or without `/v1`; a URL ending in `/v1` or `/openai` is used as the API root) and its key with `--api-key` / `SOURCEMEDIC_UPSTREAM_API_KEY`. When `--model` is omitted, SourceMedic asks `GET /v1/models`. For a local GPU **vLLM** or **SGLang** server:

```sh
# 1. Serve base Inkling-2-Mini (requires vLLM nightly — see https://recipes.vllm.ai/thinkingmachines/Inkling-2-Mini)
#    or any compatible OpenAI-API model:
vllm serve thinkingmachines/Inkling-2-Mini \
  --reasoning-parser inkling \
  --max-model-len 32768 \
  --limit-mm-per-prompt '{"image":1}'

# 2. Start SourceMedic (openai_compat against :8000, asking the server for its model):
.venv/bin/python serve.py --base-url http://127.0.0.1:8000
```

Other servers:

| Server | `--base-url` |
| --- | --- |
| llama.cpp `llama-server` | `http://127.0.0.1:8080` |
| Ollama | `http://127.0.0.1:11434/v1` (e.g. `--model inkling-2-mini`) |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` (`--api-key "$GEMINI_API_KEY"`) |
| OpenAI | `https://api.openai.com/v1` (`--api-key "$OPENAI_API_KEY"`) |

When `--backend` is omitted (`auto`), SourceMedic selects:
1. `openai_compat` if `--base-url` / `SOURCEMEDIC_BASE_URL` is set,
2. `tinker` if `TINKER_API_KEY` or `--checkpoint` / `SOURCEMEDIC_CHECKPOINT` is set,
3. otherwise `openai_compat` against vLLM at `http://127.0.0.1:8000`.

Older backend names (`vllm`, `sglang`, `llamacpp`, `ollama`, `gemini`, `openai`) are refused with this hint: use `--backend openai_compat` with the server's `--base-url`.

The upstream needs to support the chat-completions fields used by the service. A server that refuses an optional field with HTTP 400 gets the request again without it: the field the error names first, otherwise `chat_template_kwargs`, then `reasoning_effort`, then `logprobs`, and only last the strict JSON schema (replaced by plain JSON mode). A server that ignores `n` is asked again for the remaining samples. A compatible endpoint can still propose poor names or invalid code, which verification then refuses. Map a small asset with `mode: "recovered"` to check the full inference and verification path. On a live service, HTTP 200 on the health route confirms the server responds. Model `ready` tracks the most recent recovery.

## Check runtime isolation

At startup the service runs one no-op job through the same Bubblewrap boundary
used for runtime parity checks. The result appears in the startup line and in
health as `capabilities.runtime_isolation`. If the check fails, the service
still starts and static verification still works, but every request with
`verify_parity: true` is rejected with `runtime_isolation_unavailable`. To
refuse to start instead, pass `--require-isolation`.

On Ubuntu 24.04 and later, AppArmor restricts unprivileged user namespaces.
Allow them for Bubblewrap with an AppArmor profile, or set
`kernel.apparmor_restrict_unprivileged_userns=0` if that suits the host.

## Run in a container

The [Dockerfile](../service/Dockerfile) builds an image with Node.js 24,
Python, Bubblewrap, util-linux and WABT. It runs as an unprivileged user.

```sh
docker build -t sourcemedic service
docker run --rm -p 127.0.0.1:47822:47822 sourcemedic --mock-mode
```

To use an inference server, pass the service arguments in place of
`--mock-mode`, and set `SOURCEMEDIC_API_KEY`: in a container the service
listens on all interfaces, and requests from outside loopback need a key.
Build with `--build-arg INSTALL_TINKER=1` for the Tinker backend, or
`--build-arg BUILD_LIBRARY_INDEX=1` to bake the quick default library index
into `/var/cache/sourcemedic/library-index.jsonl.gz` (or mount a host-built
index at `/var/cache/sourcemedic/library-index.jsonl.gz` / set
`SOURCEMEDIC_LIBRARY_INDEX`).

[service/compose.yaml](../service/compose.yaml) supports three modes: running hosted **Athelas-26B** on Tinker (`--profile tinker`, building with `INSTALL_TINKER=1` and reading `TINKER_API_KEY`), starting a local GPU `vllm` sidecar (`--profile vllm`, defaulting to `vllm/vllm-openai:nightly` + `thinkingmachines/Inkling-2-Mini`), or connecting to an external OpenAI-compatible server.

Docker's default seccomp and AppArmor profiles and its masked `/proc` paths
stop Bubblewrap from creating its sandbox. The service then reports
`runtime_isolation: false` and rejects runtime parity requests. To allow
runtime parity, run the container with
`--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined`.
This relaxes the container's own confinement so that Bubblewrap can apply a
stricter sandbox to submitted code. The sandbox has no network, a read-only
view of system directories, no capabilities and resource limits.
Decide whether that trade suits your host. A custom seccomp profile that
allows `clone`/`unshare` with namespace flags is a narrower alternative.

## Athelas-26B model & backends

The fine-tuned **Athelas-26B** model (rank-32 PEFT LoRA on [`thinkingmachines/Inkling-2-Mini`](https://huggingface.co/thinkingmachines/Inkling-2-Mini), Apache 2.0) is published in two places and pinned centrally in [service/config/release_manifest.json](../service/config/release_manifest.json) and [service/config/athelas-compatibility.json](../service/config/athelas-compatibility.json):

| Distribution | Location | Best For |
| --- | --- | --- |
| **Tinker (public checkpoint)** | `tinker://f43627e1-9152-5107-b9a1-925cae1a1892:train:0/sampler_weights/athelas-26b` | Zero-GPU hosted serving via `serve.py --backend tinker` or direct `tinker.ServiceClient` sampling (verified production runtime) |
| **Hugging Face (PEFT LoRA)** | [vitamin-browser/athelas-26b](https://huggingface.co/vitamin-browser/athelas-26b) (`revision: 0cfcdaa8f2f03ca72adb02e670785899f0cbe16b`) | Downloading `adapter_config.json` + `adapter_model.safetensors` (1.48 GB) for inspection, downstream training, or local serving |

### Hybrid reasoning effort (`--effort`)

Athelas-26B is trained across both effort modes:
- `--effort 0.0` (default): direct JSON generation delivering both the highest verified accuracy (`50.7%` Bench-v2 vF1, `55.2%` Wide Bench vF1, `52.1%` Chrome v0 F1, `100%` Chrome parity) and lowest latency (`22.4s` / asset).
- `--effort 0.5` (`SOURCEMEDIC_EFFORT=0.5`): concise inspectable chain-of-thought reasoning traces alongside recovered names.

### Direct Tinker Python SDK usage

```python
import tinker

sampling_client = tinker.ServiceClient().create_sampling_client(
    model_path="tinker://f43627e1-9152-5107-b9a1-925cae1a1892:train:0/sampler_weights/athelas-26b"
)
```

### Self-hosting notes for Hugging Face weights

`thinkingmachines/Inkling-2-Mini` uses a 24-layer looped MoE architecture distributed in mixed NVFP4/MXFP8 precision (see the [official vLLM Inkling-2-Mini recipe](https://recipes.vllm.ai/thinkingmachines/Inkling-2-Mini)). The Hugging Face repo contains the full Tinker-exported rank-32 `all-linear` LoRA adapter (attention projections, routed MoE experts `mlp.experts.{w1,w2,w3}`, and `lm_head`). Because local runtime support for looped-MoE expert LoRA adapters in vLLM/SGLang is still evolving, **Tinker hosted serving** is the verified zero-setup runtime for Athelas-26B today; for fully local GPU execution right now, serve the base `thinkingmachines/Inkling-2-Mini` checkpoint in vLLM nightly (`--profile vllm`) or any other OpenAI-compatible / Ollama / llama.cpp model.

## Authenticate and set limits

The default listen address is `127.0.0.1:47822`. Set `SOURCEMEDIC_API_KEY` in
the service environment to require inbound Bearer authentication.
Non-loopback POST requests require a key. Clients send the same key from
`SOURCEMEDIC_API_KEY` or the client's `apiKey` option. The service's upstream
`--api-key` is separate and belongs on the service host.

| Variable | Default | Effect |
| --- | --- | --- |
| `SOURCEMEDIC_API_KEY` | unset | Inbound Bearer key for `POST /v1/map` and `GET /metrics` |
| `SOURCEMEDIC_MAX_CONCURRENT_REQUESTS` | 16 | Map requests processed at once; others wait up to 2 s, then get 503 `server_busy` |
| `SOURCEMEDIC_MAX_CONNECTIONS` | 64 | Python server only: connection threads (at least 4 × concurrent requests) |
| `SOURCEMEDIC_REQUEST_TIMEOUT_S` | 30 | Socket read and write timeout |
| `SOURCEMEDIC_DRAIN_TIMEOUT_S` | 60 | On SIGTERM or SIGINT, how long in-flight requests may finish |
| `SOURCEMEDIC_MAX_BODY_BYTES` | 268435456 | Largest JSON body accepted (413 beyond it, naming the limit, the size and the remedy). Only a guard against exhausting memory: a whole page of real bundles is far below it |
| `SOURCEMEDIC_CORS_ORIGINS` | unset | Comma-separated extra browser origins. Without an API key, a POST from any other non-local origin gets a 403 |
| `SOURCEMEDIC_ACCESS_LOG` | 1 | Set to 0 to turn off access logs |

The older `SLIVERBACK_MODEL_API_KEY`, `SLIVERBACK_MAX_CONCURRENT_REQUESTS`,
`SLIVERBACK_REQUEST_TIMEOUT_S` and `SLIVERBACK_CORS_ORIGINS` names are still
read when the `SOURCEMEDIC_` variable is unset.

For network access, put the service behind a reverse proxy that terminates
TLS and applies request budgets, per-client rate limits and timeouts for
headers and bodies. The service caps JSON bodies at 256 MiB (`SOURCEMEDIC_MAX_BODY_BYTES`) and requires a
`Content-Length` header. The client defaults to a 120-second request timeout.
A client timeout or disconnect does not stop a recovery that is already running
on the service.

On SIGTERM the service stops accepting connections and answers further
requests on open connections with 503 `server_draining`. It waits for in-flight
requests to finish, for up to the drain timeout, and then exits.

SourceMedic sends source and optional context to the configured inference
provider. Choose a provider and retention policy appropriate for that source.
Runtime execution isolation is independent of the service's inference connection.

## Observe the service

Each request writes one JSON line to stderr with the time, request ID, method,
route, status, latency and any error code. Request bodies and source are never
logged. Clients can send `X-Request-ID` to correlate their own logs; otherwise
the service generates an ID. Either way, it comes back in the `X-Request-ID`
response header. The Node.js client reports it as `SourceMedicError.requestId`.

`GET /metrics` serves Prometheus metrics: responses by route and status,
requests in flight, total request time, model readiness, runtime isolation and
drain state. It needs the Bearer key when one is configured.
