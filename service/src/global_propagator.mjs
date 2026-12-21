/**
 * Whole-bundle preparation for cluster restoration (`structural-prepare`): indexes the bundle
 * (`BundleContextEngine`, DOM/JSX triggers, page context), names shared shapes
 * (`LatentTypeRegistry`), partitions it into modules, and groups units into token-bounded clusters
 * ordered by `anchorPriority()` (DOM entry points, exports, top-down roots, domain strings first).
 * The model loop, verification and assembly run in `structural_restorer.py`.
 */
import {BundleContextEngine} from './bundle_explorer.mjs';
import {SharedSymbolTable} from './shared_symbol_table.mjs';
import {LatentTypeRegistry} from './type_registry.mjs';
import {partitionBundle} from './bundle_partitioner.mjs';
import {identifyCompilerHelper} from './deterministic_lifter.mjs';



export function isObfuscatorScaffoldingUnit(u) {
  const code = String(u?.code || '').trim();
  if (!code) return false;
  // Never discard a large app wrapper/dispatcher (e.g. js-confuser `DoONAR` > 2KB) just because it nests a decoder stub.
  if (code.length <= 2200) {
    // js-confuser base-91 decoder
    if (/&\s*8191\s*\)\s*>\s*88\s*\?\s*13\s*:\s*14/.test(code)) return true;
    // js-confuser globalThis finder
    if (/new\s+Function\(["']return this["']\)/.test(code) && /\bglobalThis\b/.test(code)) return true;
    // js-confuser utf8 / TextDecoder helper
    if (/\bTextDecoder\b/.test(code) && /\bUint8Array\b/.test(code) && /\bBuffer\b/.test(code)) return true;
    if (/\bfromCodePoint\b/.test(code) && /\bfromCharCode\b/.test(code) && /223/.test(code) && /239/.test(code)) return true;
    // Empty opaque-predicate stub (`function foo() {}`)
    if (/^function\s+[A-Za-z_$][\w$]*\s*\(\s*\)\s*\{\s*\}$/.test(code)) return true;
    // javascript-obfuscator string-array decoder / rotator / self-defending stub
    if (/while\s*\(\s*(?:!!\s*\[\s*\]|true|1)\s*\)\s*\{[\s\S]{0,300}\bparseInt\([\s\S]{0,300}shift\(\)/.test(code)) return true;
    if (/\(\(\(\.\+\)\+\)\+\)\+\$/.test(code) && /\btoString\b/.test(code)) return true;
    if (/\bconstructor\(["']debu["']\s*\+\s*["']gger["']\)/.test(code)) return true;
  }
  return false;
}

/**
 * Compute initial top-down anchor priority for a unit.
 * DOM/JSX event-listener roots, public exports, and top-down caller roots always settle FIRST so
 * they can name themselves AND emit top-down `calleeHints` for their helpers!
 */
export function anchorPriority(u, engine, typeRegistry = null) {
  let score = 0;
  if (engine.domEventGraph && engine.domEventGraph.hasTriggers(u.name)) score += 4.0;
  if (engine.exports.has(u.name)) score += 3.0;

  let touchesImport = false;
  for (const ref of u.references) {
    if (engine.imports.has(ref)) { touchesImport = true; break; }
  }
  if (touchesImport) score += 1.5;
  if (u.strings.length > 0) score += 2.0 + Math.min(0.5, u.strings.length * 0.1);
  if (typeRegistry && typeRegistry.typesForUnit(u.id).length > 0) score += 1.0;

  let connected = 0;
  for (const c of u.callees) if (engine.symbolTable.has(c)) connected++;
  for (const cid of u.callers) {
    const cu = engine.units.get(cid);
    if (cu && engine.symbolTable.has(cu.name)) connected++;
  }
  score += Math.min(2.0, connected * 0.5);

  // Top-down root bonus: entrypoints with callees run before their helpers
  let internalCallees = 0;
  for (const c of u.callees) if (engine.byName.has(c)) internalCallees++;
  const internalCallers = u.callers.size;
  if (internalCallers === 0 && internalCallees > 0) score += 1.5;
  else if (internalCallees > internalCallers) score += 0.6;

  return Number(score.toFixed(4));
}



export class GlobalBeliefPropagator {
  /**
   * @param {string | Record<string, string> | BundleContextEngine} bundleInput
   * @param {object} [options]
   */
  constructor(bundleInput, {
    symbolTable = null,
    html = '',
    refDom = null,
    uiContext = null,
    screenshotPath = null,
    screenshotDataUrl = null,
    domEventGraph = null,
    functionsOnly = true,
    resolution = 1.0,
    architect = null,
    anchors = null,
    rebalance = false,
    maxUnitsPerModule = 24,
    maxCharsPerModule = 22000,
    bundleFilename = '',
  } = {}) {
    this.engine = bundleInput instanceof BundleContextEngine
      ? bundleInput
      : new BundleContextEngine(bundleInput, {
          symbolTable: symbolTable || new SharedSymbolTable(),
          domEventGraph,
          html,
          refDom,
          uiContext,
          screenshotPath,
          screenshotDataUrl,
        });
    this.functionsOnly = functionsOnly;
    this.resolution = resolution;
    this.strategy = 'top_down';
    this.architect = architect;
    // Units matched to known library files (`unit_fingerprint.matchUnits`): their modules.
    this.anchors = anchors;
    this.rebalance = Boolean(rebalance);
    this.maxUnitsPerModule = maxUnitsPerModule;
    this.maxCharsPerModule = maxCharsPerModule;
    this.bundleFilename = bundleFilename;

    this.typeRegistry = new LatentTypeRegistry();
    this.partition = null;
    /** @type {Map<string, object>} */
    this.moduleById = new Map();
    /** @type {Map<string, string>} */
    this.unitToModule = new Map();
    this._prepared = false;
  }

  /** Extract latent types and partition the bundle into semantic modules. */
  async prepare() {
    if (this._prepared) return this;
    // Pre-label recognized SWC/Babel ES5 compiler runtime helpers so callers see their real
    // role (`_toConsumableArray`, `_slicedToArray`, etc.) and LLM clusters skip them.
    for (const u of this.engine.units.values()) {
      const helper = identifyCompilerHelper(u.code);
      if (helper && (this.engine.byName.get(u.name) || []).length === 1 && !this.engine.symbolTable.has(u.name)) {
        this.engine.symbolTable.seedAnchor(u.name, helper.name, {
          source: 'compiler_helper',
          summary: helper.summary,
        });
      }
    }
    this.typeRegistry.extractFromEngine(this.engine);
    this.partition = await partitionBundle(this.engine, {
      typeRegistry: this.typeRegistry,
      resolution: this.resolution,
      functionsOnly: false,
      architect: this.architect,
      anchors: this.anchors,
      rebalance: this.rebalance,
      maxUnitsPerModule: this.maxUnitsPerModule,
      maxCharsPerModule: this.maxCharsPerModule,
      bundleFilename: this.bundleFilename,
    });
    this.moduleById.clear();
    for (const m of this.partition.modules) {
      this.moduleById.set(m.id, m);
    }
    this.unitToModule = this.partition.unitToModule;
    this._prepared = true;
    return this;
  }

  /**
   * Build the full Global Context Pack for a single unit `unitId`:
   *   - Base rich context (ALL call/callback/JSX/listener contexts, DOM triggers, AppContextHeader + screenshot)
   *   - Module architecture (module path, summary, exports, sibling units & restored names)
   *   - Latent domain types touched by this unit (with TypeScript interfaces)
   *   - Lateral sibling names + unresolved callees (`callees_to_name`) for top-down callee hinting
   *   - Incoming top-down caller hints (`incoming_top_down_hints`) + `propagation_inbox`
   */
  buildGlobalContext(unitId, propagationInbox = []) {
    const base = this.engine.buildRichUnitContext(unitId, {includeAllCallers: true});
    if (!base) return null;

    const u = this.engine.units.get(unitId);
    const modId = this.unitToModule.get(unitId);
    const mod = modId ? this.moduleById.get(modId) : null;
    const latentTypes = this.typeRegistry.typesForUnit(unitId);
    const lateralUnitIds = this.typeRegistry.lateralNeighbors(unitId);

    const lateralSiblings = [];
    const mergedConnected = {...(base.connected_names || {})};

    for (const sid of lateralUnitIds.slice(0, 12)) {
      const su = this.engine.units.get(sid);
      if (!su) continue;
      const st = this.engine.symbolTable.get(su.name);
      lateralSiblings.push({
        unit_id: sid,
        emitted: su.name,
        restored_name: st?.restoredName || null,
        summary: st?.summary || null,
        relation: 'shared_latent_type',
      });
      if (st && !mergedConnected[su.name]) {
        mergedConnected[su.name] = {
          restored_name: st.restoredName,
          signature: st.signature,
          summary: st.summary,
          confidence: st.confidence,
          layer: st.layer,
          pinned: Boolean(st.pinned),
          verified: Boolean(st.verified),
          relation: 'lateral_type',
        };
      }
    }

    const moduleSiblings = [];
    if (mod) {
      for (const sid of mod.unitIds) {
        if (sid === unitId) continue;
        const su = this.engine.units.get(sid);
        if (!su) continue;
        const st = this.engine.symbolTable.get(su.name);
        moduleSiblings.push({
          unit_id: sid,
          emitted: su.name,
          restored_name: st?.restoredName || null,
          summary: st?.summary || null,
        });
        if (st && !mergedConnected[su.name]) {
          mergedConnected[su.name] = {
            restored_name: st.restoredName,
            signature: st.signature,
            summary: st.summary,
            confidence: st.confidence,
            layer: st.layer,
            pinned: Boolean(st.pinned),
            verified: Boolean(st.verified),
            relation: 'same_module',
          };
        }
      }
    }

    // List unresolved internal callees AND mangled ESM imports explicitly so callers can propose top-down `callee_hints`!
    const unambiguous = (name) => (this.engine.byName.get(name) || []).length <= 1;
    const calleesToName = [];
    for (const c of (base.callees || [])) {
      const st = unambiguous(c.emitted) ? this.engine.symbolTable.get(c.emitted) : null;
      if (st?.pinned || (st?.verified && st.layer >= 2)) continue;
      const isMangledImport = Boolean(c.imported_from && (c.emitted.length <= 2 || /^_[0-9a-zA-Z]$/.test(c.emitted)));
      if (!c.unit_id && !this.engine.byName.has(c.emitted) && !isMangledImport) continue;
      const priorHint = unambiguous(c.emitted) ? this.engine.symbolTable.getTopDownConsensus(c.emitted) : null;
      calleesToName.push({
        ...(c.unit_id ? {unit_id: c.unit_id} : {}),
        emitted: c.emitted,
        ...(isMangledImport ? {imported_from: c.imported_from, imported_name: c.imported_name} : {}),
        compiled_signature: c.compiled_signature || null,
        snippet: c.snippet || null,
        strings: c.strings || [],
        existing_top_down_hint: priorHint ? {name: priorHint.name, role: priorHint.role, votes: priorHint.votes} : null,
      });
    }

    const incomingTopDown = (u && unambiguous(u.name)) ? this.engine.symbolTable.getTopDownConsensus(u.name) : null;

    return {
      ...base,
      connected_names: mergedConnected,
      callees_to_name: calleesToName,
      incoming_top_down_hints: incomingTopDown,
      module: mod
        ? {
            id: mod.id,
            path: mod.path,
            summary: mod.summary,
            exports: mod.exports,
            sibling_count: moduleSiblings.length,
            siblings: moduleSiblings.slice(0, 12),
          }
        : null,
      latent_types: latentTypes,
      lateral_siblings: lateralSiblings,
      propagation_inbox: propagationInbox.slice(-10),
    };
  }

  /**
   * Partition target units into cohesive, token-bounded translation clusters within each module.
   */
  buildTranslationClusters({maxClusterUnits = 6, maxClusterChars = 12000} = {}) {
    const orderedUnits = this.engine
      .getBottomUpUnits({functionsOnly: this.functionsOnly})
      .filter(u => !isObfuscatorScaffoldingUnit(u) && !identifyCompilerHelper(u.code));
    const targetIds = new Set(orderedUnits.map(u => u.id));
    const clusters = [];
    const unitToCluster = new Map();
    let clusterIdx = 0;

    for (const mod of this.partition.modules) {
      const members = mod.unitIds.filter(uid => targetIds.has(uid));
      if (!members.length) continue;
      const modChars = members.reduce((s, uid) => s + (this.engine.units.get(uid)?.code?.length || 0), 0);
      // Keep small single-module apps (<=10 units, <=10KB) together in one cohesive cluster.
      const effMaxUnits = (members.length <= 10 && modChars <= 10000) ? Math.max(maxClusterUnits, members.length) : maxClusterUnits;

      // Sort members by anchorPriority descending so roots/DOM-listeners lead each cluster!
      const ranked = [...members].sort((a, b) => {
        const ua = this.engine.units.get(a);
        const ub = this.engine.units.get(b);
        return anchorPriority(ub, this.engine, this.typeRegistry) -
               anchorPriority(ua, this.engine, this.typeRegistry);
      });

      // Group methods/getters sharing the same owner object/class (e.g. Vue SFC `D.computed_*`, `D.methods_*`)
      // so sibling methods stay in cohesive clusters instead of fragmenting into singletons.
      const byOwner = new Map();
      for (const uid of ranked) {
        const owner = this.engine.units.get(uid)?.ownerName;
        if (!owner) continue;
        let arr = byOwner.get(owner);
        if (!arr) { arr = []; byOwner.set(owner, arr); }
        arr.push(uid);
      }

      // Greedily grow cohesive sub-clusters starting from highest-priority unassigned root + its local callees/callers
      const unassigned = new Set(ranked);
      for (const seedId of ranked) {
        if (!unassigned.has(seedId)) continue;
        const seedU = this.engine.units.get(seedId);
        const picked = [seedId];
        unassigned.delete(seedId);
        let chars = seedU.code.length;

        // BFS over intra-module call + lateral-type + same-owner neighbors so tightly coupled helpers stay in the same cluster!
        const queue = [seedId];
        while (queue.length && picked.length < effMaxUnits) {
          const curId = queue.shift();
          const curU = this.engine.units.get(curId);
          if (!curU) continue;
          const neighbors = new Set();
          if (curU.calleeIds?.size) {
            for (const tid of curU.calleeIds) neighbors.add(tid);
          } else {
            for (const cn of curU.callees) for (const tid of (this.engine.byName.get(cn) || [])) neighbors.add(tid);
          }
          for (const cid of curU.callers) neighbors.add(cid);
          for (const lid of this.typeRegistry.lateralNeighbors(curId)) neighbors.add(lid);
          if (curU.ownerName && byOwner.has(curU.ownerName)) {
            for (const oid of byOwner.get(curU.ownerName)) neighbors.add(oid);
          }

          for (const nid of neighbors) {
            if (!unassigned.has(nid)) continue;
            const nu = this.engine.units.get(nid);
            if (!nu) continue;
            if (picked.length >= effMaxUnits) break;
            if (chars + nu.code.length > maxClusterChars && picked.length >= 1) continue;
            picked.push(nid);
            unassigned.delete(nid);
            chars += nu.code.length;
            queue.push(nid);
          }
        }
        // For compact modules (<=10 units, <=10KB), include remaining disconnected module siblings
        // so helper + entry units share full context in one joint pass.
        if (members.length <= 10 && modChars <= 10000 && picked.length < effMaxUnits) {
          for (const remId of ranked) {
            if (!unassigned.has(remId) || picked.length >= effMaxUnits) continue;
            const ru = this.engine.units.get(remId);
            if (!ru || (chars + ru.code.length > maxClusterChars && picked.length >= 1)) continue;
            picked.push(remId);
            unassigned.delete(remId);
            chars += ru.code.length;
          }
        }

        const cid = `cluster_${clusterIdx++}`;
        const maxPriority = Math.max(...picked.map(uid =>
          anchorPriority(this.engine.units.get(uid), this.engine, this.typeRegistry)
        ));
        const clusterRec = {
          id: cid,
          moduleId: mod.id,
          modulePath: mod.path,
          unitIds: picked,
          totalChars: chars,
          initialPriority: Number(maxPriority.toFixed(4)),
        };
        clusters.push(clusterRec);
        for (const uid of picked) unitToCluster.set(uid, cid);
      }
    }

    return {clusters, unitToCluster};
  }

  /**
   * Build the full Cluster Global Context Pack for joint multi-unit translation:
   * includes EVERY unit's code, DOM/event triggers, ALL external call/callback contexts,
   * shared latent TypeScript interfaces, multimodal `app_context_header` (screenshot + DOM),
   * external connected names, and unresolved external callees (`external_callees_to_name`)!
   */
  buildClusterContext(clusterRec, resultsById, propagationInbox = []) {
    const mod = this.moduleById.get(clusterRec.moduleId) || null;
    const memberSet = new Set(clusterRec.unitIds);
    const latentTypeMap = new Map();
    const externalConnected = {};
    const externalCalleesToName = new Map();
    const clusterDomTriggers = [];
    const enclosingBindings = {};
    const clusterFiles = new Set();

    const unitPacks = clusterRec.unitIds.map(uid => {
      const u = this.engine.units.get(uid);
      if (u?.file) clusterFiles.add(u.file);
      const prior = resultsById.get(uid);
      const ctx = this.buildGlobalContext(uid, [], {includeAllCallers: true});
      for (const lt of (ctx.latent_types || [])) {
        if (!latentTypeMap.has(lt.id)) latentTypeMap.set(lt.id, lt);
      }
      for (const [bk, bv] of Object.entries(ctx.enclosing_bindings || {})) {
        if (Object.keys(enclosingBindings).length < 20 && !enclosingBindings[bk]) {
          enclosingBindings[bk] = bv;
        }
      }
      for (const [k, v] of Object.entries(ctx.connected_names || {})) {
        const tids = this.engine.byName.get(k) || [];
        if (tids.length <= 1 && !tids.some(id => memberSet.has(id))) {
          externalConnected[k] = v;
        }
      }
      for (const c of (ctx.callees_to_name || [])) {
        const tids = this.engine.byName.get(c.emitted) || [];
        const inCluster = c.unit_id ? memberSet.has(c.unit_id) : tids.some(id => memberSet.has(id));
        const key = c.unit_id || c.emitted;
        if (!inCluster && !externalCalleesToName.has(key)) {
          externalCalleesToName.set(key, c);
        }
      }
      for (const tr of (ctx.dom_event_triggers || [])) {
        clusterDomTriggers.push({unit_id: uid, emitted: u.name, ...tr});
      }
      return {
        unit_id: uid,
        emitted_name: u.name,
        code: prior ? prior.code : u.code,
        compiled_signature: u.signature,
        ...(ctx.webpack_runtime_role ? {webpack_runtime_role: ctx.webpack_runtime_role} : {}),
        exports: ctx.exports,
        strings_in_unit: ctx.strings_in_unit,
        dom_event_triggers: ctx.dom_event_triggers,
        inherited_dom_triggers: ctx.inherited_dom_triggers,
        caller_sites: ctx.caller_sites,
        ...(ctx.caller_context_2hop?.length ? {caller_context_2hop: ctx.caller_context_2hop} : {}),
        caller_arg_shapes: ctx.caller_arg_shapes,
        return_value_props: ctx.return_value_props,
        incoming_top_down_hints: ctx.incoming_top_down_hints,
      };
    });

    const appHeader = this.engine.domEventGraph ? this.engine.domEventGraph.getAppContextHeader() : null;
    const frameworkHints = typeof this.engine.detectFrameworkHints === 'function' ? this.engine.detectFrameworkHints() : [];
    const totalBundleChars = Object.values(this.engine.files || {}).reduce((s, c) => s + String(c || '').length, 0);
    const entryContext = [];
    if (totalBundleChars <= 16384) {
      for (const f of clusterFiles) {
        for (const sn of (this.engine.entrySnippets?.get(f) || []).slice(0, 4)) {
          if (entryContext.length < 4 && !entryContext.includes(sn)) entryContext.push(sn);
        }
      }
    }

    return {
      cluster_id: clusterRec.id,
      module: mod ? {id: mod.id, path: mod.path, summary: mod.summary, exports: mod.exports} : null,
      app_context_header: appHeader,
      ...(frameworkHints.length ? {framework_hints: frameworkHints} : {}),
      dom_event_triggers: clusterDomTriggers,
      latent_types: [...latentTypeMap.values()],
      units: unitPacks,
      connected_names: externalConnected,
      ...(Object.keys(enclosingBindings).length ? {enclosing_bindings: enclosingBindings} : {}),
      ...(entryContext.length ? {entry_context: entryContext} : {}),
      external_callees_to_name: [...externalCalleesToName.values()],
      propagation_inbox: propagationInbox.slice(-10),
    };
  }

  /** Apply `calleeHints`, `typeNames`, and `moduleHint` returned by a unit or cluster proposer. */
}
