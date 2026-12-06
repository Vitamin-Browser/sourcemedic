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
