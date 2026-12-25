// HTTP contract of the Node SourceMedic service (`scripts/server.mjs`): `/v1/health`, `/v1/map`,
// `/metrics`, the hosted index routes, size limits and release helpers. Port of test_server_http.py.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, resolveBackend, serverLimits, ModelServerRuntime, parseArgs } from '../scripts/server.mjs';
import { BadRequestError, MapService, PayloadTooLargeError, checkRuntimeIsolation, decodeHttpScreenshot, imageLimits, inlineScripts } from '../src/map_service.mjs';
import { buildDisplayContextPack } from '../src/ui_context_pack.mjs';
import { parseHtmlElements } from '../src/dom_event_graph.mjs';
import { resolveAthelasCheckpoint, resolveDefaultEffort, resolveHfModel } from '../src/model_release.mjs';
import { makeModelClient } from '../src/model_clients.mjs';
import { buildClusterMessages } from '../src/cluster_prompt.mjs';
import { attachToFirstUser } from '../src/guided_schema.mjs';
import { imageRgb } from '../src/screenshot_image.mjs';
import { probeImage } from '../src/image_header.mjs';
import { makePng } from './map_parity_harness.mjs';

const SERVICE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanups = [];
const baseEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SOURCEMEDIC_|SLIVERBACK_|TINKER_)/.test(k)));

async function start(argv = [], env = {}, options = {}) {
  const s = await startServer({
    argv: ['--mock-mode', '--no-default-index', '--port', '0', ...argv], env: { ...baseEnv(), ...env },
    isolation: { available: false, error: 'test' }, accessLog: false, ...options,
  });
  cleanups.push(() => s.close());
  return s;
}

async function call(url, body = undefined, headers = {}) {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

try {
  // Health reports service capabilities and the request ID.
  {
    const { url } = await start();
    let r = await call(`${url}/v1/health`, undefined, { 'X-Request-ID': 'abc-123' });
    const body = JSON.parse(r.text);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-request-id'), 'abc-123');
    assert.equal(body.service, 'sourcemedic');
    assert.ok('athelas-26b' in body.models);
    assert.equal(body.capabilities.runtime_isolation, false);
    r = await call(`${url}/v1/health`, undefined, { 'X-Request-ID': 'bad id' });
    assert.match(r.headers.get('x-request-id'), /^[0-9a-f]{32}$/);
    console.log('PASS health reports service capabilities and request id');
  }

  // Legacy and manifest heal routes are gone.
  {
    const { url } = await start();
    for (const p of ['/v1/heal', '/v1/plan', '/v1/eval-batch', '/v1/chat/completions']) {
      assert.equal((await call(url + p, { code: 'x' })).status, 404, p);
    }
    console.log('PASS legacy and manifest heal routes are gone');
  }

  // Without a key, a page of another site cannot make the browser post work to the service.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-origin-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { url } = await start(['--serve-index', dir]);
    const body = { code: 'function a(b){return b}' };
    for (const origin of ['https://evil.example', 'null']) {
      const headers = { Origin: origin, 'Content-Type': 'text/plain' };
      assert.equal((await call(`${url}/v1/map`, body, headers)).status, 403, origin);
      assert.equal((await call(`${url}/v1/index/publish`, { namespace: 'team', entries: [] }, headers)).status, 403, origin);
    }
    assert.equal((await call(`${url}/v1/map`, body, { Origin: 'http://localhost:5173' })).status, 200);
    // `Public` is the file of `public` where file names ignore case.
    assert.equal((await call(`${url}/v1/index/publish`, { namespace: 'Public', entries: [] })).status, 403);
    const keyed = await start([], { SOURCEMEDIC_API_KEY: 'k' });
    assert.equal((await call(`${keyed.url}/v1/map`, body, { Origin: 'https://app.example', Authorization: 'Bearer k' })).status, 200);
    console.log('PASS an open loopback service refuses posts from other sites');
  }

  // A source map that is not an object is a rejected map, not a server error.
  {
    const { url } = await start();
    for (const sourcemap of ['null', '[]', '3', '{']) {
      const r = await call(`${url}/v1/map`, { code: 'var a=1', sourcemap });
      assert.equal(r.status, 200, r.text);
      assert.match(JSON.parse(r.text).attempts[0].error, /^invalid_source_map: /);
    }
    console.log('PASS a source map that is not an object is rejected');
  }

  // Page HTML is scanned once, however many tags it leaves open.
  {
    const t0 = performance.now();
    for (const tag of ['<script>', '<script ', '<h1 ', '<', '<a role="tab"', '<li>']) {
      const html = tag.repeat(200_000 / tag.length);
      assert.deepEqual(inlineScripts(html), []);
      buildDisplayContextPack(html);
      parseHtmlElements(html);
    }
    assert.ok(performance.now() - t0 < 10_000, `took ${Math.round(performance.now() - t0)} ms`);
    assert.deepEqual(inlineScripts('<script>a()</script><script src=x></script><SCRIPT type="module">b()</script >'),
      [{ code: 'a()', filename: 'inline-script-0.js' }, { code: 'b()', filename: 'inline-script-2.js' }]);
    console.log('PASS hostile page HTML is scanned in linear time');
  }

  // Map input validation.
  {
    const { url } = await start();
    const r = await call(`${url}/v1/map`, { code: 'function a(b){return b}' });
    assert.deepEqual([r.status, JSON.parse(r.text).origin], [200, 'normalized']);
    for (const body of [
      { code: 1 }, { code: 'x', verify_parity: 'yes' }, { code: 'x', max_cluster_units: 1.5 }, { code: 'x', function_probes: [{ target: 'f' }] },
      { code: 'x', manifest_only: true }, { code: 'x', use_csp: false },
    ]) assert.equal((await call(`${url}/v1/map`, body)).status, 400, JSON.stringify(body));
    console.log('PASS map input validation');
  }

  // Authentication from SourceMedic and legacy environment variables.
  {
    for (const env of [{ SOURCEMEDIC_API_KEY: 'k1' }, { SLIVERBACK_MODEL_API_KEY: 'k1' }]) {
      const { url } = await start([], env);
      assert.equal((await call(`${url}/v1/map`, { code: 'function a(){return 1}' })).status, 401);
      assert.equal((await call(`${url}/metrics`)).status, 401);
      const ok = { Authorization: 'Bearer k1' };
      assert.equal((await call(`${url}/v1/map`, { code: 'function a(){return 1}' }, ok)).status, 200);
      assert.equal((await call(`${url}/metrics`, undefined, ok)).status, 200);
    }
    console.log('PASS authentication from sourcemedic and legacy env');
  }

  // Metrics count responses.
  {
    const { url } = await start();
    await call(`${url}/v1/map`, { code: 'function a(){return 1}' });
    await call(`${url}/v1/map`, { code: 1 });
    const r = await call(`${url}/metrics`);
    assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/plain'));
    assert.ok(r.text.includes('sourcemedic_http_responses_total{route="/v1/map",status="200"} 1'));
    assert.ok(r.text.includes('sourcemedic_http_responses_total{route="/v1/map",status="400"} 1'));
    assert.ok(r.text.includes('sourcemedic_runtime_isolation_available 0'));
    console.log('PASS metrics count responses');
  }

  // A contributed map is verified statically: same auth as /v1/map, 200 with a verdict, 400 when malformed.
  {
    const { url } = await start([], { SOURCEMEDIC_API_KEY: 'k1' });
    const auth = { Authorization: 'Bearer k1' };
    const shipped = 'function a(b){return b+1}console.log(a(2));\n';
    const request = { code: shipped, filename: 'app.min.js' };
    const recovered = 'function addOne(amount) {\n  return amount + 1;\n}\nconsole.log(addOne(2));';
    const { buildShippedMap } = await import('../src/source_map_tools.mjs');
    const response = {
      schema_version: 'sourcemedic.map.v1', filename: 'app.min.js', model: 'athelas-26b', ok: true, origin: 'recovered',
      source_map: buildShippedMap({ shipped, file: 'app.min.js', modules: [{ path: 'src/app.js', code: recovered }] }).map,
    };
    assert.equal((await call(`${url}/v1/map/verify`, { request, response })).status, 401);
    let r = await call(`${url}/v1/map/verify`, { request, response }, auth);
    let body = JSON.parse(r.text);
    assert.deepEqual([r.status, body.ok, body.verified], [200, true, true]);
    assert.equal(body.response.source_map.sourcesContent[0], recovered);
    const tampered = { ...response, source_map: { ...response.source_map, sourcesContent: [recovered.replace('+ 1', '- 1')] } };
    r = await call(`${url}/v1/map/verify`, { request, response: tampered }, auth);
    body = JSON.parse(r.text);
    assert.deepEqual([r.status, body.ok, body.verified, 'response' in body], [200, true, false, false]);
    assert.ok(body.reasons.length);
    for (const [bad, error] of [
      [{ request }, 'response is required'], [{ request: 'x', response }, 'request must be a JSON object'],
      [{ request: { code: 1 }, response }, 'request: code must be a nonempty string'], [{ request, response, x: 1 }, 'unknown verify field: x'],
    ]) {
      r = await call(`${url}/v1/map/verify`, bad, auth);
      assert.deepEqual([r.status, JSON.parse(r.text)], [400, { ok: false, error }], JSON.stringify(bad));
    }
    console.log('PASS a contributed map is verified statically');
  }

  // Draining rejects new work.
  {
    const { url, runtime } = await start();
    runtime.draining = true;
    const r = await call(`${url}/v1/map`, { code: 'function a(){return 1}' });
    assert.deepEqual([r.status, JSON.parse(r.text).error], [503, 'server_draining']);
    console.log('PASS draining rejects new work');
  }

  // A hosted index: lookup and publish by namespace.
  {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-idx-'));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const { url } = await start(['--serve-index', directory]);
    const { fingerprint } = await import('../src/unit_fingerprint.mjs');
    const fp = fingerprint('function a(b){return b*2}');
    const entry = { fp, code: 'function double(value){return value*2}', origin: 'cache' };
    let r = await call(`${url}/v1/index/publish`, { namespace: 'public', entries: [entry] });
    assert.equal(r.status, 403, r.text);
    assert.equal((await call(`${url}/v1/index/publish`, { namespace: '../x', entries: [entry] })).status, 400);
    r = await call(`${url}/v1/index/publish`, { namespace: 'tenant-1', entries: [entry, { fp: { v: 0 }, code: 'x' }] });
    assert.deepEqual([r.status, JSON.parse(r.text).added], [200, 1]);
    r = await call(`${url}/v1/index/lookup`, { fingerprints: [fp], namespaces: ['public', 'tenant-1'] });
    const hit = JSON.parse(r.text).results[0][0];
    assert.deepEqual([r.status, hit.level, hit.code], [200, 'exact', entry.code]);
    assert.deepEqual(JSON.parse((await call(`${url}/v1/index/lookup`, { fingerprints: [fp] })).text).results, [[]]);
    assert.equal(JSON.parse((await call(`${url}/v1/health`)).text).capabilities.index_hosting, true);
    // Files of indexed packages, by key, from the namespaces asked for.
    const source = 'export function double(value) {\n  return value * 2;\n}\n';
    fs.writeFileSync(path.join(directory, 'public.jsonl'), `${JSON.stringify({ file: { package: 'dbl', version: '1.0.0', path: 'src/index.js', source } })}\n`);
    r = await call(`${url}/v1/index/files`, { keys: ['dbl@1.0.0/src/index.js', 'dbl@9/none.js'] });
    assert.deepEqual([r.status, JSON.parse(r.text).files], [200, { 'dbl@1.0.0/src/index.js': source }]);
    assert.equal((await call(`${url}/v1/index/files`, { keys: 'dbl@1.0.0/src/index.js' })).status, 400);
    // A map request reads the namespaces it names and publishes to a writable one only.
    const service = new MapService({ getClient: () => null, indexDir: directory });
    const specs = service.indexesFor({ index: { namespaces: ['public', 'tenant-1', 'absent'], publish: 'tenant-2' } });
    assert.deepEqual(specs.map((x) => [path.basename(x.path), x.publish]), [['public.jsonl', false], ['tenant-1.jsonl', false], ['tenant-2.jsonl', true]]);
    assert.throws(() => service.indexesFor({ index: { namespaces: [], publish: 'public' } }), BadRequestError);
    assert.deepEqual(new MapService({ getClient: () => null }).indexesFor({ index: { namespaces: ['public'] } }), []);
    console.log('PASS hosted index lookup and publish by namespace');
  }

  // Isolation failure rejects parity before inference.
  {
    const service = new MapService({ getClient: () => null, isolation: { available: false, error: 'bwrap missing' } });
    const out = await service.mapAsset({ code: 'function a(){return 1}', mode: 'recovered', verify_parity: true });
    assert.equal(out.error, 'runtime_isolation_unavailable: bwrap missing');
    console.log('PASS isolation failure rejects parity before inference');
  }

  // Request sizes: a page with many scripts is one request.
  {
    const { url } = await start();
    const assets = Array.from({ length: 100 }, (_, i) => ({ code: `function f${i}(a){return a+${i}}`, filename: `chunk-${i}.js` }));
    const r = await call(`${url}/v1/map`, { assets, page: { html: '<p>' } });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.equal(JSON.parse(r.text).results.length, 100);
    console.log('PASS a page with many scripts is mapped in one request');
  }

  // A body over the limit gets a 413 with the limit, the size and the remedy.
  {
    const { url } = await start([], {}, { limits: { maxBodyBytes: 1 << 20 } });
    for (let i = 0; i < 3; i++) { // the refused body is drained, so the client reliably reads the 413
      const r = await call(`${url}/v1/map`, { code: 'x'.repeat(8 << 20) });
      assert.equal(r.status, 413);
      const body = JSON.parse(r.text);
      assert.ok(body.error.startsWith('payload_too_large: Request body of '));
      assert.equal(body.limit_bytes, 1 << 20);
      assert.ok(body.actual_bytes > 8 << 20);
      assert.ok(body.remedy.includes('SOURCEMEDIC_MAX_BODY_BYTES'));
    }
    assert.ok(serverLimits(baseEnv()).maxBodyBytes >= 256 << 20);
    console.log('PASS body over the limit gets a 413 with limit, size and remedy');
  }

  // Large screenshots are accepted; only a decompression bomb is refused.
  {
    const png = makePng(1200, 900, { seed: 5 });
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const file = decodeHttpScreenshot({ screenshot_data_url: dataUrl });
    try {
      const info = probeImage(fs.readFileSync(file));
      assert.ok(info.width <= 640 && info.height <= 400, JSON.stringify(info));
    } finally {
      fs.unlinkSync(file);
    }
    const saved = imageLimits.MAX_IMAGE_PIXELS;
    imageLimits.MAX_IMAGE_PIXELS = 1000;
    try {
      assert.throws(() => decodeHttpScreenshot({ screenshot_data_url: dataUrl }), (error) => {
        assert.ok(error instanceof PayloadTooLargeError);
        assert.equal(error.details().limit_pixels, 2000);
        assert.ok('remedy' in error.details());
        return true;
      });
    } finally {
      imageLimits.MAX_IMAGE_PIXELS = saved;
    }
    console.log('PASS large screenshots are accepted and only a decompression bomb is refused');
  }

  // OpenAPI parity.
  {
    const spec = JSON.parse(fs.readFileSync(path.join(SERVICE, '..', 'docs', 'openapi.json'), 'utf8'));
    assert.deepEqual(new Set(Object.keys(spec.paths)), new Set(['/v1/health', '/v1/skeleton', '/v1/map', '/v1/map/verify', '/metrics', '/v1/index/lookup', '/v1/index/publish', '/v1/index/files']));
    const { url } = await start();
    const wrong = { string: 7, boolean: 'yes', integer: 1.5, number: 'nan', object: [], array: {} };
    for (const [name, schema] of Object.entries(spec.components.schemas.MapRequest.properties)) {
      if (name === 'code') continue;
      const rawTypes = 'type' in schema
        ? (Array.isArray(schema.type) ? schema.type : [schema.type])
        : schema.oneOf.flatMap((alt) => (Array.isArray(alt.type) ? alt.type : [alt.type]));
      const types = new Set(rawTypes);
      const nonNull = [...types].filter((t) => t !== 'null').sort();
      const value = nonNull.length === 1 && nonNull[0] in wrong
        ? wrong[nonNull[0]]
        : Object.entries({ number: 1.5, boolean: true, array: [] }).find(([k]) => !types.has(k))[1];
      assert.equal((await call(`${url}/v1/map`, { code: 'function a(){return 1}', [name]: value })).status, 400, name);
    }
    const healthSchema = spec.paths['/v1/health'].get.responses['200'].content['application/json'].schema;
    const health = JSON.parse((await call(`${url}/v1/health`)).text);
    for (const name of [...healthSchema.required, ...Object.keys(healthSchema.properties)]) assert.ok(name in health, name);
    console.log('PASS documented paths, field types and health fields match the server');
  }

  // The isolation self-check reports a boolean and detail.
  {
    const result = checkRuntimeIsolation();
    assert.ok([true, false].includes(result.available));
    assert.ok(result.available ? result.node : result.error);
    console.log('PASS isolation self-check reports a boolean and detail');
  }

  // Backend auto resolution and model release helpers.
  {
    assert.equal(resolveHfModel(), 'Vitamin-Browser/athelas-26b');
    assert.equal(resolveDefaultEffort(), 0.0);
    const savedCkpt = process.env.SOURCEMEDIC_CHECKPOINT;
    process.env.SOURCEMEDIC_CHECKPOINT = 'tinker://custom/ckpt';
    try { assert.equal(resolveAthelasCheckpoint(), 'tinker://custom/ckpt'); } finally {
      if (savedCkpt === undefined) delete process.env.SOURCEMEDIC_CHECKPOINT; else process.env.SOURCEMEDIC_CHECKPOINT = savedCkpt;
    }
    const clean = baseEnv();
    assert.equal(resolveBackend('auto', { env: clean }), 'openai_compat');
    assert.equal(resolveBackend('auto', { baseUrl: 'http://127.0.0.1:8000', env: clean }), 'openai_compat');
    assert.equal(resolveBackend('auto', { checkpoint: 'tinker://x', env: clean }), 'tinker');
    assert.equal(resolveBackend('openai_compat', { env: clean }), 'openai_compat');
    assert.throws(() => resolveBackend('vllm', { env: clean }), /Unsupported --backend/);
    assert.equal(resolveBackend('auto', { env: { ...clean, TINKER_API_KEY: 'tk' } }), 'tinker');
    // A server named explicitly wins over a Tinker key in the environment.
    assert.equal(resolveBackend('auto', { baseUrl: 'http://127.0.0.1:8000', env: { ...clean, TINKER_API_KEY: 'tk' } }), 'openai_compat');
    // The Node server refuses Tinker with a clear message.
    await assert.rejects(startServer({ argv: ['--backend', 'tinker', '--port', '0', '--no-default-index'], env: clean, isolation: { available: false } }), /Python SourceMedic server/);
    console.log('PASS backend auto resolution and model release helpers');
  }

  // vLLM model auto discovery and the staged 400 fallback keep the strict JSON schema.
  {
    const seen = [];
    const upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (req.method === 'GET') {
          if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'other-model' }, { id: 'Vitamin-Browser/athelas-26b' }] }));
          } else { res.writeHead(404); res.end(); }
          return;
        }
        const body = JSON.parse(raw);
        seen.push(body);
        if ('chat_template_kwargs' in body || 'logprobs' in body) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"unsupported field"}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => upstream.close(r)));
    const client = await makeModelClient('openai_compat', { model: 'auto', baseUrl: `http://127.0.0.1:${upstream.address().port}`, effort: 0.0 });
    assert.equal(client.model, 'Vitamin-Browser/athelas-26b');
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
    const out = await client.sampleJson({ messages: [{ role: 'user', content: 'hi' }], jsonSchema: schema });
    assert.deepEqual(out[0].parsed, { ok: true });
    assert.equal(seen.length, 3);
    assert.ok('chat_template_kwargs' in seen[0]);
    assert.ok(!('chat_template_kwargs' in seen[1]));
    assert.ok('logprobs' in seen[1]);
    assert.ok(!('logprobs' in seen[2]));
    assert.equal(seen[2].response_format.type, 'json_schema');
    await client.close();
    console.log('PASS vllm model auto discovery and staged 400 fallback preserve json_schema');
  }

  // Prompt prefix caching order and multi-turn image stability.
  {
    const uiCtx = { title: 'Planner', meta_description: 'Release tracker', page_url: 'https://example.test/', has_live_screenshot: true };
    const packA = { app_context_header: { ui_context: uiCtx }, entry_context: ['initApp();'], module: { path: 'src/ui.js', exports: ['render'] }, units: [{ unit_id: 'ui.js::r@0', emitted_name: 'r', code: 'function r(x){return x}' }] };
    const packB = { app_context_header: { ui_context: uiCtx }, entry_context: ['initApp();'], module: { path: 'src/math.js', exports: ['calc'] }, units: [{ unit_id: 'math.js::c@0', emitted_name: 'c', code: 'function c(y){return y*2}' }] };
    const msgsA = buildClusterMessages(packA, { mode: 'rewrite' });
    const msgsB = buildClusterMessages(packB, { mode: 'rewrite' });
    assert.deepEqual(msgsA[0], msgsB[0]);
    assert.ok(msgsA[1].content.startsWith('## Page & UI Context\n'));
    assert.ok(msgsB[1].content.startsWith('## Page & UI Context\n'));
    assert.equal(msgsA[1].content.split('## Module\n')[0], msgsB[1].content.split('## Module\n')[0]);
    const tmp = path.join(os.tmpdir(), `sm-1x1-${process.pid}.png`);
    fs.writeFileSync(tmp, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    cleanups.push(() => fs.rmSync(tmp, { force: true }));
    const image = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,x' } }];
    const rgb = imageRgb(tmp);
    assert.deepEqual([rgb.width, rgb.height], [1, 1]);
    const pass1 = attachToFirstUser(msgsA, image);
    const pass2 = attachToFirstUser([...msgsA, { role: 'assistant', content: '{}' }, { role: 'user', content: 'fix unit' }], image);
    assert.deepEqual(pass2[0], pass1[0]);
    assert.deepEqual(pass2[1], pass1[1]);
    assert.equal(typeof pass2[3].content, 'string');
    console.log('PASS prompt prefix caching order and multiturn image stability');
  }
  {
    // An empty host binds every interface: POST routes need a key, like any non-loopback host.
    for (const [host, loopback] of [['127.0.0.1', true], ['localhost', true], ['::1', true], ['', false], ['0.0.0.0', false]]) {
      const runtime = new ModelServerRuntime(parseArgs(['--mock-mode', '--no-default-index', '--port', '0', '--host', host]));
      assert.equal(runtime.isLoopback, loopback, host);
      assert.equal(runtime.isRequestAuthorized({})[0], loopback, host);
    }
    console.log('PASS an empty host is not loopback');
  }
} finally {
  for (const fn of cleanups.reverse()) await fn();
}
