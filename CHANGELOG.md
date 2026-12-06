# Changelog

## Unreleased

- Client: retry HTTP 429 and 503 (which the service sends before inference) with
  backoff and `Retry-After`; expose the service request ID as
  `SourceMedicError.requestId`; add the `retries` option.
- CLI: read stdin with `-`, write with `--output`, print only code with `--code`,
  and add `--manifest-only`, `--html`, `--filename`, `--verify-parity`, `--probes`,
  `--harness` and `--quiet`. Exit codes now distinguish usage errors (1),
  verification rejections (2) and service or transport errors (3).
- Service: serve only SourceMedic routes (`/v1/health`, `/v1/heal`, `/metrics`),
  read `SOURCEMEDIC_*` environment variables (legacy `SLIVERBACK_*` names still
  work), self-check Bubblewrap isolation at startup and report it in health,
  emit JSON access logs with request IDs, expose Prometheus metrics and drain
  in-flight heals on SIGTERM.
- Service security fixes: model-proposed bundle module paths can no longer
  escape the rebuild directory, and bundle rebuilds can no longer read host
  files. Screenshot dimensions are now checked before decoding. Bundle modules
  that fail to apply are rejected rather than certified. A response marked
  verified must carry the checks the request asked for.
- Service: report `verification.deobfuscation` for obfuscated input and, with
  runtime parity, compare the raw input with the returned code.
- Service: move the whole `/v1/heal` contract into `service/src/heal_service.py`
  (`HealService`) so servers that embed SourceMedic call the same code as the
  standalone server.
- Service: naming confidence is now the joint probability of the whole name,
  and names without log-probabilities have unknown confidence instead of a
  default. Collision resolution maximises the joint likelihood and has a
  greedy baseline (`solver`). Top-K only adds alternatives to the usual answer.
  Low-confidence re-requests pick a rank-based share of names. New request
  fields `solver`, `refine` and `auto_escalate`; responses report the effective
  `csp` settings, model calls per stage and per-name confidences. Operators can
  override CSP settings for every request with `--csp-overrides`.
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
