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
// Primitive values. Numbers and unknown primitives are singletons; a string literal is a value of
// its own (its text may become a key, and the literal is then a key site), as is the set of keys
// one enumeration (`for...in`, `Object.keys`) yields. Symbols are never string keys.
const NUM = Object.freeze({ kind: 'num', id: -2, prim: true });
const PRIM = Object.freeze({ kind: 'prim', id: -3, prim: true });
const SYM = Object.freeze({ kind: 'sym', id: -4, prim: true });
const isObj = (v) => v !== TOP && !v.prim;
const isText = (v) => v.kind === 'str' || v.kind === 'key';
const SINGLETONS = new Set([TOP, NUM, PRIM, SYM]);
const JSX_FACTORIES = new Set(['createElement', 'jsx', 'jsxs', 'jsxDEV', '_jsx', '_jsxs']);
const NUMERIC_OPS = new Set(['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>', '>>>']);
const COMPARISONS = new Set(['==', '===', '!=', '!==', '<', '>', '<=', '>=']);
// Methods whose result is a number.
const NUMBER_METHODS = new Set(['indexOf', 'lastIndexOf', 'findIndex', 'findLastIndex', 'charCodeAt', 'codePointAt', 'getTime', 'localeCompare', 'push', 'unshift']);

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
// Global functions modelled as values: `String(k)` is k's text, `Object(o)` is o, `Number(x)` a number.
const PURE_FUNCTIONS = new Set(['Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape', 'clearTimeout', 'clearInterval', 'Symbol', 'BigInt', 'Object']);
const PURE_STATICS = new Set([
  'Math', 'Number', 'Date', 'String', 'Array.isArray', 'Object.is',
  'Object.isFrozen', 'Object.isSealed', 'Object.isExtensible',
]);
const REACT_PKG_RE = /^(?:react|preact(?:\/hooks|\/compat)?)$/;
const PREACT_SIGNALS_PKG_RE = /^@preact\/signals(?:-core|-react)?$/;
const VUE_PKG_RE = /^(?:vue|@vue\/reactivity|@vue\/runtime-core)$/;
const SOLID_PKG_RE = /^(?:solid-js(?:\/store)?)$/;
const HOOK_KIND_BY_PKG = {
  react: {
    useState: 'react_useState',
    useRef: 'react_useRef',
    useMemo: 'react_useMemo',
    useCallback: 'react_useCallback',
    useEffect: 'react_useEffect',
    useLayoutEffect: 'react_useEffect',
    useReducer: 'react_useReducer',
    memo: 'react_memo',
    forwardRef: 'react_memo',
  },
  preact_signals: {
    signal: 'vue_ref',
    computed: 'vue_computed',
    effect: 'react_useEffect',
  },
  vue: {
    reactive: 'vue_reactive',
    shallowReactive: 'vue_reactive',
    readonly: 'vue_reactive',
    ref: 'vue_ref',
    shallowRef: 'vue_ref',
    computed: 'vue_computed',
    watchEffect: 'react_useEffect',
    onMounted: 'react_useEffect',
    onUnmounted: 'react_useEffect',
  },
  solid: {
    createSignal: 'solid_createSignal',
    createStore: 'solid_createStore',
    createMemo: 'solid_createMemo',
    createEffect: 'react_useEffect',
    onMount: 'react_useEffect',
    onCleanup: 'react_useEffect',
  },
};
const DISTINCTIVE_HOOK_KINDS = {
  useState: 'react_useState',
  useRef: 'react_useRef',
  useMemo: 'react_useMemo',
  useCallback: 'react_useCallback',
  useEffect: 'react_useEffect',
  useLayoutEffect: 'react_useEffect',
  useReducer: 'react_useReducer',
  createSignal: 'solid_createSignal',
  createStore: 'solid_createStore',
  createMemo: 'solid_createMemo',
  createEffect: 'react_useEffect',
  reactive: 'vue_reactive',
  shallowReactive: 'vue_reactive',
  computed: 'vue_computed',
  watchEffect: 'react_useEffect',
};
// `input`: one file's AST, or the scripts of one app, `[{ast, path, editable}]`, parsed with
// offsets that do not overlap (positions in the results are those offsets). In an app, classic
// scripts share their globals, ES modules import each other by path and webpack chunks share one
// module registry. `closed`: the app's scripts are all there are (nothing else imports its modules
// or loads its chunks).
export function analyzeValueFlow(input, { budget = 40_000_000, cap = 96, closed = false, cloneLimit = 40_000 } = {}) {
  const programs = (Array.isArray(input) ? input : [{ ast: input }]).map((p, index) => ({ ...p, index, path: p.path ?? null, programPath: null, ns: null }));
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
  // Contexts. A small function is analysed once per call site (a clone of its body: own
  // parameters, locals, objects and nested functions), so a helper every object passes through
  // (`_defineProperty`, `_objectSpread`, `__assign`) does not merge them. A context covers the
  // function's source range; its parent is the context the function value was created in.
  let curCtx = null;
  let clones = 0;
  const ctxOf = (n) => { for (let c = curCtx; c; c = c.parent) if (n.start >= c.root.start && n.end <= c.root.end) return c; return null; };
  const withCtx = (ctx, fn) => { const saved = curCtx; curCtx = ctx; try { return fn(); } finally { curCtx = saved; } };
  const inCtx = (n, base, field) => { const c = n.start == null ? null : ctxOf(n); return c ? c[field] : base; };
  const bindingNode = new Map();
  const node = () => { const n = nextNode++; pts[n] = new Set(); return n; };

  const fieldNodes = []; // node -> true for an object's field
  const fieldOwner = []; // field node -> its object
  // (Held as allocations, not flowed: an escaped object would arrive as an external value.)
  const addHome = (f, owner) => {
    if (!f.homes) f.homes = new Set();
    if (f.homes.has(owner)) return;
    f.homes.add(owner);
    for (const [name, out] of f.homeLookups || []) edge(field(owner, name), out);
  };
  const lookupHome = (f, name, out) => {
    (f.homeLookups ||= []).push([name, out]);
    for (const o of f.homes || []) edge(field(o, name), out);
  };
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
  // Nodes where an escaped non-namespace local object collapsed to TOP (so loads from them can
  // still yield a local `inField` function that became TOP).
  const escapedLocalNodes = new Set();
  const add = (n, v) => {
    if (!SINGLETONS.has(v) && !v.native && !v.moduleFactory) {
      if (widened || capped[n]) {
        if (v.fn || v.cls) v.inField = true;
        escapeValue(v);
        v = v.prim ? PRIM : TOP;
      } else if (pts[n].size >= cap && !uncapped[n]) {
        capped[n] = true;
        cappedNodes++;
        for (const x of pts[n]) if (!SINGLETONS.has(x) && !x.native && !x.moduleFactory) {
          if (x.fn || x.cls) x.inField = true;
          escapeValue(x);
        }
        if (v.fn || v.cls) v.inField = true;
        escapeValue(v);
        v = v.prim ? PRIM : TOP;
      }
    }
    if (isObj(v) && fieldNodes[n]) {
      // Omit synthetic ESM export namespaces from `inField` (matching `rename_hazards.mjs`):
      // exporting a function does not store it on a mutable local data container.
      if ((v.fn || v.cls) && !fieldOwner[n]?.namespace) v.inField = true;
      // The objects a function is stored on: where `this.m()` inside it finds `m`.
      if (v.fn && fieldOwner[n]) addHome(v, fieldOwner[n]);
    }
    // An escaped object is the outside's to change: from here on it flows as an external value.
    // (Its functions escape with it; see `nameObservedFunctions` for what that hides.)
    if (isObj(v) && v.escaped && !v.paramNodes && !v.cls) {
      if (!v.namespace) escapedLocalNodes.add(n);
      v = TOP;
    }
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
      fieldOwner[n] = a;
      a.fields.set(key, n);
      if (key !== '*') edge(n, field(a, '*'));
      for (const dst of a.copiesTo) if (key !== '*') edge(n, field(dst, key));
      if (key === '?' && a.loadedInto) for (const dst of a.loadedInto) edge(n, dst);
      if (a.escaped || a.fieldsEscape) escapeNode(n);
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
    if (v.prim) {
      // A string's characters and length depend on its text; its methods do not.
      if (key === '[]' || key === '*' || key === 'length') observeText(v);
      add(dst, key === 'length' ? NUM : PRIM);
      return;
    }
    // A built-in object: `toString` of `Function.prototype` (or of any function) is the source-text
    // reader; anything else it holds is the environment's.
    if (v.native) { add(dst, key === 'toString' && v === functionProto ? functionToString : v.pure === 'Symbol' ? SYM : TOP); return; }
    if ((key === 'toString' || key === '*') && (v.fn || v.cls) && !v.fields.has('toString')) add(dst, functionToString);
    edge(field(v, key), dst);
    // A value stored under a key the analysis could not read may be what any named key holds
    // (connected when such a store first happens; see `field`).
    if (key !== '*' && key !== '?') {
      (v.loadedInto ||= new Set()).add(dst);
      const unknown = v.fields.get('?');
      if (unknown !== undefined) edge(unknown, dst);
    }
    if (key !== '*') {
      if (v.protoNode !== null) load(v.protoNode, key, dst);
      else if (v.kind !== 'array' && v.kind !== 'collection' && v.loadLog !== null) (v.loadLog ||= []).push(key, dst); // replayed should it get a prototype later
    }
  };
  // Give `v` (another) prototype: what it inherits from now on is also read through it.
  const setProto = (v, protoValues) => {
    if (v.protoNode === null) {
      v.protoNode = node();
      const log = v.loadLog || [];
      v.loadLog = null;
      for (let i = 0; i < log.length; i += 2) load(v.protoNode, log[i], log[i + 1]);
      if (v.escaped) escapeNode(v.protoNode);
    }
    edge(protoValues, v.protoNode);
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
    if (!isObj(v) || seen.has(v)) return false;
    seen.add(v);
    if (v.setter) return true;
    return v.protoNode !== null && [...pts[v.protoNode]].some((p) => hasSetter(p, seen));
  };
  const applyStore = (v, key, src) => {
    if (v === TOP || v.native) { escapeNode(src); return; }
    if (v.prim) return;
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
    if (v.prim) { observeText(v); return; }
    if (v.copiesTo.includes(dstAlloc)) return;
    v.copiesTo.push(dstAlloc);
    // A copy carries the source's keys: whatever the outside does with the copy, it does with them.
    dstAlloc.copiedFrom.push(v);
    if (dstAlloc.escaped) escapeValue(v);
    for (const [key, n] of v.fields) if (key !== '*') edge(n, field(dstAlloc, key));
  };
  const whenValue = (n, fn) => { (onValue[n] ||= []).push(fn); for (const v of pts[n]) fn(v); };

  // ---- strings and keys ------------------------------------------------------------------------
  const strings = new Map(); // literal node -> its value
  const stringOf = (lit) => {
    let v = strings.get(lit);
    if (!v) { v = { kind: 'str', prim: true, text: t.isStringLiteral(lit) ? lit.value : lit.quasis[0].value.cooked, node: lit, observed: false }; strings.set(lit, v); }
    return v;
  };
  const keyValues = [];
  // The keys of `objNode`'s objects, as one enumeration yields them.
  const keysOf = (objNode) => { const v = { kind: 'key', prim: true, of: objNode, observed: false }; keyValues.push(v); return v; };
  const observeText = (v) => { if (isText(v)) v.observed = true; };
  const textUses = [];    // nodes whose strings and keys are read as text (compared, measured, sent)
  const comparisons = []; // [a, b] pairs: each side's texts are read when the other may be text
  // (A number's text names an element: as a key it is one.)
  // (A number's text names an element: as a key it is one. A symbol's, `Symbol(…)`, is never an
  // identifier.)
  const asText = (src, out) => whenValue(src, (v) => add(out, isText(v) || v === NUM || v === SYM ? v : PRIM));
  const sum = (src, out) => whenValue(src, (v) => add(out, v === NUM ? NUM : PRIM));
  // Computed keys, followed through the values they may hold: a string literal names the key (and
  // the literal is a key site), a number an element, an enumerated key one of its object's keys,
  // a symbol no string key; anything else may be any key (the object's keys are reflected).
  const computed = []; // {kind: 'load'|'store'|'test', obj, key}
  const reflectOnce = (rec) => { if (!rec.reflects) { rec.reflects = true; reflected.push(rec.obj); } };
  function computedAccess(kind, obj, key, value) {
    const rec = { kind, obj, key, value, reflects: false, mixed: false };
    computed.push(rec);
    whenValue(key, (kv) => {
      let k;
      if (kv.kind === 'str') k = kv.text;
      else if (kv === NUM) k = '[]';
      else if (kv === SYM) k = '?'; // symbol-keyed properties sit with the unknown keys
      else if (kv.kind === 'key' || (isObj(kv) && kv.kind !== 'array')) k = null; // no key of ours by text
      else { reflectOnce(rec); k = null; }
      if (kind === 'load') load(obj, k ?? '*', value);
      else if (kind === 'store') store(obj, k ?? '?', value);
    });
    return rec;
  }
  // A global function used as a value (`(cond ? String : Number)(x)`) or called by name.
  const pureFunctions = new Map();
  const pureFunction = (name) => {
    let f = pureFunctions.get(name);
    if (!f) { f = alloc('function', null, { native: true, pure: name, fn: null, builtin: 'pure', paramNodes: [], thisNode: node(), retNode: node(), argumentsNode: node() }); pureFunctions.set(name, f); }
    return f;
  };
  function pureCall(name, { argNodes, out, isNew, path }) {
    const a0 = argNodes[0] ?? null;
    for (const a of argNodes) if (a !== null) stringified.push(a);
    switch (name) {
      case 'Object':
        if (a0 !== null) edge(a0, out); else add(out, alloc('object', path?.node ?? null));
        return;
      case 'String': if (a0 !== null) asText(a0, out); else add(out, PRIM); return;
      case 'Symbol': if (!isNew) add(out, SYM); return;
      case 'Number': case 'parseInt': case 'parseFloat': case 'BigInt': add(out, NUM); return;
      case 'Boolean': case 'isNaN': case 'isFinite': case 'clearTimeout': case 'clearInterval': return;
      default: if (a0 !== null) textUses.push(a0); add(out, PRIM);
    }
  }

  // Escape.
  function escapeNode(n) {
    if (escNodes[n]) return;
    escNodes[n] = true;
    for (const v of pts[n]) escapeValue(v);
  }
  function escapeValue(v) {
    if (v === TOP || v.escaped || v.native) return;
    // A string or key the outside sees: its text must stay as it is.
    if (v.prim) { observeText(v); return; }
    v.escaped = true;
    for (const n of v.fields.values()) escapeNode(n);
    if (v.tupleNodes) for (const tn of v.tupleNodes) escapeNode(tn);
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
      if (isObj(v) && v.escaped && !v.paramNodes && !v.cls) {
        if (!v.namespace) escapedLocalNodes.add(n);
        add(n, TOP);
        v = TOP;
      }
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
  // Each program's path, and the global scope the classic scripts share (their top-level
  // bindings, lexical ones included).
  const programByNode = new Map();
  const scriptGlobals = new Map();
  for (const prog of programs) {
    traverse(prog.ast, { Program(p) { prog.programPath = p; p.stop(); } });
    programByNode.set(prog.programPath.node, prog);
    prog.script = prog.ast.program.sourceType !== 'module';
    if (prog.script) for (const [name, b] of Object.entries(prog.programPath.scope.bindings)) if (!scriptGlobals.has(name)) scriptGlobals.set(name, b);
  }
  const programOf = (path) => programByNode.get(path.scope.getProgramParent().block);
  const isScriptAt = (path) => programOf(path)?.script !== false;

  const functionOf = (fnPath) => {
    const table = inCtx(fnPath.node, fnAlloc, 'fns');
    let a = table.get(fnPath.node);
    if (a) return a;
    a = alloc('function', fnPath.node, { fn: fnPath, paramNodes: [], thisNode: null, retNode: node(), argumentsNode: node(), ctx: ctxOf(fnPath.node) });
    table.set(fnPath.node, a);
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
    const table = inCtx(classPath.node, classAlloc, 'classes');
    let c = table.get(classPath.node);
    if (c) return c;
    c = alloc('class', classPath.node, { cls: classPath, instancesNode: node(), ctor: null, ctx: ctxOf(classPath.node) });
    table.set(classPath.node, c);
    const proto = alloc('prototype', classPath.node);
    c.protoAlloc = proto;
    add(field(c, 'prototype'), proto);
    const ctorPath = classPath.get('body.body').find((m) => m.isClassMethod({ kind: 'constructor' }));
    c.ctor = ctorPath ? functionOf(ctorPath) : { paramNodes: [], thisNode: node(), retNode: node(), argumentsNode: node(), implicit: true };
    edge(c.instancesNode, c.ctor.thisNode);
    // Static members are inherited: the class's own prototype is its superclass.
    if (classPath.node.superClass) c.protoNode = ev(classPath.get('superClass'));
    return c;
  }
  const bindingOf = (path, name) => path.scope.getBinding(name);

  // ---- Flow-sensitive local live-range splitting (mini-SSA) -----------------------------------
  // Closure Compiler ADVANCED and aggressive minifiers reuse local `var`/param slots for unrelated
  // types in sequence (e.g. `b = document.getElementById(...); b = { i, h, l }; items.push(b);` or
  // `a = computeRows(); ...; a = JSON.stringify(...); window.u = a;`). Splitting non-captured
  // local slots on unconditional overwrites prevents false escapes / external-object tainting
  // across dead live ranges while remaining strictly sound across branches, loops, and try/catch.
  const slotVersions = new Map(); // Identifier AST node -> number[]
  const slotNodeTables = new Map(); // Binding -> Map<ver, nodeId>
  {
    const cloneEnv = (env) => {
      const out = new Map();
      for (const [b, s] of env) out.set(b, new Set(s));
      return out;
    };
    const mergeEnv = (a, b) => {
      const out = cloneEnv(a);
      for (const [k, s] of b) {
        let dst = out.get(k);
        if (!dst) { dst = new Set(); out.set(k, dst); }
        for (const v of s) dst.add(v);
      }
      return out;
    };
    const envChanged = (prev, next) => {
      for (const [k, s] of next) {
        const ps = prev.get(k);
        if (!ps || ps.size !== s.size) return true;
        for (const v of s) if (!ps.has(v)) return true;
      }
      return false;
    };

    for (const prog of programs) {
      traverse(prog.ast, {
        Function(fnPath) {
          if (!fnPath.node.body || fnPath.node.body.type !== 'BlockStatement') return;
          let hasHazard = false;
          fnPath.traverse({
            Function(inner) { inner.skip(); },
            WithStatement() { hasHazard = true; },
            Identifier(ip) {
              if ((ip.node.name === 'eval' || ip.node.name === 'arguments') && ip.isReferencedIdentifier()) {
                hasHazard = true;
              }
            },
          });
          if (hasHazard) return;

          const eligible = new Set();
          const nodeToBinding = new Map();
          for (const b of Object.values(fnPath.scope.bindings || {})) {
            if (b.kind !== 'var' && b.kind !== 'let' && b.kind !== 'param') continue;
            if (!b.constantViolations?.length || !b.referencePaths?.length) continue;
            let ok = true;
            for (const rp of b.referencePaths) {
              if (rp.getFunctionParent() !== fnPath) { ok = false; break; }
            }
            if (!ok) continue;
            for (const cv of b.constantViolations) {
              if (cv.getFunctionParent() !== fnPath) { ok = false; break; }
              if (cv.isAssignmentExpression()) {
                if (!t.isIdentifier(cv.node.left)) { ok = false; break; }
              } else if (cv.isVariableDeclarator()) {
                if (!t.isIdentifier(cv.node.id)) { ok = false; break; }
              } else if (cv.isUpdateExpression()) {
                if (!t.isIdentifier(cv.node.argument)) { ok = false; break; }
              } else if (cv.isForOfStatement() || cv.isForInStatement()) {
                const l = cv.node.left;
                if (!t.isIdentifier(l) && !(t.isVariableDeclaration(l) && l.declarations.length === 1 && t.isIdentifier(l.declarations[0].id))) {
                  ok = false; break;
                }
              } else {
                ok = false; break;
              }
            }
            if (!ok) continue;
            eligible.add(b);
            if (t.isIdentifier(b.identifier)) nodeToBinding.set(b.identifier, b);
            for (const rp of b.referencePaths) if (t.isIdentifier(rp.node)) nodeToBinding.set(rp.node, b);
            for (const cv of b.constantViolations) {
              if (cv.isAssignmentExpression() && t.isIdentifier(cv.node.left)) nodeToBinding.set(cv.node.left, b);
              else if (cv.isVariableDeclarator() && t.isIdentifier(cv.node.id)) nodeToBinding.set(cv.node.id, b);
              else if (cv.isUpdateExpression() && t.isIdentifier(cv.node.argument)) nodeToBinding.set(cv.node.argument, b);
              else if (cv.isForOfStatement() || cv.isForInStatement()) {
                const l = cv.node.left;
                if (t.isIdentifier(l)) nodeToBinding.set(l, b);
                else if (t.isVariableDeclaration(l) && t.isIdentifier(l.declarations[0]?.id)) nodeToBinding.set(l.declarations[0].id, b);
              }
            }
          }
          if (!eligible.size) return;

          const nextVer = new Map(); // Binding -> number
          const writeVer = new Map(); // AST node -> number
          const record = (idNode, vers) => {
            if (!idNode || !vers?.size) return;
            let cur = slotVersions.get(idNode);
            if (!cur) { cur = []; slotVersions.set(idNode, cur); }
            for (const v of vers) if (!cur.includes(v)) cur.push(v);
          };
          const kill = (b, idNode, env) => {
            let ver = writeVer.get(idNode);
            if (ver === undefined) {
              ver = (nextVer.get(b) || 0) + 1;
              nextVer.set(b, ver);
              writeVer.set(idNode, ver);
            }
            record(idNode, new Set([ver]));
            env.set(b, new Set([ver]));
          };

          const initEnv = new Map();
          for (const b of eligible) {
            initEnv.set(b, new Set([0]));
            if (b.kind === 'param' && t.isIdentifier(b.identifier)) record(b.identifier, new Set([0]));
          }

          const loopStack = [];

          const walkExpr = (n, env) => {
            if (!n || typeof n !== 'object') return env;
            if (t.isFunction(n) || t.isClass(n)) return env;
            if (t.isIdentifier(n)) {
              const b = nodeToBinding.get(n);
              if (b) record(n, env.get(b));
              return env;
            }
            if (t.isAssignmentExpression(n)) {
              const lb = t.isIdentifier(n.left) ? nodeToBinding.get(n.left) : null;
              if (n.operator === '=' && lb) {
                env = walkExpr(n.right, env);
                kill(lb, n.left, env);
                return env;
              }
              if (lb) {
                record(n.left, env.get(lb));
                env = walkExpr(n.right, env);
                return env;
              }
              env = walkExpr(n.left, env);
              return walkExpr(n.right, env);
            }
            if (t.isUpdateExpression(n)) {
              return walkExpr(n.argument, env);
            }
            if (t.isConditionalExpression(n)) {
              env = walkExpr(n.test, env);
              const e1 = walkExpr(n.consequent, cloneEnv(env));
              const e2 = walkExpr(n.alternate, cloneEnv(env));
              return mergeEnv(e1, e2);
            }
            if (t.isLogicalExpression(n)) {
              env = walkExpr(n.left, env);
              const eR = walkExpr(n.right, cloneEnv(env));
              return mergeEnv(env, eR);
            }
            if (t.isSequenceExpression(n)) {
              for (const ex of n.expressions) env = walkExpr(ex, env);
              return env;
            }
            if (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) {
              env = walkExpr(n.object, env);
              if (n.computed) env = walkExpr(n.property, env);
              return env;
            }
            if (t.isCallExpression(n) || t.isOptionalCallExpression(n) || t.isNewExpression(n)) {
              env = walkExpr(n.callee, env);
              for (const a of n.arguments || []) env = walkExpr(a, env);
              return env;
            }
            if (t.isObjectExpression(n)) {
              for (const p of n.properties || []) {
                if (t.isSpreadElement(p)) env = walkExpr(p.argument, env);
                else if (t.isObjectProperty(p)) {
                  if (p.computed) env = walkExpr(p.key, env);
                  env = walkExpr(p.value, env);
                } else if (t.isObjectMethod(p) && p.computed) {
                  env = walkExpr(p.key, env);
                }
              }
              return env;
            }
            if (t.isArrayExpression(n)) {
              for (const el of n.elements || []) if (el) env = walkExpr(el, env);
              return env;
            }
            if (t.isTemplateLiteral(n)) {
              for (const ex of n.expressions || []) env = walkExpr(ex, env);
              return env;
            }
            if (t.isTaggedTemplateExpression(n)) {
              env = walkExpr(n.tag, env);
              return walkExpr(n.quasi, env);
            }
            if (t.isBinaryExpression(n)) {
              env = walkExpr(n.left, env);
              return walkExpr(n.right, env);
            }
            if (t.isUnaryExpression(n) || t.isAwaitExpression(n) || t.isYieldExpression(n) || t.isSpreadElement(n)) {
              return walkExpr(n.argument, env);
            }
            if (t.isParenthesizedExpression(n) || t.isTSAsExpression(n) || t.isTSNonNullExpression(n) || t.isTypeCastExpression(n)) {
              return walkExpr(n.expression, env);
            }
            return env;
          };

          const walkStmt = (n, env) => {
            if (!n) return { env, term: false };
            if (t.isBlockStatement(n)) {
              let cur = env;
              let term = false;
              for (const s of n.body) {
                const r = walkStmt(s, cur);
                cur = r.env;
                if (r.term) { term = true; break; }
              }
              return { env: cur, term };
            }
            if (t.isExpressionStatement(n)) {
              return { env: walkExpr(n.expression, env), term: false };
            }
            if (t.isVariableDeclaration(n)) {
              let cur = env;
              for (const d of n.declarations) {
                if (d.init) {
                  cur = walkExpr(d.init, cur);
                  const b = t.isIdentifier(d.id) ? nodeToBinding.get(d.id) : null;
                  if (b) kill(b, d.id, cur);
                }
              }
              return { env: cur, term: false };
            }
            if (t.isReturnStatement(n) || t.isThrowStatement(n)) {
              return { env: walkExpr(n.argument, env), term: true };
            }
            if (t.isBreakStatement(n)) {
              const ctx = loopStack[loopStack.length - 1];
              if (ctx) ctx.breaks.push(cloneEnv(env));
              return { env, term: true };
            }
            if (t.isContinueStatement(n)) {
              const ctx = loopStack[loopStack.length - 1];
              if (ctx) ctx.continues.push(cloneEnv(env));
              return { env, term: true };
            }
            if (t.isIfStatement(n)) {
              env = walkExpr(n.test, env);
              const r1 = walkStmt(n.consequent, cloneEnv(env));
              const r2 = n.alternate ? walkStmt(n.alternate, cloneEnv(env)) : { env: cloneEnv(env), term: false };
              if (r1.term && r2.term) return { env: mergeEnv(r1.env, r2.env), term: true };
              if (r1.term) return { env: r2.env, term: false };
              if (r2.term) return { env: r1.env, term: false };
              return { env: mergeEnv(r1.env, r2.env), term: false };
            }
            if (t.isForOfStatement(n) || t.isForInStatement(n)) {
              env = walkExpr(n.right, env);
              const before = cloneEnv(env);
              let loopHead = cloneEnv(env);
              const leftId = t.isIdentifier(n.left) ? n.left
                : (t.isVariableDeclaration(n.left) && t.isIdentifier(n.left.declarations[0]?.id) ? n.left.declarations[0].id : null);
              const lb = leftId ? nodeToBinding.get(leftId) : null;
              let exitEnv = cloneEnv(before);
              for (let pass = 0; pass < 3; pass++) {
                const lctx = { breaks: [], continues: [] };
                loopStack.push(lctx);
                let bodyEnv = cloneEnv(loopHead);
                if (lb) kill(lb, leftId, bodyEnv);
                const r = walkStmt(n.body, bodyEnv);
                loopStack.pop();
                let back = r.term ? cloneEnv(loopHead) : r.env;
                for (const c of lctx.continues) back = mergeEnv(back, c);
                for (const br of lctx.breaks) exitEnv = mergeEnv(exitEnv, br);
                if (!r.term) exitEnv = mergeEnv(exitEnv, r.env);
                const nextHead = mergeEnv(loopHead, back);
                if (!envChanged(loopHead, nextHead)) { loopHead = nextHead; break; }
                loopHead = nextHead;
              }
              return { env: exitEnv, term: false };
            }
            if (t.isForStatement(n)) {
              let cur = env;
              if (n.init) cur = t.isVariableDeclaration(n.init) ? walkStmt(n.init, cur).env : walkExpr(n.init, cur);
              let loopHead = cloneEnv(cur);
              let exitEnv = cloneEnv(cur);
              for (let pass = 0; pass < 3; pass++) {
                const lctx = { breaks: [], continues: [] };
                loopStack.push(lctx);
                let testEnv = n.test ? walkExpr(n.test, cloneEnv(loopHead)) : cloneEnv(loopHead);
                exitEnv = mergeEnv(exitEnv, testEnv);
                const r = walkStmt(n.body, cloneEnv(testEnv));
                loopStack.pop();
                let back = r.term ? cloneEnv(loopHead) : r.env;
                for (const c of lctx.continues) back = mergeEnv(back, c);
                if (n.update) back = walkExpr(n.update, back);
                for (const br of lctx.breaks) exitEnv = mergeEnv(exitEnv, br);
                const nextHead = mergeEnv(loopHead, back);
                if (!envChanged(loopHead, nextHead)) { loopHead = nextHead; break; }
                loopHead = nextHead;
              }
              return { env: exitEnv, term: false };
            }
            if (t.isWhileStatement(n) || t.isDoWhileStatement(n)) {
              let loopHead = cloneEnv(env);
              let exitEnv = cloneEnv(env);
              for (let pass = 0; pass < 3; pass++) {
                const lctx = { breaks: [], continues: [] };
                loopStack.push(lctx);
                let cur = n.type === 'WhileStatement' ? walkExpr(n.test, cloneEnv(loopHead)) : cloneEnv(loopHead);
                if (n.type === 'WhileStatement') exitEnv = mergeEnv(exitEnv, cur);
                const r = walkStmt(n.body, cur);
                loopStack.pop();
                let back = r.term ? cloneEnv(loopHead) : r.env;
                for (const c of lctx.continues) back = mergeEnv(back, c);
                if (n.type === 'DoWhileStatement') { back = walkExpr(n.test, back); exitEnv = mergeEnv(exitEnv, back); }
                for (const br of lctx.breaks) exitEnv = mergeEnv(exitEnv, br);
                const nextHead = mergeEnv(loopHead, back);
                if (!envChanged(loopHead, nextHead)) { loopHead = nextHead; break; }
                loopHead = nextHead;
              }
              return { env: exitEnv, term: false };
            }
            if (t.isTryStatement(n)) {
              const before = cloneEnv(env);
              const rTry = walkStmt(n.block, cloneEnv(before));
              let merged = mergeEnv(before, rTry.env);
              if (n.handler) {
                const rCatch = walkStmt(n.handler.body, cloneEnv(merged));
                merged = mergeEnv(merged, rCatch.env);
              }
              if (n.finalizer) {
                const rFin = walkStmt(n.finalizer, cloneEnv(merged));
                return { env: rFin.env, term: rFin.term };
              }
              return { env: merged, term: false };
            }
            if (t.isSwitchStatement(n)) {
              env = walkExpr(n.discriminant, env);
              let cur = cloneEnv(env);
              let out = cloneEnv(env);
              const lctx = { breaks: [], continues: [] };
              loopStack.push(lctx);
              for (const cs of n.cases) {
                if (cs.test) cur = walkExpr(cs.test, cur);
                cur = mergeEnv(env, cur);
                for (const s of cs.consequent) {
                  const r = walkStmt(s, cur);
                  cur = r.env;
                  if (r.term) break;
                }
                out = mergeEnv(out, cur);
              }
              loopStack.pop();
              for (const br of lctx.breaks) out = mergeEnv(out, br);
              return { env: out, term: false };
            }
            if (t.isLabeledStatement(n)) return walkStmt(n.body, env);
            return { env, term: false };
          };

          walkStmt(fnPath.node.body, initEnv);
        },
      });
    }
  }

  const varNode = (binding) => {
    const table = inCtx(binding.identifier, bindingNode, 'bindings');
    let n = table.get(binding);
    if (n === undefined) { n = node(); table.set(binding, n); }
    return n;
  };
  const varNodeVer = (binding, ver) => {
    if (!ver) return varNode(binding);
    const outer = inCtx(binding.identifier, slotNodeTables, 'slotBindings');
    let vm = outer.get(binding);
    if (!vm) { vm = new Map(); outer.set(binding, vm); }
    let n = vm.get(ver);
    if (n === undefined) { n = node(); vm.set(ver, n); }
    return n;
  };
  const varNodeAt = (binding, idNode) => {
    const vers = idNode ? slotVersions.get(idNode) : null;
    if (!vers || !vers.length) return varNode(binding);
    if (vers.length === 1) return varNodeVer(binding, vers[0]);
    const m = node();
    for (const v of vers) edge(varNodeVer(binding, v), m);
    return m;
  };
  const assignVarAt = (binding, idNode, from) => {
    const vers = idNode ? slotVersions.get(idNode) : null;
    if (!vers || !vers.length) { edge(from, varNode(binding)); return; }
    for (const v of vers) edge(from, varNodeVer(binding, v));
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
  // `{h: height}`, `o.h = height`, `export {height as h}`: a key site next to a readable name it
  // holds; the name may be what the key means.
  const aliases = [];
  const alias = (keyNode, name) => {
    if (!keyNode || keyNode.start == null || !name || name === (keyNode.name ?? keyNode.value)) return;
    if (t.isIdentifier(keyNode)) aliases.push({ start: keyNode.start, name });
    else if (t.isStringLiteral(keyNode)) aliases.push({ start: keyNode.start + 1, name });
  };
  // A getter that returns a binding (`() => x`, `function () { return x }`): the binding's name.
  const returnedName = (fn) => {
    if (t.isArrowFunctionExpression(fn) && t.isIdentifier(fn.body)) return fn.body.name;
    if (t.isFunction(fn) && t.isBlockStatement(fn.body) && fn.body.body.length === 1 && t.isReturnStatement(fn.body.body[0]) && t.isIdentifier(fn.body.body[0].argument)) return fn.body.body[0].argument.name;
    return null;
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
  const testsKey = (keyPath, objNode, keyNode = null) => {
    if (keyPath?.isStringLiteral()) {
      if (objNode != null) site(keyPath.node.value, objNode, keyPath.node);
      else pinned.set(keyPath.node.value, 'key_in_string');
      return;
    }
    const k = keyNode ?? (keyPath?.node ? ev(keyPath) : null);
    if (objNode == null) { if (k !== null) textUses.push(k); return; }
    if (k === null) reflected.push(objNode);
    else computedAccess('test', objNode, k, null);
  };
  // In a script, `var`/function declarations at the top level are properties of the global object:
  // `window.x` is the binding `x`.
  const globalObjectRef = (objPath) => (objPath.isIdentifier() && GLOBAL_OBJECT_NAMES.has(objPath.node.name) && !bindingOf(objPath, objPath.node.name))
    || (objPath.isThisExpression() && isScriptAt(objPath) && !objPath.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClass()));
  const topLevelBinding = (name) => {
    const b = scriptGlobals.get(name);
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
    const cache = inCtx(path.node, evals, 'evals');
    const cached = cache.get(path.node);
    if (cached !== undefined) return cached;
    // A reference reads its variable's node itself (a copy per reference multiplies the work of
    // every variable by its uses).
    const e = path.node;
    let direct;
    if (t.isIdentifier(e) && e.name !== 'undefined') {
      const b = bindingOf(path, e.name);
      if (b && reqBindings.has(b)) { requireUsed(path); direct = topNode; }
      else if (b) direct = varNodeAt(b, e);
    }
    else if (t.isThisExpression(e)) direct = thisAt(path);
    if (direct !== undefined) { cache.set(e, direct); return direct; }
    const n = node();
    cache.set(path.node, n);
    evalInto(path, n);
    return n;
  }
  function evalInto(path, out) {
    const e = path.node;
    if (t.isIdentifier(e)) {
      if (e.name === 'undefined') return;
      const b = bindingOf(path, e.name);
      if (b) edge(varNodeAt(b, e), out);
      else if (e.name === 'eval' || e.name === 'Function') {
        // Reading `Function.prototype`, `Function.toString`, `Function.length`, `Function.name`,
        // `x instanceof Function` or `typeof eval` compiles nothing; any other use (including
        // `Function.call`/`apply`/`bind` and all `eval.*`) may hand the compiler to code the
        // analysis cannot see.
        const parent = path.parentPath;
        const propName = parent.isMemberExpression({ object: e }) && !parent.node.computed ? parent.node.property.name : null;
        const harmless = (e.name === 'Function' && (propName === 'prototype' || propName === 'toString' || propName === 'length' || propName === 'name'))
          || (parent.isBinaryExpression({ operator: 'instanceof', right: e })) || parent.isUnaryExpression({ operator: 'typeof' })
          || ((parent.isCallExpression() || parent.isNewExpression()) && parent.node.callee === e);
        if (!harmless) globalCode(null);
        add(out, TOP);
      }
      else if (e.name === 'arguments') {
        const fn = path.findParent((p) => p.isFunction() && !p.isArrowFunctionExpression());
        edge(fn ? functionOf(fn).argumentsNode : topNode, out);
      } else if (scriptGlobals.has(e.name)) edge(varNode(scriptGlobals.get(e.name)), out); // another script's global
      else if (PURE_FUNCTIONS.has(e.name)) add(out, pureFunction(e.name));
      else if (e.name === 'NaN' || e.name === 'Infinity') add(out, NUM);
      else add(out, TOP);
      return;
    }
    if (t.isThisExpression(e)) { edge(thisAt(path), out); return; }
    if (t.isSuper(e)) { edge(thisAt(path), out); return; }
    if (t.isStringLiteral(e)) { add(out, stringOf(e)); return; }
    if (t.isNumericLiteral(e) || t.isBigIntLiteral(e)) { add(out, NUM); return; }
    if (t.isLiteral(e) && !t.isTemplateLiteral(e)) return;
    if (t.isTemplateLiteral(e)) {
      const exprs = path.get('expressions');
      for (const x of exprs) stringified.push(ev(x));
      if (!exprs.length) add(out, stringOf(e));
      // `${k}` is k's text; anything more is a new string.
      else if (exprs.length === 1 && !e.quasis[0].value.cooked && !e.quasis[1].value.cooked) asText(ev(exprs[0]), out);
      else { for (const x of exprs) textUses.push(ev(x)); add(out, PRIM); }
      return;
    }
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
      if (t.isIdentifier(e.object, { name: 'Function' }) && !bindingOf(path, 'Function')) {
        const k = keyOf(e.property, e.computed);
        if (k === 'prototype') { add(out, functionProto); return; }
        if (k === 'toString') { add(out, functionToString); return; }
      }
      const obj = ev(path.get('object'));
      const key = keyOf(e.property, e.computed);
      if (globalObjectRef(path.get('object'))) {
        const names = globalObjectKeys(path);
        if (names) for (const k of names) { const b = topLevelBinding(k); if (b) edge(varNode(b), out); }
        else reachesGlobals = true;
      }
      if (e.computed && t.isNumericLiteral(e.property) && Number.isInteger(e.property.value) && e.property.value >= 0) {
        const idx = e.property.value;
        whenValue(obj, (v) => {
          if (isObj(v) && v.tupleNodes && idx < v.tupleNodes.length) edge(v.tupleNodes[idx], out);
          else applyLoad(v, '[]', out);
        });
        return;
      }
      if (key === null) { computedAccess('load', obj, ev(path.get('property')), out); return; }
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
        if (t.isMemberExpression(e.left) && !e.left.computed && t.isIdentifier(e.right)) alias(e.left.property, e.right.name);
        assign(path.get('left'), right);
        edge(right, out);
        if (e.operator !== '=') edge(ev(path.get('left')), out);
      } else {
        const left = ev(path.get('left'));
        if (e.operator === '+=') { stringified.push(right, left); textUses.push(right, left); sum(left, out); sum(right, out); }
        else add(out, NUM);
        assign(path.get('left'), out);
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
      ev(path.get('argument'));
      // (A number made from an identifier-like key is NaN before and after a rename.)
      if (e.operator === '-' || e.operator === '+' || e.operator === '~') add(out, NUM);
      else if (e.operator === 'typeof') add(out, PRIM);
      return;
    }
    if (t.isBinaryExpression(e)) {
      const l = ev(path.get('left'));
      const r = ev(path.get('right'));
      const op = e.operator;
      if (op === '+') {
        stringified.push(l, r);
        // `k + ''` is k's text; any other sum reads the texts it joins.
        const empty = (n) => t.isStringLiteral(n, { value: '' }) || (t.isTemplateLiteral(n) && !n.expressions.length && !n.quasis[0].value.cooked);
        if (empty(e.right)) asText(l, out);
        else if (empty(e.left)) asText(r, out);
        else { textUses.push(l, r); sum(l, out); sum(r, out); }
      } else if (NUMERIC_OPS.has(op)) add(out, NUM);
      else if (COMPARISONS.has(op)) comparisons.push(l, r);
      if (op === 'in') testsKey(path.get('left'), r, l);
      return;
    }
    if (t.isUpdateExpression(e)) { ev(path.get('argument')); add(out, NUM); return; }
    if (t.isJSXElement(e) || t.isJSXFragment(e)) { jsx(path); add(out, TOP); return; }
    if (t.isImportExpression?.(e)) { dynamicImport(path, path.get('source'), e.options ? [path.get('options')] : [], out); return; }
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
    const table = inCtx(fnPath.node, generators, 'gens');
    let g = table.get(fnPath.node);
    if (!g) { g = alloc('array', fnPath.node); table.set(fnPath.node, g); }
    return g;
  };
  // Declare a function value's parameters (in the context it was made in).
  const declareFn = (v) => { if (v.fn && !v.declared) withCtx(v.ctx ?? null, () => declareParams(v.fn)); };
  const CLONE_MAX_NODES = 160;
  const cloneable = (v, rec) => {
    if (!v.fn || v.cloneOf || v.moduleFactory || rec.isNew || v.fn.node.generator || v.fn.isClassMethod({ kind: 'constructor' })) return false;
    // A chain of helpers (`_objectSpread2` → `_defineProperty` → `_toPropertyKey` →
    // `_toPrimitive`) is followed four calls deep; recursion and very hot helpers fall back to the
    // shared body.
    if ((rec.ctx?.depth ?? 0) >= 4 || clones >= cloneLimit || clonedNodes >= cloneBudget || (v.clones ?? 0) >= 150) return false;
    for (let c = rec.ctx; c; c = c.caller) if (c.root === v.fn.node) return false;
    // Arguments that already hold many values (or were widened) gain nothing from a copy.
    for (const a of rec.argNodes) if (a != null && (capped[a] || pts[a].size > 12)) return false;
    if (rec.recv != null && (capped[rec.recv] || pts[rec.recv].size > 12)) return false;
    if (v.size === undefined) {
      let size = 0;
      try { t.traverseFast(v.fn.node, () => { if (++size > CLONE_MAX_NODES) throw size; }); } catch { /* too big */ }
      v.size = size;
      v.passes = size <= CLONE_MAX_NODES && passesThrough(v.fn);
    }
    return v.passes;
  };
  // Total cloned code, in AST nodes: a quarter of the code analysed.
  let clonedNodes = 0;
  let cloneBudget = 0;
  for (const prog of programs) t.traverseFast(prog.ast.program, () => { cloneBudget++; });
  cloneBudget = Math.max(20_000, cloneBudget >> 2);
  // Whether a function hands what it is given on (returns it, a field of it or a closure over it,
  // writes into it, or hands it to another call with something else): only then do its callers
  // merge through it. A predicate or a formatter merges nothing worth separating. A function
  // referenced once has one caller anyway.
  function passesThrough(fnPath) {
    const parent = fnPath.parentPath;
    const named = fnPath.isFunctionDeclaration() ? fnPath.node.id : parent?.isVariableDeclarator() ? parent.node.id : null;
    if (t.isIdentifier(named)) {
      const b = (fnPath.isFunctionDeclaration() ? parent.scope : parent.scope).getBinding(named.name);
      // (Unless that one call is inside a small function, itself analysed per call site.)
      if (b && b.references <= 1 && b.constant) {
        const host = b.referencePaths[0]?.getFunctionParent();
        let small = false;
        if (host) { let size = 0; try { t.traverseFast(host.node, () => { if (++size > CLONE_MAX_NODES) throw size; }); small = true; } catch { /* big */ } }
        if (!small) return false;
      }
    }
    const tainted = new Set(['arguments']);
    for (const p of fnPath.node.params) t.traverseFast(p, (n) => { if (t.isIdentifier(n)) tainted.add(n.name); });
    const mentions = (n) => { let hit = false; if (n) t.traverseFast(n, (x) => { if (!hit && t.isIdentifier(x) && tainted.has(x.name)) hit = true; }); return hit; };
    // Whether `n` may evaluate to (part of) a tainted value.
    const carries = (n) => {
      if (!n) return false;
      if (t.isIdentifier(n)) return tainted.has(n.name);
      if (t.isThisExpression(n)) return false;
      if (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) return carries(n.object);
      if (t.isConditionalExpression(n)) return carries(n.consequent) || carries(n.alternate);
      if (t.isLogicalExpression(n)) return carries(n.left) || carries(n.right);
      if (t.isSequenceExpression(n)) return carries(n.expressions[n.expressions.length - 1]);
      if (t.isAssignmentExpression(n)) return carries(n.right);
      if (t.isAwaitExpression(n) || t.isParenthesizedExpression(n)) return carries(n.argument ?? n.expression);
      if (t.isCallExpression(n) || t.isNewExpression(n) || t.isOptionalCallExpression(n)) return carries(n.callee) || n.arguments.some((a) => carries(t.isSpreadElement(a) ? a.argument : a));
      if (t.isObjectExpression(n)) return n.properties.some((p) => carries(t.isSpreadElement(p) ? p.argument : t.isObjectProperty(p) ? p.value : null) || (t.isObjectMethod(p) && mentions(p.body)));
      if (t.isArrayExpression(n)) return n.elements.some((e) => e && carries(t.isSpreadElement(e) ? e.argument : e));
      if (t.isFunction(n)) return mentions(n.body);
      if (t.isBinaryExpression(n, { operator: '+' })) return carries(n.left) || carries(n.right); // keys as text
      return false;
    };
    let changed = true;
    while (changed) {
      changed = false;
      t.traverseFast(fnPath.node.body, (n) => {
        let id = null; let from = null;
        if (t.isVariableDeclarator(n) && t.isIdentifier(n.id)) { id = n.id.name; from = n.init; }
        else if (t.isAssignmentExpression(n) && t.isIdentifier(n.left)) { id = n.left.name; from = n.right; }
        else if ((t.isForInStatement(n) || t.isForOfStatement(n)) && t.isVariableDeclaration(n.left) && t.isIdentifier(n.left.declarations[0].id)) { id = n.left.declarations[0].id.name; from = n.right; }
        if (id && !tainted.has(id) && carries(from)) { tainted.add(id); changed = true; }
      });
    }
    let passes = t.isExpression(fnPath.node.body) && carries(fnPath.node.body);
    t.traverseFast(fnPath.node.body, (n) => {
      if (passes) return;
      if (t.isReturnStatement(n) && carries(n.argument)) passes = true;
      else if (t.isAssignmentExpression(n) && (t.isMemberExpression(n.left) && carries(n.left.object)) && !t.isLiteral(n.right)) passes = true;
      else if ((t.isCallExpression(n) || t.isNewExpression(n)) && n.arguments.filter((x) => carries(t.isSpreadElement(x) ? x.argument : x)).length + (t.isMemberExpression(n.callee) && carries(n.callee.object) ? 1 : 0) >= 2) passes = true;
    });
    return passes;
  }
  function cloneFor(v, rec) {
    clones++;
    clonedNodes += v.size;
    v.clones = (v.clones ?? 0) + 1;
    const ctx = { root: v.fn.node, parent: v.ctx ?? null, caller: rec.ctx ?? null, depth: Math.max(rec.ctx?.depth ?? 0, v.ctx?.depth ?? 0) + 1,
      evals: new Map(), bindings: new Map(), slotBindings: new Map(), fns: new Map(), classes: new Map(), gens: new Map() };
    return withCtx(ctx, () => {
      const c = functionOf(v.fn);
      c.cloneOf = v;
      declareParams(v.fn);
      v.fn.traverse(statementVisitor);
      return c;
    });
  }

  const VUE_OPTION_KEYS = new Set([
    'methods', 'computed', 'watch', 'data', 'props', 'mixins', 'components', 'emits',
    'created', 'mounted', 'beforeMount', 'beforeUnmount', 'unmounted', 'render',
    'template', 'setup', 'directives', 'inject', 'provide',
  ]);
  const VUE_METHOD_BUCKETS = new Set(['computed', 'methods', 'watch']);
  function isVueOptionsBucket(objPath) {
    const prop = objPath.parentPath;
    if (!prop?.isObjectProperty() || prop.node.value !== objPath.node) return false;
    const bucketKey = keyOf(prop.node.key, prop.node.computed);
    if (!bucketKey || !VUE_METHOD_BUCKETS.has(bucketKey)) return false;
    const compObj = prop.parentPath;
    if (!compObj?.isObjectExpression()) return false;
    let vueHits = 0;
    for (const pr of compObj.node.properties) {
      if (t.isObjectProperty(pr) || t.isObjectMethod(pr)) {
        const k = keyOf(pr.key, pr.computed);
        if (k && VUE_OPTION_KEYS.has(k)) vueHits++;
      }
    }
    return vueHits >= 2;
  }

  function objectLiteral(path) {
    const obj = alloc('object', path.node);
    const vueBucket = isVueOptionsBucket(path);
    let selfNode;
    const self = () => { if (selfNode === undefined) { selfNode = node(); add(selfNode, obj); } return selfNode; };
    for (const p of path.get('properties')) {
      if (p.isSpreadElement()) { copyInto(ev(p.get('argument')), obj); continue; }
      const key = keyOf(p.node.key, p.node.computed);
      const keyNode = key === null ? ev(p.get('key')) : null;
      if (key === null && !p.isObjectProperty()) obj.dynamic = true;
      else if (key !== null) site(key, self(), p.node.key, { shorthand: Boolean(p.node.shorthand), literal: path.node });
      if (p.isObjectProperty()) {
        const val = ev(p.get('value'));
        if (key !== null) edge(val, field(obj, key)); else computedAccess('store', self(), keyNode, val);
        // `{h: height}`: the key's sites may take the name of what they hold.
        if (key !== null && !p.node.shorthand && t.isIdentifier(p.node.value)) alias(p.node.key, p.node.value.name);
      } else if (p.isObjectMethod()) {
        const f = functionOf(p);
        declareParams(p);
        // Inside Vue Options API `computed`/`methods`/`watch` buckets, `this` is bound by the
        // framework to the component instance proxy (never the raw descriptor sub-object). Direct
        // calls on the sub-object (`opts.computed.foo()`) still wire `this` via `wireOne`.
        if (!vueBucket) edge(self(), f.thisNode);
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

  // JSX elements/fragments: host elements (`<div>`) escape their attributes and children to the
  // DOM, while local component elements (`<Child item={state} />`) wire props into the component's
  // parameter identically to `jsxFactory` so `liftJsx` never creates false escapes on internal
  // component state! JSX attribute keys themselves are pinned (`node: null`) because JSX attributes
  // are not edited by property renaming.
  function jsx(path) {
    if (path.isJSXFragment()) {
      for (const ch of path.get('children')) {
        if (ch.isJSXElement() || ch.isJSXFragment()) ev(ch);
        else if (ch.isJSXExpressionContainer() && !ch.get('expression').isJSXEmptyExpression()) {
          escapeNode(ev(ch.get('expression')));
        }
      }
      return;
    }
    const opening = path.get('openingElement');
    const namePath = opening.get('name');
    const name = namePath.node;
    let typeNode = null; // null => host element (`<div>`)
    if (t.isJSXIdentifier(name)) {
      if (/^[A-Z]/.test(name.name)) {
        const b = bindingOf(namePath, name.name);
        if (b) typeNode = varNode(b);
        else if (scriptGlobals.has(name.name)) typeNode = varNode(scriptGlobals.get(name.name));
        else typeNode = topNode;
      }
    } else if (t.isJSXMemberExpression(name)) {
      let curNode = name;
      while (t.isJSXMemberExpression(curNode)) curNode = curNode.object;
      const b = t.isJSXIdentifier(curNode) ? bindingOf(namePath, curNode.name) : null;
      if (b) escapeNode(varNode(b));
      typeNode = topNode;
    } else if (t.isJSXNamespacedName(name)) {
      typeNode = topNode;
    }

    const attrs = opening.get('attributes');
    const children = path.get('children');
    if (typeNode === null) {
      for (const attr of attrs) {
        if (attr.isJSXAttribute()) {
          if (t.isJSXIdentifier(attr.node.name)) sites.push({ key: attr.node.name.name, recv: topNode, node: null });
          const v = attr.get('value');
          if (v.isJSXExpressionContainer() && !v.get('expression').isJSXEmptyExpression()) escapeNode(ev(v.get('expression')));
          else if (v.isJSXElement() || v.isJSXFragment()) ev(v);
        } else if (attr.isJSXSpreadAttribute()) {
          escapeNode(ev(attr.get('argument')));
        }
      }
      for (const ch of children) {
        if (ch.isJSXElement() || ch.isJSXFragment()) ev(ch);
        else if (ch.isJSXExpressionContainer() && !ch.get('expression').isJSXEmptyExpression()) escapeNode(ev(ch.get('expression')));
      }
      return;
    }

    const props = alloc('object', path.node);
    const pNode = node();
    add(pNode, props);
    for (const attr of attrs) {
      if (attr.isJSXAttribute()) {
        const attrKey = t.isJSXIdentifier(attr.node.name) ? attr.node.name.name : null;
        const v = attr.get('value');
        let valNode = null;
        if (v.isJSXExpressionContainer() && !v.get('expression').isJSXEmptyExpression()) valNode = ev(v.get('expression'));
        else if (v.isStringLiteral() || v.isJSXElement() || v.isJSXFragment()) valNode = ev(v);
        if (attrKey === 'key') {
          if (valNode != null) textUses.push(valNode);
        } else if (attrKey === 'ref') {
          if (valNode != null) escapeNode(valNode);
        } else if (attrKey !== null) {
          sites.push({ key: attrKey, recv: pNode, node: null });
          if (valNode != null) edge(valNode, field(props, attrKey));
        } else if (valNode != null) {
          escapeNode(valNode);
        }
      } else if (attr.isJSXSpreadAttribute()) {
        const argNode = ev(attr.get('argument'));
        escapeNode(argNode);
        copyInto(argNode, props);
      }
    }
    for (const ch of children) {
      if (ch.isJSXElement() || ch.isJSXFragment()) edge(ev(ch), field(props, 'children'));
      else if (ch.isJSXExpressionContainer() && !ch.get('expression').isJSXEmptyExpression()) edge(ev(ch.get('expression')), field(props, 'children'));
    }
    whenValue(typeNode, (tv) => {
      if (isObj(tv) && tv.fn && !tv.native && !tv.builtin) {
        declareFn(tv);
        if (tv.paramNodes[0] !== undefined) edge(pNode, tv.paramNodes[0]);
        for (const p of tv.paramNodes.slice(1)) add(p, TOP);
        escapeNode(tv.retNode);
        if (!tv.fieldsEscape) { tv.fieldsEscape = true; for (const n of tv.fields.values()) escapeNode(n); }
      } else if (isObj(tv) && tv.cls) {
        wireOne(tv, { isNew: true, argNodes: [pNode, topNode], spreads: [], recv: null, out: node(), path, ctx: curCtx });
        store(tv.instancesNode, 'props', pNode);
        escapeValue(tv);
      } else {
        escapeNode(pNode);
      }
    });
  }


  // `createElement(type, config, ...children)` and `jsx(type, props, key)` (React, also when
  // bundled): React copies the config's keys into the props it hands the component, apart from a
  // few it reads itself (readable names, never renamed). A function component of this file gets the
  // props as its parameter and its return value goes to React; React reads its statics
  // (`defaultProps`, `displayName`). A class component is constructed and driven by React. Props of
  // a host element ('div') or of anything else are the outside's.
  function jsxFactory(path, calleePath, argNodes, out) {
    if (t.isNewExpression(path.node)) return false;
    let c = calleePath.node;
    if (t.isSequenceExpression(c)) c = c.expressions[c.expressions.length - 1];
    let name = null;
    if ((t.isMemberExpression(c) || t.isOptionalMemberExpression(c)) && !c.computed && t.isIdentifier(c.property)) {
      name = c.property.name;
      // `document.createElement('div')` and the like make DOM elements.
      const o = c.object;
      if (name === 'createElement' && ((t.isIdentifier(o) && /document$/i.test(o.name)) || (t.isMemberExpression(o) && !o.computed && /document$/i.test(o.property.name ?? '')))) return false;
    } else if (t.isIdentifier(c) && /^_?jsxs?$|^_?jsxDEV$/.test(c.name)) name = 'jsx';
    if (!JSX_FACTORIES.has(name)) return false;
    const type = argNodes[0];
    if (type == null) return false;
    const props = alloc('object', path.node);
    const pNode = node(); add(pNode, props);
    if (argNodes[1] != null) copyInto(argNodes[1], props);
    if (name === 'createElement') argNodes.slice(2).forEach((a) => a !== null && edge(a, field(props, 'children')));
    else if (argNodes[2] != null) textUses.push(argNodes[2]);
    whenValue(type, (tv) => {
      if (isObj(tv) && tv.fn && !tv.native && !tv.builtin) {
        declareFn(tv);
        if (tv.paramNodes[0] !== undefined) edge(pNode, tv.paramNodes[0]);
        for (const p of tv.paramNodes.slice(1)) add(p, TOP);
        escapeNode(tv.retNode);
        if (!tv.fieldsEscape) { tv.fieldsEscape = true; for (const n of tv.fields.values()) escapeNode(n); }
      } else if (isObj(tv) && tv.cls) {
        wireOne(tv, { isNew: true, argNodes: [pNode, topNode], spreads: [], recv: null, out: node(), path, ctx: curCtx });
        store(tv.instancesNode, 'props', pNode);
        escapeValue(tv);
      } else escapeNode(pNode);
    });
    if ((t.isMemberExpression(c) || t.isOptionalMemberExpression(c)) && !c.computed && t.isIdentifier(c.property)) {
      site(c.property.name, topNode, c.property, { pin: 'builtin_method' });
    }
    add(out, TOP);
    return true;
  }

  // Framework state hooks (React/Preact/Vue/Solid): model as container-preserving primitives
  // when high-confidence recognized by import/namespace/shape, so internal object state stays
  // non-escaped until the returned state/ref/getter/setter itself actually escapes.
  const externalHookBindings = new Map(); // Babel Binding -> hookKind
  const externalHookNamespaces = new Map(); // Babel Binding -> 'react' | 'vue' | 'solid'
  const unresolvedImportNamespaces = new Set(); // Babel Binding for external default/ns imports
  const builtinAliasBindings = new Map(); // Babel Binding -> 'Object.defineProperty' | 'Object.getOwnPropertyDescriptor' | 'Object.getOwnPropertyNames' | 'Object.prototype.hasOwnProperty'
  let hasVueImport = false;
  const pkgKindOf = (src) => (
    REACT_PKG_RE.test(src) ? 'react'
      : PREACT_SIGNALS_PKG_RE.test(src) ? 'preact_signals'
        : VUE_PKG_RE.test(src) ? 'vue'
          : SOLID_PKG_RE.test(src) ? 'solid'
            : null
  );
  const globalNamespacePkg = (name) => (
    name === 'React' || name === 'Preact' ? 'react'
      : name === 'Vue' ? 'vue'
        : name === 'Solid' ? 'solid'
          : null
  );
  const UNRESOLVED_NS_HOOK_KINDS = {
    ...DISTINCTIVE_HOOK_KINDS,
    memo: 'react_memo',
    forwardRef: 'react_memo',
    onMounted: 'react_useEffect',
    onUnmounted: 'react_useEffect',
    onMount: 'react_useEffect',
    onCleanup: 'react_useEffect',
    signal: 'vue_ref',
    effect: 'react_useEffect',
  };
  const unwrapNamespaceBase = (expr) => {
    let cur = expr;
    let depth = 0;
    while (
      depth < 4
      && (t.isMemberExpression(cur) || t.isOptionalMemberExpression(cur))
      && !cur.computed
      && t.isIdentifier(cur.property)
      && (cur.property.name === 'default' || cur.property.name === 'exports')
    ) {
      cur = cur.object;
      depth++;
    }
    return t.isIdentifier(cur) ? cur : null;
  };
  const isLocalObjectLiteralBinding = (b) => {
    if (!b) return false;
    if (b.path?.isVariableDeclarator() && t.isObjectExpression(b.path.node.init)) return true;
    for (const cv of (b.constantViolations || [])) {
      if (cv.isAssignmentExpression() && t.isObjectExpression(cv.node.right)) return true;
    }
    return false;
  };
  const detectFrameworkHook = (calleePath, args) => {
    let c = calleePath.node;
    if (t.isSequenceExpression(c)) c = c.expressions[c.expressions.length - 1];
    if (t.isIdentifier(c)) {
      const b = bindingOf(calleePath, c.name);
      if (b) {
        const direct = externalHookBindings.get(b);
        if (direct) return { kind: direct, memberNode: null };
        // Recognize destructured or aliased hooks from a known framework namespace (`const { useState } = React;`).
        const declPath = b.path;
        if (declPath?.isVariableDeclarator()) {
          const init = declPath.node.init;
          const initBase = unwrapNamespaceBase(init);
          if (initBase && t.isObjectPattern(declPath.node.id)) {
            const initB = declPath.scope.getBinding(initBase.name);
            const pkg = initB ? externalHookNamespaces.get(initB) : globalNamespacePkg(initBase.name);
            if (pkg) {
              for (const prop of declPath.node.id.properties || []) {
                if (t.isObjectProperty(prop) && !prop.computed && t.isIdentifier(prop.key)) {
                  const valId = t.isAssignmentPattern(prop.value) ? prop.value.left : prop.value;
                  if (t.isIdentifier(valId) && valId === b.identifier) {
                    const k = HOOK_KIND_BY_PKG[pkg]?.[prop.key.name];
                    if (k) return { kind: k, memberNode: null };
                  }
                }
              }
            }
          } else if (t.isMemberExpression(init) && !init.computed && t.isIdentifier(init.property)) {
            const objBase = unwrapNamespaceBase(init.object);
            if (objBase) {
              const initB = declPath.scope.getBinding(objBase.name);
              const pkg = initB ? externalHookNamespaces.get(initB) : globalNamespacePkg(objBase.name);
              const k = pkg ? HOOK_KIND_BY_PKG[pkg]?.[init.property.name] : null;
              if (k) return { kind: k, memberNode: null };
            }
          }
        }
        return null;
      }
      // Unbound free identifier: only match distinctive hook names with valid call shape.
      const k = DISTINCTIVE_HOOK_KINDS[c.name] || (c.name === 'ref' && hasVueImport ? 'vue_ref' : null);
      if (!k) return null;
      if ((k === 'react_useMemo' || k === 'react_useCallback' || k === 'react_useEffect' || k === 'solid_createMemo') && (args.length < 1 || args.length > 2)) return null;
      if (k === 'react_useReducer' && (args.length < 2 || args.length > 3)) return null;
      if ((k === 'vue_reactive' || k === 'vue_computed' || k === 'solid_createStore') && args.length !== 1) return null;
      if ((k === 'react_useState' || k === 'react_useRef' || k === 'vue_ref') && args.length > 1) return null;
      if (k === 'solid_createSignal' && args.length > 2) return null;
      return { kind: k, memberNode: null };
    }
    if ((t.isMemberExpression(c) || t.isOptionalMemberExpression(c)) && !c.computed && t.isIdentifier(c.property)) {
      const baseId = unwrapNamespaceBase(c.object);
      if (!baseId) return null;
      const prop = c.property.name;
      const ob = bindingOf(calleePath, baseId.name);
      const pkg = ob ? externalHookNamespaces.get(ob) : globalNamespacePkg(baseId.name);
      if (pkg) {
        const k = HOOK_KIND_BY_PKG[pkg]?.[prop];
        if (k) return { kind: k, memberNode: c.property };
      }
      const isChainedInterop = baseId !== c.object && (!ob || !isLocalObjectLiteralBinding(ob));
      if (!ob || unresolvedImportNamespaces.has(ob) || isChainedInterop) {
        const k = UNRESOLVED_NS_HOOK_KINDS[prop];
        if (k) {
          if (k === 'react_memo' && (args.length < 1 || args.length > 2)) return null;
          if ((k === 'react_useMemo' || k === 'react_useCallback' || k === 'react_useEffect' || k === 'solid_createMemo') && (args.length < 1 || args.length > 2)) return null;
          if (k === 'react_useReducer' && (args.length < 2 || args.length > 3)) return null;
          if ((k === 'vue_reactive' || k === 'vue_computed' || k === 'solid_createStore') && args.length !== 1) return null;
          if ((k === 'react_useState' || k === 'react_useRef' || k === 'vue_ref') && args.length > 1) return null;
          if (k === 'solid_createSignal' && args.length > 2) return null;
          return { kind: k, memberNode: c.property };
        }
      }
    }
    return null;
  };

  function frameworkStateHook(path, calleePath, args, argNodes, spreads, out) {
    if (t.isNewExpression(path.node) || spreads.some((sp) => sp !== null)) return false;
    const hit = detectFrameworkHook(calleePath, args);
    if (!hit) return false;
    const e = path.node;
    if (hit.memberNode) site(hit.memberNode.name, topNode, hit.memberNode, { pin: 'builtin_method' });

    const wireStateSetter = (stateNode, { supportsPathWrite = false } = {}) => {
      const p0 = node();
      const p1 = supportsPathWrite ? node() : null;
      whenValue(p0, (v) => {
        if (v === TOP) {
          escapeNode(stateNode);
          add(stateNode, TOP);
          return;
        }
        if (supportsPathWrite && (v.prim || (isObj(v) && v.kind === 'array'))) {
          // Solid `setStore("key", val)` / `setStore(0, val)` path update addresses keys by value -> escape soundly.
          reflected.push(stateNode);
          escapeNode(stateNode);
          return;
        }
        if (isObj(v) && v.fn && !v.native && !v.builtin) {
          declareFn(v);
          if (v.paramNodes[0] !== undefined) edge(stateNode, v.paramNodes[0]);
          edge(v.retNode, stateNode);
        } else {
          add(stateNode, v);
        }
      });
      if (p1 !== null) {
        // Ignore `PRIM` injected by `wireOne` for an omitted trailing parameter; any actual 2nd arg escapes soundly.
        whenValue(p1, (v) => {
          if (v === PRIM) return;
          reflected.push(stateNode);
          escapeNode(stateNode);
        });
      }
      const setter = alloc('function', e, {
        fn: null,
        paramNodes: p1 !== null ? [p0, p1] : [p0],
        thisNode: node(),
        retNode: node(),
        argumentsNode: node(),
        builtin: true,
      });
      const setterNode = node();
      add(setterNode, setter);
      return setterNode;
    };

    switch (hit.kind) {
      case 'react_useState': {
        const stateNode = node();
        if (argNodes[0] != null) {
          whenValue(argNodes[0], (v) => {
            if (isObj(v) && v.fn && !v.native && !v.builtin) {
              declareFn(v);
              edge(v.retNode, stateNode);
            } else {
              add(stateNode, v);
            }
          });
        }
        const setterNode = wireStateSetter(stateNode);
        const tuple = alloc('array', e, { tupleNodes: [stateNode, setterNode] });
        edge(stateNode, field(tuple, '[]'));
        edge(setterNode, field(tuple, '[]'));
        add(out, tuple);
        return true;
      }
      case 'react_useRef':
      case 'vue_ref': {
        const propKey = hit.kind === 'react_useRef' ? 'current' : 'value';
        const refObj = alloc('object', e);
        if (argNodes[0] != null) edge(argNodes[0], field(refObj, propKey));
        add(out, refObj);
        return true;
      }
      case 'react_useMemo': {
        if (argNodes[0] != null) callbackOf(argNodes[0], [], out);
        return true;
      }
      case 'react_useCallback':
      case 'react_memo': {
        if (argNodes[0] != null) edge(argNodes[0], out);
        return true;
      }
      case 'react_useEffect': {
        if (argNodes[0] != null) {
          const cleanup = node();
          callbackOf(argNodes[0], [], cleanup);
          callbackOf(cleanup, [], node());
        }
        return true;
      }
      case 'react_useReducer': {
        const reducerNode = argNodes[0];
        const stateNode = node();
        if (argNodes[2] != null) {
          callbackOf(argNodes[2], [() => argNodes[1] ?? topNode], stateNode);
        } else if (argNodes[1] != null) {
          edge(argNodes[1], stateNode);
        }
        const actionParam = node();
        if (reducerNode != null) {
          whenValue(reducerNode, (rv) => {
            if (rv === TOP) {
              escapeNode(stateNode);
              escapeNode(actionParam);
              add(stateNode, TOP);
              return;
            }
            if (isObj(rv) && (rv.fn || rv.builtin)) {
              declareFn(rv);
              if (rv.paramNodes[0] !== undefined) edge(stateNode, rv.paramNodes[0]);
              if (rv.paramNodes[1] !== undefined) edge(actionParam, rv.paramNodes[1]);
              edge(rv.retNode, stateNode);
            }
          });
        }
        const dispatch = alloc('function', e, {
          fn: null,
          paramNodes: [actionParam],
          thisNode: node(),
          retNode: node(),
          argumentsNode: node(),
          builtin: true,
        });
        const dispatchNode = node();
        add(dispatchNode, dispatch);
        const tuple = alloc('array', e, { tupleNodes: [stateNode, dispatchNode] });
        edge(stateNode, field(tuple, '[]'));
        edge(dispatchNode, field(tuple, '[]'));
        add(out, tuple);
        return true;
      }
      case 'solid_createMemo': {
        const valNode = node();
        if (argNodes[0] != null) callbackOf(argNodes[0], [() => argNodes[1] ?? valNode], valNode);
        const getter = alloc('function', e, {
          fn: null,
          paramNodes: [],
          thisNode: node(),
          retNode: valNode,
          argumentsNode: node(),
          builtin: true,
        });
        add(out, getter);
        return true;
      }
      case 'vue_reactive': {
        if (argNodes[0] != null) edge(argNodes[0], out);
        else add(out, alloc('object', e));
        return true;
      }
      case 'vue_computed': {
        const refObj = alloc('object', e);
        const valField = field(refObj, 'value');
        if (argNodes[0] != null) {
          whenValue(argNodes[0], (v) => {
            if (v === TOP) { add(valField, TOP); return; }
            if (isObj(v) && (v.fn || v.builtin)) {
              const fnN = node();
              add(fnN, v);
              callbackOf(fnN, [], valField);
            } else if (isObj(v)) {
              const g = node();
              load(argNodes[0], 'get', g);
              callbackOf(g, [], valField);
              const st = node();
              load(argNodes[0], 'set', st);
              callbackOf(st, [() => valField], node());
            }
          });
        }
        add(out, refObj);
        return true;
      }
      case 'solid_createSignal': {
        const stateNode = node();
        if (argNodes[0] != null) edge(argNodes[0], stateNode);
        const getter = alloc('function', e, {
          fn: null,
          paramNodes: [],
          thisNode: node(),
          retNode: stateNode,
          argumentsNode: node(),
          builtin: true,
        });
        const getterNode = node();
        add(getterNode, getter);
        const setterNode = wireStateSetter(stateNode);
        const tuple = alloc('array', e, { tupleNodes: [getterNode, setterNode] });
        edge(getterNode, field(tuple, '[]'));
        edge(setterNode, field(tuple, '[]'));
        add(out, tuple);
        return true;
      }
      case 'solid_createStore': {
        const stateNode = node();
        if (argNodes[0] != null) edge(argNodes[0], stateNode);
        else add(stateNode, alloc('object', e));
        const setterNode = wireStateSetter(stateNode, { supportsPathWrite: true });
        const tuple = alloc('array', e, { tupleNodes: [stateNode, setterNode] });
        edge(stateNode, field(tuple, '[]'));
        edge(setterNode, field(tuple, '[]'));
        add(out, tuple);
        return true;
      }
      default:
        return false;
    }
  }

  const escapeAll = (paths) => { for (const p of paths) escapeNode(ev(p)); };
  const unknownCall = (_calleeNode, out) => add(out, TOP);

  // ---- assignments and patterns ----------------------------------------------------------------
  function assign(target, from) {
    const n = target.node;
    if (!n) return;
    if (t.isIdentifier(n)) {
      const b = bindingOf(target, n.name);
      if (b) assignVarAt(b, n, from);
      else if (scriptGlobals.has(n.name)) edge(from, varNode(scriptGlobals.get(n.name))); // another script's global
      else escapeNode(from); // a global
      return;
    }
    if (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) {
      // The bundle runtime keeping its module map and cache (`r.m = modules`): modelled below.
      if (webpack && t.isIdentifier(n.object) && reqBindings.has(bindingOf(target, n.object.name))) {
        const wk = keyOf(n.property, n.computed);
        if (wk === 'm' || wk === 'c') {
          if (!t.isPrivateName(n.property)) site(wk, topNode, n.property, { write: true });
          return;
        }
      }
      const obj = ev(target.get('object'));
      const key = keyOf(n.property, n.computed);
      if (globalObjectRef(target.get('object'))) {
        const names = globalObjectKeys(target);
        if (names) for (const k of names) { const b = topLevelBinding(k); if (b) edge(from, varNode(b)); }
        else reachesGlobals = true;
      }
      if (key === null) { computedAccess('store', obj, ev(target.get('property')), from); return; }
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
        if (key === null) computedAccess('load', from, ev(p.get('key')), v);
        else {
          site(key, from, p.node.key, { shorthand: Boolean(p.node.shorthand) });
          load(from, key, v);
          const target = t.isAssignmentPattern(p.node.value) ? p.node.value.left : p.node.value;
          if (!p.node.shorthand && t.isIdentifier(target)) alias(p.node.key, target.name);
        }
        assign(p.get('value'), v);
      }
      return;
    }
    if (t.isArrayPattern(n)) {
      const elements = target.get('elements');
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (!el.node) continue;
        const v = node();
        if (el.isRestElement()) {
          load(from, '[]', v);
          const rest = alloc('array', el.node);
          edge(v, field(rest, '[]'));
          const r = node(); add(r, rest);
          assign(el.get('argument'), r);
        } else {
          whenValue(from, (val) => {
            if (isObj(val) && val.tupleNodes && i < val.tupleNodes.length) edge(val.tupleNodes[i], v);
            else applyLoad(val, '[]', v);
          });
          assign(el, v);
        }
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

    if (t.isImport(callee)) { dynamicImport(path, args[0], args.slice(1), out); return; }
    // The runtime running a factory, and chunks pushing theirs, are modelled by `linkWebpackModules`.
    if (webpack && (path.node === webpack.call || webpack.pushCalls.has(path.node))) {
      if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
        if (webpack.pushCalls.has(path.node)) ev(calleePath.get('object'));
        if (!t.isPrivateName(callee.property)) {
          const wk = keyOf(callee.property, callee.computed);
          if (wk !== null) site(wk, topNode, callee.property, { pin: 'builtin_method' });
        }
      }
      add(out, TOP);
      return;
    }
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
      if (t.isMemberExpression(callee)) site('Function', topNode, callee.property, { pin: 'builtin_method' });
      compileGlobal('function');
      return;
    }
    if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'eval' }) && globalObject(callee.object) && !isNew) {
      site('eval', topNode, callee.property, { pin: 'builtin_method' });
      compileGlobal('script');
      return;
    }

    const aliasedBuiltin = (t.isIdentifier(callee) && !isNew) ? builtinAliasBindings.get(bindingOf(calleePath, callee.name)) : null;
    const aliasedStaticObj = aliasedBuiltin && aliasedBuiltin.startsWith('Object.') && aliasedBuiltin !== 'Object.prototype.hasOwnProperty' ? 'Object' : null;
    const aliasedStaticMethod = aliasedStaticObj ? aliasedBuiltin.slice('Object.'.length) : null;
    const memberName = (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) ? keyOf(callee.property, callee.computed) : aliasedStaticMethod;
    const staticOf = (t.isMemberExpression(callee) && t.isIdentifier(callee.object) && !bindingOf(calleePath, callee.object.name)) ? callee.object.name : aliasedStaticObj;
    const isMember = t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee);
    // The receiver is passed whether or not the method's key can be read (`o[Symbol.iterator]()`).
    const recv = isMember ? ev(calleePath.get('object')) : null;
    // Record callee property site on early-return built-ins so method names like `.at`, `.of`, `.is`,
    // `.log`, `.then` are covered and pinned instead of poisoning unrelated plain objects via `uncovered`.
    const recordBuiltinMemberSite = (recvNode = staticOf ? topNode : recv) => {
      if (isMember && memberName !== null && !t.isPrivateName(callee.property)) {
        site(memberName, recvNode ?? topNode, callee.property, { pin: 'builtin_method' });
      }
    };
    // `x.constructor('code')` is the Function constructor for any function `x`.
    if (memberName === 'constructor' && !isNew && args.length) { recordBuiltinMemberSite(); compileGlobal('function'); escapeAll(args); return; }
    if (t.isSuper(callee)) { superCall(path, argNodes, spreads); return; }

    // Static built-ins.
    if (staticOf && !isNew) {
      const qualified = `${staticOf}.${memberName}`;
      const statics = staticOf === 'Reflect' ? 'Reflect' : staticOf === 'Object' ? 'Object' : null;
      if (statics && (memberName === 'hasOwn' || memberName === 'has')) { recordBuiltinMemberSite(topNode); testsKey(args[1], argNodes[0]); return; }
      if (statics && memberName === 'deleteProperty') { recordBuiltinMemberSite(topNode); testsKey(args[1], argNodes[0]); return; }
      // Enumerations yield the object's keys, not text: a key is read as text only where it is
      // compared, measured, sent out or used on an object from outside (see `keysOf`).
      if (statics && ['keys', 'getOwnPropertyNames', 'ownKeys', 'values', 'entries', 'getOwnPropertySymbols'].includes(memberName)) {
        recordBuiltinMemberSite(topNode);
        const arr = alloc('array', e);
        const of = argNodes[0] ?? topNode;
        if (memberName === 'getOwnPropertySymbols') add(field(arr, '[]'), SYM);
        else if (memberName === 'values') load(of, '*', field(arr, '[]'));
        else if (memberName === 'entries') { const pair = alloc('array', e); add(field(pair, '[]'), keysOf(of)); load(of, '*', field(pair, '[]')); add(field(arr, '[]'), pair); }
        else { add(field(arr, '[]'), keysOf(of)); if (memberName === 'ownKeys') add(field(arr, '[]'), SYM); }
        add(out, arr);
        return;
      }
      if (statics && (memberName === 'get' || memberName === 'set') && argNodes[0] != null && args[1]) {
        recordBuiltinMemberSite(topNode);
        if (memberName === 'get') { if (args[1].isStringLiteral()) { site(args[1].node.value, argNodes[0], args[1].node); load(argNodes[0], args[1].node.value, out); } else computedAccess('load', argNodes[0], argNodes[1], out); }
        else if (argNodes[2] != null) { if (args[1].isStringLiteral()) { site(args[1].node.value, argNodes[0], args[1].node, { write: true }); store(argNodes[0], args[1].node.value, argNodes[2]); } else computedAccess('store', argNodes[0], argNodes[1], argNodes[2]); }
        return;
      }
      if (statics && memberName === 'getPrototypeOf' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        whenValue(argNodes[0], (v) => { if (v === TOP) add(out, TOP); else if (isObj(v)) { if (v.protoNode !== null) edge(v.protoNode, out); else add(out, TOP); } });
        return;
      }
      if (statics && memberName === 'setPrototypeOf' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        if (argNodes[1] != null) whenValue(argNodes[0], (v) => { if (isObj(v)) setProto(v, argNodes[1]); else if (v === TOP) escapeNode(argNodes[1]); });
        edge(argNodes[0], out);
        return;
      }
      if (staticOf === 'Reflect' && memberName === 'apply' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        wireCall(argNodes[0], { isNew: false, argNodes: [], spreads: [argNodes[2] ?? topNode], recv: argNodes[1] ?? null, out, path });
        return;
      }
      if (staticOf === 'Reflect' && memberName === 'construct' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        wireCall(argNodes[0], { isNew: true, argNodes: [], spreads: [argNodes[1] ?? topNode], recv: null, out, path });
        return;
      }
      if (statics && memberName === 'defineProperty' && argNodes[0] != null && argNodes[2] != null) {
        recordBuiltinMemberSite(topNode);
        // The descriptor's value, or its getter's result, is what the key then holds; a setter
        // receives what is stored there.
        const literal = args[1]?.isStringLiteral() ? args[1].node.value : null;
        const holds = node();
        if (literal !== null) {
          site(literal, argNodes[0], args[1].node, { write: true });
          whenValue(argNodes[0], (v) => { if (v === TOP) escapeNode(holds); else if (isObj(v)) edge(holds, field(v, literal)); });
        } else computedAccess('store', argNodes[0], argNodes[1] ?? topNode, holds);
        load(argNodes[2], 'value', holds);
        const g = node(); load(argNodes[2], 'get', g); callbackOf(g, [], holds); whenValue(g, (v) => { if (isObj(v) && v.thisNode) edge(argNodes[0], v.thisNode); });
        const st = node(); load(argNodes[2], 'set', st);
        whenValue(st, (v) => { if (isObj(v) && v.paramNodes) { setter(literal, v); whenValue(argNodes[0], (o) => { if (isObj(o)) o.setter = true; }); } });
        edge(argNodes[0], out);
        return;
      }
      if (statics && memberName === 'defineProperties' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        // The descriptors' keys become the target's: `getOwnPropertyDescriptors(s)` copies `s`.
        const descs = argNodes[1] ?? topNode;
        whenValue(descs, (d) => {
          if (d === TOP) { reflected.push(argNodes[0]); escapeNode(argNodes[0]); return; }
          if (!isObj(d)) return;
          if (d.descriptorsOf != null) whenValue(argNodes[0], (v) => { if (isObj(v)) copyInto(d.descriptorsOf, v); else if (v === TOP) escapeNode(d.descriptorsOf); });
          else whenValue(argNodes[0], (v) => { if (isObj(v)) applyCopy(d, v); });
        });
        const one = node(); load(descs, '*', one);
        const v = node(); load(one, 'value', v);
        const g = node(); load(one, 'get', g); callbackOf(g, [], v);
        store(argNodes[0], '?', v);
        edge(argNodes[0], out);
        return;
      }
      if (statics && memberName === 'getOwnPropertyDescriptors' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        const d = alloc('object', e, { descriptorsOf: argNodes[0] });
        copyInto(argNodes[0], d); // its keys (the values under them are descriptors)
        add(out, d);
        return;
      }
      if (statics && memberName === 'getOwnPropertyDescriptor' && argNodes[0] != null) {
        recordBuiltinMemberSite(topNode);
        const d = alloc('object', e);
        if (args[1]?.isStringLiteral()) { site(args[1].node.value, argNodes[0], args[1].node); load(argNodes[0], args[1].node.value, field(d, 'value')); }
        else computedAccess('load', argNodes[0], argNodes[1] ?? topNode, field(d, 'value'));
        add(out, d);
        return;
      }
      if (staticOf === 'Object' && (memberName === 'fromEntries' || memberName === 'groupBy')) {
        recordBuiltinMemberSite(topNode);
        const o = alloc('object', e);
        if (argNodes[0] != null) {
          if (memberName === 'fromEntries') {
            // `[key, value]` pairs: each pair's elements are its key and its value.
            const pair = node(); load(argNodes[0], '[]', pair);
            const el = node(); load(pair, '[]', el);
            const self = node(); add(self, o);
            computedAccess('store', self, el, el).mixed = true; // keys and values share the pairs
          } else { o.dynamic = true; const group = alloc('array', e); load(argNodes[0], '[]', field(group, '[]')); add(field(o, '?'), group); }
        }
        if (memberName === 'groupBy' && argNodes[1] != null) callbackOf(argNodes[1], [() => { const n = node(); load(argNodes[0] ?? topNode, '[]', n); return n; }], node());
        add(out, o);
        return;
      }
      if (staticOf === 'Object' && memberName === 'assign') {
        recordBuiltinMemberSite(topNode);
        const target = argNodes[0];
        if (target !== null && target !== undefined) {
          // The sources meet in one summary per call, which is copied into each target (copying
          // every source into every target multiplies them in shared helpers).
          const merged = alloc('object', e);
          argNodes.slice(1).forEach((s) => s !== null && copyInto(s, merged));
          spreads.slice(1).forEach((s) => { if (s !== null) { const el = node(); load(s, '[]', el); copyInto(el, merged); } });
          whenValue(target, (v) => { if (v === TOP) escapeValue(merged); else if (isObj(v)) applyCopy(merged, v); });
          edge(target, out);
        }
        return;
      }
      if (staticOf === 'Object' && (memberName === 'freeze' || memberName === 'seal' || memberName === 'preventExtensions')) { recordBuiltinMemberSite(topNode); if (argNodes[0] != null) edge(argNodes[0], out); return; }
      if (staticOf === 'Object' && memberName === 'create') { recordBuiltinMemberSite(topNode); const o = alloc('object', e); if (argNodes[0] != null) { const p = node(); edge(argNodes[0], p); o.protoNode = p; } if (args[1]) escapeNode(argNodes[1]); add(out, o); return; }
      if (staticOf === 'Array' && (memberName === 'from' || memberName === 'of')) {
        recordBuiltinMemberSite(topNode);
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
        recordBuiltinMemberSite(topNode);
        if (memberName === 'resolve') { if (argNodes[0] != null) edge(argNodes[0], out); return; }
        const arr = alloc('array', e);
        if (argNodes[0] != null) load(argNodes[0], '[]', field(arr, '[]'));
        add(out, memberName === 'all' || memberName === 'allSettled' ? arr : TOP);
        if (memberName !== 'all') add(field(arr, '[]'), TOP);
        return;
      }
      if (staticOf === 'JSON' && memberName === 'parse') { recordBuiltinMemberSite(topNode); if (argNodes[1] != null) escapeNode(argNodes[1]); add(out, TOP); return; }
      if (staticOf === 'Symbol' && memberName === 'for') {
        recordBuiltinMemberSite(topNode);
        if (argNodes[0] != null) { stringified.push(argNodes[0]); textUses.push(argNodes[0]); }
        add(out, SYM);
        return;
      }
      if (staticOf === 'Symbol' && memberName === 'keyFor') { recordBuiltinMemberSite(topNode); add(out, PRIM); return; }
      if (staticOf === 'Math' || staticOf === 'Number' || qualified === 'Date.now') { recordBuiltinMemberSite(topNode); add(out, NUM); return; }
      if (PURE_STATICS.has(staticOf) || PURE_STATICS.has(qualified)) { recordBuiltinMemberSite(topNode); add(out, PRIM); return; }
    }
    // Logging shows values to a person; renamed keys there change what is printed, nothing else.
    if (staticOf === 'console' && !isNew) { recordBuiltinMemberSite(topNode); return; }
    if (t.isIdentifier(callee) && !bindingOf(calleePath, callee.name) && !scriptGlobals.has(callee.name) && PURE_FUNCTIONS.has(callee.name)) { pureCall(callee.name, { argNodes, out, isNew, path }); return; }
    // A deep copy carries the keys (and is never anyone else's).
    if (!isNew && t.isIdentifier(callee, { name: 'structuredClone' }) && !bindingOf(calleePath, 'structuredClone')) {
      const c = alloc('object', e);
      if (argNodes[0] != null) copyInto(argNodes[0], c);
      add(out, c);
      return;
    }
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
        recordBuiltinMemberSite();
        const self = argNodes[0] ?? null;
        const isFnToString = builtin === 'toString'
          && (t.isIdentifier(calleePath.node.object.object, { name: 'Function' })
            || t.isIdentifier(calleePath.node.object.object?.object, { name: 'Function' }));
        if (isFnToString) { if (self !== null) stringified.push(self); return; }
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
      recordBuiltinMemberSite();
      testsKey(args[0], recv);
      bindUserMethod();
      return;
    }

    // Methods of arrays, collections and promises (whatever the receiver turns out to be).
    if (recv !== null && !isNew) {
      const m = memberName;
      const elementOf = () => { const n = node(); load(recv, '[]', n); return n; };
      if (m === 'then' || m === 'catch' || m === 'finally') {
        recordBuiltinMemberSite();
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
        recordBuiltinMemberSite();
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
          // A string method reads the text it is called on and given; an array's reads its elements.
          textUses.push(recv);
          argNodes.forEach((a) => a !== null && textUses.push(a));
          if (m === 'join' || m === 'includes' || m === 'indexOf' || m === 'lastIndexOf') textUses.push(elementOf());
          if (m === 'split') {
            const arr = alloc('array', e);
            const sep = args[0];
            const limitArg = args[1];
            const constSplit = isMember && t.isStringLiteral(callee.object) && sep?.isStringLiteral()
              && (args.length === 1 || (args.length === 2 && limitArg?.isNumericLiteral()));
            if (constSplit) {
              const parts = args.length === 2
                ? callee.object.value.split(sep.node.value, limitArg.node.value)
                : callee.object.value.split(sep.node.value);
              const uniq = [...new Set(parts)];
              if (uniq.length < cap) {
                for (const text of uniq) {
                  add(field(arr, '[]'), { kind: 'str', prim: true, text, node: null, observed: false });
                }
              } else {
                add(field(arr, '[]'), PRIM);
              }
            } else {
              add(field(arr, '[]'), PRIM);
            }
            add(out, arr);
          } else if (m === 'match' || m === 'matchAll' || m === 'exec') { const arr = alloc('array', e); add(field(arr, '[]'), PRIM); add(out, arr); }
          else if (NUMBER_METHODS.has(m)) add(out, NUM);
          else if (!['has', 'delete', 'clear', 'test', 'includes', 'startsWith', 'endsWith', 'preventDefault', 'stopPropagation'].includes(m)) add(out, PRIM);
        }
        // Sorting without a comparator orders by text.
        if ((m === 'sort' || m === 'toSorted') && argNodes[0] == null) textUses.push(elementOf());
        if (m === 'forEach' && argNodes[0] != null) callbackOf(argNodes[0], [elementOf, elementOf, () => recv], node());
        bindUserMethod();
        return;
      }
    }

    if (jsxFactory(path, calleePath, argNodes, out)) return;
    if (frameworkStateHook(path, calleePath, args, argNodes, spreads, out)) return;
    // General call: resolve the callee's functions; anything external makes it an unknown call.
    const calleeNode = ev(calleePath);
    // `this.m(...)`: whatever object `this` turns out to be, the `m` found where this function is
    // defined (its class, the object it is a method of) is what runs; the outside holding an
    // instance does not make the call unknown.
    const home = isMember && t.isThisExpression(callee.object) && memberName !== null ? methodHome(calleePath, memberName) : null;
    wireCall(calleeNode, { isNew, argNodes, spreads, recv, out, path, home });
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
          declareFn(v);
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
      // `a.push.apply(a, items)`, `Array.prototype.push.call(a, x)`.
      const method = calleePath.node.object;
      if (t.isMemberExpression(method) && !method.computed && t.isIdentifier(method.property) && ARRAY_ADD.has(method.property.name) && argNodes[0] != null) {
        if (m === 'call') argNodes.slice(1).forEach((a) => a !== null && store(argNodes[0], '[]', a));
        else if (argNodes[1] != null) { const el = node(); load(argNodes[1], '[]', el); store(argNodes[0], '[]', el); }
        add(out, NUM);
        return;
      }
      const thisArg = argNodes[0] ?? null;
      const rest = m === 'call' ? argNodes.slice(1) : [];
      const restSpreads = m === 'call' ? spreads.slice(1) : [argNodes[1] ?? null];
      wireCall(fnNode, { isNew: false, argNodes: m === 'call' ? rest : [], spreads: m === 'call' ? restSpreads : restSpreads, recv: thisArg, out, path });
    }
  }

  // `Object.prototype.X`, `Array.prototype.X`, `{}.X`, `[].X`, or a constant alias of `Object.prototype.hasOwnProperty`.
  function builtinMethod(path) {
    const n = path.node;
    if (t.isIdentifier(n)) {
      const ab = builtinAliasBindings.get(bindingOf(path, n.name));
      if (ab === 'Object.prototype.hasOwnProperty') return 'hasOwnProperty';
      return null;
    }
    if (!t.isMemberExpression(n) || n.computed || !t.isIdentifier(n.property)) return null;
    const o = n.object;
    if (t.isObjectExpression(o) && !o.properties.length) return n.property.name;
    if (t.isArrayExpression(o) && !o.elements.length) return n.property.name;
    if (t.isIdentifier(o, { name: 'Function' }) && n.property.name === 'toString' && !bindingOf(path, 'Function')) return 'toString';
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
        if (up.node) whenValue(withCtx(s.ctx ?? null, () => ev(up)), construct);
        return;
      }
      const ctor = s.cls ? s.ctor : s.fn ? s : null;
      if (!ctor) { argNodes.forEach((a) => a !== null && escapeNode(a)); return; }
      if (ctor.fn) declareFn(ctor);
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
    const rec = { calleeNode, home: null, ...c, ctx: curCtx, resolved: false, unknown: false, sawTop: false };
    callRecords.push(rec);
    whenValue(calleeNode, (v) => {
      if (v === TOP) {
        if (!rec.home) { markUnknown(rec); return; }
        if (rec.sawTop) return;
        rec.sawTop = true;
        whenValue(rec.home, (h) => { if (isObj(h) && (h.fn || h.builtin)) { rec.resolved = true; wireOne(h, rec); } });
      } else if (v.prim) { /* calling a primitive throws */ }
      else if (v.fn || v.cls || v.builtin) { rec.resolved = true; wireOne(v, rec); }
      else markUnknown(rec); // calling a plain object: not ours to explain
    });
  }
  // The method `name` as found from the function `this` belongs to: a class method's class (its
  // prototype, or the class for a static one), or the objects the function is stored on.
  function methodHome(path, name) {
    const fn = path.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClassProperty() || p.isStaticBlock());
    if (!fn) return null;
    const out = node();
    if (fn.isClassMethod() || fn.isClassPrivateMethod() || fn.isClassProperty() || fn.isStaticBlock()) {
      const seen = new Set();
      const inClass = (cls) => {
        if (seen.has(cls)) return;
        seen.add(cls);
        edge(field(fn.node.static ? cls : cls.protoAlloc, name), out);
        const sup = cls.cls.get('superClass');
        if (sup.node) whenValue(withCtx(cls.ctx ?? null, () => ev(sup)), (s) => { if (isObj(s) && s.cls) inClass(s); });
      };
      inClass(classOf(fn.parentPath.parentPath));
    } else { const f = functionOf(fn); lookupHome(f.cloneOf ?? f, name, out); }
    return out;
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
    if (v.pure) { pureCall(v.pure, rec); return; }
    // A bundle's module factory is run by the module system: the module, its exports and
    // `require` come from (and go to) the outside, so modules share nothing the analysis follows.
    if (v.moduleFactory) { markUnknown(rec); return; }
    if (cloneable(v, rec)) { wireOne(cloneFor(v, rec), rec); return; }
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
    declareFn(target);
    target.paramNodes.forEach((p, i) => {
      if (target.restIndex === i) {
        rec.argNodes.slice(i).forEach((a) => a !== null && edge(a, field(target.restAlloc, '[]')));
        rec.spreads.slice(i).forEach((s) => s !== null && s !== undefined && load(s, '[]', field(target.restAlloc, '[]')));
        return;
      }
      const a = rec.argNodes[i];
      if (a !== null && a !== undefined) edge(a, p);
      // An omitted trailing argument with no preceding spread binds `undefined` (primitive),
      // so optional-callback helpers like esbuild's `(o, m, g) => g ? g.call(o) : m.get(o)`
      // do not falsely escape `o` when `g` is never passed.
      else if (a === undefined && !rec.spreads.slice(0, i + 1).some((s) => s !== null && s !== undefined)) add(p, PRIM);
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
    whenValue(withCtx(cls.ctx ?? null, () => ev(sup)), (s) => {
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
    const chunkName = (v) => typeof v === 'string' && (v.startsWith('webpackChunk') || v.startsWith('webpackJsonp'));
    const pushes = [];
    for (const prog of programs) traverse(prog.ast, {
      'Identifier|StringLiteral'(path) {
        if (chunkName(path.node.name ?? path.node.value)) chunked = true;
      },
      CallExpression(path) {
        // A chunk's `(self.webpackChunkX ||= []).push([[ids], modules, runtime?])`.
        const callee = path.node.callee;
        const arg = path.node.arguments[0];
        if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'push' }) && t.isArrayExpression(arg)
            && t.isArrayExpression(arg.elements[0]) && (t.isObjectExpression(arg.elements[1]) || t.isArrayExpression(arg.elements[1]))) {
          let names = false;
          t.traverseFast(callee.object, (n) => { if (chunkName(n.name) || chunkName(n.value)) names = true; });
          if (names) {
            const el = path.get('arguments.0.elements');
            pushes.push({ call: path.node, ids: arg.elements[0].elements.map((x) => (t.isNumericLiteral(x) || t.isStringLiteral(x) ? String(x.value) : null)),
              modules: el[1], runtime: el[2]?.isFunction() ? el[2] : null });
          }
        }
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
      // The modules of the runtime's own registry and of every chunk pushed to it.
      const collect = (reg) => {
        if (reg.isObjectExpression()) {
          for (const p of reg.get('properties')) {
            if ((!p.isObjectProperty() && !p.isObjectMethod()) || (p.node.computed && !t.isStringLiteral(p.node.key) && !t.isNumericLiteral(p.node.key))) continue;
            const k = p.node.key;
            const id = t.isNumericLiteral(k) ? String(k.value) : t.isStringLiteral(k) ? k.value : k.name;
            const fn = p.isObjectMethod() ? p : p.get('value');
            if (fn.isFunction()) factoriesById.set(id, fn);
          }
        } else reg.get('elements').forEach((el, i) => { if (el.node && el.isFunction()) factoriesById.set(String(i), el); });
      };
      collect(registry);
      for (const ch of pushes) collect(ch.modules);
      // The runtime's own code (outside the factories) keeps the registry: its uses of `require`
      // and `require.m` are not modules reaching each other.
      const rootOf = requireBinding.scope.path;
      webpack = { requireBinding, registryBinding, call, factoriesById, chunked, modules: new Map(), factoryNodes: new Set([...factoriesById.values()].map((p) => p.node)),
        runtimeRanges: [rootOf.node, ...pushes.map((ch) => ch.runtime?.node).filter(Boolean)].map((n) => [n.start, n.end]),
        pushCalls: new Set(pushes.map((ch) => ch.call)), present: new Set(pushes.flatMap((ch) => ch.ids)), loaded: new Set(), loadsUnknown: false };
      reqBindings.add(requireBinding);
      for (const fp of factoriesById.values()) {
        const r = fp.node.params[2];
        if (t.isIdentifier(r)) { const b = fp.scope.getOwnBinding(r.name); if (b) reqBindings.add(b); }
      }
      for (const ch of pushes) {
        const r = ch.runtime?.node.params[0];
        if (t.isIdentifier(r)) { const b = ch.runtime.scope.getOwnBinding(r.name); if (b) reqBindings.add(b); }
      }
    }
  }
  const inWebpackRuntime = (path) => {
    const n = path.node;
    if (!webpack.runtimeRanges.some(([a, b]) => n.start >= a && n.end <= b)) return false;
    return !path.findParent((p) => webpack.factoryNodes.has(p.node));
  };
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
      if ((k === 'm' || k === 'c' || k === null) && !inWebpackRuntime(path)) registryEscapes = true;
      return;
    }
    // The runtime handing itself to a factory, or `require.bind(require, id)` (a lazy import).
    if (parent.node === webpack?.call) return;
    if (parent.isCallExpression() && parent.node.arguments[0] === path.node && t.isMemberExpression(parent.node.callee)
        && keyOf(parent.node.callee.property, parent.node.callee.computed) === 'bind') return;
    // The runtime handing `require` to its own helpers (a chunk's entry function).
    if (parent.isCallExpression() && parent.node.arguments.includes(path.node) && inWebpackRuntime(path)) return;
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
    // `require.t.bind(require, id, mode)`: a lazy import's namespace loader.
    if (callee.isMemberExpression() && keyOf(callee.node.property, callee.node.computed) === 'bind' && callee.get('object').isMemberExpression()
        && isRequire(callee.get('object.object')) && keyOf(callee.node.object.property, callee.node.object.computed) === 't') {
      site('t', topNode, callee.node.object.property);
      site('bind', topNode, callee.node.property);
      args.forEach((a) => ev(a));
      add(out, moduleLoader(moduleIdOf(args[1]), true, path.node));
      return true;
    }
    if (!callee.isMemberExpression() || callee.node.computed || !isRequire(callee.get('object')) || !t.isIdentifier(callee.node.property)) return false;
    // Account for webpack runtime helper calls (`n.d`, `n.o`, `n.r`, `n.e`, `n.n`, `n.t`, `n.O`,
    // `n.bind`, etc.) on `topNode` (`external_object`, never renamed) so they do not land in
    // `uncovered` and poison disjoint safe module exports sharing the same single-letter key.
    site(callee.node.property.name, topNode, callee.node.property);
    // `require.bind(require, id)`: a function returning module `id`'s exports (a lazy import).
    if (callee.node.property.name === 'bind') {
      args.forEach((a) => ev(a));
      add(out, moduleLoader(moduleIdOf(args[1]), false, path.node));
      return true;
    }
    const argNodes = args.map((a) => (a.isSpreadElement() ? null : ev(a)));
    switch (callee.node.property.name) {
      case 'e': {
        // Loading a chunk: the app must hold it for its modules to be followed.
        const id = moduleIdOf(args[0]);
        if (id === null) webpack.loadsUnknown = true; else webpack.loaded.add(id);
        add(out, TOP);
        return true;
      }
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
            alias(p.node.key, p.isObjectProperty() ? returnedName(p.node.value) : returnedName(p.node));
            const g = node(); load(keys, key, g); define(key, g);
          }
        } else if (args[1].isStringLiteral() && getter != null) {
          site(args[1].node.value, target, args[1].node, { write: true });
          alias(args[1].node, returnedName(args[2].node));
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
        if (id === null) { registryEscapes = true; add(out, TOP); return true; }
        edge(webpackNamespace(id, path.node), out);
        return true;
      }
      default:
        argNodes.forEach((a) => a !== null && escapeNode(a));
        add(out, TOP);
        return true;
    }
  }

  // A module's namespace as `require.t` makes it: its exports' keys, and the exports as `default`.
  function webpackNamespace(id, at) {
    const out = node();
    const m = webpack.modules.get(id);
    if (!m) { add(out, TOP); return out; }
    m.required = true;
    const ns = alloc('object', at, { namespace: true });
    const ex = node(); load(m.mNode, 'exports', ex);
    copyInto(ex, ns);
    edge(ex, field(ns, 'default'));
    add(out, ns);
    return out;
  }
  function moduleLoader(id, namespace, at) {
    const f = alloc('function', at, { fn: null, builtin: 'require', paramNodes: [node(), node()], thisNode: node(), retNode: node(), argumentsNode: node() });
    const m = id !== null ? webpack.modules.get(id) : null;
    if (!m) { if (id === null) registryEscapes = true; add(f.retNode, TOP); return f; }
    m.required = true;
    if (namespace) edge(webpackNamespace(id, at), f.retNode); else load(m.mNode, 'exports', f.retNode);
    return f;
  }

  // ---- statements ----------------------------------------------------------------------------------
  // Module namespaces and import resolution (an app's paths; a lone file resolves nothing).
  const programByPath = new Map();
  const normPath = (p) => String(p).replace(/[?#].*$/, '').replace(/^\.\//, '').replace(/^\/+/, '');
  for (const prog of programs) if (prog.path) programByPath.set(normPath(prog.path), prog);
  function resolveModule(prog, spec) {
    if (!closed || !prog?.path || typeof spec !== 'string' || !/^(\.{1,2}\/|\/)/.test(spec)) return null;
    const p = normPath(prog.path);
    const joined = spec.startsWith('/') ? spec.slice(1) : (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '') + spec;
    const parts = [];
    for (const seg of joined.replace(/[?#].*$/, '').split('/')) { if (seg === '.' || seg === '') continue; if (seg === '..') parts.pop(); else parts.push(seg); }
    return programByPath.get(parts.join('/')) ?? null;
  }
  const namespaceOf = (prog) => {
    if (!prog.ns) { prog.ns = alloc('object', prog.ast.program, { namespace: true }); prog.nsNode = node(); add(prog.nsNode, prog.ns); }
    return prog.ns;
  };
  const namespaceNode = (prog) => { namespaceOf(prog); return prog.nsNode; };
  let importsUnknown = false; // `import(expr)`: any module may be loaded
  // `import(spec)`: the namespace of the module it names (`then` and `await` see through promises).
  function dynamicImport(path, specPath, rest, out) {
    const spec = specPath?.isStringLiteral() ? specPath.node.value : null;
    const target = spec !== null ? resolveModule(programOf(path), spec) : null;
    for (const r of rest) ev(r);
    if (target) { add(out, namespaceOf(target)); return; }
    if (spec === null) { importsUnknown = true; if (specPath?.node) escapeNode(ev(specPath)); }
    add(out, TOP);
  }
  // Module factories of webpack/browserify-style bundles: a map (object with numeric or path keys,
  // or an array passed to the bundle's bootstrap) of at least three functions of at most three
  // parameters.
  const isFactory = (p) => (p.isFunctionExpression() || p.isArrowFunctionExpression() || p.isObjectMethod()) && p.node.params.length <= 3;
  const factories = [];
  for (const prog of programs) traverse(prog.ast, {
    ObjectExpression(path) {
      const props = path.get('properties');
      if (props.length < 3) return;
      const keyed = props.every((p) => (p.isObjectProperty() || p.isObjectMethod()) && (t.isNumericLiteral(p.node.key)
        || (t.isStringLiteral(p.node.key) && /[./]/.test(p.node.key.value))) && isFactory(p.isObjectMethod() ? p : p.get('value')));
      if (keyed) for (const p of props) factories.push(p.isObjectMethod() ? p : p.get('value'));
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

  const statementVisitor = {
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
      if (path.isForInStatement()) add(v, keysOf(right));
      else load(right, '[]', v);
      const left = path.get('left');
      if (left.isVariableDeclaration()) assign(left.get('declarations.0.id'), v);
      else assign(left, v);
    },
    // ES modules: a module's namespace holds its exports under their exported names (key sites
    // like any other); an import is a read of the namespace it resolves to.
    ExportNamedDeclaration(path) {
      const prog = programOf(path);
      const ns = namespaceNode(prog);
      const d = path.get('declaration');
      if (d.node) {
        // (The exported name is the binding's own: it is renamed with the binding or not at all.)
        for (const id of Object.values(d.getBindingIdentifiers())) {
          const b = path.scope.getBinding(id.name);
          site(id.name, ns, null, { pin: 'declaration_export' });
          if (b) store(ns, id.name, varNode(b));
        }
      }
      const from = path.node.source ? resolveModule(prog, path.node.source.value) : null;
      for (const sp of path.get('specifiers')) {
        const exp = sp.node.exported;
        const name = exp.name ?? exp.value;
        if (sp.isExportSpecifier()) {
          const local = sp.node.local;
          const short = local.start === exp.start;
          let value = topNode;
          if (path.node.source) {
            if (from) { value = node(); const src = namespaceNode(from); site(local.name ?? local.value, src, local); load(src, local.name ?? local.value, value); }
          } else {
            const b = path.scope.getBinding(local.name);
            if (b) value = varNode(b);
            if (!short) alias(exp, local.name);
          }
          site(name, ns, exp, { write: true, spec: short && !path.node.source ? 'export' : null });
          store(ns, name, value);
        } else if (sp.isExportNamespaceSpecifier()) {
          site(name, ns, exp, { write: true });
          store(ns, name, from ? namespaceNode(from) : topNode);
        } else store(ns, name, topNode);
      }
    },
    ExportAllDeclaration(path) {
      const prog = programOf(path);
      const from = resolveModule(prog, path.node.source.value);
      const ns = namespaceOf(prog);
      if (from) copyInto(namespaceNode(from), ns);
      else { add(field(ns, '?'), TOP); ns.unknownKeys = true; }
    },
    ExportDefaultDeclaration(path) {
      const ns = namespaceNode(programOf(path));
      const d = path.get('declaration');
      let value;
      if (d.isFunctionDeclaration() || d.isClassDeclaration()) { value = node(); add(value, d.isFunctionDeclaration() ? functionOf(d) : classOf(d)); }
      else value = ev(d);
      store(ns, 'default', value);
    },
    ImportDeclaration(path) {
      const from = resolveModule(programOf(path), path.node.source.value);
      for (const sp of path.get('specifiers')) {
        const b = path.scope.getBinding(sp.node.local.name);
        if (!b) continue;
        if (!from) { add(varNode(b), TOP); continue; }
        const src = namespaceNode(from);
        if (sp.isImportNamespaceSpecifier()) edge(src, varNode(b));
        else if (sp.isImportDefaultSpecifier()) load(src, 'default', varNode(b));
        else {
          const imp = sp.node.imported;
          const name = imp.name ?? imp.value;
          const short = imp.start === sp.node.local.start;
          site(name, src, imp, { spec: short ? 'import' : null });
          if (!short) alias(imp, sp.node.local.name);
          load(src, name, varNode(b));
        }
      }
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
  };
  // Pre-index external framework imports (React/Preact/Vue/Solid) and immutable top-level/module
  // aliases of `Object.defineProperty`, `Object.getOwnPropertyDescriptor`, `Object.getOwnPropertyNames`,
  // and `Object.prototype.hasOwnProperty` (esbuild hoisted helpers) before evaluating statements.
  const TRACKED_OBJECT_STATICS = new Set(['defineProperty', 'getOwnPropertyDescriptor', 'getOwnPropertyNames']);
  const reassignedClassicGlobals = new Set();
  if (programs.length > 1) {
    for (const prog of programs) {
      if (prog.ns) continue;
      traverse(prog.ast, {
        AssignmentExpression(path) {
          for (const nm of Object.keys(t.getBindingIdentifiers(path.node.left))) {
            const b = bindingOf(path, nm);
            if (!b || b.scope.path.isProgram()) reassignedClassicGlobals.add(nm);
          }
        },
        UpdateExpression(path) {
          if (t.isIdentifier(path.node.argument)) {
            const nm = path.node.argument.name;
            const b = bindingOf(path, nm);
            if (!b || b.scope.path.isProgram()) reassignedClassicGlobals.add(nm);
          }
        },
      });
    }
  }
  for (const prog of programs) {
    traverse(prog.ast, {
      ImportDeclaration(path) {
        const from = resolveModule(prog, path.node.source.value);
        if (from) return;
        const pkg = pkgKindOf(String(path.node.source.value || ''));
        if (pkg === 'vue') hasVueImport = true;
        for (const sp of path.get('specifiers')) {
          const b = path.scope.getBinding(sp.node.local.name);
          if (!b) continue;
          if (sp.isImportNamespaceSpecifier() || sp.isImportDefaultSpecifier()) {
            if (pkg) externalHookNamespaces.set(b, pkg);
            else unresolvedImportNamespaces.add(b);
          } else if (pkg) {
            const imp = sp.node.imported;
            const impName = imp?.name ?? imp?.value;
            const kind = HOOK_KIND_BY_PKG[pkg]?.[impName];
            if (kind) externalHookBindings.set(b, kind);
          }
        }
      },
      VariableDeclarator(path) {
        if (!t.isIdentifier(path.node.id) || !path.node.init) return;
        const name = path.node.id.name;
        const b = path.scope.getBinding(name);
        if (!b || !b.constant || (b.constantViolations?.length || 0) > 0) return;
        // Only alias top-level/module/outer-wrapper bindings, never cross-script reassigned classic globals.
        if (programs.length > 1 && b.scope.path.isProgram() && !prog.ns && reassignedClassicGlobals.has(name)) return;
        const init = path.node.init;
        if (
          t.isMemberExpression(init)
          && !init.computed
          && t.isIdentifier(init.object, { name: 'Object' })
          && !bindingOf(path, 'Object')
          && t.isIdentifier(init.property)
          && TRACKED_OBJECT_STATICS.has(init.property.name)
        ) {
          builtinAliasBindings.set(b, `Object.${init.property.name}`);
        } else if (builtinMethod(path.get('init')) === 'hasOwnProperty') {
          builtinAliasBindings.set(b, 'Object.prototype.hasOwnProperty');
        }
      },
    });
  }
  for (const prog of programs) traverse(prog.ast, statementVisitor);
  // Bindings never assigned in a way the analysis saw (e.g. `var x;` then `x = ...` handled by
  // assign) are fine; hoisted function declarations were added above.
  // A module's exports are the outside's unless the app is closed (only its own modules import).
  for (const prog of programs) if (prog.ns && (!closed || importsUnknown)) escapeNode(prog.nsNode);
  // Modules other code may require: chunks this file set does not hold (in a closed app, only those
  // a chunk load names that are missing), or anything once the registry escapes.
  const missingChunks = webpack ? (closed ? webpack.loadsUnknown || [...webpack.loaded].some((id) => !webpack.present.has(id)) : webpack.chunked) : false;
  if (webpack) for (const m of webpack.modules.values()) if (missingChunks || registryEscapes || !m.required) escapeNode(m.mNode);
  if (reachesGlobals || globalNamesReached.size) {
    for (const [name, b] of scriptGlobals) {
      if (reachesGlobals || globalNamesReached.has(name)) { escapeNode(varNode(b)); add(varNode(b), TOP); }
    }
  }
  // Program-level `this` and CommonJS `module`/`exports` are external by construction (globals).
  run();
  // A computed key that never held a value may be any key.
  let again = false;
  for (const rec of computed) {
    if (pts[rec.key].size) continue;
    reflectOnce(rec);
    if (rec.kind === 'load') load(rec.obj, '*', rec.value); else if (rec.kind === 'store') store(rec.obj, '?', rec.value);
    again = true;
  }
  if (again) run();
  // Calls whose callee holds nothing known (a property never defined here, a value of a type
  // the analysis does not model) are calls into the unknown.
  for (let round = 0; round < 8; round++) {
    let changed = false;
    for (const rec of callRecords) {
      if (rec.unknown || rec.resolved) continue;
      const held = [...pts[rec.calleeNode]];
      // Calling only primitives throws; a `this.m()` whose home has no `m` is unknown after all.
      if (held.length && held.every((v) => v.prim)) continue;
      if (!held.some((v) => isObj(v) && (v.fn || v.cls || v.builtin))) { markUnknown(rec); changed = true; }
    }
    run();
    if (!changed) break;
  }
  // Strings and keys read as text: compared (with what may be text), measured, sent out.
  for (const n of textUses) for (const v of pts[n]) observeText(v);
  const textual = (n) => { for (const v of pts[n]) if (v === TOP || v === PRIM || isText(v)) return true; return false; };
  for (let i = 0; i < comparisons.length; i += 2) {
    const a = comparisons[i];
    const b = comparisons[i + 1];
    if (textual(b)) for (const v of pts[a]) observeText(v);
    if (textual(a)) for (const v of pts[b]) observeText(v);
  }
  // Computed keys: a string literal that names a key is one of its sites; an enumerated key used on
  // another object joins their keys (one family), unless that object is the outside's.
  const keyJoins = [];
  for (const rec of computed) {
    const outside = [...pts[rec.obj]].some((v) => v === TOP || (isObj(v) && (v.native || v.escaped)));
    let unknown = !pts[rec.key].size;
    for (const kv of pts[rec.key]) {
      if (kv.kind === 'str') {
        if (rec.mixed) { observeText(kv); continue; }
        site(kv.text, rec.obj, kv.node, { str: kv, write: rec.kind === 'store' });
        if (rec.kind === 'load' && kv.text === 'name') nameReads.push(rec.obj);
        if (rec.kind === 'load' && kv.text === 'toString') stringified.push(rec.obj);
      } else if (kv.kind === 'key') {
        keyJoins.push(kv.of, rec.obj);
        if (outside) observeText(kv);
      } else if (kv === TOP || kv === PRIM || kv.kind === 'array') unknown = true;
    }
    // Unknown computed loads can observe `.name` (`fn[k]`), whereas reading `fn[k]` alone never
    // invokes `toString()` — actual invocations (`fn[k]()`, `fn[k].call(fn)`) flow through
    // `functionToString.thisNode` via `applyLoad(v, '*', dst)`.
    if (unknown && rec.kind === 'load') { nameReadsLocal.push(rec.obj); }
  }
  // An enumerated key read as text: its object's keys are reflected.
  for (const kv of keyValues) if (kv.observed) reflected.push(kv.of);
  // Copying an object of unknown keys gives the copy unknown keys.
  const unknownKeys = (v) => { if (v.dynamic) return; v.dynamic = true; for (const d of v.copiesTo) unknownKeys(d); };
  for (const a of allocs) if (a.unknownKeys) unknownKeys(a);
  // Enumerating an object enumerates the keys it copied and the ones it inherits.
  const enumerate = (v) => {
    if (!isObj(v) || v.dynamic) return;
    v.dynamic = true;
    for (const src of v.copiedFrom) enumerate(src);
    if (v.protoNode !== null) for (const p of pts[v.protoNode]) enumerate(p);
  };
  for (const r of reflected) for (const v of pts[r]) enumerate(v);

  // ---- queries ----------------------------------------------------------------------------------
  const functionsAt = (n) => [...pts[n]].filter((v) => isObj(v) && (v.fn || v.cls));
  // Track which nodes can hold an escaped non-namespace local object (which collapses to TOP),
  // and which nodes receive values loaded from a field of such an object (or from a capped node).
  // Arbitrary external data reads like `space.name` carry TOP without `fromEscapedField` and must
  // not taint unrelated escaped functions, whereas reads on a field of an escaped local container
  // (`var o={f:fn}; send(o); o.f.name`) still observe escaped `inField` functions soundly.
  const holdsEscapedLocal = new Uint8Array(nextNode);
  const fromEscapedField = new Uint8Array(nextNode);
  const escQ = [];
  const fieldQ = [];
  const markHoldsEscaped = (n) => {
    if (n >= 0 && n < nextNode && !holdsEscapedLocal[n]) { holdsEscapedLocal[n] = 1; escQ.push(n); }
  };
  const markFromEscapedField = (n) => {
    if (n >= 0 && n < nextNode && !fromEscapedField[n]) { fromEscapedField[n] = 1; fieldQ.push(n); }
  };
  for (const n of escapedLocalNodes) markHoldsEscaped(n);
  for (let n = 0; n < nextNode; n++) {
    if (capped[n]) markFromEscapedField(n);
    for (const v of pts[n]) {
      if (isObj(v) && v.escaped && !v.paramNodes && !v.cls && !v.namespace) {
        markHoldsEscaped(n);
        break;
      }
    }
  }
  while (escQ.length) {
    const n = escQ.pop();
    for (const to of succ[n] || []) markHoldsEscaped(to);
    for (const { dst } of loads[n] || []) {
      markHoldsEscaped(dst);
      markFromEscapedField(dst);
    }
    for (const dstAlloc of copies[n] || []) {
      const qField = dstAlloc.fields.get('?');
      if (qField !== undefined) {
        markHoldsEscaped(qField);
        markFromEscapedField(qField);
      }
    }
  }
  while (fieldQ.length) {
    const n = fieldQ.pop();
    for (const to of succ[n] || []) markFromEscapedField(to);
    for (const { dst } of loads[n] || []) markFromEscapedField(dst);
  }
  // An escaped object flows as TOP, so a function read back out of one arrives as TOP: where a
  // `.name` read sees TOP coming from an escaped local object's field (or widening/capping), every
  // escaped function that sat in a field may be it. Source text is followed only through the flow:
  // a function the outside hands back is assumed not to be converted to text here.
  const observed = (reads, topRule) => {
    const out = new Set(reads.flatMap(functionsAt).map((a) => a.node));
    const topHit = widened
      ? reads.some((n) => pts[n].has(TOP))
      : topRule && reads.some((n) => pts[n].has(TOP) && fromEscapedField[n]);
    if (topHit) {
      for (const a of allocs) if ((a.fn || a.cls) && a.escaped && (a.inField || widened) && a.node) out.add(a.node);
    }
    return out;
  };
  const stringifiedNodes = () => observed([...stringified, functionToString.thisNode], false);
  // The source ranges whose text is observed (stringified functions and classes).
  const sourceRegions = () => [...stringifiedNodes()].filter((n) => n.start != null).map((n) => [n.start, n.end]).sort((a, b) => a[0] - b[0]);

  const siteReason = (s) => {
    if (s.pin) return s.pin;
    if (s.str?.observed) return 'key_text_observed';
    for (const v of pts[s.recv]) {
      if (v === TOP) return 'external_object';
      if (v.prim) continue;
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
      if (v.protoNode !== null) for (const p of pts[v.protoNode]) if (isObj(p)) join(v.id, p.id);
    }
    for (let i = 0; i < keyJoins.length; i += 2) {
      let first = -1;
      for (const n of [keyJoins[i], keyJoins[i + 1]]) for (const v of pts[n]) if (isObj(v)) { if (first < 0) first = v.id; else join(first, v.id); }
    }
    // A component is provably plain-object-only when every allocation in it is a non-native plain
    // `object` with no custom prototype (`protoNode === null`, no `__proto__` property) and not a
    // module, exports, or namespace object.
    const compPlain = new Map();
    for (const v of allocs) {
      const r = root(v.id);
      const isPlain = v.kind === 'object' && !v.native && v.protoNode === null
        && !v.module && !v.exportsOf && !v.namespace && !v.fields.has('__proto__');
      if (!compPlain.has(r)) compPlain.set(r, isPlain);
      else if (!isPlain) compPlain.set(r, false);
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
        if (v.prim) continue;
        any = true;
        if (v === TOP) roots.add(-1); else roots.add(root(v.id));
      }
      for (const r of roots) union(id, mk(`${s.key}\u0000${r}`));
      if (!any && !s.pin) unattached.push(i);
    });
    // One text, one edit: sites at the same position (a literal reaching several keys, a function
    // analysed per call site, a shorthand re-export) are one family.
    const byPos = new Map();
    sites.forEach((s, i) => {
      if (!s.node) return;
      const at = byPos.get(s.node.start);
      if (at === undefined) byPos.set(s.node.start, siteIds[i]); else union(siteIds[i], at);
    });
    const families = new Map();
    const unattachedSet = new Set(unattached);
    sites.forEach((s, i) => {
      if (unattachedSet.has(i)) return;
      const fRoot = find(siteIds[i]);
      let f = families.get(fRoot);
      if (!f) families.set(fRoot, (f = { key: s.key, reason: globalReason(s.key), sites: [], seen: new Set(), components: new Set() }));
      for (const v of pts[s.recv]) {
        if (v.prim) continue;
        f.components.add(v === TOP ? -1 : root(v.id));
      }
      f.reason ||= siteReason(s);
      if (!s.node) { f.reason ||= 'key_not_editable'; return; }
      const start = t.isStringLiteral(s.node) ? s.node.start + 1 : s.node.start;
      if (inRegion(start)) f.reason ||= 'source_text_observed';
      if (f.seen.has(start)) return;
      f.seen.add(start);
      f.sites.push({ start, end: t.isStringLiteral(s.node) ? s.node.end - 1 : s.node.end, quoted: t.isStringLiteral(s.node), shorthand: Boolean(s.shorthand), spec: s.spec ?? null });
    });
    const out = [...families.values()].map(({ seen, components, ...f }) => {
      const comps = [...components];
      const plainObject = comps.length > 0 && comps.every((c) => c >= 0 && compPlain.get(c) === true);
      return { ...f, components: comps, plainObject, sites: f.sites.sort((a, b) => a.start - b.start) };
    });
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
    aliases: () => aliases,
    nameObservedFunctions: () => new Set([...observed(nameReads, true), ...observed(nameReadsLocal, false)]),
    stringifiedFunctions: stringifiedNodes,
    stats: () => ({ nodes: nextNode, allocations: allocs.length, escaped: allocs.filter((a) => a.escaped).length, steps, widened, cappedNodes,
      webpackModules: webpack ? webpack.modules.size : 0, webpackLinked: Boolean(webpack && !missingChunks && !registryEscapes), clones,
      programs: programs.length }),
  };
}
