// Scope analysis primitives, shared by extraction and application so both agree on scope keys.
import * as t from '@babel/types';
import { traverse } from './parse.js';

/**
 * Deterministic DFS scope numbering (`s0` = program): extraction, pre-naming and application
 * must all agree on these ids, because manifests are keyed `s<N>:<name>`.
 */
export function indexScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  traverse(ast, { enter: scopeIndexer(scopeToId, idToScope) });
  return { scopeToId, idToScope };
}

function scopeIndexer(scopeToId, idToScope) {
  return (path) => {
    const scope = path.scope;
    if (!scope || scopeToId.has(scope)) return;
    const id = `s${scopeToId.size}`;
    scopeToId.set(scope, id);
    idToScope.set(id, scope);
  };
}

/**
 * Scopes whose subtree holds a direct `eval(...)` or a `with` statement. Names inside them can be
 * reached by text or by dynamic scope, so none of them may be renamed.
 */
export function findEvalScopes(ast) {
  const unsafe = new Set();
  traverse(ast, evalScopeVisitor(unsafe));
  return unsafe;
}

function evalScopeVisitor(unsafe) {
  const mark = (scope) => {
    for (let s = scope; s && !unsafe.has(s); s = s.parent) unsafe.add(s);
  };
  return {
    WithStatement(p) { mark(p.scope); },
    CallExpression(p) { if (t.isIdentifier(p.node.callee, { name: 'eval' })) mark(p.scope); },
  };
}

/**
 * Exact per-scope subtree free (unbound) identifier map. Babel's `scope.globals` is only populated
 * on the program scope, so every unbound read/write/update is propagated up `scope.parent`: that
 * gives collision detection for every lexical scope without over-blocking sibling scopes.
 */
export function collectFreeGlobalsByScope(ast) {
  const freeByScope = new Map();
  traverse(ast, freeGlobalsVisitor(freeByScope));
  return freeByScope;
}

function freeGlobalsVisitor(freeByScope) {
  const addFree = (scope, name) => {
    for (let cur = scope; cur; cur = cur.parent) {
      let s = freeByScope.get(cur);
      if (!s) freeByScope.set(cur, (s = new Set()));
      // Every name is added along the whole chain, so an ancestor that has it already means all do.
      else if (s.has(name)) return;
      s.add(name);
    }
  };
  const walkLhs = (lhs, scope) => {
    if (!lhs) return;
    if (t.isIdentifier(lhs)) {
      if (!scope.hasBinding(lhs.name)) addFree(scope, lhs.name);
    } else if (t.isArrayPattern(lhs)) {
      lhs.elements.forEach((el) => walkLhs(el, scope));
    } else if (t.isObjectPattern(lhs)) {
      lhs.properties.forEach((pr) => walkLhs(t.isObjectProperty(pr) ? pr.value : pr.argument, scope));
    } else if (t.isAssignmentPattern(lhs)) {
      walkLhs(lhs.left, scope);
    } else if (t.isRestElement(lhs)) {
      walkLhs(lhs.argument, scope);
    }
  };
  return {
    ReferencedIdentifier(p) {
      if (!p.scope.hasBinding(p.node.name)) addFree(p.scope, p.node.name);
    },
    AssignmentExpression(p) { walkLhs(p.node.left, p.scope); },
    UpdateExpression(p) {
      if (t.isIdentifier(p.node.argument) && !p.scope.hasBinding(p.node.argument.name)) {
        addFree(p.scope, p.node.argument.name);
      }
    },
    ForXStatement(p) {
      if (!t.isVariableDeclaration(p.node.left)) walkLhs(p.node.left, p.scope);
    },
  };
}

/**
 * Bindings that sloppy mode ties to another variable of the same name, although Babel resolves the
 * two apart: renaming either alone changes what the code does.
 * - A function declared in a block is also assigned to a `var` of the enclosing function (Annex B.3.3).
 * - `catch (e) { var e = 1 }` declares a function-level `e` but assigns the caught one.
 */
function aliasVisitor(blockFunctions, aliased) {
  return {
    FunctionDeclaration(p) {
      const { node, parent } = p;
      if (!node.id || node.async || node.generator || p.isInStrictMode()) return;
      if (t.isSwitchCase(parent) || t.isIfStatement(parent) || t.isLabeledStatement(parent)
          || (t.isBlockStatement(parent) && !p.parentPath.parentPath.isFunction())) blockFunctions.push(p);
    },
    VariableDeclaration(p) {
      if (p.node.kind !== 'var') return;
      const names = Object.keys(t.getBindingIdentifiers(p.node));
      for (let s = p.scope; s && !s.path.isFunction() && !s.path.isProgram(); s = s.parent) {
        if (!s.path.isCatchClause()) continue;
        for (const name of names) {
          const caught = s.getOwnBinding(name);
          if (!caught) continue;
          aliased.add(caught);
          const outer = s.parent.getBinding(name);
          if (outer) aliased.add(outer);
        }
      }
    },
  };
}

// The block functions whose name is also used, or declared as a variable, outside their block.
function resolveBlockFunctions(blockFunctions, freeGlobalsByScope, aliased) {
  for (const p of blockFunctions) {
    const { name } = p.node.id;
    const inner = p.parentPath.scope.getOwnBinding(name);
    const home = p.parentPath.scope.getFunctionParent() || p.parentPath.scope.getProgramParent();
    if (!inner || inner.scope === home) continue;
    const outer = inner.scope.parent.getBinding(name);
    const shared = outer && outer.scope === home && outer.kind !== 'param';
    if (shared) aliased.add(outer);
    if (shared || (!outer && freeGlobalsByScope.get(home)?.has(name))) aliased.add(inner);
  }
}

/** `indexScopes`, `findEvalScopes` and `collectFreeGlobalsByScope` in one traversal, plus `aliased`. */
export function analyzeScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  const evalScopes = new Set();
  const freeGlobalsByScope = new Map();
  const blockFunctions = [];
  const aliased = new Set();
  // The visitors handle disjoint node types, so merging them keeps each one's visiting order.
  traverse(ast, {
    enter: scopeIndexer(scopeToId, idToScope),
    ...evalScopeVisitor(evalScopes),
    ...freeGlobalsVisitor(freeGlobalsByScope),
    ...aliasVisitor(blockFunctions, aliased),
  });
  resolveBlockFunctions(blockFunctions, freeGlobalsByScope, aliased);
  return { aliased, scopeToId, idToScope, evalScopes, freeGlobalsByScope };
}

/** The declaration and first two uses of a binding, collapsed to one line (collision diagnostics). */
export function collectSnippet(code, binding) {
  const parts = [];
  try {
    const declNode = binding.path.node;
    if (declNode && typeof declNode.start === 'number' && typeof declNode.end === 'number') {
      const s = code.slice(declNode.start, Math.min(declNode.end, declNode.start + 95)).replace(/\s+/g, ' ').trim();
      if (s) parts.push(s);
    }
    for (const ref of (binding.referencePaths || []).slice(0, 2)) {
      const parent = ref.parentPath?.node ? ref.parentPath.node : ref.node;
      if (parent && typeof parent.start === 'number' && typeof parent.end === 'number') {
        const rs = code.slice(parent.start, Math.min(parent.end, parent.start + 75)).replace(/\s+/g, ' ').trim();
        if (rs && !parts.includes(rs)) parts.push(rs);
      }
    }
  } catch { /* diagnostics only */ }
  return parts.join(' | ').slice(0, 170);
}
