/** Feature task uses the browser and recovered project only, never authored Search source. */
import fs from'node:fs';
import path from'node:path';
import assert from'node:assert/strict';
import{runSpaJourney}from'../src/spa_journey_verifier.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname),run=path.join(root,'runs/memos-feature');
fs.mkdirSync(run,{recursive:true});
const base=JSON.parse(fs.readFileSync(path.join(root,'benchmarks/memos-training/journey.json'),'utf8'));
const open=[{action:'click',selector:'aside a:has-text("Search"),aside button:has-text("Search")'},
 {action:'wait_selector',selector:'[role="dialog"] input,[role="dialog"] textarea'}];
const mode=`document.querySelector('[role=dialog] button[aria-pressed=true]')?.textContent.trim()`;
const reload=[{action:'press',key:'Escape'},{action:'reload'},
 {action:'wait_selector',selector:'.memo-editor-root[contenteditable="true"]'},...open];
reload.splice(1,0,{action:'wait_expression',expression:'!document.querySelector("[role=dialog]")'},
 {action:'evaluate',expression:'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'});
const nativeStress=process.argv.includes('--native-stress');
const journey={startPath:base.startPath,steps:[...base.steps.slice(0,base.steps.findIndex(s=>s.name==='signed-in')+1),
 ...open,{action:'snapshot',name:'default-text',expression:mode,expected:'Text'},
 {action:'click',selector:'[role="dialog"] button:has-text("Expression")'},
 {action:'snapshot',name:'expression-selected',expression:mode,expected:'Expression'},
 ...reload,{action:'snapshot',name:'search-syntax-persisted',expression:mode,expected:nativeStress?'Text':'Expression'},
 {action:'click',selector:'[role="dialog"] button:has-text("Text")'},
 {action:'snapshot',name:'text-selected',expression:mode,expected:'Text'},
 ...reload,{action:'snapshot',name:'text-selected-and-persisted',expression:mode,expected:'Text'},
 {action:'evaluate',expression:`localStorage.setItem('memos.search-syntax','invalid-mode')`},
 ...reload,{action:'snapshot',name:'malformed-preference-fallback',expression:mode,expected:'Text'},
]};
const original=process.argv.includes('--original');
const site=path.join(root,original||nativeStress?'benchmarks/memos-training/capture':'runs/memos-workspace/dist');
const result=runSpaJourney(site,journey,{backendBinary:path.join(root,'runs/memos-backend/output/memos'),
 protocolDecoder:path.join(root,'benchmarks/memos-training/evaluator-only/protocol.mjs')});
const labelIndex=process.argv.indexOf('--label'),label=labelIndex<0?'':process.argv[labelIndex+1];
if(label&&!/^[a-z0-9-]+$/.test(label))throw Error('Invalid run label');
const filename=original?'original-negative-control':nativeStress?'native-reload-stress':'recovered-feature';
fs.writeFileSync(path.join(run,filename+(label?'-'+label:'')+'.json'),JSON.stringify(result,null,2));
if(original){assert.equal(result.ok,false,'Feature already exists; choose a different feature task');
 assert.match(result.error,/search-syntax-persisted/,'Original must fail specifically on the missing feature');
 console.log('Confirmed native app lacks persistent search syntax; feature test fails at the intended checkpoint.');
}else{
 assert.equal(result.ok,true,JSON.stringify({error:result.error,errors:result.errors,requestFailures:result.requestFailures}));
 console.log(nativeStress?'PASS original app repeated-reload control.':'PASS remembered search syntax, subsequent updates, default, and malformed preference fallback in a real browser.');
}
