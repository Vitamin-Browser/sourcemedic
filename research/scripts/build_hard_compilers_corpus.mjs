#!/usr/bin/env node
/**
 * Track 4 — Hard Compilers & Extreme Obfuscation Corpus Builder.
 *
 * Compiles a diverse subset of our train-only Chrome-rendered web apps (`.local/sourcemedic-v2-web-apps-v2/`,
 * preserving live `640x400` screenshots + `rendered.html` + `ref_dom.json`!) AND fresh MIT/Apache npm
 * packages (`.local/sourcemedic-v2-fresh-oss/`) across ALL 6 hard/extreme real-world profiles:
 *
 *   1. `closure_simple`       : Google Closure Compiler `SIMPLE_OPTIMIZATIONS` + `--create_source_map`
 *   2. `closure_advanced`     : Google Closure Compiler `ADVANCED_OPTIMIZATIONS` (property mangling,
 *                               prototype flattening, aggressive inlining + `--create_source_map`)
 *   3. `terser_mangle_props`  : Terser 2-pass compress + internal property mangling (`mangle.properties`)
 *   4. `obfuscated_extreme`   : Heavy `javascript-obfuscator` (`_0x` hex + RC4 rotating string array +
 *                               `splitStrings` + `numbersToExpressions` + CFF 0.75 + `deadCodeInjection` +
 *                               `unicodeEscapeSequence` + chained Source Map v3)
 *   5. `es5_downleveled_swc`  : `@swc/core` `--target es5` (`_async_to_generator`, `_create_class`,
 *                               `_sliced_to_array`, `var` hoisting + chained Source Map v3)
 *   6. `js_confuser`          : `esbuild --minify --sourcemap` -> `js-confuser` (`renameGlobals: false`,
 *                               `renameVariables`, `stringConcealing`, `opaquePredicates`, `dispatcher`,
 *                               `objectExtraction`, `calculator`) — distinct 2nd obfuscator engine with
 *                               100% exact ground-truth alignment and zero name leaks!
 *
 * Output root: `.local/sourcemedic-v2-hard-compilers/`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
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
const WEB_APPS_V2 = path.join(REPO_ROOT, '.local/sourcemedic-v2-web-apps-v2');
const FRESH_OSS = path.join(REPO_ROOT, '.local/sourcemedic-v2-fresh-oss');
const OUT_ROOT = path.join(REPO_ROOT, '.local/sourcemedic-v2-hard-compilers');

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

// Standard DOM / JS properties that must NEVER be mangled by Terser `--mangle-props`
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
];

function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), { loader: 'tsx', jsx: 'preserve', target: 'esnext' }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch { /* fall through */ }
  return null;
}

function sha256(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function stripSmComment(code) { return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim(); }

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
        endCol: node.loc?.end?.column ?? 1e9,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const d = node.declarations[0];
      if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
        out.push({
          name: d.id.name,
          start: node.start,
          end: node.end,
          line: node.loc?.start?.line || 1,
          startCol: node.loc?.start?.column || 0,
          endLine: node.loc?.end?.line || 1,
          endCol: node.loc?.end?.column ?? 1e9,
          code: code.slice(node.start, node.end),
        });
      }
    }
  });
  return out;
}

function indexSourceFunctions(map) {
  const byFile = new Map(); // sourceIdx -> [{name, startLine, endLine, code, path}]
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 30) continue;
    const rawPath = String(sources[i] || `src/file_${i}.js`)
      .replace(/^(\.\.\/)+/, '')
      .replace(/^pkg\/package\//, '')
      .replace(/^package\//, '');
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
      let start = node.start;
      let end = node.end;
      let startLine = node.loc?.start?.line;
      let endLine = node.loc?.end?.line;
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
    if (cf.code.length < 18 || cf.code.length > 12000) continue;
    // Count mapped source-function votes across generated lines/columns of `cf` (column-accurate for 1-line bundles!)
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
    if (bestVotes < 2 || bestVotes / Math.max(1, totalVotes) < 0.55) continue;
    const [srcIdxStr, sfName, sfLineStr] = bestKey.split(':');
    const sf = byFile.get(Number(srcIdxStr))?.find(x => x.name === sfName && String(x.startLine) === sfLineStr);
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
      compiled: [{
        asset: assetName,
        name: cf.name,
        start: cf.start,
        end: cf.end,
        code: cf.code,
      }],
    });
  }
  return pairs;
}

/**
 * Make an unminified ESM bundle Closure-Compiler-compatible (strip `export` / `import` keywords into
 * top-level declarations + `window['__exp_k'] = fn` anchors so `ADVANCED` preserves all real functions
 * while aggressively mangling properties, flattening prototypes, and folding expressions!).
 */
function prepareForClosure(unminCode) {
  let code = String(unminCode || '');
  // Convert `export { a, b as c };` -> `window['__sm_exp_a'] = a; ...`
  const exports = [];
  code = code.replace(/export\s*\{([^}]+)\}\s*;?/g, (_, body) => {
    const parts = body.split(',').map(s => s.trim()).filter(Boolean);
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
  // Drop any external `import ... from '...'` lines (rare in bundled apps)
  code = code.replace(/^\s*import\s+[^;]+;\s*$/gm, '');
  // Also anchor top-level function declarations on window for ADVANCED so Closure keeps real entrypoints
  if (!exports.length) {
    const fns = collectNamedFunctions(code).slice(0, 24);
    if (fns.length) {
      code += '\n' + fns.map((f, i) => `window["__sm_fn_${i}"] = ${f.name};`).join('\n') + '\n';
    }
  }
  return code;
}

function runClosure(inputCode, unminMap, level, assetName, tmpDir) {
  const closureIn = prepareForClosure(inputCode);
  const inFile = path.join(tmpDir, `cc_in_${level}.js`);
  const outFile = path.join(tmpDir, `cc_out_${level}.js`);
  const mapFile = `${outFile}.map`;
  fs.writeFileSync(inFile, closureIn, 'utf8');
  execFileSync('java', [
    '-Xmx768m', '-jar', CLOSURE_JAR,
    '--compilation_level', level,
    '--language_in', 'ECMASCRIPT_NEXT',
    '--language_out', 'ECMASCRIPT_2020',
    '--warning_level', 'QUIET',
    '--jscomp_off=*',
    '--rewrite_polyfills=false',
    '--js', inFile,
    '--js_output_file', outFile,
    '--create_source_map', mapFile,
  ], { stdio: 'pipe', timeout: 45_000 });
  const code = stripSmComment(fs.readFileSync(outFile, 'utf8'));
  const rawMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  // Map Closure's single input file back through `unminMap` to original authored sources
  rawMap.sources = ['bundle.unmin.js'];
  const unminMapCopy = { ...unminMap, file: 'bundle.unmin.js' };
  const composed = remapping([rawMap, unminMapCopy], () => null);
  return { code, map: composed };
}

function runSwcEs5(unminCode, unminMap, assetName) {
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
  const code = stripSmComment(res.code || '');
  const rawMap = JSON.parse(res.map);
  rawMap.sources = ['bundle.unmin.js'];
  const composed = remapping([rawMap, { ...unminMap, file: 'bundle.unmin.js' }], () => null);
  return { code, map: composed };
}

async function runTerserMangleProps(unminCode, unminMap, assetName) {
  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: {
        toplevel: true,
        properties: {
          regex: /^[a-z][A-Za-z0-9_]{2,}$/,
          reserved: RESERVED_PROPS,
        },
      },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: assetName },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = JSON.parse(tRes.map);
  if (!map.sourcesContent || map.sourcesContent.some(x => typeof x !== 'string')) {
    const lk = new Map();
    (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
    map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
  }
  return { code, map };
}

function runExtremeObfuscator(unminCode, unminMap, assetName, seed) {
  const obfRes = obfuscator.obfuscate(unminCode, {
    target: 'browser-no-eval',
    compact: true,
    seed,
    identifierNamesGenerator: 'hexadecimal',
    stringArray: true,
    stringArrayThreshold: 1.0,
    stringArrayEncoding: ['rc4'],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    splitStrings: true,
    splitStringsChunkLength: 6,
    numbersToExpressions: true,
    simplify: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.75,
    deadCodeInjection: true,
    deadCodeInjectionThreshold: 0.25,
    unicodeEscapeSequence: true,
    renameGlobals: false,
    selfDefending: false,
    debugProtection: false,
    sourceMap: true,
    sourceMapMode: 'separate',
    sourceMapSourcesMode: 'sources-content',
    inputFileName: 'bundle.unmin.js',
    sourceMapFileName: assetName + '.map',
  });
  const code = stripSmComment(obfRes.getObfuscatedCode());
  const rawMap = JSON.parse(obfRes.getSourceMap());
  rawMap.sources = ['bundle.unmin.js'];
  const composed = remapping([rawMap, { ...unminMap, file: 'bundle.unmin.js' }], () => null);
  return { code, map: composed };
}

/**
 * js-confuser alignment: pre-mangle top-level names to 1-char via esbuild (`esbCode` + `esbPairs`),
 * then run `js-confuser` with `renameGlobals: false` so every body, local, string, number, dispatcher,
 * and opaque predicate is thoroughly obfuscated while 1-char top-level anchors remain 100% aligned!
 */
async function runJsConfuser(esbCode, esbPairs, assetName, repo) {
  const jcRes = await JsConfuser.obfuscate(esbCode, {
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
  const truthByEmitted = new Map();
  for (const p of esbPairs) {
    const c = (p.compiled || [])[0];
    if (c?.name && !truthByEmitted.has(c.name)) truthByEmitted.set(c.name, p);
  }
  const obfFns = collectNamedFunctions(code);
  const pairs = [];
  for (const fn of obfFns) {
    const origP = truthByEmitted.get(fn.name);
    if (!origP || fn.code.length > 14000) continue;
    pairs.push({
      split: 'train',
      repo,
      profile: 'js_confuser',
      is_obfuscated: true,
      source: origP.source,
      authoredPath: origP.authoredPath || origP.authored_path,
      authored_path: origP.authored_path || origP.authoredPath,
      suggestedName: origP.suggestedName || origP.suggested_name,
      suggested_name: origP.suggested_name || origP.suggestedName,
      unit_kind: 'function',
      compiled: [{
        asset: assetName,
        name: fn.name,
        start: fn.start,
        end: fn.end,
        code: fn.code,
      }],
    });
  }
  return { code, pairs };
}

async function rebuildUnminFromEntry(entryPath, tmpDir) {
  const unminOut = path.join(tmpDir, 'bundle.unmin.js');
  const esbOut = path.join(tmpDir, 'bundle.esb.js');
  const extPlugin = {
    name: 'ext-bare',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point') return null;
        return { path: args.path, external: true };
      });
    },
  };
  await esbuild.build({
    entryPoints: [entryPath], bundle: true, minify: false, sourcemap: 'external', sourcesContent: true,
    format: 'esm', target: 'es2020', plugins: [extPlugin], outfile: unminOut, logLevel: 'silent',
  });
  await esbuild.build({
    entryPoints: [entryPath], bundle: true, minify: true, sourcemap: 'external', sourcesContent: true,
    format: 'esm', target: 'es2020', plugins: [extPlugin], outfile: esbOut, logLevel: 'silent',
  });
  return {
    unminCode: stripSmComment(fs.readFileSync(unminOut, 'utf8')),
    unminMap: JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8')),
    esbCode: stripSmComment(fs.readFileSync(esbOut, 'utf8')),
    esbMap: JSON.parse(fs.readFileSync(esbOut + '.map', 'utf8')),
  };
}

async function processSourceItem(item, stats) {
  const outDir = path.join(OUT_ROOT, item.slug);
  const tmpDir = path.join(outDir, '_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const variantsOut = {};

  try {
    const built = await rebuildUnminFromEntry(item.entryPath, tmpDir);
    if (built.unminCode.length < 400 || built.unminCode.length > 160_000) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }

    // Copy optional multimodal context (screenshot, rendered.html, ref_dom.json, source/types)
    for (const f of ['screenshot.png', 'rendered.html', 'ref_dom.json']) {
      if (item.metaDir && fs.existsSync(path.join(item.metaDir, f))) {
        fs.copyFileSync(path.join(item.metaDir, f), path.join(outDir, f));
      }
    }
    if (item.sourceDir && fs.existsSync(item.sourceDir)) {
      fs.cpSync(item.sourceDir, path.join(outDir, 'source'), { recursive: true });
    }

    const esbPairs = extractPairsFromMap({
      code: built.esbCode, map: built.esbMap, assetName: `${item.slug}.esb.js`, repo: item.repo, profile: 'esbuild',
    });

    const saveVariant = (profile, assetName, code, pairs) => {
      if (!pairs.length) return;
      const vDir = path.join(outDir, 'variants', profile);
      fs.mkdirSync(vDir, { recursive: true });
      fs.writeFileSync(path.join(vDir, assetName), code, 'utf8');
      fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
      variantsOut[profile] = { asset: assetName, bytes: code.length, pairs: pairs.length };
      stats.by_profile[profile] = (stats.by_profile[profile] || 0) + pairs.length;
      stats.apps_by_profile[profile] = (stats.apps_by_profile[profile] || 0) + 1;
    };

    // 1. Closure SIMPLE
    try {
      const asset = `${item.slug}.closure-simple.js`;
      const { code, map } = runClosure(built.unminCode, built.unminMap, 'SIMPLE_OPTIMIZATIONS', asset, tmpDir);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'closure_simple' });
      saveVariant('closure_simple', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:closure_simple:${String(e.message || e).slice(0, 80)}`); }

    // 2. Closure ADVANCED (full property mangling + prototype flattening + inlining)
    try {
      const asset = `${item.slug}.closure-advanced.js`;
      const { code, map } = runClosure(built.unminCode, built.unminMap, 'ADVANCED_OPTIMIZATIONS', asset, tmpDir);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'closure_advanced' });
      saveVariant('closure_advanced', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:closure_advanced:${String(e.message || e).slice(0, 80)}`); }

    // 3. Terser --mangle-props
    try {
      const asset = `${item.slug}.terser-props.js`;
      const { code, map } = await runTerserMangleProps(built.unminCode, built.unminMap, asset);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'terser_mangle_props' });
      saveVariant('terser_mangle_props', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:terser_mangle_props:${String(e.message || e).slice(0, 80)}`); }

    // 4. ES5 Downleveled SWC
    try {
      const asset = `${item.slug}.es5-swc.js`;
      const { code, map } = runSwcEs5(built.unminCode, built.unminMap, asset);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'es5_downleveled_swc' });
      saveVariant('es5_downleveled_swc', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:es5_downleveled_swc:${String(e.message || e).slice(0, 80)}`); }

    // 5. Extreme javascript-obfuscator (RC4 + splitStrings + numbersToExpressions + CFF 0.75 + deadCode + unicode)
    if (built.unminCode.length <= 45_000) {
      try {
        const asset = `${item.slug}.obf-extreme.js`;
        const seed = parseInt(sha256(item.slug).slice(0, 8), 16) % 2147483647;
        const { code, map } = runExtremeObfuscator(built.unminCode, built.unminMap, asset, seed);
        if (code.length <= 280_000) {
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'obfuscated_extreme', isObfuscated: true });
          saveVariant('obfuscated_extreme', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:obfuscated_extreme:${String(e.message || e).slice(0, 80)}`); }
    }

    // 6. js-confuser (distinct 2nd obfuscator engine)
    if (built.esbCode.length <= 32_000 && esbPairs.length >= 2) {
      try {
        const asset = `${item.slug}.js-confuser.js`;
        const { code, pairs } = await runJsConfuser(built.esbCode, esbPairs, asset, item.repo);
        if (code.length <= 260_000) {
          saveVariant('js_confuser', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:js_confuser:${String(e.message || e).slice(0, 80)}`); }
    }

    const receipt = {
      ok: Object.keys(variantsOut).length > 0,
      slug: item.slug,
      repo: item.repo,
      kind: item.kind,
      has_screenshot: fs.existsSync(path.join(outDir, 'screenshot.png')),
      variants: variantsOut,
    };
    fs.writeFileSync(path.join(outDir, 'receipt.json'), JSON.stringify(receipt, null, 2));
    return receipt;
  } catch (e) {
    stats.errors.push(`${item.slug}:fatal:${String(e.message || e).slice(0, 100)}`);
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const items = [];

  // A) 32 diverse Chrome-rendered multimodal web apps (4 per UI family -> keeps live screenshots & DOM triggers!)
  if (fs.existsSync(WEB_APPS_V2)) {
    const appDirs = fs.readdirSync(WEB_APPS_V2).sort().filter(d => fs.existsSync(path.join(WEB_APPS_V2, d, 'source')));
    const byFamily = {};
    for (const d of appDirs) {
      const fam = d.split('-')[1] || 'other';
      byFamily[fam] = byFamily[fam] || [];
      byFamily[fam].push(d);
    }
    for (const fam of Object.keys(byFamily).sort()) {
      for (const d of byFamily[fam].slice(0, 4)) {
        const srcDir = path.join(WEB_APPS_V2, d, 'source');
        const entry = ['src/main.ts', 'src/main.js', 'main.ts', 'main.js', 'app.ts', 'app.js'].map(f => path.join(srcDir, f)).find(p => fs.existsSync(p));
        if (entry) {
          items.push({ slug: `mm__${d}`, repo: d, kind: 'multimodal_hard', entryPath: entry, metaDir: path.join(WEB_APPS_V2, d), sourceDir: srcDir });
        }
      }
    }
  }

  // B) 24 compact fresh MIT/Apache npm packages already cached on disk (zero network calls!)
  if (fs.existsSync(path.join(FRESH_OSS, 'corpus_manifest.json'))) {
    const manifest = JSON.parse(fs.readFileSync(path.join(FRESH_OSS, 'corpus_manifest.json'), 'utf8'));
    const okPkgs = (manifest.packages || [])
      .filter(p => p.ok && p.unmin_bytes >= 2500 && p.unmin_bytes <= 110_000 && p.entry && !String(p.entry).startsWith('__sm_barrel__'))
      .sort((a, b) => a.unmin_bytes - b.unmin_bytes);
    for (const p of okPkgs.slice(0, 24)) {
      const pkgDir = path.join(FRESH_OSS, p.slug);
      const entry = path.join(pkgDir, 'pkg', 'package', p.entry);
      if (fs.existsSync(entry)) {
        items.push({ slug: `npm__${p.slug}`, repo: p.repo, kind: 'oss_hard', entryPath: entry, metaDir: null, sourceDir: path.join(pkgDir, 'source') });
      }
    }
  }

  const stats = { total_items: items.length, ok_items: 0, by_profile: {}, apps_by_profile: {}, errors: [] };
  const receipts = [];
  for (const item of items) {
    const r = await processSourceItem(item, stats);
    if (r?.ok) {
      stats.ok_items++;
      receipts.push(r);
      const summary = Object.entries(r.variants).map(([k, v]) => `${k}:${v.pairs}`).join(' ');
      console.log(`  [${item.slug}] ${summary}`);
    }
  }

  const manifest = { ...stats, error_count: stats.errors.length, errors: stats.errors.slice(0, 40), items: receipts };
  fs.writeFileSync(path.join(OUT_ROOT, 'hard_manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('\n=== HARD COMPILERS & EXTREME OBFUSCATION SUMMARY ===');
  console.log(JSON.stringify({
    total_items: stats.total_items,
    ok_items: stats.ok_items,
    by_profile: stats.by_profile,
    apps_by_profile: stats.apps_by_profile,
    error_count: stats.errors.length,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
