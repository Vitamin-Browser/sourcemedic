import assert from'node:assert/strict';
import fs from'node:fs';
import os from'node:os';
import path from'node:path';
import{spawnSync}from'node:child_process';
import{exportSpaWorkspace,buildSpaWorkspace,extractChunkInitializer,addWorkspaceSourceModule}from'../src/spa_workspace.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'spa-initializer-'));
try{
 const capture=path.join(root,'capture'),project=path.join(root,'project');fs.mkdirSync(capture);
 const code='const context=7;const component=(value)=>context+value;export const result=component(2);';
 fs.writeFileSync(path.join(capture,'app.js'),code);
 exportSpaWorkspace({captureDir:capture,projectDir:project});
 extractChunkInitializer(project,'app.js','component','src/components/component.js');buildSpaWorkspace(project);
 assert.equal(fs.readFileSync(path.join(project,'dist/app.js'),'utf8'),code,'Unedited extraction is byte-identical');
 addWorkspaceSourceModule(project,{source:'src/features/extra.js',output:'features/extra.js',code:'export function extra(value){return value*3}'});
 fs.writeFileSync(path.join(project,'src/components/component.js'),'import {extra} from "../features/extra.js";export default value=>context+extra(value);');
 buildSpaWorkspace(project);
 const result=spawnSync(process.execPath,['--input-type=module','-e',`import(${JSON.stringify('file://'+path.join(project,'dist/app.js'))}).then(m=>console.log(m.result))`],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),'13');
 fs.appendFileSync(path.join(project,'src/components/component.js'),'throw Error("must not execute")');
 assert.throws(()=>buildSpaWorkspace(project),/invalid_initializer_fragment/);
 console.log('PASS byte-faithful component extraction, captured context, source-relative feature imports and non-executing builder');
}finally{fs.rmSync(root,{recursive:true,force:true})}
