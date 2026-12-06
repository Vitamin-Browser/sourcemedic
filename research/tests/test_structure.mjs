import assert from 'node:assert/strict';
import {structureAgreement, structureReport} from '../benchmarks/source_project/structure.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };

const IF_CHAIN = `function typeName(schema) {
  if (Array.isArray(schema.type)) { return schema.type.join(' | '); }
  if (schema.type) { return schema.type; }
  if (schema.properties) { return 'object'; }
  return null;
}`;
const TERNARY = `schema => Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type ? schema.type : schema.properties ? "object" : null`;
const COMPILED = `eC=e=>Array.isArray(e.type)?e.type.join(\` | \`):e.type?e.type:e.properties?\`object\`:null`;

test('identical structure scores 1 whatever the names, literals, formatting, comments and TypeScript types are', () => {
  const renamed = `// summary\nfunction describe(input: any): string | null {\n\n  if (Array.isArray(input.kind)) { return input.kind.join(', '); }\n  if (input.kind) { return input.kind as string; }\n  if (input.fields) { return 'record'; }\n  return null;\n}`;
  assert.equal(structureAgreement(IF_CHAIN, renamed, {candidateLanguage: 'js', referenceLanguage: 'ts'}), 1);
  assert.equal(structureAgreement(IF_CHAIN, IF_CHAIN), 1);
  assert.equal(structureAgreement('export function f(a: number) { return a + 1 }', 'function g(b) { return b + 2 }', {candidateLanguage: 'ts'}), 1, 'export wrapper and annotations are not structure');
});

test('an if/else chain and a nested conditional expression differ; a renamed-and-reformatted copy of the compiled code stays close to the compiled code', () => {
  const chainVsTernary = structureAgreement(IF_CHAIN, TERNARY);
  assert.ok(chainVsTernary < 0.7, String(chainVsTernary));
  const copy = structureReport({candidate: TERNARY, authored: IF_CHAIN, compiled: COMPILED});
  const restructured = structureReport({candidate: IF_CHAIN, authored: IF_CHAIN, compiled: COMPILED});
  assert.ok(copy.vsCompiled > 0.8 && copy.vsAuthored < 0.7, JSON.stringify(copy));
  assert.ok(restructured.vsAuthored === 1 && restructured.vsCompiled < 0.6, JSON.stringify(restructured));
});

test('a sequence expression and separate statements differ; unparseable or empty input gives null, never a throw', () => {
  const seq = 'function f(a){return a.push(1),a.length}', stmts = 'function f(a){a.push(1);return a.length}';
  assert.ok(structureAgreement(seq, stmts) < 1);
  assert.equal(structureAgreement('function (', IF_CHAIN), null);
  assert.equal(structureAgreement('', IF_CHAIN), null);
  assert.deepEqual(structureReport({candidate: 'function (', authored: IF_CHAIN, compiled: COMPILED}), {vsAuthored: null, vsCompiled: null});
  assert.deepEqual(structureReport({candidate: IF_CHAIN}), {vsAuthored: null, vsCompiled: null});
});

test('JSX structure is compared (element nesting counts, attribute values do not)', () => {
  const a = 'function A(p){return <div className="x"><span>{p.a}</span></div>}', b = 'function B(q){return <div className="y"><span>{q.z}</span></div>}', c = 'function C(q){return <div><span>{q.z}</span><span>{q.w}</span></div>}';
  assert.equal(structureAgreement(a, b, {candidateLanguage: 'jsx', referenceLanguage: 'jsx'}), 1);
  assert.ok(structureAgreement(a, c, {candidateLanguage: 'jsx', referenceLanguage: 'jsx'}) < 1);
});
console.log(`${n} passed`);
