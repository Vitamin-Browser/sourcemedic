#!/usr/bin/env node
/**
 * Persistent line-delimited JSON-RPC daemon: the service's Node side, kept warm by
 * `node_rpc_pool.py`. One request per line on stdin (`{"id", "method", "params"}`), one response
 * per line on stdout. Methods are the `case` labels of `handle` below.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { normalizeJs, unminifyJs } from '@vitamin-browser/js-ast';
import { protectedRenameBindings } from './rename_hazards.mjs';
import { deobfuscateJs, detectObfuscation } from './deobfuscator.mjs';
import { checkRuntimeParity } from '#runtime-parity';
import { matchUnits, priorResolver, shippedSpans, createResolver, serveLookup, serveFiles, makeEntry, fingerprint, FINGERPRINT_VERSION, nestedFunctions, adoptNames, fileKey } from './unit_fingerprint.mjs';
import { buildShippedMap, buildReadableMap, checkNativeMap, libraryModuleMap, buildDisplaySliceMap, lexJs } from './source_map_tools.mjs';
import { BundleContextEngine, detectWebpackRuntimeRole } from './bundle_explorer.mjs';
import { SharedSymbolTable } from './shared_symbol_table.mjs';
import { GlobalBeliefPropagator } from './global_propagator.mjs';
import {
  ARCHITECT_RESPONSE_SCHEMA,
  buildArchitectResponseSchema,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  applyArchitectPlan,
  applyPriorModulePlan,
  architectPlanCoverage,
  buildArchitectMessages,
  buildSubsystemArchitectMessages,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  parseArchitectJson,
  rebuildSkeletonModule,
  reindexAndRemapModuleGraph,
  sanitizeModulePath,
  validateArchitectPlan,
} from './module_architect.mjs';
import { liftDeterministic, identifyWebpack5Runtime, identifyCompilerHelper } from './deterministic_lifter.mjs';
import { rewriteReflectionForRecovery } from './reflection_rewriter.mjs';
import { verifyContributionRpc } from './contribution_verifier.mjs';
import { assessUnit, unitFeedback, applyScopedRenames, deduplicateDisjointNumericSuffixes, checkWholeFile, renameFileProperties, renameAppProperties, applyEdits, scriptGlobals, analyzeRenamableProperties, analyzeAppRenamableProperties, analyzeAppCrossFileGraph, applyAppGlobalRenames, hasMangledPropertySites, extractUnitIdentifiers, backfillTopBindingHints, applyUnitRenameManifest, elideLongLiterals } from './structural_rename.mjs';
import { parseJsFirst } from './js_canonicalizer.mjs';
import generateModule from '@babel/generator';
import { VISITOR_KEYS } from '@babel/types';
import remapping from '@jridgewell/remapping';

const babelGenerate = generateModule.default || generateModule;

function safeParseAst(code) {
  for (const sourceType of ['unambiguous', 'module', 'script']) {
    try {
      return parseJsFirst(String(code || ''), {
        sourceType,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        plugins: ['jsx', 'typescript'],
      });
    } catch { /* next */ }
  }
  return null;
}

function looksMinifiedBinding(name) {
  return typeof name === 'string' && (
    name.length <= 2
    || /^[A-Za-z_$][A-Za-z0-9_$]{0,2}_[0-9]+$/.test(name)
    || /^_0x[0-9a-f]{3,}$/i.test(name)
    || /^[$_][A-Za-z0-9]{0,2}\$?$/.test(name)
    || /^[a-z0-9_]+_0x[0-9a-f]{3,}$/i.test(name)
  );
}

function collectStatementBindingNames(node) {
  const names = new Set();
  const addPattern = (p) => {
    if (!p) return;
    if (p.type === 'Identifier') { names.add(p.name); return; }
    if (p.type === 'AssignmentPattern') { addPattern(p.left); return; }
    if (p.type === 'RestElement') { addPattern(p.argument); return; }
    if (p.type === 'ArrayPattern') { for (const el of p.elements || []) addPattern(el); return; }
    if (p.type === 'ObjectPattern') { for (const pr of p.properties || []) addPattern(pr.type === 'RestElement' ? pr.argument : pr.value); }
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'VariableDeclarator') addPattern(n.id);
    else if (n.type === 'CatchClause' && n.param) addPattern(n.param);
    else if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
      if (n.id?.type === 'Identifier') names.add(n.id.name);
    } else if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration') {
      if (n.id?.type === 'Identifier') names.add(n.id.name);
      for (const p of n.params || []) addPattern(p);
    }
    for (const k of VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(node);
  return names;
}

function setsOverlap(a, b) {
  if (!a || !b || !a.size || !b.size) return false;
  for (const x of b) if (a.has(x)) return true;
  return false;
}

function statementHasMinifiedBinding(node) {
  let found = false;
  const checkPattern = (p) => {
    if (!p || found) return;
    if (p.type === 'Identifier') { if (looksMinifiedBinding(p.name)) found = true; return; }
    if (p.type === 'AssignmentPattern') { checkPattern(p.left); return; }
    if (p.type === 'RestElement') { checkPattern(p.argument); return; }
    if (p.type === 'ArrayPattern') { for (const el of p.elements || []) checkPattern(el); return; }
    if (p.type === 'ObjectPattern') { for (const pr of p.properties || []) checkPattern(pr.type === 'RestElement' ? pr.argument : pr.value); }
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object' || found) return;
    if (n.type === 'VariableDeclarator') checkPattern(n.id);
    else if (n.type === 'CatchClause' && n.param) checkPattern(n.param);
    else if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration') {
      if (n.id && looksMinifiedBinding(n.id.name)) found = true;
      for (const p of n.params || []) checkPattern(p);
    }
    for (const k of VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(node);
  return found;
}

function isUninitializedDeclaratorInit(init) {
  if (!init) return true;
  if (init.type === 'NullLiteral') return true;
  if (init.type === 'Identifier' && init.name === 'undefined') return true;
  if (init.type === 'UnaryExpression' && init.operator === 'void') return true;
  return false;
}

function statementAssignsToSet(node, targetNames) {
  if (!node || !targetNames || !targetNames.size) return false;
  let found = false;
  const checkLhs = (p) => {
    if (!p || found) return;
    if (p.type === 'Identifier') { if (targetNames.has(p.name)) found = true; return; }
    if (p.type === 'AssignmentPattern') { checkLhs(p.left); return; }
    if (p.type === 'RestElement') { checkLhs(p.argument); return; }
    if (p.type === 'ArrayPattern') { for (const el of p.elements || []) checkLhs(el); return; }
    if (p.type === 'ObjectPattern') { for (const pr of p.properties || []) checkLhs(pr.type === 'RestElement' ? pr.argument : pr.value); }
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object' || found) return;
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'
        || n.type === 'ClassDeclaration' || n.type === 'ClassExpression') return;
    if (n.type === 'AssignmentExpression') checkLhs(n.left);
    for (const k of VISITOR_KEYS[n.type] || []) {
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(node);
  return found;
}

function unwrapIifeBody(stmt) {
  if (!stmt || stmt.type !== 'ExpressionStatement') return null;
  let expr = stmt.expression;
  while (expr && (expr.type === 'UnaryExpression' || expr.type === 'ParenthesizedExpression')) {
    expr = expr.argument ?? expr.expression;
  }
  if (expr?.type !== 'CallExpression') return null;
  let callee = expr.callee;
  if (callee?.type === 'MemberExpression' && !callee.computed && ['call', 'apply'].includes(callee.property?.name)) callee = callee.object;
  while (callee?.type === 'ParenthesizedExpression') callee = callee.expression;
  if ((callee?.type === 'FunctionExpression' || callee?.type === 'ArrowFunctionExpression') && callee.body?.type === 'BlockStatement') {
    return callee.body.body;
  }
  return null;
}

function collectWebpackFactoryBodies(stmt, outBodies) {
  const scanObj = (obj) => {
    if (!obj || obj.type !== 'ObjectExpression' || !obj.properties?.length) return false;
    let foundAny = false;
    for (const pr of obj.properties) {
      const isModKey = pr.key && (pr.key.type === 'NumericLiteral' || pr.key.type === 'StringLiteral');
      if (!isModKey) continue;
      if (pr.type === 'ObjectMethod' && pr.params?.length >= 2 && pr.body?.type === 'BlockStatement') {
        outBodies.push(pr.body.body);
        foundAny = true;
      } else if (pr.type === 'ObjectProperty' && (pr.value?.type === 'FunctionExpression' || pr.value?.type === 'ArrowFunctionExpression')
          && pr.value.params?.length >= 2 && pr.value.body?.type === 'BlockStatement') {
        outBodies.push(pr.value.body.body);
        foundAny = true;
      }
    }
    return foundAny;
  };
  if (stmt?.type === 'VariableDeclaration') {
    let any = false;
    for (const d of stmt.declarations || []) {
      if (d.init?.type === 'ObjectExpression' && scanObj(d.init)) any = true;
    }
    return any;
  }
  if (stmt?.type === 'ExpressionStatement') {
    const expr = stmt.expression;
    if (expr?.type === 'CallExpression' && expr.callee?.type === 'MemberExpression' && !expr.callee.computed
        && expr.callee.property?.name === 'push' && expr.arguments?.[0]?.type === 'ArrayExpression') {
      const els = expr.arguments[0].elements || [];
      if (els.length >= 2 && els[0]?.type === 'ArrayExpression' && els[1]?.type === 'ObjectExpression') {
        return scanObj(els[1]);
      }
    }
  }
  return false;
}

/**
 * Recover top-level non-function statements (e.g. inline `addEventListener("click", (e) => ...)`,
 * loops, setup expressions, Webpack 5 module factory statements, nested IIFE statements) that
 * `functionsOnly` left outside named-function units.
 * Groups adjacent qualifying statements within the same statement block into standalone parseable
 * chunks so `assessUnit()` and `prepareAssembly()` splice and verify them cleanly.
 */
function extractTopLevelUnits(liftedCode, clusteredSpans, { filename = 'app.js', maxUnitChars = 4800 } = {}) {
  const ast = safeParseAst(liftedCode);
  if (!ast || !Array.isArray(ast.program?.body)) return [];
  const covered = clusteredSpans.filter((s) => s && s.end > s.start).sort((a, b) => a.start - b.start);
  const overlapsCovered = (start, end) => covered.some((s) => start < s.end && end > s.start);
  const skipTypes = new Set(['ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration', 'EmptyStatement']);

  // Collect statement lists from top-level, unwrapped IIFEs (including nested IIFEs),
  // and Webpack 5 module factory tables (`var e = { 564(e,t,o){...} }`, `webpackChunk.push(...)`).
  const bodies = [];
  const expandBody = (stmts, depth = 0) => {
    if (!Array.isArray(stmts) || depth > 3) return;
    const direct = [];
    for (const stmt of stmts) {
      if (!stmt || stmt.start == null || stmt.end == null || skipTypes.has(stmt.type)) continue;
      const innerIife = unwrapIifeBody(stmt);
      if (innerIife) {
        expandBody(innerIife, depth + 1);
        continue;
      }
      const wpBodies = [];
      if (collectWebpackFactoryBodies(stmt, wpBodies)) {
        for (const wb of wpBodies) expandBody(wb, depth + 1);
        continue;
      }
      direct.push(stmt);
    }
    if (direct.length) bodies.push(direct);
  };
  expandBody(ast.program.body, 0);

  const chunks = [];
  for (const body of bodies) {
    // Collect hoisted uninitialized minified vars in this top-level body (e.g. SWC/esbuild
    // `var e, r, n, i, a, o, l;` or TS `#private` WeakMaps `var t, e;`) so subsequent setup
    // statements assigning to them (`n = document.getElementById(...)`, `t = new WeakMap()`)
    // are recovered alongside other top-level statements instead of dropped.
    const hoistedTopVars = new Set();
    for (const stmt of body) {
      if (stmt.type !== 'VariableDeclaration') continue;
      for (const d of stmt.declarations || []) {
        if (d?.id?.type === 'Identifier' && looksMinifiedBinding(d.id.name) && isUninitializedDeclaratorInit(d.init)) {
          hoistedTopVars.add(d.id.name);
        }
      }
    }
    const qualifying = [];
    for (const stmt of body) {
      if (overlapsCovered(stmt.start, stmt.end) || (stmt.end - stmt.start > maxUnitChars)) {
        // Minified Vite/Rollup/Terser bundles frequently chain top-level variables, styled-components,
        // template calls, and function expressions into ONE comma-separated `var`/`const`/`let`
        // declaration (`var G = s(...), q = _("div")`...`, fn = () => {...};`). When `fn` is
        // extracted as a function unit, recover the remaining uncovered VariableDeclarators cleanly
        // via a synthetic `var_declarators` wrapper instead of dropping them.
        if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations) && stmt.declarations.length > 1) {
          const decls = [];
          for (const d of stmt.declarations) {
            if (!d || d.start == null || d.end == null) continue;
            if (overlapsCovered(d.start, d.end)) continue;
            if (d.end - d.start > maxUnitChars) continue;
            if (!statementHasMinifiedBinding(d)) continue;
            decls.push({ start: d.start, end: d.end, boundNames: collectStatementBindingNames(d) });
          }
          let dcur = null;
          for (const dq of decls) {
            if (dcur) {
              const gap = liftedCode.slice(dcur.end, dq.start);
              const onlyCommaWs = /^(\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*,(\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*$/.test(gap);
              if (onlyCommaWs && (dq.end - dcur.start) <= maxUnitChars && !overlapsCovered(dcur.start, dq.end)
                  && !setsOverlap(dcur.boundNames, dq.boundNames)) {
                dcur.end = dq.end;
                for (const nm of dq.boundNames) dcur.boundNames.add(nm);
                continue;
              }
              chunks.push(dcur);
            }
            dcur = { start: dq.start, end: dq.end, boundNames: new Set(dq.boundNames), wrapperKind: 'var_declarators', varKind: stmt.kind || 'var' };
          }
          if (dcur) chunks.push(dcur);
        }
        continue;
      }
      if (!statementHasMinifiedBinding(stmt) && !(hoistedTopVars.size && statementAssignsToSet(stmt, hoistedTopVars))) continue;
      qualifying.push({ start: stmt.start, end: stmt.end, boundNames: collectStatementBindingNames(stmt) });
    }
    if (!qualifying.length) continue;

    let cur = null;
    for (const q of qualifying) {
      if (cur) {
        const gap = liftedCode.slice(cur.end, q.start);
        const onlyWsOrComments = /^(\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*$/.test(gap);
        if (onlyWsOrComments && (q.end - cur.start) <= maxUnitChars && !overlapsCovered(cur.start, q.end)
            && !setsOverlap(cur.boundNames, q.boundNames)) {
          cur.end = q.end;
          for (const nm of q.boundNames) cur.boundNames.add(nm);
          continue;
        }
        chunks.push(cur);
      }
      cur = { start: q.start, end: q.end, boundNames: new Set(q.boundNames) };
    }
    if (cur) chunks.push(cur);
  }
  chunks.sort((a, b) => a.start - b.start);

  const out = [];
  let lastEnd = -1;
  chunks.forEach((ch) => {
    if (ch.start < lastEnd) return;
    const rawSlice = liftedCode.slice(ch.start, ch.end);
    if (!rawSlice.trim()) return;
    const isWrappedDecls = ch.wrapperKind === 'var_declarators';
    const code = isWrappedDecls ? `${ch.varKind || 'var'} ${rawSlice};` : rawSlice;
    if (!safeParseAst(code)) return;
    const idx = out.length;
    out.push({
      id: `${filename}::__top_${idx}@${ch.start}`,
      name: `__top_${idx}`,
      start: ch.start,
      end: ch.end,
      isFunction: false,
      ...(isWrappedDecls ? { wrapper_kind: 'var_declarators', raw_code: rawSlice } : {}),
      code,
    });
    lastEnd = ch.end;
  });
  return out;
}

function unwrapSyntheticUnitCode(code, wrapperKind) {
  if (!wrapperKind || typeof code !== 'string') return code;
  const ast = safeParseAst(code);
  if (!ast || !Array.isArray(ast.program?.body) || ast.program.body.length !== 1) return null;
  const first = ast.program.body[0];
  if (wrapperKind === 'class_method' && first.type === 'ClassDeclaration' && first.body?.body?.length === 1) {
    const inner = first.body.body[0];
    if (inner.start != null && inner.end != null) return code.slice(inner.start, inner.end);
  }
  if (wrapperKind === 'object_method' && first.type === 'ExpressionStatement'
      && first.expression?.type === 'ObjectExpression' && first.expression.properties?.length === 1) {
    const inner = first.expression.properties[0];
    if (inner.start != null && inner.end != null) return code.slice(inner.start, inner.end);
  }
  if (wrapperKind === 'var_declarators' && first.type === 'VariableDeclaration' && first.declarations?.length >= 1) {
    const firstDecl = first.declarations[0];
    const lastDecl = first.declarations[first.declarations.length - 1];
    if (firstDecl?.start != null && lastDecl?.end != null) return code.slice(firstDecl.start, lastDecl.end);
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

export async function dispatch(method, params = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, pong: true };
    case 'check-native-map':
      return checkNativeMap(params.shipped || '', params.map || {}, { minCoverage: params.min_coverage ?? 0.5 });
    case 'unminify': {
      // Cheap readable form for editing. Verified `normalized-map` still uses precise hazards.
      const mode = params.mode === 'fast' || params.mode === 'safe' || params.mode === 'hold' ? params.mode : 'hold';
      const hazards = params.precise ? protectedRenameBindings : null;
      return unminifyJs(params.code || '', {
        mode,
        sourceMap: Boolean(params.source_map || params.sourceMap),
        sourceFileName: params.file || 'original.min.js',
        hazards,
      });
    }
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
      // Source text the program reads (a stringified function) is printed exactly as shipped; the rest
      // is normalized around it.
      const norm = normalizeJs(workCode, { sourceMap: true, sourceFileName: params.file || 'shipped.js',
        hazards: protectedRenameBindings, holdSourceRegions: true });
      const finalCode = norm.ok ? norm.code : workCode;
      const vpath = params.virtual_path || 'src/app.js';
      const normChain = deobfMap && deobfuscated ? [{ code, map: deobfMap }] : null;
      const built = buildShippedMap({
        shipped,
        file: params.file || '',
        modules: [{ path: vpath, code: finalCode, map: lifted.changed ? null : composeMaps(norm.sourcemap, deobfMap) }],
        chain: lifted.changed ? normChain : null,
      });
      return { ok: Boolean(built.map), code: finalCode, virtual_path: vpath, deobfuscated, lifted_stages: lifted.stages || [], map: built.map, report: built.report };
    }
    case 'structural-skeleton': {
      // Fast deterministic Phase-1 skeleton (0 LLM tokens): lifts + partitions + size-balances the
      // bundle into clean module files with byte-slots so Sliverback/agents can inspect and navigate
      // the full `src/` tree immediately while semantic healing fills in each module concurrently.
      const shipped = String(params.code || '');
      const filename = String(params.filename || 'app.js');
      const bundleStem = deriveBundleStem(filename);
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.js';
      let workCode = shipped;
      if (params.deobfuscate !== false && detectObfuscation(workCode)) {
        try {
          const d = await deobfuscateJs(workCode, { withMap: false, sourceFileName: filename });
          if (d.deobfuscated && d.code) workCode = d.code;
        } catch {}
      }
      if (params.rewrite_reflection !== false) {
        try {
          const rr = rewriteReflectionForRecovery(workCode);
          if (rr.changed && rr.code) workCode = rr.code;
        } catch {}
      }
      const lifted = liftDeterministic(workCode, { simplify: true, normalizeCf: true, liftJsx: true, disambiguate: true });
      const liftedCode = lifted.ok && lifted.changed ? lifted.code : workCode;
      const htmlStr = String(params.html || '');
      const engine = new BundleContextEngine({ [filename]: liftedCode }, {
        symbolTable: new SharedSymbolTable(),
        html: htmlStr,
        refDom: params.ref_dom || null,
      });
      const prop = new GlobalBeliefPropagator(engine, {
        functionsOnly: false,
        resolution: Number(params.resolution ?? 1.0),
        rebalance: params.rebalance !== false,
        maxUnitsPerModule: Number(params.max_units_per_module || 24),
        maxCharsPerModule: Number(params.max_chars_per_module || 22000),
        bundleFilename: filename,
      });
      await prop.prepare();
      const rawMods = prop.partition?.modules || [];
      const prettySlice = (src) => {
        const ast = safeParseAst(src);
        return ast ? babelGenerate(ast, { retainLines: false, compact: false }).code : src;
      };
      const used = new Set();
      const modules = [];
      const unitSnippets = {};
      for (let i = 0; i < rawMods.length; i++) {
        const m = rawMods[i];
        const parts = [];
        const slots = [];
        for (const uid of m.unitIds || []) {
          const u = engine.units.get(uid);
          if (!u || !Number.isInteger(u.start) || !Number.isInteger(u.end) || u.end <= u.start) continue;
          const piece = liftedCode.slice(u.start, u.end);
          if (piece.trim()) {
            const formatted = prettySlice(piece);
            parts.push(formatted);
            unitSnippets[uid] = formatted;
            slots.push({ unitId: uid, name: u.name || '', start: u.start, end: u.end });
          }
        }
        if (!parts.length) continue;
        const cleanPath = m.library
          ? m.path
          : sanitizeModulePath(m.path, { ext: targetExt, fallbackName: `part-${i + 1}`, usedPaths: used });
        const body = parts.join('\n\n');
        const header = `// [sourcemedic: skeleton — semantic naming in progress for ${filename}]\n`
          + (m.summary ? `// ${m.summary}\n` : '') + '\n';
        const code = header + body + '\n';
        modules.push({
          id: m.id,
          path: cleanPath,
          parentAsset: filename,
          layer: m.layer || (m.library ? 'vendor' : 'core'),
          summary: m.summary || null,
          status: 'skeleton',
          library: Boolean(m.library),
          unitIds: m.unitIds || [],
          unitCount: (m.unitIds || []).length,
          lineCount: code.split('\n').length,
          charCount: code.length,
          inDegree: m.inDegree || 0,
          outDegree: m.outDegree || 0,
          callsModules: m.callsModules || [],
          calledByModules: m.calledByModules || [],
          clues: m.clues || {},
          exports: m.exports || [],
          strings: m.strings || [],
          latentTypes: m.latentTypes || [],
          domTriggers: m.domTriggers || [],
          sampleUnits: m.sampleUnits || [],
          ...(Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2 ? { candidateSubgroups: m.candidateSubgroups } : {}),
          slots,
          code,
        });
      }
      if (!modules.length) {
        const fallbackPath = sanitizeModulePath(params.default_virtual_path || `src/${bundleStem || 'app'}${targetExt}`, { ext: targetExt });
        const body = prettySlice(liftedCode);
        const code = `// [sourcemedic: skeleton — semantic naming in progress for ${filename}]\n\n${body}\n`;
        modules.push({
          id: 'mod_0',
          path: fallbackPath,
          parentAsset: filename,
          summary: null,
          status: 'skeleton',
          library: false,
          unitIds: [],
          unitCount: 0,
          lineCount: code.split('\n').length,
          charCount: code.length,
          exports: [],
          strings: [],
          latentTypes: [],
          domTriggers: [],
          sampleUnits: [],
          slots: [{ unitId: '__entry__', name: '__entry__', start: 0, end: liftedCode.length }],
          code,
        });
      }
      return {
        ok: true,
        filename,
        bundle_stem: bundleStem,
        modules,
        unit_snippets: unitSnippets,
        lifted_code: liftedCode,
        stats: {
          module_count: modules.length,
          unit_count: engine.units.size,
          lifted_chars: liftedCode.length,
        },
      };
    }
    case 'architect-messages': {
      const filename = String(params.filename || 'app.js');
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = String(params.ext || (extMatch ? `.${extMatch[1].toLowerCase()}` : '.js'));
      const bundleStem = params.bundle_stem !== undefined ? String(params.bundle_stem) : deriveBundleStem(filename);
      const messages = buildArchitectMessages(params.modules || [], {
        filename,
        pageUrl: String(params.page_url || ''),
        domSummary: String(params.dom_summary || ''),
        bundleStem,
        ext: targetExt,
        subsystemDir: String(params.subsystem_dir || ''),
        siblingBundles: Array.isArray(params.sibling_bundles) ? params.sibling_bundles : [],
      });
      return { ok: true, messages, schema: buildArchitectResponseSchema(targetExt), bundle_stem: bundleStem, ext: targetExt };
    }
    case 'architect-subsystem-messages': {
      const filename = String(params.filename || 'app.js');
      const bundleStem = params.bundle_stem !== undefined ? String(params.bundle_stem) : deriveBundleStem(filename);
      const subsystems = clusterModulesIntoSubsystems(params.modules || [], {
        targetSubsystems: Number(params.target_subsystems || 12),
        maxPerSubsystem: Number(params.max_per_subsystem || 22),
      });
      const messages = buildSubsystemArchitectMessages(subsystems, {
        filename,
        pageUrl: String(params.page_url || ''),
      });
      return {
        ok: true,
        bundle_stem: bundleStem,
        subsystems: subsystems.map((s) => ({ id: s.id, layer: s.layer, module_ids: s.modules.map((m) => m.id) })),
        messages,
        schema: SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
      };
    }
    case 'architect-apply': {
      const filename = String(params.filename || 'app.js');
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = String(params.ext || (extMatch ? `.${extMatch[1].toLowerCase()}` : '.js'));
      const used = new Set(Array.isArray(params.used_paths) ? params.used_paths : []);
      const list = Array.isArray(params.modules) ? params.modules : [];
      const plan = params.plan && typeof params.plan === 'object' ? params.plan : null;
      if (!plan || !plan.rename || typeof plan.rename !== 'object') {
        return { ok: true, applied: false, modules: list };
      }
      const updated = applyArchitectPlan(list, plan, {
        ext: targetExt,
        bundleStem: String(params.bundle_stem || ''),
        usedPaths: new Set(used),
      });
      const reindexed = reindexAndRemapModuleGraph(updated, { ext: targetExt, usedPaths: used });
      const out = params.unit_snippets
        ? reindexed.map((next) => rebuildSkeletonModule(next, { filename, unitSnippets: params.unit_snippets }))
        : reindexed;
      return { ok: true, applied: true, modules: out, used_paths: [...used] };
    }
    case 'architect-parse-validate': {
      const filename = String(params.filename || 'app.js');
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = String(params.ext || (extMatch ? `.${extMatch[1].toLowerCase()}` : '.js'));
      const list = Array.isArray(params.modules) ? params.modules : [];
      const rawText = typeof params.raw_text === 'string' ? params.raw_text : '';
      const hasPlanEntries = (p) => Boolean(
        p && typeof p === 'object' && p.rename && typeof p.rename === 'object'
        && (Object.keys(p.rename).length || (Array.isArray(p.split) && p.split.length)),
      );
      let plan = hasPlanEntries(params.parsed) ? params.parsed : null;
      let salvaged = false;
      if (!plan && rawText) {
        const res = parseArchitectJson(rawText);
        plan = res.plan;
        salvaged = res.salvaged;
      }
      const usable = hasPlanEntries(plan);
      let wasValidOtherJson = false;
      if (!usable && rawText) {
        try { const o = JSON.parse(rawText.trim()); if (o && typeof o === 'object') wasValidOtherJson = true; } catch {}
      }
      const cov = usable ? architectPlanCoverage(list, plan) : { covered: 0, total: list.filter((m) => m && !m.library).length, coverage: 0, missing: list.filter((m) => m && !m.library).map((m) => m.id) };
      const violations = usable ? validateArchitectPlan(list, plan, { ext: targetExt }) : [];
      const needsRetry = !wasValidOtherJson && (!usable || salvaged || cov.coverage < 0.8);
      return {
        ok: true,
        plan: usable ? plan : null,
        usable,
        salvaged,
        was_valid_other_json: wasValidOtherJson,
        coverage: cov.coverage,
        covered: cov.covered,
        total: cov.total,
        missing_mod_ids: cov.missing || [],
        violations,
        needs_retry: needsRetry,
        ext: targetExt,
      };
    }
    case 'architect-sanitize-path': {
      const ext = String(params.ext || '.js');
      const used = Array.isArray(params.used_paths) ? new Set(params.used_paths) : null;
      const sanitized = sanitizeModulePath(String(params.raw_path || ''), {
        ext,
        bundleStem: String(params.bundle_stem || ''),
        fallbackName: String(params.fallback_name || 'module'),
        usedPaths: used,
      });
      return { ok: true, path: sanitized, ...(used ? { used_paths: [...used] } : {}) };
    }
    case 'architect-reindex': {
      const list = Array.isArray(params.modules) ? params.modules : [];
      const ext = params.ext ? String(params.ext) : null;
      const used = Array.isArray(params.used_paths) ? new Set(params.used_paths) : null;
      const out = reindexAndRemapModuleGraph(list, { ext, usedPaths: used });
      return { ok: true, modules: out, ...(used ? { used_paths: [...used] } : {}) };
    }
    case 'architect-prior': {
      const filename = String(params.filename || 'app.js');
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = String(params.ext || (extMatch ? `.${extMatch[1].toLowerCase()}` : '.js'));
      const used = new Set(Array.isArray(params.used_paths) ? params.used_paths : []);
      const res = applyPriorModulePlan(params.modules || [], params.prior_plan || [], { ext: targetExt, usedPaths: used });
      return { ok: true, ...res, used_paths: [...used] };
    }
    case 'structural-prepare': {
      const shipped = String(params.code || '');
      const filename = String(params.filename || 'app.js');
      let workCode = shipped;
      let deobfuscated = false;
      let deobfCode = null;
      let deobfMap = null;
      if (params.deobfuscate !== false && detectObfuscation(workCode)) {
        const d = await deobfuscateJs(workCode, { withMap: true, sourceFileName: filename });
        if (d.deobfuscated && d.code) {
          workCode = d.code;
          deobfuscated = true;
          deobfCode = d.code;
          deobfMap = d.map || null;
        }
      }
      let reflectionEdits = 0;
      if (params.rewrite_reflection !== false) {
        try {
          const rr = rewriteReflectionForRecovery(workCode);
          if (rr.changed && rr.code) {
            const rrMap = rr.sourcemap ? JSON.parse(rr.sourcemap.toString()) : null;
            workCode = rr.code;
            reflectionEdits = rr.certificate?.edits?.length || 0;
            deobfCode = rr.code;
            deobfMap = deobfMap ? composeMaps(rrMap, deobfMap) : rrMap;
          }
        } catch { /* keep workCode unchanged on partial/exotic syntax */ }
      }
      const lifted = liftDeterministic(workCode, { simplify: true, normalizeCf: true, liftJsx: true, disambiguate: true });
      const liftedCode = lifted.ok && lifted.changed ? lifted.code : workCode;
      const liftedFor = async (code) => {
        let c = code;
        if (params.deobfuscate !== false && detectObfuscation(c)) { const d = await deobfuscateJs(c); if (d.deobfuscated && d.code) c = d.code; }
        if (params.rewrite_reflection !== false) {
          try { const rr = rewriteReflectionForRecovery(c); if (rr.changed && rr.code) c = rr.code; } catch {}
        }
        const l = liftDeterministic(c, { simplify: true, normalizeCf: true, liftJsx: true, disambiguate: true });
        return l.ok && l.changed ? l.code : c;
      };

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
      // Known units: library indexes, recovery caches and the previous build of this asset are
      // resolvers; every unit is fingerprinted and matched bottom-up (neighbours in the bundle and
      // the call graph). Candidates are proposals, verified by the caller like model answers;
      // units matched to a library file anchor module cutting.
      const resolvers = [];
      for (const spec of params.indexes || []) { try { resolvers.push(createResolver(spec)); } catch { /* skip a bad spec */ } }
      let priorUnits = 0;
      if (params.prior?.code && params.prior?.source_map) {
        const pr = priorResolver({ code: params.prior.code, source_map: params.prior.source_map }, { lifted: await liftedFor(params.prior.code) });
        priorUnits = pr.units;
        resolvers.push(pr);
      }
      let known = { matches: {}, anchors: {}, stats: null };
      if (resolvers.length) {
        const ordered = [...engine.units.values()].sort((a, b) => a.start - b.start);
        known = await matchUnits(ordered.map((u) => ({
          id: u.id, code: u.code,
          neighbors: [...u.callees, ...u.callers].flatMap((n) => engine.byName.get(n) || (engine.units.has(n) ? [n] : [])),
        })), resolvers);
      }
      // Bottom-up inside units without a hash-level match: functions nested in them are looked up
      // on their own, and names are adopted from known code, from a similar candidate for the
      // whole unit (salvage when it does not verify) or from matches of its nested functions.
      // `known_names[unit] = {code, renamed, bindings, refs}`: a rename-only rewrite, checked
      // alpha-equivalent here and verified by the caller. `known_hints[unit]`: similar known code
      // shown to the model.
      const knownNames = {};
      const knownHints = {};
      if (resolvers.length) {
        const hashLevel = (c) => ['exact', 'alpha', 'canon'].includes(c?.level);
        const open = [...engine.units.values()].filter((u) => !hashLevel(known.matches[u.id]?.[0]));
        const nested = [];
        for (const u of open) for (const n of nestedFunctions(u.code)) nested.push({ uid: u.id, ...n, id: `${u.id}#${n.start}`, code: n.lookup });
        const inner = nested.length ? await matchUnits(nested.map(({ id, code }) => ({ id, code })), resolvers, { window: 0, limit: 1 }) : { matches: {} };
        for (const u of open) {
          let code = u.code; let renamed = 0; let bindings = 0; const refs = [];
          const top = known.matches[u.id]?.[0];
          if (top) {
            const whole = adoptNames(code, top.code);
            if (whole) { code = whole.code; renamed += whole.renamed; bindings = whole.bindings; if (top.ref) refs.push(top.ref); }
            knownHints[u.id] = { code: top.code.slice(0, 2400), level: top.level, score: top.score, ...(top.ref ? { ref: top.ref } : {}) };
          }
          // Nested matches, innermost last so offsets of earlier (outer) ones stay valid: apply
          // from the end of the unit backwards, skipping functions inside one already named.
          const hits = nested.filter((n) => n.uid === u.id && inner.matches[n.id]?.[0] && (hashLevel(inner.matches[n.id][0]) || inner.matches[n.id][0].score >= 0.6))
            .sort((a, b) => b.start - a.start);
          let floor = Infinity;
          for (const n of hits) {
            if (n.end > floor) continue;
            const c = inner.matches[n.id][0];
            const r = adoptNames(code, c.code, { start: n.start, end: n.end });
            if (!r) continue;
            code = r.code; renamed += r.renamed; bindings = Math.max(bindings, r.bindings); floor = n.start;
            if (c.ref) refs.push(c.ref);
            (knownHints[u.id] ||= { nested: [] }).nested = [...(knownHints[u.id].nested || []), { code: c.code.slice(0, 1200), level: c.level, ...(c.ref ? { ref: c.ref } : {}) }].slice(0, 3);
          }
          if (renamed) knownNames[u.id] = { code, renamed, bindings, refs: refs.slice(0, 4) };
        }
      }
      // Library files the anchors point at, in the version most of them agree on.
      const libraryFiles = {};
      const wantFiles = new Set();
      for (const ref of Object.values(known.anchors || {})) {
        if (ref?.package && ref.file && (known.stats?.packages?.[ref.package] ?? ref.version) === ref.version) wantFiles.add(fileKey(ref.package, ref.version, ref.file));
      }
      for (const r of resolvers.map(createResolver)) {
        const missing = [...wantFiles].filter((k) => !(k in libraryFiles));
        if (!missing.length || typeof r.files !== 'function') continue;
        try { Object.assign(libraryFiles, await r.files(missing)); } catch { /* a resolver without files */ }
      }
      const prop = new GlobalBeliefPropagator(engine, {
        functionsOnly: true,
        resolution: Number(params.resolution ?? 1.0),
        anchors: known.anchors,
        rebalance: params.rebalance !== false,
        maxUnitsPerModule: Number(params.max_units_per_module || 24),
        maxCharsPerModule: Number(params.max_chars_per_module || 22000),
        bundleFilename: filename,
      });
      await prop.prepare();
      let { clusters } = prop.buildTranslationClusters({
        maxClusterUnits: Number(params.max_cluster_units || 6),
        maxClusterChars: Number(params.max_cluster_chars || 4500),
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
        const rawSlice = liftedCode.slice(u.start, u.end);
        unitSpans[u.id] = {
          id: u.id,
          name: u.name,
          start: u.start,
          end: u.end,
          isFunction: u.isFunction,
          scope: u.scopeKey || null,
          callee_ids: [...(u.calleeIds || [])],
          ...(u.calleeExprById?.size ? { callee_exprs: Object.fromEntries(u.calleeExprById.entries()) } : {}),
          ...(u.wrapperKind ? { wrapper_kind: u.wrapperKind, raw_code: rawSlice } : {}),
          ...(u.ownerName ? { owner_name: u.ownerName } : {}),
          code: u.wrapperKind ? u.code : rawSlice,
        };
      }
      // Where each unit came from in the shipped bytes (lifting moves offsets): training data
      // matches units to ground truth there.
      shippedSpans(liftedCode, shipped, Object.values(unitSpans));
      if (fallbackEntry) {
        const uid = clusterPacks[0].units[0].unit_id;
        unitSpans[uid] = { id: uid, name: '__entry__', start: 0, end: liftedCode.length, isFunction: false, code: liftedCode };
      } else {
        // Recover top-level non-function statements & inline event listeners (`addEventListener("click", (e) => ...)`)
        // that `functionsOnly` left uncovered so they are restored and verified alongside named functions.
        const clusteredUids = new Set(clusterPacks.flatMap((p) => (p.units || []).map((u) => u.unit_id)));
        const helperUids = Object.entries(unitSpans)
          .filter(([, sp]) => {
            const h = sp?.code ? identifyCompilerHelper(sp.code) : null;
            return Boolean(h && Array.isArray(h.params) && h.params.length);
          })
          .map(([uid]) => uid);
        const clusteredSpans = [...new Set([...clusteredUids, ...helperUids])].map((uid) => unitSpans[uid]).filter(Boolean);
        const topUnits = extractTopLevelUnits(liftedCode, clusteredSpans, {
          filename,
          maxUnitChars: Math.min(6000, Number(params.max_cluster_chars || 6000)),
        });
        if (topUnits.length) {
          shippedSpans(liftedCode, shipped, topUnits);
          const defaultMod = prop.partition.modules[prop.partition.modules.length - 1]
            || { id: 'mod_0', path: params.default_virtual_path || 'src/app.js', summary: null, exports: [] };
          const maxUnitsPerTop = Math.max(1, Number(params.max_cluster_units || 4));
          const maxCharsPerTop = Math.min(4000, Number(params.max_cluster_chars || 4500));
          let bucket = [];
          let bucketChars = 0;
          const flushTopBucket = () => {
            if (!bucket.length) return;
            const cid = `cluster_top_${clusters.length}`;
            const unitIds = bucket.map((u) => u.id);
            clusters.push({
              id: cid,
              moduleId: defaultMod.id || 'mod_0',
              modulePath: defaultMod.path || params.default_virtual_path || 'src/app.js',
              unitIds,
              totalChars: bucketChars,
              initialPriority: 0.5,
            });
            clusterPacks.push({
              cluster_id: cid,
              module: { id: defaultMod.id || 'mod_0', path: defaultMod.path || params.default_virtual_path || 'src/app.js', summary: defaultMod.summary || null, exports: [] },
              app_context_header: engine.domEventGraph.getAppContextHeader(),
              dom_event_triggers: engine.domEventGraph.allTriggers.slice(0, 12),
              latent_types: [],
              units: bucket.map((u) => {
                const topStrings = [];
                const seenStr = new Set();
                for (const m of String(u.code || '').matchAll(/(?:"([^"\\\n]{2,80})"|'([^'\\\n]{2,80})')/g)) {
                  const s = (m[1] ?? m[2] ?? '').trim();
                  if (!s || seenStr.has(s) || /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}(?:[0-9a-f]{2})?)$/i.test(s)) continue;
                  seenStr.add(s);
                  topStrings.push(s);
                  if (topStrings.length >= 16) break;
                }
                const topExports = [];
                if (engine.exports && engine.exports.size) {
                  const seenExp = new Set();
                  for (const m of String(u.code || '').matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)\b/g)) {
                    for (const expName of (engine.exports.get(m[1]) || [])) {
                      if (!seenExp.has(expName)) {
                        seenExp.add(expName);
                        topExports.push(expName);
                      }
                    }
                  }
                }
                return {
                  unit_id: u.id,
                  emitted_name: u.name,
                  code: u.code,
                  compiled_signature: `${u.name}()`,
                  exports: topExports,
                  strings_in_unit: topStrings,
                  dom_event_triggers: engine.domEventGraph.allTriggers.slice(0, 8),
                  inherited_dom_triggers: [],
                  caller_sites: [],
                  caller_arg_shapes: {},
                  return_value_props: [],
                  incoming_top_down_hints: null,
                };
              }),
              connected_names: {},
              external_callees_to_name: [],
              propagation_inbox: [],
            });
            bucket = [];
            bucketChars = 0;
          };
          for (const tu of topUnits) {
            unitSpans[tu.id] = tu;
            if (bucket.length >= maxUnitsPerTop || (bucket.length && bucketChars + tu.code.length > maxCharsPerTop)) {
              flushTopBucket();
            }
            bucket.push(tu);
            bucketChars += tu.code.length;
          }
          flushTopBucket();
        }
      }

      // Identify value-flow-proven safe minified property families touching each cluster so the
      // model knows which short keys are internal (safe to rename) vs. escaped/DOM/API keys.
      const propInfo = analyzeRenamableProperties(liftedCode, unitSpans);
      const assignedPropFams = new Set();
      for (const pack of clusterPacks) {
        const seenFam = new Set();
        const clusterProps = [];
        for (const u of pack.units || []) {
          for (const rec of propInfo.byUnit[u.unit_id] || []) {
            if (seenFam.has(rec.family)) continue;
            seenFam.add(rec.family);
            assignedPropFams.add(rec.family);
            clusterProps.push(rec);
          }
        }
        clusterProps.sort((a, b) => b.sites - a.sites || a.key.localeCompare(b.key));
        pack.renamable_properties = clusterProps.slice(0, 24);
      }
      // Attach any orphan safe property families (not covered by any unitSpan, e.g. top-level literals/handlers)
      // across cluster packs with available slots (starting with the largest pack) so safe property
      // families are never silently dropped when capacity exists across clusters.
      const orphanPropFams = (propInfo.families || [])
        .filter((f) => f && !assignedPropFams.has(f.family))
        .sort((a, b) => b.sites - a.sites || a.key.localeCompare(b.key));
      if (orphanPropFams.length && clusterPacks.length) {
        const sortedPacks = [...clusterPacks].sort((a, b) => (b.units?.length || 0) - (a.units?.length || 0));
        let remaining = orphanPropFams;
        for (const hostPack of sortedPacks) {
          if (!remaining.length) break;
          const existing = new Set((hostPack.renamable_properties || []).map((p) => p.family));
          const merged = [...(hostPack.renamable_properties || [])];
          const nextRemaining = [];
          for (const f of remaining) {
            if (merged.length < 24 && !existing.has(f.family)) {
              merged.push(f);
              existing.add(f.family);
            } else if (!existing.has(f.family)) {
              nextRemaining.push(f);
            }
          }
          merged.sort((a, b) => b.sites - a.sites || a.key.localeCompare(b.key));
          hostPack.renamable_properties = merged.slice(0, 24);
          remaining = nextRemaining;
        }
      }
      if (propInfo.takenNames?.length) {
        for (const pack of clusterPacks) {
          if (pack.renamable_properties?.length) {
            pack.taken_prop_names = propInfo.takenNames;
          }
        }
      }

      // AST-based canonical Webpack 5 runtime detection: tag runtime roles on all matching units
      // (including synthetic `__top_*` units) and pre-settle pure Webpack 5 runtime units via
      // formal-equivalence-checked `known_candidates` so they get canonical names at 0 LLM cost.
      const wp5 = identifyWebpack5Runtime(liftedCode, unitSpans);
      if (wp5.runtimeRenames.length) {
        const wpRenamed = applyScopedRenames(
          liftedCode,
          wp5.runtimeRenames.map((r, idx) => ({ key: `wp5|${idx}`, from: r.from, to: r.to, pos: r.pos, rank: 3 })),
        );
        if (wpRenamed.ok) {
          for (const [uid, role] of Object.entries(wp5.rolesByUid)) {
            const sp = unitSpans[uid];
            if (!sp || !sp.code || (known.matches[uid] && known.matches[uid].length)) continue;
            // Only pre-settle pure runtime units (skip mixed units that also contain DOM/user code).
            if (/document\.|window\.|localStorage|addEventListener/.test(sp.code)) continue;
            const ids = extractUnitIdentifiers(sp.code);
            const allOrdered = (ids.ordered_bindings || []).map((b) => b.id);
            const inUnitPositions = wp5.runtimeRenames.filter((r) => r.pos >= sp.start && r.pos < sp.end);
            const coveredNames = new Set(inUnitPositions.map((r) => r.from));
            const uncoveredMin = allOrdered.filter((nm) => nm && nm.length <= 2 && !coveredNames.has(nm));
            if (inUnitPositions.length > 0 && uncoveredMin.length === 0) {
              const s0 = wpRenamed.map(sp.start);
              const s1 = wpRenamed.map(sp.end);
              const candCode = wpRenamed.code.slice(s0, s1);
              if (candCode && candCode !== sp.code) {
                known.matches[uid] = [{ code: candCode, origin: 'webpack_runtime' }];
              }
            }
          }
        }
      }

      // Pre-settle recognized compiler runtime helpers (esbuild private-field/CJS helpers) with
      // their canonical helper name and parameter names via formal-equivalence-checked `known_candidates`.
      for (const [uid, sp] of Object.entries(unitSpans)) {
        if (!sp || !sp.code || (known.matches[uid] && known.matches[uid].length)) continue;
        const helper = identifyCompilerHelper(sp.code);
        if (!helper || !Array.isArray(helper.params) || !helper.params.length) continue;
        const ids = extractUnitIdentifiers(sp.code);
        const renames = {};
        const paramIds = ids.params || [];
        for (let i = 0; i < Math.min(paramIds.length, helper.params.length); i++) {
          const origP = paramIds[i];
          if (origP && origP !== helper.params[i]) renames[origP] = helper.params[i];
        }
        const manifest = { restored_name: helper.name, renames };
        const applied = applyUnitRenameManifest(sp.code, manifest);
        if (applied?.tier === 'proven' && applied.code) {
          let candCode = applied.code;
          // For `c = (t) => ...` assignment-style declarator units, swap the LHS identifier so
          // `assessUnit` inside `settle()` extracts `own_renames: { c: helper.name }` as well.
          if (sp.name && sp.name !== helper.name && new RegExp(`^\\s*${sp.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`).test(candCode)) {
            candCode = candCode.replace(new RegExp(`^(\\s*)${sp.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s*=)`), `$1${helper.name}$2`);
          }
          if (candCode !== sp.code) {
            known.matches[uid] = [{ code: candCode, origin: 'compiler_helper' }];
          }
        }
      }

      for (const pack of clusterPacks) {
        // Known code that resembles a unit, and the names its module exported it under.
        for (const u of pack.units || []) {
          if (!u.webpack_runtime_role) {
            const role = wp5.rolesByUid[u.unit_id] || detectWebpackRuntimeRole(u.code || '');
            if (role) u.webpack_runtime_role = role;
          }
          if (knownHints[u.unit_id]) u.similar_known = knownHints[u.unit_id];
          const exported = prop.partition.exportNames?.[u.unit_id];
          if (exported) u.exported_as = exported;
          const ids = extractUnitIdentifiers(u.code || '');
          if (ids.own || ids.params.length || ids.locals.length || ids.outer_refs.length || (ids.ordered_bindings && ids.ordered_bindings.length)) {
            u.identifiers = ids;
          }
          const elided = elideLongLiterals(u.code || '');
          if (Object.keys(elided.map).length) {
            u.elided_code = elided.code;
            u.elide_map = elided.map;
            u.literal_previews = elided.previews;
          }
        }
      }
      // Backfill empty `top_binding` hints (hoisted uninitialized `var e, r, n;` or TS `#private`
      // WeakMaps) from file-wide first assignment / call sites in `liftedCode`.
      backfillTopBindingHints(liftedCode, clusterPacks, unitSpans);

      const decomposedOwnersMap = new Map();
      for (const u of engine.units.values()) {
        if (!u.ownerName || !looksMinifiedBinding(u.ownerName)) continue;
        if (engine.byName.has(u.ownerName)) continue;
        let rec = decomposedOwnersMap.get(u.ownerName);
        if (!rec) {
          const scopeMap = engine.enclosingBindings.get(u.scopeKey) || engine.enclosingBindings.get(`${filename}::0`);
          let snippet = scopeMap?.get(u.ownerName)?.snippet || '';
          if (!snippet && Number.isInteger(u.start)) {
            const winStart = Math.max(0, u.start - 220);
            const rawWin = liftedCode.slice(winStart, u.start + 60);
            const rx = new RegExp(`(?:var|let|const|class)\\s+${u.ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[\\s\\S]{0,180}`);
            const m = rx.exec(rawWin);
            if (m) snippet = m[0].replace(/\s+/g, ' ').trim().slice(0, 140);
          }
          rec = {
            name: u.ownerName,
            kind: u.wrapperKind === 'class_method' ? 'class_container' : 'object_container',
            ...(snippet ? { snippet } : {}),
            method_uids: [],
          };
          decomposedOwnersMap.set(u.ownerName, rec);
        }
        rec.method_uids.push(u.id);
      }
      const decomposedOwners = [...decomposedOwnersMap.values()];

      return {
        ok: true,
        deobfuscated,
        reflection_edits: reflectionEdits,
        deobf_code: deobfCode,
        deobf_map: deobfMap,
        lifted_code: liftedCode,
        lifted_stages: lifted.stages || [],
        fallback_entry: fallbackEntry,
        graph_stats: engine.graphStats(),
        modules: prop.partition.modules,
        clusters,
        cluster_packs: clusterPacks,
        unit_spans: unitSpans,
        renamable_property_families: propInfo.families,
        taken_prop_names: propInfo.takenNames || [],
        symbol_table: engine.symbolTable.toJSON(),
        type_registry: prop.typeRegistry.toJSON(),
        dom_event_graph: engine.domEventGraph.toJSON(),
        // Candidates for units from known code, best first: `{unitId: [{code, origin, ref, level, score, pos}]}`.
        known_candidates: known.matches,
        known_names: knownNames,
        library_files: libraryFiles,
        export_names: prop.partition.exportNames || {},
        mangled_imports: typeof engine.getMangledImports === 'function' ? engine.getMangledImports() : [],
        ...(decomposedOwners.length ? { decomposed_owners: decomposedOwners } : {}),
        known_stats: known.stats ? { ...known.stats, prior_units: priorUnits, nested_named: Object.keys(knownNames).length } : null,
      };
    }
    case 'index-files':
      // A hosted index: library files by `package@version/path`.
      return { ok: true, files: await serveFiles((params.files || []).map(String), params.keys || []) };
    case 'index-lookup':
      // A hosted index: candidates for fingerprints from the given index files (namespaces).
      return { ok: true, results: await serveLookup((params.files || []).map(String), params.fingerprints || []) };
    case 'index-publish': {
      // Entries into an index file: given whole (`entries`), or built from recovered units
      // (`units: [{code, readable}]`, fingerprinted here).
      const file = String(params.file || '');
      if (!file) return { ok: false, error: 'file_required' };
      const r = createResolver({ path: file, publish: true });
      const entries = [];
      for (const e of params.entries || []) {
        if (e?.fp?.v === FINGERPRINT_VERSION && typeof e.fp.mh === 'string' && typeof e.code === 'string' && e.code.length <= 200_000) {
          entries.push({ fp: e.fp, code: e.code, origin: String(e.origin || 'cache'), ...(e.ref && typeof e.ref === 'object' ? { ref: e.ref } : {}) });
        }
      }
      for (const u of params.units || []) {
        // The unit's own declaration takes the name assembly gave it (`names: {from: to}`).
        let readable = String(u.readable || '');
        const names = Object.entries(u.names || {}).filter(([a, b]) => a && b && a !== b);
        if (names.length) {
          for (const prefix of ['', 'var ']) {
            const r = applyScopedRenames(prefix + readable, names.map(([from, to]) => ({ key: from, from, to })));
            if (r.ok && Object.keys(r.applied).length) { readable = r.code.slice(prefix.length); break; }
          }
        }
        const e = makeEntry(String(u.code || ''), readable, { origin: String(u.origin || params.origin || 'cache'), ref: u.ref || null });
        if (e && e.code) entries.push(e);
      }
      return { ok: true, added: await r.publish(entries) };
    }
    case 'index-publish-remote': {
      // Entries to a remote index service that takes them (a tenant's recovery cache).
      try {
        const r = createResolver({ ...params.spec, publish: true, kind: 'remote' });
        return { ok: true, added: await r.publish(params.entries || []) };
      } catch (error) { return { ok: false, error: String(error.message || error), added: 0 }; }
    }
    case 'fingerprint':
      return { ok: true, fingerprints: (params.codes || []).map((c) => { try { return fingerprint(String(c)); } catch { return null; } }) };
    case 'structural-verify-unit': {
      // What to keep from the model's rewrite of one unit, and feedback for a repair round.
      const assessment = assessUnit(String(params.orig_code || ''), String(params.cand_code || ''), {
        allowTested: params.allow_tested !== false,
        allowUnusedParamRenames: params.allow_unused_param_renames !== false,
      });
      return {
        ok: true,
        ...assessment,
        feedback: unitFeedback(params.unit_id || 'unit', assessment, {
          renamableKeys: Array.isArray(params.renamable_keys) ? params.renamable_keys : null,
        }),
      };
    }
    case 'structural-apply-unit-renames': {
      const assessment = applyUnitRenameManifest(String(params.orig_code || ''), params.manifest || {}, {
        allowUnusedParamRenames: params.allow_unused_param_renames !== false,
      });
      return {
        ok: true,
        ...assessment,
        feedback: unitFeedback(params.unit_id || 'unit', assessment, {
          renamableKeys: Array.isArray(params.renamable_keys) ? params.renamable_keys : null,
        }),
      };
    }
    case 'structural-assemble': {
      // One asset on its own: prepare, rename its keys file-wide (including deterministic alias
      // hints like `{h: height}` or webpack export getters even when no model proposals exist), finish.
      const prepared = prepareAssembly(params);
      let edits = [];
      let props = { applied: {}, families: [], skipped: {} };
      if (prepared.property_proposals.length || hasMangledPropertySites(prepared.display_code)) {
        const r = renameFileProperties(prepared.display_code, prepared.property_proposals);
        if (r.families.length) edits = r.edits;
        props = r;
      }
      return finishAssembly(params, prepared, edits, props);
    }
    case 'structural-assemble-prepare':
      // An app's asset, before its keys are planned with the others: splice, rename bindings.
      return { ok: true, ...prepareAssembly(params) };
    case 'app-analyze-context': {
      const files = (params.files || []).map((f) => ({
        code: String(f.code || ''),
        path: f.path ?? null,
        editable: f.editable !== false,
      }));
      const unitSpansByFile = Array.isArray(params.unit_spans_by_file) ? params.unit_spans_by_file : files.map(() => ({}));
      const props = analyzeAppRenamableProperties(files, unitSpansByFile);
      const graph = analyzeAppCrossFileGraph(files, String(params.html || ''), unitSpansByFile);
      return { ok: true, properties: props, graph };
    }
    case 'app-global-rename': {
      const files = (params.files || []).map((f) => ({
        code: String(f.code || ''),
        path: f.path ?? null,
        editable: f.editable !== false,
      }));
      const r = applyAppGlobalRenames(files, params.renames || {});
      const outFiles = files.map((f, i) => {
        const m = r.maps[i];
        const whereIn = (params.where_by_file || [])[i] || {};
        const whereOut = {};
        for (const [uid, w] of Object.entries(whereIn)) {
          if (w && w.start != null && w.end != null) whereOut[uid] = { start: m(w.start), end: m(w.end) };
        }
        const propsIn = (params.property_proposals_by_file || [])[i] || [];
        const propsOut = propsIn.map((p) => (p && p.start != null && p.end != null ? { ...p, start: m(p.start), end: m(p.end) } : p));
        return { code: r.codes[i], where: whereOut, property_proposals: propsOut };
      });
      return { ok: true, files: outFiles, applied: r.applied, skipped: r.skipped };
    }
    case 'app-property-plan': {
      // Key families across all of an app's scripts; edits per file.
      const files = (params.files || []).map((f) => ({ code: String(f.code || ''), path: f.path ?? null, editable: f.editable !== false }));
      const r = renameAppProperties(files, params.proposals || [], { closed: params.closed !== false });
      return { ok: true, edits: r.files.map((f) => f.edits), applied: r.applied, families: r.families, skipped: r.skipped };
    }
    case 'structural-assemble-finish':
      return finishAssembly(params, params.prepared, params.property_edits || [], params.properties || { applied: {}, families: [], skipped: {} });
    case 'script-globals':
      return { ok: true, ...scriptGlobals(String(params.code || '')) };
    case 'verify-runtime':
      return checkRuntimeParity(params.orig_code || '', params.ren_code || '', params.options || {});
    case 'verify-contribution':
      // `POST /v1/map/verify`: a contributed `/v1/map` answer, checked statically (no model, nothing run).
      return verifyContributionRpc(params);
    default:
      return { ok: false, error: `Unknown RPC method: ${method}` };
  }
}

// Assembly of one asset, in two halves around its property keys (planned for the file alone, or
// with the app's other scripts). Everything `prepareAssembly` returns is plain data.
function prepareAssembly(params) {
  const liftedCode = String(params.lifted_code || params.shipped || '');
  const unitResults = params.unit_results || {};
  const unitSpans = params.unit_spans || {};
  // Outermost, non-overlapping units whose recorded text is exactly their span of the lifted code.
  const spans = Object.values(unitSpans).filter(sp => sp && sp.end > sp.start).sort((a, b) => a.start - b.start || b.end - a.end);
  const chosen = [];
  let cursor = 0;
  let spliceMismatch = 0;
  for (const sp of spans) {
    if (sp.start < cursor) continue;
    const expectedSlice = typeof sp.raw_code === 'string' ? sp.raw_code : sp.code;
    if (typeof expectedSlice === 'string' && liftedCode.slice(sp.start, sp.end) !== expectedSlice) { spliceMismatch++; continue; }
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
      const rawFallback = liftedCode.slice(sp.start, sp.end);
      let piece = pick(unitResults[sp.id]);
      if (piece != null && sp.wrapper_kind) {
        piece = unwrapSyntheticUnitCode(piece, sp.wrapper_kind);
      }
      if (piece == null) piece = rawFallback;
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
  // Top-level names the page's other scripts share keep their names, and are not taken.
  const foreignGlobals = Array.isArray(params.foreign_globals) ? new Set(params.foreign_globals) : null;

  // Names, resolved to bindings from each proposing unit's position; both versions must accept
  // the same set, and the verified one is checked over the whole file.
  // Also re-detect canonical Webpack 5 runtime bindings directly on each spliced version so
  // outer bootstrap bindings (`__webpack_modules__`, `chunkId` in `n.O.j`, mixed-unit `n.d`/`n.o`)
  // get exact position-anchored rank-3 proposals immune to earlier unit splice length shifts.
  const wpProposalsFor = (codeStr) => {
    const det = identifyWebpack5Runtime(codeStr);
    const occ = new Map();
    const out = [];
    for (const r of det.runtimeRenames) {
      // Only target bindings that are still minified/disambiguated (`e`, `t_1`, etc.)
      if (r.from.length > 2 && !/^[A-Za-z_$][\w$]{0,1}_\d+$/.test(r.from)) continue;
      const sig = `${r.role}|${r.from}|${r.to}`;
      const idx = occ.get(sig) || 0;
      occ.set(sig, idx + 1);
      out.push({ key: `wp5|${sig}|${idx}`, from: r.from, to: r.to, pos: r.pos, rank: 3 });
    }
    return out;
  };
  const wpVerified = wpProposalsFor(verified.code);
  const wpDisplay = wpProposalsFor(display.code);
  const proposalsFor = (version, wpList, keys) => [
    ...(params.symbol_renames || [])
      .filter(p => p && (!keys || keys.has(p.key)))
      .map(p => ({ ...p, anchor: p.unit ? version.where[p.unit]?.start : undefined }))
      .filter(p => !p.unit || p.anchor != null),
    ...wpList.filter(p => !keys || keys.has(p.key)),
  ];
  const runScopedPair = (allowedKeys) => {
    let curKeys = allowedKeys ? new Set(allowedKeys) : null;
    let curRv;
    let curRd;
    for (let round = 0; round < 3; round++) {
      curRv = applyScopedRenames(verified.code, proposalsFor(verified, wpVerified, curKeys), { foreignGlobals });
      curRd = applyScopedRenames(display.code, proposalsFor(display, wpDisplay, new Set(Object.keys(curRv.applied))), { foreignGlobals });
      if (Object.keys(curRd.applied).length === Object.keys(curRv.applied).length) break;
      curKeys = new Set(Object.keys(curRd.applied));
    }
    return { rv: curRv, rd: curRd };
  };
  let { rv, rd } = runScopedPair(null);
  let renameCheck = rv.ok ? checkWholeFile(verified.code, rv.code) : { ok: false, error: rv.error, clauses: [] };
  const culpritSkipped = {};
  // Do not discard all valid file-wide renames when a single colliding rename causes a whole-file
  // equivalence mismatch (e.g. alpha_binder_capture): drop only the offending rename keys and
  // re-verify full formal equivalence over the whole file.
  if (!renameCheck.ok && rv.ok && Object.keys(rv.applied || {}).length > 1) {
    const keyToFrom = new Map();
    for (const p of proposalsFor(verified, wpVerified, null)) {
      if (p?.key && p?.from && !keyToFrom.has(p.key)) keyToFrom.set(p.key, p.from);
    }
    let activeKeys = new Set(Object.keys(rv.applied));
    for (let retry = 0; retry < 3 && !renameCheck.ok && activeKeys.size > 1; retry++) {
      const badNames = new Set();
      for (const cl of (renameCheck.clauses || [])) {
        if (cl?.orig_name) badNames.add(String(cl.orig_name));
        if (cl?.ren_name) badNames.add(String(cl.ren_name));
      }
      const culprits = [];
      for (const k of activeKeys) {
        const appliedTo = rv.applied[k];
        const origFrom = keyToFrom.get(k);
        if ((appliedTo && badNames.has(appliedTo)) || (origFrom && badNames.has(origFrom))) {
          culprits.push(k);
        }
      }
      if (!culprits.length || culprits.length >= activeKeys.size) break;
      for (const k of culprits) {
        activeKeys.delete(k);
        culpritSkipped[k] = { wanted: rv.applied[k], reason: `whole_file_${renameCheck.error || 'equivalence_failed'}` };
      }
      ({ rv, rd } = runScopedPair(activeKeys));
      renameCheck = rv.ok ? checkWholeFile(verified.code, rv.code) : { ok: false, error: rv.error, clauses: [] };
    }
  }
  if (Object.keys(culpritSkipped).length) {
    rv = { ...rv, skipped: { ...(rv.skipped || {}), ...culpritSkipped } };
  }
  const displayCheckOk = rd.ok && (
    display.code === verified.code
      ? renameCheck.ok
      : checkWholeFile(display.code, rd.code).ok
  );
  const renamed = renameCheck.ok && displayCheckOk;
  let finalDisplayCode = renamed ? rd.code : display.code;
  let bindingMap = renamed ? rd.map : (o) => o;
  const dedup = deduplicateDisjointNumericSuffixes(finalDisplayCode, {
    origCode: liftedCode || undefined,
  });
  if (dedup.ok && dedup.edits.length) {
    finalDisplayCode = dedup.code;
    const prevMap = bindingMap;
    bindingMap = (o) => dedup.map(prevMap(o));
  }
  const where = {};
  for (const [id, w] of Object.entries(display.where)) where[id] = { start: bindingMap(w.start), end: bindingMap(w.end) };
  // Property names: each proposal votes for the key families with a site in the unit that
  // proposed it (its range in the display code). For nested units that were spliced inside an
  // enclosing outermost unit, resolve to the enclosing unit's span rather than dropping `{start, end}`
  // and voting file-wide.
  const resolveUnitWhere = (uid) => {
    if (!uid) return null;
    if (where[uid]) return where[uid];
    const sp = unitSpans[uid];
    if (sp && Number.isInteger(sp.start) && Number.isInteger(sp.end)) {
      const enc = chosen.find((c) => c.start <= sp.start && c.end >= sp.end);
      if (enc && where[enc.id]) return where[enc.id];
    }
    return null;
  };
  const propertyProposals = (params.property_renames || []).filter(Boolean).map((p) => {
    const w = resolveUnitWhere(p.unit);
    return w ? { ...p, start: w.start, end: w.end } : p;
  });
  return {
    display_code: finalDisplayCode,
    where,
    chosen: chosen.map((sp) => sp.id),
    renames: renamed ? rv.applied : {},
    property_proposals: propertyProposals,
    whole_file: {
      splice_checked_units: chosen.length,
      splice_mismatches: spliceMismatch,
      renames_applied: renamed ? Object.keys(rv.applied).length : 0,
      renames_adjusted: Object.keys(rv.adjusted || {}).length,
      renames_skipped: rv.skipped || {},
      locals_moved: rv.locals_moved || 0,
      rename_check: renameCheck.ok ? 'passed' : `failed: ${renameCheck.error}`,
    },
  };
}

// The renamed file with its property edits, its module views and its source maps.
function finishAssembly(params, prepared, propertyEdits, props) {
  const shipped = String(params.shipped || '');
  const filename = String(params.filename || 'app.js');
  const rawModules = Array.isArray(params.modules) ? params.modules : [];
  const fallbackPath = params.default_virtual_path || 'src/app.js';
  let displayCode = prepared.display_code;
  let at = (o) => o;
  if (propertyEdits.length) ({ code: displayCode, map: at } = applyEdits(displayCode, propertyEdits));
  const where = prepared.where;
  const pretty = (code) => {
    const ast = safeParseAst(code);
    return ast ? babelGenerate(ast, { retainLines: false, compact: false }).code : code;
  };
  const displayAst = safeParseAst(displayCode);
  const finalCode = displayAst ? babelGenerate(displayAst, { retainLines: false, compact: false }).code : displayCode;
  const topLevelSpans = new Set(
    (displayAst?.program?.body || [])
      .filter((stmt) => Number.isInteger(stmt.start) && Number.isInteger(stmt.end))
      .map((stmt) => `${stmt.start}:${stmt.end}`),
  );
  const wholeFile = {
    ...prepared.whole_file,
    properties_renamed: propertyEdits.length ? props.applied : {},
    property_families_renamed: propertyEdits.length ? props.families.length : 0,
    properties_skipped: props.skipped || {},
  };

  // Module views: slices of the renamed file (each module's units, the rest in the last one).
  let outModules = [];
  const typeMap = (params.type_registry || {}).types || {};
  if (rawModules.length <= 1) {
    const only = rawModules[0] || null;
    const slots = [];
    for (const uid of (only?.unitIds || [])) {
      const w = where[uid];
      const sp = params.unit_spans?.[uid];
      if (!w) continue;
      slots.push({
        unitId: uid,
        name: sp?.name || '',
        displayStart: at(w.start),
        displayEnd: at(w.end),
        ...(Number.isInteger(sp?.shipped_start) && Number.isInteger(sp?.shipped_end)
          ? { start: sp.shipped_start, end: sp.shipped_end }
          : {}),
      });
    }
    outModules = [{
      id: only?.id || 'mod_0',
      path: only?.path || fallbackPath,
      parentAsset: filename,
      summary: only?.summary || null,
      code: finalCode,
      lineCount: finalCode.split('\n').length,
      charCount: finalCode.length,
      ...(slots.length ? { slots } : {}),
    }];
  } else {
    const slice = (start, end) => displayCode.slice(at(start), at(end));
    const owned = new Set();
    let slicedNestedUnit = false;
    // Library modules whose every unit was settled from one file of the package are that file, as
    // the package wrote it (often its TypeScript source), mapped token by token through the index
    // entries' positions.
    const libraryModules = new Map((params.library_modules || []).map((l) => [l.module_id, l]));
    const liftedForMap = String(params.lifted_code || '');
    for (const m of rawModules) {
      const lib = libraryModules.get(m.id);
      if (lib && typeof lib.source === 'string' && liftedForMap) {
        const spans = params.unit_spans || {};
        const units = (lib.units || []).map((u) => ({ ...u, start: spans[u.uid]?.start, end: spans[u.uid]?.end })).filter((u) => Number.isInteger(u.start));
        const { map, mapped } = libraryModuleMap(lib.source, liftedForMap, units, { path: m.path });
        if (mapped && lexJs(lib.source)) {
          for (const uid of m.unitIds || []) owned.add(uid);
          outModules.push({ id: m.id, path: m.path, code: lib.source, map, library: true });
          continue;
        }
      }
      const parts = [];
      const slices = [];
      let genPos = 0;
      const pushPart = (text, rawStart = 0, rawEnd = 0) => {
        if (parts.length) genPos += 2;
        if (rawEnd > rawStart) slices.push({ genStart: genPos, text, rawStart, rawEnd });
        parts.push(text);
        genPos += text.length;
      };
      if (m.summary) pushPart(`/** ${m.summary} */`);
      const modUnitIds = m.unitIds || [];
      for (const [, trec] of Object.entries(typeMap)) {
        if (trec?.name && (trec.unitIds || []).some(id => modUnitIds.includes(id))) {
          pushPart(`/** @typedef {{ ${(trec.fields || []).slice(0, 16).map(f => `${f}: *`).join(', ')} }} ${trec.name} */`);
        }
      }
      const slots = [];
      for (const uid of modUnitIds) {
        const w = where[uid];
        if (!w) continue;
        owned.add(uid);
        const rawStart = at(w.start);
        const rawEnd = at(w.end);
        if (topLevelSpans.size && !topLevelSpans.has(`${rawStart}:${rawEnd}`)) {
          // Check trimmed bounds (whitespace/semicolons) before flagging a lexical-scope hoist.
          const trimmed = displayCode.slice(rawStart, rawEnd).trim();
          const lead = displayCode.slice(rawStart, rawEnd).indexOf(trimmed);
          const ts = rawStart + Math.max(0, lead);
          const te = ts + trimmed.length;
          const matchesTopLevel = (displayAst?.program?.body || []).some(
            (stmt) => Number.isInteger(stmt.start) && Number.isInteger(stmt.end)
              && stmt.start <= ts && stmt.end >= te
              && (ts - stmt.start) <= 2 && (stmt.end - te) <= 2,
          );
          if (!matchesTopLevel) slicedNestedUnit = true;
        }
        const piece = displayCode.slice(rawStart, rawEnd);
        if (piece.trim()) {
          pushPart(pretty(piece), rawStart, rawEnd);
          const sp = params.unit_spans?.[uid];
          slots.push({
            unitId: uid,
            name: sp?.name || '',
            displayStart: rawStart,
            displayEnd: rawEnd,
            ...(Number.isInteger(sp?.shipped_start) && Number.isInteger(sp?.shipped_end)
              ? { start: sp.shipped_start, end: sp.shipped_end }
              : {}),
          });
        }
      }
      if (parts.length) {
        const modCode = parts.join('\n\n');
        outModules.push({
          id: m.id,
          path: m.path || `src/${m.id}.js`,
          parentAsset: filename,
          summary: m.summary || null,
          code: modCode,
          lineCount: modCode.split('\n').length,
          charCount: modCode.length,
          slots,
          _parts: parts,
          _slices: slices,
          _genPos: genPos,
        });
      }
    }
    // Everything outside the units (wrappers, entry statements) goes with the last module.
    const entrySpans = [];
    let cursor2 = 0;
    for (const id of prepared.chosen) {
      const w = where[id];
      if (!owned.has(id)) continue;
      const rs = at(cursor2);
      const re = at(w.start);
      const seg = displayCode.slice(rs, re);
      if (seg.trim()) entrySpans.push({ rs, re, seg });
      cursor2 = w.end;
    }
    const tailRs = at(cursor2);
    const tail = displayCode.slice(tailRs);
    if (tail.trim()) entrySpans.push({ rs: tailRs, re: displayCode.length, seg: tail });
    if (entrySpans.length) {
      // The rest goes with the last module of the app's own code (library files stay as written).
      const own = [...outModules].reverse().find((m) => !m.library);
      if (own) {
        let firstEntry = true;
        for (const es of entrySpans) {
          const text = es.seg.trim();
          const lead = es.seg.indexOf(text);
          own.code += (firstEntry ? '\n\n' : '\n') + text;
          firstEntry = false;
          own._slices.push({ genStart: own.code.length - text.length, text, rawStart: es.rs + lead, rawEnd: es.rs + lead + text.length });
        }
      } else {
        let eCode = '';
        const eSlices = [];
        for (const es of entrySpans) {
          const text = es.seg.trim();
          const lead = es.seg.indexOf(text);
          if (eCode) eCode += '\n';
          eSlices.push({ genStart: eCode.length, text, rawStart: es.rs + lead, rawEnd: es.rs + lead + text.length });
          eCode += text;
        }
        outModules.push({
          id: 'mod_entry',
          path: fallbackPath,
          parentAsset: filename,
          summary: null,
          code: eCode,
          lineCount: eCode.split('\n').length,
          charCount: eCode.length,
          _slices: eSlices,
        });
      }
    }
    // Preserve clean, parseable per-module workspace views (`splitModules`) WITH exact `slots`
    // before checking whether the executable `source_map` must stay single-file for enclosing
    // closures (IIFE/Webpack lexical scopes) or ESM `import`/`export` bindings.
    const hasLibrary = outModules.some((m) => m.library);
    const isEsmModule = (displayAst?.program?.body || []).some(
      (stmt) => stmt.type === 'ImportDeclaration' || String(stmt.type || '').startsWith('Export'),
    );
    const allParseCleanly = outModules.length > 1 && outModules.every((m) => m.library || safeParseAst(m.code));
    const splitWorkspaceModules = allParseCleanly ? outModules.map((m) => ({ ...m })) : null;
    if (!allParseCleanly || ((slicedNestedUnit || isEsmModule) && !hasLibrary)) {
      const single = outModules.length === 1 ? outModules[0] : null;
      outModules = [{
        id: single?.id || 'mod_0',
        path: single?.path || fallbackPath,
        parentAsset: filename,
        ...(single?.summary ? { summary: single.summary } : {}),
        ...(Array.isArray(single?.slots) && single.slots.length ? { slots: single.slots } : {}),
        code: finalCode,
        lineCount: finalCode.split('\n').length,
        charCount: finalCode.length,
      }];
    } else if (outModules.length > 1) {
      const displayTokens = lexJs(displayCode);
      for (const m of outModules) {
        if (!m.library && m._slices?.length) {
          m.map = buildDisplaySliceMap({ path: m.path, modCode: m.code, slices: m._slices, displayCode, displayTokens });
        }
      }
    }
    var preservedSplitModules = splitWorkspaceModules;
  }
  if (!outModules.length) outModules = [{ id: 'mod_0', path: fallbackPath, parentAsset: filename, code: finalCode, lineCount: finalCode.split('\n').length, charCount: finalCode.length }];

  // Ensure every output module has a unique virtual path; duplicate paths collapse in GenMapping.
  const dedupePaths = (mods) => {
    const usedPaths = new Set();
    for (const m of mods) {
      let p = String(m.path || fallbackPath);
      if (usedPaths.has(p)) {
        const dot = p.lastIndexOf('.');
        const stem = dot > p.lastIndexOf('/') ? p.slice(0, dot) : p;
        const ext = dot > p.lastIndexOf('/') ? p.slice(dot) : '';
        let n = 2;
        while (usedPaths.has(`${stem}_${n}${ext}`)) n++;
        p = `${stem}_${n}${ext}`;
        m.path = p;
      }
      usedPaths.add(p);
    }
  };
  dedupePaths(outModules);
  if (preservedSplitModules) dedupePaths(preservedSplitModules);

  const mapChain = [];
  const liftedForChain = typeof params.lifted_code === 'string' && params.lifted_code ? params.lifted_code : null;
  const deobfCode = typeof params.deobf_code === 'string' && params.deobf_code ? params.deobf_code : null;
  const deobfMap = params.deobf_map && typeof params.deobf_map === 'object' ? params.deobf_map : null;
  if (liftedForChain && liftedForChain !== shipped && liftedForChain !== deobfCode) {
    mapChain.push({ code: liftedForChain, sameIdentifiers: true });
  }
  if (deobfCode && deobfMap) {
    mapChain.push({ code: deobfCode, map: deobfMap });
  } else if (liftedForChain && liftedForChain !== shipped && !mapChain.length) {
    mapChain.push({ code: liftedForChain, sameIdentifiers: true });
  }

  const built = buildShippedMap({
    shipped,
    file: filename.split('/').pop() || 'shipped.js',
    modules: outModules.map(m => ({ path: m.path, code: m.code, ...(m.map ? { map: m.map } : {}) })),
    chain: mapChain.length ? mapChain : null,
  });
  const readable = outModules.map(m => ({
    virtualPath: m.path,
    map: buildReadableMap({ recovered: m.code, recoveredPath: m.path, shipped, shippedPath: filename, includeShippedContent: true, map: m.map || null, chain: mapChain.length ? mapChain : null }),
  }));
  const exposedModules = (preservedSplitModules && preservedSplitModules.length > 1 ? preservedSplitModules : outModules)
    .map(({ map, _parts, _slices, _genPos, ...m }) => m);
  return {
    ok: Boolean(built.map),
    code: finalCode,
    modules: exposedModules,
    source_map: built.map,
    source_map_report: built.report,
    readable,
    renames: prepared.renames,
    whole_file: wholeFile,
  };
}

/** Serve line-delimited JSON-RPC on stdin/stdout (what `node_rpc_pool.py` talks to). */
export function serveStdio(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch (err) {
      output.write(JSON.stringify({ id: null, ok: false, error: `bad_json: ${err.message}` }) + '\n');
      return;
    }
    try {
      const result = await dispatch(req.method, req.params || {});
      output.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
    } catch (err) {
      output.write(JSON.stringify({ id: req.id, ok: false, error: String(err?.message || err) }) + '\n');
    }
  });
  return rl;
}

function isMainScript() {
  // Bundled into another program (one file for every module), this module is never the script.
  if (typeof process === 'undefined' || !process.argv?.[1] || path.basename(process.argv[1]) !== 'ast_rpc_daemon.mjs') return false;
  if (typeof import.meta.url !== 'string' || !import.meta.url.startsWith('file:')) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
}

// Started as a script (the Python pool's warm workers): serve stdin. Imported: only `dispatch`.
if (isMainScript()) serveStdio();
