// Build index entries for published packages: the "library of libraries".
//
// A package is bundled the ways sites ship it: esbuild (ES module, IIFE and CommonJS output; ES2015
// to ESNext targets; with and without syntax minification) and terser's compressor over esbuild's
// bundle. Identifiers are never minified, so each unit keeps the package's own names while its
// structure is what a minified build has: a shipped unit that differs only by renaming is
// alpha-equivalent to the entry, and the entry's code is a proof-checkable proposal for it. Each
// output is lifted exactly as the pipeline lifts an asset, cut into units the same way, and every
// unit records where it came from through the bundle's source map, chained through the package's
// own maps when it ships them (`{package, version, file, line}`, often its TypeScript source;
// bundled dependencies are attributed to their own package), with the position of each of its
// tokens in that file (`pos`). The files themselves are kept, so a module matched to one can be
// shown as it was written. Identical entries from different variants are stored once.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { minify as terserMinify } from 'terser';
import { liftDeterministic } from './deterministic_lifter.mjs';
import { cutUnits, shippedSpans, fingerprint, FingerprintIndex, fileKey } from './unit_fingerprint.mjs';
import { lexJs, alignTokens } from './source_map_tools.mjs';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

export const DEFAULT_VARIANTS = [];
for (const format of ['esm', 'iife', 'cjs']) {
  for (const target of ['es2015', 'es2020', 'esnext']) {
    for (const minifySyntax of [true, false]) DEFAULT_VARIANTS.push({ format, target, minifySyntax });
  }
}
for (const format of ['esm', 'iife']) for (const ecma of [2015, 2020]) DEFAULT_VARIANTS.push({ format, target: `es${ecma}`, minifier: 'terser', ecma });

/** Where the default library index lives (`--library-index default`). */
export const DEFAULT_INDEX_PATH = process.env.SOURCEMEDIC_LIBRARY_INDEX ||
  path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'sourcemedic', 'library-index.jsonl.gz');
/** The packages the default index covers (`npm install` specs). */
export function defaultPackages() {
  return JSON.parse(fs.readFileSync(new URL('../data/library_packages.json', import.meta.url), 'utf8')).packages;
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
  const files = new Map(); // key -> source
  const stats = { package: info.name, version: info.version, entries: entries.length, builds: 0, failed: 0, units: 0, entriesAdded: 0, files: 0 };
  for (const entry of entries) {
    for (const v of variants) {
      let code; let rawMap; let outPath;
      try {
        const terser = v.minifier === 'terser';
        const result = await build({
          entryPoints: [entry], bundle, write: false, outdir: path.join(os.tmpdir(), 'sourcemedic-index'), format: v.format,
          target: v.target, platform: 'browser', minifySyntax: terser ? false : v.minifySyntax, minifyWhitespace: !terser, minifyIdentifiers: false,
          sourcemap: 'external', sourcesContent: true, logLevel: 'silent', absWorkingDir: dir,
          define: { 'process.env.NODE_ENV': '"production"' },
        });
        const js = result.outputFiles.find((f) => f.path.endsWith('.js'));
        const map = result.outputFiles.find((f) => f.path.endsWith('.js.map'));
        if (!js || !map) continue;
        outPath = js.path;
        code = js.text; rawMap = JSON.parse(map.text);
        if (terser) {
          const min = await terserMinify(code, { ecma: v.ecma, module: v.format === 'esm', mangle: false, compress: { passes: 2 },
            format: { comments: false }, sourceMap: { content: rawMap, asObject: true } });
          code = min.code; rawMap = typeof min.map === 'string' ? JSON.parse(min.map) : min.map;
          // terser drops sourcesContent; restore it from esbuild's map by source name.
          const byName = new Map((JSON.parse(map.text).sources || []).map((src, i) => [src, JSON.parse(map.text).sourcesContent?.[i]]));
          rawMap.sourcesContent = (rawMap.sources || []).map((src) => byName.get(src) ?? null);
        }
      } catch { stats.failed++; continue; }
      stats.builds++;
      const trace = new TraceMap(rawMap);
      const contentOf = new Map((rawMap.sources || []).map((src, i) => [src, rawMap.sourcesContent?.[i] ?? null]));
      const lifted = liftForUnits(code);
      const units = shippedSpans(lifted, code, cutUnits(lifted));
      const starts = [0];
      for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) starts.push(i + 1);
      const posOf = (offset) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; } return { line: lo + 1, column: offset - starts[lo] }; };
      const outTokens = lexJs(code) || [];
      const tokenAt = (offset) => { let lo = 0, hi = outTokens.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (outTokens[mid].start < offset) lo = mid + 1; else hi = mid; } return lo; };
      for (const u of units) {
        if (!Number.isInteger(u.shipped_start)) continue;
        const fp = fingerprint(u.code);
        if (!fp || fp.size < MIN_UNIT_SIZE) continue;
        stats.units++;
        const key = `${fp.exact}\u0000${u.code}`;
        if (seen.has(key)) continue;
        const at = originalPositionFor(trace, posOf(u.shipped_start));
        if (at.source == null) continue;
        seen.add(key);
        const source = path.resolve(path.dirname(outPath), at.source);
        const owner = ownerOf(source, owners) || { name: info.name, version: info.version, dir };
        const rel = path.relative(owner.dir, source).split(path.sep).join('/');
        // Where each token of the unit is in the file it came from.
        const pos = [];
        const unitTokens = lexJs(u.code);
        const slice = outTokens.slice(tokenAt(u.shipped_start), tokenAt(u.shipped_end));
        if (unitTokens && slice.length) {
          for (const [ui, oi] of alignTokens(unitTokens, slice)) {
            const o = originalPositionFor(trace, { line: slice[oi].line, column: slice[oi].column });
            if (o.source === at.source && o.line != null) pos.push(ui, o.line, o.column);
          }
        }
        const fk = fileKey(owner.name, owner.version, rel);
        if (!files.has(fk) && typeof contentOf.get(at.source) === 'string') files.set(fk, contentOf.get(at.source));
        out.push({ fp, code: u.code, origin: 'library',
          ref: { package: owner.name, version: owner.version, file: rel, line: at.line }, ...(pos.length ? { pos } : {}) });
      }
    }
  }
  stats.entriesAdded = out.length;
  const used = new Set(out.map((e) => fileKey(e.ref.package, e.ref.version, e.ref.file)));
  const keptFiles = [...files].filter(([k]) => used.has(k)).map(([k, source]) => {
    const e = out.find((x) => fileKey(x.ref.package, x.ref.version, x.ref.file) === k).ref;
    return { package: e.package, version: e.version, path: e.file, source };
  });
  stats.files = keptFiles.length;
  return { entries: out, files: keptFiles, stats };
}

/** Install `specs` (`name@version`) into a scratch directory and return their package dirs. */
export function installPackages(specs, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sourcemedic-pkgs-')) } = {}) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sourcemedic-index-scratch', private: true }));
  execFileSync('npm', ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', ...specs], { cwd: dir, stdio: 'ignore' });
  // `alias@npm:react@17` installs as `node_modules/alias`.
  return specs.map((spec) => {
    const name = spec.startsWith('@') ? `@${spec.slice(1).split('@')[0]}` : spec.split('@')[0];
    return path.join(dir, 'node_modules', name);
  }).filter((d) => fs.existsSync(path.join(d, 'package.json')));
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
    for (const f of res.files || []) index.addFile(f);
    all.push({ ...res.stats, added });
    onPackage?.({ ...res.stats, added });
  }
  index.save(file);
  return { entries: index.size, packages: all };
}
