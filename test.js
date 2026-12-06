import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from './index.js';

const verified = { ok: true, complete: true, schema_version: 'sourcemedic.heal.v1',
  status: 'verified', verification: { static_rename_checks: 'passed' }, manifest: {}, code: '42' };
const clientFor = (result, status = 200) => createClient({ fetch: async () => Response.json(result, { status }) });

test('sends authenticated wire format and accepts verified manifest-only results', async () => {
  const client = createClient({ apiKey: 'example', fetch: async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:47822/v1/heal');
    assert.equal(init.headers.Authorization, 'Bearer example');
    assert.deepEqual(JSON.parse(init.body), { code: '42', manifest_only: true });
    return Response.json({ ...verified, code: undefined });
  } });
  assert.deepEqual((await client.heal({ code: '42', manifestOnly: true })).manifest, {});
});

test('rejects mock, incomplete, unexercised parity, and HTTP rejection', async () => {
  for (const [result, status, code] of [
    [{ status: 'mock' }, 200, 'mock'], [{ ...verified, complete: false }, 200, 'invalid_response'],
    [verified, 200, 'invalid_response'], [{ error: 'verification_failed' }, 422, 'rejected'],
  ]) await assert.rejects(clientFor(result, status).heal({ code: '42', verifyParity: true }), { code });
});

test('preserves verified bundle manifests', async () => {
  const result = { ...verified, manifest: undefined, unbundled: true,
    modules: [{ id: 'm', manifest: {} }], manifests_by_module: { m: {} } };
  assert.deepEqual((await clientFor(result).heal({ code: '42' })).manifests_by_module, { m: {} });
});

test('retries only pre-inference refusals and honours Retry-After', async () => {
  const statuses = [503, 429, 200];
  let calls = 0;
  const client = createClient({ fetch: async () => {
    const status = statuses[calls++];
    return Response.json(status === 200 ? verified : { error: 'server_busy' }, { status, headers: { 'retry-after': '0' } });
  } });
  assert.equal((await client.heal({ code: '42' })).code, '42');
  assert.equal(calls, 3);
  for (const status of [500, 502, 422]) {
    let count = 0;
    await assert.rejects(createClient({ fetch: async () => (count++, Response.json({ error: 'x' }, { status })) })
      .heal({ code: '42' }), { status });
    assert.equal(count, 1, 'status ' + status + ' must not be retried');
  }
  let count = 0;
  await assert.rejects(createClient({ retries: 0, fetch: async () => (count++, Response.json({}, { status: 503 })) })
    .heal({ code: '42' }), { code: 'http', status: 503 });
  assert.equal(count, 1);
});

test('surfaces the service request id on errors', async () => {
  const client = createClient({ fetch: async () => Response.json({ error: 'verification_failed' },
    { status: 422, headers: { 'x-request-id': 'req-1' } }) });
  await assert.rejects(client.heal({ code: '42' }), { code: 'rejected', requestId: 'req-1' });
});
