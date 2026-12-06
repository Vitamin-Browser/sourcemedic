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

test('client exposes health and map only (manifest-rename heal API is removed)', () => {
  const client = clientFor(mapped);
  assert.equal(typeof client.health, 'function');
  assert.equal(typeof client.map, 'function');
  assert.equal(client.heal, undefined);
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
