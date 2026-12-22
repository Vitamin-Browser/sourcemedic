// Runtime differential for one unit whose rewrite is not provably equivalent.
//
// Both versions run in fresh node:vm contexts inside the Bubblewrap worker. Every free name that
// is not a JavaScript builtin (other units, DOM, framework globals) is a recording stub: calling,
// constructing or assigning through it is logged, and it returns further stubs. Each function the
// unit defines is called with generated arguments (numbers, strings, arrays, objects, null,
// undefined and stub objects such as an event); the result, the thrown error type, the calls
// made through stubs and the arguments after the call (mutation) must match. `Math.random` and
// `Date.now` are pinned. A test only counts when the original returned normally on enough inputs.
import vm from 'node:vm';
import { isIsolatedWorker, runIsolated } from '#isolated-execution';

const PRELUDE = `
const __log = [];
const __paths = new WeakMap();
const __cache = new Map();
let __seed = 12345;
let __capturedFns = [];
let __capturedMap = new Map();
let __curCbDepth = 0;
let __unprobedCb = false;
Math.random = () => { __seed = (__seed * 16807) % 2147483647; return (__seed - 1) / 2147483646; };
Date.now = () => 1700000000000;
function __child(path) { if (!__cache.has(path)) __cache.set(path, __stub(path)); return __cache.get(path); }
function __stub(path) {
  const target = function () {};
  const proxy = new Proxy(target, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => '<' + path + '>';
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return __child(path + '.' + key);
    },
    apply(_, self, args) { __log.push([path, args.map((a) => __ser(a))]); return __child(path + '()'); },
    construct(_, args) { __log.push(['new ' + path, args.map((a) => __ser(a))]); return __child('new ' + path); },
    set(_, key, value) { __log.push(['set ' + path + '.' + String(key), [__ser(value)]]); return true; },
    has() { return false; },
    ownKeys() { return []; },
  });
  __paths.set(proxy, path);
  return proxy;
}
function __ser(v, depth = 0, seen = new Set()) {
  if (__paths.has(v)) return '<' + __paths.get(v) + '>';
  if (v === undefined) return '<undefined>';
  if (typeof v === 'number') return Number.isNaN(v) ? '<NaN>' : Object.is(v, -0) ? '<-0>' : v === Infinity ? '<Inf>' : v === -Infinity ? '<-Inf>' : v;
  if (typeof v === 'bigint') return v + 'n';
  if (typeof v === 'function') {
    let id = __capturedMap.get(v);
    if (id === undefined) {
      id = __capturedFns.length;
      __capturedMap.set(v, id);
      __capturedFns.push({ fn: v, id, depth: __curCbDepth });
    }
    return '<fn#' + id + ':' + (v.length) + '>';
  }
  if (typeof v === 'symbol') return '<symbol>';
  if (v && typeof v === 'object') {
    if (seen.has(v)) return '<cycle>';
    if (depth > 4) return '<deep>';
    seen.add(v);
    // What a promise settles to, and what an iterator yields, is not compared here.
    if (typeof v.then === 'function' && !__paths.has(v)) { __unprobedCb = true; return '<promise>'; }
    if (/Generator|Iterator/.test(Object.prototype.toString.call(v))) { __unprobedCb = true; return '<iterator>'; }
    if (Array.isArray(v)) return v.slice(0, 32).map((x) => __ser(x, depth + 1, seen)).concat(v.length > 32 ? ['<+' + (v.length - 32) + '>'] : []);
    if (v instanceof Map) return { '<Map>': [...v].slice(0, 16).map(([k, x]) => [__ser(k, depth + 1, seen), __ser(x, depth + 1, seen)]) };
    if (v instanceof Set) return { '<Set>': [...v].slice(0, 16).map((x) => __ser(x, depth + 1, seen)) };
    if (v instanceof Date) return '<Date ' + v.getTime() + '>';
    if (v instanceof RegExp) return '<RegExp ' + String(v) + '>';
    const out = {};
    const proto = Object.getPrototypeOf(v);
    if (proto && proto !== Object.prototype && proto.constructor?.name) out['<class>'] = proto.constructor.name;
    for (const k of Object.keys(v).slice(0, 32)) { try { out[k] = __ser(v[k], depth + 1, seen); } catch { out[k] = '<throws>'; } }
    return out;
  }
  return v;
}
function __probeCapturedCallbacks() {
  const MAX_CB_DEPTH = 2;
  const MAX_CB_PROBES = 16;
  const cbProbes = [];
  for (let ci = 0; ci < __capturedFns.length; ci++) {
    const entry = __capturedFns[ci];
    if (entry.depth >= MAX_CB_DEPTH || cbProbes.length >= MAX_CB_PROBES) {
      __unprobedCb = true;
      break;
    }
    const probes = [];
    const vecs = [
      [0],
      [1, 2, 3],
      ['a', 1, 'b'],
      [[0, 1], 0, [0, 1]],
      [__child('cbArg0'), __child('cbArg1'), __child('cbArg2')],
    ];
    __curCbDepth = entry.depth + 1;
    for (let vi = 0; vi < vecs.length; vi++) {
      __seed = 12345;
      __log.length = 0;
      let cbOut;
      try { cbOut = { returned: __ser(entry.fn.apply(__child('cbThis'), vecs[vi])) }; }
      catch (e) { cbOut = { threw: (e && e.name) || typeof e }; }
      probes.push({ out: cbOut, calls: __log.slice(0, 20) });
    }
    cbProbes.push({ id: entry.id, arity: entry.fn.length, probes });
  }
  __curCbDepth = 0;
  return cbProbes;
}
globalThis.__probe = (name, args) => {
  __seed = 12345;
  __log.length = 0;
  __capturedFns = [];
  __capturedMap = new Map();
  __curCbDepth = 0;
  __unprobedCb = false;
  const a = args.map((x, i) => (x === '\\u0000stub' ? __child('arg' + i) : x));
  const fn = globalThis.__fns && globalThis.__fns[name];
  if (typeof fn !== 'function') return JSON.stringify({ missing: true });
  let out;
  try { out = { returned: __ser(fn(...a)) }; } catch (e) { out = { threw: (e && e.name) || typeof e }; }
  const calls = __log.slice(0, 40);
  const argsAfter = a.map((x) => __ser(x));
  const cbProbes = __capturedFns.length ? __probeCapturedCallbacks() : [];
  const res = { out, calls, args_after: argsAfter };
  if (cbProbes.length) res.cb_probes = cbProbes;
  if (__unprobedCb) res.unprobed_callbacks = true;
  return JSON.stringify(res);
};
globalThis.__loadLog = () => {
  const calls = __log.slice(0, 40);
  const cbProbes = __capturedFns.length ? __probeCapturedCallbacks() : [];
  if (!cbProbes.length && !__unprobedCb) return JSON.stringify(calls);
  return JSON.stringify({ calls, cb_probes: cbProbes, ...(__unprobedCb ? { unprobed_callbacks: true } : {}) });
};
`;

const BUILTINS = new Set(vm.runInNewContext('Object.getOwnPropertyNames(globalThis)'));
BUILTINS.add('undefined');
BUILTINS.add('globalThis');

function load(code, stubs, functions, timeoutMs) {
  const ctx = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const declare = stubs.filter((n) => !BUILTINS.has(n) && /^[A-Za-z_$][\w$]*$/.test(n))
    .map((n) => `var ${n} = __child(${JSON.stringify(n)});`).join('\n');
  const exportFns = `;globalThis.__fns = {${functions.map((f) => `${JSON.stringify(f)}: typeof ${f} === 'function' ? ${f} : undefined`).join(', ')}};`;
  vm.runInContext(PRELUDE + declare, ctx, { timeout: timeoutMs });
  let loadError = null;
  try { vm.runInContext(`${code}\n${exportFns}`, ctx, { timeout: timeoutMs * 4 }); } catch (e) { loadError = (e && e.name) || 'Error'; }
  return { ctx, loadError };
}

/** Runs inside the isolated worker. */
export async function runUnitDifferential(origCode, candCode, { functions = [], stubs = [], props = [], numRuns = 60, seed = 20261206, timeoutMs = 200 } = {}) {
  const fc = (await import('fast-check')).default;
  const o = load(origCode, stubs, functions, timeoutMs);
  const c = load(candCode, stubs, functions, timeoutMs);
  const loadO = vm.runInContext('__loadLog()', o.ctx);
  const loadC = vm.runInContext('__loadLog()', c.ctx);
  if (o.loadError !== c.loadError || loadO !== loadC) {
    return { ok: false, reason: 'load_differs', detail: { original: o.loadError || JSON.parse(loadO), yours: c.loadError || JSON.parse(loadC) } };
  }
  if (JSON.parse(loadO).unprobed_callbacks) return { ok: false, reason: 'not_exercised', functions: [] };
  // Objects are built from the property names the unit reads, so field accesses see real values.
  const keys = [...new Set([...props, 'id', 'name', 'value', 'type', 'length'])].slice(0, 24);
  const scalar = fc.oneof(fc.integer({ min: -5, max: 50 }), fc.string({ maxLength: 6 }), fc.boolean(), fc.constant(null));
  const record = fc.dictionary(fc.constantFrom(...keys), fc.oneof(scalar, fc.array(scalar, { maxLength: 3 }),
    fc.dictionary(fc.constantFrom(...keys), scalar, { maxKeys: 3 })), { maxKeys: 6 });
  const value = fc.oneof(record, record,
    fc.integer({ min: -100, max: 1000 }), fc.double({ min: -100, max: 100, noNaN: true }), fc.string({ maxLength: 12 }),
    fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constant('\u0000stub'),
    fc.array(fc.integer({ min: -5, max: 50 }), { maxLength: 6 }),
    fc.array(record, { maxLength: 3 }),
  );
  const results = [];
  for (const name of functions) {
    let ran = 0;
    let normal = 0;
    let failure = null;
    const probe = (ctx, args) => vm.runInContext(`__probe(${JSON.stringify(name)}, ${JSON.stringify(args)})`, ctx, { timeout: timeoutMs });
    const run = (args) => {
      let a; let b;
      try { a = probe(o.ctx, args); } catch { a = '{"timeout":true}'; }
      try { b = probe(c.ctx, args); } catch { b = '{"timeout":true}'; }
      return [a, b];
    };
    const arity = (() => { try { return vm.runInContext(`__fns[${JSON.stringify(name)}]?.length ?? -1`, o.ctx); } catch { return -1; } })();
    if (arity < 0) { results.push({ name, ok: false, reason: 'not_a_function' }); continue; }
    const TIMEOUT = '{"timeout":true}';
    // A difference must reproduce. A candidate that reproducibly times out where the original
    // finished is a real divergence (e.g. infinite loop or runaway recursion).
    const differs = (args) => {
      let [a, b] = run(args);
      if (a !== b) [a, b] = run(args);
      const candHung = a !== TIMEOUT && b === TIMEOUT;
      return { a, b, differs: candHung || (a !== b && a !== TIMEOUT && b !== TIMEOUT) };
    };
    const checked = fc.check(fc.property(fc.array(value, { minLength: Math.min(arity, 4), maxLength: Math.max(1, Math.min(arity, 4)) }), (args) => {
      const r = differs(args);
      ran++;
      if (r.a !== TIMEOUT) {
        const parsedA = JSON.parse(r.a);
        if (parsedA.out?.returned !== undefined && !parsedA.unprobed_callbacks) normal++;
      }
      return !r.differs;
    }), { numRuns, seed, endOnFailure: true });
    if (checked.failed) {
      // Report the simplest input that shows the difference: try plain values before the shrunk one.
      const n = Math.max(1, Math.min(arity, 4));
      const simple = [1, 2, 10, 0, -1, 'a', '', true, null, [1, 2], { id: 1, name: 'a' }, '\u0000stub']
        .map((v) => Array.from({ length: n }, () => v));
      let args = simple.find((candidate) => differs(candidate).differs);
      if (!args) args = checked.counterexample?.[0] ?? [];
      const [a, b] = run(args);
      failure = { args: args.map((x) => (x === '\u0000stub' ? '<stub object>' : x)), original: JSON.parse(a), yours: JSON.parse(b) };
    }
    const exercised = normal >= Math.min(8, Math.ceil(ran / 4));
    results.push({ name, ok: !checked.failed && exercised, runs: ran, returned_normally: normal, ...(failure ? { counterexample: failure } : {}),
      ...(!checked.failed && !exercised ? { reason: 'not_exercised' } : {}) });
  }
  const ok = functions.length > 0 && results.every((r) => r.ok);
  return { ok, reason: ok ? null : (functions.length ? (results.find((r) => !r.ok)?.counterexample ? 'behaviour_differs' : results.find((r) => !r.ok)?.reason) : 'no_functions'), functions: results };
}

/** Run the differential in the sandbox. */
export function verifyUnitDifferential(origCode, candCode, options = {}) {
  const props = [...new Set([...String(origCode).matchAll(/[.?]\.?([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))];
  options = { ...options, props: [...(options.props || []), ...props] };
  if (isIsolatedWorker()) return runUnitDifferential(origCode, candCode, options);
  try { return runIsolated('unit-differential', { origCode, candCode, options }, { timeoutMs: 20000 }); }
  catch (error) { return { ok: false, reason: 'sandbox_unavailable', error: String(error.message || error).slice(0, 200) }; }
}
