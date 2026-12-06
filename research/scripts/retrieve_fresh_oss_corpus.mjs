#!/usr/bin/env node
/**
 * Retrieve a brand-new, high-diversity OSS JavaScript/TypeScript training corpus from
 * `registry.npmjs.org` and compile each package across 3 real-world compiler/obfuscation
 * profiles with exact Source Map v3 function alignment and TS-stripped clean JS/JSX targets.
 *
 * Profiles:
 *   - esbuild_minify : esbuild --bundle --minify --sourcemap
 *   - terser_mangle  : esbuild --bundle --sourcemap -> terser (compress passes=2, mangle toplevel)
 *   - obfuscated     : esbuild --bundle --sourcemap -> javascript-obfuscator (medium CFF + stringArray)
 *
 * Strictly enforces ZERO overlap with heldout (sealed), dev, and existing train waves.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../node_modules/terser');
const obfuscator = require('../node_modules/javascript-obfuscator');
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

// ============================================================================
// STRICT EXCLUSION BLOCKLIST (Heldout SEALED + Dev + Existing Train + Waves 1-4)
// ============================================================================
const EXCLUDED_BLOCKLIST = new Set([
  // Heldout (SEALED)
  'docmost', 'svg-path-editor',
  // Dev
  'telegram-tt', 'chartdb', 'gramps-web', 'immer', 'lemmy-ui', 'dashy',
  'uptime-kuma', 'nerimity', 'nerimity-web', 'pinafore',
  'opensheetmusicdisplay', 'photoview', 'redoc', 'wealthfolio',
  // Existing train
  'actual', 'servas', 'ntfy', 'checkmate', 'cronstrue', 'phanpy', 'cinny',
  'it-tools', 'decap-cms', 'drawdb', 'flatnotes', 'fider', 'beszel',
  'feishin', 'jitsi-meet', 'mathjs', 'kaplay', 'dockge', 'marimo',
  'ezbookkeeping', 'anything-llm', 'luxon', 'monkeytype', 'bazarr',
  'nginx-proxy-manager', 'openlist', 'openlist-frontend', 'pocketbase',
  'react-hook-form', 'codeimage', 'watcharr', 'silverbullet',
  'solid-playground', 'sonarr', 'tinode', 'tone', 'tone.js',
  // Extra apps present in oss-wave-v1..v4 (excluded for zero contamination)
  'appsmith', 'elk', 'firecamp', 'aya', 'plane', 'standardnotes', 'tooljet',
  'bruno', 'wg-easy', 'adguardhome', 'cyberchef', 'ghostfolio', 'upsnap',
  'tweb', 'komodo', 'playcanvas', 'lightweight-charts', 'vexflow', 'zustand',
]);

// Curated high-diversity OSS JS/TS npm packages across 12 domains
const CANDIDATE_PACKAGES = [
  // 1. Schema & Validation
  'zod', 'valibot', 'superstruct', 'yup', '@sinclair/typebox', 'ajv',
  // 2. Date, Time & Scheduling
  'date-fns', 'dayjs', 'croner', 'rrule', 'spacetime', 'ms',
  // 3. Markdown, Parsers & Data Formats
  'marked', 'markdown-it', 'micromark', 'acorn', 'meriyah', 'yaml',
  'smol-toml', 'papaparse', 'fast-xml-parser', 'mustache', 'liquidjs',
  // 4. UI, Reactive State, Routing & DOM
  'preact', 'wouter', 'jotai', 'nanostores', 'valtio', 'xstate',
  '@preact/signals-core', '@floating-ui/core', '@floating-ui/dom',
  'tabbable', 'focus-trap', 'dompurify', 'snabbdom', 'lit-html', 'linkedom',
  // 5. Search, Indexing & Data Structures
  'fuse.js', 'minisearch', 'lunr', 'lru-cache', 'rbush', 'graphology',
  // 6. HTTP, URL, Web & Auth
  'hono', 'itty-router', 'ky', 'ofetch', 'ufo', 'qs', 'jose',
  'eventsource-parser',
  // 7. Compression, Serialization & Crypto
  'fflate', 'pako', 'superjson', 'devalue', 'ulid', 'nanoid', 'uuid',
  '@noble/hashes', 'msgpackr', 'lz-string',
  // 8. Color, Graphics, Geometry & Visualization
  'colord', 'culori', 'chroma-js', 'roughjs', 'rough-notation',
  'd3-scale', 'd3-shape', 'd3-array', 'd3-time', 'd3-format',
  'd3-color', 'd3-interpolate', 'd3-hierarchy', 'd3-geo', 'd3-force',
  'earcut', 'gl-matrix',
  // 9. Async, Concurrency, Storage & RPC
  'p-queue', 'p-retry', 'comlink', 'idb', 'mitt',
  // 10. Paths, Globs, Semver, Diff & CSS/String Utilities
  'semver', 'picomatch', 'minimatch', 'pathe', 'diff', 'fast-json-patch',
  'tailwind-merge', 'clsx', 'klona', 'defu', 'change-case', 'he',
  'magic-string', 'estree-walker', 'decimal.js', 'big.js', 'radash',
  'es-toolkit',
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

function assertNotBlocklisted(pkgName) {
  const norm = pkgName.toLowerCase().trim();
  const unscoped = norm.includes('/') ? norm.split('/').pop() : norm;
  for (const blocked of EXCLUDED_BLOCKLIST) {
    if (norm === blocked || unscoped === blocked || norm === `@${blocked}/${blocked}`) {
      throw new Error(`BLOCKLIST VIOLATION: package ${pkgName} matches excluded entry ${blocked}`);
    }
  }
}

function isAllowedLicense(rawLicense) {
  let str = '';
  if (typeof rawLicense === 'string') str = rawLicense;
  else if (rawLicense && typeof rawLicense.type === 'string') str = rawLicense.type;
  else return false;
  // Handle SPDX OR / AND expressions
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

async function fetchJson(url, retries = 3) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'Accept': 'application/json' } });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadFile(url, dest, retries = 3) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 30000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      return buf.length;
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 400 * (i + 1)));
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
      // Prefer esm / index maps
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

    // Normalize relative paths so ../src/foo.ts -> src/foo.ts cleanly preserving relative imports
    const cleaned = [];
    for (let i = 0; i < sources.length; i++) {
      const txt = contents[i];
      if (typeof txt !== 'string' || txt.length < 30 || isLikelyMinified(txt)) continue;
      let rel = String(sources[i] || '').replace(/\\/g, '/').replace(/^webpack:\/\/[^/]*\//, '').replace(/^file:\/\/\//, '');
      if (rel.includes('node_modules')) continue;
      // Strip leading ../ segments uniformly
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
    // Guess best entry file among extracted sources (index.ts, <pkg>.ts, or last file in Rollup/esbuild map)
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

  // Priority 1: Authored src/ TS or JS entry points
  for (const rel of ['src/index.ts', 'src/index.tsx', 'src/index.js', 'src/index.mjs', 'src/mod.ts', 'src/main.ts', 'src/main.js']) {
    add(rel, 1);
  }

  // Priority 1.5: Original authored sources embedded inside shipped .js.map files!
  for (const mCand of extractSourcesFromMaps(pkgRoot)) {
    if (!seen.has(mCand.path)) {
      seen.add(mCand.path);
      candidates.push(mCand);
    }
  }

  // Priority 2: package.json exports['.'] / module / browser / main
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

/**
 * Strip TypeScript annotations from an authored function snippet cleanly into pure JS/JSX.
 * Verifies the output parses cleanly with Babel WITHOUT the `'typescript'` plugin.
 */
function stripTypeScriptToPureJs(snippet, { isJsx = false, isVarDeclarator = false, declName = null } = {}) {
  let code = snippet.trim();
  if (!code) return null;

  // Quick check: if already pure JS (parses cleanly without typescript plugin), return as-is
  // unless it contains obvious TS syntax that somehow parsed ambiguously.
  const tryPureParse = (txt) => {
    try {
      babelParse(txt, PURE_JS_PARSE_OPTS);
      return true;
    } catch {
      return false;
    }
  };

  // Wrap bare VariableDeclarator or FunctionExpression so esbuild doesn't choke on `foo: Bar = ...`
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
        loader,
        jsx: 'preserve',
        target: 'esnext',
        format: 'esm',
        minify: false,
      });
      transformed = res.code.trim();
      break;
    } catch { /* try next loader */ }
  }
  if (!transformed) return null;

  if (unwrapMode === 'const_decl') {
    transformed = transformed.replace(/^const\s+/, '').replace(/;\s*$/, '').trim();
  } else if (unwrapMode === 'expr') {
    transformed = transformed.replace(/^const\s+__sm_fn__\s*=\s*/, '').replace(/;\s*$/, '').trim();
  }

  // If the original snippet was a bare arrow/function expression AND we have declName, leave as-is
  // only if pure JS parses cleanly.
  if (!tryPureParse(transformed)) {
    // Try wrapping bare assignment/expression check
    if (declName && !isVarDeclarator) {
      const asDecl = `${declName} = ${transformed}`;
      if (tryPureParse(asDecl)) return asDecl;
    }
    return null;
  }
  return transformed;
}

// ============================================================================
// Exact Source Map v3 Function Alignment (adapted from research/oss_pairs.mjs)
// ============================================================================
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
  } catch {
    return [];
  }
  const result = [];
  walkAst(ast, null, (node, parent) => {
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    if (node.start == null || node.end == null || !node.body || node.body.start == null) return;
    const isVarDecl = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' && parent.init === node;
    const symbol = node.id?.name || (isVarDecl ? parent.id.name : null);
    if (!symbol || symbol.length < 2) return; // Require meaningful authored symbol name
    const declStart = isVarDecl ? parent.start : node.start;
    const declEnd = isVarDecl ? parent.end : node.end;
    const arity = (node.params || []).filter(p => !(p.type === 'Identifier' && p.name === 'this')).length;
    result.push({
      start: node.start,
      end: node.end,
      declStart,
      declEnd,
      isVarDecl,
      bodyStart: node.body.start,
      symbol,
      rawSource: text.slice(declStart, declEnd),
      fnOnlySource: text.slice(node.start, node.end),
      arity,
      isJsx,
    });
  });
  return result;
}

function extractAlignedPairs({ code, map, sourceByHash, chunk, repo, profile, isObfuscated = false }) {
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
      start: carrier.start,
      end: carrier.end,
      functionStart: node.start,
      functionEnd: node.end,
      bodyStart: node.body.start,
      isVarDecl,
      arity: (node.params || []).length,
      binding,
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
  const minLineCov = isObfuscated ? 0.35 : 0.45;
  const minReverse = isObfuscated ? 0.40 : 0.60;
  const minForward = isObfuscated ? 0.70 : 0.80;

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
      if (coverage < minLineCov) { count('low_line_coverage'); continue; }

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

      if (!isObfuscated && carrier.headerAnchorCount) {
        const headerMatch = (carrier.headerSegments || []).filter(s => s.originalOwner === fn).length / carrier.headerAnchorCount;
        if (headerMatch < 0.75) { count('header_mismatch'); continue; }
      }

      const forward = anchors / Math.max(1, direct.length);
      const reverse = anchors / Math.max(1, carrier.mappedAnchors || 0);
      if (anchors < 3 || forward < minForward || reverse < minReverse) { count('scope_alignment'); continue; }

      const inBounds = segments.filter(s => s.generated >= carrier.functionStart && s.generated < carrier.functionEnd).length / segments.length;
      if (inBounds < (isObfuscated ? 0.85 : 0.92)) { count('crosses_boundary'); continue; }

      const carrierKey = `${carrier.start}:${carrier.end}`;
      if (usedCarriers.has(carrierKey)) { count('duplicate_carrier'); continue; }

      // Strip TypeScript cleanly into pure JS/JSX matching the carrier's declaration kind
      let cleanJs = null;
      if (carrier.isVarDecl && fn.isVarDecl) {
        cleanJs = stripTypeScriptToPureJs(fn.rawSource, { isJsx: fn.isJsx, isVarDeclarator: true, declName: fn.symbol });
      } else if (!carrier.isVarDecl && !fn.isVarDecl) {
        cleanJs = stripTypeScriptToPureJs(fn.rawSource, { isJsx: fn.isJsx, isVarDeclarator: false, declName: fn.symbol });
      } else if (carrier.isVarDecl && !fn.isVarDecl) {
        // Compiled is VariableDeclarator, authored was FunctionDeclaration -> keep clean FunctionDeclaration or declarator
        cleanJs = stripTypeScriptToPureJs(fn.rawSource, { isJsx: fn.isJsx, isVarDeclarator: false, declName: fn.symbol });
      } else {
        // Compiled is FunctionDeclaration, authored was VariableDeclarator -> keep clean declarator or fn
        cleanJs = stripTypeScriptToPureJs(fn.rawSource, { isJsx: fn.isJsx, isVarDeclarator: true, declName: fn.symbol });
      }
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
        wave: 'sourcemedic-v2-fresh-oss',
        profile,
        mappedLineFraction: Number(coverage.toFixed(3)),
      });
    }
  }

  return { pairs, rejected };
}

function deterministicSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 2147483647 || 20261206;
}

/**
 * Extract TypeScript interfaces/types from package `.ts` and `.d.ts` files into `source/__authored_types__.ts`
 * so `extract_authored_types()` supervises `type_names` from the package's real official type definitions.
 */
function exportAuthoredTypes(pkgRoot, sourceDir) {
  fs.mkdirSync(sourceDir, { recursive: true });
  const files = walkFiles(pkgRoot).filter(f => /\.(ts|tsx|d\.ts|d\.mts)$/.test(f));
  const chunks = [];
  let totalBytes = 0;
  for (const fp of files) {
    if (totalBytes > 400_000) break;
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

/**
 * Build a bounded virtual entry if the main entry bundles larger than maxBytes.
 * Finds unminified first-party source files and re-exports a rich subset that fits cleanly under maxBytes.
 */
async function buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir) {
  const extPlugin = makeExternalPlugin(pkgRoot, pkgJson);

  for (const cand of candidates) {
    const unminOut = path.join(workDir, 'bundle.unmin.js');
    try {
      await esbuild.build({
        entryPoints: [cand.path],
        bundle: true,
        minify: false,
        sourcemap: 'external',
        sourcesContent: true,
        format: 'esm',
        target: 'es2020',
        plugins: [extPlugin],
        outfile: unminOut,
        logLevel: 'silent',
      });
      const code = fs.readFileSync(unminOut, 'utf8');
      const map = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
      if (code.length < 1500) continue;
      // Check minified size to ensure it fits within our bundle budget (<= 245 KB)
      const esbOut = path.join(workDir, 'bundle.esbuild.js');
      await esbuild.build({
        entryPoints: [cand.path],
        bundle: true,
        minify: true,
        sourcemap: 'external',
        sourcesContent: true,
        format: 'esm',
        target: 'es2020',
        plugins: [extPlugin],
        outfile: esbOut,
        logLevel: 'silent',
      });
      const esbCode = stripTrailingSourceMapComment(fs.readFileSync(esbOut, 'utf8'));
      const esbMap = JSON.parse(fs.readFileSync(esbOut + '.map', 'utf8'));
      if (esbCode.length <= 245_000 && esbCode.length >= 600) {
        return { entry: cand.path, entryRel: cand.rel, unminCode: code, unminMap: map, esbCode, esbMap };
      }
      // If main entry is too big (>245KB minified), try creating a bounded multi-module subset barrel
      const firstPartyFiles = walkFiles(pkgRoot)
        .filter(f => /\.(ts|tsx|js|mjs)$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.d.mts') && !f.endsWith('.min.js'))
        .filter(f => {
          const rel = path.relative(pkgRoot, f);
          if (/^(test|tests|__tests__|spec|bench|benchmark|examples?|docs?|scripts?|cjs|umd)\//i.test(rel)) return false;
          const sz = fs.statSync(f).size;
          return sz >= 300 && sz <= 45_000 && !isLikelyMinified(fs.readFileSync(f, 'utf8'));
        })
        .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
      if (firstPartyFiles.length >= 3) {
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
              entryPoints: [barrelPath],
              bundle: true,
              minify: false,
              sourcemap: 'external',
              sourcesContent: true,
              format: 'esm',
              target: 'es2020',
              plugins: [extPlugin],
              outfile: unminOut,
              logLevel: 'silent',
            });
            await esbuild.build({
              entryPoints: [barrelPath],
              bundle: true,
              minify: true,
              sourcemap: 'external',
              sourcesContent: true,
              format: 'esm',
              target: 'es2020',
              plugins: [extPlugin],
              outfile: esbOut,
              logLevel: 'silent',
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
    } catch {
      // try next candidate
    }
  }
  return null;
}

function buildSourceByHash(unminMap, pkgRoot) {
  const byHash = new Map();
  const sources = unminMap.sources || [];
  const contents = unminMap.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 40) continue;
    if (isLikelyMinified(txt)) continue;
    const rawPath = sources[i] || `src/file_${i}.js`;
    if (rawPath.includes('__sm_barrel__')) continue;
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
  return byHash;
}

async function processPackage(pkgName, outRoot, { force = false, allowObfuscate = true, obfIndex = 0 } = {}) {
  assertNotBlocklisted(pkgName);
  const slug = pkgSlug(pkgName);
  const pkgDir = path.join(outRoot, slug);
  const receiptPath = path.join(pkgDir, 'receipt.json');

  if (!force && fs.existsSync(receiptPath)) {
    const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    if (prev.ok) return prev;
  }

  fs.mkdirSync(pkgDir, { recursive: true });
  const meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`);
  const version = meta.version;
  const license = typeof meta.license === 'string' ? meta.license : (meta.license?.type || 'UNKNOWN');
  if (!isAllowedLicense(meta.license)) {
    return { pkg: pkgName, slug, ok: false, reason: `disallowed_license:${license}` };
  }
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl) {
    return { pkg: pkgName, slug, ok: false, reason: 'missing_tarball' };
  }

  const tgzPath = path.join(pkgDir, 'package.tgz');
  const extractDir = path.join(pkgDir, 'pkg');
  if (!fs.existsSync(tgzPath)) {
    await downloadFile(tarballUrl, tgzPath);
  }
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'ignore' });

  const pkgRoot = path.join(extractDir, 'package');
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return { pkg: pkgName, slug, ok: false, reason: 'missing_package_json' };
  }
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const candidates = discoverEntryCandidates(pkgRoot, pkgJson);
  if (!candidates.length) {
    return { pkg: pkgName, slug, ok: false, reason: 'no_unminified_entry' };
  }

  const workDir = path.join(pkgDir, 'work');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const built = await buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir);
  if (!built) {
    return { pkg: pkgName, slug, ok: false, reason: 'esbuild_failed_or_oversized' };
  }

  const sourceByHash = buildSourceByHash(built.unminMap, pkgRoot);
  if (!sourceByHash.size) {
    return { pkg: pkgName, slug, ok: false, reason: 'no_readable_sources_in_map' };
  }

  // Export authored TS/d.ts types for type_names supervision
  exportAuthoredTypes(pkgRoot, path.join(pkgDir, 'source'));

  const repoId = `npm__${slug}`;
  const variants = {};

  // ---- Variant A: esbuild_minify ----
  {
    const vDir = path.join(pkgDir, 'variants', 'esbuild_minify');
    fs.mkdirSync(vDir, { recursive: true });
    const assetName = `${slug}.esbuild.js`;
    const code = built.esbCode;
    fs.writeFileSync(path.join(vDir, assetName), code);
    fs.writeFileSync(path.join(vDir, assetName + '.map'), JSON.stringify(built.esbMap));
    const { pairs, rejected } = extractAlignedPairs({
      code, map: built.esbMap, sourceByHash, chunk: assetName, repo: repoId, profile: 'esbuild_minify', isObfuscated: false,
    });
    fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));
    variants.esbuild_minify = { asset: assetName, bytes: code.length, pairs: pairs.length, rejected };
  }

  // ---- Variant B: terser_mangle ----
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
        sourceMap: {
          content: built.unminMap,
          includeSources: true,
          filename: assetName,
        },
      },
    );
    const code = stripTrailingSourceMapComment(tRes.code || '');
    const tMap = JSON.parse(tRes.map);
    // Ensure sourcesContent is intact
    if (!tMap.sourcesContent || tMap.sourcesContent.some(x => typeof x !== 'string')) {
      const contentLookup = new Map();
      (built.unminMap.sources || []).forEach((s, idx) => contentLookup.set(s, built.unminMap.sourcesContent?.[idx]));
      tMap.sourcesContent = (tMap.sources || []).map((s, idx) => tMap.sourcesContent?.[idx] ?? contentLookup.get(s) ?? null);
    }
    fs.writeFileSync(path.join(vDir, assetName), code);
    fs.writeFileSync(path.join(vDir, assetName + '.map'), JSON.stringify(tMap));
    const { pairs, rejected } = extractAlignedPairs({
      code, map: tMap, sourceByHash, chunk: assetName, repo: repoId, profile: 'terser_mangle', isObfuscated: false,
    });
    fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));
    variants.terser_mangle = { asset: assetName, bytes: code.length, pairs: pairs.length, rejected };
  } catch (err) {
    variants.terser_mangle = { error: String(err.message || err).slice(0, 160), pairs: 0 };
  }

  // ---- Variant C: obfuscated (for bundles <= 130KB unminified or <= 55KB esbuild-minified) ----
  if (allowObfuscate && (built.unminCode.length <= 130_000 || built.esbCode.length <= 55_000)) {
    try {
      const vDir = path.join(pkgDir, 'variants', 'obfuscated');
      fs.mkdirSync(vDir, { recursive: true });
      const assetName = `${slug}.obfuscated.js`;
      const useRc4 = (obfIndex % 3) === 1;
      const useHexNums = (obfIndex % 2) === 0;
      const obfOpts = {
        target: 'browser-no-eval',
        compact: true,
        seed: deterministicSeed(pkgName),
        stringArray: true,
        stringArrayThreshold: 0.75,
        stringArrayEncoding: [useRc4 ? 'rc4' : 'base64'],
        stringArrayRotate: true,
        stringArrayShuffle: true,
        numbersToExpressions: useHexNums,
        simplify: true,
        controlFlowFlattening: true,
        controlFlowFlatteningThreshold: 0.35,
        deadCodeInjection: false,
        renameGlobals: false,
        renameProperties: false,
        selfDefending: false,
        debugProtection: false,
        sourceMap: true,
        sourceMapMode: 'separate',
        sourceMapSourcesMode: 'sources-content',
        inputFileName: 'bundle.unmin.js',
        sourceMapFileName: assetName + '.map',
      };
      const obfRes = obfuscator.obfuscate(built.unminCode, obfOpts);
      const code = stripTrailingSourceMapComment(obfRes.getObfuscatedCode());
      const rawObfMap = JSON.parse(obfRes.getSourceMap());
      const composedMap = remapping([rawObfMap, built.unminMap], () => null);
      if (code.length <= 255_000) {
        fs.writeFileSync(path.join(vDir, assetName), code);
        fs.writeFileSync(path.join(vDir, assetName + '.map'), JSON.stringify(composedMap));
        const { pairs, rejected } = extractAlignedPairs({
          code, map: composedMap, sourceByHash, chunk: assetName, repo: repoId, profile: 'obfuscated', isObfuscated: true,
        });
        fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));
        variants.obfuscated = {
          asset: assetName,
          bytes: code.length,
          pairs: pairs.length,
          encoding: useRc4 ? 'rc4' : 'base64',
          numbersToExpressions: useHexNums,
          rejected,
        };
      } else {
        variants.obfuscated = { skipped: `oversized_after_obf:${code.length}`, pairs: 0 };
      }
    } catch (err) {
      variants.obfuscated = { error: String(err.message || err).slice(0, 160), pairs: 0 };
    }
  }

  // Clean up temporary work files to save disk space (keep source/ and variants/)
  fs.rmSync(workDir, { recursive: true, force: true });

  const totalPairs = Object.values(variants).reduce((s, v) => s + (v.pairs || 0), 0);
  const receipt = {
    ok: totalPairs >= 3,
    pkg: pkgName,
    slug,
    repo: repoId,
    version,
    license,
    entry: built.entryRel,
    unmin_bytes: built.unminCode.length,
    first_party_files: sourceByHash.size,
    total_pairs: totalPairs,
    variants,
  };
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const outRoot = path.resolve(getArg('--out-dir', '.local/sourcemedic-v2-fresh-oss'));
  const pkgArg = getArg('--packages', null);
  const maxPackages = Number(getArg('--max-packages', '65'));
  const maxObfPackages = Number(getArg('--max-obf-packages', '35'));
  const concurrency = Math.max(1, Number(getArg('--concurrency', '4')));
  const force = args.includes('--force');

  const packages = pkgArg
    ? pkgArg.split(',').map(s => s.trim()).filter(Boolean)
    : CANDIDATE_PACKAGES;

  // Upfront strict blocklist validation
  for (const p of packages) assertNotBlocklisted(p);

  fs.mkdirSync(outRoot, { recursive: true });
  const results = [];
  let okCount = 0;
  let obfCount = 0;
  let cursor = 0;

  async function worker() {
    while (true) {
      if (okCount >= maxPackages) return;
      const idx = cursor++;
      if (idx >= packages.length) return;
      const pkgName = packages[idx];
      try {
        const allowObfuscate = obfCount < maxObfPackages;
        const myObfIdx = obfCount;
        const r = await processPackage(pkgName, outRoot, { force, allowObfuscate, obfIndex: myObfIdx });
        results.push(r);
        if (r.ok) {
          okCount++;
          if ((r.variants?.obfuscated?.pairs || 0) > 0) obfCount++;
        }
        console.log(JSON.stringify({
          pkg: pkgName,
          ok: r.ok,
          version: r.version,
          license: r.license,
          esbuild_pairs: r.variants?.esbuild_minify?.pairs ?? 0,
          terser_pairs: r.variants?.terser_mangle?.pairs ?? 0,
          obf_pairs: r.variants?.obfuscated?.pairs ?? 0,
          reason: r.reason || undefined,
        }));
      } catch (err) {
        const fail = { pkg: pkgName, ok: false, reason: String(err.message || err).slice(0, 180) };
        results.push(fail);
        console.log(JSON.stringify(fail));
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const summary = {
    total_attempted: results.length,
    ok_packages: results.filter(r => r.ok).length,
    failed_packages: results.filter(r => !r.ok).length,
    obfuscated_packages: results.filter(r => (r.variants?.obfuscated?.pairs || 0) > 0).length,
    total_pairs_esbuild: results.reduce((s, r) => s + (r.variants?.esbuild_minify?.pairs || 0), 0),
    total_pairs_terser: results.reduce((s, r) => s + (r.variants?.terser_mangle?.pairs || 0), 0),
    total_pairs_obfuscated: results.reduce((s, r) => s + (r.variants?.obfuscated?.pairs || 0), 0),
    blocklist_checked: EXCLUDED_BLOCKLIST.size,
    packages: results,
  };
  fs.writeFileSync(path.join(outRoot, 'corpus_manifest.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log('\nSUMMARY:', JSON.stringify({
    ok_packages: summary.ok_packages,
    obfuscated_packages: summary.obfuscated_packages,
    total_pairs_esbuild: summary.total_pairs_esbuild,
    total_pairs_terser: summary.total_pairs_terser,
    total_pairs_obfuscated: summary.total_pairs_obfuscated,
  }));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
