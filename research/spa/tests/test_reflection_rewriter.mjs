import assert from 'node:assert/strict';
import {rewriteReflectionForRecovery} from '../src/reflection_rewriter.mjs';
import {prepareReflectionAwareJs,applyJsManifest} from '../src/ast_rename_engine.mjs';
import {checkJsFormalEquivalence} from '../src/formal_equivalence_checker.mjs';
import {checkRuntimeParity} from '../src/runtime_parity_verifier.mjs';

const cases=[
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
for(const code of cases){
 const prepared=prepareReflectionAwareJs(code,{includeAll:true});
 assert.equal(prepared.ok,true);assert.equal(prepared.reflection_rewritten,true,code);
 const names=Object.fromEntries(prepared.bindings.map((b,i)=>[b.key,'meaningfulValue'+i]));
 const applied=applyJsManifest(prepared.normalized_code,names);
 assert.ok(applied.stats.applied>0,code);
 assert.equal(checkJsFormalEquivalence(prepared.normalized_code,applied.code).formally_equivalent,true,code);
 const parity=checkRuntimeParity(code,applied.code,{allowDynamicCode:true});
 assert.equal(parity.status,'passed',code+JSON.stringify(parity).slice(0,600));
}
// Unsupported reflection must retain the old guard, never silently assume a
// native method or immutable value. Include aliases and custom class statics.
const rejected=[
 'function a(){}a.toString=()=>"custom";console.log(a.toString());',
 'function a(){}Object.defineProperty(a,"name",{value:"custom"});console.log(a.name);',
 'function a(){}const c=a;c.toString=()=>"custom";console.log(a.toString());',
 'function a(){}const c=a.toString;console.log(c.call(a));',
 'class a{static name="custom"}console.log(a.name);',
 'function a(){}const k="toString";console.log(a[k]());',
 'function a(){}Function.prototype.toString=()=>"custom";console.log(a.toString());',
 'function a(){}globalThis.Function.prototype.toString=()=>"custom";console.log(a.toString());',
 'function a(){}eval("a.name");console.log(a.name);',
 'function a(){}unknownExternal(a);console.log(a.name);',
 'const a=function n(){return n};console.log(a.name,a.toString());',
 'function a(){}globalThis.eval("a.name");console.log(a.name);',
 'Function=()=>()=>3;console.log(Function("return this")());',
 'class a{constructor(){this.constructor={name:"custom"}}}console.log(new a().constructor.name);',
 'function a(){}Function.prototype.toString=()=>"custom";console.log(Function.prototype.toString.call(a));',
];
for(const code of rejected)assert.equal(rewriteReflectionForRecovery(code).changed,false,code);
assert.equal(rewriteReflectionForRecovery('function Function(){return()=>3}console.log(Function("return this")())').changed,false);
assert.equal(rewriteReflectionForRecovery('const globalThis=3;console.log(Function("return this")())').changed,false);
const dynamic='console.log(Function("return this")().process,Function("return typeof require")())';
assert.equal(checkRuntimeParity(dynamic,dynamic).status,'excluded');
assert.equal(checkRuntimeParity(dynamic,dynamic,{allowDynamicCode:true}).status,'passed');
for(const code of [
 'function g(a=()=>1){console.log(a.name)}g();',
 'const {a=()=>1}={};console.log(a.name);',
 'let a;a=()=>1;console.log(a.name);',
]){
 const prepared=prepareReflectionAwareJs(code,{includeAll:true});
 const mapping=Object.fromEntries(prepared.bindings.map((b,i)=>[b.key,'meaningful'+i]));
 const result=applyJsManifest(prepared.normalized_code,mapping);
 assert.equal(checkRuntimeParity(code,result.code).status,'passed',code);
}
console.log('PASS reflection-code rewriting, real renames, original names/source, aliasing, TDZ, global accessors, and mutation/escape exclusions');
