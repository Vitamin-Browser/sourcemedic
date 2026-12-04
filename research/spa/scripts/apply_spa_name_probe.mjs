import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import{applyJsManifest}from'../src/ast_rename_engine.mjs';
import{checkJsFormalEquivalence}from'../src/formal_equivalence_checker.mjs';
import{setChunkRecoveredCode,buildSpaWorkspace}from'../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/excalidraw-reflection');
const search=JSON.parse(fs.readFileSync(path.join(run,'context-search.json'),'utf8'));
if(!search.search.ok||!search.search.sat)throw Error('No valid CSP assignment');
const code=fs.readFileSync(path.join(run,'app.prepared.js'),'utf8');
const request=JSON.parse(fs.readFileSync(path.join(run,'context-model-request.json'),'utf8'));
if(crypto.createHash('sha256').update(code).digest('hex')!==request.input_sha256)throw Error('Model proposal input changed');
const result=applyJsManifest(code,search.search.assignment);
if(!result.ok)throw Error(result.error);
const formal=checkJsFormalEquivalence(code,result.code);
if(!formal.formally_equivalent)throw Error('Prepared-to-renamed binding verification failed: '+JSON.stringify(formal).slice(0,1000));
const project=path.join(root,'runs/excalidraw-workspace');
const original=fs.readFileSync(path.join(project,'dist/assets/app.js'),'utf8');
if(original!==code)throw Error('Workspace differs from model input');
const evidence={kind:'model-naming-probe',checkpoint:request.checkpoint,selectedBindings:request.keys.length,
 appliedBindings:result.stats.applied,keptBindings:Object.keys(result.stats.kept_map||{}).length,
 assignment:result.stats.applied_map,formalPreparedToRenamed:true,
 namingQualityMeasured:false,scope:'Selected development bindings only; no full-app quality claim'};
setChunkRecoveredCode(project,'assets/app.js',result.code,evidence);
buildSpaWorkspace(project);
fs.writeFileSync(path.join(run,'applied.json'),JSON.stringify({evidence,stats:result.stats,formal},null,2));
console.log(JSON.stringify(evidence,null,2));
