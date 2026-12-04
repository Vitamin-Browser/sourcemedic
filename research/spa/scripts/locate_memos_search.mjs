/** Locate a component using compiled UI evidence. No authored source/maps. */
import fs from'node:fs';
import path from'node:path';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
const traverse=tm.default||tm;
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/memos-recovery');
fs.mkdirSync(run,{recursive:true});
const reference=JSON.parse(fs.readFileSync(path.join(root,'runs/memos-journeys/original.json'),'utf8'));
const candidates=[];
for(const name of Object.keys(reference.coverage||{})){
 const code=fs.readFileSync(path.join(root,'benchmarks/memos-training/capture',name),'utf8');
 if(!code.includes('search.expression-mode'))continue;
 const seen=new Set();
 traverse(parse(code,{sourceType:'unambiguous'}),{'StringLiteral|TemplateLiteral'(p){
  const value=p.node.value??(p.node.expressions?.length===0?p.node.quasis[0].value.cooked:null);
  if(value!=='search.expression-mode')return;
  let owner=p.getFunctionParent();if(!owner)return;
  while(owner.parentPath.getFunctionParent())owner=owner.parentPath.getFunctionParent();
  if(seen.has(owner.node.start))return;seen.add(owner.node.start);
  const text=code.slice(owner.node.start,owner.node.end);
  candidates.push({chunk:name,function:owner.node.id?.name||owner.parentPath.node.id?.name||null,type:owner.node.type,
   start:owner.node.start,end:owner.node.end,characters:text.length,code:text});
 }});
}
fs.writeFileSync(path.join(run,'search-component-candidates.json'),JSON.stringify(candidates,null,2));
console.log(JSON.stringify(candidates.map(({code,...rest})=>rest),null,2));
