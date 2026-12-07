// Whole-file value flow: which objects and functions each expression may hold, which of them the
// rest of the world can reach, and through which keys. Flow-insensitive, field-sensitive Andersen
// analysis over abstract allocations (object/array literals, functions, classes, instances,
// prototypes), with `this`, prototype chains, getters, callbacks of common built-ins, iteration,
// spread and destructuring.
//
// Anything the analysis does not model is EXTERNAL (⊤): reads of globals and imports, results of
// unknown calls, parameters of functions the outside can call, caught exceptions. A value
// ESCAPES when it reaches the outside: an argument of an unknown call, a store into an external
// object or a global, an export, a thrown value, the return value of an escaped function, or a
// field of an escaped object. Escaped functions receive external arguments and `this`.
//
// Uses:
//  - property keys: a key may be renamed when every site that reads or writes it sees only
//    objects this file created, none of which escapes or is enumerated (reflection). Logging
//    (`console.*`) is not an escape: renamed keys only change what a log line shows;
//  - function names: which functions reach a `.name` read or a stringification. Escaped
//    functions are assumed not to be inspected by name outside the file.
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import { possibleTexts, possibleArgumentTexts, compiledReach, GLOBAL_OBJECT_NAMES } from './compiled_code.mjs';

const traverse = traverseMod.default || traverseMod;

const TOP = Object.freeze({ kind: 'top', id: -1 });

const ARRAY_CALLBACK = new Set(['forEach', 'map', 'filter', 'find', 'findLast', 'findIndex', 'findLastIndex', 'some', 'every', 'flatMap', 'sort', 'toSorted']);
const ARRAY_REDUCE = new Set(['reduce', 'reduceRight']);
const ARRAY_ELEMENT = new Set(['at', 'pop', 'shift', 'find', 'findLast']);
const ARRAY_COPY = new Set(['filter', 'slice', 'concat', 'reverse', 'toReversed', 'toSorted', 'sort', 'splice', 'flat', 'toSpliced', 'with']);
const ARRAY_ADD = new Set(['push', 'unshift', 'fill']);
const COLLECTION_ADD = new Set(['set', 'add']);
const COLLECTION_GET = new Set(['get', 'values', 'keys', 'entries']);
// Calls that neither keep nor expose their arguments' keys (they read primitives or nothing).
const PURE_METHODS = new Set(['includes', 'indexOf', 'lastIndexOf', 'join', 'has', 'delete', 'clear', 'toString', 'toFixed',
  'toLowerCase', 'toUpperCase', 'trim', 'split', 'replace', 'replaceAll', 'startsWith', 'endsWith', 'padStart', 'padEnd',
  'charAt', 'charCodeAt', 'codePointAt', 'substring', 'substr', 'localeCompare', 'test', 'exec', 'match', 'matchAll', 'repeat',
  'preventDefault', 'stopPropagation', 'getTime', 'toISOString', 'valueOf']);
const PURE_GLOBALS = new Set(['Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'clearTimeout', 'clearInterval', 'Symbol', 'BigInt']);
const PURE_STATICS = new Set(['Math', 'Number', 'Date', 'String', 'Array.isArray', 'Object.is']);
const REFLECTING_STATICS = new Set(['keys', 'values', 'entries', 'getOwnPropertyNames', 'getOwnPropertyDescriptors',
  'getOwnPropertyDescriptor', 'getOwnPropertySymbols', 'hasOwn', 'fromEntries', 'defineProperty', 'defineProperties', 'groupBy']);

export function analyzeValueFlow(ast, { budget = 40_000_000, cap = 96 } = {}) {
  let nextNode = 0;
  const pts = [];
  const succ = [];
  const loads = [];   // node -> [{key, dst}]
  const stores = [];  // node -> [{key, src}]
  const copies = [];  // node -> [dstAlloc]: copy every field of each value (spread, Object.assign)
  const onValue = []; // node -> [callback(value)] for calls and `new`
  const escNodes = []; // node -> true once whatever it holds escapes
  const work = [];
  const allocs = [];
  const fnAlloc = new Map();    // function node -> alloc
  const classAlloc = new Map(); // class node -> alloc
  const bindingNode = new Map();
  const node = () => { const n = nextNode++; pts[n] = new Set(); return n; };

  const fieldNodes = []; // node -> true for an object's field
  // Past the work budget the analysis widens: a value still being propagated escapes and arrives
  // as an external value. That costs precision only for what is still in flight, and the rest of
  // the propagation is bounded by the size of the graph.
  let widened = false;
  // A node that comes to hold more than `cap` values (a helper every class or object passes
  // through) is widened on its own: what it holds escapes, and from then on it holds TOP. Without
  // this one context-insensitive helper multiplies its values into every site it reaches.
  const capped = [];
  const uncapped = [];
  let cappedNodes = 0;
  const add = (n, v) => {
    if (v !== TOP && typeof v === 'object' && !v.native && !v.moduleFactory) {
      if (widened || capped[n]) { escapeValue(v); v = TOP; }
      else if (pts[n].size >= cap && !uncapped[n]) {
        capped[n] = true;
        cappedNodes++;
        for (const x of pts[n]) if (x !== TOP && !x.native && !x.moduleFactory) escapeValue(x);
        escapeValue(v);
        v = TOP;
      }
    }
    if (v !== TOP && fieldNodes[n] && (v.fn || v.cls)) v.inField = true;
    // An escaped object is the outside's to change: from here on it flows as an external value.
    // (Its functions escape with it; see `nameObservedFunctions` for what that hides.)
    if (v !== TOP && v.escaped && !v.paramNodes && !v.cls) v = TOP;
    if (pts[n].has(v)) return;
    pts[n].add(v);
    work.push(n, v); // pairs, flat
    if (escNodes[n]) escapeValue(v);
  };
  const edge = (from, to) => {
    if (from === to) return;
    (succ[from] ||= new Set());
    if (succ[from].has(to)) return;
    succ[from].add(to);
    for (const v of pts[from]) add(to, v);
  };
  const alloc = (kind, astNode = null, extra = {}) => {
    const a = { kind, node: astNode, id: allocs.length, fields: new Map(), escaped: false, dynamic: false, protoNode: null, copiesTo: [], copiedFrom: [], ...extra };
    allocs.push(a);
    return a;
  };
  const field = (a, key) => {
    let n = a.fields.get(key);
    if (n === undefined) {
      n = node();
      fieldNodes[n] = true;
      a.fields.set(key, n);
      if (key !== '*') edge(n, field(a, '*'));
      for (const dst of a.copiesTo) if (key !== '*') edge(n, field(dst, key));
      if (key === '?' && a.loadedInto) for (const dst of a.loadedInto) edge(n, dst);
      if (a.escaped) escapeNode(n);
    }
    return n;
  };
  const registered = new Set(); // `${base} ${key} ${dst}`: each load and store is recorded once
  const load = (base, key, dst) => {
    const tag = `l${base} ${key} ${dst}`;
    if (registered.has(tag)) return;
    registered.add(tag);
    (loads[base] ||= []).push({ key, dst });
    for (const v of pts[base]) applyLoad(v, key, dst);
  };
  const applyLoad = (v, key, dst) => {
    if (v === TOP) { add(dst, TOP); return; }
    if (typeof v !== 'object') return;
    // A built-in object: `toString` of `Function.prototype` (or of any function) is the source-text
    // reader; anything else it holds is the environment's.
    if (v.native) { add(dst, key === 'toString' && v === functionProto ? functionToString : TOP); return; }
    if (key === 'toString' && (v.fn || v.cls) && !v.fields.has('toString')) add(dst, functionToString);
    edge(field(v, key), dst);
    // A value stored under a key the analysis could not read may be what any named key holds
    // (connected when such a store first happens; see `field`).
    if (key !== '*' && key !== '?') {
      (v.loadedInto ||= new Set()).add(dst);
      const unknown = v.fields.get('?');
      if (unknown !== undefined) edge(unknown, dst);
    }
    if (v.protoNode !== null && key !== '*') load(v.protoNode, key, dst);
  };
  // A store may run a setter anywhere in the receiver's prototype chain, which can hand the value
  // to anyone. Values stored under a key some setter has escape (a setter's parameter is not
  // followed: merging every store of a key into it would merge points-to sets program-wide).
  const storedUnder = new Map();
  // (A summary, not a place values flow through: it is never capped.)
  const storeFeed = (key) => { let n = storedUnder.get(key); if (n === undefined) { n = node(); uncapped[n] = true; storedUnder.set(key, n); } return n; };
  let computedSetter = false;
  const store = (base, key, src) => {
    if (key !== '?' && key !== '*') edge(src, storeFeed(key));
    const tag = `s${base} ${key} ${src}`;
    if (registered.has(tag)) return;
    registered.add(tag);
    (stores[base] ||= []).push({ key, src });
    for (const v of pts[base]) applyStore(v, key, src);
  };
  const hasSetter = (v, seen = new Set()) => {
    if (typeof v !== 'object' || v === TOP || seen.has(v)) return false;
    seen.add(v);
    if (v.setter) return true;
    return v.protoNode !== null && [...pts[v.protoNode]].some((p) => hasSetter(p, seen));
  };
  const applyStore = (v, key, src) => {
    if (v === TOP || v.native) { escapeNode(src); return; }
    if (typeof v !== 'object') return;
    edge(src, field(v, key));
    // A store under a computed key may hit any of the object's setters.
    if ((key === '?' || computedSetter) && hasSetter(v)) escapeNode(src);
  };
  const copyInto = (src, dstAlloc) => {
    (copies[src] ||= []).push(dstAlloc);
    for (const v of pts[src]) applyCopy(v, dstAlloc);
  };
  const applyCopy = (v, dstAlloc) => {
    if (v === TOP || v.native) { add(field(dstAlloc, '?'), TOP); dstAlloc.unknownKeys = true; return; }
    if (typeof v !== 'object' || v.copiesTo.includes(dstAlloc)) return;
    v.copiesTo.push(dstAlloc);
    // A copy carries the source's keys: whatever the outside does with the copy, it does with them.
    dstAlloc.copiedFrom.push(v);
    if (dstAlloc.escaped) escapeValue(v);
    for (const [key, n] of v.fields) if (key !== '*') edge(n, field(dstAlloc, key));
  };
  const whenValue = (n, fn) => { (onValue[n] ||= []).push(fn); for (const v of pts[n]) fn(v); };

  // Escape.
  function escapeNode(n) {
    if (escNodes[n]) return;
    escNodes[n] = true;
    for (const v of pts[n]) escapeValue(v);
  }
  function escapeValue(v) {
    if (v === TOP || typeof v !== 'object' || v.escaped || v.native) return;
    v.escaped = true;
    for (const n of v.fields.values()) escapeNode(n);
    for (const src of v.copiedFrom) escapeValue(src);
    if (v.protoNode !== null) escapeNode(v.protoNode);
    if (v.paramNodes) {
      // The outside may call it with anything (an arrow's `this` is not the caller's to choose).
      for (const p of v.paramNodes) add(p, TOP);
      if (!v.arrow) add(v.thisNode, TOP);
      add(v.argumentsNode, TOP);
      escapeNode(v.retNode);
    }
    if (v.cls) {
      // The outside may construct it and hold instances of its own.
      add(v.instancesNode, TOP);
      for (const p of v.ctor.paramNodes) add(p, TOP);
      escapeNode(v.instancesNode);
    }
  }

  let steps = 0;
  const run = () => {
    while (work.length) {
      let v = work.pop();
      const n = work.pop();
      if (v !== TOP && v.escaped && !v.paramNodes && !v.cls) { add(n, TOP); v = TOP; }
      // Past the budget, widen (what remains is bounded by the size of the graph); should even that
      // run away, give up.
      if (++steps > budget) widened = true;
      if (steps > 4 * budget + 20 * nextNode) { hazard ||= 'analysis_budget'; work.length = 0; return; }
      for (const to of succ[n] || []) add(to, v);
      for (const { key, dst } of loads[n] || []) applyLoad(v, key, dst);
      for (const { key, src } of stores[n] || []) applyStore(v, key, src);
      for (const dst of copies[n] || []) applyCopy(v, dst);
      for (const fn of onValue[n] || []) fn(v);
    }
  };

  // ---- functions, classes, scopes -------------------------------------------------------------
  const topNode = node();
  add(topNode, TOP);
  const externalThis = topNode;
  let hazard = null; // the analysis did not finish: nothing can be trusted
  // Built-ins the analysis needs by identity: `Function.prototype` and its `toString`, which reads a
  // function's source text (what it is called on is stringified).
  const functionProto = alloc('object', null, { native: true });
  const functionToString = alloc('function', null, { native: true, builtin: 'toString', fn: null, paramNodes: [],
    thisNode: node(), retNode: node(), argumentsNode: node() });
  const isScript = ast.program?.sourceType !== 'module';
  let programPath = null;

  const functionOf = (fnPath) => {
    let a = fnAlloc.get(fnPath.node);
    if (a) return a;
    a = alloc('function', fnPath.node, { fn: fnPath, paramNodes: [], thisNode: null, retNode: node(), argumentsNode: node() });
    fnAlloc.set(fnPath.node, a);
    a.paramNodes = fnPath.node.params.map(() => node());
    a.arrow = fnPath.isArrowFunctionExpression();
    // Arrows take `this` from where they are written.
    a.thisNode = fnPath.isArrowFunctionExpression() ? thisAt(fnPath.parentPath) : node();
    if (!fnPath.isArrowFunctionExpression() && !fnPath.isClassMethod() && !fnPath.isObjectMethod() && !fnPath.node.async && !fnPath.node.generator) {
      const proto = alloc('prototype', fnPath.node);
      add(field(a, 'prototype'), proto);
    }
    return a;
  };
  const thisAt = (path) => {
    const fn = path.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock());
    if (!fn) return externalThis;
    if (fn.isFunction()) return functionOf(fn).thisNode;
    const cls = classOf(fn.parentPath.parentPath);
    return fn.node.static ? clsNode(cls) : cls.instancesNode;
  };
  const clsNodes = new Map();
  const clsNode = (cls) => { let n = clsNodes.get(cls); if (n === undefined) { n = node(); clsNodes.set(cls, n); add(n, cls); } return n; };
  function classOf(classPath) {
    let c = classAlloc.get(classPath.node);
    if (c) return c;
    c = alloc('class', classPath.node, { cls: classPath, instancesNode: node(), ctor: null });
    classAlloc.set(classPath.node, c);
    const proto = alloc('prototype', classPath.node);
    add(field(c, 'prototype'), proto);
    const ctorPath = classPath.get('body.body').find((m) => m.isClassMethod({ kind: 'constructor' }));
    c.ctor = ctorPath ? functionOf(ctorPath) : { paramNodes: [], thisNode: node(), retNode: node(), argumentsNode: node(), implicit: true };
    edge(c.instancesNode, c.ctor.thisNode);
    // Static members are inherited: the class's own prototype is its superclass.
    if (classPath.node.superClass) c.protoNode = ev(classPath.get('superClass'));
    return c;
  }
  const bindingOf = (path, name) => path.scope.getBinding(name);
  const varNode = (binding) => {
    let n = bindingNode.get(binding);
    if (n === undefined) { n = node(); bindingNode.set(binding, n); }
    return n;
  };
  const keyOf = (n, computed) => {
    if (!computed) return t.isIdentifier(n) || t.isPrivateName(n) ? (n.name ?? n.id?.name) : t.isStringLiteral(n) ? n.value : t.isNumericLiteral(n) ? '[]' : null;
    if (t.isStringLiteral(n)) return n.value;
    if (t.isNumericLiteral(n)) return '[]';
    // A key written as a template is followed like any key (its site is never edited).
    if (t.isTemplateLiteral(n) && !n.expressions.length) return n.quasis[0].value.cooked;
    return null;
  };
  const pinned = new Map(); // key -> why its text must stay everywhere (a site of unknown receiver)
  // A key site: the key's text in the source (an identifier or string literal a rename edits), or
  // a pin when the text cannot be edited (a template).
  const site = (key, recv, keyNode, extra = {}) => {
    const editable = keyNode && (t.isIdentifier(keyNode) || t.isStringLiteral(keyNode)) && keyNode.start != null;
    const s = { key, recv, node: editable ? keyNode : null, ...extra };
    if (!editable && keyNode && t.isTemplateLiteral(keyNode)) s.pin = 'key_in_template';
    sites.push(s);
    return s;
  };
  // Code compiled from strings in the global scope (`Function`, indirect `eval`, string timers)
  // sees none of the file's local bindings: it gets what it is handed (which escapes, as it is an
  // unknown function) and the globals, which in a script include the top-level bindings. What
  // the code can be is traced (see compiled_code.mjs); it then reaches only the names it uses.
  let reachesGlobals = false;
  const globalNamesReached = new Set();
  const globalCode = (reach) => {
    if (!reach || !reach.names || !reach.globalNames) { reachesGlobals = true; return; }
    for (const n of reach.names) globalNamesReached.add(n);
    for (const n of reach.globalNames) globalNamesReached.add(n);
  };
  const textVariants = (argPath) => { const texts = argPath ? possibleTexts(argPath) : ['']; return texts && texts.map((x) => [x]); };
  // `'k' in o`, `o.hasOwnProperty('k')`: a test of one key, written as a string, on `o`'s objects.
  const testsKey = (keyPath, objNode) => {
    if (keyPath?.isStringLiteral()) {
      if (objNode != null) site(keyPath.node.value, objNode, keyPath.node);
      else pinned.set(keyPath.node.value, 'key_in_string');
    } else if (objNode != null) reflected.push(objNode);
  };
  // In a script, `var`/function declarations at the top level are properties of the global object:
  // `window.x` is the binding `x`.
  const globalObjectRef = (objPath) => isScript && ((objPath.isIdentifier() && GLOBAL_OBJECT_NAMES.has(objPath.node.name) && !bindingOf(objPath, objPath.node.name))
    || (objPath.isThisExpression() && !objPath.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClass())));
  const topLevelBinding = (name) => {
    const b = programPath?.scope.getOwnBinding(name);
    return b && (b.kind === 'var' || b.kind === 'hoisted') ? b : null;
  };
  // The top-level bindings `window[expr]` / `window.k` may name (null: any).
  const globalObjectKeys = (memberPath) => {
    const n = memberPath.node;
    if (!n.computed) return t.isIdentifier(n.property) ? [n.property.name] : null;
    return possibleTexts(memberPath.get('property'));
  };

  // Property sites, for the key query.
  const sites = []; // {key, recv: node}
  const nameReads = [];
  const nameReadsLocal = []; // reads under an unknown key: only functions the flow brings count
  const stringified = [];
  const reflected = []; // nodes whose objects are enumerated

  // ---- expressions --------------------------------------------------------------------------------
  // Returns a node holding the values `path` may evaluate to.
  const evals = new Map();
  function ev(path) {
    if (!path?.node) { const n = node(); return n; }
    const cached = evals.get(path.node);
    if (cached !== undefined) return cached;
    // A reference reads its variable's node itself (a copy per reference multiplies the work of
    // every variable by its uses).
    const e = path.node;
    let direct;
    if (t.isIdentifier(e) && e.name !== 'undefined') {
      const b = bindingOf(path, e.name);
      if (b && reqBindings.has(b)) { requireUsed(path); direct = topNode; }
      else if (b) direct = varNode(b);
    }
    else if (t.isThisExpression(e)) direct = thisAt(path);
    if (direct !== undefined) { evals.set(e, direct); return direct; }
    const n = node();
    evals.set(path.node, n);
    evalInto(path, n);
    return n;
  }
  function evalInto(path, out) {
    const e = path.node;
    if (t.isIdentifier(e)) {
      if (e.name === 'undefined') return;
      const b = bindingOf(path, e.name);
      if (b) edge(varNode(b), out);
      else if (e.name === 'eval' || e.name === 'Function') {
        // Reading `Function.prototype`, `x instanceof Function` or `typeof eval` compiles nothing;
        // any other use may hand the compiler to code the analysis cannot see.
        const parent = path.parentPath;
        const harmless = (parent.isMemberExpression({ object: e }) && !parent.node.computed && parent.node.property.name === 'prototype')
          || (parent.isBinaryExpression({ operator: 'instanceof', right: e })) || parent.isUnaryExpression({ operator: 'typeof' })
          || ((parent.isCallExpression() || parent.isNewExpression()) && parent.node.callee === e);
        if (!harmless) globalCode(null);
        add(out, TOP);
      }
      else if (e.name === 'arguments') {
        const fn = path.findParent((p) => p.isFunction() && !p.isArrowFunctionExpression());
        edge(fn ? functionOf(fn).argumentsNode : topNode, out);
      } else add(out, TOP);
      return;
    }
    if (t.isThisExpression(e)) { edge(thisAt(path), out); return; }
    if (t.isSuper(e)) { edge(thisAt(path), out); return; }
    if (t.isLiteral(e) && !t.isTemplateLiteral(e)) return;
    if (t.isTemplateLiteral(e)) { for (const x of path.get('expressions')) stringified.push(ev(x)); return; }
    if (t.isFunction(e)) { add(out, functionOf(path)); declareParams(path); return; }
    if (t.isClass(e)) { add(out, classOf(path)); return; }
    if (t.isObjectExpression(e)) { add(out, objectLiteral(path)); return; }
    if (t.isArrayExpression(e)) {
      const arr = alloc('array', e);
      for (const el of path.get('elements')) {
        if (!el.node) continue;
        if (el.isSpreadElement()) load(ev(el.get('argument')), '[]', field(arr, '[]'));
        else edge(ev(el), field(arr, '[]'));
      }
      add(out, arr);
      return;
    }
    if (t.isMemberExpression(e) || t.isOptionalMemberExpression(e)) {
      if (t.isIdentifier(e.object, { name: 'Function' }) && !bindingOf(path, 'Function') && keyOf(e.property, e.computed) === 'prototype') { add(out, functionProto); return; }
      const obj = ev(path.get('object'));
      const key = keyOf(e.property, e.computed);
      if (globalObjectRef(path.get('object'))) {
        const names = globalObjectKeys(path);
        if (names) for (const k of names) { const b = topLevelBinding(k); if (b) edge(varNode(b), out); }
        else reachesGlobals = true;
      }
      if (key === null) {
        // A computed key may be `name` or `toString` (of a function: its name or source text).
        const texts = possibleTexts(path.get('property'));
        if (!texts) { nameReadsLocal.push(obj); stringified.push(obj); }
        else {
          if (texts.includes('name')) nameReads.push(obj);
          if (texts.includes('toString')) stringified.push(obj);
        }
        reflected.push(obj); load(obj, '*', out); ev(path.get('property'));
        return;
      }
      if (!t.isPrivateName(e.property)) site(key, obj, e.property);
      if (key === 'name') nameReads.push(obj);
      // `globalThis.eval` read as a value is an indirect eval of unknown code.
      if ((key === 'eval' || key === 'Function') && t.isIdentifier(e.object) && !bindingOf(path, e.object.name)) globalCode(null);
      load(obj, key, out);
      return;
    }
    if (t.isCallExpression(e) || t.isOptionalCallExpression(e) || t.isNewExpression(e)) { call(path, out); return; }
    if (t.isTaggedTemplateExpression(e)) { const f = ev(path.get('tag')); escapeAll(path.get('quasi.expressions')); unknownCall(f, out); return; }
    if (t.isAssignmentExpression(e)) {
      const right = ev(path.get('right'));
      if (e.operator === '=' || e.operator === '||=' || e.operator === '&&=' || e.operator === '??=') {
        assign(path.get('left'), right);
        edge(right, out);
        if (e.operator !== '=') edge(ev(path.get('left')), out);
      } else {
        if (e.operator === '+=') stringified.push(right);
        ev(path.get('left'));
      }
      return;
    }
    if (t.isConditionalExpression(e)) { ev(path.get('test')); edge(ev(path.get('consequent')), out); edge(ev(path.get('alternate')), out); return; }
    if (t.isLogicalExpression(e)) { edge(ev(path.get('left')), out); edge(ev(path.get('right')), out); return; }
    if (t.isSequenceExpression(e)) { const all = path.get('expressions'); all.forEach((x, i) => { const v = ev(x); if (i === all.length - 1) edge(v, out); }); return; }
    if (t.isAwaitExpression(e) || t.isParenthesizedExpression(e) || t.isTSAsExpression(e) || t.isTSNonNullExpression(e) || t.isTypeCastExpression(e)) {
      edge(ev(path.get(t.isAwaitExpression(e) ? 'argument' : 'expression')), out); return;
    }
    if (t.isYieldExpression(e)) {
      const fn = path.getFunctionParent();
      if (e.argument) {
        const v = ev(path.get('argument'));
        if (fn) (e.delegate ? load(v, '[]', field(generatorOf(fn), '[]')) : edge(v, field(generatorOf(fn), '[]')));
      }
      add(out, TOP); // what `next(x)` sends in
      return;
    }
    if (t.isUnaryExpression(e)) {
      const v = ev(path.get('argument'));
      if (e.operator === 'delete' && (t.isMemberExpression(e.argument))) { /* the member site was recorded */ }
      void v;
      return;
    }
    if (t.isBinaryExpression(e)) {
      const l = ev(path.get('left'));
      const r = ev(path.get('right'));
      if (e.operator === '+') { stringified.push(l, r); }
      if (e.operator === 'in') testsKey(path.get('left'), r);
      if (e.operator === 'instanceof') { /* reads prototype; no keys */ }
      return;
    }
    if (t.isUpdateExpression(e)) { ev(path.get('argument')); return; }
    if (t.isJSXElement(e) || t.isJSXFragment(e)) { jsx(path); add(out, TOP); return; }
    if (t.isMetaProperty(e) || t.isImport(e)) { add(out, TOP); return; }
    if (t.isClassPrivateProperty?.(e)) return;
    // Anything else: evaluate children for their effects, and treat the value as external.
    path.traverse({
      Expression(p) { ev(p); p.skip(); },
      Function(p) { p.skip(); },
    });
    add(out, TOP);
  }

  // A setter's parameter may be anything; what is stored through it escapes (see `store`).
  function setter(key, f, holder) {
    if (holder) holder.setter = true;
    if (f.paramNodes[0] !== undefined) add(f.paramNodes[0], TOP);
    if (key === null) computedSetter = true; else escapeNode(storeFeed(key));
  }

  const generators = new Map();
  const generatorOf = (fnPath) => {
    let g = generators.get(fnPath.node);
    if (!g) { g = alloc('array', fnPath.node); generators.set(fnPath.node, g); }
    return g;
  };

  function objectLiteral(path) {
    const obj = alloc('object', path.node);
    for (const p of path.get('properties')) {
      if (p.isSpreadElement()) { copyInto(ev(p.get('argument')), obj); continue; }
      const key = keyOf(p.node.key, p.node.computed);
      if (key === null) { ev(p.get('key')); obj.dynamic = true; }
      else site(key, (() => { const n = node(); add(n, obj); return n; })(), p.node.key, { shorthand: Boolean(p.node.shorthand), literal: path.node });
      if (p.isObjectProperty()) edge(ev(p.get('value')), field(obj, key ?? '?'));
      else if (p.isObjectMethod()) {
        const f = functionOf(p);
        declareParams(p);
        const self = node(); add(self, obj); edge(self, f.thisNode);
        if (p.node.kind === 'get') edge(f.retNode, field(obj, key ?? '?'));
        else if (p.node.kind === 'set') setter(key, f, obj);
        else add(field(obj, key ?? '?'), f);
      }
    }
    return obj;
  }

  function declareParams(fnPath) {
    const f = functionOf(fnPath);
    if (f.declared) return;
    f.declared = true;
    fnPath.get('params').forEach((param, i) => {
      if (param.isRestElement()) {
        const rest = alloc('array', param.node);
        add(f.paramNodes[i], rest);
        f.restIndex = i;
        f.restAlloc = rest;
        assign(param.get('argument'), f.paramNodes[i]);
      } else assign(param, f.paramNodes[i]);
    });
    if (t.isExpression(fnPath.node.body)) edge(ev(fnPath.get('body')), f.retNode);
    if (fnPath.node.generator) add(f.retNode, generatorOf(fnPath));
  }

  // JSX hands its attributes, children and components to the framework: all of them are external.
  // An attribute name is a key of a props object (or a DOM attribute) the outside reads.
  function jsx(path) {
    const element = (p) => {
      const name = p.node.openingElement.name;
      if (t.isJSXIdentifier(name) && /^[A-Z]/.test(name.name)) { const b = bindingOf(p, name.name); if (b) escapeNode(varNode(b)); }
      else if (t.isJSXMemberExpression(name)) {
        let root = name;
        while (t.isJSXMemberExpression(root)) root = root.object;
        const b = t.isJSXIdentifier(root) ? bindingOf(p, root.name) : null;
        if (b) escapeNode(varNode(b));
      }
    };
    if (path.isJSXElement()) element(path);
    path.traverse({
      JSXAttribute(p) {
        if (t.isJSXIdentifier(p.node.name)) sites.push({ key: p.node.name.name, recv: topNode, node: null });
        const v = p.get('value');
        if (v.isJSXExpressionContainer()) escapeNode(ev(v.get('expression')));
      },
      JSXSpreadAttribute(p) { escapeNode(ev(p.get('argument'))); },
      JSXExpressionContainer(p) { if (!p.parentPath.isJSXAttribute() && !p.get('expression').isJSXEmptyExpression()) escapeNode(ev(p.get('expression'))); },
      JSXElement(p) { element(p); },
      Function(p) { p.skip(); },
    });
  }


  const escapeAll = (paths) => { for (const p of paths) escapeNode(ev(p)); };
  const unknownCall = (_calleeNode, out) => add(out, TOP);

  // ---- assignments and patterns ----------------------------------------------------------------
  function assign(target, from) {
    const n = target.node;
    if (!n) return;
    if (t.isIdentifier(n)) {
      const b = bindingOf(target, n.name);
      if (b) edge(from, varNode(b));
      else escapeNode(from); // a global
      return;
    }
    if (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) {
      // The bundle runtime keeping its module map and cache (`r.m = modules`): modelled below.
      if (webpack && t.isIdentifier(n.object) && reqBindings.has(bindingOf(target, n.object.name))
          && ['m', 'c'].includes(keyOf(n.property, n.computed))) return;
      const obj = ev(target.get('object'));
      const key = keyOf(n.property, n.computed);
      if (globalObjectRef(target.get('object'))) {
        const names = globalObjectKeys(target);
        if (names) for (const k of names) { const b = topLevelBinding(k); if (b) edge(from, varNode(b)); }
        else reachesGlobals = true;
      }
      if (key === null) { ev(target.get('property')); reflected.push(obj); store(obj, '?', from); return; }
      // Sloppy-mode `arguments[i] = v` writes the parameter.
      if (t.isIdentifier(n.object, { name: 'arguments' }) && !bindingOf(target, 'arguments')) {
        const fn = target.findParent((p) => p.isFunction() && !p.isArrowFunctionExpression());
        if (fn) for (const p of functionOf(fn).paramNodes) edge(from, p);
      }
      if (!t.isPrivateName(n.property)) site(key, obj, n.property, { write: true });
      store(obj, key, from);
      return;
    }
    if (t.isObjectPattern(n)) {
      for (const p of target.get('properties')) {
        if (p.isRestElement()) {
          const rest = alloc('object', p.node);
          copyInto(from, rest);
          const r = node(); add(r, rest);
          assign(p.get('argument'), r);
          continue;
        }
        const key = keyOf(p.node.key, p.node.computed);
        const v = node();
        if (key === null) { ev(p.get('key')); reflected.push(from); load(from, '*', v); }
        else { site(key, from, p.node.key, { shorthand: Boolean(p.node.shorthand) }); load(from, key, v); }
        assign(p.get('value'), v);
      }
      return;
    }
    if (t.isArrayPattern(n)) {
      for (const el of target.get('elements')) {
        if (!el.node) continue;
        const v = node();
        load(from, '[]', v);
        if (el.isRestElement()) {
          const rest = alloc('array', el.node);
          edge(v, field(rest, '[]'));
          const r = node(); add(r, rest);
          assign(el.get('argument'), r);
        } else assign(el, v);
      }
      return;
    }
    if (t.isAssignmentPattern(n)) {
      const merged = node();
      edge(from, merged);
      edge(ev(target.get('right')), merged);
      assign(target.get('left'), merged);
      return;
    }
    if (t.isRestElement(n)) { assign(target.get('argument'), from); return; }
    ev(target);
  }

  // ---- calls ----------------------------------------------------------------------------------
  function call(path, out) {
    const e = path.node;
    const isNew = t.isNewExpression(e);
    const calleePath = path.get('callee');
    const args = path.get('arguments');
    const argNodes = args.map((a) => (a.isSpreadElement() ? null : ev(a)));
    const spreads = args.map((a) => (a.isSpreadElement() ? ev(a.get('argument')) : null));
    const callee = calleePath.node;

    if (t.isImport(callee)) { escapeAll(args); add(out, TOP); return; }
    // The runtime running a factory is modelled by `linkWebpackModules`.
    if (webpack && path.node === webpack.call) { add(out, TOP); return; }
    if (webpack && webpackCall(path, out)) return;
    // Compiled code. `Function` (and an indirect eval) compiles global code; a direct `eval` runs in
    // this scope and reaches the bindings it names (all of them when its text is unknown).
    const compileGlobal = (kind) => {
      globalCode(compiledReach(kind === 'function' ? possibleArgumentTexts(args) : textVariants(args[0]), kind));
      add(out, TOP);
    };
    const globalObject = (n) => t.isIdentifier(n) && !bindingOf(calleePath, n.name);
    if (t.isIdentifier(callee, { name: 'eval' }) && !bindingOf(calleePath, 'eval')) { directEval(path, argNodes, out); return; }
    if ((t.isIdentifier(callee, { name: 'Function' }) && !bindingOf(calleePath, 'Function'))
        || (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'Function' }) && globalObject(callee.object))) {
      compileGlobal('function');
      return;
    }
    if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'eval' }) && globalObject(callee.object) && !isNew) {
      compileGlobal('script');
      return;
    }

    const memberName = (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) ? keyOf(callee.property, callee.computed) : null;
    const staticOf = (t.isMemberExpression(callee) && t.isIdentifier(callee.object) && !bindingOf(calleePath, callee.object.name)) ? callee.object.name : null;
    const isMember = t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee);
    // The receiver is passed whether or not the method's key can be read (`o[Symbol.iterator]()`).
    const recv = isMember ? ev(calleePath.get('object')) : null;
    // `x.constructor('code')` is the Function constructor for any function `x`.
    if (memberName === 'constructor' && !isNew && args.length) { compileGlobal('function'); escapeAll(args); return; }
    if (t.isSuper(callee)) { superCall(path, argNodes, spreads); return; }
    const allArgs = () => { const n = node(); argNodes.forEach((a) => a !== null && edge(a, n)); spreads.forEach((s) => s !== null && load(s, '[]', n)); return n; };

    // Static built-ins.
    if (staticOf && !isNew) {
      const qualified = `${staticOf}.${memberName}`;
      if (staticOf === 'Object' && memberName === 'hasOwn') { testsKey(args[1], argNodes[0]); return; }
      if (staticOf === 'Object' && REFLECTING_STATICS.has(memberName)) {
        for (const a of argNodes) if (a !== null) reflected.push(a);
        if (memberName === 'keys' || memberName === 'getOwnPropertyNames') return;
        if (memberName === 'defineProperty' && argNodes[0] != null && argNodes[2] != null) {
          // The descriptor's value, or its getter's result, is what the key then holds; a setter
          // receives what is stored there.
          const key = args[1] ? keyOf(args[1].node, true) : null;
          if (key === null && args[1]) reflected.push(argNodes[0]);
          else if (key !== null) site(key, argNodes[0], args[1].node, { write: true });
          const holds = node();
          whenValue(argNodes[0], (v) => { if (v === TOP) escapeNode(holds); else if (typeof v === 'object') edge(holds, field(v, key ?? '?')); });
          load(argNodes[2], 'value', holds);
          const g = node(); load(argNodes[2], 'get', g); callbackOf(g, [], holds); whenValue(g, (v) => { if (typeof v === 'object' && v.thisNode) edge(argNodes[0], v.thisNode); });
          const st = node(); load(argNodes[2], 'set', st);
          whenValue(st, (v) => { if (typeof v === 'object' && v !== TOP && v.paramNodes) { setter(key, v); whenValue(argNodes[0], (o) => { if (typeof o === 'object' && o !== TOP) o.setter = true; }); } });
          edge(argNodes[0], out);
          return;
        }
        if (memberName === 'defineProperty' || memberName === 'defineProperties') { escapeAll(args.slice(2)); if (argNodes[0] !== null) edge(argNodes[0], out); return; }
        if (memberName === 'fromEntries' || memberName === 'groupBy') {
          // An object whose keys come from data: every value sits under an unknown key.
          const o = alloc('object', e); o.dynamic = true;
          if (argNodes[0] != null) {
            if (memberName === 'fromEntries') { const pair = node(); load(argNodes[0], '[]', pair); load(pair, '[]', field(o, '?')); }
            else { const group = alloc('array', e); load(argNodes[0], '[]', field(group, '[]')); add(field(o, '?'), group); }
          }
          if (memberName === 'groupBy' && argNodes[1] != null) callbackOf(argNodes[1], [() => { const n = node(); load(argNodes[0] ?? topNode, '[]', n); return n; }], node());
          add(out, o);
          return;
        }
        // values/entries: arrays (of pairs) holding the values.
        const arr = alloc('array', e);
        for (const a of argNodes) if (a !== null) load(a, '*', field(arr, '[]'));
        if (memberName === 'entries') { const pair = alloc('array', e); load(argNodes[0] ?? topNode, '*', field(pair, '[]')); add(field(arr, '[]'), pair); }
        add(out, arr);
        return;
      }
      if (staticOf === 'Object' && memberName === 'assign') {
        const target = argNodes[0];
        if (target !== null && target !== undefined) {
          // The sources meet in one summary per call, which is copied into each target (copying
          // every source into every target multiplies them in shared helpers).
          const merged = alloc('object', e);
          argNodes.slice(1).forEach((s) => s !== null && copyInto(s, merged));
          spreads.slice(1).forEach((s) => { if (s !== null) { const el = node(); load(s, '[]', el); copyInto(el, merged); } });
          whenValue(target, (v) => { if (v === TOP) escapeValue(merged); else if (typeof v === 'object') applyCopy(merged, v); });
          edge(target, out);
        }
        return;
      }
      if (staticOf === 'Object' && (memberName === 'freeze' || memberName === 'seal' || memberName === 'preventExtensions')) { if (argNodes[0] != null) edge(argNodes[0], out); return; }
      if (staticOf === 'Object' && memberName === 'create') { const o = alloc('object', e); if (argNodes[0] != null) { const p = node(); edge(argNodes[0], p); o.protoNode = p; } if (args[1]) escapeNode(argNodes[1]); add(out, o); return; }
      if (staticOf === 'Array' && (memberName === 'from' || memberName === 'of')) {
        const arr = alloc('array', e);
        if (memberName === 'of') argNodes.forEach((a) => a !== null && edge(a, field(arr, '[]')));
        else if (argNodes[0] != null) {
          const mapper = argNodes[1];
          if (mapper != null) callbackOf(mapper, [() => { const n = node(); load(argNodes[0], '[]', n); return n; }], field(arr, '[]'));
          else load(argNodes[0], '[]', field(arr, '[]'));
        }
        add(out, arr);
        return;
      }
      if (staticOf === 'Promise' && ['resolve', 'all', 'allSettled', 'race', 'any'].includes(memberName)) {
        if (memberName === 'resolve') { if (argNodes[0] != null) edge(argNodes[0], out); return; }
        const arr = alloc('array', e);
        if (argNodes[0] != null) load(argNodes[0], '[]', field(arr, '[]'));
        add(out, memberName === 'all' || memberName === 'allSettled' ? arr : TOP);
        if (memberName !== 'all') add(field(arr, '[]'), TOP);
        return;
      }
      if (staticOf === 'JSON' && memberName === 'parse') { if (argNodes[1] != null) escapeNode(argNodes[1]); add(out, TOP); return; }
      if (PURE_STATICS.has(staticOf) || PURE_STATICS.has(qualified)) return;
    }
    // Logging shows values to a person; renamed keys there change what is printed, nothing else.
    if (staticOf === 'console' && !isNew) return;
    if (!isNew && t.isIdentifier(callee) && !bindingOf(calleePath, callee.name) && PURE_GLOBALS.has(callee.name)) { argNodes.forEach((a) => a !== null && stringified.push(a)); return; }
    if (!isNew && t.isIdentifier(callee) && !bindingOf(calleePath, callee.name) && (callee.name === 'setTimeout' || callee.name === 'setInterval' || callee.name === 'queueMicrotask' || callee.name === 'requestAnimationFrame')) {
      // A string is evaluated as global code.
      const texts = args[0] ? possibleTexts(args[0]) : null;
      if (texts) { globalCode(compiledReach(texts.map((x) => [x]), 'script')); return; }
      if (args[0] && (args[0].isStringLiteral() || args[0].isTemplateLiteral() || args[0].isBinaryExpression())) { globalCode(null); return; }
      if (args[0] && !args[0].isFunction() && !args[0].isIdentifier() && !args[0].isMemberExpression() && !args[0].isCallExpression()) globalCode(null);
      if (argNodes[0] != null) callbackOf(argNodes[0], argNodes.slice(2).map((a) => () => a ?? topNode), node());
      return;
    }
    if (isNew && t.isIdentifier(callee) && !bindingOf(calleePath, callee.name) && ['Map', 'Set', 'WeakMap', 'WeakSet', 'Array'].includes(callee.name)) {
      const c = alloc('collection', e);
      if (argNodes[0] != null) {
        if (callee.name === 'Map' || callee.name === 'WeakMap') { const pair = node(); load(argNodes[0], '[]', pair); load(pair, '[]', field(c, '[]')); }
        else load(argNodes[0], '[]', field(c, '[]'));
      }
      add(out, c);
      return;
    }
    if (isNew && t.isIdentifier(callee) && !bindingOf(calleePath, callee.name) && callee.name === 'Promise') {
      if (argNodes[0] != null) {
        // The executor's `resolve(v)` yields the awaited value.
        const settled = node();
        const resolver = alloc('function', e, { fn: null, paramNodes: [settled], thisNode: node(), retNode: node(), argumentsNode: node(), builtin: true });
        const r = node(); add(r, resolver);
        callbackOf(argNodes[0], [() => r, () => topNode], node());
        edge(settled, out);
      }
      return;
    }

    // `Object.prototype.hasOwnProperty.call(o, k)`, `Array.prototype.slice.call(a)`: a built-in
    // method called on the first argument.
    if (!isNew && (memberName === 'call' || memberName === 'apply')) {
      const builtin = builtinMethod(calleePath.get('object'));
      if (builtin) {
        const self = argNodes[0] ?? null;
        if (builtin === 'toString' && t.isIdentifier(calleePath.node.object.object.object, { name: 'Function' })) { if (self !== null) stringified.push(self); return; }
        if (builtin === 'hasOwnProperty' || builtin === 'propertyIsEnumerable') { testsKey(memberName === 'call' ? args[1] : null, self); return; }
        if (PURE_METHODS.has(builtin) || builtin === 'isPrototypeOf') return;
        if (self !== null && (ARRAY_COPY.has(builtin) || builtin === 'map' || builtin === 'forEach' || builtin === 'filter')) {
          const result = alloc('array', e);
          if (ARRAY_COPY.has(builtin)) load(self, '[]', field(result, '[]'));
          if (memberName === 'call' && argNodes[1] != null && ARRAY_CALLBACK.has(builtin)) {
            callbackOf(argNodes[1], [() => { const n = node(); load(self, '[]', n); return n; }], builtin === 'map' ? field(result, '[]') : node());
          }
          add(out, result);
          return;
        }
      }
    }

    if (recv !== null && !isNew && (memberName === 'hasOwnProperty' || memberName === 'propertyIsEnumerable')) {
      testsKey(args[0], recv);
      bindUserMethod();
      return;
    }

    // Methods of arrays, collections and promises (whatever the receiver turns out to be).
    if (recv !== null && !isNew) {
      const m = memberName;
      const elementOf = () => { const n = node(); load(recv, '[]', n); return n; };
      if (m === 'then' || m === 'catch' || m === 'finally') {
        // Promises are transparent: the callback sees the settled value.
        const cb = argNodes[0];
        if (cb != null) callbackOf(cb, [() => (m === 'then' ? recv : topNode)], out);
        if (argNodes[1] != null) callbackOf(argNodes[1], [() => topNode], out);
        if (m !== 'then') edge(recv, out);
        bindUserMethod();
        return;
      }
      if (ARRAY_CALLBACK.has(m) || ARRAY_REDUCE.has(m) || ARRAY_COPY.has(m) || ARRAY_ELEMENT.has(m) || ARRAY_ADD.has(m)
          || COLLECTION_ADD.has(m) || COLLECTION_GET.has(m) || PURE_METHODS.has(m) || m === 'forEach' || m === 'call' || m === 'apply' || m === 'bind') {
        if (m === 'call' || m === 'apply' || m === 'bind') { callThrough(m); return; }
        // On an object from outside the name means nothing (`axios.get(url, {params})`).
        whenValue(recv, (v) => {
          if (v !== TOP) return;
          argNodes.forEach((a) => a !== null && escapeNode(a));
          spreads.forEach((sp) => sp !== null && escapeNode(sp));
          add(out, TOP);
        });
        if (ARRAY_REDUCE.has(m)) {
          const acc = node();
          if (argNodes[1] != null) edge(argNodes[1], acc);
          edge(elementOf(), acc); // without an initial value the first element is the accumulator
          if (argNodes[0] != null) callbackOf(argNodes[0], [() => acc, elementOf], acc);
          edge(acc, out);
        } else if (ARRAY_CALLBACK.has(m)) {
          const result = alloc('array', e);
          const ret = m === 'map' || m === 'flatMap' ? field(result, '[]') : node();
          const second = m === 'sort' || m === 'toSorted' ? elementOf : () => node();
          if (argNodes[0] != null) callbackOf(argNodes[0], [elementOf, second, () => recv], ret);
          if (m === 'map' || m === 'flatMap') add(out, result);
          if (m === 'filter' || m === 'sort' || m === 'toSorted') { load(recv, '[]', field(result, '[]')); add(out, result); }
          if (m === 'find' || m === 'findLast') edge(elementOf(), out);
        } else if (ARRAY_COPY.has(m)) {
          const result = alloc('array', e);
          load(recv, '[]', field(result, '[]'));
          if (m === 'concat') argNodes.forEach((a) => { if (a !== null) { edge(a, field(result, '[]')); load(a, '[]', field(result, '[]')); } });
          if (m === 'splice' || m === 'with' || m === 'toSpliced' || m === 'fill') argNodes.slice(m === 'with' ? 1 : 2).forEach((a) => a !== null && store(recv, '[]', a));
          add(out, result);
        } else if (ARRAY_ELEMENT.has(m)) {
          edge(elementOf(), out);
        } else if (ARRAY_ADD.has(m)) {
          argNodes.forEach((a) => a !== null && store(recv, '[]', a));
        } else if (COLLECTION_ADD.has(m)) {
          argNodes.forEach((a) => a !== null && store(recv, '[]', a));
          edge(recv, out);
        } else if (COLLECTION_GET.has(m)) {
          if (m === 'get') edge(elementOf(), out);
          else { const it = alloc('array', e); load(recv, '[]', field(it, '[]')); if (m === 'entries') { const pair = alloc('array', e); load(recv, '[]', field(pair, '[]')); add(field(it, '[]'), pair); } add(out, it); }
        } else if (PURE_METHODS.has(m)) {
          if (m === 'toString') stringified.push(recv);
          if (m === 'split' || m === 'match' || m === 'matchAll' || m === 'exec') { const arr = alloc('array', e); add(out, arr); }
        }
        if (m === 'forEach' && argNodes[0] != null) callbackOf(argNodes[0], [elementOf, elementOf, () => recv], node());
        bindUserMethod();
        return;
      }
    }

    // General call: resolve the callee's functions; anything external makes it an unknown call.
    const calleeNode = ev(calleePath);
    wireCall(calleeNode, { isNew, argNodes, spreads, recv, out, path });
    return;

    // A method of the same name defined in this file may be what is called.
    function bindUserMethod() {
      const calleeNode = node();
      load(recv, memberName, calleeNode);
      whenValue(calleeNode, (v) => { if (typeof v === 'object' && v !== TOP && (v.fn || v.cls)) wireOne(v, { isNew, argNodes, spreads, recv, out, path }); });
    }
    function callThrough(m) {
      const fnNode = recv;
      if (m === 'bind') {
        // A bound function: a new function whose parameters follow the bound arguments.
        const bound = alloc('function', e, { fn: null, builtin: true, paramNodes: Array.from({ length: 8 }, () => node()),
          thisNode: node(), retNode: node(), argumentsNode: node() });
        const boundArgs = argNodes.slice(1);
        const boundSpread = spreads.slice(1).some((sp) => sp !== null);
        whenValue(fnNode, (v) => {
          if (v === TOP) { argNodes.forEach((a) => a !== null && escapeNode(a)); escapeValue(bound); return; }
          if (typeof v !== 'object' || !(v.fn || v.builtin)) return;
          if (v.fn && !v.declared) declareParams(v.fn);
          if (argNodes[0] != null && v.thisNode) edge(argNodes[0], v.thisNode);
          v.paramNodes.forEach((p, i) => {
            if (boundSpread) { add(p, TOP); spreads.slice(1).forEach((sp) => sp !== null && load(sp, '[]', p)); }
            if (i < boundArgs.length) { if (boundArgs[i] !== null) edge(boundArgs[i], p); }
            else if (bound.paramNodes[i - boundArgs.length]) edge(bound.paramNodes[i - boundArgs.length], p);
            else add(p, TOP);
          });
          if (v.argumentsNode) add(v.argumentsNode, TOP);
          edge(v.retNode, bound.retNode);
        });
        add(out, bound);
        return;
      }
      const thisArg = argNodes[0] ?? null;
      const rest = m === 'call' ? argNodes.slice(1) : [];
      const restSpreads = m === 'call' ? spreads.slice(1) : [argNodes[1] ?? null];
      wireCall(fnNode, { isNew: false, argNodes: m === 'call' ? rest : [], spreads: m === 'call' ? restSpreads : restSpreads, recv: thisArg, out, path });
    }
  }

  // `Object.prototype.X`, `Array.prototype.X`, `{}.X`, `[].X`: the name of a built-in method.
  function builtinMethod(path) {
    const n = path.node;
    if (!t.isMemberExpression(n) || n.computed || !t.isIdentifier(n.property)) return null;
    const o = n.object;
    if (t.isObjectExpression(o) && !o.properties.length) return n.property.name;
    if (t.isArrayExpression(o) && !o.elements.length) return n.property.name;
    if (t.isMemberExpression(o) && !o.computed && t.isIdentifier(o.property, { name: 'prototype' }) && t.isIdentifier(o.object)
        && ['Object', 'Array', 'String', 'Function'].includes(o.object.name) && !bindingOf(path, o.object.name)) return n.property.name;
    return null;
  }

  // A direct `eval` runs its text in this scope: the bindings it names (or, for an unknown text,
  // every binding visible here) are read and written by code the analysis does not see, as are
  // `this` and `arguments` when it uses them. A non-string argument is returned as it is.
  function directEval(path, argNodes, out) {
    const reach = compiledReach(textVariants(path.get('arguments')[0]), 'eval');
    const outside = (n) => { escapeNode(n); add(n, TOP); };
    for (let scope = path.scope; scope; scope = scope.parent) {
      for (const [name, b] of Object.entries(scope.bindings)) if (!reach.names || reach.names.has(name)) outside(varNode(b));
    }
    if (reach.usesThis) outside(thisAt(path));
    if (reach.usesArguments) {
      const fn = path.findParent((p) => p.isFunction() && !p.isArrowFunctionExpression());
      if (fn) outside(functionOf(fn).argumentsNode);
    }
    if (!reach.globalNames) reachesGlobals = true;
    else for (const n of reach.globalNames) globalNamesReached.add(n);
    if (argNodes[0] != null) edge(argNodes[0], out);
    add(out, TOP);
  }

  // `super(...)`: the superclass's constructor, on this object.
  function superCall(path, argNodes, spreads) {
    const cls = path.findParent((p) => p.isClass());
    const sup = cls?.get('superClass');
    if (!sup?.node) { argNodes.forEach((a) => a !== null && escapeNode(a)); return; }
    const seen = new Set();
    const construct = (s) => {
      if (s === TOP) { argNodes.forEach((a) => a !== null && escapeNode(a)); spreads.forEach((sp) => sp !== null && escapeNode(sp)); return; }
      if (typeof s !== 'object' || seen.has(s)) return;
      seen.add(s);
      if (s.cls && s.ctor.implicit) {
        // No constructor of its own: the arguments go one class further up.
        const up = s.cls.get('superClass');
        if (up.node) whenValue(ev(up), construct);
        return;
      }
      const ctor = s.cls ? s.ctor : s.fn ? s : null;
      if (!ctor) { argNodes.forEach((a) => a !== null && escapeNode(a)); return; }
      if (ctor.fn && !ctor.declared) declareParams(ctor.fn);
      ctor.paramNodes.forEach((p, i) => {
        if (ctor.restIndex === i) { argNodes.slice(i).forEach((a) => a !== null && edge(a, field(ctor.restAlloc, '[]'))); return; }
        if (argNodes[i] != null) edge(argNodes[i], p);
        spreads.slice(0, i + 1).forEach((sp) => sp !== null && load(sp, '[]', p));
      });
      const argsObj = argumentsOf(ctor);
      argNodes.forEach((a) => a !== null && edge(a, field(argsObj, '[]')));
      if (s.fn) edge(thisAt(path), s.thisNode);
    };
    whenValue(ev(sup), construct);
  }

  function callbackOf(fnNode, argMakers, retInto) {
    whenValue(fnNode, (v) => {
      if (v === TOP || typeof v !== 'object') return;
      if (v.fn || v.builtin) {
        v.paramNodes.forEach((p, i) => { if (argMakers[i]) edge(argMakers[i](), p); });
        if (retInto !== undefined && retInto !== null) edge(v.retNode, retInto);
      }
    });
  }

  const instanceOf = (v) => {
    if (!v.instanceAlloc) {
      v.instanceAlloc = alloc('instance', v.node);
      v.instanceAlloc.protoNode = field(v, 'prototype');
      v.instanceNode = node();
      add(v.instanceNode, v.instanceAlloc);
      edge(v.instanceNode, v.cls ? v.instancesNode : v.thisNode);
    }
    return v.instanceAlloc;
  };
  const argumentsOf = (f) => {
    if (!f.argsAlloc) { f.argsAlloc = alloc('array', f.node ?? null); add(f.argumentsNode, f.argsAlloc); }
    return f.argsAlloc;
  };
  const callRecords = [];
  function wireCall(calleeNode, c) {
    const rec = { calleeNode, ...c, resolved: false, unknown: false };
    callRecords.push(rec);
    whenValue(calleeNode, (v) => {
      if (v === TOP) markUnknown(rec);
      else if (typeof v === 'object' && (v.fn || v.cls || v.builtin)) { rec.resolved = true; wireOne(v, rec); }
      else if (typeof v === 'object') markUnknown(rec); // calling a plain object: not ours to explain
    });
  }
  function markUnknown(rec) {
    if (rec.unknown) return;
    rec.unknown = true;
    rec.argNodes.forEach((a) => a !== null && escapeNode(a));
    rec.spreads.forEach((s) => s !== null && s !== undefined && escapeNode(s));
    if (rec.recv !== null && rec.recv !== undefined) escapeNode(rec.recv);
    add(rec.out, TOP);
  }
  const wired = new Set();
  function wireOne(v, rec) {
    const tag = `${v.id}:${rec.out}`;
    if (wired.has(tag)) return;
    wired.add(tag);
    // A bundle's module factory is run by the module system: the module, its exports and
    // `require` come from (and go to) the outside, so modules share nothing the analysis follows.
    if (v.moduleFactory) { markUnknown(rec); return; }
    let target = v;
    let instance = null;
    // One abstract instance per class or constructor: keys belong to the class, not the `new` site.
    if (v.cls) {
      if (!rec.isNew) return; // calling a class throws
      instance = instanceOf(v);
      edge(v.instanceNode, rec.out);
      target = v.ctor;
      superConstruct(v, rec, instance);
    } else if (rec.isNew && v.fn) {
      instance = instanceOf(v);
      edge(v.instanceNode, rec.out);
    }
    if (!target || target.implicit) return;
    if (target.fn && !target.declared) declareParams(target.fn);
    target.paramNodes.forEach((p, i) => {
      if (target.restIndex === i) {
        rec.argNodes.slice(i).forEach((a) => a !== null && edge(a, field(target.restAlloc, '[]')));
        rec.spreads.slice(i).forEach((s) => s !== null && s !== undefined && load(s, '[]', field(target.restAlloc, '[]')));
        return;
      }
      const a = rec.argNodes[i];
      if (a !== null && a !== undefined) edge(a, p);
      // A spread before or at this position may supply it.
      rec.spreads.slice(0, i + 1).forEach((s) => s !== null && s !== undefined && load(s, '[]', p));
    });
    // `arguments`: one object per function for all its calls (one per call floods hot helpers).
    const argsObj = argumentsOf(target);
    rec.argNodes.forEach((a) => a !== null && edge(a, field(argsObj, '[]')));
    rec.spreads.forEach((s) => s !== null && s !== undefined && load(s, '[]', field(argsObj, '[]')));
    if (!instance && rec.recv !== null && rec.recv !== undefined) edge(rec.recv, target.thisNode);
    if (!instance) edge(target.retNode, rec.out);
  }
  function superConstruct(cls, rec, instance) {
    // Without an explicit constructor the arguments go to the superclass.
    if (!cls.ctor.implicit) return;
    const sup = cls.cls.get('superClass');
    if (!sup.node) return;
    whenValue(ev(sup), (s) => {
      if (s === TOP) { rec.argNodes.forEach((a) => a !== null && escapeNode(a)); return; }
      if (typeof s === 'object' && s.cls && !s.ctor.implicit) {
        s.ctor.paramNodes.forEach((p, i) => { const a = rec.argNodes[i]; if (a != null) edge(a, p); });
        edge(cls.instanceNode, s.ctor.thisNode);
      }
    });
  }

  // ---- webpack modules -----------------------------------------------------------------------------
  // A webpack bundle's runtime `require(id)` runs module `id`'s factory once with `(module,
  // exports, require)` and returns `module.exports`. Modelled directly, each module has its own
  // `module` and `exports` objects, and `require(<literal id>)` is that module's `exports`, so keys
  // are followed across modules (an export and its imports are one key family). The exports of a
  // module escape when something the analysis cannot follow may require it: a module no literal
  // `require` names, any other use of `require` or the module map, or a bundle that loads chunks
  // (another file may require any module).
  const reqBindings = new Set();
  let registryEscapes = false;
  let webpack = null;
  {
    const runtimes = [];
    let chunked = false;
    const registryLiteral = (rb) => {
      if (rb.path.isVariableDeclarator()) { const init = rb.path.get('init'); return init.isObjectExpression() || init.isArrayExpression() ? init : null; }
      if (rb.kind !== 'param') return null;
      const fn = rb.path.parentPath;
      const i = fn?.isFunction() ? fn.node.params.indexOf(rb.path.node) : -1;
      if (i < 0 || !fn.parentPath.isCallExpression() || fn.parent.callee !== fn.node) return null;
      const arg = fn.parentPath.get('arguments')[i];
      return arg && (arg.isObjectExpression() || arg.isArrayExpression()) ? arg : null;
    };
    traverse(ast, {
      'Identifier|StringLiteral'(path) {
        const v = path.node.name ?? path.node.value;
        if (typeof v === 'string' && (v.startsWith('webpackChunk') || v.startsWith('webpackJsonp'))) chunked = true;
      },
      CallExpression(path) {
        // `modules[id].call(module.exports, module, module.exports, require)` or `modules[id](...)`
        // inside `function require(id)`.
        const c = path.node.callee;
        const call = t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property, { name: 'call' });
        const member = call ? c.object : c;
        if (!t.isMemberExpression(member) || !member.computed || !t.isIdentifier(member.object) || !t.isIdentifier(member.property)) return;
        const self = path.node.arguments[call ? 3 : 2];
        if (!t.isIdentifier(self)) return;
        const fb = path.scope.getBinding(self.name);
        if (!fb) return;
        const fn = fb.path.isFunctionDeclaration() ? fb.path : fb.path.isVariableDeclarator() && fb.path.get('init').isFunction() ? fb.path.get('init') : null;
        if (!fn || !path.isDescendant(fn) || !t.isIdentifier(fn.node.params[0], { name: member.property.name })) return;
        const rb = path.scope.getBinding(member.object.name);
        const registry = rb && registryLiteral(rb);
        if (registry) runtimes.push({ requireBinding: fb, registry, registryBinding: rb, call: path.node });
      },
    });
    if (runtimes.length === 1) {
      const { requireBinding, registry, registryBinding, call } = runtimes[0];
      const factoriesById = new Map();
      if (registry.isObjectExpression()) {
        for (const p of registry.get('properties')) {
          if (!p.isObjectProperty() || p.node.computed && !t.isStringLiteral(p.node.key) && !t.isNumericLiteral(p.node.key)) continue;
          const k = p.node.key;
          const id = t.isNumericLiteral(k) ? String(k.value) : t.isStringLiteral(k) ? k.value : k.name;
          if (p.get('value').isFunction()) factoriesById.set(id, p.get('value'));
        }
      } else registry.get('elements').forEach((el, i) => { if (el.node && el.isFunction()) factoriesById.set(String(i), el); });
      webpack = { requireBinding, registryBinding, call, factoriesById, chunked, modules: new Map(), factoryNodes: new Set([...factoriesById.values()].map((p) => p.node)) };
      reqBindings.add(requireBinding);
      for (const fp of factoriesById.values()) {
        const r = fp.node.params[2];
        if (t.isIdentifier(r)) { const b = fp.scope.getOwnBinding(r.name); if (b) reqBindings.add(b); }
      }
    }
  }
  function linkWebpackModules() {
    for (const [id, fp] of webpack.factoriesById) {
      const f = functionOf(fp);
      f.moduleFactory = true; // the runtime's own call of it is not followed
      declareParams(fp);
      const m = alloc('object', fp.node, { module: id });
      const ex = alloc('object', fp.node, { exportsOf: id });
      const mNode = node(); add(mNode, m);
      const eNode = node(); add(eNode, ex);
      add(field(m, 'exports'), ex);
      if (f.paramNodes[0] !== undefined) edge(mNode, f.paramNodes[0]);
      if (f.paramNodes[1] !== undefined) edge(eNode, f.paramNodes[1]);
      if (!f.arrow) edge(eNode, f.thisNode);
      const argsObj = argumentsOf(f);
      edge(mNode, field(argsObj, '[]'));
      edge(eNode, field(argsObj, '[]'));
      webpack.modules.set(id, { mNode, eNode, required: false });
    }
  }
  const moduleIdOf = (p) => {
    if (!p?.node) return null;
    if (p.isNumericLiteral()) return String(p.node.value);
    if (p.isStringLiteral()) return p.node.value;
    if (p.isAssignmentExpression({ operator: '=' })) return moduleIdOf(p.get('right')); // `require(require.s = 12)`
    return null;
  };
  // A read of `require` that is not one of the calls modelled in `webpackCall`.
  function requireUsed(path) {
    const parent = path.parentPath;
    if (parent.isMemberExpression({ object: path.node })) {
      const k = keyOf(parent.node.property, parent.node.computed);
      if (k === 'm' || k === 'c' || k === null) registryEscapes = true;
      return;
    }
    // The runtime handing itself to a factory.
    if (parent.node === webpack?.call) return;
    registryEscapes = true;
  }
  // `require(id)` and the runtime's helpers: `require.d(exports, {key: getter})` (webpack 5) or
  // `require.d(exports, 'key', getter)` (webpack 4) define exports; `.r` marks a module ES; `.o`
  // is `hasOwnProperty`; `.n` wraps a CommonJS module for default import; `.t` makes a namespace.
  function webpackCall(path, out) {
    const callee = path.get('callee');
    const args = path.get('arguments');
    const isRequire = (p) => p.isIdentifier() && reqBindings.has(bindingOf(p, p.node.name));
    if (isRequire(callee)) {
      const id = moduleIdOf(args[0]);
      args.forEach((a) => ev(a));
      const m = id !== null ? webpack.modules.get(id) : null;
      if (m) { m.required = true; load(m.mNode, 'exports', out); }
      else { if (id === null) registryEscapes = true; add(out, TOP); }
      return true;
    }
    if (!callee.isMemberExpression() || callee.node.computed || !isRequire(callee.get('object')) || !t.isIdentifier(callee.node.property)) return false;
    const argNodes = args.map((a) => (a.isSpreadElement() ? null : ev(a)));
    switch (callee.node.property.name) {
      case 'd': {
        const [target, keys, getter] = argNodes;
        if (target == null || keys == null) { argNodes.forEach((a) => a !== null && escapeNode(a)); return true; }
        const define = (key, getterNode) => { const holds = node(); store(target, key, holds); callbackOf(getterNode, [], holds); };
        if (args[1].isObjectExpression()) {
          // The getters' keys are the exports' keys: one key site each, on both objects.
          for (const st of sites) if (st.literal === args[1].node) edge(target, st.recv);
          for (const p of args[1].get('properties')) {
            const key = p.isObjectProperty() || p.isObjectMethod() ? keyOf(p.node.key, p.node.computed) : null;
            if (key === null) { escapeNode(target); continue; }
            const g = node(); load(keys, key, g); define(key, g);
          }
        } else if (args[1].isStringLiteral() && getter != null) {
          site(args[1].node.value, target, args[1].node, { write: true });
          define(args[1].node.value, getter);
        } else argNodes.forEach((a) => a !== null && escapeNode(a));
        return true;
      }
      case 'r': return true;
      case 'o': testsKey(args[1], argNodes[0]); return true;
      case 'n': {
        // A getter for the module (or its `default`), itself carrying the runtime's key `a`.
        const g = alloc('function', path.node, { builtin: 'interop', fn: null, paramNodes: [], thisNode: node(), retNode: node(), argumentsNode: node() });
        g.dynamic = true;
        if (argNodes[0] != null) { edge(argNodes[0], g.retNode); load(argNodes[0], 'default', g.retNode); }
        add(field(g, 'a'), g);
        add(out, g);
        return true;
      }
      case 'nmd': case 'hmd': if (argNodes[0] != null) edge(argNodes[0], out); return true;
      case 't': {
        const id = moduleIdOf(args[0]);
        const m = id !== null ? webpack.modules.get(id) : null;
        if (m) escapeNode(m.mNode); else if (id === null) registryEscapes = true;
        add(out, TOP);
        return true;
      }
      default:
        argNodes.forEach((a) => a !== null && escapeNode(a));
        add(out, TOP);
        return true;
    }
  }

  // ---- statements ----------------------------------------------------------------------------------
  const exported = [];
  // Module factories of webpack/browserify-style bundles: a map (object with numeric or path keys,
  // or an array passed to the bundle's bootstrap) of at least three functions of at most three
  // parameters.
  const isFactory = (p) => (p.isFunctionExpression() || p.isArrowFunctionExpression()) && p.node.params.length <= 3;
  const factories = [];
  traverse(ast, {
    Program(path) { programPath = path; },
    ObjectExpression(path) {
      const props = path.get('properties');
      if (props.length < 3) return;
      const keyed = props.every((p) => p.isObjectProperty() && (t.isNumericLiteral(p.node.key)
        || (t.isStringLiteral(p.node.key) && /[./]/.test(p.node.key.value))) && isFactory(p.get('value')));
      if (keyed) for (const p of props) factories.push(p.get('value'));
    },
    ArrayExpression(path) {
      const els = path.get('elements');
      if (els.length < 3 || !(path.parentPath.isCallExpression() || path.parentPath.isAssignmentExpression())) return;
      // Webpack 4 leaves holes or `null` for modules of other chunks.
      const fns = els.filter((e) => e.node && !e.isNullLiteral());
      if (fns.length >= 3 && fns.every(isFactory)) factories.push(...fns);
    },
  });
  if (webpack) linkWebpackModules();
  for (const fp of factories) {
    if (webpack?.factoryNodes.has(fp.node)) continue;
    const f = functionOf(fp);
    f.moduleFactory = true;
    declareParams(fp);
    for (const p of f.paramNodes) add(p, TOP);
    add(f.thisNode, TOP);
    add(f.argumentsNode, TOP);
  }

  traverse(ast, {
    'FunctionDeclaration'(path) {
      const f = functionOf(path);
      declareParams(path);
      if (path.node.id) { const b = path.parentPath.scope.getBinding(path.node.id.name) || bindingOf(path, path.node.id.name); if (b) add(varNode(b), f); }
    },
    ClassDeclaration(path) {
      const c = classOf(path);
      if (path.node.id) { const b = path.parentPath.scope.getBinding(path.node.id.name) || bindingOf(path, path.node.id.name); if (b) add(varNode(b), c); }
    },
    Class(path) {
      const c = classOf(path);
      const proto = field(c, 'prototype');
      const sup = path.get('superClass');
      if (sup.node) {
        const supNode = ev(sup);
        // Instances also carry the superclass's prototype; an external base class (framework
        // component, HTMLElement) means the outside drives the instances.
        whenValue(supNode, (s) => {
          if (s === TOP) { escapeValue(c); return; }
          if (typeof s === 'object') {
            whenValue(proto, (p) => { if (typeof p === 'object' && p !== TOP && p.protoNode === null) p.protoNode = field(s, 'prototype'); });
            if (s.cls) edge(c.instancesNode, s.instancesNode);
          }
        });
      }
      if (path.node.id && path.isClassExpression()) { const b = path.scope.getBinding(path.node.id.name); if (b) add(varNode(b), c); }
      for (const m of path.get('body.body')) {
        const key = m.node.key ? keyOf(m.node.key, m.node.computed) : null;
        if (m.node.computed && key === null) ev(m.get('key'));
        const holder = m.node.static ? (() => { const n = node(); add(n, c); return n; })() : proto;
        if (key !== null && !t.isPrivateName(m.node.key)) {
          site(key, m.node.static ? holder : c.instancesNode, m.node.key, { write: true });
          if (!m.node.static) site(key, proto, m.node.key, { write: true });
        }
        if (m.isClassMethod() || m.isClassPrivateMethod()) {
          if (m.node.kind === 'constructor') { declareParams(m); continue; }
          const f = functionOf(m);
          declareParams(m);
          edge(m.node.static ? holder : c.instancesNode, f.thisNode);
          const into = (n) => { if (key === null) return; if (m.node.static) store(holder, key, n); else store(proto, key, n); };
          const fv = node();
          if (m.node.kind === 'get') edge(f.retNode, fv);
          else if (m.node.kind === 'set') { whenValue(m.node.static ? holder : proto, (h) => { if (typeof h === 'object' && h !== TOP) h.setter = true; }); setter(key, f); continue; }
          else add(fv, f);
          into(fv);
        } else if ((m.isClassProperty() || m.isClassPrivateProperty()) && m.node.value) {
          const v = ev(m.get('value'));
          if (key !== null && !t.isPrivateName(m.node.key)) store(m.node.static ? holder : c.instancesNode, key, v);
        } else if (m.isStaticBlock()) {
          m.traverse({ Expression(p) { ev(p); p.skip(); }, Function(p) { p.skip(); } });
        }
      }
    },
    VariableDeclarator(path) {
      if (!path.node.init) return;
      assign(path.get('id'), ev(path.get('init')));
    },
    ReturnStatement(path) {
      const fn = path.getFunctionParent();
      if (!path.node.argument) return;
      const v = ev(path.get('argument'));
      if (fn) {
        const f = functionOf(fn);
        if (fn.node.generator) edge(v, field(generatorOf(fn), '[]'));
        else edge(v, f.retNode);
      }
    },
    ThrowStatement(path) { escapeNode(ev(path.get('argument'))); },
    CatchClause(path) { if (path.node.param) assign(path.get('param'), topNode); },
    'ForOfStatement|ForInStatement'(path) {
      const right = ev(path.get('right'));
      const v = node();
      if (path.isForInStatement()) reflected.push(right);
      else load(right, '[]', v);
      const left = path.get('left');
      if (left.isVariableDeclaration()) assign(left.get('declarations.0.id'), v);
      else assign(left, v);
    },
    ExportNamedDeclaration(path) {
      const d = path.get('declaration');
      if (d.node) {
        const ids = Object.values(d.getBindingIdentifiers());
        for (const id of ids) { const b = path.scope.getBinding(id.name); if (b) exported.push(varNode(b)); }
      }
      for (const s of path.get('specifiers')) {
        if (s.isExportSpecifier() && !path.node.source) { const b = path.scope.getBinding(s.node.local.name); if (b) exported.push(varNode(b)); }
      }
    },
    ExportDefaultDeclaration(path) {
      const d = path.get('declaration');
      if (d.isFunctionDeclaration() || d.isClassDeclaration()) exported.push(d.isFunctionDeclaration() ? (() => { const n = node(); add(n, functionOf(d)); return n; })() : (() => { const n = node(); add(n, classOf(d)); return n; })());
      else exported.push(ev(d));
    },
    ImportDeclaration(path) {
      for (const s of path.get('specifiers')) { const b = path.scope.getBinding(s.node.local.name); if (b) add(varNode(b), TOP); }
    },
    // `with (o)`: a name inside the body may be a key of `o` instead of the binding it names, so
    // `o` and every binding the body names from outside are the outside's.
    WithStatement(path) {
      escapeNode(ev(path.get('object')));
      const body = path.get('body');
      body.traverse({
        Identifier(p) {
          if (!p.isReferencedIdentifier() && !p.parentPath.isAssignmentExpression({ left: p.node }) && !p.parentPath.isUpdateExpression()) return;
          const b = bindingOf(p, p.node.name);
          if (b && !(b.scope.path === body || b.scope.path.isDescendant(body))) { escapeNode(varNode(b)); add(varNode(b), TOP); }
        },
      });
    },
    ExpressionStatement(path) { ev(path.get('expression')); },
    'IfStatement|WhileStatement|DoWhileStatement|SwitchStatement'(path) { ev(path.get(path.isSwitchStatement() ? 'discriminant' : 'test')); },
    SwitchCase(path) { if (path.node.test) ev(path.get('test')); },
    ForStatement(path) {
      const init = path.get('init');
      if (init.node && init.isExpression()) ev(init);
      if (path.node.test) ev(path.get('test'));
      if (path.node.update) ev(path.get('update'));
    },
    // Parameters, bodies and nested expressions are reached through the statements above.
    Function(path) { functionOf(path); declareParams(path); },
  });
  // Bindings never assigned in a way the analysis saw (e.g. `var x;` then `x = ...` handled by
  // assign) are fine; hoisted function declarations were added above.
  for (const n of exported) escapeNode(n);
  if (webpack) for (const m of webpack.modules.values()) if (webpack.chunked || registryEscapes || !m.required) escapeNode(m.mNode);
  if (programPath && isScript && (reachesGlobals || globalNamesReached.size)) {
    for (const [name, b] of Object.entries(programPath.scope.bindings)) {
      if (reachesGlobals || globalNamesReached.has(name)) { escapeNode(varNode(b)); add(varNode(b), TOP); }
    }
  }
  // Program-level `this` and CommonJS `module`/`exports` are external by construction (globals).
  run();
  // Calls whose callee holds nothing known (a property never defined here, a value of a type
  // the analysis does not model) are calls into the unknown.
  for (let round = 0; round < 8; round++) {
    let changed = false;
    for (const rec of callRecords) {
      if (!rec.resolved && !rec.unknown && ![...pts[rec.calleeNode]].some((v) => typeof v === 'object' && v !== TOP && (v.fn || v.cls || v.builtin))) {
        markUnknown(rec);
        changed = true;
      }
    }
    run();
    if (!changed) break;
  }
  // Copying an object of unknown keys gives the copy unknown keys.
  const unknownKeys = (v) => { if (v.dynamic) return; v.dynamic = true; for (const d of v.copiesTo) unknownKeys(d); };
  for (const a of allocs) if (a.unknownKeys) unknownKeys(a);
  // Enumerating an object enumerates the keys it copied and the ones it inherits.
  const enumerate = (v) => {
    if (typeof v !== 'object' || v === TOP || v.dynamic) return;
    v.dynamic = true;
    for (const src of v.copiedFrom) enumerate(src);
    if (v.protoNode !== null) for (const p of pts[v.protoNode]) enumerate(p);
  };
  for (const r of reflected) for (const v of pts[r]) enumerate(v);

  // ---- queries ----------------------------------------------------------------------------------
  const functionsAt = (n) => [...pts[n]].filter((v) => typeof v === 'object' && v !== TOP && (v.fn || v.cls));
  // An escaped object flows as TOP, so a function read back out of one arrives as TOP: where a
  // `.name` read sees TOP, every escaped function that sat in a field may be it. (Widened values
  // all arrive as TOP.) Source text is followed only through the flow: a function the outside
  // hands back is assumed not to be converted to text here.
  const observed = (reads, topRule) => {
    const out = new Set(reads.flatMap(functionsAt).map((a) => a.node));
    if ((topRule || widened) && reads.some((n) => pts[n].has(TOP))) {
      for (const a of allocs) if ((a.fn || a.cls) && a.escaped && (a.inField || widened) && a.node) out.add(a.node);
    }
    return out;
  };
  const stringifiedNodes = () => observed([...stringified, functionToString.thisNode], false);
  // The source ranges whose text is observed (stringified functions and classes).
  const sourceRegions = () => [...stringifiedNodes()].filter((n) => n.start != null).map((n) => [n.start, n.end]).sort((a, b) => a[0] - b[0]);

  const siteReason = (s) => {
    if (s.pin) return s.pin;
    for (const v of pts[s.recv]) {
      if (v === TOP) return 'external_object';
      if (typeof v !== 'object') continue;
      if (v.native) return 'external_object';
      if (v.escaped) return 'object_escapes';
      if (v.dynamic) return 'keys_enumerated';
    }
    return null;
  };
  const globalReason = (key) => (hazard ? (hazard === 'analysis_budget' ? hazard : `dynamic_code_${hazard}`) : pinned.get(key) || null);
  /**
   * Key families: the sites of one key that may touch the same objects (sharing an allocation,
   * through prototypes or copies). Each family can be renamed on its own. A family is pinned when
   * any of its sites may see an object from outside, an escaped or enumerated object, or cannot
   * be edited, or when its text lies in source that is observed.
   * Returns `[{key, reason, sites: [{start, end, quoted, shorthand}]}]`, and `unattached`: sites
   * that see no object at all (left as they are).
   */
  const keyFamilies = () => {
    const regions = sourceRegions();
    const inRegion = (pos) => regions.some(([a, b]) => pos >= a && pos < b);
    // Objects a key may live on together: an object, its prototypes and the objects it was copied
    // from or to (one component, over all keys).
    const up = new Int32Array(allocs.length).map((_, i) => i);
    const root = (x) => { while (up[x] !== x) { up[x] = up[up[x]]; x = up[x]; } return x; };
    const join = (a, b) => { const ra = root(a); const rb = root(b); if (ra !== rb) up[ra] = rb; };
    for (const v of allocs) {
      for (const y of v.copiedFrom) join(v.id, y.id);
      if (v.protoNode !== null) for (const p of pts[v.protoNode]) if (typeof p === 'object' && p !== TOP) join(v.id, p.id);
    }
    // Sites of one key that may see an object of the same component are one family.
    const parent = new Map();
    const find = (x) => { while (parent.get(x) !== x) { const p = parent.get(parent.get(x)); parent.set(x, p); x = p; } return x; };
    const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const mk = (x) => { if (!parent.has(x)) parent.set(x, x); return x; };
    const siteIds = [];
    const unattached = [];
    sites.forEach((s, i) => {
      const id = mk(`s${i}`);
      siteIds.push(id);
      let any = false;
      const roots = new Set();
      for (const v of pts[s.recv]) {
        if (typeof v !== 'object') continue;
        any = true;
        if (v === TOP) roots.add(-1); else roots.add(root(v.id));
      }
      for (const r of roots) union(id, mk(`${s.key}\u0000${r}`));
      if (!any && !s.pin) unattached.push(i);
    });
    const families = new Map();
    const unattachedSet = new Set(unattached);
    sites.forEach((s, i) => {
      if (unattachedSet.has(i)) return;
      const root = find(siteIds[i]);
      let f = families.get(root);
      if (!f) families.set(root, (f = { key: s.key, reason: globalReason(s.key), sites: [], seen: new Set() }));
      f.reason ||= siteReason(s);
      if (!s.node) { f.reason ||= 'key_not_editable'; return; }
      const start = t.isStringLiteral(s.node) ? s.node.start + 1 : s.node.start;
      if (inRegion(start)) f.reason ||= 'source_text_observed';
      if (f.seen.has(start)) return;
      f.seen.add(start);
      f.sites.push({ start, end: t.isStringLiteral(s.node) ? s.node.end - 1 : s.node.end, quoted: t.isStringLiteral(s.node), shorthand: Boolean(s.shorthand) });
    });
    const out = [...families.values()].map(({ seen, ...f }) => ({ ...f, sites: f.sites.sort((a, b) => a.start - b.start) }));
    out.unattached = unattached.map((i) => sites[i]).filter((s) => s.node).map((s) => ({ key: s.key, start: t.isStringLiteral(s.node) ? s.node.start + 1 : s.node.start }));
    return out;
  };
  // Per key: why it is pinned in at least one family, or null when every site of it may be renamed.
  const keyVerdicts = () => {
    const out = new Map();
    for (const f of keyFamilies()) if (!out.get(f.key)) out.set(f.key, f.reason);
    for (const s of sites) if (!out.has(s.key)) out.set(s.key, globalReason(s.key));
    return out;
  };
  return {
    hazard,
    keyVerdicts,
    keyFamilies,
    sourceRegions,
    nameObservedFunctions: () => new Set([...observed(nameReads, true), ...observed(nameReadsLocal, false)]),
    stringifiedFunctions: stringifiedNodes,
    stats: () => ({ nodes: nextNode, allocations: allocs.length, escaped: allocs.filter((a) => a.escaped).length, steps, widened, cappedNodes,
      webpackModules: webpack ? webpack.modules.size : 0, webpackLinked: Boolean(webpack && !webpack.chunked && !registryEscapes) }),
  };
}
