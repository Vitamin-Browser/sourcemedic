/**
 * Apply the existing verified mechanical normalizer (H2) to the linked cases, once, before
 * sampling. Normalization is verified against the shipped compiled code on two probe pools;
 * when it cannot be verified the original input is kept and the reason recorded.
 *   node normalize_cases.mjs CASES_DIR OUTPUT_JSONL
 */
import fs from 'node:fs';
import {normalizeInput} from '../oss_source/normalize_input.mjs';
const [dir, output] = process.argv.slice(2);
const cases = fs.readFileSync(dir + '/cases.jsonl', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const out = [];
for (const c of cases) {
  const unit = c.user.linked;
  const started = Date.now();
  const result = await normalizeInput(unit);
  const record = {id: c.id, profile: c.profile, changed: result.changed, reason: result.reason ?? null, elapsedMs: Date.now() - started,
    inputChars: unit.compiled_units.reduce((s, u) => s + u.code.length, 0)};
  if (result.changed) {
    // The normalized function is closed: nothing remains outside the unit.
    record.unit = {...result.unit, external_bindings: [], context_kind: 'mechanically normalized emitted function; verified against the shipped implementation on two probe pools'};
    record.normalizedChars = result.normalizedChars;
  }
  out.push(record);
  console.error(JSON.stringify({id: c.id.slice(-8), profile: c.profile, changed: result.changed, reason: record.reason}));
}
fs.writeFileSync(output, out.map(r => JSON.stringify(r)).join('\n') + '\n');
