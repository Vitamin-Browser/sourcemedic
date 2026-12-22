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

// Lifted code does what the shipped code does: each of these printed something else once.
{
  const { default: vm } = await import('node:vm');
  const { inspect } = await import('node:util');
  const run = (code) => {
    const out = [];
    try { vm.runInNewContext(code, { console: { log: (...a) => out.push(inspect(a)) } }, { timeout: 1000 }); }
    catch (error) { out.push(error.name); }
    return out.join('|');
  };
  const cff = (order, cases, tail = 'break') => `var o="${order}".split("|"),i=0;while(true){switch(o[i++]){${cases}}${tail}}`;
  const snippets = [
    'var a=1;if(a)var b=2;else var c=3;console.log(b,c)',
    'function f(){if(0){var y=2}y=3;return y}console.log(f(),typeof y)',
    'let x=1;function f(){if(true){let x=2;console.log(x)}return x}console.log(f())',
    'function f(){let x=1;if(true){let x=2;console.log(x)}return x}console.log(f())',
    'f();var a=1;function f(){console.log(a?1:2)}',
    'function f(c){if(c)var a=1;return a?1:2}console.log(f(0),f(1))',
    'var q={v:3,g(){return this===q}};console.log((true?q.g:0)())',
    'function f(undefined){return void 0===undefined}console.log(f(1))',
    'console.log(Object.is(0*-1,-0))',
    'function f(){("use "+"strict");return this===undefined}console.log(f())',
    'var a=1,b=2,c=3;console.log([(a<b,c>(1))].length,(a<b,c>(1)))',
    // Proxy dictionaries.
    'var o={and:function(a,b){return a&&b}};function t(n){console.log(n);return n>1}console.log(o.and(t(1),t(2)))',
    'var o={call:function(f){return f()}};var q={g(){return this===q}};console.log(o.call(q.g))',
    'var o={neg:a=>!a};console.log(o.neg(...[0]))',
    'var o={f:async(a,b)=>a+b};console.log(typeof o.f(1,2).then)',
    'function f(){var o={e:function(a,b){return a===b},n:function(a,b){return a&&b}};var x=1;return o.n(x,o.e(x,1))}console.log(f())',
    // Flattened control flow that is not one pass over the cases.
    `function f(){${cff('0|1|2', 'case "0":console.log(0);continue;case "1":console.log(1);break;case "2":console.log(2);continue')}}f()`,
    `function f(){${cff('1|0', 'case "0":console.log(0);continue;case "1":console.log(1);case "2":console.log(2);continue')}}f()`,
    `function f(){var o="0|1".split("|"),i=0;for(var k=0;k<3;k++){while(true){switch(o[i++]){case "0":console.log(k);continue;case "1":console.log("b");continue}break}}}f()`,
    // `const` would give each closure its own value.
    'function f(b){var r=[];var n=true,d=false,e=void 0;try{for(var s,i=b[Symbol.iterator]();!(n=(s=i.next()).done);n=true){var x=s.value;r.push(()=>x)}}catch(q){d=true;e=q}finally{try{if(!n&&i.return!=null)i.return()}finally{if(d)throw e}}return r.map(g=>g())}console.log(f([1,2]))',
    'function g(){}function f(a){g(a);a=[2];if(a){var a=3}return a}console.log(f(1))',
    'function g(){y=4;return y}function f(){return y=1,g();if(1){var y}}console.log(f(),typeof y)',
  ];
  for (const code of snippets) {
    const lifted = liftDeterministic(code, { simplify: true, normalizeCf: true, liftJsx: true, disambiguate: true });
    assert.equal(run(lifted.code), run(code), `${code}\n->\n${lifted.code}`);
  }
  assert.doesNotMatch(liftDeterministic(`function f(){${cff('1|0', 'case "0":console.log(0);continue;case "1":console.log(1);continue')}}`).code, /switch/);
  // The page's other scripts read a classic script's top-level names.
  assert.match(liftDeterministic('var o={url:"/api"};fetch(o.url)').code, /var o = /);

  const jsx = (code) => liftDeterministic(code, { liftJsx: true }).code.replace(/\s+/g, ' ');
  // The alias of a lowercase component holds the value the call read.
  assert.match(jsx('function f(o){const t=o?g:h;return jsx(t,{a:1})}'), /const t = o \? g : h; const T = t; return <T a=\{1\} \/>/);
  assert.match(jsx('function f(t){t=t||"x";return jsx(t,{a:1})}'), /jsx\(t,/);
  // Children and attributes compile back to the same values.
  assert.match(jsx('f(jsx("div",{title:"a &amp; b",children:"c &amp; d"}))'), /<div title=\{"a &amp; b"\}>\{"c &amp; d"\}<\/div>/);
  assert.match(jsx('f(jsx("a",{children:["x","y",null]}))'), /<a>x\{"y"\}\{null\}<\/a>/);
  assert.match(jsx('f(jsx("a",{children:"c",...p}))'), /jsx\("a"/);
  // React DOM's own `ownerDocument.createElement(type, {is})`.
  assert.match(jsx('function f(d,n,r){return d.createElement(n,{is:r.is})}'), /d\.createElement\(n,/);
  console.log('PASS lifted code behaves like the shipped code');
}
