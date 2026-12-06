// Canonical forms: idiomatic rewrites converge, behaviour changes do not.
import assert from 'node:assert/strict';
import { canonicalizeJs } from '../src/js_canonicalizer.mjs';

const canon = (code) => { const r = canonicalizeJs(code); assert.equal(r.ok, true, r.error); return r.code; };
const same = [
  ['function f(){return !0}', 'function f(){return true}'],
  ['function f(a){return void 0===a}', 'function f(a){return a === undefined}'],
  ['function f(a){a&&g(),h()}', 'function f(a){if (a) { g(); } h();}'],
  ['function f(a){a||g()}', 'function f(a){if (!a) g();}'],
  ['function f(a){return a?1:2}', 'function f(a){if (a) { return 1; } return 2;}'],
  ['function f(a){if(a){return 1}else{g()}}', 'function f(a){if (a) return 1; g();}'],
  ['function f(a){return g(),a}', 'function f(a){g(); return a;}'],
  ['var a=1,b=2;', 'var a = 1; var b = 2;'],
  ['function f(a){a+=1;return a}', 'function f(a){a = a + 1; return a}'],
  ['function f(a){return a["value"]}', 'function f(a){return a.value}'],
  ['function f(a){return null==a}', 'function f(a){return a == null}'],
  ['function f(a){return "string"==typeof a}', 'function f(a){return typeof a === "string"}'],
  ['function f(a){if(!!a)g()}', 'function f(a){if (a) { g(); }}'],
  ['function f(a){return null==a?void 0:a.b.c}', 'function f(a){return a?.b.c}'],
  ['function f(a){return null===a||void 0===a?void 0:a.b()}', 'function f(a){return a?.b()}'],
  ['function f(a){return null!=a?a:5}', 'function f(a){return a ?? 5}'],
  ['function f(a){return !a?1:2}', 'function f(a){return a?2:1}'],
  ['function f(){return `x`}', 'function f(){return "x"}'],
  ['function f(a){return {"k":a}}', 'function f(a){return {k: a}}'],
];
for (const [a, b] of same) assert.equal(canon(a), canon(b), `${a}  vs  ${b}`);

const different = [
  ['function f(a){return !0}', 'function f(a){return false}'],
  ['function f(a){a&&g()}', 'function f(a){a||g()}'],
  ['function f(a){return a==null}', 'function f(a){return a===null}'],
  ['function f(a){return a?.b}', 'function f(a){return a.b}'],
  // A global may be an accessor: its lowered optional chain reads it twice, so it is not lifted.
  ['function f(){return null==G?void 0:G.b}', 'function f(){return G?.b}'],
  ['function f(a){return a+=1}', 'function f(a){return a+1}'],
  // `let` cannot be hoisted out of the else block.
  ['function f(a){if(a){return 1}else{let x=2;g(x)}let x=3}', 'function f(a){if(a){return 1} let x=2; g(x); let x2=3}'],
  ['function f(){return `${1}`}', 'function f(){return "1"}'],
  ['function f(a){return a["b-c"]}', 'function f(a){return a.bc}'],
];
for (const [a, b] of different) assert.notEqual(canon(a), canon(b), `${a}  vs  ${b}`);
console.log('PASS canonical forms converge only for equivalent code');
