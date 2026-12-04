import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {buildSpaWorkspace} from '../src/spa_workspace.mjs';
import {runSpaJourney,compareSpaJourneys} from '../src/spa_journey_verifier.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const project=path.join(root,'runs/excalidraw-workspace');
const manifest=JSON.parse(fs.readFileSync(path.join(project,'recovery.json'),'utf8'));
const journey=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/excalidraw/journey.json'),'utf8'));
const reference=runSpaJourney(path.join(root,'benchmarks/excalidraw/capture'),journey);
assert.equal(reference.ok,true,JSON.stringify(reference));
const reports=[];
async function mutate(name,entry,from,to,assertion){
  const filename=path.join(project,entry.source),original=fs.readFileSync(filename,'utf8');
  assert.ok(original.includes(from),'Mutation target missing: '+name);
  try{
    fs.writeFileSync(filename,original.replace(from,to));buildSpaWorkspace(project);
    const candidate=runSpaJourney(path.join(project,'dist'),journey);
    const result=compareSpaJourneys(reference,candidate);
    assert.equal(result.status,'failed','Broken candidate escaped the gate: '+name);
    assertion(result);
    reports.push({name,status:result.status,reason:result.reason || 'observable_mismatch',
      sameObservations:result.sameObservations,sameApiRequests:result.sameApiRequests});
    console.log('Caught '+name);
  }finally{fs.writeFileSync(filename,original);buildSpaWorkspace(project)}
}
const app=manifest.files.find(f=>f.output==='assets/app.js');
const preferences=manifest.files.find(f=>f.output.endsWith('.js')&&fs.readFileSync(path.join(project,f.source),'utf8').includes('/api/preferences'));
await mutate('wrong scene state',app,'currentItemStrokeColor:"#1e1e1e"','currentItemStrokeColor:"#ff0000"',r=>assert.equal(r.sameObservations,false));
await mutate('changed API request despite matching UI',preferences,'/api/preferences','/api/preferences?unexpected=1',r=>{
  assert.equal(r.sameObservations,true);assert.equal(r.sameApiRequests,false);
});
await mutate('broken lazy chunk',preferences,'Preferences: ','Incorrect: ',r=>assert.equal(r.reason,'recovered_journey_failed'));
const final=runSpaJourney(path.join(project,'dist'),journey);
assert.equal(compareSpaJourneys(reference,final).status,'passed','Original workspace must be restored after mutations');
assert.equal(compareSpaJourneys({ok:false,protocol:reference.protocol},{ok:true,protocol:reference.protocol}).status,'excluded');
assert.throws(()=>compareSpaJourneys(reference,{...final,protocol:{changed:true}}),/unpaired/);
fs.writeFileSync(path.join(root,'runs/excalidraw-negative-controls.json'),JSON.stringify({reports,restored:true},null,2));
console.log('PASS scene-state, API-contract, lazy-chunk failures, excluded baselines, protocol pairing and restoration');
