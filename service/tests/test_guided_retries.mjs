// Port of tests/test_guided_retries.py (+ the client half of test_server_http.py's
// test_vllm_model_auto_discovery_and_staged_400_fallback_preserves_json_schema): retries with backoff,
// a pass-through that does not retry, model discovery and the staged HTTP 400 fallback.
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeModelClient } from '../src/model_clients.mjs';

function serve(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

// Overload is retried with backoff; a pass-through (max_retries=0) is not retried.
{
  let calls = 0;
  const { server, base } = await serve((req, res) => {
    calls++;
    res.writeHead(503, { 'Retry-After': '0' });
    res.end('{"error":"overloaded"}');
  });
  const url = `${base}/v1/chat/completions`;
  try {
    const sleeps = [];
    const client = await makeModelClient('openai_compat', { baseUrl: base, model: 'm', maxRetries: 2 });
    client._sleep = async (s) => { sleeps.push(s); };
    await assert.rejects(client._httpPostJson(url, {}), /HTTP 503/);
    assert.deepEqual([calls, sleeps.length], [3, 2]);

    calls = 0;
    const passThrough = await makeModelClient({ backend: 'openai_compat', baseUrl: base, model: 'm', maxRetries: 0 });
    await assert.rejects(passThrough._httpPostJson(url, {}), /HTTP 503/);
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
}

// `model: 'auto'` asks /v1/models (preferring an athelas model); a server that refuses optional
// fields gets the request again without them, keeping the strict json_schema format longest.
{
  const seen = [];
  const { server, base } = await serve((req, res, body) => {
    if (req.method === 'GET') {
      if (req.url !== '/v1/models') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'other-model' }, { id: 'Vitamin-Browser/athelas-26b' }] }));
      return;
    }
    const payload = JSON.parse(body);
    seen.push(payload);
    if ('chat_template_kwargs' in payload || 'logprobs' in payload) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":"unsupported field"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ok: true }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  try {
    const client = await makeModelClient('openai_compat', { model: 'auto', baseUrl: base, effort: 0.0 });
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
  } finally {
    server.close();
  }
}

// A redirect to another server does not take the API key along.
{
  const auth = [];
  const answer = (req, res) => {
    auth.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"data":[{"id":"m"}]}');
  };
  const other = await serve(answer);
  const first = await serve((req, res) => {
    if (req.url === '/v1/moved') return answer(req, res);
    res.writeHead(302, { Location: req.url === '/v1/models' ? '/v1/moved' : `${other.base}/x` });
    return res.end();
  });
  try {
    const client = await makeModelClient('openai_compat', { baseUrl: first.base, model: 'auto', apiKey: 'secret' });
    assert.equal(client.model, 'm');
    await client._httpPostJson(`${first.base}/v1/chat/completions`, {});
    assert.deepEqual(auth, ['Bearer secret', undefined]);
  } finally {
    first.server.close();
    other.server.close();
  }
}

// A server that cannot be reached is retried, then reported as a network error.
{
  const { server, base } = await serve(() => {});
  server.close();
  const sleeps = [];
  const client = await makeModelClient('openai_compat', { baseUrl: base, model: 'm', maxRetries: 1 });
  client._sleep = async (s) => { sleeps.push(s); };
  await assert.rejects(client._httpPostJson(`${base}/v1/chat/completions`, {}), /^Error: Network error from /);
  assert.equal(sleeps.length, 1);
}

// A server that stops answering times out (urllib's socket timeout), and is retried.
{
  let calls = 0;
  const { server, base } = await serve(() => { calls++; });
  try {
    const client = await makeModelClient('openai_compat', { baseUrl: base, model: 'm', maxRetries: 1, timeoutS: 0.2 });
    client._sleep = async () => {};
    await assert.rejects(client._httpPostJson(`${base}/v1/chat/completions`, {}), /Network error from .*: timed out/);
    assert.equal(calls, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

console.log('guided retries: ok');
