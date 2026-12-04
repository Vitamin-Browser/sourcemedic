# Integrating SourceMedic today

SourceMedic recovers readable names from minified JavaScript and HTML, applies
supported renames, and checks the resulting transformation. Athelas proposes names;
the transformation and verification pipeline decides which output can be returned.

For supported function-name/source reflection, see
[reflection-aware recovery](reflection-recovery.md), including the explicit CLI/API
option, runtime checks, production-size experiment, and remaining coverage gaps.

For complete production-app builds, real-backend checks, a source-edit experiment,
and harder compiler variants, see [SPA recovery development evidence](spa-recovery-progress.md).

For application integration, run SourceMedic as a service and call `POST /v1/heal`
from your backend or background worker. This keeps Node, Python, the solver, and
execution isolation on the service host. Your application only needs an HTTP client.
Use the CLI for files and batch jobs. Keep transformation out of the application's
request path until you have measured latency and inference cost on your inputs.

The local npm prerelease provides a typed client and HTTP file CLI. From the
checkout, run `npm pack ./packages/sourcemedic`, then install the resulting
`.tgz` in your Node application. See the [package quickstart](../../packages/sourcemedic/README.md).
The client requires a running service. The operator instructions below use the
current runtime. The [release plan](standalone-release.md) tracks the standalone
service build and the Hugging Face checkpoint handoff.

## Start the service

Run these commands from the repository root. The current package declares Node
`^22.22.2 || ^24.15.0 || >=26.0.0`; Python tooling documents Python 3.10+.
Use the declared Node range and validate the Python version you deploy.

```bash
npm ci
python3 -m venv .venv-sourcemedic
.venv-sourcemedic/bin/python -m pip install z3-solver pillow tinker tinker-cookbook
export SOURCEMEDIC_PYTHON="$PWD/.venv-sourcemedic/bin/python"

# Debian/Ubuntu: required for isolated execution; wabt is for WASM tooling.
sudo apt-get install bubblewrap util-linux wabt
node bin/sourcemedic.mjs --diagnose --json

# Supply TINKER_API_KEY through your environment or secret manager.
node bin/sourcemedic.mjs serve --backend tinker --host 127.0.0.1 --port 47822
```

The service needs permission to use the checkpoint selected by
[`config/release_manifest.json`](../../config/release_manifest.json). A Tinker key
alone does not establish access to that checkpoint. Verify access from the account
that will run the service before integrating live inference. These commands do not
install model weights locally. Other backends require an already provisioned model
and an explicit `--model` / `--base-url`; a model alias does not provision Athelas.

For an explicit checkpoint, the server uses `--athelas-checkpoint`; the file CLI uses
`--checkpoint`. The file CLI also supports `--allow-base-model` for deliberate base
model use. Check `serve --help` and `--help` separately; their flags differ today.

To check HTTP wiring without a key or model requests:

```bash
node bin/sourcemedic.mjs serve --mock-mode --host 127.0.0.1 --port 47822
```

Mock mode returns `status: "mock"` and verification `not_run`. It does not validate
model quality, runtime availability, or all real-request validation paths. The
examples below deliberately reject mock output.

## Make the first request

```bash
curl --fail-with-body http://127.0.0.1:47822/v1/health
curl --fail-with-body http://127.0.0.1:47822/v1/heal \
  -H 'Content-Type: application/json' \
  --data '{"code":"const a=1;console.log(a)","filename":"src/example.js"}'
```

`GET /v1/health` reports `models["athelas-26b"].loaded` and `.ready`. In live mode,
`ready` becomes true after successful inference; a running process or HTTP 200 on
health alone does not establish that inference works. Mock health is marked mock.

These complete examples use only built-in HTTP/file APIs and print the verified
JSON result. They leave the source file untouched:

```bash
node examples/sourcemedic/heal.mjs bundle.min.js
python3 examples/sourcemedic/heal.py bundle.min.js
```

Read the [Node example](../../examples/sourcemedic/heal.mjs) or
[Python example](../../examples/sourcemedic/heal.py) when adapting this to your app.
`SOURCEMEDIC_URL` and `SOURCEMEDIC_API_KEY` configure these examples; they are not
server configuration variables. Both have a 120-second client wait limit. Node
aborts that request on expiry; Python's urllib timeout applies to socket operations,
not an overall job deadline. Neither guarantees cancellation of server inference.
Neither retries automatically, since a repeated request may incur another inference
charge. Preserve the full result with your job, including provenance and verification.

## Authenticate a deployment

For authenticated requests, supply a server-side secret as
`SLIVERBACK_MODEL_API_KEY` before starting the service, or use `--inbound-api-key`.
The current name is retained from the shared model server. Clients send
`Authorization: Bearer <secret>`. This inbound secret is separate from
`TINKER_API_KEY` and upstream `--api-key` credentials.

Loopback is open when no inbound key is set. Non-loopback POST requests require a
key. Put a remote deployment behind TLS and your application's authorization and
job quotas. Keep service and provider credentials in your backend. For a browser
UI, submit work through your app backend; do not embed the service key in frontend
JavaScript. Extra allowed browser origins currently use `SLIVERBACK_CORS_ORIGINS`.

Source code and optional context are sent to the configured inference provider.
Choose a provider and deployment suitable for the code you accept. Runtime sandbox
network isolation does not prevent the service itself from making inference calls.

## Request fields

Send a JSON object with exactly one nonempty `code` or `html` field. Current
validation is permissive in some paths; send the types shown here.

| Field | Type / default | Purpose |
| --- | --- | --- |
| `code` / `html` | string | JavaScript or an HTML document. |
| `filename` | string / `src/app.js` | Naming context; not a destination to write on the server. |
| `manifest_only` | boolean / false | Omit transformed code and source maps. Verification still runs. |
| `pinned_v1_symbols` | object | Scoped binding keys mapped to names for one module. |
| `pinned_virtual_path` | string | Stable virtual path for one module. |
| `verify_parity` | boolean / false | Require supported JavaScript runtime checks to pass. |
| `parity_harness` | string | JavaScript that exercises the original and transformed code. |
| `function_probes` | array / empty | Exported-function exercises, as below. |
| `max_segments` | integer / 6 | Large-bundle segment budget; clamped to 1–10. |
| `max_sub_slices` | integer / 4 | Per-segment slice budget; clamped to 1–6. |
| `use_csp` | boolean / true | Enable refinement. |
| `csp_rounds` | integer / 2 | Refinement rounds; clamped to 0–3. |
| `z3_topk` | integer / 1 | Candidate count; clamped to 1–3. |

Advanced context fields include `fuzzy_warm_priors`, `allow_retrace`, and
`screenshot_data_url`. Local `screenshot_path` is forbidden over HTTP. The server
currently caps JSON request bodies at 2 MiB and screenshot data URLs at 1.5 MiB.

Example with a real CommonJS function exercise:

```json
{
  "code": "function a(b){return b+1}module.exports=a",
  "verify_parity": true,
  "function_probes": [{"target": "module.exports", "args": [4]}]
}
```

For a named ESM export, use a target such as
`globalThis.__wd_esm_exports["add"]`. Async results are awaited. A factory result
can be exercised with `resultArgs`. HTML runtime checks require browser tests and
are rejected by this endpoint; use static HTML processing and your own browser suite.

## Consume the result

Accept a transformation only when `schema_version === "sourcemedic.heal.v1"`,
`ok === true`, `status === "verified"`, `complete === true`, and
`verification.static_rename_checks === "passed"`. If your request required runtime
parity, also require `verification.runtime_parity === "passed"`. Require a string
`code` when requesting transformed output. Store a verified result first, then
promote it through your own tests and deployment process.

| Result | Handling |
| --- | --- |
| Single module or HTML | `manifest`, plus `code` and `sourcemaps` unless `manifest_only`. |
| Large bundle | `modules`, `manifests_by_module`, and executable rebuilt `code` unless `manifest_only`. There is no top-level flat `manifest`. |
| Rejection | `ok: false`, `status: "rejected"`, `complete: false`; no transformed code or landed manifest. Keep the original input. |
| Mock | HTTP success can contain `status: "mock"`; treat as a wiring fixture only. |

The large-bundle path starts above 40,000 JavaScript characters. Keys such as
`s0:a` are module-local: never merge module manifests into one rename dictionary.
Use returned module IDs and paths. Bundle requests reject unscoped pins, unsupported
external dependencies, and work exceeding segment/slice budgets. Budget rejection
occurs before inference and does not silently truncate. Rebuilt bundles currently
have no aggregate source map. Source-map contents may contain original source;
control their exposure along with code and manifests.

`status: "verified"` means supported static rename checks passed, plus runtime
checks when requested. The compatibility field `formally_equivalent` is not a
general proof of JavaScript behavior. Runtime evidence covers supplied exercises,
not all inputs. Missing isolation or unsupported execution cannot count as a runtime
pass. See [the security model](../../SECURITY.md#sourcemedic-execution-and-verification).

## Handle failures and limits

| HTTP status | Current meaning | Client action |
| --- | --- | --- |
| 400 | Malformed JSON or an HTTP input constraint. | Fix the request. |
| 401 | Missing/incorrect inbound key. | Fix service credentials. |
| 404 | Unknown or disabled route. | Check URL and SourceMedic-only mode. |
| 413 | Body or screenshot too large. | Submit a smaller supported input. |
| 422 | Heal rejected, including verification, budgets, and some internal/provider errors. | Inspect `error`; retain original input. |
| 503 | Server busy or hosted inference unavailable. | Apply bounded backoff only under an explicit retry/cost policy. |
| 500 / connection failure | Server or transport error. | Report the failure; inference completion may be unknown. |

Many errors are currently strings, and not every HTTP error uses the heal schema.
Handle transport errors before interpreting a successful heal result. There is no
job ID, idempotency key, progress stream, or server cancellation contract today.

## File CLI

```bash
node bin/sourcemedic.mjs --input bundle.min.js --output healed.js \
  --manifest-out manifest.json --sourcemap-out healed.js.map
```

For runtime checks, add `--verify-parity` and files via `--function-probes` and/or
`--parity-harness`. Start with a single module before unbundling entire applications.
Live browser capture is coupled to other Vitamin tooling and is outside this
standalone onboarding path. WASM pseudocode and experimental lifting have separate
requirements; see the root README and CLI help before using them.

The [OpenAPI document](openapi.json) describes the standalone HTTP interface.
Standalone mode validates source selection and primitive option types before both
mock and live inference. The client exposes camelCase options for common fields.
For advanced wire options, use HTTP directly.
