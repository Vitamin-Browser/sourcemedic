/** Readable lexical aliases compiled back to deployed names.
 * Unedited views emit original bytes, preserving function-source reflection.
 * View-only output is never a certificate for executing the renamed text.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import crypto from 'node:crypto';
const traverse=traverseModule.default||traverseModule;
const generate=generateModule.default||generateModule;
const options={sourceType:'unambiguous',tokens:true};
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');

function scopes(ast){
 const result=new Map();
 traverse(ast,{enter(p){if(p.scope&&!result.has(p.scope))result.set(p.scope,'s'+result.size)}});
 return result;
}
function canonical(ast){
 traverse(ast,{ObjectProperty(p){const n=p.node;
  if(!n.computed&&t.isIdentifier(n.key)&&t.isIdentifier(n.value)&&n.key.name===n.value.name)n.shorthand=true;
 }});
 return generate(ast,{comments:false,compact:true,minified:true}).code;
}
function rename(ast,aliases,inverse=false){
 const indexed=new Map([...scopes(ast)].map(([scope,id])=>[id,scope]));
 const steps=[];
 for(const alias of aliases){
  const scope=indexed.get(alias.scope),from=inverse?alias.readable:alias.original,to=inverse?alias.original:alias.readable;
  const binding=scope?.getOwnBinding(from);
  if(!binding)throw new Error('source_view_scope_changed: '+alias.scope+':'+from);
  if(!t.isValidIdentifier(to))throw new Error('invalid_source_alias');
  const temp='__sourcemedic_alias_'+sha(alias.scope+':'+from+':'+to).slice(0,20);
  if(scope.hasBinding(temp)||scope.hasGlobal(temp))throw new Error('source_alias_marker_collision');
  steps.push({scope,from,to,temp});
 }
 for(const step of steps)step.scope.rename(step.from,step.temp);
 for(const step of steps){
  if(step.scope.hasOwnBinding(step.to))throw new Error('source_alias_local_collision: '+step.to);
  step.scope.rename(step.temp,step.to);
 }
}

export function extractSemanticViewBindings(code){
 const ast=parse(code,options),result=[],seen=new Set();
 for(const[scope,id]of scopes(ast))for(const[name,binding]of Object.entries(scope.bindings)){
  if(seen.has(binding.identifier.start))continue;
  seen.add(binding.identifier.start);
  if(binding.scope.path.isProgram()&&binding.path.findParent(p=>p.isExportNamedDeclaration()||p.isExportDefaultDeclaration()))continue;
  result.push({key:id+':'+name,name,scope_id:id,kind:binding.kind,refs:binding.referencePaths.length,
   start:binding.identifier.start,end:binding.identifier.end,line:binding.identifier.loc?.start.line || 1,
   snippet:code.slice(Math.max(0,binding.path.node.start-100),Math.min(code.length,binding.path.node.end+100,binding.path.node.start+1500))});
 }
 return result;
}

export function createSemanticSourceView(original,bindingMap){
 const ast=parse(original,options),inventory=extractSemanticViewBindings(original);
 const known=new Map(inventory.map(b=>[b.key,b]));
 const aliases=[];
 for(const[key,value]of Object.entries(bindingMap)){
  const binding=known.get(key);
  if(!binding)throw new Error('unknown_source_view_binding: '+key);
  if(value!==binding.name)aliases.push({scope:binding.scope_id,original:binding.name,readable:String(value)});
 }
 rename(ast,aliases);
 const code=generate(ast,{comments:true,compact:false}).code;
 const lowered=parse(code,options);rename(lowered,aliases,true);
 if(canonical(lowered)!==canonical(parse(original,options)))throw new Error('source_view_binding_graph_changed');
 return{code,aliases,certificate:{kind:'source_view_only',originalSha256:sha(original),viewSha256:sha(code),
  aliasesSha256:sha(JSON.stringify(aliases)),unchangedViewCompilesToOriginalBytes:true}};
}

export function compileSemanticSourceView(original,view,aliases,{allowEdits=false}={}){
 const base=parse(original,options),lowered=parse(view,options);
 rename(lowered,aliases,true);
 if(canonical(base)===canonical(lowered))return{code:original,unchanged:true,byteIdentical:true};
 if(!allowEdits)throw new Error('semantic_source_view_contains_behavior_edits');
 // Lower scalar edits at their original spans. Structural edits need explicit
 // scope correspondence; reject them instead of reformatting reflected code.
 const edits=[];
 const ignored=new Set(['start','end','loc','extra','leadingComments','trailingComments','innerComments','comments','tokens']);
 function visit(before,after){
  if(before===after)return;
  if(before===null||after===null||typeof before!==typeof after)throw new Error('unsupported_source_view_structural_edit');
  if(Array.isArray(before)){
   if(!Array.isArray(after)||before.length!==after.length)throw new Error('unsupported_source_view_structural_edit');
   before.forEach((value,index)=>visit(value,after[index]));return;
  }
  if(typeof before!=='object')throw new Error('unsupported_source_view_scalar_edit');
  if(before.type!==after.type)throw new Error('unsupported_source_view_structural_edit');
  if(['StringLiteral','NumericLiteral','BooleanLiteral','BigIntLiteral'].includes(before.type)){
   if(before.value!==after.value)edits.push({start:before.start,end:before.end,code:generate(after).code});
   return;
  }
  const keys=new Set([...Object.keys(before),...Object.keys(after)]);
  for(const key of keys){
   if(ignored.has(key)||key==='shorthand')continue;
   if(key==='operator'&&before[key]!==after[key]&&['BinaryExpression','LogicalExpression','AssignmentExpression'].includes(before.type)){
    const token=base.tokens.find(token=>token.start>=before.left.end&&token.end<=before.right.start&&token.value===before.operator);
    if(!token)throw new Error('source_view_operator_span_missing');
    edits.push({start:token.start,end:token.end,code:after.operator});continue;
   }
   visit(before[key],after[key]);
  }
 }
 visit(base.program,lowered.program);
 const output=new MagicString(original);
 for(const edit of edits)output.overwrite(edit.start,edit.end,edit.code);
 const code=output.toString();
 if(canonical(parse(code,options))!==canonical(lowered))throw new Error('source_view_edit_lowering_mismatch');
 return{code,unchanged:false,byteIdentical:false,loweredEdits:edits.length};
}
