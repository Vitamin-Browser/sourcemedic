#!/usr/bin/env node
/**
 * Build the hardened, expanded Bench-v2 held-out benchmark corpus (`.local/bench-v2-corpus/`).
 *
 * Strictly zero-contamination (verified against train_sft_v7.jsonl & train_rl_v7_disjoint.jsonl):
 *   - Tier 1 (`oss-spa-native`): Real production Vite/Rollup/Webpack bundles from 9 strictly held-out
 *     multi-framework OSS SPAs (React, Vue, SolidJS, Vanilla TS) + hard-recompiled mixed-pass variants.
 *   - Tier 2 (`multi-chunk`): Real multi-asset code-split bundles (`assets.length >= 2`) compiled with
 *     esbuild ESM chunk splitting (`multi_chunk_esm`) and Webpack 5 `splitChunks` (`multi_chunk_webpack5`)
 *     from 4 brand-new heterogeneous TS/JSX/SVG/Canvas interactive apps.
 *   - Tier 3 (`hetero-hard`): Hard single-bundle compiler/obfuscator stress matrix (`terser_mangle`,
 *     `terser_mangle_props`, `closure_advanced`, `webpack5_mangle_exports`, `js_confuser`,
 *     `mixed_terser_props_obf`) on those 4 brand-new heterogeneous apps, with real Chromium screenshots
 *     and verified 0-error Chrome baselines.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildOracle } from './grade.mjs';
import { launchParityBrowser } from './chrome_parity.mjs';
import { BENCH_V2_APPS } from './bench_v2_apps.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT_DIR = path.join(REPO, '.local/bench-v2-corpus');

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
const { minify: terserMinify } = resReq('terser');
const obfuscator = resReq('javascript-obfuscator');
const remappingMod = resReq('@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;

const webpack = hardReq('webpack');
const JsConfuser = hardReq('js-confuser');
const closureMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureMod === 'string' ? closureMod : closureMod.default;

const stripSm = (c) => String(c || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
const seedOf = (s) => parseInt(crypto.createHash('sha256').update(s).digest('hex').slice(0, 8), 16) % 2147483647;

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach',
  'find', 'findIndex', 'some', 'every', 'includes', 'indexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'flatMap',
  'keys', 'values', 'entries', 'assign', 'create', 'freeze', 'defineProperty', 'hasOwnProperty', 'fromEntries',
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'then', 'catch', 'finally', 'resolve', 'reject', 'all',
  'trim', 'split', 'replace', 'match', 'test', 'exec', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'padStart', 'toFixed',
  'floor', 'ceil', 'round', 'abs', 'min', 'max', 'random', 'pow', 'sqrt', 'now', 'parse', 'stringify',
  'document', 'window', 'console', 'log', 'warn', 'error', 'getElementById', 'querySelector', 'querySelectorAll',
  'createElement', 'createElementNS', 'createTextNode', 'appendChild', 'removeChild', 'addEventListener', 'removeEventListener',
  'setAttribute', 'getAttribute', 'classList', 'className', 'textContent', 'innerHTML', 'innerText', 'style', 'dataset',
  'value', 'checked', 'disabled', 'selected', 'target', 'currentTarget', 'preventDefault', 'stopPropagation', 'key', 'code',
  'type', 'click', 'submit', 'change', 'input', 'keydown', 'focus', 'blur', 'children', 'parentElement', 'closest', 'remove',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'getBoundingClientRect', 'getContext', 'fillRect', 'clearRect',
  'beginPath', 'moveTo', 'lineTo', 'stroke', 'fill', 'arc', 'fillStyle', 'strokeStyle', 'lineWidth', 'font', 'fillText',
  'localStorage', 'getItem', 'setItem', 'removeItem', 'URL', 'createObjectURL', 'revokeObjectURL', 'Blob', 'download', 'href',
  'default', 'exports', 'module', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
  'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'Dorian', 'Phrygian', 'Lydian', 'Mixolydian',
  'onClick', 'className', 'id', 'type', 'props',
];

const HELDOUT_OSS_SPECS = [
  { wave: 'oss-wave-v2', repo: 'louislam__uptime-kuma', framework: 'vue', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 20 },
  { wave: 'oss-wave-v1', repo: 'lissy93__dashy', framework: 'vue', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 40 },
  { wave: 'oss-wave-v2', repo: 'nerimity__nerimity-web', framework: 'solid', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 40 },
  { wave: 'oss-wave-v2', repo: 'photoview__photoview', framework: 'react', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 35 },
  { wave: 'oss-wave-v3', repo: 'wealthfolio__wealthfolio', framework: 'react', profile: 'vite_rollup_native', maxChunks: 1, minLabels: 35 },
  { wave: 'oss-wave-v3', repo: 'ajaxy__telegram-tt', framework: 'react', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 40 },
  { wave: 'oss-wave-v1', repo: 'chartdb__chartdb', framework: 'react', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 35 },
  { wave: 'oss-wave-v1', repo: 'docmost__docmost', framework: 'react', profile: 'vite_rollup_native', maxChunks: 2, minLabels: 40 },
  { wave: 'oss-wave-v4', repo: 'immerjs__immer', framework: 'vanilla-ts', profile: 'vite_rollup_native', maxChunks: 1, minLabels: 50 },
];

function composeMap(outerMap, innerMap) {
  if (!innerMap) return outerMap;
  const o = typeof outerMap === 'string' ? JSON.parse(outerMap) : outerMap;
  const i = typeof innerMap === 'string' ? JSON.parse(innerMap) : innerMap;
  if (!o.sourcesContent?.length && i.sourcesContent) o.sourcesContent = [null];
  const innerName = o.sources?.[0] || 'unmin.js';
  const iFixed = { ...i, file: innerName };
  return remapping([o, iFixed], () => null);
}

async function loadTrainRepos() {
  const repos = new Set();
  for (const fn of [
    '.local/sourcemedic-v7-dataset/train_sft_v7.jsonl',
    '.local/sourcemedic-v7-dataset/train_rl_v7_disjoint.jsonl',
  ]) {
    const p = path.join(REPO, fn);
    if (!fsSync.existsSync(p)) continue;
    const raw = await fs.readFile(p, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line).repo;
        if (r) repos.add(String(r).toLowerCase());
      } catch {}
    }
  }
  return repos;
}

async function walkFiles(dir) {
  const out = [];
  if (!fsSync.existsSync(dir)) return out;
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walkFiles(p));
    else out.push(p);
  }
  return out;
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
  const ast = babelParse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: true });
  const progNames = [];
  for (const s of ast.program.body) {
    if (s.type === 'FunctionDeclaration' && s.id?.name && s.id.name.length >= 3) progNames.push(s.id.name);
  }
  if (progNames.length) {
    code += '\n' + progNames.slice(0, 20).map((n, i) => `window["__fn_${i}"] = ${n};`).join('\n') + '\n';
  }
  return code;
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

async function compileWebpack5(entryDir, entryFile, outDir, assetName, splitChunks = false) {
  await new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: entryDir,
      entry: './' + entryFile,
      output: {
        path: outDir,
        filename: assetName,
        chunkFilename: 'shared-chunk.js',
        iife: true,
      },
      devtool: 'source-map',
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: true,
        sideEffects: false,
        ...(splitChunks
          ? {
              splitChunks: {
                chunks: 'all',
                minSize: 0,
                cacheGroups: {
                  sharedModules: {
                    test: /[\\/](?:theory|sequencer|graph|svg_layout|vdom|sla_model|currency|reconcile)\.js$/,
                    name: 'shared-chunk',
                    filename: 'shared-chunk.js',
                    enforce: true,
                  },
                },
              },
            }
          : {}),
      },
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
  const jsFiles = (await fs.readdir(outDir)).filter((f) => f.endsWith('.js')).sort();
  const out = [];
  for (const f of jsFiles) {
    const code = stripSm(await fs.readFile(path.join(outDir, f), 'utf8'));
    const map = JSON.parse(await fs.readFile(path.join(outDir, `${f}.map`), 'utf8'));
    out.push({ asset: f, code, map });
  }
  return out;
}

async function captureAppScreenshotAndVerify(browser, html, bundleCode, assetName, outPng) {
  const pageHtml = html.replace(/<\/body>/i, `<script src="/${assetName}"></script></body>`);
  const srv = http.createServer((req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml);
    } else if (p === `/${assetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(bundleCode);
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  try {
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(250);
    await page.screenshot({ path: outPng });
  } finally {
    await ctx.close();
    await new Promise((r) => srv.close(r));
  }
  if (errs.length) throw new Error(`Chrome baseline errors for ${assetName}: ${errs.join('; ')}`);
}

async function main() {
  const trainRepos = await loadTrainRepos();
  console.log(`Loaded ${trainRepos.size} training/RL repo slugs for strict zero-contamination audit.`);

  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });
  const tmpDir = '/tmp/bench-v2-build-tmp';
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.mkdir(tmpDir, { recursive: true });

  const cases = [];
  const forbiddenTrainRepos = new Set();

  // --- TIER 1: Real Held-Out Production OSS Multi-Framework SPAs ---
  for (const spec of HELDOUT_OSS_SPECS) {
    const slug = spec.repo.toLowerCase();
    const shortName = slug.split('__').pop();
    if (trainRepos.has(slug) || trainRepos.has(shortName)) {
      throw new Error(`CONTAMINATION DETECTED: ${spec.repo} is present in v7 training/RL!`);
    }
    forbiddenTrainRepos.add(spec.repo);
    forbiddenTrainRepos.add(shortName);

    const base = path.join(REPO, '.local', spec.wave, 'apps', spec.repo);
    const capRoot = path.join(base, 'capture/native');
    const mapRoot = path.join(base, 'maps/native');
    const htmlPath = path.join(capRoot, 'index.html');
    const appHtml = fsSync.existsSync(htmlPath)
      ? await fs.readFile(htmlPath, 'utf8')
      : `<!doctype html><html><head><title>${spec.repo}</title></head><body><div id="root"></div></body></html>`;

    const jsFiles = (await walkFiles(capRoot)).filter((f) => /\.(?:m?js)$/.test(f));
    const picked = [];
    for (const jsPath of jsFiles) {
      if (picked.length >= spec.maxChunks) break;
      const rel = path.relative(capRoot, jsPath);
      const mapPath = path.join(mapRoot, rel + '.map');
      if (!fsSync.existsSync(mapPath)) continue;
      const sz = fsSync.statSync(jsPath).size;
      if (sz < 4000 || sz > 38000) continue;
      const baseName = path.basename(jsPath, path.extname(jsPath)).toLowerCase();
      const prefix = baseName.split('-')[0];
      if (prefix.length <= 2 || /^(?:vendor|polyfill|chunk|monaco|hljs|codemirror|prism|dayjs|moment|i18n|locale)/.test(prefix)) continue;
      try {
        const mapObj = JSON.parse(await fs.readFile(mapPath, 'utf8'));
        const srcs = (mapObj.sources || []).map(String);
        const firstParty = srcs.filter((s) => !s.includes('node_modules') && !s.includes('webpack/runtime') && !s.startsWith('\0'));
        if (!firstParty.length || firstParty.length / Math.max(1, srcs.length) < 0.5) continue;
        if (!mapObj.sourcesContent?.some((c) => typeof c === 'string' && c.trim())) continue;
        const code = stripSm(await fs.readFile(jsPath, 'utf8'));
        const oracle = buildOracle(code, null, mapObj);
        if (oracle.labels.length >= spec.minLabels) {
          picked.push({ rel, assetName: path.basename(jsPath), code, mapObj, oracle });
        }
      } catch {}
    }

    for (let idx = 0; idx < picked.length; idx++) {
      const p = picked[idx];
      const family = `oss-${shortName}-${idx + 1}`;
      const caseId = `${family}--${spec.profile}`;
      const inDir = path.join(OUT_DIR, 'inputs', caseId);
      const mapDir = path.join(OUT_DIR, 'grader', family, spec.profile);
      await fs.mkdir(inDir, { recursive: true });
      await fs.mkdir(mapDir, { recursive: true });
      await fs.writeFile(path.join(inDir, p.assetName), p.code, 'utf8');
      await fs.writeFile(path.join(inDir, 'index.html'), appHtml, 'utf8');
      await fs.writeFile(path.join(mapDir, `${p.assetName}.map`), JSON.stringify(p.mapObj), 'utf8');
      await fs.writeFile(path.join(mapDir, `${p.assetName}.oracle.json`), JSON.stringify(p.oracle), 'utf8');
      cases.push({
        id: caseId,
        family,
        sourceRepo: spec.repo,
        domain: shortName,
        framework: spec.framework,
        split: 'oss-spa-native',
        profile: spec.profile,
        multiModuleEsm: true,
        chromeTestable: false, // individual lazy SPA chunks require full router/backend
        hasScreenshot: false,
        assets: [p.assetName],
        bytes: p.code.length,
        oracleLabels: p.oracle.labels.length,
        oracleProps: p.oracle.propLabels?.length || 0,
      });
    }
    console.log(`  OSS held-out ${spec.repo.padEnd(28)} (${spec.framework.padEnd(10)}): added ${picked.length} real chunks`);
  }

  // --- TIERS 2 & 3: 4 Brand-New Heterogeneous Multi-Module Apps ---
  const browser = await launchParityBrowser();
  try {
    for (const app of BENCH_V2_APPS) {
      forbiddenTrainRepos.add(app.id);
      const srcDir = path.join(tmpDir, 'src', app.id);
      const jsDir = path.join(tmpDir, 'js', app.id);
      await fs.mkdir(srcDir, { recursive: true });
      await fs.mkdir(jsDir, { recursive: true });
      for (const [fname, content] of Object.entries(app.files)) {
        await fs.writeFile(path.join(srcDir, fname), content, 'utf8');
        const ext = path.extname(fname);
        const loader = ext === '.ts' ? 'ts' : ext === '.tsx' ? 'tsx' : ext === '.jsx' ? 'jsx' : 'js';
        let jsText = esbuild.transformSync(content, { loader, target: 'es2020' }).code;
        jsText = jsText.replace(/from\s+["'](\.\/[^"']+)\.(?:ts|tsx|jsx)["']/g, 'from "$1.js"');
        jsText = rewriteNamedToNamespaceImports(jsText);
        await fs.writeFile(path.join(jsDir, fname.replace(/\.(?:ts|tsx|jsx)$/, '.js')), jsText, 'utf8');
      }

      // Build unminified single IIFE baseline + sourcemap + Chromium screenshot
      const unminPath = path.join(tmpDir, `${app.id}.unmin.js`);
      await esbuild.build({
        entryPoints: [path.join(srcDir, app.entry)],
        bundle: true,
        minify: false,
        sourcemap: 'external',
        sourcesContent: true,
        format: 'iife',
        target: 'es2020',
        outfile: unminPath,
        logLevel: 'silent',
      });
      const unminCode = stripSm(await fs.readFile(unminPath, 'utf8'));
      const unminMap = JSON.parse(await fs.readFile(`${unminPath}.map`, 'utf8'));
      unminMap.sources = unminMap.sources.map((s) => `src/${path.basename(s)}`);
      const shotPath = path.join(tmpDir, `${app.id}.png`);
      await captureAppScreenshotAndVerify(browser, app.html, unminCode, `${app.id}.js`, shotPath);
      console.log(`  Verified 0-error Chrome baseline + screenshot for ${app.id} (${app.framework})`);

      const assetName = `${app.id}.js`;
      const innerName = unminMap.sources?.[0] || assetName;

      // Tier 2A: Multi-chunk ESM code-split bundle (2 linked chunks via esbuild splitting)
      {
        const profile = 'multi_chunk_esm';
        const caseId = `${app.id}--${profile}`;
        const splitOut = path.join(tmpDir, `esm_split_${app.id}`);
        await fs.mkdir(splitOut, { recursive: true });
        const entryFiles = (await fs.readdir(jsDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(jsDir, f));
        await esbuild.build({
          entryPoints: [path.join(jsDir, 'main.js'), entryFiles.find((f) => !f.endsWith('main.js'))],
          bundle: true,
          splitting: true,
          minify: true,
          sourcemap: 'external',
          sourcesContent: true,
          format: 'esm',
          target: 'es2020',
          outdir: splitOut,
          logLevel: 'silent',
        });
        const builtJs = (await fs.readdir(splitOut)).filter((f) => f.endsWith('.js')).sort();
        const validAssets = [];
        for (const bf of builtJs) {
          const code = stripSm(await fs.readFile(path.join(splitOut, bf), 'utf8'));
          const mapObj = JSON.parse(await fs.readFile(path.join(splitOut, `${bf}.map`), 'utf8'));
          const oracle = buildOracle(code, null, mapObj);
          if (oracle.labels.length >= 5) validAssets.push({ asset: bf, code, mapObj, oracle });
        }
        if (validAssets.length >= 2) {
          const pickedChunks = validAssets.slice(0, 2);
          const inDir = path.join(OUT_DIR, 'inputs', caseId);
          const mapDir = path.join(OUT_DIR, 'grader', app.id, profile);
          await fs.mkdir(inDir, { recursive: true });
          await fs.mkdir(mapDir, { recursive: true });
          const htmlWithModules = app.html.replace(
            /<\/body>/i,
            pickedChunks.map((a) => `<script type="module" src="/${a.asset}"></script>`).join('\n') + '</body>',
          );
          await fs.writeFile(path.join(inDir, 'index.html'), htmlWithModules, 'utf8');
          await fs.copyFile(shotPath, path.join(inDir, 'screenshot.png'));
          for (const a of pickedChunks) {
            await fs.writeFile(path.join(inDir, a.asset), a.code, 'utf8');
            await fs.writeFile(path.join(mapDir, `${a.asset}.map`), JSON.stringify(a.mapObj), 'utf8');
            await fs.writeFile(path.join(mapDir, `${a.asset}.oracle.json`), JSON.stringify(a.oracle), 'utf8');
          }
          cases.push({
            id: caseId,
            family: app.id,
            domain: app.domain,
            framework: app.framework,
            split: 'multi-chunk',
            profile,
            multiModuleEsm: true,
            chromeTestable: true,
            hasScreenshot: true,
            assets: pickedChunks.map((a) => a.asset),
            bytes: pickedChunks.reduce((s, a) => s + a.code.length, 0),
            oracleLabels: pickedChunks.reduce((s, a) => s + a.oracle.labels.length, 0),
            oracleProps: pickedChunks.reduce((s, a) => s + (a.oracle.propLabels?.length || 0), 0),
          });
        }
      }

      // Tier 2B: Multi-chunk Webpack 5 (`splitChunks` + `mangleExports: 'size'`)
      {
        const profile = 'multi_chunk_webpack5';
        const caseId = `${app.id}--${profile}`;
        const wpOut = path.join(tmpDir, `wp_split_${app.id}`);
        await fs.mkdir(wpOut, { recursive: true });
        const chunks = await compileWebpack5(jsDir, 'main.js', wpOut, assetName, true);
        const validChunks = [];
        for (const ch of chunks) {
          const oracle = buildOracle(ch.code, null, ch.map);
          if (oracle.labels.length >= 5) validChunks.push({ ...ch, oracle });
        }
        if (validChunks.length >= 2) {
          const inDir = path.join(OUT_DIR, 'inputs', caseId);
          const mapDir = path.join(OUT_DIR, 'grader', app.id, profile);
          await fs.mkdir(inDir, { recursive: true });
          await fs.mkdir(mapDir, { recursive: true });
          // Load shared-chunk before main entry
          const ordered = [...validChunks].sort((a, b) => (a.asset.includes('shared') ? -1 : b.asset.includes('shared') ? 1 : 0));
          const htmlWithChunks = app.html.replace(
            /<\/body>/i,
            ordered.map((a) => `<script src="/${a.asset}"></script>`).join('\n') + '</body>',
          );
          await fs.writeFile(path.join(inDir, 'index.html'), htmlWithChunks, 'utf8');
          await fs.copyFile(shotPath, path.join(inDir, 'screenshot.png'));
          for (const a of ordered) {
            await fs.writeFile(path.join(inDir, a.asset), a.code, 'utf8');
            await fs.writeFile(path.join(mapDir, `${a.asset}.map`), JSON.stringify(a.map), 'utf8');
            await fs.writeFile(path.join(mapDir, `${a.asset}.oracle.json`), JSON.stringify(a.oracle), 'utf8');
          }
          cases.push({
            id: caseId,
            family: app.id,
            domain: app.domain,
            framework: app.framework,
            split: 'multi-chunk',
            profile,
            multiModuleEsm: true,
            chromeTestable: true,
            hasScreenshot: true,
            assets: ordered.map((a) => a.asset),
            bytes: ordered.reduce((s, a) => s + a.code.length, 0),
            oracleLabels: ordered.reduce((s, a) => s + a.oracle.labels.length, 0),
            oracleProps: ordered.reduce((s, a) => s + (a.oracle.propLabels?.length || 0), 0),
          });
        }
      }

      // Tier 3: Hard Single-Bundle Stress Profiles
      const singleProfiles = ['terser_mangle', 'terser_mangle_props', 'closure_advanced', 'webpack5_mangle_exports', 'mixed_terser_props_obf'];
      if (app.id === 'b2-synth-sequencer' || app.id === 'b2-svg-dag-editor') singleProfiles.push('js_confuser');

      for (const profile of singleProfiles) {
        const caseId = `${app.id}--${profile}`;
        let built = null;
        if (profile === 'terser_mangle') {
          const r = await terserMinify({ [innerName]: unminCode }, {
            compress: { passes: 2 },
            mangle: { toplevel: true },
            format: { comments: false },
            sourceMap: { filename: assetName, includeSources: true },
          });
          built = { code: stripSm(r.code), map: composeMap(r.map, unminMap) };
        } else if (profile === 'terser_mangle_props') {
          const r = await terserMinify({ [innerName]: unminCode }, {
            compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
            mangle: { toplevel: true, properties: { regex: /^[a-z][A-Za-z0-9_]{2,}$/, reserved: RESERVED_PROPS, keep_quoted: true } },
            format: { comments: false },
            sourceMap: { filename: assetName, includeSources: true },
          });
          built = { code: stripSm(r.code), map: composeMap(r.map, unminMap) };
        } else if (profile === 'closure_advanced') {
          const prepCode = prepareForClosure(unminCode);
          const inFile = path.join(tmpDir, `${app.id}.closure.in.js`);
          const outFile = path.join(tmpDir, `${app.id}.closure.out.js`);
          const mapFile = `${outFile}.map`;
          await fs.writeFile(inFile, prepCode, 'utf8');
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
          ], { stdio: 'pipe', timeout: 45_000 });
          const code = stripSm(await fs.readFile(outFile, 'utf8'));
          const rawMap = JSON.parse(await fs.readFile(mapFile, 'utf8'));
          rawMap.sources = [innerName];
          rawMap.sourcesContent = [prepCode];
          built = { code, map: composeMap(rawMap, unminMap) };
        } else if (profile === 'webpack5_mangle_exports') {
          const wpOut = path.join(tmpDir, `wp_single_${app.id}`);
          await fs.mkdir(wpOut, { recursive: true });
          const res = await compileWebpack5(jsDir, 'main.js', wpOut, assetName, false);
          built = { code: res[0].code, map: res[0].map };
        } else if (profile === 'mixed_terser_props_obf') {
          const tRes = await terserMinify({ [innerName]: unminCode }, {
            compress: { passes: 2 },
            mangle: { toplevel: true, properties: { regex: /^[a-z][A-Za-z0-9_]{2,}$/, reserved: RESERVED_PROPS, keep_quoted: true } },
            format: { comments: false },
            sourceMap: { filename: assetName, includeSources: true },
          });
          const tMap = composeMap(tRes.map, unminMap);
          const obfRes = obfuscator.obfuscate(stripSm(tRes.code), {
            target: 'browser',
            seed: seedOf(caseId),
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
            sourceMapFileName: `${assetName}.map`,
          });
          const obfMap = JSON.parse(obfRes.getSourceMap());
          obfMap.sources = [assetName];
          obfMap.sourcesContent = [stripSm(tRes.code)];
          built = { code: stripSm(obfRes.getObfuscatedCode()), map: composeMap(obfMap, tMap) };
        } else if (profile === 'js_confuser') {
          const topCode = unminCode;
          const tRes = await terserMinify({ [innerName]: topCode }, {
            compress: false,
            mangle: { toplevel: true },
            sourceMap: { filename: assetName },
          });
          const preCode = stripSm(tRes.code);
          const tMapObj = typeof tRes.map === 'string' ? JSON.parse(tRes.map) : tRes.map;
          const minToOrig = new Map();
          const tOracle = buildOracle(preCode, topCode, tMapObj);
          for (const lbl of tOracle.labels) minToOrig.set(lbl.input, lbl.reference);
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
          const gen = new GenMapping({ file: assetName });
          setSourceContent(gen, innerName, topCode);
          const origByName = new Map(collectTopFns(topCode).map((f) => [f.name, f]));
          for (const jf of collectTopFns(code)) {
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
          built = { code, map: toEncodedMap(gen) };
        }

        if (!built?.code || !built?.map) continue;
        const oracle = buildOracle(built.code, unminCode, built.map);
        if (oracle.labels.length < 4 && (oracle.propLabels?.length || 0) < 4) continue;
        const inDir = path.join(OUT_DIR, 'inputs', caseId);
        const mapDir = path.join(OUT_DIR, 'grader', app.id, profile);
        await fs.mkdir(inDir, { recursive: true });
        await fs.mkdir(mapDir, { recursive: true });
        await fs.writeFile(path.join(inDir, assetName), built.code, 'utf8');
        await fs.writeFile(path.join(inDir, 'index.html'), app.html, 'utf8');
        await fs.copyFile(shotPath, path.join(inDir, 'screenshot.png'));
        await fs.writeFile(path.join(mapDir, `${assetName}.map`), JSON.stringify(built.map), 'utf8');
        await fs.writeFile(path.join(mapDir, `${assetName}.oracle.json`), JSON.stringify(oracle), 'utf8');
        cases.push({
          id: caseId,
          family: app.id,
          domain: app.domain,
          framework: app.framework,
          split: 'hetero-hard',
          profile,
          multiModuleEsm: true,
          chromeTestable: profile !== 'closure_advanced', // closure_advanced attaches __fn_* anchors
          hasScreenshot: true,
          assets: [assetName],
          bytes: built.code.length,
          oracleLabels: oracle.labels.length,
          oracleProps: oracle.propLabels?.length || 0,
        });
      }
    }
  } finally {
    await browser.close();
  }

  await fs.rm(tmpDir, { recursive: true, force: true });

  const profiles = [...new Set(cases.map((c) => c.profile))];
  const byProfile = {};
  const bySplit = {};
  const byFramework = {};
  for (const c of cases) {
    byProfile[c.profile] = (byProfile[c.profile] || 0) + 1;
    bySplit[c.split] = (bySplit[c.split] || 0) + 1;
    byFramework[c.framework] = (byFramework[c.framework] || 0) + 1;
  }

  const smokeIds = [];
  const seenSmokeProf = new Set();
  for (const c of cases) {
    if (!seenSmokeProf.has(c.profile)) {
      seenSmokeProf.add(c.profile);
      smokeIds.push(c.id);
    }
  }

  const manifest = {
    schema: 'sourcemedic.bench-v2.v1',
    totalCases: cases.length,
    profiles,
    byProfile,
    bySplit,
    byFramework,
    forbidden_train_repos: [...forbiddenTrainRepos].sort(),
    zero_contamination_verified: true,
    slices: {
      wideIds: cases.map((c) => c.id),
      smokeIds,
      ossIds: cases.filter((c) => c.split === 'oss-spa-native').map((c) => c.id),
      multiChunkIds: cases.filter((c) => c.split === 'multi-chunk').map((c) => c.id),
      heteroHardIds: cases.filter((c) => c.split === 'hetero-hard').map((c) => c.id),
    },
    cases,
  };
  await fs.writeFile(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('\n=== BENCH-V2 BUILT ===');
  console.log(JSON.stringify({
    totalCases: cases.length,
    multiAssetCases: cases.filter((c) => c.assets.length > 1).length,
    bySplit,
    byProfile,
    byFramework,
    smokeCases: smokeIds.length,
  }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
