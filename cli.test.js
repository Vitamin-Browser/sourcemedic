import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const cli = path.join(import.meta.dirname, 'cli.js');
async function serve(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push(body ? JSON.parse(body) : null);
      const [status, payload] = handler(requests.at(-1));
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'r-' + requests.length });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  test.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function run(args, { url, stdin } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [cli, ...args], { env: { ...process.env, SOURCEMEDIC_URL: url } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

const map = { version: 3, sources: ['../../src/app.js'], sourcesContent: ['const answer = 1;\n'], names: [], mappings: 'AAAA' };
const mapped = (body) => [200, { ok: true, filename: body.filename,
  origin: 'native', source_map: map, report: { coverage: 1 }, attempts: [] }];

test('maps a build directory and writes maps, sources and a report', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-map-'));
  await writeFile(path.join(dir, 'app.js'), 'var a=1;\n//# sourceMappingURL=app.js.map\n');
  await writeFile(path.join(dir, 'app.js.map'), '{"version":3}');
  await writeFile(path.join(dir, 'index.html'), '<button id="go">Go</button>');
  const { url, requests } = await serve(mapped);
  const out = path.join(dir, 'out');
  const result = await run(['map', dir, '-o', out, '-q'], { url });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { native: 1 });
  assert.deepEqual(requests[0], { code: 'var a=1;\n//# sourceMappingURL=app.js.map\n', filename: 'app.js', sourcemap: '{"version":3}',
    page: { html: '<button id="go">Go</button>' } });
  assert.equal(JSON.parse(await readFile(path.join(out, 'app.js.map'), 'utf8')).file, 'app.js');
  // Source paths cannot leave the output directory.
  assert.equal(await readFile(path.join(out, 'sources/app.js/src/app.js'), 'utf8'), 'const answer = 1;\n');
  assert.equal(JSON.parse(await readFile(path.join(out, 'sourcemedic-report.json'), 'utf8')).assets[0].origin, 'native');
});

test('a later run reuses an earlier run\'s recovery as prior, across content-hashed names', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-prior-'));
  const recovered = (body) => [200, { ...mapped(body)[1], origin: 'recovered' }];
  const { url, requests } = await serve(recovered);
  await writeFile(path.join(dir, 'app.3f9a1c2e.js'), 'function a(b){return b+1}\n');
  const first = path.join(dir, 'first');
  assert.equal((await run(['map', path.join(dir, 'app.3f9a1c2e.js'), '-o', first, '-q'], { url })).code, 0);
  assert.equal(requests[0].prior, undefined);
  const next = path.join(dir, 'next');
  await mkdir(next);
  await writeFile(path.join(next, 'app.7b2d9e10.js'), 'function q(z){return z+1}\n');
  const result = await run(['map', next, '-o', path.join(dir, 'out2'), '--prior', first, '-q'], { url });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests[1].prior.code, await readFile(path.join(first, 'app.3f9a1c2e.js'), 'utf8'));
  assert.deepEqual(requests[1].prior.source_map, { ...map, file: 'app.3f9a1c2e.js' });
  assert.equal((await run(['map', next, '-o', path.join(dir, 'out3'), '--prior', path.join(dir, 'missing')], { url })).code, 1);
});

test('sends parity options and uses distinct exit codes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-cli-'));
  const file = path.join(dir, 'lib.js');
  await writeFile(file, 'function f(a){return a}');
  await writeFile(path.join(dir, 'probes.json'), '[{"target":"f","args":[1]}]');
  const { url, requests } = await serve(mapped);
  const parity = await run(['map', file, '-o', path.join(dir, 'o1'), '--verify-parity', '--probes', path.join(dir, 'probes.json'), '--mode', 'recovered', '-q'], { url });
  assert.equal(parity.code, 0, parity.stderr);
  assert.deepEqual(requests[0].function_probes, [{ target: 'f', args: [1] }]);
  assert.equal(requests[0].verify_parity, true);
  assert.equal(requests[0].mode, 'recovered');

  const rejected = await serve(() => [422, { ok: false, error: 'recovery_failed' }]);
  assert.equal((await run(['map', file, '-o', path.join(dir, 'o2'), '-q'], { url: rejected.url })).code, 2);
  assert.equal((await run(['health'], { url: 'http://127.0.0.1:9' })).code, 3);
  assert.equal((await run(['map', file], {})).code, 1);
  assert.equal((await run(['map', file, '-o', dir, '--bogus'], {})).code, 1);
  assert.equal((await run(['map', '/nonexistent/file.js', '-o', dir], {})).code, 1);
  assert.equal((await run(['map', file, '-o', dir, '--probes', 'p.json'], {})).code, 1);
  assert.equal((await run(['map', file, '-o', dir, '--mode', 'bogus'], {})).code, 1);
  assert.equal((await run(['map', file, '-o', dir, '--cluster-mode', 'bogus'], {})).code, 1);
  assert.equal((await run(['--help'], {})).code, 0);
});

test('maps inline scripts jointly, emits DevTools Local Overrides, and supports --cluster-mode', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-inline-'));
  const srcDir = path.join(dir, 'src');
  await mkdir(srcDir);
  await writeFile(path.join(srcDir, 'app.js'), 'function a(){return 1;}\n');
  await writeFile(path.join(srcDir, 'index.html'), '<button id="go">Go</button><script>window.bootApp = function(x){ return x + 1; };</script><script type="application/json">{"ignored":true}</script>');
  const { url, requests } = await serve((body) => {
    if (body.assets) {
      return [200, { ok: true, results: body.assets.map((a) => ({ ok: true, filename: a.filename, origin: 'recovered', source_map: map, report: { coverage: 1 }, attempts: [] })) }];
    }
    return mapped(body);
  });
  const out = path.join(dir, 'out');
  const res = await run(['map', srcDir, '-o', out, '--cluster-mode', 'rename_manifest', '--devtools-overrides', 'https://app.example.com', '-q'], { url });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { recovered: 2 });
  assert.equal(requests[0].cluster_mode, 'rename_manifest');
  assert.deepEqual(requests[0].assets.map((a) => a.filename), ['app.js', '__inline_0.js']);
  // DevTools Local Overrides written for non-inline script with inline base64 data URL source map
  const overrideCode = await readFile(path.join(out, 'devtools-overrides/app.example.com/app.js'), 'utf8');
  assert.ok(overrideCode.includes('//# sourceMappingURL=data:application/json;charset=utf-8;base64,'));
  const report = JSON.parse(await readFile(path.join(out, 'sourcemedic-report.json'), 'utf8'));
  assert.equal(report.devtools_overrides_dir, 'devtools-overrides');
  assert.equal(report.assets.find((a) => a.path === '__inline_0.js').inline, true);

  // --no-inline-scripts skips inline script mapping and records inline_scripts_not_mapped
  const outNoInline = path.join(dir, 'out-no-inline');
  const res2 = await run(['map', srcDir, '-o', outNoInline, '--no-inline-scripts', '-q'], { url });
  assert.equal(res2.code, 0, res2.stderr);
  assert.deepEqual(JSON.parse(res2.stdout), { native: 1 });
  const report2 = JSON.parse(await readFile(path.join(outNoInline, 'sourcemedic-report.json'), 'utf8'));
  assert.equal(report2.inline_scripts_not_mapped, 1);
});

test('maps a live URL with static --no-browser fallback and auto-emits DevTools Local Overrides', async () => {
  const site = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><button id="buy">Buy</button><script src="/static/main.js"></script><script>function initPage(){ return 42; }</script></body></html>');
    } else if (req.url === '/static/main.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('function f(x){ return x * 2; }\n');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  test.after(() => site.close());
  const sitePort = site.address().port;
  const siteUrl = `http://127.0.0.1:${sitePort}/`;

  const { url } = await serve((body) => {
    if (body.assets) {
      return [200, { ok: true, results: body.assets.map((a) => ({ ok: true, filename: a.filename, origin: 'recovered', source_map: map, report: { coverage: 1 }, attempts: [] })) }];
    }
    return mapped(body);
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-url-'));
  const out = path.join(dir, 'out');
  const res = await run(['map', siteUrl, '-o', out, '--no-browser', '-q'], { url });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { recovered: 2 });
  const overridePath = path.join(out, `devtools-overrides/127.0.0.1:${sitePort}/static/main.js`);
  const overrideText = await readFile(overridePath, 'utf8');
  assert.ok(overrideText.includes('data:application/json;charset=utf-8;base64,'));
  const report = JSON.parse(await readFile(path.join(out, 'sourcemedic-report.json'), 'utf8'));
  assert.equal(report.capture, 'fetch');
  assert.equal(report.devtools_overrides_dir, 'devtools-overrides');
});

test('index status reports missing and populated library indexes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-idx-'));
  const missing = path.join(dir, 'none.jsonl.gz');
  const r1 = await run(['index', 'status', '-o', missing]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).exists, false);

  const idxFile = path.join(dir, 'libs.jsonl.gz');
  const lines = [
    JSON.stringify({ fp: 'abc', package: 'preact', version: '10.0.0' }),
    JSON.stringify({ fp: 'def', package: 'preact', version: '10.0.0' }),
    JSON.stringify({ fp: 'ghi', package: 'lodash-es', version: '4.17.21' }),
    JSON.stringify({ type: 'file', key: 'preact@10.0.0/index.js', code: '' }),
  ].join('\n') + '\n';
  await writeFile(idxFile, gzipSync(Buffer.from(lines, 'utf8')));
  const r2 = await run(['index', 'status', '-o', idxFile]);
  assert.equal(r2.code, 0, r2.stderr);
  const status = JSON.parse(r2.stdout);
  assert.equal(status.exists, true);
  assert.equal(status.entries, 3);
  assert.equal(status.packages, 2);
  assert.equal(status.top_packages[0].name, 'preact');
});

test('writeMapOutput keeps every source of a hostile or colliding map, and always links the map', async () => {
  const { writeMapOutput } = await import('./app.js');
  const out = await mkdtemp(path.join(tmpdir(), 'sourcemedic-out-'));
  const sources = ['../lib/a.js', 'lib/a.js', 'webpack:///lib', '../../../../etc/passwd', null];
  const contents = ['one', 'two', 'three', 'four', 'five'];
  const code = 'a();\n//# sourceMappingURL=first.js.map\nb();';
  await writeMapOutput(out, [{ path: "js/a$&b.js", code }], [{ ok: true, origin: 'native',
    source_map: { version: 3, sources, sourcesContent: contents, names: [], mappings: '' } }]);
  const at = (p) => readFile(path.join(out, 'sources', "js/a$&b.js", p), 'utf8');
  assert.deepEqual(await Promise.all(['lib/a.js', 'lib/a-2.js', 'lib-2', 'etc/passwd', 'source_4.js'].map(at)), contents);
  assert.equal(await readFile(path.join(out, "js/a$&b.js"), 'utf8'), code + '\n//# sourceMappingURL=a$&b.js.map\n');
  await writeMapOutput(out, [{ path: "a$&b.js", code: 'a();\n//# sourceMappingURL=old.map\n' }], [{ ok: true, origin: 'native',
    source_map: { version: 3, sources: [], names: [], mappings: '' } }]);
  assert.equal(await readFile(path.join(out, "a$&b.js"), 'utf8'), 'a();\n//# sourceMappingURL=a$&b.js.map\n');
});

test('a malformed URL on the page or in a script does not stop the collection', async () => {
  const { collectFromUrl, collectFromDirectory } = await import('./app.js');
  const html = '<base href="/app/"><script src="https://"></script><script src="main.js?a=1&amp;b=2"></script><script src="50%.js"></script>';
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    return new Response(url.endsWith('/x') ? html : 'console.log(1)', { headers: { 'content-type': url.endsWith('/x') ? 'text/html' : 'text/javascript' } });
  };
  const collected = await collectFromUrl('https://site.test/deep/x', { fetch });
  assert.deepEqual(asked, ['https://site.test/deep/x', 'https://site.test/app/main.js?a=1&b=2', 'https://site.test/app/50%.js']);
  assert.deepEqual(collected.assets.map((a) => a.path), ['app/main.js', 'app/50%.js']);

  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-pct-'));
  await writeFile(path.join(dir, 'a.js'), 'a()\n//# sourceMappingURL=50%.map');
  await writeFile(path.join(dir, '50%.map'), '{"version":3}');
  assert.equal((await collectFromDirectory(dir)).assets[0].sourcemap, '{"version":3}');
});
