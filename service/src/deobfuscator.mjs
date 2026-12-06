/**
 * Deterministic de-obfuscation (javascript-obfuscator string arrays, rotated decoders, control-flow
 * flattening) through webcrack in the isolated worker, with a map back to the input.
 */
import * as parser from '@babel/parser';
import { runIsolated } from './isolated_execution.mjs';
import { protectedRenameBindings } from './rename_hazards.mjs';

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'optionalChaining',
    'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy',
  ],
};

function parseSafe(code) {
  return parser.parse(code, PARSE_OPTS);
}

/**
 * Fast heuristic detector for javascript-obfuscator / js-confuser / packer / string-array / CFF obfuscation.
 */
export function detectObfuscation(code) {
  if (!code || code.length < 200) return false;
  const hexIds = code.match(/_0x[0-9a-f]{4,}/gi) || [];
  if (hexIds.length >= 6) return true;
  if (/\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\\u00[0-9a-f]{2}(?:\\u00[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\.split\(['"]\|['"]\)\s*;\s*(?:while|for)\s*\(/i.test(code)) return true;
  if (/parseInt\([^)]+\)\s*\/\s*0x[0-9a-f]+/i.test(code)) return true;
  // Dean Edwards packer: eval(function(p,a,c,k,e,d){...})
  if (/\beval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/.test(code)) return true;
  return false;
}

/**
 * Deterministic de-obfuscation via `webcrack` with strict AST parse verification.
 * Returns { ok, code, deobfuscated, orig_len, out_len }.
 */
export async function deobfuscateJs(code, { force = false, timeoutMs = 8000, withMap = false, sourceFileName = 'input.js' } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, deobfuscated: false, orig_len: 0, out_len: 0 };
  if (!force && !detectObfuscation(src)) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }
  try {
    if (protectedRenameBindings(parseSafe(src)).sourceSensitive) return { ok: true, code: src, deobfuscated: false, preserved_source_reflection: true };
  } catch { /* Invalid code is handled by the normal parse/extraction error path. */ }
  try {
    const res = runIsolated('webcrack', { code: src, options: {
      jsx: false, unpack: false, deobfuscate: true, unminify: true, mangle: false,
    }, withMap, sourceFileName }, { timeoutMs });
    const out = String(res?.code || '').trim();
    if (!out || out.length < Math.min(40, src.length * 0.1)) {
      return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
    }
    // Verify AST validity before accepting!
    parseSafe(out);
    return {
      ok: true,
      code: out,
      // Deobfuscated code (generated) -> input (source), when requested.
      map: withMap && res?.map && String(res.code) === out ? { ...res.map, file: undefined } : null,
      deobfuscated: true,
      orig_len: src.length,
      out_len: out.length,
    };
  } catch (err) {
    return {
      ok: true,
      code: src,
      deobfuscated: false,
      error: String(err?.message || err).slice(0, 120),
      orig_len: src.length,
      out_len: src.length,
    };
  }
}
