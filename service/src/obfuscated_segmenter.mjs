#!/usr/bin/env node
/**
 * 4-Layer Hierarchical Segmenter for >65K & Heavily Obfuscated Codebases (Web-Deminify v10).
 *
 * Handles arbitrary bundles even when `webcrack` cannot unwind custom/commercial obfuscators
 * or when single statements/dispatchers exceed the model's context window:
 *
 *   Layer 1 — Recursive Wrapper Peeling + Multi-Declarator Splitting:
 *     Unwraps nested UMD / IIFE shells (`!function(){...}()`, `(function(w){...})(window)`)
 *     and splits giant comma-chained `var a = ..., b = ..., c = ...;` statements into individual
 *     order-indexed AST statements (preserving `orig_order` for exact execution order on rebundle).
 *
 *   Layer 2 — Shared Decoder Extraction + Sandboxed Pure-Call Glossary (Zero Behavioral Risk):
 *     Detects high-fan-in pure string/table/proxy decoder helpers and evaluates literal-argument
 *     calls inside a strict `node:vm` sandbox (no I/O, 50ms timeout). Emits a read-only
 *     `decoder_glossary` (`_0x4a2f(0x1b3) => "fetchUserProfile"`) attached to each slice prompt.
 *
 *   Layer 3 — Call-Graph + Shared-State Community Clustering & Coupled-Neighbor Context:
 *     Builds the Call + Reference + Shared-Property affinity graph, collapses Tarjan SCCs,
 *     agglomerates cohesive communities up to `maxSegmentChars`, preserves `orig_order` for
 *     rebundling, and computes top-K `coupled_neighbors` (compact `<450`-char skeletons + shared
 *     symbols of strongly overlapping segments) so every segment sees relevant cross-segment context!
 *
 *   Layer 4 — Sub-Unit Semantic Slicing with Skeletonized Enclosing Scopes (for Single >65K Units):
 *     Never falls back to crude middle-truncation:
 *       - Giant ClassDeclaration: clusters methods by shared `this.prop` access + compact Class Skeleton
 *       - Giant CFF `while (true) { switch (state) { ... } }` / VM Dispatcher: builds Case-Arm CFG
 *         (`state = nextState` edges), partitions into connected state-machine regions + State Skeleton
 *       - Giant Nested Function / Closure: slices along Lexical Scope Tree + Skeletonized Outer Scope
 *         (collapsing sibling bodies to `{ /* ... *\/ }` while preserving all outer bindings & signatures)
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import beautify from 'js-beautify';
import { runIsolated } from './isolated_execution.mjs';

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

function genCode(node) {
  return beautify.js(generate(node, { comments: true, compact: false }).code, {
    indent_size: 2,
    preserve_newlines: true,
    max_preserve_newlines: 2,
  });
}

function extractDeclaredIds(stmt) {
  const decls = new Set();
  const collectPat = (pat) => {
    if (!pat) return;
    if (t.isIdentifier(pat)) decls.add(pat.name);
    else if (t.isObjectPattern(pat)) {
      for (const p of pat.properties) {
        if (t.isRestElement(p)) collectPat(p.argument);
        else collectPat(p.value);
      }
    } else if (t.isArrayPattern(pat)) {
      for (const el of pat.elements) collectPat(el);
    } else if (t.isAssignmentPattern(pat)) collectPat(pat.left);
    else if (t.isRestElement(pat)) collectPat(pat.argument);
  };
  const inner = (t.isExportNamedDeclaration(stmt) || t.isExportDefaultDeclaration(stmt)) ? stmt.declaration : stmt;
  if (!inner) return decls;
  if ((t.isFunctionDeclaration(inner) || t.isClassDeclaration(inner)) && inner.id) {
    decls.add(inner.id.name);
  } else if (t.isVariableDeclaration(inner)) {
    for (const d of inner.declarations || []) collectPat(d.id);
  }
  return decls;
}

/**
 * Layer 1: Recursively unwrap nested IIFE / UMD shells AND split giant multi-declarator
 * `var a = ..., b = ..., c = ...;` statements into independent order-indexed statements.
 */
export function peelWrappersAndSplitDecls(ast, { maxPeelDepth = 4 } = {}) {
  let stmts = ast.program.body;
  let peelCount = 0;

  while (peelCount < maxPeelDepth && stmts.length === 1 && t.isExpressionStatement(stmts[0])) {
    let expr = stmts[0].expression;
    while (t.isUnaryExpression(expr) && (expr.operator === '!' || expr.operator === '+' || expr.operator === 'void')) {
      expr = expr.argument;
    }
    if (t.isSequenceExpression(expr) && expr.expressions.length === 1) {
      expr = expr.expressions[0];
    }
    if (!t.isCallExpression(expr)) break;
    let callee = expr.callee;
    while (t.isParenthesizedExpression?.(callee)) callee = callee.expression;
    // Handle UMD `(function(root, factory){ ... })(this, function(){ ... })` -> peel inner factory if large!
    let innerBody = null;
    if ((t.isArrowFunctionExpression(callee) || t.isFunctionExpression(callee)) && t.isBlockStatement(callee.body)) {
      const factoryArg = (expr.arguments || []).find(
        (a) => (t.isFunctionExpression(a) || t.isArrowFunctionExpression(a)) && t.isBlockStatement(a.body) && a.body.body.length >= 4
      );
      if (factoryArg && callee.body.body.length <= 6) {
        innerBody = factoryArg.body.body;
      } else if (
        callee.body.body.length >= 3 ||
        (callee.body.body.length === 1 && t.isExpressionStatement(callee.body.body[0]))
      ) {
        innerBody = callee.body.body;
      }
    }
    if (!innerBody) break;
    stmts = innerBody;
    peelCount++;
  }

  // Split giant comma-chained `var a = ..., b = ..., c = ...;` statements (>= 3 declarators)
  const expanded = [];
  let splitDeclCount = 0;
  for (const s of stmts) {
    if (t.isVariableDeclaration(s) && s.declarations.length >= 3) {
      splitDeclCount += s.declarations.length;
      for (const decl of s.declarations) {
        expanded.push(t.variableDeclaration(s.kind, [decl]));
      }
    } else if (t.isExpressionStatement(s) && t.isSequenceExpression(s.expression) && s.expression.expressions.length >= 4) {
      for (const ex of s.expression.expressions) {
        expanded.push(t.expressionStatement(ex));
      }
    } else {
      expanded.push(s);
    }
  }

  return { stmts: expanded, peelCount, splitDeclCount };
}

/**
 * Layer 2: Detect high-fan-in pure string/table/proxy decoders and evaluate literal-argument
 * calls inside an isolated `node:vm` sandbox (zero I/O, 50ms timeout) to build a read-only
 * `decoder_glossary` (`fnName(arg) => "decodedString"`).
 */
export function extractDecoderGlossary(stmts, { maxCalls = 120, timeoutMs = 60 } = {}) {
  // Count call-site fan-in with literal arguments (`fn(0x1a)`, `fn(12, "k")`)
  const literalCalls = new Map(); // fnName -> Map<callKey, { args, code }>
  const declStmtByName = new Map(); // fnName -> stmt index
  const stmtCodeCache = new Map();

  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    for (const d of extractDeclaredIds(s)) declStmtByName.set(d, i);
  }

  // Walk AST statements to collect literal-arg calls
  const progAst = t.file(t.program(stmts));
  traverse(progAst, {
    CallExpression(p) {
      if (!t.isIdentifier(p.node.callee)) return;
      const fnName = p.node.callee.name;
      if (!declStmtByName.has(fnName)) return;
      const args = p.node.arguments || [];
      if (args.length < 1 || args.length > 3) return;
      if (!args.every((a) => t.isNumericLiteral(a) || t.isStringLiteral(a))) return;
      const argVals = args.map((a) => a.value);
      const rawCall = `${fnName}(${args.map((a) => (t.isStringLiteral(a) ? JSON.stringify(a.value) : (a.extra?.raw || String(a.value)))).join(', ')})`;
      if (!literalCalls.has(fnName)) literalCalls.set(fnName, new Map());
      const m = literalCalls.get(fnName);
      if (m.size < maxCalls && !m.has(rawCall)) {
        m.set(rawCall, { fnName, argVals, rawCall });
      }
    },
  });

  // Pick candidate decoders: fan-in >= 4 OR looks like obfuscator decoder (`_0x...` / `_dec` / `str`)
  const decoderFns = [];
  for (const [fnName, callMap] of literalCalls.entries()) {
    if (callMap.size >= 4 || (/^_0x[0-9a-f]+$|^_dec|^_str/i.test(fnName) && callMap.size >= 2)) {
      decoderFns.push(fnName);
    }
  }
  if (!decoderFns.length) {
    return { glossary: {}, decoder_fns: [], evaluated_count: 0 };
  }

  // Collect transitive dependency statements of candidate decoders (excluding DOM/network/side-effect code!)
  const neededStmtIdxs = new Set();
  const queue = [];
  for (const fn of decoderFns) {
    const idx = declStmtByName.get(fn);
    if (idx !== undefined && !neededStmtIdxs.has(idx)) {
      neededStmtIdxs.add(idx);
      queue.push(idx);
    }
  }
  // Also include small top-level array/string-rotator IIFEs that precede decoders (e.g. `(function(arr, n){ ... })(_arr, 0x123)`)
  const maxDecIdx = Math.max(...neededStmtIdxs, 0);
  for (let i = 0; i <= Math.min(stmts.length - 1, maxDecIdx + 2); i++) {
    const sc = stmtCodeCache.get(i) || generate(stmts[i], { compact: true }).code;
    stmtCodeCache.set(i, sc);
    if (sc.length <= 16000 && /\b(?:push|shift|parseInt|fromCharCode|atob)\b/.test(sc) && !/\b(?:document|window|fetch|XMLHttpRequest|localStorage|require|process)\b/.test(sc)) {
      neededStmtIdxs.add(i);
      queue.push(i);
    }
  }
  while (queue.length && neededStmtIdxs.size < 24) {
    const idx = queue.shift();
    const s = stmts[idx];
    const subCode = stmtCodeCache.get(idx) || generate(s, { compact: true }).code;
    stmtCodeCache.set(idx, subCode);
    for (const m of subCode.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
      const refIdx = declStmtByName.get(m[1]);
      if (refIdx !== undefined && !neededStmtIdxs.has(refIdx)) {
        const rc = stmtCodeCache.get(refIdx) || generate(stmts[refIdx], { compact: true }).code;
        stmtCodeCache.set(refIdx, rc);
        if (rc.length <= 24000 && !/\b(?:document|fetch|XMLHttpRequest|process|require|child_process|fs)\b/.test(rc)) {
          neededStmtIdxs.add(refIdx);
          queue.push(refIdx);
        }
      }
    }
  }

  const preambleStmts = [...neededStmtIdxs].sort((a, b) => a - b).map((i) => stmts[i]);
  const preambleCode = preambleStmts.map((s) => generate(s, { compact: false }).code).join('\n');
  if (preambleCode.length > 60000) {
    return { glossary: {}, decoder_fns: decoderFns, evaluated_count: 0 };
  }

  try {
    const result = runIsolated('decoder', { preambleCode, calls: decoderFns.map((name) =>
      [name, [...literalCalls.get(name).values()]]), maxCalls, timeoutMs });
    return { ...result, decoder_fns: decoderFns };
  } catch (error) {
    // Static segmentation remains usable when execution is unavailable. Never run on the host.
    return { glossary: {}, decoder_fns: decoderFns, evaluated_count: 0, skipped_reason: error.message };
  }
}

/**
 * Build a compact `<450`-char structural skeleton of a segment (exports, signatures, key strings, shared props)
 * so strongly-coupled neighboring segments get rich cross-segment context without blowing the token window!
 */
function buildSegmentSkeleton(segCode, { decls = [], props = [], strings = [], maxChars = 420 } = {}) {
  const sigs = [];
  try {
    const ast = parseSafe(segCode);
    for (const st of ast.program.body) {
      const inner = (t.isExportNamedDeclaration(st) || t.isExportDefaultDeclaration(st)) ? st.declaration : st;
      if (t.isFunctionDeclaration(inner) && inner.id) {
        const ps = (inner.params || []).map((p) => (t.isIdentifier(p) ? p.name : '_')).join(', ');
        sigs.push(`fn ${inner.id.name}(${ps})`);
      } else if (t.isClassDeclaration(inner) && inner.id) {
        const ms = (inner.body?.body || [])
          .filter((m) => t.isClassMethod(m) && t.isIdentifier(m.key))
          .map((m) => m.key.name)
          .slice(0, 8);
        sigs.push(`class ${inner.id.name}{${ms.join(',')}}`);
      } else if (t.isVariableDeclaration(inner)) {
        for (const d of inner.declarations || []) {
          if (t.isIdentifier(d.id)) {
            if (t.isFunctionExpression(d.init) || t.isArrowFunctionExpression(d.init)) {
              const ps = (d.init.params || []).map((p) => (t.isIdentifier(p) ? p.name : '_')).join(', ');
              sigs.push(`const ${d.id.name}=(${ps})=>...`);
            } else if (sigs.length < 10) {
              sigs.push(`var ${d.id.name}`);
            }
          }
        }
      }
      if (sigs.length >= 12) break;
    }
  } catch {}
  const parts = [];
  if (sigs.length) parts.push(`sigs:[${sigs.slice(0, 10).join('; ')}]`);
  else if (decls.length) parts.push(`decls:[${decls.slice(0, 10).join(', ')}]`);
  if (props.length) parts.push(`props:[${props.slice(0, 8).join(', ')}]`);
  if (strings.length) parts.push(`strings:[${strings.slice(0, 6).map((s) => JSON.stringify(s)).join(', ')}]`);
  return parts.join(' | ').slice(0, maxChars);
}

/**
 * Layer 4: Subdivide ANY single AST statement that still exceeds `maxSegmentChars`
 * into skeleton-backed semantic sub-slices (NEVER crude middle-truncation!).
 *
 * Handles:
 *   4A. Giant `ClassDeclaration`: clusters methods by shared `this.prop` access + Class Skeleton
 *   4B. Giant CFF `while (true) { switch (state) { ... } }` or VM dispatcher: partitions Case-Arm CFG
 *       into connected state-machine regions + State Transition Skeleton
 *   4C. Giant Nested Function / Closure: slices along Lexical Scope Tree + Skeletonized Outer Scope
 */
export function subdivideOversizedUnit(stmt, { unitId = 'unit_0', maxSegmentChars = 24000 } = {}) {
  const fullCode = genCode(t.program([stmt]));
  if (fullCode.length <= maxSegmentChars) {
    return null;
  }

  const inner = (t.isExportNamedDeclaration(stmt) || t.isExportDefaultDeclaration(stmt)) ? stmt.declaration : stmt;

  // --- 4A: Giant ClassDeclaration -> Method-cohesion clusters + Class Skeleton ---
  if (t.isClassDeclaration(inner) && (inner.body?.body || []).length >= 4) {
    const className = inner.id?.name || 'AnonymousClass';
    const members = inner.body.body;
    const ctor = members.find((m) => t.isClassMethod(m) && m.kind === 'constructor');
    const methods = members.filter((m) => m !== ctor);
    const ctorFields = new Set();
    if (ctor) {
      traverse(t.file(t.program([t.classDeclaration(t.identifier(className), null, t.classBody([ctor]))])), {
        MemberExpression(p) {
          if (t.isThisExpression(p.node.object) && !p.node.computed && t.isIdentifier(p.node.property)) {
            ctorFields.add(p.node.property.name);
          }
        },
      });
    }
    const allMethodSigs = methods
      .map((m) => (t.isIdentifier(m.key) ? `${m.key.name}(${(m.params || []).map((p) => (t.isIdentifier(p) ? p.name : '_')).join(',')})` : null))
      .filter(Boolean);
    const skeleton = `class ${className} { fields: ${[...ctorFields].join(', ')}; methods: ${allMethodSigs.join(', ')} }`;

    // Measure `this.prop` usage per method & cluster greedily by shared fields up to maxSegmentChars
    const mInfos = methods.map((m, idx) => {
      const mCode = genCode(t.program([t.classDeclaration(t.identifier(className), null, t.classBody([m]))]));
      const props = new Set();
      for (const pm of mCode.matchAll(/\bthis\.([A-Za-z_$][A-Za-z0-9_$]*)/g)) props.add(pm[1]);
      return { idx, node: m, code: mCode, len: mCode.length, props };
    });
    // Sort by primary `this.prop` affinity so methods operating on the same state group together
    const remaining = [...mInfos];
    const slices = [];
    while (remaining.length) {
      const seed = remaining.shift();
      const grp = [seed];
      let grpProps = new Set(seed.props);
      let grpLen = seed.len + skeleton.length;
      while (remaining.length) {
        let bestI = -1;
        let bestOverlap = -1;
        for (let i = 0; i < remaining.length; i++) {
          if (grpLen + remaining[i].len > maxSegmentChars) continue;
          let ov = 0;
          for (const pr of remaining[i].props) if (grpProps.has(pr)) ov++;
          if (ov > bestOverlap) {
            bestOverlap = ov;
            bestI = i;
          }
        }
        if (bestI < 0) break;
        const picked = remaining.splice(bestI, 1)[0];
        grp.push(picked);
        for (const pr of picked.props) grpProps.add(pr);
        grpLen += picked.len;
      }
      grp.sort((a, b) => a.idx - b.idx);
      const bodyNodes = ctor && slices.length === 0 ? [ctor, ...grp.map((x) => x.node)] : grp.map((x) => x.node);
      const sliceCode = `/* SKELETON: ${skeleton} */\n` + genCode(t.program([t.classDeclaration(t.identifier(className), inner.superClass || null, t.classBody(bodyNodes))]));
      slices.push({
        id: `${unitId}_cls_${slices.length}`,
        kind: 'class_method_cluster',
        parent_unit: unitId,
        skeleton,
        shared_props: [...grpProps].slice(0, 15),
        code: sliceCode,
        deps: slices.length > 0 ? [`${unitId}_cls_0`] : [],
      });
    }
    if (slices.length >= 2) {
      return { strategy: 'giant_class_method_clusters', skeleton, slices };
    }
  }

  // --- 4B: Giant CFF `while (true) { switch (state) { ... } }` or VM Dispatcher -> Case-Arm CFG Regions ---
  let giantSwitch = null;
  let switchStateVar = null;
  let enclosingFnName = 'dispatcher';
  const subFile = t.file(t.program([stmt]));
  traverse(subFile, {
    SwitchStatement(p) {
      if ((p.node.cases || []).length >= 6) {
        if (!giantSwitch || p.node.cases.length > giantSwitch.cases.length) {
          giantSwitch = p.node;
          if (t.isIdentifier(p.node.discriminant)) switchStateVar = p.node.discriminant.name;
          else if (t.isMemberExpression(p.node.discriminant) && t.isIdentifier(p.node.discriminant.object)) {
            switchStateVar = p.node.discriminant.object.name;
          }
          const fnP = p.findParent((pp) => t.isFunctionDeclaration(pp.node) || t.isFunctionExpression(pp.node));
          if (fnP?.node?.id?.name) enclosingFnName = fnP.node.id.name;
        }
      }
    },
  });

  if (giantSwitch && giantSwitch.cases.length >= 6) {
    // Extract each switch case's label & outgoing state transitions (`state = nextVal`)
    const cases = giantSwitch.cases.map((c, idx) => {
      const label = c.test ? (t.isNumericLiteral(c.test) || t.isStringLiteral(c.test) ? String(c.test.value) : generate(c.test).code) : 'default';
      const cCode = genCode(t.program([t.switchStatement(giantSwitch.discriminant, [c])]));
      const nextStates = new Set();
      if (switchStateVar) {
        const reAssign = new RegExp(`\\b${switchStateVar.replace(/\$/g, '\\$')}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([0-9]+|0x[0-9a-fA-F]+))`, 'g');
        for (const m of cCode.matchAll(reAssign)) {
          const nxt = m[1] || m[2] || m[3];
          if (nxt !== undefined) nextStates.add(String(nxt));
        }
      }
      return { idx, label, node: c, code: cCode, len: cCode.length, nextStates: [...nextStates] };
    });

    const labelToIdx = new Map(cases.map((c) => [c.label, c.idx]));
    const adj = cases.map(() => new Set());
    for (const c of cases) {
      for (const ns of c.nextStates) {
        const ti = labelToIdx.get(ns);
        if (ti !== undefined && ti !== c.idx) {
          adj[c.idx].add(ti);
          adj[ti].add(c.idx);
        }
      }
    }

    // Build compact CFG transition skeleton
    const cfgSummary = cases
      .slice(0, 40)
      .map((c) => `${c.label}->[${c.nextStates.slice(0, 3).join(',')}]`)
      .join(' ');
    const skeleton = `CFF Dispatcher ${enclosingFnName}(state=${switchStateVar || 'op'}, cases=${cases.length}): ${cfgSummary.slice(0, 320)}`;

    // BFS-connected CFG region packing bounded by maxSegmentChars
    const visited = new Set();
    const slices = [];
    for (let start = 0; start < cases.length; start++) {
      if (visited.has(start)) continue;
      const q = [start];
      visited.add(start);
      const grp = [];
      let grpLen = skeleton.length + 120;
      while (q.length) {
        const cur = q.shift();
        const cObj = cases[cur];
        if (grp.length > 0 && grpLen + cObj.len > maxSegmentChars) {
          visited.delete(cur); // Leave for next connected slice!
          continue;
        }
        grp.push(cObj);
        grpLen += cObj.len;
        for (const nb of adj[cur]) {
          if (!visited.has(nb)) {
            visited.add(nb);
            q.push(nb);
          }
        }
      }
      if (!grp.length) continue;
      grp.sort((a, b) => a.idx - b.idx);
      const swNode = t.switchStatement(giantSwitch.discriminant, grp.map((x) => x.node));
      const sliceCode = `/* ${skeleton} */\n/* Cases in slice: ${grp.map((x) => x.label).join(', ')} */\n` + genCode(t.program([swNode]));
      slices.push({
        id: `${unitId}_cfg_${slices.length}`,
        kind: 'cff_cfg_region',
        parent_unit: unitId,
        skeleton,
        case_labels: grp.map((x) => x.label),
        code: sliceCode,
        deps: [],
      });
    }
    if (slices.length >= 2) {
      // Link CFG slices that have outgoing transitions into other slices!
      const labelToSlice = new Map();
      for (const sl of slices) for (const lb of sl.case_labels) labelToSlice.set(lb, sl.id);
      for (const sl of slices) {
        const depSet = new Set();
        for (const lb of sl.case_labels) {
          const ci = labelToIdx.get(lb);
          if (ci !== undefined) {
            for (const ns of cases[ci].nextStates) {
              const dst = labelToSlice.get(ns);
              if (dst && dst !== sl.id) depSet.add(dst);
            }
          }
        }
        sl.deps = [...depSet];
      }
      return { strategy: 'cff_cfg_regions', skeleton, slices };
    }
  }

  // --- 4C: Giant Nested Function / Closure -> Lexical Scope Tree + Skeletonized Outer Scope ---
  const fnNode = t.isFunctionDeclaration(inner)
    ? inner
    : (t.isVariableDeclaration(inner) && inner.declarations.length === 1 && (t.isFunctionExpression(inner.declarations[0].init) || t.isArrowFunctionExpression(inner.declarations[0].init)))
      ? inner.declarations[0].init
      : null;

  if (fnNode && t.isBlockStatement(fnNode.body) && fnNode.body.body.length >= 4) {
    const bodyStmts = fnNode.body.body;
    // Build skeleton of the outer function (collapse inner function bodies to `{ /* ... */ }`)
    const skelLines = [];
    for (const bs of bodyStmts) {
      if (t.isFunctionDeclaration(bs) && bs.id) {
        skelLines.push(`function ${bs.id.name}(${(bs.params || []).map((p) => (t.isIdentifier(p) ? p.name : '_')).join(',')}) { ... }`);
      } else if (t.isVariableDeclaration(bs)) {
        const names = bs.declarations.map((d) => (t.isIdentifier(d.id) ? d.id.name : '_')).join(', ');
        skelLines.push(`${bs.kind} ${names};`);
      }
      if (skelLines.length >= 16) break;
    }
    const outerSkeleton = `/* OUTER SCOPE SKELETON:\n * ${skelLines.join('\n * ')}\n */`;
    const slices = [];
    let cur = [];
    let curLen = outerSkeleton.length;
    for (const bs of bodyStmts) {
      const bCode = genCode(t.program([bs]));
      if (cur.length > 0 && curLen + bCode.length > maxSegmentChars) {
        slices.push({
          id: `${unitId}_scope_${slices.length}`,
          kind: 'lexical_scope_slice',
          parent_unit: unitId,
          skeleton: outerSkeleton,
          code: `${outerSkeleton}\n` + cur.join('\n\n'),
          deps: slices.length > 0 ? [`${unitId}_scope_${slices.length - 1}`] : [],
        });
        cur = [];
        curLen = outerSkeleton.length;
      }
      cur.push(bCode);
      curLen += bCode.length;
    }
    if (cur.length) {
      slices.push({
        id: `${unitId}_scope_${slices.length}`,
        kind: 'lexical_scope_slice',
        parent_unit: unitId,
        skeleton: outerSkeleton,
        code: `${outerSkeleton}\n` + cur.join('\n\n'),
        deps: slices.length > 0 ? [`${unitId}_scope_${slices.length - 1}`] : [],
      });
    }
    if (slices.length >= 2) {
      return { strategy: 'lexical_scope_tree', skeleton: outerSkeleton, slices };
    }
  }

  return null;
}

/**
 * Tarjan Strongly Connected Components (SCC) on directed graph `0..n-1`.
 */
function tarjanSCC(n, adj) {
  let index = 0;
  const indices = new Int32Array(n).fill(-1);
  const lowlink = new Int32Array(n).fill(0);
  const onStack = new Uint8Array(n);
  const stack = [];
  const sccs = [];

  function strongConnect(v) {
    indices[v] = lowlink[v] = index++;
    stack.push(v);
    onStack[v] = 1;
    for (const w of adj[v]) {
      if (indices[w] === -1) {
        strongConnect(w);
        if (lowlink[w] < lowlink[v]) lowlink[v] = lowlink[w];
      } else if (onStack[w]) {
        if (indices[w] < lowlink[v]) lowlink[v] = indices[w];
      }
    }
    if (lowlink[v] === indices[v]) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack[w] = 0;
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  for (let v = 0; v < n; v++) {
    if (indices[v] === -1) strongConnect(v);
  }
  return sccs;
}

/**
 * Unified 4-Layer Hierarchical Segmenter for Flat / Heavily Obfuscated >65K Bundles.
 *
 * Returns:
 *   - `bundler`: `'rollup_vite_dag'` (compatible with existing rebundle/multi-chunk verifier!) or `'single_module'`
 *   - `modules`: topologically sorted cohesive segments, each annotated with:
 *       - `orig_index` & `orig_stmt_indices`: exact execution order for rebundling
 *       - `deps`: hard dependency segment IDs
 *       - `coupled_neighbors`: top-3 strongly-overlapping segments `{ id, affinity, shared_symbols, skeleton }`
 *       - `decoder_glossary`: filtered literal-call decoded strings used inside this segment!
 *       - `sub_slices`: Layer 4 semantic sub-slices if this unit exceeded `maxSegmentChars`!
 *   - `segmentation_stats`: `{ peel_count, split_decl_count, decoder_evaluated, scc_count, communities, subdivided_units }`
 */
export function segmentObfuscatedOrFlatBundle(
  code,
  {
    maxModuleChars = 28000,
    minSplitChars = 32000,
    enableAffinityClustering = true,
    enableDecoderGlossary = true,
    enableSubUnitSlicing = true,
  } = {}
) {
  let ast;
  try {
    ast = parseSafe(code);
  } catch {
    return {
      bundler: 'single_unparseable',
      modules: [{ id: 'mod_0', kind: 'raw', code, deps: [], coupled_neighbors: [], decoder_glossary: {}, exports: [], imports: [], sample_strings: [] }],
      segmentation_stats: { parse_error: true },
    };
  }

  // Layer 1: Recursive IIFE/UMD peeling + giant multi-declarator splitting
  const { stmts, peelCount, splitDeclCount } = peelWrappersAndSplitDecls(ast);

  // Layer 2: Shared Decoder Glossary (zero behavioral risk sandboxed literal evaluation!)
  const decRes = enableDecoderGlossary ? extractDecoderGlossary(stmts) : { glossary: {}, decoder_fns: [], evaluated_count: 0 };

  // Fast path: small single module (still attach decoder glossary if found!)
  if (code.length < minSplitChars && stmts.length < 4) {
    const pretty = beautify.js(code, { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 });
    return {
      bundler: 'single_module',
      modules: [{
        id: 'mod_0',
        orig_index: 0,
        kind: 'single',
        code: pretty,
        deps: [],
        coupled_neighbors: [],
        decoder_glossary: decRes.glossary,
        exports: [],
        imports: [],
        sample_strings: [],
      }],
      segmentation_stats: {
        peel_count: peelCount,
        split_decl_count: splitDeclCount,
        decoder_evaluated: decRes.evaluated_count,
        decoder_status: decRes.skipped_reason ? "excluded" : decRes.evaluated_count ? "exercised" : "not_needed",
        decoder_excluded_reason: decRes.skipped_reason || null,
        communities: 1,
        subdivided_units: 0,
      },
    };
  }

  // Analyze each top-level statement's declarations, referenced identifiers, property accesses, and strings
  const stmtInfos = [];
  const declOwner = new Map(); // ident -> stmtIdx
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    const decls = [...extractDeclaredIds(s)];
    const sCode = genCode(t.program([s]));
    const refs = new Set();
    const props = new Set();
    const strings = new Set();
    try {
      const subAst = parseSafe(sCode);
      traverse(subAst, {
        Identifier(p) {
          if (p.isReferencedIdentifier()) refs.add(p.node.name);
        },
        MemberExpression(p) {
          if (!p.node.computed && t.isIdentifier(p.node.property) && p.node.property.name.length <= 24) {
            props.add(p.node.property.name);
          }
        },
        StringLiteral(p) {
          const v = p.node.value;
          if (v && v.length >= 3 && v.length <= 48 && /[A-Za-z]/.test(v) && strings.size < 16) strings.add(v);
        },
      });
    } catch {}
    for (const d of decls) declOwner.set(d, i);
    const isPureDecl =
      t.isFunctionDeclaration(s) ||
      t.isClassDeclaration(s) ||
      (t.isVariableDeclaration(s) && s.declarations.every((d) => !d.init || t.isFunctionExpression(d.init) || t.isArrowFunctionExpression(d.init) || t.isLiteral(d.init) || t.isObjectExpression(d.init) || t.isArrayExpression(d.init)));
    stmtInfos.push({
      idx: i,
      node: s,
      decls,
      refs: [...refs],
      props: [...props],
      strings: [...strings],
      isPureDecl,
      code: sCode,
      len: sCode.length,
    });
  }

  // Build directed dependency adjacency + weighted undirected affinity matrix (call edges + shared props)
  const n = stmtInfos.length;
  const dirAdj = Array.from({ length: n }, () => new Set());
  const propOwners = new Map(); // propName -> [stmtIdx]
  for (const info of stmtInfos) {
    for (const r of info.refs) {
      const owner = declOwner.get(r);
      if (owner !== undefined && owner !== info.idx) {
        dirAdj[info.idx].add(owner);
      }
    }
    for (const pr of info.props) {
      // Ignore ultra-common built-in JS properties (`length`, `push`, `prototype`, etc.)
      if (['length', 'push', 'map', 'filter', 'forEach', 'slice', 'call', 'apply', 'bind', 'prototype', 'toString', 'valueOf', 'log'].includes(pr)) continue;
      if (!propOwners.has(pr)) propOwners.set(pr, []);
      propOwners.get(pr).push(info.idx);
    }
  }

  // Weighted affinity between statements: 4.0 per direct call/ref edge + 1.0 per shared custom property (if <= 8 owners)
  const affinity = Array.from({ length: n }, () => new Map());
  const addAff = (u, v, w) => {
    if (u === v) return;
    affinity[u].set(v, (affinity[u].get(v) || 0) + w);
    affinity[v].set(u, (affinity[v].get(u) || 0) + w);
  };
  for (let i = 0; i < n; i++) {
    for (const dep of dirAdj[i]) addAff(i, dep, 4.0);
  }
  for (const owners of propOwners.values()) {
    if (owners.length >= 2 && owners.length <= 8) {
      for (let a = 0; a < owners.length; a++) {
        for (let b = a + 1; b < owners.length; b++) {
          addAff(owners[a], owners[b], 1.0);
        }
      }
    }
  }

  // Layer 3: Tarjan SCCs + Greedy Affinity Community Agglomeration (reunites shuffled obfuscated helpers!)
  const sccs = tarjanSCC(n, dirAdj);
  let groups = [];
  const totalChars = stmtInfos.reduce((a, b) => a + b.len, 0);

  if (totalChars < minSplitChars) {
    groups = [stmtInfos.map((x) => x.idx)];
  } else if (enableAffinityClustering && n >= 4) {
    // Initialize one community per SCC (splitting any giant SCC > maxModuleChars individually)
    const comms = [];
    for (const comp of sccs) {
      comp.sort((a, b) => a - b);
      const compLen = comp.reduce((acc, idx) => acc + stmtInfos[idx].len, 0);
      if (compLen <= maxModuleChars || comp.length === 1) {
        comms.push({ idxs: comp, len: compLen });
      } else {
        // Pack oversized SCC in order
        let cur = [];
        let curL = 0;
        for (const idx of comp) {
          if (cur.length && curL + stmtInfos[idx].len > maxModuleChars) {
            comms.push({ idxs: cur, len: curL });
            cur = [];
            curL = 0;
          }
          cur.push(idx);
          curL += stmtInfos[idx].len;
        }
        if (cur.length) comms.push({ idxs: cur, len: curL });
      }
    }

    // Helper: prevent reordering two side-effecting top-level statements across an intervening side-effecting barrier!
    const hasSideEffect = (c) => c.idxs.some((ix) => !stmtInfos[ix].isPureDecl);
    const crossesSideEffectBarrier = (ci, cj) => {
      if (!hasSideEffect(comms[ci]) || !hasSideEffect(comms[cj])) return false;
      const aMin = comms[ci].idxs[0], aMax = comms[ci].idxs[comms[ci].idxs.length - 1];
      const bMin = comms[cj].idxs[0], bMax = comms[cj].idxs[comms[cj].idxs.length - 1];
      const lo = Math.min(aMin, bMin), hi = Math.max(aMax, bMax);
      for (let k = 0; k < comms.length; k++) {
        if (k === ci || k === cj || !hasSideEffect(comms[k])) continue;
        if (comms[k].idxs.some((ix) => !stmtInfos[ix].isPureDecl && ix > lo && ix < hi)) return true;
      }
      return false;
    };

    // Greedy modularity/affinity merging: merge highest-affinity pair that fits inside maxModuleChars!
    let merged = true;
    while (merged && comms.length > 1) {
      merged = false;
      let bestI = -1;
      let bestJ = -1;
      let bestScore = 0;
      for (let i = 0; i < comms.length; i++) {
        for (let j = i + 1; j < comms.length; j++) {
          if (comms[i].len + comms[j].len > maxModuleChars) continue;
          if (crossesSideEffectBarrier(i, j)) continue;
          let w = 0;
          const setJ = new Set(comms[j].idxs);
          for (const u of comms[i].idxs) {
            for (const [nb, aw] of affinity[u].entries()) {
              if (setJ.has(nb)) w += aw;
            }
          }
          // Slight locality tie-breaker so adjacent tiny statements pack cleanly when affinity > 0
          if (w > 0) {
            const normScore = w / Math.sqrt(Math.max(1, comms[i].idxs.length * comms[j].idxs.length));
            if (normScore > bestScore) {
              bestScore = normScore;
              bestI = i;
              bestJ = j;
            }
          }
        }
      }
      if (bestI >= 0 && bestJ >= 0) {
        comms[bestI].idxs = [...comms[bestI].idxs, ...comms[bestJ].idxs].sort((a, b) => a - b);
        comms[bestI].len += comms[bestJ].len;
        comms.splice(bestJ, 1);
        merged = true;
      }
    }

    // Second light pass: pack remaining tiny orphan chunks (< 25% of maxModuleChars) in original order
    comms.sort((a, b) => a.idxs[0] - b.idxs[0]);
    const packed = [];
    for (const c of comms) {
      if (
        packed.length > 0 &&
        c.len < maxModuleChars * 0.25 &&
        packed[packed.length - 1].len + c.len <= maxModuleChars
      ) {
        packed[packed.length - 1].idxs = [...packed[packed.length - 1].idxs, ...c.idxs].sort((a, b) => a - b);
        packed[packed.length - 1].len += c.len;
      } else {
        packed.push(c);
      }
    }
    groups = packed.map((c) => c.idxs);
  } else {
    // Order-preserving consecutive packing fallback
    let cur = [];
    let curLen = 0;
    for (const info of stmtInfos) {
      if (cur.length && curLen + info.len > maxModuleChars) {
        groups.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(info.idx);
      curLen += info.len;
    }
    if (cur.length) groups.push(cur);
  }

  // Sort groups by earliest original statement index so `orig_index` preserves execution semantics
  groups.sort((a, b) => a[0] - b[0]);

  const stmtToMod = new Map();
  const rawMods = groups.map((idxs, gi) => {
    const mid = `chunk_${gi}`;
    for (const idx of idxs) stmtToMod.set(idx, mid);
    return { id: mid, orig_index: gi, orig_stmt_indices: idxs, grp: idxs.map((i) => stmtInfos[i]) };
  });

  // Build final module metadata + skeletons + filtered decoder glossary + Layer 4 oversized sub-slices!
  let subdividedCount = 0;
  const modList = rawMods.map((m) => {
    const deps = new Set();
    const decls = new Set();
    const refs = new Set();
    const props = new Set();
    const strings = new Set();
    for (const info of m.grp) {
      for (const d of info.decls) decls.add(d);
      for (const r of info.refs) {
        refs.add(r);
        const ownerIdx = declOwner.get(r);
        if (ownerIdx !== undefined) {
          const ownerMod = stmtToMod.get(ownerIdx);
          if (ownerMod && ownerMod !== m.id) deps.add(ownerMod);
        }
      }
      for (const pr of info.props) props.add(pr);
      for (const st of info.strings) strings.add(st);
    }
    const modCode = m.grp.map((x) => x.code).join('\n\n');
    const skeleton = buildSegmentSkeleton(modCode, { decls: [...decls], props: [...props], strings: [...strings] });

    // Filter global decoder glossary to ONLY calls appearing in this segment (compact & laser-relevant!)
    const segGlossary = {};
    for (const [callExpr, decodedVal] of Object.entries(decRes.glossary)) {
      if (modCode.includes(callExpr)) segGlossary[callExpr] = decodedVal;
    }

    // Layer 4: If a single giant statement caused this module to exceed `maxModuleChars`, subdivide it semantically!
    let subSlices = null;
    let subStrategy = null;
    if (enableSubUnitSlicing && modCode.length > maxModuleChars && m.grp.length === 1) {
      const sub = subdivideOversizedUnit(m.grp[0].node, { unitId: m.id, maxSegmentChars: maxModuleChars });
      if (sub && sub.slices.length >= 2) {
        subSlices = sub.slices;
        subStrategy = sub.strategy;
        subdividedCount++;
      }
    }

    return {
      id: m.id,
      orig_index: m.orig_index,
      orig_stmt_indices: m.orig_stmt_indices,
      kind: subSlices ? `oversized_${subStrategy}` : 'rollup_vite_chunk',
      code: modCode,
      skeleton,
      deps: [...deps],
      exports: [...decls].slice(0, 30),
      imports: [...refs].filter((r) => declOwner.has(r) && stmtToMod.get(declOwner.get(r)) !== m.id).slice(0, 30),
      sample_strings: [...strings].slice(0, 15),
      decoder_glossary: segGlossary,
      sub_slices: subSlices,
      _props: props,
      _refs: refs,
      _decls: decls,
    };
  });

  // Compute top-3 Strongly-Coupled Neighbor Context Packs for EVERY segment!
  for (let i = 0; i < modList.length; i++) {
    const a = modList[i];
    const scored = [];
    for (let j = 0; j < modList.length; j++) {
      if (i === j) continue;
      const b = modList[j];
      const sharedSyms = [];
      let score = 0;
      for (const r of a._refs) {
        if (b._decls.has(r)) {
          sharedSyms.push(r);
          score += 4.0;
        }
      }
      for (const r of b._refs) {
        if (a._decls.has(r)) {
          if (!sharedSyms.includes(r)) sharedSyms.push(r);
          score += 3.0;
        }
      }
      let sharedPropCount = 0;
      for (const pr of a._props) {
        if (b._props.has(pr) && !['length', 'push', 'map', 'prototype', 'toString'].includes(pr)) {
          sharedPropCount++;
          score += 1.0;
        }
      }
      if (score > 0) {
        scored.push({
          id: b.id,
          affinity: Number(score.toFixed(1)),
          direction: a.deps.includes(b.id) ? 'depends_on' : b.deps.includes(a.id) ? 'depended_by' : 'shared_state',
          shared_symbols: sharedSyms.slice(0, 10),
          shared_props: sharedPropCount,
          skeleton: b.skeleton,
        });
      }
    }
    scored.sort((x, y) => y.affinity - x.affinity);
    a.coupled_neighbors = scored.slice(0, 3);
  }

  // Strip internal sets before returning JSON
  const cleanedMods = modList.map(({ _props, _refs, _decls, ...rest }) => rest);

  // Topological sort (leaves first, breaking cycles cleanly)
  const byId = new Map(cleanedMods.map((m) => [m.id, m]));
  const inDeg = new Map(cleanedMods.map((m) => [m.id, m.deps.length]));
  const revAdj = new Map(cleanedMods.map((m) => [m.id, []]));
  for (const m of cleanedMods) {
    for (const d of m.deps) {
      if (revAdj.has(d)) revAdj.get(d).push(m.id);
    }
  }
  const ordered = [];
  const visited = new Set();
  const q = cleanedMods.filter((m) => (inDeg.get(m.id) || 0) === 0).map((m) => m.id);
  while (ordered.length < cleanedMods.length) {
    if (!q.length) {
      let bestId = null;
      let bestDeg = Infinity;
      for (const [id, deg] of inDeg.entries()) {
        if (!visited.has(id) && deg < bestDeg) {
          bestDeg = deg;
          bestId = id;
        }
      }
      if (!bestId) break;
      q.push(bestId);
    }
    const cur = q.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    ordered.push(byId.get(cur));
    for (const p of revAdj.get(cur) || []) {
      if (visited.has(p)) continue;
      const nd = Math.max(0, (inDeg.get(p) || 0) - 1);
      inDeg.set(p, nd);
      if (nd === 0) q.push(p);
    }
  }

  return {
    bundler: ordered.length <= 1 ? 'single_module' : 'rollup_vite_dag',
    modules: ordered,
    global_decoder_glossary: decRes.glossary,
    segmentation_stats: {
      peel_count: peelCount,
      split_decl_count: splitDeclCount,
      decoder_fns: decRes.decoder_fns,
      decoder_evaluated: decRes.evaluated_count,
        decoder_status: decRes.skipped_reason ? "excluded" : decRes.evaluated_count ? "exercised" : "not_needed",
        decoder_excluded_reason: decRes.skipped_reason || null,
      scc_count: sccs.length,
      communities: ordered.length,
      subdivided_units: subdividedCount,
    },
  };
}
