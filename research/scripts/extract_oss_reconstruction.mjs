/** Extract real source bodies, never source-map JSON or authored text as inputs. */
import fs from 'node:fs';
import path from 'node:path';
import {extractPairs,sha} from '../oss_pairs.mjs';
const research=path.resolve(new URL('..',import.meta.url).pathname),repo=path.dirname(research),local=path.join(repo,'.local/oss-wave-v1');
const EXTRACTOR_SHA=sha(fs.readFileSync(new URL(import.meta.url))),ALIGNMENT_SHA=sha(fs.readFileSync(new URL('../oss_pairs.mjs',import.meta.url)));
const args=process.argv.slice(2),only=args.includes('--repo')?args[args.indexOf('--repo')+1]:null;
const manifest=JSON.parse(fs.readFileSync(path.join(research,'oss_wave_v1/manifest.json')));
const walk=directory=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(directory,e.name)):[path.join(directory,e.name)]);
for(const app of manifest.apps){
 if(only&&only!==app.repo)continue;
 const directory=path.join(local,'apps',app.repo.toLowerCase().replace('/','__')),buildFile=path.join(directory,'build.json');
 if(!fs.existsSync(buildFile))continue;const build=JSON.parse(fs.readFileSync(buildFile));if(build.stage!=='native_built')continue;
 const receipt=JSON.parse(fs.readFileSync(path.join(directory,'source.json'))),sourceByHash=new Map();
 for(const file of receipt.inventory){
  if(!/\.(?:[cm]?js|jsx|ts|tsx|vue|svelte)$/.test(file.path)||/(?:^|\/)(?:vendor|third_party|third-party|test|tests|__tests__|e2e|dist|build)(?:\/|$)/.test(file.path)||/\.(?:test|spec|d)\.[jt]sx?$/.test(file.path))continue;
  const text=fs.readFileSync(path.join(receipt.tree,file.path),'utf8');if(sha(text)!==file.sha256)throw Error('Pinned source changed: '+file.path);
  const entries=sourceByHash.get(file.sha256)||[];entries.push({path:file.path});sourceByHash.set(file.sha256,entries);
 }
 const out=path.join(directory,'pairs-native.jsonl'),handle=fs.openSync(out,'w');let totalPairs=0,functionPairs=0,modulePairs=0;
 const rejections={},chunks=[];
 for(const file of walk(build.capture).filter(f=>/\.m?js$/.test(f))){
  const relative=path.relative(build.capture,file),mapFile=path.join(build.evaluator_maps,relative+'.map');if(!fs.existsSync(mapFile))continue;
  const code=fs.readFileSync(file,'utf8'),mapBytes=fs.readFileSync(mapFile),map=JSON.parse(mapBytes);
  const codeHash=sha(code),mapHash=sha(mapBytes);
  const result=extractPairs({code,map,sourceByHash,chunk:relative});
  console.log(JSON.stringify({repo:app.repo,chunk:relative,pairs:result.pairs.length}));
  for(const [key,n]of Object.entries(result.rejected))rejections[key]=(rejections[key]||0)+n;
  for(const pair of result.pairs){
   fs.writeSync(handle,JSON.stringify({...pair,repo:app.repo,family:app.family,projectId:app.project_id,revision:app.revision,split:app.split,wave:app.wave,
    profile:'native-production',compiledChunkSha256:codeHash,mapSha256:mapHash,license:app.license,
    origin:'Vitamin-generated from pinned OSS production build',teacherSource:'exact authored bytes aligned by private source map'})+'\n');
   totalPairs++;if(pair.unitKind==='function')functionPairs++;else modulePairs++;
  }
  chunks.push({chunk:relative,sha256:codeHash,pairs:result.pairs.length});
 }
 fs.closeSync(handle);
 const report={repo:app.repo,split:app.split,revision:app.revision,pairs:totalPairs,functionPairs,
  modulePairs,chunks,rejections,pairsSha256:sha(fs.readFileSync(out)),buildReceiptSha256:sha(fs.readFileSync(buildFile)),
  extractorSha256:EXTRACTOR_SHA,alignmentModuleSha256:ALIGNMENT_SHA,
  runtimeCoverageClaim:false,positiveRuntimeRewards:false,authoredSourceInStudentInputs:false};
 fs.writeFileSync(path.join(directory,'pairs-native-summary.json'),JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({...report,chunks:undefined,rejections:undefined}));
}
