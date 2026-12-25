import assert from 'node:assert/strict';
import {BundleContextEngine} from '../src/bundle_explorer.mjs';
import {SharedSymbolTable} from '../src/shared_symbol_table.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('ok', name);
}

const SAMPLE_BUNDLE = `
import { useState as W, useMemo as M } from "react";

function a(x) {
  if (!x) throw new Error("Missing user payload");
  return { id: x.id, label: x.name.trim(), isAdmin: x.role === "admin" };
}

function b(list) {
  return list.map(item => a(item));
}

function c(n) {
  return n <= 0 ? 0 : d(n - 1);
}
function d(n) {
  return n <= 0 ? 1 : c(n - 1);
}

function e(items, opts) {
  const [selected, setSelected] = W(null);
  const rows = b(items);
  const first = a({ id: 1, name: "Alice", role: "admin" });
  const parity = c(opts.depth);
  return { rows, firstLabel: first.label, firstAdmin: first.isAdmin, selected, parity };
}

export { e as UserTable, b as normalizeUsers };
`;

await test('BundleContextEngine indexes imports/exports as pinned anchors and computes bottom-up SCC order', () => {
  const engine = new BundleContextEngine(SAMPLE_BUNDLE);
  const stats = engine.graphStats();
  assert.equal(stats.functions, 5);
  assert.equal(stats.cyclic_sccs, 1); // {c, d} mutual recursion!
  // Anchors seeded automatically from imports and aliased exports:
  assert.equal(engine.symbolTable.get('W')?.restoredName, 'useState');
  assert.equal(engine.symbolTable.get('W')?.pinned, true);
  assert.equal(engine.symbolTable.get('e')?.restoredName, 'UserTable');
  assert.equal(engine.symbolTable.get('b')?.restoredName, 'normalizeUsers');

  // Bottom-up order MUST place leaf `a` BEFORE `b`, and `b` BEFORE `e`!
  const order = engine.getBottomUpUnits().map(u => u.name);
  assert.ok(order.indexOf('a') < order.indexOf('b'), `expected a before b in ${order}`);
  assert.ok(order.indexOf('b') < order.indexOf('e'), `expected b before e in ${order}`);
});

await test('the index records call sites, argument shapes and strings that cluster packs quote', () => {
  const engine = new BundleContextEngine(SAMPLE_BUNDLE);
  assert.equal((engine.callSites.get('a') || []).filter((cs) => cs.callerName).length, 2);
  assert.deepEqual([...engine.argObjectShapes.get('a').get(0)].sort(), ['id', 'name', 'role']);
  const unitA = engine.getBottomUpUnits().find(u => u.name === 'a');
  assert.ok(unitA.strings.includes('Missing user payload'));
});

await test('SharedSymbolTable enforces monotonic locking (never downgrades pinned or higher-layer verified entries)', () => {
  const tbl = new SharedSymbolTable();
  tbl.seedAnchor('W', 'useState', {source: 'import', moduleSource: 'react'});
  assert.equal(tbl.publish('W', {restoredName: 'badGuess', layer: 3, confidence: 0.99}), false);
  assert.equal(tbl.get('W').restoredName, 'useState');

  assert.equal(tbl.publish('a', {restoredName: 'parseUser', layer: 2, confidence: 0.85}), true);
  assert.equal(tbl.publish('a', {restoredName: 'tmpFn', layer: 1, confidence: 0.99}), false);
  assert.equal(tbl.publish('a', {restoredName: 'formatUserRecord', layer: 3, confidence: 0.92}), true);
  assert.equal(tbl.get('a').restoredName, 'formatUserRecord');

  const restored = SharedSymbolTable.fromJSON(tbl.toJSON());
  assert.equal(restored.get('a').restoredName, 'formatUserRecord');
  assert.equal(restored.toZ3Hints().pinned.W, 'useState');
});


console.log(`${passed} bundle explorer & bottom-up symbol-table tests passed`);

// Wrapped bundles (IIFE, webpack factories) are split into their named functions, not one unit.
{
  const iife = new BundleContextEngine({ 'app.js': '(function(){function a(b){return b+1}function c(d){return a(d)*2}window.x=c(2)})();' }, {});
  assert.deepEqual([...iife.units.values()].map((u) => u.name), ['a', 'c']);
  const webpack = new BundleContextEngine({ 'app.js': '(()=>{var e={12:(e,t,n)=>{function a(b){return b+1}e.exports={a}},34:(e,t,n)=>{const r=n(12);function c(d){return r.a(d)*2}}};})();' }, {});
  assert.deepEqual([...webpack.units.values()].map((u) => u.name).sort(), ['a', 'c']);
  console.log('PASS wrapped bundles are split into units');
}

// Colliding helper names across webpack closures and shadowed locals do not cross-link call graphs.
{
  const collide = `(()=>{var t={
    1(m,ex,req){function o(x){return x+1}function r(u){return o(u)}req.d(ex,{a:()=>r})},
    2(m,ex,req){function o(y){const o=y*2;return o}function r(u){return o(u)}req.d(ex,{a:()=>r})}
  };const n={};function e(i){var u=n[i]={exports:{}};return t[i](u,u.exports,e),u.exports}
  function u(){return e(1).a(3)+e(2).a(4)}window.go=u;})();`;
  const eng = new BundleContextEngine({ 'app.js': collide }, {});
  const byNm = [...eng.units.values()];
  const mod1O = byNm.find(u => u.name === 'o' && u.start < collide.indexOf('2(m,ex'));
  const mod2O = byNm.find(u => u.name === 'o' && u.start > collide.indexOf('2(m,ex'));
  const mod1R = byNm.find(u => u.name === 'r' && u.start < collide.indexOf('2(m,ex'));
  const mod2R = byNm.find(u => u.name === 'r' && u.start > collide.indexOf('2(m,ex'));
  assert.deepEqual([...mod1O.callers], [mod1R.id]);
  assert.deepEqual([...mod2O.callers], [mod2R.id]);
  assert.equal(eng.buildRichUnitContext(mod1O.id).caller_sites.length, 1);
  assert.equal(eng.buildRichUnitContext(mod1O.id).caller_sites[0].caller, 'r');
  // Cross-module `e(1).a(3)` and `e(2).a(4)` resolve cleanly to mod1R and mod2R without colliding!
  const entryU = byNm.find(u => u.name === 'u');
  assert.ok(entryU.calleeIds.has(mod1R.id), 'expected u -> mod1.r via e(1).a');
  assert.ok(entryU.calleeIds.has(mod2R.id), 'expected u -> mod2.r via e(2).a');
  assert.ok(mod1R.callers.has(entryU.id));
  assert.ok(mod2R.callers.has(entryU.id));
  console.log('PASS colliding closure units and shadowed locals stay isolated in call graph');
}

// Webpack 5 mangled exports: `o = e(396); o.b(...)`, `(0, r.a)(...)`, arg shapes, return props, 2-hop DOM triggers
{
  const wp5 = `(()=>{var t={
    396(t,n,e){
      function o(x){return x.fuel*2}
      function r(a,b){return {total:o(a)+b}}
      function u(z){return JSON.stringify(z)}
      e.d(n,{a:()=>u,b:()=>r});
    },
    490(t,n,e){
      function r(el,rows){if(el)el.textContent=String(rows.length)}
      e.d(n,{a:()=>r});
    }
  };const n={};function e(i){const r=n[i];if(void 0!==r)return r.exports;const u=n[i]={exports:{}};return t[i](u,u.exports,e),u.exports}
  e.d=(t,n)=>{for(var o in n)Object.defineProperty(t,o,{enumerable:!0,get:n[o]})};
  var o=e(396),r=e(490);
  function d(w){const x=o.b({fuel:10,payload:20},w).total;(0,r.a)(document.getElementById("out"),[x]);return o.a(x)}
  function c(){return d(1.5)}
  document.getElementById("run-btn").addEventListener("click",c);
  })();`;
  const html = `<button id="run-btn">Dispatch</button><div id="out"></div>`;
  const eng = new BundleContextEngine({ 'bundle.js': wp5 }, { html });
  const units = [...eng.units.values()];
  const u396r = units.find(u => u.name === 'r' && u.code.includes('o(a)+b'));
  const u396u = units.find(u => u.name === 'u' && u.code.includes('JSON.stringify'));
  const u490r = units.find(u => u.name === 'r' && u.code.includes('textContent'));
  const uD = units.find(u => u.name === 'd');
  assert.ok(u396r && u396u && u490r && uD);
  assert.ok(uD.calleeIds.has(u396r.id));
  assert.ok(uD.calleeIds.has(u396u.id));
  assert.ok(uD.calleeIds.has(u490r.id));
  assert.equal(uD.calleeExprById.get(u396r.id), 'o.b');
  assert.equal(uD.calleeExprById.get(u490r.id), 'r.a');
  assert.equal(uD.calleeExprById.get(u396u.id), 'o.a');

  const ctx396r = eng.buildRichUnitContext(u396r.id);
  assert.ok(ctx396r.caller_sites.some(cs => cs.caller === 'd' && cs.snippet.includes('o.b')), 'missing caller site for 396::r');
  assert.deepEqual(ctx396r.caller_arg_shapes.arg0, ['fuel', 'payload']);
  assert.deepEqual(ctx396r.return_value_props, ['total']);
  assert.ok(ctx396r.inherited_dom_triggers.some(tr => tr.event === 'click'), 'expected 2-hop DOM click trigger on 396::r');

  const ctxD = eng.buildRichUnitContext(uD.id);
  const emittedCallees = ctxD.callees.map(c => c.emitted).sort();
  assert.deepEqual(emittedCallees, ['o.a', 'o.b', 'r.a']);
  console.log('PASS webpack 5 mangled exports resolve cross-module call graph, shapes, return props & 2-hop DOM triggers');
}

// Multi-file ESM namespace & aliased named imports resolve across files
{
  const eng = new BundleContextEngine({
    'src/math.js': `export function a(x) { return x.price * x.qty; }\nexport function b(items) { return items.length; }`,
    'src/app.js': `import * as m from './math.js';\nimport { b as count } from './math.js';\nfunction run(list) { return m.a({ price: 5, qty: 2 }) + count(list); }`,
  });
  const uA = [...eng.units.values()].find(u => u.file === 'src/math.js' && u.name === 'a');
  const uB = [...eng.units.values()].find(u => u.file === 'src/math.js' && u.name === 'b');
  const uRun = [...eng.units.values()].find(u => u.file === 'src/app.js' && u.name === 'run');
  assert.ok(uRun.calleeIds.has(uA.id), 'expected run -> math.a via namespace import');
  assert.ok(uRun.calleeIds.has(uB.id), 'expected run -> math.b via aliased named import');
  assert.equal(uRun.calleeExprById.get(uA.id), 'm.a');
  assert.deepEqual(eng.buildRichUnitContext(uA.id).caller_arg_shapes.arg0, ['price', 'qty']);
  console.log('PASS multi-file ESM namespace & aliased imports resolve across modules');
}

// v11: Framework runtime idiom inference on mangled ESM imports (SolidJS, Vue 3, React, styled)
{
  const solid = `
    import { F as e, O as r, g as s, u as k, j as ls } from "./web-Ab12Cd34.js";
    import { i as _ } from "./styled-Xy99Zz11.js";
    const T = s('<div class="card"><span></span></div>');
    const Box = _("div")\`color: red;\`;
    function View() {
      const [items, setItems] = e([]);
      const [saved, setSaved] = ls("KEY", []);
      setItems([1]);
      setSaved([2]);
      return r(Box, { get count() { return items().length + saved().length; } });
    }
    k(["click", "input"]);
  `;
  const engS = new BundleContextEngine({ 'view.js': solid });
  const miS = Object.fromEntries(engS.getMangledImports().map(m => [m.local, m]));
  assert.equal(miS.e.idiom_hint, 'createSignal');
  assert.equal(miS.r.idiom_hint, '_$createComponent');
  assert.equal(miS.s.idiom_hint, '_$template');
  assert.equal(miS.k.idiom_hint, '_$delegateEvents');
  assert.equal(miS._.idiom_hint, 'styled');
  assert.equal(miS.ls.idiom_hint, undefined, '2-arg custom storage hook must not falsely match createSignal');

  const vue = `
    import { c as o, a as b } from "./vue-12345678.js";
    function render(ctx) { return (o(), b("div", { class: "wrap" }, ctx.title)); }
  `;
  const engV = new BundleContextEngine({ 'vue.js': vue });
  const miV = Object.fromEntries(engV.getMangledImports().map(m => [m.local, m]));
  assert.equal(miV.o.idiom_hint, '_openBlock');
  assert.equal(miV.b.idiom_hint, '_createElementBlock');
  console.log('PASS v11 framework runtime idiom inference on mangled ESM imports');
}

// Upgrade 3.1: Collection iteration calls are not ComponentExpressions, and nested VariableDeclarators
// inside anonymous callbacks (e.g. addEventListener("close", ...)) are not extracted as standalone units.
{
  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');
  const listenerBundle = `
    function render(x) { return x.name; }
    const mapped = items.map((e) => e.id);
    const filtered = items.filter((e) => e.active);
    const fromSet = Array.from(set, (e) => e.label);
    const MemoCard = React.memo((props) => render(props));
    dialog.addEventListener("close", () => {
      const o = items.find((e) => e.id === currentId);
      const h = { fmt(v) { return String(v); } };
      if (o) render(h.fmt(o));
    });
  `;
  const engL = new BundleContextEngine({ 'listener.js': listenerBundle });
  const unitByName = Object.fromEntries([...engL.units.values()].map((u) => [u.name, u]));
  assert.equal(unitByName.mapped.kind, 'Variable');
  assert.equal(unitByName.mapped.isFunction, false);
  assert.equal(unitByName.filtered.kind, 'Variable');
  assert.equal(unitByName.fromSet.kind, 'Variable');
  assert.equal(unitByName.MemoCard.kind, 'ComponentExpression');
  assert.equal(unitByName.MemoCard.isFunction, true);
  assert.equal(unitByName.o, undefined, 'nested declarator inside anonymous addEventListener callback must not be extracted');
  assert.equal(unitByName.h, undefined, 'nested ObjectModule declarator inside anonymous callback must not be extracted');

  const prepL = await dispatch('structural-prepare', { code: listenerBundle, filename: 'listener.js' });
  const topUnits = Object.values(prepL.unit_spans).filter((sp) => sp.id.includes('__top_'));
  assert.ok(
    topUnits.some((sp) => sp.code.includes('dialog.addEventListener("close"') && sp.code.includes('items.find')),
    `expected extractTopLevelUnits to capture full addEventListener("close", ...) statement, got: ${JSON.stringify(topUnits.map((u) => u.code))}`,
  );
  console.log('PASS Upgrade 3.1: array iteration methods & nested callback declarators do not drop top-level event listeners');
}

// Harness-4 (Upgrades 4.2 + 4.3): top-level callback disambiguation, disjoint-binding `__top_*` chunking,
// and `looksMinifiedBinding` recovery for disambiguated `_1` bindings.
{
  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');

  // 1. Volunteer-style top-level data + `.map((e, t) => e.map(([e, a, n, i], o) => ...))` shadowing top-level names:
  // must split conflicting statements and disambiguate inner `e`/`n`/`i` so EVERY binding has a unique ID.
  const volunteerLike = [
    'const e = ["Mon", "Tue"];',
    'const t = ["Rider", "Sorter"];',
    'const n = [[[0, 1, "bakery", "08:00"]]];',
    'const i = n.map((e, t) => e.map(([e, a, n, i], o) => ({ id: `${t}-${o}`, day: e, role: a, place: n, start: i })));',
    'const a = { bakery: "Main St" };',
    'let o = false;',
    'function render(x) { return i.length + x; }',
    'console.log(e, t, render(0), a, o);',
  ].join('\n');
  const prepV = await dispatch('structural-prepare', { code: volunteerLike, filename: 'vol.js' });
  const topV = Object.values(prepV.unit_spans).filter((sp) => sp.id.includes('__top_'));
  assert.ok(topV.length >= 3, `expected volunteer-style conflicting statements split into >=3 __top_* units, got ${topV.length}`);
  const mapUnit = topV.find((sp) => sp.code.includes('n.map('));
  assert.ok(mapUnit, 'expected dedicated __top_* unit for n.map(...) declarator');
  assert.ok(!mapUnit.code.includes('["Mon"'), 'n.map(...) unit must not be merged with conflicting top-level `const e = [...]`');
  assert.ok(!mapUnit.code.includes('let o = false'), 'n.map(...) unit must not be merged with conflicting top-level `let o = false`');
  // Every ordered binding in the n.map(...) unit must be distinct and cover all 8 bindings (i, e, t, e_1, a, n_1, i_1, o).
  const mapPackUnit = prepV.cluster_packs.flatMap((p) => p.units || []).find((u) => u.unit_id === mapUnit.id);
  const mapOrdIds = (mapPackUnit?.identifiers?.ordered_bindings || []).map((b) => b.id);
  assert.equal(mapOrdIds.length, 8, `expected all 8 bindings uniquely exposed in n.map unit, got ${JSON.stringify(mapOrdIds)}`);
  assert.equal(new Set(mapOrdIds).size, 8, `expected zero duplicate binding IDs in n.map unit: ${JSON.stringify(mapOrdIds)}`);

  // 2. Timing-style semicolon-separated top-level addEventListener handlers reusing `e`/`t` with different roles
  // must split into separate `__top_*` units so flat `rename_manifest` never forces `t` to share one name across handlers.
  const listenersLike = [
    'function openEdit(x) { return x; }',
    'document.getElementById("crossings").addEventListener("click", (e) => { const t = e.target.closest("[data-edit]"); if (t) openEdit(t.dataset.edit); });',
    'document.getElementById("edit-form").addEventListener("submit", (t) => { t.preventDefault(); const e = items.find((i) => i.id === cur); save(e); });',
    'document.getElementById("toggle-void").addEventListener("click", () => { const t = items.find((i) => i.id === cur); t.voided = !t.voided; });',
  ].join('\n');
  const prepT = await dispatch('structural-prepare', { code: listenersLike, filename: 'timing.js' });
  const topT = Object.values(prepT.unit_spans).filter((sp) => sp.id.includes('__top_'));
  assert.equal(topT.length, 3, `expected 3 colliding addEventListener statements split into 3 __top_* units, got ${topT.length}`);

  // 3. Obfuscated `_0x...` listeners with disjoint binding names MUST stay grouped in one `__top_*` chunk (preserving +11pp obfuscated wins).
  const obfListeners = [
    'function use(_0x999999) { return _0x999999; }',
    'document.getElementById("a").addEventListener("click", (_0x111111) => { const _0x222222 = _0x111111.target; use(_0x222222); });',
    'document.getElementById("b").addEventListener("click", (_0x333333) => { const _0x444444 = _0x333333.target; use(_0x444444); });',
  ].join('\n');
  const prepO = await dispatch('structural-prepare', { code: obfListeners, filename: 'obf.js' });
  const topO = Object.values(prepO.unit_spans).filter((sp) => sp.id.includes('__top_'));
  assert.equal(topO.length, 1, `expected disjoint obfuscated listeners to stay merged into 1 __top_* unit, got ${topO.length}`);

  // 4. `looksMinifiedBinding` recovers top-level statements whose only local bindings were disambiguated (`e_1`, `t_1`).
  const disambigOnly = [
    '(() => {',
    '  function select(k) { return k; }',
    '  const t = document.getElementById("btn-play");',
    '  const e = document.getElementById("btn-stop");',
    '  t?.addEventListener("click", () => { const e = controller.toggle(); t.textContent = e ? "Stop" : "Play"; });',
    '  for (let t = 0; t < 3; t += 1) { const e = document.getElementById("preset-" + t); e?.addEventListener("click", () => select(t)); }',
    '})();',
  ].join('\n');
  const prepD = await dispatch('structural-prepare', { code: disambigOnly, filename: 'synth.js' });
  const topD = Object.values(prepD.unit_spans).filter((sp) => sp.id.includes('__top_'));
  assert.ok(
    topD.some((sp) => sp.code.includes('controller.toggle()')),
    `expected disambiguated e_1 addEventListener statement recovered into __top_*, got: ${JSON.stringify(topD.map((u) => u.code))}`,
  );
  assert.ok(
    topD.some((sp) => sp.code.includes('"preset-"')),
    `expected disambiguated t_1/e_1 for-loop statement recovered into __top_*, got: ${JSON.stringify(topD.map((u) => u.code))}`,
  );
  console.log('PASS Harness-4 Upgrades 4.2 + 4.3: top-level disambiguation, disjoint __top_* chunking & DISAMBIG_RE recovery');
}

// Harness-9: Deterministic rank-2 alias extraction `{ PropKey: mangledImportLocal }` from decomposed
// component/options objects (e.g. Vue `components: { PercentageChart: y, ClipboardIcon: _ }`).
{
  const dashyLike = `
    import { g as _, A as m, x as dup } from "./index-CThpgBxo.js";
    import { t as y } from "./PercentageChart-BpId3ijo.js";
    var D = {
      components: {
        PercentageChart: y,
        ClipboardIcon: _,
        FirstAlias: dup,
        SecondAlias: dup,
      },
      methods: { fmt(v) { return m(v); } },
    };
    export default D;
  `;
  const eng = new BundleContextEngine({ 'AnonAddy.js': dashyLike });
  const mi = Object.fromEntries(eng.getMangledImports().map((r) => [r.local, r]));
  assert.equal(mi._.idiom_hint, 'ClipboardIcon', 'expected exact ClipboardIcon alias for mangled import `_`');
  assert.equal(mi._.idiom_rank, 2, 'expected rank-2 exact alias hint for `_`');
  assert.equal(mi.y.idiom_hint, 'PercentageChart', 'expected exact PercentageChart alias for mangled import `y`');
  assert.equal(mi.y.idiom_rank, 2, 'expected rank-2 exact alias hint for `y`');
  assert.equal(mi.dup, undefined, '3-char non-mangled local `dup` is not a mangled import');

  // Ambiguous registration under two distinct keys must NOT emit a conflicting alias.
  const ambig = `
    import { g as _ } from "./index-CThpgBxo.js";
    var D = { components: { IconA: _, IconB: _ } };
    export default D;
  `;
  const engA = new BundleContextEngine({ 'Ambig.js': ambig });
  const miA = Object.fromEntries(engA.getMangledImports().map((r) => [r.local, r]));
  assert.equal(miA._.idiom_hint, undefined, 'ambiguous dual-key import alias must not guess');
  console.log('PASS Harness-9: decomposed-container `{ PropKey: mangledImportLocal }` rank-2 alias extraction');
}
