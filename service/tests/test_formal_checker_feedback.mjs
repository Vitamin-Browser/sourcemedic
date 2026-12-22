// The checker's holes stay closed and its rejections say where and what changed.
import assert from 'node:assert/strict';
import { checkJsFormalEquivalence as fe } from '../src/formal_equivalence_checker.mjs';

const eq = (a, b, opts) => fe(a, b, opts).formally_equivalent;
assert.equal(eq('function f(){return <a href="/">x</a>}', 'function f(){return <a src="/">x</a>}'), false);
assert.equal(eq('function f(){return <div/>}', 'function f(){return <span/>}'), false);
assert.equal(eq('function f(){return <M.Item/>}', 'function f(){return <M.Other/>}'), false);
assert.equal(eq('function f(M){return <M.Item/>}', 'function f(Menu){return <Menu.Item/>}'), true);
assert.equal(eq('function f(){{function g(){}}return g}', 'function f(){{function h(){}}return g}'), false);
assert.equal(eq('"use strict";function f(){{function g(){}return g}}', '"use strict";function f(){{function h(){}return h}}'), true);
assert.equal(eq('var a=1;function f(){return window.a}', 'var count=1;function f(){return window.a}', { observableProgramBindings: true }), false);
assert.equal(eq('export var a=1;', 'export var a=1;', { observableProgramBindings: true }), true);

// Located divergences: a changed operator, an added statement, a removed argument.
const orig = 'function f(a, b) {\n  g(a, b);\n  if (a > 0) {\n    return a;\n  }\n  return b;\n}';
const ren = 'function f(x, y) {\n  g(x);\n  if (x >= 0) {\n    return x;\n  }\n  h();\n  return y;\n}';
const clause = fe(orig, ren).unsat_clauses.find((u) => u.kind === 'ast_structure_mismatch');
const changes = clause.divergences.map((d) => [d.change, d.orig_line, d.ren_line]);
assert.deepEqual(changes, [['removed', 2, 2], ['changed', 3, 3], ['added', 4, 6]], JSON.stringify(clause.divergences));
assert.match(clause.divergences[1].orig, />/);
assert.match(clause.divergences[1].ren, />=/);

// Binding errors quote both lines.
const capture = fe('function f(a,b){return a-b}', 'function f(a,b){\nreturn b-a}').unsat_clauses[0];
assert.equal(capture.kind, 'alpha_binder_capture');
assert.equal(capture.orig_snippet, 'function f(a,b){return a-b}');
assert.equal(capture.ren_snippet, 'return b-a}');
console.log('PASS checker holes closed and rejections located');

// `.name` on data is not name reflection; on the function itself it is.
assert.equal(eq('function a(b){return b.name}', 'function readName(item){return item.name}'), true);
assert.equal(eq('function a(){} function f(){return a.name}', 'function run(){} function f(){return run.name}'), false);
assert.equal(eq('function a(){} var b=a; function f(){return b.name}', 'function run(){} var b=run; function f(){return b.name}'), false);
assert.equal(eq('class A{} function f(x){return x.constructor.name}', 'class Account{} function f(x){return x.constructor.name}'), false);
console.log('PASS name reflection is tracked to the function');

// Function names observed through flows across the file, not only directly.
const observedCases = [
  ['through a parameter', 'function a(){} function log(f){return f.name} log(a);', 'function run(){} function log(f){return f.name} log(run);', false],
  ['through a property', 'function a(){} var o={h:a}; function g(){return o.h.name}', 'function run(){} var o={h:run}; function g(){return o.h.name}', false],
  ['through a return', 'function a(){} function pick(){return a} pick().name;', 'function run(){} function pick(){return run} pick().name;', false],
  ['stringified', 'function a(){} var s=String(a);', 'function run(){} var s=String(run);', false],
  ['in a template', 'function a(){} var s=`${a}`;', 'function run(){} var s=`${run}`;', false],
  ['data only', 'function a(){} function log(u){return u.name} log({name:"x"}); a();', 'function run(){} function log(u){return u.name} log({name:"x"}); run();', true],
];
for (const [why, a, b, expected] of observedCases) assert.equal(eq(a, b), expected, why);
console.log('PASS function name observation follows flows');

// Each pair behaves differently and was once accepted as the same program.
const behaviour = [
  ['async dropped', 'async function f(a){return a}', 'function f(a){return a}'],
  ['generator dropped', 'function*f(a){return a}', 'function f(a){return a}'],
  ['prefix update', 'function f(a){return a++}', 'function f(a){return ++a}'],
  ['statement moved into a branch', 'function f(a){if(a)g();h()}', 'function f(a){if(a){g();h()}}'],
  ['argument moved between calls', 'function f(a,b){return g(h(a),b)}', 'function f(a,b){return g(h(a,b))}'],
  ['other label', 'a:for(;;){b:for(;;){break a}}', 'a:for(;;){b:for(;;){break b}}'],
  ['other private name', 'class A{#a=1;#b=2;g(){return this.#a}}', 'class A{#a=1;#b=2;g(){return this.#b}}'],
  ['array hole', 'var x=[,1]', 'var x=[1]'],
  ['for slots', 'for(a();;)b()', 'for(;a();)b()'],
  ['swapped exports', 'var a=1,b=2;export{a as x,b as y}', 'var a=1,b=2;export{a as y,b as x}'],
  ['shared `let` made `const`', 'let a=1;function f(){a}', 'const a=1;function f(){a}'],
  ['block function and its variable', '(function(){var a=1;{function a(){}}return typeof a})()', '(function(){var b=1;{function a(){}}return typeof b})()'],
  ['variable given a block function\'s name', '(function(){var q=1;{function x(){}}return typeof q})()', '(function(){var x=1;{function x(){}}return typeof x})()'],
];
for (const [why, a, b] of behaviour) assert.equal(eq(a, b), false, why);
// Names declared by a pattern in `catch` are ordinary names.
assert.equal(eq('function f(){try{g()}catch({a:b}){h(b)}}', 'function f(){try{g()}catch({a:code}){h(code)}}'), true);
console.log('PASS arrangement, flags, labels and aliases are part of the comparison');
