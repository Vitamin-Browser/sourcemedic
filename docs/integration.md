# Integrate SourceMedic

Call SourceMedic from a backend, a build step or a background worker. Keep the
service URL and Bearer key in your backend configuration. The npm package
requires Node.js 22+ and includes TypeScript declarations. See
[deployment](deployment.md) for the service setup.

SourceMedic has one operation: map a shipped JavaScript asset. The answer is a
Source Map v3 whose generated file is the asset, byte for byte, and whose
sources (with `sourcesContent`) are the most readable code SourceMedic could
verify for it.

## Map a whole app

`@vitamin-browser/sourcemedic/app` collects an app's scripts and writes the
output that `sourcemedic map` writes:

- `collectFromDirectory(dir)` finds `.js`, `.mjs` and `.cjs` files (skipping
  `node_modules`) with the map each one points to or sits next to, reads
  `index.html` at the root as the page, auto-discovers `screenshot.{png,jpg,webp}`,
  and extracts executable inline `<script>` blocks as `__inline_N.js` assets by
  default (`includeInline: false` to skip).
- `collectFromUrl(url)` uses headless Chromium/Chrome automatically when
  installed (`browser: 'auto'`, pass `browser: false` / `--no-browser` for
  static HTTP fetch) to capture dynamically loaded same-origin chunks, rendered
  DOM HTML, intercepted JSON API response key schemas (`page.ref_dom.api_schemas`),
  executable inline `<script>` blocks, and a `640×400` JPEG viewport screenshot.
- `mapAssets(client, assets, { page, concurrency, options, prior })` sends the
  app's scripts together in one `mapApp` request when supported so shared
  exports, globals, DOM event triggers, and property keys are restored jointly.
  Failures are returned per script rather than thrown.
- `writeMapOutput(dir, assets, results)` writes each script with a
  `sourceMappingURL` comment, its `.map`, the map's sources under `sources/`,
  Chrome/Firefox DevTools Local Overrides under `devtools-overrides/<host>/<path>`
  (automatically for URLs, or with `--devtools-overrides <origin>`), and
  `sourcemedic-report.json`. Paths from URLs and maps cannot escape `dir`.
- `loadPriorOutput(dir)` reads an earlier `writeMapOutput` directory for
  `mapAssets({ prior })` (see [the next deploy](#the-next-deploy)).

Pass the page (`{ html, url, ref_dom? }`, the rendered DOM if you have it) and
viewport screenshot (`screenshotDataUrl`) whenever you can: the service links
functions to the elements and events that trigger them, summarizes the HTML
page's semantic structure (headings, forms, tables, labels), and conditions
naming on both visual and DOM context.

## The next deploy

Send the previous build of an asset and the map SourceMedic returned for it as
`prior: { code, source_map }`. Each unit of the new build (a top-level function,
class or statement, or a named function inside a bundle wrapper) is matched
token by token to the previous build, where identifiers may differ and nothing
else may. The previous recovery of each unchanged unit is verified again like a
model answer; units it proves skip the model and keep their names. Changed
units are recovered as usual. Names therefore stay stable across deploys, and
unchanged code costs no model calls. `stats.prior_units_matched`,
`prior_units_reused` and `prior_units_changed` report what happened.

`sourcemedic map <target> -o <out> --prior <earlier-out>` does this for a whole
app, matching scripts by path with content hashes in file names ignored
(`app.3f9a1c2e.js` matches `app.7b2d9e10.js`).

## Library indexes and recovery caches

Library code needs no model: index the packages sites ship and give the index
to the service. `build_library_index.mjs --default` builds the default index
of about 150 popular packages (`service/data/library_packages.json`) at
`~/.cache/sourcemedic/library-index.jsonl.gz` (or `SOURCEMEDIC_LIBRARY_INDEX`);
the service reads it whenever it exists, unless `--no-default-index`.

The build is gentle and resumable. Each package is indexed in a child process
with a capped heap (`--heap-mb`, default 1536), one at a time, and only while
`--min-free-mb` (default 8192, or a third of the machine's memory if less) is
available. Each package lands in its own shard (`<index>.shards/`), so an
interrupted build continues where it stopped (`--fresh` starts over). For a
hard ceiling, run it in its own cgroup:

```sh
systemd-run --user --unit sourcemedic-index -p MemoryHigh=3G -p MemoryMax=4G \
  -p MemorySwapMax=0 -p CPUQuota=300% -p CPUWeight=20 -p IOWeight=20 -p Nice=10 \
  node service/scripts/build_library_index.mjs --default
```

An index is loaded by streaming, with token positions packed and long code
kept compressed in memory; formatting variants of one unit are stored once.

```sh
sourcemedic index build --default --quick                       # build default ~150-package index
sourcemedic index status                                        # inspect index path, size & packages
node service/scripts/build_library_index.mjs --default
node service/scripts/build_library_index.mjs -o libs.jsonl.gz --install preact@10 --install lit@3
node service/scripts/build_library_index.mjs -o libs.jsonl.gz --node-modules ./node_modules
python3 service/serve.py --library-index libs.jsonl.gz --recovery-cache cache.jsonl
```

Each package is bundled the ways sites ship it (ES module, IIFE and CommonJS,
ES2015 to ESNext, with and without syntax minification, and terser's
compressor); units of a shipped asset that match are proven against the
package's own code and land in `node_modules/<package>/<file>`, and a module
made entirely of one file's units is shown as that file. A recovery cache also receives every unit a
recovery proves or tests, so the next asset that contains it skips the model.

Either can be an index service instead of a file:
`--library-index https://index.example` (with `--index-api-key` or
`SOURCEMEDIC_INDEX_API_KEY`). `serve.py --serve-index <dir>` hosts one:
`POST /v1/index/lookup {fingerprints, namespaces}` reads the namespaces stored
as `<dir>/<namespace>.jsonl[.gz]` (default `public`), and
`POST /v1/index/publish {namespace, entries}` appends to a writable namespace
(`public` and `--index-read-only` ones refuse) and `POST /v1/index/files {keys,
namespaces}` returns indexed package files by `package@version/path`. Lookups
carry fingerprints, not code. A map request to a server hosting an index may
name the namespaces to read and one to publish to,
`index: {namespaces: ["public", "shared", "tenant-a"], publish: "tenant-a"}`:
a gateway picks them per account (a curated `public` library index, a
`shared` namespace grown from public assets, a tenant's own cache). Every
match is verified on use, so a bad entry costs a failed check, not a wrong
map.

## Client API

`createClient({ baseUrl, apiKey, timeoutMs, retries, fetch })` accepts optional
overrides. The default URL is `http://127.0.0.1:47822` and the default timeout
is 120 seconds; whole-bundle recovery of a large asset can take longer.

- `client.health({ signal })` returns the service health payload.
- `client.map(input, { signal })` maps one script and returns the result or
  throws. `input.code` is required. Optional fields:
  - `filename` (naming context) and `sourcemap` (the map the script shipped
    with, as an object or JSON text);
  - `mode`: `auto` (default), `native`, `recovered` or `normalized`. Any mode
    except `auto` fails instead of falling back;
  - `clusterMode`: `auto` (default: unified rewrite + deterministic manifest on
    literal-heavy and repair units), `rewrite`, or `rename_manifest`;
  - `page` (`{ html?, url?, ref_dom? }`) and `screenshotDataUrl` (naming evidence);
  - `prior` (an earlier build and its map, above);
  - `maxRepairs` (0–3, default 1): repair turns for units whose rewrite was not
    kept, with the verifier's feedback;
  - `allowTested` (default true): keep rewrites that are not proven but pass
    the sandboxed differential test;
  - `verifyParity` with `functionProbes` or `parityHarness`: run the whole
    recovered asset against the original in the sandbox and fail on any
    difference;
  - `maxClusterUnits` and `maxRevisits` (cluster budgets).

The client retries HTTP 429 and 503 up to `retries` times (default 2), honoring
`Retry-After` or backing off exponentially; the service sends those before
inference starts. Other failures are not retried, because a repeated request
can incur another inference charge. The timeout covers all attempts.

## Command line

```sh
sourcemedic map https://app.example.com/ -o maps/               # headless browser capture + DevTools overrides
sourcemedic map https://app.example.com/ -o maps/ --no-browser  # static HTTP fetch only
sourcemedic map dist/ -o maps/ --screenshot page.png --html dist/index.html
sourcemedic map dist/ -o maps-next/ --prior maps/               # the next deploy
sourcemedic map app.min.js -o maps/ --mode normalized           # no model
sourcemedic map lib.js -o maps/ --verify-parity --probes probes.json
sourcemedic index build --default --quick                       # build local library index
sourcemedic index status                                        # check library index status
```

To debug a live site with recovered sources in Chrome DevTools, open
**DevTools → Sources → Overrides → Select folder for overrides** and pick
`maps/devtools-overrides/`.

`map` prints the count of scripts per origin and exits with 2 if any script
could not be mapped, and with 1 for a usage error. The CLI reads
`SOURCEMEDIC_URL`, `SOURCEMEDIC_API_KEY`, `SOURCEMEDIC_TIMEOUT_MS`,
`SOURCEMEDIC_BROWSER`, and `SOURCEMEDIC_LIBRARY_INDEX`. Run
`sourcemedic --help` for every option.

## HTTP and other languages

`POST /v1/map` takes a JSON object with snake-case fields (`code`, `filename`,
`sourcemap`, `mode`, `page`, `screenshot_data_url`, `prior`, `max_repairs`,
`allow_tested`, `verify_parity`, ...) and the optional
`Authorization: Bearer <key>` header. Unknown fields are refused. `GET
/v1/health` reports the backend and isolation. The [OpenAPI
document](openapi.json) describes every field. The [Node](../examples/map.mjs)
and [Python](../examples/map.py) examples map one file, optionally with its
previous build.

To map an app's scripts together, send `assets: [{code, filename, sourcemap?,
prior?, verify_parity?, ...}]` instead of `code`, with the shared options
(`page`, `mode`, `allow_tested`, ...) beside it. Property keys and exports that
cross scripts are then restored in every script that uses them, and the page's
inline scripts (from `page.html`) are read. The response has `results`, one map
result per asset, in order; it is HTTP 200 when any asset was mapped.
`capabilities.app_mapping` in `/v1/health` says whether a service takes app
requests. The CLI and `mapAssets` send one.

## Read the results

A map result has `ok: true`, a `source_map` and an `origin`; `schema_version`
(`sourcemedic.map.v1`) names the response format for information, and clients
check a result by its shape, not by that string. `origin` says where the
readable code came from:

- `native`: the asset shipped with its own map and the map checked out; it is
  returned unchanged and points at the authored sources.
- `recovered`: the model rewrote the asset and every kept rewrite was verified.
  The sources are the recovered modules; the map's `names` carry the recovered
  identifiers.
- `normalized`: recovery was not requested or did not succeed; the map points
  at deobfuscated and normalized code with the shipped names. No model is
  involved.

`report.coverage` and `report.identifier_coverage` are the shares of the
script's tokens and identifiers that map to the readable code. Tokens a
transformation removed (decoded string-array calls, dead code) are unmapped
rather than mapped approximately. `attempts` lists the origins that were tried
first and why they were not used.

A recovered result also has `verification` and `stats`. `verification.units`
counts units by how much of the model's rewrite was kept (see
[verification](verification.md)): `proven`, `partial`, `tested`, `names_only`
and `original`. `verification.rename_check` is the whole-file check of the
renames, `verification.source_map` the map's own check, and
`verification.runtime_parity` is `passed` when you asked for it (a failed
parity run fails the request). `stats` counts model calls, repairs, renamed
and skipped properties, and per-unit outcomes.

| Client error | Meaning |
| --- | --- |
| `rejected` | HTTP 422: no map met the requested mode. Inspect the error message. |
| `http` | Other HTTP failure, such as invalid credentials, an invalid field, oversized input or a busy service. |
| `transport` | The request failed before a response arrived. |
| `invalid_response` | The response was unreadable or did not meet the client contract. |

`SourceMedicError.status` carries the HTTP status and `requestId` the service's
`X-Request-ID`. Invalid arguments throw `TypeError`; aborts and timeouts
propagate the abort reason.
