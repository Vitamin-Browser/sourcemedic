import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeJs as normalizeShared } from '@vitamin-browser/js-ast';
import { applyProgramRenames } from '../src/structural_rename.mjs';
import { checkJsFormalEquivalence } from '../src/formal_equivalence_checker.mjs';
import { checkRuntimeParity, executeInParitySandbox } from '../src/runtime_parity_verifier.mjs';
import { runIsolated } from '../src/isolated_execution.mjs';
import { protectedRenameBindings } from '../src/rename_hazards.mjs';
import { parse } from '@babel/parser';
import { execFileSync } from 'node:child_process';

for (const code of [
  'function a(){};console.log(a.name);',
  'const a=()=>1;console.log(a["name"]);',
  'class a{};console.log(new a().constructor.name);',
  'function a(b){return b+1};console.log(a.toString());',
  'const a=()=>1;const k="name";console.log(a[k]);',
]) {
  const result = applyProgramRenames(code, { a: 'calculateTotal' });
  assert.equal(result.ok, true);
  assert.equal(result.code, code, `Reflection-sensitive declarations must remain unchanged: ${code}`);
}
assert.equal(checkJsFormalEquivalence('function a(){};console.log(a.name)', 'function longer(){};console.log(longer.name)').formally_equivalent, false);
// An embedder's own @babel/traverse builds other Binding objects for the same AST: they match by identifier.
const observed = protectedRenameBindings(parse('function a(){};function b(){};console.log(a.name);', { sourceType: 'script' }));
const [nameObserved] = observed;
assert.equal(observed.size, 1);
assert.equal(observed.has({ identifier: nameObserved.identifier }), true);
assert.equal(observed.has({ identifier: { type: 'Identifier', name: 'a' } }), false);
const dynamic = 'function a(b){this.h=b;}a.prototype.c=function(){var k="h";return this[k];};console.log(new a(3).c());';
assert.equal(checkJsFormalEquivalence(dynamic, dynamic.replace('this.h=b', 'this.value=b'), { propRenames: { h: 'value' } }).formally_equivalent, false);
const reflectiveSource = 'function a( b ){return b+1}console.log(a.toString())';
// The service's normalization (the daemon's `normalized-map`): source-reflection hazards, held regions.
const normalizeJs = (code) => normalizeShared(code, { hazards: protectedRenameBindings, holdSourceRegions: true });
// The stringified function keeps its exact text; the code around it is still normalized.
assert.equal(normalizeJs(reflectiveSource).code, 'function a( b ){return b+1}\nconsole.log(a.toString());');
assert.equal(normalizeJs('var z=1e3;' + reflectiveSource).code, 'var z = 1000;\nfunction a( b ){return b+1}\nconsole.log(a.toString());');
assert.equal(checkJsFormalEquivalence(reflectiveSource, reflectiveSource.replace(' b ', 'b')).formally_equivalent, false);
// Only the observed text is held: renaming inside another function is still allowed.
const oneObserved = 'function a( b ){return b+1}function c(d){return d}console.log(a.toString(), c(2))';
assert.equal(checkJsFormalEquivalence(oneObserved, oneObserved.replace('(d){return d}', '(value){return value}')).formally_equivalent, true);
console.log('PASS reflection and unresolved dynamic property guards');

// Runtime parity runs code only inside Linux Bubblewrap; elsewhere (macOS) it reports isolation_unavailable.
const sandboxed = !String(checkRuntimeParity('1', '1').orig_error || '').startsWith('isolation_unavailable');
if (!sandboxed) console.log('SKIP runtime parity checks: Linux Bubblewrap is not available here');
if (sandboxed) assert.equal(checkRuntimeParity('console.log(1)', 'console.log(1)').identical, true);
if (sandboxed) assert.equal(checkRuntimeParity('throw new Error("a")', 'throw new Error("b")').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('setTimeout(()=>{throw new Error("a")},0)', 'setTimeout(()=>{throw new Error("b")},0)').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('module.exports={a:1}', 'module.exports={a:2}').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>2').status, 'excluded');
const probes = { functionProbes: [{ target: 'module.exports', args: [] }] };
if (sandboxed) assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>2', probes).identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>1', probes).identical, true);
if (sandboxed) assert.equal(checkRuntimeParity('export function add(){return 1}', 'export function add(){return 2}').status, 'excluded');
const esmProbes = { functionProbes: [{ target: 'globalThis.__wd_esm_exports["add"]', args: [] }] };
if (sandboxed) assert.equal(checkRuntimeParity('export function add(){return 1}', 'export function add(){return 2}', esmProbes).identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('export const total=1', 'export const total=2').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('console.log(0.00000001)', 'console.log(0.00000002)').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('console.log(NaN)', 'console.log("NaN")').identical, false);
if (sandboxed) assert.equal(checkRuntimeParity('console.log(Array(1001).fill(1))', 'console.log(Array(1001).fill(1))').status, 'excluded');
console.log('PASS runtime failures, CommonJS values and callable probes');

if (sandboxed) assert.equal(executeInParitySandbox('console.log(console.log.constructor("return process")().version)').ok, false);
if (sandboxed) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-host-secret-'));
  try {
    const secretPath = path.join(directory, 'secret');
    fs.writeFileSync(secretPath, 'host-only');
    process.env.SOURCEMEDIC_TEST_SECRET = 'host-only';
    // Sandboxed code reaching for the host through constructor escapes finds nothing.
    const result = runIsolated('runtime', { code: `
      let out = 'isolated';
      try {
        const p = console.log.constructor('return process')();
        const f = p.getBuiltinModule('fs');
        if (p.env.SOURCEMEDIC_TEST_SECRET) out = 'credential_leaked';
        try { f.readFileSync(${JSON.stringify(secretPath)}); out = 'filesystem_leaked'; } catch {}
        f.writeFileSync('/tmp/sourcemedic-worker-write', 'private');
      } catch {}
      console.log(out);`, options: {} });
    assert.deepEqual(result.logs.at(-1), ['log', 'isolated']);
    assert.equal(fs.existsSync('/tmp/sourcemedic-worker-write'), false);
    const start = Date.now();
    assert.throws(() => runIsolated('runtime', { code: 'while(true){}', options: { timeoutMs: 60000 } }, { timeoutMs: 200 }));
    assert.ok(Date.now() - start < 3000, 'Parent wall-clock deadline must terminate the isolated process tree');
    // Embedders run their own checks behind the same boundary, but only modules of the runtime.
    assert.equal(runIsolated('module', { module: 'deterministic_lifter.mjs', export: 'liftDeterministic', args: ['var a=!0'] }).code, 'var a = true;');
    for (const bad of [{ module: '../package.json', export: 'x' }, { module: '/etc/passwd.mjs', export: 'x' }, { module: 'deterministic_lifter.mjs', export: 'a.b' }]) {
      assert.throws(() => runIsolated('module', { ...bad, args: [] }), /invalid_module_call/);
    }
    // An embedder's own module runs from the directory it binds; nothing beside that directory is visible.
    const embedder = path.join(directory, 'embedder');
    fs.mkdirSync(embedder);
    fs.writeFileSync(path.join(embedder, 'probe.mjs'), `import fs from 'node:fs';
      export function probe(x) {
        let secret = 'hidden';
        try { secret = fs.readFileSync(${JSON.stringify(secretPath)}, 'utf8'); } catch {}
        return { doubled: x * 2, secret };
      }`);
    assert.deepEqual(runIsolated('module', { module: 'probe.mjs', export: 'probe', args: [21] }, { moduleDir: embedder }),
      { doubled: 42, secret: 'hidden' });
    assert.throws(() => runIsolated('module', { module: 'probe.mjs', export: 'probe', args: [] }), /isolated_execution_failed/);
    assert.throws(() => runIsolated('runtime', { code: '', options: {} }, { moduleDir: embedder }), /invalid_module_dir/);
  } finally {
    delete process.env.SOURCEMEDIC_TEST_SECRET;
    fs.rmSync(directory, { recursive: true, force: true });
  }
  console.log('PASS host filesystem/environment isolation, private writes and deadline');
} else console.log('SKIP host isolation checks: Linux Bubblewrap is not available here');
