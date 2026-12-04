# Deploy the SourceMedic service

## Check connectivity locally

Use Python 3.10 or newer. From the repository root:

```sh
python3 service/serve.py --mock-mode
```

In another terminal, run `node cli.js health` or
`curl --fail-with-body http://127.0.0.1:47822/v1/health`. Health reports
`mock_mode` and the model status. Mock mode requires no inference credentials
and returns `status: "mock"` for heal requests. It exercises connectivity only.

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

For isolated runtime verification, provide Linux with Bubblewrap, util-linux
and enabled unprivileged user namespaces. WASM tooling uses WABT when invoked.
Check the isolation requirements on the actual deployment host.

For an existing vLLM-compatible inference server, set the served model name and
base URL. Use the server root without the `/v1` suffix:

```sh
.venv/bin/python serve.py \
  --backend vllm \
  --base-url http://127.0.0.1:8000 \
  --model YOUR_SERVED_MODEL
```

The upstream needs to support the chat-completions fields used by the service,
including log probabilities. A compatible endpoint can still propose poor
names or invalid manifests. Use a small transformation to check the full
inference and verification path. On a live service, HTTP 200 on the health
route confirms the server responds. Model `ready` tracks recent successful
inference.

## Athelas checkpoint

Training is still in progress. This guide will add the Hugging Face model
repository and pinned revision, the base model and tokenizer requirements,
and a tested serving command once the checkpoint is released.

## Authenticate and set limits

The default listen address is `127.0.0.1:47822`. Set
`SLIVERBACK_MODEL_API_KEY` in the service environment to require inbound
Bearer authentication. Non-loopback POST requests require a key. Configure
the application's client with that key using `SOURCEMEDIC_API_KEY` or the
client's `apiKey` option. The service's upstream `--api-key` is separate and
belongs on the service host.

For network access, use TLS and apply your own request budget and
authentication at the application or proxy. The service caps JSON bodies at
2 MiB. `SLIVERBACK_MAX_CONCURRENT_REQUESTS` defaults to 16 and
`SLIVERBACK_REQUEST_TIMEOUT_S` defaults to 30 seconds for socket operations.
The client defaults to a 120-second request timeout. A client timeout can
leave inference running on the service.

SourceMedic sends source and optional context to the configured inference
provider. Choose a provider and retention policy appropriate for that source.
Runtime execution isolation is independent of the service's inference connection.
