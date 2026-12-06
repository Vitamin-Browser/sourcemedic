#!/usr/bin/env node
/**
 * Deterministic De-Obfuscator & Multi-Bundler Unbundler (Web-Deminify v6).
 *
 * Stage 0 + Stage 1 of the Synthetic Source-Map v6 architecture:
 *   1. Deterministic De-Obfuscation (via `webcrack`):
 *      Detects javascript-obfuscator / rotated string-array decoders / control-flow flattening
 *      and unfolds them deterministically into clean, AST-parseable JS exposing all real strings
 *      and property accesses (obj["foo"] -> obj.foo) BEFORE semantic naming.
 *   2. Deterministic Multi-Bundler Unbundling into a Topological Module DAG:
 *      - Strategy A: `webcrack` bundle unpacker (Webpack 4/5 + Browserify + JSONP chunks)
 *      - Strategy B: Custom Babel AST Webpack 5 object-method & arrow module-map unpacker
 *        (handles `var m = { 118(e, t, r) { ... }, 245: (e, t, r) => { ... } }` + `r(245)` edges)
 *      - Strategy C: esbuild `__commonJS` / `__esm` lazy-wrapper unpacker
 *      - Strategy D: Rollup / Vite / flat-bundle logical module partitioner (clusters top-level
 *        declarations by mutual call/reference graph into discrete modules with explicit import/export edges)
 *   3. Topological Sorting (Kahn's algorithm, leaves-first):
 *      Leaf utility/store modules are ordered FIRST so their clean renamed exports feed as
 *      `1-hop_imported_signatures` into parent UI components!
 *
 * CLI (JSON over stdin -> JSON over stdout):
 *   node src/deobfuscator_unbundler.mjs --mode deobfuscate   ({ code })
 *   node src/deobfuscator_unbundler.mjs --mode unbundle      ({ code, max_module_chars?, min_split_chars? })
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import { webcrack } from 'webcrack';
import beautify from 'js-beautify';
import fs from 'node:fs';
import { runIsolated } from './isolated_execution.mjs';
import { protectedRenameBindings } from './rename_hazards.mjs';
import { segmentObfuscatedOrFlatBundle } from './obfuscated_segmenter.mjs';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'optionalChaining',
    'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy',
  ],
};

function parseSafe(code) {
  return parser.parse(code, PARSE_OPTS);
}

/**
 * Fast heuristic detector for javascript-obfuscator / string-array / control-flow-flattening obfuscation.
 */
export function detectObfuscation(code) {
  if (!code || code.length < 200) return false;
  const hexIds = code.match(/_0x[0-9a-f]{4,}/gi) || [];
  if (hexIds.length >= 6) return true;
  if (/\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\.split\(['"]\|['"]\)\s*;\s*(?:while|for)\s*\(/i.test(code)) return true;
  if (/parseInt\([^)]+\)\s*\/\s*0x[0-9a-f]+/i.test(code)) return true;
  return false;
}

/**
 * Deterministic de-obfuscation via `webcrack` with strict AST parse verification.
 * Returns { ok, code, deobfuscated, orig_len, out_len }.
 */
export async function deobfuscateJs(code, { force = false, timeoutMs = 8000, withMap = false, sourceFileName = 'input.js' } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, deobfuscated: false, orig_len: 0, out_len: 0 };
  if (!force && !detectObfuscation(src)) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }
  try {
    if (protectedRenameBindings(parseSafe(src)).sourceSensitive) return { ok: true, code: src, deobfuscated: false, preserved_source_reflection: true };
  } catch { /* Invalid code is handled by the normal parse/extraction error path. */ }
  try {
    const res = runIsolated('webcrack', { code: src, options: {
      jsx: false, unpack: false, deobfuscate: true, unminify: true, mangle: false,
    }, withMap, sourceFileName }, { timeoutMs });
    const out = String(res?.code || '').trim();
    if (!out || out.length < Math.min(40, src.length * 0.1)) {
      return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
    }
    // Verify AST validity before accepting!
    parseSafe(out);
    return {
      ok: true,
      code: out,
      // Deobfuscated code (generated) -> input (source), when requested.
      map: withMap && res?.map && String(res.code) === out ? { ...res.map, file: undefined } : null,
      deobfuscated: true,
      orig_len: src.length,
      out_len: out.length,
    };
  } catch (err) {
    return {
      ok: true,
      code: src,
      deobfuscated: false,
      error: String(err?.message || err).slice(0, 120),
      orig_len: src.length,
      out_len: src.length,
    };
  }
}

/**
 * Extract top-level declared & exported names and free referenced names from a JS snippet.
 */
function analyzeModuleInterface(code) {
  const exports = new Set();
  const imports = new Set();
  const strings = new Set();
  try {
    const ast = parseSafe(code);
    for (const stmt of ast.program.body) {
      if (t.isExportNamedDeclaration(stmt)) {
        if (stmt.declaration) {
          if (t.isFunctionDeclaration(stmt.declaration) && stmt.declaration.id) exports.add(stmt.declaration.id.name);
          else if (t.isClassDeclaration(stmt.declaration) && stmt.declaration.id) exports.add(stmt.declaration.id.name);
          else if (t.isVariableDeclaration(stmt.declaration)) {
            for (const d of stmt.declaration.declarations) {
              if (t.isIdentifier(d.id)) exports.add(d.id.name);
            }
          }
        }
        for (const sp of stmt.specifiers || []) {
          if (t.isIdentifier(sp.exported)) exports.add(sp.exported.name);
        }
      } else if (t.isExportDefaultDeclaration(stmt)) {
        exports.add('default');
        if (stmt.declaration && stmt.declaration.id && t.isIdentifier(stmt.declaration.id)) {
          exports.add(stmt.declaration.id.name);
        }
      } else if (t.isImportDeclaration(stmt)) {
        for (const sp of stmt.specifiers || []) {
          if (t.isIdentifier(sp.local)) imports.add(sp.local.name);
        }
      } else if (t.isFunctionDeclaration(stmt) && stmt.id) {
        exports.add(stmt.id.name);
      } else if (t.isClassDeclaration(stmt) && stmt.id) {
        exports.add(stmt.id.name);
      } else if (t.isVariableDeclaration(stmt)) {
        for (const d of stmt.declaration ? [] : stmt.declarations) {
          if (t.isIdentifier(d.id)) exports.add(d.id.name);
        }
      }
    }
    traverse(ast, {
      StringLiteral(p) {
        const v = p.node.value;
        if (v && v.length >= 3 && v.length <= 48 && /[A-Za-z]/.test(v) && strings.size < 25) {
          strings.add(v);
        }
      },
    });
  } catch {}
  return {
    exports: [...exports].slice(0, 30),
    imports: [...imports].slice(0, 30),
    sample_strings: [...strings].slice(0, 15),
  };
}

/**
 * Topological sort (Kahn's algorithm) ordering leaf dependencies FIRST so their semantic names
 * propagate bottom-up to parent UI components. Breaks cycles cleanly by minimum remaining in-degree.
 */
function topoSortModules(modules) {
  const byId = new Map(modules.map((m) => [String(m.id), m]));
  const inDeg = new Map();
  const revAdj = new Map(); // dep -> [dependents]
  for (const m of modules) {
    const id = String(m.id);
    inDeg.set(id, 0);
    revAdj.set(id, []);
  }
  for (const m of modules) {
    const id = String(m.id);
    const validDeps = [...new Set((m.deps || []).map(String).filter((d) => d !== id && byId.has(d)))];
    m.deps = validDeps;
    inDeg.set(id, validDeps.length);
    for (const d of validDeps) {
      revAdj.get(d).push(id);
    }
  }

  const ordered = [];
  const visited = new Set();
  const queue = [];
  for (const [id, deg] of inDeg.entries()) {
    if (deg === 0) queue.push(id);
  }
  // Stable order: smaller leaf modules first
  queue.sort((a, b) => (byId.get(a).code.length - byId.get(b).code.length) || a.localeCompare(b));

  while (ordered.length < modules.length) {
    if (queue.length === 0) {
      // Break cycle: pick unvisited node with lowest remaining inDeg
      let bestId = null;
      let bestDeg = Infinity;
      for (const [id, deg] of inDeg.entries()) {
        if (!visited.has(id) && deg < bestDeg) {
          bestDeg = deg;
          bestId = id;
        }
      }
      if (!bestId) break;
      queue.push(bestId);
    }
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    ordered.push(byId.get(cur));
    for (const parent of revAdj.get(cur) || []) {
      if (visited.has(parent)) continue;
      const nd = Math.max(0, (inDeg.get(parent) || 0) - 1);
      inDeg.set(parent, nd);
      if (nd === 0) queue.push(parent);
    }
  }
  return ordered;
}

/**
 * Strategy B: Custom Babel AST Webpack 4/5 module-map extractor.
 * Detects `var e = { 118(e, t, r) { ... }, 245: (e, t, r) => { ... } }` or `webpackChunk*.push([[...], { ... }])`
 * and extracts every module + its `__webpack_require__(depId)` edges!
 */
function extractWebpackModulesAst(code) {
  let ast;
  try {
    ast = parseSafe(code);
  } catch {
    return null;
  }

  const rawModules = new Map(); // id -> { node, reqParamName, code }

  function isModuleFn(node) {
    if (!node) return false;
    if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node) || t.isObjectMethod(node)) {
      return (node.params || []).length <= 3;
    }
    return false;
  }

  function inspectObjectExpr(objNode) {
    if (!t.isObjectExpression(objNode) || objNode.properties.length < 2) return;
    let fnCount = 0;
    let totalCount = 0;
    let wpKeyCount = 0;
    for (const prop of objNode.properties) {
      if (t.isObjectMethod(prop) || t.isObjectProperty(prop)) {
        totalCount++;
        const fn = t.isObjectMethod(prop) ? prop : prop.value;
        if (isModuleFn(fn)) {
          fnCount++;
          // Real Webpack module maps use numeric IDs (118, 245) or module path strings ("./src/foo.js")
          if (
            t.isNumericLiteral(prop.key) ||
            (t.isStringLiteral(prop.key) && (prop.key.value.includes('/') || prop.key.value.endsWith('.js') || /^\d+$/.test(prop.key.value)))
          ) {
            wpKeyCount++;
          }
        }
      }
    }
    // Strict guard against false positives on ordinary object literals with methods!
    if (fnCount < 2 || fnCount / Math.max(1, totalCount) < 0.75) return;
    if (wpKeyCount / Math.max(1, fnCount) < 0.6) return;

    for (const prop of objNode.properties) {
      let modId = null;
      if (t.isNumericLiteral(prop.key)) modId = String(prop.key.value);
      else if (t.isStringLiteral(prop.key)) modId = prop.key.value;
      else if (t.isIdentifier(prop.key) && !prop.computed) modId = prop.key.name;
      if (!modId) continue;

      const fnNode = t.isObjectMethod(prop) ? prop : prop.value;
      if (!isModuleFn(fnNode)) continue;

      const moduleParam = (fnNode.params && fnNode.params[0] && t.isIdentifier(fnNode.params[0]))
        ? fnNode.params[0].name
        : 'module';
      const exportsParam = (fnNode.params && fnNode.params[1] && t.isIdentifier(fnNode.params[1]))
        ? fnNode.params[1].name
        : 'exports';
      const reqParam = (fnNode.params && fnNode.params[2] && t.isIdentifier(fnNode.params[2]))
        ? fnNode.params[2].name
        : '__webpack_require__';

      // Extract body as standalone JS module code
      let bodyCode = '';
      if (t.isBlockStatement(fnNode.body)) {
        const prog = t.program(fnNode.body.body);
        bodyCode = generate(prog, { comments: true, compact: false }).code;
      } else {
        bodyCode = generate(t.program([t.expressionStatement(fnNode.body)]), { comments: true, compact: false }).code;
      }
      bodyCode = beautify.js(bodyCode, { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 });
      if (bodyCode.trim().length < 20) continue;

      // Collect require(depId) calls
      const deps = new Set();
      try {
        const mAst = parseSafe(bodyCode);
        traverse(mAst, {
          CallExpression(cp) {
            if (t.isIdentifier(cp.node.callee, { name: reqParam }) && cp.node.arguments.length >= 1) {
              const arg0 = cp.node.arguments[0];
              if (t.isNumericLiteral(arg0)) deps.add(String(arg0.value));
              else if (t.isStringLiteral(arg0)) deps.add(arg0.value);
            }
          },
        });
      } catch {}

      if (!rawModules.has(modId)) {
        rawModules.set(modId, {
          id: modId,
          kind: 'webpack_module',
          module_param: moduleParam,
          exports_param: exportsParam,
          req_param: reqParam,
          code: bodyCode,
          deps: [...deps],
        });
      }
    }
  }

  traverse(ast, {
    ObjectExpression(p) {
      inspectObjectExpr(p.node);
    },
  });

  if (rawModules.size < 2) return null;
  // Byte-coverage guard: extracted Webpack modules must cover a real share of the bundle
  // (>= 25% for small bundles with fixed runtime boilerplate, >= 45% for larger bundles)
  const totalExtractedChars = [...rawModules.values()].reduce((acc, m) => acc + m.code.length, 0);
  const minCov = code.length < 4000 ? 0.22 : 0.45;
  if (totalExtractedChars < code.length * minCov) return null;

  const list = [...rawModules.values()].map((m) => ({
    ...m,
    ...analyzeModuleInterface(m.code),
  }));
  return {
    bundler: 'webpack5_ast',
    modules: topoSortModules(list),
  };
}

/**
 * Strategy C: esbuild `__commonJS` / `__esm` lazy-wrapper extractor.
 */
function extractEsbuildWrappers(code) {
  let ast;
  try {
    ast = parseSafe(code);
  } catch {
    return null;
  }

  const wrappers = [];
  const varToModId = new Map();

  for (const stmt of ast.program.body) {
    if (!t.isVariableDeclaration(stmt)) continue;
    for (const decl of stmt.declarations) {
      if (!t.isIdentifier(decl.id) || !t.isCallExpression(decl.init)) continue;
      const callee = decl.init.callee;
      const arg0 = decl.init.arguments[0];
      if (!t.isIdentifier(callee)) continue;
      // esbuild pattern: var require_foo = __commonJS({ "src/foo.js"(exports, module) { ... } })
      // or var init_foo = __esm({ "src/foo.js"() { ... } })
      if (t.isObjectExpression(arg0) && arg0.properties.length === 1) {
        const prop = arg0.properties[0];
        const keyStr = t.isStringLiteral(prop.key) ? prop.key.value : (t.isIdentifier(prop.key) ? prop.key.name : null);
        const fn = t.isObjectMethod(prop) ? prop : prop.value;
        if (!keyStr || (!t.isObjectMethod(fn) && !t.isFunctionExpression(fn) && !t.isArrowFunctionExpression(fn))) continue;
        const bodyStmts = t.isBlockStatement(fn.body) ? fn.body.body : [t.expressionStatement(fn.body)];
        const bodyCode = beautify.js(generate(t.program(bodyStmts), { comments: true, compact: false }).code, { indent_size: 2 });
        if (bodyCode.trim().length < 20) continue;
        const id = keyStr;
        varToModId.set(decl.id.name, id);
        wrappers.push({ id, var_name: decl.id.name, kind: 'esbuild_wrapper', code: bodyCode, deps: [] });
      }
    }
  }

  if (wrappers.length < 2) return null;

  // Resolve inter-wrapper call dependencies
  for (const w of wrappers) {
    const deps = new Set();
    try {
      const mAst = parseSafe(w.code);
      traverse(mAst, {
        Identifier(p) {
          const target = varToModId.get(p.node.name);
          if (target && target !== w.id) deps.add(target);
        },
      });
    } catch {}
    w.deps = [...deps];
    Object.assign(w, analyzeModuleInterface(w.code));
  }

  return {
    bundler: 'esbuild_wrappers',
    modules: topoSortModules(wrappers),
  };
}

/**
 * Annotate unpacked modules (Webpack, esbuild, webcrack) with compact skeletons and top-3
 * strongly-coupled neighbor summaries (`coupled_neighbors`) so every segment receives relevant
 * cross-segment context (shared exports, callees/callers, and sample strings) without blowing 65K!
 */
function attachCoupledNeighbors(modules) {
  if (!Array.isArray(modules) || modules.length < 2) return modules;
  const byId = new Map(modules.map((m) => [String(m.id), m]));
  for (const m of modules) {
    if (!m.skeleton) {
      const parts = [];
      if ((m.exports || []).length) parts.push(`exports:[${m.exports.slice(0, 8).join(', ')}]`);
      if ((m.sample_strings || []).length) parts.push(`strings:[${m.sample_strings.slice(0, 5).map((s) => JSON.stringify(s)).join(', ')}]`);
      m.skeleton = parts.join(' | ').slice(0, 380);
    }
  }
  const revDeps = new Map(modules.map((m) => [String(m.id), []]));
  for (const m of modules) {
    for (const d of m.deps || []) {
      if (revDeps.has(String(d))) revDeps.get(String(d)).push(String(m.id));
    }
  }
  for (const m of modules) {
    if (Array.isArray(m.coupled_neighbors) && m.coupled_neighbors.length) continue;
    const mid = String(m.id);
    const scored = [];
    const depSet = new Set((m.deps || []).map(String));
    const callerSet = new Set(revDeps.get(mid) || []);
    const myStrs = new Set(m.sample_strings || []);
    for (const other of modules) {
      const oid = String(other.id);
      if (oid === mid) continue;
      let score = 0;
      let dir = 'shared_domain';
      if (depSet.has(oid)) { score += 5.0; dir = 'depends_on'; }
      if (callerSet.has(oid)) { score += 4.0; dir = dir === 'depends_on' ? 'mutual' : 'depended_by'; }
      let strOv = 0;
      for (const s of other.sample_strings || []) if (myStrs.has(s)) strOv++;
      score += strOv * 1.5;
      if (score > 0) {
        scored.push({
          id: oid,
          affinity: Number(score.toFixed(1)),
          direction: dir,
          shared_symbols: (other.exports || []).slice(0, 8),
          skeleton: other.skeleton || '',
        });
      }
    }
    scored.sort((a, b) => b.affinity - a.affinity);
    m.coupled_neighbors = scored.slice(0, 3);
  }
  return modules;
}

/**
 * Strategy D: 4-Layer Hierarchical Segmenter for Flat / Rollup / Vite / Heavily Obfuscated Bundles.
 * Uses recursive IIFE/UMD peeling + declarator splitting + sandboxed pure-decoder glossary +
 * Tarjan SCC & affinity community clustering + Layer 4 oversized unit sub-slicing!
 */
function partitionFlatBundle(code, { maxModuleChars = 28000, minSplitChars = 32000 } = {}) {
  return segmentObfuscatedOrFlatBundle(code, { maxModuleChars, minSplitChars });
}

/**
 * Unified entry point: De-obfuscate + Unbundle into topologically sorted module DAG.
 */
export async function unbundleJs(code, { maxModuleChars = 28000, minSplitChars = 32000, forceDeobfuscate = false } = {}) {
  try {
    if (protectedRenameBindings(parseSafe(code)).sourceSensitive) return { ok: false, modules: [], error: 'source_reflection_prevents_unbundling' };
  } catch { /* Extraction will reject unparseable segments. */ }
  const deobf = await deobfuscateJs(code, { force: forceDeobfuscate });
  const workCode = deobf.code;

  // Strategy A: Try webcrack native Webpack/Browserify unpacker first
  try {
    const wc = await Promise.race([
      webcrack(workCode, { jsx: false, unpack: true, deobfuscate: false, unminify: true, mangle: false }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('wc_unpack_timeout')), 8000)),
    ]);
    if (wc?.bundle && wc.bundle.modules && wc.bundle.modules.size >= 2) {
      const mods = [];
      for (const [id, mod] of wc.bundle.modules.entries()) {
        const mCode = beautify.js(String(mod.code || ''), { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 });
        if (mCode.trim().length < 20) continue;
        // Infer deps from require(...) calls inside unpacked module
        const deps = new Set();
        for (const rm of mCode.matchAll(/\brequire\(\s*["']\.?\/?([^"']+)["']\s*\)/g)) {
          deps.add(rm[1].replace(/\.js$/, ''));
        }
        mods.push({
          id: String(id),
          kind: 'webcrack_module',
          code: mCode,
          deps: [...deps],
          ...analyzeModuleInterface(mCode),
        });
      }
      if (mods.length >= 2) {
        return {
          ok: true,
          deobfuscated: deobf.deobfuscated,
          bundler: `webcrack_${wc.bundle.type || 'webpack'}`,
          module_count: mods.length,
          modules: attachCoupledNeighbors(topoSortModules(mods)),
        };
      }
    }
  } catch {}

  // Strategy B: Custom Babel AST Webpack 5 object-method module map unpacker
  const wp = extractWebpackModulesAst(workCode);
  if (wp && wp.modules.length >= 2) {
    return {
      ok: true,
      deobfuscated: deobf.deobfuscated,
      bundler: wp.bundler,
      module_count: wp.modules.length,
      modules: attachCoupledNeighbors(wp.modules),
    };
  }

  // Strategy C: esbuild __commonJS / __esm wrapper unpacker
  const esb = extractEsbuildWrappers(workCode);
  if (esb && esb.modules.length >= 2) {
    return {
      ok: true,
      deobfuscated: deobf.deobfuscated,
      bundler: esb.bundler,
      module_count: esb.modules.length,
      modules: attachCoupledNeighbors(esb.modules),
    };
  }

  // Strategy D: 4-Layer Hierarchical Flat / Obfuscated Segmenter
  const flat = partitionFlatBundle(workCode, { maxModuleChars, minSplitChars });
  return {
    ok: true,
    deobfuscated: deobf.deobfuscated,
    bundler: flat.bundler,
    module_count: flat.modules.length,
    modules: flat.modules,
    global_decoder_glossary: flat.global_decoder_glossary || {},
    segmentation_stats: flat.segmentation_stats || {},
  };
}

// CLI entrypoint
if (process.argv[1] && process.argv[1].endsWith('deobfuscator_unbundler.mjs')) {
  const args = process.argv.slice(2);
  let mode = 'unbundle';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode' && args[i + 1]) mode = args[++i];
  }
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  (async () => {
    let out;
    if (mode === 'deobfuscate') {
      out = await deobfuscateJs(req.code || '', { force: Boolean(req.force) });
    } else {
      out = await unbundleJs(req.code || '', {
        maxModuleChars: req.max_module_chars || 10000,
        minSplitChars: req.min_split_chars || 11000,
        forceDeobfuscate: Boolean(req.force_deobfuscate),
      });
    }
    process.stdout.write(JSON.stringify(out));
  })().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    process.exit(1);
  });
}
