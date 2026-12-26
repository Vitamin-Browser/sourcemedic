#!/usr/bin/env node
/**
 * Canonical deterministic grader for `sourcemedic.architect.v1` (both 1-shot Architect and
 * Stage-A Subsystem Grouping). Shared verbatim by offline eval and Tinker GRPO RL rewards.
 *
 * Imports directly from `service/src/module_architect.mjs` and `service/src/bundle_partitioner.mjs`
 * so grading logic never drifts from runtime execution.
 */
import fs from 'node:fs';
import {
  applyArchitectPlan,
  buildUnitAliasTables,
  salvageTruncatedArchitectJson,
  sanitizeModulePath,
} from '../../service/src/module_architect.mjs';
import { evaluatePartitionMetrics } from '../../service/src/bundle_partitioner.mjs';

const GENERIC_LEAF_RE = /^(?:module|mod|part|chunk|bundle|file|misc|other|unknown|temp|tmp|http|https|index|app|main|utils?|helpers?|common|shared)[-_]?\d*$/i;
const PATH_STOP = new Set(['src', 'lib', 'dist', 'build', 'esm', 'cjs', 'es', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'index', 'main']);

export function parseJsonLoose(text) {
  if (text && typeof text === 'object') return text;
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try { return JSON.parse(candidate); } catch {}
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch {}
  }
  return salvageTruncatedArchitectJson(candidate);
}

export function splitPathTokens(segStr) {
  return String(segStr || '')
    .replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !PATH_STOP.has(t) && !/^\d+$/.test(t));
}

export function tokenF1(predTokens, gtTokens) {
  const p = new Set(predTokens);
  const g = new Set(gtTokens);
  if (!p.size && !g.size) return 1.0;
  if (!p.size || !g.size) return 0.0;
  let hits = 0;
  for (const pt of p) {
    if (g.has(pt)) {
      hits += 1;
    } else {
      // Soft stem/prefix credit (e.g. `controls` vs `control`, `tracks` vs `track`)
      for (const gt of g) {
        if ((pt.length >= 4 && gt.startsWith(pt)) || (gt.length >= 4 && pt.startsWith(gt))) {
          hits += 0.7;
          break;
        }
      }
    }
  }
  const prec = Math.min(1, hits / p.size);
  const rec = Math.min(1, hits / g.size);
  return prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0.0;
}

export function hierarchicalPathScore(predPath, gtPath) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^src\//, '').replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  const pParts = norm(predPath).split('/').filter(Boolean);
  const gParts = norm(gtPath).split('/').filter(Boolean);
  const pLeaf = pParts.length ? pParts[pParts.length - 1] : '';
  const gLeaf = gParts.length ? gParts[gParts.length - 1] : '';
  const pDirs = pParts.slice(0, -1).join('/');
  const gDirs = gParts.slice(0, -1).join('/');

  const leafF1 = tokenF1(splitPathTokens(pLeaf), splitPathTokens(gLeaf));
  const dirF1 = tokenF1(splitPathTokens(pDirs), splitPathTokens(gDirs));
  const allF1 = tokenF1(splitPathTokens(norm(predPath)), splitPathTokens(norm(gtPath)));
  // Reward matching both directory hierarchy and leaf name, while giving partial credit when tokens
  // appear across dir/leaf boundary (e.g. `src/player-controls.js` vs `src/player/controls.js`).
  const score = gDirs
    ? Math.max(0.45 * dirF1 + 0.55 * leafF1, 0.75 * allF1)
    : Math.max(leafF1, 0.85 * allF1);
  return { score, leafF1, dirF1, allF1 };
}

function isGenericPath(p) {
  const leaf = String(p || '').split('/').pop()?.replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '') || '';
  return GENERIC_LEAF_RE.test(leaf);
}

function moduleHasDomainClues(m) {
  const c = m.clues || {};
  return Boolean(
    (m.exports || []).some((e) => e.length >= 3)
    || (c.endpoints || []).length
    || (c.componentNames || []).length
    || (c.domSelectors || []).length
    || (c.storageKeys || []).length
    || (m.domTriggers || []).length
    || (m.strings || []).some((s) => String(s).length >= 5),
  );
}

function summaryGroundingScore(mod) {
  const s = String(mod.summary || '').trim();
  if (s.length < 16 || s.length > 220) return 0.0;
  const sToks = new Set(splitPathTokens(s));
  if (sToks.size < 3) return 0.0;
  // Check grounding against module path, exports, clues, or strings
  const clueToks = new Set([
    ...splitPathTokens(mod.path),
    ...(mod.exports || []).flatMap(splitPathTokens),
    ...(mod.strings || []).slice(0, 6).flatMap(splitPathTokens),
    ...(mod.clues?.endpoints || []).flatMap(splitPathTokens),
    ...(mod.clues?.componentNames || []).flatMap(splitPathTokens),
    ...(mod.clues?.storageKeys || []).flatMap(splitPathTokens),
  ]);
  for (const t of sToks) {
    if (clueToks.has(t)) return 1.0;
  }
  return 0.35;
}

/**
 * Grade a `sourcemedic.architect.v1` plan against deterministic pre-Architect modules and
 * source-map ground-truth per-unit file paths.
 */
export function gradeArchitectPlan({
  rawPlan,
  preModules = [],
  unitGtPaths = {},
  ext = '.js',
  bundleStem = '',
} = {}) {
  const plan = parseJsonLoose(rawPlan);
  const preNonLib = preModules.filter((m) => !m.library);
  const allPreUnitIds = new Set(preModules.flatMap((m) => m.unitIds || []));
  const preModIds = new Set(preModules.map((m) => m.id));

  const fail = (reason) => ({
    valid: false,
    reason,
    reward: 0.0,
    ari: 0.0,
    v_measure: 0.0,
    delta_partition: 0.0,
    path_f1: 0.0,
    dir_f1: 0.0,
    leaf_f1: 0.0,
    generic_rate: 1.0,
    size_balance: 0.0,
    summary_score: 0.0,
    merged_count: 0,
    split_count: 0,
  });

  if (!plan || typeof plan !== 'object' || !plan.rename || typeof plan.rename !== 'object') {
    return fail('missing_rename_object');
  }
  if (plan.merge !== undefined && !Array.isArray(plan.merge)) return fail('invalid_merge_type');
  if (plan.split !== undefined && !Array.isArray(plan.split)) return fail('invalid_split_type');

  // Strict reference & extension & traversal checks
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(ext) ? ext.toLowerCase() : '.js';
  for (const [mid, info] of Object.entries(plan.rename)) {
    if (!preModIds.has(mid)) return fail(`unknown_rename_mod_id:${mid}`);
    if (!info || typeof info !== 'object' || typeof info.path !== 'string' || !info.path.trim()) {
      return fail(`invalid_rename_entry:${mid}`);
    }
    if (info.path.includes('..')) return fail(`path_traversal:${info.path}`);
    if (!info.path.trim().toLowerCase().endsWith(targetExt)) return fail(`wrong_extension:${info.path}`);
  }
  for (const pair of (plan.merge || [])) {
    if (!Array.isArray(pair) || pair.length !== 2) return fail('invalid_merge_pair');
    if (!preModIds.has(pair[0]) || !preModIds.has(pair[1])) return fail(`unknown_merge_mod_id:${pair.join(',')}`);
    if (pair[0] === pair[1]) return fail('self_merge');
  }
  const { aliasToId, subgroupToUnits } = buildUnitAliasTables(preModules);
  for (const sp of (plan.split || [])) {
    if (!sp || typeof sp !== 'object' || typeof sp.mod_id !== 'string' || !Array.isArray(sp.groups)) {
      return fail('invalid_split_shape');
    }
    if (!preModIds.has(sp.mod_id)) {
      return fail(`unknown_split_mod_id:${sp.mod_id}`);
    }
    if (sp.groups.length < 2) {
      return fail(`split_too_few_groups:${sp.mod_id}:${sp.groups.length}`);
    }
    for (const grp of sp.groups) {
      const hasUids = Array.isArray(grp?.unit_ids) && grp.unit_ids.length > 0;
      const hasSgs = Array.isArray(grp?.subgroup_ids) && grp.subgroup_ids.length > 0;
      if (!grp || typeof grp.path !== 'string' || !grp.path.trim() || (!hasUids && !hasSgs)) {
        return fail('invalid_split_group');
      }
      if (grp.path.includes('..')) return fail(`split_path_traversal:${grp.path}`);
      if (!grp.path.trim().toLowerCase().endsWith(targetExt)) return fail(`split_wrong_extension:${grp.path}`);
      for (const uid of (grp.unit_ids || [])) {
        const resolved = aliasToId.get(uid) || uid;
        if (!allPreUnitIds.has(resolved)) return fail(`unknown_split_unit_id:${uid}`);
      }
      for (const sg of (grp.subgroup_ids || [])) {
        if (!subgroupToUnits.has(`${sp.mod_id}:${sg}`) && !subgroupToUnits.has(sg)) {
          return fail(`unknown_split_subgroup_id:${sg}`);
        }
      }
    }
  }

  // Check duplicate raw target paths BEFORE `applyArchitectPlan` (which silently deduplicates via -2/-3),
  // matching `validateArchitectPlan` normalization in `service/src/module_architect.mjs`.
  const droppedByMerge = new Set((plan.merge || []).map((p) => p[1]));
  const splitModIds = new Set(
    (plan.split || [])
      .filter((sp) => sp && typeof sp === 'object' && typeof sp.mod_id === 'string' && Array.isArray(sp.groups) && sp.groups.length >= 2)
      .map((sp) => sp.mod_id),
  );
  const plannedPaths = new Set();
  for (const [mid, info] of Object.entries(plan.rename || {})) {
    if (!droppedByMerge.has(mid) && !splitModIds.has(mid)) {
      const norm = sanitizeModulePath(info.path.trim(), { ext: targetExt });
      if (plannedPaths.has(norm)) return fail(`duplicate_path:${norm}`);
      plannedPaths.add(norm);
    }
  }
  for (const sp of (plan.split || [])) {
    for (const grp of (sp.groups || [])) {
      const norm = sanitizeModulePath(grp.path.trim(), { ext: targetExt });
      if (plannedPaths.has(norm)) return fail(`duplicate_path:${norm}`);
      plannedPaths.add(norm);
    }
  }

  // Apply plan deterministically using the exact runtime function
  const used = new Set();
  const postMods = applyArchitectPlan(preModules, plan, { ext: targetExt, bundleStem, usedPaths: used });
  const postUnitIds = new Set(postMods.flatMap((m) => m.unitIds || []));
  if (postUnitIds.size !== allPreUnitIds.size) {
    return fail(`unit_count_mismatch:${postUnitIds.size}/${allPreUnitIds.size}`);
  }

  // Check duplicate raw paths across post-apply modules as a belt-and-suspenders guard
  const seenPaths = new Set();
  for (const m of postMods) {
    const p = sanitizeModulePath(m.path, { ext: targetExt });
    if (seenPaths.has(p)) return fail(`duplicate_path:${p}`);
    seenPaths.add(p);
  }

  // 1. Partition Quality (0.40 weight): ARI + V-measure on GT-mapped units
  const modulesToUnitMap = (mods) => {
    const out = {};
    for (const m of mods || []) {
      for (const uid of (m.unitIds || [])) out[uid] = m.id;
    }
    return out;
  };
  const gtFiles = new Set();
  const gtObj = {};
  for (const [uid, gpath] of Object.entries(unitGtPaths || {})) {
    if (allPreUnitIds.has(uid) && gpath) {
      gtObj[uid] = gpath;
      gtFiles.add(gpath);
    }
  }
  const prePart = Object.keys(gtObj).length >= 2
    ? evaluatePartitionMetrics(modulesToUnitMap(preModules), gtObj)
    : { ari: 1.0, v_measure: 1.0 };
  const postPart = Object.keys(gtObj).length >= 2
    ? evaluatePartitionMetrics(modulesToUnitMap(postMods), gtObj)
    : { ari: 1.0, v_measure: 1.0 };
  const prePartScore = 0.5 * Math.max(0, prePart.ari) + 0.5 * postOrZero(prePart.v_measure);
  const postPartScore = 0.5 * Math.max(0, postPart.ari) + 0.5 * postOrZero(postPart.v_measure);
  const deltaPart = postPartScore - prePartScore;

  // 2. Hierarchical File Path & Domain Naming Quality (0.35 weight)
  let pathWeightedSum = 0;
  let dirWeightedSum = 0;
  let leafWeightedSum = 0;
  let pathWeightTotal = 0;
  let genericCount = 0;
  let clueBearingMods = 0;
  let summarySum = 0;
  const postNonLib = postMods.filter((m) => !m.library);

  for (const m of postNonLib) {
    // Score against each unit's GT path inside this module (or majority GT path)
    let mWeight = 0;
    for (const uid of (m.unitIds || [])) {
      const gt = gtObj[uid];
      if (!gt) continue;
      const hs = hierarchicalPathScore(m.path, gt);
      pathWeightedSum += hs.score;
      dirWeightedSum += hs.dirF1;
      leafWeightedSum += hs.leafF1;
      pathWeightTotal += 1;
      mWeight += 1;
    }
    if (moduleHasDomainClues(m)) {
      clueBearingMods += 1;
      if (isGenericPath(m.path)) genericCount += 1;
    }
    summarySum += summaryGroundingScore(m);
  }
  const pathF1 = pathWeightTotal > 0 ? pathWeightedSum / pathWeightTotal : 0.0;
  const dirF1 = pathWeightTotal > 0 ? dirWeightedSum / pathWeightTotal : 0.0;
  const leafF1 = pathWeightTotal > 0 ? leafWeightedSum / pathWeightTotal : 0.0;
  const genericRate = clueBearingMods > 0 ? genericCount / clueBearingMods : 0.0;
  const summaryScore = postNonLib.length > 0 ? summarySum / postNonLib.length : 1.0;

  // 3. Size Balance & Editability (0.25 weight: 0.15 balance + 0.10 summary grounding)
  let inBounds = 0;
  let singleUnitShards = 0;
  for (const m of postNonLib) {
    const uCount = (m.unitIds || []).length;
    const chars = Number(m.charCount || 0);
    const okUnits = uCount >= 2 && uCount <= 28;
    const okChars = chars === 0 || (chars >= 400 && chars <= 26000);
    if (okUnits && okChars) inBounds += 1;
    if (uCount <= 1) singleUnitShards += 1;
  }
  let sizeBalance = postNonLib.length > 0 ? inBounds / postNonLib.length : 1.0;
  if (postNonLib.length === 1 && gtFiles.size >= 3) sizeBalance = Math.max(0, sizeBalance - 0.5); // monolith collapse
  if (postNonLib.length >= 4 && (singleUnitShards / postNonLib.length) > 0.30) {
    sizeBalance = Math.max(0, sizeBalance - 0.25); // shard explosion
  }

  // Coverage penalty if model skipped renaming > 20% of non-library modules
  const renamedIds = new Set(Object.keys(plan.rename || {}));
  const splitIds = new Set((plan.split || []).map((s) => s.mod_id));
  const droppedIds = new Set((plan.merge || []).map((p) => p[1]));
  const addressed = preNonLib.filter((m) => renamedIds.has(m.id) || splitIds.has(m.id) || droppedIds.has(m.id)).length;
  const renameCoverage = preNonLib.length > 0 ? addressed / preNonLib.length : 1.0;

  const partComponent = Math.min(1.0, Math.max(0.0, postPartScore + 0.25 * Math.max(-0.4, Math.min(0.4, deltaPart))));
  const pathComponent = Math.max(0.0, pathF1 - 0.25 * genericRate);
  const rawReward = (
    0.40 * partComponent
    + 0.35 * pathComponent
    + 0.15 * sizeBalance
    + 0.10 * summaryScore
  ) * (0.5 + 0.5 * renameCoverage);

  return {
    valid: true,
    reason: 'ok',
    reward: Number(Math.max(0.0, Math.min(1.0, rawReward)).toFixed(4)),
    ari: Number(postPart.ari.toFixed(4)),
    v_measure: Number(postOrZero(postPart.v_measure).toFixed(4)),
    pre_part: Number(prePartScore.toFixed(4)),
    post_part: Number(postPartScore.toFixed(4)),
    delta_partition: Number(deltaPart.toFixed(4)),
    path_f1: Number(pathF1.toFixed(4)),
    dir_f1: Number(dirF1.toFixed(4)),
    leaf_f1: Number(leafF1.toFixed(4)),
    generic_rate: Number(genericRate.toFixed(4)),
    size_balance: Number(sizeBalance.toFixed(4)),
    summary_score: Number(summaryScore.toFixed(4)),
    rename_coverage: Number(renameCoverage.toFixed(4)),
    merged_count: (plan.merge || []).length,
    split_count: (plan.split || []).length,
    post_module_count: postNonLib.length,
  };
}

function postOrZero(x) {
  return Number.isFinite(x) ? Math.max(0, x) : 0;
}

/** Grade a Stage-A Subsystem Grouping response (`SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT`). */
export function gradeSubsystemPlan({ rawPlan, subGtDirs = {} } = {}) {
  const plan = parseJsonLoose(rawPlan);
  const expectedIds = Object.keys(subGtDirs || {});
  if (!plan || typeof plan !== 'object' || !plan.subsystems || typeof plan.subsystems !== 'object') {
    return { valid: false, reason: 'missing_subsystems_object', reward: 0.0, dir_f1: 0.0, coverage: 0.0 };
  }
  let dirSum = 0;
  let validEntries = 0;
  let genericCount = 0;
  for (const sid of expectedIds) {
    const pred = plan.subsystems[sid];
    if (!pred || typeof pred.dir !== 'string' || !pred.dir.trim()) continue;
    const d = pred.dir.trim().replace(/\/+$/, '');
    if (d.includes('..') || !d.startsWith('src/')) continue;
    validEntries += 1;
    const f1 = tokenF1(splitPathTokens(d), splitPathTokens(subGtDirs[sid]));
    dirSum += f1;
    if (isGenericPath(d)) genericCount += 1;
  }
  const coverage = expectedIds.length > 0 ? validEntries / expectedIds.length : 1.0;
  const dirF1 = validEntries > 0 ? dirSum / validEntries : 0.0;
  const genericRate = validEntries > 0 ? genericCount / validEntries : 1.0;
  const reward = Math.max(0, Math.min(1, (0.75 * dirF1 + 0.25 * coverage) - 0.2 * genericRate));
  return {
    valid: validEntries > 0,
    reason: validEntries > 0 ? 'ok' : 'no_valid_subsystems',
    reward: Number(reward.toFixed(4)),
    dir_f1: Number(dirF1.toFixed(4)),
    coverage: Number(coverage.toFixed(4)),
    generic_rate: Number(genericRate.toFixed(4)),
  };
}

// CLI batch grader: reads JSONL from stdin `{task, raw_plan, pre_modules, unit_gt_paths, ext, bundle_stem, sub_gt_dirs}`
if (import.meta.url === `file://${process.argv[1]}`) {
  const input = fs.readFileSync(0, 'utf8');
  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    const item = JSON.parse(line);
    const out = item.task === 'subsystem_stage_a'
      ? gradeSubsystemPlan({ rawPlan: item.raw_plan, subGtDirs: item.sub_gt_dirs })
      : gradeArchitectPlan({
          rawPlan: item.raw_plan,
          preModules: item.pre_modules,
          unitGtPaths: item.unit_gt_paths,
          ext: item.ext || '.js',
          bundleStem: item.bundle_stem || '',
        });
    process.stdout.write(JSON.stringify(out) + '\n');
  }
}
