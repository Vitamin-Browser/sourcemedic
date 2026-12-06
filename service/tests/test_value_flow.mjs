import { parse } from '@babel/parser';
import { analyzeValueFlow } from '../src/value_flow.mjs';
import assert from 'node:assert/strict';
const verdict = (code) => { const a = analyzeValueFlow(parse(code, { sourceType: 'unambiguous', plugins: ['jsx'] })); const m = a.keyVerdicts(); return m.has('h') ? m.get('h') : 'no-site'; };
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
  ['var r={h:1};throw r;', 'pin'], ['var r={h:1};eval("x");r.h;', 'pin'], ['var r={h:1};var k="h";r[k];', 'pin'], ['fetch("/a").then(x=>x.json()).then(d=>d.h);', 'pin'],
  ['new Promise(res=>{xhr.onload=res}).then(v=>v.h);', 'pin'], ['function f(o){return o.h}var x=f.bind(null);ext(x);', 'pin'],
  // may be renamed (objects stay inside)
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
assert.equal(bad, 0, `${bad} wrong of ${cases.length}`);
console.log(`PASS value flow decides which keys stay inside the file (${cases.length} cases)`);
