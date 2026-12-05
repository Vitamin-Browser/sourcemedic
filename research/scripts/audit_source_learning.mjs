/** Offline diagnostics, never official scores. Writes private artifacts; no model calls. */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {transformSync} from 'esbuild';
import {grade, execute} from '../benchmarks/oss_source/callable.mjs';

const traverse=traverseModule.default||traverseModule;
const root=path.resolve(fileURLToPath(new URL('../../',import.meta.url)));
const options=Object.fromEntries(process.argv.slice(2).reduce((pairs,value,index,all)=>{
  if(index%2===0)pairs.push([value.replace(/^--/,''),all[index+1]]);return pairs;
},[]));
for(const name of ['benchmark','comparison','dataset','output'])if(!options[name])throw Error(`Missing --${name}`);
const readRows=async file=>(await fs.readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const fingerprints={};
async function rows(file){fingerprints[path.relative(root,path.resolve(file))]=hash(await fs.readFile(file));return readRows(file)}
const cases=(await rows(path.join(options.benchmark,'cases.jsonl'))).filter(row=>row.split==='dev');
const report={purpose:'Offline diagnostic counterfactuals, not replacement benchmark scores',
  split:'dev',node:process.version,modelCalls:0,heldoutResponsesRead:false};
const details={identity:[],counterfactuals:[],trainingContext:[]};

// Every qualified input already implements the behavior being graded. This
// control asks whether unchanged compiled code earns the same safety score.
for(const row of cases){
  const source=row.user.compiled_units[0].code;
  let result;
  for(const candidateSource of [source,`const ${source};`,`const __audit_identity = ${source};`]){
    result=grade({unit_kind:'function',language:row.oracle.language,path:'recovered/unit.js',
      suggested_name:null,source:candidateSource},row.oracle);
    if(result.behaviorPassed)break;
  }
  details.identity.push({id:row.id,family:row.family,...result});
}
report.identity={cases:cases.length,behaviorPassed:details.identity.filter(r=>r.behaviorPassed).length,
  interpretation:'Behavior safety is necessary but does not measure source restoration gain.'};
const firstArgument=cases.map(row=>({id:row.id,family:row.family,...grade({unit_kind:'function',
  language:row.oracle.language,path:'control.js',suggested_name:null,source:'(a,b,c,d)=>a'},row.oracle)}));
details.firstArgumentControl=firstArgument;
report.firstArgumentControl={cases:cases.length,behaviorPassed:firstArgument.filter(r=>r.behaviorPassed).length,
  ids:firstArgument.filter(r=>r.behaviorPassed).map(r=>r.id),
  interpretation:'A return-first-argument stub can expose probes that never exercise the transformation; inspect each passing case.'};

// A diagnostic alternative accepts ordinary exports and local helper functions.
// Entry selection uses the model's declared name, never the oracle's name.
function gradeModule(candidate,oracle){
  const ast=parse(candidate.source,{sourceType:'module',plugins:['typescript','jsx']});
  if(ast.program.body.some(n=>['ImportDeclaration','ExportAllDeclaration'].includes(n.type)))throw Error('imports_outside_diagnostic');
  const name=candidate.suggested_name;
  if(typeof name!=='string'||!/^[$A-Z_a-z][$\w]*$/.test(name))throw Error('no_declared_entry');
  const body=transformSync(candidate.source,{loader:candidate.language,format:'cjs',target:'es2022',legalComments:'none'}).code;
  const code=body+`\nmodule.exports=function sourceUnit(...args){try{return {ok:true,value:${name}(...args)}}catch(e){return {ok:false,error:String(e.name)}}};`;
  const result=execute(code,oracle.probes);
  return {behaviorPassed:result.ok&&result._sig===oracle.signature,runtimeExcluded:!result.ok};
}
for(const model of ['base','source-v2']){
  const directory=path.join(options.comparison,model);
  const responses=new Map((await rows(path.join(directory,'responses.jsonl'))).map(r=>[r.id,r]));
  const results=new Map((await rows(path.join(directory,'results.jsonl'))).map(r=>[r.id,r]));
  for(const row of cases){
    const result=results.get(row.id),response=responses.get(row.id);
    if(result.grade?.behaviorPassed)continue;
    const entry={id:row.id,model,officialGrade:result.grade,tokens:response.tokens};
    try{
      const candidate=JSON.parse(response.raw);
      entry.framing='single_json_object';
      try{entry.moduleDiagnostic=gradeModule(candidate,row.oracle)}catch(error){entry.moduleDiagnostic={error:error.message}}
    }catch{
      // Deterministic framing diagnostic: first complete JSON object starting
      // at offset zero, not a search for a candidate that passes the oracle.
      let end=0,depth=0,quoted=false,escaped=false;
      const raw=response.raw.trim();
      if(raw.startsWith('{'))for(let i=0;i<raw.length;i++){
        const c=raw[i];
        if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue}
        if(c==='"')quoted=true;
        else if(c==='{')depth++;
        else if(c==='}'&&--depth===0){end=i+1;break}
      }
      entry.framing=end?'trailing_content_after_first_json':'no_complete_leading_json';
      if(end){
        const candidate=JSON.parse(raw.slice(0,end));
        entry.firstObjectDiagnostic=grade(candidate,row.oracle);
      }
    }
    details.counterfactuals.push(entry);
  }
}
report.failureDiagnostics=details.counterfactuals;

// Free runtime identifiers are an indicator of missing lexical context, not a
// proof that a dependency is impossible to infer. Never inspect gold to decide
// which bindings count. Parse each carrier as a program or expression, then
// supply all co-provided carriers and import declarations in one lexical scope.
const globals=new Set([...Object.getOwnPropertyNames(globalThis),
  'window','document','navigator','location','history','localStorage','sessionStorage',
  'self','global','globalThis','console','fetch','Request','Response','Headers',
  'URL','URLSearchParams','HTMLElement','Element','Node','Event','CustomEvent','MouseEvent',
  'KeyboardEvent','MutationObserver','ResizeObserver','IntersectionObserver','DOMParser',
  'File','FileReader','Blob','FormData','WebSocket','Worker','Image','Audio',
  'requestAnimationFrame','cancelAnimationFrame','setTimeout','clearTimeout','setInterval','clearInterval',
  'atob','btoa','performance','crypto','queueMicrotask','structuredClone','undefined',
  'module','exports','require','__dirname','__filename']);
const train=await rows(path.join(options.dataset,'train.jsonl'));
const composition={apps:new Set(),tasks:{},profiles:{},roles:{}};
function increment(object,key){object[key]=(object[key]||0)+1}
for(const row of train){
  const user=JSON.parse(row.messages.find(m=>m.role==='user').content);
  composition.apps.add(row.family);increment(composition.tasks,user.unit_kind);
  increment(composition.profiles,row.provenance.compiler_profile||row.provenance.profile||'unspecified');
  increment(composition.roles,row.learning_role||'source');
  if(row.source_kind!=='oss-authored-source-reconstruction-v1'||row.learning_role==='verified_repair')continue;
  const diagnostic={id:row.id,family:row.family,task:user.unit_kind,profile:row.provenance.compiler_profile,
    contextKind:user.context_kind,imports:user.public_imports.length};
  try{
    const fragments=user.compiled_units.map(({code},index)=>{
      try{parse(code,{sourceType:'unambiguous'});return code}
      catch{return `const __audit_carrier_${index}=(${code});`}
    });
    const ast=parse([...user.public_imports,...fragments].join('\n;\n'),{sourceType:'unambiguous',allowReturnOutsideFunction:true});
    const free=new Set();
    traverse(ast,{ReferencedIdentifier(p){if(!p.scope.hasBinding(p.node.name,true)&&!globals.has(p.node.name))free.add(p.node.name)}});
    diagnostic.missingRuntimeBindings=[...free].sort();
  }catch(error){diagnostic.parseError=error.message}
  details.trainingContext.push(diagnostic);
}
report.trainingComposition={rows:train.length,apps:composition.apps.size,...Object.fromEntries(
  ['tasks','profiles','roles'].map(k=>[k,composition[k]]))};
report.context={method:'Static referenced identifiers after supplying all carriers/imports, excluding JS/Node/browser globals; diagnostic, not semantic proof',
  groups:[]};
for(const profile of [...new Set(details.trainingContext.map(r=>r.profile))]){
  for(const task of ['function','module']){
    const selected=details.trainingContext.filter(r=>r.profile===profile&&r.task===task);
    report.context.groups.push({profile,task,rows:selected.length,parsed:selected.filter(r=>!r.parseError).length,
      withMissingBindings:selected.filter(r=>r.missingRuntimeBindings?.length).length,
      noPublicImports:selected.filter(r=>!r.imports).length});
  }
}
const files=['research/scripts/audit_source_learning.mjs','research/benchmarks/oss_source/callable.mjs',
  'service/src/runtime_parity_verifier.mjs','service/src/isolated_execution.mjs','service/src/isolated_execution_worker.mjs',
  'research/package-lock.json','service/package-lock.json'];
for(const file of files)fingerprints[file]=hash(await fs.readFile(path.join(root,file)));
report.fingerprints=fingerprints;
await fs.mkdir(options.output,{recursive:true});
await fs.writeFile(path.join(options.output,'summary.json'),JSON.stringify(report,null,2)+'\n');
await fs.writeFile(path.join(options.output,'private-details.json'),JSON.stringify(details,null,2)+'\n');
console.log(JSON.stringify({output:options.output,identity:report.identity,context:report.context,trainingComposition:report.trainingComposition},null,2));
