// Structural fingerprints of code units, a pluggable index of known units, and bottom-up matching.
//
// A unit (a function, class or declaration, cut as `discoverUnits` cuts it) gets fingerprints at
// several levels of invariance:
//   exact  the token stream with every identifier replaced by `id`: survives renaming only;
//   alpha  the syntax tree with bound names numbered by first occurrence, names from outside
//          numbered too unless they are built-ins (`document`, `Object`), property keys and literals
//          kept: survives renaming and formatting;
//   canon  `alpha` of the canonical form (`canonicalizeJs`): survives most of what different
//          minifiers and settings do to the same code;
//   mh     a MinHash signature over n-grams of the canonical tree and its anchors (strings,
//          property keys, built-ins), for code that was compiled differently; banded for lookup;
//   em     an embedding of the canonical tree's path contexts (each leaf with the node types above
//          it, each pair of neighbouring leaves with the path between them), feature-hashed into
//          a unit vector: close for code whose statements were reordered, nested or split
//          differently, where n-grams break. Retrieval only (random-hyperplane LSH), like `mh`.
// An index maps fingerprints to entries `{fp, code, origin, ref, pos?}`: `code` is a readable version
// of the unit (a library's own code with its own names, a previous build's recovery, an earlier
// recovery of the same unit); `ref` says where it comes from (`{package, version, file, line}`);
// `pos` places `code`'s tokens in that file (`[token, line, column, ...]`), and the index keeps the
// files themselves, so a module matched to a library file can be shown as that file.
// Indexes are plugged in as resolvers: a local JSONL file, a remote index service
// (`POST /v1/index/lookup`), a previous build of the same asset. Matching asks every resolver for
// candidates, then propagates bottom-up: a candidate whose library file is also the best match of
// the unit's neighbours (in the bundle and in the call graph) gains, so a neighbourhood of matches
// settles what a single small function cannot. Nothing here is trusted: every candidate is a
// proposal the caller verifies like a model answer.
import { parse } from '@babel/parser';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { canonicalizeJs } from './js_canonicalizer.mjs';
import { lexJs, alignTokens, packPos } from './source_map_tools.mjs';
import readline from 'node:readline';
import { discoverUnits } from './bundle_explorer.mjs';

const traverse = traverseMod.default || traverseMod;

export const FINGERPRINT_VERSION = 3;
const MINHASH_SIZE = 48;
const BAND_ROWS = 3;
const SHINGLE = 4;
// Below this many tree tokens a unit is too generic to match on similarity alone. Similar
// candidates are cheap: verification rejects what does not hold, and a rejected candidate still
// lends its names and guides the model.
const MIN_FUZZY_SIZE = 12;
// Embeddings reach smaller units (a one-line helper), with a stricter cosine below MIN_FUZZY_SIZE.
const MIN_EMBED_SIZE = 8;
const SMALL_EMBED_MIN = 0.88;
const FUZZY_MIN = 0.4;
const SIZE_RATIO = 0.4;
const EMBED_DIM = 64;
const EMBED_TABLES = 8;
const EMBED_BITS = 8;
const EMBED_MIN = 0.82;

const PARSE = { sourceType: 'unambiguous', errorRecovery: false, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true,
  plugins: ['jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait'] };

// Names whose meaning does not depend on the program: kept verbatim in fingerprints.
const BROWSER_GLOBALS = ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'fetch',
  'XMLHttpRequest', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'requestAnimationFrame', 'cancelAnimationFrame',
  'getComputedStyle', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'self', 'global', 'globalThis', 'process',
  'require', 'module', 'exports', 'define', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'performance', 'crypto', 'Blob', 'File', 'FileReader', 'FormData', 'URL', 'URLSearchParams', 'Headers', 'Request', 'Response',
  'WebSocket', 'Worker', 'Image', 'Audio', 'DOMParser', 'TextEncoder', 'TextDecoder', 'AbortController', 'atob', 'btoa', 'alert',
  'confirm', 'prompt', 'screen', 'matchMedia', 'indexedDB', 'caches', 'Intl', 'undefined', 'arguments'];
export const BUILTINS = new Set([...Object.getOwnPropertyNames(globalThis), ...BROWSER_GLOBALS]);

const hash = (text) => createHash('sha1').update(text).digest('hex').slice(0, 20);
const fnv = (text) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
};
const mix = (x) => {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};
const SEEDS = Array.from({ length: MINHASH_SIZE }, (_, i) => mix(0x9e3779b9 + i * 0x7f4a7c15));
// Random hyperplanes for the embedding LSH (deterministic, entries in [-1, 1]).
const PLANES = Array.from({ length: EMBED_TABLES * EMBED_BITS }, (_, p) =>
  Array.from({ length: EMBED_DIM }, (_, d) => (mix(0x51ed270b + p * 0x9e3779b1 + d * 0x85ebca77) / 0x7fffffff) - 1));

/**
 * Parse a unit's code. A unit cut from a `var` declaration (`a = function () {}`) is not a
 * statement on its own: it is parsed as `var <code>`.
 */
export function parseUnit(code) {
  const text = String(code ?? '');
  for (const prefix of ['', 'var ', '(']) {
    const src = prefix === '(' ? `(${text})` : prefix + text;
    try { return { ast: parse(src, PARSE), text: src }; } catch { /* next */ }
  }
  return null;
}

// The function a unit consists of, if it is one: `function f(){}`, `(function(){})`, `var f =
// function(){}`. It is fingerprinted as the function alone, declaration and expression alike and
// without its own name, so a library's `function formatPrice` matches the same function inlined as
// an expression in a site's code.
function unitFunction(ast) {
  const body = ast.program.body;
  if (body.length !== 1) return null;
  const st = body[0];
  if (t.isFunctionDeclaration(st)) return st;
  if (t.isExpressionStatement(st) && t.isFunctionExpression(st.expression)) return st.expression;
  if (t.isVariableDeclaration(st) && st.declarations.length === 1 && t.isFunctionExpression(st.declarations[0].init)) return st.declarations[0].init;
  return null;
}

function bindingOfIdentifier(path) {
  const parent = path.parentPath;
  if ((parent?.isFunctionDeclaration() || parent?.isClassDeclaration()) && path.key === 'id') {
    return parent.scope.parent?.getBinding(path.node.name) ?? parent.scope.getBinding(path.node.name);
  }
  return path.scope.getBinding(path.node.name);
}

// Tokens of the tree in a fixed order: node types, operators, literals and kept names; bound names
// as `$n`, other free names as `Fn`, built-ins and property keys verbatim.
function treeTokens(ast) {
  const root = unitFunction(ast);
  const bindingOf = new Map();
  traverse(ast, {
    Identifier(path) {
      if (!(path.isBindingIdentifier() || path.isReferencedIdentifier())) return;
      const b = bindingOfIdentifier(path);
      if (b) bindingOf.set(path.node, b);
    },
    JSXIdentifier(path) {
      if (!path.isReferencedIdentifier()) return;
      const b = path.scope.getBinding(path.node.name);
      if (b) bindingOf.set(path.node, b);
    },
  });
  const slots = new Map();
  const frees = new Map();
  const out = [];
  const anchors = [];
  const nameToken = (node, keyish) => {
    const b = bindingOf.get(node);
    if (b) { if (!slots.has(b)) slots.set(b, slots.size); return `$${slots.get(b)}`; }
    if (keyish) { anchors.push(`P:${node.name}`); return `P:${node.name}`; }
    if (BUILTINS.has(node.name)) { anchors.push(`G:${node.name}`); return `G:${node.name}`; }
    if (!frees.has(node.name)) frees.set(node.name, frees.size);
    return `F${frees.get(node.name)}`;
  };
  const walk = (node, keyish = false) => {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Identifier': case 'JSXIdentifier': out.push(nameToken(node, keyish)); return;
      case 'PrivateName': out.push(`#${node.id.name}`); return;
      case 'StringLiteral': case 'DirectiveLiteral':
        out.push(`S:${node.value}`); if (node.value.length >= 3) anchors.push(`S:${node.value}`); return;
      case 'NumericLiteral': out.push(`N:${node.value}`); return;
      case 'BigIntLiteral': out.push(`B:${node.value}`); return;
      case 'BooleanLiteral': out.push(`L:${node.value}`); return;
      case 'NullLiteral': out.push('null'); return;
      case 'RegExpLiteral': out.push(`R:${node.pattern}/${node.flags}`); anchors.push(`R:${node.pattern}`); return;
      case 'TemplateElement': out.push(`T:${node.value.cooked ?? node.value.raw}`); if ((node.value.raw || '').length >= 3) anchors.push(`T:${node.value.raw}`); return;
      default: break;
    }
    let head = node === root ? 'Function' : node.type;
    if (node.operator) head += node.operator;
    if (node.kind) head += `:${node.kind}`;
    if (node.prefix) head += ':pre';
    if (node.async) head += ':async';
    if (node.generator) head += ':gen';
    if (node.computed) head += ':c';
    if (node.static) head += ':static';
    if (node.optional) head += ':opt';
    if (node.delegate) head += ':delegate';
    out.push(head);
    for (const key of t.VISITOR_KEYS[node.type] || []) {
      if (node === root && key === 'id') continue;
      const child = node[key];
      // Property keys and member properties are names, not bindings.
      const isKey = (key === 'key' && !node.computed) ||
        (key === 'property' && !node.computed) || key === 'label' || (key === 'name' && node.type === 'JSXAttribute');
      if (Array.isArray(child)) { out.push(`[${child.length}`); for (const c of child) walk(c, false); out.push(']'); }
      else if (child) walk(child, isKey);
      else out.push('_');
    }
  };
  walk(root || ast.program);
  return { tokens: out, anchors };
}

/** Fingerprints of one unit's code; `null` when it does not parse. */
export function fingerprint(code) {
  const parsed = parseUnit(code);
  if (!parsed) return null;
  const lexed = lexJs(parsed.text) || [];
  const exact = hash(lexed.map((x) => (x.kind === 'id' ? 'id' : `${x.kind}:${x.value}`)).join('\u0001'));
  const own = treeTokens(parsed.ast);
  const alpha = hash(own.tokens.join('\u0001'));
  const canonText = canonicalizeJs(parsed.text);
  let canonTokens = own;
  let canonAst = parsed.ast;
  if (canonText.ok && canonText.code !== parsed.text) {
    try { canonAst = parse(canonText.code, PARSE); canonTokens = treeTokens(canonAst); } catch { canonTokens = own; canonAst = parsed.ast; }
  }
  const canon = hash(canonTokens.tokens.join('\u0001'));
  const shingles = new Set();
  const seq = canonTokens.tokens.filter((x) => x !== '_' && !x.startsWith('['));
  for (let i = 0; i + SHINGLE <= seq.length; i++) shingles.add(fnv(seq.slice(i, i + SHINGLE).join('\u0001')));
  for (const a of canonTokens.anchors) { shingles.add(fnv(`A:${a}`)); shingles.add(fnv(`A2:${a}`)); }
  const mh = new Array(MINHASH_SIZE).fill(0xffffffff);
  for (const s of shingles) for (let i = 0; i < MINHASH_SIZE; i++) { const v = mix(s ^ SEEDS[i]); if (v < mh[i]) mh[i] = v; }
  return { v: FINGERPRINT_VERSION, size: seq.length, exact, alpha, canon, mh: mh.map((x) => x.toString(16).padStart(8, '0')).join(''),
    em: embed(canonAst) };
}

// Path contexts of a tree, feature-hashed into a quantized unit vector (hex, one byte a dimension).
// Leaves are abstracted (bound name, free name, built-in or key verbatim, literal kind), so the
// vector says how code is shaped and what it touches, not what it calls its variables.
function embed(ast) {
  const vec = new Float64Array(EMBED_DIM);
  const add = (feature, weight = 1) => {
    const h = fnv(feature);
    vec[h % EMBED_DIM] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  const leaves = []; // [label, ancestor types (nearest first)]
  const stack = [];
  const leafLabel = (node, parent, key) => {
    switch (node.type) {
      case 'Identifier': case 'JSXIdentifier': {
        const isKey = parent && ((key === 'key' && !parent.computed) || (key === 'property' && !parent.computed));
        if (isKey) return `P:${node.name}`;
        return BUILTINS.has(node.name) ? `G:${node.name}` : 'ID';
      }
      case 'StringLiteral': return node.value.length >= 3 ? `S:${node.value.slice(0, 24)}` : 'S';
      case 'NumericLiteral': return Number.isInteger(node.value) && Math.abs(node.value) < 16 ? `N:${node.value}` : 'N';
      case 'BooleanLiteral': case 'NullLiteral': return node.type;
      case 'RegExpLiteral': return 'R';
      case 'TemplateElement': return 'T';
      default: return null;
    }
  };
  const walk = (node, parent, key) => {
    if (!node || typeof node.type !== 'string') return;
    const label = leafLabel(node, parent, key);
    if (label) { leaves.push([label, stack.slice(-4).reverse()]); return; }
    let head = node.type;
    if (node.operator) head += node.operator;
    stack.push(head);
    for (const k of t.VISITOR_KEYS[node.type] || []) {
      const child = node[k];
      if (Array.isArray(child)) for (const c of child) walk(c, node, k);
      else if (child) walk(child, node, k);
    }
    stack.pop();
  };
  walk(ast.program, null, null);
  for (const [label, up] of leaves) {
    add(`L:${label}|${up.slice(0, 2).join('|')}`);
    add(`U:${up.slice(0, 3).join('|')}`, 0.5);
  }
  for (let i = 0; i + 1 < leaves.length; i++) {
    const [a, ua] = leaves[i]; const [b, ub] = leaves[i + 1];
    add(`C:${a}|${ua[0] || ''}>${ub[0] || ''}|${b}`, 0.7);
  }
  let norm = 0;
  for (let i = 0; i < EMBED_DIM; i++) { vec[i] = Math.sign(vec[i]) * Math.sqrt(Math.abs(vec[i])); norm += vec[i] * vec[i]; }
  norm = Math.sqrt(norm) || 1;
  let hex = '';
  for (let i = 0; i < EMBED_DIM; i++) hex += ((Math.round((vec[i] / norm) * 127) + 256) & 0xff).toString(16).padStart(2, '0');
  return hex;
}

const embeddingOf = (fp) => {
  if (!fp?.em) return null;
  const out = new Float64Array(EMBED_DIM);
  for (let i = 0; i < EMBED_DIM; i++) { const b = parseInt(fp.em.slice(2 * i, 2 * i + 2), 16); out[i] = (b > 127 ? b - 256 : b) / 127; }
  return out;
};
/** Cosine similarity of two fingerprints' embeddings. */
export function embeddingSimilarity(a, b) {
  const x = embeddingOf(a); const y = embeddingOf(b);
  if (!x || !y) return 0;
  let dot = 0, nx = 0, ny = 0;
  for (let i = 0; i < EMBED_DIM; i++) { dot += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i]; }
  return dot / (Math.sqrt(nx * ny) || 1);
}
const embedKeysOf = (fp) => {
  const x = embeddingOf(fp);
  if (!x) return [];
  const keys = [];
  for (let tb = 0; tb < EMBED_TABLES; tb++) {
    let bits = 0;
    for (let b = 0; b < EMBED_BITS; b++) {
      const plane = PLANES[tb * EMBED_BITS + b];
      let d = 0;
      for (let i = 0; i < EMBED_DIM; i++) d += plane[i] * x[i];
      bits = (bits << 1) | (d >= 0 ? 1 : 0);
    }
    keys.push(`m${tb}:${bits}`);
  }
  return keys;
};

const minhashOf = (fp) => { const out = []; for (let i = 0; i < fp.mh.length; i += 8) out.push(parseInt(fp.mh.slice(i, i + 8), 16)); return out; };
const bandsOf = (fp) => { const out = []; for (let i = 0; i < fp.mh.length; i += 8 * BAND_ROWS) out.push(`${i}:${fp.mh.slice(i, i + 8 * BAND_ROWS)}`); return out; };
/** Estimated Jaccard similarity of two fingerprints' shingle sets. */
export function similarity(a, b) {
  if (!a?.mh || !b?.mh) return 0;
  const x = minhashOf(a); const y = minhashOf(b);
  let same = 0;
  for (let i = 0; i < x.length; i++) if (x[i] === y[i]) same++;
  return same / x.length;
}

/** Candidates for `fp` among `entries`, best first: hash levels, then similarity. */
function rank(fp, entries, limit) {
  const out = [];
  for (const e of entries) {
    let level = null; let score = 0;
    if (e.fp.exact === fp.exact) { level = 'exact'; score = 1; }
    else if (e.fp.alpha === fp.alpha) { level = 'alpha'; score = 0.99; }
    else if (e.fp.canon === fp.canon) { level = 'canon'; score = 0.97; }
    else if (Math.min(fp.size, e.fp.size) >= MIN_EMBED_SIZE && Math.min(fp.size, e.fp.size) / Math.max(fp.size, e.fp.size) >= SIZE_RATIO) {
      const small = Math.min(fp.size, e.fp.size) < MIN_FUZZY_SIZE;
      const j = small ? 0 : similarity(fp, e.fp);
      if (j >= FUZZY_MIN) { level = 'fuzzy'; score = 0.9 * j; }
      const c = embeddingSimilarity(fp, e.fp);
      if (c >= (small ? SMALL_EMBED_MIN : EMBED_MIN) && 0.8 * c > score) { level = 'embed'; score = 0.8 * c; }
    }
    if (level) out.push({ entry: e, level, score });
  }
  out.sort((a, b) => b.score - a.score);
  // Identical code from several places is one candidate (its refs merged).
  const seen = new Map();
  const unique = [];
  for (const c of out) {
    const key = c.entry.code;
    if (seen.has(key)) { seen.get(key).alsoAt.push(c.entry.ref); continue; }
    const cand = { ...c, alsoAt: [] };
    seen.set(key, cand);
    unique.push(cand);
    if (unique.length >= limit) break;
  }
  return unique;
}

/**
 * An in-memory index of known units. Entries: `{id?, fp, code, origin, ref}`. Persisted as JSONL
 * (one entry per line, optionally gzipped), so indexes concatenate and append.
 */
// Records of a JSONL file, one line at a time from the (decompressed) buffer: no array of lines.
export function* jsonlRecords(file) {
  if (!fs.existsSync(file)) return;
  let buf = fs.readFileSync(file);
  if (file.endsWith('.gz')) buf = zlib.gunzipSync(buf);
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(10, start);
    if (end < 0) end = buf.length;
    if (end > start) { try { yield JSON.parse(buf.toString('utf8', start, end)); } catch { /* a damaged line */ } }
    start = end + 1;
  }
}

// An entry as an index holds it: long code kept deflated and inflated when read (an index holds
// many large units and proposes few of them), serialized as the plain entry.
const PACK_CODE_OVER = 512;
class IndexEntry {
  constructor(e) {
    for (const [k, v] of Object.entries(e)) if (k !== 'code') this[k] = v;
    if (e.code.length > PACK_CODE_OVER) Object.defineProperty(this, 'packed', { value: zlib.deflateRawSync(Buffer.from(e.code, 'utf8')) });
    else Object.defineProperty(this, 'code', { value: e.code, enumerable: true, writable: true });
  }

  get code() { return zlib.inflateRawSync(this.packed).toString('utf8'); }

  toJSON() { return { ...this, code: this.code }; }
}

export class FingerprintIndex {
  constructor(entries = [], files = []) {
    this.entries = [];
    this.byHash = new Map();
    this.byBand = new Map();
    this.files = new Map(); // `package@version/file` -> source text, deflated (see `file`)
    for (const e of entries) this.add(e);
    for (const f of files) this.addFile(f);
  }

  /** A library file's source, kept so a module matched to it can be shown as it was written. */
  addFile(f) {
    if (!f?.package || !f.path || typeof f.source !== 'string') return false;
    // Kept deflated: sources are many and large, and read only for modules matched to them.
    this.files.set(fileKey(f.package, f.version, f.path), zlib.deflateRawSync(Buffer.from(f.source, 'utf8')));
    return true;
  }

  /** The source of a kept file, by key, or undefined. */
  file(key) {
    const z = this.files.get(key);
    return z ? zlib.inflateRawSync(z).toString('utf8') : undefined;
  }

  get size() { return this.entries.length; }

  add(entry) {
    if (!entry?.fp?.mh || entry.fp.v !== FINGERPRINT_VERSION || typeof entry.code !== 'string') return false;
    entry = new IndexEntry(Array.isArray(entry.pos) ? { ...entry, pos: packPos(entry.pos) } : entry);
    const i = this.entries.length;
    this.entries.push(entry);
    const put = (map, key) => { const list = map.get(key); if (list) list.push(i); else map.set(key, [i]); };
    for (const k of new Set([`e:${entry.fp.exact}`, `a:${entry.fp.alpha}`, `c:${entry.fp.canon}`])) put(this.byHash, k);
    if (entry.fp.size >= MIN_FUZZY_SIZE) for (const b of bandsOf(entry.fp)) put(this.byBand, b);
    if (entry.fp.size >= MIN_EMBED_SIZE) for (const b of embedKeysOf(entry.fp)) put(this.byBand, b);
    return true;
  }

  /** Candidates for one fingerprint, best first. */
  lookup(fp, { limit = 4 } = {}) {
    if (!fp?.mh) return [];
    const ids = new Set();
    for (const k of [`e:${fp.exact}`, `a:${fp.alpha}`, `c:${fp.canon}`]) for (const i of this.byHash.get(k) || []) ids.add(i);
    if (fp.size >= MIN_EMBED_SIZE) {
      let n = 0;
      for (const b of [...(fp.size >= MIN_FUZZY_SIZE ? bandsOf(fp) : []), ...embedKeysOf(fp)]) for (const i of this.byBand.get(b) || []) { if (n++ > 4000) break; ids.add(i); }
    }
    return rank(fp, [...ids].map((i) => this.entries[i]), limit);
  }

  toJSONL() {
    const lines = this.entries.map((e) => JSON.stringify(e));
    for (const key of this.files.keys()) lines.push(JSON.stringify({ file: { ...parseFileKey(key), source: this.file(key) } }));
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  static fromJSONL(text) {
    const idx = new FingerprintIndex();
    for (const line of String(text).split('\n')) {
      if (!line.trim()) continue;
      try { const rec = JSON.parse(line); if (rec.file) idx.addFile(rec.file); else idx.add(rec); } catch { /* skip a damaged line */ }
    }
    return idx;
  }

  static load(file) {
    const idx = new FingerprintIndex();
    for (const rec of jsonlRecords(file)) { if (rec.file) idx.addFile(rec.file); else idx.add(rec); }
    return idx;
  }

  /** `load`, streaming: the file is never decompressed whole (a server's indexes can be large). */
  static async loadStream(file) {
    const idx = new FingerprintIndex();
    if (!fs.existsSync(file)) return idx;
    let input = fs.createReadStream(file);
    if (file.endsWith('.gz')) input = input.pipe(zlib.createGunzip());
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!line) continue;
      try { const rec = JSON.parse(line); if (rec.file) idx.addFile(rec.file); else idx.add(rec); } catch { /* a damaged line */ }
    }
    return idx;
  }

  save(file) {
    const text = this.toJSONL();
    fs.writeFileSync(file, file.endsWith('.gz') ? zlib.gzipSync(text) : text);
  }
}

/** An index entry for `code` (the unit as shipped) and `readable` (what to propose for it). */
export function makeEntry(code, readable, { origin = 'library', ref = null, fp = null, pos = null } = {}) {
  const f = fp || fingerprint(code);
  if (!f) return null;
  const packed = packPos(pos);
  return { fp: f, code: readable, origin, ...(ref ? { ref } : {}), ...(packed ? { pos: packed } : {}) };
}

/** The key of a library file: `package@version/path`. */
export function fileKey(pkg, version, file) { return `${pkg}@${version ?? ''}/${file}`; }
function parseFileKey(key) {
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0);
  const slash = key.indexOf('/', at);
  return { package: key.slice(0, at), version: key.slice(at + 1, slash), path: key.slice(slash + 1) };
}

// ---------------------------------------------------------------------------------------------
// Resolvers: where candidates come from. Each has `name`, `origin`, `lookup(fps) -> candidates[][]`
// and, if it takes new entries, `publish(entries)`.

const loaded = new Map(); // file -> {mtime, index}
async function localIndex(file) {
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* missing: empty */ }
  const hit = loaded.get(file);
  if (hit && hit.mtime === mtime) return hit.index;
  // One load per file at a time, streamed; concurrent callers share it.
  const index = FingerprintIndex.loadStream(file);
  loaded.set(file, { mtime, index });
  try { return await index; } catch (error) { loaded.delete(file); throw error; }
}

/** A resolver over a JSONL index file (read fresh when it changes); `publish` appends to it. */
export function fileResolver(file, { publish = false, origin = null } = {}) {
  return {
    name: `file:${file}`,
    kind: 'index',
    async lookup(fps) { const idx = await localIndex(file); return fps.map((fp) => (fp ? idx.lookup(fp) : [])); },
    async files(keys) { const idx = await localIndex(file); return Object.fromEntries(keys.filter((k) => idx.files.has(k)).map((k) => [k, idx.file(k)])); },
    ...(publish ? {
      async publish(entries) {
        const fresh = entries.filter(Boolean).map((e) => (origin ? { ...e, origin } : e));
        if (!fresh.length) return 0;
        const text = fresh.map((e) => JSON.stringify(e)).join('\n') + '\n';
        if (file.endsWith('.gz')) {
          const idx = await localIndex(file);
          for (const e of fresh) idx.add(e);
          idx.save(file);
        } else fs.appendFileSync(file, text);
        return fresh.length;
      },
    } : {}),
  };
}

/** A resolver over an in-memory index. */
export function memoryResolver(index, name = 'memory') {
  return { name, kind: 'index', async lookup(fps) { return fps.map((fp) => (fp ? index.lookup(fp) : [])); },
    async files(keys) { return Object.fromEntries(keys.filter((k) => index.files.has(k)).map((k) => [k, index.file(k)])); },
    async publish(entries) { let n = 0; for (const e of entries) if (index.add(e)) n++; return n; } };
}

/**
 * A remote index service: `POST {url}/v1/index/lookup {fingerprints, namespaces?}` ->
 * `{results: [[{code, origin, ref, level, score, pos}]]}`; `POST {url}/v1/index/files {keys,
 * namespaces?}` -> `{files: {key: source}}` (library files, by `package@version/path`);
 * `POST {url}/v1/index/publish {entries, namespace?}`. Only fingerprints and file keys are sent,
 * never code.
 */
export function remoteResolver(url, { apiKey = null, namespaces = null, namespace = null, publish = false, timeoutMs = 20000, fetch: send = globalThis.fetch } = {}) {
  const base = String(url).replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const post = async (path, body) => {
    const res = await send(base + path, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`index ${path}: HTTP ${res.status}`);
    return res.json();
  };
  return {
    name: `remote:${base}`,
    kind: 'index',
    async lookup(fps) {
      const out = await post('/v1/index/lookup', { fingerprints: fps, ...(namespaces ? { namespaces } : {}) });
      return fps.map((_, i) => (out.results?.[i] || []).map((c) => ({ entry: { code: c.code, origin: c.origin, ref: c.ref, pos: c.pos, fp: null }, level: c.level, score: c.score, alsoAt: c.also_at || [] })));
    },
    async files(keys) {
      if (!keys.length) return {};
      const out = await post('/v1/index/files', { keys, ...(namespaces ? { namespaces } : {}) });
      return out.files && typeof out.files === 'object' ? out.files : {};
    },
    ...(publish ? { async publish(entries) { const out = await post('/v1/index/publish', { entries, ...(namespace ? { namespace } : {}) }); return out.added ?? 0; } } : {}),
  };
}

/**
 * A resolver from a spec: a path (`.jsonl`, `.jsonl.gz`), an `http(s)` URL, or
 * `{kind: 'file'|'remote', path|url, publish?, apiKey?, namespaces?, namespace?, origin?}`.
 */
export function createResolver(spec) {
  if (spec instanceof FingerprintIndex) return memoryResolver(spec);
  if (spec && typeof spec.lookup === 'function') return spec;
  if (typeof spec === 'string') return /^https?:\/\//.test(spec) ? remoteResolver(spec) : fileResolver(spec);
  if (spec?.kind === 'remote' || spec?.url) {
    return remoteResolver(spec.url, { ...spec, apiKey: spec.apiKey ?? spec.api_key ?? process.env.SOURCEMEDIC_INDEX_API_KEY ?? null });
  }
  if (spec?.kind === 'file' || spec?.path) return fileResolver(spec.path, spec);
  throw new TypeError('Unknown index resolver');
}

/** Candidates as a hosted index returns them (`remoteResolver` reads this), best first, one per code. */
export function wireCandidates(cands, { limit = 4 } = {}) {
  const seen = new Set();
  const out = [];
  for (const c of [...cands].sort((a, b) => b.score - a.score)) {
    if (seen.has(c.entry.code)) continue;
    seen.add(c.entry.code);
    out.push({ code: c.entry.code, origin: c.entry.origin, ref: c.entry.ref ?? null, level: c.level, score: Number(c.score.toFixed(4)),
      also_at: (c.alsoAt || []).slice(0, 4), ...(c.entry.pos ? { pos: c.entry.pos } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Library files from hosted index files (namespaces): the server side of `remoteResolver.files`. */
export async function serveFiles(files, keys) {
  const out = {};
  const want = (keys || []).map(String).slice(0, 256);
  for (const file of files) Object.assign(out, await fileResolver(file).files(want.filter((k) => !(k in out))));
  return out;
}

/** Lookup in hosted index files (namespaces): the server side of `remoteResolver`. */
export async function serveLookup(files, fingerprints, { limit = 4 } = {}) {
  const fps = (fingerprints || []).map((fp) => (fp?.v === FINGERPRINT_VERSION && typeof fp.mh === 'string' ? fp : null));
  const all = fps.map(() => []);
  for (const file of files) {
    const got = await fileResolver(file).lookup(fps);
    got.forEach((cands, i) => all[i].push(...cands));
  }
  return all.map((cands) => wireCandidates(cands, { limit }));
}

// ---------------------------------------------------------------------------------------------
// Units of a file, and where they came from in the shipped bytes.

/** The units of `code`, cut as the pipeline cuts them: `[{id, name, start, end, code}]`. */
export function cutUnits(code, { file = 'unit.js' } = {}) {
  let ast;
  try { ast = parse(code, { sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx', 'typescript'] }); } catch { return []; }
  return discoverUnits(ast).units.map((u) => ({ id: `${file}::${u.name}@${u.node.start}`, name: u.name, start: u.node.start, end: u.node.end,
    code: code.slice(u.node.start, u.node.end) }));
}

/** Shipped spans of units cut from a transformed version of `shipped` (lifting moves offsets). */
export function shippedSpans(transformed, shipped, spans) {
  if (transformed === shipped) { for (const sp of spans) Object.assign(sp, { shipped_start: sp.start, shipped_end: sp.end }); return spans; }
  const lt = lexJs(transformed);
  const st = lexJs(shipped);
  if (!lt || !st) return spans;
  const pairs = alignTokens(lt, st);
  const lowerBound = (offset) => {
    let lo = 0, hi = pairs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (lt[pairs[mid][0]].start < offset) lo = mid + 1; else hi = mid; }
    return lo;
  };
  for (const sp of spans) {
    const a = lowerBound(sp.start);
    const b = lowerBound(sp.end) - 1;
    if (a > b || lt[pairs[b][0]].end > sp.end) continue;
    const first = st[pairs[a][1]];
    const last = st[pairs[b][1]];
    if (last.end > first.start) Object.assign(sp, { shipped_start: first.start, shipped_end: last.end });
  }
  return spans;
}

const lineStarts = (text) => { const s = [0]; for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) s.push(i + 1); return s; };
const positionOf = (starts, offset) => {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return { line: lo + 1, column: offset - starts[lo] };
};

/**
 * Readable code for spans of a shipped file, through its source map: the outermost declaration,
 * statement or function of the mapped source that starts where a span's first token maps and
 * contains where its last token maps. `{start, end}` in shipped offsets -> `{code, source, line}`.
 */
export function mappedSource(shipped, sourceMap, spans) {
  const map = typeof sourceMap === 'string' ? JSON.parse(sourceMap) : sourceMap;
  const out = new Map();
  if (!map || !Array.isArray(map.sourcesContent)) return out;
  const trace = new TraceMap(map);
  const starts = lineStarts(shipped);
  const tokens = lexJs(shipped) || [];
  const tokenAt = (offset) => { let lo = 0, hi = tokens.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (tokens[mid].start < offset) lo = mid + 1; else hi = mid; } return lo; };
  const sources = new Map();
  const sourceFor = (name) => {
    if (sources.has(name)) return sources.get(name);
    let i = (map.sources || []).indexOf(name);
    if (i < 0) i = trace.resolvedSources.indexOf(name);
    const text = i >= 0 ? map.sourcesContent[i] : null;
    let entry = null;
    if (typeof text === 'string') {
      for (const sourceType of ['module', 'script']) {
        try {
          const ast = parse(text, { sourceType, errorRecovery: true, allowReturnOutsideFunction: true, plugins: ['jsx', 'typescript'] });
          const byStart = new Map();
          traverse(ast, {
            enter(path) {
              const n = path.node;
              if (path.isProgram() || !(path.isStatement() || path.isFunction() || path.isClass() || path.isObjectProperty() || path.isObjectMethod() || path.isVariableDeclarator())) return;
              if (path.isBlockStatement() && !path.parentPath.isProgram()) return;
              const prev = byStart.get(n.start);
              if (!prev || n.end > prev.end) byStart.set(n.start, n);
            },
          });
          entry = { text, starts: lineStarts(text), byStart };
          break;
        } catch { /* next */ }
      }
    }
    sources.set(name, entry);
    return entry;
  };
  for (const sp of spans) {
    const a = tokenAt(sp.start);
    let b = tokenAt(sp.end) - 1;
    while (b >= a && tokens[b].end > sp.end) b--;
    if (b < a) continue;
    const from = originalPositionFor(trace, positionOf(starts, tokens[a].start));
    const to = originalPositionFor(trace, positionOf(starts, tokens[b].start));
    if (from.source === null || to.source !== from.source) continue;
    const src = sourceFor(from.source);
    if (!src) continue;
    const s = src.starts[from.line - 1] + from.column;
    const e = src.starts[to.line - 1] + to.column;
    const node = src.byStart.get(s);
    if (!node || e < node.start || e >= node.end) continue;
    out.set(sp, { code: src.text.slice(node.start, node.end), source: from.source, line: from.line });
  }
  return out;
}

/**
 * A resolver for a previous build of the same asset (`{code, source_map}`): its units, lifted as
 * the pipeline lifts the new build (`lifted`, or `transform(code)`), each paired with what the map
 * points at.
 */
export function priorResolver({ code, source_map: sourceMap }, { lifted: liftedCode = null, transform = (c) => c } = {}) {
  const index = new FingerprintIndex();
  try {
    const lifted = liftedCode ?? transform(code);
    const spans = shippedSpans(lifted, code, cutUnits(lifted));
    const shipped = spans.filter((sp) => Number.isInteger(sp.shipped_start)).map((sp) => ({ sp, start: sp.shipped_start, end: sp.shipped_end }));
    const found = mappedSource(code, sourceMap, shipped);
    for (const s of shipped) {
      const hit = found.get(s);
      if (hit) index.add(makeEntry(s.sp.code, hit.code, { origin: 'prior', ref: { file: hit.source, line: hit.line } }));
    }
  } catch { /* a prior that cannot be read offers nothing */ }
  return { ...memoryResolver(index, 'prior'), units: index.size };
}

// ---------------------------------------------------------------------------------------------
// Matching.

/**
 * Candidates for each unit from every resolver, settled bottom-up.
 * `units`: `[{id, code, neighbors?: [id]}]` in bundle order (units next to each other in the bundle
 * are neighbours too). Returns `{matches: {id: [{code, origin, ref, level, score, resolver}]},
 * anchors: {id: ref}, stats}`: up to three candidates per unit, best first; `anchors` are the units
 * whose best candidate matched by hash and agrees with its neighbourhood, for module cutting.
 */
export async function matchUnits(units, resolvers, { window = 3, limit = 3 } = {}) {
  const fps = units.map((u) => { try { return fingerprint(u.code); } catch { return null; } });
  const lists = units.map(() => []);
  const stats = { units: units.length, fingerprinted: fps.filter(Boolean).length, resolvers: {} };
  for (const r of resolvers.map(createResolver)) {
    let got;
    try { got = await r.lookup(fps); } catch (error) { stats.resolvers[r.name] = { error: String(error.message || error) }; continue; }
    let n = 0;
    got.forEach((cands, i) => { for (const c of cands || []) { lists[i].push({ ...c, resolver: r.name }); n++; } });
    stats.resolvers[r.name] = { candidates: n };
  }
  const index = new Map(units.map((u, i) => [u.id, i]));
  const neighbors = units.map((u, i) => {
    const out = new Set();
    for (let d = 1; d <= window; d++) { if (i - d >= 0) out.add(i - d); if (i + d < units.length) out.add(i + d); }
    for (const n of u.neighbors || []) if (index.has(n)) out.add(index.get(n));
    out.delete(i);
    return [...out];
  });
  const fileOf = (c) => (c.entry.ref?.package ? `${c.entry.ref.package}@${c.entry.ref.version ?? ''}/${c.entry.ref.file ?? ''}` : c.entry.ref?.file ?? null);
  const pkgOf = (c) => c.entry.ref?.package ?? null;
  // Propagate: a candidate whose file (package) the neighbours' best candidates share gains.
  let best = lists.map((l) => l.slice().sort((a, b) => b.score - a.score)[0] || null);
  const support = lists.map(() => new Map());
  for (let round = 0; round < 3; round++) {
    const next = lists.map((list, i) => {
      if (!list.length) return null;
      const files = new Map(); const pkgs = new Map();
      for (const j of neighbors[i]) {
        const b = best[j];
        if (!b) continue;
        const f = fileOf(b); const p = pkgOf(b);
        if (f) files.set(f, (files.get(f) || 0) + 1);
        if (p) pkgs.set(p, (pkgs.get(p) || 0) + 1);
      }
      let top = null; let topScore = -1;
      for (const c of list) {
        const refs = [c.entry.ref, ...(c.alsoAt || [])].filter(Boolean);
        const f = Math.max(0, ...refs.map((r) => files.get(r.package ? `${r.package}@${r.version ?? ''}/${r.file ?? ''}` : r.file) || 0));
        const p = Math.max(0, ...refs.map((r) => pkgs.get(r.package) || 0));
        const s = c.score + 0.04 * Math.min(f, 4) + 0.015 * Math.min(p, 4);
        support[i].set(c, s);
        if (s > topScore) { top = c; topScore = s; }
      }
      return top;
    });
    if (next.every((c, i) => c === best[i])) break;
    best = next;
  }
  const matches = {};
  const anchors = {};
  const levels = {};
  units.forEach((u, i) => {
    if (!lists[i].length) return;
    const ordered = lists[i].slice().sort((a, b) => (support[i].get(b) ?? b.score) - (support[i].get(a) ?? a.score));
    const seen = new Set();
    const picked = [];
    for (const c of ordered) {
      if (seen.has(c.entry.code)) continue;
      seen.add(c.entry.code);
      picked.push({ code: c.entry.code, origin: c.entry.origin || 'library', ref: c.entry.ref ?? null, level: c.level,
        score: Number((support[i].get(c) ?? c.score).toFixed(4)), resolver: c.resolver, ...(c.entry.pos ? { pos: c.entry.pos } : {}),
        neighbors_agree: (support[i].get(c) ?? c.score) > c.score });
      if (picked.length >= limit) break;
    }
    matches[u.id] = picked;
    levels[picked[0].level] = (levels[picked[0].level] || 0) + 1;
    const top = picked[0];
    // Library anchors cut modules: hash matches, and similar matches the neighbourhood agrees with.
    if (top.ref && top.origin === 'library' && (['exact', 'alpha', 'canon'].includes(top.level) || (top.neighbors_agree && top.score >= 0.6))) anchors[u.id] = top.ref;
  });
  stats.matched = Object.keys(matches).length;
  stats.levels = levels;
  // The version of each package the unit matches agree on most (anchors' votes).
  const versions = {};
  for (const ref of Object.values(anchors)) {
    if (!ref.package) continue;
    const v = (versions[ref.package] ||= {});
    v[ref.version ?? ''] = (v[ref.version ?? ''] || 0) + 1;
  }
  stats.packages = Object.fromEntries(Object.entries(versions).map(([p, v]) => [p, Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]]));
  return { matches, anchors, stats, fingerprints: Object.fromEntries(units.map((u, i) => [u.id, fps[i]])) };
}

// ---------------------------------------------------------------------------------------------
// Name transfer between two versions of a program (the deploy-to-deploy case without a map).

// Scopes in traversal order, keyed `s<n>` as callers' binding tables are (`s3:a`).
function scopesOf(ast) {
  const ids = new Map();
  const list = [];
  traverse(ast, { enter(path) { if (path.scope && !ids.has(path.scope)) { ids.set(path.scope, `s${ids.size}`); list.push(path.scope); } } });
  return { ids, list };
}

/**
 * Carry binding names from `v1Code` to `v2Code`. `v1Bindings`: `{"s<scope>:<name>": readable}`;
 * returns `{ok, pinned_bindings: {"s<scope>:<name>": readable}, match_stats}` for v2. Function,
 * class and program scopes are fingerprinted; pairs are settled top-down from exact program-level
 * matches and bottom-up from hash-equal leaves, then by similarity constrained to matched parents;
 * within a matched pair, bindings are paired by where their occurrences align token by token.
 */
export function transferBindingNames(v1Code, v1Bindings = {}, v2Code = '', { minSimilarity = 0.6 } = {}) {
  const p1 = parseUnit(v1Code);
  const p2 = parseUnit(v2Code);
  if (!p1 || !p2) return { ok: false, error: 'parse_error', pinned_bindings: {}, match_stats: {} };
  const s1 = scopesOf(p1.ast);
  const s2 = scopesOf(p2.ast);
  const summarize = (s, text) => s.list.map((scope) => {
    const node = scope.path.node;
    const code = text.slice(node.start, node.end);
    const fp = scope.path.isProgram() ? null : (() => { try { return fingerprint(t.isObjectMethod(node) ? `({${code}})` : t.isClassMethod(node) || t.isClassPrivateMethod(node) ? `(class{${code}})` : code); } catch { return null; } })();
    return { scope, node, fp, parent: scope.parent ? s.ids.get(scope.parent) : null, id: s.ids.get(scope), code };
  }).filter((x) => x.scope.path.isProgram() || x.scope.path.isFunction() || x.scope.path.isClass());
  const a = summarize(s1, p1.text);
  const b = summarize(s2, p2.text);
  const pairs = new Map(); // v2 id -> v1 summary
  const used = new Set();
  const pair = (x, y, kind) => { pairs.set(y.id, { x, kind }); used.add(x.id); };
  // Programs pair with each other.
  if (a[0] && b[0]) pair(a[0], b[0], 'program');
  // Hash-equal scopes, unique on both sides first.
  for (const level of ['exact', 'alpha', 'canon']) {
    const byHash = new Map();
    for (const x of a) if (x.fp && !used.has(x.id)) { const k = x.fp[level]; byHash.set(k, [...(byHash.get(k) || []), x]); }
    const counts = new Map();
    for (const y of b) if (y.fp && !pairs.has(y.id)) counts.set(y.fp[level], (counts.get(y.fp[level]) || 0) + 1);
    for (const y of b) {
      if (!y.fp || pairs.has(y.id)) continue;
      const xs = (byHash.get(y.fp[level]) || []).filter((x) => !used.has(x.id));
      if (!xs.length) continue;
      // Several identical scopes: prefer the one whose parent is paired with this one's parent.
      const x = xs.find((c) => pairs.get(y.parent)?.x.id === c.parent) || (xs.length === 1 && counts.get(y.fp[level]) === 1 ? xs[0] : null);
      if (x) pair(x, y, level);
    }
  }
  // Similar scopes, inside paired parents first, then anywhere.
  for (const scoped of [true, false]) {
    const cands = [];
    for (const y of b) {
      if (!y.fp || pairs.has(y.id)) continue;
      for (const x of a) {
        if (!x.fp || used.has(x.id) || x.node.type !== y.node.type) continue;
        if (scoped && pairs.get(y.parent)?.x.id !== x.parent) continue;
        const sim = similarity(x.fp, y.fp);
        if (sim >= (scoped ? minSimilarity - 0.1 : minSimilarity)) cands.push({ x, y, sim });
      }
    }
    cands.sort((u, v) => v.sim - u.sim);
    for (const c of cands) if (!pairs.has(c.y.id) && !used.has(c.x.id)) pair(c.x, c.y, 'fuzzy');
  }
  // Bindings: own bindings of paired scopes, paired by aligned occurrences.
  const pinned = {};
  const occurrences = (scope, text, base) => {
    const out = new Map();
    for (const [name, binding] of Object.entries(scope.bindings)) {
      for (const p of [binding.path.isIdentifier() ? binding.path : null, ...binding.referencePaths, ...binding.constantViolations]) {
        const id = p?.node?.type === 'Identifier' ? p.node : binding.identifier;
        if (id?.start == null) continue;
        out.set(id.start - base, name);
      }
      if (binding.identifier?.start != null) out.set(binding.identifier.start - base, name);
    }
    return out;
  };
  // Declaration names first, keyed in the parent scope: a paired function or class names itself.
  const declName = (s) => (s.node.id?.name) || (t.isVariableDeclarator(s.scope.path.parent) && t.isIdentifier(s.scope.path.parent.id) ? s.scope.path.parent.id.name : null);
  const declared = new Set(); // v2 keys settled by a declaration pair
  for (const y of b) {
    const hit = pairs.get(y.id);
    if (!hit || !hit.x.parent || !y.parent) continue;
    const d1 = declName(hit.x); const d2 = declName(y);
    if (!d1 || !d2) continue;
    declared.add(`${y.parent}:${d2}`);
    const sem = v1Bindings[`${hit.x.parent}:${d1}`];
    if (sem && !pinned[`${y.parent}:${d2}`]) pinned[`${y.parent}:${d2}`] = sem;
  }
  const declaredIn1 = new Set();
  for (const y of b) { const hit = pairs.get(y.id); const d1 = hit && declName(hit.x); if (d1 && hit.x.parent) declaredIn1.add(`${hit.x.parent}:${d1}`); }
  // Methods lex only inside a class body or object literal.
  const tokensOf = (sc) => {
    const [pre, n] = t.isObjectMethod(sc.node) ? ['({', 2] : t.isClassMethod(sc.node) || t.isClassPrivateMethod(sc.node) ? ['(class{', 3] : ['', 0];
    if (!n) {
      // An anonymous function expression is no statement: lex it parenthesized.
      const direct = lexJs(sc.code);
      if (direct) return direct;
      return (lexJs(`(${sc.code})`) || []).slice(1, -1).map((tok) => ({ ...tok, start: tok.start - 1, end: tok.end - 1 }));
    }
    return (lexJs(`${pre}${sc.code}})`) || []).slice(n, -2).map((tok) => ({ ...tok, start: tok.start - pre.length, end: tok.end - pre.length }));
  };
  // Then every other binding of a paired scope, by where its occurrences align token by token.
  for (const y of b) {
    const hit = pairs.get(y.id);
    if (!hit) continue;
    const { x } = hit;
    const ox = occurrences(x.scope, p1.text, x.node.start);
    const oy = occurrences(y.scope, p2.text, y.node.start);
    if (!ox.size || !oy.size) continue;
    // Binding occurrences align as wildcards: a parameter `owner` must not anchor on `.owner`.
    const mask = (toks, occ) => toks.map((tok) => (tok.kind === 'id' && occ.has(tok.start) ? { ...tok, value: '_' } : tok));
    const tx = mask(tokensOf(x), ox); const ty = mask(tokensOf(y), oy);
    const votes = new Map();
    for (const [i, j] of alignTokens(ty, tx)) {
      const ny = oy.get(ty[i].start); const nx = ox.get(tx[j].start);
      if (!ny || !nx || declared.has(`${y.id}:${ny}`) || declaredIn1.has(`${x.id}:${nx}`)) continue;
      const k = `${ny}\u0000${nx}`;
      votes.set(k, (votes.get(k) || 0) + 1);
    }
    const taken1 = new Set(); const taken2 = new Set();
    for (const [k] of [...votes].sort((u, v) => v[1] - u[1])) {
      const [ny, nx] = k.split('\u0000');
      if (taken1.has(nx) || taken2.has(ny)) continue;
      taken1.add(nx); taken2.add(ny);
      const sem = v1Bindings[`${x.id}:${nx}`];
      if (sem && !pinned[`${y.id}:${ny}`]) pinned[`${y.id}:${ny}`] = sem;
    }
  }
  const kinds = [...pairs.values()].map((p) => p.kind);
  return {
    ok: true,
    pinned_bindings: pinned,
    match_stats: {
      v1_scopes: a.length, v2_scopes: b.length,
      exact_matches: kinds.filter((k) => k === 'exact' || k === 'alpha' || k === 'canon').length,
      fuzzy_matches: kinds.filter((k) => k === 'fuzzy').length,
      pinned_count: Object.keys(pinned).length,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Bottom-up: functions inside a unit, and names adopted from known code.

const unitOffset = (parsed, code) => (parsed.text === code ? 0 : parsed.text.startsWith('var ') ? 4 : 1);
const methodText = (node, code) => (t.isObjectMethod(node) ? `({${code}})` : t.isClassMethod(node) || t.isClassPrivateMethod(node) ? `(class{${code}})` : code);

/**
 * Functions nested in a unit, outermost first, worth matching on their own (a site's wrapper
 * around unchanged library helpers): `[{start, end, code, lookup}]`, offsets into `code`;
 * `lookup` is the text to fingerprint (methods wrapped so they parse).
 */
export function nestedFunctions(code, { minLength = 40 } = {}) {
  const parsed = parseUnit(code);
  if (!parsed) return [];
  const off = unitOffset(parsed, code);
  const out = [];
  traverse(parsed.ast, {
    Function(path) {
      const n = path.node;
      const start = n.start - off; const end = n.end - off;
      if (start <= 0 && end >= code.length - 1) return; // the unit itself
      if (end - start < minLength) return;
      const text = code.slice(start, end);
      out.push({ start, end, code: text, lookup: methodText(n, text) });
    },
  });
  return out;
}

// Identifier edits renaming the bindings `renames` (Map binding -> name) in `ast` (offset `off`
// from the text the offsets refer to). Shorthand properties keep their key.
function renameEdits(ast, renames, off) {
  const edits = [];
  traverse(ast, {
    Identifier(path) {
      if (!(path.isBindingIdentifier() || path.isReferencedIdentifier())) return;
      const b = bindingOfIdentifier(path);
      const to = b && renames.get(b);
      if (!to || path.node.start == null) return;
      const parent = path.parent;
      const shorthand = (t.isObjectProperty(parent) && parent.shorthand && parent.value === path.node) ||
        (t.isObjectProperty(path.parentPath.parent) && path.parentPath.parent.shorthand && t.isAssignmentPattern(parent) && parent.left === path.node);
      edits.push({ start: path.node.start - off, end: path.node.end - off, text: shorthand ? `${path.node.name}: ${to}` : to });
    },
  });
  return edits;
}

const applyTextEdits = (code, edits) => {
  let out = code;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
};

/**
 * Names from known code, adopted onto `target`: scopes of `candidate` are paired with scopes of
 * `target` (or of its slice `[start, end)`, a nested function), and each paired binding takes the
 * candidate's name. Only renames, checked to keep the target alpha-equivalent; the caller still
 * verifies. Returns `{code, renamed, bindings}` or `null`.
 */
export function adoptNames(target, candidate, { start = 0, end = target.length } = {}) {
  const whole = start === 0 && end >= target.length;
  const piece = target.slice(start, end);
  const pc = parseUnit(piece);
  const cc = parseUnit(candidate);
  if (!pc || !cc) return null;
  const v1 = {};
  const cs = scopesOf(cc.ast);
  for (const scope of cs.list) for (const name of Object.keys(scope.bindings)) v1[`${cs.ids.get(scope)}:${name}`] = name;
  const pinned = transferBindingNames(cc.text, v1, pc.text).pinned_bindings || {};
  const ps = scopesOf(pc.ast);
  const renames = new Map();
  const taken = new Map(); // scope -> names given there
  let bindings = 0;
  for (const scope of ps.list) {
    // A nested function's own name and free names belong to the enclosing unit.
    if (!whole && scope.path.isProgram()) continue;
    bindings += Object.keys(scope.bindings).length;
  }
  for (const [key, to] of Object.entries(pinned)) {
    const [sid, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    const scope = ps.list[Number(sid.slice(1))];
    if (!scope || (!whole && scope.path.isProgram()) || name === to || !/^[A-Za-z_$][\w$]*$/.test(to)) continue;
    const b = scope.bindings[name];
    if (!b) continue;
    const names = taken.get(scope) || new Set(Object.keys(scope.bindings));
    if (names.has(to) && to !== name) continue;
    names.add(to);
    taken.set(scope, names);
    renames.set(b, to);
  }
  if (!renames.size) return null;
  const off = unitOffset(pc, piece);
  const renamedPiece = applyTextEdits(piece, renameEdits(pc.ast, renames, off));
  const code = target.slice(0, start) + renamedPiece + target.slice(end);
  const before = fingerprint(target); const after = fingerprint(code);
  if (!before || !after || before.alpha !== after.alpha) return null;
  return { code, renamed: renames.size, bindings };
}
