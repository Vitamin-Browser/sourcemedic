/** Prepare names from compiled app/UI evidence only, without authored maps. */
import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
import{prepareReflectionAwareJs}from'../src/ast_rename_engine.mjs';
const traverse=tm.default||tm;
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/memos-recovery');
const located=JSON.parse(fs.readFileSync(path.join(run,'search-component-candidates.json'),'utf8'));
if(located.length!==1)throw Error('Search component not uniquely located');
const target=located[0];
const original=fs.readFileSync(path.join(root,'benchmarks/memos-training/capture',target.chunk),'utf8');
const prepared=prepareReflectionAwareJs(original,{includeAll:true});
if(!prepared.ok)throw Error('Preparation failed');
const code=prepared.normalized_code,ast=parse(code,{sourceType:'module'}),scopes=new Map();let component;
traverse(ast,{enter(p){if(p.scope&&!scopes.has(p.scope))scopes.set(p.scope,'s'+scopes.size)},VariableDeclarator(p){
 if(p.node.id.name===target.function&&['ArrowFunctionExpression','FunctionExpression'].includes(p.node.init?.type))component=p.get('init');
}});
if(!component)throw Error('Search component lost after preparation');
const indexed=new Map([...scopes].map(([scope,id])=>[id,scope]));
const records=prepared.bindings.filter(record=>{
 const b=indexed.get(record.scope_id)?.getOwnBinding(record.name);
 return b?.identifier.start>=component.node.start&&b.identifier.end<=component.node.end;
});
const selected=records.sort((a,b)=>b.refs-a.refs).slice(0,38);
for(const record of selected){
 const binding=indexed.get(record.scope_id).getOwnBinding(record.name);
 record.context=code.slice(Math.max(component.node.start,binding.path.node.start-200),Math.min(component.node.end,binding.path.node.end+300));
}
const request={family:'usememos',partition:'train',sourceKind:'compiled native deployment only',
 chunk:target.chunk,componentBinding:target.function,sourceSha256:crypto.createHash('sha256').update(code).digest('hex'),
 appContext:'Memos note-taking app. A search dialog has a query input, Text and Expression (CEL) modes, search scope and Search action. React Compiler memoization is present; distinguish cache slots/JSX temporaries from application state.',
 componentCode:code.slice(component.node.start,component.node.end),bindings:selected,
 allComponentBindings:records.length,reflection:prepared.reflection,
};
fs.writeFileSync(path.join(run,'prepared-main.js'),code);
fs.writeFileSync(path.join(run,'prepared-inventory.json'),JSON.stringify(prepared));
fs.writeFileSync(path.join(run,'search-name-request.json'),JSON.stringify(request,null,2));
console.log(JSON.stringify({extractedBindings:prepared.bindings.length,componentBindings:records.length,selected:selected.length,
 reflectionOperations:prepared.reflection.edits.length,componentCharacters:request.componentCode.length,sourceCharacters:code.length}));
if(!selected.length)throw Error('No component bindings eligible; reflection handling still needs work');
