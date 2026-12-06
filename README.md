# SourceMedic

SourceMedic proposes readable names for minified JavaScript and HTML, applies
scoped renames, and checks the result before returning it. Use the typed Node.js
client, the CLI, or the HTTP API from your application.

The npm package contains the client and CLI. Run the service from this repository
or connect to a service operated by your team. The Athelas checkpoint and its
Hugging Face setup are pending.

## Install the client

Requires Node.js 22 or newer and ESM.

```sh
npm install @vitamin-browser/sourcemedic@next
```

With a live SourceMedic service running:

```js
import { createClient } from '@vitamin-browser/sourcemedic';

const client = createClient({
  baseUrl: process.env.SOURCEMEDIC_URL,
  apiKey: process.env.SOURCEMEDIC_API_KEY,
});
const result = await client.heal({ code: 'const a=1;console.log(a)' });
console.log(result.code);
```

The client defaults to `http://127.0.0.1:47822`. The CLI reads the same
environment variables and prints JSON to stdout.

```sh
npx sourcemedic health
npx sourcemedic heal input.js
npx sourcemedic heal input.js --code -o output.js
```

`sourcemedic --help` lists every option, including stdin input, runtime parity
probes and exit codes.

## Run a connectivity check

Clone this repository and run `python3 service/serve.py --mock-mode` from its
root, or `docker build -t sourcemedic service && docker run --rm -p 127.0.0.1:47822:47822 sourcemedic`.
In another terminal, run `node cli.js health` from the repository root.
Mock mode checks HTTP connectivity. The client rejects mock heal results.

## Documentation

- [Deploy the service and configure inference](https://github.com/Vitamin-Browser/sourcemedic/blob/main/docs/deployment.md)
- [Integrate with Node.js, Python, or HTTP](https://github.com/Vitamin-Browser/sourcemedic/blob/main/docs/integration.md)
- [Read the HTTP contract](https://github.com/Vitamin-Browser/sourcemedic/blob/main/docs/openapi.json)
- [Understand verification and its limits](https://github.com/Vitamin-Browser/sourcemedic/blob/main/docs/verification.md)
- [Review changes and release a version](https://github.com/Vitamin-Browser/sourcemedic/blob/main/CHANGELOG.md) · [Maintainer guide](https://github.com/Vitamin-Browser/sourcemedic/blob/main/docs/releases.md)

For help or bugs, open a [GitHub issue](https://github.com/Vitamin-Browser/sourcemedic/issues).
Report vulnerabilities through the [security policy](https://github.com/Vitamin-Browser/sourcemedic/security/policy).

The software in this repository is available under the [MIT License](https://github.com/Vitamin-Browser/sourcemedic/blob/main/LICENSE).

The [experimental recovery and training workspace](research/README.md) contains the SPA lab, dataset builders, model experiments, and local benchmark adapter. It is separate from the published client and supported service.

See the [Athelas V11 versus base Inkling Mini benchmark](docs/benchmarks/v0-athelas-v11-vs-inkling-mini.md) for matched synthetic-v0 results and the source-map coverage limitation.
