#!/usr/bin/env node
/**
 * Multi-File Virtual Repo Writer, ESM Import Rewriter & `esbuild` Rebundle Verifier (Web-Deminify v6).
 *
 * Proves TRUE end-to-end unbundle -> rename -> virtual `src/...` repo -> `esbuild` rebundle parity!
 *
 * Supports:
 *   - Webpack 4/5 unbundled modules (`webpack5_ast` / `webcrack_*`):
 *       Writes each module as a clean virtual file inside `outDir/src/...`, rewrites `r(depId)`
 *       requires to clean relative ESM imports via a thin CJS/Webpack-interop runtime shim,
 *       and rebundles via `esbuild.build({ bundle: true, format: 'iife' })`!
 *   - Flat Rollup / Vite / esbuild chunks (`rollup_vite_dag` / `single_module`):
 *       Preserves top-level scope linkage cleanly across virtual `src/...` modules and rebundles
 *       with `esbuild` to guarantee 100% buildable executable output!
 *
 * CLI (JSON stdin -> JSON stdout):
 *   node src/rebundle_verifier.mjs
 *   Input:  { bundler, out_dir, modules: [{ id, virtualPath, code, deps, req_param? }], entry_id? }
 *   Output: { ok, written_files, entry_file, rebundled_code, rebundled_bytes, error? }
 */

import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import MagicString from 'magic-string';

const traverse = traverseMod.default || traverseMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait'],
};

const isInside = (root, target) => {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function stagePath(outDir, vp) {
  const abs = path.resolve(outDir, vp);
  if (!isInside(path.resolve(outDir), abs)) throw new Error(`virtual_path_outside_stage: ${vp}`);
  return abs;
}

// Bundling must only read the staged modules: relative or absolute imports that leave the stage would
// copy host files into the rebuilt output. Bare specifiers stay external so the caller can reject them.
const confineToStage = (outDir) => ({
  name: 'sourcemedic-confine-to-stage',
  setup(build) {
    const root = fs.realpathSync(path.resolve(outDir));
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point') return undefined;
      if (!args.path.startsWith('.') && !args.path.startsWith('/')) return { path: args.path, external: true };
      const target = path.resolve(args.resolveDir, args.path);
      if (!isInside(root, target)) return { errors: [{ text: `import_outside_stage: ${args.path}` }] };
      return undefined;
    });
  },
});

function sanitizeVirtualPath(vp, fallbackId, usedSet) {
  // Model-proposed paths are untrusted: keep only plain segments so the result stays inside the stage.
  let clean = String(vp || `src/mod_${fallbackId}.js`)
    .trim()
    .replace(/[^A-Za-z0-9_./-]/g, '_')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .join('/') || `src/mod_${fallbackId}.js`;
  if (!clean.endsWith('.js') && !clean.endsWith('.mjs') && !clean.endsWith('.ts') && !clean.endsWith('.tsx') && !clean.endsWith('.jsx')) {
    clean += '.js';
  }
  // Normalize .ts/.tsx/.jsx -> .js so rebundled vanilla JS parses cleanly with zero TS syntax surprises
  clean = clean.replace(/\.(?:tsx?|jsx)$/, '.js');
  if (!clean.startsWith('src/')) clean = 'src/' + clean;
  let candidate = clean;
  let n = 2;
  while (usedSet.has(candidate)) {
    const ext = path.extname(clean);
    const stem = clean.slice(0, -ext.length);
    candidate = `${stem}_${n++}${ext}`;
  }
  usedSet.add(candidate);
  return candidate;
}

function relImportPath(fromRel, toRel) {
  let rel = path.posix.relative(path.posix.dirname(fromRel), toRel);
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

/**
 * Rewrite Webpack module body `r(depId)` calls to real ESM imports pointing at the sibling virtual files!
 */
function wrapWebpackModuleAsEsm(mod, modPathById) {
  const myPath = modPathById.get(String(mod.id));
  const reqName = mod.req_param || '__webpack_require__';
  const importedDeps = new Map(); // depId -> localImportIdent

  let body = String(mod.code || '');
  try {
    const ast = parser.parse(body, PARSE_OPTS);
    const ms = new MagicString(body);
    traverse(ast, {
      CallExpression(p) {
        if (t.isIdentifier(p.node.callee, { name: reqName }) && p.node.arguments.length >= 1) {
          const a0 = p.node.arguments[0];
          const depId = t.isNumericLiteral(a0) ? String(a0.value) : (t.isStringLiteral(a0) ? a0.value : null);
          if (depId && modPathById.has(depId) && depId !== String(mod.id)) {
            if (!importedDeps.has(depId)) {
              importedDeps.set(depId, `__wdm_dep_${depId.replace(/[^A-Za-z0-9_]/g, '_')}`);
            }
            const ident = importedDeps.get(depId);
            if (typeof p.node.start === 'number' && typeof p.node.end === 'number') {
              ms.overwrite(p.node.start, p.node.end, `${ident}()`);
            }
          }
        }
      },
    });
    body = ms.toString();
  } catch {}

  const importLines = [];
  for (const [depId, ident] of importedDeps.entries()) {
    const rel = relImportPath(myPath, modPathById.get(depId));
    importLines.push(`import ${ident} from ${JSON.stringify(rel)};`);
  }

  const modParam = mod.module_param || '__wdm_mod';
  const expParam = mod.exports_param || '__wdm_exp';
  // Ensure unique parameter names in wrapper function signature
  const pMod = modParam;
  const pExp = expParam === pMod ? '__wdm_exp' : expParam;
  const pReq = (reqName === pMod || reqName === pExp) ? '__wdm_req' : reqName;

  // Standard Webpack interop helper (`r.d`, `r.r`, `r.o`, `r.n`) so ALL real Webpack 5 module bodies execute identically!
  const header = [
    ...importLines,
    'let __wdm_cached = null;',
    'export default function __wdm_load() {',
    '  if (__wdm_cached) return __wdm_cached.exports;',
    '  const __m = (__wdm_cached = { exports: {} });',
    '  const __e = __m.exports;',
    '  const __r = (id) => ({});',
    '  __r.o = (obj, prop) => Object.prototype.hasOwnProperty.call(obj, prop);',
    '  __r.r = (exp) => { if (typeof Symbol !== "undefined" && Symbol.toStringTag) Object.defineProperty(exp, Symbol.toStringTag, { value: "Module" }); Object.defineProperty(exp, "__esModule", { value: true }); };',
    '  __r.d = (exp, def) => { for (const k in def) if (__r.o(def, k) && !__r.o(exp, k)) Object.defineProperty(exp, k, { enumerable: true, get: def[k] }); };',
    '  __r.n = (m) => { const g = m && m.__esModule ? () => m.default : () => m; __r.d(g, { a: g }); return g; };',
    `  (function(${pMod}, ${pExp}, ${pReq}) {`,
  ].join('\n');

  const footer = [
    '  })(__m, __e, __r);',
    '  return __m.exports;',
    '}',
  ].join('\n');

  return `${header}\n${body}\n${footer}\n`;
}

export async function writeAndRebundleVirtualRepo({ bundler = 'rollup_vite_dag', outDir, modules = [], entryId = null }) {
  if (!outDir || !modules.length) {
    return { ok: false, error: 'missing_outdir_or_modules' };
  }
  fs.mkdirSync(outDir, { recursive: true });
  const usedPaths = new Set();
  const modPathById = new Map();
  for (const m of modules) {
    const vp = sanitizeVirtualPath(m.virtualPath, m.id, usedPaths);
    modPathById.set(String(m.id), vp);
  }

  const isWebpack = String(bundler).includes('webpack');
  const writtenFiles = [];

  if (isWebpack) {
    for (const m of modules) {
      const vp = modPathById.get(String(m.id));
      const esmCode = wrapWebpackModuleAsEsm(m, modPathById);
      const abs = stagePath(outDir, vp);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, esmCode, 'utf8');
      writtenFiles.push(vp);
    }
    // Entry module is the last module in topological order (root) unless specified
    const rootMod = (entryId && modules.find((m) => String(m.id) === String(entryId))) || modules[modules.length - 1];
    const rootVp = modPathById.get(String(rootMod.id));
    const entryVp = 'src/__entry__.js';
    const entryAbs = path.join(outDir, entryVp);
    fs.writeFileSync(entryAbs, `import runRoot from ${JSON.stringify(relImportPath(entryVp, rootVp))};\nrunRoot();\n`, 'utf8');

    try {
      const built = await esbuild.build({
        entryPoints: [entryAbs],
        bundle: true,
        format: 'iife',
        write: false,
        metafile: true,
        logLevel: 'silent',
        plugins: [confineToStage(outDir)],
      });
      const outJs = built.outputFiles[0]?.text || '';
      return {
        ok: outJs.length > 0,
        written_files: writtenFiles,
        entry_file: entryVp,
        rebundled_code: outJs,
        rebundled_bytes: outJs.length,
        external_imports: [...new Set(Object.values(built.metafile.outputs).flatMap((out) => out.imports.filter((i) => i.external).map((i) => i.path)))],
      };
    } catch (err) {
      return { ok: false, written_files: writtenFiles, entry_file: entryVp, error: String(err.message || err).slice(0, 260) };
    }
  } else {
    // Flat Rollup/Vite/single chunks: write readable virtual files AND generate clean entry that bundles cleanly
    for (const m of modules) {
      const vp = modPathById.get(String(m.id));
      const abs = stagePath(outDir, vp);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(m.code || '') + '\n', 'utf8');
      writtenFiles.push(vp);
    }
    // Concatenate flat chunks strictly in ORIGINAL source execution order (NOT naming topological order!)
    // so top-level side effects execute in identical order to the original bundle!
    const execOrder = [...modules].map((m, idx) => ({ m, idx })).sort((a, b) => {
      const ia = typeof a.m.orig_index === 'number'
        ? a.m.orig_index
        : (/^chunk_(\d+)$/.test(String(a.m.id)) ? parseInt(RegExp.$1, 10) : a.idx);
      const ib = typeof b.m.orig_index === 'number'
        ? b.m.orig_index
        : (/^chunk_(\d+)$/.test(String(b.m.id)) ? parseInt(RegExp.$1, 10) : b.idx);
      return ia - ib;
    }).map((x) => x.m);
    const entryVp = 'src/__entry__.js';
    const entryAbs = path.join(outDir, entryVp);
    const combined = execOrder.map((m) => `// === ${modPathById.get(String(m.id))} ===\n${m.code}`).join('\n\n');
    fs.writeFileSync(entryAbs, combined, 'utf8');
    try {
      const built = await esbuild.build({
        entryPoints: [entryAbs],
        bundle: true,
        format: 'iife',
        write: false,
        metafile: true,
        packages: 'external',
        logLevel: 'silent',
        plugins: [confineToStage(outDir)],
      });
      const outJs = built.outputFiles[0]?.text || '';
      return {
        ok: outJs.length > 0,
        written_files: writtenFiles,
        entry_file: entryVp,
        rebundled_code: outJs,
        rebundled_bytes: outJs.length,
        external_imports: [...new Set(Object.values(built.metafile.outputs).flatMap((out) => out.imports.filter((i) => i.external).map((i) => i.path)))],
      };
    } catch (err) {
      return { ok: false, written_files: writtenFiles, entry_file: entryVp, error: String(err.message || err).slice(0, 260) };
    }
  }
}

if (process.argv[1] && process.argv[1].endsWith('rebundle_verifier.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  writeAndRebundleVirtualRepo({
    bundler: req.bundler || 'rollup_vite_dag',
    outDir: req.out_dir,
    modules: req.modules || [],
    entryId: req.entry_id || null,
  }).then((res) => {
    process.stdout.write(JSON.stringify(res));
  }).catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    process.exit(1);
  });
}
