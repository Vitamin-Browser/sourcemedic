import assert from 'node:assert/strict';
import {resolvePrompt, simplifyPrimaryAst} from '../benchmarks/source_project/resolve_prompt.mjs';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };

test('E1: simplifyPrimaryAst folds numeric expressions, opaque predicates, dead branches, and !0/!1/void 0', () => {
  const obf = `function compute(x) {
    if (0x10 + 0x5 === 0x15) {
      const k = 0x2 * 0x10 + 0x1;
      const flag = !0;
      const missing = void 0;
      if (0x1 > 0x2) { return "dead-branch"; }
      return x ? (0x3 === 0x3 ? x + k : -999) : (flag ? "hel" + "lo" : missing);
    } else {
      return "never";
    }
  }`;
  const res = simplifyPrimaryAst(obf);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.ok(res.code.includes('33'));
  assert.ok(res.code.includes('true'));
  assert.ok(res.code.includes('undefined'));
  assert.ok(res.code.includes('"hello"') || res.code.includes("'hello'"));
  assert.ok(!res.code.includes('dead-branch'));
  assert.ok(!res.code.includes('never'));
  assert.ok(!res.code.includes('-999'));
});

test('E2: resolvePrompt --simplify verifies behavior equivalence and simplifies obfuscated prompt', () => {
  const prompt = {
    unit_kind: 'function', requested_language: 'js',
    compiled_units: [{asset: 'a.js', kind: 'primary_function_carrier', primary: true, emission_order: 0,
      code: 'function calc(a){if(0x4+0x6===10){return a?(0x2*0x5+a):("a"+"b")}return "dead"}'}],
    public_imports: [], context_kind: 'local', execution_mode: 'sloppy',
    compiled_contract: {declared_parameter_count: 1}, external_bindings: [],
  };
  const out = resolvePrompt(prompt, {check: true, simplify: true});
  assert.equal(out.applied, true);
  assert.equal(out.simplify.applied, true);
  assert.equal(out.equivalence.status, 'identical');
  assert.ok(!out.user.compiled_units[0].code.includes('dead'));
  assert.ok(out.user.compiled_units[0].code.includes('10'));
});

console.log(`${n} tests passed`);
