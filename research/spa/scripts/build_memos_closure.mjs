/** ADVANCED on every native chunk; preserve ESM ABI and observed property contracts. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {parse} from '@babel/parser';
import tm from '@babel/traverse';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
import {transformSync} from '@babel/core';
const traverse=tm.default||tm,require=createRequire(import.meta.url);
const root=path.resolve(new URL('..',import.meta.url).pathname);
const native=path.join(root,'benchmarks/memos-training');
const destination=path.join(root,'benchmarks/memos-variants/closure-advanced');
const stage=destination+'.building';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
function files(d,p=''){return fs.readdirSync(path.join(d,p),{withFileTypes:true}).flatMap(e=>{
 const name=p?p+'/'+e.name:e.name;return e.isDirectory()?files(d,name):[name];}).sort()}
if(fs.existsSync(path.join(destination,'build.json')))throw Error('Profile already built; do not overwrite its provenance');
const inputs=files(path.join(native,'capture')).filter(f=>/\.m?js$/.test(f));
const propertyNames=new Set();
for(const name of inputs){const ast=parse(fs.readFileSync(path.join(native,'capture',name),'utf8'),{sourceType:'unambiguous'});
 traverse(ast,{
  'MemberExpression|OptionalMemberExpression'(p){if(!p.node.computed&&p.node.property.type==='Identifier')propertyNames.add(p.node.property.name)},
  'ObjectProperty|ObjectMethod|ClassProperty|ClassMethod'(p){if(!p.node.computed&&p.node.key.type==='Identifier')propertyNames.add(p.node.key.name)},
  StringLiteral(p){if(/^[$A-Z_a-z][$\w]*$/.test(p.node.value))propertyNames.add(p.node.value)},
 });
}
const properties=[...propertyNames].sort().map(p=>'Object.prototype.'+p+';').join('\n');
fs.rmSync(stage,{recursive:true,force:true});fs.mkdirSync(stage,{recursive:true});
fs.cpSync(path.join(native,'capture'),path.join(stage,'capture'),{recursive:true});
fs.mkdirSync(path.join(stage,'evaluator-only'),{recursive:true});
const work=fs.mkdtempSync('/tmp/memos-closure-');
const compiler=require.resolve('google-closure-compiler-linux/compiler');
const compilerSha256=sha(fs.readFileSync(compiler));
const cacheDir=destination+'.compiler-cache';fs.mkdirSync(cacheDir,{recursive:true});
const records=[];
const manifest={profile:'closure-advanced',compiler:'google-closure-compiler',version:require('google-closure-compiler/package.json').version,
 compilationLevel:'ADVANCED',family:'usememos',partition:'train',correlatedWith:'memos-native-oxc',sourceSampling:false,
 dependencyStubs:false,sourceMapsInRecoveryInput:false,runtimeVerified:false,status:'compiling',
 builderSha256:sha(fs.readFileSync(new URL(import.meta.url))),reservedPropertyNames:propertyNames.size,
 compilerSha256,assumeStaticInheritanceIsNotUsed:false,
 integration:{preserved:'ESM imports, export binding names, captured property vocabulary',
  helpers:'native dynamic import and import.meta; no-op export liveness marker',
  lexicalAdaptation:'top-level exported const/let declarations compiled as var; module-cycle TDZ not claimed verified',
  privateFields:'Babel spec-mode WeakMap/private-method lowering before Closure; no loose property substitution',
  propertyMangling:false},files:records};
try{
 for(const name of inputs){
  const original=fs.readFileSync(path.join(native,'capture',name),'utf8');
  let input=original,ast=parse(input,{sourceType:'unambiguous'}),loweringMap=null,hasPrivate=false;
  traverse(ast,{PrivateName(){hasPrivate=true}});
  if(hasPrivate){
   const lowered=transformSync(original,{filename:name,sourceFileName:name,sourceMaps:true,configFile:false,babelrc:false,
    plugins:['@babel/plugin-transform-private-property-in-object','@babel/plugin-transform-private-methods','@babel/plugin-transform-class-properties']});
   input=lowered.code;loweringMap=lowered.map;ast=parse(input,{sourceType:'unambiguous'});
  }
  const ms=new MagicString(input),imports=[],exports=[],extern=new Set(),exported=new Set();
  let program;
  traverse(ast,{Program(p){program=p;p.scope.crawl();p.stop()}});
  for(const name of Object.keys(program.scope.globals))extern.add(name);
  for(const n of ast.program.body){
   if(n.type==='ImportDeclaration'){imports.push(input.slice(n.start,n.end));for(const s of n.specifiers)extern.add(s.local.name);ms.remove(n.start,n.end);}
   if(n.type==='ExportNamedDeclaration'){
    if(n.declaration){
     const names=Object.entries(program.scope.bindings).filter(([,b])=>b.identifier.start>=n.declaration.start&&b.identifier.end<=n.declaration.end).map(([name])=>name);
     if(!names.length)throw Error('Empty export declaration in '+name);
     for(const b of names)exported.add(b);
     exports.push('export {'+names.join(',')+'};');ms.remove(n.start,n.declaration.start);
    }else{
     exports.push(input.slice(n.start,n.end));if(!n.source)for(const s of n.specifiers)exported.add(s.local.name);ms.remove(n.start,n.end);
    }
   }
  }
  // Classic workers expose their top-level bindings to listeners/importScripts.
  if(ast.program.sourceType==='script')for(const b of Object.keys(program.scope.bindings))exported.add(b);
  for(const b of exported){extern.add(b);const binding=program.scope.getBinding(b);if(!binding)throw Error('Missing export '+b+' in '+name);}
  for(const statement of ast.program.body){
   const n=statement.type==='ExportNamedDeclaration'?statement.declaration:statement;if(!n)continue;
   if(n.type==='VariableDeclaration'&&n.kind!=='var'&&n.declarations.some(d=>d.id.type==='Identifier'&&exported.has(d.id.name)))ms.overwrite(n.start,n.start+n.kind.length,'var');
   if(n.type==='ClassDeclaration'&&exported.has(n.id.name))ms.prependLeft(n.start,'var '+n.id.name+' = ');
  }
  const base='__memos_closure_'+sha(name).slice(0,12),keep=base+'_keep',dynamic=base+'_import',meta=base+'_meta';
  if(input.includes(base))throw Error('Helper collision');
  let hasDynamic=false,hasMeta=false;
  traverse(ast,{
   CallExpression(p){if(p.node.callee.type==='Import'){hasDynamic=true;ms.overwrite(p.node.callee.start,p.node.callee.end,dynamic)}},
   ImportExpression(p){hasDynamic=true;ms.overwrite(p.node.start,p.node.start+6,dynamic)},
   MetaProperty(p){if(p.node.meta.name==='import'&&p.node.property.name==='meta'){hasMeta=true;ms.overwrite(p.node.start,p.node.end,meta)}},
  });
  extern.add(keep);if(hasDynamic)extern.add(dynamic);if(hasMeta)extern.add(meta);
  ms.append('\n'+keep+'(function(){return ['+[...exported].join(',')+'];});\n');
  const prepared=ms.toString(),preMap=ms.generateMap({source:name,includeContent:true,hires:true});
  traverse(parse(prepared,{sourceType:'unambiguous'}),{ImportExpression(){throw Error('Unbridged dynamic import in '+name)},
   CallExpression(p){if(p.node.callee.type==='Import')throw Error('Unbridged dynamic import in '+name)}});
  const inputPath=path.join(work,'input.js'),mapPath=path.join(work,'output.map'),outputPath=path.join(work,'output.js'),externPath=path.join(work,'externs.js'),stderrPath=path.join(work,'compiler.stderr');
  fs.writeFileSync(inputPath,prepared);
  const externCode='/** @externs */\n'+[...extern].sort().map(n=>'var '+n+';').join('\n')+'\n'+properties;
  fs.writeFileSync(externPath,externCode);
  const flags=['--compilation_level','ADVANCED','--js',inputPath,'--externs',externPath,
   '--language_in','ECMASCRIPT_NEXT','--language_out','ECMASCRIPT_NEXT','--jscomp_off','*',
   '--assume_static_inheritance_is_not_used=false','--rewrite_polyfills=false',
   '--js_output_file',outputPath,'--create_source_map',mapPath,'--source_map_include_content'];
  const cacheKey=sha(JSON.stringify({compilerSha256,prepared,externCode,flags:flags.map(f=>f.startsWith(work)?path.basename(f):f)}));
  const cached=path.join(cacheDir,cacheKey+'.json');
  if(fs.existsSync(cached)){
   const entry=JSON.parse(fs.readFileSync(cached,'utf8'));fs.writeFileSync(outputPath,entry.code);fs.writeFileSync(mapPath,entry.map);fs.writeFileSync(stderrPath,entry.warnings);
  }else{
   const errorFd=fs.openSync(stderrPath,'w');
   try{execFileSync(compiler,flags,{timeout:120000,stdio:['ignore','ignore',errorFd]});}
   catch(error){throw Error(name+': '+error.code+' '+error.signal+' '+fs.readFileSync(stderrPath,'utf8').slice(-6000))}
   finally{fs.closeSync(errorFd)}
   fs.writeFileSync(cached,JSON.stringify({code:fs.readFileSync(outputPath,'utf8'),map:fs.readFileSync(mapPath,'utf8'),warnings:fs.readFileSync(stderrPath,'utf8')}));
  }
  let prefix=imports.join('\n')+'\nfunction '+keep+'(_){}\n';
  if(hasDynamic)prefix+='function '+dynamic+'(s,o){return import(s,o)}\n';
  if(hasMeta)prefix+='const '+meta+'=import.meta;\n';
  const compiled=fs.readFileSync(outputPath,'utf8');
  const output=prefix+compiled+'\n'+exports.join('\n')+'\n';
  parse(output,{sourceType:ast.program.sourceType});
  // In exports the same identifier must remain a module-level binding.
  const outputAst=parse(output,{sourceType:ast.program.sourceType});let outputProgram;
  traverse(outputAst,{Program(p){outputProgram=p;p.scope.crawl();p.stop()}});
  for(const b of exported)if(!outputProgram.scope.hasOwnBinding(b))throw Error('Compiler removed module ABI '+b+' in '+name);
  const maps=[JSON.parse(fs.readFileSync(mapPath,'utf8')),JSON.parse(preMap.toString())];
  if(loweringMap)maps.push(loweringMap);
  const originalMap=path.join(native,'evaluator-only',name+'.map');
  if(fs.existsSync(originalMap))maps.push(JSON.parse(fs.readFileSync(originalMap,'utf8')));
  const map=remapping(maps,()=>null);map.mappings=';'.repeat(prefix.split('\n').length-1)+map.mappings;
  const mapTarget=path.join(stage,'evaluator-only',name+'.map');fs.mkdirSync(path.dirname(mapTarget),{recursive:true});
  fs.writeFileSync(mapTarget,JSON.stringify(map));fs.writeFileSync(path.join(stage,'capture',name),output);
  records.push({file:name,inputSha256:sha(original),outputSha256:sha(output),inputBytes:Buffer.byteLength(original),outputBytes:Buffer.byteLength(output),privateFieldsLowered:hasPrivate,
   exportedBindings:exported.size,dynamicImportBridge:hasDynamic,importMetaBridge:hasMeta,
   warningCount:(fs.readFileSync(stderrPath,'utf8').match(/WARNING -/g)||[]).length});
  console.log(JSON.stringify({profile:manifest.profile,completed:records.length,total:inputs.length,file:name}));
 }
 manifest.status='built_pending_runtime';manifest.javascriptFiles=records.length;manifest.javascriptBytes=records.reduce((n,r)=>n+r.outputBytes,0);
 fs.writeFileSync(path.join(stage,'build.json'),JSON.stringify(manifest,null,2));fs.renameSync(stage,destination);
 fs.rmSync(cacheDir,{recursive:true,force:true});
 console.log(JSON.stringify({profile:manifest.profile,status:manifest.status,files:records.length,bytes:manifest.javascriptBytes}));
}catch(error){
 fs.writeFileSync(destination+'-failure.json',JSON.stringify({error:error.message,completedFiles:records.length},null,2));
 fs.rmSync(stage,{recursive:true,force:true});throw error;
}finally{fs.rmSync(work,{recursive:true,force:true})}
