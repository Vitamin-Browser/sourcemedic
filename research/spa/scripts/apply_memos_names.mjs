import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{applyJsManifest}from'../src/ast_rename_engine.mjs';
import{deterministicPreName,applyUseStatePairing}from'../src/deterministic_prenamer.mjs';
import{checkJsFormalEquivalence}from'../src/formal_equivalence_checker.mjs';
import{setChunkRecoveredCode,extractChunkInitializer,buildSpaWorkspace}from'../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/memos-recovery');
const task=JSON.parse(fs.readFileSync(path.join(run,'search-name-request.json'),'utf8'));
const search=JSON.parse(fs.readFileSync(path.join(run,'search-assignment.json'),'utf8'));
const code=fs.readFileSync(path.join(run,'prepared-main.js'),'utf8');
if(crypto.createHash('sha256').update(code).digest('hex')!==search.source_sha256)throw Error('Stale naming assignment');
if(!search.search.ok||!search.search.sat)throw Error('No safe name assignment');
const pairs=deterministicPreName(code).use_state_pairs;
const meaningful=Object.fromEntries(Object.entries(search.search.assignment).filter(([key,value])=>value!==key.split(':').at(-1)));
const paired=applyUseStatePairing(meaningful,pairs);
const mapping={...search.search.assignment,...paired};
const result=applyJsManifest(code,mapping);
if(!result.ok)throw Error(result.error);
const formal=checkJsFormalEquivalence(code,result.code);
if(!formal.formally_equivalent)throw Error('Name transformation failed static verification');
const project=path.join(root,'runs/memos-workspace');
setChunkRecoveredCode(project,task.chunk,result.code,{kind:'model-naming-pilot',checkpoint:search.checkpoint,
 selectedBindings:task.bindings.length,appliedBindings:result.stats.applied,actualNames:result.stats.applied_map,
 derivedStateSetters:Object.fromEntries(Object.entries(paired).filter(([key])=>!(key in meaningful))),
 rawFormatEvidence:search.format_evidence,staticVerified:true,wholeProjectSemanticQualityMeasured:false});
const component=extractChunkInitializer(project,task.chunk,task.componentBinding,'src/components/memo-search-dialog.js');
buildSpaWorkspace(project);
fs.writeFileSync(path.join(run,'applied.json'),JSON.stringify({component,stats:result.stats,formal},null,2));
console.log(JSON.stringify({component,applied:result.stats.applied,names:result.stats.applied_map},null,2));
