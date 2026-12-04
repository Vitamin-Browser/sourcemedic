/** Evaluator/training-target path only. Never used to recover the feature project. */
import fs from'node:fs';
import path from'node:path';
import{applyJsManifest}from'../src/ast_rename_engine.mjs';
import{checkJsFormalEquivalence}from'../src/formal_equivalence_checker.mjs';
import{exportSpaWorkspace,setChunkRecoveredCode,buildSpaWorkspace}from'../src/spa_workspace.mjs';
import{memosProfilePaths}from'./memos_profile_paths.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const {profile,fixture,auditRun,targetRun:run}=memosProfilePaths(root);
fs.mkdirSync(run,{recursive:true});
const project=path.join(run,'project'),capture=path.join(fixture,'capture');
const rows=fs.readFileSync(path.join(auditRun,'covered-labels-pending-target-checks.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
if(!rows.length)throw Error('No covered teacher targets for '+profile);
if(!fs.existsSync(path.join(project,'recovery.json')))exportSpaWorkspace({captureDir:capture,projectDir:project});
const records=[];
for(const row of rows){
 const input=fs.readFileSync(path.join(capture,row.chunk),'utf8');
 const mapping=Object.fromEntries(row.labels.map(label=>[label.key,label.authoredName]));
 const applied=applyJsManifest(input,mapping);
 if(!applied.ok)throw Error('Target apply failed: '+row.chunk);
 const formal=checkJsFormalEquivalence(input,applied.code);
 if(!formal.formally_equivalent)throw Error('Target changes binding semantics: '+row.chunk);
 const labels=row.labels.filter(label=>applied.stats.applied_map[label.key]===label.authoredName||applied.stats.kept_map?.[label.key]===label.authoredName);
 setChunkRecoveredCode(project,row.chunk,applied.code,{kind:'evaluator_gold_target_check',applied:applied.stats.applied,
   coveredInputLabels:row.labels.length,staticVerified:true,modelRecoveryEvidence:false});
 records.push({...row,labels,staticTargetVerified:true,runtimeTargetVerified:false,trainingReady:false,applyStats:applied.stats});
 fs.writeFileSync(path.join(run,'targets-pending-browser.jsonl'),records.map(r=>JSON.stringify(r)).join('\n')+'\n');
 console.log(JSON.stringify({chunk:row.chunk,covered:row.labels.length,eligibleLabels:labels.length,applied:applied.stats.applied}));
}
buildSpaWorkspace(project);
fs.writeFileSync(path.join(run,'status.json'),JSON.stringify({phase:'targets_prepared_pending_browser',trainingReady:false,
 files:records.length,labels:records.reduce((n,r)=>n+r.labels.length,0),meaningfulRenames:records.reduce((n,r)=>n+r.labels.filter(l=>l.meaningfulRename).length,0),
 modelFeatureProjectUntouched:true},null,2));
