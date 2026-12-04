/** Evaluator-only decoder for the public protobuf API. Never a recovery input. */
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const web=path.join(root,'benchmarks/training-sources/usememos_memos_a05e7cc30210/web');
const oracle=path.join(root,'benchmarks/memos-training/evaluator-only');
const imports=[['auth','AuthService'],['user','UserService'],['memo','MemoService'],['instance','InstanceService'],
 ['space','SpaceService'],['attachment','AttachmentService'],['idp','IdentityProviderService'],['ai','AIService']];
const entry=path.join(oracle,'protocol-entry.mjs');
fs.writeFileSync(entry,`import {fromBinary,toJson} from '@bufbuild/protobuf';\n`+
 imports.map(([file,name])=>`import {${name}} from ${JSON.stringify(path.join(web,'src/types/proto/api',file+'_service_pb.ts'))};`).join('\n')+`
const services=[${imports.map(([,name])=>name).join(',')}];
export function decodeRequest(path,bytes,contentType){
 if(!bytes.length)return null;
 if(contentType.includes('application/json'))return JSON.parse(Buffer.from(bytes).toString('utf8'));
 const match=/^\\/(memos\\.api\\.[^/]+)\\/([^/?]+)/.exec(path);
 if(!match)return {binarySha256:null,opaqueBase64:Buffer.from(bytes).toString('base64')};
 const service=services.find(s=>s.typeName===match[1]);
 const method=service?.methods.find(m=>m.name===match[2]);
 if(!method)throw Error('Missing evaluator API descriptor: '+path);
 return toJson(method.input,fromBinary(method.input,bytes));
}
`);
await esbuild.build({entryPoints:[entry],outfile:path.join(oracle,'protocol.mjs'),bundle:true,format:'esm',platform:'node',
 nodePaths:[path.join(web,'node_modules')],logLevel:'silent'});
fs.rmSync(entry);
console.log('Built evaluator-only API decoder.');
