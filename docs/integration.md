# Integrate SourceMedic

Call SourceMedic from a backend or background worker. Keep the service URL and
Bearer key in your backend configuration. The npm package requires Node.js 22+
and includes TypeScript declarations. See [deployment](deployment.md) for the
service setup.

## Client API

`createClient({ baseUrl, apiKey, timeoutMs, fetch })` accepts optional overrides.
The default URL is `http://127.0.0.1:47822` and the default timeout is 120 seconds.
The supplied `fetch` lets a caller provide its own transport in tests.

- `client.health({ signal })` returns the service health payload.
- `client.heal(input, { signal })` accepts exactly one nonempty `code` or `html`
  string. It returns a complete verified result or throws.

Use `filename` to supply naming context and `manifestOnly` to omit output code.
For JavaScript runtime checks, set `verifyParity` and supply `functionProbes`
or `parityHarness`. Use `pinnedSymbols` and `pinnedVirtualPath` for names and
paths associated with one module. `maxSegments` and `maxSubSlices` constrain
bundle processing.

Pass an abort signal to stop waiting for a response. The client submits each
request once. A repeated request can incur another inference charge.

## HTTP and other languages

Use `GET /v1/health` and `POST /v1/heal`. Send a JSON object and the optional
`Authorization: Bearer <key>` header. HTTP fields use snake case, including
`manifest_only`, `verify_parity` and `function_probes`. Advanced fields are
described in the [OpenAPI document](openapi.json).

Run the standalone [Node example](../examples/heal.mjs) or
[Python example](../examples/heal.py) with a JavaScript file. Both use
`SOURCEMEDIC_URL` and `SOURCEMEDIC_API_KEY` and print the verified response.

## Store the result and handle failures

For direct HTTP requests, accept results with schema `sourcemedic.heal.v1`,
`ok: true`, `status: "verified"`, `complete: true` and
`verification.static_rename_checks: "passed"`. If you request runtime parity,
also require `verification.runtime_parity: "passed"`. Mock mode can return
HTTP 200 with a mock status. Keep the original input on rejection.

Single-module results have a manifest and can include source maps. For a bundle
with `unbundled: true`, use `modules` and `manifests_by_module`. Scoped keys
belong to their individual module. Retain the manifest, provenance and
verification output alongside the transformed source.

| Client error | Meaning |
| --- | --- |
| `rejected` | HTTP 422. Inspect the error message and keep the original input. |
| `http` | Other HTTP failure, such as invalid credentials, oversized input or a busy service. |
| `mock` | A mock result came back from the service. |
| `transport` | The HTTP request failed before a response arrived. |
| `invalid_response` | The response was unreadable or did not meet the client contract. |

`SourceMedicError.status` carries the HTTP status when available. Invalid
client arguments can throw `TypeError`. Aborted requests and timeouts propagate
the abort reason.
