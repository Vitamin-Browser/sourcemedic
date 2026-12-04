# OSS source reconstruction benchmark

This protocol asks for a complete readable function or module body, using the
same source-output schema as the broad OSS training corpus. The old v0 rename
benchmark remains a separate compatibility test. Exact original comments,
types, paths and module boundaries are not uniquely recoverable from a lossy
production build.

Application families, pinned revisions and splits are frozen in
`research/oss_wave_v1/manifest.json`. Private source maps establish supervision;
neither maps nor authored targets enter contender prompts. All variants of an
app remain in the same split. Evaluation must use identical cases and inference
budgets for base Inkling Mini, V11 and a new source-output candidate. V11 was
trained for the old naming protocol; performance here measures protocol transfer
as well as code recovery, and cannot alone justify replacing its production API.

## Executable function track

`prepare.mjs PRIVATE_DIRECTORY` qualifies and freezes closed synchronous
functions from development/held-out native production builds. It excludes
unresolved module/receiver dependencies and nondeterminism, requires authored
and compiled behavior to match on deterministic heterogeneous probes, rejects
exception-only, undefined-only and constant observations, and requires a code
mutation that the probes detect. Raw exclusions and family coverage are saved.
Only a bounded deterministic candidate subset is examined per family.

`run.py --benchmark PRIVATE_DIRECTORY --output PRIVATE_RUN --label LABEL
--checkpoint base|v11|SAMPLER_URI --node SUPPORTED_NODE` saves each unmodified
model response before grading. Strict JSON/schema checks, source compilation and
OS-isolated behavioral parity are reported separately. Generic finite probes
are neither formal equivalence nor full-app tests. An identity output can pass
behavior while earning no source-readability recovery claim.

Behavioral success is necessary but does not measure source usefulness. Blinded
review must assess whether names describe actual roles, control flow is
understandable, paths/grouping are suitable, and unsupported architecture was
invented. Until reviewed, semantic suitability is **unmeasured**. Embeddings are
auxiliary diagnostics; the existing embedder failed its sanity calibration and
cannot supply that missing judgment. Any replacement metric needs independently
reviewed acceptable/incorrect pairs across at least three app families, with
calibration decisions frozen before contender comparison.

## Whole-app track and release status

Whole-app restoration requires a generated project that installs and rebuilds,
resolves imports/assets, preserves reflective string-based lookups, and passes
the same browser journeys as the shipped app (including reload persistence,
routing, network behavior and difficult state transitions). The native OSS
build receipts used for training do **not** qualify this recovery track. That
track is pending; passing the callable track cannot mark it complete.

Report app-macro results and paired app-cluster uncertainty, plus coverage and
exclusions. Never use thousands of correlated bindings as independent trials,
interpret cosine as a percent correct, hide failed outputs, or tune cases on a
contender's answers. The current small callable subset is a development check,
not evidence of reliable arbitrary production-SPA reconstruction.
