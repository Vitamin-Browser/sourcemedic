# SourceMedic standalone release plan

Repository audit: 2026-12-04. Publication targets: **npm for the package, Hugging Face
for the Athelas checkpoint**. This is an implementation proposal; package names and
APIs below are not released interfaces. Model refinement and checkpoint promotion
can proceed independently. Do not silently change the released checkpoint while
extracting the package.

## Recommended first release

Start with **one npm package**, `@vitamin-browser/sourcemedic`, with a typed HTTP client at its root, an explicit `/engine` export,
and the `sourcemedic` executable. Make HTTP the first documented integration. The
engine export serves users who already have rename manifests. Preserve the
distinction between generating names and applying/verifying a manifest.

Keep these boundaries inside the standalone repository and npm package:

| Entry point / artifact (proposed) | Consumers | Dependencies and public surface |
| --- | --- | --- |
| `import { createClient } from '@vitamin-browser/sourcemedic'` | Node/TypeScript apps | HTTP client, types, `heal()`, `health()`, caller cancellation. Root import must not load Babel, Python, the solver, or model SDKs. |
| `sourcemedic` CLI | Service operators and batch jobs | Node engine plus packaged Python orchestration. Document an explicit runtime environment setup for `serve` and local transforms; do not install Python dependencies or download weights in npm lifecycle scripts. |
| `import ... from '@vitamin-browser/sourcemedic/engine'` | Tools with existing manifests | Explicit inventory/apply/check exports and source-map types. No inference credentials. Keep experimental internals private. |
| Hugging Face model repository | Runtime operators | Published weights, exact revisions, configuration, tokenizer/template requirements, model card, and tested serving recipe. Weight files stay outside the npm tarball. |

A single npm package still installs its declared Node dependencies even when the
caller only uses HTTP. Remove unrelated app/training dependencies and measure that
cost. If the remaining engine dependency footprint proves burdensome, split a
client-only npm package later. A runtime container can simplify Node/Python/Linux
setup, but should supplement the npm release rather than replace it.

No PyPI publication is needed for this first release; the standard-library HTTP
example already serves Python app integrations. If in-process Python use is a
release requirement, provide a regular package with
`pyproject.toml`, package resources, declared dependencies, a context-managed
`SourceMedic` facade, and `close()` for its clients and Node workers. Do not ask
consumers to mutate `sys.path` or import CLI scripts. Follow the
[Python packaging guide](https://packaging.python.org/en/latest/tutorials/packaging-projects/).

## Findings and release gates

| Priority | Observed state | Change and acceptance criterion |
| --- | --- | --- |
| P0: usable inference | Publication target is Hugging Face, but the current default is a Tinker URI in a combined Vitamin manifest. No Hub loading/resolution path exists in the current client. | Publish a usable artifact at a pinned Hub revision and document its exact base model, format, and serving path. Prove a new user can download, load, and heal through the npm runtime without the training account or a private Tinker checkpoint. |
| P0: independent artifact | `package.json` names `vitamin`, exposes `src/ast_rename_engine.mjs` as `main`, and declares 68 direct dependencies. `npm pack --dry-run --json --ignore-scripts` reports 83 files / 2,041,628 unpacked bytes, excluding installed dependencies. | Create dedicated manifests and an explicit runtime allowlist. Fresh install must serve and heal without browser, gateway, datasets, or training packages. Measure total installed size, not only tarball size. |
| P0: extraction boundary | `bin/sourcemedic.mjs` launches shared Python scripts; the server imports Sliverback harness/prompts at module import time even in `--athelas-only`. Python modules resolve sibling files via repository-relative paths. | Move orchestration behind a SourceMedic package/service entry point. Resolve packaged resources explicitly and remove Sliverback imports from the SourceMedic path. Prove operation from an unrelated working directory. |
| P0: supported CLI surface | File CLI advertises `--url`, `--from-daemon`, and `--watch`. Packaging deliberately excludes some browser/bundler helpers. | Decide which commands ship. Move browser adapters behind optional extras or remove them from standalone help; test every advertised command from the installed artifact. A passing `--help` test alone is insufficient. |
| P0: public contract | HTTP version exists, but no OpenAPI schema or TypeScript declarations. The root npm import is low-level and has no inference facade. | Define request/result schemas and discriminated results for verified single-module, verified bundle, rejected, and mock responses. Publish explicit entry points with types; prevent accidental internal imports using [`exports`](https://nodejs.org/api/packages.html#package-entry-points). |
| P0: validation/errors | `handle_heal()` coerces values using `str`, `bool`, and `int`; mock returns before normal input validation. Broad exception handling turns many provider/internal errors into 422 strings. | Validate before mock/live branching; reject wrong types and conflicting fields. Define stable error codes and distinguish invalid input, verification rejection, provider unavailability, and internal faults. Do not require clients to parse exception text. |
| P0: release metadata | Release ID/prompt metadata cover Vitamin and Smeagol; no root `LICENSE` file accompanies the declared ISC license. | Ship a SourceMedic release manifest with npm/runtime version, Hub repository/full commit, artifact kind and hashes, base-model revision, actual Athelas prompt/schema versions, and verifier version. Include the confirmed license text, model terms, attribution, repository URL, changelog, and SourceMedic support/security policy. |
| P0: independent proof | Existing useful tests import research/training modules or run against repository dependencies. A root packaging test exercises SourceMedic help, rather than a complete installed healing job. | Gate the standalone release on clean-artifact, no-paid-inference contract tests, plus a separately configured live smoke test using only released credentials/resources. Keep research tests in their own job. |
| P1: operational integration | Synchronous HTTP, legacy `SLIVERBACK_*` settings, no public server cancellation/idempotency contract, and health readiness based on past inference. | Add SourceMedic setting aliases with precedence rules, documented deployment limits and cost budgets, request IDs, structured logs without source/secrets, and separate liveness/readiness semantics. Publish a supported host/platform matrix. |
| P1: reproducible artifacts | Scoped keys and source maps depend on the exact input/transformation pipeline; bundle maps are absent. | Include input/content hashes, engine version, and map provenance in saved artifacts. Reject stale pinned manifests or require explicit alignment. Document output filenames and map composition. |

For the API schema, use [OpenAPI](https://spec.openapis.org/oas/) and validate real
responses against it in CI. Describe existing behavior faithfully before tightening
the contract. Preserve `sourcemedic.heal.v1` compatibility or version changes
explicitly. Do not claim a schema exists until it is committed and tested.

## Hugging Face checkpoint handoff

The model work should hand the package work a published repository ID, full commit
SHA, artifact kind, file hashes, base model ID/revision, tokenizer revision, chat
template/renderer and stop sequences, supported context length, license information,
and one tested loading/serving command. Keep library version and model revision
separate so users can pin, reproduce, upgrade, and roll back each independently.
Hub downloads support explicit revisions; pin a full commit rather than `main` in
released metadata. See [Hub download/versioning docs](https://huggingface.co/docs/huggingface_hub/guides/download).

Decide whether the artifact is merged model weights, a PEFT adapter, or another
format before writing the public install recipe. If PEFT, include its adapter
weights and configuration and identify an accessible compatible base model. An
adapter does not contain its base weights; see the
[PEFT checkpoint format](https://huggingface.co/docs/peft/developer_guides/checkpoint).
The current Tinker sampling identifier is not itself a Hub-loadable model. Verify
the exported model loads and produces valid manifests before choosing its runtime.

The Hub model card should state intended use (rename-manifest generation), artifact
format, base model and terms, tested runtime/library versions, hardware and measured
memory requirements, prompt/output contract, evaluations and limitations. Link its
training data provenance and held-out methodology without publishing held-out
examples as quickstart fixtures. Explain that raw model output must go through
SourceMedic's apply/check pipeline. The
[model card guide](https://huggingface.co/docs/hub/model-cards) describes Hub metadata
for base models, licenses, and evaluation context.

For the first supported serving path, provision the pinned Hub artifact in one
tested inference server, then point the existing SourceMedic HTTP inference client
at it with `--backend`, `--model`, and `--base-url`. Confirm that server's chat
template, structured output, logprobs, stop behavior, and token limits match the
client. Do not advertise all existing backend flags as tested Hub compatibility.
Hub hosting does not automatically provide an inference endpoint.

Add Hub-aware release metadata and artifact resolution/provisioning instructions;
do not merely replace a `tinker://` string with a Hub ID. Today
`resolve_athelas_checkpoint()` explicitly validates Tinker URIs, and other backends
expect an already running server. Make download/cache location, revision overrides,
offline/cache behavior, and gated-model authentication explicit in whichever setup
path is implemented. Keep model downloads out of npm installation and client import.

## npm publication contract

The dedicated `package.json` needs the final name/version, description, repository,
homepage/docs and issue links, license, tested Node range, `bin`, public `exports`,
TypeScript declarations, and a narrow `files` allowlist. Include packaged Python
resources and a runtime-only requirements file when the CLI needs them. Tinker
inference currently imports `tinker-cookbook`; it cannot be classified as exclusively
a training dependency while that backend remains supported.

The root export and `/engine` must have separate dependency graphs so importing the
HTTP client does not execute parser or runtime initialization. State ESM support
explicitly and test documented import styles. Do not promise CommonJS or in-browser
inference until those are supported. Ship docs/examples alongside the artifact or
link version-matched docs; the current root `files` allowlist omits the new guide.

Release from the standalone source repository using an npm publishing workflow and
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) where supported.
For a public package built from a public repository, supported trusted-publishing
workflows also provide [provenance](https://docs.npmjs.com/generating-provenance-statements/).
Confirm package/scope ownership and final public access before the first publish.

First pack, inspect, and install the exact tarball into a clean consumer directory.
Run the public import/typecheck and CLI service/heal journey there with repository
paths and developer home credentials unavailable. Publish the release candidate
under an npm prerelease version/tag and test the registry-installed artifact before
promoting the stable tag. Keep the npm dist-tag move and the model release manifest
promotion deliberate; installing an existing npm version must not silently resolve
a different model from a moving Hub branch.

## Small application API

The proposed client should accept `baseUrl`, an optional inbound `apiKey`, a timeout,
and an injectable `fetch` for testing. Provider credentials belong to the runtime.
It should never spawn Python or download weights during import/install.

`heal({ code, filename, verifyParity, functionProbes }, { signal })` should return a
typed verified result or raise a typed transport/service/rejection error. Translate
camelCase options to the existing wire format in one place. Preserve machine error
codes, HTTP status, server request ID, provenance, and verification. Validate the
response schema; reject `status: "mock"` by default. Keep rejection details useful
without treating rejected code as deployable output.

Distinguish a local client timeout from a cancelled server job. Do not automatically
retry inference until retry semantics and duplicate-cost handling are defined.
Start with synchronous requests; add job submission/status/cancel and idempotency
only if measured jobs exceed deployment request limits. SDK cancellation can abort
waiting immediately, while server cancellation needs separate implementation.

The engine API should make the order inventory → propose → apply → check explicit.
Scoped keys must refer to the same normalized input and module. Wrap the current
low-level functions rather than promising every exported helper as stable. A direct
`applyJsManifest()` call is not a replacement for the complete service pipeline or
an automatic formal verification guarantee.

## Documentation structure

Keep the public README short: what it does, supported input/output, one real
quickstart, a before/after example with its verification report, and links below.
Use a real released result and identify its runtime/model revisions. Keep model
training plans and browser product onboarding in their respective projects.

| Document | What readers should be able to do |
| --- | --- |
| `getting-started` | Install a supported artifact, check dependencies, authenticate, perform one real heal, and explain its status. Clearly label mock mode. |
| `integration` | Add Node/TS or Python HTTP calls, handle errors, preserve original input, run as a background job, and persist results. The [current guide](README.md) is the initial draft. |
| `api` | Look up every field, default, limit, result variant, HTTP/error code, authentication method, and compatibility policy; link to the tested OpenAPI contract. |
| `verification` | Understand static checks, abstention, reflection assumptions, parity probes, exclusions, source maps, and what `verified` establishes. |
| `deployment` | Run the image/service, configure upstream and inbound auth separately, check namespaces/isolation, set concurrency/budgets, inspect health, and troubleshoot access. Explain provider data flow. |
| `recipes` | Process a single JS module, handle a bundle without flattening manifests, retain sticky names across revisions, and add CommonJS/ESM parity exercises. |
| `engine` | Use inventory/apply/check with an existing manifest, without model inference. State platform and resource requirements for each operation. |
| `limitations` | Check tested syntax/formats and host OSes; understand HTML browser tests, aggregate bundle map gaps, external dependency restrictions, and experimental WASM lifting. |
| `releases` | Upgrade runtime/client/model independently, reproduce a transformation, find licenses/model terms, and report a defect with a minimal reproducible input. |

Make examples executable and run them against a local deterministic inference
double through the real transformation/verifier. Use tiny authored fixtures, not
held-out evaluation examples. Keep externally sourced examples traceable and apply
the repository's project freshness rules to new generated OSS tasks.

## Delivery order

1. Agree the Hub artifact/loading handoff and license terms; confirm npm name/scope
   ownership. Keep checkpoint promotion with the model work.
2. Extract runtime/core boundaries and build independent artifacts. Make the current
   one-module service journey pass from a clean install before expanding features.
3. Validate and freeze the HTTP schema/error model; implement the thin typed client.
4. Publish installation, integration, verification, and deployment docs together
   with executable examples. Run their commands using the npm tarball and pinned
   Hub artifact in CI; the live model smoke can be a separately configured job.
5. Test a new developer's journey with an unrelated app: install → authenticate →
   submit → handle rejection → inspect verification → persist → upgrade. Record
   every undocumented prerequisite and fix it before calling the release stable.

Release checks should include single-module and bundle outputs, module-scoped
manifests, mock rejection, malformed input, auth, budget rejection before inference,
parity exercise/exclusion, missing isolation, worker cleanup, and absence of partial
output. Also install the client into a minimal TypeScript app and import it without
Python or provider credentials. Use the existing SourceMedic contract/security
tests as a foundation, with standalone tests depending only on shipped code.

## Audit validation

The existing SourceMedic contract suite (12 tests), Node release/security checks,
and CSP harness suite (9 checks) passed. Both new HTTP examples passed authenticated
single-module and bundle requests through the real transformation/verifier with a
local deterministic inference double, from a working directory outside the repo.
They also rejected mock HTTP 200 and real HTTP 422 responses without writing output.
Documentation links and example syntax were checked. No paid inference was used.

This verifies the current workspace, not a standalone npm artifact or exported Hub
checkpoint. The audit host ran Node 22.22.1 and Python 3.14.4; its Node version is
below the package's declared minimum. Clean-install CI on declared supported
versions and a smoke test of the actual Hub export remain release gates.

## Implementation update

The first npm prerelease is available as a local tarball. The package under
`packages/sourcemedic` provides the typed ESM client and an HTTP file CLI.
Applications can install it with zero runtime dependencies. The CLI currently
offers `health` and `heal FILE`. The engine subpath and local file transformation
CLI described above remain proposed. Publication still needs a confirmed npm
identity and the actual Hub checkpoint release.

To build an operator installation from this checkout, run
`python3 scripts/build_sourcemedic_runtime.py /tmp/sourcemedic-service` with a
fresh destination. Inside it, install the Node dependencies with `npm ci`,
install `requirements.txt` in a Python virtual environment, then launch
`python serve.py --backend openai_compat --model MODEL --base-url INFERENCE_SERVER`.
The URL is the inference server root. Use `--mock-mode` to check connectivity.
Tinker additionally needs `tinker` and `tinker-cookbook`. Runtime parity needs
the Linux isolation tools described in the integration guide. The assembled tree
contains the HTTP runtime, an Athelas-only checkpoint selection and pinned direct
Node dependencies. The runtime build includes its own npm lockfile. A deployment test of the actual Hub export is still needed.
