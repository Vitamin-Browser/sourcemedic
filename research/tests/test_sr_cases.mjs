import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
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

function twins(cases) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-cases-'));
  const parent = path.join(dir, 'parent'), out = path.join(dir, 'out');
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'cases.jsonl'), cases.map(c => JSON.stringify(c)).join('\n') + '\n');
  fs.writeFileSync(path.join(parent, 'manifest.json'), JSON.stringify({label: 'fixture', casesSha256: 'x'}));
  const res = JSON.parse(execFileSync(process.execPath, [new URL('../benchmarks/source_project/sr_cases.mjs', import.meta.url).pathname, parent, out], {encoding: 'utf8'}).trim().split('\n').pop());
  const read = f => fs.readFileSync(path.join(out, f), 'utf8');
  return {res, cases: read('cases.jsonl').split('\n').filter(Boolean).map(l => JSON.parse(l)), pairs: JSON.parse(read('pairs.json')), manifest: JSON.parse(read('manifest.json')), parent: parent};
}

test('twins: obfuscated cases with every contract resolvable get an -sr1 twin keyed like the parent; others are rejected with a reason', () => {
  const both = {id: 'c-both', profile: 'obfuscated-control-flow', contract: 'linked', user: {local: withMachinery(), linked: withMachinery()}};
  const linkedOnly = {id: 'c-linked', profile: 'obfuscated-control-flow', contract: 'linked', user: {linked: withMachinery()}};
  const partial = {id: 'c-partial', profile: 'obfuscated-control-flow', contract: 'linked', user: {local: plain(), linked: withMachinery()}};
  const native = {id: 'c-native', profile: 'native-production', contract: 'linked', user: {linked: withMachinery()}};
  const {res, cases, pairs, manifest, parent} = twins([both, linkedOnly, partial, native]);
  assert.equal(res.cases, 2);
  assert.deepEqual(res.rejected, {no_resolvable_calls: 1, not_obfuscated: 1});
  assert.deepEqual(cases.map(c => c.id).sort(), ['c-both-sr1', 'c-linked-sr1']);
  assert.deepEqual(pairs, {'c-both-sr1': 'c-both', 'c-linked-sr1': 'c-linked'});
  const twin = cases.find(c => c.id === 'c-both-sr1');
  assert.deepEqual(Object.keys(twin.user).sort(), ['linked', 'local'], 'every contract of the parent is transformed');
  for (const key of ['local', 'linked']) {
    assert.equal(twin.user[key].compiled_units.length, 1);
    assert.ok(!/_0x3d4e|_0x9d/.test(twin.user[key].compiled_units[0].code));
    assert.ok(twin.user[key].compiled_units[0].code.includes("'alpha-BETA'"));
    assert.deepEqual(twin.user[key].external_bindings, [], 'dropped helper names are pruned from the bindings');
  }
  assert.equal(twin.provenance.preprocess.source_case_id, 'c-both');
  assert.ok(manifest.parent_casesSha256 === 'x' && manifest.cases === 2);
  assert.equal(fs.readFileSync(path.join(parent, 'cases.jsonl'), 'utf8').includes('-sr1'), false, 'the parent pool is never modified');
});

test('twins: refuses to overwrite an existing output directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-cases-'));
  fs.mkdirSync(path.join(dir, 'p')); fs.mkdirSync(path.join(dir, 'o'));
  fs.writeFileSync(path.join(dir, 'p', 'cases.jsonl'), ''); fs.writeFileSync(path.join(dir, 'p', 'manifest.json'), '{}'); fs.writeFileSync(path.join(dir, 'o', 'manifest.json'), '{}');
  assert.throws(() => execFileSync(process.execPath, [new URL('../benchmarks/source_project/sr_cases.mjs', import.meta.url).pathname, path.join(dir, 'p'), path.join(dir, 'o')], {stdio: 'pipe'}), /Output exists/);
});
console.log(`${n} passed`);
