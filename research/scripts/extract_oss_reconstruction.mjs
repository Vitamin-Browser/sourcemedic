/** Extract real source bodies, never source-map JSON or authored text as inputs. */
import fs from 'node:fs';
import path from 'node:path';
import {extractPairs,sha} from '../oss_pairs.mjs';
import {indexCompiledContext} from '../compiled_context.mjs';
const research=path.resolve(new URL('..',import.meta.url).pathname),repo=path.dirname(research);
const EXTRACTOR_SHA=sha(fs.readFileSync(new URL(import.meta.url))),ALIGNMENT_SHA=sha(fs.readFileSync(new URL('../oss_pairs.mjs',import.meta.url)));
const args=process.argv.slice(2),waveName=args.includes('--wave')?args[args.indexOf('--wave')+1]:'oss_wave_v1';
if(!/^oss_wave_v[0-9]+$/.test(waveName))throw Error('Invalid wave');
const local=path.join(repo,'.local',waveName.replace(/_/g,'-')),only=args.includes('--repo')?args[args.indexOf('--repo')+1]:null;
const profile=args.includes('--profile')?args[args.indexOf('--profile')+1]:'native';
if(!/^[a-z][a-z0-9-]*$/.test(profile))throw Error('Invalid profile');
const CONTEXT_SHA=sha(fs.readFileSync(new URL('../compiled_context.mjs',import.meta.url)));
const manifest=JSON.parse(fs.readFileSync(path.join(research,waveName,'manifest.json')));
const walk=directory=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(directory,e.name)):[path.join(directory,e.name)]);
for(const app of manifest.apps){
 if(only&&only!==app.repo)continue;
 const directory=path.join(local,'apps',app.repo.toLowerCase().replace('/','__')),profileDir=profile==='native'?directory:path.join(directory,'profiles',profile),buildFile=path.join(profileDir,'build.json');
 if(!fs.existsSync(buildFile))continue;const build=JSON.parse(fs.readFileSync(buildFile));if(!['native_built','stress_built'].includes(build.stage))continue;
 const capture=profile==='native'?build.capture:path.join(profileDir,'capture'),maps=profile==='native'?build.evaluator_maps:path.join(profileDir,'maps');
 const receipt=JSON.parse(fs.readFileSync(path.join(directory,'source.json'))),sourceByHash=new Map();
 for(const file of receipt.inventory){
  if(!/\.(?:[cm]?js|jsx|ts|tsx|vue|svelte)$/.test(file.path)||/(?:^|\/)(?:vendor|third_party|third-party|test|tests|__tests__|e2e|dist|build)(?:\/|$)/.test(file.path)||/\.(?:test|spec|d)\.[jt]sx?$/.test(file.path))continue;
  const text=fs.readFileSync(path.join(receipt.tree,file.path),'utf8');if(sha(text)!==file.sha256)throw Error('Pinned source changed: '+file.path);
  const entries=sourceByHash.get(file.sha256)||[];entries.push({path:file.path});sourceByHash.set(file.sha256,entries);
 }
 const out=path.join(directory,`pairs-${profile}.jsonl`),handle=fs.openSync(out,'w');let totalPairs=0,functionPairs=0,modulePairs=0;
 const rejections={},chunks=[];
 for(const file of walk(capture).filter(f=>/\.m?js$/.test(f))){
  const relative=path.relative(capture,file),mapFile=path.join(maps,relative+'.map');if(!fs.existsSync(mapFile))continue;
  const code=fs.readFileSync(file,'utf8'),mapBytes=fs.readFileSync(mapFile),map=JSON.parse(mapBytes);
  const codeHash=sha(code),mapHash=sha(mapBytes);
  const result=extractPairs({code,map,sourceByHash,chunk:relative});
  let context=null;
  if(profile!=='native'&&result.pairs.length){try{context=indexCompiledContext(code)}catch(error){rejections[error.message]=(rejections[error.message]||0)+result.pairs.length;continue;}}
  console.log(JSON.stringify({repo:app.repo,chunk:relative,pairs:result.pairs.length}));
  for(const [key,n]of Object.entries(result.rejected))rejections[key]=(rejections[key]||0)+n;
  for(const pair of result.pairs){
   if(context){
    const expanded=context(pair.compiled.map(unit=>({...unit,kind:unit.kind||(pair.unitKind==='function'?'primary_function_carrier':'primary_module_carrier')})));
    if(!expanded.ok){rejections[expanded.reason]=(rejections[expanded.reason]||0)+1;continue;}
    const primary=new Set(pair.compiled.map(u=>u.start+':'+u.end));
    pair.compiled=[...pair.compiled.map(u=>({...u,primary:true,kind:u.kind||(pair.unitKind==='function'?'primary_function_carrier':'primary_module_carrier')})),
     ...expanded.units.filter(u=>!primary.has(u.start+':'+u.end)).map(u=>({...u,asset:relative,primary:false}))];
    if(pair.compiled.reduce((sum,u)=>sum+u.code.length,0)>32000){rejections['expanded_complete_context_bound']=(rejections['expanded_complete_context_bound']||0)+1;continue;}
    pair.compiledContextComplete=true;pair.compiledUnboundGlobals=expanded.unboundGlobals;
    pair.contextKind='primary emitted carrier plus complete lexical dependency carriers and matching compiler bootstrap statements; ambient runtime globals may remain';
   }
   fs.writeSync(handle,JSON.stringify({...pair,repo:app.repo,family:app.family,projectId:app.project_id,revision:app.revision,split:app.split,wave:app.wave,
    profile:profile==='native'?'native-production':profile,compiledChunkSha256:codeHash,mapSha256:mapHash,license:app.license,
    origin:'Vitamin-generated from pinned OSS production build',teacherSource:'exact authored bytes aligned by private source map'})+'\n');
   totalPairs++;if(pair.unitKind==='function')functionPairs++;else modulePairs++;
  }
  chunks.push({chunk:relative,sha256:codeHash,pairs:result.pairs.length});
 }
 fs.closeSync(handle);
 const report={repo:app.repo,profile,split:app.split,revision:app.revision,pairs:totalPairs,functionPairs,
  modulePairs,chunks,rejections,pairsSha256:sha(fs.readFileSync(out)),buildReceiptSha256:sha(fs.readFileSync(buildFile)),
  extractorSha256:EXTRACTOR_SHA,alignmentModuleSha256:ALIGNMENT_SHA,contextModuleSha256:profile==='native'?null:CONTEXT_SHA,
  runtimeCoverageClaim:false,positiveRuntimeRewards:false,authoredSourceInStudentInputs:false};
 fs.writeFileSync(path.join(directory,`pairs-${profile}-summary.json`),JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({...report,chunks:undefined,rejections:undefined}));
}
