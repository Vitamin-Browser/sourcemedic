// Source maps anchored to the shipped asset: alignment, validation, native-map checks and the
// deobfuscation map chain.
import assert from 'node:assert/strict';
import remapping from '@jridgewell/remapping';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { transformSync } from 'esbuild';
import { alignTokens, buildReadableMap, buildShippedMap, checkNativeMap, lexJs, validateShippedMap } from '../src/source_map_tools.mjs';
import { deobfuscateJs } from '../src/deobfuscator.mjs';
import { normalizeJs } from '@vitamin-browser/js-ast';

const shipped = 'function a(b,c){return b.price*c+b.tax}var d=a({price:2,tax:1},3);console.log(d);';
const recovered = 'function total(item, quantity) {\n  return item.price * quantity + item.tax;\n}\nvar result = total({\n  price: 2,\n  tax: 1\n}, 3);\nconsole.log(result);\n';

{
  const { map, report } = buildShippedMap({ shipped, file: 'app.min.js', modules: [{ path: 'src/app.js', code: recovered }] });
  assert.equal(report.ok, true);
  assert.equal(report.coverage, 1);
  assert.equal(report.identifier_coverage, 1);
  assert.deepEqual(map.sourcesContent, [recovered]);
  const trace = new TraceMap(map);
  assert.deepEqual(originalPositionFor(trace, { line: 1, column: 9 }), { source: 'src/app.js', line: 1, column: 9, name: 'total' });
  assert.equal(originalPositionFor(trace, { line: 1, column: 11 }).name, 'item');
  // A map whose content no longer matches is reported, not trusted.
  const shifted = { ...map, sourcesContent: [recovered.replace('total(item', 'total (item')] };
  assert.equal(validateShippedMap(shipped, shifted).ok, false);
  const readable = new TraceMap(buildReadableMap({ recovered, recoveredPath: 'src/app.js', shipped, shippedPath: 'app.min.js' }));
  assert.deepEqual(originalPositionFor(readable, { line: 1, column: 9 }), { source: 'app.min.js', line: 1, column: 9, name: 'a' });
}

{
  // A renamed identifier is not paired with an unrelated decoder call.
  const rec = lexJs('const o = { place: "x", text: "y" };');
  const shp = lexJs('const o={[_0x12(0x1a)]:"x",[_0x12(0x1b)]:"y"};');
  for (const [i, j] of alignTokens(rec, shp)) assert.ok(!(rec[i].value === 'place' && shp[j].value === '_0x12'));
}

{
  // Two modules of one bundle share the shipped asset without overlapping.
  const bundle = 'var m1=function(a){return a*2},m2=function(b){return b+"!"};console.log(m1(2),m2("hi"));';
  const { map, report } = buildShippedMap({ shipped: bundle, file: 'bundle.js', modules: [
    { path: 'src/double.js', code: 'var m1 = function (value) {\n  return value * 2;\n};\n' },
    { path: 'src/shout.js', code: 'var m2 = function (text) {\n  return text + "!";\n};\nconsole.log(m1(2), m2("hi"));\n' },
  ] });
  assert.equal(report.ok, true);
  assert.deepEqual(map.sources, ['src/double.js', 'src/shout.js']);
  const trace = new TraceMap(map);
  assert.equal(originalPositionFor(trace, { line: 1, column: 16 }).name, 'value');
  assert.equal(originalPositionFor(trace, { line: 1, column: 16 }).source, 'src/double.js');
}

{
  // A native map from a real build passes; one for another asset does not.
  const built = transformSync('export function addOne(amount: number) {\n  return amount + 1;\n}\n', { loader: 'ts', minify: true, sourcemap: 'external', sourcefile: 'app.ts' });
  const check = checkNativeMap(built.code, built.map);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(check.out_of_bounds, 0);
  assert.equal(checkNativeMap('x', built.map).ok, false);
  assert.equal(checkNativeMap(built.code, '{not json').ok, false);
}

{
  // Deobfuscation keeps a map, so the chain reaches the shipped bytes.
  const obfuscated = "var _0x1a=['log','hello'];(function(_0x2b,_0x3c){var _0x4d=function(_0x5e){while(--_0x5e){_0x2b['push'](_0x2b['shift']());}};_0x4d(++_0x3c);}(_0x1a,0x1));var _0x6f=function(_0x2b,_0x3c){_0x2b=_0x2b-0x0;var _0x4d=_0x1a[_0x2b];return _0x4d;};function greet(_0x7a){console[_0x6f('0x0')](_0x7a);}greet(_0x6f('0x1'));";
  const d = await deobfuscateJs(obfuscated, { force: true, withMap: true, sourceFileName: 'app.js' });
  if (d.deobfuscated) {
    assert.ok(d.map, 'webcrack output carries a map');
    assert.equal(d.map.sourcesContent[0], obfuscated);
    const norm = normalizeJs(d.code, { sourceMap: true });
    const { report } = buildShippedMap({ shipped: obfuscated, file: 'app.js',
      modules: [{ path: 'src/app.js', code: norm.code, map: remapping([norm.sourcemap, d.map], () => null) }] });
    assert.equal(report.ok, true);
    assert.equal(report.modules[0].method, 'exact');
    assert.ok(report.identifiers_mapped > 0);
  } else {
    console.log('skip: isolation unavailable for webcrack', d.error || '');
  }
}
// Two units of a module far apart in the bundle: the alignment between them needs little memory
// (18,000 tokens once took 2.7 GB).
{
  const between = Array.from({ length: 2000 }, (_, i) => `q(${i % 7},a+${i % 5});`).join('');
  const recovered = lexJs('alpha(1,"first");k(beta,cat);omega(2,"last");');
  const shipped = lexJs(`alpha(1,"first");k(b,c);${between}omega(2,"last");`);
  const before = process.memoryUsage().arrayBuffers;
  const pairs = alignTokens(recovered, shipped);
  assert.ok(process.memoryUsage().arrayBuffers - before < 200e6);
  assert.equal(pairs.length, recovered.length);
  for (const [i, j] of pairs) assert.equal(recovered[i].kind, shipped[j].kind);
}
{
  // Harness-6: lifted-to-shipped chain with `sameIdentifiers: true` never pairs short condition
  // identifiers (`d`, `t`, `n`) with branch-body identifiers (`o`, `v`, `l`, `e`) across
  // ternary/logical-AND -> `if (...) { ... }` lifting.
  const shipped = 'r.addEventListener("click",()=>{d=!d,d?(o.value="",n.querySelector("button").click()):v()});';
  const lifted = 'r.addEventListener("click", () => {\n  d = !d;\n  if (d) {\n    o.value = "";\n    n.querySelector("button").click();\n  } else {\n    v();\n  }\n});';
  const recovered = 'shelf.addEventListener("click", () => {\n  reversed = !reversed;\n  if (reversed) {\n    search.value = "";\n    filters.querySelector("button").click();\n  } else {\n    renderTiles();\n  }\n});';
  const { map, report } = buildShippedMap({
    shipped,
    file: 'notebook.js',
    modules: [{ path: 'src/notebook.js', code: recovered }],
    chain: [{ code: lifted, sameIdentifiers: true }],
  });
  assert.equal(report.ok, true);
  const trace = new TraceMap(map);
  const colO = shipped.indexOf('o.value');
  const colV = shipped.indexOf('v()');
  assert.equal(originalPositionFor(trace, { line: 1, column: colO }).name, 'search', 'o.value must map to search, not reversed');
  assert.equal(originalPositionFor(trace, { line: 1, column: colV }).name, 'renderTiles', 'v() must map to renderTiles, not reversed');
}
console.log('source map tests passed');
