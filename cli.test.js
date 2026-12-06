import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cli = path.join(import.meta.dirname, 'cli.js');
const verified = { ok: true, complete: true, schema_version: 'sourcemedic.heal.v1', status: 'verified',
  verification: { static_rename_checks: 'passed', runtime_parity: 'passed' }, manifest: {}, code: 'const answer = 42;' };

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

test('heals stdin, prints only code, and writes output files', async () => {
  const { url, requests } = await serve(() => [200, verified]);
  const piped = await run(['heal', '-', '--code'], { url, stdin: 'const a=42;' });
  assert.equal(piped.code, 0);
  assert.equal(piped.stdout, 'const answer = 42;\n');
  assert.deepEqual(requests[0], { code: 'const a=42;' });
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-cli-'));
  await writeFile(path.join(dir, 'page.html'), '<p>x</p>');
  await writeFile(path.join(dir, 'probes.json'), '[{"target":"f","args":[1]}]');
  const out = path.join(dir, 'out.json');
  const filed = await run(['heal', path.join(dir, 'page.html'), '-o', out], { url });
  assert.equal(filed.code, 0);
  assert.equal(JSON.parse(await readFile(out, 'utf8')).status, 'verified');
  assert.equal(requests[1].html, '<p>x</p>');
  const parity = await run(['heal', '-', '--verify-parity', '--probes', path.join(dir, 'probes.json')], { url, stdin: 'f' });
  assert.equal(parity.code, 0);
  assert.deepEqual(requests[2].function_probes, [{ target: 'f', args: [1] }]);
  assert.equal(requests[2].verify_parity, true);
});

test('uses distinct exit codes for usage, rejection and service errors', async () => {
  const rejected = await serve(() => [422, { ok: false, error: 'verification_failed' }]);
  const result = await run(['heal', '-'], { url: rejected.url, stdin: 'x' });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /verification_failed \(request r-1\)/);
  const broken = await serve(() => [500, { ok: false, error: 'boom' }]);
  assert.equal((await run(['heal', '-'], { url: broken.url, stdin: 'x' })).code, 3);
  assert.equal((await run(['heal', '-'], { url: 'http://127.0.0.1:9', stdin: 'x' })).code, 3);
  assert.equal((await run(['heal'], {})).code, 1);
  assert.equal((await run(['heal', '-', '--bogus'], {})).code, 1);
  assert.equal((await run(['heal', '/nonexistent/file.js'], {})).code, 1);
  assert.equal((await run(['heal', '-', '--probes', 'p.json'], { stdin: 'x' })).code, 1);
  assert.equal((await run(['--help'], {})).code, 0);
});

test('maps a build directory and writes maps, sources and a report', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sourcemedic-map-'));
  await writeFile(path.join(dir, 'app.js'), 'var a=1;\n//# sourceMappingURL=app.js.map\n');
  await writeFile(path.join(dir, 'app.js.map'), '{"version":3}');
  const map = { version: 3, sources: ['../../src/app.js'], sourcesContent: ['const answer = 1;\n'], names: [], mappings: 'AAAA' };
  const { url, requests } = await serve(body => [200, { ok: true, schema_version: 'sourcemedic.map.v1', filename: body.filename,
    origin: 'native', source_map: map, report: { coverage: 1 }, attempts: [] }]);
  const out = path.join(dir, 'out');
  const result = await run(['map', dir, '-o', out, '--no-csp', '-q'], { url });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { native: 1 });
  assert.deepEqual(requests[0], { code: 'var a=1;\n//# sourceMappingURL=app.js.map\n', filename: 'app.js', sourcemap: '{"version":3}', use_csp: false });
  assert.equal(JSON.parse(await readFile(path.join(out, 'app.js.map'), 'utf8')).file, 'app.js');
  // Source paths cannot leave the output directory.
  assert.equal(await readFile(path.join(out, 'sources/app.js/src/app.js'), 'utf8'), 'const answer = 1;\n');
  assert.equal(JSON.parse(await readFile(path.join(out, 'sourcemedic-report.json'), 'utf8')).assets[0].origin, 'native');
  assert.equal((await run(['map', dir], { url })).code, 1);
});
