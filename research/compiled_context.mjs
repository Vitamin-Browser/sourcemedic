/** Keep emitted lexical dependencies and compiler bootstrap code in model context. */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse=traverseModule.default||traverseModule;
const lower=(xs,value)=>{let l=0,r=xs.length;while(l<r){const m=(l+r)>>1;if(xs[m].start<value)l=m+1;else r=m}return l};
function definition(binding){
 if(!binding)return null;
 let p=binding.path;
 if(binding.kind==='param')p=p.findParent(x=>x.isFunction());
 if(p?.isImportSpecifier()||p?.isImportDefaultSpecifier()||p?.isImportNamespaceSpecifier())p=p.parentPath;
 if(!p||p.node.start==null||p.node.end==null)return null;
 return {start:p.node.start,end:p.node.end,kind:p.node.type==='VariableDeclarator'?'variable_declarator':p.node.type,
  declarationKind:p.node.type==='VariableDeclarator'?p.parentPath.node.kind:null};
}
function isIife(node){
 if(node.type==='UnaryExpression')return isIife(node.argument);
 if(node.type==='SequenceExpression')return node.expressions.some(isIife);
 if(node.type!=='CallExpression')return false;
 const callee=node.callee.type==='MemberExpression'?node.callee.object:node.callee;
 return ['FunctionExpression','ArrowFunctionExpression'].includes(callee.type);
}
export function indexCompiledContext(code,{maxBytes=6*1024*1024}={}){
 if(Buffer.byteLength(code)>maxBytes)throw Error('context_index_asset_bound');
 const ast=parse(code,{sourceType:'unambiguous'}),references=[],bootstrap=[];
 for(const statement of ast.program.body)if(statement.type==='ExpressionStatement'&&isIife(statement.expression))
  bootstrap.push({start:statement.start,end:statement.end,kind:'compiler_bootstrap'});
 traverse(ast,{ReferencedIdentifier(p){references.push({start:p.node.start,end:p.node.end,name:p.node.name,definition:definition(p.scope.getBinding(p.node.name))});}});
 references.sort((a,b)=>a.start-b.start);
 const within=unit=>{const out=[];for(let i=lower(references,unit.start);i<references.length&&references[i].start<unit.end;i++)out.push(references[i]);return out};
 const bootstrapRefs=bootstrap.map(unit=>({unit,definitions:within(unit).flatMap(r=>r.definition?[r.definition]:[])}));
 return (primary,{maxChars=32000,maxUnits=128}={})=>{
  const units=new Map(),pending=[...primary],globals=new Set();let size=0;
  while(pending.length){
   const unit=pending.pop(),key=unit.start+':'+unit.end;
   if(units.has(key)||[...units.values()].some(u=>u.start<=unit.start&&u.end>=unit.end))continue;
   for(const [k,u]of units)if(unit.start<=u.start&&unit.end>=u.end){units.delete(k);size-=u.end-u.start;}
   units.set(key,unit);size+=unit.end-unit.start;
   if(size>maxChars||units.size>maxUnits)return {ok:false,reason:'complete_dependency_context_bound'};
   for(const reference of within(unit)){
    const dependency=reference.definition;
    if(!dependency){globals.add(reference.name);continue;}
    if(dependency.start>=unit.start&&dependency.end<=unit.end)continue;
    pending.push(dependency);
   }
   // String-table rotation IIFEs are side effects, not dependencies of a
   // reference. Include matching bootstrap statements as complete AST units.
   for(const item of bootstrapRefs)if(item.definitions.some(d=>d.start>=unit.start&&d.end<=unit.end))pending.push(item.unit);
  }
  return {ok:true,units:[...units.values()].sort((a,b)=>a.start-b.start).map(u=>({...u,code:code.slice(u.start,u.end)})),
   primary:primary.map(u=>({start:u.start,end:u.end})),unboundGlobals:[...globals].sort(),chars:size};
 };
}
