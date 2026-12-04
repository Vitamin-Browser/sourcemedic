#!/usr/bin/env node
/**
 * Multi-Chunk Async Production Website Unbundler & Live UI Anchorer (Web-Deminify v7).
 *
 * Handles REAL multi-file / multi-chunk production websites (Next.js, Webpack 5 async chunks,
 * Vite/Rollup ESM chunk graphs) cleanly:
 *   1. Native Source Map Check: ingests public `.js.map` directly if shipped (0 LLM cost!).
 *   2. Vendor Library Separation (`detectVendorLibrary`): labels & skips `react-dom`, `lodash`,
 *      `d3`, `three`, `zod`, etc. so 100% of LLM compute targets first-party application code!
 *   3. Multi-Chunk Async Webpack (`webpackChunk*.push([[chunkId], { modId: fn, ... }])`):
 *      merges module maps across N separate `.js` chunk files into ONE unified cross-chunk DAG!
 *   4. Multi-File Rollup / Vite ESM Chunk Graph: resolves relative `import ... from "./chunk.js"`
 *      edges across chunk files and topologically sorts leaves-first!
 *   5. Live UI Context Anchoring: matches live Chrome `ax_controls`, `api_schemas`, and
 *      `component_hints` back to the specific modules whose strings/routes reference them!
 *
 * CLI (JSON stdin -> JSON stdout):
 *   node src/multi_chunk_unbundler.mjs
 *   Input:  { assets: [{ url, filename, code, native_sourcemap? }], live_ui?: {...} }
 *   Output: { ok, native_files, vendor_chunks, first_party_modules, stats }
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import beautify from 'js-beautify';
import fs from 'node:fs';
import path from 'node:path';
import { detectVendorLibrary } from './deterministic_prenamer.mjs';
import { unbundleJs, deobfuscateJs, detectObfuscation } from './deobfuscator_unbundler.mjs';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
};

/**
 * Extract async Webpack chunk modules: `(self.webpackChunk* = ...).push([[chunkIds], { modId(e,t,r){...} }])`.
 */
function extractAsyncWebpackChunkModules(code, chunkFilename = '') {
  if (!/webpackChunk|webpackJsonp/i.test(code)) return null;
  let ast;
  try {
    ast = parser.parse(code, PARSE_OPTS);
  } catch {
    return null;
  }

  const mods = [];
  traverse(ast, {
    CallExpression(p) {
      if (!t.isMemberExpression(p.node.callee) || !t.isIdentifier(p.node.callee.property, { name: 'push' })) return;
      const arg0 = p.node.arguments[0];
      if (!t.isArrayExpression(arg0) || arg0.elements.length < 2) return;
      const modMap = arg0.elements[1];
      if (!t.isObjectExpression(modMap)) return;

      for (const prop of modMap.properties) {
        let modId = null;
        if (t.isNumericLiteral(prop.key)) modId = String(prop.key.value);
        else if (t.isStringLiteral(prop.key)) modId = prop.key.value;
        else if (t.isIdentifier(prop.key) && !prop.computed) modId = prop.key.name;
        if (!modId) continue;
        const fn = t.isObjectMethod(prop) ? prop : (t.isObjectProperty(prop) ? prop.value : null);
        if (!fn || (!t.isObjectMethod(fn) && !t.isFunctionExpression(fn) && !t.isArrowFunctionExpression(fn))) continue;

        const modParam = (fn.params?.[0] && t.isIdentifier(fn.params[0])) ? fn.params[0].name : 'module';
        const expParam = (fn.params?.[1] && t.isIdentifier(fn.params[1])) ? fn.params[1].name : 'exports';
        const reqParam = (fn.params?.[2] && t.isIdentifier(fn.params[2])) ? fn.params[2].name : '__webpack_require__';

        const stmts = t.isBlockStatement(fn.body) ? fn.body.body : [t.expressionStatement(fn.body)];
        const bodyCode = beautify.js(generate(t.program(stmts), { comments: true, compact: false }).code, { indent_size: 2 });
        if (bodyCode.trim().length < 20) continue;

        const deps = new Set();
        try {
          const mAst = parser.parse(bodyCode, PARSE_OPTS);
          traverse(mAst, {
            CallExpression(cp) {
              if (t.isIdentifier(cp.node.callee, { name: reqParam }) && cp.node.arguments.length >= 1) {
                const a = cp.node.arguments[0];
                if (t.isNumericLiteral(a)) deps.add(String(a.value));
                else if (t.isStringLiteral(a)) deps.add(a.value);
              }
            },
          });
        } catch {}

        mods.push({
          id: modId,
          chunk: chunkFilename,
          kind: 'webpack_async_chunk_module',
          module_param: modParam,
          exports_param: expParam,
          req_param: reqParam,
          code: bodyCode,
          deps: [...deps],
        });
      }
    },
  });
  return mods.length ? mods : null;
}

/**
 * Anchor live Chrome UI telemetry (`ax_controls`, `api_schemas`, `component_hints`, `rendered_ui_text`)
 * specifically onto the module whose string literals / routes overlap with those signals!
 */
export function anchorUiContextToModule(modCode, liveUi = null) {
  if (!liveUi || typeof liveUi !== 'object') return {};
  const pack = {};
  const codeLower = String(modCode || '').toLowerCase();
  if (liveUi.title) pack.title = liveUi.title;

  // Match ax_controls whose label text appears inside this module's strings
  if (Array.isArray(liveUi.ax_controls) && liveUi.ax_controls.length) {
    const matchedAx = liveUi.ax_controls.filter((pair) => {
      const label = String(pair).split(':').slice(1).join(':').trim().toLowerCase();
      return label.length >= 3 && codeLower.includes(label.slice(0, 18));
    });
    pack.ax_controls = (matchedAx.length ? matchedAx : liveUi.ax_controls.slice(0, 6)).slice(0, 14);
  }

  // Match intercepted fetch/XHR API JSON key schemas whose URL path or JSON keys appear in this module!
  if (Array.isArray(liveUi.api_schemas) && liveUi.api_schemas.length) {
    const matchedApi = liveUi.api_schemas.filter((sc) => {
      const urlPart = String(sc.url || '').split('?')[0].split('/').filter(Boolean).pop() || '';
      if (urlPart.length >= 3 && codeLower.includes(urlPart.toLowerCase())) return true;
      const keys = Array.isArray(sc.keys) ? sc.keys : [];
      const hits = keys.filter((k) => String(k).length >= 3 && codeLower.includes(String(k).toLowerCase())).length;
      return hits >= 2;
    });
    if (matchedApi.length) pack.api_schemas = matchedApi.slice(0, 5);
  }

  if (Array.isArray(liveUi.component_hints) && liveUi.component_hints.length) {
    pack.component_hints = liveUi.component_hints.slice(0, 8);
  }
  if (liveUi.text) {
    pack.rendered_ui_text = String(liveUi.text).slice(0, 260);
  }
  return pack;
}

function topoSort(modules) {
  const byId = new Map(modules.map((m) => [String(m.id), m]));
  const inDeg = new Map();
  const revAdj = new Map();
  for (const m of modules) {
    const id = String(m.id);
    inDeg.set(id, 0);
    revAdj.set(id, []);
  }
  for (const m of modules) {
    const id = String(m.id);
    const valid = [...new Set((m.deps || []).map(String).filter((d) => d !== id && byId.has(d)))];
    m.deps = valid;
    inDeg.set(id, valid.length);
    for (const d of valid) revAdj.get(d).push(id);
  }
  const ordered = [];
  const visited = new Set();
  const q = [...inDeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  while (ordered.length < modules.length) {
    if (!q.length) {
      let best = null;
      let bestDeg = Infinity;
      for (const [id, d] of inDeg.entries()) {
        if (!visited.has(id) && d < bestDeg) { bestDeg = d; best = id; }
      }
      if (!best) break;
      q.push(best);
    }
    const cur = q.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    ordered.push(byId.get(cur));
    for (const parent of revAdj.get(cur) || []) {
      if (visited.has(parent)) continue;
      const nd = Math.max(0, (inDeg.get(parent) || 0) - 1);
      inDeg.set(parent, nd);
      if (nd === 0) q.push(parent);
    }
  }
  return ordered;
}

function canonicalAssetKey(asset, idx) {
  if (asset.url) {
    try {
      const u = new URL(String(asset.url), 'http://localhost');
      const p = u.pathname.replace(/^\/+/, '');
      const q = u.search ? `?${u.search.slice(1)}` : '';
      if (p) return `${p}${q}`;
    } catch {}
  }
  if (asset.filename) return String(asset.filename).replace(/^\/+/, '');
  return `chunk_${idx}.js`;
}

export async function unbundleMultiChunkSite(assets = [], liveUi = null) {
  const nativeFiles = [];
  const vendorChunks = [];
  const firstPartyModules = [];
  const seenModIds = new Set();

  // Map full normalized URL pathname (and unique basename fallback) -> module id for Rollup/Vite ESM import edges
  const chunkPathToId = new Map();
  const basenameCounts = new Map();
  const basenameToId = new Map();
  const assetKeys = assets.map((a, i) => canonicalAssetKey(a, i));
  for (let i = 0; i < assets.length; i++) {
    const key = assetKeys[i];
    const cleanPath = key.split('?')[0];
    const cid = `chunk:${key}`;
    chunkPathToId.set(cleanPath, cid);
    chunkPathToId.set(key, cid);
    const base = path.posix.basename(cleanPath);
    basenameCounts.set(base, (basenameCounts.get(base) || 0) + 1);
    basenameToId.set(base, cid);
  }

  for (let i = 0; i < assets.length; i++) {
    const a = assets[i];
    const key = assetKeys[i];
    const cleanPath = key.split('?')[0];
    const fn = path.posix.basename(cleanPath);
    let code = String(a.code || '');
    if (!code.trim()) continue;

    // 1. Native Source Map short-circuit (0 LLM cost!)
    if (a.native_sourcemap) {
      try {
        const sm = typeof a.native_sourcemap === 'string' ? JSON.parse(a.native_sourcemap) : a.native_sourcemap;
        const srcs = sm.sources || [];
        const contents = sm.sourcesContent || [];
        let extractedNative = 0;
        for (let si = 0; si < srcs.length; si++) {
          const sp = String(srcs[si] || '');
          if (!sp || sp.includes('node_modules/') || typeof contents[si] !== 'string') continue;
          nativeFiles.push({ virtualPath: sp.replace(/^webpack:\/\/[^/]*\//, ''), code: contents[si], source_chunk: key });
          extractedNative++;
        }
        if (extractedNative > 0) continue;
      } catch {}
    }

    // 2. Vendor library fingerprinting (skip LLM on React/Lodash/D3/Three/etc.!)
    const vend = detectVendorLibrary(code, fn);
    if (vend.is_vendor) {
      vendorChunks.push({ filename: key, url: a.url || '', library: vend.library, virtualPath: vend.virtual_path, bytes: code.length });
      continue;
    }

    // 3. De-obfuscate if obfuscated
    if (detectObfuscation(code)) {
      const d = await deobfuscateJs(code);
      if (d.deobfuscated) code = d.code;
    }

    // 4. Multi-chunk async Webpack (`webpackChunk*.push`)
    const asyncMods = extractAsyncWebpackChunkModules(code, key);
    if (asyncMods && asyncMods.length) {
      for (const m of asyncMods) {
        if (seenModIds.has(m.id)) continue;
        // Skip vendor modules embedded inside a shared Webpack chunk!
        const mv = detectVendorLibrary(m.code, m.id);
        if (mv.is_vendor) {
          vendorChunks.push({ filename: `${key}#${m.id}`, library: mv.library, virtualPath: mv.virtual_path, bytes: m.code.length });
          continue;
        }
        seenModIds.add(m.id);
        firstPartyModules.push({
          ...m,
          anchored_ui: anchorUiContextToModule(m.code, liveUi),
        });
      }
      continue;
    }

    // 5. Multi-file Rollup/Vite ESM chunk or single-file monolith fallback (full-path deduplication!)
    const esmDeps = [];
    const curDir = path.posix.dirname(cleanPath);
    for (const im of code.matchAll(/\bimport\s+[\s\S]{0,160}?\s+from\s*["'](\.\.?\/[^"']+\.m?js|\/[^"']+\.m?js)["']/g)) {
      const spec = im[1];
      const resolved = spec.startsWith('/')
        ? spec.replace(/^\/+/, '')
        : path.posix.normalize(curDir === '.' ? spec : path.posix.join(curDir, spec));
      let target = chunkPathToId.get(resolved);
      if (!target) {
        const b = path.posix.basename(resolved);
        if (basenameCounts.get(b) === 1) target = basenameToId.get(b);
      }
      if (target && target !== `chunk:${key}`) esmDeps.push(target);
    }
    const ub = await unbundleJs(code, { maxModuleChars: 10000, minSplitChars: 11000 });
    for (const m of ub.modules || []) {
      const fullId = ub.module_count === 1 ? `chunk:${key}` : `${key}:${m.id}`;
      if (seenModIds.has(fullId)) continue;
      seenModIds.add(fullId);
      firstPartyModules.push({
        ...m,
        id: fullId,
        chunk: key,
        url: a.url || '',
        bundler: ub.bundler,
        deps: [...new Set([...(m.deps || []).map((d) => `${key}:${d}`), ...esmDeps])],
        anchored_ui: anchorUiContextToModule(m.code, liveUi),
      });
    }
  }

  const ordered = topoSort(firstPartyModules);
  return {
    ok: true,
    native_files: nativeFiles,
    vendor_chunks: vendorChunks,
    first_party_modules: ordered,
    stats: {
      total_assets: assets.length,
      native_sourcemap_files: nativeFiles.length,
      vendor_chunks_skipped: vendorChunks.length,
      first_party_module_count: ordered.length,
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('multi_chunk_unbundler.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  unbundleMultiChunkSite(req.assets || [], req.live_ui || null)
    .then((res) => process.stdout.write(JSON.stringify(res)))
    .catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      process.exit(1);
    });
}
