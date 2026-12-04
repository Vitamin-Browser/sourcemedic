/** Compiled inputs and separately audited teacher labels. No authored text in prompts. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parse} from '@babel/parser';
import tm from '@babel/traverse';
import {extractJsBindings} from '../src/ast_rename_engine.mjs';
import{memosProfilePaths}from'./memos_profile_paths.mjs';
const traverse=tm.default||tm,root=path.resolve(new URL('..',import.meta.url).pathname);
const {profile,fixture,targetRun:run}=memosProfilePaths(root);
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const targets=fs.readFileSync(path.join(run,'targets-verified.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
const examples=[];
for(const target of targets){
 if(!target.trainingReady||!target.runtimeTargetVerified||!target.staticTargetVerified)throw Error('Target not verified');
 const code=fs.readFileSync(path.join(fixture,'capture',target.chunk),'utf8');
 if(sha(code)!==target.codeSha256)throw Error('Changed training input');
 const ast=parse(code,{sourceType:'unambiguous'}),scopes=new Map();
 traverse(ast,{enter(p){if(p.scope&&!scopes.has(p.scope))scopes.set(p.scope,'s'+scopes.size)}});
 const byScope=new Map([...scopes].map(([scope,id])=>[id,scope]));
 const inventory=extractJsBindings(code,{includeAll:true});
 if(!inventory.ok)throw Error('Cannot extract inventory');
 const records=new Map(inventory.bindings.map(b=>[b.key,b])),groups=new Map();
 for(const label of target.labels){
  if(!label.meaningfulRename)continue;
  const record=records.get(label.key);if(!record)throw Error('Protected or missing label '+label.key);
  const b=byScope.get(record.scope_id)?.getOwnBinding(record.name);
  if(!b||b.identifier.start!==label.compiledStart)throw Error('Scope identity drift');
  const owner=b.path.isFunction()?b.path:b.path.getFunctionParent();
  const complete=owner&&owner.node.end-owner.node.start<=12000;
  const key=complete?'function:'+owner.node.start:'local-evidence:'+(owner?.node.start??'root');
  if(!groups.has(key))groups.set(key,{complete,owner,labels:[],bindings:[]});
  const group=groups.get(key);group.labels.push(label);group.bindings.push({record,b});
 }
 for(const [groupKey,group]of groups)for(let start=0;start<group.labels.length;start+=16){
  const labels=group.labels.slice(start,start+16),bindings=group.bindings.slice(start,start+16);
  const context=group.complete?code.slice(group.owner.node.start,group.owner.node.end):
   [...new Set(bindings.flatMap(({b})=>[b.identifier,...b.referencePaths.slice(0,3).map(p=>p.node)]).map(n=>
    code.slice(Math.max(0,n.start-100),Math.min(code.length,n.end+180))))].join('\n/* ... noncontiguous compiled evidence ... */\n');
  if(context.length>26000)throw Error('Unbounded context');
  const input={app_context:'Memos note-taking SPA. Production Vite/Rolldown/Oxc and React Compiler output. Infer only names supported by compiled code; memo caches and JSX temporaries need technical names.',
   compiled_chunk:target.chunk,context_kind:group.complete?'complete_function':'noncontiguous_local_evidence',compiled_context:context,
   bindings:bindings.map(({record})=>Object.fromEntries(['key','name','scope_id','parent_scope','kind','refs','snippet'].map(k=>[k,record[k]])))};
  examples.push({id:'memos-'+profile+'-'+sha(target.chunk+':'+groupKey+':'+start).slice(0,20),family:'usememos',split:'train',
   source_kind:'spa_runtime_target',profile:'memos-'+profile,source_example_id:target.chunk+':'+groupKey,
   prompt_input:input,gt_manifest:{bindings:Object.fromEntries(labels.map(l=>[l.key,l.authoredName]))},
   gt_binding_count:labels.length,provenance:{repo:'usememos/memos',revision:'a05e7cc30210d53e2f3ad483ab74736ddc601ee8',
    license:'MIT',code_sha256:target.codeSha256,source_map_sha256:target.mapSha256,
    comparison_sha256:target.targetComparisonSha256,target_protocol_sha256:sha(JSON.stringify(target.targetJourneyProtocol||target.journeyProtocol)),
    labels:labels.map(l=>({key:l.key,originalBinding:l.originalBinding,sourceSha256:l.sourceSha256})),
    origin:'Vitamin-generated transformation of user-selected pinned training app',wave:'athelas-spa-memos-20261204',
    correlated_family:'usememos',maps_and_authored_source_excluded_from_prompt:true},
   validation:{static_rename_checks:'passed',runtime:'passed',runtime_scope:'bounded_whole_app_journey_not_standalone_snippet',
    coverage:'declaration and at least one reference',model_recovery_evidence:false,rl_eligible:false}});
 }
}
fs.writeFileSync(path.join(run,'sft-contexts.jsonl'),examples.map(JSON.stringify).join('\n')+'\n');
console.log(JSON.stringify({examples:examples.length,meaningfulLabelOccurrences:examples.reduce((n,r)=>n+r.gt_binding_count,0),
 maxContextCharacters:Math.max(...examples.map(r=>r.prompt_input.compiled_context.length)),family:'usememos',split:'train',rlEligible:false}));
