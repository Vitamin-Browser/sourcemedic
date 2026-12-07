import assert from 'node:assert/strict';
import { deobfuscateJs, detectObfuscation } from '../src/deobfuscator.mjs';
import { simplifyAst, liftDeterministic } from '../src/deterministic_lifter.mjs';
import { assessUnit } from '../src/structural_rename.mjs';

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
  assert.ok(['proven', 'tested'].includes(check.tier), `expected proven/tested, got ${check.tier}: ${JSON.stringify(check.issues)}`);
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
  assert.ok(['proven', 'tested'].includes(check.tier), `expected proven/tested, got ${check.tier}: ${JSON.stringify(check.issues)}`);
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

// 5. Deobfuscation handles >64KB withMap replies and obfuscator toString scaffolding without truncating or skipping
{
  const bigPad = Array.from({ length: 1400 }, (_, i) => `console.log("item_${i}_${'x'.repeat(24)}");`).join('');
  const obfSelfDefend = `var _0x1a01=['toString','search','hello_world','log'];(function(_0x2b02,_0x3c03){var _0x4d04=function(_0x5e05){while(--_0x5e05){_0x2b02['push'](_0x2b02['shift']());}};_0x4d04(++_0x3c03);}(_0x1a01,0x1));var _0x6f06=function(_0x2b02,_0x3c03){_0x2b02=_0x2b02-0x0;var _0x4d04=_0x1a01[_0x2b02];return _0x4d04;};var _0x7a07=(function(){return function(_0x8b08,_0x9c09){return _0x9c09;};}());var _0xaa10=_0x7a07(this,function(){return _0xaa10[_0x6f06('0x0')]()[_0x6f06('0x1')]('(((.+)+)+)+$')[_0x6f06('0x0')]().constructor(_0xaa10)[_0x6f06('0x1')]('(((.+)+)+)+$');});_0xaa10();function _0xbb11(_0xcc12){console[_0x6f06('0x3')](_0x6f06('0x2'),_0xcc12);}${bigPad}`;
  const res = await deobfuscateJs(obfSelfDefend, { withMap: true, sourceFileName: 'big.js' });
  assert.equal(res.deobfuscated, true, `expected deobfuscated=true, got ${JSON.stringify({ deobfuscated: res.deobfuscated, error: res.error, preserved: res.preserved_source_reflection })}`);
  assert.ok(res.map && res.map.sourcesContent?.[0] === obfSelfDefend, 'withMap reply preserved cleanly over 64KB');
}

console.log('test_hard_deobf_lift: ALL PASSED');
