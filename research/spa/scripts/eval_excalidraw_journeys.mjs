import fs from 'node:fs';
import path from 'node:path';
import {exportSpaWorkspace,buildSpaWorkspace} from '../src/spa_workspace.mjs';
import {runSpaJourney,compareSpaJourneys} from '../src/spa_journey_verifier.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const fixture=path.join(root,'benchmarks/excalidraw');
const project=path.join(root,'runs/excalidraw-workspace');
if(!fs.existsSync(path.join(project,'recovery.json')))exportSpaWorkspace({captureDir:path.join(fixture,'capture'),projectDir:project});
buildSpaWorkspace(project);
const journey={httpFixtures:[{path:'/api/preferences',method:'GET',json:{theme:'light'}}],steps:[
  {action:'wait_selector',selector:'.excalidraw'},
  {action:'wait_expression',expression:'Boolean(window.__spaFixture)'},
  {action:'snapshot',name:'initial',expression:'window.__spaFixture.state()',expected:{elements:[],theme:'light',tool:'selection'}},
  {action:'evaluate',expression:'window.__spaFixture.setTool("rectangle")'},
  {action:'drag',from:[300,300],to:[500,430]},
  {action:'wait_expression',expression:'window.__spaFixture.state().elements.length===1'},
  {action:'snapshot',name:'rectangle',expression:'window.__spaFixture.state()'},
  {action:'press',key:'Control+z'},
  {action:'wait_expression',expression:'window.__spaFixture.state().elements.length===0'},
  {action:'snapshot',name:'undo',expression:'window.__spaFixture.state()'},
  {action:'press',key:'Control+Shift+z'},
  {action:'wait_expression',expression:'window.__spaFixture.state().elements.length===1'},
  {action:'snapshot',name:'redo',expression:'window.__spaFixture.state()'},
  {action:'click',selector:'#preferences'},
  {action:'wait_expression',expression:'document.getElementById("settings").textContent==="Preferences: light"'},
  {action:'snapshot',name:'lazy-preferences',expression:'document.getElementById("settings").textContent',expected:'Preferences: light'},
  {action:'snapshot',name:'saved-scene',expression:'({type:window.__spaFixture.serialize().type,elements:window.__spaFixture.state().elements})'},
]};
fs.writeFileSync(path.join(fixture,'journey.json'),JSON.stringify(journey,null,2));
console.log('Exercising complete original SPA in isolated Chromium.');
const reference=runSpaJourney(path.join(fixture,'capture'),journey);
fs.writeFileSync(path.join(root,'runs/excalidraw-original.json'),JSON.stringify(reference,null,2));
if(!reference.ok)throw new Error('Original app journey failed: '+JSON.stringify(reference).slice(0,1200));
console.log('Exercising rebuilt source workspace in isolated Chromium.');
const candidate=runSpaJourney(path.join(project,'dist'),journey);
const result=compareSpaJourneys(reference,candidate);
const manifest=JSON.parse(fs.readFileSync(path.join(project,'recovery.json'),'utf8'));
result.recoveryPasses=manifest.files.flatMap(file=>(file.recoveryPasses||[]).map(pass=>({file:file.output,...pass})));
fs.writeFileSync(path.join(root,'runs/excalidraw-comparison.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify({status:result.status,observations:reference.observations.length,
  loadedJsFiles:Object.keys(reference.loadedJavaScript || {}).length,
  loadedJsBytes:Object.values(reference.loadedJavaScript || {}).reduce((a,b)=>a+b,0),
  sameApiRequests:result.sameApiRequests,sameObservations:result.sameObservations,
  sourceRecovery:result.recoveryPasses.length?'Recovery passes applied; see per-chunk evidence, not a whole-app semantic quality certificate':'Runtime-preserving packaging baseline; model semantic recovery not yet applied'},null,2));
if(result.status!=='passed')process.exitCode=1;
