import { parse } from '@babel/parser';
import { analyzeValueFlow } from '../src/value_flow.mjs';
import assert from 'node:assert/strict';
const verdict = (code, sourceType = 'unambiguous') => { const a = analyzeValueFlow(parse(code, { sourceType, plugins: ['jsx'] })); const m = a.keyVerdicts(); return m.has('h') ? m.get('h') : 'no-site'; };
const cases = [
  // must stay pinned (keys reachable from outside)
  ['export const r={h:1};', 'pin'], ['const r={h:1};export {r};', 'pin'], ['const r={h:1};export default r;', 'pin'],
  ['window.r={h:1};', 'pin'], ['var r={h:1};globalThis.cfg=r;', 'pin'], ['var r={h:1};module.exports=r;', 'pin'], ['var r={h:1};exports.r=r;', 'pin'],
  ['var r={h:1};self.postMessage(r);', 'pin'], ['var r={h:1};document.body.dataset.x=r;', 'pin'], ['var r={h:1};someLib.configure(r);', 'pin'],
  ['var r={h:1};function f(){return r}export {f};', 'pin'], ['var r={h:1};var s=[r];window.list=s;', 'pin'], ['export function f(o){return o.h}', 'pin'],
  ['var r={h:1};import("./x.js").then(m=>m.use(r));', 'pin'], ['var r={h:1};new Worker("w.js").postMessage(r)', 'pin'], ['var r={h:1};var p=new Proxy(r,{});p.h;', 'pin'],
  ['var r={h:1};Object.assign(target,r);', 'pin'], ['var r={h:1};for (var k in r) console.log(k);', 'pin'], ['var r={h:1};console.log(Object.keys(r));', 'pin'],
  ['var r={h:1};console.log(JSON.stringify(r));', 'pin'], ['var r={h:1};console.log(r);', 'ok'], ['function f(e){return e.h}el.addEventListener("x",f);', 'pin'],
  ['class C{constructor(){this.h=1}}export {C};', 'pin'], ['class C extends HTMLElement{constructor(){super();this.h=1}}', 'pin'],
  ['var r={h:1};var q={inner:r};send(q);', 'pin'], ['var r={h:1};var arr=[];arr.push(r);console.log(arr);', 'ok'], ['var r={h:1};var m=new Map();m.set(1,r);report(m);', 'pin'],
  ['var r={h:1};throw r;', 'pin'], ['var r={h:1};eval("r.x");r.h;', 'pin'], ['var r={h:1};eval("x");r.h;', 'ok'], ['var r={h:1},s="r";eval(s+".x");r.h;', 'pin'], ['var r={h:1};var k="h";r[k];', 'pin'], ['fetch("/a").then(x=>x.json()).then(d=>d.h);', 'pin'],
  ['new Promise(res=>{xhr.onload=res}).then(v=>v.h);', 'pin'], ['function f(o){return o.h}var x=f.bind(null);ext(x);', 'pin'],
  ['function C(p){return p.h}var e=<C h={1}/>;', 'pin'], ['var e=<div h={1}/>;var o={h:2};console.log(o.h);', 'pin'],
  ['function C(p){return p.h}var e=<C {...{h:1}}/>;', 'pin'], ['var M={C:function(p){return p.h}};var e=<M.C x={1}/>;', 'pin'],
  // copies, prototypes, loop heads, unknown keys, built-in callbacks, setters, dynamic code
  ['var r={h:1};console.log(r.h);send({...r});', 'pin'], ['var r={h:1};var t={};Object.assign(t,r);send(t);', 'pin'],
  ['var r={h:1};console.log(Object.keys({...r}).join());', 'pin'], ['var r={h:1,z:2};var {z,...o}=r;console.log(JSON.stringify(o));', 'pin'],
  ['var r={h:1};var o=Object.create(r);for(var k in o)console.log(k);', 'pin'], ['function F(){}F.prototype.h=1;for(var k in new F())console.log(k);', 'pin'],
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
];
let bad = 0;
for (const [code, want] of cases) {
  const v = verdict(code);
  const got = v ? 'pin' : 'ok';
  if (got !== want) { bad++; console.log('WRONG', want, '->', v, '|', code); }
}
// In a module, top-level bindings are not globals.
if (verdict('var r={h:1};Function(code)();console.log(r.h)', 'module') !== null) { bad++; console.log('WRONG module top level is not global'); }
assert.equal(bad, 0, `${bad} wrong of ${cases.length}`);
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
  assert.deepEqual(v(runtime(mods, ';n.c')).map(Boolean), [true, true]);                    // the module cache is read
  assert.deepEqual(v(runtime(mods, ';self.webpackChunkapp=[]')).map(Boolean), [true, true]); // other chunks
  assert.deepEqual(v(runtime(mods.replace('n(1)', 'n(3)'))).map(Boolean), [true, true]);  // module 1 required by no one
  // CommonJS modules: `module.exports`.
  assert.deepEqual(v(runtime('1:e=>{e.exports={h:function(x){return x.w}}},2:(e,t,n)=>{console.log(n(1).h({w:1}))}')), [null, null]);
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
