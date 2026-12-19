// `/v1/map` on the Node server: native, whole-bundle structurally recovered, and Layer-1 normalized
// source maps. Port of test_map_service.py (the fixture models are the same).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { startServer } from '../scripts/server.mjs';
import { checkRuntimeIsolation } from '../src/map_service.mjs';
import { buildClusterMessages } from '../src/cluster_prompt.mjs';
import { promptPack } from '../src/structural_restorer.mjs';

const SERVICE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED = 'function a(b){return b+1}console.log(a(2));\n';
const AUTHORED = 'export function addOne(amount: number): number {\n  return amount + 1;\n}\nconsole.log(addOne(2));\n';
const cleanups = [];
const baseEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SOURCEMEDIC_|SLIVERBACK_|TINKER_)/.test(k)));

/** An OpenAI-compatible fixture model: `handler(request) → reply object` (or `{status, raw}`). */
async function upstream(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const out = handler(JSON.parse(raw), req);
      if (out && out.status) {
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(out.raw);
        return;
      }
      const reply = out.reply ?? out;
      const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }], ...(out.usage ? { usage: out.usage } : {}) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${server.address().port}`;
}

const unitIdsOf = (req) => Object.keys(req.response_format?.json_schema?.schema?.properties?.units?.properties || {});
const emittedOf = (uid) => uid.split('::').pop().split('@')[0];

const structuralPrompts = [];
function structuralCluster(req) {
  const promptText = JSON.stringify(req.messages);
  structuralPrompts.push(promptText);
  let unitIds = unitIdsOf(req);
  if (!unitIds.length) unitIds = [...promptText.matchAll(/### Unit `([^`]+)`/g)].map((m) => m[1]);
  const units = {};
  for (const uid of unitIds) {
    const emitted = emittedOf(uid);
    if (emitted === 'a') units[uid] = { restored_name: 'addOne', summary: 'Increments amount by 1', code: 'function addOne(amount) {\n  return amount + 1;\n}' };
    else if (emitted === 'g') units[uid] = { restored_name: 'area', summary: 'Area of a rectangle', code: 'function area(rect) {\n  return rect.height * rect.width;\n}' };
    else units[uid] = { restored_name: emitted, summary: `Restored ${emitted}`, code: `function ${emitted}() { return 0; }` };
  }
  return { module_path: 'src/app.js', module_summary: 'Counter arithmetic module', units, type_names: {}, callee_hints: {} };
}

async function start(args) {
  const s = await startServer({ argv: ['--no-default-index', '--port', '0', ...args], env: baseEnv(), accessLog: false, isolation: checkRuntimeIsolation() });
  cleanups.push(() => s.close());
  return s;
}

async function post(url, body, p = '/v1/map') {
  const res = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return [res.status, await res.json()];
}

const fixtureServer = async (handler = structuralCluster, extra = []) => {
  const up = await upstream(handler);
  return start(['--backend', 'openai_compat', '--base-url', up, '--model', 'fixture', ...extra]);
};

try {
  {
    const { url } = await fixtureServer();
    const [status, body] = await post(url, { code: SHIPPED, filename: 'app.min.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    assert.deepEqual(body.source_map.sources, ['src/app.js']);
    assert.ok(body.source_map.sourcesContent[0].includes('function addOne(amount)'));
    assert.ok(body.source_map.sourcesContent[0].includes('console.log(addOne(2))'));
    assert.ok(body.source_map.names.includes('addOne'));
    assert.equal(body.report.identifier_coverage, 1);
    assert.equal(body.verification.units.proven, 1);
    assert.equal(body.verification.rename_check, 'passed');
    console.log('PASS structural recovered map for the shipped bytes');
  }

  {
    const { url } = await fixtureServer();
    const [status, body] = await post(url, { code: 'function g(b){return b.h*b.w}var r={h:2,w:3};console.log(g(r));\n', filename: 'app.min.js' });
    assert.equal(status, 200, JSON.stringify(body));
    const source = body.source_map.sourcesContent[0];
    assert.ok(source.includes('return rect.height * rect.width'));
    assert.ok(source.includes('height: 2'));
    assert.equal(body.stats.properties_renamed, 2);
    assert.equal(body.verification.rename_check, 'passed');
    console.log('PASS restored property keys are renamed across the file');
  }

  {
    const { url } = await fixtureServer();
    const lib = 'function g(b){return b.h*b.w}\n';
    const main = 'var r={h:2,w:3};console.log(g(r));\n';
    const page = { html: '<script src=lib.js></script><script src=main.js></script><script>window.ready=typeof g</script>' };
    const [status, body] = await post(url, { assets: [{ code: lib, filename: 'lib.js' }, { code: main, filename: 'main.js' }], page });
    assert.equal(status, 200, JSON.stringify(body));
    const [libOut, mainOut] = body.results;
    assert.deepEqual([libOut.origin, mainOut.origin], ['recovered', 'recovered']);
    assert.ok(libOut.source_map.sourcesContent[0].includes('return rect.height * rect.width'));
    assert.ok(mainOut.source_map.sourcesContent[0].includes('height: 2'));
    assert.ok(libOut.source_map.sourcesContent[0].includes('function g(rect)'));
    assert.equal(libOut.verification.source_map, 'passed');
    const [, alone] = await post(url, { code: lib, filename: 'lib.js' });
    assert.ok(alone.source_map.sourcesContent[0].includes('rect.h * rect.w'));
    console.log('PASS an app renames keys across its scripts');
  }

  {
    const { url } = await start(['--mock-mode']);
    for (const body of [{ assets: [] }, { assets: [{ code: 'x', mode: 'auto' }] }, { assets: [{ code: 'x' }], filename: 'a.js' },
      { assets: [{ code: 'x', filename: 'a.js' }, { code: 'y', filename: 'a.js' }] }]) {
      assert.equal((await post(url, body))[0], 400, JSON.stringify(body));
    }
    const [status, body] = await post(url, { assets: [{ code: 'var a=1', filename: 'a.js' }, { code: 'var b=a', filename: 'b.js' }] });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.results.map((r) => r.origin), ['normalized', 'normalized']);
    console.log('PASS app requests are validated');
  }

  {
    // A package indexed ahead of time; a site that ships it minified with its own code.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-lib-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const pkg = path.join(tmp, 'node_modules', 'tiny-fmt');
    fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'tiny-fmt', version: '1.2.3', module: 'src/index.js' }));
    fs.writeFileSync(path.join(pkg, 'src', 'index.js'),
      "const UNITS = ['B', 'KB', 'MB', 'GB'];\n"
      + "export function formatBytes(bytes, digits = 1) { let size = bytes; let unit = 0; while (size >= 1024 && unit < UNITS.length - 1) { size /= 1024; unit++; } return size.toFixed(unit ? digits : 0) + ' ' + UNITS[unit]; }\n"
      + "export function padLeft(text, width, fill = ' ') { let out = String(text); while (out.length < width) out = fill + out; return out; }\n");
    const index = path.join(tmp, 'libs.jsonl.gz');
    execFileSync(process.execPath, ['scripts/build_library_index.mjs', '-o', index, '--quick', '--min-free-mb', '0', '--package', pkg], { cwd: SERVICE, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'main.js'), "import { formatBytes, padLeft } from 'tiny-fmt';\nfunction a(b){return b+1}\nconsole.log(padLeft(formatBytes(a(2048)), 12));\n");
    const { buildSync } = await import('esbuild');
    const built = buildSync({ entryPoints: [path.join(tmp, 'main.js')], bundle: true, minify: true, format: 'iife', target: 'es2015', write: false, absWorkingDir: tmp }).outputFiles[0].text;
    const { url } = await fixtureServer(structuralCluster, ['--library-index', index]);
    const [status, body] = await post(url, { code: built, filename: 'site.min.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    assert.equal(body.stats.library_units_reused, 2, JSON.stringify(body.stats));
    assert.ok(body.stats.library_modules.includes('node_modules/tiny-fmt/src/index.js'));
    const sources = body.source_map.sourcesContent.join('\n');
    assert.ok(sources.includes('function formatBytes(bytes'));
    assert.ok(sources.includes('function padLeft(text, width'));
    assert.equal(body.verification.source_map, 'passed');
    assert.equal(body.stats.library_files_shown, 1, JSON.stringify(body.stats));
    assert.ok(sources.includes('export function formatBytes(bytes, digits = 1)'));
    console.log('PASS library units come from the index without the model');
  }

  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-cache-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const { url } = await fixtureServer(structuralCluster, ['--recovery-cache', path.join(tmp, 'cache.jsonl')]);
    let [status, first] = await post(url, { code: SHIPPED, filename: 'one.min.js' });
    assert.equal(status, 200, JSON.stringify(first));
    assert.ok(first.stats.units_published >= 1);
    const other = SHIPPED.replace('a(b){return b+1}', 'q(z){return z+1}').replace('a(2)', 'q(2)');
    let second;
    [status, second] = await post(url, { code: other, filename: 'two.min.js' });
    assert.equal(status, 200, JSON.stringify(second));
    assert.deepEqual([second.stats.cache_units_reused, second.stats.model_calls], [1, 0]);
    assert.ok(second.source_map.sourcesContent[0].includes('function addOne(amount)'));
    console.log('PASS a recovery cache serves the next asset with the same units');
  }

  {
    const { url } = await fixtureServer();
    const first = 'function a(b){return b+1}function g(b){return b.h*b.w}console.log(a(2),g({h:1,w:2}));\n';
    let [status, one] = await post(url, { code: first, filename: 'app.min.js' });
    assert.equal(status, 200, JSON.stringify(one));
    assert.ok(one.source_map.sourcesContent[0].includes('function addOne(amount)'));
    const prior = { code: first, source_map: one.source_map };
    const second = 'function q(z){return z+1}function k(z){return z.h*z.w}console.log(q(2),k({h:1,w:2}));\n';
    let two;
    [status, two] = await post(url, { code: second, filename: 'app.min.js', prior });
    assert.equal(status, 200, JSON.stringify(two));
    let source = two.source_map.sourcesContent[0];
    assert.ok(source.includes('function addOne(amount)'));
    assert.ok(source.includes('return rect.height * rect.width'));
    assert.deepEqual([two.stats.prior_units_reused, two.stats.model_calls], [2, 0]);
    assert.equal(two.report.identifier_coverage, 1);
    const third = 'function q(z){return z+2}function k(z){return z.h*z.w}console.log(q(2),k({h:1,w:2}));\n';
    let three;
    [status, three] = await post(url, { code: third, filename: 'app.min.js', prior });
    assert.equal(status, 200, JSON.stringify(three));
    source = three.source_map.sourcesContent[0];
    assert.ok(source.includes('function area(rect)'));
    assert.ok(source.includes('amount + 2'));
    assert.ok(three.stats.model_calls >= 1);
    assert.ok(structuralPrompts.at(-1).includes('Similar known code'));
    assert.equal(three.stats.prior_units_reused, 1);
    assert.ok(three.stats.prior_units_changed >= 1);
    [status] = await post(url, { code: second, prior: { code: first } });
    assert.equal(status, 400);
    console.log('PASS a new build reuses the previous recovery of unchanged units');
  }

  {
    // The fixture model rewrites every unit other than `a` as `return 0`.
    const { url } = await fixtureServer();
    structuralPrompts.length = 0;
    const [status, body] = await post(url, { code: 'function a(b){return b+1}function c(d){return d*3}console.log(a(c(2)));\n', filename: 'app.min.js', max_repairs: 1 });
    assert.equal(status, 200, JSON.stringify(body));
    const source = body.source_map.sourcesContent[0];
    assert.ok(source.includes('function addOne(amount)'));
    assert.ok(source.includes('d * 3'));
    assert.ok(!source.includes('return 0'));
    const units = body.verification.units;
    assert.deepEqual([units.proven, units.original + units.names_only], [1, 1]);
    assert.ok(Object.values(body.stats.unit_outcomes).some((o) => o.issues.includes('structure')));
    assert.equal(body.stats.repair_calls, 1);
    assert.ok(structuralPrompts.at(-1).includes('d * 3'));
    assert.ok(structuralPrompts.at(-1).includes('return 0'));
    console.log('PASS a rewrite that changes behaviour never reaches the map');
  }

  {
    const { url } = await fixtureServer();
    structuralPrompts.length = 0;
    const code = 'function a(b){return b+1}document.getElementById("add").addEventListener("click",function(){a(2)});';
    const page = { html: '<title>Counter</title><button id="add" aria-label="Add one">+</button>', url: 'https://example.test/' };
    let [status, body] = await post(url, { code, filename: 'app.js', page });
    assert.equal(status, 200, JSON.stringify(body));
    const prompt = structuralPrompts[0];
    for (const s of ['Counter', 'click', 'Add one']) assert.ok(prompt.includes(s), s);
    [status, body] = await post(url, { code, page: { html: 1 } });
    assert.equal(status, 400);
    console.log('PASS page and DOM trigger evidence reaches the cluster prompt');
  }

  {
    const s = await fixtureServer();
    if (!s.runtime.isolation.available) {
      console.log('SKIP runtime parity through structural map: Bubblewrap isolation unavailable on this host');
    } else {
      const [status, body] = await post(s.url, { code: 'function a(b){return b+1}module.exports=a;', filename: 'app.js', mode: 'recovered', verify_parity: true, function_probes: [{ target: 'module.exports', args: [4] }] });
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.verification.runtime_parity, 'passed');
      console.log('PASS runtime parity through structural map');
    }
  }

  {
    const { url } = await start(['--mock-mode']);
    const built = transformSync(AUTHORED, { loader: 'ts', minify: true, sourcemap: 'external', sourcefile: 'app.ts' });
    let [status, body] = await post(url, { code: built.code, filename: 'app.js', sourcemap: built.map });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'native');
    assert.deepEqual(body.source_map.sources, JSON.parse(built.map).sources);
    [status, body] = await post(url, { code: SHIPPED, filename: 'app.js', sourcemap: built.map });
    assert.deepEqual([status, body.origin], [200, 'normalized']);
    assert.equal(body.attempts[0].origin, 'native');
    [status, body] = await post(url, { code: SHIPPED, sourcemap: built.map, mode: 'native' });
    assert.deepEqual([status, body.error], [422, 'native_map_rejected']);
    console.log('PASS native map is checked and kept');
  }

  {
    const { url } = await start(['--mock-mode']);
    let [status, body] = await post(url, { code: 'function a(){return !0}', filename: 'dist/app.min.js', mode: 'normalized' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'normalized');
    assert.deepEqual(body.source_map.sources, ['src/app.min.js']);
    assert.ok(body.source_map.sourcesContent[0].includes('true'));
    [status, body] = await post(url, { code: SHIPPED, mode: 'guess' });
    assert.equal(status, 400);
    console.log('PASS normalized map lifts Layer 1 without a model');
  }

  {
    const basePack = {
      cluster_id: 'c0', module: { id: 'm0', path: 'src/app.js', exports: [] },
      units: [{ unit_id: 'u0', emitted_name: 'a', code: 'function a(x){return x.h+x.i;}' }],
      renamable_properties: [{ family: 'f0', key: 'h', sites: 4, alias_hint: 'height' }, { family: 'f1', key: 'i', sites: 2 }],
    };
    const pp = promptPack(basePack, { knownPropNames: { h: 'rowHeight', unused: 'ignored' } });
    assert.deepEqual({ ...pp.known_prop_names }, { h: 'rowHeight' });
    const userText = buildClusterMessages(pp)[1].content;
    assert.ok(userText.includes('Safe Renamable Property Keys'));
    assert.ok(userText.includes('"alias_hint":"height"'));
    assert.ok(userText.includes('Already-Restored Property Keys'));
    assert.ok(userText.includes('"h":"rowHeight"'));
    assert.ok(!userText.includes('unused'));
    console.log('PASS renamable properties and known props in prompt');
  }

  {
    // Gemini (like Ollama and llama.cpp) through its OpenAI-compatible endpoint: the API root in
    // --base-url is kept, refused fields are dropped, and answering once for `n` is fine.
    const captured = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        captured.push({ path: req.url, auth: req.headers.authorization, body });
        const refused = ['chat_template_kwargs', 'logprobs'].find((k) => k in body);
        if (refused) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Invalid JSON payload received. Unknown name "${refused}": Cannot find field.` } }));
          return;
        }
        const units = {};
        for (const uid of unitIdsOf(body)) {
          const emitted = emittedOf(uid);
          units[uid] = { restored_name: emitted === 'a' ? 'addOne' : emitted, summary: `Restored ${emitted}`, code: emitted === 'a' ? 'function addOne(amount) {\n  return amount + 1;\n}' : `function ${emitted}() { return 0; }` };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ module_path: 'src/app.js', module_summary: 'Arithmetic module', units, type_names: {}, callee_hints: {} }) } }], usage: { prompt_tokens: 321, completion_tokens: 50 } }));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
    const { url } = await start(['--backend', 'openai_compat', '--base-url', `http://127.0.0.1:${server.address().port}/v1beta/openai`, '--api-key', 'gem-test-key', '--model', 'gemini-4-hydrogen', '--effort', '0.25']);
    const [status, body] = await post(url, { code: SHIPPED, filename: 'app.min.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    assert.ok(body.source_map.sourcesContent[0].includes('function addOne(amount)'));
    assert.equal(body.stats.prompt_tokens, 321);
    assert.equal(body.stats.tokens, 50);
    assert.equal(captured[0].path, '/v1beta/openai/chat/completions');
    assert.equal(captured[0].auth, 'Bearer gem-test-key');
    const accepted = captured.at(-1).body;
    assert.equal(accepted.reasoning_effort, 'low');
    assert.equal(accepted.response_format.type, 'json_schema');
    assert.ok(!('logprobs' in accepted));
    console.log('PASS gemini openai endpoint fallbacks and token accounting');
  }

  {
    const wpBundle = '(()=>{"use strict";var t={396(t,n,e){function o(t,n){const o=t.baseCost*n;return Math.round(o*100)/100}function r(t,n){return o(t,n)}e.d(n,{a:()=>r})},490(t,n,e){function o(t){return "#"+String(t.id)}function r(t){return o(t)}e.d(n,{a:()=>r})}};const n={};function e(o){const r=n[o];if(void 0!==r)return r.exports;const u=n[o]={exports:{}};return t[o](u,u.exports,e),u.exports}e.d=(t,n)=>{for(var o in n)e.o(n,o)&&!e.o(t,o)&&Object.defineProperty(t,o,{enumerable:!0,get:n[o]})};e.o=(t,n)=>Object.prototype.hasOwnProperty.call(t,n);var o=e(396),r=e(490);function d(){return o.a({baseCost:12},1.1)+r.a({id:7})}window.runApp=d;})();';
    const seenPrompts = [];
    const { url } = await fixtureServer((req) => {
      const msgText = JSON.stringify(req.messages || []);
      seenPrompts.push(msgText);
      const units = {};
      const is396 = msgText.includes('baseCost') && !msgText.includes('loadModule') && !msgText.includes('String(');
      const is490 = msgText.includes('String(');
      for (const uid of unitIdsOf(req)) {
        const sym = emittedOf(uid);
        if (is396 && sym === 'o') units[uid] = { restored_name: 'computeScaledCost', summary: 'Scales base cost', code: 'function computeScaledCost(item,rate){const scaled=item.baseCost*rate;return Math.round(scaled*100)/100}' };
        else if (is396 && sym === 'r') units[uid] = { restored_name: 'calculateItemPrice', summary: 'Calculates price', code: 'function calculateItemPrice(item,rate){return o(item,rate)}' };
        else if (is490 && sym === 'o') units[uid] = { restored_name: 'formatItemTag', summary: 'Formats item id tag', code: 'function formatItemTag(item){return "#"+String(item.id)}' };
        else if (is490 && sym === 'r') units[uid] = { restored_name: 'renderTag', summary: 'Renders item tag', code: 'function renderTag(item){return o(item)}' };
        else if (sym === 'e') units[uid] = { restored_name: 'loadModule', summary: 'Webpack module require', code: 'function loadModule(modId){const cached=n[modId];if(undefined!==cached){return cached.exports;}const mod=n[modId]={exports:{}};t[modId](mod,mod.exports,loadModule);return mod.exports;}' };
        else if (sym === 'd') units[uid] = { restored_name: 'runInvoice', summary: 'Runs invoice', code: 'function runInvoice(){return o.a({baseCost:12},1.1)+r.a({id:7})}' };
      }
      return { reply: { module_path: 'src/mod.js', module_summary: 'Module', units, type_names: {}, callee_hints: {} }, usage: { prompt_tokens: 100, completion_tokens: 50 } };
    }, ['--model', 'mock']);
    const [status, body] = await post(url, { code: wpBundle, filename: 'app.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    const all = body.source_map.sourcesContent.join('\n');
    for (const s of ['function computeScaledCost(', 'function formatItemTag(', 'function runInvoice(']) assert.ok(all.includes(s), s);
    const m396 = seenPrompts.filter((p) => p.includes('baseCost') && !p.includes('loadModule') && !p.includes('runApp'));
    assert.ok(m396.every((p) => !p.includes('formatItemTag')));
    assert.ok(body.report.coverage >= 0.90, `coverage ${body.report.coverage}`);
    assert.ok(body.report.identifier_coverage >= 0.95, `identifier coverage ${body.report.identifier_coverage}`);
    const run = execFileSync(process.execPath, ['-e', "const w={}; const fn=new Function('window', process.argv[1]); fn(w); process.stdout.write(String(w.runApp()));", all], { encoding: 'utf8' });
    assert.equal(run, '13.2#7');
    console.log('PASS colliding webpack modules keep isolated names and high token coverage');
  }

  {
    const { url } = await fixtureServer((req) => {
      const schema = req.response_format?.json_schema?.schema || {};
      const fams = Object.keys(schema.properties?.property_names?.properties || {});
      const units = {};
      for (const uid of unitIdsOf(req)) units[uid] = { restored_name: 'sumDimensions', summary: 'Sums width and height from two internal objects', renames: { w: 'widthVal', h: 'heightVal', x: 'widthBox', y: 'heightBox' } };
      const props = fams.length >= 2 ? { [fams[0]]: 'width', [fams[1]]: 'height' } : {};
      return { reply: { module_path: 'src/dims.js', module_summary: 'Dimension helper', units, type_names: {}, callee_hints: {}, property_names: props }, usage: { prompt_tokens: 90, completion_tokens: 35 } };
    }, ['--model', 'mock', '--cluster-mode', 'rename_manifest']);
    const [status, body] = await post(url, { code: 'function f(w,h){var x={a:w};var y={a:h};return x.a+y.a;}console.log(f(3,4));', filename: 'dims.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    const src = body.source_map.sourcesContent[0];
    assert.ok(src.includes('function sumDimensions(widthVal, heightVal)'));
    assert.ok(src.includes('widthBox.width'));
    assert.ok(src.includes('heightBox.height'));
    assert.equal(body.stats.repair_calls, 0);
    assert.equal(body.verification.units.proven, 1);
    console.log('PASS rename manifest mode and family property names');
  }

  {
    const calls = [];
    const { url } = await fixtureServer((req) => {
      const unitProps = req.response_format?.json_schema?.schema?.properties?.units?.properties || {};
      const isManifest = 'renames' in (Object.values(unitProps)[0]?.properties || {});
      calls.push({ isManifest, prompt: JSON.stringify(req.messages) });
      const units = {};
      for (const uid of Object.keys(unitProps)) {
        units[uid] = isManifest
          ? { restored_name: 'tripleValue', summary: 'Triples the input value', renames: { d: 'value', t: 'label' } }
          : { restored_name: 'tripleValue', summary: 'Broken rewrite', code: 'function tripleValue(value) { return 0; }' };
      }
      return { module_path: 'src/math.js', module_summary: 'Math helper', units, type_names: {}, callee_hints: {} };
    }, ['--model', 'mock']);
    const [status, body] = await post(url, { code: 'function c(d){return d*3}console.log(c(2));\n', filename: 'math.js', max_repairs: 1 });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(calls.map((c) => c.isManifest), [false, true]);
    assert.ok(body.source_map.sourcesContent[0].includes('function tripleValue(value)'));
    assert.ok(body.source_map.sourcesContent[0].includes('value * 3'));
    assert.equal(body.verification.units.proven, 1);
    assert.equal(body.stats.repair_calls, 1);
    calls.length = 0;
    const longHtml = `<section class='card'>${'<span>status item</span>'.repeat(8)}</section>`;
    const [status2, body2] = await post(url, { code: `function r(t){return "${longHtml}" + t}console.log(r("ok"));\n`, filename: 'view.js' });
    assert.equal(status2, 200, JSON.stringify(body2));
    assert.deepEqual(calls.map((c) => c.isManifest), [true]);
    assert.ok(calls[0].prompt.includes('__SM_STR_0__'));
    assert.ok(body2.source_map.sourcesContent[0].includes('function tripleValue(label)'));
    assert.ok(body2.source_map.sourcesContent[0].includes(longHtml));
    assert.equal(body2.verification.units.proven, 1);
    console.log('PASS auto mode repairs a drifting rewrite via manifest and elides long literals');
  }

  {
    const { url } = await fixtureServer();
    const code = 'const root = Function("return this")();\nfunction a(b){return b+1}\nconsole.log(root === globalThis, a.name, a.toString(), a(4));\n';
    const [status, body] = await post(url, { code, filename: 'reflect.js' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.origin, 'recovered');
    const src = body.source_map.sourcesContent[0];
    assert.ok(src.includes('function addOne(amount)'));
    assert.ok(src.includes('globalThis'));
    assert.ok(src.includes('(addOne, "a")'));
    assert.equal(body.verification.source_map, 'passed');
    assert.equal(body.verification.rename_check, 'passed');
    console.log('PASS reflection rewriter unlocks name, toString and the global accessor in the map');
  }

  {
    const callOrder = [];
    const promptsByFile = {};
    const { url } = await fixtureServer((req) => {
      const promptText = JSON.stringify(req.messages);
      const unitIds = unitIdsOf(req);
      const fname = unitIds.some((u) => u.startsWith('ui.js::')) ? 'ui.js' : 'math.js';
      callOrder.push(fname);
      promptsByFile[fname] = promptText;
      const units = {};
      const calleeHints = {};
      for (const uid of unitIds) {
        const emitted = emittedOf(uid);
        if (emitted === 'r') {
          units[uid] = { restored_name: 'renderBox', summary: 'Renders computed area into DOM', code: 'function renderBox(box) {\n  return g(box);\n}' };
          calleeHints.g = { name: 'computeArea', role: 'Computes rectangle area' };
        } else if (emitted === 'g') units[uid] = { restored_name: 'computeArea', summary: 'Computes area of rectangle', code: 'function computeArea(rect) {\n  return rect.w * rect.h;\n}' };
        else if (emitted === 'k') units[uid] = { restored_name: 'bootWidget', summary: 'Inline boot hook', code: 'function bootWidget() {\n  return 1;\n}' };
        else units[uid] = { restored_name: emitted, summary: emitted, code: `function ${emitted}() {}` };
      }
      return { module_path: `src/${fname}`, module_summary: `Module ${fname}`, units, type_names: {}, callee_hints: calleeHints };
    }, ['--model', 'mock']);
    const page = { html: '<script>k();</script><button id="calc" aria-label="Calculate Area">Calc</button><div id="out"></div>', url: 'https://example.test/' };
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const [status, body] = await post(url, {
      assets: [{ filename: 'math.js', code: 'function g(o){return o.w*o.h}function k(){return 1}\n' },
        { filename: 'ui.js', code: 'function r(b){return g(b)}document.getElementById("calc").addEventListener("click",function(){console.log(r({w:3,h:4}))});\n' }],
      page, screenshot_data_url: tinyPng,
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.results.length, 2);
    const [mathRes, uiRes] = body.results;
    assert.equal(mathRes.origin, 'recovered');
    assert.equal(uiRes.origin, 'recovered');
    assert.equal(callOrder[0], 'ui.js');
    for (const s of ['computeArea', '[ui.js]', 'Calculate Area']) assert.ok(promptsByFile['math.js'].includes(s), s);
    assert.ok(promptsByFile['ui.js'].includes('image_url'));
    assert.ok(promptsByFile['math.js'].includes('image_url'));
    const mathSrc = mathRes.source_map.sourcesContent[0];
    const uiSrc = uiRes.source_map.sourcesContent[0];
    assert.ok(mathSrc.includes('function computeArea(rect)'));
    assert.ok(uiSrc.includes('computeArea(box)'));
    assert.ok(mathSrc.includes('function k()'));
    assert.equal(mathRes.verification.source_map, 'passed');
    assert.equal(uiRes.verification.source_map, 'passed');
    console.log('PASS whole page map propagates across files and jointly renames shared globals');
  }

  {
    // In-process custom resolver (`resolveIndexes`, as used by Cloudflare Worker + D1):
    // functions on the resolver must survive LocalRpc and both publish and reuse units.
    const { MapService, OpenAICompatClient, FingerprintIndex } = await import('../src/worker.mjs');
    const store = new FingerprintIndex();
    let calls = 0;
    const modelUrl = await upstream((body) => {
      calls++;
      const units = {};
      for (const uid of unitIdsOf(body)) {
        units[uid] = { restored_name: 'sumPair', summary: 'Adds two values.', code: 'function sumPair(left, right) { return left + right; }' };
      }
      return { module_path: 'src/math.js', module_summary: 'Math helpers', units, type_names: {}, callee_hints: {} };
    });
    const resolver = {
      name: 'in-memory-custom',
      kind: 'index',
      async lookup(fps) {
        return fps.map((fp) => (fp ? store.lookup(fp) : []));
      },
      async files() { return {}; },
      async publish(entries) {
        let added = 0;
        for (const e of entries) {
          if (e?.fp?.exact && e?.code) {
            store.add({ fp: e.fp, code: e.code, origin: e.origin || 'cache', ref: null, pos: null });
            added++;
          }
        }
        return added;
      },
    };
    const svc = new MapService({
      getClient: async () => new OpenAICompatClient({ baseUrl: modelUrl, apiKey: 'test', model: 'mock', maxRetries: 0 }),
      isolation: { available: false, error: 'worker_runtime' },
      resolveIndexes: (spec) => (spec?.publish || spec?.namespaces?.length ? [resolver] : []),
    });
    const first = await svc.mapAsset({
      code: 'function f(a,b){return a+b}',
      filename: 'one.js',
      mode: 'recovered',
      index: { namespaces: ['u_test'], publish: 'u_test' },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(calls, 1, 'first call invokes the model');
    assert.ok(first.stats.units_published >= 1, `expected published units, got ${JSON.stringify(first.stats)}`);

    const callsAfterFirst = calls;
    const second = await svc.mapAsset({
      code: 'function g(x,y){return x+y}',
      filename: 'two.js',
      mode: 'recovered',
      index: { namespaces: ['u_test'], publish: 'u_test' },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(calls, callsAfterFirst, 'second asset reuses unit from custom resolver with zero model calls');
    assert.ok(second.source_map.sourcesContent[0].includes('left + right'));
    console.log('PASS custom in-process resolveIndexes publishes and reuses units across LocalRpc');
  }
} finally {
  for (const fn of cleanups.reverse()) await fn();
}
