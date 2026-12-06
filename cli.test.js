import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
const mapped = (body) => [200, { ok: true, schema_version: 'sourcemedic.map.v1', filename: body.filename,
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
  assert.equal((await run(['--help'], {})).code, 0);
});
