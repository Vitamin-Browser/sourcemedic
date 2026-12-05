/** Feedback uses shipped code only. No authored source, map, or grading oracle. */
import fs from 'node:fs';
import {parse} from '@babel/parser';
import {compileCallable,execute,usefulObservations,grade} from './callable.mjs';

export function primaryCallable(unit){
 const primary=unit.compiled_units?.filter(u=>u.primary!==false)[0];
 if(!primary||unit.unit_kind!=='function')throw Error('callable_track_required');
 const mode=result=>({...result,code:(unit.execution_mode==='strict'?'"use strict";\n':'')+result.code});
 if(unit.compiled_units.length>1&&unit.compiled_units.some(u=>u.primary===true)){
  if(new Set(unit.compiled_units.map(u=>u.asset)).size>1)throw Error('multi_asset_runtime_not_supported');
  let node,name,primaryCode=primary.code;
  try{
   node=parse(primaryCode,{sourceType:'script'}).program.body[0];
   if(node?.type==='FunctionDeclaration')name=node.id?.name;
  }catch{}
  if(!name){
   try{const declaration=parse('var '+primaryCode+';',{sourceType:'script'}).program.body[0].declarations[0];
    if(declaration.id.type!=='Identifier'||!['FunctionExpression','ArrowFunctionExpression'].includes(declaration.init?.type))throw Error('not_primary_function');
    name=declaration.id.name;node=declaration.init;primaryCode='var '+primaryCode+';';
   }catch{throw Error('named_primary_carrier_required');}
  }
  const pieces=[...unit.compiled_units].sort((a,b)=>a.emission_order-b.emission_order).map(part=>part===primary?primaryCode:
   part.kind==='variable_declarator'?(part.declaration_kind||'var')+' '+part.code+';':part.code);
  const body=pieces.join('\n')+`\nmodule.exports=function sourceUnit(...args){try{return {ok:true,value:${name}(...args)}}catch(e){return {ok:false,error:String(e.name)}}};`;
  return mode({arity:node.params.length,code:body});
 }
 try{return mode(compileCallable(primary.code,'js'))}
 catch{
  // A raw emitted VariableDeclarator has no "var"/"const" prefix.
  const parsed=parse('var '+primary.code+';',{sourceType:'script'});
  if(parsed.program.body.length!==1||parsed.program.body[0].declarations.length!==1)throw Error('one_primary_carrier_required');
  return mode(compileCallable('var '+primary.code+';','js'));
 }
}
export function repairProbes(arity,seed=11){
 // Deliberately separate from frozen benchmark probes; no test oracle enters
 // inference. Values exercise different code paths and input shapes.
 let state=seed>>>0;const rand=()=>{state=(1664525*state+1013904223)>>>0;return state/2**32};
 const integer=()=>1+Math.floor(rand()*999),a=integer(),b=integer(),c=integer();
 // Boundary values stay in every pool: random nonzero/nonempty samples cannot
 // distinguish truthiness guards from null-only guards.
 const values=[0,-0,'',' ', -12.75-rand(),3.125+rand(),a,b,-c,integer(),`repair-check-${seed}`,`a_${seed}_c`,`a${seed}; b${a}; c${b}`,
  `https://example.net/path${seed}?x=${a}`,'#'+integer().toString(16).padStart(6,'0'),`  two words ${seed}  `,true,false,null,[],[a,-b,c],[`alpha${seed}`,`beta${a}`,`gamma${b}`],
  {id:`test-${seed}`,name:`Review ${a}`,value:b},{x:-a,y:b,width:c,height:integer()},{enabled:false,count:a},{foo:`bar${seed}`,items:[a,b],title:`Example ${c}`}];
 const probes=[{target:'module.exports',args:[]}];
 for(let i=0;i<values.length;i++)for(let variant=0;variant<2;variant++)probes.push({target:'module.exports',
  args:Array.from({length:Math.max(1,arity)},(_,j)=>values[(i+(variant?j*5:0))%values.length])});
 return probes;
}
export function checkCompiled(unit,candidate,{seed=11,feedback=true}={}){
 try{
  const original=primaryCallable(unit),probes=repairProbes(original.arity,seed),reference=execute(original.code,probes);
  const useful=usefulObservations(reference);
  if(!reference.ok||useful.length<3||new Set(useful).size<2)return {eligible:false,accepted:false,error:'compiled_reference_not_exercised'};
  const repeat=execute(original.code,probes);
  if(!repeat.ok||repeat._sig!==reference._sig)return {eligible:false,accepted:false,error:'compiled_reference_nondeterministic'};
  const result=grade(candidate,{language:unit.requested_language,signature:reference._sig,probes});
  const report={eligible:true,accepted:result.behaviorPassed===true,grade:result,verificationSource:'compiled-code-only',
   probes:probes.length,successfulReferenceProbes:useful.length,semanticReadabilityReviewed:false};
  if(feedback&&!report.accepted){
   report.feedback={error:result.error||result.runtimeError||'behavior_mismatch'};
   if(result.sourceCompiles){
    const obj=typeof candidate==='string'?JSON.parse(candidate):candidate,program=compileCallable(obj.source,obj.language,obj.suggested_name),observed=execute(program.code,probes);
    if(observed.ok)report.feedback.counterexamples=reference.functionResults.flatMap((expected,i)=>{
     const actual=observed.functionResults[i];if(JSON.stringify(expected.value)===JSON.stringify(actual?.value))return [];
     const example={args:expected.args,expected:expected.value,actual:actual?.value};
     return JSON.stringify(example).length<=3000?[example]:[];
    }).slice(0,3);
   }
  }
  return report;
 }catch(error){return {eligible:false,accepted:false,error:error.message.split('\n')[0]};}
}
if(process.argv[1]===new URL(import.meta.url).pathname){
 const request=JSON.parse(fs.readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(checkCompiled(request.unit,request.candidate,request.options)));
}
