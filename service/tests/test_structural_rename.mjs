// What the structural restorer keeps from a model's rewrite, and what it tells the model.
import assert from 'node:assert/strict';
import { assessUnit, unitFeedback, applyProgramRenames, applyScopedRenames, checkWholeFile } from '../src/structural_rename.mjs';

const orig = 'function a(b){if(!b)return 0;c.log(b.id);b.seen=!0;return b.id*2}';

// Proven exactly: a pure rename. Outer names come back as the originals; the rest are proposals.
const exact = assessUnit(orig, 'function countItem(item){if(!item)return 0;logger.log(item.id);item.seen=!0;return item.id*2}');
assert.equal(exact.tier, 'proven');
assert.equal(exact.proof, 'exact');
assert.deepEqual(exact.own_renames, { a: 'countItem' });
assert.deepEqual(exact.callee_proposals, { c: 'logger' });
assert.match(exact.code, /function a\(item\)/);
assert.match(exact.code, /c\.log\(item\.id\)/);

// Proven modulo canonical form: idiomatic rewrites are kept as written.
const idiomatic = assessUnit(orig, 'function countItem(item) {\n  if (!item) {\n    return 0;\n  }\n  logger.log(item.id);\n  item.seen = true;\n  return item.id * 2;\n}');
assert.equal(idiomatic.tier, 'proven');
assert.equal(idiomatic.proof, 'canonical');
assert.match(idiomatic.code, /item\.seen = true/);

// Tested: equivalent but restructured beyond the canonical rules.
const restructured = assessUnit(orig, 'function countItem(item){ if (item) { logger.log(item.id); item.seen = true; return item.id * 2; } return 0; }');
if (restructured.tier !== 'tested') assert.match(JSON.stringify(restructured), /sandbox_unavailable|names_only/);
else assert.equal(restructured.proof, 'differential');

// A behaviour change in one statement: the model's other statements are kept (proven), that one
// reverts to the original, and the feedback says what differs.
const wrong = assessUnit(orig, 'function countItem(item){if(!item)return 0;logger.log(item.id);item.seen=true;return item.id*3}');
assert.equal(`${wrong.tier}:${wrong.proof}`, 'proven:partial');
assert.equal(wrong.reverted_statements, 1);
assert.deepEqual(wrong.own_renames, { a: 'countItem' });
assert.match(wrong.code, /function a\(item\)/);
assert.match(wrong.code, /item\.seen = true/);
assert.match(wrong.code, /item\.id \* 2/);
const feedback = unitFeedback('u1', wrong);
assert.match(feedback, /Kept 3 of your statements; 1 reverted/);
assert.match(feedback, /original has `2` in `return b.id \* 2;`; yours has `3` in `return item.id \* 3;`/);

// A change the merge cannot isolate keeps the names on the original structure.
const whole = assessUnit('function a(b){return b*2}', 'function twice(value){return value*3}', { allowTested: false });
assert.equal(whole.tier, 'names_only');
assert.match(whole.code, /function a\(value\)/);
assert.match(unitFeedback('u', whole), /Kept your names/);

// Syntax errors are explained; a minified key the rewrite names becomes a file-wide proposal,
// while renaming a readable key is a change of behaviour.
assert.match(unitFeedback('u', assessUnit(orig, 'function countItem(item){ return item.id * 2')), /does not parse/);
const prop = assessUnit('function a(b){return b.x}', 'function read(item){return item.value}');
assert.equal(prop.tier, 'proven');
assert.deepEqual(prop.prop_proposals, { x: 'value' });
assert.match(unitFeedback('u', prop), /Property names proposed for the whole file.*`x`→`value`/);
const readable = assessUnit('function a(b){return b.total}', 'function read(item){return item.value}');
assert.match(unitFeedback('u', readable), /Property `total` was renamed to `value`/);
assert.equal(readable.local_renames.b, 'item');

// A local named like an outer binding is refused rather than allowed to capture it.
const capture = assessUnit('function a(b){return c(b)}', 'function run(c){return c(c)}');
assert.notEqual(capture.tier, 'proven');
assert.ok(!Object.values(capture.local_renames).includes('c'));

// Whole-file renames resolve conflicts: simultaneous swaps, a capturing local moved aside,
// exports keep their exported name, a taken global name gets a suffix; observed names are kept.
const file = 'function a(){return 1}\nfunction b(){var total=2;return a()+total}\nfunction c(){return b()}\nexport function d(){return c()}\nvar e={a};\nfunction f(){return document}';
const renamed = applyProgramRenames(file, { a: 'total', b: 'c', c: 'b', d: 'run', e: 'document', zz: 'nothing' });
assert.deepEqual(renamed.applied, { a: 'total', b: 'c', c: 'b', d: 'run', e: 'document2' });
assert.deepEqual(renamed.adjusted, { e: { wanted: 'document', used: 'document2' } });
assert.equal(renamed.locals_moved, 1);
assert.deepEqual(renamed.skipped, { zz: 'not_a_program_binding' });
assert.match(renamed.code, /export \{ run as d \}/);
assert.equal(checkWholeFile(file, renamed.code).ok, true);
const observed = applyProgramRenames('function a(){} console.log(a.name)', { a: 'run' });
assert.deepEqual(observed.skipped, { a: 'name_observed' });
// Scoped: the same short name in two closures gets two names; proposals for one binding pool.
const bundle = '(function(){function a(b){return b+1}function c(d){return a(d)*2}window.x=c(2)})();(function(){function a(b){return b-1}window.y=a(3)})();';
const scoped = applyScopedRenames(bundle, [
  { key: 'u1|a', from: 'a', to: 'increment', anchor: bundle.indexOf('function a'), rank: 4 },
  { key: 'u2|a', from: 'a', to: 'inc', anchor: bundle.indexOf('function c'), rank: 1 },
  { key: 'u3|a', from: 'a', to: 'decrement', anchor: bundle.lastIndexOf('function a'), rank: 4 },
]);
assert.match(scoped.code, /function increment\(b\)\{return b\+1\}function c\(d\)\{return increment\(d\)\*2\}/);
assert.match(scoped.code, /function decrement\(b\)\{return b-1\}window\.y=decrement\(3\)/);
assert.equal(checkWholeFile(bundle, scoped.code).ok, true);
// Shorthands and destructuring keep their keys.
const shorthand = applyProgramRenames('const {a}=o;var c={a};export {a};', { a: 'one' });
assert.equal(shorthand.code, 'const {a: one}=o;var c={a: one};export {one as a};');
console.log('PASS structural restorer keeps proven, tested and named code, and explains the rest');

// Property keys: a rewrite that restores minified keys is proven with the keys put back, and
// proposes them for the file; the file-wide rename is checked and refuses keys that leave.
{
  const { renameFileProperties } = await import('../src/structural_rename.mjs');
  const unit = assessUnit('function a(b){return b.h*b.w}', 'function area(rect){return rect.height*rect.width}', { allowTested: false });
  assert.equal(unit.tier, 'proven');
  assert.deepEqual(unit.prop_proposals, { h: 'height', w: 'width' });
  const wanted = [{ from: 'h', to: 'height', rank: 4 }, { from: 'w', to: 'width', rank: 4 }];
  const closed = renameFileProperties('function a(b){return b.h*b.w}var r={h:2,w:3};console.log(a(r));var {h}=r;', wanted);
  assert.equal(closed.code, 'function a(b){return b.height*b.width}var r={height:2,width:3};console.log(a(r));var {height: h}=r;');
  const leaks = [
    'function a(b){return b.h}var r={h:2};send(JSON.stringify(r));',
    'function a(b){return b}var r={h:2};send(a(r));',
    'var r={c:{h:2}};var {c}=r;send(c);',
    'function a(...x){return x}var r={h:2};window.saved=a(r);',
    'export const r={h:2};',
  ];
  for (const file of leaks) assert.deepEqual(renameFileProperties(file, wanted).applied, {}, file);
  // Logging is not an escape: renamed keys only change what a log line shows.
  assert.deepEqual(renameFileProperties('var r={h:2};console.log(r);', wanted).applied, { h: 'height' });
  assert.equal(renameFileProperties('var r={h:2};for (var k in r) send(k);', wanted).skipped.h, 'keys_enumerated');
  assert.equal(renameFileProperties('function f(e){return e.x+e.y}window.onclick=f;', [{ from: 'x', to: 'left' }]).skipped.x, 'external_object');
  console.log('PASS property keys are restored where objects stay inside the file');
}
