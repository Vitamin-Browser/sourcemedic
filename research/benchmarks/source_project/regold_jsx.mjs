/**
 * Gold control of already frozen cases under the JSX runtime model (jsx_runtime.mjs), without editing the frozen sets.
 *
 * A frozen case carries the learner input and the compiled oracle. For a JSX unit the frozen oracle predates the runtime
 * model: its reference signature was recorded with the generic stub, and the grader's classic transform cannot link any
 * JSX answer (`unresolved_dependency: React`), the authored source included. This script
 *   1. rebuilds each selected case's oracle from its own learner input (row_cases.mjs, JSX model on),
 *   2. recomputes the SEALED-pool reference signature with the canonicalizing factory recorder,
 *   3. grades the case's authored source through the real case grader (grade_linked.mjs), and
 *   4. optionally writes the cases whose authored source passes into a NEW case directory (the inputs are not touched).
 *
 *   node regold_jsx.mjs --cases NAME... --ids FILE.json [--write OUTDIR --label text]
 *     --cases   case set directories (each holds cases.jsonl), absolute or relative to the repository root
 *     --ids     gold-control result JSON ({id: {passed, language, ...}}): cases that failed their own authored source
 *     --write   new case directory for the cases that now pass their authored source (manifest records the parents)
 *
 * Output: one JSON line per processed case on stdout, then a summary line.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {buildReference, execute} from './unit_grade.mjs';
import {probesV2} from './probes.mjs';
import {rowToOracle, exercise} from './row_cases.mjs';
import {gradeCase} from './grade_linked.mjs';

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2);
const listAfter = flag => { const i = args.indexOf(flag); if (i < 0) return []; const out = []; for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) out.push(args[j]); return out; };
const opt = (name, fallback = null) => args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : fallback;
const setDirs = listAfter('--cases').map(d => path.isAbsolute(d) ? d : path.join(root, d)), idsFile = opt('ids'), writeDir = opt('write');
if (!setDirs.length || !idsFile) throw Error('Usage: regold_jsx.mjs --cases DIR... --ids gold-control.json [--write OUTDIR --label text]');
const control = JSON.parse(fs.readFileSync(path.resolve(idsFile), 'utf8'));
const failing = new Set(Object.entries(control).filter(([, v]) => !v.passed && ['jsx', 'tsx'].includes(v.language)).map(([id]) => id));
if (writeDir && fs.existsSync(path.join(path.resolve(writeDir), 'manifest.json'))) throw Error('Frozen benchmark already exists; choose a new directory');

const results = [], kept = [], parents = [];
for (const dir of setDirs) {
  const body = fs.readFileSync(path.join(dir, 'cases.jsonl'), 'utf8');
  parents.push({set: path.basename(dir), casesSha256: sha(body)});
  for (const line of body.split('\n').filter(Boolean)) {
    const c = JSON.parse(line);
    if (!failing.has(c.id)) continue;
    const record = {id: c.id, set: path.basename(dir), family: c.family, contract: c.contract, language: c.language};
    const q = rowToOracle({user: c.user[c.contract], language: c.language});
    if (!q.ok) { results.push({...record, passed: false, stage: 'oracle', reason: q.reason}); continue; }
    const o = q.oracle, probes = probesV2({unit_kind: 'function', compiled_units: [{code: o.primaryCode, primary: true}]}, o.arity, o.sealedSeed);
    const reference = buildReference({primaryCode: o.primaryCode, closure: o.support, executionMode: o.executionMode, probes, withEffects, allowAnonymous: true});
    const useful = reference.run.ok ? exercise(reference.run, probes) : [];
    const again = reference.run.ok ? execute(withEffects(reference.program), probes) : null;
    if (!reference.run.ok || useful.length < 3 || new Set(useful).size < 2 || !again?.ok || again._sig !== reference.signature) { results.push({...record, passed: false, stage: 'sealed_reference', reason: 'not_exercised_or_nondeterministic'}); continue; }
    const fresh = {...c, oracle: {...c.oracle, support: o.support, stubbed: o.stubbed, signature: reference.signature, probePack: 'v2', ...(o.jsxRuntime ? {jsxRuntime: o.jsxRuntime} : {})}};
    const authored = JSON.stringify({unit_kind: 'function', language: c.oracle.authoredLanguage, path: 'recovered/unit.' + c.oracle.authoredLanguage, suggested_name: c.oracle.authoredName, source: c.oracle.authoredSource});
    const grade = gradeCase(fresh, {raw: authored, tokens: Math.floor(authored.length / 3), maxTokens: 8192});
    const stage = grade.stages?.[grade.failedAt] ?? {};
    results.push({...record, runtime: o.jsxRuntime ? {status: o.jsxRuntime.status, style: o.jsxRuntime.style ?? null, kind: o.jsxRuntime.kind ?? null} : null,
      passed: Boolean(grade.passed), failedAt: grade.failedAt, reason: stage.reason ?? null});
    if (grade.passed) kept.push(fresh);
  }
}
for (const r of results) console.log(JSON.stringify(r));
const tally = {};
for (const r of results) { const key = r.passed ? 'pass' : (r.failedAt ?? r.stage) + ':' + (r.reason ?? ''); tally[key] = (tally[key] || 0) + 1; }
console.log(JSON.stringify({summary: {processed: results.length, passed: kept.length, failures: tally}}));
if (writeDir) {
  const out = path.resolve(writeDir);
  fs.mkdirSync(out, {recursive: true});
  const safeLine = c => JSON.stringify(c).replace(/[\u0085\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
  const body = kept.map(safeLine).join('');
  fs.writeFileSync(path.join(out, 'cases.jsonl'), body);
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({protocol: 'oss-linked-callable-v1+rows-v2', label: opt('label', ''), kind: 'frozen cases re-validated under the JSX runtime model', cases: kept.length, casesSha256: sha(body),
    parents, note: 'Each case is a copy of a frozen case that failed its own authored source only because the grader could not link JSX; the oracle (closure with canonical factory recorder, sealed reference signature, jsxRuntime) was rebuilt from the case learner input; everything else is unchanged. Selection of cases was by gold control only (model independent).',
    goldControlInput: path.basename(idsFile), dependencySha256: Object.fromEntries(['research/benchmarks/source_project/jsx_runtime.mjs', 'research/benchmarks/source_project/row_cases.mjs', 'research/benchmarks/source_project/unit_grade.mjs', 'research/benchmarks/source_project/grade_linked.mjs']
      .map(f => [f, sha(fs.readFileSync(path.join(root, f)))])), node: process.version, sealedSeed: 4099, selectionSeeds: [11, 97], probePack: 'v2'}, null, 2) + '\n');
}
