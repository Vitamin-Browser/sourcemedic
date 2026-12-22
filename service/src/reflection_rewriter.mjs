/** Rewrite resolved reflection before lexical recovery.
 * Snapshots retain the deployed name/source as program data; they do not execute it.
 * Dynamic targets, mutation, escaping callables and eval remain unsupported.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import crypto from 'node:crypto';
const traverse=traverseModule.default||traverseModule;
const options={sourceType:'unambiguous',plugins:['jsx','typescript','classProperties','topLevelAwait']};
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const member=p=>p?.isMemberExpression()||p?.isOptionalMemberExpression();
const key=p=>member(p)?(p.node.computed&&t.isStringLiteral(p.node.property)?p.node.property.value:
  !p.node.computed?p.node.property.name:null):null;

/** At the start of a statement, `(` would continue one before it that ends without a semicolon. */
function startsStatement(path){
 const statement=path.getStatementParent();
 return Boolean(statement?.isExpressionStatement()&&statement.node.start===path.node.start&&statement.key>0&&statement.inList);
}

export function rewriteReflectionForRecovery(code){
 const ast=parse(code,options),sites=[],getters=[],allBindings=new Set(),seenScopes=new Set();
 let dynamicExecution=false,unknownFunctionAccess=false;
 const constructorCalls=new Set(),intrinsicSourceCalls=new Map();
 traverse(ast,{enter(p){
  if(p.scope&&!seenScopes.has(p.scope)){
   seenScopes.add(p.scope);for(const binding of Object.values(p.scope.bindings))allBindings.add(binding);
  }
  if(p.isWithStatement()||p.isReferencedIdentifier({name:'eval'}))dynamicExecution=true;
  if(member(p)&&['globalThis','window','self'].includes(p.node.object?.name)&&key(p)==='eval')dynamicExecution=true;
  if(p.isCallExpression()&&key(p.get('callee'))==='call'){
   const call=p.get('callee'),method=call.get('object'),prototype=member(method)?method.get('object'):null;
   const globalFunction=member(prototype)?prototype.get('object'):null;
   if(key(method)==='toString'&&key(prototype)==='prototype'&&globalFunction?.isIdentifier({name:'Function'})
      &&!globalFunction.scope.getBinding('Function')&&p.node.arguments.length===1&&t.isIdentifier(p.node.arguments[0])){
    constructorCalls.add(globalFunction.node);intrinsicSourceCalls.set(p.node.arguments[0],p);
   }
  }
  if((p.isCallExpression()||p.isNewExpression())&&t.isIdentifier(p.node.callee,{name:'Function'})&&!p.scope.getBinding('Function')){
   // Only the exact zero-argument global accessor idiom is lowered. Other
   // constructed code still needs string/lexical analysis and remains guarded.
   const args=p.node.arguments;
   if(args.length===1&&t.isStringLiteral(args[0])){
    let body;try{body=parse(args[0].value,{allowReturnOutsideFunction:true}).program.body}catch{}
    const invoke=p.parentPath;
    if(body?.length===1&&t.isReturnStatement(body[0])&&t.isThisExpression(body[0].argument)
       &&invoke.isCallExpression()&&invoke.node.callee===p.node&&!invoke.node.arguments.length
       &&!p.scope.getBinding('globalThis')){
     constructorCalls.add(p.node.callee);getters.push(invoke);
    }
   }
  }
 }});
 traverse(ast,{ReferencedIdentifier(p){
  if(p.node.name==='Function'&&!p.scope.getBinding('Function')&&!constructorCalls.has(p.node))unknownFunctionAccess=true;
  if(['globalThis','window','self'].includes(p.node.name)&&member(p.parentPath)&&key(p.parentPath)==='Function')unknownFunctionAccess=true;
 },AssignmentExpression(p){
  if(t.isIdentifier(p.node.left,{name:'Function'})&&!p.scope.getBinding('Function'))unknownFunctionAccess=true;
 },UpdateExpression(p){
  if(t.isIdentifier(p.node.argument,{name:'Function'})&&!p.scope.getBinding('Function'))unknownFunctionAccess=true;
 }});
 const resolved=new Map();
 function resolve(binding,seen=new Set()){
  if(!binding||!binding.constant||seen.has(binding))return null;
  if(resolved.has(binding))return resolved.get(binding);
  seen.add(binding);
  const p=binding.path,n=p.node;
  let target=null;
  if(t.isFunctionDeclaration(n)||t.isClassDeclaration(n)||t.isFunctionExpression(n)||t.isClassExpression(n))target={node:n,name:n.id?.name};
  else if(t.isVariableDeclarator(n)&&t.isIdentifier(n.id)){
   if(t.isIdentifier(n.init))target=resolve(p.scope.getBinding(n.init.name),seen);
   else if(t.isFunction(n.init)||t.isClass(n.init))target={node:n.init,name:n.init.id?.name||n.id.name};
  }
  // Static class members/blocks can replace the built-in name/toString.
  if(target&&t.isClass(target.node)&&target.node.body.body.some(part=>part.static||t.isStaticBlock(part)))target=null;
  resolved.set(binding,target);return target;
 }
 const groups=new Map();
 for(const binding of allBindings){const target=resolve(binding);if(!target)continue;
  if(!groups.has(target.node))groups.set(target.node,{target,bindings:new Set()});
  groups.get(target.node).bindings.add(binding);
 }
 const rejected=[];
 if(!dynamicExecution)for(const {target,bindings}of groups.values()){
  const reflections=[];let closed=true;
  for(const binding of bindings)for(const reference of binding.referencePaths){
   const parent=reference.parentPath;
   if(intrinsicSourceCalls.has(reference.node)&&!unknownFunctionAccess){
    reflections.push({path:intrinsicSourceCalls.get(reference.node),receiver:reference.node.name,
     value:code.slice(target.node.start,target.node.end),kind:'function-source-snapshot'});continue;
   }
   if(parent.isVariableDeclarator()&&parent.node.init===reference.node&&t.isIdentifier(parent.node.id)
      &&bindings.has(parent.scope.getBinding(parent.node.id.name)))continue;
   if((parent.isCallExpression()||parent.isNewExpression())&&parent.node.callee===reference.node){
    // A freshly constructed default class has its original constructor. Keep
    // evaluating the construction/property read to retain effects and errors.
    const constructor=parent.parentPath,reflection=constructor?.parentPath;
    if(parent.isNewExpression()&&t.isClass(target.node)&&!target.node.superClass
       &&!target.node.body.body.some(part=>part.computed||part.kind==='constructor')
       &&key(constructor)==='constructor'&&constructor.node.object===parent.node&&key(reflection)==='name'){
     const consumer=reflection.parentPath;
     if(!(consumer.isAssignmentExpression()&&consumer.node.left===reflection.node)&&!consumer.isUpdateExpression()
        &&!(consumer.isUnaryExpression({operator:'delete'})))
      reflections.push({path:reflection,receiver:code.slice(constructor.node.start,constructor.node.end),value:target.name,kind:'function-name-snapshot'});
    }
    continue;
   }
   if(parent.isUnaryExpression({operator:'typeof'}))continue;
   if(member(parent)&&parent.node.object===reference.node){
    const property=key(parent),outer=parent.parentPath;
    const readOnly=!(outer.isAssignmentExpression()&&outer.node.left===parent.node)
       &&!outer.isUpdateExpression()&&!(outer.isUnaryExpression({operator:'delete'}));
    if(property==='name'&&readOnly){reflections.push({path:parent,receiver:reference.node.name,value:target.name,kind:'function-name-snapshot'});continue;}
    if(property==='toString'&&readOnly&&outer.isCallExpression()&&outer.node.callee===parent.node
       &&outer.node.arguments.length===0&&!unknownFunctionAccess){
     reflections.push({path:outer,receiver:reference.node.name,value:code.slice(target.node.start,target.node.end),kind:'function-source-snapshot'});continue;
    }
   }
   closed=false;
  }
  if(closed)sites.push(...reflections);
  else if(reflections.length)rejected.push({name:target.name,reason:'callable_mutated_or_escapes'});
 }
 if(!dynamicExecution&&!unknownFunctionAccess)for(const p of getters)sites.push({path:p,kind:'global-accessor',replacement:'globalThis'});
 sites.sort((a,b)=>a.path.node.start-b.path.node.start||b.path.node.end-a.path.node.end);
 const output=new MagicString(code),edits=[];let end=-1;
 for(const site of sites){const n=site.path.node;if(n.start<end)continue;
  const replacement=site.replacement||'('+site.receiver+', '+JSON.stringify(site.value)+')';
  output.overwrite(n.start,n.end,startsStatement(site.path)?';'+replacement:replacement);end=n.end;
  edits.push({start:n.start,end:n.end,kind:site.kind,original:code.slice(n.start,n.end),replacement});
 }
 const rewritten=output.toString();parse(rewritten,options);
 return{code:rewritten,changed:!!edits.length,
  sourcemap:output.generateMap({source:'original.min.js',includeContent:true,hires:true}),
  certificate:{schema:'sourcemedic.reflection-rewrite.v1',
  inputSha256:sha(code),outputSha256:sha(rewritten),edits,rejected,
  dynamicExecution,unknownFunctionAccess,
  assumptions:edits.some(edit=>edit.kind!=='function-name-snapshot')?[
   'Function constructor/prototype intrinsics are not modified by external or dynamically generated code.',
   'The original deployment permits its Function constructor global-accessor idiom.',
  ]:[],
  verification:'Deterministic supported-pattern rewrite; original/recovered runtime checks still required.',
 }};
}
