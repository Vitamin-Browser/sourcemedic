/** Full native app compiler variants, composed back to pinned authored source. */
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {minify} from 'terser';
import obfuscator from 'javascript-obfuscator';
import remapping from '@jridgewell/remapping';
import {parse} from '@babel/parser';
import {sha} from '../oss_pairs.mjs';
const require=createRequire(import.meta.url),root=path.resolve(new URL('../..',import.meta.url).pathname),args=process.argv.slice(2);
const repo=args[args.indexOf('--repo')+1],only=args.includes('--profile')?args[args.indexOf('--profile')+1]:null;
// Additive: --wave oss-wave-vN (or oss_wave_vN) selects another acquisition wave; the default stays oss-wave-v1.
const waveName=(args.includes('--wave')?args[args.indexOf('--wave')+1]:'oss-wave-v1').replace(/_/g,'-');
if(!/^oss-wave-v[0-9]+$/.test(waveName))throw Error('Invalid wave');
const local=path.join(root,'.local',waveName);
if(!args.includes('--repo')||!repo.includes('/'))throw Error('Usage: build_oss_stress.mjs --repo OWNER/APP [--profile PROFILE] [--wave oss-wave-vN]');
const directory=path.join(local,'apps',repo.toLowerCase().replace('/','__')),nativeFile=path.join(directory,'build.json');
const native=JSON.parse(fs.readFileSync(nativeFile));if(native.stage!=='native_built')throw Error('Native production build required');
const authoredHashes=new Set(JSON.parse(fs.readFileSync(path.join(directory,'source.json'))).inventory.map(file=>file.sha256));
const BUILDER_SHA=sha(fs.readFileSync(new URL(import.meta.url)));
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);
const profiles=[
 {id:'terser-dense',compiler:'terser',options:{compress:{passes:3},mangle:true}},
 {id:'obfuscated-control-flow',compiler:'javascript-obfuscator',options:{target:'browser-no-eval',compact:true,seed:20261205,
  controlFlowFlattening:true,controlFlowFlatteningThreshold:.35,deadCodeInjection:false,stringArray:true,stringArrayThreshold:.8,
  stringArrayEncoding:['base64'],stringArrayRotate:true,stringArrayShuffle:true,splitStrings:true,splitStringsChunkLength:8,
  renameGlobals:false,renameProperties:false,selfDefending:false,debugProtection:false,
  sourceMap:true,sourceMapMode:'separate',sourceMapSourcesMode:'sources-content'}},
 {id:'obfuscated-opaque-deadcode',compiler:'javascript-obfuscator',options:{target:'browser-no-eval',compact:true,seed:20261217,
  controlFlowFlattening:true,controlFlowFlatteningThreshold:.3,deadCodeInjection:true,deadCodeInjectionThreshold:.25,
  numbersToExpressions:true,simplify:false,stringArray:true,stringArrayThreshold:.75,
  stringArrayEncoding:['rc4'],stringArrayRotate:true,stringArrayShuffle:true,splitStrings:true,splitStringsChunkLength:6,
  renameGlobals:false,renameProperties:false,selfDefending:false,debugProtection:false,
  sourceMap:true,sourceMapMode:'separate',sourceMapSourcesMode:'sources-content'}},
 {id:'obfuscated-numbers-strings',compiler:'javascript-obfuscator',options:{target:'browser-no-eval',compact:true,seed:20261218,
  controlFlowFlattening:false,deadCodeInjection:false,numbersToExpressions:true,simplify:false,
  stringArray:false,splitStrings:true,splitStringsChunkLength:5,
  renameGlobals:false,renameProperties:false,selfDefending:false,debugProtection:false,
  sourceMap:true,sourceMapMode:'separate',sourceMapSourcesMode:'sources-content'}},
].filter(p=>!only||p.id===only);
if(!profiles.length)throw Error('Unknown stress profile');
for(const profile of profiles){
 const target=path.join(directory,'profiles',profile.id),stage=target+'.building',receipt=path.join(target,'build.json');
 if(fs.existsSync(receipt)){const old=JSON.parse(fs.readFileSync(receipt));if(old.nativeReceiptSha256===sha(fs.readFileSync(nativeFile))&&old.builderSha256===BUILDER_SHA&&old.stage==='stress_built')continue;}
 fs.rmSync(stage,{recursive:true,force:true});fs.mkdirSync(stage,{recursive:true});fs.cpSync(native.capture,path.join(stage,'capture'),{recursive:true});
 const inventory=[];let completed=false;
 try{
  for(const file of walk(native.capture).filter(f=>/\.m?js$/.test(f))){
   const relative=path.relative(native.capture,file),input=fs.readFileSync(file,'utf8'),prior=path.join(native.evaluator_maps,relative+'.map');
   const sourceMap=fs.existsSync(prior)?JSON.parse(fs.readFileSync(prior)):null;
   if(profile.compiler==='javascript-obfuscator'&&!sourceMap?.sourcesContent?.some(text=>typeof text==='string'&&authoredHashes.has(sha(text)))){
    inventory.push({path:relative,inputSha256:sha(input),outputSha256:sha(input),bytes:Buffer.byteLength(input),transformed:false,
     reason:'No pinned first-party source in native map; retain real vendor/generated asset unchanged'});
    if(sourceMap){const mapFile=path.join(stage,'maps',relative+'.map');fs.mkdirSync(path.dirname(mapFile),{recursive:true});fs.writeFileSync(mapFile,JSON.stringify(sourceMap));}
    continue;
   }
   const ast=parse(input,{sourceType:'unambiguous'}),module=ast.program.sourceType==='module';let code,map;
   if(profile.compiler==='terser'){
    const result=await minify({[relative]:input},{...profile.options,module,toplevel:module,
     format:{comments:/^!|@preserve|@license|@cc_on/i},sourceMap:{filename:path.basename(relative),includeSources:true,...(fs.existsSync(prior)?{content:JSON.parse(fs.readFileSync(prior))}:{})}});
    code=result.code;map=JSON.parse(result.map);
   }else{
    if(Buffer.byteLength(input)>6*1024*1024)throw Error('Full obfuscation asset exceeds bounded compiler budget');
    const result=obfuscator.obfuscate(input,{...profile.options,inputFileName:relative,sourceMapFileName:path.basename(relative)+'.map'});
    code=result.getObfuscatedCode();map=JSON.parse(result.getSourceMap());if(fs.existsSync(prior))map=remapping([map,JSON.parse(fs.readFileSync(prior))],()=>null);
   }
   const emitted=parse(code,{sourceType:'unambiguous'}),directive=emitted.comments?.find(c=>c.type==='CommentLine'&&/^\s*[#@]\s*sourceMappingURL=/.test(c.value)&&!code.slice(c.end).trim());
   if(directive)code=code.slice(0,directive.start)+code.slice(directive.end);
   const output=path.join(stage,'capture',relative),mapFile=path.join(stage,'maps',relative+'.map');fs.mkdirSync(path.dirname(mapFile),{recursive:true});
   fs.writeFileSync(output,code);fs.writeFileSync(mapFile,JSON.stringify(map));
   inventory.push({path:relative,inputSha256:sha(input),outputSha256:sha(code),mapSha256:sha(fs.readFileSync(mapFile)),bytes:Buffer.byteLength(code),transformed:true});
   console.log(JSON.stringify({repo,profile:profile.id,file:relative,bytes:Buffer.byteLength(code)}));
  }
  const record={repo,revision:native.revision,split:native.split,profile:profile.id,stage:'stress_built',compiler:profile.compiler,
   compilerVersion:require(profile.compiler+'/package.json').version,options:profile.options,builderSha256:BUILDER_SHA,nativeReceiptSha256:sha(fs.readFileSync(nativeFile)),
   fullNativeCapture:true,sourceSampling:false,dependencyStubs:false,mapsComposedToAuthoredSource:true,
   obfuscationSelection:'Whole assets containing pinned first-party source; real vendor/generated-only assets retained unchanged',
   runtimeQualified:false,sourceMapsInStudentInputs:false,files:inventory};
  fs.writeFileSync(path.join(stage,'build.json'),JSON.stringify(record,null,2)+'\n');fs.rmSync(target,{recursive:true,force:true});fs.renameSync(stage,target);completed=true;
  console.log(JSON.stringify({repo,profile:profile.id,stage:'stress_built',files:inventory.length}));
 }finally{if(!completed)fs.rmSync(stage,{recursive:true,force:true});}
}
