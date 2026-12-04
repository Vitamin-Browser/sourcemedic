#!/usr/bin/env node
/**
 * Syntax-Aware Three-Way AST Merger (PCS Triples) & Origin-Scoped AST Security Gate (monkey.md M5 & §8.3).
 *
 * 1. `threeWayAstMerge(baseCode, leftUserCode, rightUpstreamCode)`:
 *    Merges `left` (user/mods) onto `right` (upstream@v2) relative to `base` (upstream@v1)
 *    at the AST declaration/statement level using Parent-Child-Successor (PCS) structural matching:
 *      - Immune to whitespace, indentation, and formatting shifts (unlike line-based `git diff3`)!
 *      - Automatically accepts untouched upstream changes & preserves non-overlapping user edits.
 *      - Emits structured conflict objects `{ id, base, left, right }` ONLY on true concurrent
 *        modifications to the same declaration/statement (ready for holistic intent-aware fixup!).
 *
 * 2. `scanPatchSecurity(baseCode, patchedCode)`:
 *    Deterministic AST static security gate (§8.3): flags newly introduced `document.cookie`,
 *    third-party `fetch`/`sendBeacon`/`WebSocket` exfiltration, `eval`/`new Function`, or
 *    dynamic remote `<script>` injection that did NOT exist in `baseCode`!
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import crypto from 'node:crypto';
import fs from 'node:fs';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
};

function canonicalPrint(node) {
  return generate(node, { comments: false, compact: true }).code;
}

function prettyPrint(node) {
  return generate(node, { comments: true, compact: false }).code;
}

function stmtIdentityKey(stmt, idx) {
  if (t.isFunctionDeclaration(stmt) && stmt.id) return `fn:${stmt.id.name}`;
  if (t.isClassDeclaration(stmt) && stmt.id) return `cls:${stmt.id.name}`;
  if (t.isImportDeclaration(stmt)) return `imp:${stmt.source.value}`;
  if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
    return 'exp:' + stmtIdentityKey(stmt.declaration, idx);
  }
  if (t.isExportDefaultDeclaration(stmt)) return 'exp:default';
  if (t.isVariableDeclaration(stmt) && stmt.declarations.length === 1 && t.isIdentifier(stmt.declarations[0].id)) {
    return `var:${stmt.declarations[0].id.name}`;
  }
  // Structural anchor for unnamed statements (expression statements, assignments, calls, control flow)
  // so concurrent edits to the SAME statement share an identity key and surface a real conflict!
  if (t.isExpressionStatement(stmt)) {
    const ex = stmt.expression;
    if (t.isAssignmentExpression(ex)) {
      const lhs = canonicalPrint(ex.left).slice(0, 48);
      return `expr:assign:${lhs}`;
    }
    if (t.isCallExpression(ex)) {
      const callee = canonicalPrint(ex.callee).slice(0, 48);
      return `expr:call:${callee}`;
    }
    if (t.isUpdateExpression(ex)) {
      return `expr:upd:${canonicalPrint(ex.argument).slice(0, 48)}`;
    }
    return `expr:pos:${idx}`;
  }
  return `stmt:${stmt.type}:${idx}`;
}

function indexTopLevelStatements(code) {
  const ast = parser.parse(code, PARSE_OPTS);
  const directives = (ast.program.directives || []).map((d) => String(d.value?.value || '')).filter(Boolean);
  const items = [];
  const byKey = new Map();
  const seenKeyCounts = new Map();
  ast.program.body.forEach((stmt, idx) => {
    let key = stmtIdentityKey(stmt, idx);
    const cnt = seenKeyCounts.get(key) || 0;
    seenKeyCounts.set(key, cnt + 1);
    if (cnt > 0) key = `${key}#${cnt}`;
    const entry = {
      key,
      idx,
      canonical: canonicalPrint(stmt),
      pretty: prettyPrint(stmt),
      node: stmt,
    };
    items.push(entry);
    byKey.set(key, entry);
  });
  return { directives, items, byKey };
}

/**
 * Syntax-aware three-way AST merge over `(base, left, right)` using PCS declaration order triples.
 */
export function threeWayAstMerge(baseCode, leftCode, rightCode) {
  let B, L, R;
  try {
    B = indexTopLevelStatements(baseCode);
    L = indexTopLevelStatements(leftCode);
    R = indexTopLevelStatements(rightCode);
  } catch (err) {
    return { ok: false, clean: false, error: `parse_error: ${err.message}`, merged_code: null, conflicts: [] };
  }

  // Merge program directives (e.g., `"use strict";`) cleanly across (Base, Left, Right)
  const bDirs = new Set(B.directives);
  const lDirs = new Set(L.directives);
  const rDirs = new Set(R.directives);
  const allDirs = [...new Set([...R.directives, ...L.directives])];
  const mergedDirectives = [];
  for (const d of allDirs) {
    if (lDirs.has(d) && rDirs.has(d)) mergedDirectives.push(d);
    else if (!bDirs.has(d) && (lDirs.has(d) || rDirs.has(d))) mergedDirectives.push(d);
    // If present in Base and deleted by one side, omit it (honor deletion)
  }

  // Build unified declaration ordering following Right (upstream@v2) PCS order + inserting:
  //   1. Left-only additions (not in Base, not in Right)
  //   2. Modify-vs-delete conflicts (in Base & modified in Left, deleted in Right!)
  const orderedKeys = [];
  const seen = new Set();
  for (const rItem of R.items) {
    orderedKeys.push(rItem.key);
    seen.add(rItem.key);
  }
  for (let i = 0; i < L.items.length; i++) {
    const lItem = L.items[i];
    const k = lItem.key;
    if (seen.has(k)) continue;
    const bItem = B.byKey.get(k);
    // Include Left-added declarations OR declarations modified by Left that Right deleted (modify_delete conflict!)
    if (!bItem || lItem.canonical !== bItem.canonical) {
      const prevKey = i > 0 ? L.items[i - 1].key : null;
      const insIdx = prevKey ? orderedKeys.indexOf(prevKey) : -1;
      if (insIdx >= 0) orderedKeys.splice(insIdx + 1, 0, k);
      else orderedKeys.push(k);
      seen.add(k);
    }
  }

  const mergedParts = mergedDirectives.map((d) => `${JSON.stringify(d)};`);
  const conflicts = [];
  const stats = { auto_upstream: 0, preserved_user: 0, unchanged: 0, conflicts: 0 };

  for (const k of orderedKeys) {
    const b = B.byKey.get(k);
    const l = L.byKey.get(k);
    const r = R.byKey.get(k);

    // Case 1: Added only by user (Left)
    if (!b && l && !r) {
      mergedParts.push(l.pretty);
      stats.preserved_user++;
      continue;
    }
    // Case 2: Added only by upstream (Right)
    if (!b && !l && r) {
      mergedParts.push(r.pretty);
      stats.auto_upstream++;
      continue;
    }
    // Case 3: Deleted by user (Left), untouched by upstream (Right == Base) -> honor user deletion!
    if (b && !l && r && r.canonical === b.canonical) {
      stats.preserved_user++;
      continue;
    }
    // Case 4: Deleted by user (Left), modified by upstream (Right != Base) -> delete/modify conflict!
    if (b && !l && r && r.canonical !== b.canonical) {
      conflicts.push({ id: k, kind: 'delete_modify', base: b.pretty, left: '', right: r.pretty });
      mergedParts.push(`/* <<< CONFLICT (${k}: user deleted, upstream modified) >>> */\n${r.pretty}\n/* <<< END CONFLICT >>> */`);
      stats.conflicts++;
      continue;
    }
    // Case 4b: Modified by user (Left != Base), deleted by upstream (Right absent) -> modify/delete conflict!
    if (b && l && !r && l.canonical !== b.canonical) {
      conflicts.push({ id: k, kind: 'modify_delete', base: b.pretty, left: l.pretty, right: '' });
      mergedParts.push(`/* <<< CONFLICT (${k}: user modified, upstream deleted) >>> */\n${l.pretty}\n/* <<< END CONFLICT >>> */`);
      stats.conflicts++;
      continue;
    }
    // Case 5: Present in both Left and Right
    if (l && r) {
      if (l.canonical === r.canonical) {
        mergedParts.push(r.pretty);
        stats.unchanged++;
      } else if (b && l.canonical === b.canonical) {
        // User didn't touch it -> cleanly accept upstream@v2!
        mergedParts.push(r.pretty);
        stats.auto_upstream++;
      } else if (b && r.canonical === b.canonical) {
        // Upstream didn't touch it -> cleanly preserve user/mods!
        mergedParts.push(l.pretty);
        stats.preserved_user++;
      } else {
        // True concurrent semantic conflict!
        conflicts.push({ id: k, kind: 'modify_modify', base: b ? b.pretty : '', left: l.pretty, right: r.pretty });
        mergedParts.push(
          `/* <<<<<<< USER (user/mods) [${k}] */\n${l.pretty}\n/* ======= */\n${r.pretty}\n/* >>>>>>> UPSTREAM (upstream@v2) [${k}] */`,
        );
        stats.conflicts++;
      }
    }
  }

  return {
    ok: true,
    clean: conflicts.length === 0,
    merged_code: mergedParts.length ? mergedParts.join('\n\n') + '\n' : '',
    conflicts,
    stats,
  };
}

/**
 * Defense-in-Depth Static AST Heuristic Lint for User Patches (NOT a standalone security boundary).
 * Flags newly introduced naive calls to `document.cookie`, external `fetch`/`sendBeacon`/`WebSocket`,
 * `eval`/`new Function`, or `createElement('script')` relative to `baseCode`. Because JS is dynamic
 * (e.g., computed property access or URL mutation), real isolation relies on user diff approval & CSP.
 */
export function scanPatchSecurity(baseCode, patchedCode) {
  const collectFindings = (code) => {
    const counts = {
      document_cookie: 0,
      eval_or_function: 0,
      send_beacon: 0,
      websocket: 0,
      remote_script_inject: 0,
      external_fetch: 0,
    };
    const ast = parser.parse(code, PARSE_OPTS);
    traverse(ast, {
      MemberExpression(p) {
        if (t.isIdentifier(p.node.object, { name: 'document' }) && t.isIdentifier(p.node.property, { name: 'cookie' })) {
          counts.document_cookie++;
        }
        if (t.isIdentifier(p.node.property, { name: 'sendBeacon' })) {
          counts.send_beacon++;
        }
      },
      CallExpression(p) {
        if (t.isIdentifier(p.node.callee, { name: 'eval' })) counts.eval_or_function++;
        if (t.isIdentifier(p.node.callee, { name: 'fetch' }) && p.node.arguments[0]) {
          const argCode = generate(p.node.arguments[0], { compact: true }).code;
          if (/https?:\/\//i.test(argCode)) counts.external_fetch++;
        }
        if (
          t.isMemberExpression(p.node.callee) &&
          t.isIdentifier(p.node.callee.property, { name: 'createElement' }) &&
          t.isStringLiteral(p.node.arguments[0], { value: 'script' })
        ) {
          counts.remote_script_inject++;
        }
      },
      NewExpression(p) {
        if (t.isIdentifier(p.node.callee, { name: 'Function' })) counts.eval_or_function++;
        if (t.isIdentifier(p.node.callee, { name: 'WebSocket' })) counts.websocket++;
      },
    });
    return counts;
  };

  try {
    const b = collectFindings(baseCode || '');
    const p = collectFindings(patchedCode || '');
    const violations = [];
    for (const k of Object.keys(p)) {
      if (p[k] > b[k]) {
        violations.push({ rule: k, added_count: p[k] - b[k] });
      }
    }
    return { ok: true, blocked: violations.length > 0, violations };
  } catch (err) {
    return { ok: false, blocked: true, violations: [{ rule: 'parse_error', detail: String(err.message || err) }] };
  }
}

if (process.argv[1] && process.argv[1].endsWith('ast_three_way_merge.mjs')) {
  const args = process.argv.slice(2);
  let mode = 'merge';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode') mode = args[++i];
  }
  const req = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const out = mode === 'security-gate'
    ? scanPatchSecurity(req.base || '', req.patched || '')
    : threeWayAstMerge(req.base || '', req.left || '', req.right || '');
  process.stdout.write(JSON.stringify(out));
}
