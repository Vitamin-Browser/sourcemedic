/** Collect actual parsed legal comments; never execute captured JavaScript. */
import fs from'node:fs';
import path from'node:path';
import{parse}from'@babel/parser';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const directory=path.join(root,'spa/benchmarks/memos-training/capture');
const notices=new Map();
function walk(dir){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
 const name=path.join(dir,entry.name);
 if(entry.isDirectory())walk(name);
 else if(/\.m?js$/.test(name)){
  const code=fs.readFileSync(name,'utf8'),ast=parse(code,{sourceType:'unambiguous'});
  for(const comment of ast.comments||[])if(comment.type==='CommentBlock'&&(comment.value.startsWith('!')||/@license|@preserve|@copyright/i.test(comment.value))){
   const text=code.slice(comment.start,comment.end);if(!notices.has(text))notices.set(text,[]);notices.get(text).push(path.relative(directory,name));
  }
 }
}}
walk(directory);
process.stdout.write(JSON.stringify([...notices].map(([text,files])=>({text,files}))));
