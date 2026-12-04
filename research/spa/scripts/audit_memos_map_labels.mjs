/** Exact source-map declaration/reference alignment to pinned first-party source.
 * Output remains pending runtime validation and is not an SFT dataset.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import{parse}from'@babel/parser';
import tm from'@babel/traverse';
import{TraceMap,decodedMappings}from'@jridgewell/trace-mapping';
import{memosProfilePaths}from'./memos_profile_paths.mjs';
const traverse=tm.default||tm;
const root=path.resolve(new URL('..',import.meta.url).pathname);
const sourceRoot=path.join(root,'benchmarks/training-sources/usememos_memos_a05e7cc30210/web');
const sourceCatalog=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/training-sources/catalog.json'),'utf8'));
const pinnedSource=sourceCatalog.sources.find(s=>s.repo==='usememos/memos'&&s.commit==='a05e7cc30210d53e2f3ad483ab74736ddc601ee8');
if(!pinnedSource)throw Error('Missing pinned source inventory');
const sourceHashes=new Map(pinnedSource.inventory.map(s=>[s.path,s.sha256]));
const {profile,fixture,auditRun:run}=memosProfilePaths(root);
fs.mkdirSync(run,{recursive:true});
const output=fs.openSync(path.join(run,'labels-pending-runtime.jsonl'),'w');
const summary={stage:'source_map_labels_pending_runtime',training_ready:false,sourceMapsInRecoveryInput:false,
 files:0,generatedBindings:0,firstPartyMappedDeclarations:0,verifiedBindings:0,meaningfulRenames:0,
 sourceHashMismatch:0,originalSources:0,pinnedExternalSourceContent:0,mappingConflicts:0,noMappedReference:0,rejectedFiles:[],chunks:[]};
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const parserOptions={sourceType:'unambiguous',plugins:['typescript','jsx','decorators-legacy','importAttributes']};
function walk(directory){return fs.readdirSync(directory,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(directory,e.name)):[path.join(directory,e.name)])}
function bindings(ast){const scopes=new Map(),result=[],seen=new Set();
 traverse(ast,{enter(p){if(!p.scope||scopes.has(p.scope))return;const id='s'+scopes.size;scopes.set(p.scope,id);
  for(const[name,b]of Object.entries(p.scope.bindings))if(!seen.has(b.identifier.start)){
   seen.add(b.identifier.start);result.push({binding:b,key:id+':'+name});
  }
 }});return result;
}
for(const filename of walk(path.join(fixture,'capture')).filter(p=>/\.(?:m?js)$/.test(p))){
 const relative=path.relative(path.join(fixture,'capture'),filename),mapFile=path.join(fixture,'evaluator-only',relative+'.map');
 if(!fs.existsSync(mapFile))continue;
 try{
  const code=fs.readFileSync(filename,'utf8'),mapBytes=fs.readFileSync(mapFile),map=JSON.parse(mapBytes);
  const trace=new TraceMap(map),mappings=decodedMappings(trace),sourceIndices=new Map();
  const originalSources=new Map();
  for(let i=0;i<map.sources.length;i++){
   const absolute=path.resolve(sourceRoot,'dist',path.dirname(relative),map.sourceRoot||'',map.sources[i]);
   if(!absolute.startsWith(path.join(sourceRoot,'src')+path.sep)||map.sources[i].includes('node_modules'))continue;
   if(!fs.existsSync(absolute)){summary.sourceHashMismatch++;continue;}
   const pinnedBytes=fs.readFileSync(absolute,'utf8');let authored=map.sourcesContent?.[i];
   // sourcesContent is optional in valid source maps. Resolve absent contents
   // only through the pinned acquisition inventory, never an arbitrary path.
   if(typeof authored!=='string'){
    const expected=sourceHashes.get('web/'+path.relative(sourceRoot,absolute));
    if(!expected||sha(pinnedBytes)!==expected){summary.sourceHashMismatch++;continue;}
    authored=pinnedBytes;summary.pinnedExternalSourceContent++;
   }else if(pinnedBytes!==authored){summary.sourceHashMismatch++;continue;}
   const ast=parse(authored,{...parserOptions,plugins:parserOptions.plugins.filter(plugin=>plugin!=='jsx'||/\.[jt]sx$/.test(absolute))}),locations=new Map();
   for(const {binding}of bindings(ast)){
    const identity=path.relative(sourceRoot,absolute)+':'+binding.identifier.start;
    const value={identity,name:binding.identifier.name,source:path.relative(sourceRoot,absolute),sourceSha256:sha(authored)};
    for(const node of[binding.identifier,...binding.referencePaths.map(p=>p.node)])if(node.loc)locations.set(node.loc.start.line+':'+node.loc.start.column,value);
   }
   sourceIndices.set(i,locations);originalSources.set(i,path.relative(sourceRoot,absolute));summary.originalSources++;
  }
  const exact=identifier=>{
   const loc=identifier.loc?.start;if(!loc)return null;
   const segment=mappings[loc.line-1]?.find(s=>s[0]===loc.column);
   if(!segment||segment.length<4||!sourceIndices.has(segment[1]))return null;
   const original=sourceIndices.get(segment[1]).get((segment[2]+1)+':'+segment[3]);
   if(!original)return null;
   if(segment.length>=5&&map.names[segment[4]]!==original.name)return null;
   return original;
  };
  const ast=parse(code,{sourceType:'unambiguous'}),entries=bindings(ast),labels=[];
  summary.files++;summary.generatedBindings+=entries.length;
  for(const {binding,key}of entries){
   const declaration=exact(binding.identifier);if(!declaration)continue;
   summary.firstPartyMappedDeclarations++;
   let matching=0,conflict=false;
   for(const reference of binding.referencePaths){const origin=exact(reference.node);if(!origin)continue;
    if(origin.identity!==declaration.identity){conflict=true;break;}matching++;
   }
   if(conflict){summary.mappingConflicts++;continue;}
   if(binding.referencePaths.length&&!matching){summary.noMappedReference++;continue;}
   labels.push({key,compiledName:binding.identifier.name,authoredName:declaration.name,
    originalBinding:declaration.identity,source:declaration.source,sourceSha256:declaration.sourceSha256,
    mappedReferences:matching,references:binding.referencePaths.length,
    meaningfulRename:declaration.name!==binding.identifier.name&&declaration.name.length>2});
  }
  summary.verifiedBindings+=labels.length;summary.meaningfulRenames+=labels.filter(l=>l.meaningfulRename).length;
  if(labels.length){
   const row={family:'usememos',partition:'train',profile,chunk:relative,codeSha256:sha(code),mapSha256:sha(mapBytes),
    labels,runtimeVerified:false,trainingReady:false,sourceMapAlignment:'Exact declaration coordinate and available reference binding identity; unmapped references remain unverified',
    sourceContentBasis:'Embedded map contents or source bytes checked against pinned acquisition inventory'};
   fs.writeSync(output,JSON.stringify(row)+'\n');
  }
  summary.chunks.push({chunk:relative,bindings:entries.length,labels:labels.length,meaningfulRenames:labels.filter(l=>l.meaningfulRename).length});
  fs.writeFileSync(path.join(run,'summary.json'),JSON.stringify(summary,null,2));
 }catch(error){summary.rejectedFiles.push({chunk:relative,error:String(error.message)});}
}
fs.closeSync(output);
fs.writeFileSync(path.join(run,'summary.json'),JSON.stringify(summary,null,2));
console.log(JSON.stringify({...summary,chunks:undefined},null,2));
