import fs from 'node:fs';
import path from 'node:path';
import {parse} from '@babel/parser';
import {protectedRenameBindings} from '../src/rename_hazards.mjs';
import {extractJsBindings} from '../src/ast_rename_engine.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const previous=JSON.parse(fs.readFileSync(path.join(root,'runs/excalidraw-original.json'),'utf8'));
const selected=Object.entries(previous.loadedJavaScript || {}).sort((a,b)=>b[1]-a[1]).slice(0,3);
const report={scope:'Three largest chunks exercised by the development journey; not whole-app recovery coverage',chunks:[]};
for(const[relative,bytes]of selected){
 const source=fs.readFileSync(path.join(root,'benchmarks/excalidraw/capture',relative),'utf8');
 const ast=parse(source,{sourceType:'unambiguous'});
 const protectedBindings=protectedRenameBindings(ast);
 const extracted=extractJsBindings(source);
 const item={path:relative,bytes,sourceReflection:protectedBindings.sourceSensitive,
   nameReflection:protectedBindings.nameSensitive,protectedBindings:protectedBindings.size,
   extractedBindings:extracted.bindings?.length || 0,properties:extracted.mangled_props?.length || 0,
   error:extracted.error || null};
 report.chunks.push(item);console.log(JSON.stringify(item));
 fs.writeFileSync(path.join(root,'runs/excalidraw-symbol-audit.json'),JSON.stringify(report,null,2));
}
