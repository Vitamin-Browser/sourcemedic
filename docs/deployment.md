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

For an existing vLLM- or SGLang-compatible server, point SourceMedic at the server root without the `/v1` suffix. When `--model` is omitted, SourceMedic queries `GET /v1/models` automatically (falling back to the Hugging Face model pinned in `service/config/release_manifest.json`):

```sh
# 1. Serve Athelas-26B (once published to Hugging Face) or any compatible model:
vllm serve Vitamin-Browser/athelas-26b --max-model-len 32768 --limit-mm-per-prompt '{"image":1}'

# 2. Start SourceMedic (auto-detects --backend vllm on :8000 and the served model):
.venv/bin/python serve.py --base-url http://127.0.0.1:8000
```

For zero-GPU hosted inference on **Tinker**, install `requirements-tinker.txt` and export `TINKER_API_KEY`:

```sh
.venv/bin/python -m pip install -r requirements-tinker.txt
TINKER_API_KEY=... .venv/bin/python serve.py --backend tinker
```

`--backend tinker` automatically resolves the pinned `tinker://` checkpoint from `service/config/release_manifest.json` (or override with `--checkpoint` / `SOURCEMEDIC_CHECKPOINT`, or pass `--allow-base-model` to run on the base model). For local consumer hardware, `--backend ollama` (default `http://127.0.0.1:11434`, `--model athelas-26b`) and `--backend llamacpp` (default `http://127.0.0.1:8080`) work out of the box, and `--backend gemini` reads `GEMINI_API_KEY`.

When `--backend` is omitted (`auto`), SourceMedic selects:
1. `vllm` if `--base-url` / `SOURCEMEDIC_BASE_URL` is set,
2. `tinker` if `TINKER_API_KEY` or `--checkpoint` / `SOURCEMEDIC_CHECKPOINT` is set,
3. `gemini` if `GEMINI_API_KEY` / `GOOGLE_API_KEY` is set,
4. `openai` if `OPENAI_API_KEY` is set,
5. otherwise `vllm` against `http://127.0.0.1:8000`.

The upstream needs to support the chat-completions fields used by the service (structured JSON schema; `logprobs` is optional and degrades cleanly without dropping JSON-schema decoding). A compatible endpoint can still propose poor names or invalid code, which verification then refuses. Map a small asset with `mode: "recovered"` to check the full inference and verification path. On a live service, HTTP 200 on the health route confirms the server responds. Model `ready` tracks the most recent recovery.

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

[service/compose.yaml](../service/compose.yaml) supports three modes: connecting to an external OpenAI-compatible server, starting a local GPU `vllm` sidecar (`--profile vllm`, defaulting to `Vitamin-Browser/athelas-26b`), or running hosted Tinker inference (`--profile tinker`, building with `INSTALL_TINKER=1` and reading `TINKER_API_KEY`).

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

## Athelas checkpoint

The fine-tuned **Athelas-26B** release (merged Hugging Face weights + LoRA adapter + pinned revision + Tinker sampler URI) is configured centrally in [service/config/release_manifest.json](../service/config/release_manifest.json) and tracked in [service/config/athelas-compatibility.json](../service/config/athelas-compatibility.json). Once the Hugging Face upload is live:

- **vLLM / SGLang / Hugging Face:** `vllm serve Vitamin-Browser/athelas-26b --max-model-len 32768 --limit-mm-per-prompt '{"image":1}'` followed by `python3 service/serve.py` (or `SOURCEMEDIC_API_KEY=... docker compose -f service/compose.yaml --profile vllm up`).
- **Tinker (hosted):** `TINKER_API_KEY=... python3 service/serve.py --backend tinker` (resolves `checkpoints.athelas-26b` automatically; override with `SOURCEMEDIC_CHECKPOINT` / `--checkpoint`, or pass `--allow-base-model` for the base model).
- **Ollama / llama.cpp:** Serve the GGUF export and run `python3 service/serve.py --backend ollama --model athelas-26b` or `--backend llamacpp --base-url http://127.0.0.1:8080`.

Until the Hugging Face weights are published, point `--base-url` / `--model` at your own vLLM / OpenAI-compatible / Gemini (`GEMINI_API_KEY`) / Ollama / llama.cpp server, or use Tinker with `--checkpoint` / `--allow-base-model`.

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
| `SOURCEMEDIC_MAX_CONNECTIONS` | 64 | Connection threads (at least 4 × concurrent requests) |
| `SOURCEMEDIC_REQUEST_TIMEOUT_S` | 30 | Socket read and write timeout |
| `SOURCEMEDIC_DRAIN_TIMEOUT_S` | 60 | On SIGTERM or SIGINT, how long in-flight requests may finish |
| `SOURCEMEDIC_MAX_BODY_BYTES` | 16777216 | Largest JSON body accepted (413 beyond it) |
| `SOURCEMEDIC_CORS_ORIGINS` | unset | Comma-separated extra browser origins |
| `SOURCEMEDIC_ACCESS_LOG` | 1 | Set to 0 to turn off access logs |

The older `SLIVERBACK_MODEL_API_KEY`, `SLIVERBACK_MAX_CONCURRENT_REQUESTS`,
`SLIVERBACK_REQUEST_TIMEOUT_S` and `SLIVERBACK_CORS_ORIGINS` names are still
read when the `SOURCEMEDIC_` variable is unset.

For network access, put the service behind a reverse proxy that terminates
TLS and applies request budgets, per-client rate limits and timeouts for
headers and bodies. The service caps JSON bodies at 16 MiB (`SOURCEMEDIC_MAX_BODY_BYTES`) and requires a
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
