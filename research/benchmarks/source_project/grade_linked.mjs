/**
 * Grade one raw response against a frozen linked-callable case. Reads
 * {case, raw, tokens, maxTokens, error} as JSON on stdin and writes the staged
 * result. The private oracle (sealed probes, reference signature, authored
 * names) is used here only, after generation; it never reaches a prompt.
 */
import fs from 'node:fs';
import {contextualProbes} from '../oss_source/contextual_check.mjs';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {gradeUnit, primaryStatement} from './unit_grade.mjs';
import {nameAgreement} from './restoration.mjs';
import {probesV2} from './probes.mjs';

export const REQUEST_KEYS = ['compiled_units', 'public_imports', 'context_kind', 'requested_language'];
export function specFor(testCase, {raw = '', tokens = null, maxTokens = null, error = null} = {}) {
  const o = testCase.oracle;
  // Cases frozen before probe pack v2 keep their original probe pool (their reference signature depends on it).
  const probesFor = o.probePack === 'v2' ? probesV2 : contextualProbes;
  const probes = probesFor({unit_kind: 'function', compiled_units: [{code: o.primaryCode, primary: true}]}, o.arity, o.sealedSeed);
  return {unitKind: 'function', language: testCase.language, interfaceNames: o.interfaceNames, closure: o.support, executionMode: o.executionMode,
    referenceSignature: o.signature, probes, withEffects, compiledPrimary: primaryStatement(o.primaryCode, {allowAnonymous: true}).js, requestKeys: REQUEST_KEYS, tokens, maxTokens, error,
    // Opt-in JSX runtime model (jsx_runtime.mjs); frozen cases without the field grade exactly as before.
    ...(o.jsxRuntime ? {jsxRuntime: o.jsxRuntime} : {})};
}
export function gradeCase(testCase, response) {
  const spec = specFor(testCase, response);
  const result = gradeUnit(response.raw ?? '', spec);
  if (result.passed && result.candidate) {
    try {
      const parsed = JSON.parse(response.raw);
      result.nameAgreement = nameAgreement(parsed.source, testCase.oracle.authoredSource, {candidateLanguage: parsed.language, authoredLanguage: testCase.oracle.authoredLanguage,
        candidateEntry: result.entry, authoredEntry: testCase.oracle.authoredName});
    } catch {}
  }
  return result;
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(gradeCase(request.case, request.response)));
}
