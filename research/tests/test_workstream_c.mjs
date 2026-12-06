import assert from 'node:assert/strict';
import {rowToOracle, makeChecker} from '../benchmarks/source_project/row_cases.mjs';
import {probesV2, probesV3, astHintsOf} from '../benchmarks/source_project/probes.mjs';
import {detectJsxRuntime} from '../benchmarks/source_project/jsx_runtime.mjs';
import {PRIMARY_SLOT_MARKER, qualifyEnclosingOracle, gradeEnclosingUnit} from '../benchmarks/source_project/enclosing_scope.mjs';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const wrap = (source, suggested_name = 'restored', language = 'js') => JSON.stringify({unit_kind: 'function', language, path: `recovered/unit.${language}`, suggested_name, source});
const makeRow = (code, external = [], lang = 'js') => ({
  language: lang,
  user: {
    unit_kind: 'function', requested_language: lang,
    compiled_units: [{asset: 'a.js', kind: 'primary_function_carrier', primary: true, emission_order: 0, code}],
    public_imports: [], context_kind: 'local', execution_mode: 'sloppy',
    compiled_contract: {declared_parameter_count: 1}, external_bindings: external,
  },
});

test('C1: allowAsync qualifies async primary functions while default preserves historical exclusion', () => {
  const row = makeRow('async function f(a){const b=await Promise.resolve(a);return typeof b==="number"?b*2:0}');
  assert.equal(rowToOracle(row).reason, 'async_or_generator');
  const q = rowToOracle(row, {allowAsync: true});
  assert.equal(q.ok, true);
  assert.equal(q.oracle.asyncMode, true);
  const check = makeChecker(q.oracle, 'js');
  const ok = check(wrap('async function doubleNumber(input) { const resolved = await Promise.resolve(input); return typeof resolved === "number" ? resolved * 2 : 0; }', 'doubleNumber'));
  assert.equal(ok.accepted, true);
  assert.equal(ok.restored, true);
  const bad = check(wrap('async function doubleNumber(input) { const resolved = await Promise.resolve(input); return typeof resolved === "number" ? resolved * 3 : 0; }', 'doubleNumber'));
  assert.equal(bad.accepted, false);
  assert.equal(bad.failedAt, 'behavior');
});

test('C2: probesV3 exercises nested member chains, destructured params, and numeric thresholds', () => {
  const code = 'function f({config,items}){if(!config||!config.limits||!Array.isArray(items))return -1;return items.filter(x=>x.value>42).length+config.limits.max}';
  const hints = astHintsOf(code);
  assert.ok(hints.destructured.includes('config') && hints.destructured.includes('items'));
  assert.ok(hints.numThresholds.includes(42));
  const row = makeRow(code);
  const q2 = rowToOracle(row, {probePack: 'v2'});
  const q3 = rowToOracle(row, {probePack: 'v3'});
  assert.equal(q3.ok, true);
  assert.ok(q3.strength[11].distinct >= 2);
  // probesV3 is strictly a superset of probesV2
  const unit = {unit_kind: 'function', compiled_units: [{code, primary: true}]};
  assert.ok(probesV3(unit, 1, 11).length > probesV2(unit, 1, 11).length);
  // Ensure v2 either fails or has fewer distinct observations than v3
  if (q2.ok) assert.ok(q3.strength[11].distinct >= q2.strength[11].distinct);
});

test('C3: modelCompilerCache silently models React Compiler c(N) so authored JSX passes against compiled cache', () => {
  const compiled = 'function Comp(t){const e=rt.c(3);let n;return e[0]!==t?(n=t?j.jsx("div",{children:t}):j.jsx("span",{children:"empty"}),e[0]=t,e[1]=n):n=e[1],n}';
  assert.equal(detectJsxRuntime({primaryText: compiled}).kind, 'react_compiler_cache');
  const modeled = detectJsxRuntime({primaryText: compiled, modelCompilerCache: true});
  assert.equal(modeled.status, 'modeled');
  assert.deepEqual(modeled.compilerCacheCallees, ['rt.c']);
  const row = makeRow(compiled, ['rt', 'j'], 'jsx');
  const q = rowToOracle(row, {modelCompilerCache: true});
  assert.equal(q.ok, true);
  const check = makeChecker(q.oracle, 'jsx');
  const ok = check(wrap('function Greeting(label) { return label ? <div>{label}</div> : <span>empty</span>; }', 'Greeting', 'jsx'));
  assert.equal(ok.accepted, true);
  const bad = check(wrap('function Greeting(label) { return label ? <span>{label}</span> : <span>empty</span>; }', 'Greeting', 'jsx'));
  assert.equal(bad.accepted, false);
});

test('C4: enclosing-scope contract qualifies, splices, accepts equivalent nested restorations, and rejects bugs', () => {
  const enclosingTemplate = `function outer(x, y) { const factor = typeof x === 'number' ? x + 1 : 2; const helper = ${PRIMARY_SLOT_MARKER}; return helper(y); }`;
  const primaryCode = 'a => (typeof a === "number" ? a * factor : factor)';
  const q = qualifyEnclosingOracle({enclosingTemplate, primaryCode, enclosingBindings: ['factor'], interfaceNames: [], support: [], executionMode: 'sloppy'});
  assert.equal(q.ok, true);
  const ok = gradeEnclosingUnit(wrap('function scaleByFactor(amount) { if (typeof amount === "number") { return amount * factor; } return factor; }', 'scaleByFactor'), q.oracle);
  assert.equal(ok.passed, true);
  assert.equal(ok.restored, true);
  const badBehavior = gradeEnclosingUnit(wrap('function scaleByFactor(amount) { return typeof amount === "number" ? amount + factor : factor; }', 'scaleByFactor'), q.oracle);
  assert.equal(badBehavior.passed, false);
  assert.equal(badBehavior.failedAt, 'behavior');
  const badLink = gradeEnclosingUnit(wrap('function scaleByFactor(amount) { return amount * renamedFactor; }', 'scaleByFactor'), q.oracle);
  assert.equal(badLink.passed, false);
  assert.equal(badLink.failedAt, 'linkage');
});

console.log(`${n} tests passed`);
