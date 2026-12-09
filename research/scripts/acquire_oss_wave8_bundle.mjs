#!/usr/bin/env node
/**
 * Acquire brand-new, strictly zero-contamination Wave 8 UI/browser/framework npm packages
 * into `.local/sourcemedic-wave8-oss/`.
 *
 * Saves per acquired package:
 *   - `source/...`                : Clean first-party authored JS/TS/JSX/TSX source files (+ `__dts_types__.ts`)
 *   - `unmin/bundle.unmin.js`     : Unminified ESM bundle (bare deps externalized)
 *   - `unmin/bundle.unmin.js.map` : Exact v3 source map with embedded `sourcesContent`
 *   - `acquisition.json`          : Package metadata (pkg, slug, repo, version, license, domain, bytes, files)
 *
 * Does NOT extract training clusters. Immediately removes tarballs and scratch dirs to keep disk small.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');

const ALLOWED_LICENSES = new Set([
  'MIT', 'APACHE-2.0', 'ISC', 'BSD-2-CLAUSE', 'BSD-3-CLAUSE',
  'BSD', '0BSD', 'UNLICENSE', 'CC0-1.0', 'BLUEOAK-1.0.0', 'WTFPL',
]);

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: true,
  plugins: [
    'jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
    'topLevelAwait', 'decorators-legacy', 'importAttributes',
  ],
};

function pkgSlug(pkgName) {
  return pkgName.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9._-]+/g, '__');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function loadBlocklist(blocklistPath) {
  const data = JSON.parse(fs.readFileSync(blocklistPath, 'utf8'));
  return {
    exact: new Set((data.exact || []).map((s) => String(s).toLowerCase())),
    repoTails: new Set((data.repo_tails || []).map((s) => String(s).toLowerCase())),
    forbiddenPrefixes: (data.forbidden_prefixes || []).map((s) => String(s).toLowerCase()),
    forbiddenSubstrings: (data.forbidden_substrings || []).map((s) => String(s).toLowerCase()),
    genericTails: new Set((data.generic_tails || []).map((s) => String(s).toLowerCase())),
  };
}

function assertNotExcluded(pkgName, bl) {
  const raw = pkgName.toLowerCase().trim();
  if (!raw || raw.startsWith('@types/')) {
    throw new Error(`EXCLUSION VIOLATION (invalid/types): ${pkgName}`);
  }
  const slug = pkgSlug(raw);
  const npmSlug = `npm__${slug}`;
  const unscoped = raw.includes('/') ? raw.split('/').pop() : raw;

  for (const cand of [raw, slug, npmSlug]) {
    if (bl.exact.has(cand)) {
      throw new Error(`EXCLUSION VIOLATION (exact): ${pkgName} matches ${cand}`);
    }
    for (const pref of bl.forbiddenPrefixes) {
      if (cand.startsWith(pref)) throw new Error(`EXCLUSION VIOLATION (prefix): ${pkgName}`);
    }
    for (const sub of bl.forbiddenSubstrings) {
      if (cand.includes(sub)) throw new Error(`EXCLUSION VIOLATION (substring): ${pkgName}`);
    }
  }
  if (!raw.includes('/')) {
    if (bl.exact.has(unscoped) || bl.repoTails.has(unscoped)) {
      throw new Error(`EXCLUSION VIOLATION (unscoped): ${pkgName}`);
    }
  } else if (!bl.genericTails.has(unscoped) && (bl.exact.has(unscoped) || bl.repoTails.has(unscoped))) {
    throw new Error(`EXCLUSION VIOLATION (scoped-tail): ${pkgName}`);
  }
  if (bl.repoTails.has(raw) || bl.repoTails.has(slug)) {
    throw new Error(`EXCLUSION VIOLATION (tail): ${pkgName}`);
  }
}

function isAllowedLicense(rawLicense) {
  let str = '';
  if (typeof rawLicense === 'string') str = rawLicense;
  else if (rawLicense && typeof rawLicense.type === 'string') str = rawLicense.type;
  else return false;
  const clean = str.replace(/[()]/g, ' ').trim().toUpperCase();
  if (!clean) return false;
  if (clean.includes(' OR ')) {
    return clean.split(/\s+OR\s+/).some((part) => ALLOWED_LICENSES.has(part.trim()));
  }
  if (clean.includes(' AND ')) {
    return clean.split(/\s+AND\s+/).every((part) => ALLOWED_LICENSES.has(part.trim()));
  }
  return ALLOWED_LICENSES.has(clean);
}

async function fetchJson(url, retries = 2) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15_000);
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadFile(url, dest, retries = 2) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 25_000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 25_000_000) throw new Error(`tarball_too_large:${buf.length}`);
      fs.writeFileSync(dest, buf);
      return buf.length;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

function isLikelyMinified(code) {
  if (!code || code.length < 40) return true;
  const lines = code.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return true;
  const avgLen = code.length / lines.length;
  const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 0);
  if (lines.length < 6 && code.length > 800) return true;
  if (avgLen > 240) return true;
  if (maxLen > 4000 && avgLen > 140) return true;
  return false;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function resolveExportTarget(exp) {
  if (!exp) return [];
  if (typeof exp === 'string') return [exp];
  if (typeof exp === 'object') {
    const out = [];
    for (const key of ['import', 'browser', 'module', 'default', 'node', 'require']) {
      if (exp[key]) out.push(...resolveExportTarget(exp[key]));
    }
    return out;
  }
  return [];
}

function extractSourcesFromMaps(pkgRoot) {
  const mapFiles = walkFiles(pkgRoot)
    .filter((f) => /\.(m?js|cjs)\.map$/.test(f) && !f.includes('.umd.') && !f.includes('.iife.'))
    .sort((a, b) => {
      const score = (p) => (p.includes('esm') || p.includes('index') ? 0 : 1);
      return score(a) - score(b) || fs.statSync(b).size - fs.statSync(a).size;
    });
  if (!mapFiles.length) return [];

  const mapSrcRoot = path.join(pkgRoot, '__map_src__');
  const extractedEntries = [];
  for (const mf of mapFiles.slice(0, 3)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(mf, 'utf8'));
    } catch { continue; }
    const sources = parsed.sources || [];
    const contents = parsed.sourcesContent || [];
    if (!sources.length || contents.filter((c) => typeof c === 'string' && !isLikelyMinified(c)).length < 1) continue;

    const cleaned = [];
    for (let i = 0; i < sources.length; i++) {
      const txt = contents[i];
      if (typeof txt !== 'string' || txt.length < 30 || isLikelyMinified(txt)) continue;
      let rel = String(sources[i] || '').replace(/\\/g, '/').replace(/^webpack:\/\/[^/]*\//, '').replace(/^file:\/\/\//, '');
      if (rel.includes('node_modules')) continue;
      rel = rel.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '');
      if (!rel || !/\.(ts|tsx|js|mjs|jsx)$/.test(rel)) continue;
      cleaned.push({ rel, txt });
    }
    if (!cleaned.length) continue;

    const subRoot = path.join(mapSrcRoot, `m${extractedEntries.length}`);
    fs.mkdirSync(subRoot, { recursive: true });
    for (const item of cleaned) {
      const dest = path.join(subRoot, item.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, item.txt);
    }
    const entryGuess =
      cleaned.find((c) => /(^|\/)index\.(ts|tsx|js|mjs|jsx)$/.test(c.rel)) ||
      cleaned.at(-1);
    if (entryGuess) {
      extractedEntries.push({
        path: path.join(subRoot, entryGuess.rel),
        rel: `map_src/${entryGuess.rel}`,
        priority: 1.5,
      });
    }
  }
  return extractedEntries;
}

function discoverEntryCandidates(pkgRoot, pkgJson) {
  const candidates = [];
  const seen = new Set();
  const add = (relPath, priority) => {
    if (!relPath || typeof relPath !== 'string') return;
    const full = path.resolve(pkgRoot, relPath);
    if (!full.startsWith(pkgRoot) || seen.has(full)) return;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return;
    if (full.endsWith('.d.ts') || full.endsWith('.d.mts') || full.endsWith('.min.js') || full.endsWith('.min.mjs')) return;
    if (!/\.(ts|tsx|js|mjs|cjs|jsx)$/.test(full)) return;
    const code = fs.readFileSync(full, 'utf8');
    if (isLikelyMinified(code)) return;
    seen.add(full);
    candidates.push({ path: full, rel: path.relative(pkgRoot, full), priority });
  };

  for (const rel of [
    'src/index.ts', 'src/index.tsx', 'src/index.js', 'src/index.mjs', 'src/index.jsx',
    'src/mod.ts', 'src/main.ts', 'src/main.js',
  ]) {
    add(rel, 1);
  }
  for (const mCand of extractSourcesFromMaps(pkgRoot)) {
    if (!seen.has(mCand.path)) {
      seen.add(mCand.path);
      candidates.push(mCand);
    }
  }
  const exportsField = pkgJson.exports;
  if (typeof exportsField === 'string') {
    add(exportsField, 2);
  } else if (exportsField && typeof exportsField === 'object') {
    if (exportsField['.']) {
      for (const t of resolveExportTarget(exportsField['.'])) add(t, 2);
    } else {
      for (const t of resolveExportTarget(exportsField)) add(t, 2);
    }
  }
  if (typeof pkgJson.module === 'string') add(pkgJson.module, 3);
  if (typeof pkgJson.jsnext === 'string') add(pkgJson.jsnext, 3);
  if (typeof pkgJson.browser === 'string') add(pkgJson.browser, 4);
  if (typeof pkgJson.main === 'string') add(pkgJson.main, 5);
  for (const fallback of ['index.js', 'index.mjs', 'dist/index.mjs', 'dist/index.js', 'esm/index.js', 'lib/index.js', 'es/index.js']) {
    add(fallback, 6);
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

function makeExternalPlugin(pkgRoot, pkgJson) {
  const pkgName = pkgJson.name || '';
  return {
    name: 'externalize-bare-deps',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point') return null;
        if (args.path.startsWith('#')) return null;
        if (pkgName && (args.path === pkgName || args.path.startsWith(pkgName + '/'))) {
          return null;
        }
        return { path: args.path, external: true };
      });
    },
  };
}

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/[#@]\s*sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function countBundleStructure(code) {
  let ast;
  try {
    ast = babelParse(code, PURE_JS_PARSE_OPTS);
  } catch {
    return { fnCount: 0, classCount: 0, propCount: 0 };
  }
  let fnCount = 0;
  let classCount = 0;
  const props = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (
      (node.type === 'FunctionDeclaration' && node.id?.name) ||
      node.type === 'ClassMethod' ||
      node.type === 'ObjectMethod'
    ) {
      fnCount++;
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' &&
      (node.init?.type === 'FunctionExpression' || node.init?.type === 'ArrowFunctionExpression')) {
      fnCount++;
    } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      classCount++;
    } else if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
      if (/^[a-z][A-Za-z0-9_]{2,}$/.test(node.property.name)) props.add(node.property.name);
    }
    for (const k of VISITOR_KEYS[node.type] || []) {
      const v = node[k];
      if (Array.isArray(v)) {
        for (const c of v) walk(c);
      } else if (v && typeof v === 'object') {
        walk(v);
      }
    }
  };
  walk(ast.program);
  return { fnCount, classCount, propCount: props.size };
}

function normalizeSourceRel(rawPath, idx) {
  let rel = String(rawPath || `src/file_${idx}.js`)
    .replace(/\\/g, '/')
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^file:\/\/\//, '')
    .replace(/^(\.\.\/)+/, '')
    .replace(/^pkg\/package\//, '')
    .replace(/^package\//, '')
    .replace(/^__map_src__\/m\d+\//, '')
    .replace(/^\.\//, '');
  if (!rel || rel.startsWith('/')) rel = `src/file_${idx}.js`;
  return rel;
}

async function buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir) {
  const extPlugin = makeExternalPlugin(pkgRoot, pkgJson);
  for (const cand of candidates) {
    const unminOut = path.join(workDir, 'bundle.unmin.js');
    try {
      await esbuild.build({
        entryPoints: [cand.path],
        bundle: true,
        minify: false,
        sourcemap: 'external',
        sourcesContent: true,
        format: 'esm',
        target: 'es2020',
        jsx: 'transform',
        plugins: [extPlugin],
        outfile: unminOut,
        logLevel: 'silent',
      });
      const code = stripSmComment(fs.readFileSync(unminOut, 'utf8'));
      const map = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
      if (code.length >= 3000 && code.length <= 220_000) {
        return { entryRel: cand.rel, unminCode: code, unminMap: map };
      }

      // If package is > 220KB, build a bounded multi-module barrel from its cleanest source modules
      if (code.length > 220_000) {
        const firstPartyFiles = walkFiles(pkgRoot)
          .filter((f) => /\.(ts|tsx|js|mjs|jsx)$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.d.mts') && !f.endsWith('.min.js'))
          .filter((f) => {
            const rel = path.relative(pkgRoot, f);
            if (/^(test|tests|__tests__|spec|bench|benchmark|examples?|docs?|scripts?|cjs|umd)\//i.test(rel)) return false;
            const sz = fs.statSync(f).size;
            return sz >= 1500 && sz <= 75_000 && !isLikelyMinified(fs.readFileSync(f, 'utf8'));
          })
          .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);

        if (firstPartyFiles.length >= 2) {
          const picked = [];
          let acc = 0;
          for (const f of firstPartyFiles) {
            const sz = fs.statSync(f).size;
            if (acc + sz > 120_000) continue;
            picked.push(f);
            acc += sz;
            if (picked.length >= 16) break;
          }
          if (picked.length >= 2) {
            const barrelPath = path.join(pkgRoot, '__sm_barrel__.js');
            const barrelSrc = picked.map((f, idx) => {
              const rel = './' + path.relative(pkgRoot, f).replace(/\\/g, '/');
              return `export * as _m${idx} from ${JSON.stringify(rel)};`;
            }).join('\n') + '\n';
            fs.writeFileSync(barrelPath, barrelSrc);
            try {
              await esbuild.build({
                entryPoints: [barrelPath],
                bundle: true,
                minify: false,
                sourcemap: 'external',
                sourcesContent: true,
                format: 'esm',
                target: 'es2020',
                jsx: 'transform',
                plugins: [extPlugin],
                outfile: unminOut,
                logLevel: 'silent',
              });
              const bCode = stripSmComment(fs.readFileSync(unminOut, 'utf8'));
              const bMap = JSON.parse(fs.readFileSync(unminOut + '.map', 'utf8'));
              fs.rmSync(barrelPath, { force: true });
              if (bCode.length >= 3000 && bCode.length <= 220_000) {
                return { entryRel: `__sm_barrel__(${picked.length} modules)`, unminCode: bCode, unminMap: bMap };
              }
            } catch {
              fs.rmSync(barrelPath, { force: true });
            }
          }
        }
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

function exportRawSourcesAndTypes(pkgRoot, unminMap, sourceDir) {
  fs.mkdirSync(sourceDir, { recursive: true });
  const sources = unminMap.sources || [];
  const contents = unminMap.sourcesContent || [];
  const written = [];
  const seenRel = new Set();
  let totalCleanBytes = 0;
  let cleanInRange = 0;

  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 40) continue;
    if (isLikelyMinified(txt)) continue;
    const rawPath = String(sources[i] || '');
    if (rawPath.includes('__sm_barrel__') || rawPath.includes('node_modules')) continue;

    let rel = normalizeSourceRel(rawPath, i);
    while (seenRel.has(rel)) {
      const ext = path.extname(rel) || '.js';
      const stem = rel.slice(0, rel.length - ext.length);
      rel = `${stem}_${i}${ext}`;
    }
    seenRel.add(rel);

    const dest = path.join(sourceDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, txt, 'utf8');
    written.push({ rel, bytes: txt.length, sha256: sha256(txt).slice(0, 16) });
    totalCleanBytes += txt.length;
    if (txt.length >= 1000 && txt.length <= 120_000) cleanInRange++;
  }

  // Also export .d.ts type declarations if present (helpful for downstream TS type recovery)
  const dtsFiles = walkFiles(pkgRoot).filter((f) => /\.(d\.ts|d\.mts)$/.test(f));
  const dtsChunks = [];
  let dtsBytes = 0;
  for (const fp of dtsFiles) {
    if (dtsBytes > 250_000) break;
    const txt = fs.readFileSync(fp, 'utf8');
    if (isLikelyMinified(txt)) continue;
    if (/(?:interface|type)\s+[A-Z]/.test(txt)) {
      const rel = path.relative(pkgRoot, fp).replace(/\\/g, '/');
      dtsChunks.push(`// from ${rel}\n${txt}`);
      dtsBytes += txt.length;
    }
  }
  if (dtsChunks.length) {
    fs.writeFileSync(path.join(sourceDir, '__dts_types__.ts'), dtsChunks.join('\n\n'), 'utf8');
  }

  return { files: written, totalCleanBytes, cleanInRange, hasDts: dtsChunks.length > 0 };
}

async function processPackage(cand, outRoot, bl) {
  const pkgName = cand.pkg;
  const domain = cand.domain || 'ui_browser';
  assertNotExcluded(pkgName, bl);
  const slug = pkgSlug(pkgName);
  const pkgDir = path.join(outRoot, slug);
  const acqPath = path.join(pkgDir, 'acquisition.json');

  if (fs.existsSync(acqPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(acqPath, 'utf8'));
      if (prev.ok && fs.existsSync(path.join(pkgDir, 'unmin', 'bundle.unmin.js'))) return prev;
    } catch { /* retry */ }
  }

  const meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`);
  const version = meta.version;
  const license = typeof meta.license === 'string' ? meta.license : (meta.license?.type || 'UNKNOWN');
  if (!isAllowedLicense(meta.license)) {
    return { pkg: pkgName, slug, domain, ok: false, reason: `disallowed_license:${license}` };
  }
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl) return { pkg: pkgName, slug, domain, ok: false, reason: 'missing_tarball' };

  fs.mkdirSync(pkgDir, { recursive: true });
  const tgzPath = path.join(pkgDir, 'package.tgz');
  const extractDir = path.join(pkgDir, 'pkg');
  const workDir = path.join(pkgDir, 'work');

  try {
    await downloadFile(tarballUrl, tgzPath);
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'ignore', timeout: 20_000 });

    const pkgRoot = path.join(extractDir, 'package');
    const pkgJsonPath = path.join(pkgRoot, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, domain, ok: false, reason: 'missing_package_json' };
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const candidates = discoverEntryCandidates(pkgRoot, pkgJson);
    if (!candidates.length) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, domain, ok: false, reason: 'no_unminified_entry' };
    }

    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    const built = await buildBoundedBundle(pkgRoot, pkgJson, candidates, workDir);
    if (!built) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, domain, ok: false, reason: 'esbuild_failed_or_size_out_of_range' };
    }

    // Verify real code structure (not a data-only blob or tiny re-export stub)
    const struct = countBundleStructure(built.unminCode);
    if (struct.fnCount < 3) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return { pkg: pkgName, slug, domain, ok: false, reason: `too_few_functions:${struct.fnCount}` };
    }

    const sourceDir = path.join(pkgDir, 'source');
    const exported = exportRawSourcesAndTypes(pkgRoot, built.unminMap, sourceDir);
    if (exported.files.length < 1 || exported.totalCleanBytes < 3072 || exported.cleanInRange < 1) {
      fs.rmSync(pkgDir, { recursive: true, force: true });
      return {
        pkg: pkgName,
        slug,
        domain,
        ok: false,
        reason: `raw_source_too_small:files=${exported.files.length}:bytes=${exported.totalCleanBytes}`,
      };
    }

    // Save unminified bundle + exact source map for downstream 7-profile compilation
    const unminDir = path.join(pkgDir, 'unmin');
    fs.mkdirSync(unminDir, { recursive: true });
    fs.writeFileSync(path.join(unminDir, 'bundle.unmin.js'), built.unminCode + '\n', 'utf8');
    fs.writeFileSync(path.join(unminDir, 'bundle.unmin.js.map'), JSON.stringify(built.unminMap), 'utf8');

    const receipt = {
      ok: true,
      pkg: pkgName,
      slug,
      repo: `npm__${slug}`,
      domain,
      version,
      license,
      entry: built.entryRel,
      unmin_bytes: built.unminCode.length,
      raw_source_bytes: exported.totalCleanBytes,
      first_party_files: exported.files.length,
      has_dts: exported.hasDts,
      fn_count: struct.fnCount,
      class_count: struct.classCount,
      prop_count: struct.propCount,
      source_files: exported.files.map((f) => f.rel),
    };
    fs.writeFileSync(acqPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    return receipt;
  } finally {
    fs.rmSync(tgzPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };

  const outRoot = path.resolve(getArg('--out-dir', '.local/sourcemedic-wave8-oss'));
  const candidatesFile = path.resolve(getArg('--candidates-file', path.join(outRoot, 'candidates.json')));
  const blocklistFile = path.resolve(getArg('--blocklist-file', path.join(outRoot, 'blocklist_resolved.json')));
  const maxPackages = Number(getArg('--max-packages', '140'));
  const concurrency = Math.max(1, Number(getArg('--concurrency', '6')));

  const bl = loadBlocklist(blocklistFile);
  const candData = JSON.parse(fs.readFileSync(candidatesFile, 'utf8'));
  const candidates = candData.candidates || [];

  // Strict upfront blocklist verification on EVERY candidate
  for (const c of candidates) assertNotExcluded(c.pkg, bl);

  fs.mkdirSync(outRoot, { recursive: true });
  const results = [];
  let okCount = 0;
  let cursor = 0;

  async function worker() {
    while (true) {
      if (okCount >= maxPackages) return;
      const idx = cursor++;
      if (idx >= candidates.length) return;
      const cand = candidates[idx];
      try {
        const r = await processPackage(cand, outRoot, bl);
        results.push(r);
        if (r.ok) {
          okCount++;
          console.log(
            `[ok ${okCount}/${maxPackages} | tried ${results.length}] ${cand.pkg} v${r.version} (${r.license}) ` +
            `[${r.domain}] files=${r.first_party_files} src=${(r.raw_source_bytes / 1024).toFixed(1)}KB ` +
            `unmin=${(r.unmin_bytes / 1024).toFixed(1)}KB fns=${r.fn_count} props=${r.prop_count}`,
          );
        } else if (results.length % 15 === 0) {
          console.log(`[skip | ok ${okCount}/${maxPackages} | tried ${results.length}] ${cand.pkg}: ${r.reason}`);
        }
      } catch (err) {
        results.push({ pkg: cand.pkg, domain: cand.domain, ok: false, reason: String(err.message || err).slice(0, 140) });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  // Merge with any previously acquired ok packages on disk so reruns never lose entries
  const bySlug = new Map();
  for (const ent of fs.readdirSync(outRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const ap = path.join(outRoot, ent.name, 'acquisition.json');
    if (!fs.existsSync(ap)) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(ap, 'utf8'));
      if (rec.ok && rec.slug) bySlug.set(rec.slug, rec);
    } catch { /* ignore */ }
  }
  for (const r of results) {
    if (r.ok && r.slug) bySlug.set(r.slug, r);
  }
  const okList = [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const byDomain = {};
  for (const r of okList) {
    byDomain[r.domain] = (byDomain[r.domain] || 0) + 1;
  }
  const multiFileCount = okList.filter((r) => r.first_party_files >= 2).length;

  const summary = {
    wave: 'sourcemedic-wave8-oss',
    total_attempted: results.length,
    ok_packages: okList.length,
    failed_packages: results.filter((r) => !r.ok).length,
    multi_file_packages: multiFileCount,
    total_raw_source_bytes: okList.reduce((s, r) => s + (r.raw_source_bytes || 0), 0),
    by_domain: byDomain,
    blocklist_exact_checked: bl.exact.size,
    packages: okList,
  };
  fs.writeFileSync(path.join(outRoot, 'acquisition_manifest.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log('\nWAVE8 ACQUISITION SUMMARY:', JSON.stringify({
    total_attempted: summary.total_attempted,
    ok_packages: summary.ok_packages,
    failed_packages: summary.failed_packages,
    multi_file_packages: summary.multi_file_packages,
    total_raw_source_mb: Number((summary.total_raw_source_bytes / 1e6).toFixed(2)),
    by_domain: summary.by_domain,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
