#!/usr/bin/env node
/**
 * Build, compile across hard profiles, and render in Headless Chromium 84 brand-new,
 * zero-overlap interactive browser web applications (`v7_webapps`).
 *
 * Profiles compiled:
 *   1. `terser_mangle_props`     (all 84 apps; WITH exact Terser `nameCache` `prop_map.json`)
 *   2. `closure_advanced`        (all 84 apps; WITH exact Closure `--property_renaming_report` `prop_map.json`)
 *   3. `webpack5_mangle_exports` (all 70 multi-module ESM apps; real Webpack 5 `mangleExports: 'size'`, `concatenateModules: false`)
 *   4. `terser_mangle`           (all 84 apps; standard production Terser mangle)
 *   5. `js_confuser`             (30-app diverse subset across all 12 architectures)
 *
 * Outputs strictly under `.local/sourcemedic-v7-webapps/`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { V7_DOMAIN_SPECS, ARCH_NAMES } from './v7_domain_specs.mjs';
import { ARCH_GENERATORS } from './v7_arch_generators.mjs';

const require = createRequire(import.meta.url);
const hardReq = createRequire(new URL('../../.local/hard-compilers/package.json', import.meta.url));

const esbuild = require('../../service/node_modules/esbuild');
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const traverseMod = require('../../service/node_modules/@babel/traverse');
const traverse = traverseMod.default || traverseMod;
const { GenMapping, addMapping, setSourceContent, toEncodedMap } = require('../../service/node_modules/@jridgewell/gen-mapping');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

const { minify: terserMinify } = require('../node_modules/terser');
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const { chromium } = require('../node_modules/playwright-core');

const closureJarMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureJarMod === 'string' ? closureJarMod : closureJarMod.default;
const webpack = hardReq('webpack');
const JsConfuser = hardReq('js-confuser');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local/sourcemedic-v7-webapps');
const CHROME_PATH = process.env.CHROMIUM_PATH || path.join(
  REPO_ROOT,
  'research/spa/benchmarks/build-toolchain/chrome-158.0.8127.107/chrome-linux64/chrome',
);

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach',
  'find', 'findIndex', 'some', 'every', 'includes', 'indexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'flatMap',
  'keys', 'values', 'entries', 'assign', 'create', 'freeze', 'defineProperty', 'hasOwnProperty', 'fromEntries',
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'then', 'catch', 'finally', 'resolve', 'reject', 'all',
  'trim', 'split', 'replace', 'match', 'test', 'exec', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase',
  'padStart', 'toFixed', 'localeCompare',
  'floor', 'ceil', 'round', 'abs', 'min', 'max', 'random', 'pow', 'sqrt', 'sin', 'cos', 'hypot', 'now', 'parse', 'stringify',
  'document', 'window', 'location', 'search', 'console', 'log', 'warn', 'error', 'getElementById', 'querySelector', 'querySelectorAll',
  'createElement', 'createElementNS', 'appendChild', 'removeChild', 'addEventListener', 'removeEventListener',
  'setAttribute', 'getAttribute', 'classList', 'className', 'textContent', 'innerHTML', 'innerText', 'style', 'dataset', 'cursor',
  'value', 'checked', 'disabled', 'selected', 'target', 'currentTarget', 'preventDefault', 'stopPropagation', 'key', 'code',
  'type', 'click', 'submit', 'change', 'input', 'keydown', 'focus', 'blur', 'children', 'parentElement', 'closest', 'remove',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'getBoundingClientRect', 'getContext', 'fillRect', 'clearRect',
  'localStorage', 'getItem', 'setItem', 'removeItem', 'URLSearchParams', 'URL', 'Blob', 'download', 'href',
  'default', 'exports', 'module', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
];

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: ['classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait'],
};

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  for (const k of (VISITOR_KEYS[node.type] || [])) {
    const val = node[k];
    if (Array.isArray(val)) {
      for (const c of val) walkAst(c, fn, node);
    } else if (val && typeof val === 'object') {
      walkAst(val, fn, node);
    }
  }
}

/**
 * Collect compiled named units matching `service/src/bundle_explorer.mjs` (`discoverUnits`):
 *   - FunctionDeclaration
 *   - ClassDeclaration
 *   - VariableDeclarator with FunctionExpression / ArrowFunctionExpression init
 */
function collectNamedUnits(code) {
  let ast;
  try { ast = babelParse(code, PURE_JS_PARSE_OPTS); } catch { return []; }
  const out = [];
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
      out.push({
        name: node.id.name,
        kind: 'function',
        start: node.start,
        end: node.end,
        line: node.loc?.start?.line || 1,
        startCol: node.loc?.start?.column || 0,
        endLine: node.loc?.end?.line || 1,
        endCol: node.loc?.end?.column || 0,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'ClassDeclaration' && node.id?.name && node.start != null && node.end != null) {
      out.push({
        name: node.id.name,
        kind: 'class',
        start: node.start,
        end: node.end,
        line: node.loc?.start?.line || 1,
        startCol: node.loc?.start?.column || 0,
        endLine: node.loc?.end?.line || 1,
        endCol: node.loc?.end?.column || 0,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) {
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
          // Use decl span (matches discoverUnits VariableDeclarator span!)
          const useNode = node.declarations.length === 1 ? node : d;
          if (useNode.start != null && useNode.end != null) {
            out.push({
              name: d.id.name,
              kind: 'function',
              start: d.start,
              end: d.end,
              declStart: useNode.start,
              declEnd: useNode.end,
              line: d.loc?.start?.line || 1,
              startCol: d.loc?.start?.column || 0,
              endLine: d.loc?.end?.line || 1,
              endCol: d.loc?.end?.column || 0,
              code: code.slice(d.start, d.end),
            });
          }
        }
      }
    }
  });
  return out;
}

function indexSourceUnits(map) {
  const byFile = new Map();
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  for (let i = 0; i < sources.length; i += 1) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 30) continue;
    const rawPath = String(sources[i] || `src/file_${i}.js`)
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/^(\.\.\/)+/, '')
      .replace(/^\.\//, '');
    const cleanPath = rawPath.startsWith('src/') ? rawPath : `src/${path.basename(rawPath)}`;
    let ast;
    try { ast = babelParse(txt, PURE_JS_PARSE_OPTS); } catch { continue; }
    const units = [];
    walkAst(ast.program, (node) => {
      if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
        const rawCode = txt.slice(node.start, node.end).trim();
        if (rawCode.length >= 20 && rawCode.length <= 12000) {
          units.push({
            name: node.id.name,
            kind: 'function',
            startLine: node.loc?.start?.line || 1,
            endLine: node.loc?.end?.line || 1,
            code: rawCode,
            path: cleanPath,
          });
        }
      } else if (node.type === 'ClassDeclaration' && node.id?.name && node.start != null && node.end != null) {
        const rawCode = txt.slice(node.start, node.end).trim();
        if (rawCode.length >= 20 && rawCode.length <= 12000) {
          units.push({
            name: node.id.name,
            kind: 'class',
            startLine: node.loc?.start?.line || 1,
            endLine: node.loc?.end?.line || 1,
            code: rawCode,
            path: cleanPath,
          });
        }
      } else if (node.type === 'VariableDeclaration') {
        for (const d of node.declarations) {
          if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
            const rawDecl = txt.slice(d.start, d.end).trim();
            if (rawDecl.length >= 20 && rawDecl.length <= 12000) {
              const standaloneCode = `${node.kind} ${rawDecl};`;
              units.push({
                name: d.id.name,
                kind: 'function',
                startLine: d.loc?.start?.line || 1,
                endLine: d.loc?.end?.line || 1,
                code: standaloneCode,
                path: cleanPath,
              });
            }
          }
        }
      }
    });
    if (units.length) byFile.set(i, units);
  }
  return byFile;
}

function extractPairsFromMap({ code, map, assetName, repo, profile, isObfuscated = false }) {
  const byFile = indexSourceUnits(map);
  if (!byFile.size) return [];
  const trace = new TraceMap(map);
  const decoded = decodedMappings(trace);
  const compiledUnits = collectNamedUnits(code);
  const pairs = [];
  const seenKey = new Set();

  for (const cf of compiledUnits) {
    if (cf.code.length < 18 || cf.code.length > 14000) continue;
    const votes = new Map();
    for (let ln = cf.line - 1; ln < Math.min(decoded.length, cf.endLine); ln += 1) {
      for (const seg of (decoded[ln] || [])) {
        if (seg.length < 4) continue;
        const col = seg[0];
        if (ln === cf.line - 1 && col < cf.startCol) continue;
        if (ln === cf.endLine - 1 && col > cf.endCol) continue;
        const srcIdx = seg[1];
        const srcLine = seg[2] + 1;
        const units = byFile.get(srcIdx);
        if (!units) continue;
        // Prefer innermost matching unit (smallest line span)
        let bestSf = null;
        let bestSpan = Infinity;
        for (const sf of units) {
          if (srcLine >= sf.startLine && srcLine <= sf.endLine) {
            const sp = sf.endLine - sf.startLine;
            if (sp < bestSpan) {
              bestSpan = sp;
              bestSf = sf;
            }
          }
        }
        if (bestSf) {
          const k = `${srcIdx}:${bestSf.name}:${bestSf.startLine}`;
          votes.set(k, (votes.get(k) || 0) + 1);
        }
      }
    }
    if (!votes.size) continue;
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [bestKey, bestVotes] = sorted[0];
    const totalVotes = sorted.reduce((s, [, v]) => s + v, 0);
    if (bestVotes < 2 || bestVotes / Math.max(1, totalVotes) < 0.50) continue;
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
      unit_kind: sf.kind,
      compiled: [{ asset: assetName, name: cf.name, start: cf.start, end: cf.end, code: cf.code }],
    });
  }
  return pairs;
}

function makeIdentityMap(code, sourcePath) {
  const gen = new GenMapping({ file: 'bundle.unmin.js' });
  setSourceContent(gen, sourcePath, code);
  const ast = babelParse(code, PURE_JS_PARSE_OPTS);
  traverse(ast, {
    enter(p) {
      if (p.node.loc) {
        addMapping(gen, {
          generated: { line: p.node.loc.start.line, column: p.node.loc.start.column },
          source: sourcePath,
          original: { line: p.node.loc.start.line, column: p.node.loc.start.column },
          name: p.node.type === 'Identifier' ? p.node.name : undefined,
        });
      }
    },
  });
  return toEncodedMap(gen);
}

function composeMaps(outerMap, innerMap) {
  const o = typeof outerMap === 'string' ? JSON.parse(outerMap) : outerMap;
  const i = typeof innerMap === 'string' ? JSON.parse(innerMap) : innerMap;
  const innerName = o.sources?.[0] || 'bundle.unmin.js';
  if (!o.sourcesContent?.length && i.sourcesContent) o.sourcesContent = [null];
  const composed = remapping([o, { ...i, file: innerName }], () => null);
  return composed;
}

async function buildUnminBundle(srcDir, entryFile, isMultiModule, tmpDir) {
  if (!isMultiModule) {
    const code = fs.readFileSync(path.join(srcDir, entryFile), 'utf8');
    const map = makeIdentityMap(code, `src/${entryFile}`);
    return { unminCode: code, unminMap: map };
  }
  const outJs = path.join(tmpDir, 'bundle.unmin.js');
  await esbuild.build({
    entryPoints: [path.join(srcDir, entryFile)],
    bundle: true,
    minify: false,
    sourcemap: 'external',
    sourcesContent: true,
    format: 'iife',
    target: 'es2020',
    outfile: outJs,
    logLevel: 'silent',
  });
  const unminCode = stripSmComment(fs.readFileSync(outJs, 'utf8'));
  const unminMap = JSON.parse(fs.readFileSync(`${outJs}.map`, 'utf8'));
  unminMap.sources = (unminMap.sources || []).map((s) => `src/${path.basename(s)}`);
  return { unminCode, unminMap };
}

async function compileTerserMangle(unminCode, unminMap, assetName) {
  const res = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      compress: { passes: 2, inline: false, reduce_funcs: false },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: assetName },
    },
  );
  const code = stripSmComment(res.code || '');
  const map = JSON.parse(res.map);
  return { code, map };
}

async function compileTerserMangleProps(unminCode, unminMap, assetName) {
  const nameCache = {};
  const res = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      nameCache,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true, inline: false, reduce_funcs: false },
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
  const code = stripSmComment(res.code || '');
  const map = JSON.parse(res.map);
  const propMap = {};
  for (const [origRaw, mangled] of Object.entries(nameCache?.props?.props || {})) {
    const orig = origRaw.startsWith('$') ? origRaw.slice(1) : origRaw;
    if (typeof mangled === 'string' && mangled && orig && mangled !== orig && !propMap[mangled]) {
      propMap[mangled] = orig;
    }
  }
  return { code, map, propMap };
}

function compileClosureAdvanced(unminCode, unminMap, assetName, tmpDir) {
  const inFile = path.join(tmpDir, 'cc_in.js');
  const outFile = path.join(tmpDir, 'cc_out.js');
  const mapFile = `${outFile}.map`;
  const propReport = path.join(tmpDir, 'cc_props.txt');
  fs.writeFileSync(inFile, unminCode, 'utf8');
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
  ], { stdio: 'pipe', timeout: 45_000 });
  const code = stripSmComment(fs.readFileSync(outFile, 'utf8'));
  const rawMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
  rawMap.sources = ['bundle.unmin.js'];
  rawMap.sourcesContent = [unminCode];
  const map = composeMaps(rawMap, unminMap);
  const propMap = {};
  if (fs.existsSync(propReport)) {
    for (const line of fs.readFileSync(propReport, 'utf8').split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const orig = line.slice(0, idx).trim();
      const mangled = line.slice(idx + 1).trim();
      if (orig && mangled && orig !== mangled && !propMap[mangled]) {
        propMap[mangled] = orig;
      }
    }
  }
  return { code, map, propMap };
}

async function compileWebpack5MangleExports(srcDir, entryFile, assetName, tmpDir) {
  const outDir = path.join(tmpDir, 'wp5_out');
  fs.mkdirSync(outDir, { recursive: true });
  await new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: srcDir,
      entry: './' + entryFile,
      output: { path: outDir, filename: assetName, iife: true },
      devtool: 'source-map',
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: true,
        sideEffects: false,
      },
      module: { rules: [{ test: /\.m?js$/, resolve: { fullySpecified: false } }] },
      resolve: { extensions: ['.js', '.mjs'] },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack5_error'));
      }
      resolve();
    });
  });
  const outJs = path.join(outDir, assetName);
  const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
  const map = JSON.parse(fs.readFileSync(`${outJs}.map`, 'utf8'));
  return { code, map };
}

async function compileJsConfuser(unminCode, unminMap, assetName, repo) {
  // Unwrap single outer IIFE so top-level functions get 1-char names preserved by `renameGlobals: false`
  let topCode = unminCode.trim();
  const arrowIife = topCode.match(/^(?:"use strict";\s*)?\(\(\)\s*=>\s*\{([\s\S]*)\}\)\(\);?$/);
  const fnIife = topCode.match(/^(?:"use strict";\s*)?\(function\s*\(\)\s*\{([\s\S]*)\}\)\(\);?$/);
  let lineShift = 0;
  if (arrowIife) {
    lineShift = topCode.slice(0, topCode.indexOf(arrowIife[1])).split('\n').length - 1;
    topCode = arrowIife[1];
  } else if (fnIife) {
    lineShift = topCode.slice(0, topCode.indexOf(fnIife[1])).split('\n').length - 1;
    topCode = fnIife[1];
  }
  const shiftedMap = lineShift > 0
    ? { ...unminMap, mappings: (unminMap.mappings || '').split(';').slice(lineShift).join(';') }
    : unminMap;

  const pre = await terserMinify(
    { 'top.js': topCode },
    {
      compress: { passes: 1, inline: false, reduce_funcs: false },
      mangle: { toplevel: true, reserved: ['window', 'document'] },
      format: { comments: false },
      sourceMap: { content: shiftedMap, includeSources: true, filename: 'pre.js' },
    },
  );
  const preCode = stripSmComment(pre.code || '');
  const preMap = JSON.parse(pre.map);
  const prePairs = extractPairsFromMap({
    code: preCode,
    map: preMap,
    assetName: 'pre.js',
    repo,
    profile: 'js_confuser',
  });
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
  const obfUnits = collectNamedUnits(code);
  const pairs = [];
  for (const fn of obfUnits) {
    const origP = truthByEmitted.get(fn.name);
    if (!origP || fn.code.length > 14000) continue;
    pairs.push({
      split: 'train',
      repo,
      profile: 'js_confuser',
      is_obfuscated: true,
      source: origP.source,
      authoredPath: origP.authoredPath,
      authored_path: origP.authored_path,
      suggestedName: origP.suggestedName,
      suggested_name: origP.suggested_name,
      unit_kind: origP.unit_kind || 'function',
      compiled: [{ asset: assetName, name: fn.name, start: fn.start, end: fn.end, code: fn.code }],
    });
  }
  return { code, pairs };
}

async function renderAppInChrome(browser, appDir, capDir, readySelector) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const p = cleanUrl === '/' || cleanUrl === '/index.html' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const full = path.join(capDir, p);
    if (!fs.existsSync(full)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const ct = p.endsWith('.html') ? 'text/html; charset=utf-8'
      : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
      : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(fs.readFileSync(full));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  const pageErrors = [];
  const page = await browser.newPage({ viewport: { width: 640, height: 400 } });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  try {
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector(readySelector, { timeout: 8000 });
    const shotPath = path.join(appDir, 'screenshot.png');
    await page.screenshot({ path: shotPath, type: 'png' });
    const renderedHtml = await page.content();
    const domInfo = await page.evaluate(() => ({
      title: document.title,
      text: (document.body.innerText || '').slice(0, 900),
      buttons: Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim() || b.getAttribute('aria-label') || '').filter(Boolean).slice(0, 20),
      headings: Array.from(document.querySelectorAll('h1,h2,h3')).map((h) => h.textContent?.trim() || '').filter(Boolean).slice(0, 10),
    }));
    fs.writeFileSync(path.join(appDir, 'rendered.html'), renderedHtml, 'utf8');
    fs.writeFileSync(path.join(appDir, 'ref_dom.json'), JSON.stringify(domInfo, null, 2) + '\n', 'utf8');
    if (pageErrors.length > 0) {
      throw new Error(`Page errors in ${appDir}: ${pageErrors.join(' | ')}`);
    }
    const stat = fs.statSync(shotPath);
    if (stat.size < 2000) {
      throw new Error(`Screenshot too small (${stat.size} bytes) in ${appDir}`);
    }
    return { shotPath, shotBytes: stat.size };
  } finally {
    await page.close();
    await new Promise((resolve) => srv.close(resolve));
  }
}

function assertZeroOverlap(specs) {
  const existingPath = path.join(REPO_ROOT, '.local/v7_existing_repos.txt');
  const existing = new Set(
    fs.existsSync(existingPath)
      ? fs.readFileSync(existingPath, 'utf8').split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean)
      : [],
  );
  const forbidden = new Set([
    'oral-history', 'pottery', 'crossword', 'knitting', 'planning', 'timing', 'history-map', 'volunteer',
    'flight-dispatch', 'marina-berths', 'microgrid-inverter', 'podcast-chapters', 'spectroscopy-peaks', 'warehouse-slotting',
    'analytics-api-latency', 'canvas-circuit-bench', 'kanban-release-train', 'scheduler-nurse-shifts', 'table-pharmacy-dispensary', 'wizard-cloud-sizing',
    'docmost', 'docmost__docmost', 'svg-path-editor', 'yqnn__svg-path-editor', 'telegram-tt', 'ajaxy__telegram-tt',
    'chartdb', 'chartdb__chartdb', 'gramps-web', 'immer', 'immerjs__immer', 'lemmy-ui', 'lemmynet__lemmy-ui',
    'dashy', 'lissy93__dashy', 'uptime-kuma', 'louislam__uptime-kuma', 'nerimity', 'nerimity-web', 'nerimity__nerimity-web',
    'pinafore', 'nolanlawson__pinafore', 'opensheetmusicdisplay', 'opensheetmusicdisplay__opensheetmusicdisplay',
    'photoview', 'photoview__photoview', 'redoc', 'wealthfolio', 'wealthfolio__wealthfolio',
  ]);
  const seen = new Set();
  for (const s of specs) {
    if (seen.has(s.repo)) throw new Error(`Duplicate repo: ${s.repo}`);
    seen.add(s.repo);
    const hyp = s.slug.replace(/_/g, '-');
    for (const cand of [s.repo.toLowerCase(), s.slug.toLowerCase(), hyp.toLowerCase()]) {
      if (existing.has(cand) || forbidden.has(cand)) {
        throw new Error(`CONTAMINATION OVERLAP DETECTED: ${s.repo} matches ${cand}`);
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const limitPerArch = Number(getArg('--limit-per-arch', '0'));
  const skipExisting = args.includes('--resume');

  assertZeroOverlap(V7_DOMAIN_SPECS);

  let selectedSpecs = V7_DOMAIN_SPECS;
  if (limitPerArch > 0) {
    const counts = {};
    selectedSpecs = [];
    for (const s of V7_DOMAIN_SPECS) {
      counts[s.arch] = (counts[s.arch] || 0) + 1;
      if (counts[s.arch] <= limitPerArch) selectedSpecs.push(s);
    }
  }

  // Pick a balanced 30-app subset for js_confuser across all 12 architectures (~2-3 per arch)
  const archIndex = {};
  const jsConfuserSlugs = new Set();
  for (const s of selectedSpecs) {
    const idx = archIndex[s.arch] || 0;
    archIndex[s.arch] = idx + 1;
    // 3 per arch for first 6 archs + 2 per arch for last 6 archs = 30 apps total when running all 84!
    const archPos = ARCH_NAMES.indexOf(s.arch);
    const cap = limitPerArch > 0 ? 1 : (archPos < 6 ? 3 : 2);
    if (idx < cap) jsConfuserSlugs.add(s.slug);
  }

  fs.mkdirSync(OUT_ROOT, { recursive: true });
  console.log(`Building ${selectedSpecs.length} v7 domain webapps (js_confuser subset: ${jsConfuserSlugs.size})...`);

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const manifestApps = [];
  const profileTotals = {};
  const errors = [];
  const t0 = Date.now();

  try {
    for (let idx = 0; idx < selectedSpecs.length; idx += 1) {
      const spec = selectedSpecs[idx];
      const gen = ARCH_GENERATORS[spec.arch];
      if (!gen) throw new Error(`Missing generator for arch ${spec.arch}`);

      const appDir = path.join(OUT_ROOT, spec.repo);
      const receiptPath = path.join(appDir, 'receipt.json');
      if (skipExisting && fs.existsSync(receiptPath)) {
        try {
          const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
          if (prev.ok && fs.existsSync(path.join(appDir, 'screenshot.png'))) {
            manifestApps.push(prev);
            for (const [pk, pv] of Object.entries(prev.variants || {})) {
              profileTotals[pk] = profileTotals[pk] || { apps: 0, pairs: 0, prop_keys: 0 };
              profileTotals[pk].apps += 1;
              profileTotals[pk].pairs += pv.pairs || 0;
              profileTotals[pk].prop_keys += pv.prop_map_keys || 0;
            }
            continue;
          }
        } catch { /* rebuild */ }
      }

      const srcDir = path.join(appDir, 'source/src');
      const capDir = path.join(appDir, 'capture');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(capDir, { recursive: true });

      const builtApp = gen(spec);
      for (const [fname, content] of Object.entries(builtApp.files)) {
        fs.writeFileSync(path.join(srcDir, fname), content, 'utf8');
      }
      fs.writeFileSync(path.join(capDir, 'index.html'), builtApp.indexHtml, 'utf8');

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sm-v7app-${spec.slug.slice(0, 10)}-`));
      const variantsOut = {};
      const saveVariant = (profile, asset, code, pairs, propMap = null) => {
        if (!pairs.length) return;
        const vDir = path.join(appDir, 'variants', profile);
        fs.mkdirSync(vDir, { recursive: true });
        fs.writeFileSync(path.join(vDir, asset), code, 'utf8');
        fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
        if (propMap && Object.keys(propMap).length) {
          fs.writeFileSync(path.join(vDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
        }
        variantsOut[profile] = {
          asset,
          bytes: code.length,
          pairs: pairs.length,
          prop_map_keys: propMap ? Object.keys(propMap).length : 0,
        };
        profileTotals[profile] = profileTotals[profile] || { apps: 0, pairs: 0, prop_keys: 0 };
        profileTotals[profile].apps += 1;
        profileTotals[profile].pairs += pairs.length;
        profileTotals[profile].prop_keys += propMap ? Object.keys(propMap).length : 0;
      };

      try {
        const { unminCode, unminMap } = await buildUnminBundle(srcDir, builtApp.entryFile, builtApp.isMultiModule, tmpDir);

        // 1. terser_mangle (also used as live browser bundle for Chromium screenshot!)
        let browserCode = unminCode;
        try {
          const asset = `${spec.slug}.terser.js`;
          const { code, map } = await compileTerserMangle(unminCode, unminMap, asset);
          browserCode = code;
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: spec.repo, profile: 'terser_mangle' });
          saveVariant('terser_mangle', asset, code, pairs);
        } catch (e) { errors.push(`${spec.repo}:terser_mangle:${e.message}`); }

        fs.writeFileSync(path.join(capDir, 'app.min.js'), browserCode, 'utf8');

        // 2. terser_mangle_props (WITH exact nameCache prop_map.json!)
        try {
          const asset = `${spec.slug}.terser-props.js`;
          const { code, map, propMap } = await compileTerserMangleProps(unminCode, unminMap, asset);
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: spec.repo, profile: 'terser_mangle_props' });
          saveVariant('terser_mangle_props', asset, code, pairs, propMap);
        } catch (e) { errors.push(`${spec.repo}:terser_mangle_props:${e.message}`); }

        // 3. closure_advanced (WITH exact --property_renaming_report prop_map.json!)
        try {
          const asset = `${spec.slug}.closure-adv.js`;
          const { code, map, propMap } = compileClosureAdvanced(unminCode, unminMap, asset, tmpDir);
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: spec.repo, profile: 'closure_advanced' });
          saveVariant('closure_advanced', asset, code, pairs, propMap);
        } catch (e) { errors.push(`${spec.repo}:closure_advanced:${e.message}`); }

        // 4. webpack5_mangle_exports (all multi-module ESM apps!)
        if (builtApp.isMultiModule) {
          try {
            const asset = `${spec.slug}.wp5-mangle.js`;
            const { code, map } = await compileWebpack5MangleExports(srcDir, builtApp.entryFile, asset, tmpDir);
            const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: spec.repo, profile: 'webpack5_mangle_exports' });
            saveVariant('webpack5_mangle_exports', asset, code, pairs);
          } catch (e) { errors.push(`${spec.repo}:webpack5:${e.message}`); }
        }

        // 5. js_confuser (30-app balanced subset across all 12 architectures!)
        if (jsConfuserSlugs.has(spec.slug)) {
          try {
            const asset = `${spec.slug}.js-confuser.js`;
            const { code, pairs } = await compileJsConfuser(unminCode, unminMap, asset, spec.repo);
            saveVariant('js_confuser', asset, code, pairs);
          } catch (e) { errors.push(`${spec.repo}:js_confuser:${e.message}`); }
        }

        // Render real Headless Chromium screenshot + rendered HTML + ref_dom!
        const { shotPath, shotBytes } = await renderAppInChrome(browser, appDir, capDir, builtApp.readySelector);

        const rec = {
          ok: true,
          repo: spec.repo,
          slug: spec.slug,
          arch: spec.arch,
          title: spec.title,
          is_multi_module: builtApp.isMultiModule,
          screenshot_path: shotPath,
          screenshot_bytes: shotBytes,
          variants: variantsOut,
        };
        fs.writeFileSync(receiptPath, JSON.stringify(rec, null, 2) + '\n', 'utf8');
        manifestApps.push(rec);

        const summ = Object.entries(variantsOut)
          .map(([k, v]) => `${k}:${v.pairs}${v.prop_map_keys ? `(p${v.prop_map_keys})` : ''}`)
          .join(' ');
        console.log(`[${idx + 1}/${selectedSpecs.length} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${spec.repo} (${spec.arch}) shot=${shotBytes}B -> ${summ}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } finally {
    await browser.close();
  }

  const manifest = {
    schema_version: 'sourcemedic.v7.domain-webapps.v1',
    elapsed_s: Math.round((Date.now() - t0) / 100) / 10,
    total_apps: manifestApps.length,
    screenshots_rendered: manifestApps.filter((a) => fs.existsSync(a.screenshot_path)).length,
    by_profile: profileTotals,
    error_count: errors.length,
    errors: errors.slice(0, 40),
    apps: manifestApps,
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'v7_webapps_manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log('\nV7 WEBAPPS BUILD COMPLETE:', JSON.stringify({
    total_apps: manifest.total_apps,
    screenshots_rendered: manifest.screenshots_rendered,
    by_profile: manifest.by_profile,
    error_count: manifest.error_count,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
