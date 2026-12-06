/**
 * Persistent verification worker: one JSON request per stdin line, one JSON reply per stdout line.
 *   {op:'prepare', id, row}                       -> {id, ok, reason?, strength?}
 *   {op:'check', id, raw, feedback?, names?}      -> {id, ...result}     (prepare first; names:true adds `names` = agreement with the row's
 *                                                  authored target, plus `structure` = control-flow/expression structure agreement with the authored and compiled code (benchmarks/source_project/structure.mjs), for TRAINING-row reward shaping only)
 *   {op:'drop', id}
 * Keeps up to MAX prepared oracles (LRU) so many candidates per case reuse one reference.
 */
import readline from 'node:readline';
import {rowToOracle, makeChecker} from './row_cases.mjs';
import {nameAgreement} from './restoration.mjs';
import {structureReport} from './structure.mjs';

const MAX = 64, prepared = new Map();
const lines = readline.createInterface({input: process.stdin});
for await (const line of lines) {
  if (!line.trim()) continue;
  let reply;
  try {
    const request = JSON.parse(line);
    if (request.op === 'prepare') {
      const opts = {};
      if (request.decoderGate) opts.decoderGate = request.decoderGate;
      if (request.allowAsync) opts.allowAsync = true;
      if (request.probePack) opts.probePack = request.probePack;
      if (request.modelCompilerCache) opts.modelCompilerCache = true;
      const q = rowToOracle(request.row, opts);
      if (q.ok) {
        prepared.set(request.id, {check: makeChecker(q.oracle, request.row.language ?? request.row.user.requested_language), authored: request.row.target?.source ?? null, compiled: (request.row.user?.compiled_units ?? []).find(u => u.primary)?.code ?? null, language: request.row.language ?? request.row.user.requested_language});
        if (prepared.size > MAX) prepared.delete(prepared.keys().next().value);
      }
      reply = {id: request.id, ok: q.ok, reason: q.reason ?? null, detail: q.detail ?? null, strength: q.strength ?? null, imports: q.oracle?.imports ?? null};
    } else if (request.op === 'check') {
      const entry = prepared.get(request.id);
      if (!entry) reply = {id: request.id, error: 'not_prepared'};
      else {
        reply = {id: request.id, ...entry.check(request.raw, {feedback: request.feedback !== false, maxTokens: request.maxTokens ?? null})};
        if (request.names && entry.authored) {
          let candidate = null;
          try { candidate = JSON.parse(request.raw)?.source ?? null; } catch {}
          if (typeof candidate === 'string') reply.names = nameAgreement(candidate, entry.authored, {candidateLanguage: entry.language, authoredLanguage: entry.language, candidateEntry: reply.entry ?? null});
          if (typeof candidate === 'string') { try { reply.structure = structureReport({candidate, authored: entry.authored, compiled: entry.compiled, language: entry.language}); } catch { reply.structure = null; } }
        }
      }
    } else if (request.op === 'drop') { prepared.delete(request.id); reply = {id: request.id, ok: true}; }
    else reply = {error: 'unknown_op'};
  } catch (error) { reply = {error: String(error.message).split('\n')[0].slice(0, 200)}; }
  process.stdout.write(JSON.stringify(reply) + '\n');
}
