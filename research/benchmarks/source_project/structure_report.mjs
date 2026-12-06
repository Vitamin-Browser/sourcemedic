/**
 * Post-hoc structure agreement of the answers of one run (plan 15.9). Additive and opt-in: reads a frozen case set and a run directory, never changes either.
 *
 *   node structure_report.mjs CASES_DIR RUN_DIR CONDITION   ->  JSON array of {id, family, profile, passed, restored, vsAuthored, vsCompiled}
 *
 * vsAuthored/vsCompiled: structure.mjs agreement of the answer's source with the case's private authored source and with the compiled primary unit shown to the model.
 */
import fs from 'node:fs';
import path from 'node:path';
import {structureReport} from './structure.mjs';

const [casesDir, runDir, condition] = process.argv.slice(2);
if (!casesDir || !runDir || !condition) throw Error('usage: structure_report.mjs CASES_DIR RUN_DIR CONDITION');
const lines = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const cases = new Map(lines(path.join(casesDir, 'cases.jsonl')).map(c => [c.id, c]));
const responses = new Map(lines(path.join(runDir, 'responses.jsonl')).map(r => [r.id, r]));
const out = [];
for (const r of lines(path.join(runDir, 'results.jsonl'))) {
  const c = cases.get(r.id);
  if (!c) continue;
  let source = null;
  try { const v = JSON.parse(responses.get(r.id)?.raw ?? 'null'); source = typeof v?.source === 'string' ? v.source : null; } catch {}
  const compiled = (c.user?.[condition]?.compiled_units ?? []).find(u => u.primary)?.code ?? null;
  const s = source ? structureReport({candidate: source, authored: c.oracle?.authoredSource, compiled, language: c.language ?? 'js', authoredLanguage: c.oracle?.authoredLanguage ?? c.language ?? 'js'}) : {vsAuthored: null, vsCompiled: null};
  out.push({id: r.id, family: c.family, profile: c.profile, passed: Boolean(r.grade?.passed), restored: Boolean(r.grade?.restored), ...s});
}
process.stdout.write(JSON.stringify(out) + '\n');
