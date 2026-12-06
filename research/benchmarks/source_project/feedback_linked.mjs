/**
 * Repair-time verification for the source-project track (plan C3, experiment H4).
 *
 * Judges a candidate against the SHIPPED compiled program using a probe pool chosen by
 * `seed` (the selection pools 11 and 97), never the sealed grading pool (4099): feedback and
 * final grading are independent. The candidate must pass every non-behavior stage and match the
 * reference on the probes; the feedback names the failed stage with its reason, and for behavior
 * failures gives up to three counterexamples (args, expected, actual) derived from compiled
 * evidence only. Reads {case, raw, seed, feedback, tokens, maxTokens} on stdin.
 */
import fs from 'node:fs';
import {contextualProbes} from '../oss_source/contextual_check.mjs';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {usefulObservations} from '../oss_source/callable.mjs';
import {gradeUnit, buildReference, primaryStatement} from './unit_grade.mjs';
import {probesV2} from './probes.mjs';
import {REQUEST_KEYS} from './grade_linked.mjs';
import {exercise} from './row_cases.mjs';
import {structureAgreement} from './structure.mjs';
import {localizeBehaviorFault} from '../../../service/src/fault_localizer.mjs';

const COMMON_HTML_TAGS = new Set(['a','b','i','p','q','s','u','em','br','hr','li','ol','ul','tr','td','th','h1','h2','h3','h4','h5','h6','div','span','img','pre','nav','svg','form','input','label','button','select','option','table','thead','tbody','header','footer','main','section','article','aside','strong','small','code','textarea','path','rect','circle','line','g']);

function findLowercaseJsxStubTags(raw, interfaceNames) {
  if (!interfaceNames?.length) return [];
  let src = '';
  try { src = JSON.parse(raw ?? '')?.source ?? ''; } catch { return []; }
  if (typeof src !== 'string' || !src.includes('<')) return [];
  const ifaces = new Set(interfaceNames);
  const hits = new Set();
  for (const m of src.matchAll(/<([a-z][A-Za-z0-9_$]*)(?=[\s/>])/g)) {
    const tag = m[1];
    if (ifaces.has(tag) && !COMMON_HTML_TAGS.has(tag)) hits.add(tag);
  }
  return [...hits].slice(0, 4);
}

export function checkCandidate(testCase, raw, {seed = 11, feedback = true, tokens = null, maxTokens = null, localizeFaults = false} = {}) {
  const o = testCase.oracle;
  if (seed === o.sealedSeed) throw Error('The sealed pool must not be used for feedback');
  const probes = (o.probePack === 'v2' ? probesV2 : contextualProbes)({unit_kind: 'function', compiled_units: [{code: o.primaryCode, primary: true}]}, o.arity, seed);
  const reference = buildReference({primaryCode: o.primaryCode, closure: o.support, executionMode: o.executionMode, probes, withEffects, allowAnonymous: true});
  // Pack v2 cases (rows_to_cases.mjs) count stub calls and argument mutation as exercise; older cases keep the return-value rule.
  const useful = reference.run.ok ? (o.probePack === 'v2' ? exercise(reference.run, probes) : usefulObservations(reference.run)) : [];
  if (!reference.run.ok || useful.length < 3 || new Set(useful).size < 2) return {eligible: false, accepted: false, error: 'compiled_reference_not_exercised'};
  const spec = {unitKind: 'function', language: testCase.language, interfaceNames: o.interfaceNames, closure: o.support, executionMode: o.executionMode,
    referenceSignature: reference.signature, referenceResults: reference.run.functionResults, referenceLogs: reference.run.logs, probes, withEffects,
    compiledPrimary: primaryStatement(o.primaryCode, {allowAnonymous: true}).js, requestKeys: REQUEST_KEYS, tokens, maxTokens,
    ...(o.jsxRuntime ? {jsxRuntime: o.jsxRuntime} : {})};
  const result = gradeUnit(raw ?? '', spec);
  let compiledStructure = null;
  if (result.passed) {
    try {
      const parsed = JSON.parse(raw ?? '');
      if (typeof parsed?.source === 'string') compiledStructure = structureAgreement(parsed.source, o.primaryCode, {candidateLanguage: parsed.language ?? testCase.language, referenceLanguage: 'js'});
    } catch {}
  }
  const report = {eligible: true, accepted: Boolean(result.passed), failedAt: result.failedAt, framing: result.framing, restored: Boolean(result.restored), restoration: result.restoration ?? null, compiledStructure};
  if (!result.passed && feedback) {
    const stage = result.stages[result.failedAt] ?? {};
    report.feedback = {failed_stage: result.failedAt, reason: stage.reason ?? null};
    if (stage.names) report.feedback.names = stage.names;
    if (stage.problems) report.feedback.problems = stage.problems.slice(0, 3);
    if (stage.counterexamples?.length) report.feedback.counterexamples = stage.counterexamples.slice(0, 3);
    if (stage.effect_counterexamples?.length) report.feedback.effect_counterexamples = stage.effect_counterexamples.slice(0, 3);
    if (result.failedAt === 'linkage' && stage.reason === 'unresolved_dependency') report.feedback.hint = 'Reference outside bindings only by their exact emitted names listed in external_bindings.';
    else if (result.failedAt === 'linkage' && stage.reason === 'no_function_declared') report.feedback.hint = 'Declare the primary function using function/const/let/var or export; bare assignments (name = (...) => ...) are not declarations.';
    else if (result.failedAt === 'linkage' && stage.reason === 'redefines_supplied_binding') report.feedback.hint = 'Do not redeclare names already listed in external_bindings; reference them directly.';
    else if (result.failedAt === 'linkage' && stage.reason === 'ambiguous_entry') report.feedback.hint = 'Export the primary function or set suggested_name to its exact declared identifier.';
    else if (result.failedAt === 'behavior' && o.jsxRuntime?.status === 'modeled') {
      const lcTags = findLowercaseJsxStubTags(raw, o.interfaceNames);
      if (lcTags.length) {
        const ex = lcTags[0], cap = ex[0].toUpperCase() + ex.slice(1);
        report.feedback.hint = `Lowercase JSX tag(s) <${lcTags.join('>, <')}> compile as HTML string literals instead of referencing external component binding(s); alias each with a capitalized local binding (e.g. const ${cap} = ${ex}; <${cap} ... />).`;
      }
    }
    if (localizeFaults && result.failedAt === 'behavior' && stage.counterexamples?.length) {
      try {
        const parsed = JSON.parse(raw ?? '');
        const supportCode = (o.support ?? []).map(u => u.code || '').join('\n');
        const fault = localizeBehaviorFault(o.primaryCode, parsed?.source ?? '', stage.counterexamples[0].args ?? [], {supportCode});
        if (fault.localized) {
          report.feedback.fault_localization = fault;
          if (!report.feedback.hint && fault.hint) report.feedback.hint = fault.hint;
        }
      } catch {}
    }
  }
  return report;
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(checkCandidate(request.case, request.raw, request.options)));
}
