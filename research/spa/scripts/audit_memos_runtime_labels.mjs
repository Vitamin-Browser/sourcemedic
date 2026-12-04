/** Join exact map labels to detailed V8 coverage. Target-transform checks remain. */
import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
import{memosProfilePaths}from'./memos_profile_paths.mjs';
const traverse=tm.default||tm;
const root=path.resolve(new URL('..',import.meta.url).pathname);
const {profile,fixture,auditRun:run}=memosProfilePaths(root);
const execution=profile==='native-oxc'?JSON.parse(fs.readFileSync(path.join(root,'runs/memos-journeys/original.json'),'utf8')):
 JSON.parse(fs.readFileSync(path.join(root,'runs/memos-variant-checks',profile+'.json'),'utf8')).candidate;
if(!execution.ok)throw Error('Successful original app journey required');
const rows=fs.readFileSync(path.join(run,'labels-pending-runtime.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
if(!rows.length)throw Error('No aligned source-map labels for '+profile);
function executed(coverage,offset){
 if(coverage.encoding==='v8-innermost-positive-union-v1')return coverage.ranges.some(([start,end])=>start<=offset&&offset<end);
 for(const instance of coverage.instances){
  const functions=instance.functions.filter(f=>f.ranges[0][0]<=offset&&offset<f.ranges[0][1]);
  functions.sort((a,b)=>(a.ranges[0][1]-a.ranges[0][0])-(b.ranges[0][1]-b.ranges[0][0]));
  const fn=functions[0];if(!fn)continue;
  const ranges=fn.ranges.filter(r=>r[0]<=offset&&offset<r[1]).sort((a,b)=>(a[1]-a[0])-(b[1]-b[0]));
  if(ranges[0]?.[2]>0)return true;
 }
 return false;
}
const output=[],report={stage:'covered_labels_pending_target_transformation',trainingReady:false,
 labels:0,coveredDeclarationsAndReferences:0,meaningfulRenames:0,files:0,uncoveredFiles:[],chunks:[]};
for(const row of rows){
 report.labels+=row.labels.length;
 const coverage=execution.coverage?.[row.chunk];if(!coverage){report.uncoveredFiles.push(row.chunk);continue;}
 const code=fs.readFileSync(path.join(fixture,'capture',row.chunk),'utf8');
 if(coverage.sourceSha256!==row.codeSha256||crypto.createHash('sha256').update(code).digest('hex')!==row.codeSha256)throw Error('Coverage source mismatch: '+row.chunk);
 const scopes=new Map(),seen=new Set(),bindings=new Map();
 traverse(parse(code,{sourceType:'unambiguous'}),{enter(p){
  if(!p.scope||scopes.has(p.scope))return;const id='s'+scopes.size;scopes.set(p.scope,id);
  for(const[name,b]of Object.entries(p.scope.bindings))if(!seen.has(b.identifier.start)){
   seen.add(b.identifier.start);bindings.set(id+':'+name,b);
  }
 }});
 const labels=[];
 for(const label of row.labels){
  const binding=bindings.get(label.key);if(!binding)throw Error('Map-label binding no longer resolves');
  const declaration=executed(coverage,binding.identifier.start);
  const coveredReferences=binding.referencePaths.filter(p=>executed(coverage,p.node.start)).length;
  if(!declaration||binding.referencePaths.length&&!coveredReferences)continue;
  labels.push({...label,compiledStart:binding.identifier.start,compiledLine:binding.identifier.loc.start.line,
   compiledColumn:binding.identifier.loc.start.column,coveredReferences,coverageCriterion:'Declaration and at least one reference in positive innermost V8 block/function range'});
 }
 if(labels.length){
  output.push({...row,labels,runtimeCoverageVerified:true,targetTransformVerified:false,trainingReady:false,
   journeyProtocol:execution.protocol,browserVersion:execution.browserVersion});
  report.files++;report.coveredDeclarationsAndReferences+=labels.length;report.meaningfulRenames+=labels.filter(l=>l.meaningfulRename).length;
 }
 report.chunks.push({chunk:row.chunk,labels:row.labels.length,covered:labels.length});
}
fs.writeFileSync(path.join(run,'covered-labels-pending-target-checks.jsonl'),output.map(row=>JSON.stringify(row)).join('\n')+'\n');
fs.writeFileSync(path.join(run,'runtime-coverage-summary.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({...report,chunks:undefined,uncoveredFiles:report.uncoveredFiles.length},null,2));
