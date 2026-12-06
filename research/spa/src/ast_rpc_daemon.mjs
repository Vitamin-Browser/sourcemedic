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
import {
  preDeobfuscateHtml,
  extractPage,
  applyPageManifest,
  normalizeJs,
  extractJsBindings,
  prepareReflectionAwareJs,
  applyJsManifest,
} from './ast_rename_engine.mjs';
import { deterministicPreName } from './deterministic_prenamer.mjs';
import { matchAndPinSticky } from './sticky_ast_matcher.mjs';
import { buildDisplayContextPack } from './ui_context_pack.mjs';
import { unbundleJs, deobfuscateJs, detectObfuscation } from './deobfuscator_unbundler.mjs';
import { writeAndRebundleVirtualRepo } from './rebundle_verifier.mjs';
import { aggregateCrossModuleProps } from './cross_module_prop_aggregator.mjs';
import { checkJsFormalEquivalence, checkPageFormalEquivalence, checkMultiChunkFormalEquivalence } from './formal_equivalence_checker.mjs';
import { checkIncrementalCorrespondence, verifyBehavioralDifferential } from './incremental_correspondence.mjs';
import { segmentObfuscatedOrFlatBundle } from './obfuscated_segmenter.mjs';
import { verifyWasmLiftParity, applyWasmManifest } from './wasm_decompiler.mjs';
import { checkRuntimeParity } from './runtime_parity_verifier.mjs';
import { buildShippedMap, buildReadableMap, validateShippedMap, checkNativeMap } from './source_map_tools.mjs';
import remapping from '@jridgewell/remapping';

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
    case 'extract-page': {
      const prep = useDeobf ? await preDeobfuscateHtml(params.html || '') : { html: params.html || '', deobfuscated_scripts: 0 };
      const res = extractPage(prep.html);
      res.deobfuscated_scripts = prep.deobfuscated_scripts;
      return res;
    }
    case 'apply-page': {
      const prep = useDeobf ? await preDeobfuscateHtml(params.html || '') : { html: params.html || '', deobfuscated_scripts: 0 };
      const res = applyPageManifest(prep.html, params.manifest || {});
      res.stats.deobfuscated_scripts = prep.deobfuscated_scripts;
      return res;
    }
    case 'extract-js': {
      let srcCode = params.code || '';
      let deobf = false;
      let deobfMap = null;
      if (useDeobf && !params.rewrite_reflection && detectObfuscation(srcCode)) {
        const d = await deobfuscateJs(srcCode, { withMap: Boolean(params.chain_sourcemap), sourceFileName: params.filename || 'original.min.js' });
        srcCode = d.code;
        deobf = d.deobfuscated;
        deobfMap = d.deobfuscated ? d.map : null;
      }
      if (params.rewrite_reflection) {
        const prepared=prepareReflectionAwareJs(srcCode, {
          includeAll:Boolean(params.include_all),closureMode:Boolean(params.closure_mode),minPropRefs:params.min_prop_refs??2,
        });
        return {...prepared,deobfuscated:false,pre_renames:{},use_state_pairs:[],vendor:null};
      }
      const norm = normalizeJs(srcCode, { sourceMap: Boolean(params.chain_sourcemap) });
      const ext = extractJsBindings(norm.code, {
        includeAll: Boolean(params.include_all),
        closureMode: Boolean(params.closure_mode),
        minPropRefs: params.min_prop_refs ?? 2,
      });
      const pre = params.prename ? deterministicPreName(norm.code, { filename: params.filename || '' }) : null;
      return {
        ok: norm.ok && ext.ok,
        normalized_code: norm.code,
        // With deobfuscation the normalizer's map ends at the deobfuscated text; compose it with
        // webcrack's map so the chain reaches the original input when one is available.
        norm_sourcemap: composeMaps(norm.sourcemap, deobfMap),
        bindings: ext.bindings,
        mangled_props: ext.mangled_props || [],
        ambiguous_sites: ext.ambiguous_sites || [],
        closure_mode: Boolean(ext.closure_mode),
        js_styles: ext.js_styles || null,
        scope_count: ext.scope_count,
        deobfuscated: deobf,
        pre_renames: pre ? pre.pre_renames : {},
        use_state_pairs: pre ? pre.use_state_pairs : [],
        vendor: pre ? pre.vendor : null,
      };
    }
    case 'apply-js': {
      let srcCode = params.code || '';
      let deobf = false;
      if (!params.already_normalized && useDeobf && detectObfuscation(srcCode)) {
        const d = await deobfuscateJs(srcCode);
        srcCode = d.code;
        deobf = d.deobfuscated;
      }
      const norm = params.already_normalized
        ? { ok: true, code: srcCode, sourcemap: params.norm_sourcemap || null }
        : normalizeJs(srcCode, { sourceMap: true });
      const mf = params.manifest || {};
      const applied = applyJsManifest(norm.code, mf.bindings || params.bindings || {}, {
        virtualPath: mf.virtualPath || params.virtual_path || 'src/module.js',
        propRenames: mf.prop_renames || params.prop_renames || {},
        siteResolutions: mf.site_resolutions || params.site_resolutions || {},
        cssRenames: mf.classes || params.classes || {},
        cssPrefixes: mf.css_prefixes || params.css_prefixes || {},
        closureMode: Boolean(params.closure_mode || mf.closure_mode),
        verifyRuntimeParity: Boolean(params.verify_parity),
        parityHarness: params.parity_harness || '',
        parityFunctionProbes: params.function_probes || [],
        normSourceMap: norm.sourcemap || params.norm_sourcemap || null,
        forbiddenRootNames: new Set(params.forbidden_root_names || []),
        crossChunkGlobalRenames: params.cross_chunk_global_renames || null,
        jsdocTypes: mf.types || params.jsdoc_types || null,
      });
      applied.stats.deobfuscated = deobf;
      return applied;
    }
    case 'prename':
      return deterministicPreName(params.code || '', { filename: params.filename || '' });
    case 'sticky':
      return matchAndPinSticky(params.v1_code || '', params.v1_bindings || {}, params.v2_code || '', {
        fuzzyThreshold: params.fuzzy_threshold ?? 0.68,
      });
    case 'ui-pack':
      return buildDisplayContextPack(params.html || '', params.ref_dom || null, params.code || '');
    case 'unbundle':
      return await unbundleJs(params.code || '', {
        maxModuleChars: params.max_module_chars || 10000,
        minSplitChars: params.min_split_chars || 11000,
        forceDeobfuscate: Boolean(params.force_deobfuscate),
      });
    case 'segment-obfuscated':
      return segmentObfuscatedOrFlatBundle(params.code || '', {
        maxModuleChars: params.max_module_chars || 24000,
        minSplitChars: params.min_split_chars || 24000,
        enableAffinityClustering: params.enable_affinity_clustering !== false,
        enableDecoderGlossary: params.enable_decoder_glossary !== false,
        enableSubUnitSlicing: params.enable_sub_unit_slicing !== false,
      });
    case 'shipped-map': {
      // Map for the shipped asset (generated) to the recovered files (sources), plus a readable
      // map per recovered file back to the shipped asset.
      const built = buildShippedMap({ shipped: params.shipped || '', file: params.file || '', modules: params.modules || [] });
      const readable = params.readable === false ? [] : (params.modules || []).map((mod) => ({
        virtualPath: mod.path,
        map: buildReadableMap({ recovered: mod.code, recoveredPath: mod.path, shipped: params.shipped || '',
          shippedPath: params.file || 'shipped.js', includeShippedContent: params.include_shipped_content !== false,
          map: mod.map || null }),
      }));
      return { ok: Boolean(built.map), map: built.map, report: built.report, readable };
    }
    case 'check-native-map':
      return checkNativeMap(params.shipped || '', params.map || {}, { minCoverage: params.min_coverage ?? 0.5 });
    case 'normalized-map': {
      // Deterministic map without a model: deobfuscate (with its map) and normalize, keeping names.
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
      const norm = normalizeJs(code, { sourceMap: true, sourceFileName: params.file || 'shipped.js' });
      if (!norm.ok) return { ok: false, error: 'normalize_failed' };
      const path = params.virtual_path || 'src/app.js';
      const built = buildShippedMap({ shipped, file: params.file || '', modules: [{ path, code: norm.code, map: composeMaps(norm.sourcemap, deobfMap) }] });
      return { ok: Boolean(built.map), code: norm.code, virtual_path: path, deobfuscated, map: built.map, report: built.report };
    }
    case 'validate-map':
      return validateShippedMap(params.shipped || '', params.map || {});
    case 'cross-props':
      return aggregateCrossModuleProps(params.modules || []);
    case 'verify-formal':
      return params.mode === 'page'
        ? checkPageFormalEquivalence(params.orig_html || '', params.ren_html || '', params.manifest || {})
        : checkJsFormalEquivalence(params.orig_code || '', params.ren_code || '', {
            propRenames: params.prop_renames || {},
            allowedGlobalBijection: params.allowed_global_bijection || null,
          });
    case 'verify-incremental':
      return checkIncrementalCorrespondence(params.orig_code || '', params.ren_code || '', {
        isClassicScript: Boolean(params.is_classic_script),
        lockedUnits: params.locked_units ? new Set(params.locked_units) : null,
      });
    case 'verify-runtime':
      return checkRuntimeParity(params.orig_code || '', params.ren_code || '', params.options || {});
    case 'verify-wasm':
      return verifyWasmLiftParity(Buffer.from(params.wasm_b64 || '', 'base64'), params.lifted_js || '', params.test_specs || []);
    case 'apply-wasm':
      return applyWasmManifest(params.code || '', params.manifest || {});
    case 'verify-behavioral':
      return verifyBehavioralDifferential(params.orig_code || '', params.ren_code || '', params.fn_pairs || []);
    case 'verify-multi-chunk':
      return checkMultiChunkFormalEquivalence(params.modules || [], { bundler: params.bundler || 'rollup_vite_dag' });
    case 'rebundle':
      return await writeAndRebundleVirtualRepo({
        bundler: params.bundler || 'rollup_vite_dag',
        outDir: params.out_dir,
        modules: params.modules || [],
        entryId: params.entry_id || null,
      });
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
