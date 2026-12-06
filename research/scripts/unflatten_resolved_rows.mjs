#!/usr/bin/env node
/**
 * OPTIONAL second stage, never part of the default output: webcrack's control-flow clean-up applied to the primary unit of rows that
 * preprocess_obfuscated_rows.mjs already resolved.
 *
 *   node scripts/unflatten_resolved_rows.mjs --sr DIR --originals DIR [DIR ...] --output DIR [--limit N]
 *
 * webcrack's `deobfuscate` pass only runs when it finds a javascript-obfuscator string array, and the resolved primary has none left. The
 * pass is therefore activated with a fixed, self-contained obfuscator shim (two throw-away string constants) placed in front of the primary;
 * webcrack decodes and removes the shim itself, and its control-flow object / switch / dead-code transforms then run on the primary. The shim
 * statements are dropped again, the primary is cut out of the output, and the row is checked for behavior equivalence against the ORIGINAL
 * row (selection pools 11 and 97 only). webcrack runs inside the project's OS sandbox (runIsolated('webcrack'), no network or filesystem).
 *
 * Rows where webcrack changed only formatting are not written (they would duplicate the resolved row). Written rows get the id suffix `-sr1u`
 * (the resolved row's id plus `u`), keep every provenance field and record both stages in provenance.preprocess.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parse} from '@babel/parser';
import generateModule from '@babel/generator';
import {runIsolated} from '../../service/src/isolated_execution.mjs';
import {checkEquivalence} from '../benchmarks/source_project/deobfuscate_units.mjs';
import {primaryStatement} from '../benchmarks/source_project/unit_grade.mjs';
const generate = generateModule.default || generateModule;

const TOOL_REL = 'research/scripts/unflatten_resolved_rows.mjs';
const WEBCRACK_OPTIONS = {jsx: false, unpack: false, deobfuscate: true, unminify: false, mangle: false};
export const ID_SUFFIX = 'u';

/** javascript-obfuscator output (base64 string array, rotation, decoder) for `var __shim_marker__='shim-string-one'+typeof __shimx__; var __shim2__='another shim string'`; fixed text, so the run is deterministic. */
export const SHIM = "var _0x355ae2=_0x561a;function _0x561a(_0x497be2,_0x228465){_0x497be2=_0x497be2-0xf2;var _0x5289e7=_0x5289();var _0x561aa9=_0x5289e7[_0x497be2];if(_0x561a['NnvKwc']===undefined){var _0x1e34ab=function(_0x5d5a9e){var _0x1df5d2='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=';var _0x3f7b7c='',_0x266250='';for(var _0x4f7559=0x0,_0x5111dc,_0x39a1c7,_0x3375a5=0x0;_0x39a1c7=_0x5d5a9e['charAt'](_0x3375a5++);~_0x39a1c7&&(_0x5111dc=_0x4f7559%0x4?_0x5111dc*0x40+_0x39a1c7:_0x39a1c7,_0x4f7559++%0x4)?_0x3f7b7c+=String['fromCharCode'](0xff&_0x5111dc>>(-0x2*_0x4f7559&0x6)):0x0){_0x39a1c7=_0x1df5d2['indexOf'](_0x39a1c7);}for(var _0x19aecb=0x0,_0x5de3f6=_0x3f7b7c['length'];_0x19aecb<_0x5de3f6;_0x19aecb++){_0x266250+='%'+('00'+_0x3f7b7c['charCodeAt'](_0x19aecb)['toString'](0x10))['slice'](-0x2);}return decodeURIComponent(_0x266250);};_0x561a['eROkcS']=_0x1e34ab,_0x561a['FYDNUE']={},_0x561a['NnvKwc']=!![];}var _0x33154e=_0x5289e7[0x0];_0x561a['HAhlJh']!==_0x33154e&&(_0x561a['FYDNUE']={},_0x561a['HAhlJh']=_0x33154e);var _0x55d372=_0x561a['FYDNUE'][_0x497be2];return _0x55d372===undefined?(_0x561aa9=_0x561a['eROkcS'](_0x561aa9),_0x561a['FYDNUE'][_0x497be2]=_0x561aa9):_0x561aa9=_0x55d372,_0x561aa9;}function _0x5289(){var _0x212043=['nJe1otmZs05iwuv5','nJe2y3zMCM5b','yw5VDgHLCIbZAgLTihn0CMLUzW','mZy1ntu1vfPuuLfx','mtm1owLKAKnHzW','mZLyzu9btxK','nLLAswfUra','mJC0mJCWwe1Tvwjw','ntKZmtzvA2vpC2y','mJK4nJqXn0rPBgjSyG','mti5ndm0nNfuqM13rW','C2HPBs1ZDhjPBMCTB25L','ndC0ntz0uw1Aq3O'];_0x5289=function(){return _0x212043;};return _0x5289();}(function(_0xc47b47,_0x365a22){var _0x35acc1=_0x561a,_0x1a1a1f=_0xc47b47();while(!![]){try{var _0x293df8=parseInt(_0x35acc1(0xf6))/0x1+parseInt(_0x35acc1(0xf3))/0x2+parseInt(_0x35acc1(0xfb))/0x3*(parseInt(_0x35acc1(0xfe))/0x4)+parseInt(_0x35acc1(0xf9))/0x5+-parseInt(_0x35acc1(0xfc))/0x6*(parseInt(_0x35acc1(0xf2))/0x7)+-parseInt(_0x35acc1(0xf5))/0x8*(-parseInt(_0x35acc1(0xfa))/0x9)+-parseInt(_0x35acc1(0xfd))/0xa*(parseInt(_0x35acc1(0xf7))/0xb);if(_0x293df8===_0x365a22)break;else _0x1a1a1f['push'](_0x1a1a1f['shift']());}catch(_0x534dab){_0x1a1a1f['push'](_0x1a1a1f['shift']());}}}(_0x5289,0x70d67));var __shim_marker__=_0x355ae2(0xf4)+typeof __shimx__,__shim2__=_0x355ae2(0xf8);";
const SHIM_NAMES = new Set(['__shim_marker__', '__shim2__']);

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readRows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const normalized = (text, sourceType = 'script') => { try { return generate(parse(text, {sourceType, allowReturnOutsideFunction: true}), {compact: true, comments: false}).code; } catch { return null; } };

/** Candidate carriers of a primary unit, as in unit_grade.primaryStatement. */
const WRAPS = [code => code, code => `var ${code};`, code => `var __sr_c=(${code});`];

export function unflattenPrimary(code, {timeoutMs = 30000} = {}) {
  let which = -1, text = null;
  for (let i = 0; i < WRAPS.length && which < 0; i++) { try { parse(WRAPS[i](code), {sourceType: 'script', allowReturnOutsideFunction: true}); which = i; text = WRAPS[i](code); } catch { /* next carrier */ } }
  if (which < 0) return {ok: false, reason: 'unparseable_primary'};
  let out;
  try { out = runIsolated('webcrack', {code: SHIM + '\n' + text + (/[;}]\s*$/.test(text) ? '' : ';'), options: WEBCRACK_OPTIONS}, {timeoutMs}); }
  catch (error) { return {ok: false, reason: 'webcrack_failed:' + String(error.message).slice(0, 100)}; }
  let ast;
  try { ast = parse(out.code, {sourceType: 'script', allowReturnOutsideFunction: true}); } catch { return {ok: false, reason: 'webcrack_output_unparseable'}; }
  const isShim = s => s.type === 'VariableDeclaration' && s.declarations.every(d => d.id.type === 'Identifier' && SHIM_NAMES.has(d.id.name));
  const rest = ast.program.body.filter(s => !isShim(s));
  if (rest.length !== 1) return {ok: false, reason: 'unexpected_output_shape:' + rest.length};
  const s = rest[0];
  let next;
  if (which === 0) { next = out.code.slice(s.start, s.end); if (s.type === 'ExpressionStatement') next = next.replace(/;\s*$/, ''); }
  else if (s.type === 'FunctionDeclaration' && which === 2 && s.id?.name === '__sr_c') next = out.code.slice(s.start, s.end).replace(/^((?:async\s+)?function\s*\*?\s*)__sr_c/, '$1'); // webcrack turns `var f = function(){}` into a declaration
  else if (s.type === 'FunctionDeclaration' && which === 1) next = out.code.slice(s.start, s.end); // `var f = function(){}` became `function f(){}`
  else if (s.type === 'VariableDeclaration' && s.declarations.length === 1) next = which === 1 ? out.code.slice(s.declarations[0].start, s.declarations[0].end) : out.code.slice(s.declarations[0].init.start, s.declarations[0].init.end);
  else return {ok: false, reason: 'unexpected_output_statement:' + s.type};
  return {ok: true, code: next, changed: normalized(WRAPS[which](code)) !== normalized(WRAPS[which](next)), shell: which};
}

function main() {
  const argv = process.argv.slice(2), args = {sr: null, originals: [], output: null, limit: 0};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--sr') args.sr = argv[++i];
    else if (argv[i] === '--originals') { while (argv[i + 1] && !argv[i + 1].startsWith('--')) args.originals.push(argv[++i]); }
    else if (argv[i] === '--output') args.output = argv[++i];
    else if (argv[i] === '--limit') args.limit = Number(argv[++i]);
    else throw new Error('unknown argument ' + argv[i]);
  }
  if (!args.sr || !args.originals.length || !args.output) throw new Error('usage: --sr DIR --originals DIR... --output DIR');
  fs.mkdirSync(args.output, {recursive: true});
  if (fs.readdirSync(args.output).length) throw new Error('output directory is not empty: refusing to overwrite existing results');
  const originals = new Map();
  for (const dir of args.originals) for (const f of fs.readdirSync(dir).filter(f => /^rows-.*\.jsonl$/.test(f))) for (const row of readRows(path.join(dir, f))) originals.set(row.id, row);
  const toolSha = sha256(fileURLToPath(import.meta.url));
  const records = [];
  const t0 = Date.now();
  for (const f of fs.readdirSync(args.sr).filter(f => /^rows-.*\.jsonl$/.test(f)).sort()) {
    const written = [];
    for (const row of readRows(path.join(args.sr, f))) {
      if (args.limit && records.length >= args.limit) break;
      const source = originals.get(row.provenance?.preprocess?.source_row_id);
      const record = {id: row.id, file: f, status: null, reason: null, equivalence: null, chars_primary_before: null, chars_primary_after: null};
      records.push(record);
      if (!source) { record.status = 'skipped'; record.reason = 'original_row_not_found'; continue; }
      const primary = row.user.compiled_units.find(u => u.primary);
      record.chars_primary_before = primary.code.length;
      const result = unflattenPrimary(primary.code);
      if (!result.ok) { record.status = 'webcrack_failed'; record.reason = result.reason; continue; }
      record.chars_primary_after = result.code.length;
      if (!result.changed) { record.status = 'formatting_only'; continue; }
      const units = row.user.compiled_units.map(u => u.primary ? {...u, code: result.code} : u);
      const user = {...row.user, compiled_units: units};
      let equivalence;
      try { equivalence = checkEquivalence(source.user, user, {qualify: false}); }
      catch (error) { equivalence = {ok: false, status: 'mismatch', reason: 'equivalence_exception:' + String(error.message).slice(0, 100)}; }
      record.equivalence = {status: equivalence.status, strength: equivalence.strength ?? null, stub: equivalence.stub ?? null, reason: equivalence.reason ?? null};
      if (!equivalence.ok) { record.status = 'equivalence_failed'; record.reason = equivalence.reason; continue; }
      record.status = 'unflattened';
      written.push({...row, id: row.id + ID_SUFFIX, user, provenance: {...row.provenance, preprocess: {name: 'string-array-resolution+webcrack-control-flow', version: 1, tool: TOOL_REL, tool_sha256: toolSha,
        source_row_id: row.provenance.preprocess.source_row_id, stages: [row.provenance.preprocess, {name: 'webcrack-deobfuscate', webcrack_version: '2.16.0', activated_by: 'fixed obfuscator shim'}]}}});
      if (records.length % 25 === 0) console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${records.length} rows`);
    }
    fs.writeFileSync(path.join(args.output, f), written.map(r => JSON.stringify(r) + '\n').join(''));
  }
  fs.writeFileSync(path.join(args.output, 'unflatten-report.jsonl'), records.map(r => JSON.stringify(r) + '\n').join(''));
  const count = s => records.filter(r => r.status === s).length;
  const changed = records.filter(r => ['unflattened', 'equivalence_failed'].includes(r.status));
  const summary = {tool: TOOL_REL, tool_sha256: toolSha, seconds: (Date.now() - t0) / 1000, resolved_rows_in: records.length, webcrack_failed: count('webcrack_failed'), formatting_only: count('formatting_only'),
    structurally_changed: changed.length, equivalence_preserved: count('unflattened'), equivalence_failed: count('equivalence_failed'), skipped: count('skipped'),
    equivalence_preserved_fraction_of_changed: changed.length ? count('unflattened') / changed.length : null,
    equivalence_statuses: changed.reduce((a, r) => { const k = r.equivalence ? r.equivalence.status + (r.equivalence.strength ? ':' + r.equivalence.strength : '') : 'none'; a[k] = (a[k] ?? 0) + 1; return a; }, {}),
    failure_reasons: records.filter(r => ['webcrack_failed', 'equivalence_failed'].includes(r.status)).reduce((a, r) => { const k = String(r.reason).split(':')[0]; a[k] = (a[k] ?? 0) + 1; return a; }, {})};
  fs.writeFileSync(path.join(args.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
