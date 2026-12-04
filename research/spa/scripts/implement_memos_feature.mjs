/** Implements the frozen feature using the recovered component, without gold source. */
import fs from'node:fs';
import path from'node:path';
import crypto from'node:crypto';
import{addWorkspaceSourceModule,buildSpaWorkspace}from'../src/spa_workspace.mjs';
const root=path.resolve(new URL('..',import.meta.url).pathname),project=path.join(root,'runs/memos-workspace');
const filename=path.join(project,'src/components/memo-search-dialog.js');
let code=fs.readFileSync(filename,'utf8');const before=code;
const changes=[
 ['(0, Q.useState)(`text`)','(0, Q.useState)(readSearchSyntax)'],
 ['setMode(e.mode);','setMode(e.query.trim() ? e.mode : readSearchSyntax());'],
 ['return t && setMode(t);','if (t) { writeSearchSyntax(t); setMode(t); }'],
];
for(const[from,to]of changes){if(code.split(from).length!==2)throw Error('Recovered feature site missing/ambiguous: '+from);code=code.replace(from,to)}
code='import {readSearchSyntax, writeSearchSyntax} from "../features/search-syntax.js";\n'+code;
const helper=`const STORAGE_KEY = 'memos.search-syntax';
/** Device preference for a new empty search; active queries retain their syntax. */
export function readSearchSyntax() {
  try { return globalThis.localStorage.getItem(STORAGE_KEY) === 'cel' ? 'cel' : 'text'; }
  catch { return 'text'; }
}
export function writeSearchSyntax(mode) {
  if (mode !== 'text' && mode !== 'cel') return;
  try { globalThis.localStorage.setItem(STORAGE_KEY, mode); } catch {}
}
`;
addWorkspaceSourceModule(project,{source:'src/features/search-syntax.js',output:'assets/recovered-search-syntax.js',code:helper});
fs.writeFileSync(filename,code);buildSpaWorkspace(project);
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
fs.writeFileSync(path.join(root,'runs/memos-feature/implementation.json'),JSON.stringify({task:'remember-search-syntax',
 inputs:['recovered component','observed native UI'],authoredSearchSourceUsed:false,sourceMapsUsed:false,
 componentBeforeSha256:sha(before),componentAfterSha256:sha(code),changes:changes.map(([from,to])=>({from,to})),
 featureModule:'src/features/search-syntax.js',helperSha256:sha(helper),existingQuerySyntaxPreserved:true},null,2));
console.log('Implemented persistent search syntax in the recovered component and a normal editable feature module.');
