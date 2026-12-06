/**
 * Enclosing-scope restoration contract and verifier (Workstream C4).
 *
 * Roughly 30–40% of real SPA functions (React/Vue/Solid callbacks, event handlers, memoized selectors)
 * reference bindings declared inside an enclosing function/component (`enclosing_scope_dependency`).
 * Under this opt-in contract (`task_contract: 'enclosing_scope'`):
 *   - the learner receives the compiled primary nested unit AND its enclosing function carrier
 *     with the primary unit's exact span marked by `PRIMARY_SLOT_MARKER`, plus `enclosing_bindings`
 *     (captured lexical bindings from the enclosing scope that must keep their emitted names);
 *   - verification splices the candidate's transpiled function back into the enclosing carrier at
 *     the primary slot, runs the enclosing carrier on selection pools 11 & 97 (never 4099), and
 *     checks exact behavior parity against the unmodified compiled enclosing carrier.
 */
import {transformSync} from 'esbuild';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {StageRecorder, classifyFraming, validateUnitSchema} from './schema.mjs';
import {LOADERS, describeModule, chooseEntry, freeNames, buildProgram, execute, primaryStatement, withAsyncEffects} from './unit_grade.mjs';
import {measureRestoration, isRestored} from './restoration.mjs';
import {ES_BUILTINS, BROWSER_GLOBALS} from '../../context_graph.mjs';
import {probesV3} from './probes.mjs';
import {POOLS, exercise, freeOutsideNames, STUB_PRELUDE} from './row_cases.mjs';
import {REQUEST_KEYS} from './grade_linked.mjs';

export const PRIMARY_SLOT_MARKER = '/*__SM_PRIMARY_SLOT__*/';
export const ENCLOSING_CONTEXT = 'nested function unit inside an enclosing compiled function; preserve enclosing_bindings and external_bindings by exact emitted name';

/** Replace the exact primary span inside the enclosing carrier with `replacement`. */
export function spliceIntoEnclosing(enclosingTemplate, replacement) {
  const idx = enclosingTemplate.indexOf(PRIMARY_SLOT_MARKER);
  if (idx < 0) throw Error('missing_primary_slot_marker');
  return enclosingTemplate.slice(0, idx) + replacement + enclosingTemplate.slice(idx + PRIMARY_SLOT_MARKER.length);
}

/** Qualify an enclosing-scope oracle from {enclosingTemplate, primaryCode, support, interfaceNames, enclosingBindings, executionMode}. */
export function qualifyEnclosingOracle(spec, {allowAsync = false} = {}) {
  const fullEnclosing = spliceIntoEnclosing(spec.enclosingTemplate, spec.primaryCode);
  let encPrimary;
  try { encPrimary = primaryStatement(fullEnclosing, {allowAnonymous: true}); } catch { return {ok: false, reason: 'enclosing_carrier_unparseable'}; }
  if (encPrimary.generator || (encPrimary.async && !allowAsync)) return {ok: false, reason: 'enclosing_async_or_generator'};
  if (encPrimary.arity > 6) return {ok: false, reason: 'enclosing_arity_above_6'};
  const support = [...(spec.support ?? [])];
  const stubbed = freeOutsideNames(support, encPrimary.js);
  if (stubbed.length) support.unshift({kind: 'stub_prelude', declaration_kind: null, code: STUB_PRELUDE + '\n' + stubbed.map(n => `var ${n}=__mkStub(${JSON.stringify(n)});`).join('\n')});
  const asyncMode = Boolean(encPrimary.async && allowAsync);
  const effects = asyncMode ? withAsyncEffects : withEffects;
  const unit = {unit_kind: 'function', compiled_units: [{code: fullEnclosing, primary: true}]};
  const pools = {};
  for (const seed of POOLS) {
    const probes = probesV3(unit, encPrimary.arity, seed);
    const program = buildProgram({closure: support, candidateJs: encPrimary.js, entry: encPrimary.name, executionMode: spec.executionMode ?? 'sloppy'});
    const run = execute(effects(program), probes);
    if (!run.ok) return {ok: false, reason: 'enclosing_reference_excluded', detail: run.error ?? null};
    const useful = exercise(run, probes);
    if (useful.length < 2) return {ok: false, reason: 'enclosing_reference_not_exercised'};
    const again = execute(effects(program), probes);
    if (!again.ok || again._sig !== run._sig) return {ok: false, reason: 'enclosing_reference_nondeterministic'};
    pools[seed] = {probes, signature: run._sig, results: run.functionResults, logs: run.logs};
  }
  // Verify replacing the primary slot with a trivial stub changes behavior (primary-slot sensitivity).
  const mutant = spliceIntoEnclosing(spec.enclosingTemplate, spec.primaryKind === 'FunctionDeclaration' ? `function ${spec.primaryDeclaredName || '__m'}(){return undefined}` : '(() => undefined)');
  let slotSensitive = false;
  try {
    const mPrimary = primaryStatement(mutant, {allowAnonymous: true});
    const mRun = execute(effects(buildProgram({closure: support, candidateJs: mPrimary.js, entry: mPrimary.name, executionMode: spec.executionMode ?? 'sloppy'})), pools[POOLS[0]].probes);
    if (mRun.ok && mRun._sig !== pools[POOLS[0]].signature) slotSensitive = true;
  } catch {}
  if (!slotSensitive) return {ok: false, reason: 'enclosing_primary_slot_not_sensitive'};
  return {
    ok: true,
    oracle: {
      enclosingTemplate: spec.enclosingTemplate,
      primaryCode: spec.primaryCode,
      primaryKind: spec.primaryKind ?? 'expression',
      primaryDeclaredName: spec.primaryDeclaredName ?? null,
      support,
      interfaceNames: [...new Set([...(spec.interfaceNames ?? []), ...(spec.enclosingBindings ?? [])])].sort(),
      executionMode: spec.executionMode ?? 'sloppy',
      asyncMode,
      pools,
    },
  };
}

/** Grade a candidate restoring the nested primary unit by splicing it into the enclosing carrier. */
export function gradeEnclosingUnit(raw, oracle, {language = 'js', seed = 11} = {}) {
  const rec = new StageRecorder();
  const out = {framing: null, entry: null, restoration: null};
  const framed = classifyFraming(raw, {requestKeys: REQUEST_KEYS});
  out.framing = framed.framing;
  if (!framed.parsed) { rec.fail('framing', framed.framing); return finish(rec, out); }
  rec.pass('framing');
  const candidate = framed.parsed;
  const schemaProblem = validateUnitSchema(candidate, {unitKind: 'function', language});
  if (schemaProblem) { rec.fail('schema', schemaProblem); return finish(rec, out); }
  rec.pass('schema');
  let module;
  try { module = describeModule(candidate.source, candidate.language); }
  catch (error) { rec.fail(error.stage === 'linkage' ? 'linkage' : 'syntax', String(error.message).slice(0, 160)); return finish(rec, out); }
  rec.pass('syntax');
  const chosen = chooseEntry(module, candidate.suggested_name);
  if (!chosen.entry) { rec.fail('linkage', chosen.reason); return finish(rec, out); }
  out.entry = chosen.entry;
  let js;
  try { js = transformSync(module.stripped, {loader: LOADERS[candidate.language] ?? 'js', target: 'es2022', legalComments: 'none'}).code.trim(); }
  catch (error) { rec.fail('typecheck', 'transpile_failed:' + String(error.message).slice(0, 120)); return finish(rec, out); }
  const names = freeNames(js);
  const allowed = new Set(oracle.interfaceNames ?? []);
  const unresolved = names.free.filter(n => !ES_BUILTINS.has(n) && !BROWSER_GLOBALS.has(n) && !allowed.has(n));
  if (unresolved.length) { rec.fail('linkage', 'unresolved_dependency', {names: unresolved.slice(0, 8)}); return finish(rec, out); }
  rec.pass('linkage', {entry: chosen.entry});
  rec.pass('build');

  // Splice transpiled candidate back into the enclosing function carrier.
  const replacement = oracle.primaryKind === 'FunctionDeclaration'
    ? (oracle.primaryDeclaredName && chosen.entry !== oracle.primaryDeclaredName
      ? `${js}\nconst ${oracle.primaryDeclaredName} = ${chosen.entry};`
      : js)
    : `(() => {\n${js}\nreturn ${chosen.entry};\n})()`;
  let spliced, encPrimary;
  try {
    spliced = spliceIntoEnclosing(oracle.enclosingTemplate, replacement);
    encPrimary = primaryStatement(spliced, {allowAnonymous: true});
  } catch (error) {
    rec.fail('build', 'enclosing_splice_failed:' + String(error.message).slice(0, 120));
    return finish(rec, out);
  }
  const pool = oracle.pools[seed];
  const effects = oracle.asyncMode ? withAsyncEffects : withEffects;
  const program = buildProgram({closure: oracle.support, candidateJs: encPrimary.js, entry: encPrimary.name, executionMode: oracle.executionMode});
  const result = execute(effects(program), pool.probes);
  if (!result.ok || result._sig !== pool.signature) {
    rec.fail('behavior', result.ok ? 'value_or_side_effect_mismatch' : (result.error || 'runtime_excluded'));
    return finish(rec, out);
  }
  rec.pass('behavior');
  out.restoration = measureRestoration(oracle.primaryCode, candidate.source, {language: candidate.language, candidateEntry: chosen.entry});
  out.restored = isRestored({behaviorPassed: true, linkagePassed: true, restoration: out.restoration});
  return finish(rec, out);
}

function finish(rec, out) {
  const {stages, failedAt} = rec.toJSON();
  return {...out, stages, failedAt, passed: failedAt === null && stages.behavior.status === 'pass'};
}
