#!/usr/bin/env node
/**
 * Compile `.local/sourcemedic-oss-wave7/` across all 8 hard compiler/obfuscator profiles
 * into `.local/sourcemedic-oss-hard-v7/`:
 *
 *   1. `terser_mangle_props`     : Terser 2-pass + internal property mangling WITH exact `prop_map.json`
 *   2. `closure_advanced`        : Google Closure Compiler `ADVANCED_OPTIMIZATIONS`
 *   3. `webpack5_mangle_exports` : Real Webpack 5 (`mangleExports: 'size'`, `concatenateModules: false`)
 *   4. `terser_mangle`           : Terser 2-pass + toplevel mangle
 *   5. `swc_es5`                 : `@swc/core` ES5 downleveling + minify
 *   6. `js_confuser`             : `js-confuser` (dispatcher + opaque predicates + string concealing + calculator)
 *   7. `obf_mangled_sa`          : `javascript-obfuscator` (mangled IDs + rotating base64 string array)
 *   8. `obf_extreme`             : `javascript-obfuscator` (`_0x` + RC4 + splitStrings + CFF 0.75 + deadCode + unicode)
 *
 * Resumable per package. Keeps RAM bounded via `--concurrency` (default 3) and `-Xmx768m` for Closure.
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
const webpack = hardReq('webpack');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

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
  'charCodeAt', 'codePointAt', 'fromCharCode', 'substring', 'substr', 'indexOf', 'lastIndexOf', 'replaceAll',
  'byteLength', 'byteOffset', 'buffer', 'subarray', 'setUint8', 'getUint8', 'setUint32', 'getUint32',
];

function sha256(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function stripSmComment(code) { return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim(); }

function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), { loader: 'tsx', jsx: 'preserve', target: 'esnext' }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch { /* ignore */ }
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
        name: node.id.name, start: node.start, end: node.end,
        line: node.loc?.start?.line || 1, startCol: node.loc?.start?.column || 0,
        endLine: node.loc?.end?.line || 1, endCol: node.loc?.end?.column || 0,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
          const spanNode = node.declarations.length === 1 ? node : d;
          if (spanNode.start != null && spanNode.end != null) {
            out.push({
              name: d.id.name, start: spanNode.start, end: spanNode.end,
              line: spanNode.loc?.start?.line || 1, startCol: spanNode.loc?.start?.column || 0,
              endLine: spanNode.loc?.end?.line || 1, endCol: spanNode.loc?.end?.column || 0,
              code: code.slice(spanNode.start, spanNode.end),
            });
          }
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
      .replace(/^pkg\/package\//, '')
      .replace(/^package\//, '')
      .replace(/^reconstructed\//, '')
      .replace(/^__map_src__\/m\d+\//, '')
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
      if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
        const name = node.id.name;
        if (name.length < 2) return;
        const rawCode = txt.slice(node.start, node.end);
        if (rawCode.length < 25 || rawCode.length > 9000) return;
        const cleanJs = stripTsToJs(rawCode);
        if (!cleanJs) return;
        fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath });
      } else if (node.type === 'VariableDeclaration') {
        for (const d of node.declarations || []) {
          if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
            const name = d.id.name;
            const spanNode = node.declarations.length === 1 ? node : d;
            if (!name || name.length < 2 || spanNode.start == null || spanNode.end == null) continue;
            let rawCode = txt.slice(spanNode.start, spanNode.end);
            if (node.declarations.length > 1) rawCode = `const ${rawCode};`;
            if (rawCode.length < 25 || rawCode.length > 9000) continue;
            const cleanJs = stripTsToJs(rawCode);
            if (!cleanJs) continue;
            fns.push({ name, startLine: spanNode.loc?.start?.line, endLine: spanNode.loc?.end?.line, code: cleanJs, path: rawPath });
          }
        }
      }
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
      compiled: [{ asset: assetName, name: cf.name, start: cf.start, end: cf.end, code: cf.code }],
    });
  }
  return pairs;
}

function prepareForClosure(unminCode) {
  let code = String(unminCode || '');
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
  code = code.replace(/^\s*import\s+[^;]+;\s*$/gm, '');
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
  rawMap.sources = ['bundle.unmin.js'];
  const composed = remapping([rawMap, { ...unminMap, file: 'bundle.unmin.js' }], () => null);
  return { code, map: composed };
}

function runSwcEs5(unminCode, unminMap) {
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

async function runTerserMangle(unminCode, unminMap, assetName) {
  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: { toplevel: true },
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

async function runTerserMangleProps(unminCode, unminMap, assetName) {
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

function runObfMangledSa(unminCode, unminMap, assetName, seed) {
  const obfRes = obfuscator.obfuscate(unminCode, {
    target: 'browser-no-eval',
    compact: true,
    seed,
    identifierNamesGenerator: 'mangled',
    stringArray: true,
    stringArrayThreshold: 1.0,
    stringArrayEncoding: ['base64'],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    renameGlobals: false,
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

async function runJsConfuser(esbCode, esbPairs, assetName, repo) {
  const jcInput = prepareForClosure(esbCode);
  const jcRes = await JsConfuser.obfuscate(jcInput, {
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
      compiled: [{ asset: assetName, name: fn.name, start: fn.start, end: fn.end, code: fn.code }],
    });
  }
  return { code, pairs };
}

async function runWebpackMangleExports(entryPath, tmpDir, assetName) {
  const outDir = path.join(tmpDir, 'wp_out');
  fs.mkdirSync(outDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      entry: entryPath,
      output: { path: outDir, filename: assetName },
      devtool: 'source-map',
      externalsType: 'module',
      externals: [({ request }, cb) => {
        if (request && /^[^./]/.test(request) && !path.isAbsolute(request)) {
          return cb(null, 'var globalThis.__sm_ext__');
        }
        return cb();
      }],
      resolve: { extensions: ['.js', '.mjs', '.jsx'] },
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: false,
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack error'));
      const outJs = path.join(outDir, assetName);
      const outMap = outJs + '.map';
      if (!fs.existsSync(outJs) || !fs.existsSync(outMap)) return reject(new Error('webpack missing output'));
      const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
      const map = JSON.parse(fs.readFileSync(outMap, 'utf8'));
      resolve({ code, map });
    });
  });
}

function reconstructSourcesFromEsbuildMap(pkgDir, tmpDir) {
  const esbDir = path.join(pkgDir, 'variants', 'esbuild_minify');
  if (!fs.existsSync(esbDir)) return null;
  const mapFile = fs.readdirSync(esbDir).find(f => f.endsWith('.map'));
  if (!mapFile) return null;
  const map = JSON.parse(fs.readFileSync(path.join(esbDir, mapFile), 'utf8'));
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  const srcRoot = path.join(tmpDir, 'reconstructed');
  fs.mkdirSync(srcRoot, { recursive: true });
  const files = [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 20) continue;
    let rel = String(sources[i] || `src/f_${i}.js`)
      .replace(/^(\.\.\/)+/, '')
      .replace(/^pkg\/package\//, '')
      .replace(/^package\//, '');
    if (rel.includes('node_modules')) continue;
    let outRel = rel.replace(/\.tsx?$/, '.js');
    let outTxt = txt;
    if (/\.tsx?$/.test(rel)) {
      try {
        outTxt = esbuild.transformSync(txt, { loader: rel.endsWith('.tsx') ? 'tsx' : 'ts', jsx: 'preserve', target: 'es2020' }).code;
      } catch { continue; }
    }
    const dest = path.join(srcRoot, outRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, outTxt, 'utf8');
    files.push({ rel: outRel, full: dest, size: outTxt.length });
  }
  if (!files.length) return null;
  const entry =
    files.find(f => /(^|\/)(index|main|mod)\.(m?js)$/.test(f.rel) && !f.rel.includes('__sm_barrel__')) ||
    files.find(f => !f.rel.includes('__sm_barrel__')) ||
    files[0];
  return { srcRoot, entryPath: entry.full, fileCount: files.length };
}

async function rebuildBundles(entryPath, tmpDir) {
  const unminOut = path.join(tmpDir, 'bundle.unmin.js');
  const esbOut = path.join(tmpDir, 'bundle.esb.js');
  const extPlugin = {
    name: 'ext-bare',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point' || args.path.startsWith('#')) return null;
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

async function processOnePackage(item, outRoot, stats) {
  const outDir = path.join(outRoot, item.slug);
  const receiptPath = path.join(outDir, 'receipt.json');
  if (fs.existsSync(receiptPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      if (prev.ok && prev.variants && Object.keys(prev.variants).length >= 2) return prev;
    } catch { /* rebuild */ }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sm-oss-v7-${item.slug.slice(0, 12)}-`));
  try {
    // Always reconstruct JS from esbuild_minify .map so both JS and multi-file TS packages work with webpack5 too!
    const recon = reconstructSourcesFromEsbuildMap(item.pkgDir, tmpDir);
    let entryPath = null;
    const directSrc = path.join(item.pkgDir, 'source');
    if (item.entry && fs.existsSync(path.join(directSrc, item.entry))) {
      entryPath = path.join(directSrc, item.entry);
    } else if (recon) {
      entryPath = recon.entryPath;
    }
    if (!entryPath) return null;

    let built = null;
    try {
      built = await rebuildBundles(entryPath, tmpDir);
    } catch {
      if (recon && recon.entryPath !== entryPath) {
        built = await rebuildBundles(recon.entryPath, tmpDir);
      } else {
        return null;
      }
    }
    if (!built.unminCode || built.unminCode.length < 1200 || built.unminCode.length > 220_000) return null;
    const esbPairs = extractPairsFromMap({
      code: built.esbCode, map: built.esbMap, assetName: `${item.slug}.esbuild.js`, repo: item.repo, profile: 'esbuild',
    });
    if (esbPairs.length < 2) return null;

    fs.mkdirSync(outDir, { recursive: true });
    // Copy source/ TS/d.ts files for extract_authored_types()
    const dtsPath = path.join(item.pkgDir, 'source', '__dts_types__.ts');
    if (fs.existsSync(dtsPath)) {
      fs.mkdirSync(path.join(outDir, 'source'), { recursive: true });
      fs.copyFileSync(dtsPath, path.join(outDir, 'source', '__dts_types__.ts'));
    }

    const variantsOut = {};
    const saveVariant = (profile, asset, code, pairs, extra = {}) => {
      if (!pairs.length) return;
      const vDir = path.join(outDir, 'variants', profile);
      fs.mkdirSync(vDir, { recursive: true });
      fs.writeFileSync(path.join(vDir, asset), code, 'utf8');
      fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
      if (extra.propMap && Object.keys(extra.propMap).length) {
        fs.writeFileSync(path.join(vDir, 'prop_map.json'), JSON.stringify(extra.propMap, null, 2) + '\n', 'utf8');
      }
      variantsOut[profile] = {
        asset,
        bytes: code.length,
        pairs: pairs.length,
        prop_map_keys: extra.propMap ? Object.keys(extra.propMap).length : 0,
      };
    };

    const seed = parseInt(sha256(item.slug).slice(0, 8), 16) % 2147483647;

    // 1. terser_mangle_props (with exact prop_map.json!)
    try {
      const asset = `${item.slug}.terser-props.js`;
      const { code, map, propMap } = await runTerserMangleProps(built.unminCode, built.unminMap, asset);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'terser_mangle_props' });
      saveVariant('terser_mangle_props', asset, code, pairs, { propMap });
    } catch (e) { stats.errors.push(`${item.slug}:terser_mangle_props:${String(e.message || e).slice(0, 80)}`); }

    // 2. terser_mangle
    try {
      const asset = `${item.slug}.terser.js`;
      const { code, map } = await runTerserMangle(built.unminCode, built.unminMap, asset);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'terser_mangle' });
      saveVariant('terser_mangle', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:terser_mangle:${String(e.message || e).slice(0, 80)}`); }

    // 3. closure_advanced
    if (built.unminCode.length <= 160_000) {
      try {
        const asset = `${item.slug}.closure-advanced.js`;
        const { code, map } = runClosure(built.unminCode, built.unminMap, 'ADVANCED_OPTIMIZATIONS', asset, tmpDir);
        const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'closure_advanced' });
        saveVariant('closure_advanced', asset, code, pairs);
      } catch (e) { stats.errors.push(`${item.slug}:closure_advanced:${String(e.message || e).slice(0, 80)}`); }
    }

    // 4. swc_es5
    try {
      const asset = `${item.slug}.swc-es5.js`;
      const { code, map } = runSwcEs5(built.unminCode, built.unminMap);
      const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'swc_es5' });
      saveVariant('swc_es5', asset, code, pairs);
    } catch (e) { stats.errors.push(`${item.slug}:swc_es5:${String(e.message || e).slice(0, 80)}`); }

    // 5. obf_mangled_sa
    if (built.unminCode.length <= 80_000) {
      try {
        const asset = `${item.slug}.obf-mangled-sa.js`;
        const { code, map } = runObfMangledSa(built.unminCode, built.unminMap, asset, seed);
        if (code.length <= 320_000) {
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'obf_mangled_sa', isObfuscated: true });
          saveVariant('obf_mangled_sa', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:obf_mangled_sa:${String(e.message || e).slice(0, 80)}`); }
    }

    // 6. obf_extreme
    if (built.unminCode.length <= 50_000) {
      try {
        const asset = `${item.slug}.obf-extreme.js`;
        const { code, map } = runExtremeObfuscator(built.unminCode, built.unminMap, asset, seed + 17);
        if (code.length <= 320_000) {
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'obf_extreme', isObfuscated: true });
          saveVariant('obf_extreme', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:obf_extreme:${String(e.message || e).slice(0, 80)}`); }
    }

    // 7. js_confuser
    if (built.esbCode.length <= 55_000 && esbPairs.length >= 2) {
      try {
        const asset = `${item.slug}.js-confuser.js`;
        const { code, pairs } = await runJsConfuser(built.esbCode, esbPairs, asset, item.repo);
        if (code.length <= 320_000) {
          saveVariant('js_confuser', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:js_confuser:${String(e.message || e).slice(0, 80)}`); }
    }

    // 8. webpack5_mangle_exports (for multi-file packages — works for BOTH JS and TS via recon!)
    if (recon && recon.fileCount >= 2 && /\.(m?js|jsx)$/.test(recon.entryPath)) {
      try {
        const asset = `${item.slug}.wp5-mangle.js`;
        const { code, map } = await runWebpackMangleExports(recon.entryPath, tmpDir, asset);
        if (code.length <= 260_000) {
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: item.repo, profile: 'webpack5_mangle_exports' });
          saveVariant('webpack5_mangle_exports', asset, code, pairs);
        }
      } catch (e) { stats.errors.push(`${item.slug}:webpack5:${String(e.message || e).slice(0, 80)}`); }
    }

    const receipt = {
      ok: Object.keys(variantsOut).length > 0,
      slug: item.slug,
      repo: item.repo,
      pkg: item.pkg,
      unmin_bytes: built.unminCode.length,
      variants: variantsOut,
    };
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    return receipt;
  } catch (e) {
    stats.errors.push(`${item.slug}:fatal:${String(e.message || e).slice(0, 100)}`);
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const corpusDirs = getArg('--corpus-dirs', '.local/sourcemedic-oss-wave7')
    .split(',').map(s => path.resolve(REPO_ROOT, s.trim())).filter(Boolean);
  const outRoot = path.resolve(REPO_ROOT, getArg('--out-dir', '.local/sourcemedic-oss-hard-v7'));
  const concurrency = Math.max(1, Number(getArg('--concurrency', '3')));

  fs.mkdirSync(outRoot, { recursive: true });
  const items = [];
  const seenSlugs = new Set();

  for (const dir of corpusDirs) {
    const manifestPath = path.join(dir, 'corpus_manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const p of (manifest.packages || [])) {
      if (!p.ok || !p.slug || seenSlugs.has(p.slug)) continue;
      seenSlugs.add(p.slug);
      items.push({
        slug: p.slug,
        repo: p.repo || `npm__${p.slug}`,
        pkg: p.pkg,
        entry: p.entry,
        pkgDir: path.join(dir, p.slug),
      });
    }
  }

  console.log(`Compiling ${items.length} wave7 OSS packages across up to 8 hard profiles (concurrency=${concurrency})...`);
  const stats = { errors: [] };
  const results = [];
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const it = items[idx];
      const r = await processOnePackage(it, outRoot, stats);
      if (r && r.ok) {
        results.push(r);
        const summary = Object.entries(r.variants).map(([k, v]) => `${k}:${v.pairs}${v.prop_map_keys ? `(p${v.prop_map_keys})` : ''}`).join(' ');
        console.log(`[${results.length}/${items.length}] ${it.slug} -> ${summary}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const byProfile = {};
  for (const r of results) {
    for (const [k, v] of Object.entries(r.variants || {})) {
      byProfile[k] = byProfile[k] || { pkgs: 0, pairs: 0, prop_keys: 0 };
      byProfile[k].pkgs += 1;
      byProfile[k].pairs += v.pairs || 0;
      byProfile[k].prop_keys += v.prop_map_keys || 0;
    }
  }

  const manifestOut = {
    ok_packages: results.length,
    total_attempted: items.length,
    by_profile: byProfile,
    error_count: stats.errors.length,
    sample_errors: stats.errors.slice(0, 30),
    items: results,
  };
  const payload = JSON.stringify(manifestOut, null, 2) + '\n';
  fs.writeFileSync(path.join(outRoot, 'hard_v5_manifest.json'), payload, 'utf8');
  fs.writeFileSync(path.join(outRoot, 'hard_v7_manifest.json'), payload, 'utf8');
  console.log('\nDONE:', JSON.stringify({ ok_packages: results.length, by_profile: byProfile }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
