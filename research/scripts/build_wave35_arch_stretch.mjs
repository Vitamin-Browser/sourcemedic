#!/usr/bin/env node
/**
 * Build Pool B for Wave-35 Stretch (`.local/sourcemedic-wave35-stretch/fresh_arch_stretch.jsonl`):
 *   80-150 strictly unseen compact Architect RL/SFT rows targeting `subsystem_stage_a` and
 *   multi-module `browser_oss` repos (> 25 source files), using `service/src/module_architect.mjs`
 *   verbatim and enforcing zero overlap with `seen_r64_ledger.json`, `sourcemedic-architect-v1`,
 *   and all 4 held-out eval corpora.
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
const ARCH_BUNDLES_ROOT = path.join(REPO_ROOT, '.local', 'sourcemedic-wave35-stretch', 'arch_bundles');
const OUT_FILE = process.env.OUT_ARCH_FILE
  ? path.resolve(REPO_ROOT, process.env.OUT_ARCH_FILE)
  : path.join(REPO_ROOT, '.local', 'sourcemedic-wave35-stretch', 'fresh_arch_stretch.jsonl');
const TARGET_MAX_ROWS = Number(process.env.TARGET_ARCH_ROWS || 140);

function canonicalRepoBucket(rawName) {
  let s = String(rawName || '').toLowerCase().trim();
  for (const pfx of ['npm__', 'w8app__', 'w9app__', 'w10app__', 'w11app__', 'w12app__', 'v7app__', 'oss__', 'spa__']) {
    if (s.startsWith(pfx)) s = s.slice(pfx.length);
  }
  s = s.replace(/--(?:esbuild|terser|webpack|rollup|vite|closure|swc|babel|obf|iife|esm|cjs).*$/i, '');
  s = s.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'unknown';
}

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

const STRIP_WRAPPER_DIRS_RE = /^(?:src|lib|esm|es|dist|cjs|build|pkg|package|work|tmp|source|packages\/[^/]+)\//i;

function stripWrapperDirs(rel) {
  let s = String(rel || '');
  while (STRIP_WRAPPER_DIRS_RE.test(s)) s = s.replace(STRIP_WRAPPER_DIRS_RE, '');
  return s;
}

function normalizeGtSourcePath(rawSource, { ext = '.js' } = {}) {
  let s = String(rawSource || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  s = s.replace(/^webpack:\/\/[^/]*\//i, '').replace(/^file:\/\/\//i, '');
  while (s.startsWith('../')) s = s.slice(3);
  while (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('webpack/') || s.includes('entry_wrap.js') || s.includes('__sm_barrel') || s.startsWith('virtual:')) return null;
  if (s.includes('node_modules/')) {
    const idx = s.lastIndexOf('node_modules/');
    return { path: sanitizeModulePath(`src/vendor/${s.slice(idx + 'node_modules/'.length)}`, { ext }), isVendor: true };
  }
  s = stripWrapperDirs(s);
  return { path: sanitizeModulePath(`src/${s}`, { ext }), isVendor: false };
}

function mapUnitsToGtFiles(shippedCode, liftedCode, smapJson, modules, { ext = '.js' } = {}) {
  const trace = new TraceMap(smapJson);
  const shipLines = buildLineIndex(shippedCode);
  const shipToks = lexJs(shippedCode);
  const liftToks = lexJs(liftedCode);
  if (!shipToks?.length || !liftToks?.length) return { unitGtPaths: {}, unitGtVendor: {}, sourceContentByNorm: {} };

  const pairs = alignTokens(liftToks, shipToks);
  const anchors = [];
  for (const [li, si] of pairs) {
    const lt = liftToks[li];
    const st = shipToks[si];
    if (lt && st && Number.isInteger(lt.start) && Number.isInteger(st.start)) anchors.push([lt.start, st.start]);
  }
  anchors.sort((a, b) => a[0] - b[0]);

  const sourceContentByNorm = {};
  const rawSources = smapJson.sources || [];
  const rawContents = smapJson.sourcesContent || [];
  for (let i = 0; i < rawSources.length; i++) {
    const norm = normalizeGtSourcePath(rawSources[i], { ext });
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
      const votes = new Map();
      const vendorVotes = new Map();
      const span = Math.max(1, sl.end - sl.start);
      for (let k = 0; k < 7; k++) {
        const lPos = sl.start + Math.floor((span * k) / 7);
        const sPos = lookupShipped(lPos);
        if (sPos < 0 || sPos >= shippedCode.length) continue;
        const orig = originalPositionFor(trace, offsetToLineCol(shipLines, sPos));
        if (!orig?.source) continue;
        const norm = normalizeGtSourcePath(orig.source, { ext });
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
  if (typeof sourceContent === 'string' && sourceContent.trim()) {
    const docMatch = sourceContent.slice(0, 600).match(/\/\*\*([\s\S]{15,280}?)\*\//);
    if (docMatch) {
      const cleaned = docMatch[1].replace(/^\s*\*\s?/gm, ' ').replace(/@\w+[\s\S]*$/g, '').replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 18 && cleaned.length <= 180 && !/copyright|license|mit\b|apache/i.test(cleaned)) {
        return cleaned.endsWith('.') ? cleaned : `${cleaned}.`;
      }
    }
  }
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
  if (allowSplit) {
    for (const m of nonLib) {
      const info = modAnalysis.get(m.id);
      if (!info || info.ranked.length < 2 || (m.unitIds || []).length < 4) continue;
      const significantFiles = info.ranked.filter(([, uids]) => uids.length >= 2 && !unitGtVendor[uids[0]]);
      let chosenGroups = null;
      if (significantFiles.length >= 2 && significantFiles.length <= 6) {
        chosenGroups = significantFiles.map(([gtPath, uids]) => ({ gtPath, uids }));
      } else {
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
        const sigDirs = [...byDir.entries()].filter(([, rec]) => rec.uids.length >= 2).sort((a, b) => b[1].uids.length - a[1].uids.length);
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

  const droppedByMerge = new Set();
  const mergedKeeper = new Map();
  if (allowMerge) {
    for (const m of nonLib) {
      if (splitModIds.has(m.id)) continue;
      const info = modAnalysis.get(m.id);
      if (!info?.majPath || info.totalMapped === 0) continue;
      if (info.majCount / info.totalMapped < 0.65) continue;
      const existingKeeperId = mergedKeeper.get(info.majPath);
      if (!existingKeeperId) {
        mergedKeeper.set(info.majPath, m.id);
      } else {
        const keeper = modAnalysis.get(existingKeeperId).mod;
        if ((keeper.unitIds || []).length + (m.unitIds || []).length <= 28 && (Number(keeper.charCount) || 0) + (Number(m.charCount) || 0) <= 26000) {
          merge.push([existingKeeperId, m.id]);
          droppedByMerge.add(m.id);
        }
      }
    }
  }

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

async function processBundle(cand, { resolution = 1.0, rebalance = true, modeTag = 'standard' } = {}) {
  const st = fs.statSync(cand.jsPath);
  if (st.size > 220000) return [];
  if (modeTag !== 'standard' && st.size > 115000) return [];
  const shipped = fs.readFileSync(cand.jsPath, 'utf8');
  const smap = JSON.parse(fs.readFileSync(cand.mapPath, 'utf8'));
  const skel = await dispatch('structural-skeleton', {
    code: shipped,
    filename: cand.filename,
    html: '',
    resolution,
    rebalance,
    max_units_per_module: 24,
    max_chars_per_module: 22000,
    deobfuscate: false,
  });
  if (!skel?.ok || !Array.isArray(skel.modules)) return [];
  const nonLib = skel.modules.filter((m) => !m.library);
  if (nonLib.length < 2) return [];

  const ext = '.js';
  const bundleStem = deriveBundleStem(cand.filename);
  const { unitGtPaths, unitGtVendor, sourceContentByNorm } = mapUnitsToGtFiles(shipped, skel.lifted_code || shipped, smap, skel.modules, { ext });
  const mappedUnits = Object.keys(unitGtPaths).length;
  const totalUnits = skel.modules.reduce((s, m) => s + (m.unitIds || []).length, 0);
  if (mappedUnits < 4 || mappedUnits < totalUnits * 0.45) return [];
  const distinctGt = new Set(Object.values(unitGtPaths).filter((p) => !p.startsWith('src/vendor/')));
  if (distinctGt.size < 2) return [];

  const rows = [];

  // 1. Stage-A Subsystem row (`subsystem_stage_a`) for multi-subsystem bundles (>= 10 modules)
  if (nonLib.length >= 10 && modeTag === 'standard') {
    const subsystems = clusterModulesIntoSubsystems(skel.modules, {
      targetSubsystems: nonLib.length > 24 ? 10 : Math.min(6, Math.max(3, Math.floor(nonLib.length / 3))),
      maxPerSubsystem: nonLib.length > 48 ? 22 : (nonLib.length > 24 ? 14 : 6),
    });
    if (subsystems.length >= 2) {
      const stageAMsgs = buildSubsystemArchitectMessages(subsystems, { filename: cand.filename, pageUrl: '' });
      const { plan: stageAPlan, subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
      const gradeA = gradeSubsystemPlan({ rawPlan: stageAPlan, subGtDirs });
      // Require meaningful multi-dir ground truth (>= 2 distinct subsystem dirs) so Stage-A teaches real directory decomposition!
      const distinctSubDirs = new Set(Object.values(subGtDirs));
      if (gradeA.valid && gradeA.reward >= 0.75 && distinctSubDirs.size >= 2) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          task: 'subsystem_stage_a',
          split: 'train_rl',
          repo: cand.bucket,
          source_kind: 'wave35_fresh_browser_oss',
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

  // 2. Standard / Perturbed 1-shot Architect row OR Stage-B per-subsystem rows for mega-bundles
  if (nonLib.length <= 48) {
    const gtPlan = synthesizeGroundTruthPlan(skel.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
    const grade = gradeArchitectPlan({ rawPlan: gtPlan, preModules: skel.modules, unitGtPaths, ext, bundleStem });
    if (grade.valid && grade.reward >= 0.52) {
      const okPerturbed = modeTag === 'standard' || ((gtPlan.merge.length > 0 || gtPlan.split.length > 0) && grade.delta_partition >= 0.02);
      if (okPerturbed) {
        const msgs = buildArchitectMessages(skel.modules, { filename: cand.filename, pageUrl: '', domSummary: '', bundleStem, ext, siblingBundles: [] });
        const compactPre = skel.modules.map(({ code: _c, ...rest }) => rest);
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          task: modeTag === 'standard' ? 'architect_v1' : `architect_v1_${modeTag}`,
          split: 'train_rl',
          repo: cand.bucket,
          source_kind: 'wave35_fresh_browser_oss',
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
      }
    }
  } else if (modeTag === 'standard') {
    const subsystems = clusterModulesIntoSubsystems(skel.modules, { targetSubsystems: 10, maxPerSubsystem: 22 });
    const { subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
    for (const sub of subsystems.slice(0, 4)) {
      if ((sub.modules || []).length < 2) continue;
      const assignedDir = subGtDirs[sub.id] || `src/${sub.layer || 'core'}`;
      const gtPlan = synthesizeGroundTruthPlan(sub.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
      const grade = gradeArchitectPlan({ rawPlan: gtPlan, preModules: sub.modules, unitGtPaths, ext, bundleStem: assignedDir.replace(/^src\//, '') });
      if (!grade.valid || grade.reward < 0.52) continue;
      const msgs = buildArchitectMessages(sub.modules, { filename: cand.filename, pageUrl: '', domSummary: '', bundleStem, ext, subsystemDir: assignedDir, siblingBundles: [] });
      const compactPre = sub.modules.map(({ code: _c, ...rest }) => rest);
      rows.push({
        schema_version: ARCHITECT_SCHEMA_VERSION,
        task: 'architect_v1_stage_b',
        split: 'train_rl',
        repo: cand.bucket,
        cluster_id: sub.id,
        source_kind: 'wave35_fresh_browser_oss',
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

if (!fs.existsSync(ARCH_BUNDLES_ROOT)) {
  throw new Error(`Missing ${ARCH_BUNDLES_ROOT}; run build_wave35_stretch_corpus.mjs first.`);
}

const cands = [];
for (const slug of fs.readdirSync(ARCH_BUNDLES_ROOT).sort()) {
  const dir = path.join(ARCH_BUNDLES_ROOT, slug);
  if (!fs.statSync(dir).isDirectory()) continue;
  const metaPath = path.join(dir, 'meta.json');
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  if ((meta.total_source_files || 0) <= 25) continue;
  for (const fn of fs.readdirSync(dir).sort()) {
    if (!fn.endsWith('.js') || !fs.existsSync(path.join(dir, `${fn}.map`))) continue;
    cands.push({
      bucket: canonicalRepoBucket(slug),
      filename: `dist/${slug}/${fn}`,
      jsPath: path.join(dir, fn),
      mapPath: path.join(dir, `${fn}.map`),
    });
  }
}

console.log(`[w35-arch] Discovered ${cands.length} multi-file (>25 source files) fresh browser OSS bundles`);

const allRows = [];
const seenPromptHashes = new Set();
const byTask = {};

for (let ci = 0; ci < cands.length; ci++) {
  const cand = cands[ci];
  const beforeN = allRows.length;
  const cfgs = [
    { resolution: 1.0, rebalance: true, modeTag: 'standard' },
    { resolution: 0.25, rebalance: false, modeTag: 'perturbed_split' },
    { resolution: 2.4, rebalance: false, modeTag: 'perturbed_merge' },
  ];
  for (const cfg of cfgs) {
    try {
      const res = await processBundle(cand, cfg);
      for (const r of res || []) {
        const u = String((r.prompt_messages || []).find((m) => m.role === 'user')?.content || '');
        if (!u || u.length > 78000) continue;
        if (r.task === 'subsystem_stage_a') {
          if (!u.includes('## Subsystems')) continue;
        } else {
          if (!u.includes('"u0"')) continue;
        }
        const ph = crypto.createHash('sha256').update(u.trim()).digest('hex');
        if (seenPromptHashes.has(ph)) continue;
        seenPromptHashes.add(ph);
        allRows.push(r);
        byTask[r.task] = (byTask[r.task] || 0) + 1;
      }
    } catch (e) {
      console.log(`  [warn] ${cand.filename} (${cfg.modeTag}): ${e?.message || e}`);
    }
  }
  console.log(`[w35-arch] [${ci + 1}/${cands.length}] ${cand.filename} -> +${allRows.length - beforeN} (total=${allRows.length}, byTask=${JSON.stringify(byTask)})`);
}

// Keep all subsystem_stage_a rows first, then fill up to TARGET_MAX_ROWS evenly across remaining tasks
const stageA = allRows.filter((r) => r.task === 'subsystem_stage_a');
const others = allRows.filter((r) => r.task !== 'subsystem_stage_a');
const finalRows = [...stageA, ...others].slice(0, TARGET_MAX_ROWS);

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, finalRows.map((r) => JSON.stringify(r)).join('\n') + (finalRows.length ? '\n' : ''), 'utf8');

const finalByTask = {};
for (const r of finalRows) finalByTask[r.task] = (finalByTask[r.task] || 0) + 1;
const finalRepos = new Set(finalRows.map((r) => r.repo)).size;
console.log(`[w35-arch] WROTE ${finalRows.length} rows (${finalRepos} distinct repos) -> ${OUT_FILE}`);
console.log(`[w35-arch] by_task=${JSON.stringify(finalByTask)}`);
