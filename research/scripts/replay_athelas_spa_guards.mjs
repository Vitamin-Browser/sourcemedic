/** Replay frozen final assignments through the updated guard without model resampling. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import{applyJsManifest}from'../src/ast_rename_engine.mjs';
import{checkJsFormalEquivalence}from'../src/formal_equivalence_checker.mjs';
import{checkRuntimeParity}from'../src/runtime_parity_verifier.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/athelas-spa-pilot-evaluation');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const reuse=process.argv.includes('--reuse-runtime');
if(reuse&&JSON.parse(fs.readFileSync(path.join(run,'guard-replay-summary.json'),'utf8')).guardSha256!==sha(fs.readFileSync(path.join(root,'src/closure_shape_analyzer.mjs'))))throw Error('Runtime proof guard changed');
const cases=new Map();
for(const name of['data_v13/eval_v13_dev.jsonl','data_v11/eval_hairy_closure.jsonl'])
 for(const row of fs.readFileSync(path.join(root,name),'utf8').trim().split('\n').map(JSON.parse))cases.set(path.basename(name)+':'+row.id,row);
const report={method:'fixed final binding/property assignments replayed through updated static guard; no model resampling or new CSP search',
 guardSha256:sha(fs.readFileSync(path.join(root,'src/closure_shape_analyzer.mjs'))),models:{},productionCheckpointChanged:false};
for(const label of['v11','v13','spa-pilot']){
 const records=fs.readFileSync(path.join(run,label,'js/results.jsonl'),'utf8').trim().split('\n').map(JSON.parse),results=[];
 const output=path.join(run,label,'guard-replay.jsonl');
 const previous=reuse?new Map(fs.readFileSync(output,'utf8').trim().split('\n').map(JSON.parse).map(r=>[r.suite+':'+r.id,r])):null;
 if(reuse){
  const specification=JSON.parse(fs.readFileSync(path.join(run,label,'js/manifest.json'),'utf8')).specification;
  for(const [file,hash]of Object.entries(specification.dataset_sha256))if(sha(fs.readFileSync(file))!==hash)throw Error('Runtime proof dataset changed');
 }
 fs.writeFileSync(output,'');
 for(const record of records){
  const row=cases.get(record.case_key),code=row.normalized_code||row.full_code||'';
  if(sha(code)!==record.original_sha256)throw Error('Original source identity changed');
  const applied=applyJsManifest(code,record.applied_bindings||{}, {closureMode:!!row.closure_mode,
   propRenames:record.applied_properties||{},siteResolutions:record.predicted_manifest?.site_resolutions||{}});
  if(!applied.ok)throw Error('Replay failed to apply');
  // Flat requests authorize the engine's unanimous owner-group collapse too.
  const formal=checkJsFormalEquivalence(code,applied.code,{propRenames:{...(record.predicted_manifest?.prop_renames||{}),...(applied.stats.applied_prop_map||{})}});
  const old=previous?.get(record.case_key);
  if(reuse&&(!old||old.codeSha256!==sha(applied.code)||old.originalSha256!==sha(code)))throw Error('Runtime proof code changed');
  const runtime=reuse?{status:old.runtimeStatus,reason:old.exclusion}:checkRuntimeParity(code,applied.code,{harness:row.parity_harness||'',functionProbes:row.function_probes||[]});
  const result={id:row.id,suite:record.suite,originalSha256:sha(code),codeSha256:sha(applied.code),
   staticPassed:!!formal.formally_equivalent,beforeRuntime:record.runtime_parity,runtimeStatus:runtime.status,
   runtimePassed:runtime.status==='passed',excluded:runtime.status==='excluded',
   beforePropertyRenames:Object.keys(record.applied_properties||{}).length,afterPropertyRenames:Object.keys(applied.stats.applied_prop_map||{}).length,
   appliedProperties:applied.stats.applied_prop_map||{},exclusion:runtime.status==='excluded'?runtime.reason:null};
  result.removedOriginalPropertyAssignments=Object.entries(record.applied_properties||{}).filter(([k,v])=>result.appliedProperties[k]!==v).length;
  result.addedCanonicalAuthorizations=Object.keys(result.appliedProperties).filter(k=>!(k in (record.applied_properties||{}))).length;
  if(!result.staticPassed)result.staticFailure= formal.unsat_clauses;
  results.push(result);fs.appendFileSync(output,JSON.stringify(result)+'\n');
 }
 report.models[label]={cases:results.length,staticPassed:results.filter(r=>r.staticPassed).length,
  beforeRuntimeFailures:results.filter(r=>r.beforeRuntime===false).length,runtimePassed:results.filter(r=>r.runtimePassed).length,
  runtimeExcluded:results.filter(r=>r.excluded).length,runtimeFailed:results.filter(r=>!r.runtimePassed&&!r.excluded).length,
  removedPropertyRenames:results.reduce((n,r)=>n+r.removedOriginalPropertyAssignments,0),
  addedCanonicalAuthorizations:results.reduce((n,r)=>n+r.addedCanonicalAuthorizations,0)};
 fs.writeFileSync(path.join(run,'guard-replay-summary.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify({label,...report.models[label]}));
}
if(Object.values(report.models).some(r=>r.runtimeFailed||r.staticPassed!==r.cases))process.exitCode=1;
