#!/usr/bin/env node
/**
 * Build Real Webpack 5 (`mangleExports: 'size'`, `concatenateModules: false`) + Unseen Property Dev Corpus.
 *
 * 1. Train Webpack 5 corpus (`.local/sourcemedic-v2-webpack-corpus/train/`):
 *    - Multi-file apps from `.local/sourcemedic-v2-web-apps-v2/` (preserving live screenshots, HTML, DOM triggers)
 *      rewritten to namespace imports (`import * as logic from './logic'`) so Webpack 5 mangles every cross-module
 *      export key (`n.d(t, { A: () => ... })` + `o.A(...)`) while keeping authored `logic.fnName(...)` 100% `proven`!
 *    - Plus a double-mangled profile (`webpack_mangle_props`: Webpack 5 `mangleExports` + Terser internal prop mangling)
 *      on a subset of train apps.
 *    - Plus multi-file ESM packages from `.local/sourcemedic-v2-fresh-oss/` (strictly train-only).
 *
 * 2. Unseen Dev Property + Webpack Corpus (`.local/sourcemedic-v2-webpack-corpus/dev/`):
 *    - 6 brand-new unseen multi-module apps (completely disjoint domains from train; zero heldout overlap)
 *      containing BOTH internal safe objects (renamable by `value_flow.mjs`) AND escaped wire/DOM objects
 *      (`JSON.stringify`, `window.__export`, DOM properties — pinned by `value_flow.mjs`), compiled across:
 *        * `webpack_mangle_exports`
 *        * `terser_mangle_props`
 *        * `closure_advanced`
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const hardReq = createRequire(new URL('../../.local/hard-compilers/package.json', import.meta.url));

const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../node_modules/terser');
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const traverseMod = require('../../service/node_modules/@babel/traverse');
const generateMod = require('../../service/node_modules/@babel/generator');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

const webpack = hardReq('webpack');
const closureJarMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureJarMod === 'string' ? closureJarMod : closureJarMod.default;

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const WEB_APPS_V2 = path.join(REPO_ROOT, '.local/sourcemedic-v2-web-apps-v2');
const OUT_ROOT = path.join(REPO_ROOT, '.local/sourcemedic-v2-webpack-corpus');

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: ['jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait', 'decorators-legacy'],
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
  // Keep Webpack runtime properties intact when combining with Terser prop mangling
  'd', 'o', 'r', 'm', 'c', 'n', 's', 'p', 'e', 'f', 'l', 'i',
  // Keep intentional wire/exported fields intact in dev apps
  'wireStatus', 'apiVersion', 'exportedAt', 'summaryText', '__export',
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
  } catch { /* ignore */ }
  return null;
}

function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  for (const k of VISITOR_KEYS[node.type] || []) {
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
        endLine: node.loc?.end?.line || 1, endCol: node.loc?.end?.column ?? 1e9,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const d = node.declarations[0];
      if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
        out.push({
          name: d.id.name, start: node.start, end: node.end,
          line: node.loc?.start?.line || 1, startCol: node.loc?.start?.column || 0,
          endLine: node.loc?.end?.line || 1, endCol: node.loc?.end?.column ?? 1e9,
          code: code.slice(node.start, node.end),
        });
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
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/^\.\//, '')
      .replace(/^(\.\.\/)+/, '');
    if (rawPath.includes('webpack/bootstrap') || rawPath.includes('node_modules')) continue;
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
      if (node.type === 'FunctionDeclaration' && node.id?.name) name = node.id.name;
      else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
        const d = node.declarations[0];
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) name = d.id.name;
      }
      if (!name || name.length < 2 || node.start == null || node.end == null) return;
      const rawCode = txt.slice(node.start, node.end);
      if (rawCode.length < 25 || rawCode.length > 9000) return;
      const cleanJs = stripTsToJs(rawCode);
      if (!cleanJs) return;
      fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath });
    });
    if (fns.length) byFile.set(i, fns);
  }
  return byFile;
}

function extractPairsFromMap({ code, map, assetName, repo, profile, split }) {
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
      split,
      repo,
      profile,
      is_obfuscated: false,
      source: sf.code,
      authoredPath: sf.path,
      suggestedName: sf.name,
      compiled: [{ asset: assetName, start: cf.start, end: cf.end, primary: true }],
    });
  }
  return pairs;
}

/**
 * Convert named relative imports `import { foo, bar } from './logic'` into namespace imports
 * `import * as logicMod from './logic'` and rewrite references `foo(...)` -> `logicMod.foo(...)`.
 * This keeps semantics identical while making Webpack 5's mangled export member accesses (`o.A(...)`)
 * match authored `logicMod.foo(...)` 1-to-1 as `prop_proposals: { A: "foo" }`!
 */
function rewriteToNamespaceImports(jsCode) {
  let ast;
  try { ast = babelParse(jsCode, PURE_JS_PARSE_OPTS); } catch { return jsCode; }
  const rewrites = new Map(); // localName -> { ns, imported }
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
  return generate(ast, { retainLines: false, compact: false }).code;
}

async function runWebpack(entryFile, outDir, outFilename) {
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: path.dirname(entryFile),
      entry: './' + path.basename(entryFile),
      output: {
        path: outDir,
        filename: outFilename,
        iife: true,
      },
      devtool: 'source-map',
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: true,
        sideEffects: false,
      },
      module: {
        rules: [{ test: /\.m?js$/, resolve: { fullySpecified: false } }],
      },
      resolve: { extensions: ['.js', '.mjs'] },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) {
        return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack_error'));
      }
      const codePath = path.join(outDir, outFilename);
      const mapPath = codePath + '.map';
      if (!fs.existsSync(codePath) || !fs.existsSync(mapPath)) {
        return reject(new Error('webpack_missing_output'));
      }
      const code = stripSmComment(fs.readFileSync(codePath, 'utf8'));
      const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
      resolve({ code, map });
    });
  });
}

async function compileTerserMangleProps(code, innerMap, assetName) {
  const res = await terserMinify({ [assetName]: code }, {
    compress: { passes: 2, unsafe: false, toplevel: false },
    mangle: {
      toplevel: false,
      properties: {
        reserved: RESERVED_PROPS,
        keep_quoted: true,
      },
    },
    sourceMap: { filename: assetName },
  });
  const outCode = stripSmComment(res.code || '');
  const terserMap = typeof res.map === 'string' ? JSON.parse(res.map) : res.map;
  const composed = remapping(terserMap, (_file, ctx) => (ctx.depth === 1 ? innerMap : null));
  return { code: outCode, map: composed };
}

function compileClosureAdvanced(entryJsFiles, workDir, outFile) {
  const bundled = path.join(workDir, 'closure_in.js');
  const esRes = esbuild.buildSync({
    entryPoints: [entryJsFiles[0]],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    sourcemap: true,
    outfile: bundled,
    write: true,
  });
  if (esRes.errors?.length) throw new Error('esbuild_for_closure_failed');
  const mapOut = outFile + '.map';
  execFileSync('java', [
    '-Xmx1024m', '-jar', CLOSURE_JAR,
    '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
    '--language_in', 'ECMASCRIPT_2020',
    '--language_out', 'ECMASCRIPT_2020',
    '--warning_level', 'QUIET',
    '--js', bundled,
    '--js_output_file', outFile,
    '--create_source_map', mapOut,
    '--source_map_include_content',
  ], { timeout: 60000, stdio: 'pipe' });
  const rawCode = stripSmComment(fs.readFileSync(outFile, 'utf8'));
  const closureMap = JSON.parse(fs.readFileSync(mapOut, 'utf8'));
  const esMap = JSON.parse(fs.readFileSync(bundled + '.map', 'utf8'));
  const composed = remapping(closureMap, (file, ctx) => (ctx.depth === 1 && String(file || '').includes('closure_in.js') ? esMap : null));
  return { code: rawCode, map: composed };
}

/** 6 brand-new unseen multi-module dev apps with BOTH safe internal properties AND escaped wire/DOM properties. */
function getUnseenDevApps() {
  const specs = [
    {
      slug: 'dev-flight-dispatch',
      domain: 'Flight Dispatch Weight & Balance',
      ns: 'flight',
      recType: 'RunwayLeg',
      fields: ['runwayCode', 'fuelBurnKg', 'payloadKg', 'headwindKt', 'climbFactor'],
      fn1: 'computeFuelReserve',
      fn2: 'rankDispatchLegs',
      fn3: 'formatDispatchRow',
      fn4: 'buildDispatchTelemetry',
      title: 'Flight Dispatch Console',
      btn: 'Recalculate Fuel Plan',
      rows: [
        '{ runwayCode: "RWY-27L", fuelBurnKg: 1420, payloadKg: 8200, headwindKt: 14, climbFactor: 1.12 }',
        '{ runwayCode: "RWY-09R", fuelBurnKg: 1180, payloadKg: 6400, headwindKt: 6, climbFactor: 1.05 }',
        '{ runwayCode: "RWY-34C", fuelBurnKg: 1690, payloadKg: 9100, headwindKt: 22, climbFactor: 1.18 }',
      ],
    },
    {
      slug: 'dev-microgrid-inverter',
      domain: 'Microgrid Solar Inverter Balancer',
      ns: 'grid',
      recType: 'InverterBus',
      fields: ['busLabel', 'solarKw', 'batterySoc', 'gridDemandKw', 'efficiencyRatio'],
      fn1: 'computeNetSurplus',
      fn2: 'rankInverterBuses',
      fn3: 'formatInverterRow',
      fn4: 'buildGridTelemetry',
      title: 'Microgrid Inverter Monitor',
      btn: 'Rebalance Inverters',
      rows: [
        '{ busLabel: "BUS-NORTH", solarKw: 480, batterySoc: 82, gridDemandKw: 390, efficiencyRatio: 0.94 }',
        '{ busLabel: "BUS-EAST", solarKw: 310, batterySoc: 61, gridDemandKw: 360, efficiencyRatio: 0.91 }',
        '{ busLabel: "BUS-SOUTH", solarKw: 540, batterySoc: 76, gridDemandKw: 420, efficiencyRatio: 0.96 }',
      ],
    },
    {
      slug: 'dev-warehouse-slotting',
      domain: 'Warehouse Pick-Aisle Velocity Slotter',
      ns: 'slot',
      recType: 'AisleBin',
      fields: ['binCode', 'dailyPicks', 'caseWeightKg', 'travelMeters', 'replenishRate'],
      fn1: 'computePickCost',
      fn2: 'rankAisleBins',
      fn3: 'formatSlotSummary',
      fn4: 'buildSlottingReport',
      title: 'Warehouse Slotting Optimizer',
      btn: 'Optimize Pick Aisles',
      rows: [
        '{ binCode: "A-104", dailyPicks: 320, caseWeightKg: 11, travelMeters: 18, replenishRate: 0.85 }',
        '{ binCode: "B-219", dailyPicks: 145, caseWeightKg: 24, travelMeters: 42, replenishRate: 0.62 }',
        '{ binCode: "C-088", dailyPicks: 410, caseWeightKg: 7, travelMeters: 12, replenishRate: 0.92 }',
      ],
    },
    {
      slug: 'dev-podcast-chapters',
      domain: 'Podcast Chapter Waveform Studio',
      ns: 'audio',
      recType: 'ChapterCue',
      fields: ['chapterSlug', 'durationSec', 'loudnessLufs', 'silenceGaps', 'bitrateKbps'],
      fn1: 'computeChapterScore',
      fn2: 'sortChapterCues',
      fn3: 'formatChapterLine',
      fn4: 'buildEpisodeManifest',
      title: 'Podcast Chapter Studio',
      btn: 'Normalize Chapters',
      rows: [
        '{ chapterSlug: "intro-hook", durationSec: 94, loudnessLufs: 16, silenceGaps: 3, bitrateKbps: 192 }',
        '{ chapterSlug: "deep-dive", durationSec: 840, loudnessLufs: 14, silenceGaps: 11, bitrateKbps: 256 }',
        '{ chapterSlug: "listener-qa", durationSec: 420, loudnessLufs: 15, silenceGaps: 6, bitrateKbps: 192 }',
      ],
    },
    {
      slug: 'dev-spectroscopy-peaks',
      domain: 'Spectroscopy Absorbance Peak Integrator',
      ns: 'spec',
      recType: 'SpectralBand',
      fields: ['bandName', 'wavelengthNm', 'peakArea', 'baselineDrift', 'snrRatio'],
      fn1: 'computeCorrectedArea',
      fn2: 'rankSpectralBands',
      fn3: 'formatBandReadout',
      fn4: 'buildSpectrumExport',
      title: 'Spectroscopy Peak Analyzer',
      btn: 'Integrate Peaks',
      rows: [
        '{ bandName: "UV-A1", wavelengthNm: 340, peakArea: 1280, baselineDrift: 42, snrRatio: 18.4 }',
        '{ bandName: "VIS-B2", wavelengthNm: 520, peakArea: 2140, baselineDrift: 65, snrRatio: 24.1 }',
        '{ bandName: "NIR-C3", wavelengthNm: 810, peakArea: 910, baselineDrift: 28, snrRatio: 14.7 }',
      ],
    },
    {
      slug: 'dev-marina-berths',
      domain: 'Marina Berth Tide & Shore Power Scheduler',
      ns: 'marina',
      recType: 'BerthSlot',
      fields: ['slipName', 'vesselFeet', 'draftMeters', 'shoreAmps', 'tideMargin'],
      fn1: 'computeBerthClearance',
      fn2: 'rankBerthSlots',
      fn3: 'formatBerthCard',
      fn4: 'buildHarborWirePayload',
      title: 'Marina Berth Scheduler',
      btn: 'Assign Harbor Slips',
      rows: [
        '{ slipName: "PIER-A4", vesselFeet: 44, draftMeters: 2.1, shoreAmps: 50, tideMargin: 1.4 }',
        '{ slipName: "PIER-B9", vesselFeet: 58, draftMeters: 2.8, shoreAmps: 100, tideMargin: 1.9 }',
        '{ slipName: "PIER-C2", vesselFeet: 32, draftMeters: 1.5, shoreAmps: 30, tideMargin: 1.1 }',
      ],
    },
  ];

  return specs.map((s) => {
    const [f0, f1, f2, f3, f4] = s.fields;
    const typesTs = `export interface ${s.recType} {\n  ${f0}: string;\n  ${f1}: number;\n  ${f2}: number;\n  ${f3}: number;\n  ${f4}: number;\n}\n`;
    const engineJs = `export function ${s.fn1}(entry, marginScale) {
  const adjusted = entry.${f1} * entry.${f4} + entry.${f2} * 0.25;
  const penalty = entry.${f3} * marginScale;
  return Math.round((adjusted - penalty) * 100) / 100;
}

export function ${s.fn2}(entries, marginScale) {
  const scored = [];
  for (let idx = 0; idx < entries.length; idx++) {
    const item = entries[idx];
    const score = ${s.fn1}(item, marginScale);
    scored.push({ ${f0}: item.${f0}, ${f1}: item.${f1}, ${f2}: item.${f2}, ${f3}: item.${f3}, ${f4}: item.${f4}, computedScore: score });
  }
  scored.sort((left, right) => right.computedScore - left.computedScore);
  return scored;
}

export function ${s.fn4}(rankedEntries) {
  let totalScore = 0;
  for (let idx = 0; idx < rankedEntries.length; idx++) {
    totalScore += rankedEntries[idx].computedScore;
  }
  // Intentional wire payload that escapes via JSON.stringify -> keys must NOT be renamed!
  const wirePayload = {
    wireStatus: rankedEntries.length > 0 ? "ready" : "empty",
    apiVersion: 2,
    summaryText: rankedEntries[0] ? rankedEntries[0].${f0} + ":" + String(Math.round(totalScore)) : "none",
  };
  return JSON.stringify(wirePayload);
}
`;
    const renderJs = `export function ${s.fn3}(entry, rankIndex) {
  const label = "#" + String(rankIndex + 1) + " " + entry.${f0};
  const metric = String(entry.computedScore) + " (" + String(entry.${f1}) + "/" + String(entry.${f2}) + ")";
  return label + " -> " + metric;
}

export function renderSummaryList(container, rankedEntries) {
  if (!container) return 0;
  const lines = [];
  for (let idx = 0; idx < rankedEntries.length; idx++) {
    lines.push(${s.fn3}(rankedEntries[idx], idx));
  }
  container.textContent = lines.join(" | ");
  return lines.length;
}
`;
    const mainJs = `import * as engineMod from "./engine.js";
import * as renderMod from "./render.js";

const initialRecords = [
  ${s.rows.join(',\n  ')}
];

function refreshConsoleState(marginScale) {
  const ranked = engineMod.${s.fn2}(initialRecords, marginScale);
  const host = typeof document !== "undefined" ? document.getElementById("summary-list") : null;
  const count = renderMod.renderSummaryList(host, ranked);
  const wire = engineMod.${s.fn4}(ranked);
  if (typeof window !== "undefined") {
    window.__export = wire;
  }
  return count;
}

function handleActionClick() {
  return refreshConsoleState(1.15);
}

function bootApp() {
  if (typeof document !== "undefined") {
    const btn = document.getElementById("action-btn");
    if (btn) btn.addEventListener("click", handleActionClick);
  }
  return refreshConsoleState(1.0);
}

bootApp();
`;
    const html = `<!doctype html><html><head><title>${s.title}</title></head><body><h1>${s.title}</h1><button id="action-btn">${s.btn}</button><div id="summary-list"></div></body></html>`;
    return { slug: s.slug, repo: s.slug, files: { 'types.ts': typesTs, 'engine.js': engineJs, 'render.js': renderJs, 'main.js': mainJs }, html };
  });
}

async function buildTrainWebpackApp(appDir, slug, outBase, includePropMangle) {
  const srcDir = path.join(appDir, 'source', 'src');
  if (!fs.existsSync(srcDir)) return null;
  const tsFiles = fs.readdirSync(srcDir).filter((f) => /\.(ts|tsx|js|jsx)$/.test(f) && f !== 'types.ts');
  if (!tsFiles.includes('main.ts') && !tsFiles.includes('main.js')) return null;

  const itemDir = path.join(outBase, slug);
  const stageDir = path.join(itemDir, 'stage_js');
  fs.mkdirSync(stageDir, { recursive: true });
  // Copy original TS source for `extract_authored_types`
  fs.cpSync(path.join(appDir, 'source'), path.join(itemDir, 'source'), { recursive: true });
  for (const aux of ['rendered.html', 'ref_dom.json', 'screenshot.png']) {
    const p = path.join(appDir, aux);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(itemDir, aux));
  }

  for (const f of tsFiles) {
    const raw = fs.readFileSync(path.join(srcDir, f), 'utf8');
    let js = esbuild.transformSync(raw, { loader: f.endsWith('x') ? 'tsx' : 'ts', jsx: 'preserve', target: 'esnext' }).code;
    // Strip `.ts` extensions in imports if any, and rewrite named imports -> namespace imports!
    js = js.replace(/from\s+["'](\.[^"']+)\.ts["']/g, 'from "$1.js"');
    js = rewriteToNamespaceImports(js);
    const outName = f.replace(/\.tsx?$/, '.js');
    fs.writeFileSync(path.join(stageDir, outName), js, 'utf8');
  }

  const entryFile = path.join(stageDir, 'main.js');
  const variants = {};

  // Profile 1: Real Webpack 5 `mangleExports: 'size'` + `concatenateModules: false`
  const wpDir = path.join(itemDir, 'variants', 'webpack_mangle_exports');
  fs.mkdirSync(wpDir, { recursive: true });
  const wpAsset = `${slug}.webpack-mangle.js`;
  const wp = await runWebpack(entryFile, wpDir, wpAsset);
  const wpPairs = extractPairsFromMap({ code: wp.code, map: wp.map, assetName: wpAsset, repo: slug, profile: 'webpack_mangle_exports', split: 'train' });
  fs.writeFileSync(path.join(wpDir, wpAsset), wp.code, 'utf8');
  fs.writeFileSync(path.join(wpDir, 'pairs.jsonl'), wpPairs.map((r) => JSON.stringify(r)).join('\n') + (wpPairs.length ? '\n' : ''), 'utf8');
  variants.webpack_mangle_exports = { asset: wpAsset, bytes: wp.code.length, pairs: wpPairs.length };

  // Profile 2: Double-mangled Webpack 5 + Terser `--mangle-props`
  if (includePropMangle) {
    const mpDir = path.join(itemDir, 'variants', 'webpack_mangle_props');
    fs.mkdirSync(mpDir, { recursive: true });
    const mpAsset = `${slug}.webpack-props.js`;
    const mp = await compileTerserMangleProps(wp.code, wp.map, mpAsset);
    const mpPairs = extractPairsFromMap({ code: mp.code, map: mp.map, assetName: mpAsset, repo: slug, profile: 'webpack_mangle_props', split: 'train' });
    fs.writeFileSync(path.join(mpDir, mpAsset), mp.code, 'utf8');
    fs.writeFileSync(path.join(mpDir, 'pairs.jsonl'), mpPairs.map((r) => JSON.stringify(r)).join('\n') + (mpPairs.length ? '\n' : ''), 'utf8');
    variants.webpack_mangle_props = { asset: mpAsset, bytes: mp.code.length, pairs: mpPairs.length };
  }

  return { slug, repo: slug, kind: 'train_webpack_app', split: 'train', has_screenshot: fs.existsSync(path.join(itemDir, 'screenshot.png')), variants };
}

async function buildDevApp(spec, outBase) {
  const itemDir = path.join(outBase, spec.slug);
  const srcDir = path.join(itemDir, 'source', 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  for (const [fn, content] of Object.entries(spec.files)) {
    fs.writeFileSync(path.join(srcDir, fn), content, 'utf8');
  }
  fs.writeFileSync(path.join(itemDir, 'rendered.html'), spec.html, 'utf8');

  const entryFile = path.join(srcDir, 'main.js');
  const variants = {};

  // 1) Webpack 5 `mangleExports`
  const wpDir = path.join(itemDir, 'variants', 'webpack_mangle_exports');
  fs.mkdirSync(wpDir, { recursive: true });
  const wpAsset = `${spec.slug}.webpack-mangle.js`;
  const wp = await runWebpack(entryFile, wpDir, wpAsset);
  const wpPairs = extractPairsFromMap({ code: wp.code, map: wp.map, assetName: wpAsset, repo: spec.repo, profile: 'webpack_mangle_exports', split: 'dev' });
  fs.writeFileSync(path.join(wpDir, wpAsset), wp.code, 'utf8');
  fs.writeFileSync(path.join(wpDir, 'pairs.jsonl'), wpPairs.map((r) => JSON.stringify(r)).join('\n') + (wpPairs.length ? '\n' : ''), 'utf8');
  variants.webpack_mangle_exports = { asset: wpAsset, bytes: wp.code.length, pairs: wpPairs.length };

  // 2) Terser `--mangle-props` (over esbuild bundle)
  const tpDir = path.join(itemDir, 'variants', 'terser_mangle_props');
  fs.mkdirSync(tpDir, { recursive: true });
  const tpAsset = `${spec.slug}.terser-props.js`;
  const esOut = path.join(tpDir, 'esbuild_tmp.js');
  esbuild.buildSync({ entryPoints: [entryFile], bundle: true, format: 'iife', target: 'es2020', sourcemap: true, outfile: esOut, write: true });
  const tp = await compileTerserMangleProps(stripSmComment(fs.readFileSync(esOut, 'utf8')), JSON.parse(fs.readFileSync(esOut + '.map', 'utf8')), tpAsset);
  const tpPairs = extractPairsFromMap({ code: tp.code, map: tp.map, assetName: tpAsset, repo: spec.repo, profile: 'terser_mangle_props', split: 'dev' });
  fs.writeFileSync(path.join(tpDir, tpAsset), tp.code, 'utf8');
  fs.writeFileSync(path.join(tpDir, 'pairs.jsonl'), tpPairs.map((r) => JSON.stringify(r)).join('\n') + (tpPairs.length ? '\n' : ''), 'utf8');
  variants.terser_mangle_props = { asset: tpAsset, bytes: tp.code.length, pairs: tpPairs.length };

  // 3) Closure `ADVANCED_OPTIMIZATIONS`
  const caDir = path.join(itemDir, 'variants', 'closure_advanced');
  fs.mkdirSync(caDir, { recursive: true });
  const caAsset = `${spec.slug}.closure-advanced.js`;
  const ca = compileClosureAdvanced([entryFile], caDir, path.join(caDir, caAsset));
  const caPairs = extractPairsFromMap({ code: ca.code, map: ca.map, assetName: caAsset, repo: spec.repo, profile: 'closure_advanced', split: 'dev' });
  fs.writeFileSync(path.join(caDir, caAsset), ca.code, 'utf8');
  fs.writeFileSync(path.join(caDir, 'pairs.jsonl'), caPairs.map((r) => JSON.stringify(r)).join('\n') + (caPairs.length ? '\n' : ''), 'utf8');
  variants.closure_advanced = { asset: caAsset, bytes: ca.code.length, pairs: caPairs.length };

  return { slug: spec.slug, repo: spec.repo, kind: 'dev_prop_webpack_app', split: 'dev', has_screenshot: false, variants };
}

async function main() {
  const trainBase = path.join(OUT_ROOT, 'train');
  const devBase = path.join(OUT_ROOT, 'dev');
  fs.mkdirSync(trainBase, { recursive: true });
  fs.mkdirSync(devBase, { recursive: true });

  const trainItems = [];
  const errors = [];
  const appDirs = fs.existsSync(WEB_APPS_V2)
    ? fs.readdirSync(WEB_APPS_V2).filter((d) => fs.statSync(path.join(WEB_APPS_V2, d)).isDirectory()).sort()
    : [];
  for (let i = 0; i < appDirs.length; i++) {
    const slug = appDirs[i];
    try {
      const rec = await buildTrainWebpackApp(path.join(WEB_APPS_V2, slug), slug, trainBase, i < 32);
      if (rec) trainItems.push(rec);
    } catch (err) {
      errors.push(`train/${slug}:${String(err?.message || err).slice(0, 120)}`);
    }
  }

  const devItems = [];
  for (const spec of getUnseenDevApps()) {
    try {
      devItems.push(await buildDevApp(spec, devBase));
    } catch (err) {
      errors.push(`dev/${spec.slug}:${String(err?.message || err).slice(0, 120)}`);
    }
  }

  const manifest = {
    schema_version: 'sourcemedic.v2.webpack-prop-corpus.v1',
    train_items: trainItems,
    dev_items: devItems,
    train_count: trainItems.length,
    dev_count: devItems.length,
    error_count: errors.length,
    errors: errors.slice(0, 30),
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({
    train_count: trainItems.length,
    train_wp_pairs: trainItems.reduce((s, x) => s + (x.variants.webpack_mangle_exports?.pairs || 0), 0),
    train_wp_props_pairs: trainItems.reduce((s, x) => s + (x.variants.webpack_mangle_props?.pairs || 0), 0),
    dev_count: devItems.length,
    dev_variants: devItems.map((d) => ({ slug: d.slug, v: d.variants })),
    error_count: errors.length,
    errors: errors.slice(-20),
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
