import assert from 'node:assert/strict';
import {rowToOracle, makeChecker, POOLS} from '../benchmarks/source_project/row_cases.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const unit = (code, extra = {}) => ({unit_kind: 'function', requested_language: 'js', compiled_units: [{code, primary: true, kind: 'primary_function_carrier', emission_order: 0}, ...(extra.units ?? [])],
  public_imports: extra.imports ?? [], context_kind: 'x', execution_mode: 'sloppy', compiled_contract: {declared_parameter_count: 1}, external_bindings: extra.external ?? []});
const raw = (source, name = 'f', language = 'js') => JSON.stringify({unit_kind: 'function', language, path: 'recovered/unit.' + language, suggested_name: name, source});
const checker = (row, language = 'js') => { const q = rowToOracle(row); assert.equal(q.ok, true, q.reason); return makeChecker(q.oracle, language); };

test('selection pools never include the sealed seed', () => assert.deepEqual(POOLS, [11, 97]));
test('equivalent rewrite accepted, semantic change rejected with a counterexample', () => {
  const check = checker({user: unit('function f(a){return a===null||a===void 0?"none":typeof a=="string"?a.trim():a}')});
  assert.equal(check(raw('function normalize(value) { if (value === null || value === undefined) return "none"; return typeof value === "string" ? value.trim() : value; }')).accepted, true);
  const bad = check(raw('function normalize(value) { if (!value) return "none"; return typeof value === "string" ? value.trim() : value; }'));
  assert.equal(bad.accepted, false); assert.equal(bad.failedAt, 'behavior'); assert.ok(bad.feedback.counterexamples.length >= 1);
});
test('falsy-value regression (the dashy class) is caught by the v2 boundary probes', () => {
  const check = checker({user: unit('function g(e){return!e&&e!==0?null:typeof e=="string"||typeof e=="number"?{content:String(e)}:e}')});
  assert.equal(check(raw('function g(content) { if (content === null || content === undefined) return null; return typeof content === "string" || typeof content === "number" ? { content: String(content) } : content; }')).accepted, false);
});
test('argument aliasing is observable', () => {
  const check = checker({user: {...unit('function h(e){const r=[...e];r.push(1);return r}')}});
  assert.equal(check(raw('function h(items) { const out = [...items]; out.push(1); return out; }')).accepted, true);
  assert.equal(check(raw('function h(items) { items.push(1); return items; }')).accepted, false);
});
test('calls into stubbed outside bindings are effects the candidate must reproduce', () => {
  const row = {user: unit('function p(e){return track("click",{id:e&&e.id})}', {external: ['track'], imports: ['import{t as track}from"./x.js";']})};
  const check = checker(row);
  assert.equal(check(raw('function onPress(event) { return track("click", { id: event && event.id }); }')).accepted, true);
  assert.equal(check(raw('function onPress(event) { return track("tap", { id: event && event.id }); }')).accepted, false);
  assert.equal(check(raw('function onPress(event) { return other(event); }')).failedAt, 'linkage');
});
test('names shadowed by the primary are not stubbed', () => {
  const q = rowToOracle({user: unit('function d(e){return e+1}', {imports: ['import{d as q}from"./y.js";'], external: []})});
  assert.equal(q.ok, true); assert.deepEqual(q.oracle.stubbed ?? [], []);
});
test('obfuscator string-array decoders are not stubbed (unsound)', () => {
  const q = rowToOracle({user: unit("function k(e){const t=_0x1a2b;return e[t(0x1)]}", {external: ['_0x1a2b']})});
  assert.equal(q.ok, false); assert.equal(q.reason, 'stubbed_obfuscator_decoder');
});
test("decoderGate 'call' only blocks real decoder calls; the default gate is unchanged", () => {
  const renamedImport = {user: unit('function k(e){return _0x77aa(e,"id")}', {external: ['_0x77aa'], imports: ['import{a as _0x77aa}from"./m.js";']})};
  assert.equal(rowToOracle(renamedImport).reason, 'stubbed_obfuscator_decoder');
  assert.equal(rowToOracle(renamedImport, {decoderGate: 'call'}).ok, true);
  const decoder = {user: unit('function k(e){const t=_0x1a2b;return e[t(0x1)]}', {external: ['_0x1a2b']})};
  assert.equal(rowToOracle(decoder, {decoderGate: 'call'}).reason, 'stubbed_obfuscator_decoder');
});
test('insensitive probes disqualify the oracle instead of verifying nothing', () => {
  const q = rowToOracle({user: unit('function z(e){return 1}')});
  assert.equal(q.ok, false);
});
console.log(`${n} tests passed`);
