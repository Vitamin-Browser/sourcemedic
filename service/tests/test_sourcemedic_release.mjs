import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyJsManifest, normalizeJs } from '../src/ast_rename_engine.mjs';
import { checkJsFormalEquivalence } from '../src/formal_equivalence_checker.mjs';
import { checkRuntimeParity, executeInParitySandbox } from '../src/runtime_parity_verifier.mjs';
import { runIsolated } from '../src/isolated_execution.mjs';
import { segmentObfuscatedOrFlatBundle } from '../src/obfuscated_segmenter.mjs';
import { verifyWasmLiftParity } from '../src/wasm_decompiler.mjs';
import { execFileSync } from 'node:child_process';

for (const code of [
  'function a(){};console.log(a.name);',
  'const a=()=>1;console.log(a["name"]);',
  'class a{};console.log(new a().constructor.name);',
  'function a(b){return b+1};console.log(a.toString());',
  'const a=()=>1;const k="name";console.log(a[k]);',
]) {
  const result = applyJsManifest(code, { 's0:a': 'calculateTotal', 's1:b': 'amount' });
  assert.equal(result.ok, true);
  assert.equal(result.code, code, 'Reflection-sensitive declarations must remain unchanged');
}
assert.equal(checkJsFormalEquivalence('function a(){};console.log(a.name)', 'function longer(){};console.log(longer.name)').formally_equivalent, false);
const dynamic = 'function a(b){this.h=b;}a.prototype.c=function(){var k="h";return this[k];};console.log(new a(3).c());';
assert.equal(applyJsManifest(dynamic, {}, { closureMode: true, propRenames: { h: 'value' } }).stats.props_applied, 0);
assert.equal(checkJsFormalEquivalence(dynamic, dynamic.replace('this.h=b', 'this.value=b'), { propRenames: { h: 'value' } }).formally_equivalent, false);
const reflectiveSource = 'function a( b ){return b+1}console.log(a.toString())';
assert.equal(normalizeJs(reflectiveSource).code, reflectiveSource);
assert.equal(checkJsFormalEquivalence(reflectiveSource, reflectiveSource.replace(' b ', 'b')).formally_equivalent, false);
console.log('PASS reflection and unresolved dynamic property guards');

assert.equal(checkRuntimeParity('console.log(1)', 'console.log(1)').identical, true);
assert.equal(checkRuntimeParity('throw new Error("a")', 'throw new Error("b")').identical, false);
assert.equal(checkRuntimeParity('setTimeout(()=>{throw new Error("a")},0)', 'setTimeout(()=>{throw new Error("b")},0)').identical, false);
assert.equal(checkRuntimeParity('module.exports={a:1}', 'module.exports={a:2}').identical, false);
assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>2').status, 'excluded');
const probes = { functionProbes: [{ target: 'module.exports', args: [] }] };
assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>2', probes).identical, false);
assert.equal(checkRuntimeParity('module.exports=()=>1', 'module.exports=()=>1', probes).identical, true);
assert.equal(checkRuntimeParity('export function add(){return 1}', 'export function add(){return 2}').status, 'excluded');
const esmProbes = { functionProbes: [{ target: 'globalThis.__wd_esm_exports["add"]', args: [] }] };
assert.equal(checkRuntimeParity('export function add(){return 1}', 'export function add(){return 2}', esmProbes).identical, false);
assert.equal(checkRuntimeParity('export const total=1', 'export const total=2').identical, false);
assert.equal(checkRuntimeParity('console.log(0.00000001)', 'console.log(0.00000002)').identical, false);
assert.equal(checkRuntimeParity('console.log(NaN)', 'console.log("NaN")').identical, false);
assert.equal(checkRuntimeParity('console.log(Array(1001).fill(1))', 'console.log(Array(1001).fill(1))').status, 'excluded');
const verifyBindings = applyJsManifest('const a=1;console.log(a)', { 's0:a': 'amount' }, { verifyRuntimeParity: true });
assert.equal(verifyBindings.stats.runtime_parity_verified, true);
console.log('PASS runtime failures, CommonJS values, callable probes, and binding-only verification');

assert.equal(executeInParitySandbox('console.log(console.log.constructor("return process")().version)').ok, false);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-host-secret-'));
try {
  const secretPath = path.join(directory, 'secret');
  fs.writeFileSync(secretPath, 'host-only');
  process.env.SOURCEMEDIC_TEST_SECRET = 'host-only';
  const result = runIsolated('decoder', {
    preambleCode: `function probe(x) {
      const p=atob.constructor('return process')();
      const f=p.getBuiltinModule('fs');
      if(p.env.SOURCEMEDIC_TEST_SECRET) return 'credential_leaked';
      try {f.readFileSync(${JSON.stringify(secretPath)});return 'filesystem_leaked'} catch {}
      f.writeFileSync('/tmp/sourcemedic-worker-write','private');
      return 'isolated';
    }`, calls: [['probe', [{ rawCall: 'probe(1)', argVals: [1] }]]], maxCalls: 1, timeoutMs: 200,
  });
  assert.equal(result.glossary['probe(1)'], 'isolated');
  assert.equal(fs.existsSync('/tmp/sourcemedic-worker-write'), false);
  const start = Date.now();
  assert.throws(() => runIsolated('runtime', { code: 'while(true){}', options: { timeoutMs: 60000 } }, { timeoutMs: 200 }));
  assert.ok(Date.now() - start < 3000, 'Parent wall-clock deadline must terminate the isolated process tree');
} finally {
  delete process.env.SOURCEMEDIC_TEST_SECRET;
  fs.rmSync(directory, { recursive: true, force: true });
}
const glossary = segmentObfuscatedOrFlatBundle('function _dec(n){return ["one","two"][n]}_dec(0);_dec(1);');
assert.equal(glossary.segmentation_stats.decoder_evaluated, 2);
console.log('PASS host filesystem/environment isolation, private writes, deadline, and decoder operation');

const wasmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-wasm-test-'));
try {
  const wat = path.join(wasmDir, 'add.wat');
  const binary = path.join(wasmDir, 'add.wasm');
  fs.writeFileSync(wat, '(module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))');
  execFileSync('wat2wasm', [wat, '-o', binary]);
  const bytes = fs.readFileSync(binary);
  const specs = [{ exportName: 'add', args: [3, 4] }, { exportName: 'add', args: [-2, 0] }];
  assert.equal((await verifyWasmLiftParity(bytes, 'export function add(a,b){return a+b|0}', specs)).ok, true);
  assert.equal((await verifyWasmLiftParity(bytes, 'export function add(a,b){return a-b}', specs)).ok, false);
  assert.equal((await verifyWasmLiftParity(bytes, 'export function add(a,b){return a+b}', [])).ok, false);
  assert.equal((await verifyWasmLiftParity(bytes, 'export function add(a,b){return wasmExports.add(a,b)}', specs)).ok, false);
} finally { fs.rmSync(wasmDir, { recursive: true, force: true }); }
console.log('PASS isolated WASM vectors, missing coverage rejection, and separated original/lift contexts');
