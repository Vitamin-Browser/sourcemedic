// Shipped-asset source maps: shipped tokens mapped back to readable workspace modules.
import * as parser from '@babel/parser';
import remapping from '@jridgewell/remapping';
import { GenMapping, addMapping, setSourceContent, toEncodedMap } from '@jridgewell/gen-mapping';
import { TraceMap, eachMapping } from '@jridgewell/trace-mapping';
import { PARSE_OPTS } from './parse.js';
import { normalizeJs } from './normalize.js';

function tokensOf(ast) {
  return (ast.tokens || [])
    .filter((tok) => tok?.loc?.start && tok.type?.label !== 'eof')
    .map((tok) => ({
      line: tok.loc.start.line,
      column: tok.loc.start.column,
      endLine: tok.loc.end?.line,
      endColumn: tok.loc.end?.column,
      kind: tok.type?.label === 'name' ? 'id' : String(tok.type?.label || 'tok'),
      value: String(tok.value ?? tok.type?.label ?? ''),
    }));
}

function lexSimple(code) {
  try {
    return tokensOf(parser.parse(String(code || ''), { ...PARSE_OPTS, tokens: true }));
  } catch {
    return null;
  }
}

function tokenIndex(tokens) {
  const byPos = new Map();
  for (const tok of tokens || []) byPos.set(`${tok.line}:${tok.column}`, tok);
  return byPos;
}

// Readable positions -> shipped positions, as a decoded TraceMap; null when unavailable.
function readableToShippedMap(shipped, mod) {
  if (!mod?.map) return null;
  let map = typeof mod.map === 'string' ? JSON.parse(mod.map) : mod.map;
  const sources = (map.sources || []).filter(Boolean);
  // A single-stage map (readable -> normalized) still names the workspace file as its source;
  // chain it through a fresh normalize map (normalized -> shipped).
  if (!sources.length || sources.every((src) => src === mod.path)) {
    const norm = normalizeJs(shipped, { sourceMap: true, sourceFileName: 'shipped.js' });
    if (!norm.ok || !norm.sourcemap) return null;
    map = remapping([map, norm.sourcemap], () => null);
  }
  return new TraceMap(map);
}

/**
 * Build a Source Map v3 mapping shipped asset tokens back to readable workspace module sources.
 * Positions come from inverting the readable module's own map (readable -> shipped); without one,
 * tokens are paired by index only when both token streams agree on every non-identifier token,
 * and no map is produced otherwise rather than a misaligned one.
 */
export function buildShippedMap({ shipped, file, modules = [] }) {
  const shippedTokens = lexSimple(shipped);
  if (!shippedTokens || !modules.length) {
    return { map: null, report: { ok: false, error: 'shipped_code_not_lexable' } };
  }
  const shippedByPos = tokenIndex(shippedTokens);
  const gen = new GenMapping({ file: file || undefined });
  let mapped = 0;
  let dropped = 0;
  const seen = new Set();
  for (const mod of modules) {
    setSourceContent(gen, mod.path, mod.code);
    const recTokens = lexSimple(mod.code);
    if (!recTokens) continue;
    let inverse = null;
    try { inverse = readableToShippedMap(shipped, mod); } catch { inverse = null; }
    if (inverse) {
      const recByPos = tokenIndex(recTokens);
      eachMapping(inverse, (m) => {
        if (m.originalLine == null || m.source == null) return;
        const rt = recByPos.get(`${m.generatedLine}:${m.generatedColumn}`);
        const st = shippedByPos.get(`${m.originalLine}:${m.originalColumn}`);
        // Only token starts that agree are trusted: identifiers pair with identifiers (they may be
        // renamed); everything else must be the same token (`true` never stands in for `!0`).
        if (!rt || !st || (rt.kind === 'id') !== (st.kind === 'id') || (rt.kind !== 'id' && rt.value !== st.value)) { dropped++; return; }
        const key = `${st.line}:${st.column}`;
        if (seen.has(key)) return;
        seen.add(key);
        const entry = {
          generated: { line: st.line, column: st.column },
          source: mod.path,
          original: { line: rt.line, column: rt.column },
        };
        if (rt.kind === 'id') entry.name = rt.value.replace(/^#/, '');
        addMapping(gen, entry);
        mapped++;
      });
      continue;
    }
    // No readable map: index pairing is only sound when the streams are token-for-token equal
    // up to identifier names (no normalization changed the token sequence).
    if (modules.length !== 1 || recTokens.length !== shippedTokens.length) continue;
    const aligned = recTokens.every((rt, i) => {
      const st = shippedTokens[i];
      return rt.kind === st.kind && (rt.kind === 'id' || rt.value === st.value);
    });
    if (!aligned) continue;
    for (let i = 0; i < recTokens.length; i++) {
      const st = shippedTokens[i];
      const rt = recTokens[i];
      const entry = {
        generated: { line: st.line, column: st.column },
        source: mod.path,
        original: { line: rt.line, column: rt.column },
      };
      if (rt.kind === 'id') entry.name = rt.value.replace(/^#/, '');
      addMapping(gen, entry);
      mapped++;
    }
  }
  if (!mapped) return { map: null, report: { ok: false, error: 'no_tokens_aligned' } };
  const map = toEncodedMap(gen);
  map.sourcesContent = map.sources.map((src) => modules.find((m) => m.path === src)?.code ?? null);
  return { map, report: { ok: true, mapped, dropped, total: shippedTokens.length } };
}
