import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{runSpaJourney}from'../src/spa_journey_verifier.mjs';
import{compareMemosJourneys}from'../src/memos_journey_comparator.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const reference=JSON.parse(fs.readFileSync(path.join(root,'runs/memos-journeys/original.json'),'utf8'));
if(!reference.ok)throw Error('Successful native reference required');
const journey=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/memos-training/journey.json'),'utf8'));
const options={backendBinary:path.join(root,'runs/memos-backend/output/memos'),
 protocolDecoder:path.join(root,'benchmarks/memos-training/evaluator-only/protocol.mjs')};
const output=path.join(root,'runs/memos-variant-checks');fs.mkdirSync(output,{recursive:true});
const profileIndex=process.argv.indexOf('--profile');
const profiles=profileIndex<0?['terser-dense','terser-private-properties','obfuscated-control-flow',...(process.argv.includes('--all')?['closure-advanced']:[])]:[process.argv[profileIndex+1]];
if(profiles.some(id=>!['terser-dense','terser-private-properties','obfuscated-control-flow','closure-advanced'].includes(id)))throw Error('Unknown compiler profile');
for(const id of profiles){
 const directory=path.join(root,'benchmarks/memos-variants',id);
 const deadline=Date.now()+1800000;
 while(!fs.existsSync(path.join(directory,'build.json'))){
  const failure=path.join(root,'benchmarks/memos-variants',id+'-failure.json');
  if(fs.existsSync(failure))throw Error('Compiler variant failed: '+fs.readFileSync(failure,'utf8'));
  if(Date.now()>deadline)throw Error('Compiler variant did not finish: '+id);
  await new Promise(resolve=>setTimeout(resolve,3000));
 }
 console.log('Checking full native journeys for '+id);
 const candidate=runSpaJourney(path.join(directory,'capture'),journey,options);
 const result=compareMemosJourneys(reference,candidate);
 fs.writeFileSync(path.join(output,id+'.json'),JSON.stringify(result,null,2));
 const manifest=JSON.parse(fs.readFileSync(path.join(directory,'build.json'),'utf8'));
 manifest.runtimeVerified=result.status==='passed';manifest.runtimeStatus=result.status;
 manifest.status=result.status==='passed'?'verified_bounded_journey':'failed_runtime';
 manifest.runtimeReport=path.relative(root,path.join(output,id+'.json'));
 manifest.runtimeReportSha256=crypto.createHash('sha256').update(fs.readFileSync(path.join(output,id+'.json'))).digest('hex');
 fs.writeFileSync(path.join(directory,'build.json'),JSON.stringify(manifest,null,2));
 console.log(JSON.stringify({profile:id,status:result.status,sameObservations:result.sameObservations,sameApiContracts:result.sameApiContracts}));
 if(result.status!=='passed')process.exitCode=1;
}
