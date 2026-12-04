#!/usr/bin/env node
/**
 * End-to-End Unbundle -> Rename -> Virtual `src/` ESM Repo -> `esbuild` Rebundle -> Live Chrome CDP Parity Test!
 *
 * Takes a real compiled Webpack 5 multi-file SPA bundle, unbundles it into discrete virtual modules,
 * applies scope-safe AST renames, rewrites Webpack `r(depId)` calls to ESM imports, rebundles back
 * via `esbuild`, injects the rebundled JS into the HTML shell, and verifies in live headless Chrome CDP:
 *   - 0 runtime errors & 0 post-click interact errors
 *   - Identical rendered DOM text & element count
 *   - Identical visual screenshot!
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { unbundleJs } from '../src/deobfuscator_unbundler.mjs';
import { extractJsBindings, applyJsManifest, normalizeJs } from '../src/ast_rename_engine.mjs';
import { writeAndRebundleVirtualRepo } from '../src/rebundle_verifier.mjs';

// 1. Build a realistic 3-module Webpack 5 interactive counter + price-cart SPA bundle!
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm_rebundle_e2e_'));
try {
  // Multi-module Webpack 5 bundle with 3 numbered modules (101 -> 202 -> 303) rendering interactive DOM
  const wpBundle = `(() => {
    "use strict";
    var e = {
      101(e, t, r) {
        r.d(t, { f: () => a });
        function a(n) { return "$" + Number(n).toFixed(2); }
      },
      202(e, t, r) {
        r.d(t, { c: () => o });
        var n = r(101);
        function o(i) {
          var s = i.reduce((a, b) => a + b.price, 0);
          return (0, n.f)(s);
        }
      },
      303(e, t, r) {
        var n = r(202);
        var u = [{ price: 12.5 }, { price: 7.5 }];
        var el = document.getElementById("total");
        var btn = document.getElementById("add");
        function d() { el.textContent = "Total: " + (0, n.c)(u); }
        btn.addEventListener("click", function() { u.push({ price: 5 }); d(); });
        d();
      }
    };
    var t = {};
    function r(n) {
      if (t[n]) return t[n].exports;
      var o = (t[n] = { exports: {} });
      e[n](o, o.exports, r);
      return o.exports;
    }
    r.d = (e, t) => { for (var n in t) if (r.o(t, n) && !r.o(e, n)) Object.defineProperty(e, n, { enumerable: !0, get: t[n] }); };
    r.o = (e, t) => Object.prototype.hasOwnProperty.call(e, t);
    r(303);
  })();`;

  const makeHtml = (js) => `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h1>Cart</h1><div id="total"></div><button id="add">Add $5</button><script>${js}</script></body></html>`;

  // 2. Unbundle into topological module DAG
  const ub = await unbundleJs(wpBundle);
  assert.equal(ub.ok, true);
  assert.equal(ub.bundler, 'webpack5_ast');
  assert.equal(ub.module_count, 3);
  console.log('[1/4] Unbundled Webpack 5 SPA into topological DAG:', ub.modules.map((m) => `${m.id}(deps:${m.deps.join(',')})`));

  // 3. Apply deterministic semantic renames per module
  const vpaths = { '101': 'src/utils/formatCurrency.js', '202': 'src/store/calcCartTotal.js', '303': 'src/components/CartApp.js' };
  const renamedMods = ub.modules.map((m) => {
    const norm = normalizeJs(m.code).code;
    const ext = extractJsBindings(norm);
    const map = {};
    ext.bindings.forEach((b, idx) => { map[b.key] = `cleanSym_${m.id}_${idx}`; });
    const app = applyJsManifest(norm, map, { virtualPath: vpaths[m.id] });
    assert.equal(app.ok, true);
    assert.equal(app.stats.syntax_verified, true);
    return { ...m, virtualPath: vpaths[m.id], code: app.code };
  });
  console.log('[2/4] Applied scope-safe AST renames across all 3 modules (0 errors)');

  // 4. Write virtual `src/` ESM repo (rewriting r(depId) -> import) and rebundle with esbuild!
  const repoDir = path.join(tmpRoot, 'virtual_repo');
  const reb = await writeAndRebundleVirtualRepo({
    bundler: ub.bundler,
    outDir: repoDir,
    modules: renamedMods,
    entryId: '303',
  });
  assert.equal(reb.ok, true, `Rebundle failed: ${reb.error}`);
  console.log('[3/4] Rewrote Webpack r(depId) -> ESM imports & rebundled cleanly via esbuild:', reb.written_files, `(${reb.rebundled_bytes} bytes)`);

  // 5. Verify BOTH original minified HTML AND unbundled->renamed->rebundled HTML in live Chrome CDP!
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const jobsPath = path.join(tmpRoot, 'jobs.jsonl');
  const outPath = path.join(tmpRoot, 'out.jsonl');
  const origPng = path.join(tmpRoot, 'orig.png');
  const rebPng = path.join(tmpRoot, 'rebundled.png');
  fs.writeFileSync(jobsPath, [
    JSON.stringify({ id: 'orig', html: makeHtml(wpBundle), out_png: origPng, width: 640, height: 480, interact: true }),
    JSON.stringify({ id: 'rebundled', html: makeHtml(reb.rebundled_code), out_png: rebPng, width: 640, height: 480, interact: true }),
  ].join('\n') + '\n');
  execFileSync('node', [path.join(repoRoot, 'src', 'chrome_cdp.mjs'), '--input', jobsPath, '--output', outPath, '--concurrency', '2']);
  const rows = Object.fromEntries(fs.readFileSync(outPath, 'utf8').trim().split('\n').map((l) => { const d = JSON.parse(l); return [d.id, d]; }));
  assert.deepEqual(rows.rebundled.errors, []);
  assert.deepEqual(rows.rebundled.interact_errors, []);
  assert.equal(rows.rebundled.text, rows.orig.text);
  assert.equal(rows.rebundled.post_text, rows.orig.post_text);
  assert.equal(rows.rebundled.el_count, rows.orig.el_count);
  assert.equal(rows.rebundled.png_ok, true);
  assert.equal(fs.readFileSync(rebPng).equals(fs.readFileSync(origPng)), true, 'Screenshots should match pixel-for-pixel');
  console.log(`[4/4] CHROME LIVE PARITY VERIFIED! initial="${rows.rebundled.text}" -> post-click="${rows.rebundled.post_text}" (el_count=${rows.rebundled.el_count}, pixel-identical PNG, 0 errors)`);
  console.log('END-TO-END UNBUNDLE -> RENAME -> ESM REWRITE -> REBUNDLE -> CHROME TEST PASSED!');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
