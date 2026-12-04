/** Source-reconstruction function track. All candidate execution uses the OS sandbox. */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {transformSync} from 'esbuild';
import {executeInParitySandbox} from '../../../service/src/runtime_parity_verifier.mjs';
const traverse=traverseModule.default||traverseModule;
const BUILTINS=new Set(['undefined','NaN','Infinity','Object','Array','String','Number','Boolean','BigInt','Math','JSON','RegExp','Map','Set','WeakMap','WeakSet','Error','TypeError','RangeError','SyntaxError','parseInt','parseFloat','isNaN','isFinite','encodeURIComponent','decodeURIComponent','encodeURI','decodeURI']);
export function compileCallable(source,language='js',binding=null){
 if(!['js','jsx','ts','tsx'].includes(language)||typeof source!=='string'||source.length>32000)throw Error('unsupported_source');
 const syntaxOptions={sourceType:'module',plugins:['typescript',...(['jsx','tsx'].includes(language)?['jsx']:[])]};
 // A valid source declaration may be exported or assigned to a const. Accept
 // those ordinary authored forms as well as a bare function expression. Type
 // declarations carry no runtime behavior; imports and extra executable units
 // remain outside this closed-function track.
 try{
  const syntax=parse(`(${source})`,syntaxOptions);
  if(syntax.program.body.length!==1||syntax.program.body[0].type!=='ExpressionStatement'||!['FunctionExpression','ArrowFunctionExpression'].includes(syntax.program.body[0].expression.type))throw Error('not_one_function');
 }catch{
  const syntax=parse(source,syntaxOptions),units=[];
  for(let node of syntax.program.body){
   if(node.type==='EmptyStatement')continue;
   if(['ExportNamedDeclaration','ExportDefaultDeclaration'].includes(node.type))node=node.declaration;
   if(node&&['TSInterfaceDeclaration','TSTypeAliasDeclaration'].includes(node.type))continue;
   if(node?.type==='FunctionDeclaration')units.push({source:source.slice(node.start,node.end),binding:node.id?.name});
   else if(node?.type==='VariableDeclaration'&&node.declarations.length===1){const d=node.declarations[0];
    if(d.id.type!=='Identifier'||!['FunctionExpression','ArrowFunctionExpression'].includes(d.init?.type))throw Error('not_one_function');
    units.push({source:source.slice(d.init.start,d.init.end),binding:d.id.name});
   }else throw Error('not_one_function');
  }
  if(units.length!==1)throw Error('not_one_function');
  source=units[0].source;binding=units[0].binding||binding;
 }
 const name=typeof binding==='string'&&/^[$A-Z_a-z][$\w]*$/.test(binding)?binding:'__sm_unit';
 const body=transformSync(`const ${name}=(${source});`,{loader:language,target:'es2022',legalComments:'none'}).code;
 const ast=parse(body,{sourceType:'script'});let forbidden=null,fn=null;
 traverse(ast,{
  VariableDeclarator(p){if(p.node.id.name===name)fn=p.node.init},
  ReferencedIdentifier(p){if(!p.scope.hasBinding(p.node.name,true)&&!BUILTINS.has(p.node.name))forbidden='unresolved_dependency'},
  ThisExpression(){forbidden='receiver_dependency'},Super(){forbidden='receiver_dependency'},
  ImportExpression(){forbidden='dynamic_import'},
  MemberExpression(p){const n=p.node;if(n.object.type==='Identifier'&&n.object.name==='Math'&&(n.computed||n.property.name==='random'))forbidden='nondeterministic_math'},
 });
 if(!fn||!['FunctionExpression','ArrowFunctionExpression'].includes(fn.type))throw Error('not_one_function');
 if(fn.async||fn.generator||fn.params.length>4)throw Error('unsupported_callable_shape');
 if(forbidden)throw Error(forbidden);
 // Catch invalid generic inputs individually; qualification requires successful,
 // nonconstant observations so exception-only implementations cannot qualify.
 return {arity:fn.params.length,code:body+`\nmodule.exports=function sourceUnit(...args){try{return {ok:true,value:${name}(...args)}}catch(e){return {ok:false,error:String(e.name)}}};`};
}
export function probesFor(arity){
 const values=[0,1,-1,2,10,.5,'','a','hello','a/b/c','user@example.org','2024-01-02',true,false,null,[],[1,2,3],['a','b'],{},
  {id:'a',name:'Alpha',value:2}, {x:3,y:4,width:10,height:20}, {enabled:true,count:3}];
 const probes=[[]];
 for(const value of values){probes.push(Array.from({length:Math.max(1,arity)},()=>value));
  if(arity>1)probes.push(Array.from({length:arity},(_,i)=>values[(values.indexOf(value)+i*3)%values.length]));}
 return probes.map(args=>({target:'module.exports',args}));
}
export function execute(code,probes){return executeInParitySandbox(code,{functionProbes:probes,timeoutMs:400})}
export function usefulObservations(result){
 if(!result.ok)return [];
 return result.functionResults.flatMap(row=>{
  if(row.value?.$type!=='object')return [];
  const fields=Object.fromEntries(row.value.value),v=fields.value;
  return fields.ok===true&&!(v?.$type==='undefined'||v?.$type==='function')?[JSON.stringify(v)]:[];
 });
}
export function qualify(original,compiled,probes){
 const a=execute(original,probes),b=execute(compiled,probes);
 if(!a.ok||!b.ok)return {ok:false,reason:'oracle_execution_excluded'};
 if(a._sig!==b._sig)return {ok:false,reason:'authored_compiled_behavior_mismatch'};
 const observations=usefulObservations(a);
 if(observations.length<3||new Set(observations).size<2)return {ok:false,reason:'vacuous_or_constant_probes'};
 const repeat=execute(original,probes);
 if(!repeat.ok||repeat._sig!==a._sig)return {ok:false,reason:'oracle_nondeterministic'};
 return {ok:true,signature:a._sig,successfulProbes:observations.length,distinctResults:new Set(observations).size};
}
export function mutations(source,language){
 const ast=parse(`(${source})`,{sourceType:'script',plugins:['typescript',...(['jsx','tsx'].includes(language)?['jsx']:[])]});
 const changes=[];
 traverse(ast,{
  BinaryExpression(p){const replacement={'+':'-','-':'+','*':'+','===':'!==','!==':'===','>':'<','<':'>','>=':'<','<=':'>'}[p.node.operator];
   if(replacement){const start=p.node.left.end-1,end=p.node.right.start-1;changes.push(source.slice(0,start)+replacement+source.slice(end));}},
  NumericLiteral(p){if(changes.length<24)changes.push(source.slice(0,p.node.start-1)+(p.node.value+1)+source.slice(p.node.end-1));},
  BooleanLiteral(p){if(changes.length<24)changes.push(source.slice(0,p.node.start-1)+String(!p.node.value)+source.slice(p.node.end-1));},
 });
 return changes.slice(0,24);
}
export function grade(candidate,oracle){
 try{
  if(typeof candidate==='string')candidate=JSON.parse(candidate);
  const required=['unit_kind','language','path','suggested_name','source'];
  if(!candidate||Array.isArray(candidate)||Object.keys(candidate).some(k=>!required.includes(k))||required.some(k=>!Object.hasOwn(candidate,k)))throw Error('invalid_schema');
  if(candidate.unit_kind!=='function'||candidate.language!==oracle.language||typeof candidate.path!=='string'||candidate.path.length>512||candidate.path.startsWith('/')||candidate.path.split(/[\\/]/).includes('..')||!['string','object'].includes(typeof candidate.suggested_name)||candidate.suggested_name!==null&&typeof candidate.suggested_name!=='string')throw Error('invalid_schema');
  const compiled=compileCallable(candidate.source,candidate.language,candidate.suggested_name);
  const result=execute(compiled.code,oracle.probes);
  return {jsonValid:true,sourceCompiles:true,behaviorPassed:result.ok&&result._sig===oracle.signature,
   runtimeExcluded:!result.ok,runtimeError:result.error||null,
   readabilityReviewed:false,wholeAppRecoveryTested:false};
 }catch(error){return {jsonValid:typeof candidate==='object'&&candidate!==null,sourceCompiles:false,behaviorPassed:false,error:error.message,readabilityReviewed:false,wholeAppRecoveryTested:false};}
}
