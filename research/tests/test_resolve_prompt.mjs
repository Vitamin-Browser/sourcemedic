import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {resolvePrompt} from '../benchmarks/source_project/resolve_prompt.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const PLAIN = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
function machinery() {
  const stored = PLAIN.map(b64);
  for (let i = 0; i < 3; i++) stored.unshift(stored.pop());
  const array = `function _0x1a2b(){const _0x5c=${JSON.stringify(stored)};_0x1a2b=function(){return _0x5c;};return _0x1a2b();}`;
  const decoder = `function _0x3d4e(_0xa1,_0xb2){_0xa1=_0xa1-0x10;const _0xc3=_0x1a2b();let _0xd4=_0xc3[_0xa1];` +
    `const _0xe5='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';let _0xf6='',_0x07=0,_0x18=0,_0x29,_0x3a;` +
    `_0xd4=_0xd4.replace(/=+$/,'');for(let _0x4b=0;_0x3a=_0xd4.charAt(_0x4b++);~_0x3a&&(_0x29=_0x07%4?_0x29*64+_0x3a:_0x3a,_0x07++%4)?_0xf6+=String.fromCharCode(255&_0x29>>(-2*_0x07&6)):0){_0x3a=_0xe5.indexOf(_0x3a);}` +
    `return typeof _0xb2==='string'?_0xf6.toUpperCase():_0xf6;}`;
  const rotate = `(function(_0x6a,_0x7b){const _0x8c=_0x6a();let _0x9e=_0x7b;while(_0x9e--){_0x8c.push(_0x8c.shift());}}(_0x1a2b,0x3));`;
  return [
    {asset: 'a.js', kind: 'variable_declarator', primary: false, declaration_kind: 'const', emission_order: 0, code: '_0x9d=_0x3d4e'},
    {asset: 'a.js', kind: 'compiler_bootstrap', primary: false, declaration_kind: null, emission_order: 1, code: rotate},
    {asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 2, code: decoder},
    {asset: 'a.js', kind: 'FunctionDeclaration', primary: false, declaration_kind: null, emission_order: 3, code: array},
  ];
}
const LABEL = `function label(_0xn){const _0xa=_0x9d;return _0xn>1?_0xa(0x10)+'-'+_0xa(0x11,'k'):_0xa(0x12);}`;
const primary = (code, order = 4) => ({asset: 'a.js', kind: 'primary_function_carrier', primary: true, declaration_kind: null, emission_order: order, code});
const prompt = units => ({unit_kind: 'function', requested_language: 'js', compiled_units: units, public_imports: [], context_kind: 'x', execution_mode: 'sloppy', compiled_contract: {declared_parameter_count: 1}, external_bindings: ['_0x9d']});
const withMachinery = () => prompt([...machinery(), primary(LABEL)]);
const plain = () => prompt([primary('function label(_0xn){return _0xn>1?1:2}', 0)]);


test('resolvePrompt: a resolvable obfuscated prompt is replaced, helpers dropped from the bindings, equivalence recorded; the input object is untouched', () => {
  const input = withMachinery(); const before = JSON.stringify(input);
  const out = resolvePrompt(input);
  assert.equal(JSON.stringify(input), before);
  assert.equal(out.applied, true); assert.equal(out.reason, 'full');
  assert.equal(out.user.compiled_units.length, 1);
  assert.ok(out.user.compiled_units[0].code.includes("'alpha-BETA'"));
  assert.deepEqual(out.user.external_bindings, []);
  assert.equal(out.equivalence.status, 'identical'); assert.equal(out.calls.resolved, 3);
});

test('resolvePrompt: prompts without resolvable calls, or of unexpected shape, come back unchanged with a reason', () => {
  const p = plain();
  const out = resolvePrompt(p);
  assert.equal(out.applied, false); assert.equal(out.reason, 'no_string_array_machinery'); assert.deepEqual(out.user, p);
  assert.equal(resolvePrompt({nothing: true}).reason, 'unexpected_prompt_shape');
  assert.equal(resolvePrompt(null).applied, false);
});

test('resolvePrompt: --no-check skips the equivalence run (equivalence is null); the CLI reads stdin and writes one JSON line', () => {
  const out = resolvePrompt(withMachinery(), {check: false});
  assert.equal(out.applied, true); assert.equal(out.equivalence, null);
  const tool = new URL('../benchmarks/source_project/resolve_prompt.mjs', import.meta.url).pathname;
  const line = execFileSync(process.execPath, [tool], {input: JSON.stringify(withMachinery()), encoding: 'utf8'}).trim();
  assert.equal(line.split('\n').length, 1);
  const cli = JSON.parse(line); assert.equal(cli.applied, true); assert.equal(cli.user.compiled_units.length, 1);
});

test('resolvePrompt: opt-in unminify transforms minified literals/control flow with equivalence check', () => {
  const minified = prompt([primary('function check(a){return a?(!0):(!1)}', 0)]);
  const out = resolvePrompt(minified, {unminify: true});
  assert.equal(out.applied, true);
  assert.equal(out.webcrack.applied, true);
  assert.ok(out.user.compiled_units[0].code.includes('true') && out.user.compiled_units[0].code.includes('false'));
  assert.equal(out.equivalence.status, 'identical');
});
console.log(`${n} passed`);
