# Changelog

## service 0.1.0-alpha.9

- Assembling a bundle with thousands of functions no longer slows down with the square of their number.
- The OpenAI-compatible client does not send its API key along when a server redirects to another origin.

## sourcemedic 0.1.0-alpha.6

- Page capture runs Chrome in its sandbox, and without it only where Chrome cannot use one (root, most containers).

## service 0.1.0-alpha.8

- **Behaviour change:** without an API key, a POST from a website origin that is neither local nor allowed now gets 403 `cors_origin_forbidden`. Any site the user visited could make a local service do work.
- The equivalence checker also compares arity, modifiers, labels, private names, export bindings and declaration kinds. The deterministic lifter no longer changes behaviour when it folds branches, inlines proxy objects, unrolls dispatchers or lifts JSX.
- Read-only index namespaces ignore case, a `"null"` source map is reported as invalid, and scanning hostile HTML takes linear time.
- Requires `@vitamin-browser/js-ast` 0.1.0-alpha.1.

## sourcemedic 0.1.0-alpha.5

- Sources whose cleaned names collide are all written, instead of overwriting each other.
- URL collection honours `<base href>` and `&amp;`, and no longer fails on malformed `%` escapes or invalid script URLs.
- An existing `sourceMappingURL` comment in the middle of a file is left alone.

## service 0.1.0-alpha.3 (unreleased)

- The Node daemon accepts `unminify` (`mode`: `fast`, `hold`, `safe`) for interactive editing. It uses
  `@vitamin-browser/js-ast`'s cheap source-text hazards. Verified `normalized-map` still runs
  `protectedRenameBindings`.
- **One model interface besides Tinker.** The service's model clients are `openai_compat` and `tinker`
  (`guided_inference.make_model_client(backend, ...)`, classes `OpenAICompatClient` and `TinkerClient`).
  vLLM, SGLang, llama.cpp, Ollama, Gemini and OpenAI are all reached through their OpenAI-compatible
  `/v1/chat/completions` with `--backend openai_compat --base-url ...` (see docs/deployment.md for each
  server's URL). The separate `vllm`, `sglang`, `llamacpp`, `ollama` (native `/api/chat`), `gemini`
  (native `generateContent`) and `openai` backends, and the llama.cpp GBNF `grammar` option (unused), are
  gone; the server refuses those names with a hint. `auto` picks `openai_compat` whenever `--base-url` is
  given, `tinker` when a Tinker key or checkpoint is set, else `openai_compat` against vLLM on :8000; the
  `GEMINI_API_KEY` / `OPENAI_API_KEY` / `OLLAMA_HOST` / `VLLM_BASE_URL` autodetection is gone.
- An OpenAI-compatible server that refuses an optional field with HTTP 400 gets the request again
  without the field its error names (else `chat_template_kwargs`, `reasoning_effort`, `logprobs`, and last
  the strict JSON schema, which becomes JSON mode). A server that ignores `n` is asked again for the rest.
- `TinkerClient.sample_chat`: OpenAI chat completions with tools on Tinker. Messages and `tools` are
  rendered in the model renderer's own tool format and the reply is parsed back into OpenAI `tool_calls`
  (`finish_reason` `tool_calls` / `stop` / `length`); a tool call that cannot be parsed comes back as text
  with a note. A forced `tool_choice` raises `tool_choice_unsupported`; a prompt that fills the context
  raises `ContextWindowExceededError` (`context_length_exceeded`). `DEFAULT_CHAT_MAX_TOKENS` is 8192.
- `StructuralRestorer` sends the JSON schema when the client constrains decoding (`client.guided_decoding`).
- `RenderedChatClient`: the chat rendering, parsing and sample recording `TinkerClient` is built on, for any
  client that samples tokens itself (subclasses implement only the sampling; Vitamin's Fireworks free-tier client
  is one), and `load_cookbook_renderer(model)`.
- Removed: `UnifiedManifestClient` / `UnifiedModelClient` (use `make_model_client`).

## service 0.1.0-alpha.2 / js-ast 0.1.0-alpha.0 (2026-12-09)

- The service's JS normalizer (`service/src/js_normalizer.mjs`) is gone. The `normalized-map` path now uses the new shared package `@vitamin-browser/js-ast` (`js-ast/`), the engine Sliverback and Vitamin run on, with `protectedRenameBindings` and `holdSourceRegions: true`. Stringified functions are still printed exactly as shipped. The normalized text now follows that engine:
  - Reserved words and builtins keep bracket form (`o["default"]`).
  - Error recovery is on when parsing.
  - Input that cannot be parsed is returned as shipped rather than beautified.
- The service declares `devLinks` and has `npm run dev:link` / `dev:unlink` / `dev:status`, like Sliverback and Vitamin, so it can run against the in-repo `js-ast/`. CI links the in-repo `js-ast/` before the service tests.

## 0.1.0-alpha.3 (client) / service 0.1.0-alpha.1

- Limits only guard against catastrophically large input, and fail loudly. The service maps any
  number of scripts in one whole-page request (the 64-asset limit is gone), takes screenshots of any
  size the body allows (Pillow's decompression-bomb guard is the only bound; the 1.5 MiB and
  4096x4096 limits are gone) and takes bodies up to 256 MiB by default (`SOURCEMEDIC_MAX_BODY_BYTES`,
  was 16 MiB). A 413 names the limit, the size and the remedy, and the refused body is drained so the
  client reads the 413 instead of a reset connection. The unit index takes any number of fingerprints.
- The service's JS normalizer no longer fails on every `obj["key"]` (an undefined reserved-word set
  made it return `ok:false`, so the map pipeline silently used un-normalized code).
- `mapAssets` reports every fallback to per-asset requests: the returned array and each result carry
  `wholePage: false`, `fallbackReason` (`exceeds_max_app_bytes`, `payload_too_large`,
  `whole_page_unsupported`) and `fallbackDetail`; a whole-page request that went through has
  `wholePage: true`. It falls back only on 413, 404, 405 and a 400 that refuses `assets`; any other
  400 is reported as the error it is. `maxAppBytes` no longer has a default (was 12 MiB): the whole
  page is always sent and the service's 413 decides. The CLI prints the fallback and records it in the report.
- Errors carry the gateway's `message` and `remedy` beside its error code.
- Script discovery collects every script by default (`--max-assets` was 200 per URL, 500 per
  directory; skipped scripts are now printed as warnings), and a discovered `screenshot.*` of any
  size is used.

## 0.1.0-alpha.2

- `extractSources(result, fallbackPath)` (also re-exported from `/app`) turns a map result
  into sanitized file paths and contents: URI prefixes are stripped and traversal is rejected.
- `createClient({ headers })` and per-call `{ signal, headers }` forward extra request headers.
- New `./cli` and `./package.json` exports, so launchers can run the CLI without path hacks.
- The service engine is published separately as `@vitamin-browser/sourcemedic-service`
  (`service/`, tag `service-v<version>`), so embedders import `@vitamin-browser/sourcemedic-service/<module>.mjs`
  instead of vendoring copies. `runIsolated` takes `{ moduleDir }` for modules that run themselves
  in the sandbox, the sandbox also mounts a hoisting `node_modules`, and rename-hazard bindings match
  by declaring identifier so a second copy of `@babel/traverse` cannot bypass them.
- `mapAssets` accepts `signal`, `headers`, `screenshotDataUrl`, a `prior` function and
  `maxAppBytes`. Oversized app requests, and services that answer 400/404/405/413 to app
  requests, fall back to one request per asset.

## Unreleased (0.1.0-alpha.1 and earlier)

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
- Minified property keys are restored family by family: the sites of a key
  that may touch the same objects are renamed together where a whole-file
  value-flow analysis shows those objects stay inside the file, whatever other
  objects with the key do. Webpack 4 and 5 modules are linked (`require(id)` is
  that module's exports), so a name given where an export is imported renames
  it where it is defined. Keys tested as strings (`'h' in o`) are edited with
  their family. The analysis widens instead of giving up: past 96 values a
  point's values escape, past its work budget the whole analysis does.
- Apps are mapped together: `POST /v1/map` with `assets: [...]`
  (`client.mapApp()`; the CLI and `mapAssets` use it and fall back to one
  request per asset on a service without it). The value flow runs over every
  script at once (shared classic-script globals, ES module imports and dynamic
  `import()`, webpack chunks linked to their runtime), so exports and keys
  shared between files are renamed in all of them, export and import names
  included. Inline scripts of the page and assets kept as shipped are read but
  never edited; top-level names other scripts use keep their names.
  `/v1/health` reports `capabilities.app_mapping`.
- The value flow models strings and enumerated keys as values (computed access
  through a variable, keys compared or concatenated as text), clones small
  helpers per call site (Babel and TypeScript object helpers), resolves
  `this.m()` to the defining class or object, follows props into function
  components (`createElement`, `jsx`), and models `Object.entries`,
  `fromEntries`, `Reflect`, `setPrototypeOf`, `structuredClone` and
  `push.apply`. A key beside a readable name (`{h: height}`) takes it when the
  model proposes none.
- Code compiled from strings is traced (literals, constants, single-caller
  parameters, concatenation, templates, `join`) and parsed: a direct `eval`,
  `Function` or a string timer protects only the bindings its text can name.
  Source text read with `toString` protects the stringified functions, not
  the file, and normalization prints them exactly as shipped. Top-level
  bindings read off the global object in a classic script are protected.
- Known units: every unit is fingerprinted (exact, alpha-equivalent,
  canonical, MinHash) and looked up in library indexes (`--library-index`),
  recovery caches (`--recovery-cache`, which also receive what recovery
  proves) and the previous build, as files or index services. Candidates are
  assessed like model answers, so library code and unchanged code skip the
  model. `service/scripts/build_library_index.mjs` indexes npm packages;
  `--serve-index` hosts `/v1/index/lookup`, `/v1/index/publish` and
  `/v1/index/files`, and a map request may name the hosted namespaces to read
  and publish to (`index: {namespaces, publish}`).
- A default library index of about 150 popular packages, bundled by esbuild
  and terser (`build_library_index.mjs --default`), is read whenever present.
  The build runs one package at a time in a heap-capped child process, waits
  for free memory, and resumes from per-package shards. Loaded indexes keep
  token positions packed and long code compressed (react-dom: 33 KB per entry
  in memory down to 5 KB).
- Fingerprints add a path-context embedding with LSH lookup (`embed`), and a
  function unit is fingerprinted without its name and declaration form.
- Similar matches are salvaged: their names are carried over as a verified
  renames-only floor, and their code is shown in the unit's prompt. Functions
  nested inside a unit are matched and named bottom-up.
- A module settled entirely from one package file is shown as that file (its
  TypeScript source when the package ships maps), with every shipped token
  mapped into it; matches vote on the package version.
- Export maps (esbuild, webpack 4/5, ES export lists) hold a module's exports
  together and name them. On 15 esbuild bundles of the fixture apps they
  raised the mean adjusted Rand index of module cutting from 0.36 to 0.55
  without a library index.
- Modules are cut by bundler wrappers, then library anchors, then contiguous
  segmentation in bundle order (replacing Louvain clustering). Against the
  authored files of six fixture apps, segmentation alone raised the adjusted
  Rand index from 0.32 to 0.50, and a library index of their frameworks raised
  it to 0.77.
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
- Service: serve `/v1/health`, `/v1/map`, `/metrics` and, when hosting an
  index, `/v1/index/*`; read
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
