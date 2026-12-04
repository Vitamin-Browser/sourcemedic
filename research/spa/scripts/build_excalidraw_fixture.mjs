/** Full production frontend using the pinned Excalidraw package, not sampled source files. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as esbuild from 'esbuild';
const root = path.resolve(new URL('..', import.meta.url).pathname);
const vendor = path.join(root, 'benchmarks/vendor');
const fixture = path.join(root, 'benchmarks/excalidraw');
fs.mkdirSync(fixture, { recursive: true });
const entry = path.join(fixture, 'entry.jsx');
fs.writeFileSync(entry, `import React from 'react';
import {createRoot} from 'react-dom/client';
import {Excalidraw,serializeAsJSON} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
window.EXCALIDRAW_ASSET_PATH='/excalidraw-assets/';
function Editor(){return React.createElement(Excalidraw,{
  excalidrawAPI(api){window.__spaFixture={
    state(){return {elements:api.getSceneElements().map(e=>({type:e.type,x:e.x,y:e.y,width:e.width,height:e.height,strokeColor:e.strokeColor})),theme:api.getAppState().theme,tool:api.getAppState().activeTool.type}},
    serialize(){return JSON.parse(serializeAsJSON(api.getSceneElements(),api.getAppState(),api.getFiles(),'local'))},
    setTool(type){api.setActiveTool({type})},
  }},
  initialData:{appState:{viewBackgroundColor:'#ffffff',currentItemStrokeColor:'#1e1e1e'}},
})}
createRoot(document.getElementById('editor')).render(React.createElement(Editor));
document.getElementById('preferences').onclick=async()=>{
  const {openPreferences}=await import('./preferences.js'); await openPreferences();
};
`);
fs.writeFileSync(path.join(fixture, 'preferences.js'), `export async function openPreferences(){
 const response=await fetch('/api/preferences');const preferences=await response.json();
 document.getElementById('settings').textContent='Preferences: '+preferences.theme;
 document.getElementById('settings').hidden=false;
}`);
const dist = path.join(fixture, 'capture');
if (fs.existsSync(dist)) fs.rmSync(dist, { recursive: true });
fs.mkdirSync(dist);
const result = await esbuild.build({entryPoints:[entry],outdir:dist,bundle:true,splitting:true,format:'esm',
  minify:true,sourcemap:false,metafile:true,target:'es2022',conditions:['production'],
  alias:{react:path.join(vendor,'node_modules/react'),'react-dom':path.join(vendor,'node_modules/react-dom')},
  nodePaths:[path.join(vendor,'node_modules')],define:{'process.env.NODE_ENV':'"production"'},
  entryNames:'assets/app',chunkNames:'assets/[name]-[hash]',assetNames:'assets/[name]-[hash]',
  loader:{'.woff2':'file','.woff':'file','.ttf':'file','.png':'file','.svg':'file'},logLevel:'silent'});
const packageRoot=path.join(vendor,'node_modules/@excalidraw/excalidraw');
fs.cpSync(path.join(packageRoot,'dist/prod/fonts'),path.join(dist,'excalidraw-assets/fonts'),{recursive:true});
fs.cpSync(path.join(packageRoot,'dist/prod/data'),path.join(dist,'excalidraw-assets/data'),{recursive:true});
for(const name of fs.readdirSync(path.join(packageRoot,'dist/prod'))){
 if(name.endsWith('.js')&&name!=='index.js')fs.copyFileSync(path.join(packageRoot,'dist/prod',name),path.join(dist,'excalidraw-assets',name));
}
fs.writeFileSync(path.join(dist,'index.html'),`<!doctype html><html><head><meta charset="utf-8"><title>Recovery canvas benchmark</title>
<script>window.EXCALIDRAW_ASSET_PATH='/excalidraw-assets/';</script>
<link rel="stylesheet" href="/assets/app.css"><style>html,body{margin:0;width:100%;height:100%}#editor{width:100%;height:calc(100% - 40px)}header{height:40px}#settings{position:absolute;z-index:100;right:10px;top:50px;background:white;padding:10px}</style>
</head><body><header><button id="preferences">Preferences</button></header><main id="editor"></main><aside id="settings" hidden></aside><script type="module" src="/assets/app.js"></script></body></html>`);
const packages=Object.fromEntries(['@excalidraw/excalidraw','react','react-dom'].map(name=>{
 const info=JSON.parse(fs.readFileSync(path.join(vendor,'node_modules',name,'package.json'),'utf8'));
 return[name,{version:info.version,license:info.license,repository:info.repository}];
}));
const sha = value=>crypto.createHash('sha256').update(value).digest('hex');
const javascript=Object.entries(result.metafile.outputs).filter(([filename])=>filename.endsWith('.js'));
const manifest={id:'excalidraw-production-ui',family:'excalidraw',partition:'development',packages,
  representation:'Complete Excalidraw component in an authored production SPA shell; not the hosted collaboration service',
  jsFiles:javascript.length,jsBytes:javascript.reduce((sum,[,info])=>sum+info.bytes,0),
  compiler:{name:'esbuild',version:esbuild.version,minify:true,splitting:true,target:'es2022'},
  packageLockSha256:sha(fs.readFileSync(path.join(vendor,'package-lock.json'))),
  entrySha256:sha(fs.readFileSync(entry)),sourceMapsUsed:false,
  sourceSampling:false,inputs:Object.keys(result.metafile.inputs),
  javascriptSha256:Object.fromEntries(javascript.map(([filename])=>[path.relative(dist,path.resolve(root,filename)),sha(fs.readFileSync(path.resolve(root,filename)))]))};
fs.writeFileSync(path.join(fixture,'fixture.json'),JSON.stringify(manifest,null,2));
console.log(JSON.stringify({id:manifest.id,jsFiles:manifest.jsFiles,jsBytes:manifest.jsBytes,packages},null,2));
