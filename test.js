import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from './index.js';

const mapped = {
  ok: true,
  schema_version: 'sourcemedic.map.v1',
  filename: 'app.js',
  origin: 'recovered',
  source_map: { version: 3, sources: ['src/app.js'], sourcesContent: ['function addOne(x) { return x + 1; }'], names: ['addOne'], mappings: 'AAAA' },
  report: { ok: true, coverage: 1, identifier_coverage: 1 },
  attempts: [],
};
const clientFor = (result, status = 200) => createClient({ fetch: async () => Response.json(result, { status }) });

test('client exposes health, map and mapApp', () => {
  const client = clientFor(mapped);
  assert.deepEqual(Object.keys(client).sort(), ['health', 'map', 'mapApp']);
});

test('maps an app in one request, with per-asset and shared options split', async () => {
  let sent;
  const client = createClient({
    fetch: async (url, init) => {
      sent = JSON.parse(init.body);
      return Response.json({ ok: false, results: [mapped, { ok: false, filename: 'b.js', error: 'no_source_map' }] });
    },
  });
  const results = await client.mapApp({ mode: 'auto', allowTested: false, page: { html: '<p>' },
    assets: [{ code: 'a', filename: 'a.js', verifyParity: true }, { code: 'b', filename: 'b.js' }] });
  assert.deepEqual(sent, { mode: 'auto', allow_tested: false, page: { html: '<p>' },
    assets: [{ code: 'a', filename: 'a.js', verify_parity: true }, { code: 'b', filename: 'b.js' }] });
  assert.equal(results[0].origin, 'recovered');
  assert.equal(results[1].ok, false);
  await assert.rejects(client.mapApp({ assets: [{ code: 'a', mode: 'auto' }] }), TypeError);
  await assert.rejects(client.mapApp({ assets: [{ code: 'a' }], filename: 'x.js' }), TypeError);
  await assert.rejects(clientFor({ results: [mapped] }).mapApp({ assets: [{ code: 'a' }, { code: 'b' }] }), { code: 'invalid_response' });
});

test('mapAssets sends one app request, and falls back per asset when the service refuses it', async () => {
  const { mapAssets } = await import('./app.js');
  const assets = [{ path: 'a.js', code: 'a' }, { path: 'b.js', code: 'b' }];
  const bodies = [];
  const appClient = createClient({ fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return Response.json({ ok: true, results: [mapped, mapped] }); } });
  assert.equal((await mapAssets(appClient, assets, { options: { verifyParity: true, mode: 'auto' } })).length, 2);
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].assets.map((a) => a.verify_parity), [true, true]);
  assert.equal(bodies[0].mode, 'auto');
  const old = [];
  const oldClient = createClient({ fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    old.push(body);
    return body.assets ? Response.json({ ok: false, error: 'unknown map option: assets' }, { status: 400 }) : Response.json(mapped);
  } });
  assert.equal((await mapAssets(oldClient, assets)).filter((r) => r.ok).length, 2);
  assert.equal(old.length, 3);
});

test('sends authenticated wire format to /v1/map and validates the response', async () => {
  const client = createClient({
    apiKey: 'example',
    fetch: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:47822/v1/map');
      assert.equal(init.headers.Authorization, 'Bearer example');
      assert.deepEqual(JSON.parse(init.body), {
        code: 'x',
        filename: 'app.js',
        sourcemap: '{}',
        mode: 'auto',
        page: { html: '<title>App</title>' },
      });
      return Response.json(mapped);
    },
  });
  const res = await client.map({
    code: 'x',
    filename: 'app.js',
    sourcemap: '{}',
    mode: 'auto',
    page: { html: '<title>App</title>' },
  });
  assert.equal(res.origin, 'recovered');
  await assert.rejects(clientFor({ ...mapped, origin: 'guess' }).map({ code: 'x' }), { code: 'invalid_response' });
  await assert.rejects(clientFor({ ...mapped, source_map: { version: 2 } }).map({ code: 'x' }), { code: 'invalid_response' });
  await assert.rejects(clientFor(mapped).map({ code: 'x', manifestOnly: true }), TypeError);
  await assert.rejects(clientFor(mapped).map({ code: 'x', useCsp: false }), TypeError);
});

test('retries only pre-inference refusals (429/503) and honours Retry-After', async () => {
  const statuses = [503, 429, 200];
  let calls = 0;
  const client = createClient({
    fetch: async () => {
      const status = statuses[calls++];
      return Response.json(status === 200 ? mapped : { error: 'server_busy' }, { status, headers: { 'retry-after': '0' } });
    },
  });
  assert.equal((await client.map({ code: '42' })).origin, 'recovered');
  assert.equal(calls, 3);
  for (const status of [500, 502, 422]) {
    let count = 0;
    await assert.rejects(createClient({ fetch: async () => (count++, Response.json({ error: 'x' }, { status })) })
      .map({ code: '42' }), { status });
    assert.equal(count, 1, 'status ' + status + ' must not be retried');
  }
  let count = 0;
  await assert.rejects(createClient({ retries: 0, fetch: async () => (count++, Response.json({}, { status: 503 })) })
    .map({ code: '42' }), { code: 'http', status: 503 });
  assert.equal(count, 1);
});

test('surfaces the service request id on errors', async () => {
  const client = createClient({
    fetch: async () => Response.json({ error: 'recovery_failed' }, { status: 422, headers: { 'x-request-id': 'req-1' } }),
  });
  await assert.rejects(client.map({ code: '42' }), { code: 'rejected', requestId: 'req-1' });
});

test('collects literal same-origin module imports only', async () => {
  const { moduleImports, safeRelative, sourceMappingURL } = await import('./app.js');
  const code = 'import a from "./a.js";export * from "../b.js";import("/c.js");import("https://cdn.example/d.js");import(x);import "e";';
  assert.deepEqual(moduleImports(code, 'https://site.example/js/main.js').sort(),
    ['https://site.example/b.js', 'https://site.example/c.js', 'https://site.example/js/a.js']);
  assert.equal(safeRelative('../../etc/passwd'), 'etc/passwd');
  assert.equal(safeRelative('webpack:///./src/x.ts'.replace(/^webpack:\/\/\//, '')), 'src/x.ts');
  assert.equal(sourceMappingURL('x\n//# sourceMappingURL=a.map\n'), 'a.map');
});

test('browser capture collects dynamic chunks, rendered DOM, API schemas and screenshot when Chrome is installed', async (t) => {
  const { createServer } = await import('node:http');
  const { collectFromUrl, findBrowserBinary } = await import('./app.js');
  if (!findBrowserBinary()) {
    t.skip('No Chromium/Chrome binary installed');
    return;
  }
  const site = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><body><h1>Live Dashboard</h1><div id="out">loading</div><script>
        fetch('/api/orders').then(r => r.json()).then(d => { document.getElementById('out').textContent = d[0].orderId; });
        const s = document.createElement('script'); s.src = '/chunks/dynamic.js'; document.head.appendChild(s);
      </script></body></html>`);
    } else if (req.url === '/chunks/dynamic.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('window.__dynLoaded = function computeTotal(items) { return items.length; };\n');
    } else if (req.url === '/api/orders') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ orderId: 'ORD-42', totalCents: 1999, status: 'shipped' }]));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const url = `http://127.0.0.1:${site.address().port}/`;
  const collected = await collectFromUrl(url, { waitAfterLoadMs: 600 });
  assert.equal(collected.capture, 'browser', `fell back to fetch: ${collected.browser_error}`);
  assert.ok(collected.assets.some((a) => a.path === 'chunks/dynamic.js'), 'captured dynamically injected chunk');
  assert.ok(collected.assets.some((a) => a.inline && a.path === '__inline_0.js'), 'captured inline script');
  assert.ok(collected.page?.html?.includes('ORD-42'), 'captured rendered DOM after fetch');
  assert.ok(collected.page?.ref_dom?.api_schemas?.some((s) => s.endpoint === '/api/orders' && s.keys.includes('totalCents')), 'captured JSON API schema');
  assert.ok(collected.screenshotDataUrl?.startsWith('data:image/jpeg;base64,'), 'captured JPEG screenshot');
});

test('extractSources sanitizes paths and preserves multi-file sourcesContent', async () => {
  const { extractSources } = await import('./index.js');
  const extracted = extractSources({
    ...mapped,
    provenance: { model: 'athelas-26b' },
    source_map: {
      version: 3,
      sources: ['webpack:///./src/a.js', '../../../etc/passwd', 'src/empty.js'],
      sourcesContent: ['export const a = 1;', 'export const b = 2;', '   '],
      names: [],
      mappings: 'AAAA',
    },
  }, 'fallback.js');
  assert.equal(extracted.virtualPath, 'src/a.js');
  assert.deepEqual(extracted.sources, ['src/a.js', 'etc/passwd']);
  assert.equal(extracted.files['src/a.js'], 'export const a = 1;');
  assert.equal(extracted.files['etc/passwd'], 'export const b = 2;');
  assert.equal(extracted.provenance, 'sourcemedic-athelas-26b');
  assert.equal(extractSources({ ok: false, error: 'nope' }), null);
});

test('supports custom headers, function prior, screenshotDataUrl, and 413 fallback in mapAssets', async () => {
  const { mapAssets } = await import('./app.js');
  const seenHeaders = [];
  const seenBodies = [];
  const client = createClient({
    headers: { 'X-Client': 'sliverback' },
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers);
      const body = JSON.parse(init.body);
      seenBodies.push(body);
      if (body.assets) return Response.json({ error: 'too_large' }, { status: 413 });
      return Response.json(mapped);
    },
  });
  const prior = (p) => (p === 'a.js' ? { code: 'oldA', source_map: { version: 3, sources: [], names: [], mappings: '' } } : null);
  const res = await mapAssets(client, [{ path: 'a.js', code: 'newA' }, { path: 'b.js', code: 'newB' }], {
    prior,
    screenshotDataUrl: 'data:image/png;base64,AA==',
    headers: { 'X-Request-Id': 'req-42' },
  });
  assert.equal(res.filter((r) => r.ok).length, 2);
  assert.equal(seenHeaders[0]['X-Client'], 'sliverback');
  assert.equal(seenHeaders[0]['X-Request-Id'], 'req-42');
  assert.equal(seenBodies[0].screenshot_data_url, 'data:image/png;base64,AA==');
  assert.equal(seenBodies[0].assets[0].prior.code, 'oldA');
  assert.equal(seenBodies[1].prior.code, 'oldA');
});
