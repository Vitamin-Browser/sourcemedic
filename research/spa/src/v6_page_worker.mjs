#!/usr/bin/env node
/**
 * High-Throughput In-Process Page & SPA Manifest Worker (Web-Deminify v6).
 *
 * Replaces 4 subprocesses per page with a single persistent Node worker running:
 *   preDeobfuscateHtml -> extractPage -> extractJsBindings -> matchAndPinSticky -> buildDisplayContextPack
 * IN-PROCESS at ~100 pages/sec across 10 shards!
 */

import fs from 'node:fs';
import { preDeobfuscateHtml, extractPage, extractJsBindings, normalizeJs } from './ast_rename_engine.mjs';
import { matchAndPinSticky } from './sticky_ast_matcher.mjs';
import { buildDisplayContextPack } from './ui_context_pack.mjs';

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

function extractInlineScripts(htmlStr) {
  const out = [];
  for (const m of String(htmlStr || '').matchAll(SCRIPT_RE)) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    if (/\bsrc\s*=/i.test(attrs) || !body.trim()) continue;
    const tm = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    if (tm && !['text/javascript', 'application/javascript', 'module'].includes(tm[1].toLowerCase())) continue;
    out.push(body);
  }
  return out;
}

function isGoodName(name) {
  if (!name || name.length < 3) return false;
  if (/^_0x[0-9a-f]+$/i.test(name) || /^[a-z]\d{1,2}$/i.test(name)) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

async function processPage(row) {
  const minHtml = row.min_html || '';
  const origHtml = row.orig_html || '';
  if (!minHtml || !origHtml || minHtml.length > 180000) return null;

  const prep = await preDeobfuscateHtml(minHtml);
  const extMin = extractPage(prep.html);
  if (!extMin || !extMin.ok) return null;

  const cssInv = extMin.css_inventory || {};
  const filterMap = (gt, avail) => {
    const out = {};
    if (!gt || !avail) return out;
    for (const [k, v] of Object.entries(gt)) {
      if (Object.prototype.hasOwnProperty.call(avail, k)) out[k] = v;
    }
    return out;
  };
  const gtClasses = filterMap(row.mangled_classes, cssInv.classes);
  const gtIds = filterMap(row.mangled_ids, cssInv.ids);
  const gtVars = filterMap(row.mangled_vars, cssInv.css_vars);
  const gtKf = filterMap(row.mangled_keyframes, cssInv.keyframes);

  const origScripts = extractInlineScripts(origHtml);
  const minScripts = extractInlineScripts(extMin.normalized_html);
  const gtBindings = {};
  const multiScript = minScripts.length > 1;

  if (origScripts.length && origScripts.length === minScripts.length) {
    const validMinKeys = new Set((extMin.js_bindings || []).map((b) => b.key));
    for (let si = 0; si < minScripts.length; si++) {
      const oJs = origScripts[si];
      const mJs = minScripts[si];
      if (oJs.length > 120000 || mJs.length > 120000) continue;
      const normO = normalizeJs(oJs);
      const extO = extractJsBindings(normO.code, { includeAll: true });
      if (!extO.ok) continue;
      const origIdMap = {};
      for (const b of extO.bindings || []) {
        if (isGoodName(b.name)) origIdMap[b.key] = b.name;
      }
      if (!Object.keys(origIdMap).length) continue;
      const aligned = matchAndPinSticky(normO.code, origIdMap, mJs, { fuzzyThreshold: 0.60 });
      if (!aligned || !aligned.ok) continue;
      const prefix = multiScript ? `js${si}:` : '';
      for (const [mk, semName] of Object.entries(aligned.pinned_bindings || {})) {
        const fullK = `${prefix}${mk}`;
        if (validMinKeys.has(fullK) && isGoodName(semName)) {
          gtBindings[fullK] = semName;
        }
      }
    }
  }

  const totalGt = Object.keys(gtBindings).length + Object.keys(gtClasses).length +
    Object.keys(gtIds).length + Object.keys(gtVars).length + Object.keys(gtKf).length;
  if (totalGt < 2) return null;

  const alignedBindingObjs = (extMin.js_bindings || []).filter((b) => Object.prototype.hasOwnProperty.call(gtBindings, b.key)).slice(0, 95);
  const keepKeys = new Set(alignedBindingObjs.map((b) => b.key));
  const trimmedBindings = {};
  for (const [k, v] of Object.entries(gtBindings)) {
    if (keepKeys.has(k)) trimmedBindings[k] = v;
  }

  const uiPack = buildDisplayContextPack(extMin.normalized_html, row.ref_dom || null, '');
  const promptCssInv = {
    classes: filterMap(cssInv.classes, gtClasses),
    ids: filterMap(cssInv.ids, gtIds),
    css_vars: filterMap(cssInv.css_vars, gtVars),
    keyframes: filterMap(cssInv.keyframes, gtKf),
  };

  return {
    id: row.id,
    repo: row.repo || '',
    genre: row.genre || 'webpage',
    mode: row.mode || row.category || 'webpage',
    source_file: row.source_file || '',
    deobfuscated_scripts: prep.deobfuscated_scripts || 0,
    normalized_html: extMin.normalized_html,
    ui_context: uiPack,
    js_bindings: alignedBindingObjs,
    prompt_css_inv: promptCssInv,
    gt_bindings: trimmedBindings,
    gt_classes: gtClasses,
    gt_ids: gtIds,
    gt_vars: gtVars,
    gt_kf: gtKf,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let inPath = null;
  let outPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input') inPath = args[++i];
    else if (args[i] === '--output') outPath = args[++i];
  }
  const lines = fs.readFileSync(inPath, 'utf8').split('\n').filter((l) => l.trim());
  const out = fs.createWriteStream(outPath, { encoding: 'utf8' });
  let emitted = 0;
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      const res = await processPage(row);
      if (res) {
        out.write(JSON.stringify(res) + '\n');
        emitted++;
      }
    } catch {}
  }
  out.end();
  await new Promise((r) => out.on('finish', r));
  process.stdout.write(JSON.stringify({ ok: true, jobs: lines.length, emitted }) + '\n');
}

main().catch((e) => { console.error(e); process.exit(1); });
