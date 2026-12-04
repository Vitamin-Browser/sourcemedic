/** Isolated ABI diagnostics for a failing compiler profile, never a passing recovery case. */
import fs from 'node:fs';
import path from 'node:path';
import{runSpaJourney}from'../src/spa_journey_verifier.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const modules=['AuthContext-D6_vkGVA.js','i18n-B9nbbwO2.js','pending-files-BZUN8XoM.js','format-pouJ5vWl.js','rolldown-runtime-COiEfhsA.js','index-CTOH_jG8.js'];
const expression=`async()=>{const result={};for(const file of ${JSON.stringify(modules)}){const mod=await import('/assets/'+file);result[file]=Object.fromEntries(Object.entries(mod).map(([k,v])=>[k,{type:typeof v,null:v===null,keys:v&&typeof v==='object'?Object.keys(v).sort():[]}]))}return result}`;
const journey={startPath:'/auth/signup',steps:[{action:'snapshot',name:'module-abi',expression:'('+expression+')()'}]};
const options={backendBinary:path.join(root,'runs/memos-backend/output/memos'),protocolDecoder:path.join(root,'benchmarks/memos-training/evaluator-only/protocol.mjs')};
const results={};
for(const [id,directory]of Object.entries({native:'benchmarks/memos-training/capture',closure:'benchmarks/memos-variants/closure-advanced/capture'})){
 results[id]=runSpaJourney(path.join(root,directory),journey,options);
 fs.writeFileSync(path.join(root,'runs/memos-closure-debug.json'),JSON.stringify(results,null,2));
}
const native=results.native.observations.find(d=>d.name==='module-abi')?.value;
const closure=results.closure.observations.find(d=>d.name==='module-abi')?.value;
const differences=[];
if(native&&closure)for(const file of modules)for(const [key,value]of Object.entries(native[file]))
 if(JSON.stringify(value)!==JSON.stringify(closure[file]?.[key]))differences.push({file,key,native:value,closure:closure[file]?.[key]});
console.log(JSON.stringify({nativeOk:results.native.ok,closureOk:results.closure.ok,differences},null,2));
