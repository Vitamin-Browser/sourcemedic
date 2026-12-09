import test from 'node:test';
import assert from 'node:assert/strict';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import {
  normalizeJs, applyJsManifest, buildShippedMap, parseJsSafe, indexScopes, findEvalScopes,
  collectFreeGlobalsByScope, RESERVED_AND_BUILTINS, BROWSER_GLOBALS, traverse,
} from '../index.js';

test('scoped, line-keyed and bare keys rename with exact span edits', () => {
  const code = 'function a(b, c) {\n  return b.price * c;\n}\nvar d = a({ price: 2 }, 3);\n';
  const out = applyJsManifest(code, { a: 'total', 's1:b': 'item', 'c@1': 'quantity', 'd@4': 'result' });
  assert.equal(out.ok, true);
  assert.equal(out.code, 'function total(item, quantity) {\n  return item.price * quantity;\n}\nvar result = total({ price: 2 }, 3);\n');
  assert.equal(out.stats.applied, 4);
  assert.equal(out.stats.syntax_verified, true);
  assert.deepEqual(out.stats.applied_map, { 's0:a': 'total', 's0:d': 'result', 's1:b': 'item', 's1:c': 'quantity' });
});

test('collisions are skipped, or disambiguated on request', () => {
  const code = 'var a = 1;\nfunction f(b) {\n  return a + b;\n}\n';
  const skipped = applyJsManifest(code, { 's1:b': 'a', document: 'x' });
  assert.equal(skipped.code, code);
  assert.equal(skipped.stats.collisions, 1);
  assert.equal(skipped.stats.collision_details[0].reason, 'outer_ref_shadow_collision');
  const fixed = applyJsManifest(code, { 's1:b': 'a' }, { disambiguate: true });
  assert.match(fixed.code, /function f\(a2\) \{\n {2}return a \+ a2;/);
  assert.equal(applyJsManifest('var a = 1;', { a: 'status' }).stats.collision_details[0].reason, 'global_shadow_collision', 'host globals are never shadowed');
  assert.equal(applyJsManifest('var a = 1;', { a: 'class' }).stats.invalid_names, 1);
});

test('shorthand properties, exports and eval scopes', () => {
  const sh = applyJsManifest('var a = 1;\nvar o = { a };\n', { a: 'count' });
  assert.equal(sh.code, 'var count = 1;\nvar o = { a: count };\n');
  const ex = applyJsManifest('export const a = 1;\n', { a: 'count' });
  assert.equal(ex.code, 'const count = 1;\nexport { count as a };\n');
  const ev = applyJsManifest('function f(a) {\n  return eval("a");\n}\n', { 's1:a': 'x' });
  assert.equal(ev.stats.applied, 0);
});

test('hazards protect bindings, extend adds edits, propRenames rename property positions', () => {
  const code = 'var a = 1;\nvar b = { k: a };\nb.k++;\n';
  const hazards = () => ({ has: (binding) => binding.identifier?.name === 'a' });
  const out = applyJsManifest(code, { a: 'x', b: 'box' }, {
    hazards,
    propRenames: { k: 'key' },
    extend: ({ ms, stats }) => { ms.appendLeft(code.length, '// extended\n'); stats.extended = true; },
  });
  assert.equal(out.code, 'var a = 1;\nvar box = { key: a };\nbox.key++;\n// extended\n');
  assert.deepEqual(out.stats.reflection_excluded_bindings, ['s0:a']);
  assert.equal(out.stats.props_applied, 2);
  assert.equal(out.stats.extended, true);
  const veto = applyJsManifest(code, { b: 'box' }, { hazards: () => ({ sourceSensitive: true }) });
  assert.equal(veto.code, code);
  assert.equal(veto.stats.noop_reason, 'observed_function_source');
});

test('a rename that breaks the syntax is refused', () => {
  const out = applyJsManifest('var a = 1;\n', {}, { extend: ({ ms }) => ms.appendLeft(0, '(') });
  assert.equal(out.ok, false);
  assert.match(out.error, /post_rename_syntax_error/);
});

test('the rename map chains through the normalize map to the shipped code', () => {
  const shipped = 'function a(b,c){return b.price*c+b.tax}var d=a({price:2,tax:1},3);console.log(d);';
  const norm = normalizeJs(shipped, { sourceMap: true });
  const out = applyJsManifest(norm.code, { a: 'total', 's1:b': 'item', 's1:c': 'quantity', d: 'result' }, { virtualPath: 'src/app.js', normSourceMap: norm.sourcemap });
  assert.equal(out.stats.sourcemap_chained, true);
  const trace = new TraceMap(out.sourcemap);
  assert.deepEqual(originalPositionFor(trace, { line: 1, column: 9 }), { source: 'original.min.js', line: 1, column: 9, name: 'a' });
  const { map, report } = buildShippedMap({ shipped, file: 'app.min.js', modules: [{ path: 'src/app.js', code: out.code, map: out.sourcemap }] });
  assert.equal(report.ok, true);
  assert.ok(report.mapped > 10);
  assert.deepEqual(map.sourcesContent, [out.code]);
  assert.deepEqual(originalPositionFor(new TraceMap(map), { line: 1, column: 9 }), { source: 'src/app.js', line: 1, column: 9, name: 'total' });
});

test('buildShippedMap pairs token streams only when they agree', () => {
  const shipped = 'var a=1;f(a);';
  const ok = buildShippedMap({ shipped, modules: [{ path: 'm.js', code: 'var count=1;f(count);' }] });
  assert.equal(ok.report.ok, true);
  const mismatch = buildShippedMap({ shipped, modules: [{ path: 'm.js', code: 'var count = 1;\nif (x) f(count);' }] });
  assert.deepEqual(mismatch, { map: null, report: { ok: false, error: 'no_tokens_aligned' } });
});

test('scope primitives', () => {
  const ast = parseJsSafe('var g;function f(a){return a+h}function e(){with(o){x}}eval("1")');
  const { scopeToId, idToScope } = indexScopes(ast);
  assert.deepEqual([...idToScope.keys()], ['s0', 's1', 's2', 's3']); // program, f, e, the `with` block
  assert.equal(scopeToId.get(idToScope.get('s1')), 's1');
  assert.ok(Object.hasOwn(idToScope.get('s1').bindings, 'a'));
  const evalScopes = findEvalScopes(ast);
  assert.ok(evalScopes.has(idToScope.get('s0')) && evalScopes.has(idToScope.get('s2')));
  assert.ok(!evalScopes.has(idToScope.get('s1')));
  const free = collectFreeGlobalsByScope(ast);
  assert.ok(free.get(idToScope.get('s1')).has('h'));
  assert.ok(free.get(idToScope.get('s0')).has('h') && free.get(idToScope.get('s0')).has('o'));
  assert.ok(RESERVED_AND_BUILTINS.has('class') && BROWSER_GLOBALS.has('location'));
});

test('the exported traverse sees the same Scope objects as the scope primitives', () => {
  const ast = parseJsSafe('function f(a){return a}');
  const { scopeToId } = indexScopes(ast);
  const seen = [];
  traverse(ast, { Function(p) { seen.push(scopeToId.get(p.scope)); } });
  assert.deepEqual(seen, ['s1']);
});
