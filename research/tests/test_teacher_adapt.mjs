import assert from 'node:assert/strict';
import {adaptTeacher, adaptReferences, conservativeTypes, authoredFreeReferences} from '../benchmarks/source_project/teacher_adapt.mjs';
const outside = (...entries) => new Map(entries.map(([emitted, names, unnamed = 0]) => [emitted, {names: new Set(names), unnamed}]));
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };

test('renames free value references to emitted names', () => {
  const r = adaptTeacher({source: 'function parse(sql) { return splitStatements(sql).map(s => s.trim()); }', language: 'js', outside: outside(['l6t', ['splitStatements']]), externalNames: ['l6t']});
  assert.ok(r.ok, JSON.stringify(r)); assert.match(r.source, /l6t\(sql\)/); assert.doesNotMatch(r.source, /splitStatements/); assert.equal(r.renamedReferences, 1);
});
test('never touches members, keys, locals or strings', () => {
  const src = 'function f(x) { const cn = 1; const o = {cn: 2}; return x.cn + o.cn + "cn" + helper(x); }';
  const r = adaptReferences(src, 'js', outside(['h', ['helper']]));
  assert.ok(r.ok); assert.equal(r.source, src.replace('helper(x)', 'h(x)'));
});
test('shorthand properties keep their key', () => {
  const r = adaptReferences('function f(){ return {cn, other: 1}; }', 'js', outside(['n', ['cn']]));
  assert.ok(r.ok); assert.match(r.source, /\{cn: n, other: 1\}/);
});
test('unrenamed outside names (identity) need no edit', () => {
  const r = adaptReferences('function f(){ return counter + 1; }', 'js', outside(['counter', [], 2]));
  assert.ok(r.ok); assert.equal(r.renamedReferences, 0);
});
test('free reference without an emitted counterpart defers the pair', () => {
  const r = adaptReferences('function f(){ return MAX_ROWS + other(); }', 'js', outside(['o', ['other']]));
  assert.equal(r.ok, false); assert.equal(r.reason, 'unmapped_free_reference'); assert.equal(r.name, 'MAX_ROWS');
});
test('ambiguous authored-to-emitted mapping defers', () => {
  const r = adaptReferences('function f(){ return a(); }', 'js', outside(['x', ['a']], ['y', ['a']]));
  assert.equal(r.reason, 'ambiguous_mapping');
});
test('emitted name colliding with a local binding defers', () => {
  const r = adaptReferences('function f(n){ return helper(n); }', 'js', outside(['n', ['helper']]));
  assert.equal(r.reason, 'emitted_name_collision');
});
test('lowercase emitted binding cannot name a JSX tag', () => {
  const r = adaptReferences('function f(){ return <Button/>; }', 'jsx', outside(['a', ['Button']]));
  assert.equal(r.reason, 'jsx_tag_needs_capitalized_binding');
  const ok = adaptReferences('function f(){ return <Button/>; }', 'jsx', outside(['Bt', ['Button']]));
  assert.ok(ok.ok); assert.match(ok.source, /<Bt\/>/);
});
test('JSX member roots and intrinsic tags', () => {
  const r = adaptReferences('function f(){ return <div><Ui.Card/></div>; }', 'jsx', outside(['u', ['Ui']]));
  assert.ok(r.ok); assert.match(r.source, /<u\.Card\/>/); assert.match(r.source, /<div>/);
});
test('type positions are not value references', () => {
  const {refs} = authoredFreeReferences('function f(x: Table<Row>, y: typeof cfg): Promise<Result> { return g(x as Row); }', 'ts');
  assert.deepEqual(refs.map(r => r.name).sort(), ['g']);
});
test('undeclared types become any at the innermost reference', () => {
  const r = conservativeTypes('function f(t: Table<Row>): Promise<SqlResult> { return run(t) as SqlResult; }', 'ts', ['run']);
  assert.ok(r.ok, JSON.stringify(r)); assert.match(r.source, /t: any\)/); assert.match(r.source, /Promise<any>/); assert.match(r.source, /as any;/);
  assert.equal(r.replacedTypes, 3);
});
test('declared DOM and builtin types are kept', () => {
  const r = conservativeTypes('function f(e: HTMLInputElement, m: Map<string, number>): void { e.focus(); }', 'ts', []);
  assert.ok(r.ok); assert.match(r.source, /HTMLInputElement/); assert.equal(r.replacedTypes, 0);
});
test('full pipeline on a TSX unit', () => {
  const r = adaptTeacher({source: 'function Badge({className}: BadgeProps) { return <div className={cn(className)} />; }', language: 'tsx', outside: outside(['n', ['cn']]), externalNames: ['n']});
  assert.ok(r.ok, JSON.stringify(r)); assert.match(r.source, /n\(className\)/); assert.match(r.source, /: any\)/);
});
test('an undeclared value after adaptation is rejected, not accepted', () => {
  const r = adaptTeacher({source: 'function f(){ return mystery(); }', language: 'js', outside: outside(['x', ['mystery']]), externalNames: []});
  assert.equal(r.ok, false); assert.equal(r.reason, 'unresolved_dependency');
});
console.log(`${n} tests passed`);
