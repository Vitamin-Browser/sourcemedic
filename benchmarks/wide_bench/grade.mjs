#!/usr/bin/env node
/**
 * Multi-source, property-key-aware Source Map v3 & recovery grader for Wide Bench.
 *
 * Evaluates ANY harness's emitted Source Map v3 against:
 *   1. Exact shipped JS bytes (strict token verification + structural bounds via source_map_tools.mjs).
 *   2. Strict AST parseability of every file in `sourcesContent`.
 *   3. Ground-truth variable/function/param bindings (`rename_coverage`, `exact_match`, `subtoken_f1`,
 *      `verified_subtoken_f1`) AND ground-truth mangled property keys (`prop_rename_coverage`,
 *      `prop_subtoken_f1`, `verified_prop_subtoken_f1`) across single-file and multi-file maps.
 */
import { createRequire } from 'node:module';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const require = createRequire(new URL('../../service/package.json', import.meta.url));
const { parse } = require('@babel/parser');
const traverseMod = require('@babel/traverse');
const traverse = traverseMod.default || traverseMod;
const esbuild = require('esbuild');
const { TraceMap, traceSegment, decodedMappings } = require('@jridgewell/trace-mapping');

const { validateShippedMap, checkNativeMap, lexJs } = await import(
  new URL('../../service/src/source_map_tools.mjs', import.meta.url)
);

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
  errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

export function subtokenF1(left, right) {
  const split = (name) => new Set(
    String(name || '')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
  const a = split(left);
  const b = split(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const part of a) if (b.has(part)) common++;
  return (2 * common) / (a.size + b.size);
}

const SOFT_SYNONYM_GROUPS = [
  ['term', 'token', 'word', 'keyword'],
  ['platform', 'os', 'operating', 'system'],
  ['loader', 'spinner', 'loading', 'indicator'],
  ['body', 'content', 'payload', 'text', 'passage'],
  ['footer', 'bottom'],
  ['header', 'top', 'heading', 'title'],
  ['meta', 'metadata', 'field', 'attr', 'attribute', 'prop', 'property'],
  ['pos', 'position', 'time', 'timestamp', 'offset', 'cursor'],
  ['route', 'runway', 'path', 'url', 'href', 'link', 'uri'],
  ['score', 'rank', 'rating', 'metric', 'weight', 'priority'],
  ['user', 'person', 'account', 'member', 'author', 'profile'],
  ['item', 'entry', 'record', 'row', 'elem', 'element', 'node', 'el'],
  ['search', 'searchable', 'haystack', 'corpus', 'query', 'find', 'lookup'],
  ['calc', 'compute', 'calculate', 'eval', 'evaluate', 'estimate'],
  ['render', 'draw', 'paint', 'display', 'show', 'view', 'format', 'fmt'],
  ['get', 'fetch', 'load', 'read', 'retrieve', 'extract', 'parse', 'decode'],
  ['set', 'put', 'write', 'save', 'store', 'assign', 'update', 'apply'],
  ['del', 'delete', 'remove', 'drop', 'clear', 'reset', 'revoke', 'dispose'],
  ['handler', 'listener', 'callback', 'cb', 'hook'],
  ['err', 'error', 'exception', 'fault', 'fail', 'failure'],
  ['cfg', 'config', 'configuration', 'opt', 'option', 'opts', 'setting', 'param', 'spec'],
  ['idx', 'index', 'key', 'id', 'ident', 'identifier', 'code', 'slug', 'label', 'name'],
  ['len', 'length', 'count', 'size', 'total', 'num', 'number', 'qty', 'quantity', 'amount'],
  ['str', 'string', 'text', 'msg', 'message', 'note', 'desc', 'description', 'summary'],
  ['btn', 'button', 'ctrl', 'control', 'action', 'trigger'],
  ['prev', 'previous', 'old', 'prior', 'before'],
  ['curr', 'current', 'active', 'now', 'selected'],
  ['dest', 'destination', 'target', 'dst', 'out', 'output', 'res', 'result', 'resp', 'response'],
  ['src', 'source', 'in', 'input', 'orig', 'original', 'raw', 'req', 'request'],
  ['ctx', 'context', 'env', 'state', 'scope', 'store'],
  ['fn', 'func', 'function', 'method', 'proc', 'helper', 'util'],
  ['seg', 'segment', 'chunk', 'part', 'slice', 'section', 'block', 'span', 'range'],
  ['img', 'image', 'pic', 'photo', 'media', 'thumb', 'thumbnail', 'avatar', 'icon'],
  ['list', 'arr', 'array', 'items', 'entries', 'rows', 'collection', 'batch', 'group', 'set'],
  ['map', 'dict', 'table', 'registry', 'cache', 'index', 'lookup'],
  ['check', 'is', 'has', 'can', 'valid', 'validate', 'verify', 'test', 'match', 'detect'],
  ['close', 'closing', 'end', 'finish', 'finalize', 'complete', 'done', 'stop', 'shutdown'],
  ['open', 'opening', 'start', 'begin', 'init', 'boot', 'setup', 'create', 'build', 'make'],
  ['visible', 'shown', 'inside', 'present', 'active'],
  ['sec', 'second', 'seconds', 'ms', 'duration', 'elapsed', 'whole'],
  ['fuel', 'burn', 'consumption', 'rate'],
  ['power', 'kw', 'kvar', 'watt', 'voltage', 'load', 'solar', 'battery', 'grid', 'inverter'],
  ['claim', 'jwt', 'auth', 'token', 'session', 'cred', 'credential'],
  ['dialog', 'modal', 'popup', 'sheet', 'panel', 'drawer', 'overlay', 'ghost'],
  ['berth', 'dock', 'slip', 'mooring', 'pier'],
  ['dispatch', 'schedule', 'assign', 'route', 'allocate'],
];

const SOFT_SYNONYM_CANON = new Map();
for (const grp of SOFT_SYNONYM_GROUPS) {
  const head = grp[0];
  for (const w of grp) {
    if (!SOFT_SYNONYM_CANON.has(w)) SOFT_SYNONYM_CANON.set(w, head);
  }
}

function lightStem(tok) {
  let w = String(tok || '').toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length >= 5) return `${w.slice(0, -3)}y`;
  if (/(?:ss|sh|ch|x|z)es$/.test(w) && w.length >= 5) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length >= 6) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length >= 5) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length >= 4) return w.slice(0, -1);
  return w;
}

export function softIdentF1(left, right) {
  if (!left || !right) return 0;
  if (left === right || String(left).toLowerCase() === String(right).toLowerCase()) return 1;
  const rawToks = (name) => String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const toSoft = (name) => {
    const out = new Set();
    for (const tok of rawToks(name)) {
      const st = lightStem(tok);
      out.add(SOFT_SYNONYM_CANON.get(tok) || SOFT_SYNONYM_CANON.get(st) || st);
    }
    return out;
  };
  const a = toSoft(left);
  const b = toSoft(right);
  if (!a.size || !b.size) return subtokenF1(left, right);
  let common = 0;
  for (const part of a) if (b.has(part)) common++;
  return common ? (2 * common) / (a.size + b.size) : 0;
}

function isStrictParseable(code) {
  if (typeof code !== 'string' || !code.trim()) return false;
  try {
    parse(code, PARSE_OPTS);
    return true;
  } catch {
    return false;
  }
}

function extractBindingsAndProps(code) {
  const ast = parse(code, { ...PARSE_OPTS, errorRecovery: true });
  const scopes = new Set();
  const props = []; // { id, name, line, col } 0-indexed line, 0-indexed col
  traverse(ast, {
    enter(p) {
      if (p.scope) scopes.add(p.scope);
    },
    MemberExpression(p) {
      if (!p.node.computed && p.node.property?.type === 'Identifier' && p.node.property.loc) {
        props.push({
          name: p.node.property.name,
          line: p.node.property.loc.start.line - 1,
          col: p.node.property.loc.start.column,
        });
      }
    },
    OptionalMemberExpression(p) {
      if (!p.node.computed && p.node.property?.type === 'Identifier' && p.node.property.loc) {
        props.push({
          name: p.node.property.name,
          line: p.node.property.loc.start.line - 1,
          col: p.node.property.loc.start.column,
        });
      }
    },
    ObjectProperty(p) {
      if (!p.node.computed && !p.node.shorthand && p.node.key?.type === 'Identifier' && p.node.key.loc) {
        props.push({
          name: p.node.key.name,
          line: p.node.key.loc.start.line - 1,
          col: p.node.key.loc.start.column,
        });
      }
    },
  });

  const bindings = [...scopes].flatMap((scope, index) =>
    Object.values(scope.bindings).map((binding) => ({
      id: `s${index}:${binding.identifier.name}`,
      name: binding.identifier.name,
      positions: [binding.identifier, ...binding.referencePaths.map((ref) => ref.node)]
        .filter((node) => node.type === 'Identifier' && node.loc)
        .map((node) => [node.loc.start.line - 1, node.loc.start.column]),
    })),
  );
  return { bindings, props };
}

function extractSfcScriptPreservingLines(srcText) {
  const m = String(srcText || '').match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  const prefix = srcText.slice(0, m.index + m[0].indexOf('>') + 1);
  const blankPrefix = prefix.replace(/[^\n]/g, ' ');
  return blankPrefix + m[1];
}

/**
 * Build ground-truth oracle pairs from shipped code, original authored source(s), and build Source Map v3.
 * Supports both single-source strings and multi-file maps via `buildMapObj.sourcesContent` (including TS/JSX/Vue/Svelte SFCs).
 */
export function buildOracle(shippedCode, originalCodeOrNull, buildMapObj) {
  const { bindings: shipBindings, props: shipProps } = extractBindingsAndProps(shippedCode);
  const trace = new TraceMap(buildMapObj);

  const sourceTexts = (buildMapObj.sourcesContent && buildMapObj.sourcesContent.some((c) => typeof c === 'string'))
    ? buildMapObj.sourcesContent
    : [originalCodeOrNull];

  // Index binding occurrences AND property tokens per source index
  const origPosIndex = new Map(); // `${srcIdx}:${line}:${col}` -> Set<binding>
  const origTokenMaps = []; // srcIdx -> Map(`${line}:${col}` -> identifier)

  for (let sIdx = 0; sIdx < sourceTexts.length; sIdx++) {
    let srcText = sourceTexts[sIdx];
    if (typeof srcText !== 'string' || !srcText.trim()) {
      origTokenMaps.push(new Map());
      continue;
    }
    const srcName = String(buildMapObj.sources?.[sIdx] || '');
    if (/\.(?:vue|svelte)$/i.test(srcName) || /^\s*<(?:template|script|style)\b/i.test(srcText)) {
      const sfcJs = extractSfcScriptPreservingLines(srcText);
      if (sfcJs) srcText = sfcJs;
    }
    try {
      const { bindings } = extractBindingsAndProps(srcText);
      for (const b of bindings) {
        for (const [line, col] of b.positions) {
          const key = `${sIdx}:${line}:${col}`;
          if (!origPosIndex.has(key)) origPosIndex.set(key, new Set());
          origPosIndex.get(key).add({ ...b, srcIdx: sIdx });
        }
      }
    } catch {
      // Fallback to source-map names[] / token map if authored source uses non-Babel template syntax
    }
    const toks = lexJs(srcText) || [];
    const idMap = new Map();
    for (const tk of toks) {
      if (tk.kind === 'id') idMap.set(`${tk.line - 1}:${tk.column}`, tk.value);
    }
    origTokenMaps.push(idMap);
  }

  // Match variable / function / parameter bindings
  const labels = [];
  let aligned = 0;
  for (const binding of shipBindings) {
    const candidates = new Set();
    const mapNames = new Set();
    for (const [line, col] of binding.positions) {
      const seg = traceSegment(trace, line, col);
      if (seg && seg.length >= 4 && seg[0] === col && seg[1] >= 0 && seg[1] < sourceTexts.length) {
        const hits = origPosIndex.get(`${seg[1]}:${seg[2]}:${seg[3]}`);
        if (hits && hits.size) {
          for (const orig of hits) candidates.add(orig);
        } else if (typeof seg[4] === 'number' && buildMapObj.names?.[seg[4]]) {
          const nm = buildMapObj.names[seg[4]];
          if (/^[A-Za-z_$][\w$]*$/.test(nm)) mapNames.add(nm);
        }
      }
    }
    const uniq = new Map([...candidates].map((c) => [`${c.srcIdx}:${c.id}`, c]));
    if (uniq.size === 1) {
      aligned++;
      const target = [...uniq.values()][0];
      if (binding.name !== target.name) {
        labels.push({
          id: binding.id,
          input: binding.name,
          reference: target.name,
          positions: binding.positions,
        });
      }
    } else if (uniq.size === 0 && mapNames.size === 1) {
      aligned++;
      const refName = [...mapNames][0];
      if (binding.name !== refName) {
        labels.push({
          id: binding.id,
          input: binding.name,
          reference: refName,
          positions: binding.positions,
        });
      }
    }
  }

  // Match mangled property-key sites (excluding common JS/DOM builtins)
  const propLabels = [];
  let idxProp = 0;
  for (const sp of shipProps) {
    const seg = traceSegment(trace, sp.line, sp.col);
    if (!seg || seg.length < 4 || seg[0] !== sp.col) continue;
    const origName = origTokenMaps[seg[1]]?.get(`${seg[2]}:${seg[3]}`) || (typeof seg[4] === 'number' ? buildMapObj.names?.[seg[4]] : null);
    if (origName && origName !== sp.name && /^[A-Za-z_$][\w$]*$/.test(origName) && origName.length >= 3) {
      propLabels.push({
        id: `p${idxProp++}:${sp.name}@${sp.line}:${sp.col}`,
        input: sp.name,
        reference: origName,
        positions: [[sp.line, sp.col]],
      });
    }
  }

  return { inputBindings: shipBindings.length, aligned, labels, propLabels };
}

function bundleEsmSources(sources, contents) {
  const norm = (p) => String(p || '').replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '').replace(/^\/+/, '');
  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sm-esm-'));
  try {
    const written = [];
    for (let i = 0; i < contents.length; i++) {
      const c = contents[i];
      if (typeof c !== 'string' || !c.trim()) continue;
      let rel = norm(sources?.[i] || `src/file_${i}.js`).replace(/\.\.\//g, '');
      if (!/\.[cm]?[jt]sx?$/i.test(rel)) rel += '.js';
      const full = path.join(tmpDir, rel);
      fsSync.mkdirSync(path.dirname(full), { recursive: true });
      fsSync.writeFileSync(full, c, 'utf8');
      written.push({ rel, full });
    }
    if (!written.length) return null;
    const entry = written.find((w) => /(?:^|\/)(?:main|index|app|entry)\.[cm]?[jt]sx?$/i.test(w.rel)) || written[0];
    const res = esbuild.buildSync({
      entryPoints: [entry.full],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
    });
    return res.outputFiles?.[0]?.text || null;
  } catch {
    return null;
  } finally {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Browser-stubbed load check: tests whether recovered code (single-file, ESM, or multi-file bundle)
 * loads without throwing a SyntaxError/ReferenceError/TypeError at top-level evaluation.
 */
export function checkLoadableInStubDom(codeOrContents, opts = {}) {
  const isMulti = Array.isArray(codeOrContents);
  const contents = isMulti ? codeOrContents.filter((c) => typeof c === 'string' && c.trim()) : [codeOrContents];
  if (!contents.length || !contents.every((c) => isStrictParseable(c))) return false;
  try {
    let testCode = '';
    const hasEsm = contents.some((c) => /^\s*(?:import|export)\b/m.test(c)) || Boolean(opts.isModule);
    if (hasEsm) {
      const bundled = bundleEsmSources(opts.sources || [], contents);
      if (!bundled || !isStrictParseable(bundled)) return false;
      testCode = bundled;
    } else if (contents.length > 1) {
      // Multi-file non-ESM (e.g., split classic scripts or webpack virtual modules): execute concatenated in order
      testCode = contents.join('\n;\n');
    } else {
      testCode = contents[0];
    }
    const noop = () => {};
    const makeStyle = () => new Proxy({
      setProperty: noop,
      removeProperty: noop,
      getPropertyValue: () => '',
      cssText: '',
    }, {
      get: (t, prop) => (prop in t ? t[prop] : ''),
      set: (t, prop, v) => { t[prop] = v; return true; },
    });
    const makeDataset = () => new Proxy({}, {
      get: (t, prop) => (prop in t ? t[prop] : ''),
      set: (t, prop, v) => { t[prop] = String(v); return true; },
    });
    const makeEl = () => {
      const base = {
        tagName: 'DIV',
        nodeName: 'DIV',
        nodeType: 1,
        id: '',
        name: '',
        type: '',
        href: '',
        src: '',
        value: '',
        valueAsNumber: 0,
        textContent: '',
        innerHTML: '',
        innerText: '',
        checked: false,
        disabled: false,
        hidden: false,
        open: false,
        selected: false,
        selectedIndex: 0,
        tabIndex: 0,
        width: 300,
        height: 150,
        clientWidth: 300,
        clientHeight: 150,
        offsetWidth: 300,
        offsetHeight: 150,
        scrollTop: 0,
        scrollLeft: 0,
        scrollHeight: 150,
        style: makeStyle(),
        elements: [],
        rows: [],
        cells: [],
        options: [],
        files: [],
        validity: { valid: true },
        className: '',
        classList: { add: noop, remove: noop, toggle: () => false, contains: () => false, replace: noop },
        dataset: makeDataset(),
        children: [],
        childNodes: [],
        attributes: [],
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => true,
        setAttribute: noop,
        setAttributeNS: noop,
        removeAttribute: noop,
        getAttribute: () => null,
        hasAttribute: () => false,
        add: noop,
        insertBefore: (n) => n,
        insertAdjacentHTML: noop,
        insertAdjacentElement: noop,
        appendChild: (n) => n,
        removeChild: (n) => n,
        replaceChild: (n) => n,
        append: noop,
        prepend: noop,
        replaceChildren: noop,
        replaceWith: noop,
        remove: noop,
        closest: () => null,
        matches: () => false,
        contains: () => false,
        focus: noop,
        blur: noop,
        select: noop,
        click: noop,
        reset: noop,
        submit: noop,
        reportValidity: () => true,
        setCustomValidity: noop,
        showModal: noop,
        show: noop,
        close: noop,
        scrollTo: noop,
        scrollIntoView: noop,
        cloneNode: () => makeEl(),
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        getElementsByTagName: () => [],
        getElementsByClassName: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0 }),
        getContext: () => new Proxy({
          canvas: { width: 300, height: 150 },
          measureText: (s) => ({ width: String(s || '').length * 8 }),
          createLinearGradient: () => ({ addColorStop: noop }),
          createRadialGradient: () => ({ addColorStop: noop }),
          getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
        }, { get: (t, p) => (p in t ? t[p] : noop), set: () => true }),
        toDataURL: () => 'data:image/png;base64,',
      };
      base.content = { cloneNode: () => makeEl(), firstElementChild: base, querySelector: () => makeEl(), querySelectorAll: () => [] };
      base.firstElementChild = base;
      base.lastElementChild = base;
      base.firstChild = base;
      base.lastChild = base;
      base.nextElementSibling = null;
      base.previousElementSibling = null;
      base.parentElement = base;
      base.parentNode = base;
      return base;
    };
    const fakeDoc = {
      readyState: 'complete',
      title: '',
      cookie: '',
      referrer: '',
      location: { href: 'http://localhost/', search: '', hash: '', pathname: '/', origin: 'http://localhost', host: 'localhost' },
      getElementById: () => makeEl(),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
      getElementsByClassName: () => [],
      createElement: () => makeEl(),
      createElementNS: () => makeEl(),
      createTextNode: (t = '') => ({ nodeType: 3, textContent: String(t) }),
      createComment: (t = '') => ({ nodeType: 8, textContent: String(t) }),
      createDocumentFragment: () => makeEl(),
      addEventListener: noop,
      removeEventListener: noop,
      dispatchEvent: () => true,
      head: makeEl(),
      body: makeEl(),
      documentElement: makeEl(),
      activeElement: makeEl(),
      fonts: { ready: Promise.resolve() },
    };
    const store = () => {
      const m = new Map();
      return {
        getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: (k) => { m.delete(String(k)); },
        clear: () => { m.clear(); },
        key: (i) => [...m.keys()][i] ?? null,
        get length() { return m.size; },
      };
    };
    const sandbox = {
      console: { log: noop, warn: noop, error: noop, info: noop, debug: noop, trace: noop, table: noop },
      document: fakeDoc,
      localStorage: store(),
      sessionStorage: store(),
      location: fakeDoc.location,
      history: { replaceState: noop, pushState: noop, back: noop, forward: noop, state: null },
      navigator: { userAgent: 'Mozilla/5.0', language: 'en-US', languages: ['en-US'], clipboard: { writeText: async () => {}, readText: async () => '' } },
      performance: globalThis.performance || { now: () => Date.now() },
      crypto: globalThis.crypto,
      Intl: globalThis.Intl,
      TextEncoder: globalThis.TextEncoder,
      TextDecoder: globalThis.TextDecoder,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      structuredClone: globalThis.structuredClone,
      queueMicrotask: noop,
      URL,
      URLSearchParams,
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      Request: globalThis.Request,
      Response: globalThis.Response,
      FormData: globalThis.FormData || class { append() {} get() { return null; } entries() { return [][Symbol.iterator](); } },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
      DOMParser: class { parseFromString() { return fakeDoc; } },
      XMLSerializer: class { serializeToString() { return ''; } },
      Image: class { constructor() { this.src = ''; } },
      Audio: class { play() { return Promise.resolve(); } pause() {} },
      FileReader: class { readAsText() {} readAsDataURL() {} },
      Worker: class { postMessage() {} terminate() {} addEventListener() {} },
      HTMLElement: class {},
      Element: class {},
      SVGElement: class {},
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      DocumentFragment: class {},
      EventTarget: class { addEventListener() {} removeEventListener() {} dispatchEvent() { return true; } },
      CSS: { escape: (s) => String(s), supports: () => false },
      Option: class { constructor(text = '', value = '') { this.text = text; this.value = value; } },
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      Blob: globalThis.Blob || class {},
      File: globalThis.File || class {},
      setTimeout: () => 0,
      clearTimeout: noop,
      setInterval: () => 0,
      clearInterval: noop,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: noop,
      CustomEvent: class { constructor(t, init = {}) { this.type = t; this.detail = init.detail; } },
      Event: class { constructor(t) { this.type = t; } preventDefault() {} stopPropagation() {} },
      MouseEvent: class { constructor(t) { this.type = t; } },
      KeyboardEvent: class { constructor(t) { this.type = t; } },
      addEventListener: noop,
      removeEventListener: noop,
      getComputedStyle: () => makeStyle(),
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.top = sandbox;
    sandbox.parent = sandbox;
    vm.runInNewContext(testCode, sandbox, { timeout: 200 });
    return true;
  } catch {
    return false;
  }
}

export function gradeMap({ shippedCode, oracle, outputMap }) {
  const propLabels = oracle.propLabels || [];
  const empty = (reason) => ({
    produced_map: false,
    reason,
    strict_valid: false,
    structural_valid: false,
    sources_parseable: false,
    sources_count: 0,
    token_coverage: 0,
    identifier_coverage: 0,
    mismatch_count: 0,
    grounded: oracle.labels.length,
    mapped_grounded: 0,
    renamed: 0,
    exact: 0,
    rename_coverage: 0,
    exact_match: 0,
    subtoken_f1: 0,
    verified_subtoken_f1: 0,
    soft_subtoken_f1: 0,
    verified_soft_subtoken_f1: 0,
    grounded_props: propLabels.length,
    mapped_props: 0,
    renamed_props: 0,
    exact_props: 0,
    prop_rename_coverage: 0,
    prop_exact_match: 0,
    prop_subtoken_f1: 0,
    verified_prop_subtoken_f1: 0,
    soft_prop_subtoken_f1: 0,
    verified_soft_prop_subtoken_f1: 0,
    unique_prop_families: 0,
    unique_prop_renamed: 0,
    unique_prop_exact_match: 0,
    unique_prop_subtoken_f1: 0,
    unique_prop_soft_f1: 0,
    unmapped_grounded: oracle.labels.length,
    unrenamed_grounded: oracle.labels.length,
    collision_count: 0,
    shipped_load_ok: false,
    recovered_load_ok: false,
    runtime_load_ok: false,
    runtime_load_parity: false,
  });

  if (!outputMap || typeof outputMap !== 'object') return empty('no_map');
  if (outputMap.version !== 3 || !Array.isArray(outputMap.sources) || !outputMap.sources.length) {
    return empty('invalid_v3_header');
  }
  if (typeof outputMap.mappings !== 'string' || !outputMap.mappings.trim()) {
    return empty('empty_mappings');
  }
  const contents = Array.isArray(outputMap.sourcesContent) ? outputMap.sourcesContent : [];
  const nonEmptyContents = contents.filter((c) => typeof c === 'string' && c.trim().length > 0);
  if (!nonEmptyContents.length) return empty('missing_sources_content');

  let trace;
  try {
    trace = new TraceMap(outputMap);
  } catch (err) {
    return empty(`tracemap_error:${err.message}`);
  }

  const sources_parseable = nonEmptyContents.every((c) => isStrictParseable(c));
  const strict = validateShippedMap(shippedCode, outputMap);
  const structural = checkNativeMap(shippedCode, outputMap, { minCoverage: 0.5 });

  const sourceIdMaps = outputMap.sources.map((_, idx) => {
    const src = contents[idx];
    if (typeof src !== 'string') return new Map();
    const toks = lexJs(src);
    if (!toks) return new Map();
    const m = new Map();
    for (const t of toks) {
      if (t.kind === 'id') m.set(`${t.line - 1}:${t.column}`, t.value);
    }
    return m;
  });

  const decoded = decodedMappings(trace);
  const segByGen = new Map();
  decoded.forEach((line, li) => {
    for (const seg of line) {
      if (seg.length >= 4) {
        const key = `${li}:${seg[0]}`;
        if (!segByGen.has(key)) segByGen.set(key, seg);
      }
    }
  });

  const scoreGroup = (grp, dedupeByFamily = false) => {
    let mapped = 0;
    let renamed = 0;
    let exact = 0;
    let f1Sum = 0;
    let softSum = 0;
    const byFamily = new Map(); // `${input}=>${reference}` -> { renamed, exact, f1, soft, votes: Map }
    const outNameToOriginals = new Map(); // `${scopePrefix}:${bestName}` -> Set(input)
    for (const label of grp) {
      const foundNames = new Map();
      for (const [line, col] of label.positions) {
        const seg = segByGen.get(`${line}:${col}`);
        if (!seg) continue;
        const recName = sourceIdMaps[seg[1]]?.get(`${seg[2]}:${seg[3]}`);
        if (recName) foundNames.set(recName, (foundNames.get(recName) || 0) + 1);
      }
      const famKey = `${label.input}=>${label.reference}`;
      if (dedupeByFamily && !byFamily.has(famKey)) {
        byFamily.set(famKey, { input: label.input, reference: label.reference, votes: new Map() });
      }
      if (!foundNames.size) continue;
      const bestName = [...foundNames.entries()].sort((a, b) => b[1] - a[1])[0][0];
      mapped++;
      if (dedupeByFamily) {
        const fv = byFamily.get(famKey).votes;
        fv.set(bestName, (fv.get(bestName) || 0) + 1);
      }
      const scopePrefix = String(label.id || '').split(':')[0] || 'g';
      const colKey = `${scopePrefix}:${bestName}`;
      if (!outNameToOriginals.has(colKey)) outNameToOriginals.set(colKey, new Set());
      outNameToOriginals.get(colKey).add(label.input);
      if (bestName !== label.input) {
        renamed++;
        if (bestName === label.reference) exact++;
        f1Sum += subtokenF1(bestName, label.reference);
        softSum += softIdentF1(bestName, label.reference);
      }
    }
    let collisions = 0;
    for (const origSet of outNameToOriginals.values()) {
      if (origSet.size > 1) collisions += origSet.size - 1;
    }
    let uniqTotal = 0;
    let uniqRenamed = 0;
    let uniqExact = 0;
    let uniqF1Sum = 0;
    let uniqSoftSum = 0;
    if (dedupeByFamily) {
      uniqTotal = byFamily.size;
      for (const fam of byFamily.values()) {
        if (!fam.votes.size) continue;
        const bestName = [...fam.votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
        if (bestName !== fam.input) {
          uniqRenamed++;
          if (bestName === fam.reference) uniqExact++;
          uniqF1Sum += subtokenF1(bestName, fam.reference);
          uniqSoftSum += softIdentF1(bestName, fam.reference);
        }
      }
    }
    const n = grp.length;
    return {
      total: n,
      mapped,
      renamed,
      exact,
      collisions,
      rename_coverage: n ? renamed / n : 0,
      exact_match: n ? exact / n : 0,
      subtoken_f1: n ? f1Sum / n : 0,
      soft_subtoken_f1: n ? softSum / n : 0,
      unique_total: uniqTotal,
      unique_renamed: uniqRenamed,
      unique_exact_match: uniqTotal ? uniqExact / uniqTotal : 0,
      unique_subtoken_f1: uniqTotal ? uniqF1Sum / uniqTotal : 0,
      unique_soft_f1: uniqTotal ? uniqSoftSum / uniqTotal : 0,
    };
  };

  const bScore = scoreGroup(oracle.labels, false);
  const pScore = scoreGroup(propLabels, true);

  const strict_valid = Boolean(strict.ok && strict.mapped > 0 && (strict.unchecked_without_content || 0) === 0);
  const structural_valid = Boolean(structural.ok);
  const verifiedOk = strict_valid && sources_parseable;
  const shipped_load_ok = checkLoadableInStubDom(shippedCode);
  const recovered_load_ok = sources_parseable && checkLoadableInStubDom(nonEmptyContents, { sources: outputMap.sources });
  const runtime_load_ok = recovered_load_ok;
  const runtime_load_parity = Boolean(sources_parseable && (recovered_load_ok || !shipped_load_ok));

  return {
    produced_map: true,
    reason: strict_valid ? 'ok' : (strict.error || `token_mismatches:${strict.mismatches?.length || 0}`),
    strict_valid,
    structural_valid,
    sources_parseable,
    sources_count: nonEmptyContents.length,
    token_coverage: strict.coverage ?? 0,
    identifier_coverage: strict.identifier_coverage ?? 0,
    mismatch_count: strict.mismatches?.length ?? 0,
    grounded: bScore.total,
    mapped_grounded: bScore.mapped,
    renamed: bScore.renamed,
    exact: bScore.exact,
    rename_coverage: bScore.rename_coverage,
    exact_match: bScore.exact_match,
    subtoken_f1: bScore.subtoken_f1,
    verified_subtoken_f1: verifiedOk ? bScore.subtoken_f1 : 0,
    soft_subtoken_f1: bScore.soft_subtoken_f1,
    verified_soft_subtoken_f1: verifiedOk ? bScore.soft_subtoken_f1 : 0,
    grounded_props: pScore.total,
    mapped_props: pScore.mapped,
    renamed_props: pScore.renamed,
    exact_props: pScore.exact,
    prop_rename_coverage: pScore.rename_coverage,
    prop_exact_match: pScore.exact_match,
    prop_subtoken_f1: pScore.subtoken_f1,
    verified_prop_subtoken_f1: verifiedOk ? pScore.subtoken_f1 : 0,
    soft_prop_subtoken_f1: pScore.soft_subtoken_f1,
    verified_soft_prop_subtoken_f1: verifiedOk ? pScore.soft_subtoken_f1 : 0,
    unique_prop_families: pScore.unique_total,
    unique_prop_renamed: pScore.unique_renamed,
    unique_prop_exact_match: pScore.unique_exact_match,
    unique_prop_subtoken_f1: verifiedOk ? pScore.unique_subtoken_f1 : 0,
    unique_prop_soft_f1: verifiedOk ? pScore.unique_soft_f1 : 0,
    unmapped_grounded: Math.max(0, bScore.total - bScore.mapped),
    unrenamed_grounded: Math.max(0, bScore.total - bScore.renamed),
    collision_count: bScore.collisions,
    shipped_load_ok,
    recovered_load_ok,
    runtime_load_ok,
    runtime_load_parity,
  };
}
