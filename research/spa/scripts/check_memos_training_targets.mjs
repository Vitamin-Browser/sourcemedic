/** Full application verification of teacher targets; never model-quality evidence. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {runSpaJourney} from '../src/spa_journey_verifier.mjs';
import {compareMemosJourneys} from '../src/memos_journey_comparator.mjs';
import{memosProfilePaths}from'./memos_profile_paths.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const {targetRun:run}=memosProfilePaths(root);
const journey=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/memos-training/journey.json'),'utf8'));
const reference=JSON.parse(fs.readFileSync(path.join(root,'runs/memos-journeys/original.json'),'utf8'));
const candidate=runSpaJourney(path.join(run,'project/dist'),journey,{
 backendBinary:path.join(root,'runs/memos-backend/output/memos'),
 protocolDecoder:path.join(root,'benchmarks/memos-training/evaluator-only/protocol.mjs')});
const comparison=compareMemosJourneys(reference,candidate);
const serialized=JSON.stringify(comparison,null,2);
fs.writeFileSync(path.join(run,'comparison.json'),serialized);
const rows=fs.readFileSync(path.join(run,'targets-pending-browser.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
if(comparison.status!=='passed')throw Error('Teacher application failed: '+comparison.status);
const sha=crypto.createHash('sha256').update(serialized).digest('hex');
const verified=rows.map(row=>({...row,trainingReady:true,runtimeTargetVerified:true,runtimeVerified:true,targetTransformVerified:true,
 runtimeVerificationScope:'bounded_whole_app_journey_not_standalone_snippet',
 targetComparisonSha256:sha,targetJourneyProtocol:candidate.protocol,modelRecoveryEvidence:false}));
fs.writeFileSync(path.join(run,'targets-verified.jsonl'),verified.map(JSON.stringify).join('\n')+'\n');
const status={phase:'targets_verified',trainingReady:true,files:rows.length,
 labels:rows.reduce((n,r)=>n+r.labels.length,0),meaningfulRenames:rows.reduce((n,r)=>n+r.labels.filter(l=>l.meaningfulRename).length,0),
 checkpoints:reference.observations.length,comparisonSha256:sha,modelFeatureProjectUntouched:true,
 runtimeVerificationScope:'bounded_whole_app_journey_not_standalone_snippet',modelRecoveryEvidence:false};
fs.writeFileSync(path.join(run,'status.json'),JSON.stringify(status,null,2));
console.log(JSON.stringify(status,null,2));
