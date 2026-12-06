/**
 * Derive the "string-array resolved" input condition of a frozen case pool (obfuscator front-end, plan section 15).
 *
 *   node sr_cases.mjs PARENT_DIR OUTPUT_DIR
 *
 * Every case whose compiled units contain resolvable decoder calls gets a twin with id `<id>-sr1`: the same oracle, controls and authored source, but
 * `user.compiled_units` replaced by the resolved units (`deobfuscate_units.mjs`) and `user.external_bindings` pruned of the dropped helper names.
 * A twin is kept only when `checkEquivalence` (selection pools 11 and 97) finds no mismatch. The parent pool is never modified; the output records
 * the parent hash, and `pairs.json` maps twin id -> parent id so that raw and resolved conditions are compared on exactly the same units.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {resolveStringArrays, checkEquivalence, TOOL_NAME, TOOL_VERSION} from './deobfuscate_units.mjs';

const [parentDir, outDir] = process.argv.slice(2);
if (!parentDir || !outDir) throw Error('usage: sr_cases.mjs PARENT_DIR OUTPUT_DIR');
if (fs.existsSync(path.join(outDir, 'manifest.json'))) throw Error('Output exists; choose a new directory');
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const parentText = fs.readFileSync(path.join(parentDir, 'cases.jsonl'), 'utf8');
const parentManifest = JSON.parse(fs.readFileSync(path.join(parentDir, 'manifest.json'), 'utf8'));
const toolSha = sha(fs.readFileSync(new URL('./deobfuscate_units.mjs', import.meta.url)));
const cases = [], pairs = {}, rejected = {};
const reject = reason => { rejected[reason] = (rejected[reason] ?? 0) + 1; };
for (const line of parentText.split('\n').filter(Boolean)) {
  const c = JSON.parse(line);
  if (!/obfuscated/.test(c.profile)) { reject('not_obfuscated'); continue; }
  // a case's learner input is keyed by its contract(s): user = {local: prompt} and/or {linked: prompt}; every contract is transformed, all must resolve and stay equivalent
  const keys = Object.keys(c.user);
  if (!keys.length || keys.some(k => !Array.isArray(c.user[k]?.compiled_units))) { reject('unexpected_user_shape'); continue; }
  const users = {}; let failure = null, eqInfo = null;
  for (const key of keys) {
    const prompt = c.user[key];
    let result;
    try { result = resolveStringArrays(prompt.compiled_units, {executionMode: prompt.execution_mode ?? 'sloppy'}); } catch (error) { failure = 'resolver_exception'; break; }
    if (!result.report.calls.resolved) { failure = 'no_resolvable_calls'; break; }
    const resolved = {...prompt, compiled_units: result.units};
    if (Array.isArray(prompt.external_bindings)) { const pruned = new Set(result.report.dropped_names); resolved.external_bindings = prompt.external_bindings.filter(n => !pruned.has(n)); }
    let eq;
    try { eq = checkEquivalence(prompt, resolved); } catch (error) { failure = 'equivalence_exception'; break; }
    if (!eq.ok) { failure = 'equivalence_mismatch'; break; }
    users[key] = resolved; eqInfo = {status: eq.status, strength: eq.strength};
  }
  if (failure) { reject(failure); continue; }
  const twin = {...c, id: c.id + '-sr1', user: users, provenance: {...c.provenance, preprocess: {name: TOOL_NAME, version: TOOL_VERSION, tool_sha256: toolSha, source_case_id: c.id, equivalence: eqInfo}}};
  cases.push(twin);
  pairs[twin.id] = c.id;
}
fs.mkdirSync(outDir, {recursive: true});
const body = cases.map(c => JSON.stringify(c).replace(/\u0085/g, '\\u0085').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')).join('\n') + '\n';
fs.writeFileSync(path.join(outDir, 'cases.jsonl'), body);
fs.writeFileSync(path.join(outDir, 'pairs.json'), JSON.stringify(pairs, null, 1) + '\n');
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({...parentManifest, label: (parentManifest.label ?? '') + ' | string-array resolved twins', cases: cases.length, casesSha256: sha(body), parent_set: path.basename(parentDir),
  parent_casesSha256: parentManifest.casesSha256, condition: parentManifest.condition ?? null, preprocess: {name: TOOL_NAME, version: TOOL_VERSION, tool_sha256: toolSha}, rejected}, null, 2) + '\n');
console.log(JSON.stringify({cases: cases.length, rejected}));
