#!/usr/bin/env node
/**
 * Compile every acquired Wave 8 UI/browser/framework package under `.local/sourcemedic-wave8-oss/`
 * across 7 high-value compiler/obfuscator profiles, producing valid JS + exact v3 source maps
 * + exact `prop_map.json` on all property-mangling profiles:
 *
 *   1. `terser_mangle`           : Terser 2-pass compress + toplevel mangle
 *   2. `terser_mangle_props`     : Terser 2-pass + property mangling WITH exact `nameCache` -> `prop_map.json`
 *   3. `closure_advanced`        : Google Closure Compiler ADVANCED_OPTIMIZATIONS WITH exact `--property_renaming_report` -> `prop_map.json`
 *   4. `webpack5_mangle_exports` : Real multi-module Webpack 5 (`concatenateModules: false`, `mangleExports: 'size'`)
 *   5. `mixed_terser_props_obf`  : 2-stage `terser --mangle-props` -> `javascript-obfuscator` (`mangled-shuffled` + base64 stringArray),
 *                                  composing source maps via `@jridgewell/remapping` AND preserving exact `prop_map.json`
 *   6. `js_confuser`             : `js-confuser` (stringConcealing + opaquePredicates + dispatcher + objectExtraction + calculator)
 *                                  + exact composed v3 source map via `@jridgewell/gen-mapping` + `@jridgewell/remapping`
 *   7. `swc_es5`                 : `@swc/core` ES5 downleveling + minification + composed source map
 *
 * Does NOT extract training clusters. Resumable per package. Keeps RAM bounded via `--concurrency` (default 3).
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
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, originalPositionFor } = require('../../service/node_modules/@jridgewell/trace-mapping');
const { GenMapping, addMapping, setSourceContent, toEncodedMap } = require('../../service/node_modules/@jridgewell/gen-mapping');

const { minify: terserMinify } = require('../node_modules/terser');
const obfuscator = require('../node_modules/javascript-obfuscator');
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;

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
  'find', 'findIndex', 'some', 'every', 'includes', 'indexOf', 'lastIndexOf', 'join', 'sort',
  'reverse', 'concat', 'flat', 'flatMap', 'fill', 'at', 'keys', 'values', 'entries', 'assign',
  'create', 'freeze', 'seal', 'defineProperty', 'defineProperties', 'getOwnPropertyDescriptor',
  'getPrototypeOf', 'setPrototypeOf', 'hasOwnProperty', 'fromEntries', 'isArray', 'from', 'of',
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'then', 'catch', 'finally', 'resolve',
  'reject', 'all', 'allSettled', 'race', 'any', 'trim', 'trimStart', 'trimEnd', 'split', 'replace',
  'replaceAll', 'match', 'matchAll', 'test', 'exec', 'startsWith', 'endsWith', 'toLowerCase',
  'toUpperCase', 'padStart', 'padEnd', 'repeat', 'toFixed', 'toPrecision', 'charCodeAt',
  'codePointAt', 'fromCharCode', 'substring', 'substr', 'floor', 'ceil', 'round', 'abs', 'min',
  'max', 'random', 'pow', 'sqrt', 'sin', 'cos', 'tan', 'atan2', 'sign', 'trunc', 'now', 'parse',
  'stringify', 'document', 'window', 'globalThis', 'self', 'navigator', 'location', 'history',
  'console', 'log', 'warn', 'error', 'info', 'debug', 'getElementById', 'querySelector',
  'querySelectorAll', 'createElement', 'createElementNS', 'createTextNode', 'createDocumentFragment',
  'appendChild', 'removeChild', 'insertBefore', 'replaceChild', 'cloneNode', 'contains',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'setAttribute', 'getAttribute',
  'removeAttribute', 'hasAttribute', 'classList', 'className', 'textContent', 'innerHTML',
  'innerText', 'outerHTML', 'style', 'dataset', 'value', 'checked', 'disabled', 'selected',
  'target', 'currentTarget', 'relatedTarget', 'preventDefault', 'stopPropagation',
  'stopImmediatePropagation', 'key', 'code', 'keyCode', 'which', 'ctrlKey', 'shiftKey', 'altKey',
  'metaKey', 'type', 'click', 'submit', 'change', 'input', 'keydown', 'keyup', 'focus', 'blur',
  'children', 'childNodes', 'firstChild', 'lastChild', 'nextSibling', 'previousSibling',
  'parentNode', 'parentElement', 'closest', 'matches', 'remove', 'append', 'prepend', 'nodeType',
  'nodeName', 'tagName', 'ownerDocument', 'defaultView', 'body', 'head', 'documentElement',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'x', 'y', 'offsetWidth', 'offsetHeight',
  'clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight', 'scrollTop', 'scrollLeft',
  'getBoundingClientRect', 'getComputedStyle', 'getContext', 'fillRect', 'clearRect', 'strokeRect',
  'beginPath', 'closePath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'stroke',
  'fill', 'arc', 'rect', 'save', 'restore', 'translate', 'rotate', 'scale', 'transform',
  'fillStyle', 'strokeStyle', 'lineWidth', 'font', 'fillText', 'measureText', 'drawImage',
  'localStorage', 'sessionStorage', 'getItem', 'setItem', 'removeItem', 'URL', 'createObjectURL',
  'revokeObjectURL', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'fetch',
  'download', 'href', 'pathname', 'search', 'hash', 'origin', 'host', 'protocol', 'port',
  'default', 'exports', 'module', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
  'byteLength', 'byteOffset', 'buffer', 'subarray', 'setUint8', 'getUint8', 'setUint32', 'getUint32',
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'setInterval',
  'clearInterval', 'queueMicrotask', 'performance', 'postMessage', 'terminate', 'onmessage',
  'props', 'state', 'ref', 'current', 'children', 'render', 'componentDidMount', 'onClick',
  'onChange', 'onInput', 'onKeyDown', 'onFocus', 'onBlur', 'id', 'role', 'tabIndex',
];

function sha256(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function stripSmComment(code) { return String(code || '').replace(/\n?\/\/[#@]\s*sourceMappingURL=[^\n]*\s*$/m, '').trim(); }

function validateJs(code) {
  if (typeof code !== 'string' || code.trim().length < 120) return false;
  try {
    babelParse(code, PURE_JS_PARSE_OPTS);
    return true;
  } catch {
    return false;
  }
}

function validateSourceMap(map) {
  if (!map || typeof map !== 'object') return false;
  if (map.version !== 3) return false;
  if (!Array.isArray(map.sources) || map.sources.length === 0) return false;
  if (typeof map.mappings !== 'string' || map.mappings.length < 4) return false;
  if (!Array.isArray(map.sourcesContent) || !map.sourcesContent.some((c) => typeof c === 'string' && c.length >= 20)) {
    return false;
  }
  return true;
}

function fillSourcesContent(map, fallbackMap) {
  if (!map || !fallbackMap) return map;
  const lk = new Map();
  const fSources = fallbackMap.sources || [];
  const fContents = fallbackMap.sourcesContent || [];
  for (let i = 0; i < fSources.length; i++) {
    if (typeof fContents[i] === 'string') {
      lk.set(fSources[i], fContents[i]);
      const norm = String(fSources[i]).replace(/^(\.\.\/)+/, '').replace(/^pkg\/package\//, '');
      lk.set(norm, fContents[i]);
    }
  }
  const cur = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
  map.sourcesContent = (map.sources || []).map((s, i) => {
    if (typeof cur[i] === 'string' && cur[i].length > 0) return cur[i];
    if (lk.has(s)) return lk.get(s);
    const norm = String(s || '').replace(/^(\.\.\/)+/, '').replace(/^pkg\/package\//, '');
    return lk.get(norm) ?? null;
  });
  return map;
}

function composeMaps(outerMap, innerMap, innerFilename = 'bundle.unmin.js', innerCode = null) {
  const o = typeof outerMap === 'string' ? JSON.parse(outerMap) : { ...outerMap };
  const i = typeof innerMap === 'string' ? JSON.parse(innerMap) : { ...innerMap };
  o.sources = [innerFilename];
  if (typeof innerCode === 'string') o.sourcesContent = [innerCode];
  const iFixed = { ...i, file: innerFilename };
  const composed = remapping([o, iFixed], () => null);
  return fillSourcesContent(composed, i);
}

function padNewlines(replacement, originalSlice) {
  const origNl = (originalSlice.match(/\n/g) || []).length;
  const repNl = (replacement.match(/\n/g) || []).length;
  if (repNl < origNl) return replacement + '\n'.repeat(origNl - repNl);
  return replacement;
}

/**
 * AST-based ESM -> plain script transform that preserves EXACT 1:1 line numbering
 * with `unminCode` so downstream source maps compose with zero line drift, while
 * anchoring all exports and top-level functions/classes on `window["__sm_exports__"]`.
 */
function prepareNonEsmLinePreserving(unminCode) {
  const code = String(unminCode || '');
  let ast;
  try {
    ast = babelParse(code, PURE_JS_PARSE_OPTS);
  } catch {
    return code;
  }

  const edits = [];
  const exportedNames = new Set();
  const topDecls = [];

  const collectBindingNames = (pat, out) => {
    if (!pat || typeof pat !== 'object') return;
    if (pat.type === 'Identifier') out.push(pat.name);
    else if (pat.type === 'ObjectPattern') {
      for (const prop of pat.properties || []) {
        collectBindingNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
      }
    } else if (pat.type === 'ArrayPattern') {
      for (const el of pat.elements || []) {
        collectBindingNames(el?.type === 'RestElement' ? el.argument : el, out);
      }
    } else if (pat.type === 'AssignmentPattern') {
      collectBindingNames(pat.left, out);
    }
  };

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      const orig = code.slice(stmt.start, stmt.end);
      const locals = [];
      for (const spec of stmt.specifiers || []) {
        if (spec.local?.name) locals.push(spec.local.name);
      }
      const rep = locals.length
        ? `var ${locals.map((n) => `${n} = globalThis.__sm_ext__`).join(', ')};`
        : '/* import */';
      edits.push({ start: stmt.start, end: stmt.end, text: padNewlines(rep, orig) });
    } else if (stmt.type === 'ExportAllDeclaration') {
      const orig = code.slice(stmt.start, stmt.end);
      edits.push({ start: stmt.start, end: stmt.end, text: padNewlines('/* export * */', orig) });
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = stmt.declaration;
      const prefixOrig = code.slice(stmt.start, decl.start);
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
        exportedNames.add(decl.id.name);
        edits.push({ start: stmt.start, end: decl.start, text: padNewlines('', prefixOrig) });
      } else {
        edits.push({ start: stmt.start, end: decl.start, text: padNewlines('window["__sm_exp_default"] = ', prefixOrig) });
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.source) {
        const orig = code.slice(stmt.start, stmt.end);
        edits.push({ start: stmt.start, end: stmt.end, text: padNewlines('/* reexport */', orig) });
      } else if (stmt.declaration) {
        const decl = stmt.declaration;
        const prefixOrig = code.slice(stmt.start, decl.start);
        edits.push({ start: stmt.start, end: decl.start, text: padNewlines('', prefixOrig) });
        if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
          exportedNames.add(decl.id.name);
        } else if (decl.type === 'VariableDeclaration') {
          for (const d of decl.declarations || []) {
            const names = [];
            collectBindingNames(d.id, names);
            for (const n of names) exportedNames.add(n);
          }
        }
      } else if (stmt.specifiers?.length) {
        const orig = code.slice(stmt.start, stmt.end);
        const assigns = [];
        for (const sp of stmt.specifiers) {
          const local = sp.local?.name;
          const expName = sp.exported?.type === 'Identifier' ? sp.exported.name : sp.exported?.value;
          if (local && expName) {
            exportedNames.add(local);
            assigns.push(`window[${JSON.stringify('__sm_exp_' + expName)}] = ${local};`);
          }
        }
        edits.push({ start: stmt.start, end: stmt.end, text: padNewlines(assigns.join(' '), orig) });
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      topDecls.push(stmt.id.name);
    } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
      topDecls.push(stmt.id.name);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations || []) {
        if (d.id?.type === 'Identifier') topDecls.push(d.id.name);
      }
    }
  }

  // Apply edits from end to start so byte offsets stay exact
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }

  // Append quoted-key export anchor at end (zero line shift on any earlier line!)
  const anchorList = [...exportedNames];
  for (const n of topDecls) {
    if (anchorList.length >= 40) break;
    if (!exportedNames.has(n)) anchorList.push(n);
  }
  if (anchorList.length) {
    const entries = anchorList.slice(0, 60).map((n) => `${JSON.stringify(n)}: typeof ${n} !== "undefined" ? ${n} : null`);
    out += `\nwindow["__sm_exports__"] = { ${entries.join(', ')} };\n`;
  }
  return out;
}

function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  for (const k of VISITOR_KEYS[node.type] || []) {
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) walkAst(c, fn, node);
    } else if (v && typeof v === 'object') {
      walkAst(v, fn, node);
    }
  }
}

function collectNamedFunctions(code) {
  let ast;
  try {
    ast = babelParse(code, PURE_JS_PARSE_OPTS);
  } catch {
    return [];
  }
  const out = [];
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && node.id.loc) {
      out.push({ name: node.id.name, line: node.id.loc.start.line, col: node.id.loc.start.column });
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (
          d.id?.type === 'Identifier' && d.id.loc &&
          (d.init?.type === 'FunctionExpression' || d.init?.type === 'ArrowFunctionExpression')
        ) {
          out.push({ name: d.id.name, line: d.id.loc.start.line, col: d.id.loc.start.column });
        }
      }
    }
  });
  return out;
}

function extractTerserPropMap(nameCache) {
  const propMap = {};
  const rawProps = nameCache?.props?.props || {};
  for (const [origKeyRaw, mangled] of Object.entries(rawProps)) {
    const orig = origKeyRaw.startsWith('$') ? origKeyRaw.slice(1) : origKeyRaw;
    if (typeof mangled === 'string' && mangled && orig && mangled !== orig && !propMap[mangled]) {
      propMap[mangled] = orig;
    }
  }
  return propMap;
}

// --- Profile 1: terser_mangle ---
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
  const map = fillSourcesContent(JSON.parse(tRes.map), unminMap);
  return { code, map };
}

// --- Profile 2: terser_mangle_props ---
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
          keep_quoted: true,
        },
      },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: assetName },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = fillSourcesContent(JSON.parse(tRes.map), unminMap);
  const propMap = extractTerserPropMap(nameCache);
  return { code, map, propMap };
}

// --- Profile 3: closure_advanced (WITH exact --property_renaming_report -> prop_map.json) ---
function runClosureAdvanced(unminCode, unminMap, assetName, tmpDir) {
  const prepCode = prepareNonEsmLinePreserving(unminCode);
  const inFile = path.join(tmpDir, 'cc_in.js');
  const outFile = path.join(tmpDir, 'cc_out.js');
  const mapFile = `${outFile}.map`;
  const propReport = path.join(tmpDir, 'cc_props.txt');
  fs.writeFileSync(inFile, prepCode, 'utf8');

  execFileSync('java', [
    '-Xmx768m', '-jar', CLOSURE_JAR,
    '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
    '--language_in', 'ECMASCRIPT_NEXT',
    '--language_out', 'ECMASCRIPT_2020',
    '--warning_level', 'QUIET',
    '--jscomp_off=*',
    '--rewrite_polyfills=false',
    '--js', inFile,
    '--js_output_file', outFile,
    '--create_source_map', mapFile,
    '--property_renaming_report', propReport,
  ], { stdio: 'pipe', timeout: 50_000 });

  const code = stripSmComment(fs.readFileSync(outFile, 'utf8'));
  const rawMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  const map = composeMaps(rawMap, unminMap, 'bundle.unmin.js', prepCode);
  map.file = assetName;

  const propMap = {};
  if (fs.existsSync(propReport)) {
    for (const line of fs.readFileSync(propReport, 'utf8').split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const orig = line.slice(0, idx).trim();
      const mangled = line.slice(idx + 1).trim();
      if (
        orig && mangled && orig !== mangled &&
        /^[A-Za-z_$][\w$]*$/.test(orig) && /^[A-Za-z_$][\w$]*$/.test(mangled) &&
        !propMap[mangled]
      ) {
        propMap[mangled] = orig;
      }
    }
  }
  return { code, map, propMap };
}

// --- Profile 4: webpack5_mangle_exports ---
function reconstructMultiModuleForWebpack(unminMap, entryRelHint, tmpDir) {
  const sources = unminMap.sources || [];
  const contents = unminMap.sourcesContent || [];
  const srcRoot = path.join(tmpDir, 'wp_src');
  fs.mkdirSync(srcRoot, { recursive: true });

  const files = [];
  const tsMaps = new Map();
  const origSourcesByRel = new Map();

  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 20) continue;
    let origRel = String(sources[i] || `src/f_${i}.js`)
      .replace(/\\/g, '/')
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/^file:\/\/\//, '')
      .replace(/^(\.\.\/)+/, '')
      .replace(/^pkg\/package\//, '')
      .replace(/^package\//, '')
      .replace(/^__map_src__\/m\d+\//, '')
      .replace(/^\.\//, '');
    if (!origRel || origRel.includes('node_modules') || origRel.includes('__sm_barrel__')) continue;

    let outRel = origRel.replace(/\.(tsx?|jsx)$/, '.js');
    let outTxt = txt;
    if (/\.(tsx?|jsx)$/.test(origRel)) {
      const loader = origRel.endsWith('.tsx') ? 'tsx' : origRel.endsWith('.ts') ? 'ts' : 'jsx';
      try {
        const tr = esbuild.transformSync(txt, {
          loader,
          jsx: 'transform',
          target: 'es2020',
          sourcemap: true,
          sourcefile: origRel,
        });
        outTxt = tr.code;
        const parsedMap = JSON.parse(tr.map);
        parsedMap.sources = [origRel];
        parsedMap.sourcesContent = [txt];
        tsMaps.set(outRel, parsedMap);
      } catch {
        continue;
      }
    } else {
      origSourcesByRel.set(outRel, { origRel, txt });
    }

    // Rewrite explicit .ts/.tsx/.jsx extensions in relative imports to .js
    outTxt = outTxt.replace(
      /(from\s+['"]\.\.?\/[^'"]+)\.(?:tsx?|jsx)(['"])/g,
      '$1.js$2',
    );

    const dest = path.join(srcRoot, outRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, outTxt, 'utf8');
    files.push({ origRel, outRel, full: dest, size: outTxt.length });
  }

  if (files.length < 2) return null;

  // Match entryRelHint if possible, otherwise index/main/mod, otherwise synthetic entry
  const hintNorm = entryRelHint
    ? String(entryRelHint).replace(/^map_src\//, '').replace(/\.(tsx?|jsx)$/, '.js')
    : null;
  let entryFile =
    (hintNorm && files.find((f) => f.outRel === hintNorm)) ||
    files.find((f) => /(^|\/)(index|main|mod)\.(m?js)$/.test(f.outRel)) ||
    null;

  // Always prepare a synthetic barrel fallback that imports all reconstructed modules
  const synthRel = '__sm_wp_entry__.js';
  const synthLines = files.slice(0, 40).map((f, idx) => `export * as _m${idx} from ${JSON.stringify('./' + f.outRel)};`);
  fs.writeFileSync(path.join(srcRoot, synthRel), synthLines.join('\n') + '\n', 'utf8');

  return {
    srcRoot,
    entryRel: entryFile ? entryFile.outRel : synthRel,
    synthRel,
    fileCount: files.length,
    tsMaps,
    origSourcesByRel,
  };
}

async function runWebpackSingle(srcRoot, entryRel, outDir, assetName) {
  fs.mkdirSync(outDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: srcRoot,
      entry: './' + entryRel,
      output: {
        path: outDir,
        filename: assetName,
        library: { type: 'var', name: '__sm_wp__' },
      },
      devtool: 'source-map',
      externals: [({ request }, cb) => {
        if (request && /^[^./]/.test(request) && !path.isAbsolute(request)) {
          return cb(null, 'var globalThis.__sm_ext__');
        }
        return cb();
      }],
      module: {
        rules: [{ test: /\.m?js$/, resolve: { fullySpecified: false } }],
      },
      resolve: { extensions: ['.js', '.mjs', '.jsx'] },
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: true,
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack_error'));
      }
      const outJs = path.join(outDir, assetName);
      const outMap = `${outJs}.map`;
      if (!fs.existsSync(outJs) || !fs.existsSync(outMap)) return reject(new Error('webpack_missing_output'));
      const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
      const map = JSON.parse(fs.readFileSync(outMap, 'utf8'));
      resolve({ code, map });
    });
  });
}

async function runWebpack5MangleExports(unminMap, entryRelHint, assetName, tmpDir) {
  const recon = reconstructMultiModuleForWebpack(unminMap, entryRelHint, tmpDir);
  if (!recon) return null;

  let res = null;
  const outDir1 = path.join(tmpDir, 'wp_out_1');
  try {
    res = await runWebpackSingle(recon.srcRoot, recon.entryRel, outDir1, assetName);
  } catch { /* try synth fallback */ }

  if (!res || res.code.length < 300) {
    if (recon.entryRel !== recon.synthRel) {
      const outDir2 = path.join(tmpDir, 'wp_out_2');
      res = await runWebpackSingle(recon.srcRoot, recon.synthRel, outDir2, assetName);
    }
  }
  if (!res || res.code.length < 200) return null;

  // Compose Webpack map through per-file TS/JSX -> JS maps via @jridgewell/remapping
  const composed = remapping(res.map, (file) => {
    const norm = String(file || '')
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/^\.\//, '');
    return recon.tsMaps.get(norm) || null;
  });

  // Ensure sourcesContent is populated for plain JS files as well
  const srcs = composed.sources || [];
  const contents = Array.isArray(composed.sourcesContent) ? composed.sourcesContent : [];
  composed.sourcesContent = srcs.map((s, idx) => {
    if (typeof contents[idx] === 'string' && contents[idx].length > 0) return contents[idx];
    const norm = String(s || '').replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '');
    const hit = recon.origSourcesByRel.get(norm);
    return hit ? hit.txt : null;
  });
  composed.file = assetName;
  return { code: res.code, map: composed };
}

// --- Profile 5: mixed_terser_props_obf ---
async function runMixedTerserPropsObf(unminCode, unminMap, assetName, seed) {
  const stage1Name = 'stage1.terser-props.js';
  const runStages = async (inputCode, isModule) => {
    const nameCache = {};
    const tRes = await terserMinify(
      { 'bundle.unmin.js': inputCode },
      {
        module: isModule,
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
        sourceMap: { content: unminMap, includeSources: true, filename: stage1Name },
      },
    );
    const tCode = stripSmComment(tRes.code || '');
    const tMap = fillSourcesContent(JSON.parse(tRes.map), unminMap);
    const propMap = extractTerserPropMap(nameCache);
    if (!Object.keys(propMap).length) return { code: '', map: null, propMap };

    const obfRes = obfuscator.obfuscate(tCode, {
      target: 'browser-no-eval',
      seed,
      compact: true,
      identifierNamesGenerator: 'mangled-shuffled',
      stringArray: true,
      stringArrayThreshold: 0.9,
      stringArrayEncoding: ['base64'],
      stringArrayRotate: true,
      stringArrayShuffle: true,
      renameGlobals: false,
      sourceMap: true,
      sourceMapMode: 'separate',
      sourceMapSourcesMode: 'sources-content',
      inputFileName: stage1Name,
      sourceMapFileName: `${assetName}.map`,
    });
    const code = stripSmComment(obfRes.getObfuscatedCode());
    const obfMap = JSON.parse(obfRes.getSourceMap());
    const composed = composeMaps(obfMap, tMap, stage1Name, tCode);
    composed.file = assetName;
    return { code, map: composed, propMap };
  };

  try {
    return await runStages(unminCode, true);
  } catch {
    // Fallback: line-preserving non-ESM input when javascript-obfuscator dislikes an ESM construct
    const prepCode = prepareNonEsmLinePreserving(unminCode);
    return await runStages(prepCode, false);
  }
}

// --- Profile 6: js_confuser (WITH composed exact v3 source map!) ---
async function runJsConfuser(unminCode, unminMap, assetName) {
  const prepCode = prepareNonEsmLinePreserving(unminCode);
  const origFns = collectNamedFunctions(prepCode);
  const origByName = new Map();
  for (const f of origFns) {
    if (!origByName.has(f.name)) origByName.set(f.name, f);
  }

  // Stage 1: mangle top-level identifiers with Terser (compress: false) to get exact min -> orig map
  const tRes = await terserMinify(
    { 'bundle.unmin.js': prepCode },
    {
      module: false,
      compress: false,
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { filename: 'pre.js' },
    },
  );
  const preCode = stripSmComment(tRes.code || '');
  const tMapObj = JSON.parse(tRes.map);
  const trace = new TraceMap(tMapObj);
  const preFns = collectNamedFunctions(preCode);

  const minToOrig = new Map();
  for (const pf of preFns) {
    const pos = originalPositionFor(trace, { line: pf.line, column: pf.col });
    if (pos && pos.line != null && pos.column != null) {
      const origName = pos.name || origFns.find((o) => Math.abs(o.line - pos.line) <= 1)?.name;
      if (origName && !minToOrig.has(pf.name)) {
        minToOrig.set(pf.name, { name: origName, line: pos.line, col: pos.column });
      }
    }
  }

  // Stage 2: js-confuser obfuscation preserving top-level mangled names (renameGlobals: false)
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
  if (!code || code.length < 150) return null;

  // Build exact v3 source map mapping js-confuser functions back to bundle.unmin.js -> original sources
  const gen = new GenMapping({ file: assetName });
  setSourceContent(gen, 'bundle.unmin.js', prepCode);
  const jcFns = collectNamedFunctions(code);
  let mappedCount = 0;
  for (const jf of jcFns) {
    const orig = minToOrig.get(jf.name) || origByName.get(jf.name);
    if (!orig) continue;
    addMapping(gen, {
      generated: { line: jf.line, column: jf.col },
      source: 'bundle.unmin.js',
      original: { line: orig.line, column: orig.col },
      name: orig.name,
    });
    mappedCount++;
  }
  if (mappedCount === 0) return null;

  const jcRawMap = toEncodedMap(gen);
  const composed = composeMaps(jcRawMap, unminMap, 'bundle.unmin.js', prepCode);
  composed.file = assetName;
  return { code, map: composed, mappedFunctions: mappedCount };
}

// --- Profile 7: swc_es5 ---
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
  const map = composeMaps(rawMap, unminMap, 'bundle.unmin.js', unminCode);
  map.file = assetName;
  return { code, map };
}

async function compilePackage(item, corpusDir, stats, force = false) {
  const pkgDir = path.join(corpusDir, item.slug);
  const receiptPath = path.join(pkgDir, 'compile_receipt.json');

  if (!force && fs.existsSync(receiptPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      if (prev.ok && prev.variants && Object.keys(prev.variants).length >= 3) return prev;
    } catch { /* recompile */ }
  }

  const unminJsPath = path.join(pkgDir, 'unmin', 'bundle.unmin.js');
  const unminMapPath = path.join(pkgDir, 'unmin', 'bundle.unmin.js.map');
  if (!fs.existsSync(unminJsPath) || !fs.existsSync(unminMapPath)) return null;

  const unminCode = fs.readFileSync(unminJsPath, 'utf8');
  const unminMap = JSON.parse(fs.readFileSync(unminMapPath, 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sm-w8-${item.slug.slice(0, 14)}-`));

  try {
    const variantsOut = {};
    const skipped = {};
    const seed = parseInt(sha256(item.slug).slice(0, 8), 16) % 2147483647;

    const saveVariant = (profile, asset, code, map, { propMap = null, requirePropMap = false, extra = {} } = {}) => {
      if (!validateJs(code)) {
        skipped[profile] = 'invalid_js';
        return;
      }
      if (!validateSourceMap(map)) {
        skipped[profile] = 'invalid_map';
        return;
      }
      const propKeys = propMap ? Object.keys(propMap).length : 0;
      if (requirePropMap && propKeys === 0) {
        skipped[profile] = 'empty_prop_map';
        return;
      }
      const vDir = path.join(pkgDir, 'variants', profile);
      fs.rmSync(vDir, { recursive: true, force: true });
      fs.mkdirSync(vDir, { recursive: true });
      fs.writeFileSync(path.join(vDir, asset), code + '\n', 'utf8');
      fs.writeFileSync(path.join(vDir, `${asset}.map`), JSON.stringify(map), 'utf8');
      if (propMap && propKeys > 0) {
        fs.writeFileSync(path.join(vDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
      }
      variantsOut[profile] = {
        asset,
        map: `${asset}.map`,
        bytes: code.length,
        sources_count: (map.sources || []).length,
        prop_map_keys: propKeys,
        has_prop_map: propKeys > 0,
        ...extra,
      };
    };

    // 1. terser_mangle
    try {
      const asset = `${item.slug}.terser.js`;
      const { code, map } = await runTerserMangle(unminCode, unminMap, asset);
      saveVariant('terser_mangle', asset, code, map);
    } catch (e) {
      skipped.terser_mangle = String(e.message || e).slice(0, 100);
      stats.errors.push(`${item.slug}:terser_mangle:${skipped.terser_mangle}`);
    }

    // 2. terser_mangle_props (WITH exact nameCache -> prop_map.json)
    try {
      const asset = `${item.slug}.terser-props.js`;
      const { code, map, propMap } = await runTerserMangleProps(unminCode, unminMap, asset);
      saveVariant('terser_mangle_props', asset, code, map, { propMap, requirePropMap: true });
    } catch (e) {
      skipped.terser_mangle_props = String(e.message || e).slice(0, 100);
      stats.errors.push(`${item.slug}:terser_mangle_props:${skipped.terser_mangle_props}`);
    }

    // 3. closure_advanced (WITH exact --property_renaming_report -> prop_map.json)
    if (unminCode.length <= 185_000) {
      try {
        const asset = `${item.slug}.closure-advanced.js`;
        const { code, map, propMap } = runClosureAdvanced(unminCode, unminMap, asset, tmpDir);
        saveVariant('closure_advanced', asset, code, map, { propMap, requirePropMap: true });
      } catch (e) {
        skipped.closure_advanced = String(e.message || e).slice(0, 100);
        stats.errors.push(`${item.slug}:closure_advanced:${skipped.closure_advanced}`);
      }
    } else {
      skipped.closure_advanced = `too_large:${unminCode.length}`;
    }

    // 4. webpack5_mangle_exports (multi-module Webpack 5)
    if ((item.first_party_files || 0) >= 2) {
      try {
        const asset = `${item.slug}.wp5-mangle.js`;
        const res = await runWebpack5MangleExports(unminMap, item.entry, asset, tmpDir);
        if (res && res.code.length <= 320_000) {
          saveVariant('webpack5_mangle_exports', asset, res.code, res.map);
        } else {
          skipped.webpack5_mangle_exports = res ? `oversized:${res.code.length}` : 'recon_failed';
        }
      } catch (e) {
        skipped.webpack5_mangle_exports = String(e.message || e).slice(0, 100);
        stats.errors.push(`${item.slug}:webpack5_mangle_exports:${skipped.webpack5_mangle_exports}`);
      }
    } else {
      skipped.webpack5_mangle_exports = 'single_file';
    }

    // 5. mixed_terser_props_obf (2-stage Terser props -> JS-Obfuscator mangled-shuffled base64 + composed map + prop_map.json)
    if (unminCode.length <= 135_000) {
      try {
        const asset = `${item.slug}.mixed-terser-props-obf.js`;
        const { code, map, propMap } = await runMixedTerserPropsObf(unminCode, unminMap, asset, seed);
        if (code.length <= 500_000) {
          saveVariant('mixed_terser_props_obf', asset, code, map, { propMap, requirePropMap: true });
        } else {
          skipped.mixed_terser_props_obf = `oversized:${code.length}`;
        }
      } catch (e) {
        skipped.mixed_terser_props_obf = String(e.message || e).slice(0, 100);
        stats.errors.push(`${item.slug}:mixed_terser_props_obf:${skipped.mixed_terser_props_obf}`);
      }
    } else {
      skipped.mixed_terser_props_obf = `too_large:${unminCode.length}`;
    }

    // 6. js_confuser (stringConcealing + opaquePredicates + dispatcher + objectExtraction + calculator)
    if (unminCode.length <= 85_000) {
      try {
        const asset = `${item.slug}.js-confuser.js`;
        const res = await runJsConfuser(unminCode, unminMap, asset);
        if (res && res.code.length <= 500_000) {
          saveVariant('js_confuser', asset, res.code, res.map, {
            extra: { mapped_functions: res.mappedFunctions },
          });
        } else {
          skipped.js_confuser = res ? `oversized:${res.code.length}` : 'no_mapped_functions';
        }
      } catch (e) {
        skipped.js_confuser = String(e.message || e).slice(0, 100);
        stats.errors.push(`${item.slug}:js_confuser:${skipped.js_confuser}`);
      }
    } else {
      skipped.js_confuser = `too_large:${unminCode.length}`;
    }

    // 7. swc_es5 (@swc/core ES5 downleveling + minification)
    try {
      const asset = `${item.slug}.swc-es5.js`;
      const { code, map } = runSwcEs5(unminCode, unminMap, asset);
      saveVariant('swc_es5', asset, code, map);
    } catch (e) {
      skipped.swc_es5 = String(e.message || e).slice(0, 100);
      stats.errors.push(`${item.slug}:swc_es5:${skipped.swc_es5}`);
    }

    const receipt = {
      ok: Object.keys(variantsOut).length > 0,
      slug: item.slug,
      pkg: item.pkg,
      repo: item.repo,
      domain: item.domain,
      version: item.version,
      license: item.license,
      first_party_files: item.first_party_files,
      raw_source_bytes: item.raw_source_bytes,
      unmin_bytes: unminCode.length,
      variants: variantsOut,
      skipped,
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
  const hasFlag = (flag) => args.includes(flag);

  const corpusDir = path.resolve(REPO_ROOT, getArg('--corpus-dir', '.local/sourcemedic-wave8-oss'));
  const concurrency = Math.max(1, Number(getArg('--concurrency', '3')));
  const limit = Number(getArg('--limit', '0'));
  const force = hasFlag('--force');

  const acqManifestPath = path.join(corpusDir, 'acquisition_manifest.json');
  if (!fs.existsSync(acqManifestPath)) {
    throw new Error(`Missing acquisition_manifest.json at ${acqManifestPath}`);
  }
  const acqManifest = JSON.parse(fs.readFileSync(acqManifestPath, 'utf8'));
  let items = (acqManifest.packages || []).filter((p) => p.ok && p.slug);
  if (limit > 0) items = items.slice(0, limit);

  console.log(`Compiling ${items.length} Wave 8 UI/browser OSS packages across 7 hard profiles (concurrency=${concurrency})...`);
  const stats = { errors: [] };
  const results = [];
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const it = items[idx];
      const r = await compilePackage(it, corpusDir, stats, force);
      if (r && r.ok) {
        results.push(r);
        const summary = Object.entries(r.variants)
          .map(([k, v]) => `${k}${v.prop_map_keys ? `(p=${v.prop_map_keys})` : ''}`)
          .join(' ');
        console.log(`[${results.length}/${items.length}] ${it.slug} (${Object.keys(r.variants).length}/7) -> ${summary}`);
      } else {
        console.log(`[FAIL ${idx + 1}/${items.length}] ${it.slug}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const byProfile = {};
  for (const r of results) {
    for (const [profile, meta] of Object.entries(r.variants || {})) {
      byProfile[profile] = byProfile[profile] || { compiled_packages: 0, total_bytes: 0, total_prop_map_keys: 0 };
      byProfile[profile].compiled_packages += 1;
      byProfile[profile].total_bytes += meta.bytes || 0;
      byProfile[profile].total_prop_map_keys += meta.prop_map_keys || 0;
    }
  }

  const compileSummary = {
    wave: 'sourcemedic-wave8-oss',
    compiled_packages: results.length,
    total_attempted: items.length,
    by_profile: byProfile,
    error_count: stats.errors.length,
    sample_errors: stats.errors.slice(0, 40),
  };
  fs.writeFileSync(path.join(corpusDir, 'compile_summary.json'), JSON.stringify(compileSummary, null, 2) + '\n', 'utf8');
  console.log('\nWAVE8 COMPILE SUMMARY:', JSON.stringify({
    compiled_packages: compileSummary.compiled_packages,
    total_attempted: compileSummary.total_attempted,
    by_profile: compileSummary.by_profile,
    error_count: compileSummary.error_count,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
