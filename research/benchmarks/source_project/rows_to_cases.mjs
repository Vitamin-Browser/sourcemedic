/**
 * Freeze development evaluation cases from development-app ROWS (plan 13.2): the stub-capable counterpart of
 * prepare_linked.mjs. Rows come from build_source_project_rows.mjs / build_stress_rows.mjs run with --splits dev / --split dev.
 *
 * A case's oracle is rebuilt from the row's learner input alone (row_cases.mjs): executable closure, recording stubs for the
 * outside names the program leaves free, probe pack v2. Qualification uses the SELECTION pools (reference exercised,
 * deterministic, primary-mutation sensitive) and then requires the SEALED pool (4099) to exercise the reference too; the
 * sealed signature is stored, the sealed probes are not shown to any model. Authored bodies shared with any training row, or with an earlier
 * evaluation case set (--exclude-cases), are excluded. Selection is by hash order over compiled evidence and runs before any model output exists.
 *
 *   node rows_to_cases.mjs OUTPUT_DIR --rows DIR... --train-rows DIR... [--per-app 12] [--per-profile] [--decoder-gate call] [--label text]
 *                          [--exclude-cases DIR...] [--jsx-only] [--gold-control]
 *
 * JSX (additive, opt-in): a row whose compiled evidence shows a modelable JSX factory freezes its runtime decision as
 * `oracle.jsxRuntime` (jsx_runtime.mjs), so grade_linked.mjs and feedback_linked.mjs route candidate JSX into that factory.
 *   --jsx-only       keep only rows with a modeled JSX runtime (JSX units; rows without markup are skipped)
 *   --gold-control   reject a row whose own authored target fails its oracle on the SELECTION pools (model independent);
 *                    rejected as `gold_control:<stage or ineligible reason>`
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {usefulObservations} from '../oss_source/callable.mjs';
import {buildReference, execute, primaryStatement} from './unit_grade.mjs';
import {probesV2} from './probes.mjs';
import {rowToOracle, makeChecker, exercise, POOLS} from './row_cases.mjs';
import {LINKED_PROTOCOL, CONTEXT_SCHEMA} from './schema.mjs';

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2);
const listAfter = flag => { const i = args.indexOf(flag); if (i < 0) return []; const out = []; for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) out.push(args[j]); return out; };
const opt = (name, fallback) => args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : fallback;
const output = path.resolve(args[0]);
const rowDirs = listAfter('--rows'), trainDirs = listAfter('--train-rows');
if (!rowDirs.length || !trainDirs.length) throw Error('Usage: rows_to_cases.mjs OUTPUT --rows DIR... --train-rows DIR... [--per-app N]');
const excludeCaseDirs = listAfter('--exclude-cases');
const perApp = Number(opt('per-app', 12)), perProfile = Number(opt('per-profile', 6));
const JSX_ONLY = args.includes('--jsx-only'), GOLD_CONTROL = args.includes('--gold-control');
const DECODER_GATE = opt('decoder-gate', 'any'); // 'call': only real string-array decoder calls make a row unverifiable (opt-in; default is the historical gate)
if (fs.existsSync(path.join(output, 'manifest.json'))) throw Error('Frozen benchmark already exists; choose a new directory');
const readRows = dirs => dirs.flatMap(d => fs.readdirSync(d).filter(f => /^rows.*\.jsonl$/.test(f)).flatMap(f => fs.readFileSync(path.join(d, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))));
const trainBodies = new Set(readRows(trainDirs).filter(r => r.split === 'train').map(r => r.authored_source_sha256));
// Authored bodies of earlier evaluation case sets are excluded too, so this pool is fresh (no unit was seen by a previous decision).
const usedBodies = new Set();
for (const dir of excludeCaseDirs) for (const line of fs.readFileSync(path.join(dir, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean)) { const c = JSON.parse(line); usedBodies.add(sha(c.oracle.authoredSource)); if (c.oracle.authoredOriginalSha256) usedBodies.add(c.oracle.authoredOriginalSha256); }
const allRows = readRows(rowDirs);
if (allRows.some(r => r.split === 'heldout')) throw Error('The sealed held-out split is not opened');
const rows = allRows.filter(r => r.split === 'dev'); // directories that mix splits contribute their development rows only
const dropDuplicateImports = user => {
  const publicImports = new Set((user.public_imports ?? []).map(t => t.trim().replace(/;$/, '')));
  const imports = user.compiled_units.filter(u => u.kind === 'ImportDeclaration');
  if (!imports.length || !imports.every(u => publicImports.has(u.code.trim().replace(/;$/, '')))) return user;
  const kept = user.compiled_units.filter(u => u.kind !== 'ImportDeclaration');
  return {...user, compiled_units: kept.map((u, i) => ({...u, emission_order: i}))};
};
const filtered = {}, reject = key => filtered[key] = (filtered[key] || 0) + 1;
const taken = new Map(), cases = [];
rows.sort((a, b) => sha(a.id + a.authored_source_sha256).localeCompare(sha(b.id + b.authored_source_sha256)));
const seenBodies = new Set();
for (const row of rows) {
  const bucket = row.family + '|' + row.profile;
  if ((taken.get(row.family) ?? 0) >= perApp || (taken.get(bucket) ?? 0) >= perProfile) continue;
  if (trainBodies.has(row.authored_source_sha256)) { reject('shared_train_body'); continue; }
  if (usedBodies.has(row.authored_source_sha256)) { reject('used_by_earlier_case_set'); continue; }
  if (seenBodies.has(row.authored_source_sha256)) { reject('duplicate_authored_body_in_dev'); continue; }
  const q = rowToOracle(row, DECODER_GATE === 'any' ? {} : {decoderGate: DECODER_GATE});
  if (!q.ok) { reject(q.reason); continue; }
  const o = q.oracle, unit = {unit_kind: 'function', compiled_units: [{code: o.primaryCode, primary: true}]};
  if (JSX_ONLY && o.jsxRuntime?.status !== 'modeled') { reject(o.jsxRuntime?.status === 'unsupported' ? 'jsx_runtime_unsupported:' + o.jsxRuntime.kind : 'not_a_modeled_jsx_unit'); continue; }
  if (GOLD_CONTROL) {
    const gold = makeChecker(o, row.language ?? row.user.requested_language)(JSON.stringify(row.target), {feedback: false});
    if (!gold.accepted) { reject('gold_control:' + (gold.ineligible ?? gold.failedAt ?? 'rejected')); continue; }
  }
  const probes = probesV2(unit, o.arity, 4099);
  const reference = buildReference({primaryCode: o.primaryCode, closure: o.support, executionMode: o.executionMode, probes, withEffects, allowAnonymous: true});
  if (!reference.run.ok) { reject('sealed_reference_execution_excluded'); continue; }
  const useful = exercise(reference.run, probes);
  if (useful.length < 3 || new Set(useful).size < 2) { reject('sealed_reference_not_exercised'); continue; }
  const again = execute(withEffects(reference.program), probes);
  if (!again.ok || again._sig !== reference.signature) { reject('sealed_reference_nondeterministic'); continue; }
  const id = 'oss-linked-' + sha(row.family + row.provenance.compiled_sha256 + row.id).slice(0, 24);
  const prompt = dropDuplicateImports(row.user);
  cases.push({
    id, family: row.family, split: 'dev', profile: row.profile, language: row.language, contract: row.task_contract,
    user: {[row.task_contract]: prompt},
    oracle: {primaryCode: o.primaryCode, support: o.support, interfaceNames: o.interfaceNames, executionMode: o.executionMode, entryName: o.entryName, arity: o.arity, signature: reference.signature,
      sealedSeed: 4099, selectionSeeds: POOLS, probePack: 'v2', stubbed: o.stubbed ?? [], facade: 'effects', authoredSource: row.target.source, authoredOriginalSha256: row.authored_source_sha256,
      authoredName: row.target.suggested_name, authoredLanguage: row.language, ...(o.jsxRuntime && o.jsxRuntime.status !== 'none' ? {jsxRuntime: o.jsxRuntime} : {})},
    controls: {identityBehavior: true, stubbedBindings: (o.stubbed ?? []).length, successfulProbes: useful.length, primaryMutationDetected: q.strength.primaryMutationDetected, mutationsTried: q.strength.mutationsTried},
    provenance: {repo: row.provenance.upstream, revision: row.provenance.revision, authoredPath: row.provenance.source_file, authoredSha256: row.provenance.source_sha256, sourceStart: row.provenance.source_start,
      sourceEnd: row.provenance.source_end, compiledSha256: row.provenance.compiled_sha256, mapSha256: row.provenance.map_sha256, origin: row.provenance.origin, wave: row.provenance.wave},
  });
  seenBodies.add(row.authored_source_sha256);
  taken.set(row.family, (taken.get(row.family) ?? 0) + 1); taken.set(bucket, (taken.get(bucket) ?? 0) + 1);
}
fs.mkdirSync(output, {recursive: true});
// JSON.stringify writes U+2028/U+2029/U+0085 raw; escape them so line-oriented readers (Python splitlines) cannot split a record.
const safeLine = c => JSON.stringify(c).replace(/[\u0085\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
const body = cases.map(safeLine).join('');
fs.writeFileSync(path.join(output, 'cases.jsonl'), body);
const dependencies = ['research/benchmarks/source_project/rows_to_cases.mjs', 'research/benchmarks/source_project/row_cases.mjs', 'research/benchmarks/source_project/probes.mjs', 'research/benchmarks/source_project/unit_grade.mjs',
  'research/benchmarks/source_project/grade_linked.mjs', 'research/benchmarks/source_project/jsx_runtime.mjs', 'research/benchmarks/oss_source/contextual_check.mjs', 'research/benchmarks/oss_source/effectful_check.mjs', 'research/benchmarks/oss_source/callable.mjs',
  'research/context_graph.mjs', 'service/src/runtime_parity_verifier.mjs', 'service/src/isolated_execution.mjs', 'service/src/isolated_execution_worker.mjs', 'research/package-lock.json'];
const byKey = {}, jsxModeled = cases.some(c => c.oracle.jsxRuntime?.status === 'modeled');
for (const c of cases) byKey[c.family + '|' + c.profile + '|' + c.contract] = (byKey[c.family + '|' + c.profile + '|' + c.contract] || 0) + 1;
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify({protocol: LINKED_PROTOCOL + '+rows-v2', contextSchema: CONTEXT_SCHEMA, label: opt('label', ''), kind: 'stub-capable development cases from rows', cases: cases.length, byFamilyProfileContract: byKey,
  filters: filtered, casesSha256: sha(body), dependencySha256: Object.fromEntries(dependencies.map(f => [f, sha(fs.readFileSync(path.join(root, f)))])), node: process.version, sealedSeed: 4099, selectionSeeds: POOLS,
  probePack: 'v2', sourceMapsOrAuthoredSourceInPrompts: false, caseSelectionBeforeModelSampling: true, inputMode: 'assisted',
  limits: ['Outside names with no executable definition are replaced by recording stubs: the reference runs against stand-ins, so behavior is checked relative to how the unit uses them', 'Finite probes with a mutation-sensitivity requirement are not an equivalence proof',
    jsxModeled ? 'JSX units are covered only where the compiled reference calls a modelable element factory (React automatic runtime, classic createElement/h); DOM-template, Inferno, Vue, dev-runtime and React-Compiler units are unsupported and reported by name. Component identity and handler bodies are not observed; props, keys, tags and child structure are. Async/generator units and obfuscator string-array decoders are not covered'
      : 'JSX units, async/generator units and obfuscator string-array decoders are not covered', 'Development apps only; small app counts make results screening evidence'], ...(JSX_ONLY || GOLD_CONTROL ? {jsxOnly: JSX_ONLY, goldControlAtFreeze: GOLD_CONTROL} : {})}, null, 2) + '\n');
console.log(JSON.stringify({cases: cases.length, byKey, filtered}, null, 2));
