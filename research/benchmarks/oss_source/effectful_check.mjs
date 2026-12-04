/** Check returned values, argument mutation, root identity and common JS containers. */
import fs from 'node:fs';
import {primaryCallable} from './compiled_check.mjs';
import {contextualProbes} from './contextual_check.mjs';
import {compileCallable,execute,usefulObservations,grade} from './callable.mjs';
export function withEffects(program){
 const name=[...program.matchAll(/value:([$\w]+)\(\.\.\.args\)/g)].at(-1)?.[1],offset=program.lastIndexOf('module.exports=function sourceUnit');
 if(!name||offset<0)throw Error('missing_checked_callable_facade');
 return program.slice(0,offset)+`module.exports=function sourceUnit(...args){
  function snapshot(value,seen=new WeakSet(),depth=0){
   if(depth>8)return {$limit:true};
   if(value===null||typeof value!=='object')return value;
   if(seen.has(value))return {$cycle:true};seen.add(value);
   if(value instanceof Map)return {$container:'Map',entries:[...value].map(([k,v])=>[snapshot(k,seen,depth+1),snapshot(v,seen,depth+1)])};
   if(value instanceof Set)return {$container:'Set',values:[...value].map(v=>snapshot(v,seen,depth+1))};
   if(value instanceof Date)return {$container:'Date',time:value.getTime()};
   if(value instanceof RegExp)return {$container:'RegExp',source:value.source,flags:value.flags,lastIndex:value.lastIndex};
   if(ArrayBuffer.isView(value))return {$container:value.constructor.name,bytes:[...new Uint8Array(value.buffer,value.byteOffset,value.byteLength)]};
   if(Array.isArray(value))return value.map(v=>snapshot(v,seen,depth+1));
   return Object.fromEntries(Object.keys(value).sort().map(k=>[k,snapshot(value[k],seen,depth+1)]));
  }
  try{const value=${name}(...args);return {ok:true,value:snapshot(value),argsAfter:args.map(v=>snapshot(v)),
   returnedArgumentAliases:args.flatMap((v,i)=>v!==null&&typeof v==='object'&&Object.is(v,value)?[i]:[])};}
  catch(e){return {ok:false,error:String(e.name),argsAfter:args.map(v=>snapshot(v))};}
 };`;
}
export function checkEffects(unit,candidate,{seed=11,feedback=true}={}){
 try{
  const original=primaryCallable(unit),probes=contextualProbes(unit,original.arity,seed),reference=execute(withEffects(original.code),probes),useful=usefulObservations(reference);
  if(!reference.ok||useful.length<3||new Set(useful).size<2)return {eligible:false,accepted:false,error:'compiled_reference_not_exercised'};
  const repeated=execute(withEffects(original.code),probes);if(!repeated.ok||repeated._sig!==reference._sig)return {eligible:false,accepted:false,error:'compiled_reference_nondeterministic'};
  const checked=grade(candidate,{language:unit.requested_language,signature:'not-used-for-effects',probes});
  if(!checked.sourceCompiles)return {eligible:true,accepted:false,grade:checked,feedback:feedback?{error:checked.error||'source_compile_failed'}:undefined};
  const obj=typeof candidate==='string'?JSON.parse(candidate):candidate,program=compileCallable(obj.source,obj.language,obj.suggested_name),observed=execute(withEffects((unit.execution_mode==='strict'?'"use strict";\n':'')+program.code),probes);
  if(program.arity!==original.arity)return {eligible:true,accepted:false,grade:{...checked,behaviorPassed:false},
   feedback:feedback?{error:'wrong_primary_function_interface',expected_declared_parameters:original.arity,actual_declared_parameters:program.arity,
    required_scope:'entire primary compiled function, including any outer wrapper'}:undefined};
  const accepted=observed.ok&&observed._sig===reference._sig;
  const report={eligible:true,accepted,grade:{...checked,behaviorPassed:accepted},verificationSource:'compiled-code-only-with-effects',
   probes:probes.length,successfulReferenceProbes:useful.length,observes:['return value','argument mutation','returned argument identity','Map/Set/Date/RegExp/typed arrays'],semanticReadabilityReviewed:false};
  if(feedback&&!accepted){report.feedback={error:observed.error||'value_or_side_effect_mismatch'};
   if(observed.ok)report.feedback.counterexamples=reference.functionResults.flatMap((expected,i)=>{
    const actual=observed.functionResults[i];if(JSON.stringify(expected.value)===JSON.stringify(actual?.value))return [];
    const example={args:expected.args,expected:expected.value,actual:actual?.value};return JSON.stringify(example).length<=4500?[example]:[];
   }).slice(0,3);
  }
  return report;
 }catch(error){return {eligible:false,accepted:false,error:error.message.split('\n')[0]};}
}
if(process.argv[1]===new URL(import.meta.url).pathname){const request=JSON.parse(fs.readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(checkEffects(request.unit,request.candidate,request.options)));}
