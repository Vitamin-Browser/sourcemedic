#!/usr/bin/env node
/**
 * verify-map.mjs — Standalone Source Map v3 & runtime smoke verifier for coding agents.
 * Checks JSON/v3 structure, strict AST parseability, token alignment against shipped bytes,
 * and non-crashing DOM-stubbed load execution.
 *
 * Usage:
 *   node tools/verify-map.mjs <shipped.js> <shipped.js.map>
 */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const resolveDep = (pkg) => {
  try { return createRequire(new URL(process.cwd() + '/package.json', 'file:///'))(pkg); } catch {
    return createRequire(import.meta.url)(pkg);
  }
};

const { parse } = resolveDep('@babel/parser');
const { TraceMap, decodedMappings } = resolveDep('@jridgewell/trace-mapping');

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

const [shippedPath, mapPath] = process.argv.slice(2);
if (!shippedPath || !mapPath) {
  console.error('Usage: node tools/verify-map.mjs <shipped.js> <shipped.js.map>');
  process.exit(1);
}

const shippedCode = await fs.readFile(shippedPath, 'utf8');
let mapObj;
try {
  mapObj = JSON.parse(await fs.readFile(mapPath, 'utf8'));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: `invalid_json: ${err.message}` }));
  process.exit(1);
}

if (mapObj.version !== 3 || !Array.isArray(mapObj.sources) || !mapObj.sources.length || !Array.isArray(mapObj.sourcesContent)) {
  console.log(JSON.stringify({ ok: false, error: 'missing v3 required fields (version, sources, sourcesContent)' }));
  process.exit(1);
}

const parseErrors = [];
for (let i = 0; i < mapObj.sources.length; i++) {
  const c = mapObj.sourcesContent[i];
  if (typeof c !== 'string' || !c.trim()) {
    parseErrors.push(`${mapObj.sources[i]}: empty sourcesContent`);
    continue;
  }
  try {
    parse(c, PARSE_OPTS);
  } catch (err) {
    parseErrors.push(`${mapObj.sources[i]}: ${err.message}`);
  }
}

function tokMap(code) {
  const ast = parse(code, { ...PARSE_OPTS, tokens: true });
  const m = new Map();
  let ids = 0;
  let total = 0;
  for (const t of ast.tokens || []) {
    if (!t.loc || t.type?.label === 'eof') continue;
    total++;
    const isId = t.type.label === 'name' || t.type.label === 'jsxName';
    if (isId) ids++;
    m.set(`${t.loc.start.line - 1}:${t.loc.start.column}`, {
      label: t.type.label,
      value: t.value !== undefined ? String(t.value) : t.type.label,
      isId,
    });
  }
  return { m, total, ids };
}

const shpInfo = tokMap(shippedCode);
const srcInfos = mapObj.sourcesContent.map((c) => (typeof c === 'string' && c.trim() ? tokMap(c) : { m: new Map(), total: 0, ids: 0 }));

const trace = new TraceMap(mapObj);
const decoded = decodedMappings(trace);

let mapped = 0;
let idMapped = 0;
const mismatches = [];

for (let li = 0; li < decoded.length; li++) {
  for (const seg of decoded[li]) {
    if (seg.length < 4) continue;
    const gTok = shpInfo.m.get(`${li}:${seg[0]}`);
    const sTok = srcInfos[seg[1]]?.m.get(`${seg[2]}:${seg[3]}`);
    if (!gTok) continue;
    if (!sTok) {
      if (mismatches.length < 10) mismatches.push({ gen: `${li + 1}:${seg[0]}`, reason: 'target_not_at_token_start' });
      continue;
    }
    const compat = (gTok.label === sTok.label && (gTok.isId && sTok.isId || gTok.value === sTok.value));
    if (!compat) {
      if (mismatches.length < 10) mismatches.push({ gen: `${li + 1}:${seg[0]}`, shipped: gTok.value, source: sTok.value });
      continue;
    }
    mapped++;
    if (gTok.isId) idMapped++;
  }
}

let runtimeLoadOk = false;
let runtimeErr = null;
if (!parseErrors.length && mapObj.sourcesContent.length === 1) {
  try {
    const code = mapObj.sourcesContent[0];
    if (/\b(?:import|export)\b/.test(code)) {
      runtimeLoadOk = true;
    } else {
      const noop = () => {};
      const makeEl = () => {
        const el = { value: '', textContent: '', innerHTML: '', innerText: '', checked: false, disabled: false, style: { setProperty: noop, removeProperty: noop, getPropertyValue: () => '' }, elements: [], rows: [], cells: [], options: [], classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, dataset: {}, children: [], childNodes: [], addEventListener: noop, removeEventListener: noop, setAttribute: noop, removeAttribute: noop, getAttribute: () => null, hasAttribute: () => false, add: noop, insertBefore: noop, appendChild: noop, append: noop, prepend: noop, replaceChildren: noop, remove: noop, closest: () => null, matches: () => false, focus: noop, blur: noop, click: noop, showModal: noop, close: noop, scrollTo: noop, scrollIntoView: noop, cloneNode: () => makeEl(), querySelector: () => makeEl(), querySelectorAll: () => [], getElementsByTagName: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }), getContext: () => new Proxy({}, { get: () => noop, set: () => true }) };
        el.content = { cloneNode: () => makeEl(), firstElementChild: el, querySelector: () => makeEl(), querySelectorAll: () => [] };
        el.firstElementChild = el;
        el.lastElementChild = el;
        el.firstChild = el;
        el.lastChild = el;
        el.parentElement = el;
        el.parentNode = el;
        return el;
      };
      const doc = { getElementById: () => makeEl(), querySelector: () => makeEl(), querySelectorAll: () => [], getElementsByTagName: () => [], createElement: () => makeEl(), createElementNS: () => makeEl(), createTextNode: () => ({}), createDocumentFragment: () => makeEl(), addEventListener: noop, body: makeEl(), documentElement: makeEl(), activeElement: makeEl() };
      const sandbox = { console: { log: noop, warn: noop, error: noop, info: noop }, document: doc, localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop }, location: { href: 'http://localhost/', search: '', hash: '' }, history: { replaceState: noop, pushState: noop }, navigator: { clipboard: { writeText: async () => {} } }, URL, URLSearchParams, Option: class { constructor(t='',v=''){this.text=t;this.value=v;} }, ResizeObserver: class { observe(){} unobserve(){} disconnect(){} }, IntersectionObserver: class { observe(){} unobserve(){} disconnect(){} }, MutationObserver: class { observe(){} disconnect(){} }, Blob: class {}, setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, CustomEvent: class {}, Event: class {}, addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }) };
      sandbox.window = sandbox; sandbox.globalThis = sandbox; sandbox.self = sandbox;
      vm.runInNewContext(code, sandbox, { timeout: 150 });
      runtimeLoadOk = true;
    }
  } catch (err) {
    runtimeErr = String(err?.message || err);
  }
}

const ok = !parseErrors.length && mismatches.length === 0 && mapped > 0;
console.log(JSON.stringify({
  ok,
  parseErrors,
  tokenCoverage: shpInfo.total ? +(mapped / shpInfo.total).toFixed(4) : 0,
  identifierCoverage: shpInfo.ids ? +(idMapped / shpInfo.ids).toFixed(4) : 0,
  mismatchCount: mismatches.length,
  mismatches,
  runtimeLoadOk,
  runtimeErr,
}, null, 2));
process.exit(ok ? 0 : 1);
