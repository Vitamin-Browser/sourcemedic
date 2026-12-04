/** Restore ESM exports from the compiler-preserved liveness getters.
 * Closure can inline a constant alias into its getter and replace the old alias
 * with null. Exporting that old spelling then exposes the wrong value.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parse} from '@babel/parser';
import tm from '@babel/traverse';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
const traverse=tm.default||tm,root=path.resolve(new URL('..',import.meta.url).pathname);
const dir=path.join(root,'benchmarks/memos-variants/closure-advanced');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'build.json'),'utf8'));
if(manifest.esmExportBridge)throw Error('Export bridge already repaired');
let changes=0,bridges=0;
for(const record of manifest.files){
 const filename=path.join(dir,'capture',record.file),code=fs.readFileSync(filename,'utf8');
 if(sha(code)!==record.outputSha256)throw Error('Unrecorded output mutation');
 const ast=parse(code,{sourceType:'unambiguous'}),exports=ast.program.body.filter(n=>n.type==='ExportNamedDeclaration'&&!n.source);
 const roots=[...new Set(exports.flatMap(n=>n.specifiers.map(s=>s.local.name)))];
 if(!roots.length)continue;
 const helper='__memos_closure_'+sha(record.file).slice(0,12)+'_keep';
 const calls=[];let program;
 traverse(ast,{Program(p){program=p;p.scope.crawl()},CallExpression(p){if(p.node.callee.type==='Identifier'&&p.node.callee.name===helper)calls.push(p)}});
 if(calls.length!==1)throw Error('Ambiguous export marker in '+record.file);
 const getter=calls[0].get('arguments.0');
 if(!getter.isFunctionExpression()||getter.node.params.length||getter.node.body.body.length!==1||getter.node.body.body[0].type!=='ReturnStatement')throw Error('Unsupported export getter');
 const values=getter.node.body.body[0].argument;
 if(values?.type!=='ArrayExpression'||values.elements.length!==roots.length)throw Error('Export marker/order mismatch');
 const replacements=new Map(),declarations=[];
 for(let index=0;index<roots.length;index++){
  const value=values.elements[index];
  if(value?.type==='Identifier'){
   if(!program.scope.hasOwnBinding(value.name))throw Error('Export marker references unavailable binding');
   replacements.set(roots[index],value.name);
  }else if(value&&(['NumericLiteral','StringLiteral','BooleanLiteral','NullLiteral','FunctionExpression','ArrowFunctionExpression'].includes(value.type)
      ||value.type==='UnaryExpression'&&value.operator==='void'&&value.argument.type==='NumericLiteral')){
   const name=helper+'_value_'+index;
   if(program.scope.hasBinding(name))throw Error('Export bridge collision');
   declarations.push('const '+name+'='+code.slice(value.start,value.end)+';');replacements.set(roots[index],name);bridges++;
  }else throw Error('Unsupported export value '+value?.type+' in '+record.file);
 }
 const ms=new MagicString(code);let changed=0;
 for(const statement of exports)for(const spec of statement.specifiers){
  const replacement=replacements.get(spec.local.name);
  if(replacement!==spec.local.name){
   // `export {x}` uses one spelling for both sides; keep its public name explicit.
   const text=spec.local===spec.exported||spec.local.start===spec.exported.start
    ?replacement+' as '+spec.exported.name:replacement;
   ms.overwrite(spec.local.start,spec.local.end,text);changed++;
  }
 }
 if(declarations.length)ms.prependLeft(exports[0].start,declarations.join('\n')+'\n');
 if(changed||declarations.length){
  const output=ms.toString();parse(output,{sourceType:'module'});
  const mapPath=path.join(dir,'evaluator-only',record.file+'.map');
  const map=remapping([JSON.parse(ms.generateMap({source:record.file,includeContent:true,hires:true}).toString()),JSON.parse(fs.readFileSync(mapPath,'utf8'))],()=>null);
  record.preExportBridgeSha256=record.outputSha256;record.outputSha256=sha(output);record.outputBytes=Buffer.byteLength(output);record.exportSpecifierRepairs=changed;
  fs.writeFileSync(filename,output);fs.writeFileSync(mapPath,JSON.stringify(map));changes+=changed;
 }
}
manifest.esmExportBridge={scriptSha256:sha(fs.readFileSync(new URL(import.meta.url))),specifierRepairs:changes,valueBridges:bridges,
 reason:'Export actual values/bindings retained in liveness getters, rather than aliases Closure optimized to null'};
manifest.javascriptBytes=manifest.files.reduce((n,r)=>n+r.outputBytes,0);manifest.runtimeVerified=false;manifest.status='built_pending_runtime';
fs.writeFileSync(path.join(dir,'build.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify({profile:manifest.profile,specifierRepairs:changes,valueBridges:bridges,bytes:manifest.javascriptBytes}));
