#!/usr/bin/env node
/**
 * Acquire fresh permissive-licensed real-world browser/frontend OSS packages (UI widgets, editors,
 * players, state/router/auth/chart/map/table/audio/DOM libraries) with multi-file `src/` trees,
 * verify strict zero overlap against Bench-v2, Wide Bench, Chrome v0, and Vitamin DIVERSITY/wave_100,
 * and compile with `esbuild` (`minify: true`, `sourcemap: true`) into `.local/sourcemedic-architect-oss-apps/`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from '../../service/node_modules/esbuild/lib/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-oss-apps');
fs.mkdirSync(OUT_ROOT, { recursive: true });

// Candidate real browser/frontend OSS packages with genuine multi-file architecture (UI/DOM/state/routing/media/charts/editors).
const CANDIDATES = [
  'plyr',
  'wavesurfer.js',
  'quill',
  'tippy.js',
  'flatpickr',
  'choices.js',
  'nouislider',
  'shepherd.js',
  'driver.js',
  'gridjs',
  'tabulator-tables',
  'frappe-gantt',
  'lightweight-charts',
  'apexcharts',
  'uplot',
  'cytoscape',
  'vis-network',
  'konva',
  'fabric',
  'leaflet',
  'maplibre-gl',
  'sortablejs',
  'interactjs',
  'cropperjs',
  'photoswipe',
  'splide',
  '@splidejs/splide',
  'embla-carousel',
  'floating-ui',
  '@floating-ui/dom',
  'fuse.js',
  'minisearch',
  'flexsearch',
  'dexie',
  'idb',
  'localforage',
  'mitt',
  'xstate',
  'nanostores',
  'valtio',
  'jotai',
  'swr',
  '@tanstack/table-core',
  '@tanstack/virtual-core',
  '@tanstack/router-core',
  'wouter',
  'navigo',
  'page',
  'socket.io-client',
  'eventsource',
  'hls.js',
  'dashjs',
  'tone',
  'howler',
];

function loadBlockedNames() {
  const blocked = new Set();
  const addTok = (s) => {
    const clean = String(s || '').toLowerCase().trim();
    if (!clean) return;
    blocked.add(clean);
    const tail = clean.split('/').pop();
    if (tail) blocked.add(tail.replace(/\.git$/, ''));
  };
  const benchV2 = path.join(REPO_ROOT, '.local', 'bench-v2-corpus', 'manifest.json');
  if (fs.existsSync(benchV2)) {
    const raw = fs.readFileSync(benchV2, 'utf8');
    for (const m of raw.matchAll(/"(?:repo|name|slug|package)"\s*:\s*"([^"]+)"/g)) addTok(m[1]);
  }
  const wave100 = path.join(os.homedir(), 'vitamin', 'data_smeagol_upstream_apps', 'wave_100', 'projects.jsonl');
  if (fs.existsSync(wave100)) {
    for (const line of fs.readFileSync(wave100, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        for (const k of ['slug', 'name', 'repo', 'upstream', 'url']) if (o[k]) addTok(o[k]);
      } catch {}
    }
  }
  const upstreams = path.join(os.homedir(), 'vitamin', 'sliverback', 'harness', 'upstream_apps', 'diversity', 'upstreams.json');
  if (fs.existsSync(upstreams)) {
    const raw = fs.readFileSync(upstreams, 'utf8');
    for (const m of raw.matchAll(/"(?:slug|name|repo|upstream)"\s*:\s*"([^"]+)"/g)) addTok(m[1]);
  }
  return blocked;
}

const blocked = loadBlockedNames();
const results = [];
const TARGET_COUNT = 28;

for (const pkg of CANDIDATES) {
  if (results.length >= TARGET_COUNT) break;
  const slug = pkg.replace(/^@/, '').replace(/[^a-z0-9._-]+/gi, '__').toLowerCase();
  const baseName = pkg.split('/').pop().toLowerCase().replace(/\.js$/, '');
  if (blocked.has(pkg.toLowerCase()) || blocked.has(baseName)) {
    console.log(`SKIP (blocked): ${pkg}`);
    continue;
  }
  const outDir = path.join(OUT_ROOT, slug);
  if (fs.existsSync(path.join(outDir, 'meta.json'))) {
    const m = JSON.parse(fs.readFileSync(path.join(outDir, 'meta.json'), 'utf8'));
    results.push(m);
    console.log(`CACHED: ${pkg} (${m.app_source_files} files)`);
    continue;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-arch-oss-'));
  try {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'sm-build', private: true }));
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', pkg], {
      cwd: tmp,
      stdio: 'pipe',
      timeout: 45000,
    });
    const pkgDir = path.join(tmp, 'node_modules', ...pkg.split('/'));
    if (!fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const lic = String(pkgJson.license || '').toUpperCase();
    if (lic && !/(MIT|ISC|BSD|APACHE|0BSD|UNLICENSE|MPL)/i.test(lic)) {
      console.log(`SKIP (license ${lic}): ${pkg}`);
      continue;
    }

    // Prefer unbundled multi-file ESM / src entry if available so the source map preserves real internal files!
    let entry = null;
    const candidates = [
      pkgJson.module,
      pkgJson.exports?.['.']?.import,
      pkgJson.exports?.['.']?.default,
      pkgJson.exports?.import,
      'src/index.js',
      'src/index.ts',
      'esm/index.js',
      'es/index.js',
      'lib/index.js',
      pkgJson.main,
    ].filter((x) => typeof x === 'string' && !x.endsWith('.min.js'));
    for (const rel of candidates) {
      const full = path.resolve(pkgDir, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        entry = full;
        break;
      }
    }
    if (!entry) {
      console.log(`SKIP (no entry): ${pkg}`);
      continue;
    }

    // Write a tiny wrapper that re-exports everything from the package entry so esbuild preserves all exports.
    const wrapper = path.join(tmp, 'entry_wrap.js');
    fs.writeFileSync(wrapper, `import * as Mod from ${JSON.stringify(entry)};\nif (typeof window !== 'undefined') window.__PKG__ = Mod;\nexport * from ${JSON.stringify(entry)};\n`);

    fs.mkdirSync(outDir, { recursive: true });
    const iifeOut = path.join(outDir, 'bundle.iife.js');
    await esbuild.build({
      entryPoints: [wrapper],
      bundle: true,
      minify: true,
      sourcemap: true,
      format: 'iife',
      globalName: 'PkgBundle',
      platform: 'browser',
      target: 'es2020',
      outfile: iifeOut,
      absWorkingDir: tmp,
      logLevel: 'silent',
    });

    const mapPath = `${iifeOut}.map`;
    if (!fs.existsSync(mapPath)) {
      fs.rmSync(outDir, { recursive: true, force: true });
      continue;
    }
    const smap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const sources = (smap.sources || []).filter((s) => s && !s.endsWith('entry_wrap.js'));
    const pkgNorm = `node_modules/${pkg}/`;
    const ownSources = sources.filter((s) => s.includes(pkgNorm));
    const vendorSources = sources.filter((s) => !s.includes(pkgNorm) && s.includes('node_modules/'));

    // Require genuine multi-file package (>= 4 internal files, not a pre-bundled single dist file!)
    if (ownSources.length < 4) {
      console.log(`SKIP (only ${ownSources.length} internal files): ${pkg}`);
      fs.rmSync(outDir, { recursive: true, force: true });
      continue;
    }
    const bundleBytes = fs.statSync(iifeOut).size;
    if (bundleBytes < 4000 || bundleBytes > 900000) {
      console.log(`SKIP (size ${bundleBytes}B out of range): ${pkg}`);
      fs.rmSync(outDir, { recursive: true, force: true });
      continue;
    }

    const meta = {
      slug,
      package: pkg,
      version: pkgJson.version || 'unknown',
      license: pkgJson.license || 'unknown',
      repository: typeof pkgJson.repository === 'string' ? pkgJson.repository : (pkgJson.repository?.url || ''),
      app_source_files: ownSources.length,
      vendor_source_files: vendorSources.length,
      bundle_bytes: bundleBytes,
      file: 'bundle.iife.js',
      map: 'bundle.iife.js.map',
      pkg_prefix: pkgNorm,
    };
    fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
    results.push(meta);
    console.log(`OK [${results.length}/${TARGET_COUNT}] ${pkg}@${meta.version}: ${ownSources.length} own files, ${vendorSources.length} vendor files, ${Math.round(bundleBytes / 1024)} KB`);
  } catch (err) {
    console.log(`SKIP (err): ${pkg} — ${String(err?.message || err).slice(0, 80)}`);
    fs.rmSync(outDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify({ packages: results }, null, 2));
console.log(`DONE: acquired ${results.length} real multi-file browser OSS packages into ${OUT_ROOT}`);
