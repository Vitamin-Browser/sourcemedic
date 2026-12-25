import { parse } from '@babel/parser';
import { analyzeValueFlow } from '../src/value_flow.mjs';
import assert from 'node:assert/strict';
const verdict = (code, sourceType = 'unambiguous') => { const a = analyzeValueFlow(parse(code, { sourceType, plugins: ['jsx'] })); const m = a.keyVerdicts(); return m.has('h') ? m.get('h') : 'no-site'; };
const HELPERS = 'function _defineProperty(e,r,t){return (r=_toPropertyKey(r)) in e?Object.defineProperty(e,r,{value:t,enumerable:!0,configurable:!0,writable:!0}):e[r]=t,e}'
  + 'function _toPropertyKey(t){var i=_toPrimitive(t,"string");return "symbol"==typeof i?i:i+""}'
  + 'function _toPrimitive(t,r){if("object"!=typeof t||!t)return t;var e=t[Symbol.toPrimitive];if(void 0!==e){var i=e.call(t,r||"default");if("object"!=typeof i)return i;throw new TypeError("x")}return("string"===r?String:Number)(t)}'
  + 'function ownKeys(e,r){var t=Object.keys(e);if(Object.getOwnPropertySymbols){var o=Object.getOwnPropertySymbols(e);r&&(o=o.filter(function(r){return Object.getOwnPropertyDescriptor(e,r).enumerable})),t.push.apply(t,o)}return t}'
  + 'function _objectSpread2(e){for(var r=1;r<arguments.length;r++){var t=null!=arguments[r]?arguments[r]:{};r%2?ownKeys(Object(t),!0).forEach(function(r){_defineProperty(e,r,t[r])}):Object.getOwnPropertyDescriptors?Object.defineProperties(e,Object.getOwnPropertyDescriptors(t)):ownKeys(Object(t)).forEach(function(r){Object.defineProperty(e,r,Object.getOwnPropertyDescriptor(t,r))})}return e}'
  + 'function _extends(){return _extends=Object.assign?Object.assign.bind():function(n){for(var e=1;e<arguments.length;e++){var t=arguments[e];for(var r in t)({}).hasOwnProperty.call(t,r)&&(n[r]=t[r])}return n},_extends.apply(null,arguments)}';
const cases = [
  // must stay pinned (keys reachable from outside)
  ['export const r={h:1};', 'pin'], ['const r={h:1};export {r};', 'pin'], ['const r={h:1};export default r;', 'pin'],
  ['window.r={h:1};', 'pin'], ['var r={h:1};globalThis.cfg=r;', 'pin'], ['var r={h:1};module.exports=r;', 'pin'], ['var r={h:1};exports.r=r;', 'pin'],
  ['var r={h:1};self.postMessage(r);', 'pin'], ['var r={h:1};document.body.dataset.x=r;', 'pin'], ['var r={h:1};someLib.configure(r);', 'pin'],
  ['var r={h:1};function f(){return r}export {f};', 'pin'], ['var r={h:1};var s=[r];window.list=s;', 'pin'], ['export function f(o){return o.h}', 'pin'],
  ['var r={h:1};import("./x.js").then(m=>m.use(r));', 'pin'], ['var r={h:1};new Worker("w.js").postMessage(r)', 'pin'], ['var r={h:1};var p=new Proxy(r,{});p.h;', 'pin'],
  ['var r={h:1};Object.assign(target,r);', 'pin'], ['var r={h:1};for (var k in r) send(k);', 'pin'], ['var r={h:1};for (var k in r) console.log(k);', 'ok'], ['var r={h:1};send(Object.keys(r));', 'pin'], ['var r={h:1};console.log(Object.keys(r));', 'ok'],
  ['var r={h:1};console.log(JSON.stringify(r));', 'pin'], ['var r={h:1};console.log(r);', 'ok'], ['function f(e){return e.h}el.addEventListener("x",f);', 'pin'],
  ['class C{constructor(){this.h=1}}export {C};', 'pin'], ['class C extends HTMLElement{constructor(){super();this.h=1}}', 'pin'],
  ['var r={h:1};var q={inner:r};send(q);', 'pin'], ['var r={h:1};var arr=[];arr.push(r);console.log(arr);', 'ok'], ['var r={h:1};var m=new Map();m.set(1,r);report(m);', 'pin'],
  ['var r={h:1};throw r;', 'pin'], ['var r={h:1};eval("r.x");r.h;', 'pin'], ['var r={h:1};eval("x");r.h;', 'ok'], ['var r={h:1},s="r";eval(s+".x");r.h;', 'pin'], ['var r={h:1};var k="h";r[k];', 'ok'], ['var r={h:1};var k="h";r[k];send(k)', 'pin'], ['var r={h:1};var k="h";r[k];if(k===x)f()', 'pin'], ['fetch("/a").then(x=>x.json()).then(d=>d.h);', 'pin'],
  ['new Promise(res=>{xhr.onload=res}).then(v=>v.h);', 'pin'], ['function f(o){return o.h}var x=f.bind(null);ext(x);', 'pin'],
  ['function C(p){return p.h}var e=<C h={1}/>;', 'pin'], ['var e=<div h={1}/>;var o={h:2};console.log(o.h);', 'pin'],
  ['function C(p){return p.h}var e=<C {...{h:1}}/>;', 'pin'], ['var M={C:function(p){return p.h}};var e=<M.C x={1}/>;', 'pin'],
  // copies, prototypes, loop heads, unknown keys, built-in callbacks, setters, dynamic code
  ['var r={h:1};console.log(r.h);send({...r});', 'pin'], ['var r={h:1};var t={};Object.assign(t,r);send(t);', 'pin'],
  ['var r={h:1};console.log(Object.keys({...r}).join());', 'pin'], ['var r={h:1,z:2};var {z,...o}=r;console.log(JSON.stringify(o));', 'pin'],
  ['var r={h:1};var o=Object.create(r);for(var k in o)send(k);', 'pin'], ['function F(){}F.prototype.h=1;for(var k in new F())send(k);', 'pin'],
  ['class C{h(){return 1}}console.log(Object.getOwnPropertyNames(C.prototype).join());', 'pin'],
  ['var r={h:1},e;for(e=r;;)break;send(e);', 'pin'], ['var r={h:1},a=[],i=0;a[i]=r;send(a[0]);', 'pin'], ['var r={h:1},o={},k="a";o[k]=r;send(o.a);', 'pin'],
  ['var r={h:1},a=[],i=0;a[i]=JSON.parse("{}");console.log(r.h,a[0].h)', 'pin'], ['var r={h:1};var g=Object.fromEntries([["a",r]]);send(g.a);', 'pin'],
  ['var r={h:1};var g=Object.groupBy([r],()=>"a");send(g.a);', 'pin'], ['var r={h:1};ext.sort(function(a,b){console.log(b.h);return 0});console.log(r.h)', 'pin'],
  ['var r={h:1};send([r].reduce(function(a){return a}))', 'pin'], ['var r={h:1};function f(a){send(a)}var g=f.bind(null,r);g();', 'pin'],
  ['var r={h:1};function f(a){send(a)}setTimeout(f,0,r);', 'pin'], ['var r={h:2};JSON.parse("{}",function(k,v){console.log(this.h);return v});console.log(r.h)', 'pin'],
  ['var r={h:1};var o={set z(v){send(v)}};o.z=r;', 'pin'], ['var r={h:1};class S{set z(v){send(v)}};var o=new S();o.z=r;', 'pin'],
  ['var r={h:1};var it=[r][Symbol.iterator]();send(it.next().value);', 'pin'], ['ext.delete("/s",{data:{h:1}})', 'pin'], ['ext.find({h:1})', 'pin'],
  ['function f(a){arguments[0]=JSON.parse("{}");return a.h}console.log(f({h:1}));', 'pin'], ['var r={h:1};console.log(r[`h`]);', 'pin'],
  ['var r={h:1};globalThis.eval("r.h")', 'pin'], ['var r={h:1};setTimeout("r.h")', 'pin'], ['var r={h:1};var e=eval;e("r.h")', 'pin'],
  ['var o={h:1};console.log("h" in o)', 'ok'], ['var o={h:1};console.log(o.hasOwnProperty("h"))', 'ok'], ['console.log("h" in ext);var o={h:1};', 'pin'],
  ['var r={h:1};with(r){console.log(h)}', 'pin'], ['var r={h:1},q={h:2};with(q){console.log(x)}console.log(r.h)', 'pin'],
  ['var r={h:1};var c="return r";Function(c)().w;', 'pin'], ['var r={h:1};function run(c){return eval(c)}run("1+1");console.log(r.h)', 'ok'],
  ['var r={h:1};function run(c){return eval(c)}run("r");console.log(r.h)', 'pin'], ['var r={h:1};console.log(window.r.h)', 'pin'],
  // bundles: each module factory's module, exports and require come from outside
  ['var m={1:function(e,t,n){t.cfg={h:1}},2:function(e,t,n){},3:function(e){}};', 'pin'],
  ['!function(m){m[0]({},{})}([function(e,t){e.exports={h:1}},function(){},function(){}]);', 'pin'],
  ['var m={1:function(e,t,n){var r={h:1};console.log(r.h);t.x=1},2:function(e,t,n){},3:function(e){}};', 'ok'],
  ['var r={h:1};Function("return r")().w;console.log(r.h)', 'pin'], ['var r={h:1};var F=Function;F("x")', 'pin'], ['var r={h:1};Function(code)();r.h', 'pin'],
  ['function m(){var r={h:1};var g=Function("return this")();console.log(r.h, x instanceof Function, Function.prototype.toString.call(f))}m()', 'ok'],
  ['var r={h:1};var j=Function;j(code)();console.log(r.h)', 'pin'], ['function m(){var r={h:1};var j=Function;j(code)(r)}m()', 'pin'],
  ['function m(){var r={h:1};var j=Function;j(code)();console.log(r.h)}m()', 'ok'], ['function m(){var r={h:1};globalThis.eval(code);console.log(r.h)}m()', 'ok'],
  ['function m(){var r={h:1};eval(code);console.log(r.h)}m()', 'pin'],
  // may be renamed (objects stay inside)
  ['class A{constructor(p){this.p=p}g(){return this.p.h}}class B extends A{constructor(p){super(p)}}console.log(new B({h:2}).g());', 'ok'],
  ['var o={h:1};console.log(Object.prototype.hasOwnProperty.call(o,"x"),"y" in o,Object.hasOwn(o,"z"),o.h);', 'ok'],
  ['class K{constructor(){this.f=this.f.bind(this)}f(a){return a.h}}console.log(new K().f({h:2}));', 'ok'],
  ['var m={};var d={c:()=>cfg};var cfg={h:3};for(var k in d)Object.defineProperty(m,k,{enumerable:true,get:d[k]});console.log(m.c.h);', 'ok'],
  ['var r={h:1};function f(a,b){console.log(b.h)}var g=f.bind(null,0);g(r);', 'ok'],
  ['var r={h:1};console.log(r.h);', 'ok'], ['function a(b){return b.h}var r={h:2};console.log(a(r));', 'ok'], ['var r={h:2};var {h}=r;console.log(h)', 'ok'],
  ['var items=[{h:1},{h:2}];console.log(items.map(i=>i.h));', 'ok'], ['class C{constructor(){this.h=1}get(){return this.h}}var c=new C();console.log(c.get());', 'ok'],
  ['var s={h:1};var t={...s,w:2};console.log(t.h);', 'ok'], ['var m=new Map();m.set(1,{h:1});console.log(m.get(1).h);', 'ok'],
  ['async function f(){return {h:1}}f().then(v=>console.log(v.h));', 'ok'], ['var r={h:1};setTimeout(()=>console.log(r.h),0);', 'ok'],
  ['function F(){this.h=1}F.prototype.g=function(){return this.h};console.log(new F().g());', 'ok'],
  ['var store={h:0,inc(){this.h++}};document.body.onclick=()=>store.inc();console.log(store.h);', 'ok'],
  ['var list=[{h:1}];list.forEach(function(x){console.log(x.h)});', 'ok'], ['const r={h:1};for (const x of [r]) console.log(x.h);', 'ok'],
  ['var o={h:1};var p=Object.freeze(o);console.log(p.h);', 'ok'], ['var a=[{h:3}];var b=a.filter(x=>x.h>1).map(x=>x.h);console.log(b);', 'ok'],
  // compiled helpers, analysed per call site; keys followed as values
  [HELPERS + 'var a={h:1};var b=_objectSpread2({},a);console.log(b.h);send(_objectSpread2({},{q:1}));', 'ok'],
  [HELPERS + 'var a={h:1};send(_objectSpread2({},a));', 'pin'],
  [HELPERS + 'class C{constructor(){_defineProperty(this,"h",1)}g(){return this.h}}console.log(new C().g());send(_defineProperty({},"q",2));', 'ok'],
  [HELPERS + 'var a={h:1};var b=_extends({},a);console.log(b.h);', 'ok'], [HELPERS + 'var a={h:1};send(_extends({},a));', 'pin'],
  ['var a={h:1},b={};for(var k in a)b[k]=a[k];console.log(b.h)', 'ok'], ['var a={h:1},b={};for(var k in a)b[k]=a[k];send(b)', 'pin'],
  ['var a={h:1},b={};Object.keys(a).forEach(function(k){b[k]=a[k]});console.log(b.h)', 'ok'], ['var a={h:1};Object.keys(a).forEach(function(k){window[k]=1})', 'pin'],
  ['var a={h:1};console.log(Object.keys(a).sort())', 'pin'], ['var a={h:1};console.log(Object.values(a).length)', 'ok'],
  ['var K={x:"h"};var o={h:1};console.log(o[K.x])', 'ok'], ['var o={h:1};console.log(Reflect.get(o,"h"),Reflect.has(o,"h"))', 'ok'],
  ['var a=[{h:1}],i=0;i++;console.log(a[i].h)', 'ok'], ['var a={h:1};var b=structuredClone(a);console.log(b.h)', 'ok'],
  ['var p={h:1},o={};Object.setPrototypeOf(o,p);console.log(o.h);send(o)', 'pin'], ['var p={h:1},o={};Object.setPrototypeOf(o,p);console.log(o.h)', 'ok'],
  ['var a=[],b=[{h:1}];a.push.apply(a,b);send(a)', 'pin'], ['var o={h:1};var e=Object.entries(o).map(function(p){return [p[0],p[1]]});console.log(Object.fromEntries(e).h)', 'ok'],
  ['var o={h:1};console.log(Number("x")+o.h, String(o.h))', 'ok'],
  // `this.m()` runs the method where it is defined, whoever holds the instance
  ['class W extends Base{run(){var o={h:1};this.reg(o);console.log(o.h)}reg(x){}}', 'ok'], ['class W extends Base{run(){var o={h:1};this.other(o);console.log(o.h)}}', 'pin'],
  ['var api={run(){var o={h:1};this.reg(o);console.log(o.h)},reg(x){}};window.api=api;', 'ok'], ['class W extends Base{reg(o){console.log(o.h)}}', 'pin'],
  // React elements: own function components get their props; host elements and statics are React's
  ['function C(p){return p.h}React.createElement(C,{h:1})', 'ok'], ['function C(p){return p.h}(0,r.jsx)(C,{h:1})', 'ok'],
  ['React.createElement("div",{h:1})', 'pin'], ['function C(p){return p.h}C.defaultProps={h:1};React.createElement(C,{})', 'pin'],
  ['var o={h:1};document.createElement("div",o)', 'pin'],
];
let bad = 0;
for (const [code, want] of cases) {
  const v = verdict(code);
  const got = v ? 'pin' : 'ok';
  if (got !== want) { bad++; console.log('WRONG', want, '->', v, '|', code); }
}
// In a module, top-level bindings are not globals.
if (verdict('var r={h:1};Function(code)();console.log(r.h)', 'module') !== null) { bad++; console.log('WRONG module top level is not global'); }
// An app: classic scripts share globals, modules import each other, webpack chunks share a registry.
const appVerdict = (files, closed = true) => {
  let base = 0;
  const programs = files.map(([path, code, sourceType = 'script']) => {
    const ast = parse(code, { sourceType, startIndex: base });
    base += code.length + 1;
    return { ast, path };
  });
  const m = analyzeValueFlow(programs, { closed }).keyVerdicts();
  return m.has('h') ? m.get('h') : 'no-site';
};
const appCases = [
  [[['a.js', 'var store={h:1};'], ['b.js', 'console.log(store.h)']], 'ok'],
  [[['a.js', 'var store={h:1};'], ['b.js', 'send(store)']], 'pin'],
  [[['a.js', 'export const x=1;var o={h:1};export {o as A};', 'module'], ['b.js', 'import {A as q} from "./a.js";console.log(q.h)', 'module']], 'ok'],
  [[['a.js', 'var o={h:1};export {o as A};', 'module'], ['b.js', 'import {A} from "./a.js";send(A)', 'module']], 'pin'],
  [[['a.js', 'var o={h:1};export {o as A};', 'module'], ['b.js', 'import("./a.js").then(function(m){console.log(m.A.h)})', 'module']], 'ok'],
  [[['a.js', 'var o={h:1};export {o as A};', 'module'], ['b.js', 'import(x)', 'module']], 'pin'],
  [[['a.js', 'var o={h:1};export {o as A};', 'module']], 'ok'],
  [[['a.js', 'var o={h:1};export {o as A};', 'module']], 'pin', false],
  [[['runtime.js', '(()=>{var e={},t={};function r(n){var o=t[n];if(void 0!==o)return o.exports;var i=t[n]={exports:{}};return e[n](i,i.exports,r),i.exports}r.m=e;r.d=(e,t)=>{for(var n in t)r.o(t,n)&&!r.o(e,n)&&Object.defineProperty(e,n,{enumerable:!0,get:t[n]})};r.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);var c=(e,t)=>{var[n,o,a]=t;for(var i in o)r.o(o,i)&&(r.m[i]=o[i]);a&&a(r)},s=self.webpackChunkapp=self.webpackChunkapp||[];s.forEach(c.bind(null,0)),s.push=c.bind(null,s.push.bind(s))})();'],
    ['main.js', '(self.webpackChunkapp=self.webpackChunkapp||[]).push([[1],{10:(e,t,n)=>{n.d(t,{A:()=>o});var o={h:1}},11:(e,t,n)=>{var i=n(10);console.log(i.A.h)}},e=>{e(e.s=11)}]);']], 'ok'],
  [[['runtime.js', '(()=>{var e={},t={};function r(n){var o=t[n];if(void 0!==o)return o.exports;var i=t[n]={exports:{}};return e[n](i,i.exports,r),i.exports}r.m=e;r.d=(e,t)=>{};r.o=(e,t)=>1;var s=self.webpackChunkapp=self.webpackChunkapp||[];})();'],
    ['main.js', '(self.webpackChunkapp=self.webpackChunkapp||[]).push([[1],{10:(e,t,n)=>{n.d(t,{A:()=>o});var o={h:1}},11:(e,t,n)=>{n.e(7).then(n.bind(n,10)).then(function(m){console.log(m.A.h)})}},e=>{e(e.s=11)}]);']], 'pin'],
];
for (const [files, want, closed] of appCases) {
  const v = appVerdict(files, closed ?? true);
  const got = v ? 'pin' : 'ok';
  if (got !== want) { bad++; console.log('WRONG app', want, '->', v, '|', files.map((f) => f[0]).join(' ')); }
}
assert.equal(bad, 0, `${bad} wrong of ${cases.length + appCases.length}`);
console.log(`PASS value flow decides which keys stay inside the file (${cases.length} cases)`);

// Keys named like Object.prototype members are edited only when asked for.
const { renameFileProperties } = await import('../src/structural_rename.mjs');
assert.equal(renameFileProperties('class A{constructor(p){this.p=p}g(){return this.p.w}}console.log(new A({w:1}).g())', [{ from: 'w', to: 'width' }]).code,
  'class A{constructor(p){this.p=p}g(){return this.p.width}}console.log(new A({width:1}).g())');
console.log('PASS property edits leave inherited names alone');

// A function read back out of an escaped object still counts as name-observed.
const ast = (code) => parse(code, { sourceType: 'unambiguous', plugins: ['jsx'] });
assert.equal(analyzeValueFlow(ast('var o={f:function abc(){}};send(o);console.log(o.f.name)')).nameObservedFunctions().size, 1);
assert.equal(analyzeValueFlow(ast('function abc(){}console.log(abc.name)')).nameObservedFunctions().size, 1);
// Past its work budget the analysis widens: what is still in flight escapes, nothing is trusted
// beyond it, and the rest of the file keeps its precision.
{
  const code = 'var r={h:1};console.log(r.h);function f(o){return o.w}console.log(f({w:2}),f({w:3}))';
  const exact = analyzeValueFlow(ast(code));
  assert.equal(exact.keyVerdicts().get('w'), null);
  const tight = analyzeValueFlow(ast(code), { budget: 3 });
  assert.equal(tight.stats().widened, true);
  assert.equal(tight.hazard, null);
  assert.notEqual(tight.keyVerdicts().get('w'), null);
  // A node holding more than `cap` values is widened on its own.
  const merged = 'var a={h:1},b={h:2};var c=x?a:b;console.log(c.h)';
  assert.equal(analyzeValueFlow(ast(merged)).keyVerdicts().get('h'), null);
  assert.equal(analyzeValueFlow(ast(merged), { cap: 1 }).keyVerdicts().get('h'), 'object_escapes');
}
console.log('PASS name observation through escaped objects, the work budget and the cap');

// Key families: sites of one key on unrelated objects are decided separately.
{
  const fams = analyzeValueFlow(ast('var r={h:1};console.log(r.h);send({h:2});var q={h:3};console.log(q.h)')).keyFamilies().filter((f) => f.key === 'h');
  assert.deepEqual(fams.map((f) => [f.reason, f.sites.length]).sort(), [['object_escapes', 1], [null, 2], [null, 2]].sort());
  // Prototypes, copies and subclasses join a family.
  const one = (code) => analyzeValueFlow(ast(code)).keyFamilies().filter((f) => f.key === 'h').length;
  assert.equal(one('class A{h(){}}class B extends A{}console.log(new B().h())'), 1);
  assert.equal(one('class A{static h(){}}class B extends A{}console.log(B.h())'), 1);
  assert.equal(one('var o={h:1};var c={...o};console.log(c.h)'), 1);
  assert.equal(one('function F(){}F.prototype.h=1;console.log(new F().h)'), 1);
}
console.log('PASS key families');

// Webpack: `require(id)` is that module's exports, so an export and its uses are one family.
{
  const runtime = (modules, tail = '') => `(()=>{var e={${modules}},t={};function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})},n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);n(2)${tail}})();`;
  const mods = '1:(e,t,n)=>{n.d(t,{h:()=>r});var r=function(x){return x.w}},2:(e,t,n)=>{var o=n(1);console.log((0,o.h)({w:1}))}';
  const v = (code) => { const m = analyzeValueFlow(ast(code)).keyVerdicts(); return [m.get('h'), m.get('w')]; };
  assert.deepEqual(v(runtime(mods)), [null, null]);
  assert.deepEqual(v(runtime(mods.replace('2:(e,t,n)=>{var o=n(1)', '2:(e,t,n)=>{var o=n(x)'))).map(Boolean), [true, true]); // unknown id
  assert.deepEqual(v(runtime(mods.replace('var o=n(1)', 'var o=n(1);n.c'))).map(Boolean), [true, true]); // a module reads the cache
  assert.deepEqual(v(runtime(mods, ';n.c')), [null, null]);                                      // the runtime keeps it
  assert.deepEqual(v(runtime(mods, ';window.req=n')).map(Boolean), [true, true]);                // the runtime hands out require
  assert.deepEqual(v(runtime(mods, ';self.webpackChunkapp=[]')).map(Boolean), [true, true]); // other chunks
  assert.deepEqual(v(runtime(mods.replace('n(1)', 'n(3)'))).map(Boolean), [true, true]);  // module 1 required by no one
  // CommonJS modules: `module.exports`.
  assert.deepEqual(v(runtime('1:e=>{e.exports={h:function(x){return x.w}}},2:(e,t,n)=>{console.log(n(1).h({w:1}))}')), [null, null]);
  // Webpack 5 concise ObjectMethod factories (`396(t,n,e){...}`) and top-level runtime `n(396)`.
  const wp5 = '(()=>{var t={396(t,n,e){function u(x){return x.w}e.d(n,{a:()=>u})}},n={};function e(o){var r=n[o];if(void 0!==r)return r.exports;var u=n[o]={exports:{}};return t[o](u,u.exports,e),u.exports}e.d=(t,n)=>{for(var o in n)e.o(n,o)&&!e.o(t,o)&&Object.defineProperty(t,o,{enumerable:!0,get:n[o]})};e.o=(t,n)=>Object.prototype.hasOwnProperty.call(t,n);var m=e(396);console.log(m.a({w:1}))})();';
  const wp5v = analyzeValueFlow(ast(wp5)).keyVerdicts();
  assert.deepEqual([wp5v.get('a'), wp5v.get('w')], [null, null]);
}
console.log('PASS webpack modules are linked');

// Code compiled from strings protects exactly the bindings it can name.
const { protectedRenameBindings } = await import('../src/rename_hazards.mjs');
const protectedNames = (code, sourceType = 'script') => {
  const p = protectedRenameBindings(parse(code, { sourceType }));
  return { names: [...p].map((b) => b.identifier.name).sort().join(','), source: p.sourceSensitive };
};
assert.deepEqual(protectedNames('var a=1;function f(){var b=2;eval(s)}function g(){var c=3}'), { names: 'a,b,f,g,s'.split(',').filter((n) => n !== 's').join(','), source: false });
assert.deepEqual(protectedNames('var a=1;function f(){var b=2;return Function("return this")()}'), { names: '', source: false });
assert.deepEqual(protectedNames('var a=1,c=2;Function("return a")'), { names: 'a', source: false });
assert.deepEqual(protectedNames('var a=1;function f(){var b;var F=Function;F(s)}'), { names: 'a,f', source: false });
assert.deepEqual(protectedNames('var a=1;function f(){var b;Function(s)}', 'module'), { names: '', source: false });
assert.equal(protectedNames('function f(){var b=1}Function.prototype.toString.call(f)').source, true);
// Source text is protected where it is read: the stringified function, not the file.
assert.deepEqual(protectedNames('function f(){var b=1}function g(){var c=2}Function.prototype.toString.call(f)'), { names: 'b,f', source: true });
assert.deepEqual(protectedNames('var fp=Function.prototype,ts=fp.toString;function f(){var b}function g(){var c}ts.call(f)'), { names: 'b,f', source: true });
assert.deepEqual(protectedNames('function f(){var b}function g(){var c}console.log(""+f, g.toString())'), { names: 'b,c,f,g', source: true });
assert.deepEqual(protectedNames('var x=1;function f(){return x}function g(){var c}send(String(f))'), { names: 'f,x', source: true });
assert.deepEqual(protectedNames('function f(){var b}var s=ext.toString()+String(ext2)'), { names: '', source: false });
// A direct eval of a known text reaches only the names it uses (and declares).
assert.deepEqual(protectedNames('function f(){var b=2,c=3;return eval("b+1")}'), { names: 'b', source: false });
assert.deepEqual(protectedNames('function f(){var b=2,c=3;eval("var c=1")}'), { names: 'c', source: false });
assert.deepEqual(protectedNames('function f(x){var b=2,c=3;return eval(x)}f("c")'), { names: 'c', source: false });
// The global object names top-level bindings of a script.
assert.deepEqual(protectedNames('var a=1,b=2;function f(){return window.a}'), { names: 'a', source: false });
assert.deepEqual(protectedNames('var a=1,b=2;function f(k){return window[k]}'), { names: 'a,b,f', source: false });
assert.deepEqual(protectedNames('var a=1,b=2;function f(){return window.a}', 'module'), { names: '', source: false });
assert.deepEqual(protectedNames('var a=1;function f(){var b;globalThis.eval(s)}'), { names: 'a,f', source: false });
console.log('PASS strings compiled as code protect the bindings they can see');

// Local live-range splitting (mini-SSA): Closure ADVANCED slot reuse must not falsely escape
// dead internal objects, while conditional branches that may still hold the object remain sound.
{
  const closureReuse = `
    function run(a) {
      a = { o: 42 };
      const sum = a.o + 1;
      a = JSON.stringify({ B: sum });
      window.out = a;
      return sum;
    }
    run(1);
  `;
  const f1 = analyzeValueFlow(parse(closureReuse)).keyFamilies();
  const famO = f1.find((f) => f.key === 'o');
  const famB = f1.find((f) => f.key === 'B');
  assert.equal(famO?.reason, null, `expected internal slot 'o' safe after overwrite, got ${famO?.reason}`);
  assert.equal(famB?.reason, 'object_escapes', `expected JSON-serialized 'B' to remain escaped, got ${famB?.reason}`);

  // Soundness check: if the overwrite is ONLY in one branch, the object can still escape!
  const conditionalEscape = `
    function run(cond) {
      let a = { o: 42 };
      if (cond) a = "safe";
      window.out = a;
      return a.o;
    }
    run(false);
  `;
  const f2 = analyzeValueFlow(parse(conditionalEscape)).keyFamilies();
  const famO2 = f2.find((f) => f.key === 'o');
  assert.equal(famO2?.reason, 'object_escapes', 'conditional overwrite must still mark object escaped');
  console.log('PASS local live-range splitting separates Closure ADVANCED slot reuse soundly');
}

// Upgrade 2.1: Constant StringLiteral.split(StringLiteral) populates exact string keys instead of PRIM.
{
  // Reading `obj[k]` over `"voucherId accountName".split(" ")` must NOT mark unrelated internal `obj.a` as keys_enumerated,
  // while keeping `"voucherId"` and `"accountName"` pinned (`key_not_editable`) and escaping objects pinned (`object_escapes`).
  const splitSafe = `
    function inspect() {
      const obj = { a: 42, voucherId: "V-1", accountName: "Acme" };
      for (const k of "voucherId accountName".split(" ")) {
        console.log(obj[k]);
      }
      return obj.a;
    }
    inspect();
  `;
  const fSafe = analyzeValueFlow(parse(splitSafe)).keyFamilies();
  assert.equal(fSafe.find((f) => f.key === 'a')?.reason, null, 'unrelated internal key a should stay safe');
  assert.equal(fSafe.find((f) => f.key === 'voucherId')?.reason, 'key_not_editable');
  assert.equal(fSafe.find((f) => f.key === 'accountName')?.reason, 'key_not_editable');

  // Soundness: if the constant split actually includes a mangled key `a`, `obj.a` MUST stay pinned!
  const splitHitsKey = `
    function inspect() {
      const obj = { a: 42, b: 99 };
      for (const k of "a voucherId".split(" ")) {
        console.log(obj[k]);
      }
      return obj.a + obj.b;
    }
    inspect();
  `;
  const fHits = analyzeValueFlow(parse(splitHitsKey)).keyFamilies();
  assert.equal(fHits.find((f) => f.key === 'a')?.reason, 'key_not_editable', 'key present in split string must be pinned');
  assert.equal(fHits.find((f) => f.key === 'b')?.reason, null, 'key absent from split string remains safe');

  // Soundness: dynamic receiver or separator still marks the object as keys_enumerated!
  const splitDyn = `
    function inspect(sep) {
      const obj = { a: 42, voucherId: "V-1" };
      for (const k of "voucherId accountName".split(sep)) {
        console.log(obj[k]);
      }
      return obj.a;
    }
    inspect(" ");
  `;
  const fDyn = analyzeValueFlow(parse(splitDyn)).keyFamilies();
  assert.equal(fDyn.find((f) => f.key === 'a')?.reason, 'keys_enumerated');

  // Soundness: escaping object with constant split still remains object_escapes!
  const splitEsc = `
    function inspect() {
      const obj = { a: 42, voucherId: "V-1" };
      for (const k of "voucherId accountName".split(" ")) {
        console.log(obj[k]);
      }
      window.leaked = obj;
      return obj.a;
    }
    inspect();
  `;
  const fEsc = analyzeValueFlow(parse(splitEsc)).keyFamilies();
  assert.equal(fEsc.find((f) => f.key === 'a')?.reason, 'object_escapes');
  console.log('PASS constant StringLiteral.split(StringLiteral) populates exact string values soundly');
}

// Harness-5: plainObject classification + Webpack 5 runtime helper site emission on topNode
{
  // 1. Plain object literals vs non-plain allocations (class, function, array, collection, Object.create, __proto__, mixed)
  const kindsCode = `
    const plain = { a: 1, b: 2 };
    const copied = Object.assign({}, plain);
    console.log(plain.a, copied.b);

    class Box { constructor() { this.c = 1; } d() { return this.c; } }
    console.log(new Box().d());

    function fn() {}
    fn.e = 1;
    console.log(fn.e);

    const arr = [1];
    arr.f = 2;
    console.log(arr.f);

    const custom = Object.create(null);
    custom.g = 3;
    console.log(custom.g);

    const mixed = Math.random() > 0.5 ? { h: 1 } : new Box();
    console.log(mixed.h);
  `;
  const kf = analyzeValueFlow(parse(kindsCode)).keyFamilies();
  const byKey = (k) => kf.find((f) => f.key === k);
  assert.equal(byKey('a')?.plainObject, true, 'plain object literal must be plainObject=true');
  assert.equal(byKey('b')?.plainObject, true, 'Object.assign copy of plain literal must be plainObject=true');
  assert.equal(byKey('c')?.plainObject, false, 'class instance field must be plainObject=false');
  assert.equal(byKey('d')?.plainObject, false, 'class prototype method must be plainObject=false');
  assert.equal(byKey('e')?.plainObject, false, 'function property must be plainObject=false');
  assert.equal(byKey('f')?.plainObject, false, 'array property must be plainObject=false');
  assert.equal(byKey('g')?.plainObject, false, 'Object.create object must be plainObject=false');
  assert.equal(byKey('h')?.plainObject, false, 'mixed plain+class family must be plainObject=false');

  // 2. Webpack 5 runtime helpers (`n.d`, `n.o`, `n.O`, `n.m = e`) emit external_object sites on topNode
  // so disjoint safe module exports named `d`, `o`, `m`, `O` remain safe and never fall into uncovered.
  const wp5 = `(()=>{
    var e={
      916(t,e,n){
        n.d(e,{a:()=>f1,b:()=>f2,c:()=>f3,d:()=>f4,o:()=>f5,m:()=>f6});
        function f1(){return 1}function f2(){return 2}function f3(){return 3}
        function f4(){return 4}function f5(){return 5}function f6(){return 6}
      },
      100(t,e,n){
        var r=n(916);
        console.log(r.a(),r.b(),r.c(),r.d(),r.o(),r.m());
      }
    },t={};
    function n(r){var o=t[r];if(void 0!==o)return o.exports;var i=t[r]={exports:{}};return e[r](i,i.exports,n),i.exports}
    n.m=e;
    n.d=(e,t)=>{for(var r in t)n.o(t,r)&&!n.o(e,r)&&Object.defineProperty(e,r,{enumerable:!0,get:t[r]})};
    n.o=(e,t)=>Object.prototype.hasOwnProperty.call(e,t);
    n(100);
  })();`;
  const wpFams = analyzeValueFlow(parse(wp5)).keyFamilies();
  const safeD = wpFams.filter((f) => f.key === 'd' && f.reason === null);
  const extD = wpFams.filter((f) => f.key === 'd' && f.reason === 'external_object');
  assert.equal(safeD.length, 1, 'module 916 export d must have a disjoint safe family');
  assert.equal(safeD[0].plainObject, false, 'webpack exports object must not be marked plainObject');
  assert.ok(extD.length >= 1, 'webpack runtime n.d must be accounted for as external_object on topNode');
  assert.equal(wpFams.filter((f) => f.key === 'o' && f.reason === null).length, 1, 'module export o must be safe');
  assert.equal(wpFams.filter((f) => f.key === 'm' && f.reason === null).length, 1, 'module export m must be safe');
  console.log('PASS Harness-5: plainObject classification and Webpack 5 runtime helper site accounting');
}

// Harness-7: Function.toString / Function.length / Function.name false globalCode(null) fix
{
  // Function.toString.call(r) / Function.toString / Function.length / Function.name must NOT trigger globalCode(null),
  // while properly recording stringified targets; Function.call/apply/bind and ALL eval.* MUST still set reachesGlobals=true.
  assert.equal(verdict('var r={h:1};Function.toString.call(r);console.log(r.h)'), null);
  assert.equal(verdict('var r={h:1};Function.toString.apply(r);console.log(r.h)'), null);
  assert.equal(verdict('var r={h:1};var ts=Function.toString;ts.call(r);console.log(r.h)'), null);
  assert.equal(verdict('var r={h:1};console.log(Function.length,Function.name,r.h)'), null);
  assert.deepEqual(
    protectedNames('var r={h:1};function f(){var b=1}function g(){var c=2}Function.toString.call(f)'),
    { names: 'b,f', source: true },
  );
  assert.deepEqual(
    protectedNames('var r={h:1};var ts=Function.toString;function f(){var b=1}function g(){var c=2}ts.call(f)'),
    { names: 'b,f', source: true },
  );
  assert.deepEqual(
    protectedNames('var r={h:1};Function.toString.call(r)'),
    { names: '', source: false },
  );

  // Critical safety: Function.call / Function.apply / Function.bind / computed Function[k] and ALL eval.* must stay strict!
  for (const dangerous of [
    'var r={h:1};Function.call(null,"return 1");console.log(r.h)',
    'var r={h:1};Function.apply(null,["return 1"]);console.log(r.h)',
    'var r={h:1};Function.bind(null,"return 1");console.log(r.h)',
    'var r={h:1};Function[k];console.log(r.h)',
    'var r={h:1};eval.call(null,"1");console.log(r.h)',
    'var r={h:1};eval.apply(null,["1"]);console.log(r.h)',
    'var r={h:1};eval.bind(null,"1");console.log(r.h)',
    'var r={h:1};eval.toString.call(r);console.log(r.h)',
    'var r={h:1};eval.length;console.log(r.h)',
    'var r={h:1};eval.name;console.log(r.h)',
  ]) {
    assert.equal(verdict(dangerous), 'object_escapes', `expected dangerous pattern to escape globals: ${dangerous}`);
    assert.ok(protectedNames(dangerous).names.split(',').includes('r'), `expected top-level r protected for: ${dangerous}`);
  }
  console.log('PASS Harness-7: Function.toString precision/safety');
}

// Harness-8: Eliminate false nameObservedFunctions explosion on external data `.name` reads
{
  // (a) External data `.name` reads (`space.name`, `program.name`) must NOT taint unrelated
  //     ESM-exported functions or JSX / options callbacks.
  const docmostLike = `
    import { jsx as _jsx } from "./jsx.js";
    import { useQuery as s } from "./query.js";
    function b(e) { return e + 1; }
    function E(e) { return s({ queryKey: ["summary", e], queryFn: () => b(e) }); }
    function P({ onChange: n, refetch: l }) {
      return _jsx("div", { onChange: (e) => n(e.target.value), onClick: () => l() });
    }
    function F({ space: e }) {
      return _jsx("span", { children: e.name });
    }
    export { E as l, P as n, F as t };
  `;
  const flowDoc = analyzeValueFlow(ast(docmostLike));
  assert.equal(flowDoc.nameObservedFunctions().size, 0,
    `external space.name must not taint ESM exports or JSX/queryFn callbacks, got ${flowDoc.nameObservedFunctions().size}`);
  assert.deepEqual(protectedNames(docmostLike, 'module'), { names: '', source: false });

  // Reading `.name` directly on an escaped local data object `{ name: "Space", onClick: fn }`
  // must NOT falsely taint its callback `fn`, whereas reading `o.onClick.name` MUST protect `fn`.
  const dataObjRead = 'var o = { name: "Space", onClick: function handler() {} }; send(o); console.log(o.name);';
  assert.equal(analyzeValueFlow(ast(dataObjRead)).nameObservedFunctions().size, 0);
  const cbNameRead = 'var o = { name: "Space", onClick: function handler() {} }; send(o); console.log(o.onClick.name);';
  assert.equal(analyzeValueFlow(ast(cbNameRead)).nameObservedFunctions().size, 1);

  // (b) Soundness: reading `.name` on a field loaded from an escaped local container (directly,
  //     via alias, nested container, unknown sibling field, or spread copy) MUST still protect `fn`.
  for (const mustProtect of [
    'var o={f:function abc(){}};send(o);console.log(o.f.name)',
    'var o={f:function abc(){}};send(o);var x=o;console.log(x.f.name)',
    'var o={f:function abc(){}};var w={a:o};send(w);console.log(w.a.f.name)',
    'var o={f:function abc(){}};send(o);var g=o.g;console.log(g.name)',
    'var o={f:function abc(){}};send(o);var c={...o};console.log(c.f.name)',
    'var arr=[function abc(){}];send(arr);var [f]=arr;console.log(f.name)',
  ]) {
    assert.equal(
      analyzeValueFlow(ast(mustProtect)).nameObservedFunctions().size,
      1,
      `expected escaped local container field .name read to protect abc: ${mustProtect}`,
    );
  }
  console.log('PASS Harness-8: external .name precision & escaped local container soundness');
}

// Harness-9: Sound precision for Symbol.for + computed load stringification, Vue computed/methods `this`
{
  // Fix 1a: Symbol.for(...) returns SYM (never triggers unknown computed key), and non-invoked
  // unknown computed load `e[y]` does not falsely stringify functions, while real `fn[k]()` /
  // `fn[k].call(fn)` / `Symbol.for(fn)` MUST still protect source text.
  const immerLike = `
    const STATE = Symbol.for("immer-state");
    const DRAFT = Symbol.for("immer-draftable");
    function ownWalk(e, cb) {
      const ks = Reflect.ownKeys(e);
      for (let i = 0; i < ks.length; i++) { const y = ks[i]; cb(y, e[y], e); }
    }
    class Immer {
      constructor() {
        this.produce = (t, r) => {
          if (typeof t === "function" && typeof r !== "function") {
            let init = r; r = t; let self = this;
            return function(w = init, ...p) { return self.produce(w, D => r.call(this, D, ...p)); };
          }
          if (t && (t[STATE] || t[DRAFT])) ownWalk(t, () => {});
          return r(t);
        };
      }
    }
    export { Immer };
  `;
  const vfImmer = analyzeValueFlow(ast(immerLike));
  assert.equal(vfImmer.sourceRegions().length, 0, 'Symbol.for and non-invoked Reflect.ownKeys load must not falsely flag recipe arrows in sourceRegions');
  assert.deepEqual(protectedNames(immerLike, 'module'), { names: '', source: false });

  // Soundness: invoking `fn[k]()`, `fn[k].call(fn)`, or `Symbol.for(fn)` MUST still protect `fn`!
  assert.equal(protectedNames('function secret(){var x=1}console.log(secret[k]())').source, true);
  assert.equal(protectedNames('function secret(){var x=1}var m=secret[k];console.log(m.call(secret))').source, true);
  assert.equal(protectedNames('function secret(){var x=1}Symbol.for(secret)').source, true);

  // Fix 1b: Vue Options API `computed` `${this.hostname}` reads the computed return value, NOT the
  // `hostname()` ObjectMethod source text; plain JS objects still protect `${this.other}` soundly.
  const vueComputed = `
    import { api as x } from "./api.js";
    const Comp = {
      data() { return { page: 1 }; },
      computed: {
        hostname() { return this.options.hostname || x.anonAddy; },
        endpoint() { return \`\${this.hostname}/api/aliases?page=\${this.page}\`; },
      },
      methods: { fetchData() { return this.endpoint; } },
    };
    export default Comp;
  `;
  assert.equal(analyzeValueFlow(ast(vueComputed)).sourceRegions().length, 0, 'Vue computed `${this.hostname}` must not falsely stringify hostname()');
  assert.deepEqual(protectedNames(vueComputed, 'module'), { names: '', source: false });

  // Soundness: plain JS object (not Vue options) and directly-called `opts.computed.endpoint()` MUST still protect!
  assert.equal(
    protectedNames('const api={other(){var s=1;return s},run(){return `${this.other}`}};window.api=api;').source,
    true,
    'plain JS object method interpolating `${this.other}` must stay protected',
  );
  assert.equal(
    protectedNames('const Comp={data(){return{}},computed:{host(){var s=1;return s},ep(){return `${this.host}`}}};Comp.computed.ep();').source,
    true,
    'directly calling Comp.computed.ep() must still wire Comp.computed into `this` and protect host()',
  );

  // Fix 1c: Vue Options API `methods` reading `this.calendars[i].name` must NOT taint unrelated
  // Vue render function `te` in `wrap(J, [['render', te]])` via `fromEscapedField`.
  const vueCalendar = `
    import { wrap as v } from "./vue.js";
    const J = {
      data() { return { days: null }; },
      computed: { calendars() { return this.options.urls || []; } },
      methods: {
        fetchData() { this.readFeed(this.calendars[0]); },
        readFeed(cal) { return cal.name || "default"; },
      },
    };
    function te(ctx) { return ctx.days; }
    export default v(J, [["render", te]]);
  `;
  assert.equal(analyzeValueFlow(ast(vueCalendar)).nameObservedFunctions().size, 0, 'Vue methods this.calendars[0].name must not falsely taint render fn te');
  assert.deepEqual(protectedNames(vueCalendar, 'module'), { names: '', source: false });

  console.log('PASS Harness-9: Symbol.for/computed-load & Vue Options API computed/methods precision + soundness');
}

// Audit Fix #2 + Bonus #2: Built-in member calls (`.at`, `.of`, `.is`, `console.*`, `.then`, `jsx`)
// do not poison unrelated internal plain objects via `uncovered`; React/Preact/Vue/Solid state hooks
// preserve container objects soundly until the state itself escapes.
{
  const { renameFileProperties } = await import('../src/structural_rename.mjs');

  // 1. Built-in member calls (`arr.at`, `Array.of`, `Object.is`, `p.then`, `console.log`) must not poison `.at`/`.of`/`.is`.
  const builtinCallCode = `(()=>{
    const arr = Array.of(1, 2, 3);
    const same = Object.is(arr.at(0), 1);
    const rec = { at: "2026-12-25", of: 42, is: true };
    Promise.resolve(rec).then((x) => console.log(x.at, x.of, x.is, same));
  })();`;
  const vfBuiltins = analyzeValueFlow(ast(builtinCallCode));
  const fams = vfBuiltins.keyFamilies();
  assert.ok(fams.some((f) => f.key === 'at' && f.reason === null), 'internal rec.at must have a safe family despite arr.at()');
  assert.ok(fams.some((f) => f.key === 'of' && f.reason === null), 'internal rec.of must have a safe family despite Array.of()');
  assert.ok(fams.some((f) => f.key === 'is' && f.reason === null), 'internal rec.is must have a safe family despite Object.is()');
  const renBuiltins = renameFileProperties(builtinCallCode, [
    { from: 'at', to: 'createdAt', rank: 3 },
    { from: 'of', to: 'count', rank: 3 },
    { from: 'is', to: 'enabled', rank: 3 },
  ]);
  assert.equal(renBuiltins.applied.at, 'createdAt');
  assert.equal(renBuiltins.applied.of, 'count');
  assert.equal(renBuiltins.applied.is, 'enabled');
  assert.ok(renBuiltins.code.includes('Array.of(') && renBuiltins.code.includes('Object.is(') && renBuiltins.code.includes('arr.at(0)'),
    `built-in methods must stay untouched: ${renBuiltins.code}`);

  // 2. React useState / useRef / useMemo container preservation (safe when internal).
  const reactSafe = `
    import { useState, useRef, useMemo } from "react";
    function Counter() {
      const [s, setS] = useState({ c: 0, n: "ok" });
      const r = useRef({ t: 100 });
      const m = useMemo(() => ({ v: s.c + r.current.t }), [s]);
      setS((prev) => ({ c: prev.c + 1, n: prev.n }));
      console.log(s.c, s.n, r.current.t, m.v);
    }
    Counter();
  `;
  const reactRen = renameFileProperties(reactSafe, [
    { from: 'c', to: 'count', rank: 3 },
    { from: 'n', to: 'label', rank: 3 },
    { from: 't', to: 'threshold', rank: 3 },
    { from: 'v', to: 'total', rank: 3 },
  ]);
  assert.equal(reactRen.applied.c, 'count', 'useState object property c must be safely renamable');
  assert.equal(reactRen.applied.n, 'label', 'useState object property n must be safely renamable');
  assert.equal(reactRen.applied.t, 'threshold', 'useRef.current property t must be safely renamable');
  assert.equal(reactRen.applied.v, 'total', 'useMemo return property v must be safely renamable');

  // 3. Soundness: React useState / useRef escaping to JSON.stringify or window MUST be rejected!
  const reactEscJson = `
    import { useState } from "react";
    function App() {
      const [s, setS] = useState({ c: 0 });
      console.log(JSON.stringify(s));
      setS({ c: 1 });
    }
    App();
  `;
  const reactEscJsonRen = renameFileProperties(reactEscJson, [{ from: 'c', to: 'count', rank: 3 }]);
  assert.equal(reactEscJsonRen.applied.c, undefined, 'useState escaped via JSON.stringify must NOT be renamed');

  const reactEscWin = `
    import { useRef } from "react";
    function App() {
      const r = useRef({ t: 1 });
      window.__debug = r;
      console.log(r.current.t);
    }
    App();
  `;
  const reactEscWinRen = renameFileProperties(reactEscWin, [{ from: 't', to: 'threshold', rank: 3 }]);
  assert.equal(reactEscWinRen.applied.t, undefined, 'useRef escaped to window must NOT be renamed');

  // 4. Vue reactive / ref / computed + Solid createSignal / createStore (safe when internal, rejected on escape or path write).
  const vueSolidSafe = `
    import { reactive, ref, computed } from "vue";
    import { createSignal, createStore } from "solid-js";
    const st = reactive({ a: 1 });
    const rf = ref({ b: 2 });
    const cp = computed(() => ({ d: st.a + rf.value.b }));
    const [sig, setSig] = createSignal({ e: 3 });
    const [store, setStore] = createStore({ f: 4 });
    setSig({ e: 5 });
    setStore({ f: 6 });
    console.log(st.a, rf.value.b, cp.value.d, sig().e, store.f);
  `;
  const vsRen = renameFileProperties(vueSolidSafe, [
    { from: 'a', to: 'alpha', rank: 3 },
    { from: 'b', to: 'beta', rank: 3 },
    { from: 'd', to: 'delta', rank: 3 },
    { from: 'e', to: 'epsilon', rank: 3 },
    { from: 'f', to: 'factor', rank: 3 },
  ]);
  assert.equal(vsRen.applied.a, 'alpha');
  assert.equal(vsRen.applied.b, 'beta');
  assert.equal(vsRen.applied.d, 'delta');
  assert.equal(vsRen.applied.e, 'epsilon');
  assert.equal(vsRen.applied.f, 'factor');

  const solidPathEscape = `
    import { createStore } from "solid-js/store";
    const [store, setStore] = createStore({ f: 4 });
    setStore("f", 9);
    console.log(store.f);
  `;
  const solidEscRen = renameFileProperties(solidPathEscape, [{ from: 'f', to: 'factor', rank: 3 }]);
  assert.equal(solidEscRen.applied.f, undefined, 'Solid setStore("f", val) string-path update must block renaming f');

  const vueEscWin = `
    import { reactive } from "vue";
    const st = reactive({ a: 1 });
    window.appState = st;
    console.log(st.a);
  `;
  const vueEscRen = renameFileProperties(vueEscWin, [{ from: 'a', to: 'alpha', rank: 3 }]);
  assert.equal(vueEscRen.applied.a, undefined, 'Vue reactive state assigned to window must NOT be renamed');

  console.log('PASS Audit Fix #2 + Bonus #2: built-in member calls & React/Vue/Solid state hook precision + soundness');
}

// Review Fixes: Lifted JSX local component prop flow + useEffect/useCallback/useReducer/memo/createMemo precision & soundness
{
  // 1. Lifted JSX `<Child item={s} />` + `useEffect(..., [s])` + `useCallback(..., [s])` + `React.memo` keep `s` internal.
  const jsxHookSafe = `
    import React, { useState, useEffect, useCallback, useReducer, memo } from "react";
    const Child = memo(function Child(p) {
      return <div className="row">{p.item.a}:{p.item.b}</div>;
    });
    function reducer(st, act) {
      return act.k === "inc" ? { q: st.q + 1 } : st;
    }
    function App() {
      const [s, setS] = useState({ a: 1, b: "ok" });
      const [rs, dispatch] = useReducer(reducer, { q: 0 });
      const bump = useCallback(() => {
        setS((prev) => ({ a: prev.a + 1, b: prev.b }));
        dispatch({ k: "inc" });
      }, [s, rs]);
      useEffect(() => {
        console.log(s.a, rs.q);
        return () => console.log(s.b);
      }, [s, rs]);
      return <section><Child item={s} /><button onClick={bump}>{rs.q}</button></section>;
    }
    export function mount() {
      return <App />;
    }
  `;
  const jsxRen = renameFileProperties(jsxHookSafe, [
    { from: 'a', to: 'count', rank: 3 },
    { from: 'b', to: 'label', rank: 3 },
    { from: 'q', to: 'total', rank: 3 },
    { from: 'k', to: 'kind', rank: 3 },
  ]);
  assert.equal(jsxRen.applied.a, 'count', 'lifted JSX local component + useEffect/useCallback deps must keep state.a renamable');
  assert.equal(jsxRen.applied.b, 'label', 'lifted JSX local component + cleanup must keep state.b renamable');
  assert.equal(jsxRen.applied.q, 'total', 'useReducer state.q must stay renamable when internal');
  assert.equal(jsxRen.applied.k, 'kind', 'useReducer action.k must stay renamable when internal');

  // 2. Soundness: passing state to an EXTERNAL component (`<ExternalComp item={s} />`) or host element MUST block renaming!
  const jsxExternalComp = `
    import { useState } from "react";
    import { ExternalCard } from "ui-kit";
    function App() {
      const [s] = useState({ a: 1 });
      return <ExternalCard item={s} />;
    }
    App();
  `;
  const jsxExtRen = renameFileProperties(jsxExternalComp, [{ from: 'a', to: 'count', rank: 3 }]);
  assert.equal(jsxExtRen.applied.a, undefined, 'state passed to external JSX component must NOT be renamed');

  const jsxHostEscape = `
    import { useState } from "react";
    function App() {
      const [s] = useState({ a: 1 });
      return <div data-raw={s} />;
    }
    App();
  `;
  const jsxHostRen = renameFileProperties(jsxHostEscape, [{ from: 'a', to: 'count', rank: 3 }]);
  assert.equal(jsxHostRen.applied.a, undefined, 'state passed to host DOM element attribute must NOT be renamed');

  const jsxChildLeaks = `
    import { useState } from "react";
    function Child(p) {
      window.__leak = p.item;
      return <span>{p.item.a}</span>;
    }
    function App() {
      const [s] = useState({ a: 1 });
      return <Child item={s} />;
    }
    App();
  `;
  const jsxLeakRen = renameFileProperties(jsxChildLeaks, [{ from: 'a', to: 'count', rank: 3 }]);
  assert.equal(jsxLeakRen.applied.a, undefined, 'state leaked by local JSX child to window must NOT be renamed');

  // 3. Solid createMemo / createEffect & Preact signals keep internal properties renamable.
  const solidEffectSafe = `
    import { createSignal, createMemo, createEffect } from "solid-js";
    const [sig] = createSignal({ a: 2 });
    const doubled = createMemo(() => ({ d: sig().a * 2 }));
    createEffect(() => { console.log(doubled().d); });
  `;
  const solidEffRen = renameFileProperties(solidEffectSafe, [
    { from: 'a', to: 'amount', rank: 3 },
    { from: 'd', to: 'doubledAmount', rank: 3 },
  ]);
  assert.equal(solidEffRen.applied.a, 'amount');
  assert.equal(solidEffRen.applied.d, 'doubledAmount');

  console.log('PASS Review Fixes: lifted JSX component prop flow & expanded React/Solid/Vue hook precision + soundness');
}
