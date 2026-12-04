# SourceMedic for Node.js

Call a running SourceMedic service from your backend. This ESM package requires Node 22+ and includes TypeScript declarations. Install the current prerelease from a local tarball with `npm install ./vitamin-browser-sourcemedic-0.1.0-alpha.0.tgz`. After registry publication, use `npm install @vitamin-browser/sourcemedic@0.1.0-alpha.0` for this version.

```js
import { createClient } from '@vitamin-browser/sourcemedic';

const client = createClient({
  baseUrl: process.env.SOURCEMEDIC_URL,
  apiKey: process.env.SOURCEMEDIC_API_KEY,
});
const result = await client.heal({ code: 'const a=1;console.log(a)' });
console.log(result.code);
```

The service defaults to http://127.0.0.1:47822. Use an operator-provided URL or start the included service as described below. Python, model credentials and checkpoint provisioning belong on that host.

Use `client.health()` to inspect service state. Pass `{ signal }` as the second argument to heal to cancel the HTTP request. The default timeout is 120 seconds. Server inference can continue after a client disconnects. Requests are sent once.

Successful heals have passed static rename checks. Set `verifyParity: true` and supply function probes for exercised runtime checks. With `manifestOnly: true` the service omits transformed code. For a bundle, inspect `result.manifests_by_module` after checking `result.unbundled`. Keep each module's manifest with its own code.

Catch `SourceMedicError` and inspect its `code` (rejected, http, mock, transport, or invalid_response) and optional HTTP `status`. Cancellation and timeout use the abort signal's reason. Keep the original file on failure.

The packaged command `sourcemedic heal input.js` prints verified JSON to stdout. `sourcemedic health` prints health information. Both read the environment variables in the example. Service credentials should stay on your backend.

## Run the service

From the repository root, start a deterministic mock to check connectivity:

```sh
python3 service/serve.py --mock-mode
```

In a second terminal, run `node cli.js health`. The client rejects mock heal results.
For verified transformations, install the service dependencies and connect a running inference server:

```sh
cd service
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python serve.py --backend vllm --base-url http://127.0.0.1:8000 --model YOUR_SERVED_MODEL
```

Use a Node version supported by service/package.json. Linux runtime parity checks require Bubblewrap, util-linux and permitted user namespaces. Keep the service on loopback or configure inbound authentication and TLS for remote clients. The Athelas checkpoint release on Hugging Face is pending.

Run `npm test` at the repository root for client tests. Run `npm pack` there to produce the local client tarball. See the [HTTP contract](docs/openapi.json) and the [Node](examples/heal.mjs) and [Python](examples/heal.py) examples.

## Maintainer releases

After npm Trusted Publishing is connected, push a `v<version>` tag for a commit
on `main` whose `package.json` has the same version. GitHub Actions runs the
client tests and checks the package contents before publishing. Prereleases use
npm's `next` tag and stable versions use `latest`.

Set up the GitHub Actions publisher in the npm package settings after the initial
package publication. Enter `Vitamin-Browser` as the organization, `sourcemedic`
as the repository, and `npm-publish.yml` as the workflow filename. Leave the
environment blank and enable direct `npm publish`. Push the first release tag
that uses this connection within two days of setting it up. See the
[npm Trusted Publishing docs](https://docs.npmjs.com/trusted-publishers/).
