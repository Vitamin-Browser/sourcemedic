#!/usr/bin/env node
/**
 * Whole-File Closure ADVANCED Shape, Inheritance & Polymorphic Equivalence Analyzer (Web-Deminify v10).
 *
 * Solves polymorphic property mangling (e.g. Google Closure Compiler `ADVANCED_OPTIMIZATIONS`, where
 * unrelated classes `User` and `Order` both get `.a`, `.b`, `.c`, and helper functions accept instances
 * of those classes):
 *   1. Identifies every nominal owner (`class Foo`, constructor `function Foo() { this.a = ... }`,
 *      `Foo.prototype.b = ...`, object literal shapes `obj:cfg`, factory functions returning instances).
 *   2. Tracks inheritance (`class Sub extends Base`, `Sub.prototype = Object.create(Base.prototype)`,
 *      Closure `$jscomp.inherits(Sub, Base)` / `inherits(Sub, Base)`).
 *   3. Propagates receiver shapes inter-procedurally across:
 *        - `new Foo(...)` assignments & variable aliases (`const y = x`)
 *        - function return types (`function makeFoo() { return new Foo(); }`)
 *        - call-site argument passing (`process(user)` -> param 0 of `process` inherits `User`)
 *        - array/collection element flow (`const arr = [new Foo()]; arr.forEach(x => x.a)`)
 *   4. Uses Union-Find over `(owner, propName)` pairs so whenever two owners share an inheritance chain,
 *      are passed to the same polymorphic parameter, or share a dynamic helper, their property equivalence
 *      classes are merged automatically — preventing split-brain renames!
 *   5. Identifies any remaining statically-unresolved member sites (`ambiguous_sites`) so the LLM can
 *      assign them to the right equivalence class via guided generation instead of silently dropping them!
 */

import traverseMod from '@babel/traverse';
import * as t from '@babel/types';

const traverse = traverseMod.default || traverseMod;

// Built-in / DOM / Canvas / Math single-letter or short properties that should NOT be treated
// as Closure-mangled user properties unless explicitly declared on a user class/prototype/literal.
const BUILTIN_SHORT_PROPS = new Set([
  'x', 'y', 'z', 'w', 'r', 'g', 'b', 'a', 'd', 'e', 'f', 'id', 'ok', 'to', 'by', 'at', 'of', 'in',
  'on', 'as', 'is', 'ms', 'px', 'em', 'vw', 'vh', 'rx', 'ry', 'cx', 'cy', 'x1', 'y1', 'x2', 'y2',
  'dx', 'dy', 'vx', 'vy', 'ax', 'ay', 'fx', 'fy', 'uv', 'pi', 'ln', 'ip', 'os', 'ui', 'el', 'fn',
  'cb', 'db', 'io', 'js', 'ts', 're', 'v1', 'v2', 'p1', 'p2', 'm1', 'm2', 'k1', 'k2',
]);

// Properties on Object.prototype or with special JS runtime semantics that are ALWAYS hazardous
// as rename targets on ANY object (plain object literals, classes, functions, arrays, etc.).
export const OBJECT_PROTO_HAZARD_PROPS = new Set([
  'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
  'toLocaleString', '__proto__', 'prototype', 'then', 'toJSON', '__esModule',
]);

// Full built-in / prototype / runtime property set: used for source filtering (`looksMangledProp`,
// `isClosureOrMangledProp`) so readable built-in methods/properties are never treated as mangled,
// and as the target hazard set for non-plain objects (classes, functions, arrays, collections, etc.).
export const PROTO_AND_RUNTIME_PROPS = new Set([
  ...OBJECT_PROTO_HAZARD_PROPS,
  'length', 'name', 'call', 'apply', 'bind',
  'catch', 'finally', 'next', 'return', 'throw', 'default',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach',
  'find', 'some', 'every', 'includes', 'indexOf', 'join', 'split', 'trim', 'replace', 'match',
  'test', 'exec', 'keys', 'values', 'entries', 'get', 'set', 'has', 'delete', 'add', 'clear', 'size',
]);

class UnionFind {
  constructor() { this.parent = new Map(); }
  add(x) { if (!this.parent.has(x)) this.parent.set(x, x); }
  find(x) {
    this.add(x);
    let r = x;
    while (this.parent.get(r) !== r) r = this.parent.get(r);
    let cur = x;
    while (this.parent.get(cur) !== r) {
      const nxt = this.parent.get(cur);
      this.parent.set(cur, r);
      cur = nxt;
    }
    return r;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return ra;
    // Prefer shorter / deterministic lexicographic root
    if (ra < rb) { this.parent.set(rb, ra); return ra; }
    this.parent.set(ra, rb);
    return rb;
  }
}

/**
 * Detect whether a normalized JS AST exhibits Closure ADVANCED_OPTIMIZATIONS patterns
 * (e.g., prototype methods/fields with 1-2 letter mangled names or multiple constructors defining `this.a`).
 */
export function detectClosureAdvanced(ast) {
  let shortProtoProps = 0;
  let shortThisDecls = 0;
  let shortObjProps = 0;
  const declaredShort = new Set();

  traverse(ast, {
    AssignmentExpression(p) {
      const left = p.node.left;
      if (t.isMemberExpression(left) && !left.computed && t.isIdentifier(left.property)) {
        const pname = left.property.name;
        const isShort = pname.length <= 2 && /^[a-z_$][a-z0-9_$]?$/i.test(pname);
        if (!isShort) return;
        if (t.isThisExpression(left.object)) {
          shortThisDecls++;
          declaredShort.add(pname);
        } else if (
          t.isMemberExpression(left.object) &&
          !left.object.computed &&
          t.isIdentifier(left.object.property, { name: 'prototype' })
        ) {
          shortProtoProps++;
          declaredShort.add(pname);
        }
      }
    },
    ClassMethod(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key) && p.node.kind !== 'constructor') {
        const nm = p.node.key.name;
        if (nm.length <= 2 && /^[a-z_$][a-z0-9_$]?$/i.test(nm)) {
          shortProtoProps++;
          declaredShort.add(nm);
        }
      }
    },
    ClassProperty(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key)) {
        const nm = p.node.key.name;
        if (nm.length <= 2 && /^[a-z_$][a-z0-9_$]?$/i.test(nm)) {
          shortThisDecls++;
          declaredShort.add(nm);
        }
      }
    },
    ObjectProperty(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key)) {
        const nm = p.node.key.name;
        if (nm.length <= 2 && /^[a-z_$][a-z0-9_$]?$/i.test(nm) && !BUILTIN_SHORT_PROPS.has(nm)) {
          shortObjProps++;
          declaredShort.add(nm);
        }
      }
    },
  });

  const isClosure = shortProtoProps >= 2 || (shortThisDecls >= 3) || (shortProtoProps >= 1 && shortThisDecls >= 2) || shortObjProps >= 4;
  return { isClosure, shortProtoProps, shortThisDecls, shortObjProps, declaredShort };
}

/**
 * Determine if a property name is eligible for mangled property recovery.
 * In standard mode: matches Terser `--mangle-props` (`_a`, `a1`, `$a`, `_0x...`).
 * In Closure ADVANCED mode: ALSO matches 1-2 letter properties explicitly declared on user classes,
 * constructors, prototypes, or object literals!
 */
export function isClosureOrMangledProp(name, { closureInfo = null, declaredOnOwner = false } = {}) {
  if (!name || typeof name !== 'string' || name.length > 24) return false;
  if (PROTO_AND_RUNTIME_PROPS.has(name)) return false;
  if (/^_[a-zA-Z0-9]{1,3}$/.test(name)) return true;
  if (/^[a-zA-Z0-9]{1,3}_$/.test(name)) return true;
  if (/^_[a-z][a-zA-Z0-9]{1,5}$/.test(name) && !/^__(?:esModule|proto|webpack|vite|define|create|toESM|commonJS)/.test(name)) return true;
  if (/^\$[a-zA-Z0-9]{1,3}\$?$/.test(name)) return true;
  if (/^[a-zA-Z0-9]{1,3}\$$/.test(name)) return true;
  if (/^_0x[0-9a-f]{3,}$/i.test(name)) return true;
  if (/^[a-z]\d{1,2}$/.test(name)) return true;
  if (closureInfo?.isClosure) {
    if (/^[a-z][a-z0-9]?$/i.test(name) && (closureInfo.declaredShort.has(name) || declaredOnOwner)) {
      // Allow single-letter properties when actually declared on a user class/prototype/constructor!
      return true;
    }
    if (/^[a-z][A-Z]$/.test(name) || /^[a-z]{2}\d?$/.test(name)) {
      if (closureInfo.declaredShort.has(name) || declaredOnOwner) return true;
    }
  }
  return false;
}

/**
 * Resolve binding identity uniquely by `(scope, name)` -> Babel Binding object.
 */
function getBindingObj(scope, name) {
  if (!scope || !name) return null;
  return scope.getBinding(name) || null;
}

/**
 * Full inter-procedural owner & polymorphic equivalence-class analysis!
 */
export function analyzeClosureShapes(ast, normalizedCode = '', { forceClosureMode = false } = {}) {
  const closureInfo = detectClosureAdvanced(ast);
  if (forceClosureMode) closureInfo.isClosure = true;

  // Map<BabelBinding, Set<ownerId>>
  const bindingOwners = new Map();
  // Map<ownerId, Set<propName>> (ALL existing properties on this owner, mangled or not!)
  const existingPropsByOwner = new Map();
  // Map<ownerId, Set<ownerId>> (inheritance parents)
  const parentOwners = new Map();
  // Map<BabelBinding, Set<ownerId>> for function return types
  const fnReturnOwners = new Map();
  // Map<BabelBinding, Array<Set<ownerId>>> for function param owners propagated from call sites
  const fnParamOwners = new Map();
  // Map<BabelBinding, Array<Set<ownerId>>> for function param array-element owners propagated from call sites (`fn([r1, r2])`)
  const fnParamArrayElemOwners = new Map();
  // Map<ASTNode, string> object literal -> ownerId
  const objLitOwner = new Map();
  // Map<BabelBinding, Set<ownerId>> array element owners (e.g. `const users = [new User()]`)
  const arrayElemOwners = new Map();
  // Map<string, Set<ownerId>> property array element owners (e.g. `this.h.push(new Item())` -> `class:Foo::h -> class:Item`)
  const propArrayElemOwners = new Map();
  // Map<string, Set<ownerId>> property field owners (e.g. `this.h = new x()` or `this.j = { u: a }` -> `class:B::h -> class:x`)
  const propFieldOwners = new Map();
  // Track function nodes -> their BabelBinding (if named/assigned)
  const fnNodeToBinding = new Map();
  const bindingToFnNode = new Map();
  // Track prototype aliases (`var p = Foo.prototype`) -> `class:Foo`
  const protoAliasOwners = new Map(); // BabelBinding -> ownerId
  // Track structurally-detected minified `$jscomp.inherits(Sub, Base)` helpers!
  const inheritsHelperBindings = new Set(); // BabelBinding
  // Track `Object.defineProperties(Foo.prototype, mapObj)` / `Object.defineProperty(Foo.prototype, prop, descObj)` targets!
  const definePropsMapOwner = new Map(); // ObjectExpression (the `{ h: { get() ... } }` map) -> `class:Foo`
  const definePropDescOwner = new Map(); // ObjectExpression (the `{ configurable, get, set }` descriptor) -> `class:Foo`
  const definePropHelperBindings = new Set(); // BabelBinding for `var l = Object.defineProperty`
  // Track `JSON.stringify({...})` wire-tainted object literals!
  const wireTaintedObjects = new Set(); // ObjectExpression
  const functionPaths = new WeakMap();
  // Observable call results can contain objects created in an IIFE or helper.
  // Index scopes before visiting sinks, including functions declared later.
  traverse(ast, { Function(p) { functionPaths.set(p.node, p); } });

  const DESCRIPTOR_KEYS = new Set(['configurable', 'enumerable', 'writable', 'value', 'get', 'set']);

  let anonObjSeq = 0;

  const isProtoOfClass = (node, scope) => {
    if (!node) return null;
    if (
      t.isMemberExpression(node) && !node.computed &&
      t.isIdentifier(node.property, { name: 'prototype' }) &&
      t.isIdentifier(node.object)
    ) {
      return `class:${node.object.name}`;
    }
    if (t.isIdentifier(node)) {
      const b = getBindingObj(scope, node.name);
      if (b && protoAliasOwners.has(b)) return protoAliasOwners.get(b);
    }
    return null;
  };

  const looksLikeInheritsFn = (fnNode) => {
    if (!fnNode || !Array.isArray(fnNode.params) || fnNode.params.length < 2) return false;
    if (!t.isIdentifier(fnNode.params[0]) || !t.isIdentifier(fnNode.params[1])) return false;
    const p0 = fnNode.params[0].name;
    const p1 = fnNode.params[1].name;
    let assignsP0Proto = false;
    let mentionsP1Proto = false;
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (t.isAssignmentExpression(n) && t.isMemberExpression(n.left) && !n.left.computed) {
        if (t.isIdentifier(n.left.object, { name: p0 }) && t.isIdentifier(n.left.property, { name: 'prototype' })) {
          assignsP0Proto = true;
        }
      }
      if (t.isMemberExpression(n) && !n.computed && t.isIdentifier(n.object, { name: p1 }) && t.isIdentifier(n.property, { name: 'prototype' })) {
        mentionsP1Proto = true;
      }
      for (const k of Object.keys(n)) {
        if (k === 'loc' || k === 'start' || k === 'end') continue;
        const v = n[k];
        if (Array.isArray(v)) { for (const c of v) walk(c); }
        else if (v && typeof v === 'object' && v.type) walk(v);
      }
    };
    walk(fnNode.body);
    return assignsP0Proto && mentionsP1Proto;
  };

  // Only the values under `keys` leave (`f(r)` where f returns `b.h`; `var {h} = r`): r's own keys
  // are not observed, the objects stored under them are. Unresolvable receivers stay conservative.
  const markWireValuesOf = (node, keys, scope, seen) => {
    if (!node) return;
    if (t.isObjectExpression(node)) {
      for (const pr of node.properties) {
        if (t.isSpreadElement(pr)) { markWireValuesOf(pr.argument, keys, scope, seen); continue; }
        const k = !pr.computed ? (t.isIdentifier(pr.key) ? pr.key.name : t.isStringLiteral(pr.key) ? pr.key.value : null) : (t.isStringLiteral(pr.key) ? pr.key.value : null);
        if (k === null || keys.has(k)) markWireObjDeep(t.isObjectProperty(pr) ? pr.value : pr, scope, seen);
      }
      return;
    }
    if (t.isIdentifier(node)) {
      const binding = scope?.getBinding(node.name);
      if (binding && t.isVariableDeclarator(binding.path.node) && t.isIdentifier(binding.path.node.id)) {
        markWireValuesOf(binding.path.node.init, keys, binding.path.scope, seen);
        for (const v of binding.constantViolations) if (t.isAssignmentExpression(v.node)) markWireValuesOf(v.node.right, keys, v.scope, seen);
        return;
      }
    }
    markWireObjDeep(node, scope, seen);
  };

  const markWireObjDeep = (node, scope, seen = new Set()) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (t.isObjectExpression(node)) {
      wireTaintedObjects.add(node);
      for (const pr of node.properties) {
        if (t.isObjectProperty(pr)) markWireObjDeep(pr.value, scope, seen);
        if (t.isSpreadElement(pr)) markWireObjDeep(pr.argument, scope, seen);
      }
    } else if (t.isArrayExpression(node)) {
      for (const el of node.elements) markWireObjDeep(el, scope, seen);
    } else if (t.isSpreadElement(node)) {
      markWireObjDeep(node.argument, scope, seen);
    } else if (t.isIdentifier(node)) {
      const binding = scope?.getBinding(node.name);
      const decl = binding?.path.node;
      if (t.isVariableDeclarator(decl) && t.isObjectPattern(decl.id)) {
        // `var {h} = r`: the binding holds r.h.
        const prop = decl.id.properties.find((pr) => t.isObjectProperty(pr) && !pr.computed
          && (t.isIdentifier(pr.value, { name: node.name }) || (t.isAssignmentPattern(pr.value) && t.isIdentifier(pr.value.left, { name: node.name }))));
        const key = prop && (t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null);
        if (key) markWireValuesOf(decl.init, new Set([key]), binding.path.scope, seen);
        else markWireObjDeep(decl.init, binding.path.scope, seen);
      } else if (t.isVariableDeclarator(decl)) markWireObjDeep(decl.init, binding.path.scope, seen);
      for (const violation of binding?.constantViolations || []) {
        if (t.isAssignmentExpression(violation.node)) markWireObjDeep(violation.node.right, violation.scope, seen);
      }
    } else if (t.isConditionalExpression(node)) {
      markWireObjDeep(node.consequent, scope, seen); markWireObjDeep(node.alternate, scope, seen);
    } else if (t.isLogicalExpression(node)) {
      markWireObjDeep(node.left, scope, seen); markWireObjDeep(node.right, scope, seen);
    } else if (t.isAwaitExpression(node)) {
      markWireObjDeep(node.argument, scope, seen);
    } else if (t.isSequenceExpression(node)) {
      markWireObjDeep(node.expressions.at(-1), scope, seen);
    } else if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
      const resolveFunction = (callee, calleeScope = scope, seenBindings = new Set()) => {
        if (t.isFunction(callee)) return functionPaths.get(callee);
        if (t.isSequenceExpression(callee)) return resolveFunction(callee.expressions.at(-1), calleeScope, seenBindings);
        if (!t.isIdentifier(callee)) return null;
        const binding = calleeScope?.getBinding(callee.name);
        if (!binding || seenBindings.has(binding) || binding.constantViolations.length) return null;
        seenBindings.add(binding);
        if (binding.path.isFunctionDeclaration()) return binding.path;
        if (binding.path.isVariableDeclarator()) return resolveFunction(binding.path.node.init, binding.path.scope, seenBindings);
        return null;
      };
      const fn = resolveFunction(node.callee);
      if (!fn) {
        // Unknown callee: any argument may come back in the result.
        for (const arg of node.arguments) markWireObjDeep(arg, scope, seen);
      } else if (!seen.has(fn.node)) {
        seen.add(fn.node);
        // A known function returns only what its return expressions mention: an argument reaches
        // the sink when its parameter does (or when `arguments`/`this` are mentioned).
        const returned = [];
        if (!t.isBlockStatement(fn.node.body)) returned.push(fn.get('body'));
        else fn.traverse({ Function(p) { p.skip(); }, ReturnStatement(p) { if (p.node.argument) returned.push(p.get('argument')); } });
        const whole = new Set();   // parameters returned as such
        const viaKey = new Map();  // parameter -> keys read on it in a returned expression
        let opaque = false;
        for (const r of returned) {
          markWireObjDeep(r.node, r.scope, seen);
          const visit = (id) => {
            if (id.node.name === 'arguments') opaque = true;
            const b = id.scope.getBinding(id.node.name);
            if (!b) return;
            const parent = id.parentPath;
            const key = parent?.isMemberExpression({ object: id.node })
              ? (!parent.node.computed ? parent.node.property.name : t.isStringLiteral(parent.node.property) ? parent.node.property.value : null) : null;
            if (key) { if (!viaKey.has(b)) viaKey.set(b, new Set()); viaKey.get(b).add(key); } else whole.add(b);
          };
          if (r.isIdentifier()) visit(r);
          r.traverse({ Identifier(p) { if (p.isReferencedIdentifier()) visit(p); }, ThisExpression() { opaque = true; } });
        }
        fn.node.params.forEach((param, i) => {
          const args = t.isRestElement(param) ? node.arguments.slice(i) : [node.arguments[i]];
          const bindings = Object.keys(t.getBindingIdentifiers(param)).map((n) => fn.scope.getBinding(n));
          if (opaque || t.isRestElement(param) || !t.isIdentifier(param) || bindings.some((b) => whole.has(b))) {
            for (const arg of args) markWireObjDeep(arg, scope, seen);
          } else {
            const keys = viaKey.get(bindings[0]);
            if (keys) for (const arg of args) markWireValuesOf(arg, keys, scope, seen);
          }
        });
      } else {
        for (const arg of node.arguments) markWireObjDeep(arg, scope, seen);
      }
    }
  };

  const addBindingOwner = (binding, owner) => {
    if (!binding || !owner) return false;
    let s = bindingOwners.get(binding);
    if (!s) { s = new Set(); bindingOwners.set(binding, s); }
    if (s.has(owner)) return false;
    s.add(owner);
    return true;
  };

  const addExistingProp = (owner, propName) => {
    if (!owner || !propName) return;
    let s = existingPropsByOwner.get(owner);
    if (!s) { s = new Set(); existingPropsByOwner.set(owner, s); }
    s.add(propName);
  };

  const addInheritance = (sub, sup) => {
    if (!sub || !sup || sub === sup) return;
    let s = parentOwners.get(sub);
    if (!s) { s = new Set(); parentOwners.set(sub, s); }
    s.add(sup);
  };

  // Pass 1: Register classes, constructors, prototypes, inheritance, and named object literals
  traverse(ast, {
    ClassDeclaration(p) {
      const name = p.node.id?.name;
      if (!name) return;
      const owner = `class:${name}`;
      if (p.node.superClass && t.isIdentifier(p.node.superClass)) {
        addInheritance(owner, `class:${p.node.superClass.name}`);
      }
      for (const el of p.node.body?.body || []) {
        if (!el.computed && t.isIdentifier(el.key) && el.key.name !== 'constructor') {
          addExistingProp(owner, el.key.name);
        }
      }
    },
    ClassExpression(p) {
      const name = p.node.id?.name || (t.isVariableDeclarator(p.parent) && t.isIdentifier(p.parent.id) ? p.parent.id.name : null);
      if (!name) return;
      const owner = `class:${name}`;
      if (p.node.superClass && t.isIdentifier(p.node.superClass)) {
        addInheritance(owner, `class:${p.node.superClass.name}`);
      }
      for (const el of p.node.body?.body || []) {
        if (!el.computed && t.isIdentifier(el.key) && el.key.name !== 'constructor') {
          addExistingProp(owner, el.key.name);
        }
      }
    },
    FunctionDeclaration(p) {
      if (p.node.id?.name) {
        const b = p.scope.parent?.getBinding(p.node.id.name) || p.scope.getBinding(p.node.id.name);
        if (b) {
          fnNodeToBinding.set(p.node, b);
          bindingToFnNode.set(b, p.node);
          if (looksLikeInheritsFn(p.node)) inheritsHelperBindings.add(b);
        }
      }
    },
    VariableDeclarator(p) {
      if (t.isIdentifier(p.node.id)) {
        const b = p.scope.getBinding(p.node.id.name);
        if (b && (t.isFunctionExpression(p.node.init) || t.isArrowFunctionExpression(p.node.init))) {
          fnNodeToBinding.set(p.node.init, b);
          bindingToFnNode.set(b, p.node.init);
          if (looksLikeInheritsFn(p.node.init)) inheritsHelperBindings.add(b);
        }
        // Track prototype alias: `var p = Foo.prototype`
        if (b && p.node.init) {
          const protoOwn = isProtoOfClass(p.node.init, p.scope);
          if (protoOwn) protoAliasOwners.set(b, protoOwn);
          // Track `var l = Object.defineProperty` / `typeof Object.defineProperties == "function" ? Object.defineProperty : ...`
          const initSrc = p.node.init;
          const isObjDefProp = (n) => t.isMemberExpression(n) && !n.computed && t.isIdentifier(n.object, { name: 'Object' }) && t.isIdentifier(n.property, { name: 'defineProperty' });
          if (isObjDefProp(initSrc) || (t.isConditionalExpression(initSrc) && (isObjDefProp(initSrc.consequent) || isObjDefProp(initSrc.alternate)))) {
            definePropHelperBindings.add(b);
          }
        }
      }
    },
    ObjectExpression(p) {
      // Skip registering Object.defineProperties / Object.defineProperty descriptor objects as fake `shape:configurable,enumerable,get` owners!
      if (definePropsMapOwner.has(p.node) || definePropDescOwner.has(p.node)) return;
      const keys = p.node.properties
        .filter((pr) => !pr.computed && t.isIdentifier(pr.key))
        .map((pr) => pr.key.name);
      if (keys.length >= 2 && keys.every((k) => DESCRIPTOR_KEYS.has(k)) && (keys.includes('get') || keys.includes('set') || keys.includes('configurable'))) {
        return;
      }
      let owner = null;
      if (t.isVariableDeclarator(p.parent) && t.isIdentifier(p.parent.id)) {
        owner = `obj:${p.parent.id.name}`;
      } else if (t.isAssignmentExpression(p.parent) && t.isIdentifier(p.parent.left)) {
        owner = `obj:${p.parent.left.name}`;
      } else {
        const sortedKeys = [...keys].sort();
        owner = sortedKeys.length >= 2 ? `shape:${sortedKeys.slice(0, 6).join(',')}` : `anon:${anonObjSeq++}`;
      }
      objLitOwner.set(p.node, owner);
      for (const pr of p.node.properties) {
        if (!pr.computed && t.isIdentifier(pr.key)) addExistingProp(owner, pr.key.name);
        else if (t.isStringLiteral(pr.key)) addExistingProp(owner, pr.key.value);
      }
    },
    AssignmentExpression(p) {
      const left = p.node.left;
      const right = p.node.right;
      // `Foo.prototype.bar = ...` OR `protoAlias.bar = ...`
      if (t.isMemberExpression(left) && !left.computed && t.isIdentifier(left.property)) {
        const protoOwn = isProtoOfClass(left.object, p.scope);
        if (protoOwn) {
          addExistingProp(protoOwn, left.property.name);
        }
      }
      // `Sub.prototype = Object.create(Base.prototype)`
      if (
        t.isMemberExpression(left) && !left.computed && t.isIdentifier(left.property, { name: 'prototype' }) &&
        t.isIdentifier(left.object) && t.isCallExpression(right) &&
        right.arguments.length >= 1 && t.isMemberExpression(right.arguments[0]) &&
        t.isIdentifier(right.arguments[0].property, { name: 'prototype' }) &&
        t.isIdentifier(right.arguments[0].object)
      ) {
        addInheritance(`class:${left.object.name}`, `class:${right.arguments[0].object.name}`);
      }
      // `this.a = ...` inside ClassMethod, constructor, prototype method, or defineProperties getter/setter
      if (t.isMemberExpression(left) && !left.computed && t.isIdentifier(left.property) && t.isThisExpression(left.object)) {
        const enc = resolveThisOwner(p);
        if (enc) addExistingProp(enc, left.property.name);
      }
    },
    CallExpression(p) {
      const c = p.node.callee;
      // 1. Closure `$jscomp.inherits(Sub, Base)`, `inherits(Sub, Base)`, OR structurally-detected minified `q(Sub, Base)`!
      let isInh = (t.isIdentifier(c) && /inherits$/i.test(c.name)) ||
        (t.isMemberExpression(c) && t.isIdentifier(c.property) && /inherits$/i.test(c.property.name));
      if (!isInh && t.isIdentifier(c)) {
        const cb = getBindingObj(p.scope, c.name);
        if (cb && inheritsHelperBindings.has(cb)) isInh = true;
      }
      if (isInh && p.node.arguments.length >= 2 && t.isIdentifier(p.node.arguments[0]) && t.isIdentifier(p.node.arguments[1])) {
        addInheritance(`class:${p.node.arguments[0].name}`, `class:${p.node.arguments[1].name}`);
      }
      // 2. `Object.defineProperties(Foo.prototype, ...)` OR Closure's `g.Object.defineProperties(Foo.prototype, ...)`!
      const isObjGlobal = (n) => t.isIdentifier(n, { name: 'Object' }) || (t.isMemberExpression(n) && !n.computed && t.isIdentifier(n.property, { name: 'Object' }));
      if (
        t.isMemberExpression(c) && !c.computed &&
        isObjGlobal(c.object) && t.isIdentifier(c.property, { name: 'defineProperties' }) &&
        p.node.arguments.length >= 2 && t.isObjectExpression(p.node.arguments[1])
      ) {
        const targetOwner = isProtoOfClass(p.node.arguments[0], p.scope) || (t.isIdentifier(p.node.arguments[0]) ? `class:${p.node.arguments[0].name}` : null);
        if (targetOwner) {
          const mapObj = p.node.arguments[1];
          definePropsMapOwner.set(mapObj, targetOwner);
          objLitOwner.delete(mapObj);
          for (const pr of mapObj.properties) {
            if (t.isObjectProperty(pr)) {
              const pname = (!pr.computed && t.isIdentifier(pr.key)) ? pr.key.name : (t.isStringLiteral(pr.key) ? pr.key.value : null);
              if (pname) addExistingProp(targetOwner, pname);
              if (t.isObjectExpression(pr.value)) {
                definePropDescOwner.set(pr.value, targetOwner);
                objLitOwner.delete(pr.value);
              }
            }
          }
        }
      }
      // 3. `Object.defineProperty(Foo.prototype, "h", { ... })`, `g.Object.defineProperty(...)`, or Closure alias `l(Foo.prototype, "h", { ... })`
      const isObjDefPropCall = (
        (t.isMemberExpression(c) && !c.computed && isObjGlobal(c.object) && t.isIdentifier(c.property, { name: 'defineProperty' }))
        || (t.isIdentifier(c) && definePropHelperBindings.has(getBindingObj(p.scope, c.name)))
      );
      if (isObjDefPropCall && p.node.arguments.length >= 3) {
        const targetOwner = isProtoOfClass(p.node.arguments[0], p.scope);
        if (targetOwner) {
          if (t.isStringLiteral(p.node.arguments[1])) addExistingProp(targetOwner, p.node.arguments[1].value);
          if (t.isObjectExpression(p.node.arguments[2])) {
            definePropDescOwner.set(p.node.arguments[2], targetOwner);
            objLitOwner.delete(p.node.arguments[2]);
          }
        }
      }
      // 4. `JSON.stringify({...})` wire-tainted serialization
      if (
        t.isMemberExpression(c) && !c.computed &&
        t.isIdentifier(c.object, { name: 'JSON' }) && t.isIdentifier(c.property, { name: 'stringify' }) &&
        p.node.arguments.length >= 1
      ) {
        markWireObjDeep(p.node.arguments[0], p.scope);
      }
      const memberName = (t.isMemberExpression(c) || t.isOptionalMemberExpression(c))
        ? (c.computed ? c.property.value : c.property.name) : null;
      if (memberName === '__wdm_keep'
          || (t.isIdentifier(c, { name: '__wdm_keep' }) && !p.scope.getBinding('__wdm_keep'))
          || ((t.isMemberExpression(c) || t.isOptionalMemberExpression(c))
            && t.isIdentifier(c.object, { name: 'console' })
            && ['log', 'info', 'warn', 'error', 'debug', 'dir', 'table'].includes(memberName))) {
        for (const arg of p.node.arguments) markWireObjDeep(arg, p.scope);
      }
    },
  });

  // Pass 1b: Re-scan `this.x` assignments inside `defineProperties` / `defineProperty` getters/setters now that `definePropDescOwner` is populated!
  traverse(ast, {
    AssignmentExpression(p) {
      const left = p.node.left;
      if (t.isMemberExpression(left) && !left.computed && t.isIdentifier(left.property) && t.isThisExpression(left.object)) {
        const enc = resolveThisOwner(p);
        if (enc) addExistingProp(enc, left.property.name);
      }
    },
  });

  function resolveThisOwner(path) {
    let cur = path.parentPath;
    while (cur && cur.node) {
      if (t.isClassDeclaration(cur.node) && cur.node.id?.name) return `class:${cur.node.id.name}`;
      if (t.isClassExpression(cur.node)) {
        const nm = cur.node.id?.name || (t.isVariableDeclarator(cur.parent) && t.isIdentifier(cur.parent.id) ? cur.parent.id.name : null);
        if (nm) return `class:${nm}`;
      }
      if (t.isFunctionExpression(cur.node) || t.isArrowFunctionExpression(cur.node)) {
        // Check `Foo.prototype.bar = function() { this.a ... }` OR `protoAlias.bar = function() { this.a ... }`
        if (t.isAssignmentExpression(cur.parent) && cur.parent.right === cur.node && t.isMemberExpression(cur.parent.left)) {
          const protoOwn = isProtoOfClass(cur.parent.left.object, cur.scope);
          if (protoOwn) return protoOwn;
        }
        // Check `Object.defineProperties(Foo.prototype, { h: { get: function() { return this.v; } } })`
        if (t.isObjectProperty(cur.parent) && t.isObjectExpression(cur.parentPath?.parent)) {
          const descObj = cur.parentPath.parent;
          if (definePropDescOwner.has(descObj)) return definePropDescOwner.get(descObj);
          if (definePropsMapOwner.has(descObj)) return definePropsMapOwner.get(descObj);
          return objLitOwner.get(descObj) || null;
        }
        // Check `const Foo = function() { this.a = ... }`
        if (t.isVariableDeclarator(cur.parent) && t.isIdentifier(cur.parent.id)) {
          return `class:${cur.parent.id.name}`;
        }
        if (cur.node.id?.name) return `class:${cur.node.id.name}`;
        return null;
      }
      if (t.isObjectMethod(cur.node) && t.isObjectExpression(cur.parent)) {
        if (definePropDescOwner.has(cur.parent)) return definePropDescOwner.get(cur.parent);
        if (definePropsMapOwner.has(cur.parent)) return definePropsMapOwner.get(cur.parent);
        return objLitOwner.get(cur.parent) || null;
      }
      if (t.isFunctionDeclaration(cur.node) && cur.node.id?.name) {
        return `class:${cur.node.id.name}`;
      }
      cur = cur.parentPath;
    }
    return null;
  }

  /**
   * Flow-sensitive `instanceof` narrowing for `x instanceof Foo ? ... : ...` and `if (x instanceof Foo) ... else ...`.
   */
  function narrowOwnersByInstanceof(sitePath, identNode, rawOwners) {
    if (!sitePath || !t.isIdentifier(identNode)) return rawOwners;
    const varName = identNode.name;
    const varBinding = getBindingObj(sitePath.scope, varName);
    let narrowed = [...rawOwners];
    let cur = sitePath;
    let depth = 0;
    while (cur && cur.parentPath && depth < 12) {
      const par = cur.parentPath;
      const pnode = par.node;
      if ((t.isConditionalExpression(pnode) || t.isIfStatement(pnode)) && t.isBinaryExpression(pnode.test, { operator: 'instanceof' })) {
        const lhs = pnode.test.left;
        const rhs = pnode.test.right;
        if (t.isIdentifier(lhs) && lhs.name === varName && t.isIdentifier(rhs)) {
          const testB = getBindingObj(par.scope, lhs.name);
          if (!varBinding || !testB || testB === varBinding) {
            const clsOwner = `class:${rhs.name}`;
            if (cur.key === 'consequent') {
              return [clsOwner];
            }
            if (cur.key === 'alternate') {
              narrowed = narrowed.filter((o) => o !== clsOwner);
            }
          }
        }
      }
      cur = par;
      depth++;
    }
    return narrowed.length ? narrowed : rawOwners;
  }

  function inferExprOwners(node, scope, sitePath = null) {
    if (!node) return [];
    if (t.isNewExpression(node) && t.isIdentifier(node.callee)) {
      return [`class:${node.callee.name}`];
    }
    if (t.isObjectExpression(node)) {
      const o = objLitOwner.get(node);
      return o ? [o] : [];
    }
    if (t.isIdentifier(node)) {
      const b = getBindingObj(scope, node.name);
      const raw = b && bindingOwners.has(b) ? [...bindingOwners.get(b)] : [];
      return sitePath ? narrowOwnersByInstanceof(sitePath, node, raw) : raw;
    }
    if (t.isCallExpression(node) && t.isIdentifier(node.callee)) {
      const b = getBindingObj(scope, node.callee.name);
      if (b && fnReturnOwners.has(b)) return [...fnReturnOwners.get(b)];
    }
    if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.property)) {
      // `this.h` or `obj.h` where `this.h = new x()` -> owner of property field `h`!
      const recvOwners = t.isThisExpression(node.object)
        ? (sitePath ? [resolveThisOwner(sitePath)].filter(Boolean) : [])
        : inferExprOwners(node.object, scope, sitePath);
      if (recvOwners.length) {
        const out = new Set();
        for (const ro of recvOwners) {
          for (const fo of propFieldOwners.get(`${ro}::${node.property.name}`) || []) out.add(fo);
        }
        if (out.size) return [...out];
      }
    }
    if (t.isMemberExpression(node) && node.computed) {
      // `arr[i]` -> element owner of `arr`
      if (t.isIdentifier(node.object)) {
        const b = getBindingObj(scope, node.object.name);
        if (b && arrayElemOwners.has(b)) return [...arrayElemOwners.get(b)];
      }
      // `a.h[i]` or `this.h[i]` -> element owner of property `h` on owner(a)!
      if (t.isMemberExpression(node.object) && !node.object.computed && t.isIdentifier(node.object.property)) {
        const recvOwners = t.isThisExpression(node.object.object)
          ? (sitePath ? [resolveThisOwner(sitePath)].filter(Boolean) : [])
          : inferExprOwners(node.object.object, scope, sitePath);
        const out = new Set();
        for (const ro of recvOwners) {
          for (const eo of propArrayElemOwners.get(`${ro}::${node.object.property.name}`) || []) out.add(eo);
        }
        if (out.size) return [...out];
      }
    }
    if (t.isConditionalExpression(node)) {
      return [...new Set([...inferExprOwners(node.consequent, scope, sitePath), ...inferExprOwners(node.alternate, scope, sitePath)])];
    }
    if (t.isLogicalExpression(node)) {
      return [...new Set([...inferExprOwners(node.left, scope, sitePath), ...inferExprOwners(node.right, scope, sitePath)])];
    }
    return [];
  }

  // Track inbound external wire-protocol taint (`JSON.parse`, `res.json()`, `localStorage.getItem`, `event.data`)
  // so external API/wire JSON keys are NEVER misclassified as internal Closure-mangled properties!
  const wireTaintedBindings = new Set(); // BabelBinding
  const isWireSourceExpr = (node, scope) => {
    if (!node) return false;
    if (t.isAwaitExpression(node)) return isWireSourceExpr(node.argument, scope);
    if (t.isCallExpression(node)) {
      const c = node.callee;
      // `JSON.parse(...)`
      if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.object, { name: 'JSON' }) && t.isIdentifier(c.property, { name: 'parse' })) return true;
      // `resp.json()` / `localStorage.getItem(...)` / `sessionStorage.getItem(...)`
      if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property)) {
        if (c.property.name === 'json') return true;
        if (c.property.name === 'getItem' && t.isIdentifier(c.object) && (c.object.name === 'localStorage' || c.object.name === 'sessionStorage')) return true;
      }
    }
    // `event.data` / `xhr.response` / `msg.payload` from message/XHR handlers
    if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.property) && (node.property.name === 'response' || (node.property.name === 'data' && t.isIdentifier(node.object) && /^(?:e|ev|evt|event|msg|message)$/i.test(node.object.name)))) {
      return true;
    }
    if (t.isIdentifier(node)) {
      const b = getBindingObj(scope, node.name);
      return Boolean(b && wireTaintedBindings.has(b));
    }
    if (t.isMemberExpression(node)) return isWireSourceExpr(node.object, scope);
    if (t.isConditionalExpression(node)) return isWireSourceExpr(node.consequent, scope) || isWireSourceExpr(node.alternate, scope);
    if (t.isLogicalExpression(node)) return isWireSourceExpr(node.left, scope) || isWireSourceExpr(node.right, scope);
    return false;
  };
  const markPatternTainted = (pat, scope) => {
    if (!pat) return false;
    let added = false;
    if (t.isIdentifier(pat)) {
      const b = getBindingObj(scope, pat.name);
      if (b && !wireTaintedBindings.has(b)) { wireTaintedBindings.add(b); added = true; }
    } else if (t.isObjectPattern(pat)) {
      for (const pr of pat.properties) {
        if (markPatternTainted(t.isObjectProperty(pr) ? pr.value : pr.argument, scope)) added = true;
      }
    } else if (t.isArrayPattern(pat)) {
      for (const el of pat.elements) if (markPatternTainted(el, scope)) added = true;
    } else if (t.isAssignmentPattern(pat)) {
      if (markPatternTainted(pat.left, scope)) added = true;
    }
    return added;
  };

  // Pass 2: Fixed-point inter-procedural dataflow propagation (up to 4 iterations)
  for (let iter = 0; iter < 4; iter++) {
    let changed = false;
    traverse(ast, {
      VariableDeclarator(p) {
        if (p.node.init && isWireSourceExpr(p.node.init, p.scope)) {
          if (markPatternTainted(p.node.id, p.scope)) changed = true;
        }
        if (!t.isIdentifier(p.node.id) || !p.node.init) return;
        const b = p.scope.getBinding(p.node.id.name);
        if (!b) return;
        for (const o of inferExprOwners(p.node.init, p.scope)) {
          if (addBindingOwner(b, o)) changed = true;
        }
        // Track arrays of instances: `const xs = [new User(), ...]`
        if (t.isArrayExpression(p.node.init)) {
          for (const el of p.node.init.elements) {
            for (const o of inferExprOwners(el, p.scope)) {
              let s = arrayElemOwners.get(b);
              if (!s) { s = new Set(); arrayElemOwners.set(b, s); }
              if (!s.has(o)) { s.add(o); changed = true; }
            }
          }
        }
      },
      AssignmentExpression(p) {
        if (isWireSourceExpr(p.node.right, p.scope)) {
          if (markPatternTainted(p.node.left, p.scope)) changed = true;
        }
        if (t.isIdentifier(p.node.left)) {
          const b = getBindingObj(p.scope, p.node.left.name);
          if (b) {
            for (const o of inferExprOwners(p.node.right, p.scope, p)) {
              if (addBindingOwner(b, o)) changed = true;
            }
          }
        } else if (t.isMemberExpression(p.node.left) && !p.node.left.computed && t.isIdentifier(p.node.left.property)) {
          // Track `this.h = new x()`, `this.j = { u: a }`, `this.G = [this.j]` -> propFieldOwners & propArrayElemOwners!
          const recvOwners = t.isThisExpression(p.node.left.object)
            ? [resolveThisOwner(p)].filter(Boolean)
            : inferExprOwners(p.node.left.object, p.scope, p);
          const pname = p.node.left.property.name;
          if (recvOwners.length) {
            const rhsOwners = inferExprOwners(p.node.right, p.scope, p);
            for (const ro of recvOwners) {
              const pk = `${ro}::${pname}`;
              for (const fo of rhsOwners) {
                let s = propFieldOwners.get(pk);
                if (!s) { s = new Set(); propFieldOwners.set(pk, s); }
                if (!s.has(fo)) { s.add(fo); changed = true; }
              }
              if (t.isArrayExpression(p.node.right)) {
                for (const el of p.node.right.elements) {
                  for (const eo of inferExprOwners(el, p.scope, p)) {
                    let s = propArrayElemOwners.get(pk);
                    if (!s) { s = new Set(); propArrayElemOwners.set(pk, s); }
                    if (!s.has(eo)) { s.add(eo); changed = true; }
                  }
                }
              }
            }
          }
        }
      },
      ReturnStatement(p) {
        if (!p.node.argument) return;
        const fnPath = p.getFunctionParent();
        const fnB = fnPath ? fnNodeToBinding.get(fnPath.node) : null;
        if (!fnB) return;
        for (const o of inferExprOwners(p.node.argument, p.scope, p)) {
          let s = fnReturnOwners.get(fnB);
          if (!s) { s = new Set(); fnReturnOwners.set(fnB, s); }
          if (!s.has(o)) { s.add(o); changed = true; }
        }
      },
      CallExpression(p) {
        // Array `.push(new Foo())` -> propagate to arrayElemOwners OR propArrayElemOwners (`a.h.push(item)` / `this.h.push(item)`)
        if (
          t.isMemberExpression(p.node.callee) && !p.node.callee.computed &&
          t.isIdentifier(p.node.callee.property, { name: 'push' })
        ) {
          const pushTarget = p.node.callee.object;
          if (t.isIdentifier(pushTarget)) {
            const arrB = getBindingObj(p.scope, pushTarget.name);
            if (arrB) {
              for (const arg of p.node.arguments) {
                for (const o of inferExprOwners(arg, p.scope, p)) {
                  let s = arrayElemOwners.get(arrB);
                  if (!s) { s = new Set(); arrayElemOwners.set(arrB, s); }
                  if (!s.has(o)) { s.add(o); changed = true; }
                }
              }
            }
          } else if (t.isMemberExpression(pushTarget) && !pushTarget.computed && t.isIdentifier(pushTarget.property)) {
            const recvOwners = t.isThisExpression(pushTarget.object)
              ? [resolveThisOwner(p)].filter(Boolean)
              : inferExprOwners(pushTarget.object, p.scope, p);
            for (const ro of recvOwners) {
              const pk = `${ro}::${pushTarget.property.name}`;
              for (const arg of p.node.arguments) {
                for (const eo of inferExprOwners(arg, p.scope, p)) {
                  let s = propArrayElemOwners.get(pk);
                  if (!s) { s = new Set(); propArrayElemOwners.set(pk, s); }
                  if (!s.has(eo)) { s.add(eo); changed = true; }
                }
              }
            }
          }
        }
        // `.then(data => ...)` on `.json()` or tainted promise -> taint callback param 0!
        if (
          t.isMemberExpression(p.node.callee) && !p.node.callee.computed &&
          t.isIdentifier(p.node.callee.property, { name: 'then' }) &&
          p.node.arguments.length >= 1 &&
          isWireSourceExpr(p.node.callee.object, p.scope)
        ) {
          const cb = p.node.arguments[0];
          if ((t.isArrowFunctionExpression(cb) || t.isFunctionExpression(cb)) && cb.params[0]) {
            const cbPath = p.get('arguments.0');
            if (cbPath?.scope && markPatternTainted(cb.params[0], cbPath.scope)) changed = true;
          }
        }
        // Array `.map(x => ...)`, `.forEach(x => ...)`, `.filter(x => ...)`, `.find(x => ...)`
        if (
          t.isMemberExpression(p.node.callee) && !p.node.callee.computed &&
          t.isIdentifier(p.node.callee.property) &&
          ['map', 'forEach', 'filter', 'find', 'some', 'every'].includes(p.node.callee.property.name) &&
          t.isIdentifier(p.node.callee.object) &&
          p.node.arguments.length >= 1
        ) {
          const arrB = getBindingObj(p.scope, p.node.callee.object.name);
          const cb = p.node.arguments[0];
          if (arrB && (t.isArrowFunctionExpression(cb) || t.isFunctionExpression(cb))) {
            const cbPath = p.get('arguments.0');
            if (wireTaintedBindings.has(arrB) && cb.params[0] && cbPath?.scope) {
              if (markPatternTainted(cb.params[0], cbPath.scope)) changed = true;
            }
            const param0 = cb.params[0];
            if (arrayElemOwners.has(arrB) && t.isIdentifier(param0)) {
              const paramB = cbPath?.scope?.getBinding(param0.name);
              if (paramB) {
                for (const o of arrayElemOwners.get(arrB)) {
                  if (addBindingOwner(paramB, o)) changed = true;
                }
              }
            }
          }
        }
        // Direct function call `fn(arg0, arg1)` -> propagate argument owners, array-element owners (`fn([r1, r2])`), AND wire taint into fn parameters!
        if (t.isIdentifier(p.node.callee)) {
          const fnB = getBindingObj(p.scope, p.node.callee.name);
          const fnNode = fnB ? bindingToFnNode.get(fnB) : null;
          if (fnB && fnNode) {
            const pArr = fnParamOwners.get(fnB) || fnNode.params.map(() => new Set());
            fnParamOwners.set(fnB, pArr);
            const pElemArr = fnParamArrayElemOwners.get(fnB) || fnNode.params.map(() => new Set());
            fnParamArrayElemOwners.set(fnB, pElemArr);
            for (let i = 0; i < Math.min(p.node.arguments.length, fnNode.params.length); i++) {
              const arg = p.node.arguments[i];
              for (const o of inferExprOwners(arg, p.scope, p)) {
                if (!pArr[i].has(o)) { pArr[i].add(o); changed = true; }
              }
              if (t.isArrayExpression(arg)) {
                for (const el of arg.elements) {
                  for (const eo of inferExprOwners(el, p.scope, p)) {
                    if (!pElemArr[i].has(eo)) { pElemArr[i].add(eo); changed = true; }
                  }
                }
              } else if (t.isIdentifier(arg)) {
                const ab = getBindingObj(p.scope, arg.name);
                if (ab && arrayElemOwners.has(ab)) {
                  for (const eo of arrayElemOwners.get(ab)) {
                    if (!pElemArr[i].has(eo)) { pElemArr[i].add(eo); changed = true; }
                  }
                }
              }
              if (isWireSourceExpr(arg, p.scope)) {
                pArr[i].add('__WIRE_TAINTED__');
              }
            }
          }
        }
      },
      ForOfStatement(p) {
        if (t.isIdentifier(p.node.right)) {
          const arrB = getBindingObj(p.scope, p.node.right.name);
          if (arrB && arrayElemOwners.has(arrB)) {
            let idNode = null;
            if (t.isVariableDeclaration(p.node.left) && p.node.left.declarations[0] && t.isIdentifier(p.node.left.declarations[0].id)) {
              idNode = p.node.left.declarations[0].id;
            } else if (t.isIdentifier(p.node.left)) {
              idNode = p.node.left;
            }
            if (idNode) {
              const lb = p.scope.getBinding(idNode.name);
              if (lb) {
                for (const o of arrayElemOwners.get(arrB)) {
                  if (addBindingOwner(lb, o)) changed = true;
                }
              }
            }
          }
        }
      },
    });

    // Apply fnParamOwners & fnParamArrayElemOwners to function parameter bindings
    traverse(ast, {
      Function(p) {
        const fnB = fnNodeToBinding.get(p.node);
        const pArr = fnB ? fnParamOwners.get(fnB) : null;
        const pElemArr = fnB ? fnParamArrayElemOwners.get(fnB) : null;
        if (!pArr && !pElemArr) return;
        for (let i = 0; i < p.node.params.length; i++) {
          const prm = p.node.params[i];
          if (!t.isIdentifier(prm)) continue;
          const pb = p.scope.getBinding(prm.name);
          if (!pb) continue;
          if (pArr && i < pArr.length) {
            for (const o of pArr[i]) {
              if (o === '__WIRE_TAINTED__') {
                if (!wireTaintedBindings.has(pb)) { wireTaintedBindings.add(pb); changed = true; }
              } else if (addBindingOwner(pb, o)) {
                changed = true;
              }
            }
          }
          if (pElemArr && i < pElemArr.length) {
            for (const eo of pElemArr[i]) {
              let s = arrayElemOwners.get(pb);
              if (!s) { s = new Set(); arrayElemOwners.set(pb, s); }
              if (!s.has(eo)) { s.add(eo); changed = true; }
            }
          }
        }
      },
    });
    if (!changed) break;
  }

  // Pass 3: Union-Find equivalence classes for `(owner, propName)`!
  // If `Sub extends Base`, `(Sub, p)` and `(Base, p)` are merged.
  // If a binding `x` has multiple inferred owners `{User, Admin}` and accesses `x.a`, `(User, a)` and `(Admin, a)` are merged!
  const uf = new UnionFind();
  const keyOf = (owner, prop) => `${owner}::${prop}`;

  // Compute transitive ancestor + descendant ownership maps for inheritance-safe collision checking!
  const childOwners = new Map();
  for (const [sub, sups] of parentOwners.entries()) {
    for (const sup of sups) {
      let cs = childOwners.get(sup);
      if (!cs) { cs = new Set(); childOwners.set(sup, cs); }
      cs.add(sub);
    }
  }
  const getRelatedOwners = (ownersList) => {
    const rel = new Set(ownersList);
    const q = [...ownersList];
    while (q.length) {
      const cur = q.shift();
      for (const sup of parentOwners.get(cur) || []) {
        if (!rel.has(sup)) { rel.add(sup); q.push(sup); }
      }
      for (const sub of childOwners.get(cur) || []) {
        if (!rel.has(sub)) { rel.add(sub); q.push(sub); }
      }
    }
    return [...rel];
  };

  // Merge inheritance pairs for every property on either child or parent (transitively!)
  for (const [sub, sups] of parentOwners.entries()) {
    for (const sup of sups) {
      const unionProps = new Set([...(existingPropsByOwner.get(sub) || []), ...(existingPropsByOwner.get(sup) || [])]);
      for (const prop of unionProps) {
        uf.union(keyOf(sub, prop), keyOf(sup, prop));
      }
    }
  }

  // Collect every property occurrence with its resolved owner(s)
  const sites = []; // { node, path, propName, owners: string[], isDecl, kind, line, start, end }
  const resolveSiteOwners = (p, memberObj, isDecl) => {
    if (memberObj) {
      if (t.isThisExpression(memberObj)) {
        const o = resolveThisOwner(p);
        return o ? [o] : [];
      }
      const protoOwn = isProtoOfClass(memberObj, p.scope);
      if (protoOwn) return [protoOwn];
      const inferred = inferExprOwners(memberObj, p.scope, p);
      if (inferred.length) return inferred;
      return [];
    }
    if (isDecl) {
      if (t.isClassMethod(p.node) || t.isClassProperty(p.node)) {
        const o = resolveThisOwner(p);
        return o ? [o] : [];
      }
      if (t.isObjectProperty(p.node) || t.isObjectMethod(p.node)) {
        if (t.isObjectExpression(p.parent)) {
          if (definePropsMapOwner.has(p.parent)) return [definePropsMapOwner.get(p.parent)];
          if (definePropDescOwner.has(p.parent)) return [];
          const o = objLitOwner.get(p.parent);
          return o ? [o] : [];
        }
        if (t.isObjectPattern(p.parent)) {
          // `const { a } = user` -> check rhs of VariableDeclarator or AssignmentExpression!
          const gp = p.parentPath?.parent;
          if (t.isVariableDeclarator(gp) && gp.init) return inferExprOwners(gp.init, p.scope, p);
          if (t.isAssignmentExpression(gp) && gp.right) return inferExprOwners(gp.right, p.scope, p);
        }
      }
    }
    return [];
  };

  traverse(ast, {
    MemberExpression(p) {
      if (!p.node.computed && t.isIdentifier(p.node.property)) {
        const propName = p.node.property.name;
        const owners = resolveSiteOwners(p, p.node.object, false);
        for (const o of owners) addExistingProp(o, propName);
        if (owners.length >= 2) {
          for (let i = 1; i < owners.length; i++) uf.union(keyOf(owners[0], propName), keyOf(owners[i], propName));
        }
        sites.push({
          node: p.node.property,
          path: p,
          propName,
          owners,
          isDecl: false,
          kind: 'member',
          line: p.node.property.loc?.start?.line || 0,
          start: p.node.property.start,
          end: p.node.property.end,
        });
      } else if (p.node.computed && t.isStringLiteral(p.node.property)) {
        const propName = p.node.property.value;
        const owners = resolveSiteOwners(p, p.node.object, false);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.property,
          path: p,
          propName,
          owners,
          isDecl: false,
          kind: 'computed_str',
          line: p.node.property.loc?.start?.line || 0,
          start: p.node.property.start,
          end: p.node.property.end,
        });
      }
    },
    ObjectProperty(p) {
      // Skip JS property descriptor keys (`configurable`, `enumerable`, `get`, `set`, `value`, `writable`) inside defineProperties/defineProperty descriptors!
      if (t.isObjectExpression(p.parent) && definePropDescOwner.has(p.parent)) return;
      if (!p.node.computed && t.isIdentifier(p.node.key)) {
        const propName = p.node.key.name;
        const owners = resolveSiteOwners(p, null, true);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.key,
          path: p,
          propName,
          owners,
          isDecl: true,
          shorthand: !!p.node.shorthand,
          isPattern: t.isObjectPattern(p.parent),
          kind: 'obj_prop',
          line: p.node.key.loc?.start?.line || 0,
          start: p.node.key.start,
          end: p.node.key.end,
        });
      } else if (t.isStringLiteral(p.node.key)) {
        const propName = p.node.key.value;
        const owners = resolveSiteOwners(p, null, true);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.key,
          path: p,
          propName,
          owners,
          isDecl: true,
          shorthand: false,
          isPattern: t.isObjectPattern(p.parent),
          kind: 'obj_str_prop',
          line: p.node.key.loc?.start?.line || 0,
          start: p.node.key.start,
          end: p.node.key.end,
        });
      }
    },
    ObjectMethod(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key)) {
        const propName = p.node.key.name;
        const owners = resolveSiteOwners(p, null, true);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.key,
          path: p,
          propName,
          owners,
          isDecl: true,
          kind: 'obj_method',
          line: p.node.key.loc?.start?.line || 0,
          start: p.node.key.start,
          end: p.node.key.end,
        });
      }
    },
    ClassMethod(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key) && p.node.kind !== 'constructor') {
        const propName = p.node.key.name;
        const owners = resolveSiteOwners(p, null, true);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.key,
          path: p,
          propName,
          owners,
          isDecl: true,
          kind: 'class_method',
          line: p.node.key.loc?.start?.line || 0,
          start: p.node.key.start,
          end: p.node.key.end,
        });
      }
    },
    ClassProperty(p) {
      if (!p.node.computed && t.isIdentifier(p.node.key)) {
        const propName = p.node.key.name;
        const owners = resolveSiteOwners(p, null, true);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.key,
          path: p,
          propName,
          owners,
          isDecl: true,
          kind: 'class_prop',
          line: p.node.key.loc?.start?.line || 0,
          start: p.node.key.start,
          end: p.node.key.end,
        });
      }
    },
    BinaryExpression(p) {
      if (p.node.operator === 'in' && t.isStringLiteral(p.node.left)) {
        const propName = p.node.left.value;
        const owners = resolveSiteOwners(p, p.node.right, false);
        for (const o of owners) addExistingProp(o, propName);
        sites.push({
          node: p.node.left,
          path: p,
          propName,
          owners,
          isDecl: false,
          kind: 'in_str',
          line: p.node.left.loc?.start?.line || 0,
          start: p.node.left.start,
          end: p.node.left.end,
        });
      }
    },
  });

  // Group sites by `(propName, equivalenceClassRoot)`!
  // Determine which properties are genuinely POLYMORPHIC (>=2 distinct non-merged owners!).
  const groupsByProp = new Map(); // propName -> Map<eqRoot, { owners: Set, sites: [], hasDecl: bool }>
  const unresolvedByProp = new Map(); // propName -> sites[]

  for (const s of sites) {
    if (!s.owners.length) {
      (unresolvedByProp.get(s.propName) || unresolvedByProp.set(s.propName, []).get(s.propName)).push(s);
      continue;
    }
    const root = uf.find(keyOf(s.owners[0], s.propName));
    let propMap = groupsByProp.get(s.propName);
    if (!propMap) { propMap = new Map(); groupsByProp.set(s.propName, propMap); }
    let grp = propMap.get(root);
    if (!grp) { grp = { root, owners: new Set(), sites: [], hasDecl: false }; propMap.set(root, grp); }
    for (const o of s.owners) grp.owners.add(o);
    if (s.isDecl) grp.hasDecl = true;
    grp.sites.push(s);
  }

  // Assign clean, deterministic canonical group keys!
  // If prop `a` has ONLY 1 owner group -> key is simply `a` (100% backward-compatible!).
  // If prop `a` has >=2 distinct equivalence classes (POLYMORPHIC!) -> keys are `<cleanOwner>.a` (e.g., `User.a`, `Order.a`)!
  const cleanOwnerLabel = (ownerStr) => ownerStr.replace(/^(?:class|cls|obj):/, '').replace(/[^A-Za-z0-9_$]/g, '_').slice(0, 24);
  const propGroups = []; // { key, propName, polymorphic, owners, siblings, sites, unresolvedSites }
  const siteToGroupKey = new Map(); // site -> canonical group key (or null if ambiguous)
  const ambiguousSites = []; // { site_id, propName, line, snippet, candidate_groups }

  let ambSeq = 0;
  for (const [propName, eqMap] of groupsByProp.entries()) {
    const groups = [...eqMap.values()];
    const hasAnyDecl = groups.some((g) => g.hasDecl);
    if (!isClosureOrMangledProp(propName, { closureInfo, declaredOnOwner: hasAnyDecl })) continue;

    const unresolved = unresolvedByProp.get(propName) || [];
    if (groups.length === 1) {
      // Monomorphic property — all sites (including unresolved receivers!) belong to this single group!
      const g = groups[0];
      const allSites = [...g.sites, ...unresolved];
      const sibs = new Set();
      for (const o of g.owners) {
        for (const sp of existingPropsByOwner.get(o) || []) if (sp !== propName) sibs.add(sp);
      }
      for (const st of allSites) siteToGroupKey.set(st, propName);
      propGroups.push({
        key: propName,
        propName,
        polymorphic: false,
        owners: [...g.owners],
        siblings: [...sibs].slice(0, 8),
        sites: allSites,
        existingOnOwners: new Set([...g.owners].flatMap((o) => [...(existingPropsByOwner.get(o) || [])])),
      });
    } else {
      // GENUINELY POLYMORPHIC PROPERTY (e.g. `User.a` vs `Order.a`)!
      const usedKeys = new Set();
      const candKeys = [];
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi];
        const firstOwner = [...g.owners].sort()[0] || `G${gi}`;
        let baseLabel = cleanOwnerLabel(firstOwner) || `G${gi}`;
        let gKey = `${baseLabel}.${propName}`;
        let suf = 2;
        while (usedKeys.has(gKey)) gKey = `${baseLabel}_${suf++}.${propName}`;
        usedKeys.add(gKey);
        candKeys.push(gKey);

        const sibs = new Set();
        for (const o of g.owners) {
          for (const sp of existingPropsByOwner.get(o) || []) if (sp !== propName) sibs.add(sp);
        }
        for (const st of g.sites) siteToGroupKey.set(st, gKey);
        propGroups.push({
          key: gKey,
          propName,
          polymorphic: true,
          owners: [...g.owners],
          siblings: [...sibs].slice(0, 8),
          sites: g.sites,
          existingOnOwners: new Set([...g.owners].flatMap((o) => [...(existingPropsByOwner.get(o) || [])])),
        });
      }
      // Expose unresolved member sites on polymorphic properties so the LLM can assign them via guided generation!
      for (const ust of unresolved) {
        const sid = `site_${ambSeq++}:${propName}@L${ust.line}`;
        const snip = normalizedCode && typeof ust.start === 'number'
          ? normalizedCode.slice(Math.max(0, ust.start - 35), Math.min(normalizedCode.length, ust.end + 45)).replace(/\s+/g, ' ').trim()
          : '';
        ambiguousSites.push({
          site_id: sid,
          prop: propName,
          line: ust.line,
          snippet: snip,
          candidates: candKeys,
          site: ust,
        });
      }
    }
  }

  // Also include mangled properties that appeared ONLY on unresolved receivers (e.g. imported objects `props._a`)
  for (const [propName, unresolved] of unresolvedByProp.entries()) {
    if (groupsByProp.has(propName)) continue;
    if (!isClosureOrMangledProp(propName, { closureInfo, declaredOnOwner: false })) continue;
    for (const st of unresolved) siteToGroupKey.set(st, propName);
    propGroups.push({
      key: propName,
      propName,
      polymorphic: false,
      owners: [],
      siblings: [],
      sites: unresolved,
      existingOnOwners: new Set(),
    });
  }

  // Record which sites access a wire-tainted receiver (`JSON.parse`, `JSON.stringify`, `res.json()`, `localStorage`, `event.data`)
  const wireTaintedSites = new Set();
  for (const s of sites) {
    if (s.path && t.isObjectExpression(s.path.parent) && wireTaintedObjects.has(s.path.parent)) {
      s.wireTainted = true;
      wireTaintedSites.add(s);
      continue;
    }
    const obj = s.kind === 'member' || s.kind === 'computed_str' ? s.path?.node?.object
      : s.kind === 'in_str' ? s.path?.node?.right
        : (s.isPattern && s.path?.parentPath?.parent ? (s.path.parentPath.parent.init || s.path.parentPath.parent.right) : null);
    if (obj && isWireSourceExpr(obj, s.path?.scope)) {
      s.wireTainted = true;
      wireTaintedSites.add(s);
    } else {
      s.wireTainted = false;
    }
  }

  return {
    closureInfo,
    propGroups: propGroups.map((g) => {
      const relOwners = getRelatedOwners(g.owners);
      const existingOnRelated = new Set(relOwners.flatMap((o) => [...(existingPropsByOwner.get(o) || [])]));
      return {
        ...g,
        relatedOwners: relOwners,
        existingOnRelatedOwners: existingOnRelated,
        wire_tainted: g.sites.some((s) => s.wireTainted),
      };
    }),
    siteToGroupKey,
    ambiguousSites,
    existingPropsByOwner,
    parentOwners,
    sites,
    wireTaintedCount: wireTaintedSites.size,
  };
}
