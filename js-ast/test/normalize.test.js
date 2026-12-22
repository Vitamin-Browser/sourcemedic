import test from 'node:test';
import assert from 'node:assert/strict';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { normalizeJs, parseJsSafe } from '../index.js';

test('structural rewrites', () => {
  const { ok, code } = normalizeJs('var a=1,b=!0,c=!1;a&&f(b);a?g():h();o["x"]=0x1f+1e3;s="\\x41";function k(){return f(),a}');
  assert.equal(ok, true);
  assert.match(code, /^var a = 1;\nvar b = true;\nvar c = false;\nif \(a\) \{\n {2}f\(b\);\n\}$/m);
  assert.match(code, /^if \(a\) \{\n {2}g\(\);\n\} else \{\n {2}h\(\);\n\}$/m);
  assert.match(code, /^o\.x = 31 \+ 1000;$/m);
  assert.match(code, /^s = "A";$/m);
  assert.match(code, /function k\(\) \{\n {2}f\(\);\n {2}return a;\n\}/);
});

test('member access: identifier keys become dotted, reserved words and builtins stay bracketed', () => {
  const { ok, code } = normalizeJs('o["foo"]=1;o["class"]=2;o["default"]=3;o["window"]=4;o["a-b"]=5;o["0x"]=6;');
  assert.equal(ok, true);
  assert.equal(code, 'o.foo = 1;\no["class"] = 2;\no["default"] = 3;\no["window"] = 4;\no["a-b"] = 5;\no["0x"] = 6;');
  new Function(code);
});

test('kept as written: `void 0`, `for` heads, top-level `return a, b`, JSX attribute strings', () => {
  assert.equal(normalizeJs('x=void 0').code, 'x = void 0;');
  assert.equal(normalizeJs('for(var i=0,j=1;i<j;i++);').code, 'for (var i = 0, j = 1; i < j; i++);');
  assert.equal(normalizeJs('return a,b').code, 'return a, b;');
  assert.match(normalizeJs('x=<a title="\\x41"/>').code, /title="\\x41"/);
});

test('comments follow split statements', () => {
  const { code } = normalizeJs('/* lead */ var a=1,b=2; // trail\n');
  assert.equal(code, '/* lead */\nvar a = 1;\nvar b = 2; // trail');
});

test('the code never depends on sourceMap, and the map addresses it', () => {
  const src = 'function a(b,c){return b.price*c+b.tax}var d=a({price:2,tax:1},3),e=!0;console.log(d,e);';
  const plain = normalizeJs(src);
  const mapped = normalizeJs(src, { sourceMap: true, sourceFileName: 'app.min.js' });
  assert.equal(plain.sourcemap, null);
  assert.equal(mapped.code, plain.code);
  assert.deepEqual(mapped.sourcemap.sources, ['app.min.js']);
  const trace = new TraceMap(mapped.sourcemap);
  const lines = mapped.code.split('\n');
  const line = lines.findIndex((l) => l.startsWith('var e')) + 1;
  assert.deepEqual(originalPositionFor(trace, { line, column: 4 }), { source: 'app.min.js', line: 1, column: src.indexOf('e=!0'), name: null });
});

test('empty, blank and unparseable input', () => {
  assert.deepEqual(normalizeJs(''), { ok: true, code: '', sourcemap: null });
  assert.deepEqual(normalizeJs('  \n'), { ok: true, code: '  \n', sourcemap: null });
  const bad = normalizeJs('var = = ;', { sourceMap: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'var = = ;');
  assert.ok(bad.error);
  assert.ok(bad.sourcemap.mappings, 'an identity map');
});

test('parseJsSafe recovers from errors and reads TypeScript and JSX', () => {
  assert.ok(parseJsSafe('let a: number = <b/>;').program.body.length);
  assert.ok(parseJsSafe('let a; let a;').errors.length > 0, 'a recoverable error is kept on ast.errors');
  assert.throws(() => parseJsSafe('a(;'));
});

// A minimal source-reflection analyzer: `f.toString()` on a function declared at the top level.
function toStringHazards(ast) {
  const fns = new Map(ast.program.body.filter((s) => s.type === 'FunctionDeclaration').map((s) => [s.id.name, s]));
  const regions = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
        && node.callee.property.name === 'toString' && node.callee.object.type === 'Identifier') {
      const fn = fns.get(node.callee.object.name);
      regions.push(fn ? [fn.start, fn.end] : [0, Infinity]);
    }
    for (const [k, v] of Object.entries(node)) if (!['loc', 'start', 'end', 'extra'].includes(k)) visit(v);
  };
  visit(ast.program);
  const hz = new Set();
  hz.sourceSensitive = regions.length > 0;
  hz.sourceRegions = regions;
  return hz;
}

test('hazards: a program reading function source comes back as shipped by default', () => {
  const src = 'var z=1e3;function a( b ){return b+1}console.log(a.toString())';
  assert.equal(normalizeJs(src, { hazards: toStringHazards }).code, src);
  const mapped = normalizeJs(src, { hazards: toStringHazards, sourceMap: true });
  assert.equal(mapped.code, src);
  assert.ok(mapped.sourcemap.mappings);
});

test('holdSourceRegions: the read function keeps its text, the code around it is normalized', () => {
  const opts = { hazards: toStringHazards, holdSourceRegions: true };
  const reflective = 'function a( b ){return b+1}console.log(a.toString())';
  assert.equal(normalizeJs(reflective, opts).code, 'function a( b ){return b+1}\nconsole.log(a.toString());');
  const src = 'var z=1e3,y=!0;' + reflective + ';function c(d){return d,!1}';
  const plain = normalizeJs(src, opts);
  assert.equal(plain.code, 'var z = 1000;\nvar y = true;\nfunction a( b ){return b+1}\nconsole.log(a.toString());\nfunction c(d) {\n  d;\n  return false;\n}');
  const mapped = normalizeJs(src, { ...opts, sourceMap: true, sourceFileName: 'in.js' });
  assert.equal(mapped.code, plain.code);
  // The held text maps onto itself token by token; the code after it is still mapped.
  const trace = new TraceMap(mapped.sourcemap);
  const heldLine = mapped.code.split('\n').indexOf('function a( b ){return b+1}') + 1;
  assert.deepEqual(originalPositionFor(trace, { line: heldLine, column: 12 }), { source: 'in.js', line: 1, column: src.indexOf('b ){'), name: null });
  const cLine = mapped.code.split('\n').indexOf('function c(d) {') + 1;
  assert.equal(originalPositionFor(trace, { line: cLine, column: 9 }).column, src.indexOf('c(d)'));
  // A multi-line held function keeps its lines.
  const multi = 'var q=1,r=2;function a(b){\n  return b+1 }\nconsole.log(a.toString())';
  assert.equal(normalizeJs(multi, opts).code, 'var q = 1;\nvar r = 2;\nfunction a(b){\n  return b+1 }\nconsole.log(a.toString());');
});

test('holdSourceRegions falls back to the input when a region cannot be held', () => {
  const opts = { hazards: toStringHazards, holdSourceRegions: true };
  const unknown = 'var z=1e3;console.log(g.toString())'; // [0, Infinity]
  assert.equal(normalizeJs(unknown, opts).code, unknown);
  const exported = 'var z=1e3;export function a( b ){return b}console.log(a.toString())';
  const hz = (ast) => {
    const fn = ast.program.body[1].declaration;
    return Object.assign(new Set(), { sourceSensitive: true, sourceRegions: [[fn.start, fn.end]] });
  };
  assert.equal(normalizeJs(exported, { hazards: hz, holdSourceRegions: true }).code, exported);
  const stray = (ast) => Object.assign(new Set(), { sourceSensitive: true, sourceRegions: [[1, 2]] });
  assert.equal(normalizeJs('var a=1,b=2', { hazards: stray, holdSourceRegions: true }).code, 'var a=1,b=2');
});

test('a parenthesized string statement never becomes a directive', () => {
  for (const src of ['function f(){("use strict"),g();return this}', 'function f(){("use strict");return this}', '("use strict"),g();']) {
    const { code } = normalizeJs(src);
    assert.equal(parseJsSafe(code).program.directives.length, 0, code);
    assert.match(code, /\("use strict"\);/);
    assert.equal(normalizeJs(code).code, code);
  }
  assert.match(normalizeJs('function f(){("use strict"),0;return this===void 0}').code, /\("use strict"\);\n {2}0;/);
  assert.match(normalizeJs('"use strict";f()').code, /^"use strict";\n+f\(\);$/);
});

test('comparisons that look like a TypeScript generic call are read as JavaScript', () => {
  const { code } = normalizeJs('var a=1,b=2,c=3,n=(...z)=>z.length;var r=n((a<b,c>(1)))');
  assert.equal(new Function(`${code}\nreturn r;`)(), 1);
  assert.ok(parseJsSafe('let a = f<b, c>(d); let e: number = 1;').program.body.length, 'TypeScript still parses');
});

test('map lines are JavaScript lines: U+2028, U+2029 and a lone CR end one', () => {
  const lines = (s) => s.split(/\r\n|[\n\r\u2028\u2029]/);
  const at = (s, text) => { const line = lines(s).findIndex((l) => l.includes(text)); return { line: line + 1, column: lines(s)[line].indexOf(text) }; };
  for (const sep of ['\u2028', '\u2029']) {
    const src = `var a="x${sep}y",b=2;\nfunction last(d){return d+b}`;
    const { code, sourcemap } = normalizeJs(src, { sourceMap: true });
    const got = originalPositionFor(new TraceMap(sourcemap), at(code, 'last'));
    assert.deepEqual({ line: got.line, column: got.column }, at(src, 'last'));
  }
  const held = 'var z=1e3;function a( b ){\r return b+1}console.log(a.toString());function last(){}';
  const out = normalizeJs(held, { sourceMap: true, holdSourceRegions: true, hazards: toStringHazards });
  const got = originalPositionFor(new TraceMap(out.sourcemap), at(out.code, 'last'));
  assert.deepEqual({ line: got.line, column: got.column }, at(held, 'last'));
});
