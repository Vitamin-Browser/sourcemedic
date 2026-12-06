import assert from 'node:assert/strict';
import {simplifyAst, normalizeControlFlow, liftJsxCalls, liftDeterministic} from '../src/deterministic_lifter.mjs';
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


console.log(`${passed} 3-layer pipeline tests passed`);
