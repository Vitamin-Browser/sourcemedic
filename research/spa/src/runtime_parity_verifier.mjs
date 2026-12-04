#!/usr/bin/env node
/**
 * Runtime Parity Verifier & Automatic Property-Rename Bisector (Web-Deminify v10).
 *
 * Instead of preemptively blocking ambiguous/polymorphic property renames (e.g., Google Closure
 * Compiler ADVANCED_OPTIMIZATIONS where `.a` appears on multiple classes or passes through dynamic
 * helpers), this module:
 *   1. Executes both original and renamed JS inside an OS-isolated worker with deterministic VM instrumentation
 *      (with lightweight DOM/Canvas/Event/Console telemetry stubs and deterministic PRNG/Date).
 *   2. Compares observable traces: console logs, DOM mutations, canvas draw calls, exported/return
 *      values, and error signatures.
 *   3. If any property rename causes a runtime divergence (e.g. an untracked polymorphic alias),
 *      binary-searches ONLY the offending property key(s) in O(log K) runs — first attempting to
 *      unify aliased polymorphic entries under one shared semantic name, or falling back to reverting
 *      ONLY the single offending property — obtaining parity evidence for the exercised inputs without blocking
 *      all the safe renames!
 */

import vm from 'node:vm';
import { createUtf8Classes } from './utf8_codec.mjs';
import { parse } from '@babel/parser';
import { runIsolated, isIsolatedWorker } from './isolated_execution.mjs';

function createMockDomSandbox() {
  const logs = [];
  const canvasOps = [];
  const elements = [];
  const pendingEvents = [];

  class MockClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...cls) { cls.forEach((c) => this._set.add(String(c))); this._sync(); }
    remove(...cls) { cls.forEach((c) => this._set.delete(String(c))); this._sync(); }
    toggle(c, force) {
      const k = String(c);
      const has = this._set.has(k);
      const next = force === undefined ? !has : !!force;
      if (next) this._set.add(k); else this._set.delete(k);
      this._sync();
      return next;
    }
    contains(c) { return this._set.has(String(c)); }
    replace(a, b) { if (this._set.delete(String(a))) { this._set.add(String(b)); this._sync(); return true; } return false; }
    _sync() { this._el._className = [...this._set].join(' '); }
    toString() { return this._el._className; }
  }

  class MockElement {
    constructor(tag = 'DIV') {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.listeners = {};
      this.textContent = '';
      this.innerText = '';
      this.innerHTML = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.width = 640;
      this.height = 400;
      this._shadow = null;
      elements.push(this);
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    appendChild(child) { if (child) this.children.push(child); return child; }
    append(...kids) { kids.forEach((k) => this.appendChild(k)); }
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    removeEventListener(ev, fn) { if (this.listeners[ev]) this.listeners[ev] = this.listeners[ev].filter((f) => f !== fn); }
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev?.type;
      for (const fn of this.listeners[type] || []) {
        const result = fn(ev || { type, target: this, preventDefault() {} });
        if (result && typeof result.then === 'function') pendingEvents.push(result);
      }
      return true;
    }
    click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
    attachShadow(opts = {}) {
      const root = new MockElement('#shadow-root');
      root.mode = opts.mode || 'open';
      this._shadow = root;
      if (root.mode === 'open') this.shadowRoot = root;
      return root;
    }
    querySelector(sel) { return findBySelector(this, sel)[0] || null; }
    querySelectorAll(sel) { return findBySelector(this, sel); }
    getElementById(id) { return elements.find((e) => e.id === id) || null; }
    getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, width: this.width, height: this.height, right: this.width, bottom: this.height }; }
    getContext(kind) {
      const record = (op, ...args) => {
        if (canvasOps.length < 200) canvasOps.push([op, ...args.map((a) => (typeof a === 'number' ? Math.round(a * 100) / 100 : String(a).slice(0, 40)))]);
      };
      return new Proxy({ canvas: this, kind, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '12px sans-serif' }, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return (...args) => { record(String(prop), ...args); return prop.startsWith('create') ? {} : 0; };
        },
        set(target, prop, val) { target[prop] = val; record(`set:${String(prop)}`, val); return true; },
      });
    }
  }

  function findBySelector(root, sel) {
    const s = String(sel || '').trim();
    if (!s) return [];
    const out = [];
    const walk = (el) => {
      for (const c of el.children || []) {
        if (matchesSimple(c, s)) out.push(c);
        walk(c);
        if (c._shadow) walk(c._shadow);
      }
    };
    walk(root);
    return out;
  }

  function matchesSimple(el, sel) {
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    return el.tagName.toLowerCase() === sel.toLowerCase();
  }

  const body = new MockElement('BODY');
  const head = new MockElement('HEAD');
  const docEl = new MockElement('HTML');
  docEl.appendChild(head);
  docEl.appendChild(body);

  const document = {
    body,
    head,
    documentElement: docEl,
    createElement: (tag) => new MockElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    createDocumentFragment: () => new MockElement('#fragment'),
    getElementById: (id) => elements.find((e) => e.id === id) || null,
    querySelector: (sel) => findBySelector(docEl, sel)[0] || null,
    querySelectorAll: (sel) => findBySelector(docEl, sel),
    getElementsByClassName: (cls) => elements.filter((e) => e.classList.contains(cls)),
    getElementsByTagName: (tag) => elements.filter((e) => e.tagName.toLowerCase() === String(tag).toLowerCase()),
    addEventListener: (ev, fn) => body.addEventListener(ev, fn),
    removeEventListener: (ev, fn) => body.removeEventListener(ev, fn),
  };

  let seed = 1337;
  const detRandom = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const fakeMath = Object.create(Math);
  fakeMath.random = detRandom;

  let nowMs = 1700000000000;
  const timers = [];
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear(),
  };

  const sandbox = {
    console: {
      log: (...a) => logs.push(['log', ...a.map((value) => safeSer(value))]),
      warn: (...a) => logs.push(['warn', ...a.map((value) => safeSer(value))]),
      error: (...a) => logs.push(['error', ...a.map((value) => safeSer(value))]),
      info: (...a) => logs.push(['info', ...a.map((value) => safeSer(value))]),
    },
    document,
    localStorage,
    sessionStorage: localStorage,
    Math: fakeMath,
    Date: class FakeDate extends Date {
      constructor(...a) { super(...(a.length ? a : [nowMs])); }
      static now() { return nowMs; }
    },
    performance: { now: () => 0 },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { if (timers.length < 4) timers.push(() => fn(16)); return timers.length; },
    cancelAnimationFrame: () => {},
    queueMicrotask: (fn) => { timers.push(fn); },
    HTMLElement: MockElement,
    Element: MockElement,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    Event: class Event { constructor(type) { this.type = type; } preventDefault() {} },
    URL: typeof URL === 'undefined' ? undefined : URL,
    URLSearchParams: typeof URLSearchParams === 'undefined' ? undefined : URLSearchParams,
    TextEncoder: typeof TextEncoder === 'undefined' ? undefined : TextEncoder,
    TextDecoder: typeof TextDecoder === 'undefined' ? undefined : TextDecoder,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
    customElements: {
      _map: new Map(),
      define(name, ctor) { this._map.set(name, ctor); },
      get(name) { return this._map.get(name); },
    },
    module: { exports: {} },
    exports: {},
    crypto: {
      getRandomValues(arr) {
        if (arr && typeof arr.length === 'number') {
          for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(detRandom() * 256);
        }
        return arr;
      },
    },
    __wdm_kept: [],
    __wdm_keep(...args) {
      this.__wdm_kept.push(...args.map((a) => safeSer(a)));
      return args[0];
    },
  };
  sandbox.exports = sandbox.module.exports;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const snapshot = () => ({
    logs,
    kept: sandbox.__wdm_kept.slice(0, 40),
    canvasOps: canvasOps.slice(0, 60),
    dom: elements.slice(0, 60).map((e) => ({
      t: e.tagName,
      id: e.id,
      txt: (e.textContent || e.innerText || '').slice(0, 120),
      html: (e.innerHTML || '').slice(0, 200),
      val: e.value,
      kids: e.children.length,
      shadow: e._shadow ? (e._shadow.innerHTML || e._shadow.textContent || '').slice(0, 160) : '',
    })),
    storage: [...store.entries()].sort(),
  });

  return { sandbox, timers, snapshot, body, elements, pendingEvents };
}

function safeSer(v, depth = 0) {
  if (depth > 16) throw new Error('observable_depth_limit');
  if (v === null) return null;
  if (v === undefined) return { $type: 'undefined' };
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || Object.is(v, -0)) return { $type: 'number', value: Object.is(v, -0) ? '-0' : String(v) };
    return v;
  }
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return { $type: 'bigint', value: String(v) };
  if (typeof v === 'function') return { $type: 'function' };
  if (Array.isArray(v)) {
    if (v.length > 1000) throw new Error('observable_array_limit');
    return { $type: 'array', value: v.map((x) => safeSer(x, depth + 1)) };
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v).sort();
    if (keys.length > 1000) throw new Error('observable_object_limit');
    return { $type: 'object', value: keys.map((k) => [k, safeSer(v[k], depth + 1)]) };
  }
  throw new Error('observable_type_unsupported');
}

/**
 * Strip ESM `export`/`import` syntax lightly if running standalone module code in vm.Script
 * so we can still execute pure logic / Closure / component modules cleanly in the sandbox.
 */
function prepareExecutableJs(code, harnessSuffix = '') {
  let src = String(code || '');
  // Convert `export default X` -> `globalThis.__wd_default = X`
  src = src.replace(/\bexport\s+default\s+/g, 'globalThis.__wd_default = ');
  // Convert `export const/let/var/function/class` -> plain declaration
  src = src.replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '');
  // Drop bare `export { ... };`
  src = src.replace(/\bexport\s*\{[^}]*\}\s*;?/g, '');
  if (harnessSuffix) src += '\n;\n' + harnessSuffix;
  return src;
}

function namedExportBindings(code) {
  const ast = parse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true,
    plugins: ['jsx', 'typescript'] });
  const entries = [];
  const patternNames = (node) => {
    if (!node) return [];
    if (node.type === 'Identifier') return [node.name];
    if (node.type === 'RestElement') return patternNames(node.argument);
    if (node.type === 'AssignmentPattern') return patternNames(node.left);
    if (node.type === 'ArrayPattern') return node.elements.flatMap(patternNames);
    if (node.type === 'ObjectPattern') return node.properties.flatMap((p) => patternNames(p.value || p.argument));
    return [];
  };
  for (const statement of ast.program.body) {
    if (statement.type !== 'ExportNamedDeclaration') continue;
    if (statement.source) throw new Error('module_linking_required');
    if (statement.declaration?.id) for (const name of patternNames(statement.declaration.id)) entries.push([name, name]);
    for (const declaration of statement.declaration?.declarations || []) {
      for (const name of patternNames(declaration.id)) entries.push([name, name]);
    }
    for (const specifier of statement.specifiers || []) entries.push([specifier.exported.name || specifier.exported.value, specifier.local.name]);
  }
  return entries;
}

export function executeInParitySandbox(code, { harness = '', timeoutMs = 400, normalizeObjectKeys = false, functionProbes = [], allowDynamicCode = false } = {}) {
  if (!isIsolatedWorker()) {
    try { return runIsolated('runtime', { code, options: { harness, timeoutMs, normalizeObjectKeys, functionProbes, allowDynamicCode } }); }
    catch (error) { return { ok: false, excluded: true, error: error.message, _sig: null }; }
  }
  return (async () => {
  // Construct all mocks in the context's own realm: no host Function constructors.
  const bootstrap = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const { sandbox, timers, snapshot, elements, pendingEvents } = vm.runInContext(
    `const {TextEncoder, TextDecoder} = (${createUtf8Classes.toString()})(); const safeSer = ${safeSer.toString()}; (${createMockDomSandbox.toString()})()`, bootstrap, { timeout: timeoutMs });
  // Dynamic strings are an explicit execution mode inside the same mandatory
  // OS boundary, for applications whose original runtime uses eval/Function.
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: allowDynamicCode === true, wasm: false } });
  const prepared = prepareExecutableJs(code, harness);
  try {
    const exports = namedExportBindings(String(code));
    const ret = await vm.runInContext(prepared, ctx, { timeout: timeoutMs });
    // Flush queued microtasks/initial timers once
    for (let i = 0; i < Math.min(timers.length, 8); i++) {
      await timers[i]();
    }
    // Trigger any click listeners on rendered buttons to exercise interactive handlers too!
    for (const el of elements.slice(0, 10)) {
      if ((el.listeners?.click || []).length > 0) {
        el.click();
      }
    }
    await Promise.all(pendingEvents);
    const callableExports = [];
    const collect = (value, target, depth = 0) => {
      if (typeof value === 'function') { callableExports.push(target); return; }
      if (value && typeof value === 'object' && depth < 3) {
        for (const key of Object.keys(value).slice(0, 100)) collect(value[key], `${target}[${JSON.stringify(key)}]`, depth + 1);
      }
    };
    collect(sandbox.module.exports, 'module.exports');
    collect(sandbox.__wd_default, 'globalThis.__wd_default');
    vm.runInContext(`globalThis.__wd_esm_exports = {${exports.map(([exported, local]) => `[${JSON.stringify(exported)}]:${local}`).join(',')}}`, ctx, { timeout: timeoutMs });
    collect(sandbox.__wd_esm_exports, 'globalThis.__wd_esm_exports');
    const probed = new Set();
    const functionResults = [];
    for (const probe of functionProbes) {
      if (!callableExports.includes(probe.target)) throw new Error('unknown_export_probe');
      const args = JSON.stringify(probe.args || []);
      let value = await vm.runInContext(`${probe.target}(...${args})`, ctx, { timeout: timeoutMs });
      if (typeof value === 'function') {
        if (!Array.isArray(probe.resultArgs)) throw new Error('returned_function_probe_required');
        sandbox.__wd_probe_result = value;
        value = await vm.runInContext(`globalThis.__wd_probe_result(...${JSON.stringify(probe.resultArgs)})`, ctx, { timeout: timeoutMs });
        if (typeof value === 'function') throw new Error('nested_function_probe_unsupported');
      }
      functionResults.push({ target: probe.target, args: probe.args || [], value: safeSer(value) });
      probed.add(probe.target);
    }
    if (callableExports.some((target) => !probed.has(target))) {
      return { ok: false, excluded: true, error: 'exported_function_probes_required', required_probes: callableExports, _sig: null };
    }
    const snap = snapshot();
    const result = {
      ok: true,
      error: null,
      ret: safeSer(ret),
      defaultExport: safeSer(sandbox.__wd_default),
      moduleExports: safeSer(sandbox.module?.exports),
      namedExports: safeSer(sandbox.__wd_esm_exports),
      functionResults,
      ...snap,
    };
    if (normalizeObjectKeys) {
      // Optional value-only signature when comparing renamed internal object shapes
      result._sig = JSON.stringify({ logs: result.logs, dom: result.dom, canvasOps: result.canvasOps, ret: result.ret });
    } else {
      result._sig = JSON.stringify({
        logs: result.logs,
        kept: result.kept,
        dom: result.dom,
        canvasOps: result.canvasOps,
        storage: result.storage,
        ret: result.ret,
        defaultExport: result.defaultExport,
        moduleExports: result.moduleExports,
        namedExports: result.namedExports,
        functionResults: result.functionResults,
      });
    }
    return result;
  } catch (err) {
    return {
      ok: false,
      error: `${err.name || 'Error'}: ${String(err.message || err).slice(0, 120)}`,
      _sig: null, excluded: true,
    };
  }
  })();
}

export function checkRuntimeParity(originalCode, renamedCode, { harness = '', timeoutMs = 400, functionProbes = [], allowDynamicCode = false } = {}) {
  const orig = executeInParitySandbox(originalCode, { harness, timeoutMs, functionProbes, allowDynamicCode });
  const ren = executeInParitySandbox(renamedCode, { harness, timeoutMs, functionProbes, allowDynamicCode });
  const identical = orig.ok === true && ren.ok === true && orig._sig === ren._sig;
  return {
    identical,
    exercised: orig.ok === true,
    status: !orig.ok ? 'excluded' : !ren.ok ? 'failed' : identical ? 'passed' : 'failed',
    orig_ok: orig.ok,
    ren_ok: ren.ok,
    orig_error: orig.error,
    ren_error: ren.error,
    orig_logs: orig.logs,
    ren_logs: ren.logs,
  };
}

/**
 * Non-blocking polymorphic property rename verifier + O(log K) bisector!
 *
 * Applies ALL requested `propRenames` via `applyFn(propMap)`.
 * If `checkRuntimeParity` passes, returns ALL renames intact!
 * If runtime parity fails, binary-searches ONLY the offending property keys and drops/splits ONLY
 * those keys so all other safe property renames land cleanly with 100% verified runtime parity.
 */
export function bisectSafePropRenames(originalCode, propRenames, applyFn, { harness = '', timeoutMs = 400, maxSteps = 24, functionProbes = [] } = {}) {
  const entries = Object.entries(propRenames || {});
  if (!entries.length) {
    return { ok: true, safePropMap: {}, revertedKeys: [], parity: { identical: true }, checks: 0 };
  }
  const origExec = executeInParitySandbox(originalCode, { harness, timeoutMs, functionProbes });
  if (!origExec.ok) {
    // Original snippet relies on external globals/imports not present in standalone VM;
    // report the exercise as excluded; callers requiring runtime verification must reject it!
    const res = applyFn(propRenames);
    return {
      ok: res.ok,
      safePropMap: propRenames,
      revertedKeys: [],
      parity: { identical: false, exercised: false, status: 'excluded', skipped_reason: `orig_sandbox_incomplete:${origExec.error}` },
      appliedResult: res,
      checks: 1,
    };
  }

  let checks = 1;
  const testMap = (subMap) => {
    checks++;
    const res = applyFn(subMap);
    if (!res.ok) return { pass: false, res };
    const renExec = executeInParitySandbox(res.code, { harness, timeoutMs, functionProbes });
    return { pass: renExec.ok && renExec._sig === origExec._sig, res, renExec };
  };

  const full = testMap(propRenames);
  if (full.pass) {
    return {
      ok: true,
      safePropMap: propRenames,
      revertedKeys: [],
      parity: { identical: true },
      appliedResult: full.res,
      checks,
    };
  }

  // First try unifying any polymorphic keys sharing the same base prop (`User.a`, `Order.a` -> flat `a`)
  // in case an untracked dynamic alias shared objects across both classes!
  const byBase = new Map();
  for (const [k, v] of entries) {
    const base = k.includes('.') ? k.split('.').pop() : k;
    (byBase.get(base) || byBase.set(base, []).get(base)).push([k, v]);
  }
  const polyBases = [...byBase.entries()].filter(([, arr]) => arr.length >= 2);
  if (polyBases.length > 0 && checks < maxSteps) {
    const unified = { ...propRenames };
    for (const [base, arr] of polyBases) {
      for (const [k] of arr) delete unified[k];
      unified[base] = arr[0][1];
    }
    const uniRes = testMap(unified);
    if (uniRes.pass) {
      return {
        ok: true,
        safePropMap: unified,
        revertedKeys: [],
        unifiedPolyBases: polyBases.map(([b]) => b),
        parity: { identical: true },
        appliedResult: uniRes.res,
        checks,
      };
    }
  }

  // Binary search (delta debugging) to isolate ONLY the breaking property key(s)!
  let goodEntries = [];
  const revertedKeys = [];
  const isolate = (candidates) => {
    if (!candidates.length || checks >= maxSteps) return;
    const trial = Object.fromEntries([...goodEntries, ...candidates]);
    if (testMap(trial).pass) {
      goodEntries.push(...candidates);
      return;
    }
    if (candidates.length === 1) {
      revertedKeys.push(candidates[0][0]);
      return;
    }
    const mid = Math.floor(candidates.length / 2);
    isolate(candidates.slice(0, mid));
    isolate(candidates.slice(mid));
  };
  isolate(entries);

  const safePropMap = Object.fromEntries(goodEntries);
  const finalRes = applyFn(safePropMap);
  const finalParity = checkRuntimeParity(originalCode, finalRes.code, { harness, timeoutMs, functionProbes });
  return {
    ok: finalRes.ok && finalParity.identical,
    safePropMap,
    revertedKeys,
    parity: finalParity,
    appliedResult: finalRes,
    checks,
  };
}
