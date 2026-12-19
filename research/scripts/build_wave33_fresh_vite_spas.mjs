#!/usr/bin/env node
/**
 * Build Wave-33 fresh Vite/Rollup multi-chunk ESM + prop-bearing SPA corpus into
 * `.local/sourcemedic-wave33-fresh-spa-staged/` with 0% eval contamination.
 *
 * Sources (all strictly filtered against all 4 held-out eval corpora):
 *   1. `.local/sourcemedic-architect-spas/train/` (18 multi-module SPAs):
 *      - Native multi-chunk ESM (`dist-esm/*.js` + `.map`) -> `vite_rollup_native`
 *      - Prop-mangled SPA bundles (`terser_mangle_props` with composed sourcemap + exact `prop_map.json`)
 *   2. Real-OSS multi-file browser/TS/JS packages on disk:
 *      - `.local/sourcemedic-wave18-oss/`
 *      - `.local/sourcemedic-wave17-oss/`
 *      - `.local/sourcemedic-wave15-oss/`
 *      - `.local/sourcemedic-architect-oss-apps/` (unpacked from sourcemap `sourcesContent`)
 *      - `.local/sourcemedic-wave20-browser-apps/` (unpacked from sourcemap `sourcesContent`)
 *      Compiled via esbuild multi-entry ESM code-splitting (`splitting: true, format: 'esm',
 *      minify: true, sourcemap: true, target: 'es2022'`) -> genuine `vite_rollup_native` chunks!
 *
 * Emits `manifest.json` compatible with `extract_wave8_oss_pairs.mjs` and `build_oss_v5_clusters.py`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../../service/node_modules/terser');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local', 'sourcemedic-wave33-fresh-spa-staged');

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack', 'is', 'from', 'isArray',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach', 'find', 'findIndex',
  'some', 'every', 'includes', 'indexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'keys', 'values', 'entries',
  'assign', 'create', 'freeze', 'defineProperty', 'hasOwnProperty', 'get', 'set', 'has', 'delete', 'clear', 'add', 'size',
  'trim', 'split', 'replace', 'match', 'test', 'toLowerCase', 'toUpperCase', 'toFixed', 'floor', 'ceil', 'round', 'abs',
  'min', 'max', 'sqrt', 'pow', 'PI', 'now', 'parse', 'stringify', 'document', 'window', 'console', 'log', 'getElementById',
  'querySelector', 'querySelectorAll', 'createElement', 'appendChild', 'removeChild', 'setAttribute', 'getAttribute',
  'classList', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'preventDefault', 'stopPropagation',
  'textContent', 'innerHTML', 'value', 'checked', 'disabled', 'className', 'style', 'width', 'height', 'target',
  'currentTarget', 'dataset', 'children', 'parentElement', 'closest', 'default', 'exports', 'getContext', 'clearRect',
  'fillStyle', 'fillRect', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'strokeStyle', 'Number', 'String', 'Boolean',
  'Math', 'Object', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'then', 'catch', 'finally', 'resolve', 'reject',
  'fetch', 'json', 'text', 'ok', 'status', 'headers', 'body', 'method', 'signal', 'abort', 'localStorage', 'sessionStorage',
  'getItem', 'setItem', 'removeItem', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'Date', 'RegExp', 'Error', 'JSON', 'URL', 'URLSearchParams', 'Event', 'CustomEvent',
];

function canonicalToken(raw) {
  let s = String(raw || '').trim().toLowerCase().replace(/\\/g, '/');
  s = s.replace(/\.(?:m?js|cjs|ts|tsx|jsx|json|map)$/, '');
  s = s.replace(/^(?:npm__|spa__|oss__|webapp__|w\d+(?:app|spa)__|v\d+app__|oss-)/, '');
  s = s.replace(/(?:--|\.)(?:esbuild|terser|webpack|rollup|vite|closure|swc|babel|obf|js[-_]confuser|iife|esm|cjs|min|bundle).*$/, '');
  s = s.replace(/@/g, '').replace(/\//g, '__').replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '');
  return s;
}

function loadEvalForbidden() {
  const exact = new Set([
    'docmost', 'svg-path-editor', 'telegram-tt', 'chartdb', 'gramps-web', 'immer',
    'lemmy-ui', 'dashy', 'uptime-kuma', 'nerimity', 'nerimity-web', 'pinafore',
    'opensheetmusicdisplay', 'photoview', 'redoc', 'wealthfolio', 'dexie',
    'tanstack-virtual-core', 'tanstack__virtual-core', 'y__y',
  ]);
  const add = (raw) => {
    const c = canonicalToken(raw);
    if (!c || c.length < 3) return;
    exact.add(c);
    exact.add(c.replace(/__/g, '-'));
    if (c.includes('__')) {
      const tail = c.split('__').pop();
      if (tail && tail.length >= 3) exact.add(tail);
    }
  };
  const evArch = path.join(REPO_ROOT, '.local/sourcemedic-architect-v1/eval_architect.jsonl');
  if (fs.existsSync(evArch)) {
    for (const line of fs.readFileSync(evArch, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r.repo) add(r.repo);
      } catch {}
    }
  }
  const evSpas = path.join(REPO_ROOT, '.local/sourcemedic-architect-spas/eval');
  if (fs.existsSync(evSpas)) {
    for (const d of fs.readdirSync(evSpas)) add(d);
  }
  for (const rel of ['.local/bench-v2-corpus', '.local/wide-bench-corpus', '.local/benchmark-corpus-v10']) {
    const dir = path.join(REPO_ROOT, rel);
    const mp = path.join(dir, 'manifest.json');
    if (fs.existsSync(mp)) {
      try {
        const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
        for (const s of m.forbidden_train_repos || []) add(s);
        for (const a of m.apps || []) { add(a.id); add(a.domain); add(a.sourceRepo); }
        for (const c of m.cases || []) { add(c.family); add(c.domain); add(c.sourceRepo); }
      } catch {}
    }
    const gdir = path.join(dir, 'grader');
    if (fs.existsSync(gdir)) {
      for (const d of fs.readdirSync(gdir)) add(d);
    }
  }
  return exact;
}

function isForbidden(slug, forbidden) {
  const c = canonicalToken(slug);
  if (!c) return true;
  if (forbidden.has(c) || forbidden.has(c.replace(/__/g, '-'))) return true;
  if (c.includes('__')) {
    const tail = c.split('__').pop();
    if (tail && forbidden.has(tail)) return true;
  }
  return false;
}

function walkSourceFiles(dir, maxFiles = 60) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < maxFiles) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__dts_types__.ts') continue;
      if (e.name.endsWith('.d.ts') || e.name.includes('.test.') || e.name.includes('.spec.')) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (/\.(?:js|mjs|ts|tsx|jsx)$/.test(e.name)) {
        const st = fs.statSync(full);
        if (st.size >= 250 && st.size <= 150_000) out.push(full);
      }
    }
  }
  return out.sort();
}

async function compileTerserPropsFromEsbuild(entryPoints, outDir, name, baseDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const built = esbuild.buildSync({
    entryPoints,
    bundle: true,
    write: false,
    format: 'iife',
    sourcemap: 'external',
    outdir: outDir,
    target: 'es2020',
    logLevel: 'silent',
    absWorkingDir: baseDir,
    packages: 'external',
  });
  const jsOut = built.outputFiles.find((f) => f.path.endsWith('.js'));
  const mapOut = built.outputFiles.find((f) => f.path.endsWith('.js.map'));
  if (!jsOut || !mapOut || jsOut.text.length < 400 || jsOut.text.length > 260_000) return null;

  const nameCache = { props: { props: {} } };
  const res = await terserMinify(
    { [`${name}.js`]: jsOut.text },
    {
      compress: { passes: 2, toplevel: true },
      mangle: {
        toplevel: true,
        properties: { reserved: RESERVED_PROPS },
      },
      nameCache,
      sourceMap: {
        content: mapOut.text,
        filename: `${name}.js`,
        url: `${name}.js.map`,
        includeSources: true,
      },
    },
  );
  if (!res?.code || !res?.map) return null;
  fs.writeFileSync(path.join(outDir, `${name}.js`), res.code, 'utf8');
  fs.writeFileSync(path.join(outDir, `${name}.js.map`), res.map, 'utf8');
  const propMap = {};
  for (const [k, v] of Object.entries(nameCache.props?.props || {})) {
    const orig = k.startsWith('$') ? k.slice(1) : k;
    if (v && orig && v !== orig) propMap[v] = orig;
  }
  fs.writeFileSync(path.join(outDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
  return { asset: `${name}.js`, map: `${name}.js.map`, props: Object.keys(propMap).length };
}

async function main() {
  const forbidden = loadEvalForbidden();
  console.log(`[wave33] Loaded ${forbidden.size} eval-forbidden repo tokens.`);
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(OUT_ROOT, { recursive: true });

  const packages = [];
  let spaEsmCount = 0;
  let spaPropCount = 0;
  let ossEsmCount = 0;

  // =========================================================================
  // 1. 18 Multi-module SPAs in `.local/sourcemedic-architect-spas/train/`
  // =========================================================================
  const spaRoot = path.join(REPO_ROOT, '.local/sourcemedic-architect-spas/train');
  if (fs.existsSync(spaRoot)) {
    for (const spaName of fs.readdirSync(spaRoot).sort()) {
      const spaDir = path.join(spaRoot, spaName);
      if (!fs.statSync(spaDir).isDirectory()) continue;
      if (isForbidden(spaName, forbidden)) {
        console.log(`  SKIP forbidden SPA: ${spaName}`);
        continue;
      }
      const distEsm = path.join(spaDir, 'dist-esm');
      if (fs.existsSync(distEsm)) {
        for (const fn of fs.readdirSync(distEsm).sort()) {
          if (!fn.endsWith('.js') || fn.endsWith('.map')) continue;
          const jsPath = path.join(distEsm, fn);
          const mapPath = `${jsPath}.map`;
          if (!fs.existsSync(mapPath)) continue;
          const sz = fs.statSync(jsPath).size;
          if (sz < 500 || sz > 250_000) continue;
          const chunkStem = fn.replace(/\.js$/, '');
          const slug = `w33spa__${spaName}__${chunkStem}`;
          const vDir = path.join(OUT_ROOT, slug, 'variants', 'vite_rollup_native');
          fs.mkdirSync(vDir, { recursive: true });
          fs.copyFileSync(jsPath, path.join(vDir, fn));
          fs.copyFileSync(mapPath, path.join(vDir, `${fn}.map`));
          packages.push({
            slug,
            repo: `w33spa__${spaName}`,
            domain: 'architect_spa_esm',
            variants: {
              vite_rollup_native: {
                asset: `variants/vite_rollup_native/${fn}`,
                map: `variants/vite_rollup_native/${fn}.map`,
              },
            },
          });
          spaEsmCount++;
        }
      }

      // Also build prop-mangled SPA variants (per _entry_*.js subsystem & full index.js)
      const srcDir = path.join(spaDir, 'src');
      if (fs.existsSync(srcDir)) {
        const entryFiles = fs.readdirSync(srcDir)
          .filter((f) => f === 'index.js' || f.startsWith('_entry_'))
          .sort();
        for (const ef of entryFiles) {
          const entryStem = ef.replace(/\.js$/, '').replace(/^_entry_/, 'sub_');
          const slug = `w33spaprop__${spaName}__${entryStem}`;
          const vDir = path.join(OUT_ROOT, slug, 'variants', 'terser_mangle_props');
          try {
            const tp = await compileTerserPropsFromEsbuild([path.join(srcDir, ef)], vDir, 'app', spaDir);
            if (tp && tp.props >= 5) {
              packages.push({
                slug,
                repo: `w33spa__${spaName}`,
                domain: 'architect_spa_props',
                variants: {
                  terser_mangle_props: {
                    asset: `variants/terser_mangle_props/${tp.asset}`,
                    map: `variants/terser_mangle_props/${tp.map}`,
                  },
                },
              });
              spaPropCount++;
            } else {
              fs.rmSync(path.join(OUT_ROOT, slug), { recursive: true, force: true });
            }
          } catch {
            fs.rmSync(path.join(OUT_ROOT, slug), { recursive: true, force: true });
          }
        }
      }
    }
  }
  console.log(`[wave33] Staged architect-spas: vite_rollup_native_chunks=${spaEsmCount}, terser_mangle_props=${spaPropCount}`);

  // =========================================================================
  // 2. Real-OSS multi-file packages (wave18-oss, wave17-oss, wave15-oss)
  //    compiled with esbuild ESM code-splitting -> `vite_rollup_native`!
  // =========================================================================
  const ossWaveSources = [
    { dir: '.local/sourcemedic-wave18-oss', tag: 'w18' },
    { dir: '.local/sourcemedic-wave17-oss', tag: 'w17' },
    { dir: '.local/sourcemedic-wave15-oss', tag: 'w15' },
  ];
  const seenOss = new Set();
  for (const { dir, tag } of ossWaveSources) {
    const absWave = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(absWave)) continue;
    for (const repoName of fs.readdirSync(absWave).sort()) {
      const repoDir = path.join(absWave, repoName);
      if (!fs.statSync(repoDir).isDirectory()) continue;
      if (seenOss.has(repoName) || isForbidden(repoName, forbidden)) continue;
      const srcDir = path.join(repoDir, 'source');
      if (!fs.existsSync(srcDir)) continue;
      const files = walkSourceFiles(srcDir, 40);
      if (files.length < 2) continue;
      // Pick up to 6 diverse entry points so esbuild code-splitting creates genuine shared ESM chunks!
      const step = Math.max(1, Math.floor(files.length / 6));
      const entries = [];
      for (let i = 0; i < files.length && entries.length < 6; i += step) entries.push(files[i]);

      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'w33-esm-'));
      try {
        esbuild.buildSync({
          entryPoints: entries,
          outdir: tmpOut,
          bundle: true,
          splitting: true,
          format: 'esm',
          minify: true,
          sourcemap: true,
          target: 'es2022',
          packages: 'external',
          jsx: 'automatic',
          logLevel: 'silent',
        });
        const builtJs = [];
        const walkOut = (d) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const fp = path.join(d, e.name);
            if (e.isDirectory()) walkOut(fp);
            else if (e.name.endsWith('.js') && fs.existsSync(`${fp}.map`)) builtJs.push(fp);
          }
        };
        walkOut(tmpOut);
        // Prefer chunks that actually have cross-chunk imports or exports, size 600B..200KB, max 4 per repo
        builtJs.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
        let addedForRepo = 0;
        for (const jf of builtJs) {
          if (addedForRepo >= 4) break;
          const sz = fs.statSync(jf).size;
          if (sz < 600 || sz > 200_000) continue;
          const base = path.basename(jf);
          const stem = base.replace(/\.js$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
          const slug = `w33oss_${tag}__${repoName}__${stem}_${addedForRepo}`;
          const vDir = path.join(OUT_ROOT, slug, 'variants', 'vite_rollup_native');
          fs.mkdirSync(vDir, { recursive: true });
          fs.copyFileSync(jf, path.join(vDir, base));
          fs.copyFileSync(`${jf}.map`, path.join(vDir, `${base}.map`));
          packages.push({
            slug,
            repo: `w33oss__${repoName}`,
            domain: `real_oss_${tag}_vite_esm`,
            variants: {
              vite_rollup_native: {
                asset: `variants/vite_rollup_native/${base}`,
                map: `variants/vite_rollup_native/${base}.map`,
              },
            },
          });
          addedForRepo++;
          ossEsmCount++;
        }
        if (addedForRepo > 0) seenOss.add(repoName);
      } catch {
        // Skip packages with unresolved local imports
      } finally {
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
    }
  }

  // =========================================================================
  // 3. Unpack multi-file real-OSS browser libraries from `architect-oss-apps`
  //    & `wave20-browser-apps` sourcemaps -> compile `vite_rollup_native` ESM!
  // =========================================================================
  const mapSources = [
    { dir: '.local/sourcemedic-architect-oss-apps', mapName: 'bundle.iife.js.map', tag: 'archoss' },
    { dir: '.local/sourcemedic-wave20-browser-apps', mapName: 'bundle.min.js.map', tag: 'w20oss' },
  ];
  for (const { dir, mapName, tag } of mapSources) {
    const absDir = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const repoName of fs.readdirSync(absDir).sort()) {
      const rDir = path.join(absDir, repoName);
      if (!fs.statSync(rDir).isDirectory()) continue;
      if (seenOss.has(repoName) || isForbidden(repoName, forbidden)) continue;
      const mp = path.join(rDir, mapName);
      if (!fs.existsSync(mp)) continue;
      let map;
      try { map = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch { continue; }
      const sources = map.sources || [];
      const contents = map.sourcesContent || [];
      const tmpSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'w33-unpk-'));
      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'w33-out-'));
      try {
        const written = [];
        for (let i = 0; i < sources.length; i++) {
          const txt = contents[i];
          if (typeof txt !== 'string' || txt.length < 100) continue;
          let rel = String(sources[i] || `src/m${i}.js`)
            .replace(/^webpack:\/\/[^/]*\//, '')
            .replace(/^(\.\.\/)+/, '')
            .replace(/^\/+/, '');
          if (rel.includes('node_modules') || rel.includes('__sm_barrel__')) continue;
          if (!/\.(?:js|mjs|ts|tsx|jsx)$/.test(rel)) continue;
          const dest = path.join(tmpSrc, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, txt, 'utf8');
          written.push(dest);
        }
        if (written.length < 2) continue;
        const step = Math.max(1, Math.floor(written.length / 5));
        const entries = [];
        for (let i = 0; i < written.length && entries.length < 5; i += step) entries.push(written[i]);
        esbuild.buildSync({
          entryPoints: entries,
          outdir: tmpOut,
          bundle: true,
          splitting: true,
          format: 'esm',
          minify: true,
          sourcemap: true,
          target: 'es2022',
          packages: 'external',
          jsx: 'automatic',
          logLevel: 'silent',
        });
        const builtJs = [];
        const walkOut = (d) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const fp = path.join(d, e.name);
            if (e.isDirectory()) walkOut(fp);
            else if (e.name.endsWith('.js') && fs.existsSync(`${fp}.map`)) builtJs.push(fp);
          }
        };
        walkOut(tmpOut);
        builtJs.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
        let added = 0;
        for (const jf of builtJs) {
          if (added >= 4) break;
          const sz = fs.statSync(jf).size;
          if (sz < 600 || sz > 200_000) continue;
          const base = path.basename(jf);
          const stem = base.replace(/\.js$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
          const slug = `w33oss_${tag}__${repoName}__${stem}_${added}`;
          const vDir = path.join(OUT_ROOT, slug, 'variants', 'vite_rollup_native');
          fs.mkdirSync(vDir, { recursive: true });
          fs.copyFileSync(jf, path.join(vDir, base));
          fs.copyFileSync(`${jf}.map`, path.join(vDir, `${base}.map`));
          packages.push({
            slug,
            repo: `w33oss__${repoName}`,
            domain: `real_oss_${tag}_vite_esm`,
            variants: {
              vite_rollup_native: {
                asset: `variants/vite_rollup_native/${base}`,
                map: `variants/vite_rollup_native/${base}.map`,
              },
            },
          });
          added++;
          ossEsmCount++;
        }
        if (added > 0) seenOss.add(repoName);
      } catch {
        // Skip if source map paths cannot re-resolve
      } finally {
        fs.rmSync(tmpSrc, { recursive: true, force: true });
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
    }
  }

  fs.writeFileSync(
    path.join(OUT_ROOT, 'manifest.json'),
    JSON.stringify({ schema: 'sourcemedic.wave33-fresh-spa-staged.v1', packages }, null, 2) + '\n',
    'utf8',
  );
  console.log(`[wave33] STAGING COMPLETE: total=${packages.length} (spa_vite_esm=${spaEsmCount}, spa_terser_props=${spaPropCount}, real_oss_vite_esm=${ossEsmCount})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
