# Integrate SourceMedic

Call SourceMedic from a backend, a build step or a background worker. Keep the
service URL and Bearer key in your backend configuration. The npm package
requires Node.js 22+ and includes TypeScript declarations. See
[deployment](deployment.md) for the service setup.

## Map a whole app

`@vitamin-browser/sourcemedic/app` collects an app's scripts and writes the
output that `sourcemedic map` writes:

- `collectFromDirectory(dir)` finds `.js`, `.mjs` and `.cjs` files (skipping
  `node_modules`) with the map each one points to or sits next to, and reads
  `index.html` at the root as the page.
- `collectFromUrl(url)` fetches the page, its `<script src>` and module
  preloads, and same-origin literal imports of those scripts, with their maps
  from `sourceMappingURL` comments or `SourceMap` headers. Inline scripts are
  counted, not mapped.
- `mapAssets(client, assets, { page, concurrency, options })` asks the service
  for one map per script, two at a time by default. Failures are returned per
  script rather than thrown.
- `writeMapOutput(dir, assets, results)` writes each script with a
  `sourceMappingURL` comment, its `.map`, the map's sources under `sources/` and
  `sourcemedic-report.json`. Paths from URLs and maps cannot escape `dir`.

Pass the page (`{ html, url }`, the rendered DOM if you have it) whenever you
can: the service links functions to the elements and events that trigger them
and reads the page's visible text, which improves the recovered names.

## Client API

`createClient({ baseUrl, apiKey, timeoutMs, retries, fetch })` accepts optional
overrides. The default URL is `http://127.0.0.1:47822` and the default timeout
is 120 seconds.

- `client.health({ signal })` returns the service health payload.
- `client.map(input, { signal })` maps one script. `input.code` is required;
  `filename`, `sourcemap` (the map it shipped with), `page`, `screenshotDataUrl`,
  `mode` and the heal options below are optional. It returns
  `{ origin, source_map, report, attempts }` or throws. It works against a
  mock-mode service, where `origin` is `native` or `normalized`.
- `client.heal(input, { signal })` accepts exactly one nonempty `code` or `html`
  string and returns a complete verified result or throws. For JavaScript it
  includes `source_map` for the input.

`mode` is `auto` (default), `native`, `recovered` or `normalized`; any mode
except `auto` fails instead of falling back. Heal options: `filename` (naming
context), `page`, `screenshotDataUrl`, `useCsp`, `manifestOnly` (names only, no
code), `verifyParity` with `functionProbes` or `parityHarness` (runtime checks),
`pinnedSymbols` and `pinnedVirtualPath` (names fixed by an earlier version),
and `maxSegments` and `maxSubSlices` (bundle budgets).

The client retries HTTP 429 and 503 up to `retries` times (default 2), honoring
`Retry-After` or backing off exponentially; the service sends those before
inference starts. Other failures are not retried, because a repeated request
can incur another inference charge. The timeout covers all attempts.

## Command line

```sh
sourcemedic map https://app.example.com/ -o maps/   # a live app
sourcemedic map dist/ -o maps/ --concurrency 4       # a build directory
sourcemedic map app.min.js -o maps/ --mode normalized
sourcemedic heal app.min.js --code -o app.js         # recovered code only
cat app.min.js | sourcemedic heal - > result.json
sourcemedic heal lib.js --verify-parity --probes probes.json
```

`map` prints the count of scripts per origin and exits with 2 if any script
could not be mapped. `heal` exits with 0 for a verified result, 1 for a usage or
input error, 2 when verification rejected the transformation and 3 for other
service, transport or response errors, including mock results. The CLI reads
`SOURCEMEDIC_URL`, `SOURCEMEDIC_API_KEY` and `SOURCEMEDIC_TIMEOUT_MS`. Run
`sourcemedic --help` for every option.

## HTTP and other languages

`POST /v1/map` and `POST /v1/heal` take a JSON object with snake-case fields
(`page`, `screenshot_data_url`, `manifest_only`, `verify_parity`, ...) and the
optional `Authorization: Bearer <key>` header. `GET /v1/health` reports the
backend and isolation. The [OpenAPI document](openapi.json) describes every
field. The [Node](../examples/heal.mjs) and [Python](../examples/heal.py)
examples heal one file.

## Read the results

A map result has schema `sourcemedic.map.v1` and `ok: true`. Its `source_map`
has the shipped script as its generated file. `report.coverage` and
`report.identifier_coverage` are the shares of the script's tokens and
identifiers that map to the readable code. `attempts` lists the origins that
were tried first and why they were not used.

A heal result is usable when it has schema `sourcemedic.heal.v1`, `ok: true`,
`status: "verified"`, `complete: true` and
`verification.static_rename_checks: "passed"`, plus
`verification.runtime_parity: "passed"` if you asked for it. For JavaScript it
also carries:

- `source_map`, the map for the input with the recovered files as sources, and
  `verification.source_map` (`passed`, `failed` or `unavailable`) with
  `source_map_report`;
- `sourcemaps`, one map per recovered file back to the input;
- for bundles (`unbundled: true`), `modules` with a `sourcemap` each and
  `manifests_by_module`.

Keep the original input on rejection. Store the manifest, provenance and
verification with the result.

| Client error | Meaning |
| --- | --- |
| `rejected` | HTTP 422. Inspect the error message and keep the original input. |
| `http` | Other HTTP failure, such as invalid credentials, oversized input or a busy service. |
| `mock` | `heal` received a mock result. |
| `transport` | The request failed before a response arrived. |
| `invalid_response` | The response was unreadable or did not meet the client contract. |

`SourceMedicError.status` carries the HTTP status and `requestId` the service's
`X-Request-ID`. Invalid arguments throw `TypeError`; aborts and timeouts
propagate the abort reason.
