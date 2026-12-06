import assert from 'node:assert/strict';
import vm from 'node:vm';
import obfuscator from 'javascript-obfuscator';
import {parse} from '@babel/parser';
import {resolveStringArrays, checkEquivalence, quoteString, collectStringLiterals} from '../benchmarks/source_project/deobfuscate_units.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const PLAIN = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

/**
 * Hand-built machinery in the shape javascript-obfuscator emits: an array function, an (index, key) decoder with an
 * offset, a rotation IIFE, and a top-level alias unit. The array is stored rotated, so only the rotation yields PLAIN.
 */
function machinery({decoderBody = null, rotation = null} = {}) {
  const stored = PLAIN.map(b64);
  for (let i = 0; i < 3; i++) stored.unshift(stored.pop()); // stored[(j + 3) % 5] = PLAIN[j]; three left rotations restore PLAIN
  const array = `function _0x1a2b(){const _0x5c=${JSON.stringify(stored)};_0x1a2b=function(){return _0x5c;};return _0x1a2b();}`;
  const decoder = `function _0x3d4e(_0xa1,_0xb2){_0xa1=_0xa1-0x10;const _0xc3=_0x1a2b();let _0xd4=_0xc3[_0xa1];` + (decoderBody ??
    `const _0xe5='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';let _0xf6='',_0x07=0,_0x18=0,_0x29,_0x3a;` +
    `_0xd4=_0xd4.replace(/=+$/,'');for(let _0x4b=0;_0x3a=_0xd4.charAt(_0x4b++);~_0x3a&&(_0x29=_0x07%4?_0x29*64+_0x3a:_0x3a,_0x07++%4)?_0xf6+=String.fromCharCode(255&_0x29>>(-2*_0x07&6)):0){_0x3a=_0xe5.indexOf(_0x3a);}` +
    `return typeof _0xb2==='string'?_0xf6.toUpperCase():_0xf6;`) + `}`;
  const rotate = rotation ?? `(function(_0x6a,_0x7b){const _0x8c=_0x6a();let _0x9e=_0x7b;while(_0x9e--){_0x8c.push(_0x8c.shift());}}(_0x1a2b,0x3));`;
  const alias = 'const _0x9d=_0x3d4e';
  return [
    {asset: 'a.js', kind: 'variable_declarator', primary: false, declaration_kind: 'const', emission_order: 0, code: alias.replace('const ', '')},
    {asset: 'a.js', kind: 'compiler_bootstrap', primary: false, declaration_kind: null, emission_order: 1, code: rotate},
    {asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 2, code: decoder},
    {asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 3, code: array},
  ];
}
const primary = (code, order = 4) => ({asset: 'a.js', kind: 'primary_function_carrier', primary: true, declaration_kind: null, emission_order: order, code});
// 0x10..0x14 -> alpha..epsilon after rotation; the key form (0x11, 'k') upper-cases
const LABEL = `function label(_0xn){const _0xa=_0x9d,_0xb=_0xa;const _0xc=_0xb;return _0xn>1?_0xc(0x10)+'-'+_0xb(0x11,'k'):typeof _0xn==='string'?_0xa(0x12)+'-'+'ta'+_0xa(0x13):'no'+'ne-'+_0xa(0x14);}`;
const user = units => ({unit_kind: 'function', requested_language: 'js', compiled_units: units, public_imports: [], context_kind: 'x', execution_mode: 'sloppy', compiled_contract: {declared_parameter_count: 1}, external_bindings: ['_0x9d']});
// Test-only evaluation of trusted synthetic programs (the code under test never runs outside the project sandbox).
const program = units => units.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind} ${u.code};` : u.code).join('\n');
const run = (units, ...args) => JSON.parse(vm.runInContext(`${program(units)}\nJSON.stringify(label(...${JSON.stringify(args)}))`, vm.createContext({})));

test('quoteString round-trips awkward strings', () => {
  for (const s of ['', 'a b', "it's", 'back\\slash', 'line\nbreak\r\t', '  ﻿', '\u0000', '\u0000' + '1', '\x7f\x9f', 'café 中文 😀', '\ud800', 'x\udc00y', '</script>']) {
    assert.equal(vm.runInContext('(' + quoteString(s) + ')', vm.createContext({})), s, JSON.stringify(s));
  }
});

test('rotation, alias chain, (index,key) form: calls resolved, helpers dropped, semantics kept', () => {
  const input = [...machinery(), primary(LABEL)];
  const before = JSON.stringify(input);
  const {units, report} = resolveStringArrays(input);
  assert.equal(JSON.stringify(input), before, 'input must not be mutated');
  assert.equal(report.status, 'full'); assert.equal(report.calls.resolved, 5); assert.equal(report.calls.unresolved, 0);
  assert.equal(units.length, 1); assert.equal(units[0].primary, true); assert.equal(units[0].emission_order, 0);
  assert.deepEqual(report.dropped_names, ['_0x1a2b', '_0x3d4e', '_0x9d']);
  assert.equal(report.dropped.length, 4); assert.equal(report.aliases_removed, 3);
  assert.ok(!/_0x3d4e|_0x9d|_0x1a2b/.test(units[0].code), units[0].code);
  // decoded values (after the rotation) and string-split folding
  assert.ok(units[0].code.includes("'alpha-BETA'"), units[0].code);
  assert.ok(units[0].code.includes("'gamma-tadelta'"), units[0].code);
  assert.ok(units[0].code.includes("'none-epsilon'"), units[0].code);
  for (const arg of [0, 1, 2, 'x']) assert.equal(run(units, arg), run(input, arg));
  assert.equal(run(units, 2), 'alpha-BETA'); assert.equal(run(units, 0), 'none-epsilon'); assert.equal(run(units, 'x'), 'gamma-tadelta');
});

test('a call that cannot be resolved is left alone and keeps exactly the helpers it needs', () => {
  const mixed = `function label(_0xn,_0xm){const _0xa=_0x9d;return _0xa(0x10)+_0xa(_0xm)+_0xn;}`;
  const input = [...machinery(), primary(mixed)];
  const {units, report} = resolveStringArrays(input);
  assert.equal(report.calls.resolved, 1); assert.equal(report.calls.unresolved, 1); assert.deepEqual(report.calls.by_reason, {non_literal_args: 1});
  assert.equal(report.status, 'partial');
  assert.equal(units.length, input.length, 'nothing may be dropped while a call still needs the decoder');
  assert.ok(units.find(u => u.primary).code.includes("'alpha'+_0xa(_0xm)"), units.find(u => u.primary).code);
  for (const helper of input.slice(0, 4)) assert.equal(units.find(u => u.code === helper.code)?.code, helper.code, 'helper untouched');
  assert.deepEqual(report.dropped_names, []);
  // a decoder name escaping as a value (not a call) also keeps the machinery
  const escaping = resolveStringArrays([...machinery(), primary('function label(_0xn){const _0xa=_0x9d;return [_0xa,_0xa(0x10)]}')]);
  assert.equal(escaping.units.length, 5); assert.equal(escaping.report.calls.by_reason.decoder_reference_escapes, 1);
  // a unit with no machinery at all is returned unchanged
  const plain = resolveStringArrays([primary('function f(a){return a+"x"+"y"}', 0)]);
  assert.equal(plain.report.status, 'no_machinery'); assert.equal(plain.report.changed, false); assert.equal(plain.units[0].code, 'function f(a){return a+"x"+"y"}');
});

test('idempotent on fully and partially resolved inputs', () => {
  for (const source of [LABEL, `function label(_0xn,_0xm){const _0xa=_0x9d;return _0xa(0x10)+_0xa(_0xm)+_0xn;}`]) {
    const once = resolveStringArrays([...machinery(), primary(source)]);
    const twice = resolveStringArrays(once.units);
    assert.deepEqual(twice.units, once.units); assert.equal(twice.report.changed, false);
    assert.deepEqual(resolveStringArrays([...machinery(), primary(source)]).units, once.units, 'deterministic');
  }
});

test('string concatenation folding is exact and stops at non-literal operands and parentheses', () => {
  const code = `function label(_0xn){const _0xa=_0x9d;return [_0xn+'p'+'q'+_0xa(0x10)+'r',1+'a'+'b',('x'+'y')+_0xn,_0xn+('s'+'t'),'u'+_0xn+'v'+'w',_0xa(0x11)+_0xa(0x12)];}`;
  const input = [...machinery(), primary(code)];
  const {units} = resolveStringArrays(input);
  const out = units.find(u => u.primary).code;
  assert.ok(out.includes("_0xn+'pqalphar'") && out.includes("1+'ab'") && out.includes("('xy')+_0xn") && out.includes("_0xn+('st')") && out.includes("'u'+_0xn+'vw'") && out.includes("'betagamma'"), out);
  for (const arg of [0, 5, 'z', null]) assert.deepEqual(run(units, arg), run(input, arg));
});

test('calls that run at load before the rotation, and statement-position calls, are not replaced', () => {
  const early = {asset: 'a.js', kind: 'variable_declarator', primary: false, declaration_kind: 'const', emission_order: -1, code: '_0xearly=_0x9d(0x10)'};
  const input = [early, ...machinery(), primary('function label(){_0x9d(0x11);return _0x9d(0x12)}')];
  const {units, report} = resolveStringArrays(input);
  assert.equal(report.calls.by_reason.before_rotation, 1); assert.equal(report.calls.by_reason.statement_position, 1); assert.equal(report.calls.resolved, 1);
  assert.equal(units.find(u => u.code.startsWith('_0xearly')).code, '_0xearly=_0x9d(0x10)');
  assert.ok(units.find(u => u.primary).code.includes("return 'gamma'"));
});

test('an authored array-and-lookup pair (no hexadecimal names, no rotation) is not treated as obfuscator machinery', () => {
  const input = [{asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 0, code: "function names(){return ['alpha','beta','gamma'];}"},
    {asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 1, code: 'function pick(i){return names()[i];}'},
    primary('function f(){return pick(1)}', 2)];
  const {units, report} = resolveStringArrays(input);
  assert.equal(report.status, 'no_machinery'); assert.deepEqual(units, input);
});

test('an authored constant array next to real machinery stays an ordinary unit', () => {
  const authored = {asset: 'a.js', kind: 'variable_declarator', primary: false, declaration_kind: 'const', emission_order: 4, code: "R=['xx','yyy','zzzz']"};
  const input = [...machinery(), authored, primary("function label(_0xn){return R[_0xn%3]+_0x9d(0x10)}", 5)];
  const {units, report} = resolveStringArrays(input);
  assert.equal(report.status, 'full'); assert.deepEqual(report.kept_helpers, []); assert.deepEqual(report.dropped_names, ['_0x1a2b', '_0x3d4e', '_0x9d']);
  assert.equal(units.length, 2); assert.equal(units[0].code, authored.code); assert.equal(units[1].code, "function label(_0xn){return R[_0xn%3]+'alpha'}");
});

test('a decoder that never terminates is cut off by the sandbox timeout and nothing is rewritten', () => {
  const hang = machinery({rotation: '(function(_0x6a,_0x7b){while(true){}}(_0x1a2b,0x3));'});
  const input = [...hang, primary(LABEL)];
  const started = Date.now();
  const {units, report} = resolveStringArrays(input, {timeoutMs: 300});
  assert.ok(Date.now() - started < 20000, 'hard timeout must bound the run');
  assert.equal(report.calls.resolved, 0); assert.equal(report.status, 'none_resolved'); assert.equal(report.changed, false);
  assert.ok(report.calls.by_reason.sandbox_timeout >= 1, JSON.stringify(report.calls));
  assert.deepEqual(units, input);
  // a decoder that throws is unresolved with its own reason, and one that returns a non-string too
  const throwing = resolveStringArrays([...machinery({decoderBody: 'throw new Error("boom");'}), primary(LABEL)]);
  assert.equal(throwing.report.calls.resolved, 0); assert.ok(throwing.report.calls.by_reason.decoder_threw >= 1, JSON.stringify(throwing.report.calls));
  const numeric = resolveStringArrays([...machinery({decoderBody: 'return 7;'}), primary(LABEL)]);
  assert.equal(numeric.report.calls.resolved, 0); assert.ok(numeric.report.calls.by_reason.non_string_result >= 1);
});

test('a stateful decoder (value depends on call order) is refused as nondeterministic', () => {
  const stateful = machinery({decoderBody: 'globalThis.__n=(globalThis.__n||0)+1;return "v"+globalThis.__n;'});
  const {report, units} = resolveStringArrays([...stateful, primary(LABEL)]);
  assert.equal(report.calls.resolved, 0); assert.ok(report.calls.by_reason.nondeterministic >= 1, JSON.stringify(report.calls)); assert.equal(report.changed, false);
  assert.equal(units.length, 5);
});

test('equivalence: resolved row matches the original on the selection pools; a wrong literal is caught', () => {
  const original = user([...machinery(), primary(LABEL)]);
  const {units} = resolveStringArrays(original.compiled_units);
  const ok = checkEquivalence(original, {...original, compiled_units: units});
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.status, 'identical'); assert.deepEqual(Object.keys(ok.seeds), ['11', '97']);
  assert.ok(ok.seeds[11].identical && ok.seeds[97].identical && ok.seeds[11].useful >= 3);
  assert.ok(!Object.keys(ok.seeds).includes('4099'));
  const tampered = units.map(u => u.primary ? {...u, code: u.code.replace("'none-epsilon'", "'none-delta'")} : u);
  const bad = checkEquivalence(original, {...original, compiled_units: tampered});
  assert.equal(bad.ok, false); assert.equal(bad.status, 'mismatch'); assert.equal(bad.reason, 'probe_results_differ');
  // dropping a helper that is still referenced is a dangling reference, not a silent pass
  const dangling = checkEquivalence(original, {...original, compiled_units: [primary(LABEL, 0)]});
  assert.equal(dangling.ok, false); assert.match(dangling.reason, /^dangling_reference:/);
});

test('equivalence survives an assignment-only global that the row oracle does not stub (TypeScript enum IIFE) and a non-iterable stub', () => {
  const enumUnit = {asset: 'a.js', kind: 'compiler_bootstrap', primary: false, declaration_kind: null, emission_order: 4, code: "(function(_0xe){_0xe[_0xe['UP']=-0x1]='UP';}(DIRECTION||={}))"};
  const hook = {asset: 'a.js', kind: 'variable_declarator', primary: false, declaration_kind: 'const', emission_order: 5, code: '[_0xp,_0xq]=hookFromElsewhere(0x1)'};
  const code = "function label(_0xn){const _0xa=_0x9d;return _0xn>1?_0xa(0x10)+'-'+typeof _0xp+String(_0xq):_0xa(0x11)+typeof _0xq;}";
  const original = {...user([...machinery(), enumUnit, hook, primary(code, 6)]), external_bindings: ['_0x9d', 'hookFromElsewhere', '_0xp', '_0xq']};
  const {units} = resolveStringArrays(original.compiled_units);
  const ok = checkEquivalence(original, {...original, compiled_units: units});
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.status, 'identical'); assert.equal(ok.stub, 'iterable_recording+declared');
});

test('real javascript-obfuscator output (flattening, base64 rotated and shuffled array, split strings) resolves and stays equivalent', () => {
  const source = `function describe(kind, count) {
    const labels = {red: 'a red apple', green: 'the green pear', other: 'something else entirely'};
    let text = labels[kind] || 'unknown fruit';
    const limit = Math.min(Number(count) || 0, 3);
    for (let i = 0; i < limit; i++) { if (i % 2 === 0) { text = text + ' / even'; } else { text = text + ' / odd'; } }
    switch (kind) { case 'red': return text.toUpperCase(); case 'green': return text + '!'; default: return text; }
  }`;
  const code = obfuscator.obfuscate(source, {target: 'browser-no-eval', compact: true, seed: 20261205, controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, deadCodeInjection: false,
    stringArray: true, stringArrayThreshold: 1, stringArrayEncoding: ['base64'], stringArrayRotate: true, stringArrayShuffle: true, splitStrings: true, splitStringsChunkLength: 4,
    renameGlobals: false, selfDefending: false, debugProtection: false}).getObfuscatedCode();
  const body = parse(code, {sourceType: 'script'}).program.body;
  const units = body.map((node, i) => ({asset: 'a.js', kind: node.type === 'FunctionDeclaration' ? (code.slice(node.start, node.end).startsWith('function describe') ? 'primary_function_carrier' : 'FunctionDeclaration') : 'compiler_bootstrap',
    primary: node.type === 'FunctionDeclaration' && code.slice(node.start, node.end).startsWith('function describe'), declaration_kind: null, emission_order: i, code: code.slice(node.start, node.end)}));
  assert.ok(units.some(u => u.primary), 'primary present');
  const original = user(units);
  const {units: resolved, report} = resolveStringArrays(units);
  assert.equal(report.status, 'full', JSON.stringify(report.calls)); assert.ok(report.calls.resolved >= 5);
  assert.equal(resolved.length, 1); assert.ok(report.chars_after < report.chars_before / 3);
  const literals = collectStringLiterals(resolved);
  for (const text of ['a red apple', 'the green pear', 'something else entirely', 'unknown fruit', ' / even', ' / odd']) assert.ok(literals.has(text), 'missing literal ' + text);
  const eq = checkEquivalence(original, {...original, compiled_units: resolved});
  assert.equal(eq.ok, true, JSON.stringify(eq)); assert.equal(eq.status, 'identical');
  assert.deepEqual(resolveStringArrays(resolved).units, resolved, 'idempotent on real output');
});

console.log(`${n} tests passed`);
