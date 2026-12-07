// Build index entries for published packages: the "library of libraries".
//
// A package is bundled the ways sites ship it (esbuild; ES module, IIFE and CommonJS output; ES2015
// to ESNext targets; with and without syntax minification). Identifiers are never minified, so each
// unit keeps the package's own names while its structure is what a minified build has: a shipped
// unit that differs only by renaming is alpha-equivalent to the entry, and the entry's code is a
// proof-checkable proposal for it. Each output is lifted exactly as the pipeline lifts an asset,
// cut into units the same way, and every unit records where it came from through the bundle's
// source map (`{package, version, file, line}`; bundled dependencies are attributed to their own
// package). Identical entries from different variants are stored once.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { liftDeterministic } from './deterministic_lifter.mjs';
import { cutUnits, shippedSpans, fingerprint, FingerprintIndex } from './unit_fingerprint.mjs';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

export const DEFAULT_VARIANTS = [];
for (const format of ['esm', 'iife', 'cjs']) {
  for (const target of ['es2015', 'es2020', 'esnext']) {
    for (const minifySyntax of [true, false]) DEFAULT_VARIANTS.push({ format, target, minifySyntax });
  }
}
// The same lifting the pipeline applies before cutting units (`structural-prepare`).
export const liftForUnits = (code) => {
  const lifted = liftDeterministic(code, { simplify: true, normalizeCf: true, liftJsx: true });
  return lifted.ok && lifted.changed ? lifted.code : code;
};
const MIN_UNIT_SIZE = 8;

function packageInfo(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { name: pkg.name, version: pkg.version, pkg };
}

// The package that owns `file` (the nearest package.json above it, below `root`), cached.
function ownerOf(file, cache) {
  let dir = path.dirname(file);
  const seen = [];
  while (dir && dir !== path.dirname(dir)) {
    if (cache.has(dir)) { const hit = cache.get(dir); for (const d of seen) cache.set(d, hit); return hit; }
    seen.push(dir);
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const { name, version } = JSON.parse(fs.readFileSync(pj, 'utf8'));
        if (name) { const hit = { name, version, dir }; for (const d of seen) cache.set(d, hit); return hit; }
      } catch { /* keep looking */ }
    }
    dir = path.dirname(dir);
  }
  return null;
}

/** Entry points of a package worth indexing: its main entry, and its subpath exports. */
export function entryPoints(dir, { pkg } = packageInfo(dir)) {
  const out = new Set();
  const add = (rel) => {
    if (typeof rel !== 'string' || rel.includes('*')) return;
    const file = path.resolve(dir, rel);
    for (const f of [file, `${file}.js`, `${file}.mjs`, path.join(file, 'index.js')]) {
      if (fs.existsSync(f) && fs.statSync(f).isFile() && /\.[cm]?jsx?$/.test(f)) { out.add(f); return; }
    }
  };
  const pick = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? pick(v.browser ?? v.import ?? v.module ?? v.default ?? v.require ?? v.node) : null);
  if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
    const keys = Object.keys(pkg.exports);
    if (keys.every((k) => k.startsWith('.'))) { for (const k of keys) if (!k.endsWith('package.json')) add(pick(pkg.exports[k])); }
    else add(pick(pkg.exports));
  } else if (pkg.exports) add(pick(pkg.exports));
  add(typeof pkg.browser === 'string' ? pkg.browser : null);
  add(pkg.module);
  add(pkg.main || 'index.js');
  return [...out];
}

/**
 * Index entries for the package in `dir` (its dependencies resolved from `dir`'s node_modules or
 * above). Returns `{entries, stats}`.
 */
export async function indexPackage(dir, { variants = DEFAULT_VARIANTS, maxEntries = 6, bundle = true } = {}) {
  const info = packageInfo(dir);
  const entries = entryPoints(dir, info).slice(0, maxEntries);
  const owners = new Map();
  const seen = new Set();
  const out = [];
  const stats = { package: info.name, version: info.version, entries: entries.length, builds: 0, failed: 0, units: 0, entriesAdded: 0 };
  for (const entry of entries) {
    for (const v of variants) {
      let result;
      try {
        result = await build({
          entryPoints: [entry], bundle, write: false, outdir: path.join(os.tmpdir(), 'sourcemedic-index'), format: v.format,
          target: v.target, platform: 'browser', minifySyntax: v.minifySyntax, minifyWhitespace: true, minifyIdentifiers: false,
          sourcemap: 'external', sourcesContent: false, logLevel: 'silent', absWorkingDir: dir,
          define: { 'process.env.NODE_ENV': '"production"' },
        });
      } catch { stats.failed++; continue; }
      stats.builds++;
      const js = result.outputFiles.find((f) => f.path.endsWith('.js'));
      const map = result.outputFiles.find((f) => f.path.endsWith('.js.map'));
      if (!js || !map) continue;
      const code = js.text;
      const trace = new TraceMap(JSON.parse(map.text));
      const lifted = liftForUnits(code);
      const units = shippedSpans(lifted, code, cutUnits(lifted));
      const starts = [0];
      for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) starts.push(i + 1);
      const posOf = (offset) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; } return { line: lo + 1, column: offset - starts[lo] }; };
      for (const u of units) {
        if (!Number.isInteger(u.shipped_start)) continue;
        const fp = fingerprint(u.code);
        if (!fp || fp.size < MIN_UNIT_SIZE) continue;
        stats.units++;
        const key = `${fp.exact}\u0000${u.code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const at = originalPositionFor(trace, posOf(u.shipped_start));
        if (at.source == null) continue;
        const source = path.resolve(path.dirname(js.path), at.source);
        const owner = ownerOf(source, owners) || { name: info.name, version: info.version, dir };
        out.push({ fp, code: u.code, origin: 'library',
          ref: { package: owner.name, version: owner.version, file: path.relative(owner.dir, source).split(path.sep).join('/'), line: at.line } });
      }
    }
  }
  stats.entriesAdded = out.length;
  return { entries: out, stats };
}

/** Install `specs` (`name@version`) into a scratch directory and return their package dirs. */
export function installPackages(specs, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-pkgs-')) } = {}) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sourcemedic-index-scratch', private: true }));
  execFileSync('npm', ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', ...specs], { cwd: dir, stdio: 'ignore' });
  return specs.map((spec) => {
    const name = spec.startsWith('@') ? `@${spec.slice(1).split('@')[0]}` : spec.split('@')[0];
    return path.join(dir, 'node_modules', name);
  });
}

/** Build (or extend) an index file from package directories. */
export async function buildIndex(packageDirs, file, { variants = DEFAULT_VARIANTS, append = true, onPackage = null } = {}) {
  const index = append && fs.existsSync(file) ? FingerprintIndex.load(file) : new FingerprintIndex();
  const known = new Set(index.entries.map((e) => `${e.fp.exact}\u0000${e.code}`));
  const all = [];
  for (const dir of packageDirs) {
    let res;
    try { res = await indexPackage(dir, { variants }); } catch (error) { res = { entries: [], stats: { package: dir, error: String(error.message || error) } }; }
    let added = 0;
    for (const e of res.entries) {
      const k = `${e.fp.exact}\u0000${e.code}`;
      if (known.has(k)) continue;
      known.add(k);
      if (index.add(e)) added++;
    }
    all.push({ ...res.stats, added });
    onPackage?.({ ...res.stats, added });
  }
  index.save(file);
  return { entries: index.size, packages: all };
}
