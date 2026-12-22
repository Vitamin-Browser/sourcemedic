import assert from 'node:assert/strict';
import { deobfuscateJs, deobfuscateJsConfuser, detectObfuscation } from '../src/deobfuscator.mjs';
import { isObfuscatorScaffoldingUnit } from '../src/global_propagator.mjs';
import { buildShippedMap } from '../src/source_map_tools.mjs';
import { simplifyAst, liftDeterministic } from '../src/deterministic_lifter.mjs';
import { assessUnit } from '../src/structural_rename.mjs';

// Rewrites like these are tested in Bubblewrap; without it they must stay untested.
function assertChecked(check) {
  if (/sandbox_unavailable/.test(JSON.stringify(check))) { assert.notEqual(check.tier, 'tested'); return; }
  assert.ok(['proven', 'tested'].includes(check.tier), `expected proven/tested, got ${check.tier}: ${JSON.stringify(check.issues)}`);
}

// 1. detectObfuscation catches unicode escapes + Dean Edwards packer + js-confuser base91 + mangled rotators
assert.equal(detectObfuscation('var a = "\\u0068\\u0065\\u006c\\u006c\\u006f\\u0020\\u0077\\u006f\\u0072\\u006c\\u0064";' + ' '.repeat(200)), true);
assert.equal(detectObfuscation('eval(function(p,a,c,k,e,d){return p}("hello",10,10,"a|b".split("|"),0,{}));' + ' '.repeat(200)), true);
assert.equal(detectObfuscation('var b=(a&8191)>88?13:14;' + ' '.repeat(200)), true);
assert.equal(detectObfuscation('(function(a,b){while(!![]){if(parseInt(a(1))===b)break;else c.push(c.shift())}})(x,1);' + ' '.repeat(200)), true);
assert.equal(detectObfuscation('function add(a, b) { return a + b; }'), false);

// 2. simplifyAst normalizes unicode escapes, hex numbers, splitStrings, computed members, and proxy objects
{
  const obf = `function f(a, b) {
    const _0x1 = {
      "\\x61\\x64\\x64": function(x, y) { return x + y; },
      "\\u0074\\u0061\\u0067": "to" + "tal"
    };
    return { label: _0x1["\\u0074\\u0061\\u0067"], sum: _0x1["add"](a["\\x76\\x61\\x6c"], b + 0x10) };
  }`;
  const res = simplifyAst(obf);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.ok(!res.code.includes('_0x1'), 'proxy object completely inlined and removed');
  assert.ok(res.code.includes('"total"'), 'splitStrings folded');
  assert.ok(res.code.includes('a.val'), 'computed member normalized to dot access');
  assert.ok(res.code.includes('b + 16'), 'hex literal normalized to decimal');
  // Verify runtime differential equivalence via assessUnit!
  const check = assessUnit(obf, res.code, { allowTested: true });
  assertChecked(check);
}

// 3. simplifyAst unrolls `"2|0|1".split("|")` control-flow flattening dispatchers
{
  const cff = `function calc(x) {
    const _0xord = "2|0|1".split("|");
    let _0xi = 0;
    var y;
    while (!![]) {
      switch (_0xord[_0xi++]) {
        case "0":
          y = y * 2;
          continue;
        case "1":
          return y + 1;
        case "2":
          y = x + 3;
          continue;
      }
      break;
    }
  }`;
  const res = liftDeterministic(cff);
  assert.equal(res.ok, true);
  assert.ok(!res.code.includes('switch'), 'CFF switch unrolled');
  assert.ok(!res.code.includes('_0xord'), 'CFF order array removed');
  assert.ok(res.code.includes('y = x + 3'), 'case 2 placed first');
  const check = assessUnit(cff, res.code, { allowTested: true });
  assertChecked(check);
}

// 4. Regression: rebindGlobals must never allow a free outer name (e.g. `p`) to be captured by a local param `p` in `tested` tier
{
  const orig = 'function u(e = s()) { return PLACES.filter(t => { const [n, o] = p(t.x, t.y, e); return t.years.includes(e.year) && n >= 0 && n <= e.width && o >= 0 && o <= e.height; }); }';
  const cand = 'function visiblePlaces(sheet = activeSheet()) { return PLACES.filter(p => { const [sx, sy] = mapToSheet(p.x, p.y, sheet); return p.years.includes(sheet.year) && sx >= 0 && sx <= sheet.width && sy >= 0 && sy <= sheet.height; }); }';
  const check = assessUnit(orig, cand, { allowTested: true });
  assert.notEqual(check.tier, 'tested', 'must not accept scope-captured rebindGlobals output as tested');
  assert.ok(!check.code.includes('p(p.x'), `captured outer call p(p.x) leaked into verified code:\n${check.code}`);
  assert.equal(check.rejected_names?.t?.reason, 'shadows_global');
}

// Webcrack runs in Bubblewrap only.
const noSandbox = /isolation_unavailable/.test((await deobfuscateJs('var a = 1;', { force: true })).error || '');
if (noSandbox) console.log('SKIP webcrack and runtime comparison: no Bubblewrap');

// 5. Deobfuscation handles >64KB withMap replies and obfuscator toString scaffolding without truncating or skipping
if (!noSandbox) {
  const bigPad = Array.from({ length: 1400 }, (_, i) => `console.log("item_${i}_${'x'.repeat(24)}");`).join('');
  const obfSelfDefend = `var _0x1a01=['toString','search','hello_world','log'];(function(_0x2b02,_0x3c03){var _0x4d04=function(_0x5e05){while(--_0x5e05){_0x2b02['push'](_0x2b02['shift']());}};_0x4d04(++_0x3c03);}(_0x1a01,0x1));var _0x6f06=function(_0x2b02,_0x3c03){_0x2b02=_0x2b02-0x0;var _0x4d04=_0x1a01[_0x2b02];return _0x4d04;};var _0x7a07=(function(){return function(_0x8b08,_0x9c09){return _0x9c09;};}());var _0xaa10=_0x7a07(this,function(){return _0xaa10[_0x6f06('0x0')]()[_0x6f06('0x1')]('(((.+)+)+)+$')[_0x6f06('0x0')]().constructor(_0xaa10)[_0x6f06('0x1')]('(((.+)+)+)+$');});_0xaa10();function _0xbb11(_0xcc12){console[_0x6f06('0x3')](_0x6f06('0x2'),_0xcc12);}${bigPad}`;
  const res = await deobfuscateJs(obfSelfDefend, { withMap: true, sourceFileName: 'big.js' });
  assert.equal(res.deobfuscated, true, `expected deobfuscated=true, got ${JSON.stringify({ deobfuscated: res.deobfuscated, error: res.error, preserved: res.preserved_source_reflection })}`);
  assert.ok(res.map && res.map.sourcesContent?.[0] === obfSelfDefend, 'withMap reply preserved cleanly over 64KB');
}

// 6. Chaining recovered -> lifted -> deobfMap -> shipped preserves identifier mappings across renamed CFF/obfuscated code
if (!noSandbox) {
  const obf = `var _0x1a=['hello','world','log'];(function(_0x2b,_0x3c){while(--_0x3c){_0x2b.push(_0x2b.shift());}}(_0x1a,0x1));function _0x4d(_0x5e){return _0x1a[_0x5e];}function _0x99(_0xaa,_0xbb){var _0xcc='1|0'.split('|'),_0xdd=0;while(!![]){switch(_0xcc[_0xdd++]){case'0':return _0xee+_0xbb;case'1':var _0xee=_0xaa+1;continue;}break;}}console[_0x4d(0x1)](_0x99(2,3),_0x4d(0x2));`;
  const d = await deobfuscateJs(obf, { withMap: true, sourceFileName: 'obf.js' });
  assert.equal(d.deobfuscated, true);
  assert.ok(d.map);
  const lifted = liftDeterministic(d.code);
  const renamed = lifted.code.replace(/\b_0x99\b/g, 'addPlusOne').replace(/\b_0xaa\b/g, 'firstNum').replace(/\b_0xbb\b/g, 'secondNum').replace(/\b_0xee\b/g, 'incremented');
  const built = buildShippedMap({
    shipped: obf,
    file: 'obf.js',
    modules: [{ path: 'src/app.js', code: renamed }],
    chain: [{ code: lifted.code }, { code: d.code, map: d.map }],
  });
  assert.equal(built.report.ok, true, JSON.stringify(built.report));
  assert.ok(built.map.names.includes('addPlusOne'), 'renamed identifier mapped through deobfMap chain');
  assert.ok(built.map.names.includes('incremented'), 'reordered CFF block local mapped through deobfMap chain');
}

// 7. Pure js-confuser base-91 string concealing lifter + opaque predicate folding + scaffolding filter
{
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,./:;<=>?@[]^_`{|}~"';
  // Encode "hello" in base-91 using `alpha`
  function encodeB91(a, str) {
    const bytes = Buffer.from(str, 'utf8');
    let b = 0, n = 0, out = '';
    for (const byte of bytes) {
      b |= byte << n;
      n += 8;
      if (n > 13) {
        let v = b & 8191;
        if (v > 88) { b >>= 13; n -= 13; } else { v = b & 16383; b >>= 14; n -= 14; }
        out += a[v % 91] + a[(v / 91) | 0];
      }
    }
    if (n) {
      out += a[b % 91];
      if (n > 7 || b > 90) out += a[(b / 91) | 0];
    }
    return out;
  }
  const s1 = encodeB91(alpha, 'textContent');
  const s2 = encodeB91(alpha, 'Hello World');
  const s3 = encodeB91(alpha, 'opaqueKey');
  const pool = s1 + s2 + s3;
  const jc = `"use strict";
function dec(x){var a=${JSON.stringify(alpha)};var s=""+(x||"");var l=s.length;var out=[];var b=0;var n=0;var v=-1;for(var i=0;i<l;i++){var c=a.indexOf(s[i]);if(c===-1)continue;if(v<0){v=c}else{v+=c*91;b|=v<<n;n+=(v&8191)>88?13:14;do{out.push(b&255);b>>=8;n-=8}while(n>7);v=-1}}if(v>-1){out.push((b|v<<n)&255)}return u8(out)}
function w(o,l){return dec(POOL["slice"](o,o+l))}
var POOL=${JSON.stringify(pool)};
function u8(b){return new TextDecoder().decode(new Uint8Array(b))}
function emptyOpaque(){}
function render(el){if(!(w(${s1.length + s2.length},${s3.length}) in emptyOpaque)){el[w(0,${s1.length})]=w(${s1.length},${s2.length});}}`;
  const r = deobfuscateJsConfuser(jc, { withMap: true, sourceFileName: 'jc.js' });
  assert.equal(r.deobfuscated, true);
  assert.equal(r.decoded_strings, 3);
  assert.ok(r.code.includes('el.textContent = "Hello World"'), `expected decoded property/string, got:\n${r.code}`);
  assert.ok(!r.code.includes('8191'), 'dead base-91 decoder should be pruned');
  assert.ok(!r.code.includes('emptyOpaque'), 'dead opaque predicate fn should be pruned');
  assert.ok(r.map && r.map.sourcesContent?.[0] === jc, 'source map generated for js-confuser lift');
  assert.equal(isObfuscatorScaffoldingUnit({ code: 'function emptyOpaque() {}' }), true);
  assert.equal(isObfuscatorScaffoldingUnit({ code: 'function render(el) { el.textContent = "Hello"; }' }), false);

  // 8. Pure js-confuser dispatcher + switch-calculator + linear CFF switch unfolding with runtime parity!
  const kCalc = encodeB91(alpha, 'divOp');
  const kMul = encodeB91(alpha, 'mulFn');
  const kSum = encodeB91(alpha, 'sumFn');
  const kEmpty = encodeB91(alpha, 'EMPTY_M');
  const kFnMode = encodeB91(alpha, 'FN_M');
  const kWrap = encodeB91(alpha, 'WRAP_M');
  const kProp = encodeB91(alpha, 'resProp');
  const pool2 = kCalc + kMul + kSum + kEmpty + kFnMode + kWrap + kProp;
  const off = (s) => {
    const start = pool2.indexOf(s);
    return `w(${start},${s.length})`;
  };
  const jcFull = `"use strict";
function dec(x){var a=${JSON.stringify(alpha)};var s=""+(x||"");var l=s.length;var out=[];var b=0;var n=0;var v=-1;for(var i=0;i<l;i++){var c=a.indexOf(s[i]);if(c===-1)continue;if(v<0){v=c}else{v+=c*91;b|=v<<n;n+=(v&8191)>88?13:14;do{out.push(b&255);b>>=8;n-=8}while(n>7);v=-1}}if(v>-1){out.push((b|v<<n)&255)}return u8(out)}
function w(o,l){return dec(POOL["slice"](o,o+l))}
var POOL=${JSON.stringify(pool2)};
function u8(b){return new TextDecoder().decode(new Uint8Array(b))}
function deadStub(){}
function calcProxy(op, x, y) { switch (op) { case ${off(kCalc)}: return x / y; } }
var cacheObj = Object.create(null);
var argsBox;
function disp(k, m, wr, lenMap = {}) {
  var res;
  var tbl = {
    [${off(kMul)}]: function () {
      var [a, b] = argsBox;
      var st = "step1";
      var acc = 0;
      while (true) {
        switch (st) {
          case "step1": acc = a * b; st = "step2"; continue;
          case "step2": return calcProxy(${off(kCalc)}, acc, 2);
        }
        break;
      }
    },
    [${off(kSum)}]: function () {
      var [arr] = argsBox;
      return arr.map((v) => (argsBox = [v, 4], new disp(${off(kMul)}, "other", ${off(kWrap)})[${off(kProp)}])).reduce((p, q) => p + q, 0);
    }
  };
  if (m === ${off(kEmpty)}) { argsBox = []; }
  if (m === ${off(kFnMode)}) {
    function mk() {
      var f = function (...a) { argsBox = a; return tbl[k].apply(this); };
      var ln = lenMap[k];
      if (ln) deadStub(f, ln);
      return f;
    }
    res = cacheObj[k] || (cacheObj[k] = mk());
  } else {
    res = tbl[k]();
  }
  if (wr === ${off(kWrap)}) { return { [${off(kProp)}]: res }; } else { return res; }
}
const fnRef = disp(${off(kMul)}, ${off(kFnMode)});
const outA = (argsBox = [[1, 2, 3]], disp(${off(kSum)}));
const outB = fnRef(5, 6);`;
  const r2 = deobfuscateJsConfuser(jcFull, { withMap: true, sourceFileName: 'jc_full.js' });
  assert.equal(r2.deobfuscated, true);
  assert.equal(r2.unfolded_calculators, 1, 'calculator proxy unfolded');
  assert.equal(r2.unfolded_dispatchers, 1, 'dispatcher unfolded');
  assert.equal(r2.unfolded_cff, 1, 'linear CFF switch unfolded');
  assert.ok(!r2.code.includes('calcProxy'), 'calculator pruned');
  assert.ok(!r2.code.includes('argsBox'), 'dispatcher argsBox pruned');
  assert.ok(!r2.code.includes('cacheObj'), 'dispatcher cacheObj pruned');
  assert.ok(!r2.code.includes('deadStub'), 'dead empty stub pruned');
  assert.ok(!r2.code.includes('switch'), 'linear CFF switch eliminated');
  assert.ok(r2.code.includes('function mulFn(a, b)'), `expected hoisted mulFn(a, b), got:\n${r2.code}`);
  assert.ok(r2.code.includes('function sumFn(arr)'), `expected hoisted sumFn(arr), got:\n${r2.code}`);
  // Exact runtime equivalence check!
  const evalOrig = new Function(`${jcFull}; return [outA, outB];`)();
  const evalLift = new Function(`${r2.code}; return [outA, outB];`)();
  assert.deepEqual(evalLift, evalOrig, 'lifted js-confuser code matches original runtime outputs exactly');
}

// 9. `tested` tier must reject local/param shadowing an outer free name even when already shadowed in candidate
{
  const orig = 'function f(e = u()) { return t.filter(e => { const [n, a] = p(e.e, e.n, e); return n >= 0 && a >= 0; }); }';
  const candDirect = 'function visiblePlaces(sheet = activeSheet()) { return t.filter(p => { const [x, y] = p(p.e, p.n, sheet); return x >= 0 && y >= 0; }); }';
  const resDirect = assessUnit(orig, candDirect, { allowTested: true });
  assert.notEqual(resDirect.tier, 'tested', 'tested tier must reject local param p shadowing outer free function p');
  assert.ok(!resDirect.code.includes('p(p.e'), 'output must never call local param p as outer function p');
}

console.log('test_hard_deobf_lift: ALL PASSED');
