// What the structural restorer keeps from a model's rewrite, and what it tells the model.
import assert from 'node:assert/strict';
import { assessUnit, unitFeedback, applyProgramRenames, applyScopedRenames, checkWholeFile, extractUnitIdentifiers, applyUnitRenameManifest, analyzeRenamableProperties, analyzeAppRenamableProperties } from '../src/structural_rename.mjs';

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
  // Families: objects that stay inside are renamed even when other objects with the key leave;
  // a proposal names the families with a site in its unit, so one key may take several names.
  assert.equal(renameFileProperties('var r={a:1};console.log(r.a);send({a:2});', [{ from: 'a', to: 'alpha' }]).code,
    'var r={alpha:1};console.log(r.alpha);send({a:2});');
  const two = 'var r={a:1};console.log(r.a);var s={a:2};console.log(s.a);';
  assert.equal(renameFileProperties(two, [{ from: 'a', to: 'alpha', start: 0, end: 29 }, { from: 'a', to: 'beta', start: 29, end: two.length }]).code,
    'var r={alpha:1};console.log(r.alpha);var s={beta:2};console.log(s.beta);');
  // A key tested as a string is edited with it.
  assert.equal(renameFileProperties('var o={h:1};console.log("h" in o, o.hasOwnProperty("h"), o.h)', wanted).code,
    'var o={height:1};console.log("height" in o, o.hasOwnProperty("height"), o.height)');
  // Across webpack modules: named where it is imported, renamed where it is exported too.
  const bundle = '(()=>{var e={1:(e,t,n)=>{n.d(t,{A:()=>r});var r=function(x){return x.q}},2:(e,t,n)=>{var o=n(1);console.log((0,o.A)({q:1}))}},t={};function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);n(2)})();';
  const importer = bundle.indexOf('2:(e,t,n)');
  const linked = renameFileProperties(bundle, [{ from: 'A', to: 'getQuery', start: importer, end: importer + 60 }, { from: 'q', to: 'query', start: importer, end: importer + 60 }]);
  assert.deepEqual(linked.applied, { A: 'getQuery', q: 'query' });
  assert.ok(linked.code.includes('n.d(t,{getQuery:()=>r});var r=function(x){return x.query}') && linked.code.includes('(0,o.getQuery)({query:1})'));
  const wp4 = '!function(e){var t={};function n(r){if(t[r])return t[r].exports;var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),o.l=!0,o.exports}n.m=e,n.c=t,n.d=function(e,t,r){n.o(e,t)||Object.defineProperty(e,t,{enumerable:!0,get:r})},n.o=function(e,t){return Object.prototype.hasOwnProperty.call(e,t)},n(n.s=1)}([function(e,t,n){"use strict";n.d(t,"a",function(){return r});var r={z:1}},function(e,t,n){var o=n(0);console.log(o.a.z)}]);';
  assert.ok(renameFileProperties(wp4, [{ from: 'a', to: 'config' }, { from: 'z', to: 'zoom' }]).code.includes('n.d(t,"config",function(){return r});var r={zoom:1}},function(e,t,n){var o=n(0);console.log(o.config.zoom)}'));
  console.log('PASS property keys are restored where objects stay inside the file, family by family and across modules');
}

// An app: keys renamed across files, export and import names included; read-only files pin.
{
  const { renameAppProperties, renameFileProperties } = await import('../src/structural_rename.mjs');
  const a = 'var o={h:1};export {o as A};';
  const b = 'import {A as cfg} from "./a.js";console.log(cfg.h);';
  const r = renameAppProperties([{ code: a, path: 'a.js' }, { code: b, path: 'b.js' }], [{ file: 1, from: 'h', to: 'height' }, { file: 1, from: 'A', to: 'config' }]);
  assert.equal(r.files[0].code, 'var o={height:1};export {o as config};');
  assert.equal(r.files[1].code, 'import {config as cfg} from "./a.js";console.log(cfg.height);');
  // Shorthand specifiers keep the local name; the binding a module exports names its key.
  const r2 = renameAppProperties([{ code: 'var total={h:1};export {total as T};', path: 'a.js' }, { code: 'import {T} from "./a.js";console.log(T.h)', path: 'b.js' }], []);
  assert.equal(r2.files[0].code, 'var total={h:1};export {total as total};');
  assert.equal(r2.files[1].code, 'import {total as T} from "./a.js";console.log(T.h)');
  // Classic scripts share their globals; an inline script of the page is read, never edited.
  const s1 = 'var store={h:1};';
  const s2 = 'console.log(store.h);';
  assert.equal(renameAppProperties([{ code: s1 }, { code: s2 }], [{ file: 1, from: 'h', to: 'height' }]).files.map((f) => f.code).join('|'), 'var store={height:1};|console.log(store.height);');
  const ro = renameAppProperties([{ code: s1 }, { code: s2, editable: false }], [{ file: 0, from: 'h', to: 'height' }]);
  assert.equal(ro.files[0].code, s1);
  assert.equal(ro.skipped.h, 'site_in_read_only_file');
  // Alone, a module's exports are the outside's.
  assert.equal(renameFileProperties(a, [{ from: 'h', to: 'height' }]).code, a);
  // A key next to a readable name takes it when no proposal names it.
  assert.equal(renameFileProperties('var width=3,o={w:width};console.log(o.w)', []).code, 'var width=3,o={width:width};console.log(o.width)');
  console.log('PASS app keys are renamed across files, export and import names included');
}

// analyzeRenamableProperties: surfaces safe internal mangled families + alias_hint per unit, skips escaped keys.
{
  const { analyzeRenamableProperties, hasMangledPropertySites } = await import('../src/structural_rename.mjs');
  const code = 'function f(x){var height=x+1;var r={h:height};return r.h;}function g(y){var ext={z:y};send(JSON.stringify(ext));return ext.z;}console.log(f(1),g(2));';
  assert.equal(hasMangledPropertySites(code), true);
  assert.equal(hasMangledPropertySites('function plain(obj){return obj.totalAmount;}'), false);
  const fStart = code.indexOf('function f');
  const gStart = code.indexOf('function g');
  const spans = {
    u1: { id: 'u1', start: fStart, end: gStart },
    u2: { id: 'u2', start: gStart, end: code.indexOf('console.log') },
  };
  const info = analyzeRenamableProperties(code, spans);
  const fKeys = (info.byUnit.u1 || []).map((x) => x.key);
  const gKeys = (info.byUnit.u2 || []).map((x) => x.key);
  assert.deepEqual(fKeys, ['h']);
  assert.equal(info.byUnit.u1[0].alias_hint, 'height');
  assert.deepEqual(gKeys, []);
  console.log('PASS analyzeRenamableProperties surfaces safe families and alias hints per unit');
}

// FunctionDeclaration whose body declares a local variable with the same name must still rename its own id.
{
  const { assessUnit } = await import('../src/structural_rename.mjs');
  const orig = 'function o(t,n){const e=t.fuelBurnKg*t.climbFactor+.25*t.payloadKg,o=t.headwindKt*n;return Math.round(100*(e-o))/100}';
  const cand = 'function computeFlightScore(flight,windFactor){const baseBurn=flight.fuelBurnKg*flight.climbFactor+.25*flight.payloadKg,windPenalty=flight.headwindKt*windFactor;return Math.round(100*(baseBurn-windPenalty))/100}';
  const a = assessUnit(orig, cand);
  assert.equal(a.tier, 'proven');
  assert.equal(a.proof, 'exact');
  assert.equal(a.own_renames.o, 'computeFlightScore');
  assert.match(a.code, /\bwindPenalty\b/);
  console.log('PASS FunctionDeclaration.id shadowed by inner local still renames own_renames');
}

// Family-scoped key_occs: two unrelated structs sharing mangled key `.a` inside ONE function get independent names.
{
  const { analyzeRenamableProperties, renameFileProperties } = await import('../src/structural_rename.mjs');
  const code = 'function box(w,h){var x={a:w};var y={a:h};return x.a+y.a;}console.log(box(3,4));';
  const spans = { u1: { id: 'u1', start: 0, end: code.indexOf('console.log') } };
  const info = analyzeRenamableProperties(code, spans);
  const aFams = info.families.filter((f) => f.key === 'a');
  assert.equal(aFams.length, 2, `expected 2 separate families for .a, got ${aFams.length}`);
  const props = [
    { from: 'a', to: 'width', rank: 3, start: spans.u1.start, end: spans.u1.end, key_occs: aFams[0].unit_occs.u1 },
    { from: 'a', to: 'height', rank: 3, start: spans.u1.start, end: spans.u1.end, key_occs: aFams[1].unit_occs.u1 },
  ];
  const r = renameFileProperties(code, props);
  assert.match(r.code, /x\.width/);
  assert.match(r.code, /y\.height/);
  console.log('PASS family-scoped key_occs renames colliding property keys independently within one unit');
}

// Compact rename-manifest mode: extracts identifiers and applies deterministic alpha-equivalent renames without code rewrite.
{
  const { extractUnitIdentifiers, applyUnitRenameManifest } = await import('../src/structural_rename.mjs');
  const orig = 'function o(t,n){const e=t.fuelBurnKg*t.climbFactor,o=t.headwindKt*n;return extScale({e,o});}';
  const ids = extractUnitIdentifiers(orig);
  assert.equal(ids.own, 'o');
  assert.deepEqual(ids.params, ['t', 'n']);
  assert.deepEqual(ids.locals.sort(), ['e', 'o']);
  assert.deepEqual(ids.outer_refs, ['extScale']);
  const applied = applyUnitRenameManifest(orig, {
    restored_name: 'computeFlightScore',
    renames: { t: 'flight', n: 'windFactor', e: 'baseBurn', o: 'windPenalty', extScale: 'scaleScore' },
  });
  assert.equal(applied.tier, 'proven');
  assert.equal(applied.proof, 'exact');
  assert.equal(applied.own_renames.o, 'computeFlightScore');
  assert.equal(applied.callee_proposals.extScale, 'scaleScore');
  assert.match(applied.code, /function o\(flight,windFactor\)/);
  assert.match(applied.code, /e: baseBurn/);
  assert.match(applied.code, /o: windPenalty/);
  console.log('PASS compact rename-manifest applies scope-safe renames deterministically');
}

// Fallback hardening: callee/property proposals alone elevate tier to names_only instead of dropping to original.
{
  const orig = 'function r() { return i(1.15); }';
  const cand = 'function r() { const x = 1.15; return computeScore(x); }';
  const a = assessUnit(orig, cand, { allowTested: false });
  assert.equal(a.tier, 'names_only', `expected names_only when callee proposal salvaged, got ${a.tier}`);
  assert.equal(a.callee_proposals.i, 'computeScore');
  console.log('PASS names_only fallback preserves callee_proposals when no local/own rename exists');
}

// Long-literal elision + ordered context-anchored binding extraction.
{
  const { elideLongLiterals, extractUnitIdentifiers } = await import('../src/structural_rename.mjs');
  const longHtml = '<article class="guide">' + 'Planning committee docket details '.repeat(5) + '</article>';
  const unit = `function k(e_1) { const n = ${JSON.stringify(longHtml)}; return \`${longHtml}\${e_1.title}\`; }`;
  const elided = elideLongLiterals(unit);
  assert.ok(elided.code.includes('__SM_STR_0__'), elided.code);
  assert.ok(elided.code.includes('__SM_TPL_0__'), elided.code);
  assert.ok(elided.previews.__SM_STR_0__.includes('Planning committee'));
  const ids = extractUnitIdentifiers(unit);
  assert.deepEqual(ids.ordered_bindings.map((b) => b.id), ['e_1', 'n']);
  assert.ok(ids.ordered_bindings[1].hint.includes('n ='));
  console.log('PASS elideLongLiterals and ordered binding hints work cleanly');
}

// Multi-declaration top-level __top_* unit: expose and apply EVERY program-level binding.
{
  const { extractUnitIdentifiers, applyUnitRenameManifest } = await import('../src/structural_rename.mjs');
  const topCode = [
    'const t = document.querySelector("#tiles");',
    'const i = document.querySelector("#tile-template");',
    'let s = [];',
    't.addEventListener("click", (e) => { s.push(e.target); });',
  ].join('\n');
  const ids = extractUnitIdentifiers(topCode);
  assert.deepEqual(ids.ordered_bindings.map((b) => b.id), ['t', 'i', 's', 'e']);
  const applied = applyUnitRenameManifest(topCode, {
    restored_name: 'initPotteryDom',
    renames: { t: 'tilesContainer', i: 'tileTemplate', s: 'selectedTiles', e: 'clickEvent' },
  });
  assert.equal(applied.tier, 'proven');
  assert.deepEqual(applied.own_renames, { t: 'tilesContainer', i: 'tileTemplate', s: 'selectedTiles' });
  assert.equal(applied.local_renames.e, 'clickEvent');
  assert.ok(applied.code.includes('(clickEvent) =>'), applied.code);
  console.log('PASS multi-binding __top_* units expose and rename all top-level bindings');
}

// BundleContextEngine captures top-level non-function Variable units in enclosing_bindings.
{
  const { BundleContextEngine } = await import('../src/bundle_explorer.mjs');
  const src = [
    'const t = document.querySelector("#tiles");',
    'let s;',
    'function r() { t.innerHTML = ""; s = []; }',
  ].join('\n');
  const eng = new BundleContextEngine({ 'app.js': src });
  const rUnit = [...eng.units.values()].find((u) => u.name === 'r');
  assert.ok(rUnit, 'expected function unit r');
  const ctx = eng.buildRichUnitContext(rUnit.id);
  assert.ok(ctx.enclosing_bindings?.t?.includes('querySelector("#tiles")'), JSON.stringify(ctx.enclosing_bindings));
  assert.ok(ctx.enclosing_bindings?.s, JSON.stringify(ctx.enclosing_bindings));
  console.log('PASS BundleContextEngine populates enclosing_bindings for top-level const/let variables');
}

// Guard: never clobber a readable non-minified top-level data global (e.g. `const ARCHIVE = [...]`) in manifest mode.
{
  const { applyUnitRenameManifest } = await import('../src/structural_rename.mjs');
  const dataGlobal = 'const ARCHIVE = [{ id: "mara-bell", title: "Before the boats came in" }];';
  const applied = applyUnitRenameManifest(dataGlobal, { restored_name: 'handleSearch', renames: {} });
  assert.equal(applied.own_renames.ARCHIVE, undefined, `must not rename readable global ARCHIVE: ${JSON.stringify(applied.own_renames)}`);
  console.log('PASS applyUnitRenameManifest preserves readable top-level data globals');
}

// assessUnit populates local_renames on `proven` rewrites & extractUnitIdentifiers deduplicates repeated callback IDs.
{
  const { assessUnit, extractUnitIdentifiers } = await import('../src/structural_rename.mjs');
  const orig = 'function f(e, t) { const n = e + t; return n * 2; }';
  const cand = 'function doubleSum(left, right) { const sum = left + right; return sum * 2; }';
  const a = assessUnit(orig, cand, { allowTested: false });
  assert.equal(a.tier, 'proven');
  assert.deepEqual(a.local_renames, { e: 'left', t: 'right', n: 'sum' });
  const multiCb = 'a.addEventListener("click", (e) => { const t = e.target; }); b.addEventListener("click", (e) => { const t = e.target; });';
  const ids = extractUnitIdentifiers(multiCb);
  assert.deepEqual(ids.ordered_bindings.map((x) => x.id), ['e', 't']);
  console.log('PASS assessUnit reports local_renames on proven rewrites and deduplicates callback binding IDs');
}

// Built-in primitive `.constructor.name` (e.g. `"".__proto__.constructor.name` from js-confuser) must NOT block renaming user functions.
{
  const { applyProgramRenames } = await import('../src/structural_rename.mjs');
  const code = [
    'const tag = "".__proto__.constructor.name;',
    'function b(x) { return x + 1; }',
    'function z() { return b(41) + tag.length; }',
    'console.log(z());',
  ].join('\n');
  const res = applyProgramRenames(code, { b: 'increment', z: 'computeAnswer' });
  assert.equal(res.applied.b, 'increment', `expected b renamed, skipped=${JSON.stringify(res.skipped)}`);
  assert.equal(res.applied.z, 'computeAnswer', `expected z renamed, skipped=${JSON.stringify(res.skipped)}`);
  console.log('PASS built-in primitive .constructor.name does not falsely block user function renames');
}

// Copy-through property family (`{ i: b.i }`) inherits concrete peer sample (`{ i: "PIER-A4" }`) for the same mangled key.
{
  const { analyzeRenamableProperties } = await import('../src/structural_rename.mjs');
  const code = [
    'function h(b) { return { i: b.i, j: b.j, o: b.j * 2 }; }',
    'function g(rows) { return rows.map(h).map(r => r.i + ":" + r.o); }',
    'const data = [{ i: "PIER-A4", j: 44 }, { i: "PIER-B2", j: 32 }];',
    'console.log(g(data));',
  ].join('\n');
  const analyzed = analyzeRenamableProperties(code);
  const copyFam = analyzed.families.find((f) => f.key === 'i' && f.peer_family);
  assert.ok(copyFam, `expected copy-through family for key i to link peer_family: ${JSON.stringify(analyzed.families)}`);
  assert.ok(copyFam.sample.includes('PIER-A4'), `expected concrete peer sample in copy-through family: ${copyFam.sample}`);
  console.log('PASS analyzeRenamableProperties enriches copy-through families with concrete peer samples');
}

// Property families attach informative member-read usage snippets (`// used: ...`) and link leading-dot float peers (`.94`).
{
  const { analyzeRenamableProperties } = await import('../src/structural_rename.mjs');
  const code = [
    'const items = [{ t: "Satin", l: .94 }];',
    'function copy(b) { return { t: b.t, l: b.l }; }',
    'function render(e) { return "<dt>Surface</dt><dd>" + e.t + "</dd><span>" + e.l + "</span>"; }',
    'console.log(render(copy(items[0])));',
  ].join('\n');
  const analyzed = analyzeRenamableProperties(code);
  const floatPeer = analyzed.families.find((f) => f.key === 'l' && f.peer_family);
  assert.ok(floatPeer, `expected leading-dot float .94 to link peer_family: ${JSON.stringify(analyzed.families)}`);
  const surfaceFam = analyzed.families.find((f) => f.key === 't' && f.sample.includes('used:') && f.sample.includes('Surface'));
  assert.ok(surfaceFam, `expected UI-label usage snippet on property family t: ${JSON.stringify(analyzed.families)}`);
  console.log('PASS analyzeRenamableProperties attaches UI usage snippets and links leading-dot float peers');
}

// `looksMangledProp` never treats standard DOM/record key `id` as minified, and both `assessUnit` and `applyUnitRenameManifest` preserve readable top-level data globals.
{
  const { applyUnitRenameManifest, assessUnit, looksMangledProp } = await import('../src/structural_rename.mjs');
  assert.equal(looksMangledProp('id'), false, 'standard property `id` must never be treated as mangled');
  const orig = 'const puzzles = [{ id: "small-change", title: "Small Change" }];';
  const cand = 'const PUZZLES = [{ slug: "small-change", title: "Small Change" }];';
  const a = assessUnit(orig, cand, { allowTested: false });
  assert.equal(a.own_renames.puzzles, undefined, `assessUnit must preserve readable top-level data global puzzles: ${JSON.stringify(a.own_renames)}`);
  assert.equal(a.prop_proposals.id, undefined, `assessUnit must not propose renaming id: ${JSON.stringify(a.prop_proposals)}`);
  const dataUnit = 'const docket = { meetings: [{ id: "1", date: "2026-11-18" }] };';
  const m = applyUnitRenameManifest(dataUnit, { restored_name: 'meetingDocket', renames: { docket: 'd' }, prop_renames: {} });
  assert.equal(m.own_renames.docket, undefined, `applyUnitRenameManifest must preserve readable top-level data global docket: ${JSON.stringify(m.own_renames)}`);
  assert.equal(m.rejected_names?.docket?.reason, 'readable_data_global', `expected readable_data_global rejection: ${JSON.stringify(m.rejected_names)}`);
  console.log('PASS looksMangledProp skips `id` and both assessUnit & applyUnitRenameManifest preserve readable top-level data globals');
}

// Multi-declarator arrow-function assignment units (`r = x => ...`) populate `own_renames` in both manifest and rewrite modes.
{
  const { applyUnitRenameManifest, assessUnit, extractUnitIdentifiers, analyzeRenamableProperties } = await import('../src/structural_rename.mjs');
  const arrowUnit = 'r = t_FdPwz => {\n  return document.getElementById(t_FdPwz);\n}';
  const ids = extractUnitIdentifiers(arrowUnit);
  assert.equal(ids.own, 'r', `expected extractUnitIdentifiers.own=r, got ${ids.own}`);
  assert.ok(!ids.outer_refs.includes('r'), `own assignment target r must not be listed in outer_refs: ${JSON.stringify(ids.outer_refs)}`);
  const m = applyUnitRenameManifest(arrowUnit, { restored_name: 'getElement', renames: { t_FdPwz: 'elementId' } });
  assert.equal(m.own_renames.r, 'getElement', `manifest mode must populate own_renames.r: ${JSON.stringify(m)}`);
  const a = assessUnit(arrowUnit, 'getElement = elementId => {\n  return document.getElementById(elementId);\n}', { allowTested: false });
  assert.equal(a.own_renames.r, 'getElement', `rewrite mode must populate own_renames.r: ${JSON.stringify(a)}`);
  assert.equal(a.callee_proposals.r, undefined, `rewrite mode must not misclassify own assignment target as callee: ${JSON.stringify(a)}`);
  // Method/formatting clues (`toFixed`, `"+"+`) attach `// used:` usage snippets even without HTML tags.
  const recipeCode = [
    'const glazes = [{ p: [["Silica", 20]], h: [["Rutile", 3]] }];',
    'function show(e) { return [...e.p.map(([m, v]) => [m, v.toFixed(1)]), ...e.h.map(([m, v]) => [m, "+" + v.toFixed(1)])]; }',
    'console.log(show(glazes[0]));',
  ].join('\n');
  const props = analyzeRenamableProperties(recipeCode);
  assert.ok(props.families.find((f) => f.key === 'h' && f.sample.includes('used:') && f.sample.includes('toFixed')), `expected formatting usage snippet on h: ${JSON.stringify(props.families)}`);
  console.log('PASS assigned arrow-function units populate own_renames and method-clue property snippets attach');
}

// Canonicalized `propertyPairs` aligns Yoda-flipped property accesses (`1 === e.t` vs `incident.severity === 1`)
// and reverts the property key back to `t` so whole-file `renameAppProperties` never suffers split-brain renames.
{
  const { assessUnit } = await import('../src/structural_rename.mjs');
  const orig = 'function o(e) { const n = 1 === e.t ? 3 : 2 === e.t ? 1.8 : 1; return Number((n * (e.o / Math.max(1, e.i))).toFixed(1)); }';
  const cand = 'function computeRisk(incident) { const weight = incident.severity === 1 ? 3 : incident.severity === 2 ? 1.8 : 1; return Number((weight * (incident.elapsed / Math.max(1, incident.budget))).toFixed(1)); }';
  const a = assessUnit(orig, cand, { allowTested: true });
  assert.equal(a.tier, 'proven', `expected Yoda-flipped property rename to be proven, got ${a.tier}`);
  assert.equal(a.prop_proposals.t, 'severity', `expected prop_proposals.t=severity, got ${JSON.stringify(a.prop_proposals)}`);
  assert.ok(!a.code.includes('.severity'), `reverted unit code must not bake in un-unified .severity: ${a.code}`);
  // Soundness guard: a split-brain un-reverted novel property key (`severity` + `sev` for `t`) must NEVER pass differential `tested` verification.
  const brokenCand = 'function computeRisk(incident) { const weight = incident.severity === 1 ? 3 : incident.sev === 2 ? 1.8 : 1; return weight * 0 + (incident.elapsed / Math.max(1, incident.budget)) * 0; }';
  const b = assessUnit(orig, brokenCand, { allowTested: true });
  assert.notEqual(b.tier, 'tested', `soundness guard must never certify un-reverted property key via differential fuzzing: ${JSON.stringify(b)}`);
  console.log('PASS canonicalized propertyPairs handles Yoda-flipped properties and differential soundness guard blocks un-reverted keys');
}

// Vite/Rollup `_seedAnchors` never seeds mangled 1-2 char import keys (`import { t as W }`), emits chunk filename hints, and attaches 2-hop caller context.
{
  const { BundleContextEngine } = await import('../src/bundle_explorer.mjs');
  const viteChunk = [
    'import { t as W } from "./UserActivity-CXCs0aS1.js";',
    'import { useState as S } from "react";',
    'function leaf(a) { return a * 2; }',
    'function mid(x) { const lbl = "Invoice Total"; return leaf(x + 1); }',
    'export function renderCard(v) { const [s] = S(v); return W({ amount: mid(s) }); }',
  ].join('\n');
  const eng = new BundleContextEngine(viteChunk);
  assert.equal(eng.symbolTable.get('W'), null, 'must never seed mangled Rollup import key `t` for W');
  assert.equal(eng.symbolTable.get('S')?.restoredName, 'useState', 'must still seed readable import key `useState`');
  const renderUid = (eng.byName.get('renderCard') || [])[0];
  const rCtx = eng.buildRichUnitContext(renderUid);
  assert.ok(String(rCtx.enclosing_bindings?.W || '').includes('UserActivity'), `expected Vite chunk hint for W, got ${JSON.stringify(rCtx.enclosing_bindings)}`);
  const leafUid = (eng.byName.get('leaf') || [])[0];
  const lCtx = eng.buildRichUnitContext(leafUid);
  assert.ok(lCtx.caller_sites?.[0]?.caller_id, `expected caller_id on caller_sites: ${JSON.stringify(lCtx.caller_sites)}`);
  assert.ok(lCtx.caller_context_2hop?.length >= 1, `expected 2-hop caller context on leaf helper: ${JSON.stringify(lCtx.caller_context_2hop)}`);
  console.log('PASS Vite/Rollup _seedAnchors, chunk hints, and 2-hop caller context verified');
}

// v9: applyScopedRenames safely renames mangled ESM import local bindings (aliased & shorthand) while preserving imported keys.
{
  const { applyScopedRenames, checkWholeFile } = await import('../src/structural_rename.mjs');
  const orig = [
    'import { t as y, l } from "./PercentageChart-BpId3ijo.js";',
    'export function render(v) { return l("div", y(v)); }',
  ].join('\n');
  const r = applyScopedRenames(orig, [
    { key: 'imp|y', from: 'y', to: 'PercentageChart', rank: 1 },
    { key: 'imp|l', from: 'l', to: 'createVNode', rank: 2 },
  ]);
  assert.ok(r.ok, `expected applyScopedRenames ok: ${JSON.stringify(r)}`);
  assert.ok(r.code.includes('import { t as PercentageChart, l as createVNode } from "./PercentageChart-BpId3ijo.js"'), `unexpected import rewrite: ${r.code}`);
  assert.ok(r.code.includes('createVNode("div", PercentageChart(v))'), `expected renamed call sites: ${r.code}`);
  const chk = checkWholeFile(orig, r.code);
  assert.ok(chk.ok, `expected checkWholeFile ok after import local rename: ${JSON.stringify(chk)}`);
  console.log('PASS applyScopedRenames safely renames aliased & shorthand ESM import locals');
}

// v9: analyzeAppCrossFileGraph links Webpack 5 async chunks (`webpackChunk.push`) and BundleContextEngine detects framework/runtime hints.
{
  const { analyzeAppCrossFileGraph } = await import('../src/structural_rename.mjs');
  const { BundleContextEngine, detectWebpackRuntimeRole } = await import('../src/bundle_explorer.mjs');
  const entry = '(()=>{var e={564(e,t,o){var c=o(1);function render(){return c.a(42)}window.go=render}};const t={};function o(s){const n=t[s];if(void 0!==n)return n.exports;const r=t[s]={exports:{}};return e[s](r,r.exports,o),r.exports}o(564)})();';
  const shared = '(self.webpackChunk=self.webpackChunk||[]).push([[80],{1(t,o,e){function doubleVal(x){return x*2}e.d(o,{a:()=>doubleVal})}}]);';
  const graph = analyzeAppCrossFileGraph([
    { path: 'entry.js', code: entry, editable: true },
    { path: 'shared.js', code: shared, editable: true },
  ]);
  assert.ok(graph.es_links.some((lk) => lk.consumer_file === 0 && lk.provider_file === 1 && lk.provider_local === 'doubleVal'), `expected webpack chunk link: ${JSON.stringify(graph.es_links)}`);
  assert.ok(graph.cross_file_callers[1]?.doubleVal?.length >= 1, `expected cross-file caller snippet into webpack chunk: ${JSON.stringify(graph.cross_file_callers)}`);
  assert.deepEqual(graph.file_waves, [[0], [1]], `expected consumer-first wave [[0],[1]], got ${JSON.stringify(graph.file_waves)}`);
  assert.ok(detectWebpackRuntimeRole('function o(s){const n=t[s];if(void 0!==n)return n.exports;const r=t[s]={exports:{}};return e[s](r,r.exports,o),r.exports}')?.startsWith('webpack_require'));
  const vueEng = new BundleContextEngine('import { t as y } from "./PercentageChart-BpId3ijo.js"; import { a, b } from "./_plugin-vue_export-helper-abc123.js"; export const comp = { mixins: [y], render() { return (a(), b("div", null, "hi")); } };');
  assert.ok(vueEng.getMangledImports().some((m) => m.local === 'y' && m.clean_stem === 'PercentageChart' && m.single_from_chunk), `expected mangled import stem: ${JSON.stringify(vueEng.getMangledImports())}`);
  assert.ok(vueEng.detectFrameworkHints().some((h) => h.includes('Vue 3')), `expected Vue 3 framework hint: ${JSON.stringify(vueEng.detectFrameworkHints())}`);
  console.log('PASS Webpack 5 async chunk linking, mangled import metadata, and Vue 3/Webpack hints verified');
}

// v10: unit-precise Webpack 5 cross-file graph (disambiguating colliding module locals + provider previews),
// decomposed oversized `new class` methods, and sound omitted-argument WeakMap private-field value flow.
{
  const { analyzeAppCrossFileGraph, analyzeRenamableProperties, extractUnitIdentifiers, applyUnitRenameManifest } = await import('../src/structural_rename.mjs');
  const { BundleContextEngine } = await import('../src/bundle_explorer.mjs');

  // 1) Colliding `s`/`n` across two Webpack 5 modules in shared-chunk.js map cleanly to distinct `provider_unit_id`s.
  const entry = '(()=>{var e={564(e,t,o){var c=o(1),s=o(632);function render(){const a=c.b(1,2);return s.b(a)}window.go=render}};const t={};function o(r){const n=t[r];if(void 0!==n)return n.exports;const i=t[r]={exports:{}};return e[r](i,i.exports,o),i.exports}o(564)})();';
  const shared = '(self.webpackChunk=self.webpackChunk||[]).push([[80],{1(t,o,e){function s(a,b){return{orderedIds:[a,b],hasCycle:!1}}function n(a){return a+1}e.d(o,{a:()=>n,b:()=>s})},632(t,o,e){function s(a){return a*2}function n(a){return`<svg>${a}</svg>`}e.d(o,{a:()=>s,b:()=>n})}}]);';
  const sharedEng = new BundleContextEngine({ 'shared.js': shared });
  const sharedSpans = Object.fromEntries([...sharedEng.units.values()].map((u) => [u.id, { id: u.id, name: u.name, start: u.start, end: u.end, scope: u.scopeKey, code: u.code }]));
  const graph = analyzeAppCrossFileGraph(
    [{ path: 'entry.js', code: entry, editable: true }, { path: 'shared.js', code: shared, editable: true }],
    '',
    [{}, sharedSpans],
  );
  const linkMod1B = graph.es_links.find((lk) => lk.webpack_mod_id === '1' && lk.exported === 'b');
  const linkMod632B = graph.es_links.find((lk) => lk.webpack_mod_id === '632' && lk.exported === 'b');
  assert.ok(linkMod1B?.provider_unit_id && linkMod632B?.provider_unit_id && linkMod1B.provider_unit_id !== linkMod632B.provider_unit_id, 'expected distinct provider_unit_id per webpack module');
  assert.ok(graph.cross_file_callers_by_uid[1]?.[linkMod1B.provider_unit_id]?.some((x) => x.imported_as === 'c.b'), 'expected mod 1::s caller c.b isolated');
  assert.ok(!graph.cross_file_callers_by_uid[1]?.[linkMod1B.provider_unit_id]?.some((x) => x.imported_as === 's.b'), 'mod 632 caller must not leak into mod 1::s');
  assert.ok(graph.provider_previews_by_file[0]?.['c.b']?.return_keys?.includes('orderedIds'), `expected provider return_keys preview: ${JSON.stringify(graph.provider_previews_by_file[0])}`);
  assert.ok(graph.provider_previews_by_file[0]?.c?.kind === 'webpack_module_namespace', 'expected webpack module namespace preview for c');

  // 2) Oversized `var l = new class { ... }` decomposes into wrapped ClassMethod units with synthetic shell ignored.
  const pad = '/* ' + 'x'.repeat(1600) + ' */';
  const singleton = `var l = new class { async load(e){${pad}const t=e+1;return t} save(a){${pad}const b=a*2;return b} };`;
  const sEng = new BundleContextEngine({ 'dev.js': singleton });
  const methods = [...sEng.units.values()].filter((u) => u.kind === 'ClassMethod');
  assert.equal(methods.length, 2, `expected 2 decomposed ClassMethod units, got ${methods.length}`);
  const mIds = extractUnitIdentifiers(methods[0].code);
  assert.equal(mIds.own, null, 'synthetic wrapper class must not become own binding');
  assert.deepEqual(mIds.ordered_bindings.map((b) => b.id), ['e', 't']);
  const mApplied = applyUnitRenameManifest(methods[0].code, { renames: { e: 'itemId', t: 'nextId' } });
  assert.equal(mApplied.tier, 'proven');
  assert.ok(mApplied.code.includes('itemId') && mApplied.code.includes('nextId'));

  // 3) Omitted optional argument in esbuild/TS private-field WeakMap helper does not falsely escape `this`.
  const tsPriv = '(()=>{var g=(a,b,c)=>c?c.call(a):b.get(a),s=(a,b,c,e)=>{e?e.call(a,c):b.set(a,c);return c};var m=new WeakMap;var C=class{constructor(x){m.set(this,x)}r(){return{A:g(this,m),B:1}}};var inst=new C(42);console.log(inst.r().A,inst.r().B)})();';
  const propRes = analyzeRenamableProperties(tsPriv);
  const propKeys = new Set((propRes.families || []).map((f) => f.key));
  assert.ok(propKeys.has('A') && propKeys.has('B') && propKeys.has('r'), `expected all private-field class properties unlocked, got ${[...propKeys]}`);
  console.log('PASS v10 unit-precise multi-file graph, decomposed ClassMethod units, and WeakMap private-field value flow verified');
}

// v12: Webpack 5 AST runtime recognizer, esbuild helper params, disjoint property naming, and Vue 3/SolidJS idioms.
{
  const { BundleContextEngine } = await import('../src/bundle_explorer.mjs');
  const { identifyWebpack5Runtime, identifyCompilerHelper } = await import('../src/deterministic_lifter.mjs');
  const { analyzeRenamableProperties, renameFileProperties, extractUnitIdentifiers } = await import('../src/structural_rename.mjs');

  const wpCode = `(() => {
    var e = { 564(e, t, n) { return n(1); } };
    const t = {};
    function n(o) {
      const a = t[o];
      if (undefined !== a) return a.exports;
      const c = t[o] = { exports: {} };
      e[o](c, c.exports, n);
      return c.exports;
    }
    n.d = (e, t) => { for (var o in t) n.o(t, o) && !n.o(e, o) && Object.defineProperty(e, o, { enumerable: true, get: t[o] }); };
    n.o = (e, t) => Object.prototype.hasOwnProperty.call(e, t);
    (() => {
      const e = { 792: 0 };
      n.O.j = t => 0 === e[t];
      const o = Array.isArray(self.webpackChunk) ? self.webpackChunk : self.webpackChunk = [];
      return o;
    })();
    let o = n.O(undefined, [80], () => n(564));
    return o;
  })();`;
  const wpDet = identifyWebpack5Runtime(wpCode);
  const wpTargets = new Set(wpDet.runtimeRenames.map((r) => r.to));
  for (const want of ['__webpack_modules__', '__webpack_module_cache__', '__webpack_require__', 'moduleId', 'cachedModule', 'module', 'exports', 'definition', 'key', 'obj', 'prop', 'installedChunks', 'chunkId', 'chunkLoadingGlobal', '__webpack_exports__']) {
    assert.ok(wpTargets.has(want), `expected Webpack 5 runtime target ${want}, got ${[...wpTargets]}`);
  }
  const wpApplied = applyScopedRenames(wpCode, wpDet.runtimeRenames.map((r, i) => ({ key: `wp|${i}`, from: r.from, to: r.to, pos: r.pos, rank: 3 })));
  assert.ok(wpApplied.ok && wpApplied.code.includes('function __webpack_require__(moduleId)') && wpApplied.code.includes('__webpack_modules__'), 'expected pos-anchored Webpack 5 renames applied cleanly');

  const esbHelper = 'p = (t, e, a) => (l(t, e, "read from private field"), a ? a.call(t) : e.get(t))';
  const h = identifyCompilerHelper(esbHelper);
  assert.equal(h?.name, '__privateGet');
  assert.deepEqual(h?.params, ['obj', 'member', 'getter']);
  const hIds = extractUnitIdentifiers(esbHelper);
  assert.deepEqual(hIds.params, ['t', 'e', 'a']);

  // Disjoint object families can share a semantic property name (`total`), unrelated string literals
  // do NOT block valid property renames, while existing properties on the same component DO block and fall back.
  const propCode = '(()=>{const a={x:10,y:20,takenKey:1};const b={z:30,onlyOnB:2};const tag="unrelatedLabel";console.log(a.x+a.y+a.takenKey+b.z+b.onlyOnB,tag);})();';
  const propInfo = analyzeRenamableProperties(propCode);
  assert.ok(propInfo.takenNames.includes('takenKey'), 'expected takenNames to include existing property on renamable component');
  assert.ok(!propInfo.takenNames.includes('unrelatedLabel'), 'unrelated string literal must NOT pollute takenNames');
  const propOut = renameFileProperties(propCode, [
    { from: 'x', to: 'onlyOnB', rank: 3 }, // exists on disjoint component b -> ALLOWED on a!
    { from: 'z', to: 'unrelatedLabel', rank: 3 }, // unrelated string literal -> ALLOWED on b!
    { from: 'y', to: 'takenKey', rank: 3 }, // exists on SAME component a -> BLOCKED, falls back!
    { from: 'y', to: 'secondaryVal', rank: 2 },
  ]);
  assert.equal(propOut.applied.x, 'onlyOnB', 'disjoint component existing prop must not block rename');
  assert.equal(propOut.applied.z, 'unrelatedLabel', 'unrelated string literal must not block rename');
  assert.equal(propOut.applied.y, 'secondaryVal', 'same-component existing prop must block and fall back');

  // Vue 3 Pass-2 idiom inference
  const vueBundle = `import { o as c, b as a, e as l, t as r, l as s, n as u, m as i } from "./vue.js";
    export function render(ctx) {
      return (c(), a("div", { class: u([{ active: ctx.on }, "box"]) }, [
        l("span", null, r(ctx.label)),
        ctx.show ? s(ctx.items, (it) => (c(), a("li", { key: it.id }, r(it.name)))) : i("", true)
      ]));
    }`;
  const vEng = new BundleContextEngine({ 'App.js': vueBundle });
  const vHints = Object.fromEntries(vEng.getMangledImports().map((m) => [m.local, m.idiom_hint]));
  assert.equal(vHints.c, '_openBlock');
  assert.equal(vHints.a, '_createElementBlock');
  assert.equal(vHints.l, '_createElementVNode');
  assert.equal(vHints.r, '_toDisplayString');
  assert.equal(vHints.s, '_renderList');
  assert.equal(vHints.u, '_normalizeClass');
  assert.equal(vHints.i, '_createCommentVNode');
  console.log('PASS v12 Webpack 5 runtime recognizer, esbuild helper params, disjoint property naming, and Vue 3/SolidJS idioms verified');
}

// Guardrail: never invent speculative semantic names/units for unused parameters with no body or call-site evidence.
{
  const { extractUnitIdentifiers, applyUnitRenameManifest } = await import('../src/structural_rename.mjs');
  const origRate = 'function e(i, n) { return i + " requests left"; }';
  const ids = extractUnitIdentifiers(origRate);
  const nBinding = ids.ordered_bindings.find((b) => b.id === 'n');
  const iBinding = ids.ordered_bindings.find((b) => b.id === 'i');
  assert.equal(nBinding?.unused, true, 'unused param n should be tagged unused: true');
  assert.ok(!iBinding?.unused, 'used param i should not be tagged unused');

  const candRate = 'function formatRateLimitStatus(remaining, windowMinutes) { return remaining + " requests left"; }';
  const blocked = assessUnit(origRate, candRate, { allowUnusedParamRenames: false });
  assert.equal(blocked.tier, 'proven');
  assert.match(blocked.code, /\(remaining,\s*n\)/, `expected unused param reverted to n, got: ${blocked.code}`);
  assert.equal(blocked.local_renames.i, 'remaining');
  assert.equal(blocked.local_renames.n, undefined);
  assert.equal(blocked.rejected_names.n?.reason, 'unused_param_no_evidence');

  const allowedWithCallers = assessUnit(origRate, candRate, { allowUnusedParamRenames: true });
  assert.match(allowedWithCallers.code, /\(remaining,\s*windowMinutes\)/, 'caller-evidenced mode should allow unused param rename');

  const origCat = 'function e(i, n) { return i.slice(); }';
  const mBlocked = applyUnitRenameManifest(
    origCat,
    { restored_name: 'filterCatalogItems', renames: { i: 'items', n: 'query' } },
    { allowUnusedParamRenames: false },
  );
  assert.equal(mBlocked.tier, 'proven');
  assert.match(mBlocked.code, /\(items,\s*n\)/, `manifest should refuse speculative unused param rename, got: ${mBlocked.code}`);
  assert.equal(mBlocked.rejected_names.n?.reason, 'unused_param_no_evidence');

  const mNeutral = applyUnitRenameManifest(
    origCat,
    { restored_name: 'filterCatalogItems', renames: { i: 'items', n: '_unusedParam2' } },
    { allowUnusedParamRenames: false },
  );
  assert.match(mNeutral.code, /\(items,\s*_unusedParam2\)/, 'neutral placeholder should remain allowed');

  const origDefault = 'function e(i, n = 0) { return i; }';
  const mDefault = applyUnitRenameManifest(
    origDefault,
    { restored_name: 'f', renames: { i: 'items', n: 'offset' } },
    { allowUnusedParamRenames: false },
  );
  assert.match(mDefault.code, /\(items,\s*offset = 0\)/, 'param with default value has type/semantic clue and may be renamed');

  // Enclosing-scope shadowing safety: if an inner function references an outer param renamed to `n`,
  // reverting the inner unused param must pick a neutral non-shadowing name instead of capturing outer `n`.
  const origNested = 'function e(a) { return function(i, n) { return i + a; }; }';
  const candNested = 'function makeAdder(n) { return function(item, bogusUnit) { return item + n; }; }';
  const blockedNested = assessUnit(origNested, candNested, { allowUnusedParamRenames: false });
  assert.equal(blockedNested.tier, 'proven');
  assert.match(blockedNested.code, /\(item,\s*_unusedParam2\)/, `expected non-shadowing neutral fallback, got: ${blockedNested.code}`);
  assert.equal(blockedNested.rejected_names.n?.reason, 'unused_param_no_evidence');

  // Outer unused `n` + inner used `n`: ordered_bindings must NOT suppress `n` as unused.
  const origMixedN = 'function e(i, n) { return [i].map((n) => n * 2); }';
  const mixedIds = extractUnitIdentifiers(origMixedN);
  const mixedN = mixedIds.ordered_bindings.find((b) => b.id === 'n');
  assert.ok(mixedN && !mixedN.unused, 'shared name with a used inner binding must not stay tagged unused');

  // If the only salvaged rename in names_only was a speculative unused param, downgrade back to original.
  const origBroken = 'function e(i, n) { return i + 1; }';
  const candBroken = 'function e(i, bogusUnit) { return i + 2; }';
  const downgraded = assessUnit(origBroken, candBroken, { allowTested: false, allowUnusedParamRenames: false });
  assert.equal(downgraded.tier, 'original', `expected downgrade to original, got: ${downgraded.tier}`);
  assert.equal(Object.keys(downgraded.local_renames).length, 0);
  console.log('PASS unused-parameter no-evidence guardrail verified for assessUnit, manifest, and extractUnitIdentifiers');
}

// Soundness regression (b2-synth-sequencer--multi_chunk_webpack5):
// 1. Differential `tested` tier must NEVER certify a rewrite that collapses an inner callback IIFE
//    into a newly self-recursive call (`s` -> `midiToFreq` calling `midiToFreq(rootMidi + interval)`)
//    or alters a callback passed to a stub (`(n[e_1] || n.Dorian).map(...)`).
// 2. Shadowed Webpack 5 chunk loader `const t = (t, o) => { ... t && t(o) ... }` preserves exact
//    alpha-equivalence under manifest/scoped renames and rejects un-shadowed self-recursion.
{
  const { assessUnit, applyScopedRenames, applyUnitRenameManifest, checkWholeFile } = await import('../src/structural_rename.mjs');

  const sOrig = [
    'function s(t_2, e_1) {',
    '  return (n[e_1] || n.Dorian).map(e_2 => function (t_3, e_3 = 440) {',
    '    return Number((e_3 * Math.pow(2, (t_3 - 69) / 12)).toFixed(2));',
    '  }(t_2 + e_2));',
    '}',
  ].join('\n');
  const sRecursiveCand = [
    'function midiToFreq(rootMidi, scaleName) {',
    '  return (SCALE_INTERVALS[scaleName] || SCALE_INTERVALS.Dorian).map(interval => midiToFreq(rootMidi + interval));',
    '}',
  ].join('\n');
  const resRec = assessUnit(sOrig, sRecursiveCand, { allowTested: true });
  assert.notEqual(resRec.tier, 'tested', `must never certify newly self-recursive rewrite via tested tier: ${JSON.stringify(resRec)}`);
  assert.equal(resRec.tier, 'names_only');
  assert.ok(!/=>\s*s\s*\(/.test(resRec.code), `fallback code must keep original non-recursive body: ${resRec.code}`);
  assert.ok(resRec.issues.some((i) => /self-recursive/i.test(i.message)), `expected self-recursion diagnostic: ${JSON.stringify(resRec.issues)}`);

  // Even behind an unexercised rare branch, newly introduced self-recursion is blocked statically.
  const rareOrig = 'function f(x) { if (x === 999999) return helper(x); return x + 1; }';
  const rareRec = 'function step(n) { if (n === 999999) return step(n); return n + 1; }';
  const resRare = assessUnit(rareOrig, rareRec, { allowTested: true });
  assert.notEqual(resRare.tier, 'tested', `static self-recursion guard must block rare-branch recursion: ${JSON.stringify(resRare)}`);

  // Non-recursive broken callback math inside stub `.map(...)` is caught by callback probing.
  const sBadMathCand = 'function buildScaleFrequencies(rootMidi, scaleName) { return (SCALE_INTERVALS[scaleName] || SCALE_INTERVALS.Dorian).map(interval => rootMidi + interval); }';
  const resBadMath = assessUnit(sOrig, sBadMathCand, { allowTested: true });
  assert.notEqual(resBadMath.tier, 'tested', `broken callback inside stub.map must fail tested tier: ${JSON.stringify(resBadMath)}`);
  // Only the sandbox can produce that counterexample; without it the unit just stays untested.
  if (/sandbox_unavailable/.test(String(resBadMath.counterexample?.message || ''))) {
    console.log('SKIP callback counterexample: no Bubblewrap');
  } else {
    assert.match(String(resBadMath.counterexample?.message || ''), /Callback behaviour differed/i);
  }

  // Shadowed Webpack 5 chunk loader `const t = (t, o) => { ... t && t(o) ... }`:
  const chunkLoader = [
    '(() => {',
    '  const e = { 792: 0 };',
    '  const t = (t, o) => {',
    '    let [a, c, i] = o;',
    '    for (t && t(o); a.length > 0; ) break;',
    '    return i;',
    '  };',
    '  const o = self.webpackChunk = self.webpackChunk || [];',
    '  o.forEach(t.bind(null, 0));',
    '  o.push = t.bind(null, o.push.bind(o));',
    '})();',
  ].join('\n');
  const posOuter = chunkLoader.indexOf('const t') + 6;
  const posInner = chunkLoader.indexOf('(t, o)') + 1;
  const rScoped = applyScopedRenames(chunkLoader, [
    { key: 'outer_t', from: 't', to: 'webpackJsonpCallback', pos: posOuter },
    { key: 'inner_t', from: 't', to: 'parentChunkLoadingFunction', pos: posInner },
  ]);
  assert.equal(rScoped.ok, true);
  assert.equal(checkWholeFile(chunkLoader, rScoped.code).ok, true);
  assert.match(rScoped.code, /const webpackJsonpCallback = \(parentChunkLoadingFunction, o\) =>/);
  assert.match(rScoped.code, /parentChunkLoadingFunction && parentChunkLoadingFunction\(o\)/);

  const unitLoader = 't = (t, o) => { let [a, c, i] = o; for (t && t(o); a.length > 0; ) break; return i; }';
  const mLoader = applyUnitRenameManifest(unitLoader, {
    restored_name: 'webpackJsonpCallback',
    renames: { t: 'parentChunkLoadingFunction', o: 'data' },
  });
  assert.equal(mLoader.tier, 'proven');
  assert.equal(mLoader.own_renames.t, 'webpackJsonpCallback');
  assert.match(mLoader.code, /parentChunkLoadingFunction && parentChunkLoadingFunction\(data\)/);

  console.log('PASS b2-synth-sequencer soundness regressions (callback probing, self-recursion guard, shadowed webpack5 chunk loader)');
}

{
  // `let`/`const` where the change can be seen (a variable other units share) keep the original kind.
  const shared = assessUnit('var a=0;function b(){return a++}', 'let count=0;function next(){return count++}');
  assert.equal(shared.tier, 'proven', JSON.stringify(shared.issues));
  assert.match(shared.code, /^var a\b/m);

  // Every name of a renamed `export` declaration stays exported.
  const multi = applyScopedRenames('export const a=1,b=2;', [{ key: 'a', from: 'a', to: 'first' }]);
  assert.match(multi.code, /export \{ first as a, b \}/);
  assert.equal(checkWholeFile('export const a=1,b=2;', multi.code).ok, true);

  // Sloppy-mode aliases are left alone, so the file's other renames still pass the check.
  for (const code of [
    '(function(){var z=1;var a=1;{function a(){}}console.log(typeof a,z)})()',
    '(function(){var z=1;try{throw 1}catch(a){var a=5}console.log(a,z)})()',
    '(function(o){var z=1;var a=2;with(o){console.log(a)}console.log(z)})({a:3})',
  ]) {
    const at = (name) => ({ key: name, from: name, to: name === 'z' ? 'total' : 'other', pos: code.indexOf(`var ${name}`) + 4 });
    const r = applyScopedRenames(code, [at('a'), at('z')]);
    assert.equal(r.skipped.a, 'sloppy_mode_alias', code);
    assert.equal(r.applied.z, 'total', code);
    assert.equal(checkWholeFile(code, r.code).ok, true, r.code);
  }
  // Nor does another variable take the name of a block function.
  const taken = applyScopedRenames('(function(){var q=1;{function x(){}}return q})()', [{ key: 'q', from: 'q', to: 'x', pos: 16 }]);
  assert.equal(taken.applied.q, 'x2');
  console.log('PASS declaration kinds, exports and sloppy-mode aliases');
}

{
  // Many functions in one scope: an anchored proposal finds its own function's local, and names stay unique.
  let code = '';
  const proposals = [];
  for (let i = 0; i < 1500; i++) {
    const anchor = code.length;
    code += `function f${i}(a){return a+${i}}`;
    proposals.push({ key: `f${i}`, from: `f${i}`, to: 'shared' }, { key: `a${i}`, from: 'a', to: `value${i}`, anchor: anchor + 10 + String(i).length });
  }
  const r = applyScopedRenames(code, proposals);
  assert.match(r.code, /^function shared\(value0\)\{return value0\+0\}function shared2\(value1\)\{return value1\+1\}/);
  assert.match(r.code, /function shared1500\(value1499\)\{return value1499\+1499\}$/);
  console.log('PASS renames across many sibling scopes');
}

// Upgrade 1: Scope-safe trailing-digit de-duplication pass (`deduplicateDisjointNumericSuffixes`)
{
  const { deduplicateDisjointNumericSuffixes, checkWholeFile } = await import('../src/structural_rename.mjs');
  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');

  // (a) Disjoint sibling arrow & block scopes (`item2` -> `item`, `item_3` -> `item`, shorthand preserved)
  const disjointCode = [
    'function summarize(listA, listB) {',
    '  const a = listA.map((item) => item.id);',
    '  const b = listB.map((item2) => ({ item2, len: item2.name.length }));',
    '  { const item_3 = listA[0]; console.log(item_3); }',
    '  return [a, b];',
    '}',
  ].join('\n');
  const rDisjoint = deduplicateDisjointNumericSuffixes(disjointCode);
  assert.equal(rDisjoint.ok, true);
  assert.equal(rDisjoint.applied.length, 2);
  assert.match(rDisjoint.code, /listB\.map\(\(item\) => \(\{ item2: item, len: item\.name\.length \}\)\)/);
  assert.match(rDisjoint.code, /\{ const item = listA\[0\]; console\.log\(item\); \}/);
  assert.equal(checkWholeFile(disjointCode, rDisjoint.code).ok, true);

  // (b) Blocked outer-scope reference (`week2` kept when outer `week` is referenced inside scope or nested closure)
  const outerRefCode = [
    'function compareWeeks(week, weeks) {',
    '  const a = weeks.map((week2) => week2 - week);',
    '  const b = weeks.map((week3) => () => week + week3);',
    '  return [a, b];',
    '}',
  ].join('\n');
  const rOuter = deduplicateDisjointNumericSuffixes(outerRefCode);
  assert.equal(rOuter.ok, true);
  assert.equal(rOuter.applied.length, 0);
  assert.equal(rOuter.code, outerRefCode);

  // (c) Blocked inner shadow capture (`item2` referenced inside descendant scope that binds `item`)
  const innerShadowCode = [
    'function combine(rows) {',
    '  return rows.map((item2) => rows.map((item) => item + item2));',
    '}',
  ].join('\n');
  const rShadow = deduplicateDisjointNumericSuffixes(innerShadowCode);
  assert.equal(rShadow.ok, true);
  assert.equal(rShadow.applied.length, 0);
  assert.equal(rShadow.code, innerShadowCode);

  // (d) Preserved non-duplicate numbered names (`vec2`, `sha256`, `base64`, `html5`) & original-digit provenance
  const numberedCode = [
    'function hashPoint(vec2, sha256, base64, html5) {',
    '  return vec2.x + sha256.length + base64.length + html5.length;',
    '}',
  ].join('\n');
  const rNum = deduplicateDisjointNumericSuffixes(numberedCode);
  assert.equal(rNum.ok, true);
  assert.equal(rNum.applied.length, 0);
  assert.equal(rNum.code, numberedCode);

  // When original code already ended in that digit (`vec2` or `x2`), keep it even if `<base>` exists elsewhere
  const origHadDigit = 'function f(a, b) { const x = a.map((t) => t + 1); const y = b.map((t2) => t2 + 2); return [x, y]; }';
  const recFromDigit = 'function f(a, b) { const x = a.map((item) => item + 1); const y = b.map((item2) => item2 + 2); return [x, y]; }';
  const rOrigDigit = deduplicateDisjointNumericSuffixes(recFromDigit, { origCode: origHadDigit });
  assert.equal(rOrigDigit.ok, true);
  assert.equal(rOrigDigit.applied.length, 0);
  assert.equal(rOrigDigit.code, recFromDigit);

  // End-to-end via shared Node AST RPC daemon (`structural-assemble`)
  const shippedDup = 'function f(a,b){return a.map(t=>t.k).concat(b.map(e=>e.k))}console.log(f([{k:1}],[{k:2}]));';
  const prepDup = await dispatch('structural-prepare', { code: shippedDup, filename: 'dup.js' });
  const uid = Object.keys(prepDup.unit_spans).find((k) => k.includes('::f@'));
  const asmDup = await dispatch('structural-assemble', {
    shipped: shippedDup,
    lifted_code: prepDup.lifted_code,
    filename: 'dup.js',
    modules: prepDup.modules,
    unit_spans: prepDup.unit_spans,
    unit_results: {
      [uid]: {
        code: 'function f(listA, listB) { return listA.map((item) => item.k).concat(listB.map((item2) => item2.k)); }',
        verified_code: 'function f(listA, listB) { return listA.map((item) => item.k).concat(listB.map((item2) => item2.k)); }',
      },
    },
    property_renames: [{ from: 'k', to: 'score', rank: 3, unit: uid }],
  });
  assert.equal(asmDup.ok, true);
  assert.doesNotMatch(asmDup.code, /\bitem2\b/, `expected item2 deduplicated in assembled code: ${asmDup.code}`);
  assert.match(asmDup.code, /item\.score/, `expected property rename aligned after dedup: ${asmDup.code}`);
  console.log('PASS Upgrade 1: deduplicateDisjointNumericSuffixes (scope-safe + AST RPC daemon)');
}

// Upgrade 2.2: Safe property `name_in_use` suffix fallback (`${to}_`, `${to}_2`, ...)
{
  const { renameFileProperties, checkWholeFile } = await import('../src/structural_rename.mjs');

  // Safe property whose only vote collides with an existing property on the SAME component falls back to `${to}_` (and `${to}_2`)
  const collideCode = '(()=>{const a={x:1,y:2,status:1,status_:2};console.log(a.x+a.y+a.status+a.status_);})();';
  const rFallback = renameFileProperties(collideCode, [
    { from: 'x', to: 'status', rank: 3 },
    { from: 'y', to: 'status', rank: 3 },
  ]);
  assert.equal(rFallback.applied.x, 'status_2', `expected x -> status_2 (skipping same-component status and status_), got ${JSON.stringify(rFallback.applied)}`);
  assert.equal(rFallback.applied.y, 'status_3', `expected y -> status_3 (avoiding overlap with x), got ${JSON.stringify(rFallback.applied)}`);
  assert.match(rFallback.code, /a\.status_2\+a\.status_3/);

  // Single collision on the same component uses `${to}_`
  const singleCollide = '(()=>{const a={x:1,total:2};console.log(a.x,a.total);})();';
  const rSingle = renameFileProperties(singleCollide, [{ from: 'x', to: 'total', rank: 3 }]);
  assert.equal(rSingle.applied.x, 'total_');
  assert.match(rSingle.code, /a\.total_/);

  // Unsafe (escaped) property MUST NEVER fall back to `${to}_` even when its vote collides on the same object
  const escapedCollide = '(()=>{const a={x:1,total:2};send(a);console.log(a.x,a.total);})();';
  const rEsc = renameFileProperties(escapedCollide, [{ from: 'x', to: 'total', rank: 3 }]);
  assert.deepEqual(rEsc.applied, {});
  assert.equal(rEsc.skipped.x, 'object_escapes');
  assert.equal(rEsc.code, escapedCollide);
  console.log('PASS Upgrade 2.2: safe property name_in_use suffix fallback (soundly blocked on escaped objects)');
}

// Harness-4 (Upgrade 4.1): `applyUnitRenameManifest` targets program `top_binding`s before shadowed inner callback params
// in multi-declaration and non-function top-level units, ignores synthetic `__top_*`/`__entry__` restored_name echoes,
// and still preserves parameter renames on single-binding function units (`function e(e, t)`).
{
  const { applyUnitRenameManifest } = await import('../src/structural_rename.mjs');

  // 1. Multi-declaration `__top_*` chunk where nested `.map((e, t) => ...)` shadows top-level `const e, t, n`.
  const multiTop = [
    'const e = ["Mon", "Tue"];',
    'const t = ["Rider", "Sorter"];',
    'const n = [[0, 1]];',
    'const i = n.map((e, t) => ({ day: e, idx: t }));',
  ].join('\n');
  const mMulti = applyUnitRenameManifest(multiTop, {
    restored_name: '__top_0',
    renames: { e: 'DAYS', t: 'ROLES', n: 'RAW_SHIFTS', i: 'SHIFTS' },
  });
  assert.equal(mMulti.own_renames.e, 'DAYS', `top_binding e must map to own_renames, got ${JSON.stringify(mMulti)}`);
  assert.equal(mMulti.own_renames.t, 'ROLES');
  assert.equal(mMulti.own_renames.n, 'RAW_SHIFTS');
  assert.equal(mMulti.own_renames.i, 'SHIFTS');
  assert.equal(mMulti.local_renames.e, undefined, 'top_binding rename must never hijack shadowed inner callback param e');
  assert.equal(mMulti.local_renames.t, undefined, 'top_binding rename must never hijack shadowed inner callback param t');
  assert.match(mMulti.code, /n\.map\(\(e, t\) =>/, 'shadowed inner callback params must stay untouched when manifest targets top_bindings');

  // 2. Single-declaration non-function top-level chunk echoing synthetic `restored_name: "__top_1"` must NOT rename `const i` to `__top_1`.
  const singleTop = 'const i = n.map((e, t) => ({ idx: t, val: e }));';
  const mEcho = applyUnitRenameManifest(singleTop, {
    restored_name: '__top_1',
    renames: { e: 'item', t: 'index' },
  });
  assert.equal(mEcho.own_renames.i, undefined, `must not apply synthetic __top_1 as own_renames.i: ${JSON.stringify(mEcho.own_renames)}`);
  assert.equal(mEcho.local_renames.e, 'item');
  assert.equal(mEcho.local_renames.t, 'index');

  // 3. Single-declaration non-function top-level chunk where inner callback shadows declarator `i`.
  const singleShadow = 'const i = n.map((i) => i + 1);';
  const mSingleShadow = applyUnitRenameManifest(singleShadow, {
    restored_name: '__top_1',
    renames: { i: 'doubled' },
  });
  assert.equal(mSingleShadow.own_renames.i, 'doubled', `expected own_renames.i=doubled: ${JSON.stringify(mSingleShadow)}`);
  assert.equal(mSingleShadow.local_renames.i, undefined, 'must not hijack shadowed inner param i');

  // 4. Single-binding function unit `function e(e, t)` MUST still map `restored_name` -> own_renames.e and `renames.e` -> param `e`.
  const singleFn = 'function e(e, t) { return e + t; }';
  const mFn = applyUnitRenameManifest(singleFn, {
    restored_name: 'addNumbers',
    renames: { e: 'left', t: 'right' },
  });
  assert.equal(mFn.own_renames.e, 'addNumbers');
  assert.equal(mFn.local_renames.e, 'left');
  assert.equal(mFn.local_renames.t, 'right');
  assert.match(mFn.code, /function e\(left, right\)/);
  console.log('PASS Harness-4 Upgrade 4.1: top_binding priority & synthetic restored_name guard in applyUnitRenameManifest');
}

// Harness-5:
// 1. Plain-object PROTO_AND_RUNTIME_PROPS split (`name`, `size`, `default`, `values`, `entries`, `filter`, `keys`, `match`, `length`)
//    + `${to}_` fallback for hazard-blocked targets on non-plain objects or OBJECT_PROTO_HAZARD_PROPS (`toString`, `then`, `constructor`).
// 2. Webpack 5 runtime helper site emission (`n.d`, `n.o`, `n.m = e`, `n.O`) does not poison disjoint module exports `d`, `o`, `m`, `O`.
{
  const { renameFileProperties, renameAppProperties, assessUnit, looksMangledProp } = await import('../src/structural_rename.mjs');
  const { checkJsFormalEquivalence } = await import('../src/formal_equivalence_checker.mjs');

  // Source filtering MUST still reject readable built-in/runtime property names.
  for (const builtin of ['name', 'size', 'map', 'filter', 'keys', 'values', 'entries', 'default', 'length', 'toString']) {
    assert.equal(looksMangledProp(builtin), false, `looksMangledProp(${builtin}) must stay false`);
  }

  // Plain-object literal families permit `name`, `size`, `default`, `values`, `entries`, `filter`, `keys`, `match`, `length`.
  const plainCode = '(()=>{const d=1;const rec={t:"Sub Bass",i:36,d,v:[1],e:[2],f:true,k:"x",m:/a/,l:8};const {d:defVal}=rec;console.log(rec.t,rec.i,rec.d,rec.v,rec.e,rec.f,rec.k,rec.m,rec.l,defVal);})();';
  const rPlain = renameFileProperties(plainCode, [
    { from: 't', to: 'name', rank: 3 },
    { from: 'i', to: 'size', rank: 3 },
    { from: 'd', to: 'default', rank: 3 },
    { from: 'v', to: 'values', rank: 3 },
    { from: 'e', to: 'entries', rank: 3 },
    { from: 'f', to: 'filter', rank: 3 },
    { from: 'k', to: 'keys', rank: 3 },
    { from: 'm', to: 'match', rank: 3 },
    { from: 'l', to: 'length', rank: 3 },
  ]);
  assert.deepEqual(rPlain.applied, {
    t: 'name', i: 'size', d: 'default', v: 'values', e: 'entries', f: 'filter', k: 'keys', m: 'match', l: 'length',
  }, `plain object must allow non-Object.prototype names directly: ${JSON.stringify(rPlain)}`);
  assert.match(rPlain.code, /name:"Sub Bass"/);
  assert.match(rPlain.code, /default: d/);
  assert.match(rPlain.code, /rec\.default/);

  // Unit rewrite (`assessUnit` / `propertyPairs`) extracts `name`/`size`/`default` without breaking equivalence.
  const unitOrig = 'function f(a){const o={t:a,i:1,d:2};return o.t+o.i+o.d;}';
  const unitCand = 'function render(label){const cfg={name:label,size:1,default:2};return cfg.name+cfg.size+cfg.default;}';
  const unitAssessed = assessUnit(unitOrig, unitCand);
  assert.equal(unitAssessed.tier, 'proven', `unit rewrite with plain name/size/default must stay proven: ${JSON.stringify(unitAssessed)}`);
  assert.deepEqual(unitAssessed.prop_proposals, { t: 'name', i: 'size', d: 'default' });

  // OBJECT_PROTO_HAZARD_PROPS (`toString`, `then`, `constructor`) remain forbidden on plain objects and fall back to `${to}_`.
  const hazardPlain = '(()=>{const o={a:1,b:2,c:3};console.log(o.a,o.b,o.c);})();';
  const rHazPlain = renameFileProperties(hazardPlain, [
    { from: 'a', to: 'toString', rank: 3 },
    { from: 'b', to: 'then', rank: 3 },
    { from: 'c', to: 'constructor', rank: 3 },
  ]);
  assert.deepEqual(rHazPlain.applied, { a: 'toString_', b: 'then_', c: 'constructor_' });

  // Non-plain objects (classes, functions, arrays) still forbid `name`/`size`/`values` directly and fall back to `${to}_`.
  const nonPlain = '(()=>{class C{constructor(){this.a=1}b(){return this.a}}const c=new C();const arr=[];arr.z=2;console.log(c.b(),arr.z);})();';
  const rNonPlain = renameFileProperties(nonPlain, [
    { from: 'a', to: 'size', rank: 3 },
    { from: 'b', to: 'name', rank: 3 },
    { from: 'z', to: 'values', rank: 3 },
  ]);
  assert.deepEqual(rNonPlain.applied, { a: 'size_', b: 'name_', z: 'values_' });

  // Soundness: escaped object MUST NEVER fall back to `${to}_` on a hazard target name!
  const escapedHaz = '(()=>{const o={a:1};send(o);console.log(o.a);})();';
  const rEscHaz = renameFileProperties(escapedHaz, [{ from: 'a', to: 'toString', rank: 3 }]);
  assert.deepEqual(rEscHaz.applied, {});
  assert.equal(rEscHaz.code, escapedHaz);

  // Formal equivalence checker lockstep (`propRenames` path): plain object allows `name`/`size`/`default`, rejects `toString`; class rejects `name`.
  const eqPlainOk = checkJsFormalEquivalence('const o={t:"x",i:1,d:2};console.log(o.t,o.i,o.d);', 'const o={name:"x",size:1,default:2};console.log(o.name,o.size,o.default);', { propRenames: { t: 'name', i: 'size', d: 'default' } });
  assert.equal(eqPlainOk.formally_equivalent, true, `plain object propRenames must pass formal check: ${JSON.stringify(eqPlainOk.unsat_clauses)}`);
  const eqPlainBad = checkJsFormalEquivalence('const o={t:"x"};console.log(o.t);', 'const o={toString:"x"};console.log(o.toString);', { propRenames: { t: 'toString' } });
  assert.equal(eqPlainBad.formally_equivalent, false);
  assert.ok(eqPlainBad.unsat_clauses.some((c) => c.kind === 'prop_proto_shadow'));
  const eqClassBad = checkJsFormalEquivalence('class C{m(){return 1}}console.log(new C().m());', 'class C{name(){return 1}}console.log(new C().name());', { propRenames: { m: 'name' } });
  assert.equal(eqClassBad.formally_equivalent, false);
  assert.ok(eqClassBad.unsat_clauses.some((c) => c.kind === 'prop_proto_shadow'));

  // Bug 2: Webpack 5 4th export `d` (`nextScaleMode`) and exports `o`, `m` are NOT poisoned by runtime `n.d` / `n.o` / `n.m = e`.
  const wp5Bundle = '(()=>{"use strict";var e={916(t,e,n){n.d(e,{a:()=>s1,b:()=>s2,c:()=>s3,d:()=>s4});function s1(){return 1}function s2(){return 2}function s3(){return 3}function s4(){return 4}}},t={};function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}n.m=e,n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);const m=n(916);console.log(m.a(),m.b(),m.c(),m.d());})();';
  const rWp5 = renameFileProperties(wp5Bundle, [
    { from: 'a', to: 'ScaleMode', rank: 3 },
    { from: 'b', to: 'buildScale', rank: 3 },
    { from: 'c', to: 'stepDuration', rank: 3 },
    { from: 'd', to: 'nextScaleMode', rank: 3 },
  ]);
  assert.equal(rWp5.applied.d, 'nextScaleMode', `4th export d must rename cleanly without unresolved_site: ${JSON.stringify(rWp5)}`);
  assert.match(rWp5.code, /nextScaleMode:\(\)=>s4/);
  assert.match(rWp5.code, /m\.nextScaleMode\(\)/);
  assert.match(rWp5.code, /n\.d\(e,\{/);

  // Multi-chunk Webpack 5 app with `n.O` runtime helper + `n.m = e` + cross-chunk export `d`.
  const mainChunk = '(()=>{"use strict";var e={564(t,e,n){var o=n(916);console.log(o.d())}},t={};function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}n.m=e,n.O=(t,o,a)=>a?a():t,n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);n.O(void 0,[80],()=>n(564));})();';
  const sharedChunk = '"use strict";(self.webpackChunk=self.webpackChunk||[]).push([[80],{916(t,e,n){n.d(e,{a:()=>s1,d:()=>s4});function s1(){return 1}function s4(){return 4}}}]);';
  const rMulti = renameAppProperties(
    [{ code: mainChunk, path: 'main.js' }, { code: sharedChunk, path: 'shared.js' }],
    [{ file: 1, from: 'd', to: 'nextScaleMode', rank: 3 }],
  );
  assert.equal(rMulti.applied.d, 'nextScaleMode', `multi-chunk webpack 5 export d must rename cleanly: ${JSON.stringify(rMulti)}`);
  assert.match(rMulti.files[0].code, /o\.nextScaleMode\(\)/);
  assert.match(rMulti.files[1].code, /nextScaleMode:\(\)=>s4/);
  console.log('PASS Harness-5: plain-object target names, hazard `${to}_` fallback, and Webpack 5 runtime site accounting');
}

{
  // Harness-6:
  // 1) applyUnitRenameManifest skips sloppy-mode Annex B block functions & protected bindings cleanly
  //    instead of failing equivalence for the entire unit.
  const sloppyBlockFn = [
    'function v(a) {',
    '  const e = a.slice();',
    '  for (const c of e) {',
    '    function n() { return c.id; }',
    '    function o() { return n(); }',
    '    o();',
    '  }',
    '}',
  ].join('\n');
  const idsSloppy = extractUnitIdentifiers(sloppyBlockFn);
  const protIds = idsSloppy.ordered_bindings.filter((b) => b.protected).map((b) => b.id);
  assert.deepEqual(protIds.sort(), ['n', 'o'], `expected sloppy block functions flagged protected, got ${JSON.stringify(protIds)}`);
  const manSloppy = applyUnitRenameManifest(sloppyBlockFn, {
    restored_name: 'renderTiles',
    renames: { a: 'items', e: 'copy', c: 'tile', n: 'updateCard', o: 'updateBookmark' },
  });
  assert.equal(manSloppy.tier, 'proven', `manifest with sloppy block fn must stay proven: ${JSON.stringify(manSloppy)}`);
  assert.equal(manSloppy.proof, 'exact');
  assert.deepEqual(manSloppy.own_renames, { v: 'renderTiles' });
  assert.deepEqual(manSloppy.local_renames, { a: 'items', e: 'copy', c: 'tile' });
  assert.equal(manSloppy.rejected_names.n?.reason, 'sloppy_mode_alias');
  assert.equal(manSloppy.rejected_names.o?.reason, 'sloppy_mode_alias');

  // 2) Multi-binding top-level chunk applies `restored_name` to `ownName` when omitted from `renames`.
  const multiTop = 'const e = [{ id: 1 }], t = document.querySelector("#tiles"), o = document.querySelector("#search");';
  const manTop = applyUnitRenameManifest(multiTop, {
    restored_name: 'records',
    renames: { t: 'tileGrid', o: 'searchInput' },
  });
  assert.equal(manTop.tier, 'proven');
  assert.deepEqual(manTop.own_renames, { e: 'records', t: 'tileGrid', o: 'searchInput' });
  // Never reuse a name already claimed in `renames`.
  const manTopDup = applyUnitRenameManifest(multiTop, {
    restored_name: 'searchInput',
    renames: { t: 'tileGrid', o: 'searchInput' },
  });
  assert.equal(manTopDup.own_renames.e, undefined);

  // 3) `extractUnitIdentifiers` retains >48 outer_refs (up to 96) for giant components.
  const manyRefs = Array.from({ length: 60 }, (_, i) => `imp${i}()`).join('; ');
  const bigComp = `function BigComp() { ${manyRefs}; }`;
  const bigIds = extractUnitIdentifiers(bigComp);
  assert.equal(bigIds.outer_refs.length, 60, `expected all 60 outer_refs preserved, got ${bigIds.outer_refs.length}`);

  console.log('PASS Harness-6: manifest sloppy/protected skip, multi-binding top restored_name fallback, and 96 outer_refs cap');
}

{
  // Harness-8:
  // 1) `bindingHint` uses first assignment (`constantViolations`) for hoisted uninitialized vars
  //    in the same unit, and `structural-prepare` backfills cross-statement `top_binding` hints
  //    (respecting lexical scope so inner shadowed vars never collide) + recovers top-level setup
  //    statements assigning to hoisted minified vars.
  const sameUnitHoisted = 'var e, n; e = document.getElementById("search"); n = document.getElementById("sort");';
  const sameIds = extractUnitIdentifiers(sameUnitHoisted);
  const byIdSame = Object.fromEntries(sameIds.ordered_bindings.map((b) => [b.id, b.hint]));
  assert.equal(byIdSame.e, 'e = document.getElementById("search")');
  assert.equal(byIdSame.n, 'n = document.getElementById("sort")');

  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');
  const swcHoisted = [
    '!function(){',
    '  var e, r, n, c = { sortField: "title" };',
    '  function d() { var e = 1, r = 2, n = 3; return e + r + n; }',
    '  function y(t) { c.sortField = t; d(); }',
    '  if (e = document.getElementById("table-search")) { e.addEventListener("input", function(t) { c.q = t.target.value; }); }',
    '  if (r = document.getElementById("sort-title-btn")) { r.addEventListener("click", function() { return y("title"); }); }',
    '  if (n = document.getElementById("sort-qty-btn")) { n.addEventListener("click", function() { return y("qty"); }); }',
    '  d();',
    '}();',
  ].join('\n');
  const prepSwc = await dispatch('structural-prepare', { code: swcHoisted, filename: 'dispensary.js' });
  const topUnits = prepSwc.cluster_packs.flatMap((p) => p.units || []).filter((u) => u.unit_id.includes('__top_'));
  const top0 = topUnits.find((u) => u.unit_id.includes('__top_0'));
  const top1 = topUnits.find((u) => u.unit_id.includes('__top_1'));
  assert.ok(top0 && top1, `expected __top_0 and __top_1 units, got ${topUnits.map((u) => u.unit_id)}`);
  const topHints = Object.fromEntries((top0.identifiers?.ordered_bindings || []).map((b) => [b.id, b.hint]));
  assert.equal(topHints.e, 'e = document.getElementById("table-search")');
  assert.equal(topHints.r, 'r = document.getElementById("sort-title-btn")');
  assert.equal(topHints.n, 'n = document.getElementById("sort-qty-btn")');
  assert.ok(top1.code.includes('sort-title-btn') && top1.code.includes('sort-qty-btn'),
    `expected setup statements for r and n recovered in __top_1: ${top1.code}`);

  // 2) TS `#private` WeakMap hoisted vars get file-wide init + usage hints & setup recovery.
  const tsPrivateCode = [
    'var t, e;',
    'function pAdd(o, m, v) { m.set(o, v); }',
    'function makeVault(x) { var o = {}; pAdd(o, t, x); pAdd(o, e, "ready"); return o; }',
    't = new WeakMap();',
    'e = new WeakMap();',
    'console.log(makeVault(42));',
  ].join('\n');
  const prepTs = await dispatch('structural-prepare', { code: tsPrivateCode, filename: 'vault.js' });
  const tsTops = prepTs.cluster_packs.flatMap((p) => p.units || []).filter((u) => u.unit_id.includes('__top_'));
  const tsDeclUnit = tsTops.find((u) => u.identifiers?.ordered_bindings?.some((b) => b.id === 't' && b.kind === 'top_binding'));
  assert.ok(tsDeclUnit, 'expected __top_ declaration unit for hoisted WeakMaps');
  const tsHints = Object.fromEntries(tsDeclUnit.identifiers.ordered_bindings.map((b) => [b.id, b.hint]));
  assert.ok(tsHints.t.includes('new WeakMap') && tsHints.t.includes('pAdd(o, t, x)'),
    `expected enriched WeakMap hint for t, got: ${tsHints.t}`);
  assert.ok(tsHints.e.includes('new WeakMap') && tsHints.e.includes('pAdd(o, e, "ready")'),
    `expected enriched WeakMap hint for e, got: ${tsHints.e}`);
  assert.ok(tsTops.some((u) => u.code.includes('t = new WeakMap()')),
    'expected WeakMap assignment setup statement recovered in __top_ unit');

  // 3) Zero-arg, zero-local function unit still populates `u.identifiers` via `ids.own`.
  const zeroArgCode = 'function k() { return 42; }\nconsole.log(k());';
  const prepZero = await dispatch('structural-prepare', { code: zeroArgCode, filename: 'zero.js' });
  const kUnit = prepZero.cluster_packs.flatMap((p) => p.units || []).find((u) => u.emitted_name === 'k');
  assert.ok(kUnit?.identifiers, 'expected u.identifiers populated for zero-arg/zero-local unit k');
  assert.equal(kUnit.identifiers.own, 'k');

  console.log('PASS Harness-8: cross-statement top_binding hints, hoisted setup recovery, and zero-arg u.identifiers');
}

{
  // Audit Fixes:
  // 1) propertyPairs does not block renames solely because an unrelated string literal equals `to`.
  const uOrig = 'function f(o) { const lbl = "status"; return lbl + ":" + o.s; }';
  const uCand = 'function formatStatus(record) { const label = "status"; return label + ":" + record.status; }';
  const uAssessed = assessUnit(uOrig, uCand);
  assert.equal(uAssessed.tier, 'proven');
  assert.equal(uAssessed.prop_proposals.s, 'status', 'unrelated string literal must not block propertyPairs');

  // 2) applyUnitRenameManifest blocks shadowing a referenced outer binding inside an ancestor scope,
  //    while still applying all other valid local renames cleanly.
  const nestedOrig = 'function f(a, b) { return a.map(function(c) { return c + b; }); }';
  const nestedManifest = applyUnitRenameManifest(nestedOrig, {
    restored_name: 'addOffsetToItems',
    renames: { a: 'items', c: 'b' }, // `c -> b` would shadow referenced outer param `b`!
  });
  assert.equal(nestedManifest.tier, 'proven');
  assert.equal(nestedManifest.local_renames.a, 'items', 'valid outer rename must still apply');
  assert.equal(nestedManifest.local_renames.c, undefined, 'shadowing inner rename must be rejected');
  assert.equal(nestedManifest.rejected_names.c?.reason, 'shadows_outer_binding');
  assert.ok(nestedManifest.code.includes('items.map(function (c)') || nestedManifest.code.includes('items.map(function(c)'),
    `expected outer param b preserved unshadowed, got: ${nestedManifest.code}`);

  // 3) applyUnitRenameManifest blocks shadowing an outer binding that WAS renamed to the same target.
  const nestedOrig2 = 'function f(a, b) { return a.map(function(c) { return c + b; }); }';
  const nestedManifest2 = applyUnitRenameManifest(nestedOrig2, {
    restored_name: 'addOffsetToItems',
    renames: { a: 'items', b: 'offset', c: 'offset' },
  });
  assert.equal(nestedManifest2.tier, 'proven');
  assert.equal(nestedManifest2.local_renames.a, 'items');
  assert.equal(nestedManifest2.local_renames.b, 'offset');
  assert.equal(nestedManifest2.local_renames.c, undefined);
  assert.equal(nestedManifest2.rejected_names.c?.reason, 'shadows_outer_binding');

  console.log('PASS Audit fixes: per-component prop naming, unrelated string literals, and ancestor-scope shadowing safety');
}

{
  // Regression: Duplicate declaration "_ctx7" (Bench-v2 oss-uptime-kuma-1--vite_rollup_native)
  // 1) applyScopedRenames must never synthesize a suffixed name (`_ctx7`) that collides with an
  //    explicitly planned name in the same scope (e.g. `import { A as _ctx7 }` + `var _ctx7`).
  const { deduplicateDisjointNumericSuffixes } = await import('../src/structural_rename.mjs');
  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');

  const esmCollidingCode = [
    'import { A as a, B as i } from "./runtime.js";',
    'var b = 1, c = 2, d = 3, e = 4, f = 5, g = 6, h = 7;',
    'function render(i, p) { return [a(i), b, c, d, e, f, g, h, p]; }',
    'export { render as default };',
  ].join('\n');

  const orderings = [
    // Explicit `_ctx7` first, then 7x `_ctx` (previously caused `fresh('_ctx')` to emit duplicate `_ctx7`)
    [
      { key: 'a', from: 'a', to: '_ctx7' },
      { key: 'b', from: 'b', to: '_ctx' }, { key: 'c', from: 'c', to: '_ctx' },
      { key: 'd', from: 'd', to: '_ctx' }, { key: 'e', from: 'e', to: '_ctx' },
      { key: 'f', from: 'f', to: '_ctx' }, { key: 'g', from: 'g', to: '_ctx' },
      { key: 'h', from: 'h', to: '_ctx' },
    ],
    // 7x `_ctx` first, explicit `_ctx7` last
    [
      { key: 'b', from: 'b', to: '_ctx' }, { key: 'c', from: 'c', to: '_ctx' },
      { key: 'd', from: 'd', to: '_ctx' }, { key: 'e', from: 'e', to: '_ctx' },
      { key: 'f', from: 'f', to: '_ctx' }, { key: 'g', from: 'g', to: '_ctx' },
      { key: 'h', from: 'h', to: '_ctx' }, { key: 'a', from: 'a', to: '_ctx7' },
    ],
    // Interleaved
    [
      { key: 'b', from: 'b', to: '_ctx' }, { key: 'c', from: 'c', to: '_ctx' },
      { key: 'a', from: 'a', to: '_ctx7' },
      { key: 'd', from: 'd', to: '_ctx' }, { key: 'e', from: 'e', to: '_ctx' },
      { key: 'f', from: 'f', to: '_ctx' }, { key: 'g', from: 'g', to: '_ctx' },
      { key: 'h', from: 'h', to: '_ctx' },
    ],
  ];
  for (const proposals of orderings) {
    const r = applyScopedRenames(esmCollidingCode, proposals);
    assert.equal(r.ok, true);
    assert.equal(new Set(Object.values(r.applied)).size, 8, `all 8 top-level renames must be distinct: ${JSON.stringify(r.applied)}`);
    const chk = checkWholeFile(esmCollidingCode, r.code);
    assert.equal(chk.ok, true, `expected whole-file equivalence without Duplicate declaration, got: ${JSON.stringify(chk)}`);
  }

  // 2) Hoisted `var` declared inside a block must not collide with a block-scoped `let` wanting the same name.
  const hoistedVarBlock = 'function f(cond) {\n  if (cond) {\n    var a = 1;\n    let b = 2;\n    console.log(b);\n  }\n  return a;\n}';
  const rb = applyScopedRenames(hoistedVarBlock, [
    { key: 'a', from: 'a', to: '_ctx7', anchor: hoistedVarBlock.indexOf('var a') },
    { key: 'b', from: 'b', to: '_ctx7', anchor: hoistedVarBlock.indexOf('let b') },
  ]);
  assert.equal(rb.ok, true);
  assert.equal(checkWholeFile(hoistedVarBlock, rb.code).ok, true, `var/let block collision must be disambiguated: ${rb.code}`);

  // 3) deduplicateDisjointNumericSuffixes must not collapse a hoisted `var _ctx2` into a sibling block's `let _ctx`,
  //    and must safely return ok:false instead of throwing on scope-invalid input.
  const dedupBlock = 'function f(cond) {\n  if (cond) {\n    var _ctx2 = 1;\n    let _ctx = 2;\n    console.log(_ctx);\n  }\n  return _ctx2;\n}';
  const rdBlock = deduplicateDisjointNumericSuffixes(dedupBlock);
  assert.equal(rdBlock.ok, true);
  assert.equal(rdBlock.code, dedupBlock);
  const rdMalformed = deduplicateDisjointNumericSuffixes('import { A as _ctx7 } from "./x.js"; var _ctx7 = 1;');
  assert.equal(rdMalformed.ok, false);

  // 4) Malformed candidate with `import` + `var` duplicate (passes TS parser fallback, fails Babel Scope.crawl)
  //    must NEVER throw uncaught TypeError in assessUnit or checkWholeFile.
  const badDup = 'import { A as _ctx7 } from "./x.js"; var _ctx7 = 1;';
  const auBad = assessUnit('var a = 1;', badDup);
  assert.equal(auBad.tier, 'original');
  assert.equal(auBad.issues[0]?.kind, 'syntax');
  const chkBad = checkWholeFile(esmCollidingCode, badDup);
  assert.equal(chkBad.ok, false);

  // 5) Full `structural-assemble` RPC with colliding `_ctx` / `_ctx7` proposals across ESM imports & top-level vars.
  const prepEsm = await dispatch('structural-prepare', { code: esmCollidingCode, filename: 'Notifications.js' });
  const asmEsm = await dispatch('structural-assemble', {
    shipped: esmCollidingCode,
    lifted_code: prepEsm.lifted_code,
    filename: 'Notifications.js',
    default_virtual_path: 'src/Notifications.js',
    modules: prepEsm.modules,
    unit_spans: prepEsm.unit_spans,
    unit_results: {},
    symbol_renames: [
      { key: 'imp|a', unit: null, from: 'a', to: '_ctx7', rank: 2 },
      { key: 'imp|i', unit: null, from: 'i', to: '_ctx', rank: 2 },
      ...['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((nm) => ({ key: `var|${nm}`, unit: null, from: nm, to: '_ctx', rank: 2 })),
    ],
    property_renames: [],
  });
  assert.equal(asmEsm.ok, true);
  assert.equal(asmEsm.whole_file.rename_check, 'passed');

  console.log('PASS Regression: Duplicate declaration "_ctx7" collision & scope-crawl guard');
}

// Review Fixes: bounded property sample lengths + consistent unit_occs dict shape in analyzeAppRenamableProperties
{
  const longStr = 'VeryLongDomainDescriptionStringThatWouldOtherwiseBlowUpCompactJsonPromptBudget'.repeat(3);
  const srcSample = `
    function build() {
      const item = { h: "${longStr}", k: 1 };
      const copy = { h: item.h };
      console.log("<dt>Heading Label</dt><dd>" + item.h + "</dd>", copy.h, item.k);
    }
    build();
  `;
  const info = analyzeRenamableProperties(srcSample, {
    'app.js::build@5': { id: 'app.js::build@5', start: 0, end: srcSample.length },
  });
  assert.ok(info.families.length >= 2, 'expected renamable families for h and k');
  for (const f of info.families) {
    assert.ok((f.sample || '').length <= 220, `expected bounded sample <= 220 chars, got ${(f.sample || '').length}`);
  }

  const f0 = 'export function mk(){ return { q: 1 }; }';
  const f1 = 'import { mk } from "./a.js"; function run(){ const x = mk(); return x.q + 1; } run();';
  const appProps = analyzeAppRenamableProperties(
    [{ code: f0, path: 'a.js', editable: true }, { code: f1, path: 'b.js', editable: true }],
    [
      { 'a.js::mk@0': { id: 'a.js::mk@0', start: 0, end: f0.length } },
      { 'b.js::run@0': { id: 'b.js::run@0', start: 0, end: f1.length } },
    ],
  );
  const qFam = appProps.families.find((f) => f.key === 'q');
  assert.ok(qFam, 'expected cross-file family for q');
  assert.ok(qFam.unit_occs && !Array.isArray(qFam.unit_occs), 'app family unit_occs must be a uid->occs map');
  assert.ok(Array.isArray(qFam.unit_occs['a.js::mk@0']) && Array.isArray(qFam.unit_occs['b.js::run@0']));
  const bRec = (appProps.byFileUnit[1]['b.js::run@0'] || []).find((f) => f.key === 'q');
  assert.ok(bRec && !Array.isArray(bRec.unit_occs) && Array.isArray(bRec.unit_occs['b.js::run@0']));

  console.log('PASS Review Fixes: bounded property sample lengths & cross-file unit_occs dict parity');
}
