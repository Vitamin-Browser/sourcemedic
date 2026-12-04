/** Full native-deployment variants. No source sampling or dependency stubs. */
import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{createRequire}from'node:module';
import{minify}from'terser';
import JavaScriptObfuscator from'javascript-obfuscator';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
import remapping from'@jridgewell/remapping';
const traverse=tm.default||tm,require=createRequire(import.meta.url);
const root=path.resolve(new URL('..',import.meta.url).pathname),native=path.join(root,'benchmarks/memos-training');
const destination=path.join(root,'benchmarks/memos-variants');fs.mkdirSync(destination,{recursive:true});
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
function files(directory,prefix=''){return fs.readdirSync(path.join(directory,prefix),{withFileTypes:true}).flatMap(e=>{
 const name=prefix?prefix+'/'+e.name:e.name;return e.isDirectory()?files(directory,name):[name];
}).sort()}
const inputs=files(path.join(native,'capture')).filter(f=>/\.(?:m?js)$/.test(f));
const reserved=new Set();
for(const name of inputs){const code=fs.readFileSync(path.join(native,'capture',name),'utf8');
 traverse(parse(code,{sourceType:'unambiguous'}),{StringLiteral(p){if(/^_/.test(p.node.value))reserved.add(p.node.value)}});
}
const profiles=[
 {id:'terser-dense',compiler:'terser',options:{module:true,toplevel:true,compress:{passes:3},mangle:{toplevel:true}}},
 {id:'terser-private-properties',compiler:'terser',options:{module:true,toplevel:true,compress:{passes:3},mangle:{toplevel:true,properties:{regex:/^_/,keep_quoted:true,reserved:[...reserved]}}}},
 {id:'obfuscated-control-flow',compiler:'javascript-obfuscator',options:{target:'browser-no-eval',compact:true,seed:20261204,
   controlFlowFlattening:true,controlFlowFlatteningThreshold:.25,deadCodeInjection:false,
   stringArray:true,stringArrayThreshold:.75,stringArrayEncoding:['base64'],stringArrayRotate:true,stringArrayShuffle:true,
   splitStrings:true,splitStringsChunkLength:8,renameGlobals:false,renameProperties:false,selfDefending:false,debugProtection:false,
   sourceMap:true,sourceMapMode:'separate',sourceMapSourcesMode:'sources-content'}},
];
for(const profile of profiles){
 const directory=path.join(destination,profile.id),stage=directory+'.building';
 if(fs.existsSync(path.join(directory,'build.json'))){console.log('Already built '+profile.id);continue;}
 fs.rmSync(stage,{recursive:true,force:true});fs.mkdirSync(stage,{recursive:true});
 fs.cpSync(path.join(native,'capture'),path.join(stage,'capture'),{recursive:true});
 fs.mkdirSync(path.join(stage,'evaluator-only'),{recursive:true});
 const cache={},records=[];
 const manifest={profile:profile.id,family:'usememos',partition:'train',status:'compiling',runtimeVerified:false,
  compiler:profile.compiler,version:require(profile.compiler+'/package.json').version,
  builderSha256:sha(fs.readFileSync(new URL(import.meta.url))),
  options:JSON.parse(JSON.stringify(profile.options,(_,v)=>v instanceof RegExp?v.toString():v)),
  correlatedWith:'memos-native-oxc',sourceSampling:false,dependencyStubs:false,sourceMapsInRecoveryInput:false,files:records};
 try{
  for(const name of inputs){
   const input=fs.readFileSync(path.join(native,'capture',name),'utf8');
   const sourceMap=path.join(native,'evaluator-only',name+'.map');
   const priorMap=fs.existsSync(sourceMap)?JSON.parse(fs.readFileSync(sourceMap,'utf8')):null;
   let code,map;
   if(profile.compiler==='terser'){
    const result=await minify({[name]:input},{...profile.options,nameCache:cache,
      format:{comments:/^!|@preserve|@license|@cc_on/i},
      sourceMap:{filename:path.basename(name),includeSources:true,...(priorMap?{content:priorMap}:{})}});
    code=result.code;map=JSON.parse(result.map);
   }else{
    const result=JavaScriptObfuscator.obfuscate(input,{...profile.options,inputFileName:name,sourceMapFileName:path.basename(name)+'.map'});
    code=result.getObfuscatedCode();map=JSON.parse(result.getSourceMap());
    if(priorMap)map=remapping([map,priorMap],()=>null);
    const legal=[...input.matchAll(/\/\*![\s\S]*?\*\//g)].map(m=>m[0]);
    if(legal.length){const banner=[...new Set(legal)].join('\n')+'\n';code=banner+code;map.mappings=';'.repeat(banner.split('\n').length-1)+map.mappings;}
   }
   // Source map URLs and evaluator maps must never enter recovery input.
   // Remove only an actual terminal comment; a regex can match inside strings.
   const emitted=parse(code,{sourceType:'unambiguous'});
   const directive=emitted.comments?.find(c=>c.type==='CommentLine'&&/^# sourceMappingURL=/.test(c.value)&&!code.slice(c.end).trim());
   if(directive)code=code.slice(0,directive.start)+code.slice(directive.end);
   parse(code,{sourceType:'unambiguous'});
   fs.writeFileSync(path.join(stage,'capture',name),code);
   const mapTarget=path.join(stage,'evaluator-only',name+'.map');fs.mkdirSync(path.dirname(mapTarget),{recursive:true});
   fs.writeFileSync(mapTarget,JSON.stringify(map));
   records.push({file:name,inputSha256:sha(input),outputSha256:sha(code),inputBytes:Buffer.byteLength(input),outputBytes:Buffer.byteLength(code)});
   fs.writeFileSync(path.join(stage,'build.json'),JSON.stringify(manifest,null,2));
  }
  manifest.status='built_pending_runtime';manifest.javascriptFiles=records.length;
  manifest.propertyMangleAssignments=Object.keys(cache.props?.props||{}).length;
  manifest.javascriptBytes=records.reduce((n,r)=>n+r.outputBytes,0);
  fs.writeFileSync(path.join(stage,'build.json'),JSON.stringify(manifest,null,2));
  fs.renameSync(stage,directory);
  console.log(JSON.stringify({profile:profile.id,status:manifest.status,files:records.length,bytes:manifest.javascriptBytes}));
 }catch(error){
  fs.writeFileSync(path.join(destination,profile.id+'-failure.json'),JSON.stringify({profile:profile.id,error:String(error.message),completedFiles:records.length},null,2));
  fs.rmSync(stage,{recursive:true,force:true});throw error;
 }
}
