/**
 * JSX runtime modeling (benchmarks/source_project/jsx_runtime.mjs, opt-in through `oracle.jsxRuntime` / `spec.jsxRuntime`).
 * Synthetic units written for this test. Covered: factory detection and unsupported kinds, an automatic-runtime reference
 * graded against classic-transform candidates (equivalent passes, a changed prop fails), key / children / fragment
 * conversion, order-insensitive props, classic (Preact-style) references, unsupported runtimes named explicitly, lowercase
 * emitted component bindings in teacher adaptation, and the guarantee that the default path is unchanged.
 */
import assert from 'node:assert/strict';
import {detectJsxRuntime, normalizerSource} from '../benchmarks/source_project/jsx_runtime.mjs';
import {rowToOracle, makeChecker} from '../benchmarks/source_project/row_cases.mjs';
import {gradeUnit} from '../benchmarks/source_project/unit_grade.mjs';
import {adaptTeacher, adaptReferences} from '../benchmarks/source_project/teacher_adapt.mjs';
let n = 0; const test = (name, fn) => { fn(); n++; console.log('ok', name); };
const unit = (code, extra = {}) => ({unit_kind: 'function', requested_language: 'jsx', compiled_units: [{code, primary: true, kind: 'primary_function_carrier', emission_order: 0}, ...(extra.units ?? [])],
  public_imports: extra.imports ?? [], context_kind: 'x', execution_mode: 'sloppy', compiled_contract: {declared_parameter_count: 1}, external_bindings: extra.external ?? []});
const raw = (source, name = 'f', language = 'jsx') => JSON.stringify({unit_kind: 'function', language, path: 'recovered/unit.' + language, suggested_name: name, source});
const checker = (row, language = 'jsx', options) => { const q = rowToOracle(row, options); assert.equal(q.ok, true, q.reason); return {check: makeChecker(q.oracle, language), oracle: q.oracle}; };
const detect = (primaryText, supportText = '') => detectJsxRuntime({supportText, primaryText});

// ---------------------------------------------------------------- detection
test('React automatic runtime: member factory with jsx and jsxs, partner roles resolved', () => {
  const d = detect('function C(p){return e.jsxs("div",{className:"c",children:[e.jsx("b",{children:p.t}),e.jsx("i",{children:p.u})]})}');
  assert.equal(d.status, 'modeled'); assert.equal(d.style, 'automatic'); assert.equal(d.jsx, 'e.jsx'); assert.equal(d.jsxs, 'e.jsxs');
});
test('minified automatic factory (one binding for jsx and jsxs) and a key argument', () => {
  const d = detect('l=>c("option",{value:l.by,children:l.label},l.by)');
  assert.equal(d.status, 'modeled'); assert.equal(d.style, 'automatic'); assert.equal(d.jsx, 'c'); assert.equal(d.jsxs, 'c');
});
test('sequence-expression callee (0,r.jsx) is the member callee', () => {
  const d = detect('function C(p){return (0,r.jsx)("p",{children:p.t})}');
  assert.equal(d.jsx, 'r.jsx'); assert.equal(d.jsxs, 'r.jsxs');
});
test('classic createElement and Preact h are one convention (type, props, ...children)', () => {
  assert.equal(detect('function C(p){return h("li",{class:p.c},p.l,p.m)}').style, 'classic');
  const d = detect('function C(p){return React.createElement("ul",null,p.a,p.b)}');
  assert.equal(d.status, 'modeled'); assert.equal(d.style, 'classic'); assert.equal(d.jsx, 'React.createElement');
});
test('unsupported runtimes are named: dev runtime, Solid templates, Inferno, hyperscript children arrays, React Compiler cache', () => {
  assert.deepEqual([detect('function C(p){return e.jsxDEV("div",{children:p.t},void 0,false,{fileName:"a.jsx"},this)}').kind,
    detect('function C(p){var n=tmpl();return effect(()=>n.textContent=p.t),n}', 'var tmpl=template("<div></div>");').kind,
    detect('function C(p){return createVNode(1,"div","c",p.t,16)}').kind,
    detect('function C(p){return a("span",{class:p.c},[p.t])}').kind,
    detect('function C(p){var $=(0,compiler_runtime.c)(4);return e.jsx("p",{children:p.t})}').kind], ['automatic_dev', 'dom_template', 'inferno_vnode', 'children_array', 'react_compiler_cache']);
  // minified React Compiler cache: no runtime name, recognized by the numeric-indexed cache variable
  assert.equal(detect('function C(e){let t,n=(0,w.c)(3);return n[0]!==e.a?(t=g("x",{children:e.a}),n[0]=e.a,n[1]=t):t=n[1],t}').kind, 'react_compiler_cache');
});
test('a unit that renders no markup has no runtime; a closure that mixes runtimes does not disqualify the primary', () => {
  assert.equal(detect('function f(a){return a+1}').status, 'none');
  const d = detect('function C(p){return e.jsx("b",{children:p.t})}', 'function Old(){return React.createElement("i",null,1,2)}');
  assert.equal(d.status, 'modeled'); assert.equal(d.style, 'automatic');
});
test('document.createElement is not an element factory', () => assert.equal(detect('function f(){var a=document.createElement("div",{is:"x-y"});return a}').status, 'none'));

// ------------------------------------------------- automatic reference, classic-JSX candidates
const CARD = 'function Card(p){return e.jsxs("div",{className:"card",id:p.id,children:[e.jsx("h2",{children:p.title}),p.body?e.jsx("p",{children:p.body},p.id):null]})}';
const CARD_ROW = {user: unit(CARD, {external: ['e'], imports: ['import*as e from"react/jsx-runtime";']})};
const CARD_OK = 'function Card(props) {\n  return (\n    <div id={props.id} className="card">\n      <h2>{props.title}</h2>\n      {props.body ? <p key={props.id}>{props.body}</p> : null}\n    </div>\n  );\n}';
test('equivalent classic-JSX candidate passes against an automatic-runtime reference (attribute order, key, jsxs routing)', () => {
  const {check, oracle} = checker(CARD_ROW);
  assert.equal(oracle.jsxRuntime.status, 'modeled'); assert.equal(oracle.jsxRuntime.style, 'automatic');
  const result = check(raw(CARD_OK, 'Card'));
  assert.equal(result.accepted, true, JSON.stringify(result));
});
test('the AUTHORED-style source with the reference name spelling also passes (gold control shape)', () => {
  const {check} = checker(CARD_ROW);
  assert.equal(check(raw(CARD_OK.replace('function Card(props)', 'export default function Card(props)'), null)).accepted, true);
});
test('a candidate that differs in one prop value is rejected at behavior (effect mismatch)', () => {
  const {check} = checker(CARD_ROW);
  const result = check(raw(CARD_OK.replace('className="card"', 'className="cart"'), 'Card'));
  assert.equal(result.accepted, false); assert.equal(result.failedAt, 'behavior'); assert.equal(result.reason, 'value_or_side_effect_mismatch');
});
test('wrong key, wrong child order, a dropped child and a different tag are all rejected', () => {
  const {check} = checker(CARD_ROW);
  for (const [name, source] of Object.entries({
    key: CARD_OK.replace('key={props.id}', 'key="k"'),
    tag: CARD_OK.replace('<h2>{props.title}</h2>', '<h3>{props.title}</h3>'),
    dropped: CARD_OK.replace('{props.body ? <p key={props.id}>{props.body}</p> : null}', ''),
    order: CARD_OK.replace('<h2>{props.title}</h2>\n      {props.body ? <p key={props.id}>{props.body}</p> : null}', '{props.body ? <p key={props.id}>{props.body}</p> : null}\n      <h2>{props.title}</h2>'),
  })) { const r = check(raw(source, 'Card')); assert.equal(r.accepted, false, name); assert.equal(r.failedAt, 'behavior', name); }
});
test('fragments, spread props and single vs multiple children map to the reference convention', () => {
  const ref = 'function L(p){return e.jsx(e.Fragment,{children:e.jsxs("ul",{...p.rest,children:[e.jsx("li",{children:p.a}),e.jsx("li",{children:p.b})]})})}';
  const {check} = checker({user: unit(ref, {external: ['e'], imports: ['import*as e from"react/jsx-runtime";']})});
  assert.equal(check(raw('function L(p) { return <><ul {...p.rest}><li>{p.a}</li><li>{p.b}</li></ul></>; }', 'L')).accepted, true);
  assert.equal(check(raw('function L(p) { return <><ul {...p.rest}><li>{p.a}</li></ul></>; }', 'L')).accepted, false);
});
test('minified automatic factory with a component and a handler: components and arrow handlers are not observed, props are', () => {
  const ref = 'function B(p){return c(Btn,{onClick:()=>p.go(1),label:p.label,size:p.n>2?"lg":"sm",disabled:!p.on})}';
  // a tag-literal call anywhere in the closure establishes `c` as the factory
  const withTag = {user: unit(ref, {external: ['c', 'Btn'], imports: ['import{j as c,B as Btn}from"./x.js";'], units: [{code: 'function Pill(p){return c("span",{children:p.t})}', primary: false, kind: 'FunctionDeclaration', emission_order: 1}]})};
  const {check: ok, oracle} = checker(withTag);
  assert.equal(oracle.jsxRuntime.jsx, 'c');
  assert.equal(ok(raw('function B(p) { const Cb = Btn; return <Cb onClick={() => p.go(1)} label={p.label} size={p.n > 2 ? "lg" : "sm"} disabled={!p.on} />; }', 'B')).accepted, true);
  assert.equal(ok(raw('function B(p) { const Cb = Btn; return <Cb onClick={() => p.go(1)} label={p.label} size={p.n > 2 ? "lg" : "sm"} disabled={p.on} />; }', 'B')).accepted, false);
});
test('two minified factory bindings named like the normalizer locals (p, N) keep their roles; a hook-like call does not count as a factory', () => {
  // `N` is called with a static children array (jsxs), `p` with a single child; `Q` is a hook-like call taking a component first
  const ref = 'function P(e){const{t:u}=ae(),s=Q(Cfg,{a:1});return N("div",{children:[p("b",{className:"k",children:u("t")}),p(Cfg,{value:e.v})]})}';
  const row = {user: unit(ref, {external: ['ae', 'Q', 'Cfg', 'p', 'N'], imports: ['import{a as ae,Q,C as Cfg,p,N}from"./x.js";']})};
  const {check, oracle} = checker(row);
  assert.equal(oracle.jsxRuntime.status, 'modeled'); assert.equal(oracle.jsxRuntime.jsx, 'p'); assert.equal(oracle.jsxRuntime.jsxs, 'N');
  const src = 'function P(e) {\n  const {t} = ae(); const s = Q(Cfg, {a: 1}); const Cc = Cfg;\n  return <div><b className="k">{t("t")}</b><Cc value={e.v} /></div>;\n}';
  assert.equal(check(raw(src, 'P')).accepted, true);
  assert.equal(check(raw(src.replace('className="k"', 'className="j"'), 'P')).accepted, false);
  // single/many roles are not interchangeable: one child routes to jsx, two to jsxs
  assert.match(normalizerSource(oracle.jsxRuntime), /\?N\(__sm_t,__sm_o,__sm_k\):N\(__sm_t,__sm_o\);return __sm_h\?p\(/);
});
test('classic (Preact-style) reference: children are variadic and the key stays a prop', () => {
  const ref = 'function Item(p){return h("li",{class:p.cls,key:p.id},p.label,p.n)}';
  const {check, oracle} = checker({user: unit(ref, {external: ['h'], imports: ['import{h}from"preact";']})});
  assert.equal(oracle.jsxRuntime.style, 'classic');
  assert.equal(check(raw('function Item(p) { return <li class={p.cls} key={p.id}>{p.label}{p.n}</li>; }', 'Item')).accepted, true);
  assert.equal(check(raw('function Item(p) { return <li class={p.cls} key={p.id}>{p.n}{p.label}</li>; }', 'Item')).accepted, false);
});

// ----------------------------------------------------------------- unsupported runtimes
test('an unsupported runtime is reported by name, not passed and not failed', () => {
  const solid = 'function S(p){var n=tmpl();return effect(function(){n.textContent=p.t}),n}';
  const {check} = checker({user: unit(solid, {units: [{code: 'tmpl=template("<div></div>")', primary: false, kind: 'variable_declarator', declaration_kind: 'var', emission_order: 0}], external: ['effect', 'template']})}, 'jsx');
  const result = check(raw('function S(p) { return <div>{p.t}</div>; }', 'S'));
  assert.equal(result.accepted, false); assert.equal(result.ineligible, 'jsx_runtime_unsupported:dom_template'); assert.equal(result.failedAt, null);
});
test('JSX candidate for a reference with no recognizable factory is ineligible with a reason', () => {
  const {check} = checker({user: unit('function f(a){return a===1?"x":typeof a=="string"?a.trim():a}')});
  assert.equal(check(raw('function f(a) { return <b>{a}</b>; }', 'f')).ineligible, 'jsx_runtime_unsupported:no_factory_in_reference');
  // and a non-JSX candidate for the same row is still graded normally
  assert.equal(check(raw('function f(a) { return a === 1 ? "x" : typeof a === "string" ? a.trim() : a; }', 'f')).accepted, true);
});
test('a candidate cannot name the grader helpers itself', () => {
  const {check} = checker(CARD_ROW);
  const result = check(raw('function Card(p) { return __sm_jsx("div", null); }', 'Card'));
  assert.equal(result.accepted, false); assert.equal(result.failedAt, 'linkage');
});

// ------------------------------------------------------------------ default unchanged
test('without a JSX runtime the grader keeps the classic transform (React unresolved) and the old ineligible label', () => {
  const {check, oracle} = checker(CARD_ROW, 'jsx', {jsx: false});
  assert.equal('jsxRuntime' in oracle, false);
  assert.equal(check(raw(CARD_OK, 'Card')).ineligible, 'jsx_runtime_unmodeled');
  const spec = {unitKind: 'function', language: 'jsx', interfaceNames: [], closure: [], probes: [{target: 'module.exports', args: [1]}], referenceSignature: 'x', requestKeys: []};
  const graded = gradeUnit(raw('function f(){ return <b/>; }', 'f'), spec);
  assert.equal(graded.failedAt, 'linkage'); assert.equal(graded.stages.linkage.reason, 'unresolved_dependency'); assert.deepEqual(graded.stages.linkage.names, ['React']);
});
test('non-JSX rows: the stub prelude and oracle program are byte-identical with the option on or off', () => {
  const row = {user: {...unit('function p(e){return track("click",{id:e&&e.id})}', {external: ['track'], imports: ['import{t as track}from"./x.js";']}), requested_language: 'js'}};
  const on = rowToOracle(row), off = rowToOracle(row, {jsx: false});
  assert.deepEqual(on.oracle.support, off.oracle.support); assert.equal(on.oracle.jsxRuntime.status, 'none');
  assert.deepEqual({...on.oracle, jsxRuntime: undefined}, {...off.oracle, jsxRuntime: undefined});
});
test('normalizer text is empty for anything but a modeled runtime', () => {
  assert.equal(normalizerSource(null), ''); assert.equal(normalizerSource({status: 'unsupported', kind: 'dom_template'}), '');
});

// ---------------------------------------------------------- teacher adaptation with aliases
const outside = (...entries) => new Map(entries.map(([emitted, names, unnamed = 0]) => [emitted, {names: new Set(names), unnamed}]));
test('lowercase emitted component binding: deferred by default, aliased on request (block body, expression body, closing tags)', () => {
  const src = 'function List({items}) {\n  return <ul><Item n={1}/>{items.map(i => <Row key={i.id}>{i.name}</Row>)}</ul>;\n}';
  const out = outside(['ce', ['Item']], ['ro', ['Row']]);
  assert.equal(adaptReferences(src, 'jsx', out).reason, 'jsx_tag_needs_capitalized_binding');
  const r = adaptTeacher({source: src, language: 'jsx', outside: out, externalNames: ['ce', 'ro'], jsxAlias: true});
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(r.source, /^function List\(\{items\}\) \{\n  const Ce = ce;\n  const Ro = ro;\n/); assert.match(r.source, /<Ce n=\{1\}\/>/); assert.match(r.source, /<Ro key=\{i\.id\}>\{i\.name\}<\/Ro>/);
  assert.deepEqual(r.jsxAliases.map(a => a[0]).sort(), ['ce', 'ro']);
  const arrow = adaptTeacher({source: '({label}) => (\n  <Cell>{label}</Cell>\n)', language: 'tsx', outside: outside(['ce', ['Cell']]), externalNames: ['ce'], jsxAlias: true});
  assert.ok(arrow.ok, JSON.stringify(arrow)); assert.match(arrow.source, /=> \{\n  const Ce = ce;\n  return \(/); assert.match(arrow.source, /<Ce>\{label\}<\/Ce>/);
});
test('alias names avoid every token already in the unit and every supplied binding', () => {
  const r = adaptTeacher({source: 'x => <Cell label={Ce}/>', language: 'jsx', outside: outside(['ce', ['Cell']], ['Ce', ['Ce'], 1]), externalNames: ['ce', 'Ce'], jsxAlias: true});
  assert.ok(r.ok, JSON.stringify(r)); assert.match(r.source, /const Ce2 = ce;/); assert.match(r.source, /<Ce2 label=\{Ce\}\/>/);
});
test('rows that adapt today are byte-identical with the alias option on; a tag outside any function stays deferred', () => {
  for (const [src, out] of [['function f(){ return <Bt/>; }', outside(['Bt', ['Bt'], 1])], ['function f(){ return <div><Ui.Card/></div>; }', outside(['u', ['Ui']])], ['function f(x){ return helper(x); }', outside(['h', ['helper']])]]) {
    const a = adaptReferences(src, 'jsx', out), b = adaptReferences(src, 'jsx', out, {jsxAlias: true});
    assert.equal(a.ok, true); assert.deepEqual(b, a);
  }
  const top = adaptReferences('const el = <Cell/>;', 'jsx', outside(['ce', ['Cell']]), {jsxAlias: true});
  assert.equal(top.ok, false); assert.equal(top.reason, 'jsx_alias_outside_function');
});
test('an aliased target verifies under the JSX runtime model (adapted teacher passes the oracle of its own row)', () => {
  // authored teacher uses the authored spelling `Pill`; the compiled unit calls the factory with the emitted lowercase binding `pl`.
  const compiled = 'function Tag(p){return c("span",{className:"tag",children:[c(pl,{label:p.name}),p.n]})}';
  const closure = [{code: 'function Pill(p){return c("i",{children:p.label})}', primary: false, kind: 'FunctionDeclaration', emission_order: 1}];
  const adapted = adaptTeacher({source: 'function Tag(p) { return <span className="tag"><Pill label={p.name}/>{p.n}</span>; }', language: 'jsx', outside: outside(['pl', ['Pill']]), externalNames: ['c', 'pl'], jsxAlias: true});
  assert.ok(adapted.ok, JSON.stringify(adapted)); assert.match(adapted.source, /const Pl = pl;/);
  const {check} = checker({user: unit(compiled, {external: ['c', 'pl'], imports: ['import{j as c,P as pl}from"./x.js";'], units: closure})});
  const result = check(raw(adapted.source, 'Tag'));
  assert.equal(result.accepted, true, JSON.stringify(result));
});
console.log(`${n} tests passed`);
