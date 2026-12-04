/** Teacher qualification uses train units only; no evaluation item is admitted. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {compileCallable} from '../benchmarks/oss_source/callable.mjs';
import {checkCompiled} from '../benchmarks/oss_source/compiled_check.mjs';
const root=path.resolve(new URL('../..',import.meta.url).pathname),dir=path.join(root,'.local/oss-wave-v1/repair-training');
const output=path.join(dir,'qualified.jsonl');if(fs.existsSync(output))throw Error('Repair training selection already frozen');
const counts={},rejects={},seen=new Set(),file=fs.openSync(output,'w');
for(const line of fs.readFileSync(path.join(dir,'parents.jsonl'),'utf8').trim().split('\n')){
 const row=JSON.parse(line);if(row.split!=='train')throw Error('Evaluation data in repair collection');
 if((counts[row.family]||0)>=6)continue;
 const body=crypto.createHash('sha256').update(row.teacher.source).digest('hex');if(seen.has(body))continue;
 try{
  compileCallable(row.teacher.source,row.teacher.language,row.teacher.suggested_name);
  const first=checkCompiled(row.unit,row.teacher,{seed:11,feedback:false}),second=first.accepted?checkCompiled(row.unit,row.teacher,{seed:97,feedback:false}):null;
  if(!first.accepted||!second?.accepted){const reason=first.error||first.grade?.error||'teacher_compiled_parity_not_verified';rejects[reason]=(rejects[reason]||0)+1;continue;}
  fs.writeSync(file,JSON.stringify({...row,teacherValidation:{compiledOnlyProbes:true,independentProbePools:2,accepted:true}})+'\n');
  counts[row.family]=(counts[row.family]||0)+1;seen.add(body);console.log(JSON.stringify({family:row.family,qualified:counts[row.family]}));
 }catch(error){const reason=error.message.split('\n')[0];rejects[reason]=(rejects[reason]||0)+1;}
}
fs.closeSync(file);
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
fs.writeFileSync(path.join(dir,'selection.json'),JSON.stringify({counts,rejects,split:'train',
 parentsSha256:sha(fs.readFileSync(path.join(dir,'parents.jsonl'))),qualifiedSha256:sha(fs.readFileSync(output)),
 compilerVerifierSha256:sha(fs.readFileSync(new URL('../benchmarks/oss_source/compiled_check.mjs',import.meta.url))),
 qualifierSha256:sha(fs.readFileSync(new URL(import.meta.url))),authoredSourceInStudentInputs:false},null,2)+'\n');
