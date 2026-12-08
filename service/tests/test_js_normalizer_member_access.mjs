// Regression: `o["x"]` used to throw (undefined RESERVED_AND_BUILTINS), so normalizeJs returned
// ok:false and the map pipeline silently fell back to un-normalized code for nearly every bundle.
import assert from 'node:assert/strict';
import { normalizeJs } from '../src/js_normalizer.mjs';

const res = normalizeJs('var o={};o["foo"]=1;o["class"]=2;o["default"]=3;o["a-b"]=4;o["0x"]=5;console.log(o["foo"]);');
assert.equal(res.ok, true, res.error);
assert.match(res.code, /o\.foo = 1/);
assert.match(res.code, /o\.class = 2/, 'reserved words are valid dotted property names');
assert.match(res.code, /o\.default = 3/);
assert.match(res.code, /o\["a-b"\] = 4/, 'non-identifier keys stay computed');
assert.match(res.code, /o\["0x"\] = 5/);
new Function(res.code); // still parses
console.log('js_normalizer member access: ok');
