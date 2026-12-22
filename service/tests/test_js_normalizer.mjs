// The service's Layer-1 normalization (`@vitamin-browser/js-ast` with SourceMedic's rename hazards),
// as the daemon's `normalized-map` runs it.
import assert from 'node:assert/strict';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { normalizeJs } from '@vitamin-browser/js-ast';
import { dispatch } from '../src/ast_rpc_daemon.mjs';
import { protectedRenameBindings } from '../src/rename_hazards.mjs';

const normalize = (code, options = {}) => normalizeJs(code, { hazards: protectedRenameBindings, holdSourceRegions: true, ...options });

// Regression: `o["x"]` used to throw (undefined RESERVED_AND_BUILTINS), so normalization returned
// ok:false and the map pipeline silently fell back to un-normalized code for nearly every bundle.
const res = normalize('var o={};o["foo"]=1;o["class"]=2;o["default"]=3;o["a-b"]=4;o["0x"]=5;console.log(o["foo"]);');
assert.equal(res.ok, true, res.error);
assert.match(res.code, /o\.foo = 1/);
assert.match(res.code, /o\["class"\] = 2/, 'reserved words and builtins keep bracket form');
assert.match(res.code, /o\["default"\] = 3/);
assert.match(res.code, /o\["a-b"\] = 4/, 'non-identifier keys stay computed');
assert.match(res.code, /o\["0x"\] = 5/);
new Function(res.code); // still parses

// A stringified function keeps its exact text and maps onto itself; the rest is normalized and mapped.
const shipped = 'var z=1e3,y=!0;function a( b ){return b+1}console.log(a.toString(),z)';
const held = normalize(shipped, { sourceMap: true, sourceFileName: 'app.min.js' });
assert.equal(held.code, 'var z = 1000;\nvar y = true;\nfunction a( b ){return b+1}\nconsole.log(a.toString(), z);');
const trace = new TraceMap(held.sourcemap);
assert.deepEqual(originalPositionFor(trace, { line: 3, column: 12 }), { source: 'app.min.js', line: 1, column: shipped.indexOf('b ){'), name: null });
assert.equal(originalPositionFor(trace, { line: 4, column: 0 }).column, shipped.indexOf('console'));
// A method's source cannot be held apart from its object: nothing is reprinted.
const method = 'var z=1e3;var o={m( x ){return x}};console.log(o.m.toString())';
assert.equal(normalize(method).code, method);
assert.equal(normalize('var z=1e3;var o={m:function( x ){return x}};console.log(String(o.m))').code,
  'var z = 1000;\nvar o = {\n  m: function( x ){return x}\n};\nconsole.log(String(o.m));');
// Editing path: cheap hold unminify, without the precise analyzer.
const edited = await dispatch('unminify', { code: 'var z=1e3;function a( b ){return b+1}console.log(a.toString())' });
assert.equal(edited.ok, true);
assert.equal(edited.code, 'var z = 1000;\nfunction a( b ){return b+1}\nconsole.log(a.toString());');
const fast = await dispatch('unminify', { code: 'var z=1e3;console.log(z.toString(16))', mode: 'safe' });
assert.match(fast.code, /var z = 1000/);
console.log('js_normalizer: ok');
