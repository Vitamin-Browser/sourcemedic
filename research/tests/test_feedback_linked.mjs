import assert from 'node:assert/strict';
import {checkCandidate} from '../benchmarks/source_project/feedback_linked.mjs';
import {detectJsxRuntime, JSX_RECORDER, stubDeclarations} from '../benchmarks/source_project/jsx_runtime.mjs';
import {STUB_PRELUDE} from '../benchmarks/source_project/row_cases.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const testCase = {language: 'js', oracle: {primaryCode: 'function f(a,b){return a+b*2}', arity: 2, support: [], interfaceNames: [], executionMode: 'sloppy', sealedSeed: 4099}};
const raw = source => JSON.stringify({unit_kind: 'function', language: 'js', path: 'recovered/unit.js', suggested_name: 'combine', source});
test('a behavior-preserving rewrite is accepted on both selection pools', () => {
  for (const seed of [11, 97]) assert.equal(checkCandidate(testCase, raw('function combine(first, second) { return first + second * 2; }'), {seed}).accepted, true);
});
test('a behavior change is rejected with compiled-evidence counterexamples', () => {
  const r = checkCandidate(testCase, raw('function combine(first, second) { return first + second; }'), {seed: 11});
  assert.equal(r.accepted, false); assert.equal(r.failedAt, 'behavior');
  assert.ok(r.feedback.counterexamples.length >= 1 && r.feedback.counterexamples.length <= 3);
  assert.ok('args' in r.feedback.counterexamples[0] && 'expected' in r.feedback.counterexamples[0]);
});
test('earlier stages report their own stage, not a behavior error', () => {
  const r = checkCandidate(testCase, raw('function combine(first, second) { return first + helper(second); }'), {seed: 11});
  assert.equal(r.failedAt, 'linkage'); assert.equal(r.feedback.failed_stage, 'linkage'); assert.deepEqual(r.feedback.names, ['helper']);
  assert.equal(checkCandidate(testCase, '{"unit_kind":', {seed: 11}).failedAt, 'framing');
});
test('the sealed grading pool is refused for feedback', () => {
  assert.throws(() => checkCandidate(testCase, raw('function combine(a, b) { return a + b * 2; }'), {seed: 4099}), /sealed pool/);
});
test('an unexercised reference is ineligible, not a pass', () => {
  const dead = {language: 'js', oracle: {...testCase.oracle, primaryCode: 'function f(a){return undefinedHelper(a)}', arity: 1}};
  const r = checkCandidate(dead, raw('function g(a) { return a; }'), {seed: 11});
  assert.equal(r.eligible, false); assert.equal(r.accepted, false);
});
test('stub-call side-effect mismatch produces effect_counterexamples and bare assignment linkage failure gives a hint', () => {
  const stubPrelude = `var __stubCache=new Map();function __mkStub(name){if(__stubCache.has(name))return __stubCache.get(name);var f=function(){};var q=new Proxy(f,{get:function(t,k){if(k===Symbol.toPrimitive)return function(){return 0};if(k==='then'||typeof k==='symbol')return undefined;return __mkStub(name+'.'+String(k))},apply:function(t,th,a){console.log('[stub-call]',name,JSON.stringify(a));return __mkStub(name+'()')}});__stubCache.set(name,q);return q}\nvar sink=__mkStub("sink");`;
  const effectCase = {language: 'js', oracle: {primaryCode: 'function f(a){sink(a,1);return 0}', arity: 1, support: [{kind: 'stub_prelude', declaration_kind: null, code: stubPrelude}], interfaceNames: ['sink'], executionMode: 'sloppy', sealedSeed: 4099, probePack: 'v2'}};
  const r = checkCandidate(effectCase, raw('function notify(value) { sink(value, 2); return 0; }'), {seed: 11});
  assert.equal(r.accepted, false); assert.equal(r.failedAt, 'behavior');
  assert.ok(r.feedback.effect_counterexamples && r.feedback.effect_counterexamples.length >= 1);
  const badDecl = checkCandidate(testCase, raw('combine = (first, second) => first + second * 2;'), {seed: 11});
  assert.equal(badDecl.failedAt, 'linkage');
  assert.equal(badDecl.feedback.reason, 'no_function_declared');
  assert.ok(badDecl.feedback.hint && badDecl.feedback.hint.includes('Declare'));
});
test('lowercase JSX stub component tag triggers capitalization alias hint', () => {
  const primaryCode = 'function f(x){return xe.jsx(fve,{label:x})}';
  const rt = detectJsxRuntime({primaryText: primaryCode});
  const stubPrelude = `${STUB_PRELUDE}\n${JSX_RECORDER}\n${stubDeclarations(['fve', 'xe'], rt)}`;
  const jsxCase = {language: 'tsx', oracle: {primaryCode, arity: 1, support: [{kind: 'stub_prelude', declaration_kind: null, code: stubPrelude}], interfaceNames: ['fve', 'xe'], executionMode: 'sloppy', sealedSeed: 4099, probePack: 'v2', jsxRuntime: rt}};
  const bad = JSON.stringify({unit_kind: 'function', language: 'tsx', path: 'recovered/unit.tsx', suggested_name: 'Badge', source: 'function Badge(x) { return <fve label={x} />; }'});
  const r = checkCandidate(jsxCase, bad, {seed: 11});
  assert.equal(r.accepted, false); assert.equal(r.failedAt, 'behavior');
  assert.ok(r.feedback.hint && r.feedback.hint.includes('<fve>') && r.feedback.hint.includes('const Fve = fve'));
  const good = JSON.stringify({unit_kind: 'function', language: 'tsx', path: 'recovered/unit.tsx', suggested_name: 'Badge', source: 'function Badge(x) { const Fve = fve; return <Fve label={x} />; }'});
  assert.equal(checkCandidate(jsxCase, good, {seed: 11}).accepted, true);
});
console.log(`${n} tests passed`);
