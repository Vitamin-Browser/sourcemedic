/** Counterexample-validated corruptions of actual MODEL proposals on train apps. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parse} from '@babel/parser';
import {compileCallable,mutations} from '../benchmarks/oss_source/callable.mjs';
import {checkEffects} from '../benchmarks/oss_source/effectful_check.mjs';
const root=path.resolve(new URL('../..',import.meta.url).pathname),local=path.join(root,'.local');
const parents=new Map(fs.readFileSync(path.join(local,'oss-wave-v1/repair-training/qualified.jsonl'),'utf8').trim().split('\n').map(s=>{const r=JSON.parse(s);return [r.id,r]}));
const traces=fs.readFileSync(path.join(local,'oss-source-repair-base-v1/traces.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
const output=path.join(local,'oss-wave-v1/repair-training/curriculum.jsonl');if(fs.existsSync(output))throw Error('Curriculum already frozen');
const handle=fs.openSync(output,'w'),counts={},excluded={};
for(const trace of traces){
 const parent=parents.get(trace.id);if(!parent||parent.split!=='train')throw Error('Curriculum requires existing train-wave parents');
 if(![11,97].every(seed=>checkEffects(parent.unit,parent.teacher,{seed,feedback:false}).accepted)){excluded.teacherFailed=(excluded.teacherFailed||0)+1;continue;}
 const accepted=trace.result.attempts.find(a=>a.accepted);if(!accepted)continue;
 let candidate,source;
 try{
  candidate=JSON.parse(accepted.raw);const program=compileCallable(candidate.source,candidate.language,candidate.suggested_name).code;
  const body=program.slice(0,program.lastIndexOf('module.exports=function sourceUnit')),ast=parse(body,{sourceType:'script'});
  const init=ast.program.body[0].declarations[0].init;source=body.slice(init.start,init.end);
 }catch{excluded.modelSourceShape=(excluded.modelSourceShape||0)+1;continue;}
 let selected=0;const seen=new Set();
 for(const mutated of mutations(source,'js')){
  if(selected>=2)break;const wrong={...candidate,source:mutated},feedback=checkEffects(parent.unit,wrong,{seed:11,feedback:true});
  if(!feedback.eligible||feedback.accepted||!feedback.feedback?.counterexamples?.length)continue;
  const fingerprint=JSON.stringify(feedback.feedback.counterexamples[0]);if(seen.has(fingerprint))continue;seen.add(fingerprint);
  const id='verified-model-repair-'+crypto.createHash('sha256').update(parent.id+mutated).digest('hex').slice(0,24);
  const request={...parent.unit,previous_failed_proposal:JSON.stringify(wrong),verification_feedback:feedback.feedback,
   required_action:'Repair the entire primary unit; preserve its interface and effects. Return a different, corrected source object.'};
  fs.writeSync(handle,JSON.stringify({id,family:parent.family,split:'train',request,teacher:parent.teacher,
   provenance:{...parent.provenance,derivation_of:parent.id,negative_origin:'AST mutation of an actual compiled-conditioned model proposal; no authored teacher source in input'},
   validation:{teacher_verified:true,negative_failed_compiled_differential:true,feedback_from_compiled_only:true,independent_teacher_probe_pools:2}})+'\n');
  selected++;counts[parent.family]=(counts[parent.family]||0)+1;
 }
}
fs.closeSync(handle);const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
fs.writeFileSync(output.replace('.jsonl','-summary.json'),JSON.stringify({counts,excluded,examples:Object.values(counts).reduce((a,b)=>a+b,0),
 datasetSha256:sha(fs.readFileSync(output)),builderSha256:sha(fs.readFileSync(new URL(import.meta.url))),
 split:'train',source:'Real OSS functions and actual model proposals; compiler-validated repair augmentation within the existing wave'},null,2)+'\n');
console.log(JSON.stringify({counts,excluded}));
