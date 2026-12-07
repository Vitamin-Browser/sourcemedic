#!/usr/bin/env node
/**
 * Compile self-contained modules from TRAIN-ONLY real-world OSS production web apps
 * (`.local/oss-wave-v{1,2,3,4}/apps/`) as non-escaping IIFE app bundles under:
 *   1. `terser_mangle_props` (WITH exact `prop_map.json` from Terser `nameCache`!)
 *   2. `closure_advanced`    (Google Closure Compiler `ADVANCED_OPTIMIZATIONS`)
 *
 * Strictly excludes ALL dev repos, sealed heldout repos, and Wide Bench apps.
 * Because these are real production web-app modules wrapped as standalone browser IIFEs
 * (instead of ESM library exports), internal state/model/controller objects do NOT escape,
 * giving massive real-world diversity of `renamable_properties` families!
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
const remappingMod = require('../node_modules/@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');
const closureJarMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureJarMod === 'string' ? closureJarMod : closureJarMod.default;

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

// STRICT ZERO-CONTAMINATION BLOCKLIST (Sealed Heldout + ALL Dev Repos)
const FORBIDDEN_APPS = new Set([
  'docmost__docmost', 'yqnn__svg-path-editor',
  'ajaxy__telegram-tt', 'chartdb__chartdb', 'gramps-project__gramps-web',
  'immerjs__immer', 'lemmynet__lemmy-ui', 'lissy93__dashy', 'louislam__uptime-kuma',
  'nerimity__nerimity-web', 'nolanlawson__pinafore',
  'opensheetmusicdisplay__opensheetmusicdisplay', 'photoview__photoview',
  'redocly__redoc', 'wealthfolio__wealthfolio',
]);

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

function stripSmComment(code) { return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim(); }
function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), { loader: 'tsx', jsx: 'preserve', target: 'esnext' }).code.trim();
    if (out) { babelParse(out, PURE_JS_PARSE_OPTS); return out; }
  } catch { /* ignore */ }
  return null;
}

function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  for (const k of (VISITOR_KEYS[node.type] || [])) {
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
    } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const d = node.declarations[0];
      if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
        if (node.start != null && node.end != null) {
          out.push({
            name: d.id.name, start: node.start, end: node.end,
            line: node.loc?.start?.line || 1, startCol: node.loc?.start?.column || 0,
            endLine: node.loc?.end?.line || 1, endCol: node.loc?.end?.column || 0,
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
    const rawPath = String(sources[i] || `src/file_${i}.js`).replace(/^(\.\.\/)+/, '');
    if (rawPath.includes('node_modules')) continue;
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

function extractPairsFromMap({ code, map, assetName, repo, profile }) {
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
        const fns = byFile.get(seg[1]);
        if (!fns) continue;
        const srcLine = seg[2] + 1;
        for (const sf of fns) {
          if (srcLine >= sf.startLine && srcLine <= sf.endLine) {
            const k = `${seg[1]}:${sf.name}:${sf.startLine}`;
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
      split: 'train', repo, profile, is_obfuscated: false,
      source: sf.code, authoredPath: sf.path, authored_path: sf.path,
      suggestedName: sf.name, suggested_name: sf.name, unit_kind: 'function',
      compiled: [{ asset: assetName, name: cf.name, start: cf.start, end: cf.end, code: cf.code }],
    });
  }
  return pairs;
}

function walkSourceFiles(dir, out = []) {
  if (out.length > 400) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist' || e.name === 'build' || e.name === '__tests__' || e.name === 'test' || e.name === 'tests') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkSourceFiles(full, out);
    else if (/\.(ts|js|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts') && !/\.(test|spec|stories)\./.test(e.name)) {
      try {
        const sz = fs.statSync(full).size;
        if (sz >= 2500 && sz <= 45000) out.push(full);
      } catch { /* ignore */ }
    }
  }
  return out;
}

function scoreModuleForInternalProps(code) {
  // Prefer modules with rich internal object literals, `this.prop` access, and multiple functions
  const fnCount = (code.match(/\bfunction\s+[A-Za-z_$]\w*\s*\(/g) || []).length;
  const objLitProps = (code.match(/\{[^{}]{10,300}\b[a-z][A-Za-z0-9]{3,}\s*:/g) || []).length;
  const dotProps = (code.match(/\.[a-z][A-Za-z0-9]{3,}\b/g) || []).length;
  if (fnCount < 3 || objLitProps < 2) return 0;
  return fnCount * 3 + objLitProps * 5 + Math.min(40, dotProps);
}

/**
 * Turn an authored ESM/TS module into a standalone non-escaping script bundle:
 * strips `export` keywords and anchors top-level functions via simple non-escaping calls
 * so internal state/object literals are kept alive AND non-escaping (100% safe to mangle!).
 */
function toStandaloneScript(unminCode) {
  let code = String(unminCode || '');
  code = code.replace(/^\s*import\s+[^;]+;\s*$/gm, '');
  code = code.replace(/\bexport\s+default\s+/g, 'const __defaultExport = ');
  code = code.replace(/\bexport\s+\{[^}]*\}\s*;?/g, '');
  code = code.replace(/\bexport\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/g, '');
  const fns = collectNamedFunctions(code).slice(0, 20);
  if (fns.length < 3) return null;
  // Anchor functions inside an init listener without escaping internal objects
  const calls = fns.map((f, i) => `if (globalThis.__sm_run === ${i}) ${f.name}();`).join('\n');
  return `(function() {\n${code}\n${calls}\n})();\n`;
}

async function main() {
  const outRoot = path.resolve(REPO_ROOT, '.local/sourcemedic-oss-webapps-props-v5');
  fs.mkdirSync(outRoot, { recursive: true });

  const waveDirs = ['oss-wave-v1', 'oss-wave-v2', 'oss-wave-v3', 'oss-wave-v4'];
  const appDirs = [];
  const seenApps = new Set();
  for (const w of waveDirs) {
    const d = path.join(REPO_ROOT, '.local', w, 'apps');
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d).sort()) {
      if (FORBIDDEN_APPS.has(name) || seenApps.has(name)) continue;
      const srcDir = path.join(d, name, 'source');
      if (fs.existsSync(srcDir)) {
        seenApps.add(name);
        appDirs.push({ repo: name, srcDir });
      }
    }
  }

  console.log(`Scanning ${appDirs.length} train-only real OSS web apps for rich property-bearing modules...`);
  const itemsOut = [];
  let totalTerserPairs = 0, totalTerserProps = 0, totalClosurePairs = 0;

  for (const app of appDirs) {
    const files = walkSourceFiles(app.srcDir);
    const scored = [];
    for (const f of files) {
      let raw;
      try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const sc = scoreModuleForInternalProps(raw);
      if (sc >= 20) scored.push({ file: f, score: sc });
    }
    scored.sort((a, b) => b.score - a.score);
    const picks = scored.slice(0, 4);
    if (!picks.length) continue;

    for (let pi = 0; pi < picks.length; pi++) {
      const f = picks[pi].file;
      const rel = path.relative(app.srcDir, f);
      const slug = `webapp__${app.repo}__m${pi}`;
      const itemDir = path.join(outRoot, slug);
      const receiptPath = path.join(itemDir, 'receipt.json');
      if (fs.existsSync(receiptPath)) {
        try {
          const prev = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
          if (prev.ok) { itemsOut.push(prev); continue; }
        } catch { /* rebuild */ }
      }
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-webapp-prop-'));
      try {
        const unminOut = path.join(tmpDir, 'bundle.unmin.js');
        await esbuild.build({
          entryPoints: [f], bundle: true, minify: false, sourcemap: 'external', sourcesContent: true,
          format: 'esm', target: 'es2020',
          plugins: [{
            name: 'ext-all',
            setup(build) {
              build.onResolve({ filter: /^[^./]/ }, (args) => args.kind === 'entry-point' ? null : { path: args.path, external: true });
            },
          }],
          outfile: unminOut, logLevel: 'silent',
        });
        const unminCode = stripSmComment(fs.readFileSync(unminOut, 'utf8'));
        const unminMap = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
        if (unminCode.length < 2000 || unminCode.length > 90_000) continue;
        const scriptCode = toStandaloneScript(unminCode);
        if (!scriptCode) continue;

        // Shift unminMap by +1 line for the `(function() {\n` wrapper
        const shiftedMap = { ...unminMap, file: 'bundle.unmin.js', mappings: ';' + (unminMap.mappings || '') };
        const variants = {};

        // 1. terser_mangle_props WITH exact nameCache prop_map.json
        try {
          const asset = `${slug}.terser-props.js`;
          const nameCache = {};
          const tRes = await terserMinify({ 'bundle.unmin.js': scriptCode }, {
            module: false,
            nameCache,
            compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
            mangle: { toplevel: false, properties: { regex: /^[a-z][A-Za-z0-9_]{2,}$/, reserved: RESERVED_PROPS } },
            format: { comments: false },
            sourceMap: { content: shiftedMap, includeSources: true, filename: asset },
          });
          const code = stripSmComment(tRes.code || '');
          const map = JSON.parse(tRes.map);
          if (!map.sourcesContent || map.sourcesContent.some(x => typeof x !== 'string')) {
            const lk = new Map();
            (shiftedMap.sources || []).forEach((s, i) => lk.set(s, shiftedMap.sourcesContent?.[i]));
            map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
          }
          const propMap = {};
          for (const [origRaw, mangled] of Object.entries(nameCache?.props?.props || {})) {
            const orig = origRaw.startsWith('$') ? origRaw.slice(1) : origRaw;
            if (typeof mangled === 'string' && mangled && orig && mangled !== orig && !propMap[mangled]) propMap[mangled] = orig;
          }
          const pairs = extractPairsFromMap({ code, map, assetName: asset, repo: app.repo, profile: 'terser_mangle_props' });
          if (pairs.length >= 2 && Object.keys(propMap).length >= 3) {
            const vDir = path.join(itemDir, 'variants', 'terser_mangle_props');
            fs.mkdirSync(vDir, { recursive: true });
            fs.writeFileSync(path.join(vDir, asset), code, 'utf8');
            fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
            fs.writeFileSync(path.join(vDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
            variants.terser_mangle_props = { asset, bytes: code.length, pairs: pairs.length, prop_map_keys: Object.keys(propMap).length };
            totalTerserPairs += pairs.length;
            totalTerserProps += Object.keys(propMap).length;
          }
        } catch { /* ignore */ }

        // 2. closure_advanced
        try {
          const asset = `${slug}.closure-advanced.js`;
          const inFile = path.join(tmpDir, 'cc_in.js');
          const outFile = path.join(tmpDir, 'cc_out.js');
          const mapFile = `${outFile}.map`;
          fs.writeFileSync(inFile, scriptCode, 'utf8');
          execFileSync('java', [
            '-Xmx768m', '-jar', CLOSURE_JAR,
            '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
            '--language_in', 'ECMASCRIPT_NEXT', '--language_out', 'ECMASCRIPT_2020',
            '--warning_level', 'QUIET', '--jscomp_off=*', '--rewrite_polyfills=false',
            '--js', inFile, '--js_output_file', outFile, '--create_source_map', mapFile,
          ], { stdio: 'pipe', timeout: 30_000 });
          const code = stripSmComment(fs.readFileSync(outFile, 'utf8'));
          const rawMap = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
          rawMap.sources = ['bundle.unmin.js'];
          const composed = remapping([rawMap, shiftedMap], () => null);
          const pairs = extractPairsFromMap({ code, map: composed, assetName: asset, repo: app.repo, profile: 'closure_advanced' });
          if (pairs.length >= 2) {
            const vDir = path.join(itemDir, 'variants', 'closure_advanced');
            fs.mkdirSync(vDir, { recursive: true });
            fs.writeFileSync(path.join(vDir, asset), code, 'utf8');
            fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8');
            variants.closure_advanced = { asset, bytes: code.length, pairs: pairs.length, prop_map_keys: 0 };
            totalClosurePairs += pairs.length;
          }
        } catch { /* ignore */ }

        if (Object.keys(variants).length) {
          const rec = { ok: true, slug, repo: app.repo, rel, variants };
          fs.writeFileSync(receiptPath, JSON.stringify(rec, null, 2) + '\n', 'utf8');
          itemsOut.push(rec);
        }
      } catch { /* ignore */ } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

  const manifest = {
    ok_packages: itemsOut.length,
    total_terser_pairs: totalTerserPairs,
    total_terser_props: totalTerserProps,
    total_closure_pairs: totalClosurePairs,
    items: itemsOut,
  };
  fs.writeFileSync(path.join(outRoot, 'hard_v5_manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log('WEBAPPS PROPS DONE:', JSON.stringify({
    ok_modules: itemsOut.length,
    unique_repos: new Set(itemsOut.map(x => x.repo)).size,
    total_terser_pairs: totalTerserPairs,
    total_terser_props: totalTerserProps,
    total_closure_pairs: totalClosurePairs,
  }, null, 2));
}

main().catch(err => { console.error(err); process.exit(1); });
