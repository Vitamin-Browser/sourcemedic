import fs from'node:fs';
import path from'node:path';
import{runSpaJourney}from'../src/spa_journey_verifier.mjs';
import{compareMemosJourneys}from'../src/memos_journey_comparator.mjs';
import{buildSpaWorkspace}from'../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
let reference=JSON.parse(fs.readFileSync(path.join(root,'runs/memos-journeys/original.json'),'utf8'));
const journey=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/memos-training/journey.json'),'utf8'));
const project=path.join(root,'runs/memos-workspace');if(!process.argv.includes('--skip-build'))buildSpaWorkspace(project);
const options={backendBinary:path.join(root,'runs/memos-backend/output/memos'),protocolDecoder:path.join(root,'benchmarks/memos-training/evaluator-only/protocol.mjs')};
if(process.argv.includes('--fresh-reference')){
 reference=runSpaJourney(path.join(root,'benchmarks/memos-training/capture'),journey,options);
 fs.writeFileSync(path.join(root,'runs/memos-journeys/original.json'),JSON.stringify(reference,null,2));
}
const candidate=runSpaJourney(path.join(project,'dist'),journey,options);
const comparison=compareMemosJourneys(reference,candidate);
const label=process.argv.includes('--feature')?'feature-regression':'model-recovery';
fs.writeFileSync(path.join(root,'runs/memos-recovery',label+'-comparison.json'),JSON.stringify(comparison,null,2));
console.log(JSON.stringify({phase:label,status:comparison.status,sameObservations:comparison.sameObservations,sameApiContracts:comparison.sameApiContracts},null,2));
if(comparison.status!=='passed')process.exitCode=1;
