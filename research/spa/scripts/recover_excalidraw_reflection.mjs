import fs from 'node:fs';
import path from 'node:path';
import{rewriteReflectionForRecovery}from'../src/reflection_rewriter.mjs';
import{buildSpaWorkspace,setChunkRecoveredCode}from'../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const project=path.join(root,'runs/excalidraw-workspace');
buildSpaWorkspace(project);
const original=JSON.parse(fs.readFileSync(path.join(root,'runs/excalidraw-original.json'),'utf8'));
const selected=Object.entries(original.loadedJavaScript).sort((a,b)=>b[1]-a[1]).slice(0,2).map(([name])=>name);
const results=[];
for(const name of selected){
 const input=fs.readFileSync(path.join(project,'dist',name),'utf8');
 const rewrite=rewriteReflectionForRecovery(input);
 if(rewrite.changed)setChunkRecoveredCode(project,name,rewrite.code,{kind:'reflection-rewrite',certificate:rewrite.certificate});
 results.push({file:name,edits:rewrite.certificate.edits.length,certificate:rewrite.certificate});
}
buildSpaWorkspace(project);
fs.writeFileSync(path.join(root,'runs/excalidraw-reflection/rewrite-summary.json'),JSON.stringify(results,null,2));
console.log(JSON.stringify(results.map(({file,edits})=>({file,edits}))));
