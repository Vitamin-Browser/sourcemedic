/** Freeze app-disjoint callable cases BEFORE generating contender outputs. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {compileCallable,probesFor,qualify,mutations,execute} from './callable.mjs';
const root=path.resolve(new URL('../../..',import.meta.url).pathname),local=path.join(root,'.local/oss-wave-v1');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const output=process.argv[2];if(!output)throw Error('Usage: prepare.mjs PRIVATE_OUTPUT_DIRECTORY');
fs.mkdirSync(output,{recursive:true});if(fs.existsSync(path.join(output,'manifest.json')))throw Error('Frozen benchmark already exists; choose a new directory');
const wave=JSON.parse(fs.readFileSync(path.join(root,'research/oss_wave_v1/manifest.json')));
const all=[],receipts=[];
for(const app of wave.apps){const file=path.join(local,'apps',app.repo.toLowerCase().replace('/','__'),'pairs-native.jsonl');
 if(!fs.existsSync(file))continue;
 const bytes=fs.readFileSync(file);receipts.push({repo:app.repo,sha256:sha(bytes)});
 all.push(...bytes.toString().trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)));
}
const trainBodies=new Set(all.filter(r=>r.split==='train').map(r=>sha(r.source)));
const families=new Map(),filtered={};const reject=k=>filtered[k]=(filtered[k]||0)+1;
for(const row of all){if(!['dev','heldout'].includes(row.split)||row.unitKind!=='function')continue;
 if(trainBodies.has(sha(row.source))){reject('shared_train_body');continue;}
 const list=families.get(row.family)||[];list.push(row);families.set(row.family,list);
}
const cases=[],coverage={};
for(const [family,rows]of families){
 rows.sort((a,b)=>sha(a.source+a.compiledFunctionSource).localeCompare(sha(b.source+b.compiledFunctionSource)));
 let attempted=0,examined=0,passed=0;const seen=new Set();
 for(const row of rows){
  if(passed>=20||attempted>=200||examined>=10000)break;
  const key=sha(row.compiledFunctionSource);if(seen.has(key))continue;seen.add(key);examined++;
  try{
   const authored=compileCallable(row.source,row.language,row.suggestedName);
   const compiledBinding=row.compiled?.[0]?.code.match(/^([$\w]+)\s*=/)?.[1];
   const emitted=compileCallable(row.compiledFunctionSource,'js',compiledBinding);
   attempted++;
   const probes=probesFor(Math.max(authored.arity,emitted.arity));
   const check=qualify(authored.code,emitted.code,probes);if(!check.ok){reject(check.reason);continue;}
   let negative=null;
   for(const mutation of mutations(row.source,row.language)){
    try{const altered=compileCallable(mutation,row.language,row.suggestedName),result=execute(altered.code,probes);
     if(result.ok&&result._sig!==check.signature){negative={sourceSha256:sha(mutation),detected:true};break;}
    }catch{}
   }
   if(!negative){reject('no_detected_semantic_mutation');continue;}
   const id='oss-callable-'+sha(family+key).slice(0,24);
   const user={unit_kind:'function',requested_language:row.language,compiled_units:[{asset:'asset-1.js',kind:'function_carrier',code:row.compiled[0].code}],public_imports:[],
    context_kind:'complete emitted function carrier; standalone callable track, external module dependencies excluded'};
   cases.push({id,family,split:row.split,language:row.language,user,
    oracle:{language:row.language,signature:check.signature,probes,authoredSource:row.source,authoredName:row.suggestedName},
    controls:{authored_compiled_parity:true,identity_behavior:true,identity_readability_credit:0,negativeControl:negative,deterministic:true,
     successfulProbes:check.successfulProbes,distinctResults:check.distinctResults},
    provenance:{repo:row.repo,revision:row.revision,authoredSha256:row.authoredSha256,sourceStart:row.authoredStart,sourceEnd:row.authoredEnd,
     compiledSha256:row.compiledChunkSha256,mapSha256:row.mapSha256,origin:row.origin}});
   passed++;console.log(JSON.stringify({family,qualified:passed,attempted}));
  }catch(error){reject(error.message.split('\n')[0]);}
 }
 coverage[family]={split:rows[0].split,availableFunctionPairs:rows.length,examined,attempted,qualified:passed};
}
const bytes=cases.map(row=>JSON.stringify(row)+'\n').join('');fs.writeFileSync(path.join(output,'cases.jsonl'),bytes);
const manifest={protocol:'oss-source-callable-v1',cases:cases.length,coverage,filters:filtered,inputReceipts:receipts,casesSha256:sha(bytes),
 harnessSha256:sha(fs.readFileSync(new URL('./callable.mjs',import.meta.url))),builderSha256:sha(fs.readFileSync(new URL(import.meta.url))),
 sourceMapsOrAuthoredSourceInPrompts:false,caseSelectionBeforeModelSampling:true,
 gates:{json:true,sourceCompilation:true,behaviorOnFrozenProbes:true,readability:'pending blinded review',embeddings:'diagnostic only; calibration required'},
 limits:['Closed callable functions only; selection excludes closures and browser dependencies','Generic probes are finite, not an equivalence proof',
  'No full SPA rebuild, browser journey, module decomposition or architecture claim','Small development/held-out family subset; no arbitrary-SPA generalization claim']};
fs.writeFileSync(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');console.log(JSON.stringify(manifest,null,2));
