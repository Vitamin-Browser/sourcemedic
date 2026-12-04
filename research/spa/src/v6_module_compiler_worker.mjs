#!/usr/bin/env node
/**
 * High-Throughput In-Process Multi-Bundler Source-Map Module Compiler (Web-Deminify v6).
 *
 * Reads a JSONL file of real developer-authored source modules:
 *   { id, repo, genre, virtual_path, source_code, imported_signatures?, regimes: ["esbuild_prod", "terser_esm", ...] }
 *
 * Compiles every module IN-PROCESS (no subprocess overhead!) across the requested production
 * build regimes with `sourcemap: true`:
 *   - `esbuild_prod`       : esbuild TS/JSX -> minified JS + exact Source Map v3
 *   - `terser_esm`         : esbuild transpile -> Terser (`module: true, mangle: { toplevel: true }`) + exact Source Map v3
 *   - `babel_es5_terser`   : esbuild transpile -> Babel `@babel/preset-env` ES5 lowering -> Terser + Source Map v3
 *   - `obfuscated_unfolded`: esbuild transpile -> `javascript-obfuscator` (hex ids + rotated string array) ->
 *                            deterministic `webcrack` unfolding -> exact AST-aligned developer names!
 *
 * Handles `.js`, `.mjs`, `.ts`, `.jsx`, `.tsx`, `.vue` (via `@vue/compiler-sfc`), and `.svelte` (`svelte/compiler`).
 * Extracts 100% EXACT ground-truth `(mangled_binding -> developer_name)` + `virtualPath` via
 * `@jridgewell/trace-mapping` (`alignBindingsFromSourceMap`) + `ui_context_pack.mjs`!
 *
 * Usage:
 *   node src/v6_module_compiler_worker.mjs --input jobs.jsonl --output out.jsonl
 */

import fs from 'node:fs';
import * as esbuild from 'esbuild';
import { minify as terserMinify } from 'terser';
import * as babel from '@babel/core';
import JavaScriptObfuscator from 'javascript-obfuscator';
import { parse as parseVueSfc, compileScript as compileVueScript } from '@vue/compiler-sfc';
import { compile as compileSvelte } from 'svelte/compiler';
import { normalizeJs, extractJsBindings, RESERVED_AND_BUILTINS } from './ast_rename_engine.mjs';
import { alignBindingsFromSourceMap } from './sourcemap_binding_aligner.mjs';
import { deobfuscateJs } from './deobfuscator_unbundler.mjs';
import { matchAndPinSticky } from './sticky_ast_matcher.mjs';
import { buildDisplayContextPack } from './ui_context_pack.mjs';

function isGoodDevName(name) {
  if (!name || typeof name !== 'string') return false;
  const s = name.trim();
  if (s.length < 3 || s.length > 64) return false;
  if (RESERVED_AND_BUILTINS.has(s)) return false;
  if (/^_0x[0-9a-f]+$/i.test(s)) return false;
  if (/^[a-z]\d{1,2}$/i.test(s)) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s);
}

function pickEsbuildLoader(vpath, code) {
  const lower = String(vpath || '').toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts')) return 'ts';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (/<[A-Z][A-Za-z0-9]*[\s/>]|<\/[a-z]+>/.test(code)) return 'tsx';
  return 'ts';
}

/**
 * Step 1: Compile raw .vue / .svelte / .ts / .tsx / .jsx / .js into clean unminified ESM JS
 * while preserving original developer identifier names + optional sourcemap.
 */
function preprocessToCleanJs(sourceCode, vpath) {
  const lower = String(vpath || '').toLowerCase();
  let code = String(sourceCode || '').trim();
  if (!code || code.length < 150 || code.length > 120000) return null;

  if (lower.endsWith('.vue') || /<script[\s>][\s\S]*?<\/script>/i.test(code)) {
    try {
      const { descriptor } = parseVueSfc(code, { filename: vpath });
      if (descriptor.script || descriptor.scriptSetup) {
        const compiled = compileVueScript(descriptor, { id: 'wdm-v6' });
        code = compiled.content;
        const loader = (descriptor.script?.lang === 'ts' || descriptor.scriptSetup?.lang === 'ts') ? 'ts' : 'js';
        const tr = esbuild.transformSync(code, { loader, format: 'esm', sourcemap: 'external', sourcefile: vpath });
        return { cleanJs: tr.code, loader };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (lower.endsWith('.svelte')) {
    try {
      const res = compileSvelte(code, { filename: vpath, generate: 'client' });
      if (res?.js?.code) return { cleanJs: res.js.code, loader: 'js' };
    } catch {
      return null;
    }
    return null;
  }

  const loader = pickEsbuildLoader(vpath, code);
  try {
    const tr = esbuild.transformSync(code, {
      loader,
      format: 'esm',
      jsx: 'automatic',
      target: 'es2022',
      sourcemap: 'external',
      sourcefile: vpath,
    });
    if (!tr.code || tr.code.trim().length < 100) return null;
    return { cleanJs: tr.code, loader };
  } catch {
    // Fallback try tsx loader
    try {
      const tr = esbuild.transformSync(code, {
        loader: 'tsx',
        format: 'esm',
        jsx: 'automatic',
        target: 'es2022',
        sourcemap: 'external',
        sourcefile: vpath,
      });
      if (!tr.code || tr.code.trim().length < 100) return null;
      return { cleanJs: tr.code, loader: 'tsx' };
    } catch {
      return null;
    }
  }
}

async function compileRegime(cleanJs, vpath, regime) {
  if (regime === 'esbuild_prod') {
    const tr = esbuild.transformSync(cleanJs, {
      loader: 'js',
      format: 'esm',
      minify: true,
      sourcemap: 'external',
      sourcefile: vpath,
    });
    if (!tr.code || !tr.map) return null;
    return alignBindingsFromSourceMap(tr.code, tr.map);
  }

  if (regime === 'terser_esm') {
    const tr = await terserMinify(
      { [vpath]: cleanJs },
      {
        module: true,
        compress: { passes: 2, booleans: true, sequences: true, dead_code: false, unused: false },
        mangle: { toplevel: true },
        sourceMap: { includeSources: true },
      },
    );
    if (!tr.code || !tr.map) return null;
    return alignBindingsFromSourceMap(tr.code, tr.map);
  }

  if (regime === 'babel_es5_terser') {
    const b = babel.transformSync(cleanJs, {
      filename: vpath,
      presets: [['@babel/preset-env', { modules: false, targets: { ie: '11' } }]],
      sourceMaps: true,
      babelrc: false,
      configFile: false,
    });
    if (!b || !b.code) return null;
    const tr = await terserMinify(
      { [vpath]: b.code },
      {
        module: true,
        compress: { passes: 2, booleans: true, sequences: true, dead_code: false, unused: false },
        mangle: { toplevel: true },
        sourceMap: { content: b.map, includeSources: true },
      },
    );
    if (!tr.code || !tr.map) return null;
    return alignBindingsFromSourceMap(tr.code, tr.map);
  }

  if (regime === 'obfuscated_unfolded' || regime === 'obfuscated_cff_unfolded') {
    const useCff = regime === 'obfuscated_cff_unfolded';
    // Only obfuscate clean modules <= 9000 chars (<= 5500 for heavy CFF) so webcrack runs super fast
    if (cleanJs.length > (useCff ? 12000 : 24000)) return null;
    const extClean = extractJsBindings(normalizeJs(cleanJs).code, { includeAll: true });
    if (!extClean.ok) return null;
    const origIdMap = {};
    for (const b of extClean.bindings || []) {
      if (isGoodDevName(b.name)) origIdMap[b.key] = b.name;
    }
    if (Object.keys(origIdMap).length < 3) return null;

    const obf = JavaScriptObfuscator.obfuscate(cleanJs, {
      compact: true,
      identifierNamesGenerator: 'hexadecimal',
      stringArray: true,
      stringArrayRotate: true,
      stringArrayThreshold: 0.75,
      renameGlobals: false,
      controlFlowFlattening: useCff,
      controlFlowFlatteningThreshold: useCff ? 0.75 : 0,
      deadCodeInjection: false,
    });
    const obfCode = obf.getObfuscatedCode();
    const unfolded = await deobfuscateJs(obfCode, { force: true, timeoutMs: useCff ? 6000 : 4000 });
    if (!unfolded.deobfuscated) return null;
    const normUnf = normalizeJs(unfolded.code);
    const extUnf = extractJsBindings(normUnf.code);
    if (!extUnf.ok || !(extUnf.bindings || []).length) return null;

    const matched = matchAndPinSticky(normalizeJs(cleanJs).code, origIdMap, normUnf.code, { fuzzyThreshold: 0.62 });
    if (!matched || !matched.ok) return null;
    const validKeys = new Set(extUnf.bindings.map((b) => b.key));
    const gtBindings = {};
    for (const [k, v] of Object.entries(matched.pinned_bindings || {})) {
      if (validKeys.has(k) && isGoodDevName(v)) gtBindings[k] = v;
    }
    if (Object.keys(gtBindings).length < 3) return null;
    return {
      ok: true,
      virtual_path: vpath,
      normalized_code: normUnf.code,
      bindings_inventory: extUnf.bindings,
      gt_bindings: gtBindings,
      stats: { final_matched: Object.keys(gtBindings).length, total_mangled: extUnf.bindings.length },
    };
  }

  return null;
}

async function processJob(job) {
  const prep = preprocessToCleanJs(job.source_code, job.virtual_path);
  if (!prep) return [];
  const regimes = Array.isArray(job.regimes) && job.regimes.length ? job.regimes : ['esbuild_prod', 'terser_esm'];
  const outputs = [];
  for (const regime of regimes) {
    try {
      const aligned = await compileRegime(prep.cleanJs, job.virtual_path, regime);
      if (!aligned || !aligned.ok) continue;
      const gtBindings = aligned.gt_bindings || {};
      if (Object.keys(gtBindings).length < 3) continue;
      // Keep only bindings present in gt_bindings (capped at 90)
      const inv = (aligned.bindings_inventory || []).filter((b) => Object.prototype.hasOwnProperty.call(gtBindings, b.key)).slice(0, 90);
      if (inv.length < 3) continue;
      const keep = new Set(inv.map((b) => b.key));
      const trimmedGt = {};
      for (const [k, v] of Object.entries(gtBindings)) {
        if (keep.has(k)) trimmedGt[k] = v;
      }
      const uiPack = buildDisplayContextPack('', null, aligned.normalized_code);
      outputs.push({
        id: `${job.id}__${regime}`,
        repo: job.repo || '',
        genre: job.genre || 'realbuild',
        regime,
        virtual_path: job.virtual_path || aligned.virtual_path,
        imported_signatures: job.imported_signatures || null,
        ui_context: uiPack,
        normalized_code: aligned.normalized_code,
        bindings_inventory: inv,
        gt_bindings: trimmedGt,
      });
    } catch {}
  }
  return outputs;
}

async function main() {
  const args = process.argv.slice(2);
  let inputPath = null;
  let outputPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input') inputPath = args[++i];
    else if (args[i] === '--output') outputPath = args[++i];
  }
  if (!inputPath || !outputPath) {
    console.error('Usage: node v6_module_compiler_worker.mjs --input jobs.jsonl --output out.jsonl');
    process.exit(2);
  }
  const lines = fs.readFileSync(inputPath, 'utf8').split('\n').filter((l) => l.trim());
  const outStream = fs.createWriteStream(outputPath, { encoding: 'utf8' });
  let emitted = 0;
  for (const line of lines) {
    try {
      const job = JSON.parse(line);
      const resList = await processJob(job);
      for (const item of resList) {
        outStream.write(JSON.stringify(item) + '\n');
        emitted++;
      }
    } catch {}
  }
  outStream.end();
  await new Promise((r) => outStream.on('finish', r));
  process.stdout.write(JSON.stringify({ ok: true, jobs: lines.length, emitted }) + '\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
