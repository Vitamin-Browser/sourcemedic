import fs from 'node:fs';
import {resolvePrompt} from '/home/werg/sourcemedic/research/benchmarks/source_project/resolve_prompt.mjs';
const L = '/home/werg/sourcemedic/.local/';
const read = d => fs.readFileSync(L + d + '/cases.jsonl', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const parent = new Map(read('oss-stress-dev-v6').map(c => [c.id, c]));
const twins = read('oss-stress-dev-v6-sr');
let same = 0, applied = 0, notApplied = 0;
for (const t of twins) {
  const p = parent.get(t.id.replace(/-sr1$/, ''));
  const out = resolvePrompt(p.user.linked);
  if (out.applied) applied++; else notApplied++;
  if (JSON.stringify(out.user) === JSON.stringify(t.user.linked)) same++;
}
const obf = [...parent.values()].filter(c => /obfuscated/.test(c.profile));
let appliedAll = 0, reasons = {};
for (const c of obf) for (const key of Object.keys(c.user)) { const out = resolvePrompt(c.user[key]); if (out.applied) appliedAll++; else reasons[out.reason] = (reasons[out.reason] ?? 0) + 1; }
console.log(JSON.stringify({twins: twins.length, identicalToTwin: same, applied, notApplied, obfuscatedParentPrompts: obf.length, appliedOnAllObfuscatedPrompts: appliedAll, notAppliedReasons: reasons}));
