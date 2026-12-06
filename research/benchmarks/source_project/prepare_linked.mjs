/**
 * Freeze linked-callable development cases (protocol oss-linked-callable-v1)
 * BEFORE any contender output exists.
 *
 * A case is a function whose emitted carrier references definitions elsewhere in
 * its chunk. The shipped compiled closure is the behavioral reference: candidate
 * and reference both execute inside the same program (closure units, then the
 * unit, then a facade), so authored imports, types and layout never enter the
 * oracle. Authored source is kept only as a private naming reference.
 *
 * Selection is deterministic (hash order) and uses compiled evidence only. A case
 * is admitted when:
 *   - every omitted definition is program-level, the closure fits a small budget,
 *     contains no imports and leaves no unknown runtime name;
 *   - the closure does not call back into the unit (so replacing it is well defined);
 *   - the sealed probes exercise the reference (>=3 successful, >=2 distinct results),
 *     detect a mutation of the unit, AND detect a mutation of the closure
 *     (so the dependency is behaviorally relevant, not decorative);
 *   - execution is deterministic.
 * Development apps only; held-out and training apps are never read except to
 * exclude authored bodies shared with training.
 *
 *   node prepare_linked.mjs OUTPUT_DIR [--per-app 14] [--profile native|terser-dense|obfuscated-control-flow]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {contextualProbes} from '../oss_source/contextual_check.mjs';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {usefulObservations, mutations} from '../oss_source/callable.mjs';
import {indexAsset, ES_BUILTINS, BROWSER_GLOBALS, NODE_GLOBALS} from '../../context_graph.mjs';
import {indexCompiledContext} from '../../compiled_context.mjs';
import {buildReference, primaryStatement, buildProgram, execute} from './unit_grade.mjs';
import {LINKED_PROTOCOL, CONTEXT_SCHEMA} from './schema.mjs';
import {parseFor} from './restoration.mjs';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const wave = path.join(root, '.local/oss-wave-v1');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
export const SEALED_SEED = 4099, SELECTION_SEEDS = [11, 97];
export const BUDGET = {maxChars: 12000, maxUnits: 40};
const ambient = name => ES_BUILTINS.has(name) || BROWSER_GLOBALS.has(name) || NODE_GLOBALS.has(name);
const SYSTEM_NOTE = 'external_bindings lists names defined outside the requested unit. Reference them by exactly those emitted names; renaming them would not link.';
export const SYSTEM_LINKED_NOTE = SYSTEM_NOTE;

/** Support units (closure minus the primary) in emission order, ready for program assembly. */
export function supportUnits(units, primarySpan) {
  return units.filter(u => !(u.start === primarySpan.start && u.end === primarySpan.end)).sort((a, b) => a.start - b.start)
    .map(u => ({kind: u.kind, declaration_kind: u.declarationKind ?? null, code: u.kind !== 'variable_declarator' && !/[;}]\s*$/.test(u.code) ? u.code + ';' : u.code, rawCode: u.code, start: u.start, end: u.end}));
}
/** Program-level names a closure defines: the only outside names a candidate may reference. */
export function closureInterface(support) {
  const names = new Set();
  const program = support.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : u.code).join('\n');
  try {
    const ast = parseFor(program, 'js');
    traverse(ast, {Program(p) { for (const name of Object.keys(p.scope.bindings)) names.add(name); }});
  } catch {}
  return [...names].sort();
}

function mutatedPrograms(primary, support, executionMode) {
  const out = [];
  const safeMutations = (code, limit) => { try { return mutations(code, 'js').slice(0, limit); } catch { return []; } };
  for (const m of safeMutations(primary.fnSource, 10)) {
    const js = primary.js.replace(primary.fnSource, () => m);
    out.push({target: 'primary', program: buildProgram({closure: support, candidateJs: js, entry: primary.name, executionMode})});
  }
  const closureCode = support.map(u => u.rawCode ?? u.code);
  for (let i = 0; i < support.length && out.length < 24; i++) {
    for (const m of safeMutations(closureCode[i], 4)) {
      const altered = support.map((u, j) => j === i ? {...u, code: u.kind !== 'variable_declarator' && !/[;}]\s*$/.test(m) ? m + ';' : m} : u);
      out.push({target: 'closure', program: buildProgram({closure: altered, candidateJs: primary.js, entry: primary.name, executionMode})});
    }
  }
  return out;
}

/** Qualify one candidate; returns {ok, reason} or a case body. */
export function qualifyLinked({primaryCode, support, executionMode, allowAnonymous = false}) {
  let primary;
  try { primary = primaryStatement(primaryCode, {allowAnonymous}); } catch { return {ok: false, reason: 'named_primary_carrier_required'}; }
  if (primary.async || primary.generator || primary.arity > 4) return {ok: false, reason: 'unsupported_callable_shape'};
  const unit = {unit_kind: 'function', compiled_units: [{code: primaryCode, primary: true}]};
  const probes = contextualProbes(unit, primary.arity, SEALED_SEED);
  const reference = buildReference({primaryCode, closure: support, executionMode, probes, withEffects, allowAnonymous});
  if (!reference.run.ok) return {ok: false, reason: 'reference_execution_excluded'};
  const useful = usefulObservations(reference.run);
  if (useful.length < 3 || new Set(useful).size < 2) return {ok: false, reason: 'reference_not_exercised'};
  const again = execute(withEffects(reference.program), probes);
  if (!again.ok || again._sig !== reference.signature) return {ok: false, reason: 'reference_nondeterministic'};
  let primaryDetected = false, closureDetected = false;
  for (const m of mutatedPrograms(primary, support, executionMode)) {
    if (primaryDetected && closureDetected) break;
    if (m.target === 'primary' && primaryDetected) continue;
    if (m.target === 'closure' && closureDetected) continue;
    try {
      const run = execute(withEffects(m.program), probes);
      if (run.ok && run._sig !== reference.signature) { if (m.target === 'primary') primaryDetected = true; else closureDetected = true; }
    } catch {}
  }
  if (!primaryDetected) return {ok: false, reason: 'no_detected_primary_mutation'};
  if (support.length && !closureDetected) return {ok: false, reason: 'closure_not_behaviorally_relevant'};
  return {ok: true, primary, probes, reference, useful: useful.length, distinct: new Set(useful).size, primaryDetected, closureDetected};
}

function userFor({pair, primarySpan, support, condition, externalNames, primary}) {
  const units = [{asset: 'asset-1.js', kind: 'primary_function_carrier', code: pair.compiled.find(u => u.start === primarySpan.start && u.end === primarySpan.end)?.code ?? pair.compiledPrimaryCode, primary: true, declaration_kind: null, start: primarySpan.start}];
  if (condition === 'linked') for (const u of support) units.push({asset: 'asset-1.js', kind: u.kind, code: u.rawCode, primary: false, declaration_kind: u.declaration_kind, start: u.start});
  units.sort((a, b) => a.start - b.start);
  return {
    unit_kind: 'function', requested_language: pair.language,
    compiled_units: units.map(({start, ...unit}, emission_order) => ({...unit, emission_order})),
    public_imports: [],
    context_kind: !support.length && !externalNames.length ? 'complete emitted function carrier; every outside name it uses is an import or definition named in external_bindings' :
      condition === 'linked' ? 'primary emitted carrier plus its complete lexical dependency closure; ambient runtime globals may remain' :
      'complete emitted function carrier; module-local definitions it references are outside this context',
    execution_mode: pair.executionMode,
    compiled_contract: {declared_parameter_count: primary.arity, target_scope: 'entire primary compiled function'},
    external_bindings: externalNames,
  };
}

async function main() {
  const [outputArg] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const opt = (name, fallback) => process.argv.includes('--' + name) ? process.argv[process.argv.indexOf('--' + name) + 1] : fallback;
  if (!outputArg) throw Error('Usage: prepare_linked.mjs OUTPUT_DIR [--per-app N] [--profile P] [--apps repo,repo]');
  const output = path.resolve(outputArg), perApp = Number(opt('per-app', 14)), profile = opt('profile', 'native');
  if (fs.existsSync(path.join(output, 'manifest.json'))) throw Error('Frozen benchmark already exists; choose a new directory');
  fs.mkdirSync(output, {recursive: true});
  // --wave oss-wave-v2 selects another acquisition wave (its manifest is research/oss_wave_v2/manifest.json);
  // training bodies of every wave are excluded so no development case shares authored text with training.
  const waveName = opt('wave', 'oss-wave-v1'), closedMode = process.argv.includes('--closed');
  const waveDirOf = name => path.join(root, '.local', name), manifestOf = name => path.join(root, 'research', name.replace('oss-wave-', 'oss_wave_') + '/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestOf(waveName), 'utf8'));
  const only = opt('apps', null)?.split(',');
  const devApps = manifest.apps.filter(a => a.split === 'dev' && (!only || only.includes(a.repo)));
  const appDirIn = (name, app) => path.join(waveDirOf(name), 'apps', app.repo.toLowerCase().replace('/', '__'));
  const appDir = app => appDirIn(waveName, app);
  const pairFile = (app, p) => path.join(appDir(app), `pairs-${p}.jsonl`);
  // Training bodies: an authored body shared with training is excluded, as in the callable track.
  const trainBodies = new Set();
  const trainWaves = [...new Set(['oss-wave-v1', waveName])];
  for (const name of trainWaves) for (const app of JSON.parse(fs.readFileSync(manifestOf(name), 'utf8')).apps.filter(a => a.split === 'train')) for (const p of ['native']) {
    const file = path.join(appDirIn(name, app), `pairs-${p}.jsonl`); if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) if (line) { const r = JSON.parse(line); if (r.unitKind === 'function') trainBodies.add(sha(r.source)); }
  }
  const cases = [], coverage = {}, filtered = {}, receipts = [];
  const reject = key => filtered[key] = (filtered[key] || 0) + 1;
  for (const app of devApps) {
    const file = pairFile(app, profile); if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file); receipts.push({repo: app.repo, profile, sha256: sha(bytes)});
    const rows = bytes.toString().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.unitKind === 'function' && r.split === 'dev');
    rows.sort((a, b) => sha(a.source + a.compiledChunkSha256 + a.authoredStart).localeCompare(sha(b.source + b.compiledChunkSha256 + b.authoredStart)));
    const profileDir = profile === 'native' ? appDir(app) : path.join(appDir(app), 'profiles', profile);
    const capture = profile === 'native' ? JSON.parse(fs.readFileSync(path.join(appDir(app), 'build.json'), 'utf8')).capture : path.join(profileDir, 'capture');
    let examined = 0, admitted = 0; const chunks = new Map(); const seen = new Set();
    for (const row of rows) {
      if (admitted >= perApp || examined >= 4000) break;
      if (trainBodies.has(sha(row.source))) { reject('shared_train_body'); continue; }
      const asset = row.compiled[0].asset;
      if (row.compiled.some(u => u.asset !== asset)) { reject('multi_asset_units'); continue; }
      const key = sha(row.compiledFunctionSource); if (seen.has(key)) continue; seen.add(key);
      examined++;
      let entry = chunks.get(asset);
      if (!entry) {
        // Chunks are indexed once per app (hash order revisits them); only reference tables are retained.
        const code = fs.readFileSync(path.join(capture, asset), 'utf8');
        try { entry = {code, hash: sha(code), index: indexAsset(code, {maxBytes: 40 * 1024 * 1024}), collect: null}; }
        catch (error) { entry = {error: error.message}; }
        chunks.set(asset, entry);
      }
      if (entry.error) { reject(entry.error.split(':')[0]); continue; }
      if (entry.hash !== row.compiledChunkSha256) { reject('chunk_hash_mismatch'); continue; }
      const spans = row.compiled.map(u => ({start: u.start, end: u.end}));
      const primaryUnit = row.compiled.find(u => u.primary) ?? row.compiled[0];
      const primarySpan = {start: primaryUnit.start, end: primaryUnit.end};
      let support, externalNames;
      if (profile === 'native') {
        const analysis = entry.index.analyze([primarySpan]);
        let closedUnit = false;
        if (!analysis.omittedLocal.length) {
          if (!closedMode) { reject('closed_unit_not_linked'); continue; }
          if (analysis.imports.length || analysis.unknownGlobals.length) { reject('closed_unit_has_outside_names'); continue; }
          closedUnit = true;
        } else if (closedMode) { reject('not_a_closed_unit'); continue; }
        if (closedUnit) { support = []; externalNames = []; } else {
        if (analysis.omittedLocal.some(x => x.scope !== 'program')) { reject('enclosing_function_scope_dependency'); continue; }
        if (analysis.imports.length) { reject('cross_asset_import_dependency'); continue; }
        if (analysis.unknownGlobals.length) { reject('unknown_runtime_name'); continue; }
        try { entry.collect ??= indexCompiledContext(entry.code, {maxBytes: 40 * 1024 * 1024}); } catch { reject('context_index_bound'); continue; }
        const closure = entry.collect([primarySpan], BUDGET);
        if (!closure.ok) { reject(closure.reason); continue; }
        if (closure.unboundGlobals.some(n => !ambient(n))) { reject('closure_unknown_runtime_name'); continue; }
        if (closure.units.some(u => u.kind === 'ImportDeclaration')) { reject('closure_has_import'); continue; }
        support = supportUnits(closure.units, primarySpan);
        externalNames = analysis.omittedLocal.map(x => x.name).sort();
        }
        // Replacing the unit must be well defined: no closure unit may call back into it.
        const supportAnalysis = entry.index.analyze(support.map(u => ({start: u.start, end: u.end})));
        const declaredInPrimary = support.length && [...supportAnalysis.referencedDeclarations].some(at => at >= primarySpan.start && at < primarySpan.end);
        if (declaredInPrimary) { reject('closure_references_primary'); continue; }
      } else {
        // Stress rows already carry their complete closure and bootstrap statements.
        const supportRaw = row.compiled.filter(u => !(u.start === primarySpan.start && u.end === primarySpan.end));
        if (!supportRaw.length) { reject('closed_unit_not_linked'); continue; }
        if (supportRaw.some(u => u.kind === 'ImportDeclaration')) { reject('closure_has_import'); continue; }
        const analysis = entry.index.analyze(spans);
        if (analysis.imports.length || analysis.omittedLocal.length || analysis.unknownGlobals.length) { reject('incomplete_stress_closure'); continue; }
        support = supportUnits(row.compiled, primarySpan);
        const own = entry.index.analyze([primarySpan]);
        externalNames = own.omittedLocal.map(x => x.name).sort();
        const supportAnalysis = entry.index.analyze(support.map(u => ({start: u.start, end: u.end})));
        if ([...supportAnalysis.referencedDeclarations].some(at => at >= primarySpan.start && at < primarySpan.end)) { reject('closure_references_primary'); continue; }
      }
      const primaryCode = entry.code.slice(primarySpan.start, primarySpan.end);
      const q = qualifyLinked({primaryCode, support, executionMode: row.executionMode, allowAnonymous: closedMode});
      if (!q.ok) { reject(q.reason); continue; }
      const id = 'oss-linked-' + sha(app.repo + row.compiledChunkSha256 + primarySpan.start + profile).slice(0, 24);
      const interfaceNames = closureInterface(support);
      const base = {pair: {...row, compiledPrimaryCode: primaryCode}, primarySpan, support, externalNames, primary: q.primary};
      cases.push({
        id, family: app.family, split: 'dev', profile: row.profile, language: row.language,
        user: {local: userFor({...base, condition: 'local'}), linked: userFor({...base, condition: 'linked'})},
        oracle: {
          primaryCode, support: support.map(({start, end, rawCode, ...u}) => u), interfaceNames, executionMode: row.executionMode,
          entryName: q.primary.name, arity: q.primary.arity, signature: q.reference.signature, sealedSeed: SEALED_SEED, selectionSeeds: SELECTION_SEEDS,
          facade: 'effects', authoredSource: row.source, authoredName: row.suggestedName, authoredLanguage: row.language,
        },
        controls: {identityBehavior: true, closureBytes: support.reduce((s, u) => s + u.code.length, 0), supportUnits: support.length, externalBindings: externalNames.length,
          successfulProbes: q.useful, distinctResults: q.distinct, primaryMutationDetected: q.primaryDetected, closureMutationDetected: q.closureDetected},
        provenance: {repo: app.repo, revision: row.revision, authoredPath: row.authoredPath, authoredSha256: row.authoredSha256, sourceStart: row.authoredStart, sourceEnd: row.authoredEnd,
          compiledSha256: row.compiledChunkSha256, mapSha256: row.mapSha256, origin: row.origin, wave: row.wave},
      });
      admitted++;
      console.log(JSON.stringify({family: app.family, profile, admitted, examined}));
    }
    coverage[app.family] = {split: 'dev', profile, functionRows: rows.length, examined, admitted};
  }
  const body = cases.map(c => JSON.stringify(c) + '\n').join('');
  fs.writeFileSync(path.join(output, 'cases.jsonl'), body);
  const dependencies = ['research/benchmarks/source_project/prepare_linked.mjs', 'research/benchmarks/source_project/unit_grade.mjs', 'research/benchmarks/source_project/restoration.mjs',
    'research/benchmarks/source_project/schema.mjs', 'research/benchmarks/oss_source/contextual_check.mjs', 'research/benchmarks/oss_source/effectful_check.mjs',
    'research/benchmarks/oss_source/compiled_check.mjs', 'research/benchmarks/oss_source/callable.mjs', 'research/context_graph.mjs', 'research/compiled_context.mjs',
    'service/src/runtime_parity_verifier.mjs', 'service/src/isolated_execution.mjs', 'service/src/isolated_execution_worker.mjs', 'research/package-lock.json'];
  const result = {
    protocol: LINKED_PROTOCOL, contextSchema: CONTEXT_SCHEMA, profile, wave: waveName, kind: closedMode ? 'closed (no outside bindings)' : 'linked', cases: cases.length, coverage, filters: filtered, inputReceipts: receipts,
    casesSha256: sha(body), dependencySha256: Object.fromEntries(dependencies.map(f => [f, sha(fs.readFileSync(path.join(root, f)))])), node: process.version,
    budget: BUDGET, sealedSeed: SEALED_SEED, selectionSeeds: SELECTION_SEEDS, systemNote: SYSTEM_NOTE,
    sourceMapsOrAuthoredSourceInPrompts: false, caseSelectionBeforeModelSampling: true, inputMode: 'assisted',
    limits: ['Program-level closures only; no cross-asset imports, async, generators or receivers',
      'Finite probes with a mutation-sensitivity requirement are not an equivalence proof',
      'Development apps only; the app count is small, so results are screening evidence',
      'Naming quality is unreviewed; rename coverage is a mechanical measure of change'],
  };
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({cases: cases.length, coverage, filters: filtered}, null, 2));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
