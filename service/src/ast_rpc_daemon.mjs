#!/usr/bin/env node
/**
 * Persistent Line-Delimited JSON-RPC Daemon for Web-Deminify v7.
 *
 * Eliminates ~180ms Node cold-start subprocess overhead per call -> <5ms per request!
 * Reads newline-delimited JSON requests on stdin, writes newline-delimited JSON responses on stdout:
 *   { "id": 1, "method": "extract-page" | "apply-page" | "extract-js" | "apply-js" |
 *                        "prename" | "unbundle" | "sticky" | "ui-pack" | "rebundle", "params": {...} }
 */
import readline from 'node:readline';
import { normalizeJs } from './js_normalizer.mjs';
import { deobfuscateJs, detectObfuscation } from './deobfuscator.mjs';
import { checkRuntimeParity } from './runtime_parity_verifier.mjs';
import { priorCandidates } from './prior_build.mjs';
import { buildShippedMap, buildReadableMap, checkNativeMap, lexJs, alignTokens } from './source_map_tools.mjs';
import { BundleContextEngine } from './bundle_explorer.mjs';
import { SharedSymbolTable } from './shared_symbol_table.mjs';
import { GlobalBeliefPropagator } from './global_propagator.mjs';
import { liftDeterministic } from './deterministic_lifter.mjs';
import { assessUnit, unitFeedback, applyScopedRenames, checkWholeFile, renameFileProperties } from './structural_rename.mjs';
import { parse as babelParse } from '@babel/parser';
import generateModule from '@babel/generator';
import remapping from '@jridgewell/remapping';

const babelGenerate = generateModule.default || generateModule;

function safeParseAst(code) {
  for (const sourceType of ['unambiguous', 'module', 'script']) {
    try {
      return babelParse(String(code || ''), {
        sourceType,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        plugins: ['jsx', 'typescript'],
      });
    } catch { /* next */ }
  }
  return null;
}

function composeMaps(outer, inner) {
  if (!outer || !inner) return outer || null;
  try {
    return remapping([outer, inner], () => null);
  } catch {
    return outer;
  }
}

async function dispatch(method, params = {}) {
  const useDeobf = params.deobfuscate !== false;
  switch (method) {
    case 'ping':
      return { ok: true, pong: true };
    case 'check-native-map':
      return checkNativeMap(params.shipped || '', params.map || {}, { minCoverage: params.min_coverage ?? 0.5 });
    case 'normalized-map': {
      // Deterministic Layer-1 lifted map without a model: deobfuscate + simplify/CF/JSX lift + format.
      const shipped = params.code || '';
      let code = shipped;
      let deobfMap = null;
      let deobfuscated = false;
      if (params.deobfuscate !== false && detectObfuscation(shipped)) {
        const d = await deobfuscateJs(shipped, { withMap: true, sourceFileName: params.file || 'shipped.js' });
        code = d.code;
        deobfuscated = d.deobfuscated;
        deobfMap = d.deobfuscated ? d.map : null;
      }
      const lifted = liftDeterministic(code, { simplify: true, normalizeCf: true, liftJsx: true });
      const workCode = lifted.ok && lifted.changed ? lifted.code : code;
      const norm = normalizeJs(workCode, { sourceMap: true, sourceFileName: params.file || 'shipped.js' });
      const finalCode = norm.ok ? norm.code : workCode;
      const vpath = params.virtual_path || 'src/app.js';
      const built = buildShippedMap({ shipped, file: params.file || '', modules: [{ path: vpath, code: finalCode, map: lifted.changed ? null : composeMaps(norm.sourcemap, deobfMap) }] });
      return { ok: Boolean(built.map), code: finalCode, virtual_path: vpath, deobfuscated, lifted_stages: lifted.stages || [], map: built.map, report: built.report };
    }
    case 'structural-prepare': {
      const shipped = String(params.code || '');
      const filename = String(params.filename || 'app.js');
      let workCode = shipped;
      let deobfuscated = false;
      if (params.deobfuscate !== false && detectObfuscation(workCode)) {
        const d = await deobfuscateJs(workCode);
        if (d.deobfuscated && d.code) { workCode = d.code; deobfuscated = true; }
      }
      const lifted = liftDeterministic(workCode, { simplify: true, normalizeCf: true, liftJsx: true });
      const liftedCode = lifted.ok && lifted.changed ? lifted.code : workCode;

      const htmlStr = String(params.html || '');
      const table = params.symbol_table ? SharedSymbolTable.fromJSON(params.symbol_table) : new SharedSymbolTable();
      const engine = new BundleContextEngine({ [filename]: liftedCode }, {
        symbolTable: table,
        html: htmlStr,
        refDom: params.ref_dom || null,
        uiContext: params.ui_context || null,
        screenshotPath: params.screenshot_path || null,
        screenshotDataUrl: params.screenshot_data_url || null,
      });
      const prop = new GlobalBeliefPropagator(engine, {
        functionsOnly: true,
        resolution: Number(params.resolution ?? 1.0),
      });
      await prop.prepare();
      let { clusters } = prop.buildTranslationClusters({
        maxClusterUnits: Number(params.max_cluster_units || 6),
        maxClusterChars: Number(params.max_cluster_chars || 12000),
      });
      const emptyResults = new Map();
      let clusterPacks = clusters
        .sort((a, b) => b.initialPriority - a.initialPriority)
        .map(c => prop.buildClusterContext(c, emptyResults));

      // Fallback for single-expression/IIFE assets with 0 named top-level function units
      let fallbackEntry = false;
      if (!clusterPacks.length) {
        fallbackEntry = true;
        const fallbackUid = `${filename}::__entry__@0`;
        clusters = [{ id: 'cluster_0', moduleId: 'mod_0', modulePath: params.default_virtual_path || 'src/app.js', unitIds: [fallbackUid], totalChars: liftedCode.length, initialPriority: 1.0 }];
        clusterPacks = [{
          cluster_id: 'cluster_0',
          module: { id: 'mod_0', path: params.default_virtual_path || 'src/app.js', summary: null, exports: [] },
          app_context_header: engine.domEventGraph.getAppContextHeader(),
          dom_event_triggers: engine.domEventGraph.allTriggers.slice(0, 12),
          latent_types: [],
          units: [{
            unit_id: fallbackUid,
            emitted_name: '__entry__',
            code: liftedCode,
            compiled_signature: '__entry__()',
            exports: [],
            strings_in_unit: [],
            dom_event_triggers: engine.domEventGraph.allTriggers.slice(0, 8),
            inherited_dom_triggers: [],
            caller_sites: [],
            caller_arg_shapes: {},
            return_value_props: [],
            incoming_top_down_hints: null,
          }],
          connected_names: {},
          external_callees_to_name: [],
          propagation_inbox: [],
        }];
      }

      // Each unit's original text is cut here (UTF-16 offsets), so verification and splicing agree.
      const unitSpans = {};
      for (const u of engine.units.values()) {
        unitSpans[u.id] = { id: u.id, name: u.name, start: u.start, end: u.end, isFunction: u.isFunction, code: liftedCode.slice(u.start, u.end) };
      }
      // Where each unit came from in the shipped bytes (lifting moves offsets): training data
      // matches units to ground truth there.
      if (liftedCode === shipped) {
        for (const sp of Object.values(unitSpans)) Object.assign(sp, { shipped_start: sp.start, shipped_end: sp.end });
      } else {
        const lt = lexJs(liftedCode);
        const st = lexJs(shipped);
        if (lt && st) {
          const pairs = alignTokens(lt, st); // sorted by lifted token index
          // First pair whose lifted token starts at or after `offset`.
          const lowerBound = (offset) => {
            let lo = 0, hi = pairs.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (lt[pairs[mid][0]].start < offset) lo = mid + 1; else hi = mid; }
            return lo;
          };
          for (const sp of Object.values(unitSpans)) {
            const a = lowerBound(sp.start);
            const b = lowerBound(sp.end) - 1;
            if (a > b || lt[pairs[b][0]].end > sp.end) continue;
            const first = st[pairs[a][1]];
            const last = st[pairs[b][1]];
            if (last.end > first.start) Object.assign(sp, { shipped_start: first.start, shipped_end: last.end });
          }
        }
      }
      if (fallbackEntry) {
        const uid = clusterPacks[0].units[0].unit_id;
        unitSpans[uid] = { id: uid, name: '__entry__', start: 0, end: liftedCode.length, isFunction: false, code: liftedCode };
      }

      return {
        ok: true,
        deobfuscated,
        lifted_code: liftedCode,
        lifted_stages: lifted.stages || [],
        fallback_entry: fallbackEntry,
        graph_stats: engine.graphStats(),
        modules: prop.partition.modules,
        clusters,
        cluster_packs: clusterPacks,
        unit_spans: unitSpans,
        symbol_table: engine.symbolTable.toJSON(),
        type_registry: prop.typeRegistry.toJSON(),
        dom_event_graph: engine.domEventGraph.toJSON(),
      };
    }
    case 'prior-candidates': {
      // Units the new build shares with a previous one, and the previous recovery of each.
      return { ok: true, ...priorCandidates({ shipped: String(params.shipped || ''), unitSpans: params.unit_spans || {},
        priorCode: params.prior_code, priorMap: params.prior_map }) };
    }
    case 'structural-verify-unit': {
      // What to keep from the model's rewrite of one unit, and feedback for a repair round.
      const assessment = assessUnit(String(params.orig_code || ''), String(params.cand_code || ''), { allowTested: params.allow_tested !== false });
      return { ok: true, ...assessment, feedback: unitFeedback(params.unit_id || 'unit', assessment) };
    }
    case 'structural-assemble': {
      const shipped = String(params.shipped || '');
      const filename = String(params.filename || 'app.js');
      const liftedCode = String(params.lifted_code || shipped);
      const unitResults = params.unit_results || {};
      const unitSpans = params.unit_spans || {};
      const rawModules = Array.isArray(params.modules) ? params.modules : [];
      const fallbackPath = params.default_virtual_path || 'src/app.js';

      // Outermost, non-overlapping units whose recorded text is exactly their span of the lifted code.
      const spans = Object.values(unitSpans).filter(sp => sp && sp.end > sp.start).sort((a, b) => a.start - b.start || b.end - a.end);
      const chosen = [];
      let cursor = 0;
      let spliceMismatch = 0;
      for (const sp of spans) {
        if (sp.start < cursor) continue;
        if (typeof sp.code === 'string' && liftedCode.slice(sp.start, sp.end) !== sp.code) { spliceMismatch++; continue; }
        chosen.push(sp);
        cursor = sp.end;
      }
      // Splice the chosen units in; record where each one lands.
      const splice = (pick) => {
        let out = '';
        let at = 0;
        const where = {};
        for (const sp of chosen) {
          out += liftedCode.slice(at, sp.start);
          const piece = pick(unitResults[sp.id]) ?? liftedCode.slice(sp.start, sp.end);
          where[sp.id] = { start: out.length, end: out.length + piece.length };
          out += piece;
          at = sp.end;
        }
        return { code: out + liftedCode.slice(at), where };
      };
      // `verified`: proven, named-only and original units (statically checked); `display`: also
      // the runtime-tested rewrites. Free and declared names are still the originals in both.
      const verified = splice(r => r?.verified_code ?? r?.code);
      const display = splice(r => r?.code);

      // Names, resolved to bindings from each proposing unit's position; both versions must accept
      // the same set, and the verified one is checked over the whole file.
      const proposalsFor = (version, keys) => (params.symbol_renames || [])
        .filter(p => p && (!keys || keys.has(p.key)))
        .map(p => ({ ...p, anchor: p.unit ? version.where[p.unit]?.start : undefined }))
        .filter(p => !p.unit || p.anchor != null);
      let keys = null;
      let rv;
      let rd;
      for (let round = 0; round < 3; round++) {
        rv = applyScopedRenames(verified.code, proposalsFor(verified, keys));
        rd = applyScopedRenames(display.code, proposalsFor(display, new Set(Object.keys(rv.applied))));
        if (Object.keys(rd.applied).length === Object.keys(rv.applied).length) break;
        keys = new Set(Object.keys(rd.applied));
      }
      const renameCheck = rv.ok ? checkWholeFile(verified.code, rv.code) : { ok: false, error: rv.error };
      const renamed = renameCheck.ok && rd.ok;
      const renames = renamed ? rv.applied : {};
      // Property names: each proposal votes for the key families (sites that may touch the same
      // objects, across modules) with a site in the unit that proposed it; families are renamed
      // in the output file where the whole-file value flow keeps their objects inside the file,
      // and the edit is checked to rename keys and nothing else.
      let displayCode = renamed ? rd.code : display.code;
      const bindingMap = renamed ? rd.map : (o) => o;
      let props = { applied: {}, families: [], skipped: {} };
      let propertyMap = (o) => o;
      if ((params.property_renames || []).length) {
        const anchored = params.property_renames.map((p) => {
          const w = p?.unit ? display.where[p.unit] : null;
          return w ? { ...p, start: bindingMap(w.start), end: bindingMap(w.end) } : p;
        });
        props = renameFileProperties(displayCode, anchored);
        if (props.families.length) { displayCode = props.code; propertyMap = props.map; }
      }
      const at = (o) => propertyMap(bindingMap(o));
      const pretty = (code) => {
        const ast = safeParseAst(code);
        return ast ? babelGenerate(ast, { retainLines: false, compact: false }).code : code;
      };
      const finalCode = pretty(displayCode);
      const wholeFile = {
        splice_checked_units: chosen.length,
        splice_mismatches: spliceMismatch,
        renames_applied: Object.keys(renames).length,
        renames_adjusted: Object.keys(rv.adjusted || {}).length,
        renames_skipped: rv.skipped || {},
        locals_moved: rv.locals_moved || 0,
        properties_renamed: props.applied,
        property_families_renamed: props.families.length,
        properties_skipped: props.skipped,
        rename_check: renameCheck.ok ? 'passed' : `failed: ${renameCheck.error}`,
      };

      // Module views: slices of the renamed file (each module's units, the rest in the last one).
      let outModules = [];
      const typeMap = (params.type_registry || {}).types || {};
      if (rawModules.length <= 1) {
        outModules = [{ path: rawModules[0]?.path || fallbackPath, code: finalCode, id: rawModules[0]?.id || 'mod_0' }];
      } else {
        const slice = (start, end) => displayCode.slice(at(start), at(end));
        const owned = new Set();
        for (const m of rawModules) {
          const parts = [];
          if (m.summary) parts.push(`/** ${m.summary} */`);
          const modUnitIds = m.unitIds || [];
          for (const [, trec] of Object.entries(typeMap)) {
            if (trec?.name && (trec.unitIds || []).some(id => modUnitIds.includes(id))) {
              parts.push(`/** @typedef {{ ${(trec.fields || []).slice(0, 16).map(f => `${f}: *`).join(', ')} }} ${trec.name} */`);
            }
          }
          for (const uid of modUnitIds) {
            const w = display.where[uid];
            if (!w) continue;
            owned.add(uid);
            const piece = slice(w.start, w.end);
            if (piece.trim()) parts.push(pretty(piece));
          }
          if (parts.length) outModules.push({ id: m.id, path: m.path || `src/${m.id}.js`, code: parts.join('\n\n') });
        }
        // Everything outside the units (wrappers, entry statements) goes with the last module.
        let entry = '';
        let cursor2 = 0;
        for (const sp of chosen) {
          const w = display.where[sp.id];
          if (!owned.has(sp.id)) continue;
          entry += slice(cursor2, w.start).trim() ? slice(cursor2, w.start) + '\n' : '';
          cursor2 = w.end;
        }
        const tail = displayCode.slice(at(cursor2));
        if (tail.trim()) entry += tail;
        if (entry.trim() && outModules.length) outModules[outModules.length - 1].code += '\n\n' + entry.trim();
        // If slicing units out of compound statements or wrappers left any unparseable module,
        // keep the clean, parseable single-file view so DevTools and map alignment cover 100% of code.
        if (outModules.some(m => !safeParseAst(m.code))) {
          outModules = [{ id: 'mod_0', path: fallbackPath, code: finalCode }];
        }
      }
      if (!outModules.length) outModules = [{ id: 'mod_0', path: fallbackPath, code: finalCode }];

      const built = buildShippedMap({
        shipped,
        file: filename.split('/').pop() || 'shipped.js',
        modules: outModules.map(m => ({ path: m.path, code: m.code })),
      });
      const readable = outModules.map(m => ({
        virtualPath: m.path,
        map: buildReadableMap({ recovered: m.code, recoveredPath: m.path, shipped, shippedPath: filename, includeShippedContent: true }),
      }));
      return {
        ok: Boolean(built.map),
        code: finalCode,
        modules: outModules,
        source_map: built.map,
        source_map_report: built.report,
        readable,
        renames,
        whole_file: wholeFile,
      };
    }
    case 'verify-runtime':
      return checkRuntimeParity(params.orig_code || '', params.ren_code || '', params.options || {});
    default:
      return { ok: false, error: `Unknown RPC method: ${method}` };
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    process.stdout.write(JSON.stringify({ id: null, ok: false, error: `bad_json: ${err.message}` }) + '\n');
    return;
  }
  try {
    const result = await dispatch(req.method, req.params || {});
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: String(err?.message || err) }) + '\n');
  }
});
