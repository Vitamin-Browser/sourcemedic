/**
 * Regression fixtures for the source-project unit grader. Minimal functions
 * written for this test; none comes from an inspected development case.
 *
 * Covered: ordinary authored forms the frozen callable gate excluded; stage
 * separation (framing / schema / syntax / linkage / typecheck / behavior);
 * the observed semantic regressions (mutation to copy, swapped argument roles,
 * return convention, empty-string falsy handling, coercion); and restoration
 * controls (identity and formatting earn nothing, generic names earn nothing).
 */
import assert from 'node:assert/strict';
import {contextualProbes} from '../benchmarks/oss_source/contextual_check.mjs';
import {withEffects} from '../benchmarks/oss_source/effectful_check.mjs';
import {buildReference, gradeUnit, typecheckUndeclared} from '../benchmarks/source_project/unit_grade.mjs';

const SEEDS = {selection: 11, sealed: 4099};
function setup(compiled, {closure = [], interfaceNames = [], language = 'ts', executionMode = 'sloppy', arity = null} = {}) {
  const unit = {unit_kind: 'function', compiled_units: [{code: compiled, primary: true}]};
  const declared = arity ?? (compiled.match(/\(([^)]*)\)/)?.[1].split(',').filter(Boolean).length ?? 1);
  const probes = contextualProbes(unit, declared, SEEDS.sealed);
  const reference = buildReference({primaryCode: compiled, closure, executionMode, probes, withEffects});
  assert.equal(reference.run.ok, true, 'reference must execute: ' + reference.run.error);
  return {compiled, closure, interfaceNames, language, executionMode, probes, withEffects, referenceSignature: reference.signature,
    referenceResults: reference.run.functionResults, compiledPrimary: reference.primary.js, requestKeys: ['compiled_units', 'unit_kind', 'requested_language']};
}
const respond = (spec, source, extra = {}) => JSON.stringify({unit_kind: 'function', language: spec.language, path: 'src/unit.' + spec.language, suggested_name: extra.name ?? null, source});
const grade = (spec, source, extra) => gradeUnit(respond(spec, source, extra), spec);
const stage = (result, name) => result.stages[name].status;

// --- ordinary authored forms are accepted and execute with their requested entry ---------
{
  const spec = setup('function a(b,c){return b.length+c}', {language: 'ts'});
  const forms = {
    helperAndNamedExport: 'function measure(items: string[]) { return items.length; }\nexport function total(items: string[], extra: number) { return measure(items) + extra; }',
    defaultExportOfDeclared: 'function total(items: string[], extra: number): number { return items.length + extra; }\nexport default total;',
    inlineDefaultDeclaration: 'export default function total(items: string[], extra: number) { return items.length + extra; }',
    constArrowWithExportList: 'const total = (items: string[], extra: number) => items.length + extra;\nexport { total };',
    anonymousDefaultArrow: 'export default (items: string[], extra: number) => items.length + extra;',
    typeDeclarationsAreErased: 'interface Source { length: number }\ntype Extra = number;\nexport function total(items: Source, extra: Extra) { return items.length + extra; }',
    sharedConstant: 'const identity = <T,>(value: T): T => value;\nexport function total(items: {length:number}, extra: number) { return identity(items.length + extra as any); }',
  };
  for (const [name, source] of Object.entries(forms)) {
    // Anonymous defaults are entered through their default export; everything else is declared as `total`.
    const result = grade(spec, source, {name: name === 'anonymousDefaultArrow' ? null : 'total'});
    assert.equal(result.passed, true, `${name}: ${JSON.stringify(result.stages)}`);
    for (const s of ['framing', 'schema', 'syntax', 'linkage', 'build', 'behavior']) assert.equal(stage(result, s), 'pass', `${name} ${s}`);
  }
  // The entry is chosen from the candidate, so a wrongly named declared entry is an explicit linkage failure.
  const ambiguous = grade(spec, 'export function one(a: any, b: any) { return 1; }\nexport function two(a: any, b: any) { return 2; }', {name: 'neither'});
  assert.equal(ambiguous.failedAt, 'linkage');
  assert.equal(ambiguous.stages.linkage.reason, 'ambiguous_entry');
  // A single function is the entry even when the suggested name is not declared.
  assert.equal(grade(spec, 'export function total(items: string[], extra: number) { return items.length + extra; }', {name: 'notDeclared'}).passed, true);
}

// --- stages stay separate -------------------------------------------------------------------
{
  const spec = setup('function a(b,c){return b+c}', {language: 'js'});
  assert.equal(gradeUnit('', {...spec, tokens: 8192, maxTokens: 8192}).stages.framing.reason, 'token_cap_exhausted');
  assert.equal(gradeUnit('{"unit_kind":"function"} trailing', spec).stages.framing.reason, 'trailing_content_after_json');
  assert.equal(gradeUnit('```json\n{"a":1}\n```', spec).stages.framing.reason, 'fenced_json');
  assert.equal(gradeUnit('{"compiled_units":[],"unit_kind":"function","requested_language":"js"}', spec).stages.framing.reason, 'echoed_input');
  assert.equal(gradeUnit('{"unit_kind":"function"}', spec).stages.schema.reason.startsWith('missing_fields'), true);
  assert.equal(grade(spec, 'function a(b, c) { return b +; }').failedAt, 'syntax');
  const imported = grade(spec, 'import {helper} from "./helper";\nexport function total(a, b) { return helper(a) + b; }');
  assert.equal(imported.failedAt, 'linkage'); assert.equal(imported.stages.linkage.reason, 'import_outside_interface');
  const unresolved = grade(spec, 'export function total(a, b) { return missingHelper(a) + b; }', {name: 'total'});
  assert.equal(unresolved.failedAt, 'linkage'); assert.equal(unresolved.stages.linkage.reason, 'unresolved_dependency');
  assert.equal(stage(unresolved, 'behavior'), 'not_run');
  const wrong = grade(spec, 'export function total(a, b) { return a - b; }', {name: 'total'});
  assert.equal(wrong.failedAt, 'behavior'); assert.equal(wrong.passed, false);
}

// --- undeclared generated type names fail the TypeScript track -------------------------------
{
  const spec = setup('function a(b,c){return b+c}', {language: 'ts'});
  const missing = grade(spec, 'export function total(a: GeneratedRequest, b: number): number { return (a as any) + b; }', {name: 'total'});
  const check = typecheckUndeclared('export function total(a: GeneratedRequest) { return a; }', 'ts');
  if (check.problems === null) console.log('note: typescript not installed; undeclared-type regression is not enforced');
  else {
    assert.equal(missing.failedAt, 'typecheck'); assert.equal(missing.stages.typecheck.reason, 'undeclared_name_or_type');
    assert.equal(grade(spec, 'type Row = {a:number}; export function total(a: Row, b: number): number { return (a as any) + b; }', {name: 'total'}).stages.typecheck.status, 'pass');
  }
}

// --- linkage to emitted outside bindings ---------------------------------------------------------
{
  const closure = [{kind: 'variable_declarator', declaration_kind: 'var', code: 'table=["zero","one","two"]'},
    {kind: 'FunctionDeclaration', code: 'function decode(i){return table[i]}'}];
  const spec = setup('function recover(x){return decode(x)+"!"}', {closure, interfaceNames: ['table', 'decode'], language: 'js'});
  const ok = grade(spec, 'export function label(index) { return decode(index) + "!"; }', {name: 'label'});
  assert.equal(ok.passed, true, JSON.stringify(ok.stages));
  const renamed = grade(spec, 'export function label(index) { return decodeToken(index) + "!"; }', {name: 'label'});
  assert.equal(renamed.failedAt, 'linkage'); assert.equal(renamed.stages.linkage.reason, 'unresolved_dependency');
  const shadow = grade(spec, 'function decode(i) { return "x"; }\nexport function label(index) { return decode(index) + "!"; }', {name: 'label'});
  assert.equal(shadow.failedAt, 'linkage'); assert.equal(shadow.stages.linkage.reason, 'redefines_supplied_binding');
}

// --- observed semantic regressions are detected (effect-aware facade) ------------------------------
function rejects(label, compiled, wrong, right, options = {}) {
  const spec = setup(compiled, {language: 'js', ...options});
  assert.equal(grade(spec, right, {name: 'subject'}).passed, true, `${label}: faithful restoration must pass`);
  const result = grade(spec, wrong, {name: 'subject'});
  assert.equal(result.failedAt, 'behavior', `${label}: ${JSON.stringify(result.stages)}`);
}
rejects('mutation becomes a copy',
  'function a(t){t.count=0;t.rows=[];return t}',
  'function subject(table){return {...table,count:0,rows:[]}}',
  'function subject(table){table.count=0;table.rows=[];return table}');
rejects('swapped argument roles',
  'function a(q,v){return String(v).indexOf(String(q))}',
  'function subject(value,query){return String(value).indexOf(String(query))}',
  'function subject(query,value){return String(value).indexOf(String(query))}');
rejects('numeric return becomes boolean',
  'function a(x){return x&&x.length?x.length:0}',
  'function subject(items){return Boolean(items&&items.length)}',
  'function subject(items){return items&&items.length?items.length:0}');
rejects('empty string falsy becomes null-only',
  'function a(x){return x?String(x).trim():"fallback"}',
  'function subject(x){return x===null||x===undefined?"fallback":String(x).trim()}',
  'function subject(x){return x?String(x).trim():"fallback"}');
rejects('coercion replaced by returning the first argument',
  'function a(x,d){const n=Number(x);return Number.isNaN(n)?d:n}',
  'function subject(x,d){return x}',
  'function subject(value,fallback){const parsed=Number(value);return Number.isNaN(parsed)?fallback:parsed}');
rejects('nested alias relationship lost',
  'function a(x){const o={child:x.child};x.child.seen=true;return o}',
  'function subject(x){const child={...x.child,seen:true};return {child}}',
  'function subject(x){const o={child:x.child};x.child.seen=true;return o}');

// --- restoration controls ------------------------------------------------------------------------------
{
  const compiled = 'function u(r,e){const n=r.items.filter(t=>t.id!==e);return n.length?n:null}';
  const spec = setup(compiled, {language: 'js'});
  const identity = grade(spec, compiled, {name: 'u'});
  assert.equal(identity.passed, true); assert.equal(identity.restoration.renameCoverage, 0); assert.equal(identity.restored, false);
  const formatted = grade(spec, `function u(r, e) {\n  const n = r.items.filter((t) => t.id !== e);\n  return n.length ? n : null;\n}\n`, {name: 'u'});
  assert.equal(formatted.passed, true); assert.equal(formatted.restoration.formattingOnly, true); assert.equal(formatted.restored, false);
  const generic = grade(spec, 'function fn1(arg0, arg1){const v1=arg0.items.filter(v2=>v2.id!==arg1);return v1.length?v1:null}', {name: 'fn1'});
  assert.equal(generic.passed, true); assert.equal(generic.restored, false);
  const restored = grade(spec, 'function removeItem(list, itemId){const remaining=list.items.filter(item=>item.id!==itemId);return remaining.length?remaining:null}', {name: 'removeItem'});
  assert.equal(restored.passed, true); assert.equal(restored.restored, true);
}
console.log('source-project unit grader: natural forms, stage separation, linkage, semantic discriminators and restoration controls passed');
