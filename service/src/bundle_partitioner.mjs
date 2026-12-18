/**
 * Semantic Bundle Partitioner + Agentic Architect Interface + ARI/NMI Evaluator (service/src/).
 *
 * Recovers the modular file architecture of a compiled bundle purely from compiled evidence:
 *   1. Builds a weighted multi-signal affinity graph over all units in `BundleContextEngine`:
 *        - Direct call edges (`w = 3.0`)
 *        - Shared module-scope state/variable references (`w = 2.0`)
 *        - Shared latent domain types from `LatentTypeRegistry` (`w = 1.5`)
 *        - Shared domain string/error tokens (`w = 1.0`)
 *        - Bundle adjacency proximity (bundlers emit same-file declarations contiguously)
 *   2. Cuts modules in order of certainty: module wrappers (webpack/browserify factories, lazy
 *      initializers, with their paths when kept), library anchors (units matched to a known package
 *      file by `unit_fingerprint`), then contiguous segments of the remaining runs, chosen by
 *      dynamic programming over cut points to maximize modularity.
 *   3. Provides `refinePartitionsWithArchitect()` so an Agentic Architect can name each recovered
 *      module (`path`, `summary`, `exports`), split overloaded clusters, or merge tiny helper shards.
 *   4. Exports exact `evaluatePartitionMetrics()` (Adjusted Rand Index, Normalized Mutual Information,
 *      Homogeneity, Completeness, V-measure) for objective benchmarking against private source maps.
 */
import {parse as babelParse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {
  attachModuleGraphAndLayers,
  deriveBundleStem,
  extractArchitecturalClues,
  rebalanceModuleGroups,
  sanitizeModulePath,
} from './module_architect.mjs';

const traverse = traverseModule.default || traverseModule;

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'not', 'with', 'from', 'this', 'that', 'cannot', 'must', 'error',
  'invalid', 'expected', 'found', 'true', 'false', 'null', 'undefined', 'object', 'function',
  'string', 'number', 'boolean', 'value', 'values', 'type', 'types', 'name', 'names', 'index',
  'data', 'item', 'items', 'http', 'https', 'www', 'com', 'org', 'net', 'html', 'body', 'head',
  'div', 'span', 'button', 'input', 'click', 'change', 'focus', 'blur', 'load', 'class', 'style',
  'width', 'height', 'left', 'right', 'none', 'block', 'flex', 'auto', 'text', 'content',
  'window', 'document', 'element', 'node', 'event', 'target', 'length', 'prototype', 'constructor',
  'default', 'return', 'typeof', 'props', 'state', 'args', 'init', 'start', 'stop', 'open', 'close',
  'call', 'apply', 'bind', 'then', 'catch', 'async', 'await', 'utf8', 'json', 'charset', 'application',
]);

function domainTokensOf(strings) {
  const out = new Set();
  for (const s of strings || []) {
    const cleaned = String(s)
      .replace(/#(?:[0-9a-f]{3,4}|[0-9a-f]{6}(?:[0-9a-f]{2})?)\b/gi, ' ')
      .replace(/\bdata-v-[0-9a-f]{6,12}\b/gi, ' ')
      .replace(/[-_](?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{7,12}(?=\.[a-z0-9]{2,5}\b|$)/g, ' ');
    for (const tok of cleaned.toLowerCase().split(/[^a-z0-9]+/)) {
      if (tok.length < 4 || STOP_TOKENS.has(tok) || /^\d+$/.test(tok)) continue;
      if (/^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,8}$/.test(tok)) continue;
      out.add(tok);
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
    if (u.calleeIds && u.calleeIds.size > 0) {
      for (const tid of u.calleeIds) {
        const target = engine.units.get(tid);
        const inDeg = Math.max(1, target?.callers?.size || 1);
        addEdge(u.id, tid, callWeight / Math.sqrt(inDeg));
      }
    }
    const freeSet = u.freeCallees && u.calleeIds ? u.freeCallees : u.callees;
    for (const calleeName of freeSet) {
      for (const tid of (engine.byName.get(calleeName) || [])) {
        if (u.calleeIds?.has(tid)) continue;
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
 * Partition a compiled bundle into semantically cohesive modules + optional Agentic Architect pass.
 */
function toKebabSlug(raw) {
  return String(raw || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/_+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 32);
}

function defaultModulePath(idx, members, engine, { bundleStem = '', ext = '.js', layer = '', clues = null } = {}) {
  const layerSubdir = layer && !['core', 'vendor'].includes(layer) ? layer : '';
  const baseDir = bundleStem
    ? (layerSubdir ? `src/${bundleStem}/${layerSubdir}` : `src/${bundleStem}`)
    : (layerSubdir ? `src/${layerSubdir}` : 'src/modules');

  // 1. Prefer component / custom-element / class names extracted from architectural clues
  const compNames = clues?.componentNames || [];
  if (compNames.length) {
    const slug = toKebabSlug(compNames[0]);
    if (slug && slug.length >= 3) return `${baseDir}/${slug}${ext}`;
  }
  // 2. Prefer real non-mangled exported identifiers
  const exported = [];
  for (const uid of members) {
    const u = engine.units.get(uid);
    if (!u) continue;
    for (const e of (engine.exports.get(u.name) || [])) {
      if (e !== 'default' && e.length >= 3) exported.push(e);
    }
  }
  if (exported.length) {
    const slug = toKebabSlug(exported[0]);
    if (slug && slug.length >= 3) return `${baseDir}/${slug}${ext}`;
  }
  // 3. Prefer API endpoint path stems (e.g. `/youtubei/v1/browse` -> `innertube-browse` / `browse`)
  const endpoints = clues?.endpoints || [];
  if (endpoints.length) {
    const epPart = String(endpoints[0]).replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0].split('/').filter((s) => s && !/^v\d+$/i.test(s) && s !== 'api').slice(-2).join('-');
    const slug = toKebabSlug(epPart);
    if (slug && slug.length >= 3) return `${baseDir}/${slug}${ext}`;
  }
  // 4. Next prefer top-frequency domain string tokens (ranked by frequency)
  const counts = new Map();
  for (const uid of members) {
    for (const tok of domainTokensOf(engine.units.get(uid)?.strings || [])) {
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  if (ranked.length >= 2) {
    const slug = toKebabSlug(`${ranked[0][0]}-${ranked[1][0]}`);
    if (slug) return `${baseDir}/${slug}${ext}`;
  }
  if (ranked.length === 1) {
    const slug = toKebabSlug(ranked[0][0]);
    if (slug) return `${baseDir}/${slug}${ext}`;
  }
  return `${baseDir}/part-${idx + 1}${ext}`;
}

/**
 * Module wrappers in a bundle file: functions that are one module each. Webpack and browserify
 * factories (function values of an object or array literal with several of them, passed to a
 * call or held in a variable keyed by module ids or paths), and lazy module initializers (`var x = __commonJS({"path"(e, t) {...}})`,
 * `var x = c((e, t) => {...})`: the same callee given a function in two or more `var`
 * initializers). `[{start, end, path?}]`, outermost first.
 */
export function moduleWrappers(code) {
  let ast;
  try { ast = babelParse(code, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx']}); } catch { return []; }
  const out = [];
  const isFn = (n) => n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'ObjectMethod');
  const lazy = new Map(); // callee name -> [{start, end, path}]
  traverse(ast, {
    'ObjectExpression|ArrayExpression'(path) {
      const isObject = path.node.type === 'ObjectExpression';
      const items = isObject ? path.node.properties.map((p) => (p.type === 'ObjectMethod' ? p : p.value)) : path.node.elements;
      const fns = items.filter(isFn);
      if (fns.length < 2 || fns.length < items.length * 0.6 || fns.some((f) => f.params.length > 3)) return;
      const parent = path.parentPath;
      const inCall = parent.isCallExpression() || (parent.isArrayExpression() && parent.parentPath.isCallExpression());
      // A module map held in a variable (webpack 5) is keyed by module ids or paths, unlike a
      // table of handlers.
      const held = parent.isVariableDeclarator() || parent.isAssignmentExpression();
      const moduleKeys = isObject && path.node.properties.every((p) => p.key?.type === 'NumericLiteral' || (p.key?.type === 'StringLiteral' && /[./]|^\d+$/.test(p.key.value)));
      if (!inCall && !(held && moduleKeys)) return;
      for (const f of fns) out.push({start: f.start, end: f.end});
    },
    CallExpression(path) {
      const {callee, arguments: args} = path.node;
      if (callee.type !== 'Identifier' || args.length !== 1 || !path.parentPath.isVariableDeclarator()) return;
      const arg = args[0];
      let fn = null; let modPath = null;
      if (isFn(arg)) fn = arg;
      else if (arg.type === 'ObjectExpression' && arg.properties.length === 1) {
        const p = arg.properties[0];
        const v = p.type === 'ObjectMethod' ? p : p.value;
        if (isFn(v)) { fn = v; if (p.key?.type === 'StringLiteral') modPath = p.key.value; }
      }
      if (!fn) return;
      const list = lazy.get(callee.name) || [];
      list.push({start: fn.start, end: fn.end, ...(modPath ? {path: modPath} : {})});
      lazy.set(callee.name, list);
    },
  });
  for (const list of lazy.values()) if (list.length >= 2) out.push(...list);
  out.sort((x, y) => x.start - y.start || y.end - x.end);
  // Outermost only: a wrapper inside another is part of that module.
  const outer = [];
  for (const w of out) if (!outer.length || w.start >= outer[outer.length - 1].end) outer.push(w);
  return outer;
}

/**
 * Export maps in a bundle file: what bundlers write down about a module's exports, so the locals
 * of one map are one module and the exported names are what those locals were called.
 *   esbuild   `__export(ns, {formatPrice: () => o, ...})`
 *   webpack 5 `n.d(t, {formatPrice: () => o})` (`A: () => o` with mangled exports)
 *   webpack 4 `n.d(t, "formatPrice", function () { return o; })`, consecutive calls on one target
 *   ES output `export { o as formatPrice }`
 * Returns `[{locals: [{local, exported}]}]`.
 */
export function exportMaps(code) {
  let ast;
  try { ast = babelParse(code, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx']}); } catch { return []; }
  const out = [];
  const getterOf = (v) => {
    if (!v) return null;
    if (v.type === 'ArrowFunctionExpression' && !v.params.length) {
      if (v.body.type === 'Identifier') return v.body.name;
      if (v.body.type === 'BlockStatement' && v.body.body.length === 1 && v.body.body[0].type === 'ReturnStatement' && v.body.body[0].argument?.type === 'Identifier') return v.body.body[0].argument.name;
    }
    if ((v.type === 'FunctionExpression' || v.type === 'ObjectMethod') && !v.params.length && v.body.body.length === 1 &&
        v.body.body[0].type === 'ReturnStatement' && v.body.body[0].argument?.type === 'Identifier') return v.body.body[0].argument.name;
    return null;
  };
  const keyName = (p) => (p.key?.type === 'Identifier' ? p.key.name : p.key?.type === 'StringLiteral' ? p.key.value : null);
  const webpack4 = new Map(); // target name -> locals
  traverse(ast, {
    CallExpression(path) {
      const {callee, arguments: args} = path.node;
      const isD = callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'd';
      if (args.length === 2 && args[1].type === 'ObjectExpression' && args[1].properties.length &&
          (callee.type === 'Identifier' || isD)) {
        const locals = [];
        for (const p of args[1].properties) {
          const local = getterOf(p.type === 'ObjectMethod' ? p : p.value);
          const exported = keyName(p);
          if (!local || !exported) return;
          locals.push({local, exported});
        }
        out.push({locals, pos: path.node.start});
        return;
      }
      if (isD && args.length === 3 && args[0].type === 'Identifier' && args[1].type === 'StringLiteral') {
        const local = getterOf(args[2]);
        if (!local) return;
        const k = `${args[0].name}@${path.getFunctionParent()?.node.start ?? 0}`;
        if (!webpack4.has(k)) webpack4.set(k, {locals: [], pos: path.node.start});
        webpack4.get(k).locals.push({local, exported: args[1].value});
      }
    },
    ExportNamedDeclaration(path) {
      if (path.node.source || !path.node.specifiers.length) return;
      const locals = path.node.specifiers.filter((sp) => sp.type === 'ExportSpecifier' && sp.local.type === 'Identifier')
        .map((sp) => ({local: sp.local.name, exported: sp.exported.type === 'Identifier' ? sp.exported.name : sp.exported.value}));
      if (locals.length) out.push({locals, pos: path.node.start, esm: true});
    },
  });
  for (const rec of webpack4.values()) out.push(rec);
  return out;
}

/** An exported name worth giving its local: not mangled (`A`, `Z`, `a`), not `default`. */
const realExportName = (name) => typeof name === 'string' && name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name) && !/^[A-Za-z_$][\w$]?$/.test(name);

/**
 * Best partition of a run of units in bundle order into contiguous segments (bundlers emit each
 * source file's code contiguously): dynamic programming over cut points. A segment scores its
 * internal edge weight less `density` times the average weighted degree per pair of its units
 * (the constant Potts model: unlike modularity, the same on a small file as on a large bundle).
 */
export function segmentRun(ids, adj, {twoM, degree, density = 0.01, maxLen = 96} = {}) {
  const n = ids.length;
  if (n <= 1 || !twoM) return n ? [ids.slice()] : [];
  const gamma = density * (twoM / Math.max(1, degree.size));
  const pos = new Map(ids.map((id, i) => [id, i]));
  const best = new Float64Array(n + 1).fill(-Infinity);
  const cut = new Int32Array(n + 1);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    // Segment ids[i..j-1]; grow it leftwards from j-1.
    let inner = 0;
    for (let i = j - 1; i >= Math.max(0, j - maxLen); i--) {
      for (const [v, w] of adj.get(ids[i]) || []) { const k = pos.get(v); if (k !== undefined && k > i && k < j) inner += w; }
      const len = j - i;
      const q = inner - gamma * (len * (len - 1)) / 2;
      if (best[i] + q > best[j]) { best[j] = best[i] + q; cut[j] = i; }
    }
  }
  const segs = [];
  for (let j = n; j > 0; j = cut[j]) segs.unshift(ids.slice(cut[j], j));
  return segs;
}

/**
 * Partition the bundle's units into modules, in order of certainty: module wrappers (webpack and
 * browserify factories, lazy initializers; a path when the bundler kept one); library anchors
 * (units matched to a known package file, `anchors: {unitId: {package, file}}`); then each run of
 * the remaining units, cut into contiguous segments by modularity over the affinity graph. A short
 * run between two units of the same library file belongs to that file. `resolution` scales how
 * finely runs are cut (1: the default, tuned against bundles with known source files).
 */
export async function partitionBundle(engine, {
  typeRegistry = null,
  resolution = 1.0,
  functionsOnly = false,
  architect = null,
  anchors = null,
  rebalance = false,
  maxUnitsPerModule = 24,
  maxCharsPerModule = 22000,
  bundleFilename = '',
} = {}) {
  const {unitList, adj} = buildAffinityGraph(engine, typeRegistry, {functionsOnly, proximityWeight: 0.5, proximityWindow: 1});
  const degree = new Map();
  let twoM = 0;
  for (const u of unitList) { let k = 0; for (const w of adj.get(u.id).values()) k += w; degree.set(u.id, k); twoM += k; }
  const groups = []; // {key, path?, members}
  const groupOf = new Map();
  const join = (key, uid, path = null) => {
    let g = groupOf.get(key);
    if (!g) { g = {key, path, members: []}; groupOf.set(key, g); groups.push(g); }
    if (path && !g.path) g.path = path;
    g.members.push(uid);
  };
  const exportNames = {}; // unit id -> the name its module exported it under
  const byFile = new Map();
  for (const u of unitList) { if (!byFile.has(u.file)) byFile.set(u.file, []); byFile.get(u.file).push(u); }
  for (const [file, units] of byFile) {
    const wrappers = moduleWrappers(engine.files?.[file] ?? '');
    const wrapperAt = (pos) => {
      let lo = 0, hi = wrappers.length - 1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; const w = wrappers[mid]; if (pos < w.start) hi = mid - 1; else if (pos >= w.end) lo = mid + 1; else return mid; }
      return -1;
    };
    // Export maps: their locals are one module (a single ES export list is the whole chunk, not
    // a module), and their exported names are what the locals were called.
    const exportGroup = new Map();
    exportMaps(engine.files?.[file] ?? '').forEach((m, i) => {
      const mw = m.pos != null ? wrapperAt(m.pos) : -1;
      for (const {local, exported} of m.locals) {
        for (const uid of engine.byName?.get(local) || []) {
          const u = engine.units.get(uid);
          if (!u || u.file !== file) continue;
          if (!m.esm && wrapperAt(u.start) !== mw) continue;
          if (!m.esm && m.locals.length > 1) exportGroup.set(uid, `exp:${file}:${i}`);
          if (realExportName(exported) && exported !== local) exportNames[uid] = exported;
        }
      }
    });
    // Each unit's fixed group, if any.
    const fixed = units.map((u) => {
      const a = anchors?.[u.id];
      if (a?.file) return {key: `lib:${a.package ?? ''}/${a.file}`, path: a.package ? `node_modules/${a.package}/${a.file}` : a.file};
      const w = wrapperAt(u.start);
      if (w >= 0) return {key: `wrap:${file}:${w}`, path: wrappers[w].path ? String(wrappers[w].path).replace(/^(\.\.?\/)+/, '') : null};
      if (exportGroup.has(u.id)) return {key: exportGroup.get(u.id), path: null};
      return null;
    });
    // Short free runs between two units of the same fixed group join it.
    for (let i = 0; i < units.length; i++) {
      if (fixed[i]) continue;
      let j = i;
      while (j < units.length && !fixed[j]) j++;
      if (i > 0 && j < units.length && j - i <= 3 && fixed[i - 1].key === fixed[j].key) for (let k = i; k < j; k++) fixed[k] = fixed[i - 1];
      i = j;
    }
    let run = [];
    let segIdx = 0;
    const flush = () => {
      for (const seg of segmentRun(run, adj, {twoM, degree, density: 0.01 * resolution})) {
        const key = `seg:${file}:${segIdx++}`;
        for (const uid of seg) join(key, uid);
      }
      run = [];
    };
    units.forEach((u, i) => {
      if (fixed[i]) { flush(); join(fixed[i].key, u.id, fixed[i].path); } else run.push(u.id);
    });
    flush();
  }
  // Modularity of the final partition, for reporting.
  const nodeToComm = new Map();
  groups.forEach((g, i) => { for (const uid of g.members) nodeToComm.set(uid, i); });
  let modularity = 0;
  if (twoM) {
    const tot = new Map(); const inner = new Map();
    for (const u of unitList) {
      const c = nodeToComm.get(u.id);
      tot.set(c, (tot.get(c) || 0) + degree.get(u.id));
      for (const [v, w] of adj.get(u.id)) if (nodeToComm.get(v) === c) inner.set(c, (inner.get(c) || 0) + w);
    }
    for (const [c, k] of tot) modularity += (inner.get(c) || 0) / twoM - (k / twoM) ** 2;
  }

  const firstFile = bundleFilename || Object.keys(engine.files || {})[0] || '';
  const bundleStem = deriveBundleStem(firstFile);
  const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(firstFile);
  const targetExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.js';
  const usedPaths = new Set();

  /** @type {Map<string, object>} modId -> module object */
  const modules = new Map();
  groups.forEach((g, cid) => {
    const members = g.members;
    const modId = `mod_${cid}`;
    const exportsSet = new Set();
    const strings = [];
    const latentTypes = new Set();
    const domTriggers = [];
    const sampleUnits = [];
    let charCount = 0;
    for (const uid of members) {
      const u = engine.units.get(uid);
      if (!u) continue;
      charCount += typeof u.code === 'string' ? u.code.length : Math.max(0, (u.end || 0) - (u.start || 0));
      for (const e of (engine.exports.get(u.name) || [])) exportsSet.add(e);
      for (const str of u.strings.slice(0, 3)) if (strings.length < 10 && !strings.includes(str)) strings.push(str);
      if (typeRegistry) {
        for (const t of typeRegistry.typesForUnit(uid)) latentTypes.add(t.display_name);
      }
      if (sampleUnits.length < 6) {
        sampleUnits.push({ id: uid, name: u.name, signature: String(u.signature || '').slice(0, 80) });
      }
      const trigs = engine.domEventGraph?.triggersForUnit?.(u.name) || [];
      for (const tr of trigs) {
        const desc = `${tr.event || ''} on ${tr.label || tr.selector || tr.element || ''}`.trim();
        if (desc && domTriggers.length < 6 && !domTriggers.includes(desc)) domTriggers.push(desc);
      }
    }
    const clues = extractArchitecturalClues(members, engine);
    modules.set(modId, {
      id: modId,
      path: g.path || null,
      _hasExplicitPath: Boolean(g.path),
      ...(g.key.startsWith('wrap:') || g.key.startsWith('exp:') ? {explicitBoundary: true} : {}),
      ...(g.key.startsWith('lib:') ? {library: true} : {}),
      summary: null,
      unitIds: [...members],
      charCount,
      exports: [...exportsSet].sort(),
      strings,
      latentTypes: [...latentTypes],
      domTriggers,
      sampleUnits,
      clues,
    });
  });

  // Helper to build fresh per-module unit descriptors and optional split candidate subgroups.
  const buildUnitMetadata = (m) => {
    const uids = m.unitIds || [];
    const maxUnits = (uids.length >= 6 || (m.charCount || 0) >= 8000) ? 36 : 6;
    const sampleUnits = [];
    const domTriggers = [];
    for (const uid of uids) {
      const u = engine.units.get(uid);
      if (!u) continue;
      if (sampleUnits.length < maxUnits) {
        const topStrs = (u.strings || []).filter((s) => typeof s === 'string' && s.trim().length >= 3).slice(0, 2).map((s) => s.slice(0, 40));
        sampleUnits.push({
          id: uid,
          name: u.name,
          signature: String(u.signature || '').slice(0, 72),
          ...(topStrs.length ? { strings: topStrs } : {}),
        });
      }
      const trigs = engine.domEventGraph?.triggersForUnit?.(u.name) || [];
      for (const tr of trigs) {
        const desc = `${tr.event || ''} on ${tr.label || tr.selector || tr.element || ''}`.trim();
        if (desc && domTriggers.length < 6 && !domTriggers.includes(desc)) domTriggers.push(desc);
      }
    }
    m.sampleUnits = sampleUnits;
    m.domTriggers = domTriggers;
    // For larger non-library modules, precompute coherent graph-based split candidates so the
    // Module Architect can inspect and emit clean `split` plans over all unit IDs.
    if (!m.library && uids.length >= 6 && twoM > 0) {
      const segs = segmentRun(uids, adj, { twoM, degree, density: 0.08, maxLen: Math.max(4, Math.ceil(uids.length / 2)) });
      const coherent = segs.filter((s) => s.length >= 2);
      if (coherent.length >= 2) {
        m.candidateSubgroups = coherent.slice(0, 6).map((seg) => {
          const segClues = extractArchitecturalClues(seg, engine);
          const segStrings = [];
          const segExports = [];
          for (const uid of seg) {
            const u = engine.units.get(uid);
            if (!u) continue;
            for (const e of (engine.exports.get(u.name) || [])) if (!segExports.includes(e)) segExports.push(e);
            for (const s of (u.strings || []).slice(0, 2)) if (segStrings.length < 4 && !segStrings.includes(s)) segStrings.push(String(s).slice(0, 50));
          }
          return {
            unit_ids: seg,
            ...(segExports.length ? { exports: segExports.slice(0, 5) } : {}),
            ...(segClues.endpoints.length ? { endpoints: segClues.endpoints.slice(0, 3) } : {}),
            ...(segClues.componentNames.length ? { components: segClues.componentNames.slice(0, 3) } : {}),
            ...(segStrings.length ? { strings: segStrings } : {}),
          };
        });
      } else {
        delete m.candidateSubgroups;
      }
    }
  };

  if (rebalance) {
    const balanced = rebalanceModuleGroups([...modules.values()], engine, {
      maxUnitsPerModule,
      maxCharsPerModule,
      adj,
      twoM,
      degree,
      segmentRunFn: segmentRun,
    });
    modules.clear();
    for (const bm of balanced) {
      bm.clues = extractArchitecturalClues(bm.unitIds, engine);
      buildUnitMetadata(bm);
      modules.set(bm.id, bm);
    }
  } else {
    for (const m of modules.values()) buildUnitMetadata(m);
  }

  // Compute inter-module call graph + architectural layer (`ui`, `api`, `state`, `entry`, `lib`, `vendor`),
  // then synthesize multi-level deterministic paths (`src/<bundle>/<layer>/<domain>.js`) for any module
  // without an explicit bundler/library path!
  const modList = attachModuleGraphAndLayers([...modules.values()], engine);
  modules.clear();
  const finalUsed = new Set();
  modList.forEach((m, cid) => {
    const rawPath = (m._hasExplicitPath && m.path)
      ? m.path
      : defaultModulePath(cid, m.unitIds, engine, { bundleStem, ext: targetExt, layer: m.layer, clues: m.clues });
    const cleanPath = m.library
      ? rawPath
      : sanitizeModulePath(rawPath, { ext: targetExt, fallbackName: `part-${cid + 1}`, usedPaths: finalUsed });
    delete m._hasExplicitPath;
    modules.set(m.id, { ...m, path: cleanPath });
  });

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
    exportNames,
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
