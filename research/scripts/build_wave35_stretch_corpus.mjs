#!/usr/bin/env node
/**
 * Acquire & compile fresh, strictly-untouched multi-file (>25 files) MIT/Apache JS/TS repos
 * for Wave-35 Stretch Pools:
 *   - Pool A (`.local/sourcemedic-wave35-stretch/hard_bundles/<slug>/variants/<profile>/`):
 *       7 targeted profiles:
 *         `terser_mangle_props` (with exact `prop_map.json`),
 *         `closure_advanced` (with exact `prop_map.json`),
 *         `swc_es5`,
 *         `esbuild_es2015`,
 *         `obf_cff_deadcode`,
 *         `obf_self_defend`,
 *         `js_confuser`
 *   - Pool B (`.local/sourcemedic-wave35-stretch/arch_bundles/<slug>/`):
 *       Multi-file (>25 files) minified bundles + source maps for Architect Stage-A & Multi-Module RL/SFT.
 *
 * Disk-frugal (< 150 MB peak): downloads each GitHub tarball into a temp dir, extracts source files,
 * bundles with esbuild (no `npm install`), compiles variants, and immediately removes raw sources.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const hardReq = createRequire(new URL('../../.local/hard-compilers/package.json', import.meta.url));

const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../node_modules/terser');
const obfuscator = require('../node_modules/javascript-obfuscator');
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

const closureJarMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureJarMod === 'string' ? closureJarMod : closureJarMod.default;
const swc = hardReq('@swc/core');
const JsConfuser = hardReq('js-confuser');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local', 'sourcemedic-wave35-stretch');
const HARD_ROOT = path.join(OUT_ROOT, 'hard_bundles');
const ARCH_ROOT = path.join(OUT_ROOT, 'arch_bundles');
fs.mkdirSync(HARD_ROOT, { recursive: true });
fs.mkdirSync(ARCH_ROOT, { recursive: true });

// Strictly vetted untouched MIT/Apache multi-file JS/TS repos (0 overlap with ledger, architect-v1, or any eval corpus)
const REPOS = [
  { owner: 'Splidejs', repo: 'splide', license: 'MIT', srcHints: ['src/js'] },
  { owner: 'dimsemenov', repo: 'PhotoSwipe', license: 'MIT', srcHints: ['src/js'] },
  { owner: 'hotwired', repo: 'turbo', license: 'MIT', srcHints: ['src'] },
  { owner: 'alpinejs', repo: 'alpine', license: 'MIT', srcHints: ['packages/alpinejs/src'] },
  { owner: 'jonobr1', repo: 'two.js', license: 'MIT', srcHints: ['src'] },
  { owner: 'katex', repo: 'KaTeX', license: 'MIT', srcHints: ['src'] },
  { owner: 'wanasit', repo: 'chrono', license: 'MIT', srcHints: ['src'] },
  { owner: 'peggyjs', repo: 'peggy', license: 'MIT', srcHints: ['lib'] },
  { owner: 'csstree', repo: 'csstree', license: 'MIT', srcHints: ['lib'] },
  { owner: 'graphql', repo: 'graphql-js', license: 'MIT', srcHints: ['src'] },
  { owner: 'SortableJS', repo: 'Sortable', license: 'MIT', srcHints: ['src', 'plugins'] },
  { owner: 'atomiks', repo: 'tippyjs', license: 'MIT', srcHints: ['src'] },
  { owner: 'taye', repo: 'interact.js', license: 'MIT', srcHints: ['packages/@interactjs/core', 'packages/@interactjs/actions'] },
  { owner: 'floating-ui', repo: 'floating-ui', license: 'MIT', srcHints: ['packages/dom/src', 'packages/core/src'] },
  { owner: 'tinyplex', repo: 'tinybase', license: 'MIT', srcHints: ['src'] },
  { owner: 'catamphetamine', repo: 'libphonenumber-js', license: 'MIT', srcHints: ['source'] },
  { owner: 'TanStack', repo: 'query', license: 'MIT', srcHints: ['packages/query-core/src'] },
  { owner: 'TanStack', repo: 'form', license: 'MIT', srcHints: ['packages/form-core/src'] },
  { owner: 'TanStack', repo: 'virtual', license: 'MIT', srcHints: ['packages/virtual-core/src'] },
  { owner: 'urql-graphql', repo: 'urql', license: 'MIT', srcHints: ['packages/core/src'] },
  { owner: 'centrifugal', repo: 'centrifuge-js', license: 'MIT', srcHints: ['src'] },
  { owner: 'fengyuanchen', repo: 'viewerjs', license: 'MIT', srcHints: ['src/js'] },
  { owner: 'visjs', repo: 'vis-timeline', license: 'Apache-2.0/MIT', srcHints: ['lib'] },
  { owner: 'unjs', repo: 'unstorage', license: 'MIT', srcHints: ['src'] },
  { owner: 'frappe', repo: 'charts', license: 'MIT', srcHints: ['src/js'] },
  { owner: 'frappe', repo: 'datatable', license: 'MIT', srcHints: ['src'] },
  { owner: 'juliangarnier', repo: 'anime', license: 'MIT', srcHints: ['src'] },
  { owner: 'apexcharts', repo: 'apexcharts.js', license: 'MIT', srcHints: ['src'] },
  { owner: 'nolimits4web', repo: 'swiper', license: 'MIT', srcHints: ['src'] },
  { owner: 'spencermountain', repo: 'compromise', license: 'MIT', srcHints: ['src'] },
  { owner: 'ohmjs', repo: 'ohm', license: 'MIT', srcHints: ['packages/ohm-js/src'] },
  { owner: 'jagenjo', repo: 'litegraph.js', license: 'MIT', srcHints: ['src'] },
];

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

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach',
  'find', 'findIndex', 'some', 'every', 'includes', 'indexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'flatMap',
  'keys', 'values', 'entries', 'assign', 'create', 'freeze', 'defineProperty', 'hasOwnProperty', 'fromEntries',
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'then', 'catch', 'finally', 'resolve', 'reject', 'all',
  'trim', 'split', 'replace', 'match', 'test', 'exec', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'padStart', 'toFixed',
  'floor', 'ceil', 'round', 'abs', 'min', 'max', 'random', 'pow', 'sqrt', 'now', 'parse', 'stringify',
  'document', 'window', 'console', 'log', 'warn', 'error', 'getElementById', 'querySelector', 'querySelectorAll',
  'createElement', 'createElementNS', 'appendChild', 'removeChild', 'addEventListener', 'removeEventListener',
  'setAttribute', 'getAttribute', 'classList', 'className', 'textContent', 'innerHTML', 'innerText', 'style', 'dataset',
  'value', 'checked', 'disabled', 'selected', 'target', 'currentTarget', 'preventDefault', 'stopPropagation', 'key', 'code',
  'type', 'click', 'submit', 'change', 'input', 'keydown', 'focus', 'blur', 'children', 'parentElement', 'closest', 'remove',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'getBoundingClientRect', 'getContext', 'fillRect', 'clearRect',
  'beginPath', 'moveTo', 'lineTo', 'stroke', 'fill', 'arc', 'fillStyle', 'strokeStyle', 'lineWidth', 'font', 'fillText',
  'localStorage', 'getItem', 'setItem', 'removeItem', 'URL', 'createObjectURL', 'revokeObjectURL', 'Blob', 'download', 'href',
  'default', 'exports', 'module', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
  'charCodeAt', 'codePointAt', 'fromCharCode', 'substring', 'substr', 'lastIndexOf', 'replaceAll',
  'byteLength', 'byteOffset', 'buffer', 'subarray', 'setUint8', 'getUint8', 'setUint32', 'getUint32',
];

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), { loader: 'tsx', jsx: 'preserve', target: 'esnext' }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch {}
  return null;
}

function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  const keys = VISITOR_KEYS[node.type] || [];
  for (const k of keys) {
    const val = node[k];
    if (Array.isArray(val)) for (const c of val) walkAst(c, fn, node);
    else if (val && typeof val === 'object') walkAst(val, fn, node);
  }
}

function collectNamedFunctions(code) {
  let ast;
  try { ast = babelParse(code, PURE_JS_PARSE_OPTS); } catch { return []; }
  const out = [];
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
      out.push({
        name: node.id.name,
        start: node.start,
        end: node.end,
        line: node.loc?.start?.line || 1,
        startCol: node.loc?.start?.column || 0,
        endLine: node.loc?.end?.line || 1,
        endCol: node.loc?.end?.column || 0,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const d = node.declarations[0];
      if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
        if (node.start != null && node.end != null) {
          out.push({
            name: d.id.name,
            start: node.start,
            end: node.end,
            line: node.loc?.start?.line || 1,
            startCol: node.loc?.start?.column || 0,
            endLine: node.loc?.end?.line || 1,
            endCol: node.loc?.end?.column || 0,
            code: code.slice(node.start, node.end),
          });
        }
      }
    }
  });
  return out;
}

function indexSourceFunctions(map) {
  const byFile = new Map();
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 30) continue;
    const rawPath = String(sources[i] || `src/file_${i}.js`)
      .replace(/^(\.\.\/)+/, '')
      .replace(/^[^/]+-[0-9a-f]{7,40}\//i, '')
      .replace(/^webpack:\/\/[^/]*\//, '');
    if (rawPath.includes('__sm_barrel__') || rawPath.includes('node_modules')) continue;
    let ast;
    try {
      ast = babelParse(txt, {
        sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true,
        plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait', 'decorators-legacy'],
      });
    } catch { continue; }
    const fns = [];
    walkAst(ast.program, (node) => {
      let name = null;
      const start = node.start;
      const end = node.end;
      const startLine = node.loc?.start?.line;
      const endLine = node.loc?.end?.line;
      if (node.type === 'FunctionDeclaration' && node.id?.name) {
        name = node.id.name;
      } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
        const d = node.declarations[0];
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
          name = d.id.name;
        }
      }
      if (!name || name.length < 2 || start == null || end == null) return;
      const rawCode = txt.slice(start, end);
      if (rawCode.length < 25 || rawCode.length > 9000) return;
      const cleanJs = stripTsToJs(rawCode);
      if (!cleanJs) return;
      fns.push({ name, startLine, endLine, code: cleanJs, path: rawPath });
    });
    if (fns.length) byFile.set(i, fns);
  }
  return byFile;
}

function extractPairsFromMap({ code, map, assetName, repo, profile, isObfuscated = false }) {
  const byFile = indexSourceFunctions(map);
  if (!byFile.size) return [];
  const trace = new TraceMap(map);
  const decoded = decodedMappings(trace);
  const compiledFns = collectNamedFunctions(code);
  const pairs = [];
  const seenKey = new Set();

  for (const cf of compiledFns) {
    const maxLen = isObfuscated ? 28000 : 12000;
    if (cf.code.length < 18 || cf.code.length > maxLen) continue;
    const votes = new Map();
    for (let ln = cf.line - 1; ln < Math.min(decoded.length, cf.endLine); ln++) {
      for (const seg of (decoded[ln] || [])) {
        if (seg.length < 4) continue;
        const col = seg[0];
        if (ln === cf.line - 1 && col < cf.startCol) continue;
        if (ln === cf.endLine - 1 && col > cf.endCol) continue;
        const srcIdx = seg[1];
        const srcLine = seg[2] + 1;
        const fns = byFile.get(srcIdx);
        if (!fns) continue;
        for (const sf of fns) {
          if (srcLine >= sf.startLine && srcLine <= sf.endLine) {
            const k = `${srcIdx}:${sf.name}:${sf.startLine}`;
            votes.set(k, (votes.get(k) || 0) + 1);
            break;
          }
        }
      }
    }
    if (!votes.size) continue;
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [bestKey, bestVotes] = sorted[0];
    const totalVotes = sorted.reduce((s, [, v]) => s + v, 0);
    if (bestVotes < (isObfuscated ? 1 : 2) || bestVotes / Math.max(1, totalVotes) < 0.50) continue;
    const [srcIdxStr, sfName, sfLineStr] = bestKey.split(':');
    const sf = byFile.get(Number(srcIdxStr))?.find((x) => x.name === sfName && String(x.startLine) === sfLineStr);
    if (!sf) continue;
    const dedup = `${cf.name}@${cf.start}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);
    pairs.push({
      split: 'train',
      repo,
      profile,
      is_obfuscated: isObfuscated,
      source: sf.code,
      authoredPath: sf.path,
      authored_path: sf.path,
      suggestedName: sf.name,
      suggested_name: sf.name,
      unit_kind: 'function',
      compiled: [{ asset: assetName, name: cf.name, start: cf.start, end: cf.end, code: cf.code }],
    });
  }
  return pairs;
}

function composeMap(outerMapRaw, unminMap) {
  const rawMap = typeof outerMapRaw === 'string' ? JSON.parse(outerMapRaw) : outerMapRaw;
  rawMap.sources = ['bundle.unmin.js'];
  return remapping([rawMap, { ...unminMap, file: 'bundle.unmin.js' }], () => null);
}

function listSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (/^(?:node_modules|dist|build|test|tests|__tests__|__mocks__|spec|specs|stories|docs|examples|demo|demos|benchmarks|fixtures|coverage|\..*)$/i.test(ent.name)) {
        continue;
      }
      listSourceFiles(full, out);
    } else if (ent.isFile()) {
      if (/\.(?:ts|tsx|js|mjs|jsx)$/i.test(ent.name) && !/\.d\.ts$|\.(?:test|spec|stories|bench|mock)\./i.test(ent.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

async function buildEsbuildBundle(files, repoRootDir, tmpDir, { format = 'esm', maxFiles = 120 } = {}) {
  const chosen = files.slice(0, maxFiles);
  const barrelPath = path.join(tmpDir, `__sm_barrel_${format}_${chosen.length}.ts`);
  const lines = chosen.map((f, i) => {
    let rel = path.relative(tmpDir, f).replace(/\\/g, '/');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return `import * as _m${i} from ${JSON.stringify(rel)};`;
  });
  lines.push(`export const __sm_all__ = [${chosen.map((_, i) => `_m${i}`).join(', ')}];`);
  if (format === 'iife') {
    lines.push('if (typeof globalThis !== "undefined") globalThis.__sm_bundle__ = __sm_all__;');
  }
  fs.writeFileSync(barrelPath, lines.join('\n') + '\n', 'utf8');

  const outJs = path.join(tmpDir, `unmin_${format}_${chosen.length}.js`);
  await esbuild.build({
    entryPoints: [barrelPath],
    bundle: true,
    format,
    target: 'es2020',
    platform: 'browser',
    jsx: 'automatic',
    sourcemap: 'external',
    sourcesContent: true,
    minify: false,
    outfile: outJs,
    logLevel: 'silent',
    loader: { '.css': 'text', '.scss': 'text', '.svg': 'text', '.html': 'text', '.txt': 'text', '.glsl': 'text' },
    // Externalize all bare npm specifiers so zero `npm install` is needed
    plugins: [{
      name: 'externalize-bare',
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (path.isAbsolute(args.path)) return null;
          return { path: args.path, external: true };
        });
      },
    }],
  });
  if (!fs.existsSync(outJs) || !fs.existsSync(`${outJs}.map`)) return null;
  const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
  const map = JSON.parse(fs.readFileSync(`${outJs}.map`, 'utf8'));
  // Normalize source paths to clean repo-relative `src/...`
  map.sources = (map.sources || []).map((s) => {
    const abs = path.resolve(path.dirname(outJs), s);
    if (abs.startsWith(repoRootDir)) {
      return path.relative(repoRootDir, abs).replace(/\\/g, '/');
    }
    return String(s).replace(/^(\.\.\/)+/, '');
  });
  return { code, map, fileCount: chosen.length };
}

async function trySingleFileOrBarrelBundle(srcFiles, repoRootDir, tmpDir, { maxFiles, format }) {
  // Try bundling all files together first; if some file has an incompatible syntax/import, drop failing files individually
  try {
    const b = await buildEsbuildBundle(srcFiles, repoRootDir, tmpDir, { format, maxFiles });
    if (b && b.code.length > 1500) return b;
  } catch {}
  // Fallback: test files in small batches to keep only cleanly-bundlable ones
  const good = [];
  const batchSize = 10;
  for (let i = 0; i < Math.min(srcFiles.length, maxFiles); i += batchSize) {
    const slice = srcFiles.slice(i, i + batchSize);
    try {
      const b = await buildEsbuildBundle(slice, repoRootDir, tmpDir, { format, maxFiles: batchSize });
      if (b && b.code.length > 100) {
        good.push(...slice);
        continue;
      }
    } catch {}
    for (const f of slice) {
      try {
        const b = await buildEsbuildBundle([f], repoRootDir, tmpDir, { format, maxFiles: 1 });
        if (b && b.code.length > 50) good.push(f);
      } catch {}
    }
  }
  if (good.length < 3) return null;
  try {
    return await buildEsbuildBundle(good, repoRootDir, tmpDir, { format, maxFiles: good.length });
  } catch {
    return null;
  }
}

function prepareForClosure(unminCode) {
  let code = String(unminCode || '');
  const exports = [];
  code = code.replace(/export\s*\{([^}]+)\}\s*;?/g, (_, body) => {
    const parts = body.split(',').map((s) => s.trim()).filter(Boolean);
    const assigns = [];
    for (const p of parts) {
      const m = p.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (m) {
        exports.push(m[1]);
        assigns.push(`window[${JSON.stringify('__sm_exp_' + (m[2] || m[1]))}] = ${m[1]};`);
      }
    }
    return assigns.join('\n');
  });
  code = code.replace(/\bexport\s+default\s+/g, 'window["__sm_exp_default"] = ');
  code = code.replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, '');
  code = code.replace(/^\s*import\s+[^;]+;\s*$/gm, '');
  if (!exports.length) {
    const fns = collectNamedFunctions(code).slice(0, 24);
    if (fns.length) {
      code += '\n' + fns.map((f, i) => `window["__sm_fn_${i}"] = ${f.name};`).join('\n') + '\n';
    }
  }
  return code;
}

async function compileTerserMangleProps(unminCode, unminMap, assetName) {
  const nameCache = {};
  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      nameCache,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: {
        toplevel: true,
        properties: {
          regex: /^[a-z][A-Za-z0-9_]{2,}$/,
          reserved: RESERVED_PROPS,
          keep_quoted: true,
        },
      },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: assetName },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = JSON.parse(tRes.map);
  if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
    const lk = new Map();
    (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
    map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
  }
  const propMap = {};
  const rawProps = nameCache?.props?.props || {};
  for (const [origKeyRaw, mangled] of Object.entries(rawProps)) {
    const orig = origKeyRaw.startsWith('$') ? origKeyRaw.slice(1) : origKeyRaw;
    if (typeof mangled === 'string' && mangled && orig && mangled !== orig && !propMap[mangled]) {
      propMap[mangled] = orig;
    }
  }
  return { code, map, propMap };
}

async function compileTerserMangle(unminCode, unminMap, assetName) {
  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      compress: { passes: 2 },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: assetName },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = JSON.parse(tRes.map);
  if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
    const lk = new Map();
    (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
    map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
  }
  return { code, map };
}

async function compileEsbuildEs2015(unminCode, unminMap, assetName) {
  const esb = await esbuild.transform(unminCode, {
    loader: 'js',
    target: 'es2015',
    sourcemap: 'external',
    sourcefile: 'bundle.unmin.js',
  });
  const tRes = await terserMinify(
    { 'bundle.unmin.js': esb.code },
    {
      compress: true,
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { content: esb.map, filename: assetName },
    },
  );
  return { code: stripSmComment(tRes.code || ''), map: composeMap(tRes.map, unminMap) };
}

function compileSwcEs5(unminCode, unminMap) {
  const res = swc.transformSync(unminCode, {
    filename: 'bundle.unmin.js',
    sourceMaps: true,
    jsc: {
      target: 'es5',
      parser: { syntax: 'ecmascript', jsx: true },
      minify: { compress: { passes: 2 }, mangle: { toplevel: true } },
    },
    minify: true,
  });
  return { code: stripSmComment(res.code || ''), map: composeMap(res.map, unminMap) };
}

function compileClosureAdvanced(unminCode, unminMap, tmpDir) {
  const closureIn = prepareForClosure(unminCode);
  const inFile = path.join(tmpDir, 'cc_in.js');
  const outFile = path.join(tmpDir, 'cc_out.js');
  const mapFile = `${outFile}.map`;
  const propMapFile = `${outFile}.propmap`;
  fs.writeFileSync(inFile, closureIn, 'utf8');
  execFileSync('java', [
    '-Xmx512m', '-jar', CLOSURE_JAR,
    '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
    '--language_in', 'ECMASCRIPT_NEXT',
    '--language_out', 'ECMASCRIPT_2020',
    '--warning_level', 'QUIET',
    '--jscomp_off=*',
    '--rewrite_polyfills=false',
    '--js', inFile,
    '--js_output_file', outFile,
    '--create_source_map', mapFile,
    '--property_renaming_report', propMapFile,
  ], { stdio: 'pipe', timeout: 45_000 });
  const code = stripSmComment(fs.readFileSync(outFile, 'utf8'));
  const map = composeMap(fs.readFileSync(mapFile, 'utf8'), unminMap);
  const propMap = {};
  if (fs.existsSync(propMapFile)) {
    for (const line of fs.readFileSync(propMapFile, 'utf8').split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const orig = line.slice(0, idx).trim();
      const mangled = line.slice(idx + 1).trim();
      if (orig && mangled && orig !== mangled && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(orig) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(mangled)) {
        propMap[mangled] = orig;
      }
    }
  }
  return { code, map, propMap };
}

async function compileJsObfuscator(unminCode, unminMap, assetName, profile, seed) {
  // Lower to ES2019 & strip import/export so javascript-obfuscator parses cleanly
  const scriptIn = prepareForClosure(unminCode);
  const esb = await esbuild.transform(scriptIn, {
    loader: 'js',
    target: 'es2019',
    sourcemap: 'external',
    sourcefile: 'bundle.unmin.js',
  });
  const baseMap = composeMap(esb.map, unminMap);
  const cfgs = {
    obf_cff_deadcode: {
      compact: true,
      identifierNamesGenerator: 'hexadecimal',
      stringArray: true,
      stringArrayThreshold: 0.8,
      controlFlowFlattening: true,
      controlFlowFlatteningThreshold: 0.75,
      deadCodeInjection: true,
      deadCodeInjectionThreshold: 0.25,
      simplify: true,
      renameGlobals: false,
    },
    obf_self_defend: {
      compact: true,
      identifierNamesGenerator: 'hexadecimal',
      stringArray: true,
      stringArrayThreshold: 0.9,
      stringArrayEncoding: ['rc4'],
      stringArrayRotate: true,
      stringArrayShuffle: true,
      selfDefending: true,
      debugProtection: true,
      renameGlobals: false,
    },
  };
  const obfRes = obfuscator.obfuscate(esb.code, {
    target: 'browser',
    seed,
    sourceMap: true,
    sourceMapMode: 'separate',
    sourceMapSourcesMode: 'sources-content',
    inputFileName: 'bundle.unmin.js',
    sourceMapFileName: `${assetName}.map`,
    ...cfgs[profile],
  });
  const code = stripSmComment(obfRes.getObfuscatedCode());
  const map = composeMap(obfRes.getSourceMap(), baseMap);
  return { code, map };
}

async function compileJsConfuser(unminCode, unminMap, assetName, repo) {
  const scriptIn = prepareForClosure(unminCode);
  const esb = await esbuild.transform(scriptIn, {
    loader: 'js',
    target: 'es2019',
    sourcemap: 'external',
    sourcefile: 'bundle.unmin.js',
  });
  const baseMap = composeMap(esb.map, unminMap);
  const tRes = await terserMinify({ 'bundle.unmin.js': esb.code }, {
    compress: { passes: 1 },
    mangle: { toplevel: true, reserved: ['window', 'document'] },
    format: { comments: false },
    sourceMap: { content: baseMap, includeSources: true, filename: assetName },
  });
  const preCode = stripSmComment(tRes.code || '');
  const preMap = JSON.parse(tRes.map);
  const prePairs = extractPairsFromMap({ code: preCode, map: preMap, assetName, repo, profile: 'js_confuser', isObfuscated: true });
  const truthByEmitted = new Map();
  for (const p of prePairs) {
    const c = (p.compiled || [])[0];
    if (c?.name && !truthByEmitted.has(c.name)) truthByEmitted.set(c.name, p);
  }
  const jcRes = await JsConfuser.obfuscate(preCode, {
    target: 'browser',
    compact: true,
    renameGlobals: false,
    renameVariables: true,
    stringConcealing: true,
    opaquePredicates: 0.5,
    dispatcher: 0.5,
    objectExtraction: true,
    calculator: true,
    flatten: false,
  });
  const code = typeof jcRes === 'string' ? jcRes : String(jcRes.code || '');
  const obfFns = collectNamedFunctions(code);
  const pairs = [];
  for (const fn of obfFns) {
    const origP = truthByEmitted.get(fn.name);
    if (!origP || fn.code.length > 24000) continue;
    pairs.push({
      ...origP,
      profile: 'js_confuser',
      is_obfuscated: true,
      compiled: [{ asset: assetName, name: fn.name, start: fn.start, end: fn.end, code: fn.code }],
    });
  }
  return { code, pairs };
}

function writeVariant(pkgHardDir, profile, assetName, { code, map = null, pairs = [], propMap = null }) {
  if (!code || pairs.length < 2) return 0;
  const vDir = path.join(pkgHardDir, 'variants', profile);
  fs.mkdirSync(vDir, { recursive: true });
  fs.writeFileSync(path.join(vDir, assetName), code, 'utf8');
  if (map) fs.writeFileSync(path.join(vDir, `${assetName}.map`), JSON.stringify(map), 'utf8');
  fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
  if (propMap && Object.keys(propMap).length) {
    fs.writeFileSync(path.join(vDir, 'prop_map.json'), JSON.stringify(propMap, null, 2), 'utf8');
  }
  return pairs.length;
}

function downloadAndExtract(owner, repo, workDir) {
  const tgz = path.join(workDir, `${owner}__${repo}.tar.gz`);
  const url = `https://codeload.github.com/${owner}/${repo}/tar.gz/HEAD`;
  execFileSync('curl', ['-fsSL', '--max-time', '30', '-o', tgz, url], { stdio: 'pipe' });
  const extDir = path.join(workDir, 'src');
  fs.mkdirSync(extDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', extDir], { stdio: 'pipe' });
  fs.rmSync(tgz, { force: true });
  const top = fs.readdirSync(extDir).find((d) => fs.statSync(path.join(extDir, d)).isDirectory());
  return top ? path.join(extDir, top) : extDir;
}

async function processRepo(spec) {
  const slug = `${spec.owner}__${spec.repo}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  const pkgHardDir = path.join(HARD_ROOT, slug);
  const pkgArchDir = path.join(ARCH_ROOT, slug);
  const doneFlag = path.join(pkgHardDir, '.done_w35');
  if (fs.existsSync(doneFlag)) {
    console.log(`[skip] ${slug} already built`);
    return { slug, skipped: true };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `w35-${slug.slice(0, 16)}-`));
  const summary = { slug, files: 0, archBundles: 0, hardVariants: {} };
  try {
    const repoDir = downloadAndExtract(spec.owner, spec.repo, workDir);
    let srcFiles = [];
    for (const hint of spec.srcHints || []) {
      const hDir = path.join(repoDir, hint);
      if (fs.existsSync(hDir)) srcFiles.push(...listSourceFiles(hDir));
    }
    if (srcFiles.length < 10) {
      srcFiles = listSourceFiles(repoDir);
    }
    // Deduplicate and sort deterministically
    srcFiles = [...new Set(srcFiles)].sort();
    summary.files = srcFiles.length;
    if (srcFiles.length < 15) {
      console.log(`[skip] ${slug}: only ${srcFiles.length} source files`);
      return summary;
    }

    const bundleTmp = path.join(workDir, 'bundles');
    fs.mkdirSync(bundleTmp, { recursive: true });

    // 1. Multi-file Architect bundles (only from repos with > 25 files! Skip if already built)
    if (srcFiles.length > 25 && !fs.existsSync(path.join(pkgArchDir, 'meta.json'))) {
      const archUnmin = await trySingleFileOrBarrelBundle(srcFiles, repoDir, bundleTmp, { maxFiles: 140, format: 'esm' });
      if (archUnmin && archUnmin.code.length >= 8000) {
        const distinctSources = new Set((archUnmin.map.sources || []).filter((s) => !s.includes('__sm_barrel__'))).size;
        if (distinctSources >= 12) {
          fs.mkdirSync(pkgArchDir, { recursive: true });
          // Emit terse minified bundle + source map for Architect Stage-A & Multi-Module
          try {
            const tm = await compileTerserMangle(archUnmin.code, archUnmin.map, `${slug}.terser.js`);
            if (tm.code.length >= 4000 && tm.code.length <= 360000) {
              fs.writeFileSync(path.join(pkgArchDir, `${slug}.terser.js`), tm.code, 'utf8');
              fs.writeFileSync(path.join(pkgArchDir, `${slug}.terser.js.map`), JSON.stringify(tm.map), 'utf8');
              summary.archBundles++;
            }
          } catch {}
          // Also emit a compact subset (24-38 files) if repo is huge (>45 sources) so we get both Stage-A AND 1-shot Architect rows!
          if (distinctSources > 42 && srcFiles.length > 35) {
            const subUnmin = await trySingleFileOrBarrelBundle(srcFiles.slice(0, 32), repoDir, bundleTmp, { maxFiles: 32, format: 'esm' });
            if (subUnmin && subUnmin.code.length >= 6000) {
              try {
                const subTm = await compileTerserMangleProps(subUnmin.code, subUnmin.map, `${slug}.sub.props.js`);
                if (subTm.code.length >= 4000 && subTm.code.length <= 260000) {
                  fs.writeFileSync(path.join(pkgArchDir, `${slug}.sub.props.js`), subTm.code, 'utf8');
                  fs.writeFileSync(path.join(pkgArchDir, `${slug}.sub.props.js.map`), JSON.stringify(subTm.map), 'utf8');
                  summary.archBundles++;
                }
              } catch {}
            }
          }
          fs.writeFileSync(path.join(pkgArchDir, 'meta.json'), JSON.stringify({
            slug, owner: spec.owner, repo: spec.repo, license: spec.license,
            total_source_files: srcFiles.length, bundled_sources: distinctSources,
          }, null, 2));
        }
      }
    }

    // 2. Hard-profile focused bundle (12 KB - 55 KB unmin JS -> fast & high density across all 7 profiles)
    // Pick files with rich code (skip tiny index re-exports) up to ~45 KB total source
    const rankedFiles = srcFiles
      .map((f) => ({ f, sz: fs.statSync(f).size }))
      .filter((x) => x.sz >= 600 && x.sz <= 18000)
      .sort((a, b) => b.sz - a.sz);
    const hardSlice = [];
    let accSz = 0;
    for (const item of rankedFiles) {
      if (accSz + item.sz > 55000 && hardSlice.length >= 4) break;
      hardSlice.push(item.f);
      accSz += item.sz;
      if (hardSlice.length >= 16) break;
    }
    const hardUnmin = hardSlice.length >= 2
      ? await trySingleFileOrBarrelBundle(hardSlice, repoDir, bundleTmp, { maxFiles: hardSlice.length, format: 'esm' })
      : null;

    if (hardUnmin && hardUnmin.code.length >= 3000 && hardUnmin.code.length <= 130000) {
      fs.mkdirSync(pkgHardDir, { recursive: true });
      const seed = parseInt(crypto.createHash('sha256').update(slug).digest('hex').slice(0, 8), 16) & 0x7fffffff;

      // Profile 1: terser_mangle_props
      try {
        const asset = `${slug}.terser_mangle_props.js`;
        const r = await compileTerserMangleProps(hardUnmin.code, hardUnmin.map, asset);
        const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'terser_mangle_props' });
        summary.hardVariants.terser_mangle_props = writeVariant(pkgHardDir, 'terser_mangle_props', asset, { ...r, pairs });
      } catch {}

      // Profile 2: closure_advanced
      try {
        const asset = `${slug}.closure_advanced.js`;
        const r = compileClosureAdvanced(hardUnmin.code, hardUnmin.map, bundleTmp);
        const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'closure_advanced' });
        summary.hardVariants.closure_advanced = writeVariant(pkgHardDir, 'closure_advanced', asset, { ...r, pairs });
      } catch {}

      // Profile 3: swc_es5
      try {
        const asset = `${slug}.swc_es5.js`;
        const r = compileSwcEs5(hardUnmin.code, hardUnmin.map);
        const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'swc_es5' });
        summary.hardVariants.swc_es5 = writeVariant(pkgHardDir, 'swc_es5', asset, { ...r, pairs });
      } catch {}

      // Profile 4: esbuild_es2015
      try {
        const asset = `${slug}.esbuild_es2015.js`;
        const r = await compileEsbuildEs2015(hardUnmin.code, hardUnmin.map, asset);
        const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'esbuild_es2015' });
        summary.hardVariants.esbuild_es2015 = writeVariant(pkgHardDir, 'esbuild_es2015', asset, { ...r, pairs });
      } catch {}

      // For heavy obfuscators (CFF + self-defending + js-confuser), find a compact 5 KB - 42 KB slice so obfuscation runs fast & cleanly
      let obfUnmin = hardUnmin;
      if (obfUnmin.code.length > 40000) {
        for (const k of [4, 2, 1]) {
          const cand = await trySingleFileOrBarrelBundle(hardSlice.slice(0, k), repoDir, bundleTmp, { maxFiles: k, format: 'esm' });
          if (cand && cand.code.length >= 2500 && cand.code.length <= 42000) {
            obfUnmin = cand;
            break;
          }
        }
      }

      if (obfUnmin && obfUnmin.code.length <= 65000) {
        // Profile 5: obf_cff_deadcode
        try {
          const asset = `${slug}.obf_cff_deadcode.js`;
          const r = await compileJsObfuscator(obfUnmin.code, obfUnmin.map, asset, 'obf_cff_deadcode', seed);
          const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'obf_cff_deadcode', isObfuscated: true });
          summary.hardVariants.obf_cff_deadcode = writeVariant(pkgHardDir, 'obf_cff_deadcode', asset, { ...r, pairs });
        } catch (e) { console.log(`  [warn] ${slug} obf_cff_deadcode: ${e?.message || e}`); }

        // Profile 6: obf_self_defend
        try {
          const asset = `${slug}.obf_self_defend.js`;
          const r = await compileJsObfuscator(obfUnmin.code, obfUnmin.map, asset, 'obf_self_defend', seed + 7);
          const pairs = extractPairsFromMap({ code: r.code, map: r.map, assetName: asset, repo: slug, profile: 'obf_self_defend', isObfuscated: true });
          summary.hardVariants.obf_self_defend = writeVariant(pkgHardDir, 'obf_self_defend', asset, { ...r, pairs });
        } catch (e) { console.log(`  [warn] ${slug} obf_self_defend: ${e?.message || e}`); }

        // Profile 7: js_confuser
        try {
          const asset = `${slug}.js_confuser.js`;
          const r = await compileJsConfuser(obfUnmin.code, obfUnmin.map, asset, slug);
          summary.hardVariants.js_confuser = writeVariant(pkgHardDir, 'js_confuser', asset, r);
        } catch (e) { console.log(`  [warn] ${slug} js_confuser: ${e?.message || e}`); }
      }

      fs.writeFileSync(doneFlag, JSON.stringify(summary, null, 2));
    }

    console.log(`[ok] ${slug}: files=${summary.files} arch=${summary.archBundles} hard=${JSON.stringify(summary.hardVariants)}`);
  } catch (err) {
    console.log(`[err] ${slug}: ${err?.message || err}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  return summary;
}

const results = [];
for (const spec of REPOS) {
  results.push(await processRepo(spec));
}
fs.writeFileSync(path.join(OUT_ROOT, 'corpus_build_summary.json'), JSON.stringify(results, null, 2));
console.log(`\nDone building Wave-35 stretch corpus across ${results.length} repos.`);
