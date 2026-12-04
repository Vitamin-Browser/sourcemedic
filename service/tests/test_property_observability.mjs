import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyJsManifest } from '../src/ast_rename_engine.mjs';
import { checkJsFormalEquivalence } from '../src/formal_equivalence_checker.mjs';
import { checkRuntimeParity } from '../src/runtime_parity_verifier.mjs';

const cases = [
  'const o={h:3};console.log(Object.hasOwn(o,"h"));',
  'const o={h:3};const has=Object.hasOwn;console.log(has(o,"h"));',
  'const o={h:3};const {hasOwn:has}=Object;console.log(has(o,"h"));',
  'const o={h:3};console.log(o.hasOwnProperty("h"));',
  'const o={h:3};console.log(Reflect.get(o,"h"));',
  'const o={h:3};const {get:read}=Reflect;console.log(read(o,"h"));',
  'const o={h:3};const k="h";console.log(o[k]);',
  'const o={h:3};const k="h";console.log(k in o);',
  'const o={h:3};for(const k in o)console.log(k);',
  'const o={h:3};console.log(o);',
  'const o={h:3};const a=[o];console.log(a);',
  'const o={h:3};const a={nested:[o]};console.log(a);',
  'const o={h:3};const a=[o];window.__wdm_keep(a);',
  'const o={h:3};const a=[o];console.log(JSON.stringify(a));',
  'const o={h:3};const s=JSON.stringify;console.log(s([o]));',
  'const o={h:3};const {stringify:s}=JSON;console.log(s([o]));',
  'const o={h:3};console.log(JSON["stringify"]([o]));',
  'const o={h:3};console.log(JSON?.stringify?.([o]));',
  'const o={h:3};let a;a=o;window.__wdm_keep([a]);',
  'const o={h:3};const a=[o];const b={...{nested:a}};console.log(b);',
  'console.log((function(){const o={h:3};return o})());',
  'function make(){return {h:3}}const f=make;console.log(f());',
  'function make(){let o;switch(1){case 1:o={h:3};break;default:o={h:4}}return o}console.log(make());',
  'function make(){return {h:3}}function wrap(){return make()}console.log(wrap());',
  'const o={h:3};function pass(v){return v}console.log(pass(o));',
];
for (const code of cases) {
  const result = applyJsManifest(code, {}, { closureMode: true, propRenames: { h: 'height' } });
  assert.equal(result.ok, true);
  assert.equal(result.stats.props_applied, 0, code);
  assert.equal(checkRuntimeParity(code, result.code).status, 'passed', code);
  const unsafe = code.replace('{h:3}', '{height:3}');
  assert.equal(checkJsFormalEquivalence(code, unsafe, { propRenames: { h: 'height' } }).formally_equivalent, false, code);
}
const closed = 'const o={h:3};console.log(o.h);';
const safe = applyJsManifest(closed, {}, { closureMode: true, propRenames: { h: 'height' } });
assert.ok(safe.stats.props_applied > 0, 'Closed property recovery must still work');
assert.equal(checkRuntimeParity(closed, safe.code).status, 'passed');
assert.equal(checkJsFormalEquivalence(closed, safe.code, { propRenames: { h: 'height' } }).formally_equivalent, true);

// Unanimous owner-group renames also change an unresolved read. Its landed
// authorization must survive returning and reapplying the public manifest.
const polymorphic = 'const a={$p:1,$a:0},b={$p:2,$b:0};function f(n){return n.$p}export const result=a.$p+b.$p;';
const first = applyJsManifest(polymorphic, {}, { closureMode: true,
  propRenames: { 'a.$p': 'persistent', 'b.$p': 'persistent' } });
assert.equal(first.stats.applied_prop_map.$p, 'persistent');
const second = applyJsManifest(polymorphic, {}, { closureMode: true, propRenames: first.stats.applied_prop_map });
assert.equal(second.code, first.code);
assert.equal(checkJsFormalEquivalence(polymorphic, first.code, { propRenames: first.stats.applied_prop_map }).formally_equivalent, true);
assert.equal(checkRuntimeParity(polymorphic, first.code).status, 'passed');

for (const row of JSON.parse(fs.readFileSync(new URL('./property_training_counterexamples.json', import.meta.url)))) {
  const result = applyJsManifest(row.full_code, row.gt_manifest.bindings, {
    closureMode: true, propRenames: row.gt_manifest.prop_renames });
  assert.equal(checkRuntimeParity(row.full_code, result.code).status, 'passed', row.id);
}
console.log('PASS reflected keys, aliased methods, nested observable containers, exact training counterexamples, and closed-object control');
