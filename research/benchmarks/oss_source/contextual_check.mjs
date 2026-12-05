/** Structure-guided compiled-only probes; development revision of the verifier. */
import fs from 'node:fs';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {primaryCallable,repairProbes} from './compiled_check.mjs';
import {compileCallable,execute,usefulObservations,grade,mutations} from './callable.mjs';
const traverse=traverseModule.default||traverseModule;
const METHODS=new Set(['length','map','filter','reduce','sort','slice','splice','push','pop','join','split','some','every','find','findIndex','includes','indexOf','toLowerCase','toUpperCase','trim','localeCompare','test','match','replace','replaceAll','substring','substr','charAt','charCodeAt','toString','constructor','prototype','__proto__']);
export function contextualProbes(unit,arity,seed){
 const original=repairProbes(arity,seed),keys=new Set(['id','name']),primary=unit.compiled_units.find(u=>u.primary!==false);
 try{
  let ast;try{ast=parse('('+primary.code+')',{sourceType:'script'})}catch{ast=parse('var '+primary.code+';',{sourceType:'script'})}
  traverse(ast,{MemberExpression(p){const n=p.node,key=!n.computed&&n.property.type==='Identifier'?n.property.name:n.computed&&n.property.type==='StringLiteral'?n.property.value:null;
   if(key&&!METHODS.has(key)&&key.length<60)keys.add(key);},ObjectProperty(p){const key=p.node.key;if(!p.node.computed&&key.type==='Identifier'&&!METHODS.has(key.name))keys.add(key.name);}});
 }catch{}
 const value=(key,index)=>/children|items|rows|tables|columns|nodes|edges|list|values|entries/i.test(key)?[]:
  /count|level|usage|size|index|position|width|height|value|amount|total|price|rate|^x$|^y$/i.test(key)?seed+[2,0,1][index%3]:
  /^(?:is|has)[A-Z]|enabled|disabled|active|checked/i.test(key)?Boolean(index%2):`${key}-${seed}-${index}`;
 const objects=[0,1,2].map(index=>Object.fromEntries([...keys].map(key=>[key,value(key,index)])));
 for(const object of objects)for(const key of keys)if(/children|items|rows|nodes/i.test(key))object[key]=[{...objects[0],[key]:[]}];
 const structured=[...objects,[objects[1],objects[0]],[objects[2],objects[1],objects[0]],{...objects[0],items:objects,rows:objects}];
 // Exercise optional fields independently instead of making every observed
 // property present and truthy on all generated objects.
 for(const key of [...keys].slice(0,8)){
  const missing={...objects[0]};delete missing[key];structured.push(missing);
  for(const boundary of [null,'',0,false,[]])structured.push({...objects[0],[key]:boundary});
 }
 const add=args=>original.push({target:'module.exports',args});
 for(const shape of structured){add(Array.from({length:Math.max(1,arity)},()=>shape));if(arity>1)add([shape,objects[0],...Array(Math.max(0,arity-2)).fill(null)]);}
 if(arity>=2){
  const strings=['',`left-${seed}`,`left-${seed}-tail`,`other-${seed}`];
  for(const a of strings)for(const b of strings)for(const tail of [null,[],[strings[0]]])
   add([a,b,...Array(Math.max(0,arity-2)).fill(tail)]);
 }
 const seen=new Set();return original.filter(p=>{const key=JSON.stringify(p.args);if(seen.has(key))return false;seen.add(key);return true;});
}
export function checkContextual(unit,candidate,{seed=11,feedback=true}={}){
 try{
  const original=primaryCallable(unit),probes=contextualProbes(unit,original.arity,seed),reference=execute(original.code,probes),useful=usefulObservations(reference);
  if(!reference.ok||useful.length<3||new Set(useful).size<2)return {eligible:false,accepted:false,error:'compiled_reference_not_exercised'};
  const repeated=execute(original.code,probes);if(!repeated.ok||repeated._sig!==reference._sig)return {eligible:false,accepted:false,error:'compiled_reference_nondeterministic'};
  // Require the probes to distinguish at least one valid semantic mutation of
  // the primary compiled carrier. Constant/no-op observations earn no credit.
  let sensitive=false,checked=0;const primary=unit.compiled_units.find(u=>u.primary!==false);
  for(const mutation of mutations(primary.code,'js').slice(0,8)){
   try{const altered={...unit,compiled_units:unit.compiled_units.map(u=>u===primary?{...u,code:mutation}:u)},result=execute(primaryCallable(altered).code,probes);checked++;
    if(result.ok&&result._sig!==reference._sig){sensitive=true;break;}}
   catch{}
  }
  // Some simple functions have no supported mutation operator. Report that
  // coverage explicitly instead of pretending mutation sensitivity was proved.
  if(checked&&!sensitive)return {eligible:false,accepted:false,error:'compiled_probes_not_mutation_sensitive'};
  const result=grade(candidate,{language:unit.requested_language,signature:reference._sig,probes});
  const report={eligible:true,accepted:result.behaviorPassed===true,grade:result,verificationSource:'compiled-code-only-structure-guided',
   probes:probes.length,successfulReferenceProbes:useful.length,mutationSensitivity:{checked,detected:sensitive},semanticReadabilityReviewed:false};
  if(feedback&&!report.accepted){
   report.feedback={error:result.error||result.runtimeError||'behavior_mismatch'};
   if(result.sourceCompiles){const obj=typeof candidate==='string'?JSON.parse(candidate):candidate,program=compileCallable(obj.source,obj.language,obj.suggested_name),observed=execute(program.code,probes);
    if(observed.ok)report.feedback.counterexamples=reference.functionResults.flatMap((expected,i)=>{
     const actual=observed.functionResults[i];if(JSON.stringify(expected.value)===JSON.stringify(actual?.value))return [];
     const example={args:expected.args,expected:expected.value,actual:actual?.value};return JSON.stringify(example).length<=3000?[example]:[];
    }).slice(0,3);
   }
  }
  return report;
 }catch(error){return {eligible:false,accepted:false,error:error.message.split('\n')[0]};}
}
if(process.argv[1]===new URL(import.meta.url).pathname){const request=JSON.parse(fs.readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(checkContextual(request.unit,request.candidate,request.options)));}
