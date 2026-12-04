/** Mechanical deobfuscation is a tool; compiled differential checks gate its use. */
import fs from 'node:fs';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {deobfuscateJs} from '../../../service/src/deobfuscator_unbundler.mjs';
import {primaryCallable} from './compiled_check.mjs';
import {checkContextual} from './contextual_check.mjs';
const traverse=traverseModule.default||traverseModule;
export async function normalizeInput(unit){
 try{
  const original=primaryCallable(unit),names=[...original.code.matchAll(/value:([$\w]+)\(\.\.\.args\)/g)],name=names.at(-1)?.[1];
  if(!name)return {changed:false,unit,reason:'primary_binding_unavailable'};
  const simplified=await deobfuscateJs(original.code,{force:true,timeoutMs:8000});
  if(!simplified.deobfuscated)return {changed:false,unit,reason:simplified.error||'mechanical_normalization_unavailable'};
  let source=null;
  traverse(parse(simplified.code,{sourceType:'unambiguous'}),{
   FunctionDeclaration(p){if(p.node.id?.name===name)source=simplified.code.slice(p.node.start,p.node.end);},
   VariableDeclarator(p){if(p.node.id.type==='Identifier'&&p.node.id.name===name&&['FunctionExpression','ArrowFunctionExpression'].includes(p.node.init?.type))
    source=simplified.code.slice(p.node.init.start,p.node.init.end);},
  });
  if(!source)return {changed:false,unit,reason:'normalized_primary_binding_not_found'};
  const proposal={unit_kind:'function',language:unit.requested_language,path:'normalized.js',suggested_name:name,source};
  const checks=[11,97].map(seed=>checkContextual(unit,proposal,{seed,feedback:false}));
  if(!checks.every(c=>c.accepted))return {changed:false,unit,reason:'normalization_differential_not_verified'};
  const normalized={...unit,compiled_units:[{asset:'asset-1.js',kind:'function_carrier',code:name+'=('+source+')'}],public_imports:[],
   context_kind:'mechanically normalized emitted function; checked against original compiled implementation on two probe pools'};
  return {changed:true,unit:normalized,inputChars:unit.compiled_units.reduce((sum,u)=>sum+u.code.length,0),normalizedChars:source.length,
   originalCompiledParityVerified:true,privateSourceOrMapsUsed:false};
 }catch(error){return {changed:false,unit,reason:error.message.split('\n')[0]};}
}
if(process.argv[1]===new URL(import.meta.url).pathname){const request=JSON.parse(fs.readFileSync(0,'utf8'));process.stdout.write(JSON.stringify(await normalizeInput(request.unit)));}
