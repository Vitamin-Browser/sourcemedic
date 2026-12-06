import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONFIGURATIONS, DEFAULT_CONFIGURATION, PROFILES, caseLabels, describeManifest, effectiveRun,
  parseArguments, requestBody, requestSummary, resolveBenchmark, resolveConfiguration,
} from './config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, 'run.mjs');
const toolchain = path.resolve(here, '../../research/node_modules');
const chromium = [process.env.CHROMIUM_PATH,
  path.resolve(here, '../../research/spa/benchmarks/build-toolchain/chrome-158.0.8127.107/chrome-linux64/chrome')]
  .find(file => file && fsSync.existsSync(file));
const sha = data => createHash('sha256').update(data).digest('hex');
const context = { adapter: { name: 'adapter.mjs', sha256: 'a'.repeat(64), graderFiles: 0 }, runnerSha256: 'b'.repeat(64), node: process.version };

test('adapter metadata is validated and never defaulted to a wave or split', () => {
  const bare = resolveBenchmark(undefined);
  assert.equal(bare.wave, null);
  assert.equal(bare.split, null);
  assert.equal(bare.metadataSource, 'undeclared');
  assert.equal(bare.protocol, 'sourcemedic.heal.v1');
  assert.equal(bare.inputMode, 'shipped-js-assets');
  assert.deepEqual(Object.keys(bare.compilerProfiles), ['minified', 'compiled', 'obfuscated']);
  assert.deepEqual(bare.settings, {
    requestTimeoutMs: 120000, browserActionTimeoutMs: 5000, browserNavigationTimeoutMs: 10000,
    concurrency: 1, cspRounds: null,
  });
  const declared = resolveBenchmark({ wave: 'w', split: 's', profiles: ['compiled'], settings: { requestTimeoutMs: 7 } });
  assert.equal(declared.metadataSource, 'adapter');
  assert.equal(declared.wave, 'w');
  assert.deepEqual(Object.keys(declared.compilerProfiles), ['compiled']);
  assert.equal(declared.compilerProfiles.compiled, PROFILES.compiled);
  assert.equal(declared.settings.requestTimeoutMs, 7);
  for (const bad of [{ wavee: 'x' }, { wave: '' }, { protocol: 'other' }, { inputMode: 'html' },
    { profiles: [] }, { profiles: ['nope'] }, { profiles: ['minified', 'minified'] },
    { settings: { concurrency: 2 } }, { settings: { requestTimeoutMs: 0 } }, { settings: { unknown: 1 } },
    { settings: { cspRounds: -1 } }, 'text', null]) {
    assert.throws(() => resolveBenchmark(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(caseLabels({}, declared), { split: 's', wave: 'w' });
  assert.deepEqual(caseLabels({ split: 'x' }, declared), { split: 'x', wave: 'w' });
  assert.deepEqual(caseLabels({}, bare), { split: null, wave: null });
});

test('default configuration sends the historical request bytes and summary block', () => {
  assert.equal(DEFAULT_CONFIGURATION, 'csp-off');
  const configuration = resolveConfiguration(undefined);
  assert.deepEqual({ name: configuration.name, source: configuration.source }, { name: 'csp-off', source: 'default' });
  const run = effectiveRun(resolveBenchmark(undefined), configuration, context);
  const code = 'var a=1;console.log("é", a)\n';
  for (const index of [0, 1, 11]) {
    assert.equal(requestBody(code, index, run),
      JSON.stringify({ code, filename: `asset-${index + 1}.js`, use_csp: false }));
  }
  assert.equal(requestBody('x', 0, run), '{"code":"x","filename":"asset-1.js","use_csp":false}');
  assert.deepEqual(requestSummary(run), { use_csp: false, timeoutMs: 120000 });
  assert.equal(JSON.stringify(requestSummary(run)), '{"use_csp":false,"timeoutMs":120000}');
});

test('csp-on toggles use_csp and is labelled as a naming-track experiment', () => {
  const configuration = resolveConfiguration('csp-on', 'cli');
  const run = effectiveRun(resolveBenchmark({ settings: { cspRounds: 1 } }), configuration, context);
  assert.equal(requestBody('x', 0, run), '{"code":"x","filename":"asset-1.js","use_csp":true,"csp_rounds":1}');
  assert.equal(run.settings.use_csp, true);
  assert.equal(run.settings.csp_rounds, 1);
  assert.deepEqual(run.configuration, { name: 'csp-on', source: 'cli' });
  assert.equal(run.track, 'naming');
  assert.equal(run.experiment, 'naming-track-csp');
  assert.equal(run.sourceProjectResult, false);
  assert.match(run.label, /CSP experiment/);
  assert.match(run.label, /Not a source-project result/);
  const off = effectiveRun(resolveBenchmark({ settings: { cspRounds: 1 } }), resolveConfiguration('csp-off'), context);
  assert.equal(off.settings.csp_rounds, null);
  assert.equal(requestBody('x', 0, off), '{"code":"x","filename":"asset-1.js","use_csp":false}');
  assert.equal(off.experiment, null);
  assert.equal(off.sourceProjectResult, false);
  assert.throws(() => resolveConfiguration('csp-maybe'), /Unknown configuration/);
  assert.deepEqual(Object.keys(CONFIGURATIONS), ['csp-off', 'csp-on']);
});

test('effective run records protocol, mode, profiles, wave/split, timeouts, adapter and node', () => {
  const benchmark = resolveBenchmark({ wave: 'w', split: 's', settings: { browserActionTimeoutMs: 9 } });
  const run = effectiveRun(benchmark, resolveConfiguration(undefined), context);
  assert.deepEqual(run.protocol, { name: 'sourcemedic.heal.v1', path: '/v1/heal', schemaVersion: 'sourcemedic.heal.v1' });
  assert.equal(run.inputMode, 'shipped-js-assets');
  assert.equal(run.wave, 'w');
  assert.equal(run.split, 's');
  assert.equal(run.settings.browserActionTimeoutMs, 9);
  assert.equal(run.settings.concurrency, 1);
  assert.equal(run.compilerProfiles.compiled.esbuild.target, 'es2015');
  assert.equal(run.adapter.sha256, context.adapter.sha256);
  assert.equal(run.node, process.version);
});

test('argument parsing accepts --config and the environment fallback', () => {
  assert.deepEqual(parseArguments(['evaluate', 'a', 'b']), { positional: ['evaluate', 'a', 'b'], configurationName: undefined, configurationSource: undefined });
  assert.deepEqual(parseArguments(['evaluate', 'a', 'b', '--config', 'csp-on']),
    { positional: ['evaluate', 'a', 'b'], configurationName: 'csp-on', configurationSource: 'cli' });
  assert.equal(parseArguments(['--config=csp-on', 'evaluate']).configurationName, 'csp-on');
  assert.deepEqual(parseArguments(['evaluate'], { SOURCEMEDIC_BENCHMARK_CONFIG: 'csp-on' }).configurationSource, 'env');
  assert.equal(parseArguments(['--config', 'csp-off', 'x'], { SOURCEMEDIC_BENCHMARK_CONFIG: 'csp-on' }).configurationName, 'csp-off');
  assert.throws(() => parseArguments(['--config']), /requires/);
  assert.throws(() => parseArguments(['--bogus']), /Unknown option/);
});

test('manifests written before configurable metadata stay readable', () => {
  const legacy = describeManifest({ schema: 1, cases: [
    { id: 'a-minified', profile: 'minified', split: 'benchmark-v0', wave: 'sourcemedic-v0' },
    { id: 'a-compiled', profile: 'compiled', split: 'benchmark-v0', wave: 'sourcemedic-v0' }] });
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.wave, 'sourcemedic-v0');
  assert.equal(legacy.split, 'benchmark-v0');
  assert.equal(legacy.protocol, 'sourcemedic.heal.v1');
  assert.equal(legacy.protocolInferred, true);
  assert.deepEqual(Object.keys(legacy.compilerProfiles), ['minified', 'compiled']);
  const current = describeManifest({ schema: 2, run: { benchmark: { wave: null, split: null, protocol: 'sourcemedic.heal.v1' } }, cases: [] });
  assert.equal(current.legacy, false);
  assert.equal(current.wave, null);
});

// Integration: the real runner against a stub adapter and a loopback stub service. No model is called.

const index = '<!doctype html><button id="btn">go</button><span id="out">0</span><script src="app.js"></script>';
const app = `const out = document.getElementById('out');
document.getElementById('btn').addEventListener('click', () => { out.textContent = String(Number(out.textContent) + 1); });
`;

function adapterSource(benchmark) {
  return `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
export const sites = path.join(here, 'sites');
export const fixtures = [{ id: 'tiny', ready: '#out', action: '#btn', observe: '#out', origin: { kind: 'stub' } }];
${benchmark ? `export const benchmark = ${JSON.stringify(benchmark)};` : ''}
export async function serveSite(directory, entry) {
  const server = http.createServer((request, response) => {
    const file = path.join(directory, request.url === '/' ? entry : request.url.slice(1));
    if (!fs.existsSync(file)) { response.statusCode = 404; return response.end(); }
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
    response.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}
`;
}

async function workspace(benchmark) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sourcemedic-run-test-'));
  await fs.symlink(toolchain, path.join(root, 'node_modules'));
  await fs.mkdir(path.join(root, 'sites/tiny'), { recursive: true });
  await fs.writeFile(path.join(root, 'sites/tiny/index.html'), index);
  await fs.writeFile(path.join(root, 'sites/tiny/app.js'), app);
  await fs.writeFile(path.join(root, 'adapter.mjs'), adapterSource(benchmark));
  return root;
}

function run(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [runner, ...args], {
      env: { ...process.env, SOURCEMEDIC_BENCHMARK_CONFIG: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const toolchainReady = fsSync.existsSync(path.join(toolchain, 'terser'));

test('build records adapter-declared wave, split, protocol, profiles and settings in the manifest', { skip: !toolchainReady }, async () => {
  const declared = { wave: 'stub-wave', split: 'stub-split', settings: { requestTimeoutMs: 4321 } };
  const root = await workspace(declared);
  try {
    const env = { SOURCEMEDIC_BENCHMARK_ADAPTER: path.join(root, 'adapter.mjs') };
    const built = await run(['build', path.join(root, 'corpus')], env);
    assert.equal(built.code, 0, built.stderr);
    const manifest = await readJson(path.join(root, 'corpus/manifest.json'));
    assert.equal(manifest.schema, 2);
    assert.deepEqual(manifest.cases.map(item => [item.id, item.wave, item.split]),
      ['minified', 'compiled', 'obfuscated'].map(profile => [`tiny-${profile}`, 'stub-wave', 'stub-split']));
    const { benchmark } = manifest.run;
    assert.equal(benchmark.metadataSource, 'adapter');
    assert.equal(benchmark.wave, 'stub-wave');
    assert.equal(benchmark.split, 'stub-split');
    assert.equal(benchmark.protocol, 'sourcemedic.heal.v1');
    assert.equal(benchmark.inputMode, 'shipped-js-assets');
    assert.deepEqual(benchmark.compilerProfiles, JSON.parse(JSON.stringify(PROFILES)));
    assert.equal(benchmark.settings.requestTimeoutMs, 4321);
    assert.equal(benchmark.settings.concurrency, 1);
    assert.equal(manifest.run.node, process.version);
    assert.equal(manifest.run.adapter.sha256, manifest.graderHashes.adapter);
    assert.equal(manifest.run.adapter.name, 'adapter.mjs');
    assert.equal(manifest.run.runnerSha256, manifest.graderHashes.runner);
    assert.doesNotMatch(JSON.stringify(manifest.run), /sourcemedic-v0|benchmark-v0/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an adapter without metadata gets null wave and split, not v0 labels', { skip: !toolchainReady }, async () => {
  const root = await workspace(undefined);
  try {
    const built = await run(['build', path.join(root, 'corpus')], { SOURCEMEDIC_BENCHMARK_ADAPTER: path.join(root, 'adapter.mjs') });
    assert.equal(built.code, 0, built.stderr);
    assert.match(built.stderr, /no `benchmark` metadata/);
    const manifest = await readJson(path.join(root, 'corpus/manifest.json'));
    assert.ok(manifest.cases.every(item => item.wave === null && item.split === null));
    assert.equal(manifest.run.benchmark.metadataSource, 'undeclared');
    assert.doesNotMatch(JSON.stringify(manifest), /sourcemedic-v0|benchmark-v0/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('--config is rejected outside evaluate and for unknown names', { skip: !toolchainReady }, async () => {
  const root = await workspace({ wave: 'w', split: 's' });
  try {
    const env = { SOURCEMEDIC_BENCHMARK_ADAPTER: path.join(root, 'adapter.mjs') };
    const built = await run(['build', path.join(root, 'corpus'), '--config', 'csp-on'], env);
    assert.notEqual(built.code, 0);
    assert.match(built.stderr, /--config applies to evaluate only/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function stubService() {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ url: request.url, body, headers: request.headers });
      const { code } = JSON.parse(body);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        schema_version: 'sourcemedic.heal.v1', ok: true, status: 'verified', complete: true,
        verification: { static_rename_checks: 'passed' }, code,
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

test('evaluate: default reproduces the historical request body; csp-on toggles and reports use_csp',
  { skip: !toolchainReady || !chromium, timeout: 180000 }, async () => {
    const root = await workspace({ wave: 'stub-wave', split: 'stub-split' });
    const service = await stubService();
    try {
      const env = {
        SOURCEMEDIC_BENCHMARK_ADAPTER: path.join(root, 'adapter.mjs'), CHROMIUM_PATH: chromium,
        SOURCEMEDIC_URL: service.url, SOURCEMEDIC_MODEL_LABEL: 'stub-model', SOURCEMEDIC_RUNTIME_COMMIT: 'stub-commit',
      };
      const corpus = path.join(root, 'corpus');
      assert.equal((await run(['build', corpus], env)).code, 0);
      const qualified = await run(['qualify', corpus], env);
      assert.equal(qualified.code, 0, qualified.stdout + qualified.stderr);
      const manifestSha = sha(await fs.readFile(path.join(corpus, 'manifest.json')));
      const expectedBodies = [];
      for (const profile of ['minified', 'compiled', 'obfuscated']) {
        const code = await fs.readFile(path.join(corpus, 'inputs', `tiny-${profile}`, 'app.js'), 'utf8');
        expectedBodies.push([code, JSON.stringify({ code, filename: 'asset-1.js', use_csp: false }),
          JSON.stringify({ code, filename: 'asset-1.js', use_csp: true })]);
      }

      const defaultDir = path.join(root, 'report-default');
      const first = await run(['evaluate', corpus, defaultDir], env);
      assert.equal(first.code, 0, first.stderr);
      assert.deepEqual(service.requests.map(request => request.body), expectedBodies.map(([, off]) => off));
      assert.ok(service.requests.every(request => request.url === '/v1/heal'));
      const summary = await readJson(path.join(defaultDir, 'summary.json'));
      assert.deepEqual(summary.request, { use_csp: false, timeoutMs: 120000 });
      assert.deepEqual(summary.configuration, { name: 'csp-off', source: 'default' });
      assert.equal(summary.track, 'naming');
      assert.equal(summary.experiment, null);
      assert.equal(summary.sourceProjectResult, false);
      assert.match(summary.label, /Not a source-project result/);
      assert.equal(summary.manifestSha256, manifestSha);
      assert.equal(summary.run.node, process.version);
      assert.equal(summary.run.adapter.sha256, (await readJson(path.join(corpus, 'manifest.json'))).graderHashes.adapter);
      assert.equal(summary.run.wave, 'stub-wave');
      assert.equal(summary.run.split, 'stub-split');
      assert.equal(summary.run.settings.use_csp, false);
      assert.equal(summary.run.settings.requestTimeoutMs, 120000);
      assert.equal(summary.run.settings.concurrency, 1);
      assert.equal(summary.cases, 3);
      assert.equal(summary.verified, 3);
      const recorded = await readJson(path.join(defaultDir, 'run-manifest.json'));
      assert.deepEqual(recorded.run, summary.run);
      assert.equal(recorded.manifestSha256, manifestSha);

      service.requests.length = 0;
      const cspDir = path.join(root, 'report-csp');
      const second = await run(['evaluate', corpus, cspDir, '--config', 'csp-on'], env);
      assert.equal(second.code, 0, second.stderr);
      assert.deepEqual(service.requests.map(request => request.body), expectedBodies.map(([, , on]) => on));
      const cspSummary = await readJson(path.join(cspDir, 'summary.json'));
      assert.deepEqual(cspSummary.request, { use_csp: true, timeoutMs: 120000 });
      assert.deepEqual(cspSummary.configuration, { name: 'csp-on', source: 'cli' });
      assert.equal(cspSummary.experiment, 'naming-track-csp');
      assert.equal(cspSummary.sourceProjectResult, false);
      assert.match(cspSummary.label, /Naming-track CSP experiment/);
      assert.equal(cspSummary.run.settings.use_csp, true);
      assert.equal((await readJson(path.join(cspDir, 'run-manifest.json'))).run.configuration.name, 'csp-on');
      // The two configurations differ only in the labelled fields and the request flag.
      const strip = ({ configuration, experiment, label, request, run: effective, ...rest }) => rest;
      assert.deepEqual(strip(cspSummary), strip(summary));

      const bad = await run(['evaluate', corpus, path.join(root, 'report-bad'), '--config', 'csp-maybe'], env);
      assert.notEqual(bad.code, 0);
      assert.match(bad.stderr, /Unknown configuration/);
    } finally {
      await service.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
