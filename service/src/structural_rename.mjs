// What the structural restorer keeps from a model's rewrite of one unit, and what it tells the model.
//
// Tiers, best first:
//   proven      the rewrite is alpha-equivalent to the original, exactly or after both sides are
//               put in canonical form (`js_canonicalizer.mjs`); it is kept as written. A rewrite
//               whose statements only partly line up is merged (`proof: partial`): the statements
//               proven equivalent are kept and the rest revert to the original.
//   tested      not provably equivalent, but the sandboxed differential (`unit_differential.mjs`)
//               found no difference in results, calls into other code or argument mutation.
//   names_only  the original structure, with the model's names for its local bindings (paired by
//               token alignment, so they survive any restructuring).
//   original    nothing usable.
// Minified property keys the rewrite gave readable names are reverted first and returned as
// `prop_proposals`; `renameFileProperties` applies them file-wide where the value flow
// (`value_flow.mjs`) shows the objects never leave the file.
// In every tier the unit's program-level declarations yield `own_renames` and the names the model
// gave to other units' bindings yield `callee_proposals`; program-level and free names in the
// returned code are always the original ones, so units splice together consistently, and
// `applyProgramRenames` renames program bindings once over the whole file.
import { parse as babelParse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import generateModule from '@babel/generator';
import { checkJsFormalEquivalence, mayChangeKind } from './formal_equivalence_checker.mjs';
import { canonicalizeJs, parseJsFirst } from './js_canonicalizer.mjs';
import { lexJs, alignTokens } from './source_map_tools.mjs';
import { verifyUnitDifferential } from '#unit-differential';
import { sloppyAliasedBindings, protectedRenameBindings } from './rename_hazards.mjs';
import { OBJECT_PROTO_HAZARD_PROPS, PROTO_AND_RUNTIME_PROPS } from './closure_shape_analyzer.mjs';
import { analyzeValueFlow } from './value_flow.mjs';
import * as t from '@babel/types';

// The checker's own escape heuristics; whole-file value flow answers that question precisely.
const ESCAPE_CLAUSES = new Set(['outbound_prop_escape', 'wire_protocol_prop_renamed', 'prop_escape_risk', 'unresolved_dynamic_receiver']);

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;

const PARSE_OPTIONS = {
  sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait',
    'decorators-legacy'],
};
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED = new Set(('break case catch class const continue debugger default delete do else enum export extends false ' +
  'finally for function if import in instanceof new null return super switch this throw true try typeof var void while ' +
  'with yield let static implements interface package private protected public await arguments eval undefined NaN ' +
  'Infinity').split(' '));

function parse(code) {
  try { return parseJsFirst(code, PARSE_OPTIONS); } catch { return null; }
}
function parseError(code) {
  try {
    const ast = parseJsFirst(code, PARSE_OPTIONS);
    traverse(ast, { Program(p) { p.stop(); } });
    return null;
  } catch (error) {
    return String(error.message || error).slice(0, 160);
  }
}
const print = (ast) => generate(ast, { retainLines: false, compact: false, jsescOption: { minimal: true } }).code;

/** True when `name` can replace a binding: a plain identifier that is not reserved. */
export function isUsableName(name) {
  return typeof name === 'string' && IDENTIFIER.test(name) && !RESERVED.has(name);
}

/**
 * True when `name` is a valid, non-hazardous target name for a renamed property key.
 * - `OBJECT_PROTO_HAZARD_PROPS` (`toString`, `constructor`, `then`, `toJSON`, `__proto__`, etc.)
 *   are ALWAYS forbidden on every object.
 * - On provably plain objects (`plainObject: true`), safe domain names such as `name`, `size`,
 *   `values`, `entries`, `filter`, `keys`, `default`, `match`, `length` are permitted (shorthand
 *   sites expand to `default: x` when needed).
 * - On non-plain or unknown objects (classes, functions, arrays, collections, prototypes, module
 *   exports/namespaces), the full `PROTO_AND_RUNTIME_PROPS` set and reserved words remain blocked.
 */
export function isUsablePropName(name, { plainObject = false } = {}) {
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) return false;
  if (OBJECT_PROTO_HAZARD_PROPS.has(name)) return false;
  if (plainObject) return !RESERVED.has(name) || name === 'default';
  return !RESERVED.has(name) && !PROTO_AND_RUNTIME_PROPS.has(name);
}

/** Binding of `Identifier`/`JSXIdentifier` `path`; declaration ids bind in their enclosing scope. */
function bindingOfIdentifier(path) {
  const parent = path.parentPath;
  if ((parent?.isFunctionDeclaration() || parent?.isClassDeclaration()) && path.key === 'id') {
    return parent.scope.parent?.getBinding(path.node.name) ?? parent.scope.getBinding(path.node.name);
  }
  return path.scope.getBinding(path.node.name);
}

/** Identifier paths that bind or reference a program-level or free name, in traversal order. */
function globalIdentifiers(ast) {
  const out = [];
  traverse(ast, {
    'Identifier|JSXIdentifier'(path) {
      if (!(path.isReferencedIdentifier() || path.isBindingIdentifier())) return;
      if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
      const binding = bindingOfIdentifier(path);
      if (binding && !binding.scope.path.isProgram()) return;
      out.push({ path, name: path.node.name, kind: binding ? 'program' : 'free' });
    },
  });
  return out;
}

const firstUnsat = (r) => (r.unsat_clauses || [])[0]?.kind || r.error || 'not_equivalent';

/**
 * Rename-only equivalence of two parseable texts, with free names allowed to differ through a
 * consistent bijection. Returns the name correspondence for program-level and free names.
 */
function renameEquivalence(origCode, candCode) {
  const orig = parse(origCode);
  const cand = parse(candCode);
  if (!orig || !cand) return { ok: false, error: 'syntax_error' };
  let o;
  let c;
  try {
    o = globalIdentifiers(orig);
    c = globalIdentifiers(cand);
  } catch {
    return { ok: false, error: 'syntax_error' };
  }
  const origToCand = new Map();
  const candToOrig = new Map();
  let consistent = o.length === c.length;
  for (let i = 0; consistent && i < o.length; i++) {
    if (o[i].kind !== c[i].kind) { consistent = false; break; }
    const known = origToCand.get(o[i].name);
    const back = candToOrig.get(c[i].name);
    if ((known !== undefined && known !== c[i].name) || (back !== undefined && back !== o[i].name)) { consistent = false; break; }
    origToCand.set(o[i].name, c[i].name);
    candToOrig.set(c[i].name, o[i].name);
  }
  const freeBijection = {};
  if (consistent) for (const item of o) if (item.kind === 'free') freeBijection[item.name] = origToCand.get(item.name);
  const check = checkJsFormalEquivalence(origCode, candCode, consistent ? { allowedGlobalBijection: freeBijection } : {});
  if (!consistent || !check.formally_equivalent) return { ok: false, error: firstUnsat(check), check };
  const kinds = new Map(o.map((item) => [item.name, item.kind]));
  return { ok: true, origToCand, candToOrig, kinds };
}

/** Put the candidate's program-level and free names back to the originals they stand for. */
function rebindGlobals(candCode, candToOrig) {
  const ast = parse(candCode);
  if (!ast) return null;
  let items;
  try { items = globalIdentifiers(ast); } catch { return null; }
  for (const item of items) {
    const orig = candToOrig.get(item.name);
    if (orig !== undefined) {
      // Never let a restored free/outer name be silently captured by an enclosing local binding.
      if (item.kind === 'free' && item.path.scope.getBinding(orig)) return null;
      item.path.node.name = orig;
    }
  }
  // `{fetchUser}` restored to `{a: fetchUser}`-style pairs must keep their key.
  traverse(ast, {
    noScope: true,
    ObjectProperty(path) {
      const n = path.node;
      if (n.shorthand && n.key.type === 'Identifier' && n.value.type === 'Identifier' && n.key.name !== n.value.name) n.shorthand = false;
    },
  });
  const out = print(ast);
  return parseError(out) ? null : out;
}

const SYNTHETIC_WRAPPER_IDS = new Set(['__SM_Class__', '__SM_Base__']);

function assignedFunctionUnitOwnName(ast) {
  const first = ast?.program?.body?.[0];
  if (
    first?.type === 'ExpressionStatement' &&
    first.expression?.type === 'AssignmentExpression' &&
    first.expression.operator === '=' &&
    first.expression.left?.type === 'Identifier'
  ) {
    const rhs = first.expression.right;
    if (
      rhs?.type === 'ArrowFunctionExpression' ||
      rhs?.type === 'FunctionExpression' ||
      rhs?.type === 'ClassExpression' ||
      rhs?.type === 'ObjectExpression' ||
      rhs?.type === 'CallExpression' ||
      (rhs?.type === 'NewExpression' && rhs.callee?.type === 'ClassExpression')
    ) {
      return first.expression.left.name;
    }
  }
  return null;
}

function splitRenames(origToCand, kinds, origCode = null) {
  const own = {};
  const callee = {};
  const assignedOwn = origCode ? assignedFunctionUnitOwnName(parse(origCode)) : null;
  for (const [from, to] of origToCand) {
    if (from === to || SYNTHETIC_WRAPPER_IDS.has(from) || SYNTHETIC_WRAPPER_IDS.has(to)) continue;
    if (kinds.get(from) === 'program' || (assignedOwn && from === assignedOwn)) own[from] = to;
    else if (kinds.get(from) === 'free') callee[from] = to;
  }
  return { own, callee };
}

/**
 * Pair the original's identifiers with the candidate's by token alignment and vote a name per
 * original binding. Works when the structure changed. Returns renames for local bindings
 * (applied to the original structure), `own` and `callee` proposals, and per-name rejections.
 */
function salvageNames(origCode, candCode) {
  const orig = parse(origCode);
  const ot = lexJs(origCode);
  const ct = lexJs(candCode);
  if (!orig || !ot || !ct) return null;
  const assignedOwn = assignedFunctionUnitOwnName(orig);
  const at = new Map();
  traverse(orig, {
    'Identifier|JSXIdentifier'(path) {
      if (!(path.isReferencedIdentifier() || path.isBindingIdentifier())) return;
      if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
      const binding = bindingOfIdentifier(path);
      const kind = !binding ? (assignedOwn && path.node.name === assignedOwn ? 'program' : 'free') : binding.scope.path.isProgram() ? 'program' : 'local';
      at.set(path.node.start, { key: binding || `free:${path.node.name}`, name: path.node.name, kind, binding });
    },
  });
  const votes = new Map();
  for (const [ci, oi] of alignTokens(ct, ot)) {
    const o = ot[oi];
    const c = ct[ci];
    if (o.kind !== 'id' || c.kind !== 'id') continue;
    const info = at.get(o.start);
    if (!info) continue;
    if (!votes.has(info.key)) votes.set(info.key, { info, counts: new Map(), total: 0 });
    const v = votes.get(info.key);
    v.counts.set(c.value, (v.counts.get(c.value) || 0) + 1);
    v.total++;
  }
  const local = [];
  const own = {};
  const callee = {};
  const rejected = {};
  for (const { info, counts, total } of votes.values()) {
    const [best, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (best === info.name) continue;
    if (n / total < 0.6) { rejected[info.name] = { reason: 'ambiguous', candidates: [...counts.keys()].slice(0, 4) }; continue; }
    if (!isUsableName(best)) { rejected[info.name] = { reason: 'unusable_name', proposed: best }; continue; }
    if (info.kind === 'local') local.push({ binding: info.binding, from: info.name, to: best, support: n });
    else if (info.kind === 'program') own[info.name] = best;
    else callee[info.name] = best;
  }
  return { ast: orig, local, own, callee, rejected };
}

/** Apply local renames to the original structure, refusing any that would capture or collide. */
function applyLocalRenames(origCode, salvage) {
  const ast = salvage.ast;
  const free = new Set();
  traverse(ast, {
    'Identifier|JSXIdentifier'(path) {
      if (path.isReferencedIdentifier() && !path.scope.getBinding(path.node.name)) free.add(path.node.name);
    },
  });
  const applied = {};
  const rejected = { ...salvage.rejected };
  for (const { binding, from, to } of salvage.local.sort((a, b) => b.support - a.support)) {
    const refs = [...binding.referencePaths, ...binding.constantViolations];
    let reason = null;
    if (free.has(to)) reason = 'shadows_global';
    else if (binding.scope.hasBinding(to)) reason = 'name_in_use';
    else if (binding.path?.scope && binding.path.scope !== binding.scope && binding.path.scope.hasBinding(to)) reason = 'captured_by_inner_binding';
    else if (refs.some((ref) => ref.scope.hasBinding(to))) reason = 'captured_by_inner_binding';
    if (reason) { rejected[from] = { reason, proposed: to }; continue; }
    binding.scope.rename(from, to);
    applied[from] = to;
  }
  const code = Object.keys(applied).length ? print(ast) : origCode;
  const check = checkJsFormalEquivalence(origCode, code);
  if (!check.formally_equivalent) {
    // Do not discard all valid local renames when a single rename caused the equivalence mismatch:
    // retry each candidate rename individually against `origCode`.
    if (Object.keys(applied).length > 1) {
      let curCode = origCode;
      const keptApplied = {};
      const keptRejected = { ...rejected };
      for (const [from, to] of Object.entries(applied)) {
        const single = applyUnitRenameManifest(curCode, { renames: { [from]: to } });
        if (single.tier === 'proven' && single.code !== curCode && checkJsFormalEquivalence(origCode, single.code).formally_equivalent) {
          curCode = single.code;
          keptApplied[from] = to;
        } else {
          keptRejected[from] = { reason: firstUnsat(check), proposed: to };
        }
      }
      if (Object.keys(keptApplied).length) {
        return { code: curCode, applied: keptApplied, rejected: keptRejected };
      }
    }
    return { code: origCode, applied: {}, rejected: { ...rejected, '*': { reason: firstUnsat(check) } } };
  }
  return { code, applied, rejected };
}

function programFunctions(origCode) {
  const ast = parse(origCode);
  const names = [];
  if (!ast) return names;
  for (const stmt of ast.program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (!decl) continue;
    if (decl.type === 'FunctionDeclaration' && decl.id) names.push(decl.id.name);
    if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier' && d.init && /Function|ArrowFunction/.test(d.init.type)) names.push(d.id.name);
      }
    }
  }
  return names;
}

function hasSelfRecursiveReference(ast, fnName) {
  if (!ast || !fnName) return false;
  let found = false;
  traverse(ast, {
    Program(path) {
      const b = path.scope.getOwnBinding(fnName);
      if (!b || !b.path) return;
      const declNode = b.path.node;
      const start = declNode?.start;
      const end = declNode?.end;
      if (start != null && end != null) {
        for (const rp of b.referencePaths || []) {
          const rs = rp.node?.start;
          if (rs != null && rs >= start && rs < end) {
            found = true;
            return;
          }
        }
      }
      if (b.path.isVariableDeclarator()) {
        const initPath = b.path.get('init');
        if (initPath?.isFunctionExpression() && initPath.node.id?.name) {
          const innerB = initPath.scope.getOwnBinding(initPath.node.id.name);
          if (innerB && (innerB.referencePaths?.length || 0) > 0) {
            found = true;
          }
        }
      }
    },
  });
  return found;
}

function freeNames(origCode) {
  const ast = parse(origCode);
  const out = new Set();
  if (!ast) return [];
  for (const item of globalIdentifiers(ast)) if (item.kind === 'free') out.add(item.name);
  return [...out];
}

function hasExecutionHazard(origCode) {
  const ast = parse(origCode);
  if (!ast) return true;
  if (protectedRenameBindings(ast).sourceSensitive) return true;
  let hazard = false;
  traverse(ast, {
    CallExpression(path) { if (path.node.callee.type === 'Identifier' && path.node.callee.name === 'eval') hazard = true; },
    WithStatement() { hazard = true; },
  });
  return hazard;
}

const show = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s && s.length > 120 ? s.slice(0, 117) + '...' : s;
};

const BLOCK_FIELDS = {
  IfStatement: ['consequent', 'alternate'],
  ForStatement: ['body'], ForInStatement: ['body'], ForOfStatement: ['body'], WhileStatement: ['body'], DoWhileStatement: ['body'],
  BlockStatement: null, TryStatement: ['block', 'finalizer'], LabeledStatement: ['body'],
};

function statementKey(node) {
  const text = generate(node, { compact: true }).code;
  const canon = canonicalizeJs(text);
  return canon.ok ? canon.code : text;
}

/** Longest common subsequence of two key lists, as index pairs. */
function lcsPairs(a, b) {
  const n = a.length;
  const m = b.length;
  if (n * m > 250000) return [];
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { out.push([i, j]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return out;
}

const bodyOf = (node) => (t.isBlockStatement(node) ? node.body : null);

/**
 * Merge statement lists: statements equivalent on both sides come from the model (`c`), the rest
 * from the original structure (`n`). A single differing compound statement of the same kind on
 * both sides is merged recursively (its header must match; the final check enforces it).
 */
function mergeStatements(n, c, counts, recurse) {
  const kn = n.map(statementKey);
  const kc = c.map(statementKey);
  const out = [];
  let pn = 0;
  let pc = 0;
  for (const [i, j] of [...lcsPairs(kn, kc), [n.length, c.length]]) {
    const gapN = n.slice(pn, i);
    const gapC = c.slice(pc, j);
    if (recurse && gapN.length === 1 && gapC.length === 1 && gapN[0].type === gapC[0].type && gapN[0].type in BLOCK_FIELDS) {
      out.push(mergeCompound(gapN[0], gapC[0], counts));
    } else {
      out.push(...gapN);
      counts.reverted += gapN.length;
    }
    if (i < n.length) { out.push(c[j]); counts.kept++; }
    pn = i + 1;
    pc = j + 1;
  }
  return out;
}

function mergeCompound(nNode, cNode, counts) {
  const node = t.cloneNode(cNode, true);
  if (t.isBlockStatement(node)) { node.body = mergeStatements(nNode.body, cNode.body, counts, true); return node; }
  for (const field of BLOCK_FIELDS[node.type]) {
    const nb = bodyOf(nNode[field]);
    const cb = bodyOf(cNode[field]);
    if (nb && cb) node[field] = t.blockStatement(mergeStatements(nb, cb, counts, true));
    else if (nNode[field] || cNode[field]) node[field] = nNode[field] ? t.cloneNode(nNode[field], true) : null;
  }
  return node;
}

function mainBody(ast) {
  const body = ast.program.body;
  if (body.length === 1) {
    const only = body[0].type === 'ExportNamedDeclaration' || body[0].type === 'ExportDefaultDeclaration' ? body[0].declaration : body[0];
    if (t.isFunctionDeclaration(only) || t.isClassDeclaration(only)) return t.isFunctionDeclaration(only) ? only.body : null;
    if (t.isVariableDeclaration(only) && only.declarations.length === 1 && t.isFunction(only.declarations[0].init)
        && t.isBlockStatement(only.declarations[0].init.body)) return only.declarations[0].init.body;
  }
  return ast.program;
}

/**
 * Keep the model's statements wherever they are provably equivalent and the original's elsewhere.
 * `namedCode` is the original structure with the model's local names; `rebound` the model's code
 * with the original outer names. Returns null unless the merge keeps something and is proven.
 */
function mergeRewrite(origCode, namedCode, rebound) {
  const nAst = parse(namedCode);
  const cAst = parse(rebound);
  if (!nAst || !cAst) return null;
  const nb = mainBody(nAst);
  const cb = mainBody(cAst);
  if (!nb || !cb) return null;
  const co = canonicalizeJs(origCode);
  for (const recurse of [true, false]) {
    const counts = { kept: 0, reverted: 0 };
    const merged = parse(namedCode);
    const target = mainBody(merged);
    target.body = mergeStatements(nb.body, cb.body, counts, recurse);
    if (!counts.kept) return null;
    const code = print(merged);
    const cm = canonicalizeJs(code);
    if (co.ok && cm.ok && checkJsFormalEquivalence(co.code, cm.code).formally_equivalent) {
      return { code, kept: counts.kept, reverted: counts.reverted };
    }
  }
  return null;
}

/** One instruction per problem, in terms the model can act on. */
export function describeIssues(clauses = [], { lines = true } = {}) {
  // Once the structure differs, references no longer line up: binding complaints would be noise.
  if (clauses.some((u) => u.kind === 'ast_structure_mismatch')) {
    clauses = clauses.filter((u) => !['alpha_binder_capture', 'free_global_captured', 'bound_escaped_to_free',
      'unauthorized_prop_mutation', 'prop_split_brain', 'string_literal_mismatch'].includes(u.kind));
  }
  const at = (label, line) => (lines && line ? ` (${label} line ${line})` : '');
  const ctx = (piece, context) => (context && context !== piece && context.includes(piece) ? `\`${piece}\` in \`${context}\`` : `\`${piece}\``);
  const out = [];
  for (const u of clauses) {
    switch (u.kind) {
      case 'ast_structure_mismatch': {
        const quoted = [];
        for (const d of u.divergences || []) {
          // A second difference inside a statement already quoted adds nothing.
          if (d.change !== 'more' && quoted.some((q) => q.orig_context && q.orig_context === d.orig_context && q.orig.includes(d.orig))) continue;
          quoted.push(d);
          if (d.change === 'more') { out.push({ kind: 'structure', message: `${d.count} more places differ.` }); continue; }
          out.push({
            kind: 'structure', orig_line: d.orig_line, yours_line: d.ren_line, original: d.orig, yours: d.ren,
            message: d.change === 'added'
              ? `You added ${ctx(d.ren, d.ren_context)}${at('your', d.ren_line)}; the original has nothing there.`
              : d.change === 'removed'
                ? `You removed ${ctx(d.orig, d.orig_context)}${at('original', d.orig_line)}.`
                : `The original has ${ctx(d.orig, d.orig_context)}${at('', d.orig_line)}; yours has ${ctx(d.ren, d.ren_context)}${at('your', d.ren_line)}.`,
          });
        }
        if (!(u.divergences || []).length) out.push({ kind: 'structure', message: 'The structure differs from the original.' });
        break;
      }
      case 'string_literal_mismatch':
        out.push({ kind: 'literal', orig_line: u.line, message: `String ${show(u.orig_value)} became ${show(u.ren_value)} (original line ${u.line}). Strings are data: keep them exactly.` });
        break;
      case 'unauthorized_prop_mutation':
        out.push({ kind: 'property', orig_line: u.line, message: `Property \`${u.orig_prop}\` was renamed to \`${u.ren_prop}\`. Property names are shared with code and data outside this unit: keep \`${u.orig_prop}\`.` });
        break;
      case 'alpha_binder_capture':
        out.push({ kind: 'binding', orig_line: u.line, yours_line: u.ren_line, original: u.orig_snippet, yours: u.ren_snippet,
          message: `\`${u.ren_name}\` (your line ${u.ren_line || '?'}) refers to a different variable than \`${u.orig_name}\` did (original line ${u.line}). Give each variable its own name and keep every reference pointing at the same variable.` });
        break;
      case 'free_global_captured':
        out.push({ kind: 'binding', orig_line: u.line, message: `\`${u.orig_name}\` is defined outside this unit, but in yours \`${u.ren_name}\` is a local that hides it (original line ${u.line}). Rename the local.` });
        break;
      case 'bound_escaped_to_free':
        out.push({ kind: 'binding', orig_line: u.line, message: `\`${u.ren_name}\` should be the local \`${u.orig_name}\` (original line ${u.line}) but is not declared in yours: a typo or a missing declaration.` });
        break;
      case 'unsafe_reflection_rename':
        out.push({ kind: 'hazard', message: `\`${u.orig_name}\` is read by name at runtime (\`.name\` or \`toString\`): keep the name \`${u.orig_name}\`.` });
        break;
      case 'unsafe_eval_or_with_rename':
        out.push({ kind: 'hazard', message: `\`${u.orig_name}\` is visible to \`eval\` or \`with\`: keep the name \`${u.orig_name}\`.` });
        break;
      case 'sloppy_block_function_rename':
        out.push({ kind: 'hazard', message: `\`${u.orig_name}\` is a function declared in a block in sloppy mode, so it is also visible outside the block: keep the name.` });
        break;
      case 'global_object_binding_rename':
        out.push({ kind: 'hazard', message: `\`${u.orig_name}\` is a global of a classic script, reachable as \`window.${u.orig_name}\` from other scripts.` });
        break;
      case 'observed_source_text_changed':
        out.push({ kind: 'hazard', message: 'This code reads its own source text (`Function.prototype.toString`): return it unchanged.' });
        break;
      case 'declaration_kind_changed':
        out.push({ kind: 'structure', orig_line: u.line, yours_line: u.ren_line, message: `\`${u.orig_kind} ${u.orig_name}\` became \`${u.ren_kind}\` (original line ${u.line}): it is assigned later, may be read before it is set, or is shared with code outside this unit. Keep \`${u.orig_kind}\`.` });
        break;
      case 'export_surface_changed':
        out.push({ kind: 'interface', message: `Exported names changed from ${show(u.orig_exports)} to ${show(u.ren_exports)}: keep exported names.` });
        break;
      case 'import_target_changed':
        out.push({ kind: 'interface', message: 'Imports changed: keep every import source and imported name.' });
        break;
      default:
        out.push({ kind: u.kind, message: `${u.kind}${u.line ? ` (original line ${u.line})` : ''}.` });
    }
  }
  return out;
}

function describeCounterexample(diff) {
  const f = (diff.functions || []).find((x) => !x.ok);
  if (diff.reason === 'load_differs') return `Loading the unit behaves differently: original ${show(diff.detail?.original)}, yours ${show(diff.detail?.yours)}.`;
  if (!f) return diff.reason ? `Runtime comparison: ${diff.reason}.` : null;
  if (f.reason === 'not_exercised') return `\`${f.name}\` could not be exercised in the sandbox, so the change could not be tested.`;
  if (!f.counterexample) return `\`${f.name}\`: ${f.reason}.`;
  const { args, original, yours } = f.counterexample;
  const outcome = (r) => (r?.timeout ? 'timed out' : r?.out?.threw ? `threw ${r.out.threw}` : `returned ${show(r?.out?.returned)}`);
  const parts = [`Calling \`${f.name}(${args.map(show).join(', ')})\`: the original ${outcome(original)}, yours ${outcome(yours)}.`];
  if (JSON.stringify(original?.calls) !== JSON.stringify(yours?.calls)) parts.push(`Calls made: original ${show(original?.calls)}, yours ${show(yours?.calls)}.`);
  if (JSON.stringify(original?.args_after) !== JSON.stringify(yours?.args_after)) parts.push(`Arguments afterwards: original ${show(original?.args_after)}, yours ${show(yours?.args_after)}.`);
  if (JSON.stringify(original?.cb_probes || []) !== JSON.stringify(yours?.cb_probes || [])) parts.push(`Callback behaviour differed when probed: original ${show(original?.cb_probes)}, yours ${show(yours?.cb_probes)}.`);
  return parts.join(' ');
}

const NEUTRAL_UNUSED_PARAM_RE = /^_(?:_|unused\w*|arg\d*|param\d*|\d+)?$/i;

function isUnreferencedSimpleParam(binding) {
  if (!binding || binding.kind !== 'param') return false;
  if ((binding.referencePaths?.length || 0) > 0) return false;
  if ((binding.constantViolations?.length || 0) > 0) return false;
  const bp = binding.path;
  if (!bp || !bp.isIdentifier()) return false;
  const parent = bp.parentPath;
  if (parent?.isAssignmentPattern() && parent.node.left === bp.node) return false;
  if (parent?.isObjectProperty() || parent?.isArrayPattern() || parent?.isRestElement()) return false;
  return true;
}

function isScopeInside(scope, ancestor) {
  let cur = scope;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function collectUnusedParamPositions(code) {
  const parsed = parseUnitCode(code);
  if (!parsed) return { fnCount: 0, items: [] };
  const items = [];
  let fnIdx = 0;
  traverse(parsed.ast, {
    Function(fnPath) {
      const idx = fnIdx++;
      const params = fnPath.node.params || [];
      for (let pIdx = 0; pIdx < params.length; pIdx++) {
        const param = params[pIdx];
        if (!t.isIdentifier(param)) continue;
        const b = fnPath.scope.getBinding(param.name);
        if (isUnreferencedSimpleParam(b)) {
          items.push({ fnIdx: idx, paramIdx: pIdx, paramCount: params.length, origName: param.name });
        }
      }
    },
  });
  return { fnCount: fnIdx, items };
}

function revertSpeculativeUnusedParamsInCode(origCode, candCode) {
  const { fnCount: origFnCount, items: targets } = collectUnusedParamPositions(origCode);
  if (!targets.length || typeof candCode !== 'string' || !candCode) return { code: candCode, reverted: {} };
  const byFn = new Map();
  for (const item of targets) {
    let list = byFn.get(item.fnIdx);
    if (!list) { list = []; byFn.set(item.fnIdx, list); }
    list.push(item);
  }
  const parsed = parseUnitCode(candCode);
  if (!parsed) return { code: candCode, reverted: {} };
  const { ast, offset } = parsed;
  const candFns = [];
  traverse(ast, {
    Function(fnPath) {
      candFns.push(fnPath);
    },
  });
  const sameFnCount = candFns.length === origFnCount;
  const edits = [];
  const reverted = {};
  for (let idx = 0; idx < candFns.length; idx++) {
    if (!sameFnCount && idx > 0) break;
    const items = byFn.get(idx);
    if (!items) continue;
    const fnPath = candFns[idx];
    const params = fnPath.node.params || [];
    const taken = new Set(Object.keys(fnPath.scope.bindings || {}));
    fnPath.traverse({
      'Identifier|JSXIdentifier'(idPath) {
        if (!idPath.isReferencedIdentifier()) return;
        const b = idPath.scope.getBinding(idPath.node.name);
        // Protect globals and enclosing-scope bindings referenced inside this function from shadowing.
        if (!b || !isScopeInside(b.scope, fnPath.scope)) {
          taken.add(idPath.node.name);
        }
      },
    });
    for (const { paramIdx, paramCount, origName } of items) {
      if (params.length !== paramCount) continue;
      const param = params[paramIdx];
      if (!t.isIdentifier(param) || param.start == null || param.end == null) continue;
      const curName = param.name;
      if (curName === origName || NEUTRAL_UNUSED_PARAM_RE.test(curName)) continue;
      const curBinding = fnPath.scope.getBinding(curName);
      if (!isUnreferencedSimpleParam(curBinding)) continue;
      let targetName = origName;
      if (taken.has(targetName) && targetName !== curName) {
        targetName = `_unusedParam${paramIdx + 1}`;
        let n = 2;
        while (taken.has(targetName)) targetName = `_unusedParam${paramIdx + 1}_${n++}`;
      }
      taken.add(targetName);
      edits.push({ start: param.start - offset, end: param.end - offset, text: targetName });
      reverted[origName] = { proposed: curName, kept: targetName };
    }
  }
  if (!edits.length) return { code: candCode, reverted: {} };
  const applied = applyEdits(candCode, edits);
  return { code: applied.code, reverted };
}

/**
 * The candidate with the original's `var`/`let`/`const` wherever the model's choice could be
 * observed (`let count` shared with other units made `const`): the rest of its rewrite stands.
 */
function restoreDeclarationKinds(origCode, candCode) {
  const declarators = (ast) => {
    const out = [];
    if (ast) traverse(ast, { VariableDeclarator(path) { out.push(path); } });
    return out;
  };
  const o = declarators(parse(origCode));
  const c = declarators(parse(candCode));
  if (o.length !== c.length) return candCode;
  const wanted = new Map(); // candidate declaration -> the kinds its declarators need
  for (let i = 0; i < o.length; i++) {
    const from = o[i].parent.kind;
    const decl = c[i].parent;
    if (!wanted.has(decl)) wanted.set(decl, new Set());
    wanted.get(decl).add(from === decl.kind || mayChangeKind(o[i], from, decl.kind) ? decl.kind : from);
  }
  const edits = [...wanted].filter(([decl, kinds]) => kinds.size === 1 && !kinds.has(decl.kind) && candCode.startsWith(decl.kind, decl.start))
    .map(([decl, kinds]) => ({ start: decl.start, end: decl.start + decl.kind.length, text: [...kinds][0] }));
  return edits.length ? applyEdits(candCode, edits).code : candCode;
}

/**
 * Decide what to keep from `candCode` for the unit `origCode` and explain it.
 * `{tier, proof, code, own_renames, callee_proposals, local_renames, rejected_names, issues, counterexample}`.
 * `code` has the original program-level and free names.
 */
export function assessUnit(origCode, candCode, { allowTested = true, allowUnusedParamRenames = true } = {}) {
  const finalize = (res) => {
    if (allowUnusedParamRenames || !res || typeof res.code !== 'string') return res;
    const rev = revertSpeculativeUnusedParamsInCode(origCode, res.code);
    if (!Object.keys(rev.reverted).length) return res;
    const nextLocal = { ...(res.local_renames || {}) };
    const nextRejected = { ...(res.rejected_names || {}) };
    for (const [origName, info] of Object.entries(rev.reverted)) {
      if (info.kept === origName) {
        if (nextLocal[origName] === info.proposed) delete nextLocal[origName];
      } else {
        nextLocal[origName] = info.kept;
      }
      nextRejected[origName] = { proposed: info.proposed, reason: 'unused_param_no_evidence' };
    }
    let nextVerified = res.verified_code;
    if (typeof nextVerified === 'string') {
      nextVerified = nextVerified === res.code ? rev.code : revertSpeculativeUnusedParamsInCode(origCode, nextVerified).code;
    }
    let nextTier = res.tier;
    if (
      nextTier === 'names_only'
      && !Object.keys(nextLocal).length
      && !Object.keys(res.own_renames || {}).length
      && !Object.keys(res.callee_proposals || {}).length
      && !Object.keys(res.prop_proposals || {}).length
    ) {
      nextTier = 'original';
    }
    return { ...res, tier: nextTier, code: rev.code, verified_code: nextVerified, local_renames: nextLocal, rejected_names: nextRejected };
  };
  const result = { tier: 'original', proof: null, code: origCode, own_renames: {}, callee_proposals: {}, prop_proposals: {}, local_renames: {}, rejected_names: {}, issues: [] };
  if (!parse(origCode)) return { ...result, issues: [{ kind: 'internal', message: 'original unit does not parse on its own' }] };
  const syntax = parseError(candCode);
  if (syntax) {
    result.issues.push({ kind: 'syntax', message: `Your code does not parse: ${syntax}` });
    return result;
  }
  // Property names the rewrite restores are proposals for the whole file; the unit is checked
  // with the original keys put back.
  const props = propertyPairs(origCode, candCode);
  result.prop_proposals = props.pairs;
  candCode = restoreDeclarationKinds(origCode, props.code);

  // Proven: exactly, then modulo canonical form.
  const exact = renameEquivalence(origCode, candCode);
  let proven = exact.ok ? { ...exact, proof: 'exact' } : null;
  let canonCheck = null;
  if (!proven) {
    const co = canonicalizeJs(origCode);
    const cc = canonicalizeJs(candCode);
    if (co.ok && cc.ok) {
      const canon = renameEquivalence(co.code, cc.code);
      if (canon.ok) proven = { ...canon, proof: 'canonical' };
      else canonCheck = canon.check;
    }
  }
function filterReadableDataGlobalOwnRenames(origCode, own) {
  if (!own || !Object.keys(own).length) return own || {};
  const ast = parse(origCode);
  const firstStmt = ast?.program?.body?.[0];
  const isNonFnTopVar = firstStmt?.type === 'VariableDeclaration' && !(
    firstStmt.declarations?.length === 1 &&
    (firstStmt.declarations[0].init?.type === 'ArrowFunctionExpression' || firstStmt.declarations[0].init?.type === 'FunctionExpression')
  );
  if (!isNonFnTopVar) return own;
  const filtered = {};
  for (const [k, v] of Object.entries(own)) {
    const isReadable = typeof k === 'string' && k.length >= 4 && !/_0x[0-9a-f]{3,}/i.test(k) && !/^[$_][A-Za-z0-9]{0,2}\$?$/.test(k);
    if (!isReadable) filtered[k] = v;
  }
  return filtered;
}

  if (proven) {
    const rebound = rebindGlobals(candCode, proven.candToOrig);
    const co = canonicalizeJs(origCode);
    const cr = rebound && canonicalizeJs(rebound);
    const recheck = cr?.ok && checkJsFormalEquivalence(co.code, cr.code);
    if (recheck?.formally_equivalent) {
      const { own: rawOwn, callee } = splitRenames(proven.origToCand, proven.kinds, origCode);
      const own = filterReadableDataGlobalOwnRenames(origCode, rawOwn);
      // Extract exact local/param rename map so downstream repair, stats, and RL can see
      // every local renamed (or missed) on `proven` rewrites too.
      let provenLocals = {};
      try {
        const origIds = extractUnitIdentifiers(origCode);
        const rebIds = extractUnitIdentifiers(rebound);
        const ob = (origIds.ordered_bindings || []).map((b) => b.id);
        const rb = (rebIds.ordered_bindings || []).map((b) => b.id);
        if (ob.length && ob.length === rb.length) {
          for (let i = 0; i < ob.length; i++) {
            if (ob[i] && rb[i] && ob[i] !== rb[i] && !provenLocals[ob[i]]) provenLocals[ob[i]] = rb[i];
          }
        } else {
          const salv = salvageNames(origCode, candCode);
          if (salv?.local) {
            for (const item of salv.local) {
              if (item?.from && item?.to && item.from !== item.to && !provenLocals[item.from]) {
                provenLocals[item.from] = item.to;
              }
            }
          }
        }
      } catch { /* ignore */ }
      return finalize({ ...result, tier: 'proven', proof: proven.proof, code: rebound, verified_code: rebound, own_renames: own, callee_proposals: callee, local_renames: provenLocals });
    }
    result.issues.push({ kind: 'binding', message: 'A local in your code has the same name as something defined outside this unit; rename the local.' });
  } else {
    // Report against the canonical comparison when it ran: that is the bar the rewrite must meet.
    result.issues.push(...describeIssues((canonCheck || exact.check)?.unsat_clauses || [], { lines: !canonCheck }));
  }

  // Names from the rewrite, whatever its structure.
  const salvage = salvageNames(origCode, candCode);
  const salvageOwn = filterReadableDataGlobalOwnRenames(origCode, salvage?.own || {});
  const named = salvage ? applyLocalRenames(origCode, salvage) : { code: origCode, applied: {}, rejected: {} };
  const hasSalvaged = Boolean(
    salvage && (
      Object.keys(named.applied).length ||
      Object.keys(salvageOwn).length ||
      Object.keys(salvage.callee).length ||
      Object.keys(result.prop_proposals || {}).length
    )
  );
  Object.assign(result, {
    tier: hasSalvaged ? 'names_only' : 'original',
    code: named.code, own_renames: salvageOwn, callee_proposals: salvage?.callee || {},
    local_renames: named.applied, rejected_names: named.rejected,
  });

  // Partly proven: the model's statements wherever equivalent, the original's where not.
  const candToOrig = new Map(Object.entries({ ...(salvage?.own || {}), ...(salvage?.callee || {}) }).map(([o, c]) => [c, o]));
  const reboundForMerge = salvage ? rebindGlobals(candCode, candToOrig) : null;
  const merged = reboundForMerge && mergeRewrite(origCode, named.code, reboundForMerge);
  if (merged) {
    Object.assign(result, { tier: 'proven', proof: 'partial', code: merged.code,
      kept_statements: merged.kept, reverted_statements: merged.reverted });
  }

  // Tested: run the whole rewrite (with the original's outer names) against the original.
  if (allowTested && salvage && !hasExecutionHazard(origCode) && !(merged && !merged.reverted)) {
    const known = new Set(freeNames(origCode));
    const candAst = parse(candCode);
    const unknown = candAst ? [...new Set(globalIdentifiers(candAst).filter((g) => g.kind === 'free' && !candToOrig.has(g.name) && !known.has(g.name)).map((g) => g.name))] : [];
    const functions = programFunctions(origCode);
    if (unknown.length) {
      result.issues.push({ kind: 'binding', message: `Your code uses ${unknown.slice(0, 5).map((n) => `\`${n}\``).join(', ')}, which the original does not define or use.` });
    } else if (functions.length) {
      const rebound = rebindGlobals(candCode, candToOrig);
      const reboundAst = rebound ? parse(rebound) : null;
      let shadowsOuter = false;
      if (reboundAst) {
        traverse(reboundAst, {
          Scopable(scPath) {
            if (scPath.isProgram() || shadowsOuter) return;
            for (const name of Object.keys(scPath.scope.bindings)) {
              if (known.has(name)) { shadowsOuter = true; return; }
            }
          },
        });
      }
      if (shadowsOuter) {
        result.issues.push({ kind: 'binding', message: 'A local or parameter in your code has the same name as something defined outside this unit; rename the local.' });
      } else if (rebound) {
        // Soundness guard: never allow differential fuzzing to certify a rewrite that silently
        // kept an un-reverted property rename (`incident.severity` when original read `e.t`)
        // or introduced brand-new self-recursion on a function that was not recursive in the original.
        const origAstForGuard = parse(origCode);
        const origPropSet = new Set(propertySites(origAstForGuard).names);
        const rebPropSet = reboundAst ? new Set(propertySites(reboundAst).names) : new Set();
        const extraProps = [...rebPropSet].filter((k) => !origPropSet.has(k));
        const newSelfRec = functions.filter((fnName) => !hasSelfRecursiveReference(origAstForGuard, fnName) && hasSelfRecursiveReference(reboundAst, fnName));
        // Soundness guard: reject any `tested` candidate that introduces duplicate var/binding
        // declarations in a function/block scope, loses unique local bindings relative to the
        // original scope, or maps two distinct original bindings to the same target name in one scope.
        const detectTestedBindingCollision = () => {
          if (!origAstForGuard || !reboundAst) return 'missing_ast';
          // 1. Two distinct original bindings mapped to the same target name in the same scope.
          const targetsByOrigScope = new Map();
          for (const item of (salvage.local || [])) {
            const sc = item?.binding?.scope;
            if (!sc || !item.from || !item.to) continue;
            let m = targetsByOrigScope.get(sc);
            if (!m) { m = new Map(); targetsByOrigScope.set(sc, m); }
            const prevFrom = m.get(item.to);
            if (prevFrom && prevFrom !== item.from) return `duplicate_target:${item.to}`;
            m.set(item.to, item.from);
          }
          // 2. Duplicate var/param/function/block binding declarations in any scope of `reboundAst`.
          const declsByScope = new Map();
          let dupDecl = null;
          const recordDecl = (scope, name) => {
            if (!scope || !name || dupDecl) return;
            let seen = declsByScope.get(scope);
            if (!seen) { seen = new Set(); declsByScope.set(scope, seen); }
            if (seen.has(name)) { dupDecl = name; return; }
            seen.add(name);
          };
          traverse(reboundAst, {
            Function(fnPath) {
              if (dupDecl) return;
              for (const param of fnPath.node.params || []) {
                for (const nm of Object.keys(t.getBindingIdentifiers(param))) recordDecl(fnPath.scope, nm);
              }
            },
            VariableDeclarator(dPath) {
              if (dupDecl) return;
              const declKind = dPath.parent?.kind;
              const owner = declKind === 'var'
                ? (dPath.scope.getFunctionParent() || dPath.scope.getProgramParent())
                : dPath.scope;
              for (const nm of Object.keys(t.getBindingIdentifiers(dPath.node.id))) recordDecl(owner, nm);
            },
            FunctionDeclaration(fdPath) {
              if (dupDecl || !fdPath.node.id?.name) return;
              const owner = fdPath.parentPath?.scope;
              recordDecl(owner, fdPath.node.id.name);
            },
            ClassDeclaration(cdPath) {
              if (dupDecl || !cdPath.node.id?.name) return;
              const owner = cdPath.parentPath?.scope;
              recordDecl(owner, cdPath.node.id.name);
            },
            CatchClause(ccPath) {
              if (dupDecl || !ccPath.node.param) return;
              for (const nm of Object.keys(t.getBindingIdentifiers(ccPath.node.param))) recordDecl(ccPath.scope, nm);
            },
          });
          if (dupDecl) return `duplicate_decl:${dupDecl}`;
          return null;
        };
        const bindingCollision = detectTestedBindingCollision();
        if (extraProps.length) {
          result.issues.push({ kind: 'property', message: `Kept un-reverted property key(s) ${extraProps.slice(0, 5).map((k) => `\`${k}\``).join(', ')} not present in the original unit.` });
        } else if (newSelfRec.length) {
          result.issues.push({ kind: 'structure', message: `Introduced self-recursive reference to ${newSelfRec.slice(0, 5).map((k) => `\`${k}\``).join(', ')} that was not recursive in the original unit.` });
        } else if (bindingCollision) {
          result.issues.push({ kind: 'binding', message: 'Your rewrite has duplicate or collapsed local/var bindings in the same scope; give each distinct variable its own unique name.' });
        } else {
          const diff = verifyUnitDifferential(origCode, rebound, { functions, stubs: [...known] });
          if (diff.ok) return finalize({ ...result, tier: 'tested', proof: 'differential', code: rebound, verified_code: merged ? merged.code : named.code, issues: [], tested: diff.functions.map((f) => ({ name: f.name, runs: f.runs })) });
          const message = describeCounterexample(diff);
          if (message) result.counterexample = { message, detail: diff.functions?.find((f) => !f.ok)?.counterexample || diff.detail || null };
        }
      }
    }
  }
  result.verified_code = result.code;
  return finalize(result);
}

/** Feedback for one unit in the repair prompt. */
export function unitFeedback(unitId, assessment, { renamableKeys = null } = {}) {
  const lines = [];
  for (const issue of assessment.issues.slice(0, 8)) lines.push(`- ${issue.message}`);
  if (assessment.counterexample) lines.push(`- ${assessment.counterexample.message}`);
  const rejected = Object.entries(assessment.rejected_names || {}).filter(([k]) => k !== '*');
  if (rejected.length) {
    const why = ([from, r]) => (r.reason === 'ambiguous'
      ? `could not tell which of ${(r.candidates || []).map((c) => `\`${c}\``).join(' or ')} stands for \`${from}\``
      : `\`${r.proposed}\` for \`${from}\` (${r.reason.replace(/_/g, ' ')})`);
    lines.push(`- Names not used: ${rejected.slice(0, 8).map(why).join('; ')}.`);
  }
  const hasPropProblem = (assessment.issues || []).some((i) => i.kind === 'property' || i.kind === 'prop_split_brain');
  if (hasPropProblem && Array.isArray(renamableKeys)) {
    lines.push(renamableKeys.length
      ? `- Only rename property keys listed in Safe Renamable Property Keys (${renamableKeys.slice(0, 16).map((k) => `\`${k}\``).join(', ')}); keep every other property name exact and use one consistent name per key.`
      : '- This unit has no safe renamable property keys: keep every property name exact.');
  }
  const kept = { ...assessment.local_renames, ...assessment.own_renames };
  if (Object.keys(kept).length && assessment.tier === 'names_only') {
    lines.push(`- Kept your names (${Object.entries(kept).slice(0, 8).map(([a, b]) => `\`${a}\`→\`${b}\``).join(', ')}) on the original structure.`);
  }
  const props = Object.entries(assessment.prop_proposals || {});
  if (props.length) lines.push(`- Property names proposed for the whole file (applied where the objects stay inside it): ${props.slice(0, 8).map(([a, b]) => `\`${a}\`→\`${b}\``).join(', ')}.`);
  if (assessment.proof === 'partial') lines.unshift(`- Kept ${assessment.kept_statements} of your statements; ${assessment.reverted_statements} reverted to the original because of the differences below.`);
  const label = assessment.proof === 'partial' ? 'partly kept' : assessment.tier.replace('_', ' ');
  return `### ${unitId} (${label})\n${lines.join('\n')}`;
}

/**
 * Rename bindings anywhere in a file. Each proposal names an identifier as it is seen from an
 * anchor (an offset where a unit starts, or the program scope when there is none); it is resolved
 * to the binding visible there, so the same short name in different modules or closures is told
 * apart. Proposals for one binding are pooled: the best-verified name wins, then the most votes.
 * Edits are textual (identifier spans only), so layout is kept and offsets map exactly; renames
 * that would capture or be captured move the inner local to a fresh name, names already taken
 * get a numeric suffix, and name- or source-observed bindings stay.
 *
 * proposals: [{ key, from, to, anchor?: number, rank?: number }]
 * `foreignGlobals`: names the page's other scripts declare or use as globals. In a classic script
 * a top-level binding of such a name keeps it (another script uses it), and no top-level binding
 * is renamed to one (it would become theirs).
 */
export function applyScopedRenames(code, proposals = [], { foreignGlobals = null } = {}) {
  const ast = parse(code);
  const empty = { code, applied: {}, skipped: {}, adjusted: {}, locals_moved: 0, map: (o) => o };
  if (!ast) return { ok: false, error: 'unparseable', ...empty };
  let program;
  const scopes = [];
  const free = new Set();
  const everyName = new Set();
  const shorthandAt = new Set();
  const exportShortAt = new Set();
  const importShortAt = new Set();
  try {
    traverse(ast, {
      Program(path) { program = path; },
      Scopable(path) { if (!path.isProgram()) scopes.push(path.scope); },
      ObjectProperty(path) {
        const n = path.node;
        if (!n.shorthand) return;
        const id = n.value.type === 'AssignmentPattern' ? n.value.left : n.value;
        if (id.type === 'Identifier') shorthandAt.add(id.start);
      },
      ExportSpecifier(path) { if (path.node.local.start === path.node.exported.start) exportShortAt.add(path.node.local.start); },
      ImportSpecifier(path) {
        if (path.node.imported?.type === 'Identifier' && path.node.local.start === path.node.imported.start) {
          importShortAt.add(path.node.local.start);
        }
      },
      'Identifier|JSXIdentifier'(path) {
        everyName.add(path.node.name);
        if (path.isReferencedIdentifier() && !path.scope.getBinding(path.node.name)) free.add(path.node.name);
      },
    });
  } catch (err) {
    return { ok: false, error: String(err?.message || err), ...empty };
  }
  // The scope enclosing an offset: the innermost scope whose block strictly contains it.
  scopes.sort((a, b) => a.block.start - b.block.start || b.block.end - a.block.end);
  // Scope blocks nest, so each one's enclosing scope is the nearest earlier one still open at its start.
  const enclosing = [];
  for (let i = 0; i < scopes.length; i++) {
    let j = i - 1;
    while (j >= 0 && scopes[j].block.end <= scopes[i].block.start) j = enclosing[j];
    enclosing.push(j);
  }
  const scopeAt = (offset) => {
    if (offset == null) return program.scope;
    let lo = 0;
    let hi = scopes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (scopes[mid].block.start < offset) lo = mid + 1; else hi = mid;
    }
    let i = lo - 1;
    while (i >= 0 && scopes[i].block.end <= offset) i = enclosing[i];
    return i >= 0 ? scopes[i] : program.scope;
  };
  const observed = protectedRenameBindings(ast);
  const aliased = sloppyAliasedBindings(ast);
  const aliasedNames = new Set([...aliased].map((b) => b.identifier.name));
  const script = ast.program.sourceType !== 'module';
  const sharedGlobal = (b) => Boolean(foreignGlobals && script && b.scope === program.scope);
  const fresh = (base) => {
    let i = 2;
    while (everyName.has(`${base}${i}`) || RESERVED.has(`${base}${i}`) || observed.compiledNames?.has(`${base}${i}`) || foreignGlobals?.has(`${base}${i}`)) i++;
    everyName.add(`${base}${i}`);
    return `${base}${i}`;
  };

  // Index every binding by its declaration identifier start offset so exact `p.pos` proposals
  // (e.g. deterministic Webpack 5 runtime bindings) resolve unambiguously across shadowed scopes.
  const bindingByPos = new Map();
  const indexScopeBindings = (sc) => {
    for (const b of Object.values(sc.bindings || {})) {
      if (b?.identifier?.start != null && !bindingByPos.has(b.identifier.start)) {
        bindingByPos.set(b.identifier.start, b);
      }
    }
  };
  indexScopeBindings(program.scope);
  for (const sc of scopes) indexScopeBindings(sc);

  // Resolve and pool.
  const skipped = {};
  const pools = new Map(); // binding -> {keys, votes: Map(name -> {rank, count})}
  for (const p of proposals) {
    if (!p || p.from === p.to) continue;
    let binding = null;
    if (Number.isInteger(p.pos)) {
      const exact = bindingByPos.get(p.pos);
      if (exact && exact.identifier?.name === p.from) binding = exact;
    }
    if (!binding) {
      const scope = scopeAt(p.anchor);
      binding = p.anchor == null ? scope.getOwnBinding(p.from) : scope.getBinding(p.from);
    }
    if (!binding) { skipped[p.key] = p.anchor == null ? 'not_a_program_binding' : 'not_a_binding'; continue; }
    if (!isUsableName(p.to)) { skipped[p.key] = 'unusable_name'; continue; }
    if (observed.has(binding)) { skipped[p.key] = observed.sourceSensitive ? 'source_text_observed' : 'name_observed'; continue; }
    if (aliased.has(binding)) { skipped[p.key] = 'sloppy_mode_alias'; continue; }
    if (sharedGlobal(binding) && foreignGlobals.has(binding.identifier.name)) { skipped[p.key] = 'used_by_another_script'; continue; }
    let pool = pools.get(binding);
    if (!pool) pools.set(binding, (pool = { keys: [], votes: new Map() }));
    pool.keys.push(p);
    const v = pool.votes.get(p.to) || { rank: -1, count: 0 };
    v.rank = Math.max(v.rank, p.rank ?? 0);
    v.count++;
    pool.votes.set(p.to, v);
  }

  // Plan: one name per binding, unique within its scope, not shadowing anything it can see.
  const plan = new Map(); // binding -> name
  const nameOf = (b) => plan.get(b) ?? b.identifier.name;
  const byScopeName = new Map(); // scope -> Map(finalName -> binding)
  const namesIn = (sc) => {
    let m = byScopeName.get(sc);
    if (!m) { m = new Map(); for (const b of Object.values(sc.bindings)) m.set(nameOf(b), b); byScopeName.set(sc, m); }
    return m;
  };
  const setName = (b, name) => {
    const m = namesIn(b.scope);
    if (m.get(nameOf(b)) === b) m.delete(nameOf(b));
    plan.set(b, name);
    m.set(name, b);
    // Reserve every chosen name so `fresh(base)` can never synthesize a suffix (e.g. `_ctx7`)
    // that collides with an explicitly planned name in the same scope.
    everyName.add(name);
  };
  const leaving = new Set(pools.keys());
  const taken = (b, name) => {
    // A name code compiled from strings uses would resolve to the renamed binding.
    if (free.has(name) || RESERVED.has(name) || observed.compiledNames?.has(name) || aliasedNames.has(name)) return true;
    if (sharedGlobal(b) && foreignGlobals.has(name)) return true;
    const own = namesIn(b.scope).get(name);
    if (own && own !== b && !(leaving.has(own) && !plan.has(own))) return true;
    // Anything of that name visible from here (outer bindings, globals) that is not itself moving.
    const outer = b.scope.parent?.getBinding(name);
    return Boolean(outer && !(leaving.has(outer) && plan.has(outer) && plan.get(outer) !== name));
  };
  const adjusted = {};
  const wantedOf = new Map();
  for (const [binding, pool] of pools) {
    let [wanted] = [...pool.votes].sort((a, b) => b[1].rank - a[1].rank || b[1].count - a[1].count)[0];
    // Preserve React JSX component capitalization: `<Ne />` must stay PascalCase, never lowercase `<canvas />`.
    const usedAsJsxTag = binding.referencePaths.some((rp) => rp.isJSXIdentifier() && (rp.parentPath?.isJSXOpeningElement() || rp.parentPath?.isJSXClosingElement()));
    if (usedAsJsxTag && /^[A-Z]/.test(binding.identifier.name) && /^[a-z]/.test(wanted)) {
      wanted = wanted[0].toUpperCase() + wanted.slice(1);
    }
    wantedOf.set(binding, wanted);
    setName(binding, taken(binding, wanted) ? fresh(wanted) : wanted);
  }
  // Guarantee every touched scope has unique final binding names (preserving unrenamed bindings first).
  const enforceUniquePerScope = () => {
    const touchedScopes = new Set([...plan.keys()].map((b) => b.scope));
    for (const sc of touchedScopes) {
      const seenFinal = new Map();
      const bindings = Object.values(sc.bindings);
      bindings.sort((a, b) => Number(plan.has(a)) - Number(plan.has(b)));
      for (const b of bindings) {
        let cur = nameOf(b);
        if (seenFinal.has(cur)) {
          cur = fresh(wantedOf.get(b) || cur);
          setName(b, cur);
        }
        seenFinal.set(cur, b);
      }
    }
  };
  enforceUniquePerScope();
  // Capture + hoisted-var/block-lexical collision: a reference or hoisted declaration site that
  // would now resolve to (or collide in the same block with) a different binding of the same final name.
  let localsMoved = 0;
  const refsOf = (b) => [...b.referencePaths, ...b.constantViolations];
  const declAndRefScopesOf = (b) => {
    const out = [];
    if (b.path?.scope && b.path.scope !== b.scope) out.push(b.path.scope);
    for (const ref of refsOf(b)) if (ref.scope && ref.scope !== b.scope) out.push(ref.scope);
    return out;
  };
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (const binding of [...plan.keys()]) {
      for (const startSc of declAndRefScopesOf(binding)) {
        for (let sc = startSc; sc && sc !== binding.scope; sc = sc.parent) {
          const other = namesIn(sc).get(nameOf(binding));
          if (!other || other === binding) continue;
          if (observed.has(other) || aliased.has(other)) setName(binding, fresh(wantedOf.get(binding) || nameOf(binding)));
          else { setName(other, fresh(nameOf(other))); localsMoved++; }
          moved = true;
          break;
        }
      }
    }
    if (!moved) break;
  }
  enforceUniquePerScope();

  // Edits at identifier spans.
  const edits = [];
  const exportsToAdd = [];
  const seen = new Set();
  const editId = (node, from, to) => {
    if (!node || node.start == null || seen.has(node.start)) return;
    seen.add(node.start);
    edits.push({ start: node.start, end: node.end, text: to });
  };
  const exportsRewritten = new Map(); // `export` declaration -> Map(declared name -> its name now)
  for (const [binding, to] of plan) {
    const from = binding.identifier.name;
    if (to === from) continue;
    const decl = binding.path;
    const exportDecl = decl.parentPath?.isExportNamedDeclaration() ? decl.parentPath
      : decl.isVariableDeclarator() && decl.parentPath?.parentPath?.isExportNamedDeclaration() ? decl.parentPath.parentPath : null;
    if (exportDecl) {
      // `export function a` keeps its exported name: the declaration loses `export`, a specifier follows.
      let names = exportsRewritten.get(exportDecl.node);
      if (!names) {
        // Every name of the declaration needs the specifier, also those keeping theirs (`export const a = 1, b = 2`).
        names = new Map(Object.keys(t.getBindingIdentifiers(exportDecl.node.declaration, false, true)).map((n) => [n, n]));
        exportsRewritten.set(exportDecl.node, names);
        edits.push({ start: exportDecl.node.start, end: exportDecl.node.declaration.start, text: '' });
      }
      names.set(from, to);
    }
    const ids = [binding.identifier];
    for (const ref of refsOf(binding)) {
      if (ref.isIdentifier() || ref.isJSXIdentifier()) ids.push(ref.node);
      else {
        const found = ref.getBindingIdentifiers(true)[from];
        for (const id of [].concat(found || [])) ids.push(id);
      }
    }
    for (const node of ids) {
      // Shorthands keep their key: `{a}` -> `{a: total}`, `{a = 1}` -> `{a: total = 1}`,
      // `export {a}` -> `export {total as a}`, `import {a} from "x"` -> `import {a as total} from "x"`.
      if (shorthandAt.has(node.start)) editId(node, from, `${from}: ${to}`);
      else if (exportShortAt.has(node.start)) editId(node, from, `${to} as ${from}`);
      else if (importShortAt.has(node.start)) editId(node, from, `${from} as ${to}`);
      else editId(node, from, to);
    }
  }
  for (const names of exportsRewritten.values()) for (const [from, to] of names) exportsToAdd.push(to === from ? from : `${to} as ${from}`);
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  const shifts = [];
  for (const e of edits) {
    if (e.start < at) continue;
    out += code.slice(at, e.start) + e.text;
    shifts.push([e.end, e.text.length - (e.end - e.start)]);
    at = e.end;
  }
  out += code.slice(at);
  if (exportsToAdd.length) out += `${out.endsWith('\n') ? '' : '\n'}export { ${exportsToAdd.join(', ')} };\n`;
  // Offset in the input -> offset in the output (for offsets outside renamed identifiers).
  const map = (offset) => {
    let delta = 0;
    for (const [end, d] of shifts) { if (end > offset) break; delta += d; }
    return offset + delta;
  };
  const applied = {};
  for (const [binding, pool] of pools) {
    for (const p of pool.keys) {
      applied[p.key] = nameOf(binding);
      if (nameOf(binding) !== p.to) adjusted[p.key] = { wanted: p.to, used: nameOf(binding) };
    }
  }
  return { ok: true, code: out, applied, adjusted, locals_moved: localsMoved, skipped, map };
}

/** Program-scope renames by name: `{from: to}`. */
export function applyProgramRenames(code, renames = {}) {
  const result = applyScopedRenames(code, Object.entries(renames).map(([from, to]) => ({ key: from, from, to })));
  return result;
}

const NUMERIC_SUFFIX_RE = /^([A-Za-z_$][A-Za-z0-9_$]{1,}[A-Za-z])_?([2-9])$/;

/**
 * Scope-safe deterministic trailing-digit de-duplication pass.
 * Targets local/param bindings whose recovered name matches `<base>_?<2-9>` (where `<base>` is
 * >= 3 chars ending in a letter, already exists as another binding in the unit/file, and whose
 * original minified/obfuscated name did not end in that digit) and renames `<base><digit>` -> `<base>`
 * iff strictly AST scope-safe and verified by `checkJsFormalEquivalence`.
 */
export function deduplicateDisjointNumericSuffixes(code, opts = {}) {
  const empty = { ok: true, code, edits: [], applied: [], map: (o) => o };
  if (typeof code !== 'string' || !code.trim()) return empty;
  const ast = parse(code);
  if (!ast) return { ...empty, ok: false, error: 'unparseable' };

  let observed;
  let aliased;
  const shorthandAt = new Set();
  const freeRefScopes = new Map();
  const allBindings = [];
  const seenBindings = new Set();
  const seenScopes = new Set();

  const collectScopeBindings = (sc) => {
    if (!sc || seenScopes.has(sc)) return;
    seenScopes.add(sc);
    for (const b of Object.values(sc.bindings || {})) {
      if (b && !seenBindings.has(b)) {
        seenBindings.add(b);
        allBindings.push(b);
      }
    }
  };

  try {
    observed = protectedRenameBindings(ast);
    aliased = sloppyAliasedBindings(ast);
    traverse(ast, {
      Program(path) { collectScopeBindings(path.scope); },
      Scopable(path) { collectScopeBindings(path.scope); },
      ObjectProperty(path) {
        const n = path.node;
        if (!n.shorthand) return;
        const id = n.value.type === 'AssignmentPattern' ? n.value.left : n.value;
        if (id.type === 'Identifier') shorthandAt.add(id.start);
      },
      'Identifier|JSXIdentifier'(path) {
        if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
        const isAssignLhs = path.parentPath?.isAssignmentExpression() && path.parentPath.node.left === path.node;
        const isUpdateArg = path.parentPath?.isUpdateExpression() && path.parentPath.node.argument === path.node;
        let isPatternAssign = false;
        if (!path.isReferencedIdentifier() && !isAssignLhs && !isUpdateArg && !path.isBindingIdentifier()) {
          const p = path.parentPath;
          if (p && (p.isArrayPattern() || p.isObjectProperty() || p.isRestElement() || p.isAssignmentPattern())) {
            isPatternAssign = Boolean(path.findParent((anc) => anc.isAssignmentExpression() && anc.get('left').isAncestor(path)));
          }
        }
        if (!path.isReferencedIdentifier() && !isAssignLhs && !isUpdateArg && !isPatternAssign) return;
        if (!path.scope.getBinding(path.node.name)) {
          let arr = freeRefScopes.get(path.node.name);
          if (!arr) freeRefScopes.set(path.node.name, (arr = []));
          arr.push(path.scope);
        }
      },
    });
  } catch (err) {
    return { ...empty, ok: false, error: String(err?.message || err) };
  }

  if (!allBindings.length) return empty;

  const origBindingNames = new Set();
  const pairedOrigName = new Map();
  if (typeof opts.origCode === 'string' && opts.origCode.trim()) {
    const origAst = parse(opts.origCode);
    if (origAst) {
      const origBindings = [];
      const seenOrigScopes = new Set();
      const seenOrigBindings = new Set();
      const collectOrig = (sc) => {
        if (!sc || seenOrigScopes.has(sc)) return;
        seenOrigScopes.add(sc);
        for (const b of Object.values(sc.bindings || {})) {
          if (b && !seenOrigBindings.has(b)) {
            seenOrigBindings.add(b);
            origBindings.push(b);
            if (b.identifier?.name) origBindingNames.add(b.identifier.name);
          }
        }
      };
      try {
        traverse(origAst, {
          Program(path) { collectOrig(path.scope); },
          Scopable(path) { collectOrig(path.scope); },
        });
      } catch { /* ignore malformed origCode scope */ }
      if (origBindings.length === allBindings.length) {
        for (let i = 0; i < allBindings.length; i++) {
          if (origBindings[i]?.identifier?.name) {
            pairedOrigName.set(allBindings[i], origBindings[i].identifier.name);
          }
        }
      }
    }
  }
  const preservedNames = new Set(opts.preservedNames ? [...opts.preservedNames] : []);
  const origMap = opts.originalNameMap instanceof Map
    ? opts.originalNameMap
    : (opts.originalNameMap && typeof opts.originalNameMap === 'object' ? new Map(Object.entries(opts.originalNameMap)) : null);

  const plan = new Map();
  const scopeNames = new Map();
  const globalNameCounts = new Map();
  for (const b of allBindings) {
    const nm = b.identifier.name;
    globalNameCounts.set(nm, (globalNameCounts.get(nm) || 0) + 1);
    let sm = scopeNames.get(b.scope);
    if (!sm) scopeNames.set(b.scope, (sm = new Map()));
    let s = sm.get(nm);
    if (!s) sm.set(nm, (s = new Set()));
    s.add(b);
  }
  const hasOwnEffective = (sc, nm) => Boolean(scopeNames.get(sc)?.get(nm)?.size);
  const isSameOrDescendantScope = (sc, ancestor) => {
    for (let cur = sc; cur; cur = cur.parent) {
      if (cur === ancestor) return true;
    }
    return false;
  };
  const refsOf = (b) => [...b.referencePaths, ...b.constantViolations];

  for (const b of allBindings) {
    if (!b.scope || b.scope.path.isProgram() || b.kind === 'module') continue;
    const from = b.identifier?.name;
    if (!from) continue;
    const match = NUMERIC_SUFFIX_RE.exec(from);
    if (!match) continue;
    const base = match[1];
    const digit = match[2];
    if (!isUsableName(base) || RESERVED.has(base)) continue;
    if (observed.has(b) || aliased.has(b) || observed.compiledNames?.has(base)) continue;
    if (preservedNames.has(from) || origBindingNames.has(from)) continue;
    const pairedOrig = pairedOrigName.get(b);
    if (pairedOrig && pairedOrig.endsWith(digit)) continue;
    if (origMap) {
      const mappedOrig = origMap.get(b.identifier.start) ?? origMap.get(String(b.identifier.start)) ?? origMap.get(from);
      if (typeof mappedOrig === 'string' && mappedOrig.endsWith(digit)) continue;
    }
    if ((globalNameCounts.get(base) || 0) < 1) continue;

    // 1. `b.scope` has no own binding `<base>`.
    if (hasOwnEffective(b.scope, base)) continue;

    // 2. No reference inside `b.scope` resolves to an outer/free `<base>`.
    let outerRefConflict = false;
    for (const fsc of freeRefScopes.get(base) || []) {
      if (isSameOrDescendantScope(fsc, b.scope)) { outerRefConflict = true; break; }
    }
    if (outerRefConflict) continue;
    for (let anc = b.scope.parent; anc && !outerRefConflict; anc = anc.parent) {
      const outerBindings = scopeNames.get(anc)?.get(base);
      if (!outerBindings || !outerBindings.size) continue;
      for (const ob of outerBindings) {
        if (ob.path?.scope && isSameOrDescendantScope(ob.path.scope, b.scope)) {
          outerRefConflict = true;
          break;
        }
        for (const ref of refsOf(ob)) {
          if (ref.scope && isSameOrDescendantScope(ref.scope, b.scope)) {
            outerRefConflict = true;
            break;
          }
        }
        if (outerRefConflict) break;
      }
    }
    if (outerRefConflict) continue;

    // 3. No hoisted declaration site or reference of `b` sits inside a descendant scope that binds `<base>`.
    let innerShadowConflict = false;
    const innerScopes = [];
    if (b.path?.scope && b.path.scope !== b.scope) innerScopes.push(b.path.scope);
    for (const ref of refsOf(b)) if (ref.scope && ref.scope !== b.scope) innerScopes.push(ref.scope);
    for (const startSc of innerScopes) {
      for (let sc = startSc; sc && sc !== b.scope; sc = sc.parent) {
        if (hasOwnEffective(sc, base)) { innerShadowConflict = true; break; }
      }
      if (innerShadowConflict) break;
    }
    if (innerShadowConflict) continue;

    plan.set(b, base);
    const sm = scopeNames.get(b.scope);
    sm.get(from)?.delete(b);
    let bs = sm.get(base);
    if (!bs) sm.set(base, (bs = new Set()));
    bs.add(b);
    globalNameCounts.set(from, Math.max(0, (globalNameCounts.get(from) || 1) - 1));
    globalNameCounts.set(base, (globalNameCounts.get(base) || 0) + 1);
  }

  if (!plan.size) return empty;

  const edits = [];
  const seen = new Set();
  const editId = (node, from, to) => {
    if (!node || node.start == null || node.end == null || seen.has(node.start)) return;
    seen.add(node.start);
    edits.push({ start: node.start, end: node.end, text: shorthandAt.has(node.start) ? `${from}: ${to}` : to });
  };
  const applied = [];
  for (const [b, to] of plan) {
    const from = b.identifier.name;
    const ids = [b.identifier];
    for (const ref of refsOf(b)) {
      if (ref.isIdentifier() || ref.isJSXIdentifier()) ids.push(ref.node);
      else {
        const found = ref.getBindingIdentifiers(true)[from];
        for (const id of [].concat(found || [])) ids.push(id);
      }
    }
    for (const node of ids) editId(node, from, to);
    applied.push({ from, to, pos: b.identifier.start });
  }
  if (!edits.length) return empty;

  const patched = applyEdits(code, edits);
  // 4. Verify formal equivalence via checkJsFormalEquivalence; fall back safely on any mismatch.
  const check = checkJsFormalEquivalence(code, patched.code, { bindingsOnly: true });
  if (!check.formally_equivalent) {
    return { ok: false, error: firstUnsat(check), code, edits: [], applied: [], map: (o) => o };
  }
  return { ok: true, code: patched.code, edits, applied, map: patched.map };
}

/** Exact rename-equivalence of two whole files (program renames only). */
export function checkWholeFile(original, candidate, options = {}) {
  // Only bindings were renamed; property keys are untouched by construction.
  options = { bindingsOnly: true, ...options };
  let result = checkJsFormalEquivalence(original, candidate, options);
  if (!result.formally_equivalent) {
    const co = canonicalizeJs(original);
    const cc = canonicalizeJs(candidate);
    if (co.ok && cc.ok) result = checkJsFormalEquivalence(co.code, cc.code, options);
  }
  return { ok: Boolean(result.formally_equivalent), error: result.formally_equivalent ? null : firstUnsat(result), clauses: result.unsat_clauses || [] };
}

// ---------------------------------------------------------------------------------------------
// Property names. Minified builds (Closure Advanced, mangle-props) shorten property keys; the
// model may restore them. A unit's rewrite is checked with its property names put back, and the
// pairs it implies become file-wide proposals, applied together and checked by the property-aware
// checker (owners, escapes, reflection, wire formats); properties it objects to are dropped.

/** Property keys a minifier produced: short, `_0x…`, `$a`, `a_`. Readable keys and DOM `id` are never touched. */
const UNMANGLED_SHORT_PROPS = new Set(['id']);
export function looksMangledProp(name) {
  return typeof name === 'string' && IDENTIFIER.test(name) && !PROTO_AND_RUNTIME_PROPS.has(name) && !UNMANGLED_SHORT_PROPS.has(name)
    && (name.length <= 2 || /^_0x[0-9a-f]{3,}$/i.test(name) || /^[$_][A-Za-z0-9]{0,2}\$?$/.test(name) || /^[a-z]_$/i.test(name) || /^[a-z]{2}_$/.test(name) || /^[a-z]\$[a-z]$/.test(name));
}

/**
 * Where property names are written: member properties (`o.h`, `o["h"]`), keys of object literals,
 * patterns and classes. `shorthand` keys share their text with a binding (`{h}`).
 */
export function propertySites(ast) {
  const sites = [];
  const jsxAttributes = new Set();
  const otherStrings = new Set();
  const dynamicKeyStrings = new Set();
  const keyAt = new Set();
  const add = (node, shorthand = false, meta = null) => {
    if (!node || node.start == null) return;
    if (t.isIdentifier(node)) sites.push({ start: node.start, end: node.end, name: node.name, quoted: false, shorthand, ...(meta || {}) });
    else if (t.isStringLiteral(node)) sites.push({ start: node.start + 1, end: node.end - 1, name: node.value, quoted: true, shorthand: false, ...(meta || {}) });
    else return;
    keyAt.add(node.start);
  };
  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(path) {
      const n = path.node;
      if (!n.computed) add(n.property);
      else if (t.isStringLiteral(n.property)) add(n.property);
      else {
        path.get('property').traverse({
          StringLiteral(sp) { dynamicKeyStrings.add(sp.node.value); },
        });
      }
    },
    BinaryExpression(path) {
      if (path.node.operator === 'in' && t.isStringLiteral(path.node.left)) {
        dynamicKeyStrings.add(path.node.left.value);
      }
    },
    CallExpression(path) {
      const c = path.node.callee;
      const args = path.node.arguments || [];
      if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property)) {
        const m = c.property.name;
        if ((m === 'hasOwnProperty' || m === 'propertyIsEnumerable') && t.isStringLiteral(args[0])) {
          dynamicKeyStrings.add(args[0].value);
        } else if (t.isIdentifier(c.object) && (c.object.name === 'Object' || c.object.name === 'Reflect')
            && ['hasOwn', 'has', 'get', 'set', 'deleteProperty', 'defineProperty', 'getOwnPropertyDescriptor'].includes(m)
            && t.isStringLiteral(args[1])) {
          dynamicKeyStrings.add(args[1].value);
        }
      }
    },
    'ObjectProperty|ObjectMethod|ClassMethod|ClassProperty'(path) {
      const n = path.node;
      const isObjLit = path.isObjectProperty() && path.parent?.type === 'ObjectExpression' && path.parent.start != null && path.parent.end != null;
      let getterTargetRange = null;
      if (isObjLit && n.value) {
        let retIdent = null;
        if (t.isArrowFunctionExpression(n.value) && !(n.value.params?.length)) {
          if (t.isIdentifier(n.value.body)) retIdent = n.value.body.name;
          else if (t.isBlockStatement(n.value.body) && n.value.body.body.length === 1 && t.isReturnStatement(n.value.body.body[0]) && t.isIdentifier(n.value.body.body[0].argument)) {
            retIdent = n.value.body.body[0].argument.name;
          }
        } else if (t.isFunctionExpression(n.value) && !(n.value.params?.length) && n.value.body?.body?.length === 1 && t.isReturnStatement(n.value.body.body[0]) && t.isIdentifier(n.value.body.body[0].argument)) {
          retIdent = n.value.body.body[0].argument.name;
        }
        if (retIdent) {
          const b = path.scope.getBinding(retIdent);
          const declNode = b?.path?.node;
          if (declNode && declNode.start != null && declNode.end != null) {
            getterTargetRange = { name: retIdent, start: declNode.start, end: declNode.end };
          }
        }
      }
      const meta = isObjLit ? { isObjLit: true, objStart: path.parent.start, objEnd: path.parent.end, ...(getterTargetRange ? { getterTargetRange } : {}) } : null;
      if (n.computed) { if (t.isStringLiteral(n.key)) add(n.key, false, meta); return; }
      add(n.key, Boolean(n.shorthand), meta);
    },
    JSXAttribute(path) { if (t.isJSXIdentifier(path.node.name)) jsxAttributes.add(path.node.name.name); },
    StringLiteral(path) { if (!keyAt.has(path.node.start)) otherStrings.add(path.node.value); },
    TemplateElement(path) { otherStrings.add(path.node.value.cooked ?? path.node.value.raw); },
  });
  return { sites, jsxAttributes, otherStrings, dynamicKeyStrings, names: new Set(sites.map((s) => s.name)) };
}

/**
 * The property names a rewrite gives the unit's keys, by token alignment: `{h: 'height'}` where
 * a clear majority of the aligned sites agree, the original name looks minified, and the new
 * name is not already a property of the unit. Returns the pairs and the candidate with the
 * original property names put back.
 */
function propertyPairs(origCode, candCode) {
  const orig = parse(origCode);
  const cand = parse(candCode);
  const ot = lexJs(origCode);
  const ct = lexJs(candCode);
  if (!orig || !cand || !ot || !ct) return { pairs: {}, code: candCode };
  const os = propertySites(orig);
  const cs = propertySites(cand);
  const addVotesFromCodes = (oSrc, cSrc) => {
    const oAst = parse(oSrc);
    const cAst = parse(cSrc);
    const oToks = lexJs(oSrc);
    const cToks = lexJs(cSrc);
    if (!oAst || !cAst || !oToks || !cToks) return;
    const oSites = propertySites(oAst);
    const cSites = propertySites(cAst);
    const oAt = new Map(oSites.sites.map((s) => [s.quoted ? s.start - 1 : s.start, s]));
    const cAt = new Map(cSites.sites.map((s) => [s.quoted ? s.start - 1 : s.start, s]));
    for (const [ci, oi] of alignTokens(cToks, oToks)) {
      const o = oAt.get(oToks[oi].start);
      const c = cAt.get(cToks[ci].start);
      if (!o || !c) continue;
      if (!votes.has(o.name)) votes.set(o.name, new Map());
      const v = votes.get(o.name);
      v.set(c.name, (v.get(c.name) || 0) + 1);
    }
  };
  const votes = new Map();
  addVotesFromCodes(origCode, candCode);
  // Canonicalized fallback: aligns property renames across Yoda-condition flips (`1 === e.t` vs `incident.severity === 1`)
  // and ternary/if/else restructurings that raw token alignment misses.
  const hasUnmatchedNovelProp = [...cs.names].some((k) => !os.names.has(k));
  if (hasUnmatchedNovelProp) {
    const co = canonicalizeJs(origCode);
    const cc = canonicalizeJs(candCode);
    if (co.ok && cc.ok) addVotesFromCodes(co.code, cc.code);
  }
  const pairs = {};
  const taken = new Set();
  for (const [from, counts] of votes) {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const [to, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (to === from || n / total < 0.6 || !looksMangledProp(from) || !isUsablePropName(to, { plainObject: true })) continue;
    if (os.names.has(to) || os.dynamicKeyStrings.has(to) || taken.has(to)) continue;
    pairs[from] = to;
    taken.add(to);
  }
  if (!Object.keys(pairs).length) return { pairs, code: candCode };
  const back = Object.fromEntries(Object.entries(pairs).map(([from, to]) => [to, from]));
  // Put the original names back everywhere the candidate writes the new ones as keys.
  const edits = cs.sites.filter((s) => Object.hasOwn(back, s.name)).map((s) => ({ start: s.start, end: s.end, text: s.shorthand ? `${back[s.name]}: ${s.name}` : back[s.name] }))
    .sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const e of edits) { out += candCode.slice(at, e.start) + e.text; at = e.end; }
  return { pairs, code: out + candCode.slice(at) };
}

/** Apply text edits `[{start, end, text}]` to `code`; returns the code and an offset map. */
/** Apply `[{start, end, text}]` to `code`; `map` takes an offset of `code` to the result. */
export function applyEdits(code, edits) {
  edits = [...edits].sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  const shifts = [];
  for (const e of edits) {
    if (e.start < at) continue;
    out += code.slice(at, e.start) + e.text;
    shifts.push([e.end, e.text.length - (e.end - e.start)]);
    at = e.end;
  }
  out += code.slice(at);
  const map = (offset) => { let d = 0; for (const [end, x] of shifts) { if (end > offset) break; d += x; } return offset + d; };
  return { code: out, map };
}

/** True if `code` parses and contains at least one minified-looking property site. */
export function hasMangledPropertySites(code) {
  const ast = parse(code);
  if (!ast) return false;
  return propertySites(ast).sites.some((s) => looksMangledProp(s.name));
}

/**
 * Identify minified property families in `code` that `value_flow` proves stay inside the file
 * (and therefore can be safely renamed), along with any deterministic alias hints (`{h: height}`,
 * webpack export getters, etc.) and which `unitSpans` touch each family.
 *
 * Used by `structural-prepare` so cluster prompts tell the model exactly which short property
 * keys are safe internal keys vs. escaped/DOM/API keys.
 */
export function analyzeRenamableProperties(code, unitSpans = {}, { budget = 40_000_000, cap = 96, maxPerCluster = 24 } = {}) {
  const ast = parse(code);
  const empty = { families: [], byUnit: {} };
  if (!ast) return empty;
  const info = propertySites(ast);
  if (!info.sites.some((s) => looksMangledProp(s.name))) return empty;

  const flow = analyzeValueFlow(ast, { budget, cap });
  const found = flow.keyFamilies();
  const covered = new Set([
    ...found.flatMap((f) => f.sites.map((x) => x.start)),
    ...found.unattached.map((x) => x.start),
  ]);
  const uncovered = new Set(info.sites.filter((x) => !covered.has(x.start)).map((x) => x.name));

  const bySite = new Map();
  found.forEach((f, i) => {
    for (const x of f.sites) bySite.set(x.start, i);
  });
  const aliasVotes = new Map(); // family index -> Map(name -> count)
  for (const a of flow.aliases()) {
    const i = bySite.get(a.start);
    if (i === undefined || !isUsableName(a.name) || looksMangledProp(a.name) || a.name.length <= 2) continue;
    if (!aliasVotes.has(i)) aliasVotes.set(i, new Map());
    const m = aliasVotes.get(i);
    m.set(a.name, (m.get(a.name) || 0) + 1);
  }

  const spans = Object.values(unitSpans || {}).filter((sp) => sp && sp.end > sp.start);
  // Precompute ordered site positions per (unitId, key) so colliding families of the same key
  // inside one function can be targeted unambiguously by occurrence index (`unit_occs`).
  const sitesByUnitKey = new Map(); // `${uid}\0${key}` -> sorted start offsets
  for (const sp of spans) {
    for (const s of info.sites) {
      if (s.start >= sp.start && s.start < sp.end) {
        const uk = `${sp.id}\0${s.name}`;
        let arr = sitesByUnitKey.get(uk);
        if (!arr) { arr = []; sitesByUnitKey.set(uk, arr); }
        arr.push(s.start);
      }
    }
  }
  for (const arr of sitesByUnitKey.values()) arr.sort((a, b) => a - b);

  const siteMetaByStart = new Map();
  for (const s of info.sites) {
    siteMetaByStart.set(s.start, s);
    if (s.quoted) siteMetaByStart.set(s.start - 1, s);
  }
  const sampleForFamily = (fSites, key) => {
    // Prefer an object-literal initializer with concrete string/number values (`{ h: "2026-11-18" }`)
    // over a copy-through literal (`{ h: b.h }`) or bare property read (`k.h`), AND attach the most
    // informative member-read usage snippet (e.g. `<dt>Clay body</dt><dd>${e.i}</dd>` or
    // `e.t.find(e=>e.date===n.get("meeting"))`) so Wave-1 clusters see downstream UI/query labels.
    const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const copyPat = new RegExp(`\\b${escKey}\\s*:\\s*[A-Za-z_$][\\w$]*\\.${escKey}\\b`);
    const litValPat = new RegExp(`\\b${escKey}\\s*:\\s*(?:"[^"]*"|'[^']*'|-?(?:\\d|\\.\\d)|\\[|\\{|true\\b|false\\b)`);
    const uiCluePat = /<dt>|<th\b|<label\b|<h[1-6]\b|aria-label|placeholder|class=|innerHTML|textContent|["'`][A-Za-z][A-Za-z0-9 _.:/-]{2,}["'`]/;
    const methodCluePat = /\.(?:find|filter|map|includes|get|set|sort|join|toFixed|slice|replace|match|test|toLowerCase|split|flat|reduce)\b|Math\.(?:round|floor|ceil|max|min)\b|"\+"\s*\+/;
    const opCluePat = /===|!==|[=!<>]=|\+=|-=|[*/]/;
    let bestText = '';
    let bestScore = -1;
    let bestUsageText = '';
    let bestUsageScore = -1;
    let getterHint = '';
    for (const s of fSites) {
      const m = siteMetaByStart.get(s.start);
      let text;
      let sc = 0;
      if (m?.isObjLit) {
        const st = Math.max(m.objStart, s.start - 14);
        const en = Math.min(m.objEnd, s.start + 64);
        text = code.slice(st, en).replace(/\s+/g, ' ').trim();
        sc = 2;
        if (m.getterTargetRange && !getterHint) {
          const g = m.getterTargetRange;
          const gSnippet = code.slice(g.start, Math.min(g.end, g.start + 120)).replace(/\s+/g, ' ').trim();
          if (gSnippet) getterHint = `exports ${g.name}: ${gSnippet}`;
          sc = 4;
        } else if (litValPat.test(text)) sc = 5;
        else if (copyPat.test(text)) sc = 1;
        if (sc > bestScore) { bestScore = sc; bestText = text; }
      } else {
        const st = Math.max(0, s.start - 48);
        const en = Math.min(code.length, s.start + 48);
        text = code.slice(st, en).replace(/\s+/g, ' ').trim();
        let uSc = 0;
        if (uiCluePat.test(text)) uSc += 5;
        if (methodCluePat.test(text)) uSc += 2;
        if (opCluePat.test(text)) uSc += 1;
        if (uSc > bestUsageScore) { bestUsageScore = uSc; bestUsageText = text; }
        if (sc > bestScore) { bestScore = sc; bestText = text; }
      }
    }
    if (bestScore < 2 && bestUsageText) {
      bestText = bestUsageText;
    } else if (getterHint) {
      bestText = `${bestText}  // ${getterHint}`;
    } else if (bestScore >= 2 && bestUsageScore >= 2 && bestUsageText && !bestText.includes(bestUsageText.slice(0, 28))) {
      bestText = `${bestText}  // used: ${bestUsageText}`;
    }
    if (bestText.length > 180) bestText = bestText.slice(0, 177) + '...';
    return { sample: bestText, isCopyThrough: bestScore === 1, hasConcreteLiteral: bestScore >= 5 };
  };

  const renamableComps = new Set();
  const families = [];
  const byUnit = {};
  found.forEach((f, i) => {
    if (f.reason || !f.sites.length || !looksMangledProp(f.key) || uncovered.has(f.key)) return;
    for (const c of (f.components || [])) renamableComps.add(c);
    let aliasHint = null;
    const av = aliasVotes.get(i);
    if (av && av.size) {
      aliasHint = [...av.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    const unitOccs = {};
    for (const sp of spans) {
      const unitSites = f.sites.filter((x) => x.start >= sp.start && x.start < sp.end);
      if (!unitSites.length) continue;
      const allPos = sitesByUnitKey.get(`${sp.id}\0${f.key}`) || [];
      const occs = [];
      for (const x of unitSites) {
        const rawPos = x.quoted ? x.start - 1 : x.start;
        const idx = allPos.indexOf(x.start) >= 0 ? allPos.indexOf(x.start) : allPos.indexOf(rawPos);
        if (idx >= 0 && !occs.includes(idx)) occs.push(idx);
      }
      unitOccs[sp.id] = occs;
    }
    const sInfo = sampleForFamily(f.sites, f.key);
    const rec = {
      family: `f${i}`,
      key: f.key,
      sites: f.sites.length,
      sample: sInfo.sample,
      _isCopyThrough: sInfo.isCopyThrough,
      _hasConcreteLiteral: sInfo.hasConcreteLiteral,
      ...(aliasHint ? { alias_hint: aliasHint } : {}),
      ...(Object.keys(unitOccs).length ? { unit_occs: unitOccs } : {}),
    };
    families.push(rec);
    for (const uid of Object.keys(unitOccs)) {
      (byUnit[uid] ||= []).push(rec);
    }
  });
  // Link copy-through families (`{ i: b.i }`) to a concrete-literal peer family of the same mangled key
  // (`{ i: "PIER-A4" }`) so downstream clusters see concrete domain values instead of blind pass-throughs.
  const concreteByKey = new Map();
  for (const rec of families) {
    if (rec._hasConcreteLiteral && !concreteByKey.has(rec.key)) concreteByKey.set(rec.key, rec);
  }
  for (const rec of families) {
    if (rec._isCopyThrough) {
      const peer = concreteByKey.get(rec.key);
      if (peer && peer !== rec) {
        rec.peer_family = peer.family;
        const linked = `${rec.sample}  // from ${peer.family}: ${peer.sample}`;
        rec.sample = linked.length > 220 ? linked.slice(0, 217) + '...' : linked;
      }
    }
    delete rec._isCopyThrough;
    delete rec._hasConcreteLiteral;
  }
  for (const uid of Object.keys(byUnit)) {
    byUnit[uid].sort((a, b) => b.sites - a.sites || a.key.localeCompare(b.key));
    if (byUnit[uid].length > maxPerCluster) byUnit[uid] = byUnit[uid].slice(0, maxPerCluster);
  }
  const takenOnComps = new Set(info.dynamicKeyStrings || []);
  for (const g of found) {
    if ((g.components || []).some((c) => renamableComps.has(c))) {
      takenOnComps.add(g.key);
    }
  }
  const takenNames = [...takenOnComps]
    .filter((n) => typeof n === 'string' && /^[A-Za-z_$][\w$]{2,40}$/.test(n) && !looksMangledProp(n))
    .sort();
  return { families, byUnit, takenNames };
}

/**
 * Rename property keys family by family, in one file. See `renameAppProperties`; a lone file is
 * not closed (whatever imports its modules or loads its chunks is outside).
 */
export function renameFileProperties(code, proposals = [], { rounds = 4, reserved = new Set() } = {}) {
  const r = renameAppProperties([{ code }], proposals.map((p) => ({ ...p, file: 0 })), { rounds, reserved, closed: false });
  const f = r.files[0];
  return { ok: true, code: f.code, map: f.map, edits: f.edits, applied: r.applied, families: r.families, skipped: r.skipped };
}

const parseAt = (code, startIndex) => { try { return babelParse(code, { ...PARSE_OPTIONS, startIndex }); } catch { return null; } };

/**
 * Rename property keys family by family across the scripts of one app.
 * `files`: `[{code, path?, editable?}]` (read-only files, such as a page's inline scripts, are
 * analysed but never edited: a family with a site in one keeps its name). `proposals`:
 * `[{file, from, to, rank, start?, end?}]` name a key as the model saw it in a unit of `file`
 * (`start`/`end`: the unit's range there); a proposal votes for the key families (sites that may
 * touch the same objects, from the value flow over all files) with a site in that range, wherever
 * their other sites are: an export renamed from the module that imports it is renamed where it is
 * defined too. Without a range a proposal votes for every family of the key. A key site next to a
 * readable name (`{h: height}`, `o.h = height`, `export {height as h}`, a webpack export getter)
 * votes for that name, below any model proposal. Each family takes its best-voted name when the
 * value flow lets it (its objects stay inside the app and are never enumerated) and the checker
 * confirms each edited file renamed keys and nothing else.
 * Returns `{files: [{code, map}], applied: {from: to}, families: [{from, to, sites}], skipped: {from: reason}}`.
 */
export function renameAppProperties(files, proposals = [], { rounds = 4, reserved = new Set(), closed = true } = {}) {
  const asts = files.map((f) => parse(f.code));
  const same = () => ({ files: files.map((f) => ({ code: f.code, map: (o) => o, edits: [] })), applied: {}, families: [], skipped: {} });
  if (!asts[0] && files.length === 1) return same();
  // One offset space: file i starts at bases[i].
  const bases = [];
  let total = 0;
  for (const f of files) { bases.push(total); total += f.code.length + 1; }
  const fileAt = (pos) => { let lo = 0; let hi = files.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bases[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const programs = [];
  files.forEach((f, i) => { const ast = asts[i] ? parseAt(f.code, bases[i]) : null; if (ast) programs.push({ ast, path: f.path ?? null }); });
  if (!programs.length) return same();
  const flow = analyzeValueFlow(programs, { closed: closed && files.length > 1 });
  const editable = (i) => files[i].editable !== false && asts[i];
  const found = flow.keyFamilies();
  const families = found.map((f) => ({ ...f, sites: f.sites.map((x) => { const i = fileAt(x.start); return { ...x, file: i, start: x.start - bases[i], end: x.end - bases[i] }; }) }));
  const infos = asts.map((a) => (a ? propertySites(a) : { sites: [], names: new Set(), otherStrings: new Set(), dynamicKeyStrings: new Set(), jsxAttributes: new Set() }));
  // A key written somewhere the value flow did not attribute to objects keeps its name everywhere.
  const covered = new Set([...families.flatMap((f) => f.sites.map((x) => `${x.file}:${x.start}`)),
    ...found.unattached.map((x) => { const i = fileAt(x.start); return `${i}:${x.start - bases[i]}`; })]);
  const uncovered = new Set();
  const existingByComp = new Map(); // componentId -> Set<string>
  const allExistingProps = new Set();
  for (const g of families) {
    allExistingProps.add(g.key);
    for (const c of (g.components || [])) {
      let set = existingByComp.get(c);
      if (!set) { set = new Set(); existingByComp.set(c, set); }
      set.add(g.key);
    }
  }
  for (const u of (found.unattached || [])) {
    if (u?.key) allExistingProps.add(u.key);
  }
  infos.forEach((info, i) => {
    for (const x of info.sites) {
      if (!covered.has(`${i}:${x.start}`)) uncovered.add(x.name);
      allExistingProps.add(x.name);
    }
    for (const n of (info.dynamicKeyStrings || [])) allExistingProps.add(n);
  });
  const existsOnComp = (to, fComps) => {
    if (!fComps.size) return allExistingProps.has(to);
    for (const c of fComps) {
      if (existingByComp.get(c)?.has(to)) return true;
    }
    return false;
  };
  const byKey = new Map();
  const bySite = new Map(); // `${file}:${start}` -> family index
  families.forEach((f, i) => {
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(i);
    for (const x of f.sites) bySite.set(`${x.file}:${x.start}`, i);
  });
  const votes = new Map(); // family index -> Map(to -> {rank, count})
  const skipped = {};
  const vote = (i, to, rank) => {
    if (!votes.has(i)) votes.set(i, new Map());
    const v = votes.get(i).get(to) || { rank: -Infinity, count: 0 };
    v.rank = Math.max(v.rank, rank);
    v.count++;
    votes.get(i).set(to, v);
  };
  for (const p of proposals) {
    if (!p || p.from === p.to) continue;
    const file = p.file ?? 0;
    let of = (byKey.get(p.from) || []).filter((i) => p.start == null || families[i].sites.some((x) => x.file === file && x.start >= p.start && x.start < p.end));
    if (of.length > 1 && p.start != null && Array.isArray(p.key_occs) && p.key_occs.length) {
      const inUnit = (infos[file]?.sites || [])
        .filter((s) => s.name === p.from && s.start >= p.start && s.start < p.end)
        .map((s) => s.start)
        .sort((a, b) => a - b);
      const wantedPos = new Set(p.key_occs.map((k) => inUnit[k]).filter((pos) => pos !== undefined));
      if (wantedPos.size) {
        const narrowed = of.filter((i) => families[i].sites.some((x) => x.file === file && (wantedPos.has(x.start) || (x.quoted && wantedPos.has(x.start - 1)))));
        if (narrowed.length) of = narrowed;
      }
    }
    if (!of.length) { skipped[p.from] ||= infos.some((info) => info.names.has(p.from)) ? 'no_site_in_unit' : 'not_a_property'; continue; }
    for (const i of of) vote(i, p.to, p.rank ?? 0);
  }
  // Names a key site holds or is held by, below any model proposal.
  for (const a of flow.aliases()) {
    const fi = fileAt(a.start);
    const i = bySite.get(`${fi}:${a.start - bases[fi]}`);
    if (i !== undefined && isUsableName(a.name) && !looksMangledProp(a.name) && a.name.length > 2) vote(i, a.name, -1);
  }
  if (!votes.size) return same();
  let wanted = new Map(); // family index -> to
  const targetOwners = new Map(); // new name -> [{ from, components: Set }]
  const rankedVotes = (vs) => [...vs].sort((a, b) => b[1].rank - a[1].rank || b[1].count - a[1].count);
  const best = (vs) => rankedVotes(vs)[0];
  const order = [...votes].sort((a, b) => best(b[1])[1].rank - best(a[1])[1].rank || best(b[1])[1].count - best(a[1])[1].count);
  const overlapsTarget = (to, from, fComps) => {
    const prevList = targetOwners.get(to);
    if (!prevList || !prevList.length) return false;
    for (const prev of prevList) {
      if (prev.from === from) continue;
      // If either family has unknown/empty components or shares any object component, block collision.
      if (!fComps.size || !prev.components.size) return true;
      for (const c of fComps) if (prev.components.has(c)) return true;
    }
    return false;
  };
  for (const [i, vs] of order) {
    const f = families[i];
    const from = f.key;
    const fComps = new Set(f.components || []);
    const isPlain = Boolean(f.plainObject);
    let chosen = null;
    let firstReason = null;
    let firstFallbackBase = null;
    let canFallback = true;
    // Try candidate votes in rank/count order so a colliding #1 vote can fall back cleanly to #2.
    for (const [to] of rankedVotes(vs)) {
      let reason = null;
      if (!looksMangledProp(from)) reason = 'not_minified';
      else if (!isUsablePropName(to, { plainObject: isPlain })) reason = 'unusable_name';
      else if (uncovered.has(from)) reason = 'unresolved_site';
      else if (f.reason) reason = f.reason;
      else if (!f.sites.length) reason = 'no_site';
      else if (f.sites.some((x) => !editable(x.file))) reason = 'site_in_read_only_file';
      else if (existsOnComp(to, fComps) || reserved.has(to) || overlapsTarget(to, from, fComps)) reason = 'name_in_use';
      if (!reason) { chosen = to; break; }
      firstReason ||= reason;
      if (reason === 'name_in_use') {
        firstFallbackBase ||= to;
      } else if (reason === 'unusable_name') {
        if (typeof to === 'string' && IDENTIFIER.test(to)) firstFallbackBase ||= to;
      } else {
        canFallback = false;
      }
      if (reason !== 'name_in_use' && reason !== 'unusable_name') break;
    }
    // When all votes for a SAFE property family fail only because `name_in_use` or a target
    // hazard (`unusable_name` on a valid identifier), fall back to the first unused `${to}_`
    // (or `${to}_2`, etc.) so sound internal properties are never left mangled.
    if (!chosen && canFallback && firstFallbackBase && !f.reason && !uncovered.has(from)
        && looksMangledProp(from) && f.sites.length && !f.sites.some((x) => !editable(x.file))) {
      for (let suffix = 0; suffix < 32; suffix++) {
        const cand = suffix === 0 ? `${firstFallbackBase}_` : `${firstFallbackBase}_${suffix + 1}`;
        if (isUsablePropName(cand, { plainObject: isPlain })
            && !existsOnComp(cand, fComps) && !reserved.has(cand) && !overlapsTarget(cand, from, fComps)) {
          chosen = cand;
          break;
        }
      }
    }
    if (!chosen) { if (vs.size && [...vs.values()].some((v) => v.rank >= 0)) skipped[from] ||= firstReason; continue; }
    wanted.set(i, chosen);
    (targetOwners.get(chosen) || (targetOwners.set(chosen, []), targetOwners.get(chosen))).push({ from, components: fComps });
  }
  const textFor = (x, key, to) => (x.shorthand ? `${to}: ${key}` : x.spec === 'export' ? `${key} as ${to}` : x.spec === 'import' ? `${to} as ${key}` : to);
  for (let round = 0; round < rounds && wanted.size; round++) {
    const edits = files.map(() => []);
    const siteRenames = files.map(() => new Map()); // key node start (string literals: the quote) -> new name
    for (const [i, to] of wanted) {
      const f = families[i];
      for (const x of f.sites) {
        edits[x.file].push({ start: x.start, end: x.end, text: textFor(x, f.key, to) });
        siteRenames[x.file].set(x.quoted ? x.start - 1 : x.start, to);
      }
    }
    const out = files.map((f, i) => ({ ...(edits[i].length ? applyEdits(f.code, edits[i]) : { code: f.code, map: (o) => o }), edits: edits[i] }));
    // The checker confirms each edit renamed keys and nothing else; escape is the value flow's call.
    const clauses = [];
    files.forEach((f, i) => {
      if (!edits[i].length) return;
      const check = checkJsFormalEquivalence(f.code, out[i].code, { propSiteRenames: siteRenames[i] });
      const own = (check.unsat_clauses || []).filter((c) => !ESCAPE_CLAUSES.has(c.kind));
      if (!check.formally_equivalent && !own.length && !(check.unsat_clauses || []).length) own.push({ kind: firstUnsat(check) });
      clauses.push(...own);
    });
    if (!clauses.length) {
      const applied = {};
      const renamedFamilies = [];
      for (const [i, to] of wanted) {
        applied[families[i].key] ??= to;
        renamedFamilies.push({ from: families[i].key, to, sites: families[i].sites.length, files: [...new Set(families[i].sites.map((x) => x.file))] });
        delete skipped[families[i].key];
      }
      return { files: out, applied, families: renamedFamilies, skipped };
    }
    const blamed = new Set();
    for (const c of clauses) for (const name of [c.orig_prop, ...(c.orig_props || [])]) if (name) blamed.add(name);
    const keys = new Set([...wanted].map(([i]) => families[i].key));
    const hit = [...blamed].filter((k) => keys.has(k));
    if (!hit.length) {
      // Not attributable to a key: give them all up rather than guess.
      for (const k of keys) skipped[k] = clauses[0]?.kind || 'checker';
      break;
    }
    for (const k of hit) skipped[k] = clauses.find((c) => c.orig_prop === k || (c.orig_props || []).includes(k))?.kind || 'checker';
    wanted = new Map([...wanted].filter(([i]) => !hit.includes(families[i].key)));
  }
  return { ...same(), skipped };
}

/**
 * The names a classic script shares with the page's other scripts: its top-level `var`, function
 * and lexical bindings, and the free names it reads or writes (a module: only the latter).
 */
export function scriptGlobals(code) {
  const ast = parse(code);
  if (!ast) return { declared: [], free: [] };
  const free = new Set();
  let declared = [];
  traverse(ast, {
    Program(path) { if (path.node.sourceType !== 'module') declared = Object.keys(path.scope.bindings); },
    Identifier(path) {
      if ((path.isReferencedIdentifier() || path.parentPath.isAssignmentExpression({ left: path.node })) && !path.scope.getBinding(path.node.name)) free.add(path.node.name);
    },
  });
  return { declared, free: [...free] };
}

const COMMON_GLOBALS = new Set([
  'undefined', 'NaN', 'Infinity', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
  'JSON', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Promise', 'Map', 'Set',
  'WeakMap', 'WeakSet', 'Reflect', 'Proxy', 'Intl', 'URL', 'URLSearchParams', 'console', 'document', 'window',
  'globalThis', 'self', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'performance',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'atob', 'btoa',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'fetch', 'Headers', 'Request', 'Response', 'FormData', 'Blob', 'File', 'Event', 'CustomEvent', 'HTMLElement',
  'Node', 'Element', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Uint8Array', 'Int32Array',
  'Float32Array', 'Float64Array', 'ArrayBuffer', 'DataView', 'TextEncoder', 'TextDecoder', 'crypto', 'structuredClone',
  'Function', 'arguments', 'eval', 'require', 'module', 'exports', 'process', 'Buffer',
]);

function parseUnitCode(code) {
  let wrapped = false;
  let ast = parse(code);
  if (!ast && /^[A-Za-z_$][\w$]*\s*=/.test(String(code || '').trim())) {
    ast = parse(`var ${code}`);
    wrapped = Boolean(ast);
  }
  return ast ? { ast, wrapped, offset: wrapped ? 4 : 0 } : null;
}

/**
 * Elide long static string literals and template-literal static chunks (`>= minLen` chars)
 * into short deterministic placeholders (`"__SM_STR_0__"`, `__SM_TPL_0__`) so LLMs never
 * burn hundreds of output tokens copying static HTML/prose verbatim.
 */
export function elideLongLiterals(origCode, { minLen = 110 } = {}) {
  const parsed = parseUnitCode(origCode);
  if (!parsed) return { code: origCode, map: {}, previews: {} };
  const { ast, offset } = parsed;
  const edits = [];
  const map = {};
  const previews = {};
  let strIdx = 0;
  let tplIdx = 0;

  traverse(ast, {
    StringLiteral(path) {
      const n = path.node;
      if (n.start == null || n.end == null || (n.value || '').length < minLen) return;
      const parent = path.parent;
      if (parent?.type === 'ImportDeclaration' || parent?.type === 'ExportAllDeclaration' || parent?.type === 'ExportNamedDeclaration') return;
      if (parent?.type === 'ObjectProperty' && parent.key === n) return;
      if (parent?.type === 'MemberExpression' && parent.property === n) return;
      const start = n.start - offset;
      const end = n.end - offset;
      if (start < 0 || end > origCode.length) return;
      const raw = origCode.slice(start, end);
      const token = `__SM_STR_${strIdx++}__`;
      map[token] = { kind: 'string', raw };
      previews[token] = n.value.replace(/\s+/g, ' ').trim().slice(0, 72);
      edits.push({ start, end, text: JSON.stringify(token) });
    },
    TemplateElement(path) {
      const n = path.node;
      const rawVal = n.value?.raw || '';
      if (n.start == null || n.end == null || rawVal.length < minLen) return;
      const start = n.start - offset;
      const end = n.end - offset;
      if (start < 0 || end > origCode.length) return;
      const raw = origCode.slice(start, end);
      const token = `__SM_TPL_${tplIdx++}__`;
      map[token] = { kind: 'template', raw };
      previews[token] = String(n.value?.cooked ?? rawVal).replace(/\s+/g, ' ').trim().slice(0, 72);
      edits.push({ start, end, text: token });
    },
  });

  if (!edits.length) return { code: origCode, map: {}, previews: {} };
  const applied = applyEdits(origCode, edits);
  return { code: applied.code, map, previews };
}

/**
 * Extract the minifiable identifiers of a single unit (`own`, `params`, `locals`, `outer_refs`,
 * and declaration-ordered `ordered_bindings` with 1-line usage hints) so compact rename-manifest
 * mode can prompt for every binding cleanly in execution order.
 */
export function extractUnitIdentifiers(origCode) {
  const parsed = parseUnitCode(origCode);
  if (!parsed) return { own: null, params: [], locals: [], outer_refs: [], ordered_bindings: [] };
  const { ast, offset } = parsed;
  const observed = protectedRenameBindings(ast);
  const aliased = sloppyAliasedBindings(ast);
  let own = null;
  const params = [];
  const paramSet = new Set();
  const locals = [];
  const localSet = new Set();
  const outerRefs = [];
  const outerSet = new Set();
  const orderedBindings = [];
  const orderedSeen = new Set();

  const clipSnippet = (node) => {
    if (!node || node.start == null || node.end == null) return '';
    const s = Math.max(0, node.start - offset);
    const e = Math.min(origCode.length, node.end - offset);
    return origCode.slice(s, e).replace(/\s+/g, ' ').trim().slice(0, 72);
  };

  const firstStmt = ast.program.body[0];
  const declStmt = firstStmt?.type === 'ExportNamedDeclaration' && firstStmt.declaration ? firstStmt.declaration : firstStmt;
  let rootFn = null;
  if (declStmt?.type === 'FunctionDeclaration') rootFn = declStmt;
  else if (declStmt?.type === 'VariableDeclaration' && declStmt.declarations[0]?.init &&
    (declStmt.declarations[0].init.type === 'FunctionExpression' || declStmt.declarations[0].init.type === 'ArrowFunctionExpression')) {
    rootFn = declStmt.declarations[0].init;
  } else if (declStmt?.type === 'ClassDeclaration' && declStmt.id?.name === '__SM_Class__' && declStmt.body?.body?.length === 1) {
    const m = declStmt.body.body[0];
    if (m?.type === 'ClassMethod') rootFn = m;
  } else if (declStmt?.type === 'ExpressionStatement' && declStmt.expression?.type === 'ObjectExpression' && declStmt.expression.properties?.length === 1) {
    const p = declStmt.expression.properties[0];
    if (p?.type === 'ObjectMethod') rootFn = p;
    else if (p?.type === 'ObjectProperty' && (p.value?.type === 'FunctionExpression' || p.value?.type === 'ArrowFunctionExpression')) rootFn = p.value;
  } else if (declStmt?.type === 'ExpressionStatement' && declStmt.expression?.type === 'AssignmentExpression'
    && (declStmt.expression.right?.type === 'FunctionExpression' || declStmt.expression.right?.type === 'ArrowFunctionExpression')) {
    rootFn = declStmt.expression.right;
  }
  if (rootFn) {
    for (const p of rootFn.params || []) {
      for (const name of Object.keys(t.getBindingIdentifiers(p))) {
        if (!paramSet.has(name)) { paramSet.add(name); params.push(name); }
      }
    }
  }

  const bindingHint = (b, name) => {
    const bp = b.path;
    if (bp?.isVariableDeclarator() && bp.node.init) {
      return clipSnippet(bp.node);
    }
    if (bp?.isFunctionDeclaration() && bp.node.id) {
      return `function ${name}(${(bp.node.params || []).map(p => clipSnippet(p)).join(', ')})`;
    }
    // For hoisted uninitialized vars (`var e; ... e = ...`), prefer the first assignment site.
    if (bp?.isVariableDeclarator() && !bp.node.init && b.constantViolations?.length) {
      const cv = b.constantViolations.find((v) => !v.isVariableDeclarator() || v.node.init);
      if (cv) {
        const cvNode = cv.isIdentifier() && cv.parentPath?.isAssignmentExpression() ? cv.parentPath.node : cv.node;
        const txt = clipSnippet(cvNode);
        if (txt) return txt;
      }
    }
    // For params / catch / loop vars, grab the first reference's enclosing expression/statement.
    const ref = b.referencePaths?.[0];
    if (ref) {
      let cur = ref.parentPath;
      while (cur && !cur.isStatement() && !cur.isCallExpression() && !cur.isBinaryExpression() && !cur.isMemberExpression()) {
        cur = cur.parentPath;
      }
      if (cur?.isMemberExpression() && cur.parentPath && (cur.parentPath.isCallExpression() || cur.parentPath.isBinaryExpression() || cur.parentPath.isAssignmentExpression())) {
        cur = cur.parentPath;
      }
      const txt = clipSnippet((cur || ref).node);
      if (txt) return txt;
    }
    return '';
  };

  traverse(ast, {
    Program(path) {
      const progEntries = Object.entries(path.scope.bindings || {}).filter(([n]) => !SYNTHETIC_WRAPPER_IDS.has(n));
      own = progEntries[0]?.[0] || assignedFunctionUnitOwnName(ast);
      // Multi-declaration top-level `__top_*` chunks bind multiple module/script vars in one unit.
      // Expose all of them in `ordered_bindings` and `locals` so manifest mode names every one.
      if (progEntries.length > 1 || (progEntries.length === 1 && !rootFn && declStmt?.type === 'VariableDeclaration')) {
        for (const [bname, b] of progEntries) {
          if (!orderedSeen.has(b)) {
            orderedSeen.add(b);
            if (orderedBindings.length < 192) {
              const isProt = observed.has(b) || aliased.has(b);
              orderedBindings.push({
                id: bname,
                kind: 'top_binding',
                hint: bindingHint(b, bname),
                ...(isProt ? { protected: true } : {}),
              });
            }
          }
          if (!paramSet.has(bname) && !localSet.has(bname)) {
            localSet.add(bname);
            locals.push(bname);
          }
        }
      }
    },
    'Identifier|JSXIdentifier'(path) {
      if (!(path.isBindingIdentifier() || path.isReferencedIdentifier())) return;
      if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
      const name = path.node.name;
      if (SYNTHETIC_WRAPPER_IDS.has(name)) return;
      const b = bindingOfIdentifier(path);
      if (!b) {
        if (!COMMON_GLOBALS.has(name) && name !== own && !outerSet.has(name)) {
          outerSet.add(name);
          outerRefs.push(name);
        }
        return;
      }
      if (b.scope.path.isProgram()) return;
      if (!orderedSeen.has(b)) {
        orderedSeen.add(b);
        const kind = paramSet.has(name) || b.kind === 'param' ? 'param' : 'local';
        const unused = isUnreferencedSimpleParam(b);
        const isProt = observed.has(b) || aliased.has(b);
        const existing = orderedBindings.find((x) => x.id === name);
        if (!existing && orderedBindings.length < 192) {
          orderedBindings.push({
            id: name,
            kind,
            hint: unused ? '(unused param — no body references)' : bindingHint(b, name),
            ...(unused ? { unused: true } : {}),
            ...(isProt ? { protected: true } : {}),
          });
        } else if (existing && existing.unused && !unused) {
          delete existing.unused;
          existing.hint = bindingHint(b, name);
        }
      }
      if (!paramSet.has(name) && !localSet.has(name)) {
        localSet.add(name);
        locals.push(name);
      }
    },
  });

  return {
    own,
    params,
    locals: locals.slice(0, 192),
    outer_refs: outerRefs.slice(0, 96),
    ordered_bindings: orderedBindings,
  };
}

/**
 * Backfill empty `top_binding` hints (e.g. SWC/esbuild hoisted `var e, r, n;` or TS `#private`
 * WeakMaps `var t, e;`) from the file-wide first assignment / call / initialization site in
 * `liftedCode`, using Babel's exact scoped bindings so shadowed inner locals never collide.
 */
export function backfillTopBindingHints(liftedCode, clusterPacks, unitSpans = {}) {
  if (!liftedCode || !Array.isArray(clusterPacks) || !clusterPacks.length) return;
  const targets = [];
  for (const pack of clusterPacks) {
    for (const u of pack?.units || []) {
      const obs = u?.identifiers?.ordered_bindings;
      if (!Array.isArray(obs) || !obs.length) continue;
      const sp = unitSpans[u.unit_id];
      if (!sp || !Number.isInteger(sp.start) || !Number.isInteger(sp.end)) continue;
      const emptyTops = obs.filter((b) => b && b.kind === 'top_binding' && !b.hint && b.id);
      if (emptyTops.length) targets.push({ span: sp, entries: emptyTops });
    }
  }
  if (!targets.length) return;

  let ast = null;
  for (const sourceType of ['unambiguous', 'module', 'script']) {
    try {
      ast = parse(liftedCode, {
        sourceType,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        plugins: ['jsx', 'typescript'],
      });
      break;
    } catch { /* next */ }
  }
  if (!ast) return;

  const clipFile = (node, maxLen = 72) => {
    if (!node || node.start == null || node.end == null) return '';
    const s = Math.max(0, node.start);
    const e = Math.min(liftedCode.length, node.end);
    return liftedCode.slice(s, e).replace(/\s+/g, ' ').trim().slice(0, maxLen);
  };
  const isGenericContainerInit = (txt) => (
    /\bnew\s+(?:WeakMap|WeakSet|Map|Set)\s*\(\s*\)\s*$/.test(txt)
    || /=\s*(?:\{\}|\[\])\s*$/.test(txt)
  );
  const firstRefSnippet = (b) => {
    const refs = (b.referencePaths || [])
      .filter((r) => r?.node && r.node.start != null)
      .sort((a, c) => a.node.start - c.node.start);
    for (const ref of refs) {
      let cur = ref.parentPath;
      while (cur && !cur.isStatement() && !cur.isCallExpression() && !cur.isBinaryExpression() && !cur.isMemberExpression()) {
        cur = cur.parentPath;
      }
      if (cur?.isMemberExpression() && cur.parentPath && (cur.parentPath.isCallExpression() || cur.parentPath.isBinaryExpression() || cur.parentPath.isAssignmentExpression())) {
        cur = cur.parentPath;
      }
      const txt = clipFile((cur || ref).node, 72);
      if (txt) return txt;
    }
    return '';
  };
  const fileBindingHint = (b) => {
    const cvs = (b.constantViolations || [])
      .filter((v) => v?.node && v.node.start != null && (!v.isVariableDeclarator() || v.node.init))
      .sort((a, c) => a.node.start - c.node.start);
    let cvText = '';
    for (const cv of cvs) {
      const cvNode = cv.isIdentifier() && cv.parentPath?.isAssignmentExpression() ? cv.parentPath.node : cv.node;
      const txt = clipFile(cvNode, 72);
      if (txt) { cvText = txt; break; }
    }
    const refText = firstRefSnippet(b);
    if (cvText) {
      if (isGenericContainerInit(cvText) && refText && !cvText.includes(refText)) {
        return `${cvText}; ${refText}`.slice(0, 96);
      }
      return cvText;
    }
    return refText;
  };

  // Collect every Babel binding whose declaration identifier sits within one of our target unit spans.
  const seenScopes = new Set();
  const hintsByTarget = new Map();
  const inspectScope = (scope) => {
    if (!scope || seenScopes.has(scope)) return;
    seenScopes.add(scope);
    for (const [bname, b] of Object.entries(scope.bindings || {})) {
      const pos = b?.identifier?.start;
      if (pos == null) continue;
      for (const tgt of targets) {
        if (pos < tgt.span.start || pos >= tgt.span.end) continue;
        const entry = tgt.entries.find((e) => e.id === bname && !e.hint);
        if (!entry) continue;
        const key = `${tgt.span.start}:${bname}`;
        if (hintsByTarget.has(key)) continue;
        const hint = fileBindingHint(b);
        if (hint) {
          hintsByTarget.set(key, hint);
          entry.hint = hint;
        }
      }
    }
  };
  traverse(ast, {
    enter(p) {
      if (p.scope) inspectScope(p.scope);
    },
  });
}

/**
 * Apply a compact rename manifest `{ restored_name?, renames?: { old: new }, prop_renames?: { old: new } }`
 * deterministically to `origCode` via AST scopes, returning an `assessUnit`-compatible result
 * guaranteed to preserve exact alpha-equivalence (`tier: 'proven', proof: 'exact'`).
 */
export function applyUnitRenameManifest(origCode, manifest = {}, { allowUnusedParamRenames = true } = {}) {
  const result = {
    tier: 'original',
    proof: null,
    code: origCode,
    verified_code: origCode,
    own_renames: {},
    callee_proposals: {},
    prop_proposals: {},
    local_renames: {},
    rejected_names: {},
    issues: [],
  };
  const parsed = parseUnitCode(origCode);
  if (!parsed) return result;
  const { ast, wrapped, offset } = parsed;
  const observed = protectedRenameBindings(ast);
  const aliased = sloppyAliasedBindings(ast);
  let ownName = null;
  const progBindingNames = new Set();
  const freeRefs = new Set();
  const localBindingsByName = new Map(); // name -> Binding[]
  const refsByBinding = new Map(); // Binding -> Path[]

  traverse(ast, {
    Program(path) {
      const names = Object.keys(path.scope.bindings || {}).filter((n) => !SYNTHETIC_WRAPPER_IDS.has(n));
      ownName = names[0] || null;
      for (const n of names) progBindingNames.add(n);
      if (!ownName && progBindingNames.size === 0) {
        const assignedOwn = assignedFunctionUnitOwnName(ast);
        if (assignedOwn && !SYNTHETIC_WRAPPER_IDS.has(assignedOwn)) {
          ownName = assignedOwn;
          progBindingNames.add(assignedOwn);
        }
      }
    },
    'Identifier|JSXIdentifier'(path) {
      if (!(path.isBindingIdentifier() || path.isReferencedIdentifier())) return;
      if (path.isJSXIdentifier() && !/^[A-Z]/.test(path.node.name)) return;
      const name = path.node.name;
      if (SYNTHETIC_WRAPPER_IDS.has(name)) return;
      const b = bindingOfIdentifier(path);
      if (!b) {
        if (!progBindingNames.has(name)) freeRefs.add(name);
        return;
      }
      if (!refsByBinding.has(b)) refsByBinding.set(b, []);
      refsByBinding.get(b).push(path);
      if (!b.scope.path.isProgram()) {
        let list = localBindingsByName.get(name);
        if (!list) { list = []; localBindingsByName.set(name, list); }
        if (!list.includes(b)) list.push(b);
      }
    },
  });

  const ownRenames = {};
  const calleeProposals = {};
  const localRenames = {};
  const rejectedNames = {};
  const propProposals = {};

  const firstStmt = ast.program.body[0];
  const declStmt = firstStmt?.type === 'ExportNamedDeclaration' && firstStmt.declaration ? firstStmt.declaration : firstStmt;
  const isNonFnTopVar = declStmt?.type === 'VariableDeclaration' && !(
    declStmt.declarations?.length === 1 &&
    (declStmt.declarations[0].init?.type === 'ArrowFunctionExpression' || declStmt.declarations[0].init?.type === 'FunctionExpression')
  );
  // Matches `extractUnitIdentifiers`'s `top_binding` emission condition: multi-declaration chunks or
  // non-function top-level variable units present program bindings in `ordered_bindings`, so entries
  // in `manifest.renames` for `progBindingNames` must target those program bindings rather than
  // letting a shadowed inner callback parameter hijack the top-level name.
  const isTopBindingManifest = progBindingNames.size > 1 || (progBindingNames.size === 1 && isNonFnTopVar);
  const isReadableGlobalVar = (n) => Boolean(
    isNonFnTopVar && typeof n === 'string' && n.length >= 4 && !/_0x[0-9a-f]{3,}/i.test(n) && !/^[$_][A-Za-z0-9]{0,2}\$?$/.test(n)
  );
  const restoredName = typeof manifest.restored_name === 'string' ? manifest.restored_name.trim() : '';
  const isSyntheticUnitName = /^__(?:top_\d+|entry__)$/.test(restoredName);
  const rawRenames = manifest.renames && typeof manifest.renames === 'object' ? manifest.renames : {};
  const claimedTargets = new Set(
    Object.values(rawRenames).filter((v) => typeof v === 'string').map((v) => v.trim()).filter(Boolean),
  );
  if (ownName && restoredName && restoredName !== ownName && !isSyntheticUnitName && isUsableName(restoredName) && !isReadableGlobalVar(ownName)) {
    if (progBindingNames.size === 1) {
      // Map single-binding unit's `restored_name` -> `ownRenames[ownName]` unless `renames` explicitly
      // targets `ownName` as a program binding (not a shadowed local), and never clobber readable
      // cross-script top-level data globals (e.g. `const ARCHIVE = [...]`) or apply synthetic unit IDs.
      if (!rawRenames[ownName] || (localBindingsByName.has(ownName) && !isTopBindingManifest)) ownRenames[ownName] = restoredName;
    } else if (isTopBindingManifest && !rawRenames[ownName] && !claimedTargets.has(restoredName) && !progBindingNames.has(restoredName)) {
      // Multi-binding top-level chunk (e.g. `const e = [...], t = ...`): if the model put the first
      // binding's name in `restored_name` and omitted `ownName` from `renames`, apply it cleanly.
      ownRenames[ownName] = restoredName;
    }
  }

  for (const [k, v] of Object.entries(manifest.prop_renames || {})) {
    if (typeof k === 'string' && typeof v === 'string' && k !== v && isUsableName(v)) {
      propProposals[k] = v;
    }
  }

  const chosenByBinding = new Map(); // Binding -> newName
  const nameOf = (b) => chosenByBinding.get(b) ?? b.identifier?.name;
  const byScopeName = new Map(); // Scope -> Map<currentName, Binding>
  const scopeMap = (sc) => {
    let m = byScopeName.get(sc);
    if (!m) {
      m = new Map();
      for (const b of Object.values(sc.bindings || {})) {
        if (b) m.set(nameOf(b), b);
      }
      byScopeName.set(sc, m);
    }
    return m;
  };
  const setBindingName = (b, newName) => {
    const m = scopeMap(b.scope);
    const prev = nameOf(b);
    if (m.get(prev) === b) m.delete(prev);
    chosenByBinding.set(b, newName);
    m.set(newName, b);
  };
  // Track local bindings that are eligible to leave their original name in `rawRenames` so swap
  // and chain renames (e.g. `e -> id, id -> itemId` or `a -> b, b -> a`) are allowed cleanly
  // (mirroring `applyScopedRenames`).
  const leavingBindings = new Set();
  for (const [orig, rawTo] of Object.entries(rawRenames)) {
    const to = typeof rawTo === 'string' ? rawTo.trim() : '';
    if (!orig || !to || orig === to || !isUsableName(to)) continue;
    if (isTopBindingManifest && progBindingNames.has(orig) && !ownRenames[orig]) continue;
    const locals = localBindingsByName.get(orig);
    if (!locals || !locals.length || freeRefs.has(to)) continue;
    for (const b of locals) {
      if (observed.has(b) || aliased.has(b)) continue;
      if (!allowUnusedParamRenames && isUnreferencedSimpleParam(b) && !NEUTRAL_UNUSED_PARAM_RE.test(to)) continue;
      leavingBindings.add(b);
    }
  }
  const isScopeDescendantOrEqual = (childSc, ancSc) => {
    let cur = childSc;
    while (cur) {
      if (cur === ancSc) return true;
      cur = cur.parent;
    }
    return false;
  };
  const shadowsReferencedOuter = (sc, targetName, selfBinding, finalCheck = false) => {
    for (let anc = sc.parent; anc; anc = anc.parent) {
      for (const otherB of Object.values(anc.bindings || {})) {
        if (!otherB || otherB === selfBinding) continue;
        const origOuter = otherB.identifier?.name;
        const renamedOuter = chosenByBinding.get(otherB);
        const ownOuter = otherB.scope?.path?.isProgram() ? ownRenames[origOuter] : null;
        // Block if `targetName` matches the outer binding's live name inside this unit
        // (either its unrenamed name unless leaving, its chosen local rename, or its pending own rename).
        const matchesLive = renamedOuter
          ? (renamedOuter === targetName)
          : (((origOuter === targetName) && (finalCheck || !leavingBindings.has(otherB))) || ownOuter === targetName);
        if (!matchesLive) continue;
        const outerPaths = refsByBinding.get(otherB) || [];
        for (const op of outerPaths) {
          if (op.isBindingIdentifier() && op.node === otherB.identifier && op.scope === otherB.scope) continue;
          if (isScopeDescendantOrEqual(op.scope, sc)) return true;
        }
      }
    }
    return false;
  };

  for (const [orig, rawTo] of Object.entries(rawRenames)) {
    const to = typeof rawTo === 'string' ? rawTo.trim() : '';
    if (!orig || !to || orig === to) continue;
    if (!isUsableName(to)) { rejectedNames[orig] = { proposed: to, reason: 'unusable_name' }; continue; }
    if (isTopBindingManifest && progBindingNames.has(orig) && !ownRenames[orig]) {
      if (isReadableGlobalVar(orig)) {
        rejectedNames[orig] = { proposed: to, reason: 'readable_data_global' };
      } else {
        ownRenames[orig] = to;
      }
      continue;
    }
    const locals = localBindingsByName.get(orig);
    if (locals && locals.length) {
      if (freeRefs.has(to)) { rejectedNames[orig] = { proposed: to, reason: 'shadows_global' }; continue; }
      let appliedAny = false;
      for (const b of locals) {
        if (observed.has(b) || aliased.has(b)) {
          rejectedNames[orig] = { proposed: to, reason: aliased.has(b) ? 'sloppy_mode_alias' : 'protected_binding' };
          continue;
        }
        if (!allowUnusedParamRenames && isUnreferencedSimpleParam(b) && !NEUTRAL_UNUSED_PARAM_RE.test(to)) {
          rejectedNames[orig] = { proposed: to, reason: 'unused_param_no_evidence' };
          continue;
        }
        const sc = b.scope;
        // Check no reference of `b` sits inside a child scope that already binds `to`, `sc` doesn't
        // already use `to` (unless the occupant is itself leaving), and `to` does not shadow a
        // referenced outer binding from an ancestor scope.
        const occupant = scopeMap(sc).get(to);
        if (occupant && occupant !== b && !(leavingBindings.has(occupant) && !chosenByBinding.has(occupant))) {
          rejectedNames[orig] = { proposed: to, reason: 'scope_collision' };
          continue;
        }
        if (shadowsReferencedOuter(sc, to, b)) { rejectedNames[orig] = { proposed: to, reason: 'shadows_outer_binding' }; continue; }
        const paths = refsByBinding.get(b) || [];
        let blocked = false;
        for (const p of paths) {
          let cur = p.scope;
          while (cur && cur !== sc) {
            const innerOcc = scopeMap(cur).get(to);
            if (innerOcc && !(leavingBindings.has(innerOcc) && !chosenByBinding.has(innerOcc))) {
              blocked = true;
              break;
            }
            cur = cur.parent;
          }
          if (blocked) break;
        }
        if (blocked) { rejectedNames[orig] = { proposed: to, reason: 'inner_shadow' }; continue; }
        setBindingName(b, to);
        appliedAny = true;
      }
      if (appliedAny) localRenames[orig] = to;
    } else if (freeRefs.has(orig)) {
      calleeProposals[orig] = to;
    } else if (progBindingNames.has(orig) && !ownRenames[orig]) {
      if (isReadableGlobalVar(orig)) {
        rejectedNames[orig] = { proposed: to, reason: 'readable_data_global' };
      } else {
        ownRenames[orig] = to;
      }
    }
  }

  // Final consistency pass: if an optimistically-allowed swap/chain partner failed to leave its
  // original name, roll back any rename that now collides with an unmoved binding.
  if (chosenByBinding.size) {
    let rolledBack = true;
    while (rolledBack) {
      rolledBack = false;
      for (const [b, to] of [...chosenByBinding.entries()]) {
        const sc = b.scope;
        let failReason = null;
        for (const other of Object.values(sc.bindings || {})) {
          if (other && other !== b && nameOf(other) === to) { failReason = 'scope_collision'; break; }
        }
        if (!failReason && shadowsReferencedOuter(sc, to, b, true)) {
          failReason = 'shadows_outer_binding';
        }
        if (!failReason) {
          for (const p of refsByBinding.get(b) || []) {
            let cur = p.scope;
            while (cur && cur !== sc) {
              for (const other of Object.values(cur.bindings || {})) {
                if (other && other !== b && nameOf(other) === to) { failReason = 'inner_shadow'; break; }
              }
              if (failReason) break;
              cur = cur.parent;
            }
            if (failReason) break;
          }
        }
        if (failReason) {
          chosenByBinding.delete(b);
          const origName = b.identifier?.name;
          if (origName) {
            rejectedNames[origName] = { proposed: to, reason: failReason };
            const stillApplied = (localBindingsByName.get(origName) || []).some((lb) => chosenByBinding.has(lb));
            if (!stillApplied) delete localRenames[origName];
          }
          rolledBack = true;
        }
      }
    }
  }

  const buildEditsForEntries = (entries) => {
    const out = [];
    const seenStarts = new Set();
    for (const [b, to] of entries) {
      for (const p of refsByBinding.get(b) || []) {
        const n = p.node;
        if (n.start == null || n.end == null || seenStarts.has(n.start)) continue;
        seenStarts.add(n.start);
        const parent = p.parent;
        const shorthand = (t.isObjectProperty(parent) && parent.shorthand && parent.value === n) ||
          (t.isObjectProperty(p.parentPath?.parent) && p.parentPath.parent.shorthand && t.isAssignmentPattern(parent) && parent.left === n);
        out.push({
          start: n.start - offset,
          end: n.end - offset,
          text: shorthand ? `${n.name}: ${to}` : to,
        });
      }
    }
    return out;
  };

  const chosenEntries = [...chosenByBinding.entries()];
  let edits = buildEditsForEntries(chosenEntries);
  let outCode = origCode;
  if (edits.length) {
    const applied = applyEdits(origCode, edits);
    const eq = renameEquivalence(
      wrapped ? `var ${origCode}` : origCode,
      wrapped ? `var ${applied.code}` : applied.code,
    );
    if (eq.ok) {
      outCode = applied.code;
    } else {
      // Fallback: retry bindings incrementally so a single colliding rename never discards all valid local renames.
      const keptEntries = [];
      let bestCode = origCode;
      for (const entry of chosenEntries) {
        const [b, to] = entry;
        const candEntries = [...keptEntries, entry];
        const candEdits = buildEditsForEntries(candEntries);
        if (!candEdits.length) continue;
        const candApplied = applyEdits(origCode, candEdits);
        const candEq = renameEquivalence(
          wrapped ? `var ${origCode}` : origCode,
          wrapped ? `var ${candApplied.code}` : candApplied.code,
        );
        if (candEq.ok) {
          keptEntries.push(entry);
          bestCode = candApplied.code;
        } else if (b.identifier?.name) {
          rejectedNames[b.identifier.name] = { proposed: to, reason: 'equivalence_failed' };
        }
      }
      for (const k of Object.keys(localRenames)) delete localRenames[k];
      for (const [b, to] of keptEntries) {
        if (b.identifier?.name) localRenames[b.identifier.name] = to;
      }
      edits = buildEditsForEntries(keptEntries);
      if (keptEntries.length) {
        outCode = bestCode;
      } else {
        return {
          ...result,
          tier: Object.keys(ownRenames).length || Object.keys(calleeProposals).length ? 'names_only' : 'original',
          own_renames: ownRenames,
          callee_proposals: calleeProposals,
          prop_proposals: propProposals,
          rejected_names: rejectedNames,
          issues: [{ kind: 'equivalence', message: 'Manifest local rename failed equivalence check; kept outer names only.' }],
        };
      }
    }
  }

  const hasAny = edits.length > 0 || Object.keys(ownRenames).length > 0 || Object.keys(calleeProposals).length > 0 || Object.keys(propProposals).length > 0;
  return {
    ...result,
    tier: hasAny ? 'proven' : 'original',
    proof: hasAny ? 'exact' : null,
    code: outCode,
    verified_code: outCode,
    own_renames: ownRenames,
    callee_proposals: calleeProposals,
    prop_proposals: propProposals,
    local_renames: localRenames,
    rejected_names: rejectedNames,
    issues: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Whole-Page / Cross-File Analysis & Joint Global Renaming
// ---------------------------------------------------------------------------------------------

const BUILTIN_GLOBALS = new Set((
  'window document globalThis self console Math Object Array String Number Boolean Symbol BigInt ' +
  'Function Promise Map Set WeakMap WeakSet RegExp Date Error TypeError RangeError SyntaxError ' +
  'JSON Intl Reflect Proxy URL URLSearchParams fetch Headers Request Response Event CustomEvent ' +
  'Element HTMLElement Node NodeList localStorage sessionStorage navigator location history ' +
  'performance crypto setTimeout clearTimeout setInterval clearInterval requestAnimationFrame ' +
  'cancelAnimationFrame queueMicrotask atob btoa encodeURI decodeURI encodeURIComponent ' +
  'decodeURIComponent parseInt parseFloat isNaN isFinite module exports require process Buffer global'
).split(' '));

/**
 * Extract identifier names referenced inside HTML inline event-handler attributes
 * (`onclick="foo()"`, `onsubmit="return bar(event)"`, etc.) so read-only HTML references
 * are never broken by joint cross-file global renaming.
 */
function extractHtmlInlineHandlerRefs(html = '') {
  const refs = new Set();
  const str = String(html || '');
  if (!str) return refs;
  const attrRe = /\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = attrRe.exec(str))) {
    const expr = m[1] ?? m[2] ?? '';
    const ast = parse(`function __h(event){${expr}}`);
    if (!ast) continue;
    const g = scriptGlobals(expr);
    for (const name of g.free || []) refs.add(name);
    for (const name of g.declared || []) refs.add(name);
  }
  return refs;
}

/**
 * Resolve an ES module specifier (`./math.js`, `./math`, `../utils/fmt`) against the page's file list.
 */
function resolveModuleTarget(specifier, fromPath, paths) {
  if (!specifier || !specifier.startsWith('.')) return -1;
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const baseParts = norm(fromPath).split('/');
  baseParts.pop();
  for (const part of specifier.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') baseParts.pop();
    else baseParts.push(part);
  }
  const joined = baseParts.join('/');
  const candidates = new Set([
    joined,
    `${joined}.js`,
    `${joined}.mjs`,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.jsx`,
    `${joined}/index.js`,
  ]);
  for (let i = 0; i < paths.length; i++) {
    const np = norm(paths[i]);
    if (candidates.has(np)) return i;
  }
  const targetBase = joined.split('/').pop();
  if (targetBase) {
    const matches = [];
    for (let i = 0; i < paths.length; i++) {
      const b = norm(paths[i]).split('/').pop();
      if (b === targetBase || b === `${targetBase}.js` || b === `${targetBase}.mjs`) matches.push(i);
    }
    if (matches.length === 1) return matches[0];
  }
  return -1;
}

/**
 * Page-wide safe property family discovery across ALL scripts of an app (editable + read-only).
 * Unlike single-file `analyzeRenamableProperties`, objects allocated in File A and consumed in
 * File B stay inside the closed app boundary and surface in `byFileUnit` BEFORE LLM inference.
 */
export function analyzeAppRenamableProperties(files = [], unitSpansByFile = [], { budget = 40_000_000, cap = 96 } = {}) {
  const empty = { families: [], byFileUnit: files.map(() => ({})), takenNames: [] };
  if (!Array.isArray(files) || !files.length) return empty;
  const asts = files.map((f) => parse(String(f?.code || '')));
  const bases = [];
  let total = 0;
  for (const f of files) {
    bases.push(total);
    total += String(f?.code || '').length + 1;
  }
  const fileAt = (pos) => {
    let lo = 0;
    let hi = files.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bases[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const programs = [];
  files.forEach((f, i) => {
    if (!asts[i]) return;
    const ast = parseAt(String(f.code || ''), bases[i]);
    if (ast) programs.push({ ast, path: f.path ?? null });
  });
  if (!programs.length) return empty;

  const infos = asts.map((a) => (a ? propertySites(a) : { sites: [], names: new Set(), otherStrings: new Set(), dynamicKeyStrings: new Set(), jsxAttributes: new Set() }));
  if (!infos.some((info) => info.sites.some((s) => looksMangledProp(s.name)))) return empty;

  const flow = analyzeValueFlow(programs, { closed: files.length > 1, budget, cap });
  const found = flow.keyFamilies();
  const covered = new Set([
    ...found.flatMap((f) => f.sites.map((x) => `${fileAt(x.start)}:${x.start - bases[fileAt(x.start)]}`)),
    ...found.unattached.map((x) => `${fileAt(x.start)}:${x.start - bases[fileAt(x.start)]}`),
  ]);
  const uncovered = new Set();
  infos.forEach((info, i) => {
    for (const s of info.sites) if (!covered.has(`${i}:${s.start}`)) uncovered.add(s.name);
  });

  const bySiteGlobal = new Map();
  found.forEach((f, fi) => {
    for (const x of f.sites) bySiteGlobal.set(x.start, fi);
  });
  const aliasVotes = new Map();
  for (const a of flow.aliases()) {
    const fi = bySiteGlobal.get(a.start);
    if (fi === undefined || !isUsableName(a.name) || looksMangledProp(a.name) || a.name.length <= 2) continue;
    if (!aliasVotes.has(fi)) aliasVotes.set(fi, new Map());
    const m = aliasVotes.get(fi);
    m.set(a.name, (m.get(a.name) || 0) + 1);
  }

  const siteMetaByFile = infos.map((info) => {
    const map = new Map();
    for (const s of info.sites) {
      map.set(s.start, s);
      if (s.quoted) map.set(s.start - 1, s);
    }
    return map;
  });

  const sampleForAppFamily = (localSites, key) => {
    const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const copyPat = new RegExp(`\\b${escKey}\\s*:\\s*[A-Za-z_$][\\w$]*\\.${escKey}\\b`);
    const litValPat = new RegExp(`\\b${escKey}\\s*:\\s*(?:"[^"]*"|'[^']*'|-?(?:\\d|\\.\\d)|\\[|\\{|true\\b|false\\b)`);
    const uiCluePat = /<dt>|<th\b|<label\b|<h[1-6]\b|aria-label|placeholder|class=|innerHTML|textContent|["'`][A-Za-z][A-Za-z0-9 _.:/-]{2,}["'`]/;
    const methodCluePat = /\.(?:find|filter|map|includes|get|set|sort|join|toFixed|slice|replace|match|test|toLowerCase|split|flat|reduce)\b|Math\.(?:round|floor|ceil|max|min)\b|"\+"\s*\+/;
    const opCluePat = /===|!==|[=!<>]=|\+=|-=|[*/]/;
    let bestText = '';
    let bestScore = -1;
    let bestUsageText = '';
    let bestUsageScore = -1;
    let getterHint = '';
    for (const s of localSites) {
      const code = String(files[s.file]?.code || '');
      const m = siteMetaByFile[s.file].get(s.localStart);
      let text;
      let sc = 0;
      if (m?.isObjLit) {
        const st = Math.max(m.objStart, s.localStart - 14);
        const en = Math.min(m.objEnd, s.localStart + 64);
        text = code.slice(st, en).replace(/\s+/g, ' ').trim();
        sc = 2;
        if (m.getterTargetRange && !getterHint) {
          const g = m.getterTargetRange;
          const gSnippet = code.slice(g.start, Math.min(g.end, g.start + 120)).replace(/\s+/g, ' ').trim();
          if (gSnippet) getterHint = `exports ${g.name}: ${gSnippet}`;
          sc = 4;
        } else if (litValPat.test(text)) sc = 5;
        else if (copyPat.test(text)) sc = 1;
        if (sc > bestScore) { bestScore = sc; bestText = text; }
      } else {
        const st = Math.max(0, s.localStart - 48);
        const en = Math.min(code.length, s.localStart + 48);
        text = code.slice(st, en).replace(/\s+/g, ' ').trim();
        let uSc = 0;
        if (uiCluePat.test(text)) uSc += 5;
        if (methodCluePat.test(text)) uSc += 2;
        if (opCluePat.test(text)) uSc += 1;
        if (uSc > bestUsageScore) { bestUsageScore = uSc; bestUsageText = text; }
        if (sc > bestScore) { bestScore = sc; bestText = text; }
      }
    }
    if (bestScore < 2 && bestUsageText) {
      bestText = bestUsageText;
    } else if (getterHint) {
      bestText = `${bestText}  // ${getterHint}`;
    } else if (bestScore >= 2 && bestUsageScore >= 2 && bestUsageText && !bestText.includes(bestUsageText.slice(0, 28))) {
      bestText = `${bestText}  // used: ${bestUsageText}`;
    }
    if (bestText.length > 180) bestText = bestText.slice(0, 177) + '...';
    return { sample: bestText, isCopyThrough: bestScore === 1, hasConcreteLiteral: bestScore >= 5 };
  };

  const sitesByFileUnitKey = files.map((_, fi) => {
    const m = new Map();
    const spans = Object.values(unitSpansByFile[fi] || {}).filter((sp) => sp && sp.end > sp.start);
    for (const sp of spans) {
      for (const s of infos[fi].sites) {
        if (s.start >= sp.start && s.start < sp.end) {
          const uk = `${sp.id}\0${s.name}`;
          let arr = m.get(uk);
          if (!arr) { arr = []; m.set(uk, arr); }
          arr.push(s.start);
        }
      }
    }
    for (const arr of m.values()) arr.sort((a, b) => a - b);
    return m;
  });

  const renamableComps = new Set();
  const families = [];
  const pendingUnitEntries = [];
  const byFileUnit = files.map(() => ({}));

  found.forEach((f, idx) => {
    if (f.reason || !f.sites.length || !looksMangledProp(f.key) || uncovered.has(f.key)) return;
    const localSites = f.sites.map((x) => {
      const fi = fileAt(x.start);
      return { ...x, file: fi, localStart: x.start - bases[fi], localEnd: x.end - bases[fi] };
    });
    // Any family touching a read-only file cannot be renamed.
    if (localSites.some((s) => files[s.file]?.editable === false)) return;
    for (const c of (f.components || [])) renamableComps.add(c);
    const touchedFiles = [...new Set(localSites.map((s) => s.file))].sort((a, b) => a - b);
    let aliasHint = null;
    const av = aliasVotes.get(idx);
    if (av && av.size) aliasHint = [...av.entries()].sort((a, b) => b[1] - a[1])[0][0];

    const sInfo = sampleForAppFamily(localSites, f.key);
    const famId = `af${idx}`;
    const allUnitOccs = {};
    const perFileEntries = [];
    for (const fi of touchedFiles) {
      const spans = Object.values(unitSpansByFile[fi] || {}).filter((sp) => sp && sp.end > sp.start);
      const fileSites = localSites.filter((s) => s.file === fi);
      for (const sp of spans) {
        const unitSites = fileSites.filter((s) => s.localStart >= sp.start && s.localStart < sp.end);
        if (!unitSites.length) continue;
        const allPos = sitesByFileUnitKey[fi].get(`${sp.id}\0${f.key}`) || [];
        const occs = [];
        for (const x of unitSites) {
          const rawPos = x.quoted ? x.localStart - 1 : x.localStart;
          const posIdx = allPos.indexOf(x.localStart) >= 0 ? allPos.indexOf(x.localStart) : allPos.indexOf(rawPos);
          if (posIdx >= 0 && !occs.includes(posIdx)) occs.push(posIdx);
        }
        allUnitOccs[sp.id] = occs;
        perFileEntries.push({ fi, uid: sp.id, occs });
      }
    }

    const rec = {
      family: famId,
      key: f.key,
      sites: localSites.length,
      files: touchedFiles,
      cross_file: touchedFiles.length > 1,
      _isCopyThrough: sInfo.isCopyThrough,
      _hasConcreteLiteral: sInfo.hasConcreteLiteral,
      ...(aliasHint ? { alias_hint: aliasHint } : {}),
      ...(sInfo.sample ? { sample: sInfo.sample } : {}),
      ...(Object.keys(allUnitOccs).length ? { unit_occs: allUnitOccs } : {}),
    };
    families.push(rec);
    pendingUnitEntries.push({ rec, perFileEntries });
  });

  // Link copy-through families (`{ i: b.i }`) to a concrete-literal peer family of the same mangled key.
  const concreteByKey = new Map();
  for (const rec of families) {
    if (rec._hasConcreteLiteral && !concreteByKey.has(rec.key)) concreteByKey.set(rec.key, rec);
  }
  for (const rec of families) {
    if (rec._isCopyThrough) {
      const peer = concreteByKey.get(rec.key);
      if (peer && peer !== rec) {
        rec.peer_family = peer.family;
        const linked = `${rec.sample || ''}  // from ${peer.family}: ${peer.sample || ''}`;
        rec.sample = linked.length > 220 ? linked.slice(0, 217) + '...' : linked;
      }
    }
    delete rec._isCopyThrough;
    delete rec._hasConcreteLiteral;
  }

  for (const { rec, perFileEntries } of pendingUnitEntries) {
    for (const { fi, uid, occs } of perFileEntries) {
      if (!byFileUnit[fi][uid]) byFileUnit[fi][uid] = [];
      byFileUnit[fi][uid].push({ ...rec, unit_occs: { [uid]: occs } });
    }
  }

  const takenOnComps = new Set();
  for (const info of infos) {
    for (const dk of (info.dynamicKeyStrings || [])) takenOnComps.add(dk);
  }
  for (const g of found) {
    if ((g.components || []).some((c) => renamableComps.has(c))) {
      takenOnComps.add(g.key);
    }
  }
  const takenNames = [...takenOnComps]
    .filter((n) => typeof n === 'string' && /^[A-Za-z_$][\w$]{2,40}$/.test(n) && !looksMangledProp(n))
    .sort();

  return { families, byFileUnit, takenNames };
}

/**
 * Page-wide cross-file dependency, import/export, shared-global, and call-site graph.
 * Distinguishes read-only globals (inline `<script>`, HTML `on*` handlers, native/unrecovered files)
 * from editable shared classic globals (which can be jointly renamed across all editable scripts),
 * and produces consumer-first topological file waves for cross-file belief propagation.
 */
export function analyzeAppCrossFileGraph(files = [], html = '', unitSpansByFile = []) {
  const paths = files.map((f, i) => String(f?.path || `file_${i}.js`));
  const editableIndices = [];
  const globalsByFile = [];
  const importsByFile = files.map(() => []);
  const exportsByFile = files.map(() => []);
  const callSitesByFile = files.map(() => new Map()); // symName -> [snippet]
  const webpackModExports = new Map(); // modId -> { fileIdx, modStart, modEnd, exports: Map(exportKey -> localName) }
  const webpackRequiresByFile = files.map(() => []); // [{ modId, localVar }]

  const summarizeUnitPreview = (sp) => {
    if (!sp || typeof sp.code !== 'string') return null;
    const raw = sp.code.replace(/\s+/g, ' ').trim();
    const retKeys = [];
    const retRe = /\breturn\s*\{([^}]{1,220})\}/g;
    let m;
    while ((m = retRe.exec(raw)) !== null && retKeys.length < 8) {
      const kRe = /([A-Za-z_$][\w$]*)\s*:/g;
      let km;
      while ((km = kRe.exec(m[1])) !== null && retKeys.length < 8) {
        if (!retKeys.includes(km[1])) retKeys.push(km[1]);
      }
    }
    return {
      unit_id: sp.id,
      preview: raw.slice(0, 220),
      ...(retKeys.length ? { return_keys: retKeys } : {}),
    };
  };

  const resolveProviderUnit = (provIdx, provLocal, modSpan = null) => {
    const spansObj = Array.isArray(unitSpansByFile) ? unitSpansByFile[provIdx] : null;
    if (!spansObj || !provLocal) return null;
    const all = Object.values(spansObj).filter((sp) => sp && sp.name === provLocal);
    if (!all.length) return null;
    if (modSpan && Number.isInteger(modSpan.start) && Number.isInteger(modSpan.end)) {
      const inMod = all.find((sp) => sp.start >= modSpan.start && sp.end <= modSpan.end);
      if (inMod) return inMod;
    }
    const topScoped = all.find((sp) => String(sp.scope || '').endsWith('::0'));
    return topScoped || all[0];
  };

  const extractWebpackModTable = (objExpr, fileIdx) => {
    if (!t.isObjectExpression(objExpr)) return;
    for (const prop of objExpr.properties || []) {
      let modId = null;
      let fnNode = null;
      if (t.isObjectMethod(prop)) {
        modId = t.isNumericLiteral(prop.key) ? String(prop.key.value)
          : t.isStringLiteral(prop.key) ? prop.key.value
          : t.isIdentifier(prop.key) && !prop.computed ? prop.key.name : null;
        fnNode = prop;
      } else if (t.isObjectProperty(prop) && (t.isFunctionExpression(prop.value) || t.isArrowFunctionExpression(prop.value))) {
        modId = t.isNumericLiteral(prop.key) ? String(prop.key.value)
          : t.isStringLiteral(prop.key) ? prop.key.value
          : t.isIdentifier(prop.key) && !prop.computed ? prop.key.name : null;
        fnNode = prop.value;
      }
      if (!modId || !fnNode || !fnNode.body) continue;
      const reqParam = t.isIdentifier(fnNode.params?.[2]) ? fnNode.params[2].name : null;
      const expParam = t.isIdentifier(fnNode.params?.[1]) ? fnNode.params[1].name : null;
      const modExports = new Map();
      // Walk statements inside this module factory to find `o.d(t, { a: () => fn })` and `var c = o(1)`.
      const walkBody = (node) => {
        if (!node || typeof node !== 'object') return;
        if (t.isCallExpression(node)) {
          const c = node.callee;
          if (reqParam && t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.object, { name: reqParam })
              && t.isIdentifier(c.property, { name: 'd' }) && node.arguments.length >= 2
              && (!expParam || t.isIdentifier(node.arguments[0], { name: expParam }))
              && t.isObjectExpression(node.arguments[1])) {
            for (const ep of node.arguments[1].properties || []) {
              if (!t.isObjectProperty(ep)) continue;
              const ek = t.isIdentifier(ep.key) && !ep.computed ? ep.key.name : t.isStringLiteral(ep.key) ? ep.key.value : null;
              let targetLocal = null;
              if (t.isArrowFunctionExpression(ep.value) && t.isIdentifier(ep.value.body)) targetLocal = ep.value.body.name;
              else if ((t.isArrowFunctionExpression(ep.value) || t.isFunctionExpression(ep.value)) && t.isBlockStatement(ep.value.body)) {
                const ret = ep.value.body.body.find((s) => t.isReturnStatement(s));
                if (ret && t.isIdentifier(ret.argument)) targetLocal = ret.argument.name;
              }
              if (ek && targetLocal) modExports.set(ek, targetLocal);
            }
          }
        }
        if (t.isVariableDeclarator(node) && t.isIdentifier(node.id) && t.isCallExpression(node.init)
            && reqParam && t.isIdentifier(node.init.callee, { name: reqParam }) && node.init.arguments.length === 1) {
          const arg0 = node.init.arguments[0];
          const reqId = t.isNumericLiteral(arg0) ? String(arg0.value) : t.isStringLiteral(arg0) ? arg0.value : null;
          if (reqId) webpackRequiresByFile[fileIdx].push({ modId: reqId, localVar: node.id.name });
        }
        for (const k of Object.keys(node)) {
          if (k === 'loc' || k === 'start' || k === 'end') continue;
          const v = node[k];
          if (Array.isArray(v)) { for (const el of v) walkBody(el); }
          else if (v && typeof v === 'object' && v.type) walkBody(v);
        }
      };
      walkBody(fnNode.body);
      if (!webpackModExports.has(modId)) {
        webpackModExports.set(modId, {
          fileIdx,
          modStart: fnNode.start ?? null,
          modEnd: fnNode.end ?? null,
          exports: modExports,
        });
      }
    }
  };

  for (let i = 0; i < files.length; i++) {
    const code = String(files[i]?.code || '');
    const isEditable = files[i]?.editable !== false;
    if (isEditable) editableIndices.push(i);
    const g = scriptGlobals(code);
    globalsByFile.push({ declared: g.declared || [], free: g.free || [] });
    const ast = parse(code);
    if (!ast) continue;
    traverse(ast, {
      ImportDeclaration(p) {
        const spec = p.node.source?.value || '';
        const target = resolveModuleTarget(spec, paths[i], paths);
        for (const s of p.node.specifiers || []) {
          const imported = t.isImportDefaultSpecifier(s) ? 'default'
            : t.isImportNamespaceSpecifier(s) ? '*'
            : (t.isIdentifier(s.imported) ? s.imported.name : String(s.imported?.value || ''));
          importsByFile[i].push({
            specifier: spec,
            target_file: target,
            imported,
            local: s.local?.name || '',
          });
        }
      },
      ExportNamedDeclaration(p) {
        if (p.node.declaration) {
          const decl = p.node.declaration;
          if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) {
            if (decl.id?.name) exportsByFile[i].push({ exported: decl.id.name, local: decl.id.name });
          } else if (t.isVariableDeclaration(decl)) {
            for (const d of decl.declarations || []) {
              if (t.isIdentifier(d.id)) exportsByFile[i].push({ exported: d.id.name, local: d.id.name });
            }
          }
        }
        for (const s of p.node.specifiers || []) {
          if (t.isExportSpecifier(s)) {
            exportsByFile[i].push({
              exported: t.isIdentifier(s.exported) ? s.exported.name : String(s.exported?.value || ''),
              local: s.local?.name || '',
            });
          }
        }
      },
      ExportDefaultDeclaration(p) {
        const d = p.node.declaration;
        const local = t.isIdentifier(d) ? d.name : (d?.id?.name || 'default');
        exportsByFile[i].push({ exported: 'default', local });
      },
      VariableDeclarator(p) {
        // Inline Webpack module table: `var e = { 564(e,t,o){...} }`
        if (t.isObjectExpression(p.node.init) && p.node.init.properties.length > 0) {
          const hasWpMod = p.node.init.properties.some((pr) =>
            (t.isObjectMethod(pr) && (t.isNumericLiteral(pr.key) || t.isStringLiteral(pr.key)) && pr.params.length >= 2)
            || (t.isObjectProperty(pr) && (t.isNumericLiteral(pr.key) || t.isStringLiteral(pr.key))
              && (t.isFunctionExpression(pr.value) || t.isArrowFunctionExpression(pr.value)) && pr.value.params.length >= 2)
          );
          if (hasWpMod) extractWebpackModTable(p.node.init, i);
        }
      },
      CallExpression(p) {
        const callee = p.node.callee;
        // Webpack 5 async chunk push: `(self.webpackChunk...).push([[chunkId], { modId(e,t,o){...} }])`
        if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'push' })
            && p.node.arguments.length >= 1 && t.isArrayExpression(p.node.arguments[0])) {
          const arrEl = p.node.arguments[0].elements || [];
          if (arrEl.length >= 2 && t.isArrayExpression(arrEl[0]) && t.isObjectExpression(arrEl[1])) {
            extractWebpackModTable(arrEl[1], i);
          }
        }
        let sym = null;
        if (t.isIdentifier(callee)) sym = callee.name;
        else if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.object) && t.isIdentifier(callee.property)) {
          sym = `${callee.object.name}.${callee.property.name}`;
        }
        if (!sym || p.node.start == null || p.node.end == null) return;
        const snip = code.slice(Math.max(0, p.node.start - 20), Math.min(code.length, p.node.end + 20)).replace(/\s+/g, ' ').trim().slice(0, 120);
        const m = callSitesByFile[i];
        if (!m.has(sym)) m.set(sym, []);
        const arr = m.get(sym);
        if (arr.length < 4 && !arr.includes(snip)) arr.push(snip);
      },
    });
  }

  const htmlInlineRefs = extractHtmlInlineHandlerRefs(html);
  const readonlyGlobals = new Set(htmlInlineRefs);
  for (let i = 0; i < files.length; i++) {
    if (files[i]?.editable !== false) continue;
    for (const n of globalsByFile[i].declared) readonlyGlobals.add(n);
    for (const n of globalsByFile[i].free) readonlyGlobals.add(n);
  }

  // Classify top-level symbols across editable scripts.
  const declFilesOf = new Map();
  const refFilesOf = new Map();
  for (const i of editableIndices) {
    for (const n of globalsByFile[i].declared) {
      if (!declFilesOf.has(n)) declFilesOf.set(n, new Set());
      declFilesOf.get(n).add(i);
    }
    for (const n of globalsByFile[i].free) {
      if (!refFilesOf.has(n)) refFilesOf.set(n, new Set());
      refFilesOf.get(n).add(i);
    }
  }

  const sharedEditableGlobals = [];
  const crossFileCallers = files.map(() => ({})); // fileIdx -> { localSym: [{ from_file, snippet }] }
  const providerConsumers = new Map(); // providerIdx -> Set<consumerIdx>
  const consumerProviders = new Map(); // consumerIdx -> Set<providerIdx>
  const addEdge = (consumer, provider) => {
    if (consumer === provider || consumer < 0 || provider < 0) return;
    if (files[consumer]?.editable === false || files[provider]?.editable === false) return;
    if (!providerConsumers.has(provider)) providerConsumers.set(provider, new Set());
    providerConsumers.get(provider).add(consumer);
    if (!consumerProviders.has(consumer)) consumerProviders.set(consumer, new Set());
    consumerProviders.get(consumer).add(provider);
  };

  for (const [name, decls] of declFilesOf.entries()) {
    const refs = refFilesOf.get(name) || new Set();
    const otherRefs = [...refs].filter((fi) => !decls.has(fi));
    const multiDecl = decls.size > 1;
    if (!otherRefs.length && !multiDecl) continue;
    if (readonlyGlobals.has(name) || BUILTIN_GLOBALS.has(name)) continue;
    const callSites = [];
    for (const fi of otherRefs) {
      for (const declFi of decls) addEdge(fi, declFi);
      for (const snip of callSitesByFile[fi].get(name) || []) {
        callSites.push({ file: fi, path: paths[fi], snippet: snip });
      }
      for (const declFi of decls) {
        if (!crossFileCallers[declFi][name]) crossFileCallers[declFi][name] = [];
        for (const snip of callSitesByFile[fi].get(name) || []) {
          if (crossFileCallers[declFi][name].length < 6) {
            crossFileCallers[declFi][name].push({ from_file: paths[fi], snippet: snip });
          }
        }
      }
    }
    sharedEditableGlobals.push({
      name,
      declaring_files: [...decls].sort((a, b) => a - b),
      referencing_files: [...refs].sort((a, b) => a - b),
      call_sites: callSites.slice(0, 8),
    });
  }

  // ES module import edges + cross-file caller snippets for exported bindings.
  const esLinks = [];
  const crossFileCallersByUid = files.map(() => ({})); // fileIdx -> { providerUnitId: [{ from_file, imported_as, snippet }] }
  const providerPreviewsByFile = files.map(() => ({})); // consumerFileIdx -> { consumerSym: { provider_file, provider_path, ... } }
  for (const consumerIdx of editableIndices) {
    for (const imp of importsByFile[consumerIdx]) {
      const provIdx = imp.target_file;
      if (provIdx < 0 || provIdx === consumerIdx) continue;
      addEdge(consumerIdx, provIdx);
      const matchExp = exportsByFile[provIdx].find((e) => e.exported === imp.imported);
      const provLocal = matchExp?.local || imp.imported;
      const provSpan = resolveProviderUnit(provIdx, provLocal, null);
      const provUid = provSpan?.id || null;
      const provPrev = summarizeUnitPreview(provSpan);
      esLinks.push({
        consumer_file: consumerIdx,
        provider_file: provIdx,
        consumer_local: imp.local,
        exported: imp.imported,
        provider_local: provLocal,
        ...(provUid ? { provider_unit_id: provUid } : {}),
        ...(provPrev ? { provider_preview: provPrev } : {}),
      });
      if (imp.local && provPrev) {
        providerPreviewsByFile[consumerIdx][imp.local] = {
          provider_file: provIdx,
          provider_path: paths[provIdx],
          exported: imp.imported,
          provider_local: provLocal,
          ...provPrev,
        };
      }
      if (provLocal && imp.local) {
        const snips = callSitesByFile[consumerIdx].get(imp.local) || [];
        if (snips.length) {
          if (!crossFileCallers[provIdx][provLocal]) crossFileCallers[provIdx][provLocal] = [];
          if (provUid && !crossFileCallersByUid[provIdx][provUid]) crossFileCallersByUid[provIdx][provUid] = [];
          for (const snip of snips) {
            const entry = { from_file: paths[consumerIdx], imported_as: imp.local, snippet: snip };
            if (crossFileCallers[provIdx][provLocal].length < 6) crossFileCallers[provIdx][provLocal].push(entry);
            if (provUid && crossFileCallersByUid[provIdx][provUid].length < 6) crossFileCallersByUid[provIdx][provUid].push(entry);
          }
        }
      }
    }
  }

  // Cross-chunk Webpack 5 async chunk links (`var c = o(1)` -> `webpackChunk.push([[80], { 1(...) { o.d(t, { a: () => fn }) } }])`).
  for (const consumerIdx of editableIndices) {
    for (const req of webpackRequiresByFile[consumerIdx]) {
      const prov = webpackModExports.get(req.modId);
      if (!prov || prov.fileIdx === consumerIdx) continue;
      const provIdx = prov.fileIdx;
      addEdge(consumerIdx, provIdx);
      const modSpan = Number.isInteger(prov.modStart) && Number.isInteger(prov.modEnd)
        ? { start: prov.modStart, end: prov.modEnd }
        : null;
      const modExportPreviews = {};
      for (const [expKey, provLocal] of prov.exports.entries()) {
        const callSym = `${req.localVar}.${expKey}`;
        const provSpan = resolveProviderUnit(provIdx, provLocal, modSpan);
        const provUid = provSpan?.id || null;
        const provPrev = summarizeUnitPreview(provSpan);
        esLinks.push({
          consumer_file: consumerIdx,
          provider_file: provIdx,
          consumer_var: req.localVar,
          consumer_local: callSym,
          exported: expKey,
          provider_local: provLocal,
          webpack_mod_id: req.modId,
          ...(provUid ? { provider_unit_id: provUid } : {}),
          ...(modSpan ? { provider_mod_span: modSpan } : {}),
          ...(provPrev ? { provider_preview: provPrev } : {}),
        });
        if (provPrev) {
          providerPreviewsByFile[consumerIdx][callSym] = {
            provider_file: provIdx,
            provider_path: paths[provIdx],
            webpack_mod_id: req.modId,
            exported: expKey,
            provider_local: provLocal,
            ...provPrev,
          };
          modExportPreviews[expKey] = provPrev.return_keys?.length
            ? { return_keys: provPrev.return_keys, preview: provPrev.preview.slice(0, 140) }
            : provPrev.preview.slice(0, 140);
        }
        const snips = callSitesByFile[consumerIdx].get(callSym) || [];
        if (snips.length) {
          if (!crossFileCallers[provIdx][provLocal]) crossFileCallers[provIdx][provLocal] = [];
          if (provUid && !crossFileCallersByUid[provIdx][provUid]) crossFileCallersByUid[provIdx][provUid] = [];
          for (const snip of snips) {
            const entry = { from_file: paths[consumerIdx], imported_as: callSym, snippet: snip };
            if (crossFileCallers[provIdx][provLocal].length < 6) crossFileCallers[provIdx][provLocal].push(entry);
            if (provUid && crossFileCallersByUid[provIdx][provUid].length < 6) crossFileCallersByUid[provIdx][provUid].push(entry);
          }
        }
      }
      if (req.localVar && Object.keys(modExportPreviews).length) {
        providerPreviewsByFile[consumerIdx][req.localVar] = {
          provider_file: provIdx,
          provider_path: paths[provIdx],
          webpack_mod_id: req.modId,
          kind: 'webpack_module_namespace',
          exports: modExportPreviews,
        };
      }
    }
  }

  // Build consumer-first waves: files that NO other editable file depends on go first (UI entries),
  // then their imported/referenced providers, breaking cycles deterministically.
  const remaining = new Set(editableIndices);
  const fileWaves = [];
  while (remaining.size) {
    const wave = [...remaining].filter((fi) => {
      const consumers = providerConsumers.get(fi);
      if (!consumers) return true;
      for (const c of consumers) if (remaining.has(c)) return false;
      return true;
    });
    if (!wave.length) {
      // Break cycle by taking all remaining files together.
      fileWaves.push([...remaining].sort((a, b) => a - b));
      break;
    }
    wave.sort((a, b) => a - b);
    fileWaves.push(wave);
    for (const fi of wave) remaining.delete(fi);
  }

  return {
    readonly_globals: [...readonlyGlobals].sort(),
    shared_editable_globals: sharedEditableGlobals,
    es_links: esLinks,
    cross_file_callers: crossFileCallers,
    cross_file_callers_by_uid: crossFileCallersByUid,
    provider_previews_by_file: providerPreviewsByFile,
    file_waves: fileWaves,
    script_globals_by_file: globalsByFile,
  };
}

/**
 * Jointly rename shared classic-script globals across ALL editable files atomically.
 * Each `{ from, to }` renames top-level declarations in declaring files AND all unbound free
 * references in consumer files, validating scope-safety and parse/equivalence in every file.
 */
export function applyAppGlobalRenames(files = [], globalRenames = {}, { reserved = new Set() } = {}) {
  const codes = files.map((f) => String(f?.code || ''));
  const maps = files.map(() => (o) => o);
  const composeShift = (prevMap, nextMap) => (o) => nextMap(prevMap(o));
  const applied = {};
  const skipped = {};

  const entries = Object.entries(globalRenames || {}).filter(([from, to]) => from && to && from !== to);
  if (!entries.length) return { codes, maps, applied, skipped };

  // Precompute all existing top-level/global names across all files (including read-only ones)
  // so no joint global rename ever collides with another top-level symbol anywhere on the page.
  const pageTaken = new Set(reserved);
  for (const b of BUILTIN_GLOBALS) pageTaken.add(b);
  for (let i = 0; i < files.length; i++) {
    const g = scriptGlobals(codes[i]);
    for (const n of g.declared || []) pageTaken.add(n);
    for (const n of g.free || []) pageTaken.add(n);
  }

  for (const [from, to] of entries) {
    if (!isUsableName(to) || pageTaken.has(to)) {
      skipped[from] = { wanted: to, reason: !isUsableName(to) ? 'invalid_name' : 'page_collision' };
      continue;
    }
    const nextCodes = [...codes];
    const fileStepMaps = files.map(() => null);
    let okAll = true;
    let failReason = '';

    for (let i = 0; i < files.length; i++) {
      if (files[i]?.editable === false) continue;
      const code = codes[i];
      const ast = parse(code);
      if (!ast) { okAll = false; failReason = 'parse_failed'; break; }

      const edits = [];
      const seenStarts = new Set();
      let blocked = false;
      let hasTopDecl = false;
      const addEdit = (node, text) => {
        if (!node || node.start == null || node.end == null || seenStarts.has(node.start)) return;
        seenStarts.add(node.start);
        edits.push({ start: node.start, end: node.end, text });
      };

      traverse(ast, {
        Program(p) {
          const b = p.scope.getOwnBinding(from);
          if (b) {
            hasTopDecl = true;
            const declParent = b.path.parentPath;
            if (declParent?.isExportNamedDeclaration() || declParent?.parentPath?.isExportNamedDeclaration() || declParent?.isExportDefaultDeclaration()) {
              blocked = true;
              return;
            }
            if (p.scope.hasOwnBinding(to) || p.scope.hasGlobal(to)) { blocked = true; return; }
            const refs = [...b.referencePaths, ...b.constantViolations];
            for (const ref of refs) {
              for (let sc = ref.scope; sc && sc !== p.scope; sc = sc.parent) {
                if (sc.hasOwnBinding(to)) { blocked = true; return; }
              }
            }
            addEdit(b.identifier, to);
            for (const ref of refs) {
              if (ref.isIdentifier() || ref.isJSXIdentifier()) {
                const parent = ref.parent;
                const shorthand = (t.isObjectProperty(parent) && parent.shorthand && parent.value === ref.node)
                  || (t.isObjectProperty(ref.parentPath?.parent) && ref.parentPath.parent.shorthand && t.isAssignmentPattern(parent) && parent.left === ref.node);
                addEdit(ref.node, shorthand ? `${from}: ${to}` : to);
              } else {
                const found = ref.getBindingIdentifiers(true)[from];
                for (const id of [].concat(found || [])) addEdit(id, to);
              }
            }
          }
          // Also rename unbound free references to `from` in consumer files.
          p.traverse({
            'Identifier|JSXIdentifier'(ip) {
              if (blocked) return;
              if (ip.node.name !== from) return;
              if (!ip.isReferencedIdentifier() && !(ip.parentPath?.isAssignmentExpression() && ip.parentPath.node.left === ip.node) && !(ip.parentPath?.isUpdateExpression() && ip.parentPath.node.argument === ip.node)) return;
              if (ip.scope.getBinding(from)) return;
              if (ip.scope.getBinding(to)) { blocked = true; return; }
              const parent = ip.parent;
              const shorthand = (t.isObjectProperty(parent) && parent.shorthand && parent.value === ip.node)
                || (t.isObjectProperty(ip.parentPath?.parent) && ip.parentPath.parent.shorthand && t.isAssignmentPattern(parent) && parent.left === ip.node);
              addEdit(ip.node, shorthand ? `${from}: ${to}` : to);
            },
          });
        },
      });

      if (blocked) { okAll = false; failReason = 'scope_collision'; break; }
      if (!edits.length) continue;

      const patched = applyEdits(code, edits);
      if (!parse(patched.code)) { okAll = false; failReason = 'unparseable_after_rename'; break; }
      const eq = hasTopDecl
        ? checkWholeFile(code, patched.code)
        : checkWholeFile(`var ${from};\n${code}`, `var ${to};\n${patched.code}`);
      if (!eq.ok) { okAll = false; failReason = eq.error || 'equivalence_failed'; break; }
      nextCodes[i] = patched.code;
      fileStepMaps[i] = patched.map;
    }

    if (!okAll) {
      skipped[from] = { wanted: to, reason: failReason || 'rejected' };
      continue;
    }
    for (let i = 0; i < files.length; i++) {
      if (fileStepMaps[i]) {
        codes[i] = nextCodes[i];
        maps[i] = composeShift(maps[i], fileStepMaps[i]);
      }
    }
    pageTaken.add(to);
    applied[from] = to;
  }

  return { codes, maps, applied, skipped };
}
