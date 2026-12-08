#!/usr/bin/env node
/**
 * Acquire brand-new OSS JS/TS npm packages for wave7 into `.local/sourcemedic-oss-wave7/`.
 *
 * Adapted from `retrieve_fresh_oss_corpus.mjs` with:
 *   - Strict exclusion check against `.local/v7_existing_repos.txt` + FORBIDDEN_REPOS + prefixes
 *   - Clean authored JS/TS source check (requires >=1 unminified source file 1.5KB-80KB)
 *   - Immediate cleanup of `package.tgz`, `pkg/`, and `work/` after bundling to keep disk small
 *   - Produces `source/` (TS/d.ts types) + `variants/esbuild_minify` + `variants/terser_mangle`
 *     + `receipt.json` + `corpus_manifest.json` compatible with `compile_oss_hard_profiles.mjs`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../node_modules/terser');
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

const FORBIDDEN_REPOS = new Set([
  'docmost', 'docmost__docmost', 'svg-path-editor', 'yqnn__svg-path-editor',
  'telegram-tt', 'ajaxy__telegram-tt', 'chartdb', 'chartdb__chartdb',
  'gramps-web', 'immer', 'immerjs__immer', 'lemmy-ui', 'lemmynet__lemmy-ui',
  'dashy', 'lissy93__dashy', 'uptime-kuma', 'louislam__uptime-kuma',
  'nerimity', 'nerimity-web', 'nerimity__nerimity-web', 'pinafore', 'nolanlawson__pinafore',
  'opensheetmusicdisplay', 'opensheetmusicdisplay__opensheetmusicdisplay',
  'photoview', 'photoview__photoview', 'redoc', 'wealthfolio', 'wealthfolio__wealthfolio',
  'dev-flight-dispatch', 'dev-marina-berths', 'dev-microgrid-inverter',
  'dev-podcast-chapters', 'dev-spectroscopy-peaks', 'dev-warehouse-slotting',
  'v2-analytics-api-latency', 'v2-canvas-circuit-bench', 'v2-kanban-release-train',
  'v2-scheduler-nurse-shifts', 'v2-table-pharmacy-dispensary', 'v2-wizard-cloud-sizing',
]);
const FORBIDDEN_PREFIXES = ['dev-', 'v2-'];
const FORBIDDEN_SUBSTRINGS = [
  'oral-history', 'pottery', 'crossword', 'knitting',
  'planning', 'timing', 'history-map', 'volunteer',
];

const ALLOWED_LICENSES = new Set([
  'MIT', 'APACHE-2.0', 'ISC', 'BSD-2-CLAUSE', 'BSD-3-CLAUSE',
  'BSD', '0BSD', 'UNLICENSE', 'CC0-1.0', 'BLUEOAK-1.0.0', 'WTFPL',
]);

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
    'topLevelAwait', 'decorators-legacy', 'importAttributes',
  ],
};

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function pkgSlug(pkgName) {
  return pkgName.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9._-]+/g, '__');
}

function loadExistingExclusions(existingFile) {
  const exact = new Set(FORBIDDEN_REPOS);
  if (existingFile && fs.existsSync(existingFile)) {
    for (const line of fs.readFileSync(existingFile, 'utf8').split(/\r?\n/)) {
      const s = line.trim().toLowerCase();
      if (!s) continue;
      exact.add(s);
      if (s.startsWith('npm__')) exact.add(s.slice(5));
    }
  }
  return exact;
}

function assertNotExcluded(pkgName, existingSet) {
  const raw = pkgName.toLowerCase().trim();
  const slug = pkgSlug(raw);
  const npmSlug = `npm__${slug}`;
  const unscoped = raw.includes('/') ? raw.split('/').pop() : raw;
  for (const cand of [raw, slug, npmSlug, unscoped]) {
    if (existingSet.has(cand)) {
      throw new Error(`EXCLUSION VIOLATION: ${pkgName} matches ${cand}`);
    }
    for (const pref of FORBIDDEN_PREFIXES) {
      if (cand.startsWith(pref)) throw new Error(`EXCLUSION PREFIX VIOLATION: ${pkgName}`);
    }
    for (const sub of FORBIDDEN_SUBSTRINGS) {
      if (cand.includes(sub)) throw new Error(`EXCLUSION SUBSTRING VIOLATION: ${pkgName}`);
    }
  }
}

function isAllowedLicense(rawLicense) {
  let str = '';
  if (typeof rawLicense === 'string') str = rawLicense;
  else if (rawLicense && typeof rawLicense.type === 'string') str = rawLicense.type;
  else return false;
  const clean = str.replace(/[()]/g, ' ').trim().toUpperCase();
  if (!clean) return false;
  if (clean.includes(' OR ')) {
    return clean.split(/\s+OR\s+/).some(part => ALLOWED_LICENSES.has(part.trim()));
  }
  if (clean.includes(' AND ')) {
    return clean.split(/\s+AND\s+/).every(part => ALLOWED_LICENSES.has(part.trim()));
  }
  return ALLOWED_LICENSES.has(clean);
}

async function fetchJson(url, retries = 2) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadFile(url, dest, retries = 2) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 25000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 25_000_000) throw new Error(`tarball_too_large:${buf.length}`);
      fs.writeFileSync(dest, buf);
      return buf.length;
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

function isLikelyMinified(code) {
  if (!code || code.length < 40) return true;
  const lines = code.split('\n').filter(l => l.trim().length > 0);
  if (lines.length === 0) return true;
  const avgLen = code.length / lines.length;
  const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 0);
  if (lines.length < 6 && code.length > 800) return true;
  if (avgLen > 240) return true;
  if (maxLen > 4000 && avgLen > 140) return true;
  return false;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function resolveExportTarget(exp) {
  if (!exp) return [];
  if (typeof exp === 'string') return [exp];
  if (typeof exp === 'object') {
    const out = [];
    for (const key of ['import', 'browser', 'module', 'default', 'node', 'require']) {
      if (exp[key]) out.push(...resolveExportTarget(exp[key]));
    }
    return out;
  }
  return [];
}

function extractSourcesFromMaps(pkgRoot) {
  const mapFiles = walkFiles(pkgRoot)
    .filter(f => /\.(m?js|cjs)\.map$/.test(f) && !f.includes('.umd.') && !f.includes('.iife.'))
    .sort((a, b) => {
      const score = (p) => (p.includes('esm') || p.includes('index') ? 0 : 1);
      return score(a) - score(b) || fs.statSync(b).size - fs.statSync(a).size;
    });
  if (!mapFiles.length) return [];

  const mapSrcRoot = path.join(pkgRoot, '__map_src__');
  const extractedEntries = [];
  for (const mf of mapFiles.slice(0, 3)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(mf, 'utf8'));
    } catch { continue; }
    const sources = parsed.sources || [];
    const contents = parsed.sourcesContent || [];
    if (!sources.length || contents.filter(c => typeof c === 'string' && !isLikelyMinified(c)).length < 1) continue;

    const cleaned = [];
    for (let i = 0; i < sources.length; i++) {
      const txt = contents[i];
      if (typeof txt !== 'string' || txt.length < 30 || isLikelyMinified(txt)) continue;
      let rel = String(sources[i] || '').replace(/\\/g, '/').replace(/^webpack:\/\/[^/]*\//, '').replace(/^file:\/\/\//, '');
      if (rel.includes('node_modules')) continue;
      rel = rel.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '');
      if (!rel || !/\.(ts|tsx|js|mjs|jsx)$/.test(rel)) continue;
      cleaned.push({ rel, txt });
    }
    if (!cleaned.length) continue;

    const subRoot = path.join(mapSrcRoot, `m${extractedEntries.length}`);
    fs.mkdirSync(subRoot, { recursive: true });
    for (const item of cleaned) {
      const dest = path.join(subRoot, item.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, item.txt);
    }
    const entryGuess =
      cleaned.find(c => /(^|\/)index\.(ts|tsx|js|mjs)$/.test(c.rel)) ||
      cleaned.at(-1);
    if (entryGuess) {
      extractedEntries.push({
        path: path.join(subRoot, entryGuess.rel),
        rel: `map_src/${entryGuess.rel}`,
        priority: 1.5,
      });
    }
  }
  return extractedEntries;
}

function discoverEntryCandidates(pkgRoot, pkgJson) {
  const candidates = [];
  const seen = new Set();
  const add = (relPath, priority) => {
    if (!relPath || typeof relPath !== 'string') return;
    const full = path.resolve(pkgRoot, relPath);
    if (!full.startsWith(pkgRoot) || seen.has(full)) return;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return;
    if (full.endsWith('.d.ts') || full.endsWith('.d.mts') || full.endsWith('.min.js') || full.endsWith('.min.mjs')) return;
    if (!/\.(ts|tsx|js|mjs|cjs|jsx)$/.test(full)) return;
    const code = fs.readFileSync(full, 'utf8');
    if (isLikelyMinified(code)) return;
    seen.add(full);
    candidates.push({ path: full, rel: path.relative(pkgRoot, full), priority });
  };

  for (const rel of ['src/index.ts', 'src/index.tsx', 'src/index.js', 'src/index.mjs', 'src/mod.ts', 'src/main.ts', 'src/main.js']) {
    add(rel, 1);
  }
  for (const mCand of extractSourcesFromMaps(pkgRoot)) {
    if (!seen.has(mCand.path)) {
      seen.add(mCand.path);
      candidates.push(mCand);
    }
  }
  const exportsField = pkgJson.exports;
  if (typeof exportsField === 'string') {
    add(exportsField, 2);
  } else if (exportsField && typeof exportsField === 'object') {
    if (exportsField['.']) {
      for (const t of resolveExportTarget(exportsField['.'])) add(t, 2);
    } else {
      for (const t of resolveExportTarget(exportsField)) add(t, 2);
    }
  }
  if (typeof pkgJson.module === 'string') add(pkgJson.module, 3);
  if (typeof pkgJson.jsnext === 'string') add(pkgJson.jsnext, 3);
  if (typeof pkgJson.browser === 'string') add(pkgJson.browser, 4);
  if (typeof pkgJson.main === 'string') add(pkgJson.main, 5);
  add('index.js', 6);
  add('index.mjs', 6);
  add('dist/index.mjs', 6);
  add('dist/index.js', 6);
  add('esm/index.js', 6);
  add('lib/index.js', 6);

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

function makeExternalPlugin(pkgRoot, pkgJson) {
  const pkgName = pkgJson.name || '';
  return {
    name: 'externalize-bare-deps',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point') return null;
        if (args.path.startsWith('#')) return null;
        if (pkgName && (args.path === pkgName || args.path.startsWith(pkgName + '/'))) {
          return null;
        }
        return { path: args.path, external: true };
      });
    },
  };
}

function stripTrailingSourceMapComment(code) {
  const m = code.match(/\n?\/\/[#@]\s*sourceMappingURL=[^\n]*\s*$/);
  if (!m) return code;
  try {
    const ast = babelParse(code, { sourceType: 'unambiguous', errorRecovery: true });
    const c = ast.comments?.at(-1);
    if (c && c.start >= m.index && /^\s*[#@]\s*sourceMappingURL=/.test(c.value)) {
      return code.slice(0, c.start);
    }
  } catch { /* fallback */ }
  return code.slice(0, m.index);
}

function stripTypeScriptToPureJs(snippet, { isJsx = false, isVarDeclarator = false, declName = null } = {}) {
  const code = snippet.trim();
  if (!code) return null;
  const tryPureParse = (txt) => {
    try { babelParse(txt, PURE_JS_PARSE_OPTS); return true; } catch { return false; }
  };

  let wrapped = code;
  let unwrapMode = 'none';
  if (isVarDeclarator) {
    wrapped = `const ${code};`;
    unwrapMode = 'const_decl';
  } else if (/^(?:async\s+)?function\s*\(/.test(code) || /^(?:async\s+)?\(/.test(code) || /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(code)) {
    wrapped = `const __sm_fn__ = ${code};`;
    unwrapMode = 'expr';
  }

  let transformed = null;
  for (const loader of isJsx ? ['tsx', 'ts'] : ['ts', 'tsx']) {
    try {
      const res = esbuild.transformSync(wrapped, {
        loader, jsx: 'preserve', target: 'esnext', format: 'esm', minify: false,
      });
      transformed = res.code.trim();
      break;
    } catch { /* try next */ }
  }
  if (!transformed) return null;

  if (unwrapMode === 'const_decl') {
    transformed = transformed.replace(/^const\s+/, '').replace(/;\s*$/, '').trim();
  } else if (unwrapMode === 'expr') {
    transformed = transformed.replace(/^const\s+__sm_fn__\s*=\s*/, '').replace(/;\s*$/, '').trim();
  }

  if (!tryPureParse(transformed)) {
    if (declName && !isVarDeclarator) {
      const asDecl = `${declName} = ${transformed}`;
      if (tryPureParse(asDecl)) return asDecl;
    }
    return null;
  }
  return transformed;
}

const lineStarts = (text) => {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') out.push(i + 1);
  return out;
};
const posAt = (lines, line, col) => (lines[line] === undefined ? null : lines[line] + col);

function walkAst(node, parent, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const key of VISITOR_KEYS[node.type] || []) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, node, visit);
    } else {
      walkAst(child, node, visit);
    }
  }
}

function functionOwner(functions, startKey = 'start', endKey = 'end') {
  const sorted = [...functions].sort((a, b) => a[startKey] - b[startKey] || b[endKey] - a[endKey]);
  let index = 0;
  const stack = [];
  return (offset) => {
    while (index < sorted.length && sorted[index][startKey] <= offset) {
      const fn = sorted[index++];
      while (stack.length && stack.at(-1)[endKey] <= fn[startKey]) stack.pop();
      stack.push(fn);
    }
    while (stack.length && stack.at(-1)[endKey] <= offset) stack.pop();
    return stack.at(-1) || null;
  };
}

function lowerBound(arr, val) {
  let l = 0, r = arr.length;
  while (l < r) {
    const m = (l + r) >> 1;
    if (arr[m].original < val) l = m + 1;
    else r = m;
  }
  return l;
}

function parseAuthoredFunctions(text, filename) {
  const isJsx = /\.[jt]sx$/.test(filename);
  const plugins = ['typescript', ...(isJsx ? ['jsx'] : []), 'decorators-legacy', 'importAttributes', 'classProperties', 'classPrivateProperties', 'classPrivateMethods'];
  let ast;
  try {
    ast = babelParse(text, { sourceType: 'unambiguous', allowAwaitOutsideFunction: true, errorRecovery: true, plugins });
  } catch { return []; }
  const result = [];
  walkAst(ast, null, (node, parent) => {
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    if (node.start == null || node.end == null || !node.body || node.body.start == null) return;
    const isVarDecl = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' && parent.init === node;
    const symbol = node.id?.name || (isVarDecl ? parent.id.name : null);
    if (!symbol || symbol.length < 2) return;
    const declStart = isVarDecl ? parent.start : node.start;
    const declEnd = isVarDecl ? parent.end : node.end;
    const arity = (node.params || []).filter(p => !(p.type === 'Identifier' && p.name === 'this')).length;
    result.push({
      start: node.start, end: node.end, declStart, declEnd, isVarDecl,
      bodyStart: node.body.start, symbol,
      rawSource: text.slice(declStart, declEnd),
      arity, isJsx,
    });
  });
  return result;
}

function extractAlignedPairs({ code, map, sourceByHash, chunk, repo, profile }) {
  code = stripTrailingSourceMapComment(code);
  const trace = new TraceMap(map);
  const sourceData = new Map();
  const rejected = {};
  const count = (k) => { rejected[k] = (rejected[k] || 0) + 1; };

  for (let index = 0; index < trace.sources.length; index++) {
    const text = trace.sourcesContent?.[index];
    if (typeof text !== 'string') { count('missing_embedded_source'); continue; }
    const candidates = sourceByHash.get(sha256(text));
    if (!candidates?.length) { count('not_first_party_source'); continue; }
    if (candidates.length !== 1) { count('ambiguous_duplicate_file'); continue; }
    sourceData.set(index, { ...candidates[0], text, lines: lineStarts(text), segments: [], mappedLines: new Set() });
  }
  if (!sourceData.size) return { pairs: [], rejected };

  let ast;
  try {
    ast = babelParse(code, { sourceType: 'unambiguous', errorRecovery: true });
  } catch {
    return { pairs: [], rejected: { compiled_parse: 1 } };
  }

  const functions = [];
  walkAst(ast, null, (node, parent) => {
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    if (node.start == null || node.end == null || !node.body || node.body.start == null) return;
    const isVarDecl = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' && parent.init === node;
    const carrier = isVarDecl ? parent : node;
    const binding = node.id?.name || (isVarDecl ? parent.id.name : null);
    functions.push({
      start: carrier.start, end: carrier.end,
      functionStart: node.start, functionEnd: node.end,
      bodyStart: node.body.start, isVarDecl,
      arity: (node.params || []).length, binding,
    });
  });

  const generatedOwner = functionOwner(functions, 'functionStart', 'functionEnd');
  const mappings = decodedMappings(trace);
  const generatedLines = lineStarts(code);

  for (let line = 0; line < mappings.length; line++) {
    for (const seg of mappings[line]) {
      if (seg.length < 4) continue;
      const generated = posAt(generatedLines, line, seg[0]);
      if (generated === null || generated >= code.length) continue;
      const owner = generatedOwner(generated);
      if (owner) {
        owner.mappedAnchors = (owner.mappedAnchors || 0) + 1;
        if (generated < owner.bodyStart) owner.headerAnchorCount = (owner.headerAnchorCount || 0) + 1;
      }
      if (!sourceData.has(seg[1])) continue;
      const src = sourceData.get(seg[1]);
      const original = posAt(src.lines, seg[2], seg[3]);
      if (original === null || original >= src.text.length) continue;
      const item = { original, generated, line: seg[2], generatedOwner: owner };
      src.segments.push(item);
      src.mappedLines.add(seg[2]);
      if (owner && generated < owner.bodyStart) (owner.headerSegments ||= []).push(item);
    }
  }

  for (const src of sourceData.values()) {
    src.segments.sort((a, b) => a.original - b.original);
    src.functions = parseAuthoredFunctions(src.text, src.path);
    const origOwner = functionOwner(src.functions, 'start', 'end');
    for (const seg of src.segments) seg.originalOwner = origOwner(seg.original);
  }

  const pairs = [];
  const usedCarriers = new Set();
  for (const src of sourceData.values()) {
    for (const fn of src.functions) {
      if (fn.rawSource.length < 45 || fn.rawSource.length > 14000) { count('target_size'); continue; }
      const segments = src.segments.slice(lowerBound(src.segments, fn.bodyStart), lowerBound(src.segments, fn.end));
      if (segments.length < 3) { count('insufficient_anchors'); continue; }

      const fnLines = fn.rawSource.split('\n').map((l, i) => ({
        line: l.trim(),
        num: src.text.slice(0, fn.declStart).split('\n').length - 1 + i,
      })).filter(x => x.line && !/^(?:\/\/|\/\*|\*|\*\/)/.test(x.line));
      const observed = new Set(segments.map(s => s.line));
      const coverage = fnLines.filter(x => observed.has(x.num)).length / Math.max(1, fnLines.length);
      if (coverage < 0.45) { count('low_line_coverage'); continue; }

      const direct = segments.filter(s => s.originalOwner === fn);
      const votes = new Map();
      for (const s of direct) {
        if (s.generatedOwner) votes.set(s.generatedOwner, (votes.get(s.generatedOwner) || 0) + 1);
      }
      const ranked = [...votes].sort((a, b) => b[1] - a[1] || (a[0].end - a[0].start) - (b[0].end - b[0].start));
      const [carrier, anchors] = ranked[0] || [];
      if (!carrier || !carrier.binding) { count('no_named_carrier'); continue; }
      if (carrier.end - carrier.start > 24000) { count('carrier_too_large'); continue; }
      if (fn.arity !== carrier.arity) { count('arity_mismatch'); continue; }
      if (carrier.headerAnchorCount) {
        const headerMatch = (carrier.headerSegments || []).filter(s => s.originalOwner === fn).length / carrier.headerAnchorCount;
        if (headerMatch < 0.75) { count('header_mismatch'); continue; }
      }
      const forward = anchors / Math.max(1, direct.length);
      const reverse = anchors / Math.max(1, carrier.mappedAnchors || 0);
      if (anchors < 3 || forward < 0.80 || reverse < 0.60) { count('scope_alignment'); continue; }
      const inBounds = segments.filter(s => s.generated >= carrier.functionStart && s.generated < carrier.functionEnd).length / segments.length;
      if (inBounds < 0.92) { count('crosses_boundary'); continue; }

      const carrierKey = `${carrier.start}:${carrier.end}`;
      if (usedCarriers.has(carrierKey)) { count('duplicate_carrier'); continue; }

      const cleanJs = stripTypeScriptToPureJs(fn.rawSource, {
        isJsx: fn.isJsx,
        isVarDeclarator: fn.isVarDecl,
        declName: fn.symbol,
      });
      if (!cleanJs) { count('ts_strip_failed'); continue; }

      usedCarriers.add(carrierKey);
      pairs.push({
        unitKind: 'function',
        language: fn.isJsx ? 'jsx' : 'js',
        authoredPath: src.path,
        suggestedName: fn.symbol,
        source: cleanJs,
        compiled: [{
          asset: chunk,
          start: carrier.start,
          end: carrier.end,
          code: code.slice(carrier.start, carrier.end),
        }],
        repo,
        split: 'train',
        wave: 'sourcemedic-oss-wave7',
        profile,
        mappedLineFraction: Number(coverage.toFixed(3)),
      });
    }
  }
  return { pairs, rejected };
}

function exportAuthoredTypes(pkgRoot, sourceDir) {
  fs.mkdirSync(sourceDir, { recursive: true });
  const files = walkFiles(pkgRoot).filter(f => /\.(ts|tsx|d\.ts|d\.mts)$/.test(f));
  const chunks = [];
  let totalBytes = 0;
  for (const fp of files) {
    if (totalBytes > 300_000) break;
    const txt = fs.readFileSync(fp, 'utf8');
    if (isLikelyMinified(txt)) continue;
    const rel = path.relative(pkgRoot, fp);
    if (!fp.endsWith('.d.ts') && !fp.endsWith('.d.mts')) {
      const dest = path.join(sourceDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, txt);
      totalBytes += txt.length;
    } else if (/(?:interface|type)\s+[A-Z]/.test(txt)) {
      chunks.push(`// from ${rel}\n${txt}`);
      totalBytes += txt.length;
    }
  }
  if (chunks.length) {
    fs.writeFileSync(path.join(sourceDir, '__dts_types__.ts'), chunks.join('\n\n'));
  }
}

async function buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir) {
  const extPlugin = makeExternalPlugin(pkgRoot, pkgJson);
  for (const cand of candidates) {
    const unminOut = path.join(workDir, 'bundle.unmin.js');
    try {
      await esbuild.build({
        entryPoints: [cand.path], bundle: true, minify: false,
        sourcemap: 'external', sourcesContent: true, format: 'esm',
        target: 'es2020', plugins: [extPlugin], outfile: unminOut, logLevel: 'silent',
      });
      const code = fs.readFileSync(unminOut, 'utf8');
      const map = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
      if (code.length < 1500) continue;

      const esbOut = path.join(workDir, 'bundle.esbuild.js');
      await esbuild.build({
        entryPoints: [cand.path], bundle: true, minify: true,
        sourcemap: 'external', sourcesContent: true, format: 'esm',
        target: 'es2020', plugins: [extPlugin], outfile: esbOut, logLevel: 'silent',
      });
      const esbCode = stripTrailingSourceMapComment(fs.readFileSync(esbOut, 'utf8'));
      const esbMap = JSON.parse(fs.readFileSync(esbOut + '.map', 'utf8'));
      if (esbCode.length <= 245_000 && esbCode.length >= 600) {
        return { entry: cand.path, entryRel: cand.rel, unminCode: code, unminMap: map, esbCode, esbMap };
      }

      // Bounded multi-module subset barrel for large packages
      const firstPartyFiles = walkFiles(pkgRoot)
        .filter(f => /\.(ts|tsx|js|mjs)$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.d.mts') && !f.endsWith('.min.js'))
        .filter(f => {
          const rel = path.relative(pkgRoot, f);
          if (/^(test|tests|__tests__|spec|bench|benchmark|examples?|docs?|scripts?|cjs|umd)\//i.test(rel)) return false;
          const sz = fs.statSync(f).size;
          return sz >= 1500 && sz <= 80_000 && !isLikelyMinified(fs.readFileSync(f, 'utf8'));
        })
        .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
      if (firstPartyFiles.length >= 2) {
        const picked = [];
        let acc = 0;
        for (const f of firstPartyFiles) {
          const sz = fs.statSync(f).size;
          if (acc + sz > 140_000) continue;
          picked.push(f);
          acc += sz;
          if (picked.length >= 25) break;
        }
        if (picked.length >= 2) {
          const barrelPath = path.join(pkgRoot, '__sm_barrel__.js');
          const barrelSrc = picked.map((f, idx) => {
            const rel = './' + path.relative(pkgRoot, f).replace(/\\/g, '/');
            return `export * as _m${idx} from ${JSON.stringify(rel)};`;
          }).join('\n') + '\n';
          fs.writeFileSync(barrelPath, barrelSrc);
          try {
            await esbuild.build({
              entryPoints: [barrelPath], bundle: true, minify: false,
              sourcemap: 'external', sourcesContent: true, format: 'esm',
              target: 'es2020', plugins: [extPlugin], outfile: unminOut, logLevel: 'silent',
            });
            await esbuild.build({
              entryPoints: [barrelPath], bundle: true, minify: true,
              sourcemap: 'external', sourcesContent: true, format: 'esm',
              target: 'es2020', plugins: [extPlugin], outfile: esbOut, logLevel: 'silent',
            });
            const bUnmin = fs.readFileSync(unminOut, 'utf8');
            const bUnminMap = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
            const bEsb = stripTrailingSourceMapComment(fs.readFileSync(esbOut, 'utf8'));
            const bEsbMap = JSON.parse(fs.readFileSync(esbOut + '.map', 'utf8'));
            fs.rmSync(barrelPath, { force: true });
            if (bEsb.length <= 245_000 && bEsb.length >= 1000) {
              return { entry: barrelPath, entryRel: `__sm_barrel__(${picked.length} modules)`, unminCode: bUnmin, unminMap: bUnminMap, esbCode: bEsb, esbMap: bEsbMap };
            }
          } catch {
            fs.rmSync(barrelPath, { force: true });
          }
        }
      }
    } catch { /* try next */ }
  }
  return null;
}

function buildSourceByHash(unminMap) {
  const byHash = new Map();
  let cleanInRangeCount = 0;
  const sources = unminMap.sources || [];
  const contents = unminMap.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 40) continue;
    if (isLikelyMinified(txt)) continue;
    const rawPath = sources[i] || `src/file_${i}.js`;
    if (rawPath.includes('__sm_barrel__')) continue;
    if (txt.length >= 1500 && txt.length <= 80_000) cleanInRangeCount++;
    const normPath = rawPath
      .replace(/^(\.\.\/)+/, '')
      .replace(/^pkg\/package\//, '')
      .replace(/^package\//, '')
      .replace(/^__map_src__\/m\d+\//, '');
    const h = sha256(txt);
    const list = byHash.get(h) || [];
    if (!list.some(x => x.path === normPath)) {
      list.push({ path: normPath });
      byHash.set(h, list);
    }
  }
  return { byHash, cleanInRangeCount };
}

async function processPackage(pkgName, outRoot, existingSet) {
  assertNotExcluded(pkgName, existingSet);
  const slug = pkgSlug(pkgName);
  const pkgDir = path.join(outRoot, slug);
  const receiptPath = path.join(pkgDir, 'receipt.json');

  if (fs.existsSync(receiptPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      if (prev.ok) return prev;
    } catch { /* retry */ }
  }

  const meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`);
  const version = meta.version;
  const license = typeof meta.license === 'string' ? meta.license : (meta.license?.type || 'UNKNOWN');
  if (!isAllowedLicense(meta.license)) {
    return { pkg: pkgName, slug, ok: false, reason: `disallowed_license:${license}` };
  }
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl) return { pkg: pkgName, slug, ok: false, reason: 'missing_tarball' };

  fs.mkdirSync(pkgDir, { recursive: true });
  const tgzPath = path.join(pkgDir, 'package.tgz');
  const extractDir = path.join(pkgDir, 'pkg');
  const workDir = path.join(pkgDir, 'work');

  try {
    await downloadFile(tarballUrl, tgzPath);
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'ignore', timeout: 20_000 });

    const pkgRoot = path.join(extractDir, 'package');
    const pkgJsonPath = path.join(pkgRoot, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, ok: false, reason: 'missing_package_json' };
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const candidates = discoverEntryCandidates(pkgRoot, pkgJson);
    if (!candidates.length) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, ok: false, reason: 'no_unminified_entry' };
    }

    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    const built = await buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir);
    if (!built) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, ok: false, reason: 'esbuild_failed_or_oversized' };
    }

    const { byHash: sourceByHash, cleanInRangeCount } = buildSourceByHash(built.unminMap);
    // Require readable authored source files in 1.5KB-80KB range and unminCode within hard-compiler budget
    if (!sourceByHash.size || cleanInRangeCount < 1 || built.unminCode.length < 1500 || built.unminCode.length > 220_000) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, ok: false, reason: `source_range_or_size:${cleanInRangeCount}:${built.unminCode.length}` };
    }

    const repoId = `npm__${slug}`;
    const variants = {};

    // Variant A: esbuild_minify
    {
      const vDir = path.join(pkgDir, 'variants', 'esbuild_minify');
      fs.mkdirSync(vDir, { recursive: true });
      const assetName = `${slug}.esbuild.js`;
      const code = built.esbCode;
      fs.writeFileSync(path.join(vDir, assetName), code);
      fs.writeFileSync(path.join(vDir, assetName + '.map'), JSON.stringify(built.esbMap));
      const { pairs, rejected } = extractAlignedPairs({
        code, map: built.esbMap, sourceByHash, chunk: assetName, repo: repoId, profile: 'esbuild_minify',
      });
      fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));
      variants.esbuild_minify = { asset: assetName, bytes: code.length, pairs: pairs.length, rejected };
    }

    // Variant B: terser_mangle
    try {
      const vDir = path.join(pkgDir, 'variants', 'terser_mangle');
      fs.mkdirSync(vDir, { recursive: true });
      const assetName = `${slug}.terser.js`;
      const tRes = await terserMinify(
        { 'bundle.unmin.js': built.unminCode },
        {
          module: true,
          compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
          mangle: { toplevel: true },
          format: { comments: false },
          sourceMap: { content: built.unminMap, includeSources: true, filename: assetName },
        },
      );
      const code = stripTrailingSourceMapComment(tRes.code || '');
      const tMap = JSON.parse(tRes.map);
      if (!tMap.sourcesContent || tMap.sourcesContent.some(x => typeof x !== 'string')) {
        const lk = new Map();
        (built.unminMap.sources || []).forEach((s, idx) => lk.set(s, built.unminMap.sourcesContent?.[idx]));
        tMap.sourcesContent = (tMap.sources || []).map((s, idx) => tMap.sourcesContent?.[idx] ?? lk.get(s) ?? null);
      }
      fs.writeFileSync(path.join(vDir, assetName), code);
      fs.writeFileSync(path.join(vDir, assetName + '.map'), JSON.stringify(tMap));
      const { pairs, rejected } = extractAlignedPairs({
        code, map: tMap, sourceByHash, chunk: assetName, repo: repoId, profile: 'terser_mangle',
      });
      fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));
      variants.terser_mangle = { asset: assetName, bytes: code.length, pairs: pairs.length, rejected };
    } catch (err) {
      variants.terser_mangle = { error: String(err.message || err).slice(0, 140), pairs: 0 };
    }

    const totalPairs = (variants.esbuild_minify?.pairs || 0) + (variants.terser_mangle?.pairs || 0);
    if (totalPairs < 3 || (variants.esbuild_minify?.pairs || 0) < 2) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, ok: false, reason: `too_few_pairs:${totalPairs}` };
    }

    // Export authored TS/d.ts types for type_names supervision
    exportAuthoredTypes(pkgRoot, path.join(pkgDir, 'source'));

    const receipt = {
      ok: true,
      pkg: pkgName,
      slug,
      repo: repoId,
      version,
      license,
      entry: built.entryRel,
      unmin_bytes: built.unminCode.length,
      first_party_files: sourceByHash.size,
      clean_files_in_range: cleanInRangeCount,
      total_pairs: totalPairs,
      variants,
    };
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    return receipt;
  } finally {
    // Always delete tarball, extracted pkg/, and work/ to keep disk footprint minimal!
    fs.rmSync(tgzPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const outRoot = path.resolve(getArg('--out-dir', '.local/sourcemedic-oss-wave7'));
  const candidatesFile = path.resolve(getArg('--candidates-file', path.join(outRoot, 'candidates.json')));
  const existingFile = path.resolve(getArg('--existing-repos-file', '.local/v7_existing_repos.txt'));
  const maxPackages = Number(getArg('--max-packages', '240'));
  const concurrency = Math.max(1, Number(getArg('--concurrency', '6')));

  const existingSet = loadExistingExclusions(existingFile);
  const candData = JSON.parse(fs.readFileSync(candidatesFile, 'utf8'));
  const packages = candData.packages || [];

  // Upfront strict verification of every candidate
  for (const p of packages) assertNotExcluded(p, existingSet);

  fs.mkdirSync(outRoot, { recursive: true });
  const results = [];
  let okCount = 0;
  let cursor = 0;

  async function worker() {
    while (true) {
      if (okCount >= maxPackages) return;
      const idx = cursor++;
      if (idx >= packages.length) return;
      const pkgName = packages[idx];
      try {
        const r = await processPackage(pkgName, outRoot, existingSet);
        results.push(r);
        if (r.ok) {
          okCount++;
          console.log(`[ok ${okCount}/${maxPackages} | tried ${results.length}] ${pkgName} v${r.version} (${r.license}) files=${r.first_party_files} esb=${r.variants?.esbuild_minify?.pairs ?? 0} terser=${r.variants?.terser_mangle?.pairs ?? 0}`);
        } else {
          if (results.length % 15 === 0) {
            console.log(`[skip | ok ${okCount}/${maxPackages} | tried ${results.length}] ${pkgName}: ${r.reason}`);
          }
        }
      } catch (err) {
        results.push({ pkg: pkgName, ok: false, reason: String(err.message || err).slice(0, 140) });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const okList = results.filter(r => r.ok);
  const summary = {
    total_attempted: results.length,
    ok_packages: okList.length,
    failed_packages: results.length - okList.length,
    total_pairs_esbuild: okList.reduce((s, r) => s + (r.variants?.esbuild_minify?.pairs || 0), 0),
    total_pairs_terser: okList.reduce((s, r) => s + (r.variants?.terser_mangle?.pairs || 0), 0),
    existing_exclusions_checked: existingSet.size,
    packages: results,
  };
  fs.writeFileSync(path.join(outRoot, 'corpus_manifest.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log('\nWAVE7 ACQUISITION SUMMARY:', JSON.stringify({
    total_attempted: summary.total_attempted,
    ok_packages: summary.ok_packages,
    failed_packages: summary.failed_packages,
    total_pairs_esbuild: summary.total_pairs_esbuild,
    total_pairs_terser: summary.total_pairs_terser,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
