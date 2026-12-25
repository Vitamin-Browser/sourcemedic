#!/usr/bin/env node
/**
 * Build Athelas Arch Wave-88 Clean High-Validity Unseen OSS Dataset (`raw_wave88_arch.jsonl`).
 *
 * Fixes ALL root causes from Wave-76's forensic audit:
 *   1. ZERO `__sm_all` barrels: `buildCompactBarrel` is completely removed. Bundles ONLY real repo
 *      entry points (`index.html` script src, `main.*`, `index.*`, `App.*`, `package.json` entry,
 *      or real Vite/Rollup builds) with full `@/` / `~/` / `tsconfig.json` path-alias resolution.
 *      Repos that fail or exceed 62 KB are cleanly skipped.
 *   2. Real HTML/DOM context for SPAs: passes real `index.html` -> `domSummary` (and into
 *      `structural-skeleton`), synthesized `pageUrl`, and real sibling chunk filenames into
 *      `buildArchitectMessages`.
 *   3. Strict structural, clue, and oracle envelope on EVERY emitted row:
 *        - 3 <= nonLibMods <= 16
 *        - 3 <= distinctGtFiles <= 20
 *        - 2 <= distinctGtDirs <= 6
 *        - MAX_ARCH_PROMPT_BYTES = 22000
 *        - MAX_ARCH_TARGET_CHARS = 4200
 *        - Clue floor: >= 50% non-lib modules have exports / componentNames / domSelectors /
 *          endpoints / distinctiveTokens
 *        - Zero `__sm_all`, zero `.ts/.tsx/.jsx/.mts/.cts` paths, zero `pkg/package/work/tmp` prefixes
 *        - Oracle floor: 100% `architect_grader.mjs` valid=True, reward >= 0.85 (>= 0.78 for
 *          `architect_v1`), `delta_partition >= 0.05` on perturbed split/merge rows.
 *   4. Low disk footprint: clones into `/tmp` and deletes each clone in `finally` immediately.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(path.join(REPO_ROOT, 'research/scripts/compile_oss_hard_profiles.mjs'));
const hardReq = createRequire(path.join(REPO_ROOT, '.local/hard-compilers/package.json'));

const esbuild = require(path.join(REPO_ROOT, 'service/node_modules/esbuild'));
const { minify: terserMinify } = require(path.join(REPO_ROOT, 'research/node_modules/terser'));
const webpack = hardReq('webpack');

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

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.local/sourcemedic-wave88-arch');
const ALLOWED_CLEAN_BUNDLERS = new Set(['esbuild', 'esbuild_terser', 'webpack5', 'vite_rollup']);

// Strict Wave-88 envelope
const MIN_NONLIB_MODS = 3;
const MAX_NONLIB_MODS = 16;
const MIN_GT_FILES = 3;
const MAX_GT_FILES = 20;
const MIN_GT_DIRS = 2;
const MAX_GT_DIRS = 6;
const MAX_ARCH_PROMPT_BYTES = 22_000;
const MAX_ARCH_TARGET_CHARS = 4_200;
const MIN_CLUE_FRACTION = 0.50;
const MIN_BUNDLE_BYTES = 3_500;
const MAX_BUNDLE_BYTES = 62_000;
const MIN_DELTA_PARTITION_PERTURBED = 0.05;

const BAD_WRAPPER_RE = /(?:^|\/)(?:pkg|package|work|tmp)\//i;
const BAD_EXT_RE = /\.(?:ts|tsx|mts|cts|jsx)(?:$|\b)/i;
const FORBIDDEN_BARREL_RE = /__sm_all|__sm_barrel/i;
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '__tests__', '__mocks__',
  'test', 'tests', 'spec', 'specs', 'docs', 'examples', 'demo', 'bench', 'benchmarks',
  'scripts', 'fixtures', 'mocks', 'types', '@types', 'assets', 'styles', 'css', 'public',
]);

let HARNESS_REV = 'unknown';
try {
  HARNESS_REV = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
} catch {}

function slugify(fullName) {
  return String(fullName || '').replace('/', '__').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function utf8PromptBytes(msgs) {
  let total = 0;
  for (const m of (msgs || [])) total += Buffer.byteLength(String(m?.content || ''), 'utf8');
  return total;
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
  const parts = s.split('/').filter((p) => p && !/^(?:pkg|package|work|tmp)$/i.test(p));
  return parts.join('/');
}

function normalizeGtSourcePath(rawSource, { ext = '.js' } = {}) {
  let s = String(rawSource || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  s = s.replace(/^webpack:\/\/[^/]*\//i, '').replace(/^file:\/\/\//i, '');
  while (s.startsWith('../')) s = s.slice(3);
  while (s.startsWith('./')) s = s.slice(2);
  if (
    s.startsWith('webpack/') ||
    s.includes('entry_wrap.js') ||
    FORBIDDEN_BARREL_RE.test(s) ||
    s.startsWith('virtual:') ||
    s.startsWith('\0')
  ) {
    return null;
  }
  if (s.includes('node_modules/')) {
    const idx = s.lastIndexOf('node_modules/');
    return { path: sanitizeModulePath(`src/vendor/${s.slice(idx + 'node_modules/'.length)}`, { ext }), isVendor: true };
  }
  s = stripWrapperDirs(s);
  if (!s) return null;
  return { path: sanitizeModulePath(`src/${s}`, { ext }), isVendor: false };
}

function normalizeMapSources(map, mapDir, cloneDir) {
  const normSources = (map.sources || []).map((s) => {
    const cleaned = String(s || '').replace(/\\/g, '/').replace(/^webpack:\/\/[^/]*\//i, '');
    if (cleaned.startsWith('webpack/') || cleaned.startsWith('virtual:') || cleaned.startsWith('\0')) return cleaned;
    const abs = path.resolve(mapDir, cleaned);
    if (abs.startsWith(cloneDir)) return path.relative(cloneDir, abs).replace(/\\/g, '/');
    return cleaned.replace(/^(\.\.\/)+/, '').replace(/^tmp\/[^/]+\//, '');
  });
  return { ...map, sources: normSources };
}

function countNonVendorDirs(map) {
  const dirs = new Set();
  for (const s of (map.sources || [])) {
    const norm = normalizeGtSourcePath(s);
    if (norm && !norm.isVendor) {
      const p = norm.path.replace(/^src\//, '').split('/');
      if (p.length >= 2) dirs.add(p[0]);
    }
  }
  return [...dirs].sort();
}

function hasInvalidExtOrSplit(plan, preModules = null, unitGtPaths = null, ext = '.js') {
  if (!plan || typeof plan !== 'object') return true;
  const badPath = (p) => typeof p !== 'string' || !p.endsWith(ext) || BAD_EXT_RE.test(p);
  const preModIds = Array.isArray(preModules) ? new Set(preModules.map((m) => m?.id).filter(Boolean)) : null;
  for (const v of Object.values(plan.rename || {})) {
    if (badPath(v?.path)) return true;
  }
  for (const sp of (plan.split || [])) {
    if (!sp || typeof sp.mod_id !== 'string' || !sp.mod_id) return true;
    if (preModIds && !preModIds.has(sp.mod_id)) return true;
    const groups = sp?.groups;
    if (!Array.isArray(groups) || groups.length < 2) return true;
    for (const g of groups) {
      if (badPath(g?.path) || !Array.isArray(g?.unit_ids) || g.unit_ids.length === 0) return true;
    }
  }
  if (unitGtPaths) {
    for (const p of Object.values(unitGtPaths)) {
      if (typeof p === 'string' && BAD_EXT_RE.test(p)) return true;
    }
  }
  if (Array.isArray(preModules)) {
    for (const m of preModules) {
      if (typeof m?.path === 'string' && BAD_EXT_RE.test(m.path)) return true;
    }
  }
  return false;
}

function hasBadWrapperPrefix(plan, unitGtPaths, subGtDirs, preModules) {
  const check = (p) => typeof p === 'string' && BAD_WRAPPER_RE.test(p);
  if (plan) {
    for (const v of Object.values(plan.rename || {})) if (check(v?.path)) return true;
    for (const sp of (plan.split || [])) {
      for (const g of (sp?.groups || [])) if (check(g?.path)) return true;
    }
    for (const v of Object.values(plan.subsystems || {})) if (check(v?.dir)) return true;
  }
  for (const v of Object.values(unitGtPaths || {})) if (check(v)) return true;
  for (const v of Object.values(subGtDirs || {})) if (check(v)) return true;
  for (const m of (preModules || [])) if (check(m?.path)) return true;
  return false;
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

const NON_ENGLISH_WORD_RE = /\b(?:para|como|quando|nao|sao|voce|este|esta|todos|todas|pode|pelo|pela|dos|das|uma|erro|conteudo|versao|arquivo|funcao|dados|usuario|con|sin|por|los|las|del|una|uno|archivo|funcion|datos|dans|avec|pour|sur|les|des|une|est|sont|fichier|donnees|und|der|die|das|mit|fuer|ein|eine|nicht|wird|datei|daten|van|het|een|voor|met|che|della|degli|sono|questo)\b/i;

function sanitizeAsciiEnglish(str) {
  str = String(str || '').replace(/\.(tsx|mts|cts|ts)\b/gi, '.js').replace(/\.jsx\b/gi, '.js');
  return String(str || '')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCleanEnglishSummary(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 16 || s.length > 220) return false;
  if (/[^\x20-\x7e]/.test(s)) return false;
  if (!/[a-zA-Z]{3,}/.test(s)) return false;
  if (NON_ENGLISH_WORD_RE.test(s)) return false;
  if (BAD_EXT_RE.test(s)) return false;
  return true;
}

function allPlanSummariesEnglish(plan) {
  if (!plan || typeof plan !== 'object') return false;
  let cnt = 0;
  for (const v of Object.values(plan.rename || {})) {
    if (!isCleanEnglishSummary(v?.summary)) return false;
    cnt++;
  }
  for (const sp of (plan.split || [])) {
    for (const g of (sp?.groups || [])) {
      if (!isCleanEnglishSummary(g?.summary)) return false;
      cnt++;
    }
  }
  for (const v of Object.values(plan.subsystems || {})) {
    if (!isCleanEnglishSummary(v?.summary)) return false;
    cnt++;
  }
  return cnt > 0;
}

function extractGroundedSummary(gtPath, sourceContent, modMeta) {
  if (typeof sourceContent === 'string' && sourceContent.trim()) {
    const docMatch = sourceContent.slice(0, 600).match(/\/\*\*([\s\S]{15,280}?)\*\//);
    if (docMatch) {
      const raw = docMatch[1].replace(/^\s*\*\s?/gm, ' ').replace(/@\w+[\s\S]*$/g, '').replace(/\s+/g, ' ').trim();
      const norm = sanitizeAsciiEnglish(raw);
      if (
        norm.length >= 18 &&
        norm.length <= 180 &&
        !/copyright|license|mit\b|apache/i.test(norm) &&
        !NON_ENGLISH_WORD_RE.test(norm) &&
        !BAD_EXT_RE.test(norm) &&
        /[a-zA-Z]{3,}/.test(norm)
      ) {
        return norm.endsWith('.') ? norm : `${norm}.`;
      }
    }
  }
  const rel = String(gtPath || '').replace(/^src\//, '').replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  const parts = rel.split('/').filter(Boolean);
  const area = sanitizeAsciiEnglish(parts.length >= 2 ? parts.slice(0, -1).join(' / ').replace(/[-_]/g, ' ') : 'application') || 'application';
  const leaf = sanitizeAsciiEnglish((parts[parts.length - 1] || 'module').replace(/[-_]/g, ' ')) || 'module';
  const clues = modMeta?.clues || {};
  const exps = (modMeta?.exports || []).map(sanitizeAsciiEnglish).filter((e) => e.length >= 3 && !/^_m\d+$/i.test(e)).slice(0, 3);
  const eps = (clues.endpoints || []).map(sanitizeAsciiEnglish).filter(Boolean).slice(0, 2);
  const comps = (clues.componentNames || []).map(sanitizeAsciiEnglish).filter(Boolean).slice(0, 2);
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
        // Mirror `summarizeModuleForArchitect` sample_units cap so GT splits NEVER emit unit
        // aliases absent from the prompt's `sample_units` (and `applyArchitectPlan` cleanly folds
        // any unlisted units into the last split group).
        const uCnt = (m.unitIds || []).length;
        const maxSampleUnits = (uCnt >= 6 || (Number(m.charCount) || 0) >= 8000 || (m.candidateSubgroups || []).length >= 2) ? 36 : 6;
        const visibleUnitIds = new Set((m.sampleUnits || []).slice(0, maxSampleUnits).map((su) => su?.id).filter(Boolean));
        const filteredGroups = visibleUnitIds.size
          ? chosenGroups
            .map(({ gtPath, uids }) => ({ gtPath, uids: uids.filter((u) => visibleUnitIds.has(u)) }))
            .filter(({ uids }) => uids.length > 0)
          : chosenGroups;
        if (filteredGroups.length >= 2) {
          const groups = [];
          const covered = new Set();
          for (const { gtPath, uids } of filteredGroups) {
            const cleanPath = sanitizeModulePath(gtPath, { ext, usedPaths });
            uids.forEach((u) => covered.add(u));
            groups.push({
              path: cleanPath,
              summary: extractGroundedSummary(cleanPath, sourceContentByNorm[gtPath], m),
              unit_ids: uids.map(toAlias),
            });
          }
          const leftovers = (m.unitIds || []).filter((u) => !covered.has(u) && (!visibleUnitIds.size || visibleUnitIds.has(u)));
          if (leftovers.length) groups[0].unit_ids.push(...leftovers.map(toAlias));
          split.push({ mod_id: m.id, groups });
          splitModIds.add(m.id);
        }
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
    const label = sanitizeAsciiEnglish(bestDir.replace(/^src\//, '').replace(/[-_]/g, ' ')) || 'core';
    out[sub.id] = {
      dir: bestDir,
      summary: `Owns ${label} modules and related ${sanitizeAsciiEnglish(sub.layer || 'core') || 'core'} logic.`,
    };
    subGtDirs[sub.id] = bestDir;
  }
  return { plan: { subsystems: out }, subGtDirs };
}

function countDistinctSubdirsInPlan(plan) {
  const dirs = new Set();
  const addP = (p) => {
    const parts = String(p || '').replace(/^src\//, '').split('/').filter(Boolean);
    if (parts.length >= 2 && parts[0] !== 'vendor') dirs.add(parts[0]);
  };
  for (const v of Object.values(plan?.rename || {})) addP(v?.path);
  for (const sp of (plan?.split || [])) {
    for (const g of (sp?.groups || [])) addP(g?.path);
  }
  return [...dirs].sort();
}

/** Strict Wave-88 clue floor: >= 50% of non-lib modules must have real domain clues
 *  (mirrors `architect_grader.mjs:moduleHasDomainClues` + typed clues rendered by `summarizeModuleForArchitect`). */
function computeClueCoverage(nonLibModules) {
  if (!nonLibModules.length) return { withClues: 0, total: 0, ratio: 0 };
  let withClues = 0;
  for (const m of nonLibModules) {
    const c = m.clues || {};
    const hasExport = (m.exports || []).some((e) => typeof e === 'string' && e.length >= 3 && !/^_m\d+$/i.test(e) && !FORBIDDEN_BARREL_RE.test(e));
    const hasComp = (c.componentNames || []).length > 0;
    const hasDom = (c.domSelectors || []).length > 0 || (m.domTriggers || []).length > 0;
    const hasEp = (c.endpoints || []).length > 0;
    const hasDist = (m.distinctiveTokens || []).length > 0;
    const hasTyped = (c.storageKeys || []).length > 0 || (c.errorClues || []).length > 0 || (c.attrClues || []).length > 0 || (c.apiProps || []).length >= 2;
    const hasStr = (m.strings || []).some((s) => typeof s === 'string' && s.trim().length >= 5);
    if (hasExport || hasComp || hasDom || hasEp || hasDist || hasTyped || hasStr) withClues += 1;
  }
  return { withClues, total: nonLibModules.length, ratio: withClues / nonLibModules.length };
}

// ===================== Path Aliases, Real Entries & SPA HTML/DOM Context =====================
function loadTsPathAliases(cloneDir, srcRoot) {
  const aliases = [
    { prefix: '@/', target: srcRoot },
    { prefix: '~/', target: srcRoot },
  ];
  for (const cfgName of ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']) {
    const p = path.join(cloneDir, cfgName);
    if (!fs.existsSync(p)) continue;
    try {
      const stripped = fs.readFileSync(p, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/,\s*([}\]])/g, '$1');
      const cfg = JSON.parse(stripped);
      const co = cfg?.compilerOptions || {};
      const base = path.resolve(cloneDir, co.baseUrl || '.');
      for (const [k, vals] of Object.entries(co.paths || {})) {
        if (!Array.isArray(vals) || !vals.length) continue;
        if (k.endsWith('/*') && String(vals[0]).endsWith('/*')) {
          const prefix = k.slice(0, -1); // e.g. `@components/`
          const target = path.resolve(base, String(vals[0]).slice(0, -1));
          if (target.startsWith(cloneDir)) aliases.push({ prefix, target });
        }
      }
    } catch {}
  }
  return aliases;
}

function resolveFileWithExtensions(basePath) {
  const exts = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.json'];
  for (const e of exts) {
    const cand = basePath + e;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const idx of ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs']) {
      const cand = path.join(basePath, idx);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
  }
  return null;
}

function makeExtPlugin(cloneDir, srcRoot) {
  const aliases = loadTsPathAliases(cloneDir, srcRoot);
  return {
    name: 'ext-bare-with-aliases',
    setup(build) {
      build.onResolve({ filter: /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav|ogg|mp4|webm)(\?.*)?$/i }, (args) => {
        return { path: args.path, external: true };
      });
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point' || path.isAbsolute(args.path) || args.path.startsWith('#')) return null;
        for (const al of aliases) {
          if (args.path.startsWith(al.prefix)) {
            const rel = args.path.slice(al.prefix.length);
            const resolved = resolveFileWithExtensions(path.join(al.target, rel));
            if (resolved) return { path: resolved };
          }
        }
        return { path: args.path, external: true };
      });
    },
  };
}

function repoShortName(fullName) {
  const name = String(fullName || '').split('/').pop() || 'app';
  const clean = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return clean || 'app';
}

function extractStaticRenderedDomOutline(cloneDir, srcRoot) {
  if (!fs.existsSync(srcRoot)) return '';
  const elements = [];
  const seen = new Set();
  const stack = [srcRoot];
  let filesScanned = 0;
  while (stack.length && filesScanned < 35 && elements.length < 18) {
    const cur = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) { stack.push(full); continue; }
      if (!/\.(tsx|jsx|vue|svelte|html)$/.test(e.name)) continue;
      filesScanned++;
      let txt = '';
      try { txt = fs.readFileSync(full, 'utf8').slice(0, 12000); } catch { continue; }
      // Extract real semantic HTML/JSX tags with id, aria-label, data-testid, role, href, or short static className
      for (const m of txt.matchAll(/<(header|nav|main|section|aside|footer|form|dialog|canvas|audio|video|h1|h2|a|button)\b([^>{}\n]{0,160})>/gi)) {
        const tag = m[1].toLowerCase();
        const rawAttrs = m[2] || '';
        const attrs = [];
        for (const am of rawAttrs.matchAll(/\b(id|role|aria-label|data-testid|data-view|data-section|href|name)\s*=\s*["']([a-zA-Z0-9_/: .-]{2,48})["']/gi)) {
          const k = am[1].toLowerCase();
          const v = sanitizeAsciiEnglish(am[2]);
          if (v && !BAD_EXT_RE.test(v)) attrs.push(`${k}="${v}"`);
        }
        // Only include class if it has semantic domain words (skip pure Tailwind utility spam)
        const clsM = rawAttrs.match(/\bclass(?:Name)?\s*=\s*["']([a-zA-Z0-9_-]{3,40})["']/);
        if (clsM && !/^(?:flex|grid|block|hidden|relative|absolute|fixed|w-|h-|p-|m-|px-|py-|mx-|my-|bg-|text-|border-)/i.test(clsM[1])) {
          attrs.push(`class="${clsM[1]}"`);
        }
        if (!attrs.length && !['header', 'nav', 'main', 'canvas', 'audio', 'video', 'form'].includes(tag)) continue;
        const el = attrs.length ? `<${tag} ${attrs.slice(0, 3).join(' ')}></${tag}>` : `<${tag}></${tag}>`;
        if (!seen.has(el)) {
          seen.add(el);
          elements.push(el);
          if (elements.length >= 18) break;
        }
      }
      // Also capture real client-side route paths (`path="/settings"`, etc.)
      for (const rm of txt.matchAll(/\bpath\s*[:=]\s*["'](\/[a-zA-Z0-9_/: -]{2,36})["']/g)) {
        const rp = sanitizeAsciiEnglish(rm[1]);
        if (rp && !BAD_EXT_RE.test(rp)) {
          const el = `<a href="${rp}">${rp.replace(/^\//, '')}</a>`;
          if (!seen.has(el) && elements.length < 18) {
            seen.add(el);
            elements.push(el);
          }
        }
      }
    }
  }
  return elements.length ? elements.join('\n  ') : '';
}

function extractRealSpaContext(cloneDir, rinfo, slug) {
  let rawHtml = '';
  let htmlScriptEntry = null;
  for (const relHtml of ['index.html', 'public/index.html']) {
    const hp = path.join(cloneDir, relHtml);
    if (fs.existsSync(hp)) {
      try {
        rawHtml = fs.readFileSync(hp, 'utf8');
        break;
      } catch {}
    }
  }

  let domSummary = '';
  if (rawHtml) {
    // Extract real <script ... src="..."> entry point from index.html
    for (const m of rawHtml.matchAll(/<script[^>]*\ssrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      const srcAttr = String(m[1] || '').trim();
      if (!srcAttr || /^https?:\/\//i.test(srcAttr)) continue;
      const cleanRel = srcAttr.replace(/^\/+/, '').replace(/^\.\//, '');
      const abs = path.join(cloneDir, cleanRel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        htmlScriptEntry = abs;
        break;
      }
    }
    // Clean real HTML into production-style DOM summary (NEVER leak dev `/src/main.tsx`!)
    domSummary = rawHtml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<svg[^>]*>[\s\S]*?<\/svg>/gi, '<svg/>')
      .replace(/<script[^>]*\ssrc\s*=\s*["'][^"']*\.(?:tsx|ts|jsx|mts|cts)["'][^>]*>[\s\S]*?<\/script>/gi, '<script type="module" src="./assets/index.js"></script>')
      .replace(/<script([^>]*\ssrc=[^>]*)>[\s\S]*?<\/script>/gi, '<script$1></script>')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/data:[^"'\s]{40,}/gi, 'data:...')
      .replace(/[^\x09\x0a\x0d\x20-\x7e]+/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim();

    // If index.html is an un-rendered SPA shell (<div id="root"></div>), enrich with real static
    // rendered DOM elements from the repo's own JSX/HTML templates (matching Chrome runtime capture!)
    const semanticCount = (domSummary.match(/<(?:header|nav|main|section|aside|form|h1|h2|canvas|audio|video)\b/gi) || []).length;
    if (semanticCount < 3) {
      const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
      const outline = extractStaticRenderedDomOutline(cloneDir, srcRoot);
      if (outline) {
        if (/<\/body>/i.test(domSummary)) {
          domSummary = domSummary.replace(/<\/body>/i, `\n<main id="app-root">\n  ${outline}\n</main>\n</body>`);
        } else {
          domSummary = `${domSummary}\n<main id="app-root">\n  ${outline}\n</main>`;
        }
      }
    }
    domSummary = domSummary.slice(0, 1200);
  }

  let pageUrl = '';
  if (rinfo.arch_kind === 'spa' || rawHtml) {
    const pkgPath = path.join(cloneDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const hp = String(pj.homepage || '').trim();
        if (/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(hp) && !/github\.com/i.test(hp)) {
          pageUrl = hp.slice(0, 120);
        }
      } catch {}
    }
    if (!pageUrl) {
      const repoName = String(rinfo.full_name || slug).split('/').pop().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
      pageUrl = `https://app.${repoName}.example/`;
    }
  }

  // Scan src for dynamic import() stems for non-Vite SPA builds (real lazy route chunks if any)
  const inferredSiblings = [];
  if (rinfo.arch_kind === 'spa') {
    inferredSiblings.push('vendor.js');
    const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
    if (fs.existsSync(srcRoot)) {
      const stack = [srcRoot];
      let scanned = 0;
      while (stack.length && scanned < 40 && inferredSiblings.length < 6) {
        const cur = stack.pop();
        let ents = [];
        try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
          const full = path.join(cur, e.name);
          if (e.isDirectory()) { stack.push(full); continue; }
          if (!/\.(ts|tsx|js|jsx|mjs)$/.test(e.name)) continue;
          scanned++;
          try {
            const txt = fs.readFileSync(full, 'utf8');
            for (const m of txt.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
              const base = path.basename(m[1]).replace(/\.(ts|tsx|js|jsx|mjs)$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase();
              if (base && base.length >= 3 && base !== 'index' && !inferredSiblings.includes(`${base}.js`)) {
                inferredSiblings.push(`${base}.js`);
              }
            }
          } catch {}
        }
      }
    }
  }

  return { rawHtml, domSummary, pageUrl, htmlScriptEntry, inferredSiblings, fullName: rinfo.full_name || slug };
}

/** Find ONLY genuine repo entry points (ZERO synthetic barrels!). */
function findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx) {
  const entries = [];
  const pushIfFile = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (abs.startsWith(cloneDir) && fs.existsSync(abs) && fs.statSync(abs).isFile() && !entries.includes(abs)) {
      entries.push(abs);
    }
  };

  // 1. Real <script src="..."> from index.html
  if (spaCtx?.htmlScriptEntry) pushIfFile(spaCtx.htmlScriptEntry);

  // 2. Real package.json source/module/main/exports entry if it points to source (not dist/build)
  const pkgPath = path.join(cloneDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const cands = [pj.source, pj.module, pj.main];
      if (pj.exports && typeof pj.exports === 'object') {
        const dot = pj.exports['.'];
        if (typeof dot === 'string') cands.push(dot);
        else if (dot && typeof dot === 'object') cands.push(dot.import, dot.default, dot.source);
      }
      for (const c of cands) {
        if (typeof c !== 'string' || !c) continue;
        if (/(?:^|\/)(?:dist|build|out|cjs|esm)\//i.test(c)) continue;
        if (!/\.(ts|tsx|js|jsx|mjs)$/i.test(c)) continue;
        pushIfFile(path.join(cloneDir, c));
      }
    } catch {}
  }

  // 3. Discovered entry files & standard entry filenames in srcRoot
  for (const ef of (rinfo.entry_files || [])) pushIfFile(path.join(srcRoot, ef));
  const stdNames = rinfo.arch_kind === 'spa'
    ? ['main.tsx', 'main.ts', 'main.jsx', 'main.js', 'index.tsx', 'index.ts', 'index.jsx', 'index.js', 'App.tsx', 'App.jsx', 'App.ts', 'App.js']
    : ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.jsx', 'main.ts', 'main.js', 'mod.ts', 'app.js'];
  for (const nm of stdNames) pushIfFile(path.join(srcRoot, nm));

  return entries;
}

// ===================== Clean Real-Entry Bundlers =====================
async function bundleWithEsbuild(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const outJs = path.join(tmpOut, `${slug}.esbuild.js`);
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    jsx: 'automatic',
    sourcemap: 'external',
    sourcesContent: true,
    format: 'esm',
    target: 'es2020',
    plugins: [makeExtPlugin(cloneDir, srcRoot)],
    outfile: outJs,
    logLevel: 'silent',
  });
  const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
  const map = normalizeMapSources(JSON.parse(fs.readFileSync(outJs + '.map', 'utf8')), tmpOut, cloneDir);
  const dirs = countNonVendorDirs(map);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/bundle.js`,
      code,
      map,
      dirs,
      bundler: 'esbuild',
      html: spaCtx?.domSummary || spaCtx?.rawHtml || '',
      domSummary: spaCtx?.domSummary || '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: spaCtx?.inferredSiblings || [],
    };
  }
  return null;
}

async function bundleWithEsbuildTerser(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const unminJs = path.join(tmpOut, `${slug}.unmin.js`);
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: false,
    jsx: 'automatic',
    sourcemap: 'external',
    sourcesContent: true,
    format: 'esm',
    target: 'es2020',
    plugins: [makeExtPlugin(cloneDir, srcRoot)],
    outfile: unminJs,
    logLevel: 'silent',
  });
  const unminCode = stripSmComment(fs.readFileSync(unminJs, 'utf8'));
  const unminMap = normalizeMapSources(JSON.parse(fs.readFileSync(unminJs + '.map', 'utf8')), tmpOut, cloneDir);
  if (unminCode.length < 3000 || unminCode.length > 150_000) return null;

  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: `${slug}.terser.js` },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = JSON.parse(tRes.map);
  if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
    const lk = new Map();
    (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
    map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
  }
  const dirs = countNonVendorDirs(map);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/app.js`,
      code,
      map,
      dirs,
      bundler: 'esbuild_terser',
      html: spaCtx?.domSummary || spaCtx?.rawHtml || '',
      domSummary: spaCtx?.domSummary || '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: spaCtx?.inferredSiblings || [],
    };
  }
  return null;
}

function buildTranspiledJsMirror(cloneDir, mirrorDir) {
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        const rel = path.relative(cloneDir, full);
        const destRel = rel.replace(/\.(tsx|ts|jsx)$/, '.js');
        const destFull = path.join(mirrorDir, destRel);
        fs.mkdirSync(path.dirname(destFull), { recursive: true });
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const ext = path.extname(e.name).slice(1);
          const loader = ext === 'mjs' ? 'js' : ext;
          const tr = esbuild.transformSync(raw, { loader, jsx: 'automatic', target: 'es2020', format: 'esm' });
          fs.writeFileSync(destFull, tr.code, 'utf8');
        } catch {}
      } else if (e.name.endsWith('.json') && e.name !== 'package-lock.json') {
        const rel = path.relative(cloneDir, full);
        const destFull = path.join(mirrorDir, rel);
        fs.mkdirSync(path.dirname(destFull), { recursive: true });
        try { fs.copyFileSync(full, destFull); } catch {}
      }
    }
  }
  walk(cloneDir);
}

function runWebpackBundle(entryPath, contextDir, outDir, assetName, wpAliases) {
  fs.mkdirSync(outDir, { recursive: true });
  const aliasPrefixes = Object.keys(wpAliases || {});
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: contextDir,
      entry: entryPath,
      output: { path: outDir, filename: assetName },
      devtool: 'source-map',
      externals: [({ request }, cb) => {
        if (request && aliasPrefixes.some((p) => request === p || request.startsWith(p + '/'))) {
          return cb();
        }
        if (request && /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav)(\?.*)?$/i.test(request)) {
          return cb(null, 'var globalThis.__sm_asset__');
        }
        if (request && /^[^./]/.test(request) && !path.isAbsolute(request)) {
          return cb(null, 'var globalThis.__sm_ext__');
        }
        return cb();
      }],
      resolve: {
        alias: wpAliases || {},
        extensions: ['.js', '.mjs', '.jsx', '.json'],
        extensionAlias: { '.js': ['.js'], '.ts': ['.js'], '.tsx': ['.js'], '.jsx': ['.js'], '.mjs': ['.mjs', '.js'] },
      },
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: false,
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack error'));
      const outJs = path.join(outDir, assetName);
      const outMap = outJs + '.map';
      if (!fs.existsSync(outJs) || !fs.existsSync(outMap)) return reject(new Error('webpack missing output'));
      const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
      const map = JSON.parse(fs.readFileSync(outMap, 'utf8'));
      resolve({ code, map });
    });
  });
}

async function bundleWithWebpack5(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const mirrorDir = path.join(tmpOut, 'wp_mirror');
  const wpOut = path.join(tmpOut, 'wp_out');
  fs.mkdirSync(mirrorDir, { recursive: true });
  buildTranspiledJsMirror(cloneDir, mirrorDir);
  const relEntry = path.relative(cloneDir, entryPath).replace(/\.(tsx|ts|jsx)$/, '.js');
  const mirrorEntry = path.join(mirrorDir, relEntry);
  if (!fs.existsSync(mirrorEntry)) return null;

  const wpAliases = {};
  for (const al of loadTsPathAliases(cloneDir, srcRoot)) {
    const key = al.prefix.replace(/\/$/, '');
    const relTarget = path.relative(cloneDir, al.target);
    wpAliases[key] = path.join(mirrorDir, relTarget);
  }

  const assetName = `${slug}.webpack5.js`;
  const { code, map: rawMap } = await runWebpackBundle(mirrorEntry, mirrorDir, wpOut, assetName, wpAliases);
  const map = normalizeMapSources(rawMap, wpOut, mirrorDir);
  const dirs = countNonVendorDirs(map);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/main.js`,
      code,
      map,
      dirs,
      bundler: 'webpack5',
      html: spaCtx?.domSummary || spaCtx?.rawHtml || '',
      domSummary: spaCtx?.domSummary || '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: spaCtx?.inferredSiblings || [],
    };
  }
  return null;
}

function pickBestViteChunk(distDir, cloneDir, slug, spaCtx) {
  if (!fs.existsSync(distDir)) return null;
  const allJsFiles = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(js|mjs)$/.test(e.name) && !e.name.endsWith('.map')) {
        allJsFiles.push(full);
      }
    }
  };
  walk(distDir);

  const candidates = allJsFiles.filter((jf) => !/vendor/i.test(path.basename(jf)) && fs.existsSync(jf + '.map'));
  let best = null;
  for (const jf of candidates) {
    const code = stripSmComment(fs.readFileSync(jf, 'utf8'));
    if (code.length < MIN_BUNDLE_BYTES || code.length > MAX_BUNDLE_BYTES) continue;
    let map;
    try { map = JSON.parse(fs.readFileSync(jf + '.map', 'utf8')); } catch { continue; }
    map = normalizeMapSources(map, path.dirname(jf), cloneDir);
    if (!Array.isArray(map.sourcesContent)) map.sourcesContent = [];
    for (let i = 0; i < (map.sources || []).length; i++) {
      if (typeof map.sourcesContent[i] !== 'string') {
        const abs = path.join(cloneDir, map.sources[i]);
        if (fs.existsSync(abs)) {
          try { map.sourcesContent[i] = fs.readFileSync(abs, 'utf8'); } catch {}
        }
      }
    }
    const dirs = countNonVendorDirs(map);
    if (dirs.length < MIN_GT_DIRS) continue;
    const vendorCount = (map.sources || []).filter((s) => String(s).includes('node_modules')).length;
    const appCount = (map.sources || []).length - vendorCount;
    if (appCount < MIN_GT_FILES || vendorCount > appCount * 2) continue;

    // Real sibling chunk filenames from this Vite build!
    const siblingBundles = allJsFiles
      .filter((other) => other !== jf)
      .map((other) => path.basename(other))
      .slice(0, 8);

    // Prefer built index.html if it has richer semantic tags, otherwise keep our enriched spaCtx.domSummary
    let builtHtml = spaCtx?.domSummary || spaCtx?.rawHtml || '';
    let domSummary = spaCtx?.domSummary || '';
    const distHtmlPath = path.join(distDir, 'index.html');
    if (fs.existsSync(distHtmlPath)) {
      try {
        const rawDist = fs.readFileSync(distHtmlPath, 'utf8');
        const cleanDist = rawDist
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
          .replace(/<svg[^>]*>[\s\S]*?<\/svg>/gi, '<svg/>')
          .replace(/[^\x09\x0a\x0d\x20-\x7e]+/g, ' ')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n\s*\n+/g, '\n')
          .trim()
          .slice(0, 1200);
        if (cleanDist.length > domSummary.length) {
          builtHtml = cleanDist;
          domSummary = cleanDist;
        }
      } catch {}
    }

    if (!best || dirs.length > best.dirs.length || (dirs.length === best.dirs.length && code.length < best.code.length)) {
      best = {
        filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/${path.basename(jf)}`,
        code,
        map,
        dirs,
        bundler: 'vite_rollup',
        html: builtHtml,
        domSummary,
        pageUrl: spaCtx?.pageUrl || '',
        siblingBundles,
      };
    }
  }
  return best;
}

async function bundleWithViteRollup(cloneDir, slug, shardIdx, spaCtx) {
  const bunCache = path.join(os.tmpdir(), `w88_arch_s${shardIdx}_bun_${process.pid}`);
  fs.mkdirSync(bunCache, { recursive: true });
  const env = {
    ...process.env,
    CI: 'true',
    NODE_OPTIONS: '--max-old-space-size=768',
    BUN_INSTALL_CACHE_DIR: bunCache,
    HUSKY: '0',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    PUPPETEER_SKIP_DOWNLOAD: '1',
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
  };
  try {
    execFileSync('bun', ['install', '--no-progress'], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 });
    const vitePkg = path.join(cloneDir, 'node_modules', 'vite', 'dist', 'node', 'index.js');
    const viteBin = path.join(cloneDir, 'node_modules', '.bin', 'vite');
    if (!fs.existsSync(viteBin) && !fs.existsSync(vitePkg)) return null;

    if (fs.existsSync(vitePkg)) {
      const runner = path.join(cloneDir, '_w88_arch_vite_build.mjs');
      fs.writeFileSync(runner, `
import { build } from ${JSON.stringify(vitePkg)};
await build({
  root: process.cwd(),
  logLevel: 'silent',
  build: {
    outDir: '_w88_vite_split',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (String(id || '').replace(/\\\\/g, '/').includes('/node_modules/')) return 'vendor';
          return undefined;
        },
      },
    },
  },
});
`, 'utf8');
      try {
        execFileSync(process.execPath, [runner], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 });
        const bestSplit = pickBestViteChunk(path.join(cloneDir, '_w88_vite_split'), cloneDir, slug, spaCtx);
        if (bestSplit) return bestSplit;
      } catch {} finally {
        fs.rmSync(runner, { force: true });
      }
    }

    if (fs.existsSync(viteBin)) {
      execFileSync(viteBin, ['build', '--sourcemap', '--outDir', '_w88_vite_dist', '--emptyOutDir'], {
        cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000,
      });
      return pickBestViteChunk(path.join(cloneDir, '_w88_vite_dist'), cloneDir, slug, spaCtx);
    }
    return null;
  } catch {
    return null;
  } finally {
    fs.rmSync(bunCache, { recursive: true, force: true });
  }
}

async function bundleRepoCleanRealEntryOnly(cloneDir, rinfo, slug, targetBundler, shardIdx) {
  const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
  if (!fs.existsSync(srcRoot)) return null;

  const spaCtx = extractRealSpaContext(cloneDir, rinfo, slug);
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'w88a_out_'));
  try {
    // Try genuine Vite/Rollup build first for SPAs when requested (especially Vue/Svelte/Vite React SPAs)
    if (targetBundler === 'vite_rollup' && rinfo.has_vite_config) {
      const vb = await bundleWithViteRollup(cloneDir, slug, shardIdx, spaCtx);
      if (vb) return vb;
    }

    // For Vue/Svelte SFC SPAs, esbuild/webpack without SFC compiler can't bundle .vue/.svelte, so skip if vite failed
    if (rinfo.framework === 'vue' || rinfo.framework === 'svelte') return null;

    const entries = findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx);
    if (entries.length === 0) return null;

    const order = targetBundler === 'webpack5'
      ? ['webpack5', 'esbuild_terser', 'esbuild']
      : targetBundler === 'esbuild_terser'
        ? ['esbuild_terser', 'esbuild']
        : targetBundler === 'vite_rollup'
          ? ['esbuild_terser', 'webpack5', 'esbuild']
          : ['esbuild', 'esbuild_terser'];

    for (const bName of order) {
      for (const entryPath of entries) {
        try {
          let b = null;
          if (bName === 'webpack5') b = await bundleWithWebpack5(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          else if (bName === 'esbuild_terser') b = await bundleWithEsbuildTerser(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          else if (bName === 'esbuild') b = await bundleWithEsbuild(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          if (b && ALLOWED_CLEAN_BUNDLERS.has(b.bundler)) return b;
        } catch {}
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

// ===================== Row Extraction with Strict Wave-88 Envelope =====================
async function extractArchitectRowsFromBundle(bundle, repoLabel, rinfo, { resolution = 1.0, rebalance = true, modeTag = 'standard', emitStageA = false, emitMain = true } = {}) {
  if (!ALLOWED_CLEAN_BUNDLERS.has(bundle.bundler)) {
    throw new Error(`Disallowed bundler: ${bundle.bundler}`);
  }
  const shipped = bundle.code;
  const smap = bundle.map;
  if (shipped.length < MIN_BUNDLE_BYTES || shipped.length > MAX_BUNDLE_BYTES) return [];
  if (FORBIDDEN_BARREL_RE.test(shipped)) return [];
  // Skip non-English CJK/Cyrillic UI bundles so naming targets stay clean English
  const nonLatinHits = (shipped.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length;
  if (nonLatinHits > 20) return [];

  const skel = await dispatch('structural-skeleton', {
    code: shipped,
    filename: bundle.filename,
    html: bundle.html || '',
    resolution,
    rebalance,
    max_units_per_module: 24,
    max_chars_per_module: 18000,
    deobfuscate: false,
  });
  if (!skel?.ok || !Array.isArray(skel.modules)) return [];
  const nonLib = skel.modules.filter((m) => !m.library);
  if (nonLib.length < MIN_NONLIB_MODS || nonLib.length > MAX_NONLIB_MODS) return [];
  // Reject giant single-unit monoliths (>25KB in 1 unit)
  if (nonLib.some((m) => (m.unitIds || []).length <= 1 && Number(m.charCount || 0) > 25000)) return [];

  // Strict Wave-88 clue floor: >= 50% non-lib modules have high-signal clues
  const clueStats = computeClueCoverage(nonLib);
  if (clueStats.ratio < MIN_CLUE_FRACTION) return [];

  const ext = '.js';
  const bundleStem = deriveBundleStem(bundle.filename);
  const { unitGtPaths, unitGtVendor, sourceContentByNorm } = mapUnitsToGtFiles(shipped, skel.lifted_code || shipped, smap, skel.modules, { ext });
  const mappedUnits = Object.keys(unitGtPaths).length;
  const totalUnits = skel.modules.reduce((s, m) => s + (m.unitIds || []).length, 0);
  if (mappedUnits < 5 || mappedUnits < totalUnits * 0.50) return [];

  const distinctGtFiles = new Set(Object.values(unitGtPaths).filter((p) => !p.startsWith('src/vendor/')));
  if (distinctGtFiles.size < MIN_GT_FILES || distinctGtFiles.size > MAX_GT_FILES) return [];

  const rows = [];
  const archKind = rinfo.arch_kind || 'plain_js_oss';
  const sourceKind = archKind === 'spa'
    ? 'w88_spa_architect'
    : (archKind === 'ts_pkg_js_bundle' ? 'w88_ts_pkg_js_architect' : 'w88_plain_js_architect');

  // 1. Stage-A Subsystem Grouping row
  if (emitStageA && nonLib.length >= 6 && nonLib.length <= MAX_NONLIB_MODS) {
    const subsystems = clusterModulesIntoSubsystems(skel.modules, {
      targetSubsystems: Math.min(6, Math.max(3, Math.floor(nonLib.length / 2.2))),
      maxPerSubsystem: 6,
    });
    if (subsystems.length >= 2) {
      const stageAMsgs = buildSubsystemArchitectMessages(subsystems, {
        filename: bundle.filename,
        pageUrl: bundle.pageUrl || '',
      });
      const { plan: stageAPlan, subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
      const gradeA = gradeSubsystemPlan({ rawPlan: stageAPlan, subGtDirs });
      const distinctSubDirs = new Set(Object.values(subGtDirs));
      const userPrompt = String(stageAMsgs.find((m) => m.role === 'user')?.content || '');
      const promptBytesA = utf8PromptBytes(stageAMsgs);
      const stageATgt = JSON.stringify(stageAPlan);
      if (
        gradeA.valid &&
        gradeA.reward >= 0.85 &&
        distinctSubDirs.size >= MIN_GT_DIRS &&
        distinctSubDirs.size <= MAX_GT_DIRS &&
        userPrompt.includes('## Subsystems') &&
        !FORBIDDEN_BARREL_RE.test(userPrompt) &&
        !FORBIDDEN_BARREL_RE.test(stageATgt) &&
        promptBytesA <= MAX_ARCH_PROMPT_BYTES &&
        stageATgt.length <= MAX_ARCH_TARGET_CHARS &&
        !hasBadWrapperPrefix(stageAPlan, unitGtPaths, subGtDirs, null) &&
        allPlanSummariesEnglish(stageAPlan)
      ) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          harness_rev: HARNESS_REV,
          task: 'subsystem_stage_a',
          profile: 'module_architect',
          compiler_variant: 'module_architect',
          bundler: bundle.bundler,
          repo: repoLabel,
          source_repo: rinfo.full_name,
          license: rinfo.license || '',
          domain: rinfo.domain || 'oss',
          bucket: rinfo.bucket || archKind,
          arch_kind: archKind,
          framework: rinfo.framework || (archKind === 'spa' ? 'spa' : 'oss'),
          source_kind: sourceKind,
          ts_authored_js_bundle: Boolean(rinfo.ts_authored || archKind === 'ts_pkg_js_bundle'),
          has_dom_context: Boolean(bundle.domSummary || bundle.pageUrl),
          filename: bundle.filename,
          ext,
          nonlib_mod_count: nonLib.length,
          clue_ratio: Number(clueStats.ratio.toFixed(3)),
          distinct_gt_dirs: [...distinctSubDirs].sort(),
          real_gt_module_count: distinctGtFiles.size,
          prompt_bytes: promptBytesA,
          messages: [...stageAMsgs, { role: 'assistant', content: stageATgt }],
          prompt_messages: stageAMsgs,
          assistant_target: stageATgt,
          response_schema: SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
          gt_plan: stageAPlan,
          sub_gt_dirs: subGtDirs,
          gt_grade: gradeA,
        });
      }
    }
  }

  if (!emitMain) return rows;

  // 2. Main 1-shot Architect row (`architect_v1`, `architect_v1_perturbed_merge`, `architect_v1_perturbed_split`)
  const gtPlan = synthesizeGroundTruthPlan(skel.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
  const planDirs = countDistinctSubdirsInPlan(gtPlan);
  const minGtReward = modeTag === 'standard' ? 0.78 : 0.85;

  if (planDirs.length >= MIN_GT_DIRS && planDirs.length <= MAX_GT_DIRS) {
    const grade = gradeArchitectPlan({ rawPlan: gtPlan, preModules: skel.modules, unitGtPaths, ext, bundleStem });
    const okPerturbed = modeTag === 'standard'
      ? true
      : modeTag === 'perturbed_split'
        ? (gtPlan.split.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED)
        : (gtPlan.merge.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED);

    if (grade.valid && grade.reward >= minGtReward && okPerturbed) {
      const msgs = buildArchitectMessages(skel.modules, {
        filename: bundle.filename,
        pageUrl: bundle.pageUrl || '',
        domSummary: bundle.domSummary || '',
        bundleStem,
        ext,
        siblingBundles: bundle.siblingBundles || [],
      });
      const userPrompt = String(msgs.find((m) => m.role === 'user')?.content || '');
      const promptBytes = utf8PromptBytes(msgs);
      const tgtStr = JSON.stringify(gtPlan);
      const compactPre = skel.modules.map(({ code: _c, ...rest }) => rest);
      const hasSubgroups = nonLib.some((m) => Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2);

      if (
        userPrompt.includes('"u0"') &&
        !FORBIDDEN_BARREL_RE.test(userPrompt) &&
        !FORBIDDEN_BARREL_RE.test(tgtStr) &&
        promptBytes <= MAX_ARCH_PROMPT_BYTES &&
        tgtStr.length <= MAX_ARCH_TARGET_CHARS &&
        !hasBadWrapperPrefix(gtPlan, unitGtPaths, null, compactPre) &&
        !hasInvalidExtOrSplit(gtPlan, compactPre, unitGtPaths, ext) &&
        allPlanSummariesEnglish(gtPlan)
      ) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          harness_rev: HARNESS_REV,
          task: modeTag === 'standard' ? 'architect_v1' : `architect_v1_${modeTag}`,
          profile: 'module_architect',
          compiler_variant: 'module_architect',
          bundler: bundle.bundler,
          repo: repoLabel,
          source_repo: rinfo.full_name,
          license: rinfo.license || '',
          domain: rinfo.domain || 'oss',
          bucket: rinfo.bucket || archKind,
          arch_kind: archKind,
          framework: rinfo.framework || (archKind === 'spa' ? 'spa' : 'oss'),
          source_kind: sourceKind,
          ts_authored_js_bundle: Boolean(rinfo.ts_authored || archKind === 'ts_pkg_js_bundle'),
          has_dom_context: Boolean(bundle.domSummary || bundle.pageUrl),
          has_candidate_subgroups: hasSubgroups,
          filename: bundle.filename,
          ext,
          bundle_stem: bundleStem,
          nonlib_mod_count: nonLib.length,
          clue_ratio: Number(clueStats.ratio.toFixed(3)),
          distinct_gt_dirs: planDirs,
          real_gt_module_count: distinctGtFiles.size,
          prompt_bytes: promptBytes,
          messages: [...msgs, { role: 'assistant', content: tgtStr }],
          prompt_messages: msgs,
          assistant_target: tgtStr,
          response_schema: ARCHITECT_RESPONSE_SCHEMA,
          gt_plan: gtPlan,
          pre_modules: compactPre,
          unit_gt_paths: unitGtPaths,
          gt_grade: grade,
        });
      }
    }
  }

  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const outDir = path.resolve(getArg('--out-dir', DEFAULT_OUT_DIR));
  const shardIdx = Number(getArg('--shard-idx', '0'));
  const numShards = Math.max(1, Number(getArg('--num-shards', '1')));
  const reposFileArg = getArg('--repos-file', path.join(outDir, 'discovered_repos.json'));
  const outPrefix = getArg('--out-prefix', 'raw_wave88_arch');
  const targetTotalPerShard = Number(getArg('--target-rows', '120'));
  const maxBundlersPerRepo = Math.max(1, Number(getArg('--max-bundlers', '1')));
  const suffix = numShards > 1 ? `_s${shardIdx}` : '';

  fs.mkdirSync(outDir, { recursive: true });
  const disc = JSON.parse(fs.readFileSync(reposFileArg, 'utf8'));
  const allRepos = disc.arch_repos || [];
  // Interleave buckets across shards so every shard gets the exact same SPA / TS / JS mix
  const byB = { spa: [], ts_lib: [], js_lib: [] };
  for (const r of allRepos) {
    const b = r.bucket || (r.arch_kind === 'spa' ? 'spa' : (r.arch_kind === 'ts_pkg_js_bundle' ? 'ts_lib' : 'js_lib'));
    (byB[b] || byB.js_lib).push(r);
  }
  const interleaved = [];
  const maxLen = Math.max(byB.spa.length, byB.ts_lib.length, byB.js_lib.length);
  for (let k = 0; k < maxLen; k++) {
    if (k < byB.spa.length) interleaved.push(byB.spa[k]);
    if (k < byB.ts_lib.length) interleaved.push(byB.ts_lib[k]);
    if (k < byB.js_lib.length) interleaved.push(byB.js_lib[k]);
  }
  const myRepos = interleaved.filter((_, i) => i % numShards === shardIdx);

  const outFile = path.join(outDir, `${outPrefix}${suffix}.jsonl`);
  const logFile = path.join(outDir, `_${outPrefix}_log${suffix}.json`);

  const doneLog = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : { repos: {} };
  const seenPromptHashes = new Set();
  const byTask = {};
  const byBundler = {};
  const byBucket = {};
  let totalRows = 0;

  if (fs.existsSync(outFile)) {
    for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const u = String((r.prompt_messages || []).find((m) => m.role === 'user')?.content || '');
        if (u) seenPromptHashes.add(crypto.createHash('sha256').update(u.trim()).digest('hex'));
        byTask[r.task] = (byTask[r.task] || 0) + 1;
        byBundler[r.bundler || 'unknown'] = (byBundler[r.bundler || 'unknown'] || 0) + 1;
        byBucket[r.bucket || 'unknown'] = (byBucket[r.bucket || 'unknown'] || 0) + 1;
        totalRows++;
      } catch {}
    }
  }

  console.log(
    `[w88-arch${suffix}] Loaded ${myRepos.length}/${interleaved.length} repos (existing=${totalRows}, target=${targetTotalPerShard}, harness=${HARNESS_REV}, ZERO __sm_all barrels)`,
  );

  const nonViteCycle = ['esbuild_terser', 'webpack5', 'esbuild'];
  let nonViteIdx = shardIdx;

  for (let i = 0; i < myRepos.length; i++) {
    if (
      totalRows >= targetTotalPerShard &&
      (byTask.architect_v1 || 0) >= Math.ceil(targetTotalPerShard * 0.34) &&
      (byTask.architect_v1_perturbed_merge || 0) >= Math.ceil(targetTotalPerShard * 0.28) &&
      (byTask.architect_v1_perturbed_split || 0) >= Math.ceil(targetTotalPerShard * 0.23) &&
      (byTask.subsystem_stage_a || 0) >= Math.ceil(targetTotalPerShard * 0.10)
    ) {
      console.log(`[w88-arch${suffix}] Target reached at repo ${i}/${myRepos.length}!`);
      break;
    }

    const rinfo = myRepos[i];
    const fn = rinfo.full_name;
    if (doneLog.repos[fn]) continue;

    // For Vue/Svelte SPAs, always try vite_rollup; for React/Vanilla Vite SPAs, try vite_rollup on ~33% and fast clean bundlers on ~67%
    const isSfcSpa = rinfo.framework === 'vue' || rinfo.framework === 'svelte';
    const wantVite = Boolean(rinfo.has_vite_config) && (isSfcSpa || ((i + shardIdx) % 3 === 0));
    const targetBundler = wantVite ? 'vite_rollup' : nonViteCycle[nonViteIdx++ % nonViteCycle.length];

    const slug = slugify(fn);
    const repoLabel = `w88arch__${slug}`;
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), `w88a_${slug.slice(0, 14)}_`));
    const t0 = Date.now();
    let repoRows = 0;

    try {
      execFileSync('git', ['clone', '--depth', '1', '--single-branch', `https://github.com/${fn}.git`, cloneDir], {
        stdio: 'pipe', timeout: 50_000,
      });

      let bundle = await bundleRepoCleanRealEntryOnly(cloneDir, rinfo, slug, targetBundler, shardIdx);
      if (!bundle) {
        doneLog.repos[fn] = { ok: false, reason: 'no_clean_real_entry_bundle', targetBundler, bucket: rinfo.bucket };
        console.log(`[w88-arch${suffix}] (${i + 1}/${myRepos.length}) SKIP ${fn} [${rinfo.bucket}/${rinfo.framework}]: no_clean_real_entry_bundle (wanted=${targetBundler})`);
      } else {
        const emitRow = (r) => {
          const u = String((r.prompt_messages || []).find((m) => m.role === 'user')?.content || '');
          const ph = crypto.createHash('sha256').update(u.trim()).digest('hex');
          if (seenPromptHashes.has(ph)) return false;
          seenPromptHashes.add(ph);
          fs.appendFileSync(outFile, JSON.stringify(r) + '\n', 'utf8');
          byTask[r.task] = (byTask[r.task] || 0) + 1;
          byBundler[r.bundler] = (byBundler[r.bundler] || 0) + 1;
          byBucket[r.bucket] = (byBucket[r.bucket] || 0) + 1;
          totalRows++;
          repoRows++;
          return true;
        };

        const runAllTasksOnBundle = async (bnd) => {
          let gotStd = false;
          let gotStageA = false;
          let gotMerge = false;
          let gotSplit = false;

          // 1. Standard `architect_v1` + `subsystem_stage_a`
          for (const res of [1.0, 1.35, 0.8, 1.65]) {
            if (gotStd) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                resolution: res, rebalance: true, modeTag: 'standard', emitStageA: !gotStageA, emitMain: true,
              });
              for (const r of rows) {
                if (r.task === 'subsystem_stage_a' && !gotStageA && emitRow(r)) gotStageA = true;
                if (r.task === 'architect_v1' && !gotStd && emitRow(r)) gotStd = true;
              }
            } catch {}
          }

          // Optional Stage-A fallback at slightly higher resolution (if standard had 4-5 mods -> 7-14 mods)
          if (!gotStageA) {
            for (const resA of [1.5, 1.9]) {
              if (gotStageA) break;
              try {
                const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                  resolution: resA, rebalance: true, modeTag: 'standard', emitStageA: true, emitMain: false,
                });
                for (const r of rows) {
                  if (r.task === 'subsystem_stage_a' && !gotStageA && emitRow(r)) gotStageA = true;
                }
              } catch {}
            }
          }

          // 2. Perturbed Merge (over-segmented -> real merge >= 1 & delta_partition >= 0.05)
          for (const cfg of [
            { resolution: 1.9, rebalance: false },
            { resolution: 2.3, rebalance: false },
            { resolution: 1.45, rebalance: false },
            { resolution: 2.8, rebalance: false },
            { resolution: 1.6, rebalance: true },
          ]) {
            if (gotMerge) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                ...cfg, modeTag: 'perturbed_merge', emitStageA: false, emitMain: true,
              });
              for (const r of rows) {
                if (r.task === 'architect_v1_perturbed_merge' && !gotMerge && emitRow(r)) gotMerge = true;
              }
            } catch {}
          }

          // 3. Perturbed Split (under-segmented -> real split >= 1 & delta_partition >= 0.05)
          for (const cfg of [
            { resolution: 0.45, rebalance: false },
            { resolution: 0.30, rebalance: false },
            { resolution: 0.60, rebalance: false },
            { resolution: 0.75, rebalance: false },
            { resolution: 0.20, rebalance: false },
          ]) {
            if (gotSplit) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                ...cfg, modeTag: 'perturbed_split', emitStageA: false, emitMain: true,
              });
              for (const r of rows) {
                if (r.task === 'architect_v1_perturbed_split' && !gotSplit && emitRow(r)) gotSplit = true;
              }
            } catch {}
          }
        };

        await runAllTasksOnBundle(bundle);
        // If vite_rollup produced a bundle that didn't fit our module envelope, try esbuild_terser on real entry (non-SFC only)
        if (repoRows === 0 && bundle.bundler === 'vite_rollup' && !isSfcSpa) {
          const fb = await bundleRepoCleanRealEntryOnly(cloneDir, rinfo, slug, 'esbuild_terser', shardIdx);
          if (fb) {
            bundle = fb;
            await runAllTasksOnBundle(bundle);
          }
        }
        // Optional 2nd / 3rd distinct clean bundler profiles on qualifying repos
        if (maxBundlersPerRepo >= 2 && repoRows > 0 && !isSfcSpa) {
          const usedBundlers = new Set([bundle.bundler]);
          const allOrder = ['esbuild', 'esbuild_terser', 'webpack5'];
          for (const nextB of allOrder) {
            if (usedBundlers.size >= maxBundlersPerRepo) break;
            if (usedBundlers.has(nextB)) continue;
            const bn = await bundleRepoCleanRealEntryOnly(cloneDir, rinfo, slug, nextB, shardIdx);
            if (bn && !usedBundlers.has(bn.bundler)) {
              usedBundlers.add(bn.bundler);
              await runAllTasksOnBundle(bn);
            }
          }
        }

        const elapsed = Number(((Date.now() - t0) / 1000).toFixed(1));
        doneLog.repos[fn] = {
          ok: repoRows > 0,
          rows: repoRows,
          bundler: bundle.bundler,
          bucket: rinfo.bucket,
          arch_kind: rinfo.arch_kind,
          has_dom: Boolean(bundle.domSummary),
          dirs: bundle.dirs,
          elapsed_s: elapsed,
        };
        console.log(
          `[w88-arch${suffix}] (${i + 1}/${myRepos.length}) ${repoRows > 0 ? 'OK' : 'ZERO'} ${fn} `
          + `[${bundle.bundler}/${rinfo.bucket}/${rinfo.framework} dom=${bundle.domSummary ? 'Y' : 'N'}] +${repoRows} rows `
          + `(total=${totalRows}, dirs=${bundle.dirs.slice(0, 5).join(',')}, ${elapsed}s) | tasks=${JSON.stringify(byTask)}`,
        );
      }
    } catch (err) {
      doneLog.repos[fn] = { ok: false, reason: String(err?.message || err).slice(0, 140), bucket: rinfo.bucket };
      console.log(`[w88-arch${suffix}] (${i + 1}/${myRepos.length}) ERR ${fn}: ${doneLog.repos[fn].reason}`);
    } finally {
      fs.rmSync(cloneDir, { recursive: true, force: true });
      fs.writeFileSync(logFile, JSON.stringify(doneLog, null, 2) + '\n', 'utf8');
    }
  }

  console.log(`\n[w88-arch${suffix}] DONE: total_rows=${totalRows} byBucket=${JSON.stringify(byBucket)} byBundler=${JSON.stringify(byBundler)} byTask=${JSON.stringify(byTask)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
