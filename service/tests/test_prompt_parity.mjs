// The Node ports of `cluster_prompt.py` and `guided_inference.py` against outputs recorded from Python
// (`tests/fixtures/prompt_parity.json`, written by `tests/fixtures/generate_prompt_parity.py`). Python is
// not needed to run it: prompts, the schema, confidences, screenshots, the HTTP requests the
// OpenAI-compatible client sends (replayed against a local server here) and the Pi worker parameters
// must all come out the same.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SYSTEM_CLUSTER_RESTORE, REPAIR_INSTRUCTIONS, SYSTEM_CLUSTER_RENAME_MANIFEST, buildRepairMessage, buildClusterMessages,
  parseClusterJson, compactJson,
} from '../src/cluster_prompt.mjs';
import {
  JS_ID_PATTERN, buildClusterRestorationSchema, extractSymbolAlternatives, extractSymbolLogprobs,
  extractSymbolConfidencesFromPieces, modelContextWindow, attachToFirstUser,
} from '../src/guided_schema.mjs';
import { BACKENDS, OPTIONAL_FIELD_STAGES, PiClient, makeModelClient } from '../src/model_clients.mjs';
import { decodePngRgb, imageDataUrl, imageRgb } from '../src/screenshot_image.mjs';
import { pyJsonLoads } from '../src/py_compat.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures');
const fx = pyJsonLoads(fs.readFileSync(path.join(FIXTURES, 'prompt_parity.json'), 'utf8'));
const counts = {};
const count = (k) => { counts[k] = (counts[k] || 0) + 1; };

function sameText(actual, expected, label) {
  if (actual === expected) return;
  let i = 0;
  while (i < actual.length && actual[i] === expected[i]) i++;
  const around = (s) => JSON.stringify(s.slice(Math.max(0, i - 60), i + 60));
  assert.fail(`${label}: first difference at UTF-16 index ${i}\n  node:   ${around(actual)}\n  python: ${around(expected)}`);
}

/** Same output as recorded, or an error where Python raised one. */
function sameOutcome(fn, rec, label, compare = (a, e) => assert.deepStrictEqual(a, e, label)) {
  if (rec.error !== undefined) {
    assert.throws(fn, undefined, `${label}: Python raised ${rec.error} (${rec.message})`);
    return;
  }
  compare(fn(), rec.output);
}

// Constants.
assert.equal(SYSTEM_CLUSTER_RESTORE, fx.constants.SYSTEM_CLUSTER_RESTORE);
assert.equal(REPAIR_INSTRUCTIONS, fx.constants.REPAIR_INSTRUCTIONS);
assert.equal(SYSTEM_CLUSTER_RENAME_MANIFEST, fx.constants.SYSTEM_CLUSTER_RENAME_MANIFEST);
assert.equal(JS_ID_PATTERN, fx.constants.JS_ID_PATTERN);
assert.deepEqual([...OPTIONAL_FIELD_STAGES], fx.constants.OPTIONAL_FIELD_STAGES);
assert.deepEqual([...BACKENDS], fx.constants.BACKENDS.filter((b) => b !== 'tinker'));
count('constants');

for (const c of fx.compact_json) {
  sameOutcome(() => compactJson(c.obj, c.max_chars), c, `compact_json(${c.max_chars})`, (a, e) => sameText(a, e, 'compact_json'));
  count('compact_json');
}

for (const c of fx.cluster_messages) {
  const label = `build_cluster_messages ${c.name} mode=${c.mode}`;
  const run = () => (c.mode === null ? buildClusterMessages(c.pack) : buildClusterMessages(c.pack, { mode: c.mode }));
  sameOutcome(run, c, label, (actual, expected) => {
    assert.equal(actual.length, expected.length, label);
    actual.forEach((m, i) => {
      assert.equal(m.role, expected[i].role, label);
      sameText(m.content, expected[i].content, `${label} [${m.role}]`);
    });
  });
  count('cluster_messages');
}

for (const c of fx.repair) {
  sameOutcome(() => buildRepairMessage(c.feedback_blocks, c.unit_ids), c, 'build_repair_message', (a, e) => sameText(a, e, 'repair'));
  count('repair');
}

for (const c of fx.parse) {
  sameOutcome(() => parseClusterJson(c.raw), c, `parse_cluster_json(${JSON.stringify(c.raw)})`);
  count('parse');
}

const camel = (s) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
const camelKeys = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [camel(k), v]));

for (const c of fx.schema) {
  sameOutcome(() => buildClusterRestorationSchema(camelKeys(c.kwargs)), c, `schema ${JSON.stringify(c.kwargs)}`);
  count('schema');
}

for (const c of fx.context_window) {
  assert.equal(modelContextWindow(c.model), c.output, `model_context_window(${JSON.stringify(c.model)})`);
  count('context_window');
}

fx.tokens.forEach((c, i) => {
  sameOutcome(() => extractSymbolConfidencesFromPieces(c.pieces, c.lps), c.confidences, `confidences #${i}`);
  sameOutcome(() => extractSymbolLogprobs(c.pieces, c.lps), c.logprobs, `logprobs #${i}`);
  sameOutcome(() => extractSymbolAlternatives(c.items, { maxAlts: c.max_alts }), c.alternatives, `alternatives #${i}`);
  count('token_streams');
});

for (const c of fx.attach) {
  sameOutcome(() => attachToFirstUser(c.messages, c.blocks), c, 'attach_to_first_user');
  count('attach');
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
for (const c of fx.images) {
  const img = imageRgb(path.join(FIXTURES, c.file), c.max_dim);
  assert.deepEqual([img.width, img.height, sha256(img.rgb)], [c.width, c.height, c.sha256], `_image_rgb(${c.file}, ${c.max_dim})`);
  count('images');
}

// A screenshot in a request: its pixels (the PNG bytes differ: another encoder).
const DATA_PNG = /data:image\/png;base64,[A-Za-z0-9+/=]+/g;
const pngMarker = (url) => {
  const { width, height, rgb } = decodePngRgb(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
  return `<png ${width}x${height} ${sha256(rgb)}>`;
};
const normalizeImages = (text) => text.replace(DATA_PNG, pngMarker);
const normalizeDeep = (v) => (typeof v === 'string' ? normalizeImages(v) : Array.isArray(v) ? v.map(normalizeDeep)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeDeep(x)])) : v);

function fakeServer(sc) {
  const requests = [];
  const queues = { GET: [...(sc.get || [])], POST: [...(sc.post || [])] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const spec = queues[req.method]?.shift() || { status: 500, body: 'no more canned responses' };
      const raw = Buffer.from(spec.body || '', 'utf8');
      res.writeHead(spec.status, { ...(spec.headers || {}), 'Content-Length': raw.length });
      res.end(raw);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

for (const sc of fx.http) {
  const exp = sc.expected;
  const label = `http ${sc.name}`;
  const { server, requests, origin } = await fakeServer(sc);
  const { base_url_suffix: suffix = '', ...clientKw } = sc.client;
  const sleeps = [];
  let outcome;
  let client;
  try {
    client = await makeModelClient('openai_compat', { ...camelKeys(clientKw), baseUrl: origin + suffix });
    client._sleep = async (s) => { sleeps.push(s); };
    client._uniform = (a) => a;
    try {
      outcome = { output: await client.sampleJson(camelKeys(sc.call)) };
    } catch (error) {
      outcome = { error: error.name, message: String(error.message).replaceAll(origin, '{ORIGIN}') };
    }
  } finally {
    server.close();
  }
  assert.deepEqual({
    model: client.model, context_window: client.contextWindow, base_url: client.baseUrl.replace(origin, '{ORIGIN}'),
    max_retries: client.maxRetries, effort: client.effort,
  }, exp.client_fields, `${label}: client fields`);
  if (exp.error !== undefined) {
    assert.ok(outcome.error !== undefined, `${label}: Python raised ${exp.error} (${exp.message}), Node returned`);
    // RuntimeError messages are part of the interface (the staged fallback reads them); others only fail.
    if (exp.error === 'RuntimeError') assert.equal(outcome.message, exp.message, label);
  } else {
    assert.equal(outcome.error, undefined, `${label}: ${outcome.message}`);
    assert.deepStrictEqual(outcome.output, exp.output, `${label}: samples`);
  }
  assert.deepEqual(sleeps, exp.sleeps, `${label}: retry waits`);
  assert.equal(requests.length, exp.requests.length, `${label}: number of requests`);
  requests.forEach((r, i) => {
    const e = exp.requests[i];
    assert.equal(r.method, e.method, `${label} #${i}: method`);
    assert.equal(r.path, e.path, `${label} #${i}: path`);
    sameText(normalizeImages(r.body), normalizeImages(e.body), `${label} #${i}: body`);
    for (const h of ['content-type', 'authorization', ...(r.method === 'GET' ? ['accept'] : [])]) {
      assert.equal(r.headers[h], e.headers[h], `${label} #${i}: header ${h}`);
    }
  });
  count('http_scenarios');
  counts.http_requests = (counts.http_requests || 0) + requests.length;
}

for (const sc of fx.pi) {
  const exp = sc.expected;
  const label = `pi ${sc.name}`;
  const results = [...sc.results];
  const calls = [];
  const client = await PiClient.create({
    effort: sc.client.effort,
    timeoutS: sc.client.timeout_s,
    createRuntime: () => ({ info: () => ({ provider: 'fake', model: 'fake-1', context_window: 1000 }), complete: async () => results.shift() }),
  });
  const rpc = client._rpc.bind(client);
  client._rpc = (method, params, opts) => {
    calls.push({ method, params: JSON.parse(JSON.stringify(params)), timeout_s: opts.timeoutS });
    return rpc(method, params, opts);
  };
  const output = await client.sampleJson(camelKeys(sc.call));
  assert.deepStrictEqual(output, exp.output, `${label}: samples`);
  assert.deepStrictEqual(normalizeDeep(calls), normalizeDeep(exp.calls), `${label}: worker calls`);
  count('pi_scenarios');
}

// Not decoded here (no native image libraries): a JPEG is sent as it is, which Python would re-encode as PNG.
assert.match(imageDataUrl(path.join(FIXTURES, 'images/photo_50x30.jpg')), /^data:image\/jpeg;base64,\/9j\//);
assert.equal(imageDataUrl('tests/fixtures/images/nope.png'), null);

console.log(`prompt parity with Python ${fx.python} / Pillow ${fx.pillow}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
