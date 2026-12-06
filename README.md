# SourceMedic

SourceMedic produces a working source map for a web app you only have the shipped
JavaScript for: minified, obfuscated or compiled. Point it at a build directory or
a live URL. For every script it writes a Source Map v3 whose generated file is that
script, byte for byte, and whose sources are readable code: the app's own sources
when a valid map shipped with it, otherwise code SourceMedic recovered.

```sh
npx sourcemedic map https://app.example.com/ -o maps/
npx sourcemedic map dist/ -o maps/
```

```
maps/
  assets/index-4f2a.js        the shipped script, plus a sourceMappingURL comment
  assets/index-4f2a.js.map    its source map
  sources/assets/index-4f2a.js/src/...   the readable code the map points to
  sourcemedic-report.json     origin and coverage for every script
```

Load the annotated scripts, or attach the maps in your browser's devtools, and
stack traces, breakpoints and the debugger show readable code.

## Where the readable code comes from

Each script gets the best map available, in this order. The report records which
one each script got and why the others were not used.

| Origin | When | What the map points to |
| --- | --- | --- |
| `native` | The script shipped a map (comment, `SourceMap` header or `.map` next to it) that checks out against its bytes | The authored sources, unchanged |
| `recovered` | Inference is available and the result verifies | Recovered code: model-proposed names, deobfuscated, bundles split into modules |
| `normalized` | No inference, or healing was rejected | Deobfuscated, formatted code with the shipped names; no model involved |

Recovery uses the page as evidence: its visible text, controls and which
functions its buttons, inputs and forms trigger. Every rename is checked by
scope analysis before it is used, and a rejected result never reaches the map.

## How good the maps are

Every map is checked against the shipped bytes: a mapped token must land on a
token of the same kind and, apart from renamed identifiers, the same text. Maps
that fail are not returned. On the frozen synthetic benchmark (33 scripts), the
deterministic `normalized` maps cover:

| Input | Shipped tokens mapped | Shipped identifiers mapped |
| --- | --- | --- |
| Minified | 97% | 99.7% |
| Compiled (TypeScript/JSX output) | 97% | 99.7% |
| Obfuscated | 39% | 46% |

For obfuscated input, the rest is the string array, decoder calls and dead code
that deobfuscation removes. Those bytes stay unmapped rather than being mapped
approximately. Compiled input maps to readable JavaScript, not back to its
TypeScript or JSX, unless the authored map shipped.

## Use it from code

Requires Node.js 22 or newer and ESM.

```sh
npm install @vitamin-browser/sourcemedic@next
```

```js
import { createClient } from '@vitamin-browser/sourcemedic';
import { collectFromUrl, mapAssets, writeMapOutput } from '@vitamin-browser/sourcemedic/app';

const client = createClient({ baseUrl: process.env.SOURCEMEDIC_URL, apiKey: process.env.SOURCEMEDIC_API_KEY });
const { assets, page } = await collectFromUrl('https://app.example.com/');
const results = await mapAssets(client, assets, { page });
await writeMapOutput('maps', assets, results);

// One script:
const { origin, source_map } = await client.map({ code, filename: 'app.min.js', page: { html } });
```

Over HTTP, `POST /v1/map` maps one script and `POST /v1/heal` returns the
recovered code with its map. See [integration](docs/integration.md) and the
[OpenAPI document](docs/openapi.json).

## Run the service

The CLI and client talk to a SourceMedic service, by default
`http://127.0.0.1:47822`. From a clone of this repository:

```sh
python3 service/serve.py --mock-mode    # no model: native and normalized maps only
```

or `docker build -t sourcemedic service && docker run --rm -p 127.0.0.1:47822:47822 sourcemedic --mock-mode`.
Mock mode maps every script without inference, so `sourcemedic map` works end to
end. For recovered names, run the service against an inference backend
([deployment](docs/deployment.md)). The Athelas checkpoint and its Hugging Face
release are pending.

## Limits

- `sourcemedic map <url>` follows script tags, module preloads and literal
  `import()` specifiers on the same origin. Chunks loaded through computed URLs
  (most webpack runtimes) need a browser capture; inline scripts are counted in
  the report but not mapped.
- One request handles one script of at most 2 MiB; bundles above 40,000
  characters are split into at most 10 modules.
- Embedded `sourcesContent` contains the recovered code. Treat it as sensitive
  when the input is.

## Documentation

- [Integrate with Node.js, Python or HTTP](docs/integration.md)
- [What is verified, and its limits](docs/verification.md)
- [Deploy the service and configure inference](docs/deployment.md)
- [HTTP contract](docs/openapi.json) · [Changelog](CHANGELOG.md) · [Maintainer guide](docs/releases.md)

For help or bugs, open a [GitHub issue](https://github.com/Vitamin-Browser/sourcemedic/issues).
Report vulnerabilities through the [security policy](https://github.com/Vitamin-Browser/sourcemedic/security/policy).
