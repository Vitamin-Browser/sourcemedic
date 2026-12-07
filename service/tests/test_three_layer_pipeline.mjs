import assert from 'node:assert/strict';
import {simplifyAst, normalizeControlFlow, liftJsxCalls, liftDeterministic, identifyCompilerHelper} from '../src/deterministic_lifter.mjs';
import {extractSemanticFactors, extractCallerContext} from '../src/semantic_factor_extractor.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('ok', name);
}

await test('Layer 1: simplifyAst + normalizeControlFlow folds obfuscated arithmetic, comma sequences, and guard ifs', () => {
  const src = 'function f(x){if(0x2+0x3===5){return a(),b(),x?c():d();}return !0;}';
  const r = liftDeterministic(src, {simplify: true, normalizeCf: true, liftJsx: false});
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.ok(!r.code.includes('0x2'));
  assert.ok(r.code.includes('a();') && r.code.includes('b();'));
});

await test('Layer 1: liftJsxCalls reconstructs automatic & classic JSX and auto-aliases lowercase component bindings', () => {
  const autoSrc = '({ label, className, ...props }) => xe.jsxs(Vre, { className, children: [xe.jsx(fve, { size: 4 }), xe.jsx("span", { children: label })] })';
  const r = liftJsxCalls(autoSrc);
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(r.aliases.fve, 'Fve');
  assert.ok(r.code.includes('const Fve = fve;'));
  assert.ok(r.code.includes('<Vre'));
  assert.ok(r.code.includes('<Fve size={4} />'));
  assert.ok(r.code.includes('<span>{label}</span>'));

  const classicSrc = 'function Card(title) { return React.createElement(Fragment, null, React.createElement("h1", null, title)); }';
  const r2 = liftJsxCalls(classicSrc);
  assert.equal(r2.ok, true);
  assert.ok(r2.code.includes('<><h1>{title}</h1></>'));
});

await test('Layer 2: extractSemanticFactors finds call-site arg<->param agreement, destructuring priors, and AST roles', () => {
  const chunk = `
    function processItems(a, b, c) {
      const { total: t } = b;
      if (!c) return a.map(x => x * 2);
      return t;
    }
    function caller(items, summary, isEnabled) {
      return processItems(items, summary, isEnabled);
    }
  `;
  const f = extractSemanticFactors(chunk);
  assert.equal(f.ok, true);
  assert.equal(f.destructure_priors.t, 'total');
  assert.equal(f.role_priors.a?.kind, 'collection');
  assert.ok(f.agreement_edges.some(e => (e.u === 'items' && e.v === 'a') || (e.u === 'a' && e.v === 'items')));
  assert.ok(f.agreement_edges.some(e => (e.u === 'isEnabled' && e.v === 'c') || (e.u === 'c' && e.v === 'isEnabled')));
  const snippets = extractCallerContext(chunk, 'processItems', {start: 0, end: 140});
  assert.ok(snippets.some(s => s.includes('processItems(items, summary, isEnabled)')));
});


await test('Layer 1: lifts SWC ES5 Symbol.iterator for-of boilerplate and identifies SWC/Babel helpers', () => {
  const swcForOf = `function sumItems(t){var s=0,n=!0,a=!1,i=void 0;try{for(var o,l=t[Symbol.iterator]();!(n=(o=l.next()).done);n=!0){var d=o.value;s+=d}}catch(e){a=!0,i=e}finally{try{n||null==l.return||l.return()}finally{if(a)throw i}}return s}`;
  const lifted = liftDeterministic(swcForOf);
  assert.equal(lifted.ok, true);
  assert.equal(lifted.changed, true);
  assert.ok(!lifted.code.includes('Symbol.iterator'), `expected Symbol.iterator lifted, got:\n${lifted.code}`);
  assert.ok(/for\s*\(\s*(?:const|var)\s+d\s+of\s+t\s*\)/.test(lifted.code), `expected for-of loop, got:\n${lifted.code}`);

  const arrLike = 'function e(e,t){(null==t||t>e.length)&&(t=e.length);for(var r=0,n=Array(t);r<t;r++)n[r]=e[r];return n}';
  assert.equal(identifyCompilerHelper(arrLike)?.name, '_arrayLikeToArray');
  const spread = 'function r(t){return function(t){if(Array.isArray(t))return e(t)}(t)||function(e){if("u">typeof Symbol&&null!=e[Symbol.iterator]||null!=e["@@iterator"])return Array.from(e)}(t)||n(t)}';
  assert.equal(identifyCompilerHelper(spread)?.name, '_toConsumableArray');
  assert.equal(identifyCompilerHelper('function add(a, b) { return a + b; }'), null);
});

await test('Layer 1: lifts Closure ADVANCED push.call idiom and splits dead-overwritten local slots', () => {
  const src = `function g(a){a=compute(a);var d=[];d.push.call(d,a.score);a=JSON.stringify({ok:d.length});window.u=a;return d.length}`;
  const lifted = liftDeterministic(src);
  assert.equal(lifted.ok, true);
  assert.equal(lifted.changed, true);
  assert.ok(!lifted.code.includes('.push.call('), `expected push.call normalized, got:\n${lifted.code}`);
  assert.ok(lifted.code.includes('d.push(a_'), `expected d.push with split slot, got:\n${lifted.code}`);
  assert.ok(/let\s+a_\d+\s*=\s*JSON\.stringify/.test(lifted.code), `expected split JSON payload slot, got:\n${lifted.code}`);
});

await test('Layer 1: disambiguates shadowed local/param bindings when disambiguate=true', () => {
  const shadowed = `function e(e, t) { const r = (e) => e + t; return r(e); }`;
  const r1 = liftDeterministic(shadowed, { disambiguate: true });
  assert.equal(r1.ok, true);
  assert.ok(/function e\(e_1,\s*t\)/.test(r1.code), `expected param e disambiguated, got:\n${r1.code}`);
  assert.ok(/e_2\s*=>\s*e_2\s*\+\s*t/.test(r1.code) || /\(e_2\)\s*=>\s*e_2\s*\+\s*t/.test(r1.code), `expected inner arrow e disambiguated, got:\n${r1.code}`);

  // Default (normalized-map) leaves bindings untouched (0 spurious renames).
  const r2 = liftDeterministic(shadowed);
  assert.ok(!r2.code.includes('e_1'), `expected default normalized lift not to rename bindings, got:\n${r2.code}`);
});

console.log(`${passed} 3-layer pipeline tests passed`);
