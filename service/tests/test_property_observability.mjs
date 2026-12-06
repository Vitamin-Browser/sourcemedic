import assert from 'node:assert/strict';
import { checkJsFormalEquivalence } from '../src/formal_equivalence_checker.mjs';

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
// The checker refuses a property rename wherever the key is observable.
for (const code of cases) {
  const unsafe = code.replace('{h:3}', '{height:3}');
  assert.equal(checkJsFormalEquivalence(code, unsafe, { propRenames: { h: 'height' } }).formally_equivalent, false, code);
}
// A closed object's property can be renamed consistently.
const closed = 'const o={h:3};console.log(o.h);';
assert.equal(checkJsFormalEquivalence(closed, 'const o={height:3};console.log(o.height);', { propRenames: { h: 'height' } }).formally_equivalent, true);
assert.equal(checkJsFormalEquivalence(closed, 'const o={height:3};console.log(o.h);', { propRenames: { h: 'height' } }).formally_equivalent, false);
console.log('PASS property renames are refused where keys are observable and accepted on closed objects');
