#!/usr/bin/env node
/**
 * String-array resolution of obfuscated source-project rows (deterministic front-end, version 1).
 *
 *   node scripts/preprocess_obfuscated_rows.mjs --rows DIR [DIR ...] --output DIR
 *        [--profile obfuscated-control-flow | --all-profiles] [--limit N] [--require-exercised] [--no-qualify]
 *
 * For every input row whose compiled units carry javascript-obfuscator string-array machinery with resolvable decoder calls, a DERIVED
 * row is written: all original keys kept, `user.compiled_units` replaced by the resolved units, `user.external_bindings` pruned of names
 * whose helper units were dropped, `id` = original id + '-sr1', and `provenance.preprocess` added (every other provenance field,
 * the split included, is kept). Equivalence against the original row is MANDATORY (checkEquivalence: return values, argument
 * mutation and stub-call logs on selection pools 11 and 97, never 4099); a row that fails it is dropped and listed in
 * equivalence_failed.jsonl with the reason.
 *
 * Output directory:
 *   rows-<input file name>        derived rows, one file per input file (the name pattern verify_teachers.py loads)
 *   unresolved.jsonl              rows where nothing could be resolved, with the reason
 *   equivalence_failed.jsonl      derived rows dropped by the equivalence check, with the reason
 *   preprocess-report.jsonl       one measurement record per input row (private; contains no source text)
 *   summary.json                  aggregates (private working file, not a public aggregate)
 * Sidecar names deliberately do not start with `rows-`, so loaders that glob rows-*.jsonl never read them as rows.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {resolveStringArrays, checkEquivalence, collectStringLiterals, TOOL_NAME, TOOL_VERSION} from '../benchmarks/source_project/deobfuscate_units.mjs';
const traverse = traverseModule.default || traverseModule;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_FILE = path.resolve(HERE, '../benchmarks/source_project/deobfuscate_units.mjs');
const TOOL_REL = 'research/benchmarks/source_project/deobfuscate_units.mjs';
export const ID_SUFFIX = '-sr1';

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readRows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); // not splitlines(): U+2028 may appear raw
const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

/** Distinct string-literal values (>= 3 chars) of an authored target, as the compiled output would carry them as literals. */
export function targetLiterals(source, language) {
  const plugins = language === 'ts' ? ['typescript'] : language === 'tsx' ? ['typescript', 'jsx'] : ['jsx'];
  let ast;
  try { ast = parse(source, {sourceType: 'module', plugins, errorRecovery: true, allowReturnOutsideFunction: true}); }
  catch { try { ast = parse(source, {sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true}); } catch { return null; } }
  const values = new Set();
  const typeOnly = new Set(['TSLiteralType', 'ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'TSExternalModuleReference', 'TSModuleDeclaration', 'TSImportType']);
  traverse(ast, {
    StringLiteral(p) { if (!typeOnly.has(p.parent.type)) values.add(p.node.value); },
    TemplateElement(p) { if (typeof p.node.value.cooked === 'string') values.add(p.node.value.cooked); },
    JSXText(p) { const text = p.node.value.trim(); if (text && !/\n/.test(text)) values.add(text); },
  });
  traverse.cache?.clear?.();
  return [...values].filter(v => v.length >= 3);
}

function availability(row, resolvedUnits, resolveReport) {
  const targets = targetLiterals(row.target?.source ?? '', row.language ?? row.target?.language ?? 'tsx');
  if (!targets) return null;
  const dropped = new Set((resolveReport?.dropped ?? []).map(d => d.emission_order));
  const original = row.user.compiled_units;
  const primaryOnly = units => units.filter(u => u.primary);
  const share = (units) => { const have = collectStringLiterals(units); return targets.filter(t => have.has(t)).length; };
  return {
    target_literals: targets.length,
    original_all_units: share(original),
    original_ordinary_units: share(original.filter(u => !dropped.has(u.emission_order))),
    original_primary: share(primaryOnly(original)),
    resolved_all_units: resolvedUnits ? share(resolvedUnits) : null,
    resolved_primary: resolvedUnits ? share(primaryOnly(resolvedUnits)) : null,
  };
}

function derive(row, units, report, toolSha) {
  const pruned = new Set(report.dropped_names);
  const user = {...row.user, compiled_units: units};
  if (Array.isArray(row.user.external_bindings)) user.external_bindings = row.user.external_bindings.filter(n => !pruned.has(n));
  const provenance = {...row.provenance, preprocess: {name: TOOL_NAME, version: TOOL_VERSION, tool: TOOL_REL, tool_sha256: toolSha, source_row_id: row.id}};
  return {...row, id: row.id + ID_SUFFIX, user, provenance};
}

function parseArgs(argv) {
  const args = {rows: [], output: null, profile: 'obfuscated-control-flow', limit: 0, requireExercised: false, qualify: true};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rows') { while (argv[i + 1] && !argv[i + 1].startsWith('--')) args.rows.push(argv[++i]); }
    else if (a === '--output') args.output = argv[++i];
    else if (a === '--profile') args.profile = argv[++i];
    else if (a === '--all-profiles') args.profile = null;
    else if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--require-exercised') args.requireExercised = true;
    else if (a === '--no-qualify') args.qualify = false;
    else throw new Error('unknown argument ' + a);
  }
  if (!args.rows.length || !args.output) throw new Error('usage: --rows DIR... --output DIR');
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.output, {recursive: true});
  for (const f of fs.readdirSync(args.output)) {
    if (/^rows-.*\.jsonl$/.test(f) || ['unresolved.jsonl', 'equivalence_failed.jsonl', 'preprocess-report.jsonl', 'summary.json'].includes(f)) {
      throw new Error(`output directory already holds ${f}: refusing to overwrite existing results (choose a new directory)`);
    }
  }
  const toolSha = sha256(TOOL_FILE);
  const files = args.rows.flatMap(dir => fs.readdirSync(dir).filter(f => /^rows-.*\.jsonl$/.test(f)).sort().map(f => path.join(dir, f)));
  const unresolved = [], failed = [], records = [];
  const outputs = new Map();
  let seen = 0, skippedProfile = 0;
  const t0 = Date.now();
  for (const file of files) {
    const derivedRows = [];
    outputs.set(path.basename(file), derivedRows);
    for (const row of readRows(file)) {
      if (args.limit && seen >= args.limit) break;
      if (args.profile && row.profile !== args.profile) { skippedProfile++; continue; }
      seen++;
      const started = Date.now();
      const base = {id: row.id, family: row.family, file: path.basename(file), split: row.split};
      let result;
      try { result = resolveStringArrays(row.user.compiled_units, {executionMode: row.user.execution_mode ?? 'sloppy'}); }
      catch (error) { result = {units: row.user.compiled_units, report: {status: 'error', reason: 'resolver_exception:' + String(error.message).slice(0, 120), calls: {total: 0, resolved: 0, unresolved: 0, by_reason: {}}, dropped: [], dropped_names: [], chars_before: 0, chars_after: 0}}; }
      const {units, report} = result;
      const record = {...base, status: report.status, reason: report.reason, calls: report.calls, dropped: report.dropped.length, kept_helpers: report.kept_helpers?.length ?? 0, folded: report.folded ?? 0,
        aliases_removed: report.aliases_removed ?? 0, chars_before: report.chars_before, chars_after: report.chars_after, units_before: row.user.compiled_units.length, units_after: units.length,
        evaluation_error: report.evaluation?.error ?? null, missing_decoder_names: report.missing_decoder_names?.length ?? 0, derived: false, equivalence: null};
      if (report.calls.resolved === 0) {
        record.literals = availability(row, null, report);
        unresolved.push({...base, status: report.status, reason: report.reason, calls: report.calls});
      } else {
        const user = {...row.user, compiled_units: units};
        let equivalence;
        try { equivalence = checkEquivalence(row.user, user, {qualify: args.qualify}); }
        catch (error) { equivalence = {ok: false, status: 'mismatch', reason: 'equivalence_exception:' + String(error.message).slice(0, 120), strength: null, seeds: {}}; }
        record.equivalence = {status: equivalence.status, strength: equivalence.strength, stub: equivalence.stub ?? null, reason: equivalence.reason, seeds: equivalence.seeds};
        const weak = equivalence.status === 'unverifiable' || equivalence.strength === 'unexercised';
        record.literals = availability(row, units, report);
        if (!equivalence.ok || (args.requireExercised && weak)) {
          failed.push({...base, status: report.status, reason: equivalence.ok ? 'not_exercised_or_unverifiable:' + (equivalence.reason ?? equivalence.strength) : equivalence.reason, equivalence: record.equivalence});
        } else {
          derivedRows.push(derive(row, units, report, toolSha));
          record.derived = true;
          record.derived_id = row.id + ID_SUFFIX;
        }
      }
      record.ms = Date.now() - started;
      records.push(record);
      if (records.length % 25 === 0) console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${records.length} rows, derived ${records.filter(r => r.derived).length}, failed ${failed.length}`);
    }
  }
  for (const [name, rows] of outputs) fs.writeFileSync(path.join(args.output, name), rows.map(r => JSON.stringify(r) + '\n').join(''));
  const lines = list => list.map(x => JSON.stringify(x) + '\n').join('');
  fs.writeFileSync(path.join(args.output, 'unresolved.jsonl'), lines(unresolved));
  fs.writeFileSync(path.join(args.output, 'equivalence_failed.jsonl'), lines(failed));
  fs.writeFileSync(path.join(args.output, 'preprocess-report.jsonl'), lines(records));
  const summary = summarize(records, {skippedProfile, toolSha, tool: TOOL_REL, version: TOOL_VERSION, seconds: (Date.now() - t0) / 1000});
  fs.writeFileSync(path.join(args.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}

export function summarize(records, extra = {}) {
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  const withCalls = records.filter(r => r.calls.total > 0);
  const by = status => withCalls.filter(r => r.status === status).length;
  const fully = withCalls.filter(r => r.status === 'full' && r.kept_helpers === 0);
  const equivalenceRows = records.filter(r => r.equivalence);
  const statusCounts = {};
  for (const r of equivalenceRows) { const k = r.equivalence.status === 'identical' ? 'identical_' + r.equivalence.strength : r.equivalence.status; statusCounts[k] = (statusCounts[k] ?? 0) + 1; }
  const derived = records.filter(r => r.derived);
  const lit = records.filter(r => r.literals && r.literals.target_literals > 0);
  const litDerived = lit.filter(r => r.derived);
  const frac = (rows, key) => { const t = sum(rows.map(r => r.literals.target_literals)); return t ? sum(rows.map(r => r.literals[key] ?? 0)) / t : null; };
  const macro = (rows, key) => rows.length ? sum(rows.map(r => (r.literals[key] ?? 0) / r.literals.target_literals)) / rows.length : null;
  return {
    ...extra,
    input_rows: records.length,
    rows_with_decoder_calls: withCalls.length,
    rows_with_decoder_machinery_but_no_calls: records.filter(r => r.calls.total === 0 && r.status !== 'no_machinery').length,
    rows_without_machinery: records.filter(r => r.status === 'no_machinery').length,
    rows_whose_decoder_is_not_in_the_units: records.filter(r => r.status === 'no_machinery' && r.missing_decoder_names > 0).length,
    resolved_fully_and_helpers_dropped: fully.length,
    resolved_fully: by('full'),
    resolved_partially: by('partial'),
    not_resolved: by('none_resolved'),
    resolver_errors: records.filter(r => r.status === 'error').length,
    decoder_calls: {total: sum(withCalls.map(r => r.calls.total)), resolved: sum(withCalls.map(r => r.calls.resolved)), unresolved: sum(withCalls.map(r => r.calls.unresolved))},
    unresolved_reasons: withCalls.reduce((acc, r) => { for (const [k, v] of Object.entries(r.calls.by_reason ?? {})) acc[k] = (acc[k] ?? 0) + v; return acc; }, {}),
    derived_rows: derived.length,
    equivalence: {checked: equivalenceRows.length, passed: equivalenceRows.filter(r => r.derived).length, mismatches: equivalenceRows.filter(r => !r.derived).length, statuses: statusCounts},
    compiled_chars_derived_rows: {before: sum(derived.map(r => r.chars_before)), after: sum(derived.map(r => r.chars_after)), median_before: median(derived.map(r => r.chars_before)), median_after: median(derived.map(r => r.chars_after))},
    compiled_chars_all_rows_with_calls: {before: sum(withCalls.map(r => r.chars_before)), after: sum(withCalls.map(r => r.chars_after))},
    target_literal_availability: {
      rows_with_target_literals: lit.length, derived_rows_with_target_literals: litDerived.length,
      derived_rows_micro: {original_all_units: frac(litDerived, 'original_all_units'), original_ordinary_units: frac(litDerived, 'original_ordinary_units'), original_primary: frac(litDerived, 'original_primary'),
        resolved_all_units: frac(litDerived, 'resolved_all_units'), resolved_primary: frac(litDerived, 'resolved_primary')},
      derived_rows_macro: {original_all_units: macro(litDerived, 'original_all_units'), original_ordinary_units: macro(litDerived, 'original_ordinary_units'), original_primary: macro(litDerived, 'original_primary'),
        resolved_all_units: macro(litDerived, 'resolved_all_units'), resolved_primary: macro(litDerived, 'resolved_primary')},
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
