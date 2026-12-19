#!/usr/bin/env node
/**
 * Build the zero-contamination, repo-disjoint `sourcemedic.architect.v1` SFT, RL, and Held-Out Eval
 * datasets across:
 *   1. Fresh multi-subsystem Web Apps / SPAs (`.local/sourcemedic-architect-spas/{train,eval}`)
 *   2. Fresh real browser/frontend OSS packages (`.local/sourcemedic-architect-oss-apps`)
 *   3. Existing multi-file on-disk OSS waves (`.local/sourcemedic-{oss-wave5..wave12-oss,v2-fresh-oss,wave8-apps}`)
 *
 * Emits 3 canonical prompt regimes using `service/src/module_architect.mjs` verbatim:
 *   - `architect_v1`: standard 1-shot Architect (`<= 48` modules)
 *   - `architect_v1_perturbed`: counterfactual under/over-segmented bundles supervising real `split` & `merge`
 *   - `subsystem_stage_a`: 2-level hierarchical Stage-A (`SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT`) for mega-bundles
 *
 * Output directory: `.local/sourcemedic-architect-v1/`
 *   - `train_sft.jsonl`
 *   - `train_rl.jsonl`
 *   - `eval_architect.jsonl`
 *   - `manifest.json`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceMap, originalPositionFor } from '../../service/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';
import { dispatch } from '../../service/src/ast_rpc_daemon.mjs';
import { lexJs, alignTokens } from '../../service/src/source_map_tools.mjs';
import {
  ARCHITECT_RESPONSE_SCHEMA,
  ARCHITECT_SCHEMA_VERSION,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  buildArchitectMessages,
  buildSubsystemArchitectMessages,
  buildUnitAliasTables,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  sanitizeModulePath,
} from '../../service/src/module_architect.mjs';
import { gradeArchitectPlan, gradeSubsystemPlan } from './architect_grader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-v1');
fs.mkdirSync(OUT_DIR, { recursive: true });

// ===================== Zero-Contamination Repo Exclusion =====================
function loadForbiddenRepos() {
  const forbidden = new Set([
    // Benchmarks & Chrome v0 / Wide Bench / Bench-v2 known apps
    'immer', 'dashy', 'nerimity', 'excalidraw', 'tldraw', 'codemirror', 'monaco', 'preact', 'zustand',
    'redux', 'lodash', 'moment', 'dayjs', 'axios', 'marked', 'dompurify', 'zod', 'yup', 'ajv',
    'knitting', 'ledger-reconciler', 'svg-dag-editor', 'kanban-board', 'invoice-calc',
  ]);
  const addTok = (s) => {
    const clean = String(s || '').toLowerCase().trim();
    if (!clean) return;
    forbidden.add(clean);
    const tail = clean.split('/').pop()?.replace(/\.git$/, '');
    if (tail && tail.length >= 2) forbidden.add(tail);
  };

  // Bench-v2 manifest
  const benchV2 = path.join(REPO_ROOT, '.local', 'bench-v2-corpus', 'manifest.json');
  if (fs.existsSync(benchV2)) {
    const raw = fs.readFileSync(benchV2, 'utf8');
    for (const m of raw.matchAll(/"(?:repo|name|slug|package|id)"\s*:\s*"([^"]+)"/g)) addTok(m[1]);
  }
  // Vitamin DIVERSITY / wave_100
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
  // Wide Bench & v0 benchmarks
  for (const dir of ['benchmarks/v0', 'benchmarks/wide_bench', 'research/benchmarks']) {
    const full = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full)) {
      if (f.endsWith('.json') || f.endsWith('.mjs')) {
        const txt = fs.readFileSync(path.join(full, f), 'utf8').slice(0, 120000);
        for (const m of txt.matchAll(/"(?:repo|name|app|slug)"\s*:\s*"([a-zA-Z0-9._/@-]{3,60})"/g)) addTok(m[1]);
      }
    }
  }
  return forbidden;
}

function canonicalRepoBucket(rawName) {
  let s = String(rawName || '').toLowerCase().trim();
  for (const pfx of ['npm__', 'w8app__', 'w9app__', 'w10app__', 'w11app__', 'w12app__', 'v7app__', 'oss__', 'spa__']) {
    if (s.startsWith(pfx)) s = s.slice(pfx.length);
  }
  s = s.replace(/--(?:esbuild|terser|webpack|rollup|vite|closure|swc|babel|obf|iife|esm|cjs).*$/i, '');
  s = s.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'unknown';
}

function assignRepoSplit(bucket) {
  const h = crypto.createHash('sha256').update(`architect-v1:${bucket}`).digest();
  const r = h.readUInt32BE(0) / 0xffffffff;
  if (r < 0.14) return 'eval';
  if (r < 0.36) return 'train_rl';
  return 'train_sft';
}

// ===================== Source-Map Ground-Truth Alignment =====================
function buildLineIndex(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: Math.max(0, offset - lineStarts[lo]) };
}

const STRIP_WRAPPER_DIRS_RE = /^(?:src|lib|esm|es|dist|cjs|build|pkg|package|work|tmp)\//i;

function stripWrapperDirs(rel) {
  let s = String(rel || '');
  while (STRIP_WRAPPER_DIRS_RE.test(s)) s = s.replace(STRIP_WRAPPER_DIRS_RE, '');
  return s;
}

function normalizeGtSourcePath(rawSource, { ext = '.js', ownPkgPrefix = '' } = {}) {
  let s = String(rawSource || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  s = s.replace(/^webpack:\/\/[^/]*\//i, '').replace(/^file:\/\/\//i, '');
  while (s.startsWith('../')) s = s.slice(3);
  while (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('webpack/') || s.includes('entry_wrap.js') || s.startsWith('virtual:')) return null;

  if (ownPkgPrefix && s.includes(ownPkgPrefix)) {
    const idx = s.indexOf(ownPkgPrefix);
    s = stripWrapperDirs(s.slice(idx + ownPkgPrefix.length));
    return { path: sanitizeModulePath(`src/${s}`, { ext }), isVendor: false };
  }
  if (s.includes('node_modules/')) {
    const idx = s.lastIndexOf('node_modules/');
    const tail = s.slice(idx + 'node_modules/'.length);
    return { path: sanitizeModulePath(`src/vendor/${tail}`, { ext }), isVendor: true };
  }
  s = stripWrapperDirs(s);
  const clean = sanitizeModulePath(`src/${s}`, { ext });
  return { path: clean, isVendor: false };
}

function mapUnitsToGtFiles(shippedCode, liftedCode, smapJson, modules, { ext = '.js', ownPkgPrefix = '' } = {}) {
  const trace = new TraceMap(smapJson);
  const shipLines = buildLineIndex(shippedCode);
  const shipToks = lexJs(shippedCode);
  const liftToks = lexJs(liftedCode);
  if (!shipToks?.length || !liftToks?.length) return { unitGtPaths: {}, unitGtVendor: {}, sourceContentByNorm: {} };

  const pairs = alignTokens(liftToks, shipToks);
  // Build sorted array of { liftStart, shipStart } for binary search
  const anchors = [];
  for (const [li, si] of pairs) {
    const lt = liftToks[li];
    const st = shipToks[si];
    if (lt && st && Number.isInteger(lt.start) && Number.isInteger(st.start)) {
      anchors.push([lt.start, st.start]);
    }
  }
  anchors.sort((a, b) => a[0] - b[0]);

  const sourceContentByNorm = {};
  const rawSources = smapJson.sources || [];
  const rawContents = smapJson.sourcesContent || [];
  for (let i = 0; i < rawSources.length; i++) {
    const norm = normalizeGtSourcePath(rawSources[i], { ext, ownPkgPrefix });
    if (norm && typeof rawContents[i] === 'string' && !sourceContentByNorm[norm.path]) {
      sourceContentByNorm[norm.path] = rawContents[i];
    }
  }

  const lookupShipped = (liftOff) => {
    if (!anchors.length) return -1;
    let lo = 0;
    let hi = anchors.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid][0] < liftOff) lo = mid + 1;
      else hi = mid;
    }
    return anchors[lo]?.[1] ?? -1;
  };

  const unitGtPaths = {};
  const unitGtVendor = {};

  for (const m of modules) {
    for (const sl of (m.slots || [])) {
      const uid = sl.unitId;
      if (!uid || !Number.isInteger(sl.start) || !Number.isInteger(sl.end)) continue;
      // Sample up to 7 points across the unit's lifted span and take majority GT source file
      const votes = new Map();
      const vendorVotes = new Map();
      const span = Math.max(1, sl.end - sl.start);
      const steps = 7;
      for (let k = 0; k < steps; k++) {
        const lPos = sl.start + Math.floor((span * k) / steps);
        const sPos = lookupShipped(lPos);
        if (sPos < 0 || sPos >= shippedCode.length) continue;
        const lc = offsetToLineCol(shipLines, sPos);
        const orig = originalPositionFor(trace, lc);
        if (!orig?.source) continue;
        const norm = normalizeGtSourcePath(orig.source, { ext, ownPkgPrefix });
        if (!norm) continue;
        votes.set(norm.path, (votes.get(norm.path) || 0) + 1);
        vendorVotes.set(norm.path, norm.isVendor);
      }
      if (votes.size) {
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
        unitGtPaths[uid] = best;
        unitGtVendor[uid] = Boolean(vendorVotes.get(best));
      }
    }
  }
  return { unitGtPaths, unitGtVendor, sourceContentByNorm };
}

function extractGroundedSummary(gtPath, sourceContent, modMeta) {
  // 1. Try top JSDoc / file docblock from original source
  if (typeof sourceContent === 'string' && sourceContent.trim()) {
    const docMatch = sourceContent.slice(0, 600).match(/\/\*\*([\s\S]{15,280}?)\*\//);
    if (docMatch) {
      const cleaned = docMatch[1]
        .replace(/^\s*\*\s?/gm, ' ')
        .replace(/@\w+[\s\S]*$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length >= 18 && cleaned.length <= 180 && !/copyright|license|mit\b|apache/i.test(cleaned)) {
        return cleaned.endsWith('.') ? cleaned : `${cleaned}.`;
      }
    }
  }
  // 2. Synthesize crisp grounded 1-sentence summary from real path + clues/exports
  const rel = String(gtPath || '').replace(/^src\//, '').replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  const parts = rel.split('/').filter(Boolean);
  const area = parts.length >= 2 ? parts.slice(0, -1).join(' / ').replace(/[-_]/g, ' ') : 'application';
  const leaf = (parts[parts.length - 1] || 'module').replace(/[-_]/g, ' ');
  const clues = modMeta?.clues || {};
  const exps = (modMeta?.exports || []).filter((e) => e.length >= 3).slice(0, 3);
  const eps = (clues.endpoints || []).slice(0, 2);
  const comps = (clues.componentNames || []).slice(0, 2);
  if (eps.length) return `Handles ${area} ${leaf} requests against ${eps.join(', ')}.`;
  if (comps.length) return `Implements ${area} ${leaf} UI behavior for ${comps.join(', ')}.`;
  if (exps.length) return `Provides ${area} ${leaf} functionality exporting ${exps.join(', ')}.`;
  return `Implements ${area} ${leaf} logic and internal helpers.`;
}

function synthesizeGroundTruthPlan(modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext = '.js', allowSplit = true, allowMerge = true } = {}) {
  const { idToAlias } = buildUnitAliasTables(modules);
  const toAlias = (uid) => idToAlias.get(uid) || uid;
  const nonLib = modules.filter((m) => !m.library);
  const rename = {};
  const merge = [];
  const split = [];
  const usedPaths = new Set(modules.filter((m) => m.library).map((m) => m.path));

  // First analyze each module's unit -> GT file breakdown
  const modAnalysis = new Map();
  for (const m of nonLib) {
    const byGt = new Map();
    for (const uid of (m.unitIds || [])) {
      const gt = unitGtPaths[uid];
      if (!gt) continue;
      if (!byGt.has(gt)) byGt.set(gt, []);
      byGt.get(gt).push(uid);
    }
    const ranked = [...byGt.entries()].sort((a, b) => b[1].length - a[1].length);
    const majPath = ranked[0]?.[0] || null;
    const majCount = ranked[0]?.[1]?.length || 0;
    const totalMapped = [...byGt.values()].reduce((s, a) => s + a.length, 0);
    modAnalysis.set(m.id, { mod: m, byGt, ranked, majPath, majCount, totalMapped });
  }

  const splitModIds = new Set();

  // 1. Identify clean Splits:
  //    (a) Exact file-level split when a deterministic module mixes >= 2 distinct non-vendor GT files
  //        with >= 2 units each, OR
  //    (b) Subsystem-directory split when a module mixes >= 2 distinct top-level directories
  //        (e.g. `src/player/*` + `src/billing/*`) with >= 2 units each!
  if (allowSplit) {
    for (const m of nonLib) {
      const info = modAnalysis.get(m.id);
      if (!info || info.ranked.length < 2 || (m.unitIds || []).length < 4) continue;
      const significantFiles = info.ranked.filter(([, uids]) => uids.length >= 2 && !unitGtVendor[uids[0]]);
      let chosenGroups = null;
      if (significantFiles.length >= 2 && significantFiles.length <= 6) {
        chosenGroups = significantFiles.map(([gtPath, uids]) => ({ gtPath, uids }));
      } else {
        // Group by top-level directory (`src/<dir>`) when many small sibling files were merged together
        const byDir = new Map();
        for (const [gtPath, uids] of info.ranked) {
          if (unitGtVendor[uids[0]]) continue;
          const parts = gtPath.replace(/^src\//, '').split('/').filter(Boolean);
          const dirKey = parts.length >= 2 ? parts[0] : 'core';
          if (!byDir.has(dirKey)) byDir.set(dirKey, { uids: [], files: new Map() });
          const rec = byDir.get(dirKey);
          rec.uids.push(...uids);
          rec.files.set(gtPath, (rec.files.get(gtPath) || 0) + uids.length);
        }
        const sigDirs = [...byDir.entries()]
          .filter(([, rec]) => rec.uids.length >= 2)
          .sort((a, b) => b[1].uids.length - a[1].uids.length);
        if (sigDirs.length >= 2 && sigDirs.length <= 6) {
          chosenGroups = sigDirs.map(([dirKey, rec]) => {
            const topFile = [...rec.files.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
            const gtPath = rec.files.size === 1 && topFile ? topFile : `src/${dirKey}/${dirKey}-core${ext}`;
            return { gtPath, uids: rec.uids };
          });
        }
      }
      if (chosenGroups && chosenGroups.length >= 2) {
        const groups = [];
        const covered = new Set();
        for (const { gtPath, uids } of chosenGroups) {
          const cleanPath = sanitizeModulePath(gtPath, { ext, usedPaths });
          uids.forEach((u) => covered.add(u));
          groups.push({
            path: cleanPath,
            summary: extractGroundedSummary(cleanPath, sourceContentByNorm[gtPath], m),
            unit_ids: uids.map(toAlias),
          });
        }
        const leftovers = (m.unitIds || []).filter((u) => !covered.has(u));
        if (leftovers.length) groups[0].unit_ids.push(...leftovers.map(toAlias));
        split.push({ mod_id: m.id, groups });
        splitModIds.add(m.id);
      }
    }
  }

  // 2. Identify clean Merges: multiple non-split deterministic modules sharing the EXACT same majority GT path
  const droppedByMerge = new Set();
  const mergedKeeper = new Map(); // gtPath -> keeper modId
  if (allowMerge) {
    for (const m of nonLib) {
      if (splitModIds.has(m.id)) continue;
      const info = modAnalysis.get(m.id);
      if (!info?.majPath || info.totalMapped === 0) continue;
      const purity = info.majCount / info.totalMapped;
      if (purity < 0.65) continue;
      const existingKeeperId = mergedKeeper.get(info.majPath);
      if (!existingKeeperId) {
        mergedKeeper.set(info.majPath, m.id);
      } else {
        const keeper = modAnalysis.get(existingKeeperId).mod;
        const combinedUnits = (keeper.unitIds || []).length + (m.unitIds || []).length;
        const combinedChars = (Number(keeper.charCount) || 0) + (Number(m.charCount) || 0);
        if (combinedUnits <= 28 && combinedChars <= 26000) {
          merge.push([existingKeeperId, m.id]);
          droppedByMerge.add(m.id);
        }
      }
    }
  }

  // 3. Emit Rename + Grounded Summary for every surviving non-library module
  for (const m of nonLib) {
    if (splitModIds.has(m.id) || droppedByMerge.has(m.id)) continue;
    const info = modAnalysis.get(m.id);
    const rawGt = info?.majPath || m.path;
    const cleanPath = sanitizeModulePath(rawGt, { ext, usedPaths });
    rename[m.id] = {
      path: cleanPath,
      summary: extractGroundedSummary(cleanPath, sourceContentByNorm[rawGt], m),
    };
  }

  return { rename, merge, split };
}

function synthesizeStageAGtDirs(subsystems, unitGtPaths) {
  const out = {};
  const subGtDirs = {};
  for (const sub of subsystems) {
    const dirVotes = new Map();
    for (const m of (sub.modules || [])) {
      for (const uid of (m.unitIds || [])) {
        const gt = unitGtPaths[uid];
        if (!gt || gt.startsWith('src/vendor/')) continue;
        const parts = gt.replace(/^src\//, '').split('/').filter(Boolean);
        const topDir = parts.length >= 2 ? `src/${parts[0]}` : `src/${sub.layer || 'core'}`;
        dirVotes.set(topDir, (dirVotes.get(topDir) || 0) + 1);
      }
    }
    const bestDir = [...dirVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || `src/${sub.layer || 'core'}`;
    const label = bestDir.replace(/^src\//, '').replace(/[-_]/g, ' ');
    out[sub.id] = {
      dir: bestDir,
      summary: `Owns ${label} modules and related ${sub.layer || 'core'} logic.`,
    };
    subGtDirs[sub.id] = bestDir;
  }
  return { plan: { subsystems: out }, subGtDirs };
}

// ===================== Bundle Discovery =====================
function collectCandidateBundles(forbidden) {
  const candidates = [];

  // 1. Multi-subsystem SPAs (train + eval)
  const spaRoot = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-spas');
  for (const splitDir of ['train', 'eval']) {
    const sd = path.join(spaRoot, splitDir);
    if (!fs.existsSync(sd)) continue;
    for (const slug of fs.readdirSync(sd).sort()) {
      const metaPath = path.join(sd, slug, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      // Split train SPAs cleanly into 14 train_sft + 4 train_rl; eval stays strictly eval
      let split = 'eval';
      if (splitDir === 'train') {
        const h = crypto.createHash('sha256').update(`spa-rl:${slug}`).digest()[0] / 255;
        split = h < 0.24 ? 'train_rl' : 'train_sft';
      }
      for (const b of (meta.bundles || [])) {
        const jsPath = path.join(sd, slug, b.file);
        const mapPath = path.join(sd, slug, b.map);
        if (!fs.existsSync(jsPath) || !fs.existsSync(mapPath)) continue;
        candidates.push({
          source_kind: meta.mega ? 'architect_spa_mega' : 'architect_spa',
          repo: `spa__${slug}`,
          bucket: `spa__${slug}`,
          split,
          jsPath,
          mapPath,
          filename: `dist/${slug}/${path.basename(b.file)}`,
          pageUrl: meta.pageUrl || '',
          html: meta.html || '',
          siblingBundles: b.siblingBundles || [],
          ownPkgPrefix: '',
          mega: Boolean(meta.mega && b.format === 'esbuild_iife'),
        });
      }
    }
  }

  // 2. Fresh browser OSS packages
  const browserOssRoot = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-oss-apps');
  if (fs.existsSync(browserOssRoot)) {
    for (const slug of fs.readdirSync(browserOssRoot).sort()) {
      const metaPath = path.join(browserOssRoot, slug, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const bucket = canonicalRepoBucket(meta.package || slug);
      if (forbidden.has(bucket) || forbidden.has(String(meta.package || '').toLowerCase())) continue;
      const jsPath = path.join(browserOssRoot, slug, meta.file);
      const mapPath = path.join(browserOssRoot, slug, meta.map);
      if (!fs.existsSync(jsPath) || !fs.existsSync(mapPath)) continue;
      candidates.push({
        source_kind: 'architect_browser_oss',
        repo: meta.package || slug,
        bucket,
        split: assignRepoSplit(bucket),
        jsPath,
        mapPath,
        filename: `dist/${slug}/bundle.js`,
        pageUrl: '',
        html: '',
        siblingBundles: [],
        ownPkgPrefix: meta.pkg_prefix || '',
        mega: (meta.app_source_files || 0) >= 35,
      });
    }
  }

  // 3. Existing multi-file on-disk OSS waves (strictly deduplicated by canonical repo bucket, max 2 profiles/repo!)
  const ossWaveDirs = [
    'sourcemedic-wave12-oss',
    'sourcemedic-wave11-oss',
    'sourcemedic-wave10-oss',
    'sourcemedic-wave9-oss',
    'sourcemedic-wave8-oss',
    'sourcemedic-wave8-apps',
    'sourcemedic-oss-wave7',
    'sourcemedic-v2-fresh-oss',
    'sourcemedic-oss-wave5',
    'sourcemedic-oss-wave5b',
  ];
  const seenPerBucket = new Map();
  for (const wdir of ossWaveDirs) {
    const root = path.join(REPO_ROOT, '.local', wdir);
    if (!fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === '.git') continue;
          stack.push(full);
          continue;
        }
        if (!ent.name.endsWith('.map')) continue;
        const jsPath = full.slice(0, -4);
        if (!fs.existsSync(jsPath)) continue;
        const st = fs.statSync(jsPath);
        if (st.size < 3500 || st.size > 220000) continue; // sweet spot for multi-file bundles without OOM

        const rel = path.relative(root, full);
        const topSeg = rel.split(path.sep)[0] || ent.name;
        const bucket = canonicalRepoBucket(topSeg);
        if (forbidden.has(bucket)) continue;
        const prevN = seenPerBucket.get(bucket) || 0;
        if (prevN >= 2) continue;

        // Quick pre-check: require >= 3 distinct non-vendor sources in the .map
        let smap;
        try { smap = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
        const appSrcs = (smap.sources || []).filter((s) => s && !s.includes('node_modules/') && !s.startsWith('webpack://'));
        const ownPkgGuess = `node_modules/${bucket}/`;
        const effectiveSrcs = appSrcs.length >= 3 ? appSrcs : (smap.sources || []).filter((s) => s && s.includes(ownPkgGuess));
        if (effectiveSrcs.length < 3) continue;

        seenPerBucket.set(bucket, prevN + 1);
        candidates.push({
          source_kind: `oss_wave:${wdir}`,
          repo: topSeg,
          bucket,
          split: assignRepoSplit(bucket),
          jsPath,
          mapPath: full,
          filename: `dist/${bucket}/${path.basename(jsPath)}`,
          pageUrl: '',
          html: '',
          siblingBundles: [],
          ownPkgPrefix: appSrcs.length < 3 ? ownPkgGuess : '',
          mega: effectiveSrcs.length >= 35,
        });
      }
    }
  }

  return candidates;
}

// ===================== Main Dataset Synthesis Loop =====================
async function processBundle(cand, { resolution = 1.0, rebalance = true, modeTag = 'standard' } = {}) {
  const st = fs.statSync(cand.jsPath);
  if (st.size > 220000) return null;
  if (modeTag !== 'standard' && st.size > 110000) return null;
  const shipped = fs.readFileSync(cand.jsPath, 'utf8');
  const smap = JSON.parse(fs.readFileSync(cand.mapPath, 'utf8'));
  const skel = await dispatch('structural-skeleton', {
    code: shipped,
    filename: cand.filename,
    html: cand.html || '',
    resolution,
    rebalance,
    max_units_per_module: 24,
    max_chars_per_module: 22000,
    deobfuscate: false,
  });
  if (!skel?.ok || !Array.isArray(skel.modules)) return null;
  const nonLib = skel.modules.filter((m) => !m.library);
  if (nonLib.length < 2) return null;

  const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(cand.filename);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '.js';
  const bundleStem = deriveBundleStem(cand.filename);

  const { unitGtPaths, unitGtVendor, sourceContentByNorm } = mapUnitsToGtFiles(
    shipped,
    skel.lifted_code || shipped,
    smap,
    skel.modules,
    { ext, ownPkgPrefix: cand.ownPkgPrefix },
  );
  const mappedUnits = Object.keys(unitGtPaths).length;
  const totalUnits = skel.modules.reduce((s, m) => s + (m.unitIds || []).length, 0);
  if (mappedUnits < 4 || mappedUnits < totalUnits * 0.45) return null;
  const distinctGt = new Set(Object.values(unitGtPaths).filter((p) => !p.startsWith('src/vendor/')));
  if (distinctGt.size < 2) return null;

  const rows = [];

  // Stage-A Subsystem row for multi-subsystem bundles (>= 12 modules -> clusterModulesIntoSubsystems)
  if (nonLib.length >= 12 && modeTag === 'standard') {
    const subsystems = clusterModulesIntoSubsystems(skel.modules, {
      targetSubsystems: nonLib.length > 24 ? 10 : Math.min(6, Math.max(3, Math.floor(nonLib.length / 3))),
      maxPerSubsystem: nonLib.length > 48 ? 22 : (nonLib.length > 24 ? 14 : 6),
    });
    if (subsystems.length >= 2) {
      const stageAMsgs = buildSubsystemArchitectMessages(subsystems, {
        filename: cand.filename,
        pageUrl: cand.pageUrl || '',
      });
      const { plan: stageAPlan, subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
      const gradeA = gradeSubsystemPlan({ rawPlan: stageAPlan, subGtDirs });
      if (gradeA.valid && gradeA.reward >= 0.75) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          task: 'subsystem_stage_a',
          split: cand.split,
          repo: cand.bucket,
          source_kind: cand.source_kind,
          filename: cand.filename,
          messages: [...stageAMsgs, { role: 'assistant', content: JSON.stringify(stageAPlan) }],
          prompt_messages: stageAMsgs,
          response_schema: SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
          gt_plan: stageAPlan,
          sub_gt_dirs: subGtDirs,
          gt_grade: gradeA,
        });
      }
    }
  }

  // Standard or Perturbed 1-shot Architect row (for <= 48 non-library modules; for mega bundles > 48,
  // also emit Stage-B per-subsystem rows so mega bundles train Stage B too!)
  if (nonLib.length <= 48) {
    const gtPlan = synthesizeGroundTruthPlan(skel.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
    const grade = gradeArchitectPlan({
      rawPlan: gtPlan,
      preModules: skel.modules,
      unitGtPaths,
      ext,
      bundleStem,
    });
    if (!grade.valid || grade.reward < 0.52) return rows;
    if (modeTag !== 'standard') {
      // Perturbed rows MUST actually teach merge or split AND meaningfully improve partition quality!
      if (gtPlan.merge.length === 0 && gtPlan.split.length === 0) return rows;
      if (grade.delta_partition < 0.02) return rows;
    }
    const msgs = buildArchitectMessages(skel.modules, {
      filename: cand.filename,
      pageUrl: cand.pageUrl || '',
      domSummary: cand.html ? cand.html.slice(0, 1200) : '',
      bundleStem,
      ext,
      siblingBundles: cand.siblingBundles || [],
    });
    // Keep compact preModules (drop skeleton `code` to keep RL/eval JSONL light!)
    const compactPre = skel.modules.map(({ code: _c, ...rest }) => rest);
    rows.push({
      schema_version: ARCHITECT_SCHEMA_VERSION,
      task: modeTag === 'standard' ? 'architect_v1' : `architect_v1_${modeTag}`,
      split: cand.split,
      repo: cand.bucket,
      source_kind: cand.source_kind,
      filename: cand.filename,
      ext,
      bundle_stem: bundleStem,
      messages: [...msgs, { role: 'assistant', content: JSON.stringify(gtPlan) }],
      prompt_messages: msgs,
      response_schema: ARCHITECT_RESPONSE_SCHEMA,
      gt_plan: gtPlan,
      pre_modules: compactPre,
      unit_gt_paths: unitGtPaths,
      gt_grade: grade,
    });
  } else if (modeTag === 'standard') {
    // Emit Stage-B rows for up to 3 subsystems of this mega-bundle!
    const subsystems = clusterModulesIntoSubsystems(skel.modules, { targetSubsystems: 10, maxPerSubsystem: 22 });
    const { subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
    for (const sub of subsystems.slice(0, 3)) {
      if ((sub.modules || []).length < 2) continue;
      const assignedDir = subGtDirs[sub.id] || `src/${sub.layer || 'core'}`;
      const gtPlan = synthesizeGroundTruthPlan(sub.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
      const grade = gradeArchitectPlan({
        rawPlan: gtPlan,
        preModules: sub.modules,
        unitGtPaths,
        ext,
        bundleStem: assignedDir.replace(/^src\//, ''),
      });
      if (!grade.valid || grade.reward < 0.52) continue;
      const msgs = buildArchitectMessages(sub.modules, {
        filename: cand.filename,
        pageUrl: cand.pageUrl || '',
        domSummary: '',
        bundleStem,
        ext,
        subsystemDir: assignedDir,
        siblingBundles: cand.siblingBundles || [],
      });
      const compactPre = sub.modules.map(({ code: _c, ...rest }) => rest);
      rows.push({
        schema_version: ARCHITECT_SCHEMA_VERSION,
        task: 'architect_v1_stage_b',
        split: cand.split,
        repo: cand.bucket,
        source_kind: cand.source_kind,
        filename: cand.filename,
        ext,
        bundle_stem: assignedDir.replace(/^src\//, ''),
        messages: [...msgs, { role: 'assistant', content: JSON.stringify(gtPlan) }],
        prompt_messages: msgs,
        response_schema: ARCHITECT_RESPONSE_SCHEMA,
        gt_plan: gtPlan,
        pre_modules: compactPre,
        unit_gt_paths: unitGtPaths,
        gt_grade: grade,
      });
    }
  }

  return rows;
}

// ===================== Wave-32b Fresh Untouched Real-OSS Architect RL Driver =====================
const TARGET_ROWS = Number(process.env.TARGET_ARCH_ROWS || 110);
const OUT_FILE = process.env.OUT_ARCH_FILE
  ? path.resolve(REPO_ROOT, process.env.OUT_ARCH_FILE)
  : path.join(REPO_ROOT, '.local', 'sourcemedic-v32b-r64-fresh-rl', 'raw_fresh_arch_rl.jsonl');
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const forbidden = loadForbiddenRepos();
// Add ALL repos from eval_architect.jsonl, architect-spas/eval, bench-v2, wide-bench, benchmark-corpus-v10
const evArchPath = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-v1', 'eval_architect.jsonl');
if (fs.existsSync(evArchPath)) {
  for (const l of fs.readFileSync(evArchPath, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (r.repo) forbidden.add(canonicalRepoBucket(r.repo));
      if (r.repo) forbidden.add(String(r.repo).toLowerCase());
    } catch {}
  }
}
const evSpasDir = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-spas', 'eval');
if (fs.existsSync(evSpasDir)) {
  for (const d of fs.readdirSync(evSpasDir)) forbidden.add(canonicalRepoBucket(d));
}
for (const rel of ['.local/bench-v2-corpus', '.local/wide-bench-corpus', '.local/benchmark-corpus-v10']) {
  const gdir = path.join(REPO_ROOT, rel, 'grader');
  if (fs.existsSync(gdir)) {
    for (const d of fs.readdirSync(gdir)) forbidden.add(canonicalRepoBucket(d));
  }
}

// Exclude ALL repos already used in ANY existing architect-v1 file OR extra exclude files so every prompt is 100% fresh!
const usedArchBuckets = new Set();
const archV1Dir = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-v1');
const excludeFiles = [];
if (fs.existsSync(archV1Dir)) {
  for (const fn of fs.readdirSync(archV1Dir)) {
    if (fn.endsWith('.jsonl')) excludeFiles.push(path.join(archV1Dir, fn));
  }
}
for (const extra of String(process.env.EXTRA_EXCLUDE_ARCH_FILES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  const full = path.resolve(REPO_ROOT, extra);
  if (fs.existsSync(full)) excludeFiles.push(full);
}
for (const fp of excludeFiles) {
  for (const l of fs.readFileSync(fp, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (r.repo) usedArchBuckets.add(canonicalRepoBucket(r.repo));
      if (r.bundle_stem) usedArchBuckets.add(canonicalRepoBucket(r.bundle_stem));
    } catch {}
  }
}

const waveDirs = [
  'sourcemedic-wave12-oss',
  'sourcemedic-wave10-oss',
  'sourcemedic-wave9-oss',
  'sourcemedic-wave8-oss',
];

const freshCands = [];
const seenBuckets = new Set();
for (const wd of waveDirs) {
  const full = path.join(REPO_ROOT, '.local', wd);
  if (!fs.existsSync(full)) continue;
  for (const slug of fs.readdirSync(full).sort()) {
    const pkgDir = path.join(full, slug);
    let st;
    try { st = fs.statSync(pkgDir); } catch { continue; }
    if (!st.isDirectory()) continue;
    const bucket = canonicalRepoBucket(slug);
    if (!bucket || forbidden.has(bucket) || forbidden.has(slug.toLowerCase()) || usedArchBuckets.has(bucket) || seenBuckets.has(bucket)) {
      continue;
    }
    const vRoot = path.join(pkgDir, 'variants');
    if (!fs.existsSync(vRoot)) continue;
    // Prefer terser_mangle_props or terser_mangle or webpack5_mangle_exports or swc_es5
    let picked = null;
    for (const prof of ['terser_mangle', 'terser_mangle_props', 'webpack5_mangle_exports', 'swc_es5', 'esbuild_minify']) {
      const pDir = path.join(vRoot, prof);
      if (!fs.existsSync(pDir)) continue;
      const files = fs.readdirSync(pDir);
      const jsFile = files.find((f) => f.endsWith('.js') && !f.endsWith('.map') && fs.existsSync(path.join(pDir, `${f}.map`)));
      if (!jsFile) continue;
      const jsPath = path.join(pDir, jsFile);
      const sz = fs.statSync(jsPath).size;
      if (sz >= 4000 && sz <= 280000) {
        picked = { jsPath, mapPath: `${jsPath}.map`, prof, jsFile };
        break;
      }
    }
    if (!picked) continue;
    seenBuckets.add(bucket);
    freshCands.push({
      bucket,
      source_kind: `oss_wave:${wd}`,
      split: 'train_rl',
      filename: `dist/${slug}/${picked.jsFile}`,
      jsPath: picked.jsPath,
      mapPath: picked.mapPath,
      html: '',
      pageUrl: '',
      siblingBundles: [],
    });
  }
}

console.log(`[v32b-arch] Discovered ${freshCands.length} untouched real-OSS candidate bundles (target=${TARGET_ROWS} compact rows)`);

const rows = [];
const byTask = {};
let withSplit = 0;
let withMerge = 0;

for (let i = 0; i < freshCands.length && rows.length < TARGET_ROWS; i++) {
  const cand = freshCands[i];
  const cfgs = [
    { resolution: 1.0, rebalance: true, modeTag: 'standard' },
    { resolution: 0.25, rebalance: false, modeTag: 'perturbed_split' },
    { resolution: 2.4, rebalance: false, modeTag: 'perturbed_merge' },
  ];
  for (const cfg of cfgs) {
    if (rows.length >= TARGET_ROWS) break;
    try {
      const res = await processBundle(cand, cfg);
      for (const r of res || []) {
        if (rows.length >= TARGET_ROWS) break;
        const pmsgs = r.prompt_messages || [];
        const u = (pmsgs.find((m) => m.role === 'user')?.content) || '';
        if (!String(u).includes('"u0"') || String(u).length > 78000) continue;
        if (!r.gt_grade?.valid) continue;
        rows.push(r);
        byTask[r.task] = (byTask[r.task] || 0) + 1;
        if ((r.gt_plan?.split || []).length) withSplit++;
        if ((r.gt_plan?.merge || []).length) withMerge++;
      }
    } catch {}
  }
  if ((i + 1) % 20 === 0 || rows.length >= TARGET_ROWS) {
    console.log(`[v32b-arch] scanned ${i + 1}/${freshCands.length} repos -> rows=${rows.length} (split=${withSplit}, merge=${withMerge}, byTask=${JSON.stringify(byTask)})`);
  }
}

const fd = fs.openSync(OUT_FILE, 'w');
for (const r of rows) fs.writeSync(fd, JSON.stringify(r) + '\n');
fs.closeSync(fd);
console.log(`[v32b-arch] WROTE ${rows.length} fresh compact Architect RL rows -> ${OUT_FILE}`);

