# Changelog

## Unreleased

Breaking: SourceMedic has one operation, `POST /v1/map`. `/v1/heal`,
`client.heal()` and `sourcemedic heal` are gone, together with name manifests,
the collision solver and its request fields (`use_csp`, `manifest_only`,
`solver`, `refine`, `auto_escalate`, pinned symbols, segment budgets).

- Source maps for the shipped app. `sourcemedic map <dir|url|file> -o <dir>`
  and `@vitamin-browser/sourcemedic/app` collect an app's scripts and write,
  for each, a Source Map v3 whose generated file is the shipped script, the
  readable sources, an annotated copy and a report. `client.map()` maps one
  script: a shipped map that checks out is kept (`native`), otherwise the
  script is recovered (`recovered`), otherwise it is mapped to deobfuscated,
  formatted code without a model (`normalized`).
- Recovery rewrites whole units (functions, classes, statements, and named
  functions inside bundle wrappers) a cluster at a time, starting from DOM
  handlers and exports, and keeps of each rewrite what verification allows:
  `proven` (alpha-equivalent, exactly or after canonicalization), `partial`
  (the proven statements), `tested` (a sandboxed differential test found no
  difference; off with `allow_tested: false`), `names_only` or `original`.
  Units that fall short get located feedback for up to `max_repairs` repair
  turns. `verification.units` counts the tiers.
- Names for shared bindings are anchored at the unit that proposed them,
  pooled per binding and applied once, scope-aware, over the whole file, then
  checked as a whole. Shorthand properties and exports keep their external
  names; names a program can observe (`.name`, function source) are found by
  whole-file value flow and kept.
- Minified property keys are restored file-wide where a whole-file value-flow
  analysis shows that every object carrying the key stays inside the file.
  Bundles are analyzed module by module (each factory is an entry point), and
  the analysis is bounded by a work budget, past which nothing is renamed.
- `prior: {code, source_map}`: a previous build and its map. Units the new build
  did not change reuse their previous recovery once it verifies again, keeping
  names stable across deploys and skipping the model. `sourcemedic map --prior
  <earlier-output>` and `loadPriorOutput()` do this for a whole app.
- Page context: `page: {html, url}` gives the model the page's visible text,
  controls and which functions its elements trigger. The CLI and app collector
  send the page they fetched or `index.html`.
- Obfuscated input is deobfuscated (string decoders resolved in the sandbox)
  with an exact map, so maps point at the shipped bytes.
- Training rows are built with the production request, prompt and assessor;
  research holds no copies of service code.
- Client: retry HTTP 429 and 503 (which the service sends before inference) with
  backoff and `Retry-After`; expose the service request ID as
  `SourceMedicError.requestId`; add `retries`, `maxRepairs`, `allowTested` and
  `prior`.
- Service: serve only `/v1/health`, `/v1/map` and `/metrics`, read
  `SOURCEMEDIC_*` environment variables (legacy `SLIVERBACK_*` names still
  work), self-check Bubblewrap isolation at startup and report it in health,
  emit JSON access logs with request IDs, expose Prometheus metrics, drain
  in-flight requests on SIGTERM, check screenshot dimensions before decoding,
  and accept JSON bodies up to `SOURCEMEDIC_MAX_BODY_BYTES` (16 MiB).
- Add a Dockerfile, a compose file and a CI workflow for the client, service
  tests, a mock-mode smoke test and the container image.
- Adopt the MIT license for the repository and future npm releases.
- Document installation, integration, deployment, verification, release and support.

## 0.1.0-alpha.1

- Publish the scoped npm package through GitHub Actions with npm Trusted Publishing
  and signed provenance.

## 0.1.0-alpha.0

- Publish the first prerelease with a typed Node.js client and the
  `sourcemedic health` and `sourcemedic heal` commands.
