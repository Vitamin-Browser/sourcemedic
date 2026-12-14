// Records the Python server's behaviour as golden fixtures for `test_map_parity.mjs`:
//   node tests/generate_map_parity_fixtures.mjs
// Runs `python3 serve.py` against the deterministic fake model for every case in
// `map_parity_harness.mjs` (twice, under two hash seeds, to catch Python's own nondeterminism) and
// writes tests/fixtures/map_parity.json: each case's request, Python's response and every request
// Python sent to the model.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIXTURE_FILE, buildCases, compareRuns, runSuite, serverEnv, startFakeModel,
} from './map_parity_harness.mjs';

const verbose = process.argv.includes('--verbose');
const log = verbose ? (m) => console.error(m) : () => {};
const cases = await buildCases();
const fake = await startFakeModel();

async function pythonRun(seed) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-parity-py-'));
  try {
    return await runSuite('python', { cases, fake, tmp, env: serverEnv({ PYTHONHASHSEED: String(seed) }), log });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  const run = await pythonRun(0);
  // The same cases, materialised as the first run materialised them (a `prior` from its responses).
  const replay = run.cases.map((c, i) => ({ ...cases[i], request: { ...c.request, body: c.request.body && (c.request.body.base64 !== undefined ? Buffer.from(c.request.body.base64, 'base64') : c.request.body.text ?? c.request.body.json) } }));
  const again = await (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-parity-py-'));
    try { return await runSuite('python', { cases: replay, fake, tmp, env: serverEnv({ PYTHONHASHSEED: '1' }), log }); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  })();
  const selfDiffs = await compareRuns(run, again);
  const fixture = {
    generated_by: 'tests/generate_map_parity_fixtures.mjs',
    python: execFileSync('python3', ['--version'], { encoding: 'utf8' }).trim(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    python_hash_seed_differences: selfDiffs.map((d) => d.case),
    run,
  };
  fs.mkdirSync(path.dirname(FIXTURE_FILE), { recursive: true });
  fs.writeFileSync(FIXTURE_FILE, `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), FIXTURE_FILE)}: ${run.cases.length} cases, ${run.cases.reduce((n, c) => n + c.model_requests.length, 0)} model requests`);
  if (selfDiffs.length) console.log(`Python differs from itself under another hash seed in: ${[...new Set(selfDiffs.map((d) => d.case))].join(', ')}`);
} finally {
  await fake.close();
}
