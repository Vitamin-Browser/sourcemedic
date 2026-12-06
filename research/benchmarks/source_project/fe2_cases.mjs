/**
 * Derive the deterministic front-end v2 (`resolve_prompt.mjs` with `--unflatten --unminify` + equivalence check)
 * condition of a frozen case pool (plan section 16, Rule 8 system-level experiment).
 *
 *   node fe2_cases.mjs PARENT_DIR OUTPUT_DIR
 *
 * Every case gets a twin with id `<id>-fe2` (same oracle, controls, and authored source; parent pool untouched).
 * For obfuscated cases: string-array resolution + sandboxed webcrack deobfuscate + unminify.
 * For terser-dense / native cases: sandboxed webcrack unminify.
 * Any transform that fails equivalence on selection pools 11 & 97 falls back to the last verified prompt (never worsens).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {resolvePrompt} from './resolve_prompt.mjs';

const [parentDir, outDir] = process.argv.slice(2);
if (!parentDir || !outDir) throw Error('usage: fe2_cases.mjs PARENT_DIR OUTPUT_DIR');
if (fs.existsSync(path.join(outDir, 'manifest.json'))) throw Error('Output exists; choose a new directory');
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const parentText = fs.readFileSync(path.join(parentDir, 'cases.jsonl'), 'utf8');
const parentManifest = JSON.parse(fs.readFileSync(path.join(parentDir, 'manifest.json'), 'utf8'));
const toolSha = sha(fs.readFileSync(new URL('./resolve_prompt.mjs', import.meta.url)));

const cases = [], pairs = {}, stats = {total: 0, applied: 0, unchanged: 0, by_reason: {}};
for (const line of parentText.split('\n').filter(Boolean)) {
  const c = JSON.parse(line);
  stats.total++;
  const isObf = /obfuscated/.test(c.profile ?? '');
  const keys = Object.keys(c.user);
  const users = {};
  let anyApplied = false;
  let lastInfo = null;
  for (const key of keys) {
    const out = resolvePrompt(c.user[key], {check: true, unflatten: isObf, unminify: true});
    users[key] = out.user;
    if (out.applied) anyApplied = true;
    lastInfo = {applied: out.applied, reason: out.reason, calls: out.calls, webcrack: out.webcrack ?? null, equivalence: out.equivalence ?? null};
  }
  if (anyApplied) stats.applied++; else stats.unchanged++;
  const rk = lastInfo?.reason ?? 'none';
  stats.by_reason[rk] = (stats.by_reason[rk] ?? 0) + 1;
  const twin = {...c, id: c.id + '-fe2', user: users, provenance: {...c.provenance, preprocess: {name: 'frontend-v2-unflatten-unminify', version: 1, tool_sha256: toolSha, source_case_id: c.id, ...lastInfo}}};
  cases.push(twin);
  pairs[twin.id] = c.id;
}
fs.mkdirSync(outDir, {recursive: true});
const body = cases.map(c => JSON.stringify(c).replace(/\u0085/g, '\\u0085').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')).join('\n') + '\n';
fs.writeFileSync(path.join(outDir, 'cases.jsonl'), body);
fs.writeFileSync(path.join(outDir, 'pairs.json'), JSON.stringify(pairs, null, 1) + '\n');
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
  ...parentManifest,
  label: (parentManifest.label ?? '') + ' | frontend-v2 (unflatten+unminify) twins',
  cases: cases.length,
  casesSha256: sha(body),
  parent_set: path.basename(parentDir),
  parent_casesSha256: parentManifest.casesSha256,
  condition: parentManifest.condition ?? null,
  preprocess: {name: 'frontend-v2-unflatten-unminify', version: 1, tool_sha256: toolSha},
  stats,
}, null, 2) + '\n');
console.log(JSON.stringify(stats, null, 2));
