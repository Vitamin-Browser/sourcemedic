/**
 * Re-freeze the historical development callable cases as closed-unit cases of the
 * source-project track (protocol oss-linked-callable-v1, condition 'local' only).
 *
 * The frozen callable benchmark and its scores are not changed. This creates a NEW
 * case set from its development split, with a sealed probe pool (seed 4099, never
 * used for selection or repair feedback), the corrected learner contract
 * (external_bindings, primary/support roles) and the staged grader. Each case must
 * still qualify: the reference executes deterministically, the sealed probes exercise
 * it and a mutation of the unit is detected. The compiled unit is the behavioral
 * reference; the historical authored source is kept only as a private naming reference.
 *
 *   node callable_to_linked.mjs CALLABLE_DIR OUTPUT_DIR
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {qualifyLinked, SEALED_SEED, SELECTION_SEEDS} from './prepare_linked.mjs';
import {LINKED_PROTOCOL, CONTEXT_SCHEMA} from './schema.mjs';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const [callableArg, outputArg] = process.argv.slice(2);
if (!callableArg || !outputArg) throw Error('Usage: callable_to_linked.mjs CALLABLE_DIR OUTPUT_DIR');
const callableDir = path.resolve(callableArg), output = path.resolve(outputArg);
const manifest = JSON.parse(fs.readFileSync(path.join(callableDir, 'manifest.json'), 'utf8'));
const bytes = fs.readFileSync(path.join(callableDir, 'cases.jsonl'));
if (sha(bytes) !== manifest.casesSha256) throw Error('Frozen callable cases changed');
const source = bytes.toString().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => c.split === 'dev');
const LOCAL_CONTEXT = 'complete emitted function carrier; every outside name it uses is an import or definition named in external_bindings';
const cases = [], rejected = {};
for (const c of source) {
  const code = c.user.compiled_units[0].code;
  const q = qualifyLinked({primaryCode: code, support: [], executionMode: 'sloppy', allowAnonymous: true});
  if (!q.ok) { rejected[q.reason] = (rejected[q.reason] || 0) + 1; continue; }
  const user = {unit_kind: 'function', requested_language: c.language,
    compiled_units: [{asset: 'asset-1.js', kind: 'primary_function_carrier', code, primary: true, declaration_kind: null, emission_order: 0}],
    public_imports: [], context_kind: LOCAL_CONTEXT, compiled_contract: {declared_parameter_count: q.primary.arity, target_scope: 'entire primary compiled function'}, external_bindings: []};
  cases.push({id: 'oss-closed-' + sha(c.id).slice(0, 24), family: c.family, split: 'dev', profile: 'native-production', language: c.language,
    user: {local: user, linked: user},
    oracle: {primaryCode: code, support: [], interfaceNames: [], executionMode: 'sloppy', entryName: q.primary.name, arity: q.primary.arity, signature: q.reference.signature,
      sealedSeed: SEALED_SEED, selectionSeeds: SELECTION_SEEDS, authoredSource: c.oracle.authoredSource, authoredName: c.oracle.authoredName, authoredLanguage: c.language},
    controls: {historicalCaseId: c.id, closed: true, probeUseful: q.useful, distinctObservations: q.distinct},
    provenance: {...c.provenance, historicalBenchmarkCasesSha256: manifest.casesSha256, authoredPath: null}});
}
fs.mkdirSync(output, {recursive: true});
const body = cases.map(c => JSON.stringify(c) + '\n').join('');
fs.writeFileSync(path.join(output, 'cases.jsonl'), body);
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify({protocol: LINKED_PROTOCOL, contextSchema: CONTEXT_SCHEMA, kind: 'closed-callable (no outside bindings)', cases: cases.length,
  casesSha256: sha(body), sourceCases: source.length, rejected, sealedSeed: SEALED_SEED, selectionSeeds: SELECTION_SEEDS, inputMode: {mode: 'assisted', description: 'compiled unit and public interfaces; identical for every contender'},
  historicalBenchmarkCasesSha256: manifest.casesSha256, note: 'Historical callable scores are unchanged; this is a separate, re-qualified set with a sealed probe pool.'}, null, 2) + '\n');
console.log(JSON.stringify({cases: cases.length, of: source.length, rejected}));
