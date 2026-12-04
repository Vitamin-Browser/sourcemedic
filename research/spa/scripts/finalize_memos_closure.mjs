/** Preserve every native legal comment; track this postprocessing separately. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parse} from '@babel/parser';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const dir=path.join(root,'benchmarks/memos-variants/closure-advanced');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'build.json'),'utf8'));
if(manifest.legalPostprocessing)throw Error('Legal postprocessing already recorded');
let added=0;
for(const record of manifest.files){
 const native=fs.readFileSync(path.join(root,'benchmarks/memos-training/capture',record.file),'utf8');
 if(sha(native)!==record.inputSha256)throw Error('Native source changed');
 const out=path.join(dir,'capture',record.file),code=fs.readFileSync(out,'utf8');
 if(sha(code)!==record.outputSha256)throw Error('Compiled output changed');
 const tree=parse(native,{sourceType:'unambiguous'});
 const legal=(tree.comments||[]).filter(c=>c.type==='CommentBlock'&&(c.value.startsWith('!')||/@license|@preserve|@copyright/i.test(c.value)));
 const missing=[...new Set(legal.map(c=>native.slice(c.start,c.end)))].filter(text=>!code.includes(text));
 if(missing.length){
  const banner=missing.join('\n')+'\n',output=banner+code;
  parse(output,{sourceType:'unambiguous'});
  record.compilerOutputSha256=record.outputSha256;record.outputSha256=sha(output);record.outputBytes=Buffer.byteLength(output);
  record.legalCommentsRestored=missing.length;added+=missing.length;
  fs.writeFileSync(out,output);
  const mapPath=path.join(dir,'evaluator-only',record.file+'.map'),map=JSON.parse(fs.readFileSync(mapPath,'utf8'));
  map.mappings=';'.repeat(banner.split('\n').length-1)+map.mappings;fs.writeFileSync(mapPath,JSON.stringify(map));
 }
}
fs.copyFileSync(path.join(root,'benchmarks/training-sources/usememos_memos_a05e7cc30210/LICENSE'),path.join(dir,'capture/LICENSE'));
manifest.javascriptBytes=manifest.files.reduce((n,r)=>n+r.outputBytes,0);
manifest.legalPostprocessing={scriptSha256:sha(fs.readFileSync(new URL(import.meta.url))),commentsRestored:added,
 licenseSha256:sha(fs.readFileSync(path.join(dir,'capture/LICENSE')))};
fs.writeFileSync(path.join(dir,'build.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify({profile:manifest.profile,files:manifest.javascriptFiles,bytes:manifest.javascriptBytes,legalCommentsRestored:added}));
