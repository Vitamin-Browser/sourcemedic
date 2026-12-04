import fs from 'node:fs';
import path from 'node:path';
import {runSpaJourney} from '../src/spa_journey_verifier.mjs';
import {compareMemosJourneys} from '../src/memos_journey_comparator.mjs';
import {exportSpaWorkspace,buildSpaWorkspace} from '../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname);
const fixture=path.join(root,'benchmarks/memos-training'),run=path.join(root,'runs/memos-journeys');
fs.mkdirSync(run,{recursive:true});
const backendBinary=path.join(root,'runs/memos-backend/output/memos');
const protocolDecoder=path.join(fixture,'evaluator-only/protocol.mjs');
const deadline=Date.now()+600000;
while(true){
 if(Date.now()>deadline)throw Error('Backend build did not finish in time');
 const status=JSON.parse(fs.readFileSync(path.join(root,'runs/memos-backend/status.json'),'utf8'));
 if(status.phase==='complete'&&fs.existsSync(backendBinary))break;
 if(status.phase==='failed')throw Error('Backend build failed: '+status.error);
 await new Promise(resolve=>setTimeout(resolve,3000));
}
const project=path.join(root,'runs/memos-workspace');
if(!fs.existsSync(path.join(project,'recovery.json')))exportSpaWorkspace({captureDir:path.join(fixture,'capture'),projectDir:project});
buildSpaWorkspace(project);
const note='Recovered project first note #recovery';
const edited='Recovered project edited note #recovery';
const serverState=`async()=>{const token=localStorage.getItem('memos_access_token');const response=await fetch('/api/memos?pageSize=200',{headers:token?{authorization:'Bearer '+token}:{}});if(!response.ok)throw Error('Memo API status '+response.status);const data=await response.json();return (data.memos||[]).map(m=>({content:m.content})).sort((a,b)=>a.content.localeCompare(b.content))}`;
const journey={startPath:'/auth/signup',steps:[
 {action:'wait_selector',selector:'input[autocomplete="username"]'},
 {action:'snapshot',name:'signup',expression:'({username:!!document.querySelector("input[autocomplete=username]"),password:!!document.querySelector("input[type=password]")})',expected:{username:true,password:true}},
 {action:'fill',selector:'input[autocomplete="username"]',value:'recoveryuser'},
 {action:'fill',selector:'input[type="password"]',value:'recovery-suite-Password-1'},
 {action:'click',selector:'button[type="submit"]'},
 {action:'wait_selector',selector:'.memo-editor-root[contenteditable="true"]'},
 {action:'dismiss_dialog'},
 {action:'snapshot',name:'signed-in',expression:'({editor:!!document.querySelector(".memo-editor-root[contenteditable=true]"),account:!!document.querySelector("aside footer button[aria-label^=Account]")})',expected:{editor:true,account:true}},
 {action:'fill',selector:'.memo-editor-root[contenteditable="true"]',value:note},
 {action:'click',role:'button',name:'Save'},
 {action:'wait_expression',expression:`[...document.querySelectorAll('article')].some(a=>a.textContent.includes(${JSON.stringify(note)}))`},
 {action:'wait_expression',expression:`document.querySelector('.memo-editor-root[contenteditable="true"]').textContent.trim()===''`},
 {action:'wait_expression',expression:`Object.keys(localStorage).filter(k=>k.startsWith('recoveryuser-')).every(k=>{try{const v=JSON.parse(localStorage.getItem(k));return v?.kind!=='memos.editor-cache'||!v.content?.trim()}catch{return true}})`},
 {action:'wait_expression',expression:`async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('memos-offline');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});try{return await new Promise((resolve,reject)=>{const r=db.transaction('outbox').objectStore('outbox').getAll();r.onsuccess=()=>resolve(r.result.length===0);r.onerror=()=>reject(r.error)})}finally{db.close()}}`},
 {action:'snapshot',name:'created-note',expression:`(${serverState})()`,expected:[{content:note+'\n'}]},
 {action:'reload'},
 {action:'wait_selector',selector:'.memo-editor-root[contenteditable="true"]'},
 {action:'wait_expression',expression:`[...document.querySelectorAll('article')].some(a=>a.textContent.includes(${JSON.stringify(note)}))`},
 {action:'snapshot',name:'persisted-after-reload',expression:`(${serverState})()`,expected:[{content:note+'\n'}]},
 {action:'wait_selector',selector:'article button[aria-label="More"]'},
 {action:'click',selector:'article button[aria-label="More"]'},
 {action:'click',role:'menuitem',name:'Edit'},
 {action:'wait_selector',selector:'article .memo-editor-root[contenteditable="true"]'},
 {action:'fill',selector:'article .memo-editor-root[contenteditable="true"]',value:edited},
 {action:'click',selector:'article button:has-text("Update")'},
 {action:'wait_expression',expression:`![...document.querySelectorAll('article .memo-editor-root[contenteditable="true"]')].length`},
 {action:'wait_expression',expression:`async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('memos-offline');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});try{return await new Promise((resolve,reject)=>{const r=db.transaction('outbox').objectStore('outbox').getAll();r.onsuccess=()=>resolve(r.result.length===0);r.onerror=()=>reject(r.error)})}finally{db.close()}}`},
 {action:'snapshot',name:'edited-note',expression:`(${serverState})()`,expected:[{content:edited+'\n'}]},
 {action:'click',selector:'aside a:has-text("Search"),aside button:has-text("Search")'},
 {action:'wait_selector',selector:'[role="dialog"] input'},
 {action:'snapshot',name:'search-open',expression:'!!document.querySelector("[role=dialog] input")',expected:true},
 {action:'inspect',name:'search-controls',expression:'({fields:[...document.querySelectorAll("[role=dialog] input")].map(e=>({type:e.type,placeholder:e.placeholder,label:e.getAttribute("aria-label")})),text:document.querySelector("[role=dialog]")?.innerText,buttons:[...document.querySelectorAll("[role=dialog] button")].map(e=>({label:e.getAttribute("aria-label")||e.textContent,role:e.getAttribute("role"),selected:e.getAttribute("aria-selected"),pressed:e.getAttribute("aria-pressed")}))})'},
 {action:'fill',selector:'[role="dialog"] input',value:'no-matches-20261204'},
 {action:'press',key:'Enter'},
 {action:'wait_expression',expression:`location.search.includes('no-matches-20261204')`},
 {action:'wait_expression',expression:`document.querySelectorAll('article').length===0`},
 {action:'snapshot',name:'search-no-match',expression:`document.querySelectorAll('article').length`,expected:0},
 {action:'click',selector:'aside a:has-text("Search"),aside button:has-text("Search")'},
 {action:'wait_selector',selector:'[role="dialog"] input'},
 {action:'fill',selector:'[role="dialog"] input',value:'edited'},
 {action:'press',key:'Enter'},
 {action:'wait_expression',expression:`location.search.includes('edited')`},
 {action:'wait_expression',expression:`[...document.querySelectorAll('article')].some(a=>a.textContent.includes(${JSON.stringify(edited)}))`},
 {action:'snapshot',name:'search-result',expression:`[...document.querySelectorAll('article')].some(a=>a.textContent.includes(${JSON.stringify(edited)}))`,expected:true},
 {action:'click',selector:'aside a:has-text("Calendar"),aside button:has-text("Calendar")'},
 {action:'wait_expression',expression:`location.pathname.startsWith('/calendar')`},
 {action:'snapshot',name:'calendar-navigation',expression:`location.pathname.startsWith('/calendar')`,expected:true},
 {action:'goto',path:'/'},
 {action:'wait_selector',selector:'aside footer button[aria-label^="Account"]'},
 {action:'click',selector:'aside footer button[aria-label^="Account"]'},
 {action:'click',selector:'[role="menuitem"]:has-text("Sign out"),button:has-text("Sign out")'},
 {action:'wait_selector',selector:'input[autocomplete="username"]'},
 {action:'snapshot',name:'signed-out',expression:'({username:!!document.querySelector("input[autocomplete=username]"),editor:!!document.querySelector(".memo-editor-root[contenteditable=true]")})',expected:{username:true,editor:false}},
 {action:'fill',selector:'input[autocomplete="username"]',value:'recoveryuser'},
 {action:'fill',selector:'input[type="password"]',value:'recovery-suite-Password-1'},
 {action:'click',selector:'button[type="submit"]'},
 {action:'wait_selector',selector:'.memo-editor-root[contenteditable="true"]'},
 {action:'wait_expression',expression:`[...document.querySelectorAll('article')].some(a=>a.textContent.includes(${JSON.stringify(edited)}))`},
 {action:'snapshot',name:'persisted-after-new-session',expression:`(${serverState})()`,expected:[{content:edited+'\n'}]},
]};
fs.writeFileSync(path.join(fixture,'journey.json'),JSON.stringify(journey,null,2));
console.log('Exercising original native Memos frontend against a fresh real backend.');
const original=runSpaJourney(path.join(fixture,'capture'),journey,{backendBinary,protocolDecoder});
fs.writeFileSync(path.join(run,'original.json'),JSON.stringify(original,null,2));
if(!original.ok)throw Error('Original Memos journey failed: '+JSON.stringify(original).slice(0,2000));
console.log('Exercising recovered workspace against another fresh real backend.');
const candidate=runSpaJourney(path.join(project,'dist'),journey,{backendBinary,protocolDecoder});
fs.writeFileSync(path.join(run,'candidate.json'),JSON.stringify(candidate,null,2));
const comparison=compareMemosJourneys(original,candidate);
fs.writeFileSync(path.join(run,'comparison.json'),JSON.stringify(comparison,null,2));
console.log(JSON.stringify({status:comparison.status,observations:original.observations.length,
 sameApiContracts:comparison.sameApiContracts,sameObservations:comparison.sameObservations,
 loadedJavaScript:Object.keys(original.loadedJavaScript||{}).length,sourceRecovery:'Packaging baseline; model names not yet applied'},null,2));
if(comparison.status!=='passed')process.exitCode=1;
