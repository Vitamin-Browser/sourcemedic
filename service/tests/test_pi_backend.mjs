// Port of tests/test_pi_backend.py: the Pi provider backend (`pi_inference_worker.mjs`, called
// in-process) against a mock Anthropic server, with Vitamin's pi-accounts OAuth credential and
// cloud.json selection. Skipped (other modules' ports): test_resolve_backend_supports_pi
// (scripts/server.py `_resolve_backend`) and the MapService end-to-end half of
// test_pi_client_reads_vitamin_claude_oauth_switches_haiku_sonnet_and_maps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeModelClient } from '../src/model_clients.mjs';
import { encodePngRgb } from '../src/screenshot_image.mjs';

function anthropicSse(text, model = 'claude-haiku-5-5') {
  const events = [
    ['message_start', { type: 'message_start', message: { id: 'msg_test_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 42, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 19 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return Buffer.from(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''), 'utf8');
}

function clusterReply(userText) {
  let ids = [...new Set([...userText.matchAll(/### Unit\s+`([^`]+)`/g)].map((m) => m[1]))];
  if (!ids.length) ids = [...new Set(userText.match(/\bu_\d+\b/g) || [])];
  if (!ids.length) ids = ['u_0'];
  const units = {};
  ids.forEach((uid, idx) => {
    units[uid] = userText.includes('Bindings to rename')
      ? { restored_name: `computeSum${idx || ''}`, summary: 'Adds two numbers', renames: { b: 'left', c: 'right' } }
      : { restored_name: `computeSum${idx || ''}`, summary: 'Adds two numbers', code: 'function computeSum(left, right) {\n  return left + right;\n}' };
  });
  return JSON.stringify({ module_path: 'src/math.js', module_summary: 'Arithmetic helpers', units, type_names: {}, callee_hints: {}, property_names: {} });
}

const seen = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push([req.headers, body]);
    const userTexts = [];
    for (const m of body.messages || []) {
      if (m.role !== 'user') continue;
      if (typeof m.content === 'string') userTexts.push(m.content);
      else if (Array.isArray(m.content)) userTexts.push(...m.content.filter((p) => p?.type === 'text').map((p) => p.text || ''));
    }
    const joined = userTexts.join('\n');
    const raw = anthropicSse(joined.includes('PING_JSON') ? '{"ok": true}' : clusterReply(joined), body.model || 'claude-haiku-5-5');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': raw.length });
    res.end(raw);
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const mockBase = `http://127.0.0.1:${server.address().port}`;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pi-test-'));
const clients = [];

try {
  const accountsDir = path.join(home, 'pi-accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.writeFileSync(path.join(accountsDir, 'anthropic.json'), JSON.stringify({
    type: 'oauth', access: 'sk-ant-oat-fixture-claude-sub', refresh: 'fixture-refresh', expires: Date.now() + 3600_000, vitaminAccountId: 'acct-test-1',
  }));
  fs.writeFileSync(path.join(home, 'cloud.json'), JSON.stringify({ provider: 'anthropic', model: 'claude-opus-5-5', lightModel: 'claude-haiku-5-5' }));

  // 1. Auto-resolve from Vitamin's cloud.json + pi-accounts -> anthropic / claude-haiku-5-5.
  const client = await makeModelClient('pi', { model: 'auto', baseUrl: mockBase, piAccountsDir: accountsDir });
  clients.push(client);
  assert.equal(client.provider, 'anthropic');
  assert.equal(client.model, 'claude-haiku-5-5');

  // A tiny valid PNG for the multimodal grounding check.
  const shot = path.join(home, 'shot.png');
  const rgb = new Uint8Array(64 * 40 * 3);
  for (let i = 0; i < rgb.length; i += 3) rgb.set([20, 40, 80], i);
  fs.writeFileSync(shot, encodePngRgb(64, 40, rgb));

  const samples = await client.sampleJson({
    messages: [
      { role: 'system', content: 'Return JSON.' },
      { role: 'user', content: 'PING_JSON turn 1' },
      { role: 'assistant', content: '{"draft": 1}' },
      { role: 'user', content: 'PING_JSON turn 2' },
    ],
    imagePath: shot,
    maxTokens: 512,
  });
  assert.deepEqual(samples[0].parsed, { ok: true });
  assert.equal(samples[0].prompt_tokens, 42);
  assert.equal(samples[0].tokens, 19);
  const [hdrs, reqBody] = seen.at(-1);
  assert.equal(hdrs.authorization, 'Bearer sk-ant-oat-fixture-claude-sub');
  assert.equal(reqBody.model, 'claude-haiku-5-5');
  assert.equal(reqBody.messages.length, 3); // user, assistant, user
  assert.ok(reqBody.messages[0].content.some((b) => b?.type === 'image'));

  // 2. The `sonnet` alias resolves to claude-sonnet-5-5 and samples a cluster restoration.
  const sonnet = await makeModelClient('pi', { provider: 'anthropic', model: 'sonnet', baseUrl: mockBase, piAccountsDir: accountsDir });
  clients.push(sonnet);
  assert.equal(sonnet.provider, 'anthropic');
  assert.equal(sonnet.model, 'claude-sonnet-5-5');
  const [restored] = await sonnet.sampleJson({ messages: [{ role: 'user', content: '### Unit `app.js::a@0` (emitted: `a`)' }] });
  assert.equal(restored.json_ok, true);
  assert.equal(restored.parsed.units['app.js::a@0'].restored_name, 'computeSum');
  assert.equal(seen.at(-1)[1].model, 'claude-sonnet-5-5');

  // 3. No provider anywhere: a clear error naming the accounts directory, as the worker gives it.
  const empty = path.join(home, 'empty', 'pi-accounts');
  fs.mkdirSync(empty, { recursive: true });
  const prev = process.env.SLIVERBACK_HOME;
  process.env.SLIVERBACK_HOME = path.join(home, 'empty');
  try {
    await assert.rejects(makeModelClient('pi', { piAccountsDir: empty }), /Pi inference 'info' failed: No Pi provider configured/);
  } finally {
    if (prev === undefined) delete process.env.SLIVERBACK_HOME; else process.env.SLIVERBACK_HOME = prev;
  }
} finally {
  for (const c of clients) await c.close();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log('pi backend: ok');
