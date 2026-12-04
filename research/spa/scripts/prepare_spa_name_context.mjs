/** Local evidence plus one-hop import implementations, without source maps. */
import fs from 'node:fs';
import path from 'node:path';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
const traverse=tm.default||tm;
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/excalidraw-reflection');
const source=fs.readFileSync(path.join(run,'app.prepared.js'),'utf8');
const selected=JSON.parse(fs.readFileSync(path.join(run,'selected-bindings.json'),'utf8'));
const ast=parse(source,{sourceType:'module'}),scopes=new Map();
traverse(ast,{enter(p){if(p.scope&&!scopes.has(p.scope))scopes.set(p.scope,'s'+scopes.size)}});
const indexed=new Map([...scopes].map(([scope,id])=>[id,scope]));
function evidence(binding,code){
 const fn=binding.path.isFunction()?binding.path:binding.path.getFunctionParent();
 if(fn&&fn.node.end-fn.node.start<=4000)return code.slice(fn.node.start,fn.node.end);
 const nodes=[binding.path.node,...binding.referencePaths.slice(0,5).map(p=>p.node)];
 return [...new Set([fn?code.slice(fn.node.start,fn.node.start+150):'',
  ...nodes.map(node=>code.slice(Math.max(0,node.start-180),Math.min(code.length,node.end+240)))])].join('\n/* ... noncontiguous local evidence ... */\n').slice(0,4000);
}
const imports=new Map();
for(const b of selected){
 const binding=indexed.get(b.scope_id)?.getOwnBinding(b.name);
 if(!binding)throw Error('Selected binding scope changed: '+b.key);
 b.context=evidence(binding,source);
 if(binding.path.isImportSpecifier()){
  const declaration=binding.path.parent,imported=binding.path.node.imported.name;
  const filename=path.resolve(root,'benchmarks/excalidraw/capture/assets',declaration.source.value);
  if(!filename.startsWith(path.resolve(root,'benchmarks/excalidraw/capture')+path.sep))throw Error('Import escapes capture');
  if(!imports.has(filename)){
   const code=fs.readFileSync(filename,'utf8'),tree=parse(code,{sourceType:'module'});let scope;
   traverse(tree,{Program(p){scope=p.scope;p.stop()}});
   imports.set(filename,{code,tree,scope});
  }
  const dep=imports.get(filename);
  for(const statement of dep.tree.program.body)if(statement.type==='ExportNamedDeclaration'){
   const specifier=statement.specifiers.find(s=>(s.exported.name||s.exported.value)===imported);
   const local=specifier&&dep.scope.getOwnBinding(specifier.local.name);
   if(local)b.imported_implementation={module:declaration.source.value,export:imported,code:evidence(local,dep.code)};
  }
 }
}
fs.writeFileSync(path.join(run,'context-bindings.json'),JSON.stringify(selected,null,2));
console.log(JSON.stringify({bindings:selected.length,withImportImplementations:selected.filter(b=>b.imported_implementation).length,characters:selected.reduce((n,b)=>n+b.context.length+(b.imported_implementation?.code.length||0),0)}));
