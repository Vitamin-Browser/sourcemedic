/**
 * Inference-time deterministic front-end for one learner prompt (plan sections 15.7 and 16):
 * reads the user prompt JSON from stdin, resolves obfuscator string-array decoder calls, optionally runs
 * sandboxed webcrack control-flow unflattening / unminification (`--unflatten`, `--unminify`), verifies
 * behavior equivalence on the selection pools (11 and 97, never 4099), and writes
 * {user, applied, reason, calls, equivalence, webcrack?} to stdout.
 *
 *   node resolve_prompt.mjs [--no-check] [--unflatten] [--unminify] < prompt.json > result.json
 *
 * Default behavior (no flags) is bit-identical to v1 (string-array resolution only). Any stage that fails
 * equivalence or raises falls back cleanly to the last verified prompt, never worsening the input.
 */
import fs from 'node:fs';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import generateModule from '@babel/generator';
import {runIsolated} from '../../../service/src/isolated_execution.mjs';
import {simplifyAst, normalizeControlFlow, liftJsxCalls} from '../../../service/src/deterministic_lifter.mjs';
import {detectJsxRuntime} from './jsx_runtime.mjs';
import {resolveStringArrays, checkEquivalence, TOOL_NAME, TOOL_VERSION} from './deobfuscate_units.mjs';
const generate = generateModule.default || generateModule;
const traverse = traverseModule.default || traverseModule;

/** Fixed javascript-obfuscator shim to activate webcrack's deobfuscate pass after string-array resolution. */
const WEBCRACK_SHIM = "var _0x355ae2=_0x561a;function _0x561a(_0x497be2,_0x228465){_0x497be2=_0x497be2-0xf2;var _0x5289e7=_0x5289();var _0x561aa9=_0x5289e7[_0x497be2];if(_0x561a['NnvKwc']===undefined){var _0x1e34ab=function(_0x5d5a9e){var _0x1df5d2='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=';var _0x3f7b7c='',_0x266250='';for(var _0x4f7559=0x0,_0x5111dc,_0x39a1c7,_0x3375a5=0x0;_0x39a1c7=_0x5d5a9e['charAt'](_0x3375a5++);~_0x39a1c7&&(_0x5111dc=_0x4f7559%0x4?_0x5111dc*0x40+_0x39a1c7:_0x39a1c7,_0x4f7559++%0x4)?_0x3f7b7c+=String['fromCharCode'](0xff&_0x5111dc>>(-0x2*_0x4f7559&0x6)):0x0){_0x39a1c7=_0x1df5d2['indexOf'](_0x39a1c7);}for(var _0x19aecb=0x0,_0x5de3f6=_0x3f7b7c['length'];_0x19aecb<_0x5de3f6;_0x19aecb++){_0x266250+='%'+('00'+_0x3f7b7c['charCodeAt'](_0x19aecb)['toString'](0x10))['slice'](-0x2);}return decodeURIComponent(_0x266250);};_0x561a['eROkcS']=_0x1e34ab,_0x561a['FYDNUE']={},_0x561a['NnvKwc']=!![];}var _0x33154e=_0x5289e7[0x0];_0x561a['HAhlJh']!==_0x33154e&&(_0x561a['FYDNUE']={},_0x561a['HAhlJh']=_0x33154e);var _0x55d372=_0x561a['FYDNUE'][_0x497be2];return _0x55d372===undefined?(_0x561aa9=_0x561a['eROkcS'](_0x561aa9),_0x561a['FYDNUE'][_0x497be2]=_0x55d372=_0x561aa9):_0x561aa9=_0x55d372,_0x561aa9;}function _0x5289(){var _0x212043=['nJe1otmZs05iwuv5','nJe2y3zMCM5b','yw5VDgHLCIbZAgLTihn0CMLUzW','mZy1ntu1vfPuuLfx','mtm1owLKAKnHzW','mZLyzu9btxK','nLLAswfUra','mJC0mJCWwe1Tvwjw','ntKZmtzvA2vpC2y','mJK4nJqXn0rPBgjSyG','mti5ndm0nNfuqM13rW','C2HPBs1ZDhjPBMCTB25L','ndC0ntz0uw1Aq3O'];_0x5289=function(){return _0x212043;};return _0x5289();}(function(_0xc47b47,_0x365a22){var _0x35acc1=_0x561a,_0x1a1a1f=_0xc47b47();while(!![]){try{var _0x293df8=parseInt(_0x35acc1(0xf6))/0x1+parseInt(_0x35acc1(0xf3))/0x2+parseInt(_0x35acc1(0xfb))/0x3*(parseInt(_0x35acc1(0xfe))/0x4)+parseInt(_0x35acc1(0xf9))/0x5+-parseInt(_0x35acc1(0xfc))/0x6*(parseInt(_0x35acc1(0xf2))/0x7)+-parseInt(_0x35acc1(0xf5))/0x8*(-parseInt(_0x35acc1(0xfa))/0x9)+-parseInt(_0x35acc1(0xfd))/0xa*(parseInt(_0x35acc1(0xf7))/0xb);if(_0x293df8===_0x365a22)break;else _0x1a1a1f['push'](_0x1a1a1f['shift']());}catch(_0x534dab){_0x1a1a1f['push'](_0x1a1a1f['shift']());}}}(_0x5289,0x70d67));var __shim_marker__=_0x355ae2(0xf4)+typeof __shimx__,__shim2__=_0x355ae2(0xf8);";
const SHIM_NAMES = new Set(['__shim_marker__', '__shim2__']);
const WRAPS = [code => code, code => `var ${code};`, code => `var __sr_c=(${code});`];
const normalized = text => { try { return generate(parse(text, {sourceType: 'script', allowReturnOutsideFunction: true}), {compact: true, comments: false}).code; } catch { return null; } };

export function transformPrimaryWebcrack(code, {deobfuscate = true, unminify = false, timeoutMs = 20000} = {}) {
  let which = -1, text = null;
  for (let i = 0; i < WRAPS.length && which < 0; i++) {
    try { parse(WRAPS[i](code), {sourceType: 'script', allowReturnOutsideFunction: true}); which = i; text = WRAPS[i](code); } catch {}
  }
  if (which < 0) return {ok: false, reason: 'unparseable_primary'};
  const input = (deobfuscate ? WEBCRACK_SHIM + '\n' : '') + text + (/[;}]\s*$/.test(text) ? '' : ';');
  let out;
  try { out = runIsolated('webcrack', {code: input, options: {jsx: false, unpack: false, deobfuscate, unminify, mangle: false}}, {timeoutMs}); }
  catch (error) { return {ok: false, reason: 'webcrack_failed:' + String(error.message).slice(0, 100)}; }
  let ast;
  try { ast = parse(out.code, {sourceType: 'script', allowReturnOutsideFunction: true}); } catch { return {ok: false, reason: 'webcrack_output_unparseable'}; }
  const isShim = s => s.type === 'VariableDeclaration' && s.declarations.every(d => d.id.type === 'Identifier' && SHIM_NAMES.has(d.id.name));
  const rest = ast.program.body.filter(s => !isShim(s));
  if (rest.length !== 1) return {ok: false, reason: 'unexpected_output_shape:' + rest.length};
  const s = rest[0];
  let next;
  if (which === 0) { next = out.code.slice(s.start, s.end); if (s.type === 'ExpressionStatement') next = next.replace(/;\s*$/, ''); }
  else if (s.type === 'FunctionDeclaration' && which === 2 && s.id?.name === '__sr_c') next = out.code.slice(s.start, s.end).replace(/^((?:async\s+)?function\s*\*?\s*)__sr_c/, '$1');
  else if (s.type === 'FunctionDeclaration' && which === 1) next = out.code.slice(s.start, s.end);
  else if (s.type === 'VariableDeclaration' && s.declarations.length === 1) next = which === 1 ? out.code.slice(s.declarations[0].start, s.declarations[0].end) : out.code.slice(s.declarations[0].init.start, s.declarations[0].init.end);
  else return {ok: false, reason: 'unexpected_output_statement:' + s.type};
  return {ok: true, code: next, changed: normalized(WRAPS[which](code)) !== normalized(WRAPS[which](next))};
}

/**
 * Safe AST constant-folding, opaque-predicate & dead-branch simplifier (canonical implementation
 * lives in `service/src/deterministic_lifter.mjs`).
 */
export const simplifyPrimaryAst = simplifyAst;

export function resolvePrompt(prompt, {check = true, unflatten = false, unminify = false, simplify = false, normalizeCf = false, liftJsx = false} = {}) {
  const base = {tool: TOOL_NAME, version: TOOL_VERSION};
  if (!Array.isArray(prompt?.compiled_units)) return {...base, user: prompt, applied: false, reason: 'unexpected_prompt_shape', calls: null, equivalence: null};
  let result;
  try { result = resolveStringArrays(prompt.compiled_units, {executionMode: prompt.execution_mode ?? 'sloppy'}); }
  catch (error) { return {...base, user: prompt, applied: false, reason: 'resolver_exception', calls: null, equivalence: null}; }
  const calls = result.report.calls;
  let current = prompt, applied = false, reason = result.report.reason ?? result.report.status, equivalence = null;
  if (calls.resolved) {
    const resolved = {...prompt, compiled_units: result.units};
    if (Array.isArray(prompt.external_bindings)) {
      const pruned = new Set(result.report.dropped_names);
      resolved.external_bindings = prompt.external_bindings.filter(name => !pruned.has(name));
    }
    if (check) {
      try { equivalence = checkEquivalence(prompt, resolved); }
      catch (error) { return {...base, user: prompt, applied: false, reason: 'equivalence_exception', calls, equivalence: null}; }
      if (!equivalence.ok) return {...base, user: prompt, applied: false, reason: 'equivalence_' + (equivalence.reason ?? 'mismatch'), calls, equivalence: {status: equivalence.status, strength: equivalence.strength}};
      equivalence = {status: equivalence.status, strength: equivalence.strength};
    }
    current = resolved; applied = true; reason = result.report.status;
  }
  if (!unflatten && !unminify && !simplify && !normalizeCf && !liftJsx) {
    return {...base, user: current, applied, reason, calls, equivalence};
  }
  let webcrackInfo = null;
  if (unflatten || unminify) {
    const primary = current.compiled_units.find(u => u.primary);
    if (!primary) return {...base, user: current, applied, reason, calls, equivalence, webcrack: {applied: false, reason: 'no_primary'}};
    const wc = transformPrimaryWebcrack(primary.code, {deobfuscate: unflatten, unminify});
    if (wc.ok && wc.changed) {
      const nextUser = {...current, compiled_units: current.compiled_units.map(u => u.primary ? {...u, code: wc.code} : u)};
      let wcEq = null, eqOk = true;
      if (check) {
        try { wcEq = checkEquivalence(prompt, nextUser, {qualify: false}); eqOk = Boolean(wcEq.ok); }
        catch { eqOk = false; }
      }
      if (eqOk) {
        current = nextUser;
        applied = true;
        reason = reason && reason !== 'no_string_array_machinery' ? reason + '+webcrack' : 'webcrack';
        if (wcEq) equivalence = {status: wcEq.status, strength: wcEq.strength};
        webcrackInfo = {applied: true, deobfuscate: unflatten, unminify, equivalence: wcEq ? {status: wcEq.status, strength: wcEq.strength} : null};
      } else {
        webcrackInfo = {applied: false, reason: 'equivalence_' + (wcEq?.reason ?? 'mismatch')};
      }
    } else {
      webcrackInfo = {applied: false, reason: wc.ok ? 'formatting_only' : wc.reason};
    }
  }
  let simplifyInfo = null;
  if (simplify) {
    const primary = current.compiled_units.find(u => u.primary);
    if (primary) {
      const simp = simplifyPrimaryAst(primary.code);
      if (simp.ok && simp.changed) {
        const nextUser = {...current, compiled_units: current.compiled_units.map(u => u.primary ? {...u, code: simp.code} : u)};
        let sEq = null, eqOk = true;
        if (check) {
          try { sEq = checkEquivalence(prompt, nextUser, {qualify: false}); eqOk = Boolean(sEq.ok); }
          catch { eqOk = false; }
        }
        if (eqOk) {
          current = nextUser;
          applied = true;
          reason = reason && reason !== 'no_string_array_machinery' ? reason + '+simplify' : 'simplify';
          if (sEq) equivalence = {status: sEq.status, strength: sEq.strength};
          simplifyInfo = {applied: true, edits: simp.edits, equivalence: sEq ? {status: sEq.status, strength: sEq.strength} : null};
        } else {
          simplifyInfo = {applied: false, reason: 'equivalence_' + (sEq?.reason ?? 'mismatch')};
        }
      } else {
        simplifyInfo = {applied: false, reason: simp.ok ? 'unchanged' : simp.reason};
      }
    }
  }
  let normalizeInfo = null;
  if (normalizeCf) {
    const primary = current.compiled_units.find(u => u.primary);
    if (primary) {
      const norm = normalizeControlFlow(primary.code);
      if (norm.ok && norm.changed) {
        const nextUser = {...current, compiled_units: current.compiled_units.map(u => u.primary ? {...u, code: norm.code} : u)};
        let nEq = null, eqOk = true;
        if (check) {
          try { nEq = checkEquivalence(prompt, nextUser, {qualify: false}); eqOk = Boolean(nEq.ok); }
          catch { eqOk = false; }
        }
        if (eqOk) {
          current = nextUser;
          applied = true;
          reason = reason && reason !== 'no_string_array_machinery' ? reason + '+normalize_cf' : 'normalize_cf';
          if (nEq) equivalence = {status: nEq.status, strength: nEq.strength};
          normalizeInfo = {applied: true, edits: norm.edits, equivalence: nEq ? {status: nEq.status, strength: nEq.strength} : null};
        } else {
          normalizeInfo = {applied: false, reason: 'equivalence_' + (nEq?.reason ?? 'mismatch')};
        }
      } else {
        normalizeInfo = {applied: false, reason: norm.ok ? 'unchanged' : norm.reason};
      }
    }
  }
  let jsxLiftInfo = null;
  if (liftJsx) {
    const primary = current.compiled_units.find(u => u.primary);
    if (primary) {
      const supportText = current.compiled_units.filter(u => !u.primary).map(u => u.code).join('\n');
      const rt = detectJsxRuntime({supportText, primaryText: primary.code});
      const lifted = liftJsxCalls(primary.code, {jsxRuntime: rt.status === 'modeled' ? rt : null});
      if (lifted.ok && lifted.changed) {
        const nextUser = {...current, compiled_units: current.compiled_units.map(u => u.primary ? {...u, code: lifted.code} : u)};
        current = nextUser;
        applied = true;
        reason = reason && reason !== 'no_string_array_machinery' ? reason + '+lift_jsx' : 'lift_jsx';
        jsxLiftInfo = {applied: true, lifted: lifted.lifted, aliases: lifted.aliases};
      } else {
        jsxLiftInfo = {applied: false, reason: lifted.ok ? 'unchanged' : lifted.reason};
      }
    }
  }
  return {
    ...base, user: current, applied, reason, calls, equivalence,
    ...(webcrackInfo ? {webcrack: webcrackInfo} : {}),
    ...(simplifyInfo ? {simplify: simplifyInfo} : {}),
    ...(normalizeInfo ? {normalize_cf: normalizeInfo} : {}),
    ...(jsxLiftInfo ? {lift_jsx: jsxLiftInfo} : {}),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = fs.readFileSync(0, 'utf8');
  const out = resolvePrompt(JSON.parse(input), {
    check: !process.argv.includes('--no-check'),
    unflatten: process.argv.includes('--unflatten'),
    unminify: process.argv.includes('--unminify'),
    simplify: process.argv.includes('--simplify'),
    normalizeCf: process.argv.includes('--normalize-cf'),
    liftJsx: process.argv.includes('--lift-jsx'),
  });
  process.stdout.write(JSON.stringify(out) + '\n');
}
