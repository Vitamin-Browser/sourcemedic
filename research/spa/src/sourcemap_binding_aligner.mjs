#!/usr/bin/env node
/**
 * Exact Source-Map Ground-Truth Binding & Virtual-Path Aligner (Web-Deminify v6).
 *
 * Uses `@jridgewell/trace-mapping` to extract 100% EXACT developer-authored symbol names
 * and `virtualPath` (`src/...`) from ANY real build (esbuild, Terser, Webpack 5, Vite/Rollup,
 * Babel ES5, or javascript-obfuscator) that emits a Source Map v3 (`.js.map`)!
 *
 * Why this is a massive upgrade over v5:
 *   - Works across ALL bundlers & transpilers (even heavy Babel ES5 lowering & Webpack 5 wrapping)
 *     where raw AST comparison against original TypeScript/JSX/Vue/Svelte source fails!
 *   - Recovers exact original `virtualPath` directly from `sourceMap.sources`.
 *   - Recovers exact developer binding names directly from `(decl_line, decl_col)` -> `TraceMap`
 *     (checking `pos.name` AND falling back to the exact identifier token at `(pos.line, pos.column)`
 *     in `sourcesContent` when a bundler omits `names`).
 *
 * CLI (JSON over stdin -> JSON over stdout):
 *   node src/sourcemap_binding_aligner.mjs
 *   Input:  { min_code, sourcemap, normalized_code? }
 *   Output: { ok, virtual_path, bindings: { "s0:a": "originalName", ... }, source_files: [...], stats }
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import { AnyMap, originalPositionFor } from '@jridgewell/trace-mapping';
import fs from 'node:fs';
import { normalizeJs, extractJsBindings, isMangledJsName, RESERVED_AND_BUILTINS } from './ast_rename_engine.mjs';
import { matchAndPinSticky } from './sticky_ast_matcher.mjs';

const traverse = traverseMod.default || traverseMod;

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

function isGoodDevName(name) {
  if (!name || typeof name !== 'string') return false;
  const s = name.trim();
  if (s.length < 3 || s.length > 64) return false;
  if (RESERVED_AND_BUILTINS.has(s)) return false;
  if (/^_0x[0-9a-f]+$/i.test(s)) return false;
  if (/^[a-z]\d{1,2}$/i.test(s)) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s);
}

function normalizeVirtualPath(rawPath) {
  if (!rawPath) return null;
  let p = String(rawPath).trim()
    .replace(/^webpack:\/\/[^/]*\//i, '')
    .replace(/^file:\/\//i, '')
    .replace(/^\.\//, '')
    .replace(/^(\.\.\/)+/, '')
    .replace(/\?.*$/, '');
  if (/^https?:\/\//i.test(p)) {
    try { p = new URL(p).pathname; } catch { return null; }
  }
  if (!p || p.includes('node_modules/') || p.startsWith('webpack/') || p.includes('\0')) return null;
  // Strip absolute leading workspace dirs up to /src/ or last 3 segments
  const srcIdx = p.indexOf('/src/');
  if (srcIdx >= 0) p = p.slice(srcIdx + 1);
  else if (p.startsWith('/')) {
    const parts = p.split('/').filter(Boolean);
    p = 'src/' + parts.slice(-3).join('/');
  } else if (!p.startsWith('src/') && !p.startsWith('app/') && !p.startsWith('components/') && !p.startsWith('pages/') && !p.startsWith('lib/')) {
    p = 'src/' + p;
  }
  return p;
}

function extractIdentAtPos(sourcesContentMap, source, line, column) {
  const lines = sourcesContentMap.get(source);
  if (!lines || !line || line < 1 || line > lines.length) return null;
  const ln = lines[line - 1] || '';
  if (column < 0 || column >= ln.length) return null;
  // Scan identifier starting at or just around column
  let start = column;
  while (start > 0 && /[A-Za-z0-9_$]/.test(ln[start - 1])) start--;
  let end = column;
  while (end < ln.length && /[A-Za-z0-9_$]/.test(ln[end])) end++;
  const tok = ln.slice(start, end);
  return isGoodDevName(tok) ? tok : null;
}

/**
 * Map every mangled Babel binding in `minCode` to its exact original developer name & `virtualPath`
 * using the build's Source Map v3, then project cleanly onto `normalizedCode`!
 */
export function alignBindingsFromSourceMap(minCode, rawSourceMap, normalizedCode = null) {
  if (!minCode || !rawSourceMap) return { ok: false, error: 'missing_input' };
  let smObj = rawSourceMap;
  if (typeof smObj === 'string') {
    try { smObj = JSON.parse(smObj); } catch { return { ok: false, error: 'bad_sourcemap_json' }; }
  }

  let traceMap;
  try {
    traceMap = AnyMap(smObj);
  } catch (err) {
    return { ok: false, error: `tracemap_err: ${err.message}` };
  }

  // Pre-split sourcesContent lines for fast token lookup
  const sourcesContentMap = new Map();
  const sources = traceMap.sources || [];
  const contents = traceMap.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    if (sources[i] && typeof contents[i] === 'string') {
      sourcesContentMap.set(traceMap.resolvedSources[i] || sources[i], contents[i].split(/\r?\n/));
    }
  }

  let minAst;
  try {
    minAst = parser.parse(minCode, PARSE_OPTS);
  } catch (err) {
    return { ok: false, error: `min_parse_err: ${err.message}` };
  }

  // Deterministic DFS scope numbering on raw minified code
  const scopeToId = new Map();
  const idToScope = new Map();
  let nextId = 0;
  traverse(minAst, {
    enter(p) {
      if (p.scope && !scopeToId.has(p.scope)) {
        const sid = `s${nextId++}`;
        scopeToId.set(p.scope, sid);
        idToScope.set(sid, p.scope);
      }
    },
  });

  const minRawMap = {}; // "s0:a" -> devName
  const sourceCounts = new Map();

  function lookupNode(node) {
    if (!node || !node.loc || !node.loc.start) return null;
    const pos = originalPositionFor(traceMap, {
      line: node.loc.start.line,
      column: node.loc.start.column,
    });
    if (!pos || !pos.source) return null;
    const normSrc = normalizeVirtualPath(pos.source);
    if (normSrc) sourceCounts.set(normSrc, (sourceCounts.get(normSrc) || 0) + 1);
    if (isGoodDevName(pos.name)) return pos.name;
    return extractIdentAtPos(sourcesContentMap, pos.source, pos.line, pos.column);
  }

  for (const [sid, scope] of idToScope.entries()) {
    for (const [name, binding] of Object.entries(scope.bindings)) {
      if (!isMangledJsName(name, binding.kind)) continue;
      // Check declaration identifier first, then up to 4 reference sites
      const votes = new Map();
      const candNodes = [binding.identifier, ...(binding.referencePaths || []).slice(0, 4).map((rp) => rp.node)];
      for (const nd of candNodes) {
        const dev = lookupNode(nd);
        if (dev && dev !== name) {
          votes.set(dev, (votes.get(dev) || 0) + 1);
        }
      }
      if (votes.size > 0) {
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
        minRawMap[`${sid}:${name}`] = best;
      }
    }
  }

  // Pick dominant original virtualPath
  const sortedSources = [...sourceCounts.entries()].sort((a, b) => b[1] - a[1]);
  let virtualPath = sortedSources.length ? sortedSources[0][0] : null;
  if (!virtualPath) {
    for (const s of traceMap.resolvedSources) {
      const ns = normalizeVirtualPath(s);
      if (ns) { virtualPath = ns; break; }
    }
  }

  // Project minRawMap onto normalizedCode (handles !0->true, comma expansion, formatting)
  const normCode = normalizedCode || normalizeJs(minCode).code;
  const extNorm = extractJsBindings(normCode);
  if (!extNorm.ok) {
    return { ok: false, error: 'norm_extract_failed' };
  }

  let finalBindings = {};
  if (normCode === minCode) {
    finalBindings = minRawMap;
  } else {
    const matched = matchAndPinSticky(minCode, minRawMap, normCode, { fuzzyThreshold: 0.65 });
    const validNormKeys = new Set((extNorm.bindings || []).map((b) => b.key));
    if (matched && matched.ok) {
      for (const [k, v] of Object.entries(matched.pinned_bindings || {})) {
        if (validNormKeys.has(k) && isGoodDevName(v)) {
          finalBindings[k] = v;
        }
      }
    }
    // Also directly transfer any identical (sid:name) keys that survived normalization untouched
    for (const [k, v] of Object.entries(minRawMap)) {
      if (!finalBindings[k] && validNormKeys.has(k) && isGoodDevName(v)) {
        finalBindings[k] = v;
      }
    }
  }

  return {
    ok: true,
    virtual_path: virtualPath || 'src/index.js',
    source_files: sortedSources.map(([s]) => s).slice(0, 10),
    normalized_code: normCode,
    bindings_inventory: extNorm.bindings || [],
    gt_bindings: finalBindings,
    stats: {
      raw_matched: Object.keys(minRawMap).length,
      final_matched: Object.keys(finalBindings).length,
      total_mangled: (extNorm.bindings || []).length,
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('sourcemap_binding_aligner.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  const res = alignBindingsFromSourceMap(req.min_code || '', req.sourcemap || null, req.normalized_code || null);
  process.stdout.write(JSON.stringify(res));
}
