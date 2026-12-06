/**
 * Semantic Bundle Partitioner + Agentic Architect Interface + ARI/NMI Evaluator (service/src/).
 *
 * Recovers the modular file architecture of a compiled bundle purely from compiled evidence:
 *   1. Builds a weighted multi-signal affinity graph over all units in `BundleContextEngine`:
 *        - Direct call edges (`w = 3.0`)
 *        - Shared module-scope state/variable references (`w = 2.0`)
 *        - Shared latent domain types from `LatentTypeRegistry` (`w = 1.5`)
 *        - Shared domain string/error tokens (`w = 1.0`)
 *        - Bundle adjacency proximity (`w = 0.8` — bundlers emit same-file declarations contiguously!)
 *   2. Runs deterministic Louvain modularity optimization to partition the bundle into cohesive modules.
 *   3. Provides `refinePartitionsWithArchitect()` so an Agentic Architect can name each recovered
 *      module (`path`, `summary`, `exports`), split overloaded clusters, or merge tiny helper shards.
 *   4. Exports exact `evaluatePartitionMetrics()` (Adjusted Rand Index, Normalized Mutual Information,
 *      Homogeneity, Completeness, V-measure) for objective benchmarking against private source maps.
 */

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'not', 'with', 'from', 'this', 'that', 'cannot', 'must', 'error',
  'invalid', 'expected', 'found', 'true', 'false', 'null', 'undefined', 'object', 'function',
  'string', 'number', 'boolean', 'value', 'type', 'name', 'index', 'data', 'item',
]);

function domainTokensOf(strings) {
  const out = new Set();
  for (const s of strings || []) {
    for (const tok of String(s).toLowerCase().split(/[^a-z0-9]+/)) {
      if (tok.length >= 4 && !STOP_TOKENS.has(tok) && !/^\d+$/.test(tok)) out.add(tok);
    }
  }
  return out;
}

/**
 * Build an undirected weighted affinity graph over all function/declaration units in `engine`.
 */
export function buildAffinityGraph(engine, typeRegistry = null, {
  callWeight = 3.0,
  sharedVarWeight = 2.0,
  sharedTypeWeight = 1.5,
  stringWeight = 1.0,
  proximityWeight = 1.6,
  proximityWindow = 3,
  functionsOnly = false,
} = {}) {
  const unitList = [...engine.units.values()]
    .filter(u => !functionsOnly || u.isFunction)
    .sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start);
  const idSet = new Set(unitList.map(u => u.id));
  /** @type {Map<string, Map<string, number>>} */
  const adj = new Map(unitList.map(u => [u.id, new Map()]));

  const addEdge = (a, b, w) => {
    if (!a || !b || a === b || !idSet.has(a) || !idSet.has(b) || w <= 0) return;
    adj.get(a).set(b, (adj.get(a).get(b) || 0) + w);
    adj.get(b).set(a, (adj.get(b).get(a) || 0) + w);
  };

  // 1. Direct call edges with hub-dampening (global utils like `die()`/`isObject()` called everywhere
  //    get dampened by 1/sqrt(inDegree) so they don't collapse unrelated modules into a hairball!)
  for (const u of unitList) {
    for (const calleeName of u.callees) {
      for (const tid of (engine.byName.get(calleeName) || [])) {
        const target = engine.units.get(tid);
        const inDeg = Math.max(1, target?.callers?.size || 1);
        addEdge(u.id, tid, callWeight / Math.sqrt(inDeg));
      }
    }
  }

  // 2. Shared non-function module-scope state/constants referenced by multiple units
  const refOwners = new Map(); // refName -> [unitId, ...]
  for (const u of unitList) {
    for (const ref of u.references) {
      const targetIds = engine.byName.get(ref) || [];
      if (!targetIds.length) continue;
      const target = engine.units.get(targetIds[0]);
      if (target && !target.isFunction) {
        addEdge(u.id, target.id, sharedVarWeight);
        const list = refOwners.get(ref) || [];
        list.push(u.id);
        refOwners.set(ref, list);
      }
    }
  }
  for (const owners of refOwners.values()) {
    if (owners.length >= 2 && owners.length <= 12) {
      const w = sharedVarWeight / Math.sqrt(owners.length);
      for (let i = 0; i < owners.length; i++) {
        for (let j = i + 1; j < owners.length; j++) addEdge(owners[i], owners[j], w);
      }
    }
  }

  // 3. Shared latent domain types (structs)
  if (typeRegistry) {
    for (const rec of typeRegistry.types.values()) {
      const members = rec.unitIds.filter(id => idSet.has(id));
      if (members.length >= 2 && members.length <= 16) {
        const w = sharedTypeWeight / Math.sqrt(members.length);
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) addEdge(members[i], members[j], w);
        }
      }
    }
  }

  // 4. Shared domain string tokens
  const tokOwners = new Map();
  for (const u of unitList) {
    for (const tok of domainTokensOf(u.strings)) {
      const list = tokOwners.get(tok) || [];
      list.push(u.id);
      tokOwners.set(tok, list);
    }
  }
  for (const owners of tokOwners.values()) {
    if (owners.length >= 2 && owners.length <= 10) {
      const w = stringWeight / Math.sqrt(owners.length);
      for (let i = 0; i < owners.length; i++) {
        for (let j = i + 1; j < owners.length; j++) addEdge(owners[i], owners[j], w);
      }
    }
  }

  // 5. Same-file source-order proximity (bundlers preserve module contiguity!)
  for (let i = 0; i < unitList.length; i++) {
    for (let d = 1; d <= proximityWindow && i + d < unitList.length; d++) {
      if (unitList[i].file === unitList[i + d].file) {
        addEdge(unitList[i].id, unitList[i + d].id, proximityWeight / d);
      }
    }
  }

  return {unitList, adj};
}

/**
 * Deterministic Louvain modularity optimization over an undirected weighted graph.
 * Returns `{nodeToComm: Map<id, commId>, communities: Map<commId, id[]>, modularity}`.
 */
export function runLouvain(unitIds, adj, {resolution = 1.0, maxPasses = 20} = {}) {
  const degree = new Map();
  let twoM = 0;
  for (const u of unitIds) {
    let k = 0;
    for (const w of (adj.get(u) || new Map()).values()) k += w;
    degree.set(u, k);
    twoM += k;
  }
  const nodeToComm = new Map(unitIds.map((id, i) => [id, i]));
  const commTot = new Map(unitIds.map((id, i) => [i, degree.get(id) || 0]));

  if (twoM > 0) {
    for (let pass = 0; pass < maxPasses; pass++) {
      let moved = false;
      for (const u of unitIds) {
        const kU = degree.get(u) || 0;
        if (kU === 0) continue;
        const curC = nodeToComm.get(u);
        // Compute weights from u to each neighboring community
        const weightsToComm = new Map();
        for (const [v, w] of (adj.get(u) || new Map()).entries()) {
          const cv = nodeToComm.get(v);
          weightsToComm.set(cv, (weightsToComm.get(cv) || 0) + w);
        }
        // Temporarily remove u from curC
        commTot.set(curC, (commTot.get(curC) || 0) - kU);
        const kInCur = weightsToComm.get(curC) || 0;
        let bestC = curC;
        let bestGain = kInCur - resolution * (commTot.get(curC) * kU) / twoM;

        for (const [candC, kInCand] of weightsToComm.entries()) {
          const gain = kInCand - resolution * (commTot.get(candC) * kU) / twoM;
          if (gain > bestGain + 1e-9 || (Math.abs(gain - bestGain) <= 1e-9 && candC < bestC && candC !== curC)) {
            bestGain = gain;
            bestC = candC;
          }
        }
        nodeToComm.set(u, bestC);
        commTot.set(bestC, (commTot.get(bestC) || 0) + kU);
        if (bestC !== curC) moved = true;
      }
      if (!moved) break;
    }
  }

  // Compact community IDs deterministically in order of first appearance
  const remap = new Map();
  const communities = new Map();
  for (const u of unitIds) {
    const raw = nodeToComm.get(u);
    if (!remap.has(raw)) remap.set(raw, remap.size);
    const cid = remap.get(raw);
    nodeToComm.set(u, cid);
    const list = communities.get(cid) || [];
    list.push(u);
    communities.set(cid, list);
  }

  // Compute modularity Q
  let q = 0;
  if (twoM > 0) {
    for (const u of unitIds) {
      const cu = nodeToComm.get(u);
      const ku = degree.get(u) || 0;
      for (const [v, w] of (adj.get(u) || new Map()).entries()) {
        if (nodeToComm.get(v) === cu) {
          q += w - resolution * (ku * (degree.get(v) || 0)) / twoM;
        }
      }
    }
    q /= twoM;
  }

  return {nodeToComm, communities, modularity: Number(q.toFixed(4))};
}

function defaultModulePath(idx, members, engine) {
  // Derive a sensible deterministic initial path from exported names or dominant domain strings
  const exported = [];
  for (const uid of members) {
    const u = engine.units.get(uid);
    if (!u) continue;
    for (const e of (engine.exports.get(u.name) || [])) {
      if (e !== 'default') exported.push(e);
    }
  }
  if (exported.length) {
    const slug = exported[0].replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28);
    return `src/modules/${slug || `module_${idx}`}.ts`;
  }
  const strings = [];
  for (const uid of members) strings.push(...(engine.units.get(uid)?.strings || []));
  const toks = [...domainTokensOf(strings)];
  if (toks.length) return `src/modules/${toks[0].slice(0, 24)}_${idx}.ts`;
  return `src/modules/module_${idx}.ts`;
}

/**
 * Partition a compiled bundle into semantically cohesive modules + optional Agentic Architect pass.
 */
export async function partitionBundle(engine, {
  typeRegistry = null,
  resolution = 1.0,
  functionsOnly = false,
  architect = null,
} = {}) {
  const {unitList, adj} = buildAffinityGraph(engine, typeRegistry, {functionsOnly});
  const unitIds = unitList.map(u => u.id);
  const {nodeToComm, communities, modularity} = runLouvain(unitIds, adj, {resolution});

  /** @type {Map<string, object>} modId -> module object */
  const modules = new Map();
  for (const [cid, members] of communities.entries()) {
    const modId = `mod_${cid}`;
    const exportsSet = new Set();
    const strings = [];
    const latentTypes = new Set();
    for (const uid of members) {
      const u = engine.units.get(uid);
      if (!u) continue;
      for (const e of (engine.exports.get(u.name) || [])) exportsSet.add(e);
      for (const s of u.strings.slice(0, 3)) if (strings.length < 10 && !strings.includes(s)) strings.push(s);
      if (typeRegistry) {
        for (const t of typeRegistry.typesForUnit(uid)) latentTypes.add(t.display_name);
      }
    }
    modules.set(modId, {
      id: modId,
      path: defaultModulePath(cid, members, engine),
      summary: null,
      unitIds: [...members],
      exports: [...exportsSet].sort(),
      strings,
      latentTypes: [...latentTypes],
    });
  }

  // Optional Agentic Architect refinement: may emit `{rename: {modId: {path, summary}}, merge: [[m1, m2]], move: [{unitId, toModId}]}`
  let architectApplied = [];
  if (typeof architect === 'function') {
    const modSummaries = [...modules.values()].map(m => ({
      id: m.id,
      path: m.path,
      size: m.unitIds.length,
      exports: m.exports,
      strings: m.strings.slice(0, 6),
      latentTypes: m.latentTypes,
      units: m.unitIds.map(id => {
        const u = engine.units.get(id);
        return {id, name: u?.name, restored: engine.symbolTable.get(u?.name)?.restoredName || null, signature: u?.signature};
      }),
    }));
    const plan = await architect({modules: modSummaries, graphStats: engine.graphStats()});
    if (plan && typeof plan === 'object') {
      // 1. Apply renames / summaries
      for (const [mid, info] of Object.entries(plan.rename || {})) {
        const m = modules.get(mid);
        if (!m || !info) continue;
        if (info.path) m.path = String(info.path);
        if (info.summary) m.summary = String(info.summary);
        architectApplied.push({op: 'rename', id: mid, path: m.path});
      }
      // 2. Apply unit moves between modules
      for (const mv of (plan.move || [])) {
        const dst = modules.get(mv.toModId);
        if (!dst || !mv.unitId) continue;
        for (const m of modules.values()) {
          const idx = m.unitIds.indexOf(mv.unitId);
          if (idx >= 0) m.unitIds.splice(idx, 1);
        }
        if (!dst.unitIds.includes(mv.unitId)) dst.unitIds.push(mv.unitId);
        architectApplied.push({op: 'move', unitId: mv.unitId, to: mv.toModId});
      }
      // 3. Apply module merges
      for (const pair of (plan.merge || [])) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [keepId, dropId] = pair;
        const keep = modules.get(keepId), drop = modules.get(dropId);
        if (!keep || !drop || keepId === dropId) continue;
        for (const uid of drop.unitIds) if (!keep.unitIds.includes(uid)) keep.unitIds.push(uid);
        keep.exports = [...new Set([...keep.exports, ...drop.exports])].sort();
        keep.latentTypes = [...new Set([...keep.latentTypes, ...drop.latentTypes])];
        modules.delete(dropId);
        architectApplied.push({op: 'merge', keep: keepId, dropped: dropId});
      }
      // Drop any empty modules left by moves
      for (const [mid, m] of [...modules.entries()]) {
        if (!m.unitIds.length) modules.delete(mid);
      }
    }
  }

  const unitToModule = new Map();
  for (const m of modules.values()) {
    for (const uid of m.unitIds) unitToModule.set(uid, m.id);
  }

  return {
    modules: [...modules.values()],
    unitToModule,
    modularity,
    architectActions: architectApplied,
  };
}

/**
 * Objective clustering metrics comparing predicted module partitions against ground-truth
 * source-map file paths (`Record<unitId, label>`): Adjusted Rand Index (ARI), Normalized Mutual
 * Information (NMI), Homogeneity, Completeness, and V-measure.
 */
export function evaluatePartitionMetrics(predictedMap, truthMap) {
  const keys = Object.keys(truthMap).filter(k => k in predictedMap);
  const n = keys.length;
  if (n < 2) return {n, ari: 0, nmi: 0, homogeneity: 0, completeness: 0, v_measure: 0};

  const predCounts = new Map();
  const trueCounts = new Map();
  const joint = new Map();

  for (const k of keys) {
    const p = String(predictedMap[k]);
    const t = String(truthMap[k]);
    predCounts.set(p, (predCounts.get(p) || 0) + 1);
    trueCounts.set(t, (trueCounts.get(t) || 0) + 1);
    const jk = `${p}\0${t}`;
    joint.set(jk, (joint.get(jk) || 0) + 1);
  }

  const comb2 = x => (x * (x - 1)) / 2;
  let sumCombJoint = 0;
  for (const c of joint.values()) sumCombJoint += comb2(c);
  let sumCombPred = 0;
  for (const c of predCounts.values()) sumCombPred += comb2(c);
  let sumCombTrue = 0;
  for (const c of trueCounts.values()) sumCombTrue += comb2(c);
  const totalComb = comb2(n);
  const expected = totalComb ? (sumCombPred * sumCombTrue) / totalComb : 0;
  const maxIdx = 0.5 * (sumCombPred + sumCombTrue);
  const ari = Math.abs(maxIdx - expected) < 1e-12 ? (sumCombJoint === maxIdx ? 1.0 : 0.0) : (sumCombJoint - expected) / (maxIdx - expected);

  const entropy = counts => {
    let h = 0;
    for (const c of counts.values()) {
      const p = c / n;
      if (p > 0) h -= p * Math.log(p);
    }
    return h;
  };
  const hPred = entropy(predCounts);
  const hTrue = entropy(trueCounts);
  let mi = 0;
  for (const [jk, c] of joint.entries()) {
    const [p, t] = jk.split('\0');
    const pxy = c / n;
    const px = predCounts.get(p) / n;
    const py = trueCounts.get(t) / n;
    mi += pxy * Math.log(pxy / (px * py));
  }
  const nmi = (hPred + hTrue) > 1e-12 ? (2 * mi) / (hPred + hTrue) : 1.0;
  const homogeneity = hTrue > 1e-12 ? mi / hTrue : 1.0;
  const completeness = hPred > 1e-12 ? mi / hPred : 1.0;
  const vMeasure = (homogeneity + completeness) > 1e-12 ? (2 * homogeneity * completeness) / (homogeneity + completeness) : 0.0;

  return {
    n,
    predicted_modules: predCounts.size,
    true_files: trueCounts.size,
    ari: Number(ari.toFixed(4)),
    nmi: Number(nmi.toFixed(4)),
    homogeneity: Number(homogeneity.toFixed(4)),
    completeness: Number(completeness.toFixed(4)),
    v_measure: Number(vMeasure.toFixed(4)),
  };
}
