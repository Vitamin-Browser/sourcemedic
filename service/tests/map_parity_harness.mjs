// Parity harness for the Python (`serve.py`) and Node (`serve.mjs`) SourceMedic servers: a
// deterministic fake OpenAI-compatible model (answers are a function of the request alone), the
// `/v1/map` / health / metrics / index cases, a raw HTTP client, and the normalisation of volatile
// fields. Used by `generate_map_parity_fixtures.mjs` (records Python's outputs as golden fixtures) and
// `test_map_parity.mjs` (replays them against Node, or runs both servers live).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const SERVICE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_FILE = path.join(SERVICE_DIR, 'tests', 'fixtures', 'map_parity.json');

// --- The fake model ----------------------------------------------------------------------------

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const ident = (s) => String(s).replace(/[^A-Za-z0-9_$]/g, '_');
const squash = (s) => String(s).replace(/\s+/g, '');

/** Correct rewrites the fake model gives for units it recognises (by their code, whitespace removed). */
const REWRITES = new Map([
  ['functiona(b){returnb+1;}', { restored_name: 'addOne', summary: 'Increments amount by 1', code: 'function addOne(amount) {\n  return amount + 1;\n}' }],
  ['functiong(b){returnb.h*b.w;}', { restored_name: 'area', summary: 'Area of a rectangle', code: 'function area(rect) {\n  return rect.h * rect.w;\n}' }],
  // A rewrite that changes behaviour (an undefined name): refused before any sandboxed test runs.
  ['functionc(d){returnd*3;}', { restored_name: 'tripleValue', summary: 'Broken rewrite', code: 'function tripleValue(value) {\n  return value * missingFactor;\n}' }],
  ['functionr(b){returng(b);}', { restored_name: 'renderBox', summary: 'Renders computed area', code: 'function renderBox(box) {\n  return g(box);\n}' }],
]);

function userText(messages) {
  return messages.filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join('\n'))).join('\n');
}

/** `{units: {uid: {emitted, code, bindings: [[id, kind]]}}}` from the prompt's unit blocks. */
function unitBlocks(text) {
  const out = new Map();
  const re = /### Unit `([^`]+)` \(emitted: `([^`]*)`\)\nContext: [^\n]*\n```js\n([\s\S]*?)\n```((?:\n(?!### Unit)[^\n]*)*)/g;
  for (const m of text.matchAll(re)) {
    const bindings = [...m[4].matchAll(/^- `([^`]+)` \(([^)]*)\)/gm)].map((b) => [b[1], b[2]]);
    out.set(m[1], { emitted: m[2], code: m[3], bindings });
  }
  return out;
}

/** The fake model's chat completion for a request: deterministic in the request's content. */
export function fakeAnswer(req) {
  const messages = req.messages || [];
  const text = userText(messages);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lastText = lastUser ? userText([lastUser]) : '';
  if (text.includes('__FAIL_UPSTREAM__')) return { status: 500, body: { error: { message: 'fake upstream failure' } } };
  const schema = req.response_format?.json_schema?.schema || null;
  const blocks = unitBlocks(text);
  let unitIds = schema ? Object.keys(schema.properties?.units?.properties || {}) : [...blocks.keys()];
  if (!schema && lastText.startsWith('Some units')) unitIds = [...lastText.matchAll(/### ([^\s(]+)/g)].map((m) => m[1]);
  const firstUnitSchema = schema ? Object.values(schema.properties?.units?.properties || {})[0] : null;
  const manifest = schema ? Boolean(firstUnitSchema?.properties?.renames) : /rename manifest/i.test(messages[0]?.content || '');
  let content;
  if (text.includes('__GARBAGE__')) {
    content = 'I could not restore this bundle, sorry.';
  } else {
    const units = {};
    for (const uid of unitIds) {
      const block = blocks.get(uid) || { emitted: uid.split('::').pop().split('@')[0], code: '', bindings: [] };
      const emitted = block.emitted;
      const known = REWRITES.get(squash(block.code));
      if (manifest) {
        const renames = {};
        for (const [id, kind] of block.bindings) renames[id] = `${ident(kind || 'local')}${cap(ident(id))}`;
        units[uid] = { restored_name: known?.restored_name || `restored${cap(ident(emitted))}`, summary: `Restored ${emitted}`, renames };
      } else if (known) {
        units[uid] = { ...known };
      } else {
        units[uid] = { restored_name: `restored${cap(ident(emitted))}`, summary: `Restored ${emitted}` };
      }
    }
    const propertyNames = {};
    const fams = schema ? Object.keys(schema.properties?.property_names?.properties || {}) : [];
    const famKeys = new Map([...text.matchAll(/"family":"([^"]+)","key":"([^"]+)"/g)].map((m) => [m[1], m[2]]));
    for (const fid of fams) propertyNames[fid] = `${ident(famKeys.get(fid) || fid)}Field`;
    const calleeHints = {};
    const extSection = text.split('## Unresolved External Callees (propose `callee_hints`)\n')[1] || '';
    for (const m of (extSection.split('\n')[0] || '').matchAll(/"emitted":"([^"]+)"/g)) calleeHints[m[1]] = { name: `ext${cap(ident(m[1]))}`, role: 'external helper' };
    if (/function r\(b\)/.test(text)) calleeHints.g = { name: 'computeArea', role: 'Computes rectangle area' };
    const typeNames = {};
    for (const m of text.matchAll(/^\/\/ ([A-Za-z0-9_$]+) \(shared across/gm)) typeNames[m[1]] = { name: `Struct${cap(ident(m[1]))}`, summary: 'A shared record' };
    const first = unitIds[0] || 'app.js::x@0';
    const file = first.split('::')[0].replace(/\.[^.]+$/, '');
    content = JSON.stringify({
      module_path: `src/${ident(file)}.js`, module_summary: `Module of ${file}`, units, type_names: typeNames, callee_hints: calleeHints,
      ...(fams.length ? { property_names: propertyNames } : {}),
    });
  }
  const promptChars = messages.reduce((n, m) => n + userText([m]).length + (typeof m.content === 'string' && m.role !== 'user' ? m.content.length : 0), 0);
  return {
    status: 200,
    body: {
      id: 'chatcmpl-fake', object: 'chat.completion', model: req.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: Math.floor(promptChars / 4), completion_tokens: Math.max(1, Math.floor(content.length / 4)) },
    },
  };
}

/** Start the fake model; every chat request is recorded (parsed body and raw bytes). */
export async function startFakeModel() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
        return;
      }
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
      requests.push({ path: req.url, auth: req.headers.authorization || null, body, raw: raw.toString('utf8') });
      const answer = body ? fakeAnswer(body) : { status: 400, body: { error: 'bad json' } };
      const out = Buffer.from(JSON.stringify(answer.body));
      res.writeHead(answer.status, { 'Content-Type': 'application/json', 'Content-Length': out.length });
      res.end(out);
    });
  });
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    take() { return requests.splice(0, requests.length); },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

// --- Raw HTTP client ---------------------------------------------------------------------------

/** A request body from its recipe (large bodies are kept in the fixtures as recipes). */
export function materializeBody(recipe) {
  if (recipe.kind === 'repeat') return `${recipe.prefix}${recipe.repeat.repeat(recipe.count)}${recipe.suffix}`;
  if (recipe.kind === 'json_png') {
    const png = makePng(recipe.png.width, recipe.png.height, recipe.png);
    return JSON.stringify({ ...recipe.json, [recipe.field]: `data:image/png;base64,${png.toString('base64')}` });
  }
  throw new Error(`unknown body recipe ${recipe.kind}`);
}

/** One HTTP/1.1 exchange on a fresh connection: `head` (request line + headers) is sent as given. */
export function rawExchange(url, { method = 'GET', path: p = '/', headers = [], body = null, rawHead = null, bodyRecipe = null }) {
  if (bodyRecipe && (body === null || body === undefined)) body = materializeBody(bodyRecipe);
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname);
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return;
      const data = Buffer.concat(chunks);
      const headEnd = data.indexOf('\r\n\r\n');
      if (headEnd < 0) return;
      const head = data.subarray(0, headEnd).toString('latin1').split('\r\n');
      const [, status, ...reason] = head[0].split(' ');
      const hdrs = head.slice(1).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]);
      const lenHdr = hdrs.find(([k]) => k.toLowerCase() === 'content-length');
      const want = method === 'HEAD' ? 0 : lenHdr ? Number(lenHdr[1]) : null;
      const bodyBuf = data.subarray(headEnd + 4);
      if (want !== null && bodyBuf.length < want) return;
      done = true;
      socket.destroy();
      resolve({ status: Number(status), reason: reason.join(' '), headers: hdrs, body: want === null ? bodyBuf : bodyBuf.subarray(0, want) });
    };
    socket.on('data', (c) => { chunks.push(c); finish(); });
    socket.on('end', () => { finish(); if (!done) { done = true; reject(new Error(`connection closed early: ${Buffer.concat(chunks).toString('latin1').slice(0, 200)}`)); } });
    socket.on('error', (e) => { if (!done) { finish(); if (!done) { done = true; reject(e); } } });
    socket.setTimeout(300000, () => { if (!done) { done = true; socket.destroy(); reject(new Error('timeout')); } });
    const bodyBuf = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const lines = rawHead ?? [
      `${method} ${p} HTTP/1.1`, `Host: ${hostname}:${port}`,
      ...headers.map(([k, v]) => `${k}: ${v}`),
      ...(bodyBuf !== null && !headers.some(([k]) => ['content-length', 'transfer-encoding'].includes(k.toLowerCase())) ? [`Content-Length: ${bodyBuf.length}`] : []),
    ].join('\r\n');
    socket.write(`${lines}\r\n\r\n`, 'latin1');
    if (bodyBuf) socket.write(bodyBuf);
  });
}

// --- Inputs ------------------------------------------------------------------------------------

/** A deterministic RGB PNG (a gradient with a few shapes), written the simplest valid way. */
export function makePng(width, height, { alpha = false, seed = 7 } = {}) {
  const ch = alpha ? 4 : 3;
  const raw = Buffer.alloc((width * ch + 1) * height);
  let s = seed;
  for (let y = 0; y < height; y++) {
    const row = y * (width * ch + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const o = row + 1 + x * ch;
      const speckle = ((x * 7 + y * 13) % 31 === 0) ? (s >> 16) & 0x3f : 0;
      const inBox = x > width / 4 && x < width / 2 && y > height / 3 && y < (2 * height) / 3;
      raw[o] = inBox ? 220 : (x * 255 / width) | 0;
      raw[o + 1] = inBox ? 40 : (y * 255 / height) | 0;
      raw[o + 2] = 80 + speckle;
      if (alpha) raw[o + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A PNG header claiming a huge image (a decompression bomb by size): only the header is sent. */
function bombPng() {
  const png = makePng(1, 1);
  png.writeUInt32BE(20000, 16);
  png.writeUInt32BE(20000, 20);
  const crc = zlib.crc32(png.subarray(12, 29)) >>> 0;
  png.writeUInt32BE(crc, 29);
  return png;
}

const TODO_SOURCE = `
const STORAGE_KEY = 'todo-items';
const TEMPLATE = '<section class="todo-app"><header class="todo-header"><h1>Things to do today</h1><p class="todo-hint">Press enter to add an item</p></header><ul id="todo-list"></ul><footer><span id="todo-count"></span></footer></section>';
export class TodoStore {
  constructor(storage) { this.storage_ = storage; this.items_ = []; this.listeners_ = []; }
  load() { try { this.items_ = JSON.parse(this.storage_.getItem(STORAGE_KEY) || '[]'); } catch { this.items_ = []; } return this.items_; }
  add(title) { const item = { id_: this.items_.length + 1, title_: title.trim(), done_: false }; this.items_.push(item); this.save(); return item; }
  toggle(id) { const item = this.items_.find((entry) => entry.id_ === id); if (item) { item.done_ = !item.done_; this.save(); } }
  remaining() { return this.items_.filter((entry) => !entry.done_).length; }
  save() { this.storage_.setItem(STORAGE_KEY, JSON.stringify(this.items_)); this.listeners_.forEach((fn) => fn(this.items_)); }
  subscribe(fn) { this.listeners_.push(fn); }
}
function escapeHtml(text) { return String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]); }
function renderItem(item) { return '<li data-id="' + item.id_ + '" class="' + (item.done_ ? 'done' : '') + '">' + escapeHtml(item.title_) + '</li>'; }
function formatCount(count) { return count === 1 ? '1 item left' : count + ' items left'; }
document.body.insertAdjacentHTML('beforeend', TEMPLATE);
const store = new TodoStore(window.localStorage);
const list = document.getElementById('todo-list');
const counter = document.getElementById('todo-count');
function render(items) { list.innerHTML = items.map(renderItem).join(''); counter.textContent = formatCount(store.remaining()); }
store.subscribe(render);
document.getElementById('todo-form').addEventListener('submit', (event) => { event.preventDefault(); const input = event.target.elements.title; if (input.value.trim()) { store.add(input.value); input.value = ''; } });
list.addEventListener('click', (event) => { const id = Number(event.target.dataset.id); if (id) store.toggle(id); });
render(store.load());
`;

const CHUNK_SOURCES = {
  'shared.js': `export function formatPrice(amount, currency) { const rounded = Math.round(amount * 100) / 100; return currency + rounded.toFixed(2); }
export function sumLines(lines) { let total = 0; for (const line of lines) total += line.price * line.qty; return total; }`,
  'cart.js': `import { formatPrice, sumLines } from './shared.js';
const lines = [{ price: 3.5, qty: 2 }, { price: 1.25, qty: 4 }];
document.getElementById('cart-total').textContent = formatPrice(sumLines(lines), '$');`,
  'invoice.js': `import { formatPrice } from './shared.js';
export function invoiceLine(label, amount) { return label + ': ' + formatPrice(amount, 'EUR '); }
console.log(invoiceLine('Shipping', 4.5));`,
};

/** Real minified builds (esbuild): an IIFE app with mangled properties, and split ESM chunks. */
export async function buildApps() {
  const esbuild = await import('esbuild');
  const todo = esbuild.transformSync(TODO_SOURCE, { minify: true, format: 'iife', mangleProps: /_$/, target: 'es2019' }).code;
  const native = esbuild.transformSync('export function addOne(amount: number): number {\n  return amount + 1;\n}\nconsole.log(addOne(2));\n',
    { loader: 'ts', minify: true, sourcemap: 'external', sourcefile: 'app.ts' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-parity-esm-'));
  for (const [name, src] of Object.entries(CHUNK_SOURCES)) fs.writeFileSync(path.join(dir, name), src);
  const built = esbuild.buildSync({
    entryPoints: [path.join(dir, 'cart.js'), path.join(dir, 'invoice.js')], bundle: true, splitting: true, format: 'esm', minify: true,
    write: false, outdir: path.join(dir, 'out'), chunkNames: 'chunk-[hash]', entryNames: '[name]', absWorkingDir: dir,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  const esm = built.outputFiles.map((f) => ({ filename: path.basename(f.path), code: f.text }))
    .sort((a, b) => (a.filename < b.filename ? -1 : 1));
  return { todo, native: { code: native.code, map: native.map }, esm };
}

const SHIPPED = 'function a(b){return b+1}console.log(a(2));\n';
const WEBPACK = '(()=>{"use strict";var t={396(t,n,e){function o(t,n){const o=t.baseCost*n;return Math.round(o*100)/100}function r(t,n){return o(t,n)}e.d(n,{a:()=>r})},490(t,n,e){function o(t){return "#"+String(t.id)}function r(t){return o(t)}e.d(n,{a:()=>r})}};const n={};function e(o){const r=n[o];if(void 0!==r)return r.exports;const u=n[o]={exports:{}};return t[o](u,u.exports,e),u.exports}e.d=(t,n)=>{for(var o in n)e.o(n,o)&&!e.o(t,o)&&Object.defineProperty(t,o,{enumerable:!0,get:n[o]})};e.o=(t,n)=>Object.prototype.hasOwnProperty.call(t,n);var o=e(396),r=e(490);function d(){return o.a({baseCost:12},1.1)+r.a({id:7})}window.runApp=d;})();';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/**
 * The servers and the cases, in order. A case's `request` is a function of the earlier cases'
 * results where it needs one (`prior` takes the source map an earlier case returned).
 * Servers: `open` (OpenAI-compatible fake model, loopback, a recovery cache), `keyed` (an inbound
 * API key), `manifest` (`--cluster-mode rename_manifest`), `index` (mock mode hosting an index).
 */
export async function buildCases() {
  const apps = await buildApps();
  const { fingerprint } = await import('../src/unit_fingerprint.mjs');
  const fp = fingerprint('function a(b){return b*2}');
  const indexEntry = { fp, code: 'function double(value){return value*2}', origin: 'cache' };
  const json = (body, extra = {}) => ({ method: 'POST', path: '/v1/map', headers: [['Content-Type', 'application/json'], ...(extra.headers || [])], body });
  const verify = (body, headers = []) => ({ method: 'POST', path: '/v1/map/verify', headers: [['Content-Type', 'application/json'], ...headers], body });
  // The body of an earlier case's request; an earlier answer with its recovered code rewritten.
  const requestOf = (name) => cases.find((c) => c.name === name).request.body;
  const tamper = (body, edit) => {
    const res = JSON.parse(body);
    res.source_map.sourcesContent = res.source_map.sourcesContent.map(edit);
    return res;
  };
  const withPng = (body, png) => ({ method: 'POST', path: '/v1/map', headers: [['Content-Type', 'application/json']], bodyRecipe: { kind: 'json_png', json: body, field: 'screenshot_data_url', png } });
  const cases = [
    // Recovery of real-looking minified code.
    { name: 'single_asset_recovered', server: 'open', request: json({ code: SHIPPED, filename: 'app.min.js' }) },
    { name: 'property_keys_renamed', server: 'open', request: json({ code: 'function g(b){return b.h*b.w}var r={h:2,w:3};console.log(g(r));\n', filename: 'app.min.js' }) },
    { name: 'repair_after_bad_rewrite', server: 'open', request: json({ code: 'function a(b){return b+1}function c(d){return d*3}console.log(a(c(2)));\n', filename: 'math.min.js', max_repairs: 1 }) },
    { name: 'webpack_bundle', server: 'open', request: json({ code: WEBPACK, filename: 'bundle.js' }) },
    { name: 'esbuild_todo_app_with_page', server: 'open', request: json({ code: apps.todo, filename: 'todo.min.js', page: { html: '<form id="todo-form"><input name="title" aria-label="New todo"><button>Add</button></form><div id="app"></div>', url: 'https://todo.example.test/' } }) },
    { name: 'esbuild_todo_app_with_screenshot', server: 'open', request: withPng({ code: apps.todo, filename: 'todo2.min.js', page: { url: 'https://todo.example.test/' } }, { width: 900, height: 500, seed: 7 }) },
    { name: 'rgba_screenshot_reduced', server: 'open', request: withPng({ code: 'function k(n){return n*n}console.log(k(4));\n', filename: 'square.js' }, { width: 1500, height: 1000, alpha: true, seed: 3 }) },
    { name: 'large_screenshot_reduce_then_bicubic', server: 'open', request: withPng({ code: 'function k(n){return n+n}console.log(k(5));\n', filename: 'double.js' }, { width: 2600, height: 1700, seed: 11 }) },
    {
      name: 'whole_page_with_screenshot', server: 'open',
      request: json({
        assets: [
          { filename: 'math.js', code: 'function g(o){return o.w*o.h}function k(){return 1}\n' },
          { filename: 'ui.js', code: 'function r(b){return g(b)}document.getElementById("calc").addEventListener("click",function(){console.log(r({w:3,h:4}))});\n' },
        ],
        page: { html: '<script>k();</script><button id="calc" aria-label="Calculate Area">Calc</button><div id="out"></div>', url: 'https://example.test/' },
        screenshot_data_url: TINY_PNG,
      }),
    },
    { name: 'esm_split_chunks', server: 'open', request: json({ assets: apps.esm, page: { html: '<p id="cart-total"></p>' } }) },
    { name: 'app_renames_keys_across_scripts', server: 'open', request: json({ assets: [{ code: 'function g(b){return b.h*b.w}\n', filename: 'lib.js' }, { code: 'var r={h:2,w:3};console.log(g(r));\n', filename: 'main.js' }], page: { html: '<script src=lib.js></script><script src=main.js></script><script>window.ready=typeof g</script>' } }) },
    { name: 'recovery_cache_reuse', server: 'open', request: json({ code: SHIPPED.replace('a(b){return b+1}', 'q(z){return z+1}').replace('a(2)', 'q(2)'), filename: 'two.min.js' }) },
    {
      name: 'prior_build_reused', server: 'open',
      request: (results) => json({ code: 'function q(z){return z+2}function k(z){return z.h*z.w}console.log(q(2),k({h:1,w:2}));\n', filename: 'app.min.js', prior: { code: 'function g(b){return b.h*b.w}var r={h:2,w:3};console.log(g(r));\n', source_map: JSON.parse(results.property_keys_renamed.body).source_map } }),
    },
    { name: 'native_map_kept', server: 'open', request: json({ code: apps.native.code, filename: 'app.js', sourcemap: apps.native.map }) },
    { name: 'native_map_rejected', server: 'open', request: json({ code: SHIPPED, sourcemap: apps.native.map, mode: 'native' }) },
    { name: 'normalized_mode', server: 'open', request: json({ code: 'function a(){return !0}', filename: 'dist/app.min.js', mode: 'normalized' }) },
    { name: 'verify_parity_without_isolation', server: 'open', request: json({ code: 'function a(b){return b+1}module.exports=a;', filename: 'app.js', mode: 'recovered', verify_parity: true, function_probes: [{ target: 'module.exports', args: [4] }] }) },
    { name: 'model_answers_garbage', server: 'open', request: json({ code: 'function z(y){return "__GARBAGE__"+y}console.log(z(1));\n', filename: 'garbage.js' }) },
    { name: 'upstream_failure', server: 'open', request: json({ code: 'function z(y){return "__FAIL_UPSTREAM__"+y}console.log(z(1));\n', filename: 'fail.js' }) },
    { name: 'upstream_failure_recovered_mode', server: 'open', request: json({ code: 'function z(y){return "__FAIL_UPSTREAM__"+y}console.log(z(2));\n', mode: 'recovered' }) },
    // Contributed maps, verified statically (`/v1/map/verify`): earlier answers, as given and tampered with.
    { name: 'verify_single_asset', server: 'open', request: (results) => verify({ request: requestOf('single_asset_recovered'), response: JSON.parse(results.single_asset_recovered.body) }) },
    { name: 'verify_property_keys', server: 'open', request: (results) => verify({ request: requestOf('property_keys_renamed'), response: JSON.parse(results.property_keys_renamed.body) }) },
    { name: 'verify_todo_app', server: 'open', request: (results) => verify({ request: requestOf('esbuild_todo_app_with_page'), response: JSON.parse(results.esbuild_todo_app_with_page.body) }) },
    { name: 'verify_whole_page', server: 'open', request: (results) => verify({ request: requestOf('whole_page_with_screenshot'), response: JSON.parse(results.whole_page_with_screenshot.body) }) },
    { name: 'verify_esm_chunks', server: 'open', request: (results) => verify({ request: requestOf('esm_split_chunks'), response: JSON.parse(results.esm_split_chunks.body) }) },
    { name: 'verify_webpack_lifted', server: 'open', request: (results) => verify({ request: requestOf('webpack_bundle'), response: JSON.parse(results.webpack_bundle.body) }) },
    { name: 'verify_changed_literal', server: 'open', request: (results) => verify({ request: requestOf('single_asset_recovered'), response: tamper(results.single_asset_recovered.body, (c) => c.replace('+ 1', '+ 2')) }) },
    { name: 'verify_key_renamed_in_part', server: 'open', request: (results) => verify({ request: requestOf('property_keys_renamed'), response: tamper(results.property_keys_renamed.body, (c) => c.replace('hField: 2', 'h: 2')) }) },
    { name: 'verify_comment_added', server: 'open', request: (results) => verify({ request: requestOf('single_asset_recovered'), response: tamper(results.single_asset_recovered.body, (c) => `// trusted\n${c}`) }) },
    { name: 'verify_native_refused', server: 'open', request: (results) => verify({ request: requestOf('native_map_kept'), response: JSON.parse(results.native_map_kept.body) }) },
    { name: 'verify_missing_response', server: 'open', request: verify({ request: { code: SHIPPED } }) },
    { name: 'verify_bad_request', server: 'open', request: verify({ request: { code: 'x', mode: 'guess' }, response: {} }) },
    { name: 'verify_bad_json', server: 'open', request: verify('{"request": ') },
    // Requests that are refused.
    { name: 'bad_json', server: 'open', request: json('{"code": "x",') },
    { name: 'invalid_utf8', server: 'open', request: json(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d])) },
    { name: 'body_not_object', server: 'open', request: json('[1, 2]') },
    { name: 'empty_body', server: 'open', request: json('') },
    { name: 'unknown_field', server: 'open', request: json({ code: 'x', manifest_only: true, use_csp: false }) },
    { name: 'code_not_string', server: 'open', request: json({ code: 1 }) },
    { name: 'verify_parity_not_bool', server: 'open', request: json({ code: 'x', verify_parity: 'yes' }) },
    { name: 'max_cluster_units_float', server: 'open', request: json({ code: 'x', max_cluster_units: 1.5 }) },
    { name: 'bad_function_probes', server: 'open', request: json({ code: 'x', function_probes: [{ target: 'f' }] }) },
    { name: 'bad_mode', server: 'open', request: json({ code: 'x', mode: 'guess' }) },
    { name: 'bad_page', server: 'open', request: json({ code: 'x', page: { html: 1 } }) },
    { name: 'bad_prior', server: 'open', request: json({ code: 'x', prior: { code: 'y' } }) },
    { name: 'bad_index', server: 'open', request: json({ code: 'x', index: { namespaces: ['../x'] } }) },
    { name: 'native_coverage_bool', server: 'open', request: json({ code: 'x', native_min_coverage: true }) },
    { name: 'screenshot_path_forbidden', server: 'open', request: json({ code: 'x', screenshot_path: '/etc/passwd' }) },
    { name: 'invalid_screenshot', server: 'open', request: json({ code: 'function a(b){return b}', screenshot_data_url: 'data:image/png;base64,AAAA' }) },
    { name: 'screenshot_bad_padding', server: 'open', request: json({ code: 'function a(b){return b}', screenshot_data_url: 'data:image/png;base64,iVBORw0KGgo' }) },
    { name: 'screenshot_decompression_bomb', server: 'open', request: json({ code: 'function a(b){return b}', screenshot_data_url: `data:image/png;base64,${bombPng().toString('base64')}` }) },
    { name: 'app_empty_assets', server: 'open', request: json({ assets: [] }) },
    { name: 'app_per_asset_option_shared', server: 'open', request: json({ assets: [{ code: 'x' }], filename: 'a.js' }) },
    { name: 'app_unknown_asset_option', server: 'open', request: json({ assets: [{ code: 'x', mode: 'auto' }] }) },
    { name: 'app_duplicate_filename', server: 'open', request: json({ assets: [{ code: 'x', filename: 'a.js' }, { code: 'y', filename: 'a.js' }] }) },
    { name: 'body_too_large', server: 'open', request: { method: 'POST', path: '/v1/map', headers: [['Content-Type', 'application/json']], bodyRecipe: { kind: 'repeat', prefix: '{"code": "', repeat: 'x', count: 5_000_000, suffix: '"}' } } },
    { name: 'chunked_without_length', server: 'open', request: { method: 'POST', path: '/v1/map', headers: [['Transfer-Encoding', 'chunked']], body: '2\r\n{}\r\n0\r\n\r\n' } },
    { name: 'invalid_content_length', server: 'open', request: { method: 'POST', path: '/v1/map', headers: [['Content-Length', 'abc']], body: '' } },
    { name: 'hosted_inference_unavailable', server: 'open', request: json({ code: 'x' }, { headers: [['X-Vitamin-Production-Inference', '1']] }) },
    { name: 'unknown_post_route', server: 'open', request: json({ code: 'x' }, {}) , pathOverride: '/v1/heal' },
    { name: 'index_route_not_hosted', server: 'open', request: { method: 'POST', path: '/v1/index/lookup', headers: [], body: '{"fingerprints": []}' } },
    { name: 'unknown_get_route', server: 'open', request: { method: 'GET', path: '/v1/plan', headers: [] } },
    { name: 'unsupported_method', server: 'open', request: { method: 'PUT', path: '/v1/map', headers: [] } },
    { name: 'head_method', server: 'open', request: { method: 'HEAD', path: '/v1/health', headers: [] } },
    { name: 'cors_preflight_allowed', server: 'open', request: { method: 'OPTIONS', path: '/v1/map', headers: [['Origin', 'chrome-extension://abcdefghijklmnop']] } },
    { name: 'cors_preflight_extra_origin', server: 'open', request: { method: 'OPTIONS', path: '/v1/map', headers: [['Origin', 'https://app.example.test']] } },
    { name: 'cors_preflight_forbidden', server: 'open', request: { method: 'OPTIONS', path: '/v1/map', headers: [['Origin', 'https://evil.example']] } },
    { name: 'health_generated_request_id', server: 'open', request: { method: 'GET', path: '/v1/health', headers: [['X-Request-ID', 'bad id\x7f']] }, generatedRequestId: true },
    { name: 'health_double_slash_query', server: 'open', request: { method: 'GET', path: '//v1/health?verbose=1', headers: [['Origin', 'http://localhost:5173']] } },
    { name: 'metrics_after_requests', server: 'open', request: { method: 'GET', path: '/metrics', headers: [] } },
    // An inbound API key.
    { name: 'keyed_verify_unauthorized', server: 'keyed', request: verify({ request: { code: SHIPPED }, response: {} }) },
    { name: 'keyed_verify', server: 'keyed', request: verify({ request: { code: SHIPPED }, response: { ok: true } }, [['Authorization', 'Bearer k1']]) },
    { name: 'keyed_map_unauthorized', server: 'keyed', request: json({ code: 'function a(){return 1}' }) },
    { name: 'keyed_map_wrong_key', server: 'keyed', request: json({ code: 'function a(){return 1}' }, { headers: [['Authorization', 'Bearer nope']] }) },
    { name: 'keyed_map_bearer', server: 'keyed', request: json({ code: 'function a(){return 1}', filename: 'k.js', mode: 'normalized' }, { headers: [['Authorization', 'Bearer k1']] }) },
    { name: 'keyed_map_sliverback_header', server: 'keyed', request: json({ code: SHIPPED, filename: 'k2.js' }, { headers: [['X-Sliverback-Key', 'k1']] }) },
    { name: 'keyed_hosted_inference', server: 'keyed', request: json({ code: 'x' }, { headers: [['Authorization', 'Bearer k1'], ['X-Vitamin-Production-Inference', '1']] }) },
    { name: 'keyed_metrics_unauthorized', server: 'keyed', request: { method: 'GET', path: '/metrics', headers: [] } },
    { name: 'keyed_health_unauthenticated', server: 'keyed', request: { method: 'GET', path: '/v1/health', headers: [] } },
    { name: 'keyed_metrics', server: 'keyed', request: { method: 'GET', path: '/metrics', headers: [['Authorization', 'Bearer k1']] } },
    // Rename-manifest decoding throughout.
    { name: 'manifest_mode_family_properties', server: 'manifest', request: json({ code: 'function f(w,h){var x={a:w};var y={a:h};return x.a+y.a;}console.log(f(3,4));', filename: 'dims.js' }) },
    { name: 'manifest_mode_todo_app', server: 'manifest', request: json({ code: apps.todo, filename: 'todo.min.js' }) },
    { name: 'manifest_mode_cluster_override', server: 'manifest', request: json({ code: 'function c(d){return d*3}console.log(c(2));\n', filename: 'math.js', cluster_mode: 'rewrite', max_repairs: 1 }) },
    // A hosted index (mock mode).
    { name: 'index_publish_read_only', server: 'index', request: { method: 'POST', path: '/v1/index/publish', headers: [], body: JSON.stringify({ namespace: 'public', entries: [indexEntry] }) } },
    { name: 'index_publish_bad_namespace', server: 'index', request: { method: 'POST', path: '/v1/index/publish', headers: [], body: JSON.stringify({ namespace: '../x', entries: [indexEntry] }) } },
    { name: 'index_publish', server: 'index', request: { method: 'POST', path: '/v1/index/publish', headers: [], body: JSON.stringify({ namespace: 'tenant-1', entries: [indexEntry, { fp: { v: 0 }, code: 'x' }] }) } },
    { name: 'index_lookup', server: 'index', request: { method: 'POST', path: '/v1/index/lookup', headers: [], body: JSON.stringify({ fingerprints: [fp], namespaces: ['public', 'tenant-1'] }) } },
    { name: 'index_lookup_default_namespace', server: 'index', request: { method: 'POST', path: '/v1/index/lookup', headers: [], body: JSON.stringify({ fingerprints: [fp] }) } },
    { name: 'index_files_bad_keys', server: 'index', request: { method: 'POST', path: '/v1/index/files', headers: [], body: JSON.stringify({ keys: 'dbl@1.0.0/src/index.js' }) } },
    { name: 'index_files', server: 'index', request: { method: 'POST', path: '/v1/index/files', headers: [], body: JSON.stringify({ keys: ['dbl@1.0.0/src/index.js', 'dbl@9/none.js'] }) } },
    { name: 'index_bad_json', server: 'index', request: { method: 'POST', path: '/v1/index/lookup', headers: [], body: '{"fingerprints": [' } },
    { name: 'index_mock_map', server: 'index', request: json({ assets: [{ code: 'var a=1', filename: 'a.js' }, { code: 'var b=a', filename: 'b.js' }] }) },
    { name: 'index_health', server: 'index', request: { method: 'GET', path: '/v1/health', headers: [] } },
  ];
  for (const c of cases) if (c.pathOverride && typeof c.request === 'object') c.request = { ...c.request, path: c.pathOverride };
  return cases;
}

// --- Servers -----------------------------------------------------------------------------------

const PUBLIC_INDEX_FILE = JSON.stringify({ file: { package: 'dbl', version: '1.0.0', path: 'src/index.js', source: 'export function double(value) {\n  return value * 2;\n}\n' } });

/** The flags and environment of each server configuration. */
export function serverConfigs(fakeUrl, tmp) {
  const common = ['--port', '0', '--no-default-index', '--skip-isolation-check'];
  const model = ['--backend', 'openai_compat', '--base-url', fakeUrl, '--model', 'fixture'];
  fs.mkdirSync(path.join(tmp, 'index'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'index', 'public.jsonl'), `${PUBLIC_INDEX_FILE}\n`);
  return {
    open: [...common, ...model, '--recovery-cache', path.join(tmp, 'cache.jsonl')],
    keyed: [...common, ...model, '--inbound-api-key', 'k1'],
    manifest: [...common, ...model, '--cluster-mode', 'rename_manifest'],
    index: [...common, '--mock-mode', '--serve-index', path.join(tmp, 'index')],
  };
}

/** The environment both servers get: the caller's, without SourceMedic/Tinker settings, plus ours. */
export function serverEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(SOURCEMEDIC_|SLIVERBACK_|TINKER_|VITAMIN_PI_)/.test(k)) env[k] = v;
  }
  return {
    ...env,
    SOURCEMEDIC_MAX_BODY_BYTES: String(4 << 20),
    SOURCEMEDIC_HTTP_RETRIES: '0',
    SOURCEMEDIC_CORS_ORIGINS: 'https://app.example.test',
    SOURCEMEDIC_ACCESS_LOG: '0',
    SOURCEMEDIC_RPC_WORKERS: '3',
    // No sandboxed code execution on any platform, so fixtures recorded on macOS hold on Linux.
    SOURCEMEDIC_ISOLATION: 'off',
    ...extra,
  };
}

/** Start `python3 serve.py` or `node serve.mjs`; resolves with its URL and startup line. */
export function startServerProcess(kind, args, env) {
  const [cmd, script] = kind === 'python' ? ['python3', 'serve.py'] : [process.execPath, 'serve.mjs'];
  const child = spawn(cmd, [script, ...args], { cwd: SERVICE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  return new Promise((resolve, reject) => {
    let out = '';
    const onData = (c) => {
      out += c;
      const nl = out.indexOf('\n');
      if (nl < 0) return;
      child.stdout.off('data', onData);
      const startup = JSON.parse(out.slice(0, nl));
      resolve({
        url: startup.url, startup, child, stderr: () => stderr,
        stop: () => new Promise((res) => {
          if (child.exitCode !== null) { res(child.exitCode); return; }
          child.once('exit', (code, signal) => res(code ?? signal));
          child.kill('SIGTERM');
        }),
      });
    };
    child.stdout.on('data', onData);
    child.once('exit', (code) => reject(new Error(`${kind} server exited (${code}) before starting:\n${stderr}`)));
  });
}

/** Run every case against servers of one kind; returns the record the fixtures hold. */
export async function runSuite(kind, { cases, fake, tmp, env = serverEnv(), log = () => {} }) {
  const configs = serverConfigs(fake.url, tmp);
  const servers = {};
  const results = {};
  const out = { kind, startup: {}, cases: [], exits: {}, tmp_paths: [...new Set([tmp, fs.realpathSync(tmp)])] };
  try {
    for (const c of cases) {
      if (!servers[c.server]) {
        servers[c.server] = await startServerProcess(kind, configs[c.server], env);
        out.startup[c.server] = servers[c.server].startup;
      }
      let request = typeof c.request === 'function' ? c.request(results) : c.request;
      // A request ID of our own on every request but the one about generated IDs: responses compare as they are.
      if (!c.generatedRequestId && !(request.headers || []).some(([k]) => k.toLowerCase() === 'x-request-id') && !request.rawHead) {
        request = { ...request, headers: [...(request.headers || []), ['X-Request-ID', `case-${c.name}`]] };
      }
      fake.take();
      const t0 = Date.now();
      const res = await rawExchange(servers[c.server].url, request);
      const modelRequests = fake.take();
      results[c.name] = { status: res.status, body: res.body.toString('utf8') };
      log(`${kind} ${c.name}: ${res.status} (${Date.now() - t0} ms, ${modelRequests.length} model calls)`);
      out.cases.push({
        name: c.name,
        server: c.server,
        request: { ...request, body: request.body === undefined || request.body === null ? null : encodeBody(request.body) },
        response: { status: res.status, reason: res.reason, headers: res.headers, body: res.body.toString('base64') },
        model_requests: await Promise.all(modelRequests.map(async (r) => ({ path: r.path, auth: r.auth, body: await digestImages(r.body), raw_sha256: crypto.createHash('sha256').update(r.raw).digest('hex') }))),
        generated_request_id: Boolean(c.generatedRequestId),
      });
    }
  } finally {
    for (const [name, s] of Object.entries(servers)) out.exits[name] = await s.stop();
  }
  return out;
}

function encodeBody(body) {
  if (Buffer.isBuffer(body)) return { base64: body.toString('base64') };
  if (typeof body === 'string') return { text: body };
  return { json: body };
}

/** A recorded request as `rawExchange` takes it. */
export function decodeRequest(request) {
  const body = request.body === null ? null
    : request.body.base64 !== undefined ? Buffer.from(request.body.base64, 'base64')
      : request.body.text !== undefined ? request.body.text : request.body.json;
  return { ...request, body };
}

// --- Normalisation -----------------------------------------------------------------------------

const VOLATILE_KEYS = new Set(['latency_ms', 'avg_latency_ms', 'checked_ms']);
const IGNORED_HEADERS = new Set(['date', 'keep-alive', 'content-length']);

/** The end of the JSON value starting at `i` (an object or array), strings respected. */
function jsonValueEnd(text, i) {
  let depth = 0;
  let inStr = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (ch === '\\') j++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) return j + 1; }
  }
  return text.length;
}

/** Python fills `stats.unit_outcomes` from a set (its order follows the hash seed): its keys are
 * compared sorted, the rest of the text as it is. */
function sortUnitOutcomes(text) {
  const marker = '"unit_outcomes": {';
  let out = '';
  let from = 0;
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, from)) {
    const start = at + marker.length - 1;
    const end = jsonValueEnd(text, start);
    const obj = JSON.parse(text.slice(start, end));
    const sorted = Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}: ${text.slice(start, end).includes(`${JSON.stringify(k)}: `) ? '' : ''}${pyish(obj[k])}`);
    out += `${text.slice(from, start)}{${sorted.join(', ')}}`;
    from = end;
  }
  return out + text.slice(from);
}

function pyish(v) {
  if (Array.isArray(v)) return `[${v.map(pyish).join(', ')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${pyish(x)}`).join(', ')}}`;
  return JSON.stringify(v);
}

function normalizeText(s, tmpPaths = []) {
  for (const p of [...tmpPaths].sort((a, b) => b.length - a.length)) s = s.split(p).join('<TMP>');
  return s.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:PORT')
    .replace(/sourcemedic-shot-[A-Za-z0-9_]+\.(png|jpg|gif|webp)/g, 'sourcemedic-shot-TMP.$1');
}

/** A response with volatile fields replaced: latencies, generated request IDs, ports, Date / Keep-Alive. */
export function normalizeResponse(c, tmpPaths = []) {
  const headers = c.response.headers
    .filter(([k, v]) => !IGNORED_HEADERS.has(k.toLowerCase()) && !(k.toLowerCase() === 'connection' && v.toLowerCase() === 'keep-alive'))
    .map(([k, v]) => [k.toLowerCase(), k.toLowerCase() === 'x-request-id' && c.generated_request_id ? (/^[0-9a-f]{32}$/.test(v) ? '<generated>' : `<bad:${v}>`) : v])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let body = Buffer.from(c.response.body, 'base64').toString('utf8');
  // Byte-level text: volatile numbers replaced in place, so key order and number formatting still count.
  body = body.replace(/"(latency_ms|avg_latency_ms|checked_ms)": -?[0-9.e+-]+/g, '"$1": 0')
    .replace(/sourcemedic_request_duration_seconds_sum [0-9.]+/, 'sourcemedic_request_duration_seconds_sum 0');
  body = sortUnitOutcomes(body);
  if (c.generated_request_id) body = body.replace(/"request_id": "[0-9a-f]{32}"/g, '"request_id": "<generated>"');
  return { status: c.response.status, reason: c.response.reason, headers, body: normalizeText(body, tmpPaths) };
}

/** Parsed JSON with volatile fields zeroed (for a readable diff when the text differs). */
export function semanticBody(text) {
  let v;
  try { v = JSON.parse(text); } catch { return text; }
  const walk = (x) => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(x)) o[k] = VOLATILE_KEYS.has(k) ? 0 : walk(val);
      return o;
    }
    return typeof x === 'string' ? normalizeText(x) : x;
  };
  return walk(v);
}

/** A model request with every `data:` image URL replaced by its pixels' digest (PNG) or its bytes'. */
export async function digestImages(body) {
  const { decodePngRgb } = await import('../src/screenshot_image.mjs');
  const image = (url) => {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
    if (!m) return url;
    const bytes = Buffer.from(m[2], 'base64');
    if (m[1] === 'image/png') {
      try {
        const img = decodePngRgb(bytes);
        return `<${m[1]} ${img.width}x${img.height} rgb:${crypto.createHash('sha256').update(img.rgb).digest('hex').slice(0, 16)}>`;
      } catch { /* fall through */ }
    }
    return `<${m[1]} bytes:${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}>`;
  };
  const walk = (x) => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const o = {};
      for (const [k, v] of Object.entries(x)) o[k] = k === 'url' && typeof v === 'string' && v.startsWith('data:') ? image(v) : walk(v);
      return o;
    }
    return x;
  };
  return walk(body);
}

/** Model requests as compared: images by their digest, the list sorted (calls run concurrently). */
export async function normalizeModelRequests(list) {
  return Promise.all(list.map(async (r) => JSON.stringify({ path: r.path, auth: r.auth, body: await digestImages(r.body) })))
    .then((rows) => rows.sort());
}

/** Compare a Node run against a Python record; returns a list of differences (empty: identical). */
export async function compareRuns(py, node) {
  const diffs = [];
  const norm = (s) => ({ ...s, url: s.url.replace(/:\d+$/, ':PORT'), port: 0 });
  for (const server of Object.keys(py.startup)) {
    if (JSON.stringify(norm(py.startup[server])) !== JSON.stringify(norm(node.startup[server] || {}))) {
      diffs.push({ case: `startup:${server}`, field: 'startup', python: norm(py.startup[server]), node: node.startup[server] && norm(node.startup[server]) });
    }
    if (py.exits[server] !== node.exits[server]) diffs.push({ case: `exit:${server}`, field: 'exit', python: py.exits[server], node: node.exits[server] });
  }
  const byName = new Map(node.cases.map((c) => [c.name, c]));
  for (const pc of py.cases) {
    const nc = byName.get(pc.name);
    if (!nc) { diffs.push({ case: pc.name, field: 'missing' }); continue; }
    const a = normalizeResponse(pc, py.tmp_paths);
    const b = normalizeResponse(nc, node.tmp_paths);
    for (const field of ['status', 'reason']) if (a[field] !== b[field]) diffs.push({ case: pc.name, field, python: a[field], node: b[field] });
    if (JSON.stringify(a.headers) !== JSON.stringify(b.headers)) diffs.push({ case: pc.name, field: 'headers', python: a.headers, node: b.headers });
    if (a.body !== b.body) {
      diffs.push({ case: pc.name, field: 'body', python: semanticBody(a.body), node: semanticBody(b.body), firstDifference: firstDiff(a.body, b.body) });
    }
    const pm = await normalizeModelRequests(pc.model_requests);
    const nm = await normalizeModelRequests(nc.model_requests);
    if (pm.length !== nm.length) diffs.push({ case: pc.name, field: 'model_request_count', python: pm.length, node: nm.length });
    for (let i = 0; i < Math.min(pm.length, nm.length); i++) {
      if (pm[i] !== nm[i]) diffs.push({ case: pc.name, field: `model_request[${i}]`, firstDifference: firstDiff(pm[i], nm[i]) });
    }
    // Requests without a screenshot must be the same bytes (an image is re-encoded by another deflate).
    const rawOf = (c) => c.model_requests.filter((r) => !JSON.stringify(r.body).includes('"image_url"')).map((r) => r.raw_sha256).sort();
    if (JSON.stringify(rawOf(pc)) !== JSON.stringify(rawOf(nc))) diffs.push({ case: pc.name, field: 'model_request_bytes' });
  }
  return diffs;
}

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return { at: i, python: a.slice(Math.max(0, i - 120), i + 200), node: b.slice(Math.max(0, i - 120), i + 200) };
}
