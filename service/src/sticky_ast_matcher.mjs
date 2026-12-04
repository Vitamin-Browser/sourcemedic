#!/usr/bin/env node
/**
 * History-Anchored "Sticky" Unminification — Alpha-Equivalent AST Subtree Matcher (Section 4).
 *
 * Given:
 *   - `v1_code`: normalized minified JS from commit N (v1)
 *   - `v1_manifest`: semantic binding map for v1 (`{ "s0:a": "cartItems", "s1:e": "clickEvent", ... }`)
 *   - `v2_code`: normalized minified JS from commit N+1 (v2) — where upstream deploys may have
 *     shifted chunk order, renamed minified letters (`a -> x`, `b -> y`), or edited 1-2 functions!
 *
 * Algorithm (GumTree-inspired alpha-equivalent matching):
 *   1. For every function/arrow/class/method scope in v1 and v2, canonicalize all lexically bound
 *      local identifiers to De-Bruijn / positional slots (`$0, $1, $2, ...`) while keeping AST node
 *      types, operators, member property names (`.filter`, `.innerHTML`), and literals intact.
 *   2. Compute BOTH:
 *      - Exact SHA-256 structural hash (top-down isomorphic subtree match)
 *      - Structural token 3-gram multiset (bottom-up Jaccard similarity for mildly refactored functions)
 *   3. Match v1 scopes -> v2 scopes (exact matches first, then greedy best Jaccard >= 0.68).
 *   4. For every matched scope pair, transfer v1's semantic names across aligned positional slots
 *      (`$0 -> $0`, `$1 -> $1`, ...) to produce `pinned_bindings` for v2!
 *
 * Result: Unchanged & mildly modified functions keep 100% identical semantic names across deploys,
 * eliminating artificial naming drift and Git merge conflicts!
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import crypto from 'node:crypto';
import fs from 'node:fs';

const traverse = traverseMod.default || traverseMod;

function parseSafe(code) {
  return parser.parse(code, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
  });
}

function indexScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  let nextId = 0;
  traverse(ast, {
    enter(path) {
      if (path.scope && !scopeToId.has(path.scope)) {
        const id = `s${nextId++}`;
        scopeToId.set(path.scope, id);
        idToScope.set(id, path.scope);
      }
    },
  });
  return { scopeToId, idToScope };
}

/**
 * Extract alpha-equivalent structural signature + positional slot table for a scope AST subtree.
 */
function summarizeScope(sid, scope, scopeToId) {
  const tokens = [];
  const localOrder = new Map(); // origName -> slotIndex (0, 1, 2, ...)
  const slotToKey = [];         // slotIndex -> "s<id>:<origName>"
  const ownBindings = scope.bindings || {};

  // Register params first in exact declaration order so parameter alignment is deterministic!
  const node = scope.path.node;
  if (node && Array.isArray(node.params)) {
    for (const p of node.params) {
      const regParam = (pn) => {
        if (t.isIdentifier(pn) && Object.prototype.hasOwnProperty.call(ownBindings, pn.name) && !localOrder.has(pn.name)) {
          localOrder.set(pn.name, slotToKey.length);
          slotToKey.push(`${sid}:${pn.name}`);
        } else if (t.isAssignmentPattern(pn)) regParam(pn.left);
        else if (t.isRestElement(pn)) regParam(pn.argument);
        else if (t.isObjectPattern(pn)) {
          for (const pr of pn.properties) {
            if (t.isObjectProperty(pr)) regParam(pr.value);
            else if (t.isRestElement(pr)) regParam(pr.argument);
          }
        } else if (t.isArrayPattern(pn)) {
          for (const el of pn.elements) if (el) regParam(el);
        }
      };
      regParam(p);
    }
  }

  function walk(n, isPropKey = false) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item, false);
      return;
    }
    if (!n.type) return;

    if (n.type === 'Identifier') {
      if (isPropKey) {
        tokens.push(`P:${n.name}`);
      } else if (Object.prototype.hasOwnProperty.call(ownBindings, n.name)) {
        if (!localOrder.has(n.name)) {
          localOrder.set(n.name, slotToKey.length);
          slotToKey.push(`${sid}:${n.name}`);
        }
        tokens.push(`$L${localOrder.get(n.name)}`);
      } else if (n.name.length <= 2) {
        // Outer mangled reference — normalize to generic outer slot
        tokens.push('$OUT');
      } else {
        // Semantic global/API name (document, fetch, map, filter, etc.) — high structural signal!
        tokens.push(`G:${n.name}`);
      }
      return;
    }
    if (n.type === 'StringLiteral') {
      tokens.push(`S:${String(n.value).slice(0, 32)}`);
      return;
    }
    if (n.type === 'NumericLiteral') {
      tokens.push(`N:${n.value}`);
      return;
    }
    if (n.type === 'BooleanLiteral') {
      tokens.push(`B:${n.value}`);
      return;
    }

    tokens.push(n.type + (n.operator ? `:${n.operator}` : ''));

    // Visit child fields deterministically (excluding loc/start/end/comments)
    const keys = t.VISITOR_KEYS[n.type] || [];
    for (const k of keys) {
      const child = n[k];
      if (!child) continue;
      const childIsProp = (
        (n.type === 'MemberExpression' && k === 'property' && !n.computed) ||
        (n.type === 'ObjectProperty' && k === 'key' && !n.computed) ||
        (n.type === 'ObjectMethod' && k === 'key' && !n.computed) ||
        (n.type === 'ClassMethod' && k === 'key' && !n.computed)
      );
      walk(child, childIsProp);
    }
  }

  walk(node, false);

  const hash = crypto.createHash('sha256').update(tokens.join(' ')).digest('hex').slice(0, 16);
  const trigrams = new Set();
  for (let i = 0; i + 2 < tokens.length; i++) {
    trigrams.add(`${tokens[i]}|${tokens[i + 1]}|${tokens[i + 2]}`);
  }
  // Record declared function/variable name in parent scope so function matches pin their own name directly!
  let declBindingKey = null;
  const parentScope = scope.parent;
  const parentSid = parentScope ? scopeToId.get(parentScope) : null;
  if (parentSid && node) {
    if (node.id && t.isIdentifier(node.id)) {
      declBindingKey = `${parentSid}:${node.id.name}`;
    } else if (t.isVariableDeclarator(scope.path.parent) && t.isIdentifier(scope.path.parent.id)) {
      declBindingKey = `${parentSid}:${scope.path.parent.id.name}`;
    }
  }

  return {
    sid,
    nodeType: node?.type || 'Unknown',
    isProgram: node?.type === 'Program',
    declBindingKey,
    tokenCount: tokens.length,
    hash,
    trigrams,
    slotToKey,
  };
}

function jaccard(setA, setB) {
  if (!setA.size && !setB.size) return 1.0;
  if (!setA.size || !setB.size) return 0.0;
  let inter = 0;
  const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (setA.size + setB.size - inter);
}

/**
 * Match v1 -> v2 scopes via alpha-equivalent structural hashing + fuzzy Jaccard matching,
 * and return pinned v1 -> v2 binding constraints!
 */
export function matchAndPinSticky(v1Code, v1Bindings = {}, v2Code = '', { fuzzyThreshold = 0.68 } = {}) {
  const ast1 = parseSafe(v1Code);
  const ast2 = parseSafe(v2Code);
  const { scopeToId: s1ToId, idToScope: s1Map } = indexScopes(ast1);
  const { scopeToId: s2ToId, idToScope: s2Map } = indexScopes(ast2);

  const f1 = [];
  for (const [sid, sc] of s1Map.entries()) {
    const sum = summarizeScope(sid, sc, s1ToId);
    if (sum.tokenCount >= 6) f1.push(sum);
  }
  const f2 = [];
  for (const [sid, sc] of s2Map.entries()) {
    const sum = summarizeScope(sid, sc, s2ToId);
    if (sum.tokenCount >= 6) f2.push(sum);
  }

  const matched1 = new Set();
  const matched2 = new Set();
  const scopePairs = [];

  // Pass 1: Exact alpha-equivalent hash matches (isomorphic subtrees!)
  const byHash1 = new Map();
  for (const item of f1) {
    if (!byHash1.has(item.hash)) byHash1.set(item.hash, []);
    byHash1.get(item.hash).push(item);
  }
  for (const item2 of f2) {
    const cands = byHash1.get(item2.hash);
    if (!cands) continue;
    const hit = cands.find((c) => !matched1.has(c.sid));
    if (hit) {
      matched1.add(hit.sid);
      matched2.add(item2.sid);
      scopePairs.push({ v1: hit, v2: item2, kind: 'exact', sim: 1.0 });
    }
  }

  // Pass 2: Bottom-up structural trigram Jaccard match for mildly refactored scopes
  const candidates = [];
  for (const item2 of f2) {
    if (matched2.has(item2.sid) || item2.trigrams.size < 4) continue;
    for (const item1 of f1) {
      if (matched1.has(item1.sid) || item1.trigrams.size < 4) continue;
      if (item1.nodeType !== item2.nodeType) continue;
      const sim = jaccard(item1.trigrams, item2.trigrams);
      if (sim >= fuzzyThreshold) {
        candidates.push({ v1: item1, v2: item2, sim });
      }
    }
  }
  candidates.sort((a, b) => b.sim - a.sim);
  for (const c of candidates) {
    if (matched1.has(c.v1.sid) || matched2.has(c.v2.sid)) continue;
    matched1.add(c.v1.sid);
    matched2.add(c.v2.sid);
    scopePairs.push({ v1: c.v1, v2: c.v2, kind: 'fuzzy', sim: Number(c.sim.toFixed(4)) });
  }

  // Transfer v1 semantic binding names onto v2 aligned positional slots & matched function declaration names!
  const pinnedBindings = {};
  for (const pair of scopePairs) {
    // Pin matched function/class/declarator name directly in parent scope (immune to sibling insertions!)
    if (pair.v1.declBindingKey && pair.v2.declBindingKey) {
      const fnSem = v1Bindings[pair.v1.declBindingKey];
      if (fnSem && !pinnedBindings[pair.v2.declBindingKey]) {
        pinnedBindings[pair.v2.declBindingKey] = fnSem;
      }
    }
    // For Program root scope, only transfer positional slots on EXACT match (never fuzzy, where new top-level decls shift indices)
    if (pair.v1.isProgram && pair.kind !== 'exact') continue;
    const nSlots = Math.min(pair.v1.slotToKey.length, pair.v2.slotToKey.length);
    for (let i = 0; i < nSlots; i++) {
      const k1 = pair.v1.slotToKey[i];
      const k2 = pair.v2.slotToKey[i];
      const semName = v1Bindings[k1];
      if (semName && !pinnedBindings[k2]) {
        pinnedBindings[k2] = semName;
      }
    }
  }

  return {
    ok: true,
    pinned_bindings: pinnedBindings,
    match_stats: {
      v1_scopes: f1.length,
      v2_scopes: f2.length,
      exact_matches: scopePairs.filter((p) => p.kind === 'exact').length,
      fuzzy_matches: scopePairs.filter((p) => p.kind === 'fuzzy').length,
      pinned_count: Object.keys(pinnedBindings).length,
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('sticky_ast_matcher.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  const res = matchAndPinSticky(req.v1_code || '', req.v1_bindings || {}, req.v2_code || '', {
    fuzzyThreshold: req.fuzzy_threshold ?? 0.68,
  });
  process.stdout.write(JSON.stringify(res));
}
