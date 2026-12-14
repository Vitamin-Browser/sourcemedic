// Parity of the Node server (`serve.mjs`) with the Python server (`serve.py`): the same `/v1/map`,
// health, metrics and index requests must produce the same responses (volatile fields normalised:
// latencies, generated request IDs, ports, Date / Keep-Alive headers) and the same requests to the
// model (images compared by their pixels).
//   node tests/test_map_parity.mjs              against the golden fixtures (no Python needed)
//   SOURCEMEDIC_PARITY_LIVE=1 node tests/test_map_parity.mjs   both servers, live (needs python3)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FIXTURE_FILE, buildCases, compareRuns, decodeRequest, runSuite, serverEnv, startFakeModel,
} from './map_parity_harness.mjs';

const live = process.env.SOURCEMEDIC_PARITY_LIVE === '1';
const verbose = process.argv.includes('--verbose');
const log = verbose ? (m) => console.error(m) : () => {};

function hasPython() {
  try { execFileSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }); return true; } catch { return false; }
}

async function withTmp(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-parity-'));
  try { return await fn(tmp); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const fake = await startFakeModel();
try {
  let python;
  let cases;
  if (live) {
    if (!hasPython()) {
      console.log('SKIP live parity: python3 with Pillow is not available');
      process.exit(0);
    }
    cases = await buildCases();
    python = await withTmp((tmp) => runSuite('python', { cases, fake, tmp, env: serverEnv({ PYTHONHASHSEED: '0' }), log }));
    // Node gets exactly the requests Python got (a `prior` built from Python's responses).
    cases = python.cases.map((c, i) => ({ ...cases[i], request: decodeRequest(c.request) }));
  } else {
    const fixture = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
    python = fixture.run;
    cases = python.cases.map((c) => ({ name: c.name, server: c.server, request: decodeRequest(c.request), generatedRequestId: c.generated_request_id }));
  }
  const node = await withTmp((tmp) => runSuite('node', { cases, fake, tmp, log }));
  const diffs = await compareRuns(python, node);
  const modelCalls = python.cases.reduce((n, c) => n + c.model_requests.length, 0);
  if (diffs.length) {
    for (const d of diffs) console.error(JSON.stringify(d, null, 1).slice(0, 4000));
  }
  assert.deepEqual(diffs.map((d) => `${d.case}:${d.field}`), [], 'Node and Python servers differ');
  console.log(`PASS ${live ? 'live' : 'golden'} parity: ${python.cases.length} requests, ${modelCalls} model requests, startup lines and exit codes identical`);
} finally {
  await fake.close();
}
