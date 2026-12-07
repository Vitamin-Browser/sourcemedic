// Code compiled from strings (`eval`, `Function`, string timers): which texts it can be, and what
// those texts can reach of this file.
//
// `possibleTexts` evaluates an expression to the finite set of strings it may hold, following
// constant bindings, the arguments of functions only ever called directly, concatenation,
// templates, conditionals and `[...].join(sep)`. It returns null when the set is unknown or too
// large.
//
// `compiledReach` parses each text the way the engine would compile it and reports the names it
// can resolve outside itself: its free identifiers, the names its `var`/function declarations add
// to the caller's scope (a sloppy direct eval), the properties it reads on the global object, and
// whether it uses `this`/`arguments` of its caller. An unparseable text throws when compiled, so
// it reaches nothing. `names: null` means anything visible may be reached.
import { parse } from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';

const traverse = traverseMod.default || traverseMod;

const MAX_TEXTS = 32;
const MAX_LENGTH = 200_000;
// Names under which code finds the global object.
export const GLOBAL_OBJECT_NAMES = new Set(['window', 'self', 'globalThis', 'global', 'frames', 'top', 'parent']);

const product = (a, b) => {
  if (!a || !b || a.length * b.length > MAX_TEXTS) return null;
  const out = new Set();
  for (const x of a) for (const y of b) { const s = x + y; if (s.length > MAX_LENGTH) return null; out.add(s); }
  return [...out];
};
const union = (...sets) => {
  if (sets.some((s) => !s)) return null;
  const out = new Set(sets.flat());
  return out.size > MAX_TEXTS ? null : [...out];
};

/** The strings `path` may evaluate to, or null when unknown. */
export function possibleTexts(path, seen = new Set()) {
  const n = path?.node;
  if (!n) return null;
  if (t.isStringLiteral(n)) return [n.value];
  if (t.isNumericLiteral(n) || t.isBooleanLiteral(n)) return [String(n.value)];
  if (t.isNullLiteral(n)) return ['null'];
  if (t.isTemplateLiteral(n)) {
    let acc = [n.quasis[0].value.cooked ?? ''];
    path.get('expressions').forEach((e, i) => {
      acc = product(product(acc, possibleTexts(e, seen)), [n.quasis[i + 1].value.cooked ?? '']);
    });
    return acc;
  }
  if (t.isParenthesizedExpression(n)) return possibleTexts(path.get('expression'), seen);
  if (t.isSequenceExpression(n)) { const all = path.get('expressions'); return possibleTexts(all[all.length - 1], seen); }
  if (t.isBinaryExpression(n, { operator: '+' })) return product(possibleTexts(path.get('left'), seen), possibleTexts(path.get('right'), seen));
  if (t.isConditionalExpression(n)) return union(possibleTexts(path.get('consequent'), seen), possibleTexts(path.get('alternate'), seen));
  if (t.isLogicalExpression(n)) return union(possibleTexts(path.get('left'), seen), possibleTexts(path.get('right'), seen));
  if (t.isCallExpression(n)) {
    const callee = path.get('callee');
    const args = path.get('arguments');
    if (callee.isIdentifier({ name: 'String' }) && !path.scope.getBinding('String') && args.length === 1) return possibleTexts(args[0], seen);
    if (callee.isMemberExpression() && !callee.node.computed && t.isIdentifier(callee.node.property)) {
      const m = callee.node.property.name;
      const obj = callee.get('object');
      if (m === 'join' && obj.isArrayExpression() && args.length <= 1) {
        const sep = args.length ? possibleTexts(args[0], seen) : [','];
        if (!sep || sep.length !== 1) return null;
        let acc = [''];
        obj.get('elements').forEach((el, i) => {
          if (!el.node || el.isSpreadElement()) { acc = null; return; }
          acc = product(product(acc, i ? sep : ['']), possibleTexts(el, seen));
        });
        return acc;
      }
      if (m === 'concat') return args.reduce((acc, a) => product(acc, possibleTexts(a, seen)), possibleTexts(obj, seen));
      if (m === 'toString' && !args.length) return possibleTexts(obj, seen);
    }
    return null;
  }
  if (t.isIdentifier(n)) {
    const b = path.scope.getBinding(n.name);
    if (!b) return n.name === 'undefined' ? ['undefined'] : null;
    if (seen.has(b)) return null;
    seen.add(b);
    try { return bindingTexts(b, seen); } finally { seen.delete(b); }
  }
  return null;
}

// Every value a binding is given: its initializer, plain assignments, and for a parameter of a
// function only ever called directly, the argument at each call.
function bindingTexts(b, seen) {
  const sources = [];
  if (b.kind === 'param') {
    const fn = b.path.parentPath?.isFunction() ? b.path.parentPath : b.path.findParent((p) => p.isFunction());
    const index = fn?.node.params.indexOf(b.path.node);
    if (!fn || index < 0 || !t.isIdentifier(b.path.node)) return null;
    const calls = directCalls(fn);
    if (!calls) return null;
    for (const call of calls) {
      const args = call.get('arguments');
      if (args.slice(0, index + 1).some((a) => a.isSpreadElement())) return null;
      sources.push(args[index] ? possibleTexts(args[index], seen) : ['undefined']);
    }
  } else if (b.path.isVariableDeclarator()) {
    if (!t.isIdentifier(b.path.node.id)) return null;
    if (b.path.node.init) sources.push(possibleTexts(b.path.get('init'), seen));
    else sources.push(['undefined']);
  } else return null;
  for (const v of b.constantViolations) {
    if (v.isAssignmentExpression({ operator: '=' }) && t.isIdentifier(v.node.left, { name: b.identifier.name })) sources.push(possibleTexts(v.get('right'), seen));
    else if (v.isVariableDeclarator() && v.node.init) sources.push(possibleTexts(v.get('init'), seen));
    else if (v.isVariableDeclarator()) continue;
    else return null;
  }
  return union(...sources);
}

// The calls of a function that is only ever called directly by name (never passed, stored or
// exported), or null.
function directCalls(fn) {
  let name = null;
  let scope = null;
  if (fn.isFunctionDeclaration() && fn.node.id) { name = fn.node.id.name; scope = fn.parentPath.scope; }
  else if (fn.parentPath.isVariableDeclarator() && t.isIdentifier(fn.parentPath.node.id)) { name = fn.parentPath.node.id.name; scope = fn.parentPath.scope; }
  if (!name) return null;
  const b = scope.getBinding(name);
  if (!b || !b.constant) return null;
  // (A script's top-level function is also a global; other scripts calling it by name is outside
  // the file, which renaming already assumes does not happen.)
  const calls = [];
  for (const ref of b.referencePaths) {
    if (ref.parentPath.isCallExpression() && ref.parent.callee === ref.node) calls.push(ref.parentPath);
    else return null;
  }
  // Never called here: whoever calls it is outside the file.
  return calls.length ? calls : null;
}

/** Texts of a whole argument list (`Function(a, b, body)`), as `[args]` variants, or null. */
export function possibleArgumentTexts(argPaths) {
  let variants = [[]];
  for (const a of argPaths) {
    if (a.isSpreadElement()) return null;
    const texts = possibleTexts(a);
    if (!texts) return null;
    const next = [];
    for (const v of variants) for (const s of texts) next.push([...v, s]);
    if (next.length > MAX_TEXTS) return null;
    variants = next;
  }
  return variants;
}

/**
 * What compiled code can reach outside itself.
 * `kind`: 'function' (variants are `Function` argument lists), 'script' (global code: indirect
 * eval, string timers) or 'eval' (a direct eval: it runs in its caller's scope).
 * Returns `{names: Set|null, globalNames: Set|null, usesThis, usesArguments}`. `names` are the
 * identifiers it may resolve in the enclosing scopes (null: all of them); `globalNames` the
 * properties it may read or write on the global object (null: all of them).
 */
export function compiledReach(variants, kind) {
  if (!variants) return { names: null, globalNames: null, usesThis: true, usesArguments: true };
  const names = new Set();
  const globalNames = new Set();
  let allNames = false;
  let allGlobals = false;
  let usesThis = false;
  let usesArguments = false;
  for (const v of variants) {
    let source;
    if (kind === 'function') {
      const body = v.length ? v[v.length - 1] : '';
      source = `(function anonymous(${v.slice(0, -1).join(',')}\n) {\n${body}\n})`;
    } else source = Array.isArray(v) ? v[0] ?? '' : v;
    let ast;
    try {
      ast = parse(source, { sourceType: 'script', allowReturnOutsideFunction: false, errorRecovery: false });
    } catch { continue; } // A SyntaxError: the compiled code never runs.
    traverse(ast, {
      // Nested compiled code, or `with`: resolution inside it is no longer static.
      WithStatement() { allNames = true; allGlobals = true; },
      CallExpression(p) {
        const c = p.node.callee;
        if ((t.isIdentifier(c, { name: 'eval' }) || t.isIdentifier(c, { name: 'Function' })) && !p.scope.getBinding(c.name)) { allNames = true; allGlobals = true; }
      },
      NewExpression(p) { if (t.isIdentifier(p.node.callee, { name: 'Function' }) && !p.scope.getBinding('Function')) { allNames = true; allGlobals = true; } },
      ThisExpression(p) {
        const host = p.findParent((q) => q.isFunction() && !q.isArrowFunctionExpression());
        // Top-level code of a script or eval, or the body of a `Function`: the caller's (or the
        // global) `this`.
        const outer = kind === 'function' ? host && !host.parentPath.findParent((q) => q.isFunction()) : !host;
        if (!outer) return;
        if (kind === 'eval') usesThis = true;
        else globalAccess(p);
      },
      Identifier(p) {
        if (!p.isReferencedIdentifier() && !(p.parentPath.isAssignmentExpression({ left: p.node }) || p.parentPath.isUpdateExpression())) return;
        const name = p.node.name;
        if (p.scope.getBinding(name)) return;
        if (name === 'arguments') { if (kind === 'eval' && !nonArrowFunctionAbove(p)) usesArguments = true; if (nonArrowFunctionAbove(p) || kind === 'eval') return; }
        names.add(name);
        if (GLOBAL_OBJECT_NAMES.has(name)) globalAccess(p);
      },
      Program(p) {
        // A sloppy direct eval's `var` and function declarations land in the caller's scope.
        if (kind !== 'eval') return;
        for (const [name, b] of Object.entries(p.scope.bindings)) if (b.kind === 'var' || b.kind === 'hoisted') names.add(name);
      },
    });
    function globalAccess(p) {
      const parent = p.parentPath;
      if ((parent.isMemberExpression() || parent.isOptionalMemberExpression()) && parent.node.object === p.node) {
        if (!parent.node.computed && t.isIdentifier(parent.node.property)) globalNames.add(parent.node.property.name);
        else if (t.isStringLiteral(parent.node.property)) globalNames.add(parent.node.property.value);
        else allGlobals = true;
        return;
      }
      // `return this`, `typeof window`: handing the global object over is not a lookup by name.
      if (parent.isReturnStatement() || parent.isUnaryExpression({ operator: 'typeof' })
          || (parent.isBinaryExpression() && ['===', '!==', '==', '!='].includes(parent.node.operator))) return;
      allGlobals = true;
    }
  }
  return {
    names: allNames ? null : names,
    globalNames: allGlobals || allNames ? null : globalNames,
    usesThis: usesThis || allNames,
    usesArguments: usesArguments || allNames,
  };
}

const nonArrowFunctionAbove = (p) => Boolean(p.findParent((q) => q.isFunction() && !q.isArrowFunctionExpression()));
