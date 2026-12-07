#!/usr/bin/env node
/**
 * Build the Wide Bench corpus (`.local/wide-bench-corpus/`) spanning:
 *   - 20 diverse webapps (8 v0 apps + 6 unseen multi-module dev apps + 6 UI/Canvas/Kanban/Analytics/Scheduler/Wizard apps)
 *   - 14 distinct compiler & obfuscation techniques:
 *       1. terser_mangle          (Terser compress + mangle)
 *       2. terser_mangle_props    (Terser 2-pass + internal property mangling)
 *       3. esbuild_es2015         (esbuild ES2015 lowering + Terser)
 *       4. swc_es5                (@swc/core ES5 transpilation + minification)
 *       5. closure_simple         (Google Closure Compiler SIMPLE_OPTIMIZATIONS)
 *       6. closure_advanced       (Google Closure Compiler ADVANCED_OPTIMIZATIONS)
 *       7. webpack5_mangle_exports(Webpack 5 production, concatenateModules:false, mangleExports:'size')
 *       8. obf_string_array       (javascript-obfuscator base64 stringArray + hex IDs)
 *       9. obf_mangled_sa         (javascript-obfuscator stringArray + mangled-shuffled IDs, no _0x tell)
 *      10. obf_rc4_split          (javascript-obfuscator RC4 + splitStrings + numbersToExpressions + unicode)
 *      11. obf_cff_deadcode       (javascript-obfuscator CFF 0.75 + deadCodeInjection 0.3 + simplify)
 *      12. obf_self_defend        (javascript-obfuscator selfDefending + debugProtection + RC4 stringArray)
 *      13. obf_extreme            (javascript-obfuscator RC4 + CFF + deadCode + splitStrings + numbersToExpressions + unicode)
 *      14. js_confuser            (js-confuser stringConcealing + opaquePredicates + dispatcher + objectExtraction + calculator)
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildOracle } from './grade.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = path.resolve(HERE, '../..');
const req = createRequire(new URL('../../service/package.json', import.meta.url));
const resReq = createRequire(new URL('../../research/package.json', import.meta.url));
const hardReq = createRequire(new URL('../../.local/hard-compilers/package.json', import.meta.url));

const esbuild = req('esbuild');
const { parse: babelParse } = req('@babel/parser');
const traverseMod = req('@babel/traverse');
const generateMod = req('@babel/generator');
const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;
const { GenMapping, addMapping, setSourceContent, toEncodedMap } = req('@jridgewell/gen-mapping');
const { TraceMap, traceSegment } = req('@jridgewell/trace-mapping');

const { minify: terserMinify } = resReq('terser');
const obfuscator = resReq('javascript-obfuscator');
const remappingMod = resReq('@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;

const webpack = hardReq('webpack');
const swc = hardReq('@swc/core');
const JsConfuser = hardReq('js-confuser');
const closureMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureMod === 'string' ? closureMod : closureMod.default;

const OUT_DIR = path.join(REPO, '.local/wide-bench-corpus');
const V0_GRADER = path.join(REPO, '.local/benchmark-corpus-v0-r2/grader');
const DEV_DIR = path.join(REPO, '.local/sourcemedic-v2-webpack-corpus/dev');
const V2_DIR = path.join(REPO, '.local/sourcemedic-v2-web-apps-v2');

const ALL_PROFILES = [
  'terser_mangle',
  'terser_mangle_props',
  'esbuild_es2015',
  'swc_es5',
  'closure_simple',
  'closure_advanced',
  'webpack5_mangle_exports',
  'obf_string_array',
  'obf_mangled_sa',
  'obf_rc4_split',
  'obf_cff_deadcode',
  'obf_self_defend',
  'obf_extreme',
  'js_confuser',
];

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
  'showModal', 'scrollTo', 'scrollIntoView', 'prepend', 'append', 'replaceChildren', 'cloneNode', 'content',
  'wireStatus', 'apiVersion', 'exportedAt', 'summaryText', '__export',
];

const stripSm = (c) => String(c || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
const seedOf = (s) => parseInt(crypto.createHash('sha256').update(s).digest('hex').slice(0, 8), 16) % 2147483647;

function composeMap(outerMap, innerMap) {
  if (!innerMap) return outerMap;
  const o = typeof outerMap === 'string' ? JSON.parse(outerMap) : outerMap;
  const i = typeof innerMap === 'string' ? JSON.parse(innerMap) : innerMap;
  if (!o.sourcesContent?.length && i.sourcesContent) {
    o.sourcesContent = [null];
  }
  const innerName = o.sources?.[0] || 'unmin.js';
  const iFixed = { ...i, file: innerName };
  const composed = remapping([o, iFixed], () => null);
  return composed;
}

function rewriteNamedToNamespaceImports(jsCode) {
  let ast;
  try {
    ast = babelParse(jsCode, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  } catch { return jsCode; }
  const rewrites = new Map();
  const nsUsed = new Set();
  traverse(ast, {
    ImportDeclaration(p) {
      const src = p.node.source.value;
      if (!src.startsWith('./') && !src.startsWith('../')) return;
      const named = p.node.specifiers.filter((s) => s.type === 'ImportSpecifier');
      if (!named.length || named.length !== p.node.specifiers.length) return;
      const base = path.basename(src, path.extname(src)).replace(/[^A-Za-z0-9_]/g, '') || 'mod';
      let ns = `${base}Mod`;
      while (nsUsed.has(ns) || p.scope.hasBinding(ns)) ns += '2';
      nsUsed.add(ns);
      for (const s of named) {
        const local = s.local.name;
        const imported = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
        rewrites.set(local, { ns, imported });
      }
      p.node.specifiers = [{ type: 'ImportNamespaceSpecifier', local: { type: 'Identifier', name: ns } }];
    },
  });
  if (!rewrites.size) return jsCode;
  traverse(ast, {
    Program(p) {
      for (const [local, { ns, imported }] of rewrites) {
        const b = p.scope.getBinding(local);
        if (!b) continue;
        for (const ref of b.referencePaths) {
          if (ref.parentPath?.isImportSpecifier()) continue;
          ref.replaceWith({
            type: 'MemberExpression',
            object: { type: 'Identifier', name: ns },
            property: { type: 'Identifier', name: imported },
            computed: false,
          });
        }
      }
    },
  });
  return generate(ast, { compact: false }).code;
}

async function loadApps() {
  const apps = [];

  // 1. 8 v0 webapps (script tags concatenated cleanly or primary + helper combined into single JS for uniform 13-profile comparison,
  //    PLUS keep true multi-script metadata!)
  const v0Families = ['oral-history', 'pottery', 'crossword', 'knitting', 'planning', 'timing', 'history-map', 'volunteer'];
  for (const fam of v0Families) {
    const origDir = path.join(V0_GRADER, fam, 'original');
    const html = await fs.readFile(path.join(origDir, 'index.html'), 'utf8');
    // Match <script src="..."> in HTML execution order
    const scriptMatches = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
    const jsFiles = scriptMatches.filter((s) => fsSync.existsSync(path.join(origDir, s)));
    const sourceMap = {};
    const combinedParts = [];
    const mapGen = new GenMapping({ file: `${fam}.js` });
    let genLine = 1;
    for (const f of jsFiles) {
      const code = await fs.readFile(path.join(origDir, f), 'utf8');
      sourceMap[`src/${f}`] = code;
      setSourceContent(mapGen, `src/${f}`, code);
      const ast = babelParse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true });
      traverse(ast, {
        Identifier(p) {
          if (p.node.loc) {
            addMapping(mapGen, {
              generated: { line: genLine + p.node.loc.start.line - 1, column: p.node.loc.start.column },
              source: `src/${f}`,
              original: { line: p.node.loc.start.line, column: p.node.loc.start.column },
              name: p.node.name,
            });
          }
        },
      });
      combinedParts.push(code);
      genLine += code.split('\n').length;
    }
    const unminCode = combinedParts.join('\n');
    const unminMap = toEncodedMap(mapGen);
    apps.push({
      id: fam,
      split: 'v0',
      domain: fam,
      multiFileOrig: jsFiles.length > 1,
      multiModuleEsm: false,
      html,
      assetName: `${fam}.js`,
      unminCode,
      unminMap,
      esmSrcDir: null,
      screenshot: null,
    });
  }

  // 2. 6 unseen multi-module dev-* webapps
  const devNames = [
    'dev-flight-dispatch',
    'dev-marina-berths',
    'dev-microgrid-inverter',
    'dev-podcast-chapters',
    'dev-spectroscopy-peaks',
    'dev-warehouse-slotting',
  ];
  for (const id of devNames) {
    const dir = path.join(DEV_DIR, id);
    const srcDir = path.join(dir, 'source/src');
    const html = await fs.readFile(path.join(dir, 'rendered.html'), 'utf8');
    const tmp = path.join('/tmp/wb-prep', id);
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.mkdir(tmp, { recursive: true });
    const unminOut = path.join(tmp, `${id}.unmin.js`);
    await esbuild.build({
      entryPoints: [path.join(srcDir, 'main.js')],
      bundle: true,
      minify: false,
      sourcemap: 'external',
      sourcesContent: true,
      format: 'iife',
      target: 'es2020',
      outfile: unminOut,
      logLevel: 'silent',
    });
    const unminCode = stripSm(await fs.readFile(unminOut, 'utf8'));
    const unminMap = JSON.parse(await fs.readFile(`${unminOut}.map`, 'utf8'));
    // Normalize source paths to `src/<file>`
    unminMap.sources = unminMap.sources.map((s) => `src/${path.basename(s)}`);
    await fs.rm(tmp, { recursive: true, force: true });
    apps.push({
      id,
      split: 'dev-unseen',
      domain: id.replace(/^dev-/, ''),
      multiFileOrig: true,
      multiModuleEsm: true,
      html,
      assetName: `${id}.js`,
      unminCode,
      unminMap,
      esmSrcDir: srcDir,
      esmEntry: 'main.js',
      screenshot: null,
    });
  }

  // 3. 6 diverse v2 UI archetype webapps (TypeScript -> clean JS modules + bundled unmin)
  const v2Apps = [
    'v2-canvas-circuit-bench',
    'v2-kanban-release-train',
    'v2-analytics-api-latency',
    'v2-scheduler-nurse-shifts',
    'v2-table-pharmacy-dispensary',
    'v2-wizard-cloud-sizing',
  ];
  const jsPrepRoot = path.join(OUT_DIR, '_js_sources');
  await fs.mkdir(jsPrepRoot, { recursive: true });
  for (const id of v2Apps) {
    const dir = path.join(V2_DIR, id);
    const tsDir = path.join(dir, 'source/src');
    const html = await fs.readFile(path.join(dir, 'rendered.html'), 'utf8');
    const jsDir = path.join(jsPrepRoot, id);
    await fs.rm(jsDir, { recursive: true, force: true });
    await fs.mkdir(jsDir, { recursive: true });
    for (const f of (await fs.readdir(tsDir)).sort()) {
      if (f === 'types.ts' || !f.endsWith('.ts')) continue;
      let jsTxt = esbuild.transformSync(await fs.readFile(path.join(tsDir, f), 'utf8'), { loader: 'ts', target: 'es2020' }).code;
      jsTxt = jsTxt.replace(/\bfrom\s+["']\.\/types["']\s*;?/g, '// types stripped');
      jsTxt = rewriteNamedToNamespaceImports(jsTxt);
      await fs.writeFile(path.join(jsDir, f.replace(/\.ts$/, '.js')), jsTxt, 'utf8');
    }
    const tmp = path.join('/tmp/wb-prep', id);
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.mkdir(tmp, { recursive: true });
    const unminOut = path.join(tmp, `${id}.unmin.js`);
    await esbuild.build({
      entryPoints: [path.join(jsDir, 'main.js')],
      bundle: true,
      minify: false,
      sourcemap: 'external',
      sourcesContent: true,
      format: 'iife',
      target: 'es2020',
      outfile: unminOut,
      logLevel: 'silent',
    });
    const unminCode = stripSm(await fs.readFile(unminOut, 'utf8'));
    const unminMap = JSON.parse(await fs.readFile(`${unminOut}.map`, 'utf8'));
    unminMap.sources = unminMap.sources.map((s) => `src/${path.basename(s)}`);
    await fs.rm(tmp, { recursive: true, force: true });
    apps.push({
      id,
      split: 'v2-archetypes',
      domain: id.split('-')[1] || 'ui',
      multiFileOrig: true,
      multiModuleEsm: true,
      html,
      assetName: `${id}.js`,
      unminCode,
      unminMap,
      esmSrcDir: jsDir,
      esmEntry: 'main.js',
      screenshot: path.join(dir, 'screenshot.png'),
    });
  }

  return apps;
}

function collectTopFns(code) {
  const ast = babelParse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true });
  const out = [];
  for (const stmt of ast.program.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name && stmt.id.loc) {
      out.push({ name: stmt.id.name, line: stmt.id.loc.start.line, col: stmt.id.loc.start.column });
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier' && decl.id.loc && (decl.init?.type === 'FunctionExpression' || decl.init?.type === 'ArrowFunctionExpression')) {
          out.push({ name: decl.id.name, line: decl.id.loc.start.line, col: decl.id.loc.start.column });
        }
      }
    }
  }
  return out;
}

function prepareForClosure(unminCode) {
  let code = String(unminCode || '');
  code = code.replace(/export\s*\{([^}]+)\}\s*;?/g, (_, body) =>
    body.split(',').map((s) => s.trim()).filter(Boolean).map((p) => {
      const m = p.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      return m ? `window[${JSON.stringify('__exp_' + (m[2] || m[1]))}] = ${m[1]};` : '';
    }).join('\n'));
  code = code.replace(/\bexport\s+default\s+/g, 'window["__exp_default"] = ');
  code = code.replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, '');
  code = code.replace(/^\s*import\s+[^;]+;\s*$/gm, '');
  // Anchor inner or top functions on window so Closure ADVANCED doesn't tree-shake them into empty main
  const ast = babelParse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true });
  const names = new Set();
  traverse(ast, {
    FunctionDeclaration(p) {
      if (p.node.id?.name && p.node.id.name.length >= 3) names.add(p.node.id.name);
    },
  });
  // Only expose names reachable from top-level program scope
  const progNames = [...names].filter((n) => ast.program.body.some((s) => s.type === 'FunctionDeclaration' && s.id?.name === n));
  if (progNames.length) {
    code += '\n' + progNames.slice(0, 20).map((n, i) => `window["__fn_${i}"] = ${n};`).join('\n') + '\n';
  }
  return code;
}

async function compileWebpack5(entryDir, entryFile, outDir, assetName) {
  const res = await new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: entryDir,
      entry: './' + entryFile,
      output: { path: outDir, filename: assetName, iife: true },
      devtool: 'source-map',
      optimization: { minimize: true, mangleExports: 'size', concatenateModules: false, usedExports: true, sideEffects: false },
      module: { rules: [{ test: /\.m?js$/, resolve: { fullySpecified: false } }] },
      resolve: { extensions: ['.js', '.mjs'] },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack_error'));
      resolve();
    });
  });
  void res;
  const p = path.join(outDir, assetName);
  const code = stripSm(await fs.readFile(p, 'utf8'));
  const map = JSON.parse(await fs.readFile(`${p}.map`, 'utf8'));
  return { code, map };
}

async function compileVariant(app, profile, tmpDir) {
  const { unminCode, unminMap, assetName } = app;
  const seed = seedOf(`${app.id}:${profile}`);
  const innerName = unminMap.sources?.[0] || assetName;

  if (profile === 'terser_mangle') {
    const r = await terserMinify({ [innerName]: unminCode }, {
      compress: { passes: 2 },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { filename: assetName, includeSources: true },
    });
    return { code: stripSm(r.code), map: composeMap(r.map, unminMap) };
  }

  if (profile === 'terser_mangle_props') {
    const r = await terserMinify({ [innerName]: unminCode }, {
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: { toplevel: true, properties: { regex: /^[a-z][A-Za-z0-9_]{2,}$/, reserved: RESERVED_PROPS, keep_quoted: true } },
      format: { comments: false },
      sourceMap: { filename: assetName, includeSources: true },
    });
    return { code: stripSm(r.code), map: composeMap(r.map, unminMap) };
  }

  if (profile === 'esbuild_es2015') {
    const esb = await esbuild.transform(unminCode, { loader: 'js', target: 'es2015', sourcemap: 'external', sourcefile: innerName });
    const t = await terserMinify({ [innerName]: esb.code }, {
      compress: true,
      mangle: { toplevel: true },
      sourceMap: { content: esb.map, filename: assetName },
    });
    return { code: stripSm(t.code), map: composeMap(t.map, unminMap) };
  }

  if (profile === 'swc_es5') {
    const r = swc.transformSync(unminCode, {
      filename: innerName,
      sourceMaps: true,
      jsc: { target: 'es5', parser: { syntax: 'ecmascript', jsx: true }, minify: { compress: { passes: 2 }, mangle: { toplevel: true } } },
      minify: true,
    });
    return { code: stripSm(r.code), map: composeMap(r.map, unminMap) };
  }

  if (profile === 'closure_simple' || profile === 'closure_advanced') {
    const level = profile === 'closure_advanced' ? 'ADVANCED_OPTIMIZATIONS' : 'SIMPLE_OPTIMIZATIONS';
    // Flatten ES module/IIFE slightly for Closure when possible, keeping inner mappings through unminMap
    const prepCode = prepareForClosure(unminCode);
    // Remap Closure against prepCode (note: appended anchors are at the end; unmin lines 1..N match verbatim!)
    const inFile = path.join(tmpDir, `${app.id}.${profile}.in.js`);
    const outFile = path.join(tmpDir, `${app.id}.${profile}.out.js`);
    const mapFile = `${outFile}.map`;
    await fs.writeFile(inFile, prepCode, 'utf8');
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
    const code = stripSm(await fs.readFile(outFile, 'utf8'));
    const rawMap = JSON.parse(await fs.readFile(mapFile, 'utf8'));
    rawMap.sources = [innerName];
    rawMap.sourcesContent = [prepCode];
    return { code, map: composeMap(rawMap, unminMap) };
  }

  if (profile === 'webpack5_mangle_exports') {
    if (!app.multiModuleEsm || !app.esmSrcDir) return null;
    const wpOut = path.join(tmpDir, `wp_${app.id}`);
    await fs.mkdir(wpOut, { recursive: true });
    return await compileWebpack5(app.esmSrcDir, app.esmEntry, wpOut, assetName);
  }

  // Single-file javascript-obfuscator profiles
  const OBF_CONFIGS = {
    obf_string_array: {
      compact: true, stringArray: true, stringArrayThreshold: 0.75,
      stringArrayRotate: true, stringArrayShuffle: true, renameGlobals: false,
    },
    obf_mangled_sa: {
      compact: true, identifierNamesGenerator: 'mangled-shuffled',
      stringArray: true, stringArrayThreshold: 0.9, stringArrayEncoding: ['base64'],
      stringArrayRotate: true, stringArrayShuffle: true, renameGlobals: false,
    },
    obf_rc4_split: {
      compact: true, identifierNamesGenerator: 'hexadecimal',
      stringArray: true, stringArrayThreshold: 1.0, stringArrayEncoding: ['rc4'],
      stringArrayRotate: true, stringArrayShuffle: true,
      splitStrings: true, splitStringsChunkLength: 5,
      numbersToExpressions: true, unicodeEscapeSequence: true, renameGlobals: false,
    },
    obf_cff_deadcode: {
      compact: true, identifierNamesGenerator: 'hexadecimal',
      stringArray: true, stringArrayThreshold: 0.8,
      controlFlowFlattening: true, controlFlowFlatteningThreshold: 0.75,
      deadCodeInjection: true, deadCodeInjectionThreshold: 0.25,
      simplify: true, renameGlobals: false,
    },
    obf_self_defend: {
      compact: true, identifierNamesGenerator: 'hexadecimal',
      stringArray: true, stringArrayThreshold: 0.9, stringArrayEncoding: ['rc4'],
      stringArrayRotate: true, stringArrayShuffle: true,
      selfDefending: true, debugProtection: true, renameGlobals: false,
    },
    obf_extreme: {
      compact: true, identifierNamesGenerator: 'hexadecimal',
      stringArray: true, stringArrayThreshold: 1.0, stringArrayEncoding: ['rc4'],
      stringArrayRotate: true, stringArrayShuffle: true,
      splitStrings: true, splitStringsChunkLength: 6,
      numbersToExpressions: true, unicodeEscapeSequence: true,
      controlFlowFlattening: true, controlFlowFlatteningThreshold: 0.75,
      deadCodeInjection: true, deadCodeInjectionThreshold: 0.2,
      simplify: true, renameGlobals: false,
    },
  };

  if (OBF_CONFIGS[profile]) {
    const obfRes = obfuscator.obfuscate(unminCode, {
      target: 'browser',
      seed,
      sourceMap: true,
      sourceMapMode: 'separate',
      sourceMapSourcesMode: 'sources-content',
      inputFileName: innerName,
      sourceMapFileName: `${assetName}.map`,
      ...OBF_CONFIGS[profile],
    });
    const code = stripSm(obfRes.getObfuscatedCode());
    const rawMap = JSON.parse(obfRes.getSourceMap());
    rawMap.sources = [innerName];
    rawMap.sourcesContent = [unminCode];
    return { code, map: composeMap(rawMap, unminMap) };
  }

  if (profile === 'js_confuser') {
    // Prepare unminified top-level declarations (unwrap esbuild outer IIFE if present), minify with Terser
    // to 1-char top-level anchors, then apply js-confuser with `renameGlobals: false`.
    let topCode = unminCode;
    const unwrapIife = topCode.match(/^\s*(?:"use strict";\s*)?\(\(\)\s*=>\s*\{([\s\S]*)\}\)\(\);\s*$/);
    if (unwrapIife) topCode = unwrapIife[1];
    // Convert module/export keywords cleanly if any remain
    topCode = topCode.replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, '').replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, '');
    const tRes = await terserMinify({ [innerName]: topCode }, {
      compress: { passes: 1, top_retain: [] },
      mangle: { toplevel: true, reserved: ['window', 'document'] },
      format: { comments: false },
      sourceMap: { filename: innerName, includeSources: true },
    });
    const preCode = stripSm(tRes.code);
    const preMap = typeof tRes.map === 'string' ? JSON.parse(tRes.map) : tRes.map;
    preMap.sources = [innerName];
    preMap.sourcesContent = [topCode];
    const preOracle = buildOracle(preCode, topCode, preMap);
    const minToOrig = new Map();
    for (const lbl of preOracle.labels) {
      if (lbl.id.startsWith('s0:')) minToOrig.set(lbl.input, lbl.reference);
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
    // Map unchanged top-level function/binding identifiers in `code` -> `topCode` (then composed through unminMap if line offsets match)
    const gen = new GenMapping({ file: assetName });
    setSourceContent(gen, innerName, topCode);
    const origTop = collectTopFns(topCode);
    const origByName = new Map(origTop.map((f) => [f.name, f]));
    const jcTop = collectTopFns(code);
    for (const jf of jcTop) {
      const origName = minToOrig.get(jf.name) || jf.name;
      const of = origByName.get(origName);
      if (!of || jf.name === origName) continue;
      addMapping(gen, {
        generated: { line: jf.line, column: jf.col },
        source: innerName,
        original: { line: of.line, column: of.col },
        name: of.name,
      });
    }
    const sparseMap = toEncodedMap(gen);
    return { code, map: sparseMap };
  }

  return null;
}

function buildBalancedSlices(cases) {
  // Choose 3 diverse cases per profile across distinct apps so:
  // - All 14 profiles appear exactly 3 times (42 cases total)
  // - All 20 apps appear >= 2 times!
  const byProfile = new Map();
  for (const c of cases) {
    if (c.oracleLabels < 5 && c.oracleProps < 5) continue;
    if (!byProfile.has(c.profile)) byProfile.set(c.profile, []);
    byProfile.get(c.profile).push(c);
  }
  const appCounts = new Map();
  const wide = [];
  const smoke = [];

  // Process rarer/constrained profiles first (e.g. webpack5_mangle_exports only applies to 12 apps)
  const orderedProfiles = [...ALL_PROFILES].sort((a, b) => (byProfile.get(a)?.length || 999) - (byProfile.get(b)?.length || 999));

  for (const prof of orderedProfiles) {
    const cands = byProfile.get(prof) || [];
    const chosen = [];
    for (let k = 0; k < 3 && chosen.length < cands.length; k++) {
      // Pick candidate whose app has lowest current count, breaking ties by split diversity
      const pool = cands.filter((c) => !chosen.includes(c));
      pool.sort((a, b) => {
        const ca = appCounts.get(a.family) || 0;
        const cb = appCounts.get(b.family) || 0;
        if (ca !== cb) return ca - cb;
        const sa = wide.filter((w) => w.profile === prof && w.split === a.split).length;
        const sb = wide.filter((w) => w.profile === prof && w.split === b.split).length;
        if (sa !== sb) return sa - sb;
        return a.family.localeCompare(b.family);
      });
      if (pool[0]) {
        chosen.push(pool[0]);
        appCounts.set(pool[0].family, (appCounts.get(pool[0].family) || 0) + 1);
      }
    }
    wide.push(...chosen);
    if (chosen[0]) smoke.push(chosen[0]);
  }
  // Ensure every single app appears at least once (ideally >=2x) in wide
  const allFamilies = [...new Set(cases.map((c) => c.family))];
  for (const fam of allFamilies) {
    if (!appCounts.get(fam)) {
      const c = cases.find((x) => x.family === fam);
      if (c) {
        wide.push(c);
        appCounts.set(fam, 1);
      }
    }
  }
  return {
    wideIds: wide.map((c) => c.id),
    smokeIds: smoke.map((c) => c.id),
    appCounts: Object.fromEntries([...appCounts.entries()].sort()),
  };
}

async function main() {
  const incremental = process.argv.includes('--incremental') && fsSync.existsSync(path.join(OUT_DIR, 'manifest.json'));
  let existingCases = [];
  if (incremental) {
    existingCases = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'manifest.json'), 'utf8')).cases || [];
  } else {
    await fs.rm(OUT_DIR, { recursive: true, force: true });
    await fs.mkdir(OUT_DIR, { recursive: true });
  }
  const tmpDir = '/tmp/wide-bench-build-tmp';
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.mkdir(tmpDir, { recursive: true });

  const apps = await loadApps();
  console.log(`Loaded ${apps.length} webapps across v0 (${apps.filter((a) => a.split === 'v0').length}), dev-unseen (${apps.filter((a) => a.split === 'dev-unseen').length}), v2-archetypes (${apps.filter((a) => a.split === 'v2-archetypes').length}).`);

  const existingById = new Map(existingCases.map((c) => [c.id, c]));
  const cases = [];
  const errors = [];

  for (const app of apps) {
    const origDir = path.join(OUT_DIR, 'grader', app.id, 'original');
    await fs.mkdir(origDir, { recursive: true });
    if (app.esmSrcDir) {
      await fs.cp(app.esmSrcDir, path.join(origDir, 'src'), { recursive: true });
    }
    await fs.writeFile(path.join(origDir, 'index.html'), app.html, 'utf8');
    await fs.writeFile(path.join(origDir, app.assetName), app.unminCode, 'utf8');

    for (const profile of ALL_PROFILES) {
      const caseId = `${app.id}--${profile}`;
      if (incremental && existingById.has(caseId) && fsSync.existsSync(path.join(OUT_DIR, 'grader', app.id, profile, `${app.assetName}.oracle.json`))) {
        cases.push(existingById.get(caseId));
        continue;
      }
      try {
        const res = await compileVariant(app, profile, tmpDir);
        if (!res || !res.code || !res.map) continue;
        const oracle = buildOracle(res.code, app.unminCode, res.map);
        if (oracle.labels.length < 3 && (oracle.propLabels?.length || 0) < 3) {
          errors.push(`${app.id}:${profile}:too_few_oracle_labels(${oracle.labels.length}/${oracle.propLabels?.length || 0})`);
          continue;
        }
        const inDir = path.join(OUT_DIR, 'inputs', caseId);
        const mapDir = path.join(OUT_DIR, 'grader', app.id, profile);
        await fs.mkdir(inDir, { recursive: true });
        await fs.mkdir(mapDir, { recursive: true });
        await fs.writeFile(path.join(inDir, app.assetName), res.code, 'utf8');
        await fs.writeFile(path.join(inDir, 'index.html'), app.html, 'utf8');
        if (app.screenshot && fsSync.existsSync(app.screenshot)) {
          await fs.copyFile(app.screenshot, path.join(inDir, 'screenshot.png'));
        }
        await fs.writeFile(path.join(mapDir, `${app.assetName}.map`), JSON.stringify(res.map), 'utf8');
        await fs.writeFile(path.join(mapDir, `${app.assetName}.oracle.json`), JSON.stringify(oracle), 'utf8');
        cases.push({
          id: caseId,
          family: app.id,
          domain: app.domain,
          split: app.split,
          profile,
          multiModuleEsm: app.multiModuleEsm,
          hasScreenshot: Boolean(app.screenshot && fsSync.existsSync(app.screenshot)),
          assets: [app.assetName],
          bytes: res.code.length,
          oracleLabels: oracle.labels.length,
          oracleProps: oracle.propLabels?.length || 0,
        });
      } catch (err) {
        errors.push(`${app.id}:${profile}:${String(err?.message || err).slice(0, 120)}`);
      }
    }
    console.log(`  built ${app.id.padEnd(32)} total cases so far: ${cases.length}`);
  }

  await fs.rm(tmpDir, { recursive: true, force: true });
  const slices = buildBalancedSlices(cases);
  const byProfile = {};
  for (const c of cases) byProfile[c.profile] = (byProfile[c.profile] || 0) + 1;

  const manifest = {
    schema: 'sourcemedic.wide-bench.v1',
    apps: apps.map((a) => ({ id: a.id, split: a.split, domain: a.domain, multiModuleEsm: a.multiModuleEsm })),
    profiles: ALL_PROFILES,
    totalCases: cases.length,
    byProfile,
    slices,
    errorCount: errors.length,
    errors: errors.slice(0, 50),
    cases,
  };
  await fs.writeFile(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('\n=== WIDE BENCH BUILT ===');
  console.log(JSON.stringify({
    apps: apps.length,
    profiles: ALL_PROFILES.length,
    totalCases: cases.length,
    wideCases: slices.wideIds.length,
    smokeCases: slices.smokeIds.length,
    appCountsInWide: slices.appCounts,
    byProfile,
    errorCount: errors.length,
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
