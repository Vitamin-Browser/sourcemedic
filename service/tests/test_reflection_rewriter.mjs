import assert from 'node:assert/strict';
import { rewriteReflectionForRecovery } from '../src/reflection_rewriter.mjs';
import { applyProgramRenames, checkWholeFile } from '../src/structural_rename.mjs';
import { checkRuntimeParity } from '../src/runtime_parity_verifier.mjs';

const cases = [
  'function a( b ){return b+1}console.log(a.name,a.toString(),a(4));',
  'const a=( b )=>b*2;const c=a;console.log(c["name"],c.toString(),a(4));',
  'const a=function n(b){return b-1};console.log(a.name,a.toString(),a(4));',
  'class a{};console.log(a.name,a.toString());',
  'class a{};console.log(new a().constructor.name);',
  'function a( b ){return b+1}console.log(Function.prototype.toString.call(a));',
  'function a( b ){return b+1}console.log(a["toString"]());',
  'function a(b){const c=2;return b*c}console.log(a.toString());',
  'function a(b){return b*2};console.log(a.name==="a",/function a/.test(a.toString()));',
  'console.log(a.name);function a( b ){return b+1}',
  'try{console.log(a.name)}catch(e){console.log(e.name)}const a=()=>1;',
  'const a=Function("return this")();console.log(a===globalThis);',
  'const a=(new Function("return this"))();console.log(a===globalThis);',
];

let unchecked = 0;
for (const code of cases) {
  const rr = rewriteReflectionForRecovery(code);
  assert.equal(rr.changed, true, `expected reflection rewrite for: ${code}`);
  const renamed = applyProgramRenames(rr.code, { a: 'meaningfulValue' });
  assert.equal(renamed.ok, true, `applyProgramRenames failed for: ${code}`);
  assert.equal(renamed.applied.a, 'meaningfulValue', `expected a -> meaningfulValue for: ${code}`);
  assert.equal(checkWholeFile(rr.code, renamed.code).ok, true, `checkWholeFile failed for: ${code}`);
  const parity = checkRuntimeParity(code, renamed.code, { allowDynamicCode: true });
  // The comparison runs in Bubblewrap only; without it the answer must not be a pass.
  if (/isolation_unavailable/.test(JSON.stringify(parity))) { assert.notEqual(parity.status, 'passed'); unchecked++; continue; }
  assert.equal(parity.status, 'passed', `runtime parity failed for ${code}: ${JSON.stringify(parity).slice(0, 400)}`);
}

if (unchecked) console.log(`SKIP runtime parity of ${unchecked} cases: no Bubblewrap`);
// A replacement that starts a statement does not continue one before it that has no semicolon.
assert.match(rewriteReflectionForRecovery('function a(){}\nvar b=1\na.name==="a"&&b').code, /\n;\(a, "a"\)/);

const rejected = [
  'function a(){}a.toString=()=>"custom";console.log(a.toString());',
  'function a(){}Object.defineProperty(a,"name",{value:"custom"});console.log(a.name);',
  'function a(){}const c=a;c.toString=()=>"custom";console.log(a.toString());',
  'function a(){}const c=a.toString;console.log(c.call(a));',
  'class a{static name="custom"}console.log(a.name);',
  'function a(){}const k="toString";console.log(a[k]());',
  'function a(){}eval("a.name");',
  'const g=window.Function("return this")();console.log(g);',
];

for (const code of rejected) {
  const rr = rewriteReflectionForRecovery(code);
  assert.equal(rr.changed, false, `unsupported reflection must not be rewritten: ${code}`);
}

// Arbitrary Function("return 1")() is NEVER rewritten to globalThis (only exact "return this" is).
const nonGlobalFn = rewriteReflectionForRecovery('function a(){}const g=Function("return 1")();console.log(g,a.name);');
assert.ok(nonGlobalFn.code.includes('Function("return 1")()'), 'non-this Function() must remain untouched');

console.log('PASS reflection_rewriter unlocks .name, .toString, Function("return this")() and rejects unsafe cases');
