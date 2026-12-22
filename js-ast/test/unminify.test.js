import test from 'node:test';
import assert from 'node:assert/strict';
import { unminifyJs, sourceTextHazards, parseJsSafe, mayReadFunctionSource } from '../index.js';

test('hold keeps an identifiable stringified function and pretty-prints the rest', () => {
  const src = 'var z=1e3;function a( b ){return b+1}console.log(a.toString())';
  assert.equal(
    unminifyJs(src).code,
    'var z = 1000;\nfunction a( b ){return b+1}\nconsole.log(a.toString());',
  );
});

test('fast pretty-prints even when a function is stringified', () => {
  const src = 'var z=1e3;function a( b ){return b+1}console.log(a.toString())';
  const { code } = unminifyJs(src, { mode: 'fast' });
  assert.match(code, /var z = 1000/);
  assert.match(code, /function a\(b\) \{\n {2}return b \+ 1;\n\}/);
});

test('safe leaves the file as shipped when a toString receiver is unknown', () => {
  const src = 'var z=1e3;function a(){return 1}console.log(g.toString())';
  assert.equal(unminifyJs(src, { mode: 'safe' }).code, src);
  assert.match(unminifyJs(src, { mode: 'hold' }).code, /var z = 1000/);
});

test('array and number toString are not treated as function source', () => {
  const src = 'var z=1e3;console.log([1,2].toString());console.log((1).toString())';
  assert.equal(sourceTextHazards(parseJsSafe(src)).sourceSensitive, false);
  assert.match(unminifyJs(src, { mode: 'safe' }).code, /var z = 1000/);
});

test('radix formatting and Object.prototype.toString are not function source', () => {
  const src = 'var z=1e3;console.log(z.toString(16));console.log(Math.random().toString(36));console.log(Object.prototype.toString.call(z));console.log(new Date().toString())';
  assert.equal(sourceTextHazards(parseJsSafe(src)).sourceSensitive, false);
  assert.match(unminifyJs(src, { mode: 'safe' }).code, /var z = 1000/);
});

test('safe still pretty-prints a file whose only toString reads are numbers', () => {
  const src = 'var z=1e3;function a(){return 1}console.log(z.toString(16),a())';
  assert.match(unminifyJs(src, { mode: 'safe' }).code, /function a\(\) \{\n {2}return 1;\n\}/);
});

test('Function.prototype.toString.call holds the argument function', () => {
  const src = 'var z=1e3;function a( b ){return b+1}console.log(Function.prototype.toString.call(a))';
  assert.match(unminifyJs(src).code, /function a\( b \)\{return b\+1\}/);
  assert.match(unminifyJs(src).code, /var z = 1000/);
});

test('mayReadFunctionSource is the cheap pre-check', () => {
  assert.equal(mayReadFunctionSource('var a=!0'), false);
  assert.equal(mayReadFunctionSource('a.toString()'), true);
});

test('unparseable input comes back unchanged', () => {
  const bad = unminifyJs('function (');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'function (');
});
