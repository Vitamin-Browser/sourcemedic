/**
 * Source maps for shipped JavaScript assets.
 *
 * SourceMedic recovers readable code (renamed, normalized, deobfuscated, unbundled into modules).
 * This module relates that code back to the exact bytes that were shipped, by aligning the two
 * token streams, and emits:
 *
 *   - a *shipped map*: Source Map v3 whose generated file is the shipped asset and whose sources
 *     are the recovered files (with `sourcesContent` and recovered identifier `names`). Attach it
 *     to the deployed asset and browser devtools show the recovered code.
 *   - a *readable map*: the reverse, for one recovered file back to the shipped asset, for tools
 *     that run the recovered code and need positions in the original.
 *
 * Alignment only pairs tokens of the same kind and, apart from identifiers, the same value, so a
 * mapping never relates unlike tokens. Identifiers are paired by position because renaming changes
 * them; identifiers that keep their spelling on both sides (property names, globals) act as
 * anchors. Tokens that a transformation removed or replaced (decoded string-array calls,
 * `!0` -> `true`) stay unmapped. `validateShippedMap` checks any map against the shipped bytes.
 */

import zlib from 'node:zlib';
import { parse } from '@babel/parser';
import { GenMapping, addMapping, setSourceContent, toEncodedMap } from '@jridgewell/gen-mapping';
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping';

const IDENTIFIER_LABELS = new Set(['name', '#name', 'jsxName']);
const MAX_MYERS_COST = 4_000_000;
// Myers keeps a trace of (edits)^2 entries: past this many tokens (a few against tens of thousands,
// when a module's units lie far apart in the bundle) the table of `commonSubsequence` is far smaller.
const MAX_MYERS_TOKENS = 4_000;

/** Lex JavaScript into `{ kind, value, start, line, column }` tokens; null if it cannot be lexed. */
export function lexJs(code) {
  const text = String(code ?? '');
  let ast = null;
  // Without JSX first (`a < b > c` stays operators); lifted code may contain JSX; library
  // sources may be TypeScript.
  for (const plugins of [[], ['jsx'], ['typescript'], ['jsx', 'typescript']]) {
    for (const sourceType of ['unambiguous', 'script', 'module']) {
      try {
        ast = parse(text, {
          tokens: true, sourceType, errorRecovery: true, allowReturnOutsideFunction: true,
          allowAwaitOutsideFunction: true, allowImportExportEverywhere: true, plugins,
        });
        break;
      } catch { /* try the next source type */ }
    }
    if (ast) break;
  }
  if (!ast?.tokens) return null;
  const out = [];
  for (const token of ast.tokens) {
    if (token.type === 'CommentLine' || token.type === 'CommentBlock') continue;
    const label = typeof token.type === 'object' ? token.type.label : String(token.type);
    if (label === 'eof') continue;
    let kind;
    let value;
    if (IDENTIFIER_LABELS.has(label)) {
      kind = 'id';
      value = (label === '#name' ? '#' : '') + String(token.value);
    } else if (label === 'string') {
      kind = 'str'; value = String(token.value);
    } else if (label === 'num' || label === 'bigint' || label === 'decimal') {
      kind = 'num'; value = String(token.value);
    } else if (label === 'regexp') {
      kind = 'regexp'; value = `${token.value?.pattern}/${token.value?.flags}`;
    } else if (label.startsWith('...') || label === 'template' || label === '`' || label === '${') {
      kind = 'tpl'; value = text.slice(token.start, token.end);
    } else {
      kind = 'punct'; value = label;
    }
    out.push({ kind, value, start: token.start, end: token.end, line: token.loc.start.line, column: token.loc.start.column });
  }
  return out;
}

function identifierStats(tokens) {
  const counts = new Map();
  for (const t of tokens) if (t.kind === 'id') counts.set(t.value, (counts.get(t.value) || 0) + 1);
  return counts;
}

/**
 * Alignment keys:
 * - Member/property accesses (`.foo`, `?.foo`) get `P:foo` so a property name never falsely
 *   anchors to a renamed local/parameter of the same name (`const foo = ...`).
 * - Other identifiers spelled identically on both sides (length >= 3) get `I:name` for unique
 *   anchoring, while inside Myers gaps any `I` / `I:name` identifier matches any other `I` / `I:name`
 *   so renaming `n` -> `className` still aligns cleanly even when `className` exists elsewhere!
 */
function keysFor(tokens, otherIds, sameIdentifiers = false) {
  return tokens.map((t, idx) => {
    if (t.kind === 'id') {
      const prev = idx > 0 ? tokens[idx - 1] : null;
      const isProp = prev && prev.kind === 'punct' && (prev.value === '.' || prev.value === '?.');
      if (isProp) return `P:${t.value}`;
      if (sameIdentifiers) {
        let val = t.value;
        if (!otherIds.has(val)) {
          const m = /^(.+)_\d+$/.exec(val);
          if (m && otherIds.has(m[1])) val = m[1];
        }
        return `I:${val}`;
      }
      return t.value.length >= 3 && otherIds.has(t.value) ? `I:${t.value}` : 'I';
    }
    return `${t.kind}:${t.value}`;
  });
}

function sameAlignmentKey(a, b, sameIdentifiers = false) {
  if (sameIdentifiers) return a === b;
  return a === b || (a[0] === 'I' && b[0] === 'I') || (a[0] === 'P' && b[0] === 'P');
}

function longestIncreasing(pairs) {
  // pairs sorted by a; longest chain strictly increasing in b (patience sorting)
  const tails = [];
  const prev = new Array(pairs.length).fill(-1);
  const tailIdx = [];
  for (let i = 0; i < pairs.length; i++) {
    const b = pairs[i][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < b) lo = mid + 1; else hi = mid;
    }
    tails[lo] = b;
    tailIdx[lo] = i;
    prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const out = [];
  for (let i = tails.length ? tailIdx[tails.length - 1] : -1; i >= 0; i = prev[i]) out.push(pairs[i]);
  return out.reverse();
}

function uniqueAnchors(ka, a0, a1, kb, b0, b1) {
  const countA = new Map();
  const posA = new Map();
  for (let i = a0; i < a1; i++) {
    if (ka[i] === 'I') continue;
    countA.set(ka[i], (countA.get(ka[i]) || 0) + 1);
    posA.set(ka[i], i);
  }
  const countB = new Map();
  const posB = new Map();
  for (let j = b0; j < b1; j++) {
    if (kb[j] === 'I' || !countA.has(kb[j])) continue;
    countB.set(kb[j], (countB.get(kb[j]) || 0) + 1);
    posB.set(kb[j], j);
  }
  const pairs = [];
  for (const [key, n] of countB) if (n === 1 && countA.get(key) === 1) pairs.push([posA.get(key), posB.get(key)]);
  pairs.sort((x, y) => x[0] - y[0]);
  return longestIncreasing(pairs);
}

/** The longest common subsequence from its table: `n * m` cells of 2 bytes, whatever the difference. */
function commonSubsequence(ka, a0, n, kb, b0, m, out, sameIdentifiers = false) {
  const w = m + 1;
  const best = new Uint16Array((n + 1) * w); // of the suffixes from (i, j); at most min(n, m) <= 2000
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      best[i * w + j] = sameAlignmentKey(ka[a0 + i], kb[b0 + j], sameIdentifiers) ? best[(i + 1) * w + j + 1] + 1
        : Math.max(best[(i + 1) * w + j], best[i * w + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (sameAlignmentKey(ka[a0 + i], kb[b0 + j], sameIdentifiers)) out.push([a0 + i++, b0 + j++]);
    else if (best[(i + 1) * w + j] >= best[i * w + j + 1]) i++;
    else j++;
  }
}

function myers(ka, a0, a1, kb, b0, b1, out, sameIdentifiers = false) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n || !m) return;
  if (n * m > MAX_MYERS_COST) {
    // Too large to diff exactly: pair the common prefix and suffix only.
    let i = 0;
    while (i < n && i < m && sameAlignmentKey(ka[a0 + i], kb[b0 + i], sameIdentifiers)) { out.push([a0 + i, b0 + i]); i++; }
    let k = 0;
    while (k < n - i && k < m - i && sameAlignmentKey(ka[a1 - 1 - k], kb[b1 - 1 - k], sameIdentifiers)) { out.push([a1 - 1 - k, b1 - 1 - k]); k++; }
    return;
  }
  if (n + m > MAX_MYERS_TOKENS) { commonSubsequence(ka, a0, n, kb, b0, m, out, sameIdentifiers); return; }
  const max = n + m;
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && sameAlignmentKey(ka[a0 + x], kb[b0 + y], sameIdentifiers)) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  // Backtrack the edit path to collect the diagonal (matching) moves.
  let x = n;
  let y = m;
  const local = [];
  for (let d = found; d > 0; d--) {
    const vPrev = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && vPrev[offset + k - 1] < vPrev[offset + k + 1])) ? k + 1 : k - 1;
    const prevX = vPrev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { local.push([a0 + x - 1, b0 + y - 1]); x--; y--; }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { local.push([a0 + x - 1, b0 + y - 1]); x--; y--; }
  for (let i = local.length - 1; i >= 0; i--) out.push(local[i]);
}

function alignRange(ka, a0, a1, kb, b0, b1, out, depth, sameIdentifiers = false) {
  if (a0 >= a1 || b0 >= b1) return;
  const anchors = depth < 12 ? uniqueAnchors(ka, a0, a1, kb, b0, b1) : [];
  if (!anchors.length) {
    myers(ka, a0, a1, kb, b0, b1, out, sameIdentifiers);
    return;
  }
  let pa = a0;
  let pb = b0;
  for (const [i, j] of anchors) {
    alignRange(ka, pa, i, kb, pb, j, out, depth + 1, sameIdentifiers);
    out.push([i, j]);
    pa = i + 1;
    pb = j + 1;
  }
  alignRange(ka, pa, a1, kb, pb, b1, out, depth + 1, sameIdentifiers);
}

/**
 * Pair tokens of `recovered` with tokens of `shipped`. Returns `[recoveredIndex, shippedIndex]`
 * pairs in increasing order. The recovered code may cover only part of the shipped code (one
 * module of a bundle): unmatched shipped regions are simply skipped.
 */
export function alignTokens(recoveredTokens, shippedTokens, { sameIdentifiers = false } = {}) {
  const recIds = identifierStats(recoveredTokens);
  const shipIds = identifierStats(shippedTokens);
  const ka = keysFor(recoveredTokens, shipIds, sameIdentifiers);
  const kb = keysFor(shippedTokens, recIds, sameIdentifiers);
  const anchors = uniqueAnchors(ka, 0, ka.length, kb, 0, kb.length);
  const out = [];
  if (!anchors.length) {
    alignRange(ka, 0, ka.length, kb, 0, kb.length, out, 0, sameIdentifiers);
  } else {
    // Bound the unanchored head and tail so a module does not smear across the whole bundle.
    const [fa, fb] = anchors[0];
    const [la, lb] = anchors[anchors.length - 1];
    const headB = Math.max(0, fb - Math.ceil(fa * 1.5) - 64);
    const tailB = Math.min(kb.length, lb + 1 + Math.ceil((ka.length - la - 1) * 1.5) + 64);
    let pa = 0;
    let pb = headB;
    for (const [i, j] of anchors) {
      alignRange(ka, pa, i, kb, pb, j, out, 1, sameIdentifiers);
      out.push([i, j]);
      pa = i + 1;
      pb = j + 1;
    }
    alignRange(ka, pa, ka.length, kb, pb, tailB, out, 1, sameIdentifiers);
  }
  out.sort((x, y) => x[0] - y[0]);
  const kept = out.filter(([i, j]) => ka[i] === kb[j] || (!sameIdentifiers && recoveredTokens[i].kind === 'id' && shippedTokens[j].kind === 'id'));
  if (sameIdentifiers) return kept;
  // A renamed identifier is only trusted next to a matching non-identifier token on either side
  // (`function a(` / `function total(`); otherwise a decoded call such as `_0x12(0x1a)` could be
  // paired with an unrelated identifier.
  const pairOf = new Map(kept.map(([i, j]) => [i, j]));
  const anchoredAt = (i, j) => pairOf.get(i) === j && recoveredTokens[i].kind !== 'id' && ka[i] === kb[j];
  const arrowParenAnchored = (i, j) => (
    recoveredTokens[i - 1]?.value === '(' && recoveredTokens[i + 1]?.value === ')'
    && (anchoredAt(i - 2, j - 1) || anchoredAt(i + 2, j + 1))
  );
  return kept.filter(([i, j]) => (
    (ka[i] === kb[j] && ka[i] !== 'I')
    || anchoredAt(i - 1, j - 1)
    || anchoredAt(i + 1, j + 1)
    || arrowParenAnchored(i, j)
  ));
}

function compatible(a, b) {
  return a.kind === b.kind && (a.kind === 'id' || a.value === b.value);
}

/**
 * Token pairs implied by an exact map whose generated file is `fromTokens`' text and whose source
 * is `toTokens`' text. A pair needs a segment starting at the `from` token that points at the
 * start of a compatible `to` token.
 */
export function pairsFromMap(map, fromTokens, toTokens) {
  let trace;
  try {
    trace = new TraceMap(map);
  } catch {
    return [];
  }
  const decoded = decodedMappings(trace);
  const toIndex = new Map(toTokens.map((t, i) => [`${t.line}:${t.column}`, i]));
  const pairs = [];
  const byColumn = new Map(); // line -> Map(column -> its first segment with a source)
  fromTokens.forEach((t, i) => {
    const line = decoded[t.line - 1];
    if (!line) return;
    let columns = byColumn.get(line);
    if (!columns) {
      byColumn.set(line, (columns = new Map()));
      for (const s of line) if (s.length >= 4 && !columns.has(s[0])) columns.set(s[0], s);
    }
    const seg = columns.get(t.column);
    if (!seg) return;
    const j = toIndex.get(`${seg[2] + 1}:${seg[3]}`);
    if (j !== undefined && compatible(t, toTokens[j])) pairs.push([i, j]);
  });
  return pairs;
}

/**
 * Pair a recovered file's tokens with the shipped asset's tokens. With an exact `map` (generated:
 * the recovered code) whose `sourcesContent` is the shipped code, the map decides. When the map
 * ends at an intermediate text (deobfuscated or unbundled code), it is composed with an alignment
 * of that intermediate to the shipped code. Without a map the recovered code is aligned directly.
 */
export function pairWithShipped(recTokens, shipTokens, shipped, map, chainTarget = null, { sameIdentifiers = false } = {}) {
  const content = map?.sourcesContent?.length === 1 ? map.sourcesContent[0] : null;
  if (content != null) {
    if (content === shipped) {
      // Exact pairs first; tokens the map leaves out are filled by alignment between them.
      return { pairs: mergeMonotone(pairsFromMap(map, recTokens, shipTokens), alignTokens(recTokens, shipTokens, { sameIdentifiers })), method: 'exact' };
    }
    const midTokens = lexJs(content);
    if (midTokens) {
      const toMid = new Map(pairsFromMap(map, recTokens, midTokens));
      let midToShip;
      if (chainTarget && content === chainTarget.code) {
        midToShip = chainTarget.toShip;
      } else if (chainTarget) {
        const cached = chainTarget.cache.get(content);
        if (cached) {
          midToShip = cached;
        } else {
          const m2c = alignTokens(midTokens, chainTarget.tokens);
          const composed = new Map();
          for (const [mi, ci] of m2c) {
            const si = chainTarget.toShip.get(ci);
            if (si !== undefined && compatible(midTokens[mi], shipTokens[si])) composed.set(mi, si);
          }
          // Fill any mid tokens not covered by the chain via direct alignment to shipped.
          for (const [mi, si] of mergeMonotone([...composed.entries()], alignTokens(midTokens, shipTokens))) {
            if (!composed.has(mi)) composed.set(mi, si);
          }
          chainTarget.cache.set(content, composed);
          midToShip = composed;
        }
      } else {
        midToShip = new Map(alignTokens(midTokens, shipTokens));
      }
      const pairs = [];
      for (const [ri, mi] of toMid) {
        const si = midToShip.get(mi);
        if (si !== undefined && compatible(recTokens[ri], shipTokens[si])) pairs.push([ri, si]);
      }
      // Tokens the exact map leaves out are aligned directly, without crossing composed pairs.
      const direct = alignTokens(recTokens, shipTokens);
      return { pairs: mergeMonotone(pairs, direct), method: 'composed' };
    }
  }
  if (chainTarget) {
    const r2c = alignTokens(recTokens, chainTarget.tokens);
    const pairs = [];
    for (const [ri, ci] of r2c) {
      const si = chainTarget.toShip.get(ci);
      if (si !== undefined && compatible(recTokens[ri], shipTokens[si])) pairs.push([ri, si]);
    }
    return { pairs: mergeMonotone(pairs, alignTokens(recTokens, shipTokens)), method: 'composed' };
  }
  return { pairs: alignTokens(recTokens, shipTokens, { sameIdentifiers }), method: 'aligned' };
}

function buildChainTarget(shipTokens, shipped, chain = []) {
  const hops = (Array.isArray(chain) ? chain : []).filter((h) => h && typeof h.code === 'string' && h.code);
  if (!hops.length) return null;
  const last = hops[hops.length - 1];
  let curTokens = lexJs(last.code);
  if (!curTokens?.length) return null;
  let toShip = new Map(pairWithShipped(curTokens, shipTokens, shipped, last.map || null, null, { sameIdentifiers: Boolean(last.sameIdentifiers) }).pairs);
  for (let h = hops.length - 2; h >= 0; h--) {
    const prevTokens = lexJs(hops[h].code);
    if (!prevTokens?.length) return null;
    const prevToCur = hops[h].map
      ? pairWithShipped(prevTokens, curTokens, hops[h + 1].code, hops[h].map, null, { sameIdentifiers: Boolean(hops[h].sameIdentifiers) }).pairs
      : alignTokens(prevTokens, curTokens, { sameIdentifiers: Boolean(hops[h].sameIdentifiers) });
    const next = new Map();
    for (const [pi, ci] of prevToCur) {
      const si = toShip.get(ci);
      if (si !== undefined && compatible(prevTokens[pi], shipTokens[si])) next.set(pi, si);
    }
    // Fill gaps directly against shipped without crossing composed anchors.
    for (const [pi, si] of mergeMonotone([...next.entries()], alignTokens(prevTokens, shipTokens))) {
      if (!next.has(pi)) next.set(pi, si);
    }
    curTokens = prevTokens;
    toShip = next;
  }
  return { tokens: curTokens, code: hops[0].code, toShip, cache: new Map() };
}

function mergeMonotone(primary, extra) {
  const byRec = new Map(primary);
  const usedShip = new Set(primary.map(([, j]) => j));
  // Exact maps may reorder code; only their monotone skeleton bounds where alignment may fill.
  const sorted = longestIncreasing([...primary].sort((x, y) => x[0] - y[0]));
  const recKeys = sorted.map(([i]) => i);
  const out = [...primary];
  for (const [i, j] of extra) {
    if (byRec.has(i) || usedShip.has(j)) continue;
    // Keep order consistent with the neighbouring primary pairs.
    let lo = 0;
    let hi = recKeys.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (recKeys[mid] < i) lo = mid + 1; else hi = mid; }
    const before = lo > 0 ? sorted[lo - 1][1] : -1;
    const after = lo < sorted.length ? sorted[lo][1] : Infinity;
    if (j > before && j < after) { out.push([i, j]); usedShip.add(j); }
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/**
 * Build the map for a shipped asset from one or more recovered files.
 * `modules`: [{ path, code, map? }], where `map` is an optional exact map from the recovered code
 * to the shipped code or to an intermediate text. Returns `{ map, report }`; `map` is null when
 * nothing aligned.
 */
export function buildShippedMap({ shipped, file, modules, chain = null }) {
  const shippedTokens = lexJs(shipped);
  if (!shippedTokens) return { map: null, report: { ok: false, error: 'shipped_code_not_lexable' } };
  const chainTarget = chain ? buildChainTarget(shippedTokens, shipped, chain) : null;
  const gen = new GenMapping({ file: file || undefined });
  const claimed = new Map(); // shipped token index -> [moduleIndex, recovered token]
  const perModule = [];
  modules.forEach((mod, mi) => {
    const recTokens = lexJs(mod.code);
    if (!recTokens) { perModule.push({ path: mod.path, error: 'recovered_code_not_lexable' }); return; }
    const { pairs, method } = pairWithShipped(recTokens, shippedTokens, shipped, mod.map, chainTarget);
    let added = 0;
    for (const [ri, si] of pairs) {
      if (claimed.has(si)) continue;
      claimed.set(si, [mi, recTokens[ri]]);
      added++;
    }
    perModule.push({ path: mod.path, tokens: recTokens.length, mapped: added, method });
  });
  if (!claimed.size) return { map: null, report: { ok: false, error: 'no_tokens_aligned', modules: perModule } };
  modules.forEach((mod) => setSourceContent(gen, mod.path, mod.code));
  for (const si of [...claimed.keys()].sort((x, y) => x - y)) {
    const [mi, rec] = claimed.get(si);
    const st = shippedTokens[si];
    const mapping = {
      generated: { line: st.line, column: st.column },
      source: modules[mi].path,
      original: { line: rec.line, column: rec.column },
    };
    if (rec.kind === 'id') mapping.name = rec.value.replace(/^#/, '');
    addMapping(gen, mapping);
  }
  const map = toEncodedMap(gen);
  map.sourcesContent = modules.map((mod) => mod.code);
  return { map, report: { ...validateShippedMap(shipped, map, shippedTokens), modules: perModule } };
}

/** Reverse map: one recovered file (generated) back to the shipped asset (source). */
export function buildReadableMap({ recovered, recoveredPath, shipped, shippedPath, includeShippedContent = true, map = null, chain = null }) {
  const recTokens = lexJs(recovered);
  const shipTokens = lexJs(shipped);
  if (!recTokens || !shipTokens) return null;
  const chainTarget = chain ? buildChainTarget(shipTokens, shipped, chain) : null;
  const gen = new GenMapping({ file: recoveredPath || undefined });
  if (includeShippedContent) setSourceContent(gen, shippedPath, shipped);
  for (const [ri, si] of pairWithShipped(recTokens, shipTokens, shipped, map, chainTarget).pairs) {
    const rec = recTokens[ri];
    const st = shipTokens[si];
    const mapping = { generated: { line: rec.line, column: rec.column }, source: shippedPath, original: { line: st.line, column: st.column } };
    if (st.kind === 'id') mapping.name = st.value.replace(/^#/, '');
    addMapping(gen, mapping);
  }
  return toEncodedMap(gen);
}

/**
 * Check a map against the shipped asset: every mapped shipped token must land on a recovered
 * token of the same kind and, except identifiers, the same value. Coverage counts shipped tokens
 * that have a mapping at their start.
 */
export function validateShippedMap(shipped, map, shippedTokens = null) {
  const tokens = shippedTokens || lexJs(shipped);
  if (!tokens) return { ok: false, error: 'shipped_code_not_lexable' };
  let trace;
  try {
    trace = new TraceMap(map);
  } catch (error) {
    return { ok: false, error: `invalid_source_map: ${error.message}` };
  }
  const contents = new Map();
  (map.sources || []).forEach((source, i) => contents.set(trace.resolvedSources?.[i] ?? source, map.sourcesContent?.[i] ?? null));
  const lexedSources = new Map();
  const tokenAt = (source, line, column) => {
    if (!lexedSources.has(source)) {
      const content = contents.get(source) ?? (map.sourcesContent?.[(map.sources || []).indexOf(source)] ?? null);
      const lexed = content == null ? null : lexJs(content);
      lexedSources.set(source, lexed ? new Map(lexed.map((t) => [`${t.line}:${t.column}`, t])) : null);
    }
    return lexedSources.get(source)?.get(`${line}:${column}`) ?? null;
  };
  // Exact generated positions: a token is mapped only by a segment that starts at it.
  const segments = new Map();
  decodedMappings(trace).forEach((line, lineIndex) => {
    for (const seg of line) {
      if (seg.length < 4) continue;
      const key = `${lineIndex + 1}:${seg[0]}`;
      if (!segments.has(key)) segments.set(key, { source: trace.resolvedSources?.[seg[1]] ?? map.sources[seg[1]], line: seg[2] + 1, column: seg[3] });
    }
  });
  let mapped = 0;
  let identifiers = 0;
  let identifiersMapped = 0;
  let unchecked = 0;
  const mismatches = [];
  for (const t of tokens) {
    if (t.kind === 'id') identifiers++;
    const pos = segments.get(`${t.line}:${t.column}`);
    if (!pos) continue;
    const target = tokenAt(pos.source, pos.line, pos.column);
    if (!target) {
      if (contents.get(pos.source) == null) { unchecked++; mapped++; if (t.kind === 'id') identifiersMapped++; continue; }
      if (mismatches.length < 20) mismatches.push({ line: t.line, column: t.column, shipped: t.value, recovered: null });
      continue;
    }
    const same = t.kind === target.kind && (t.kind === 'id' || t.value === target.value);
    if (!same) {
      if (mismatches.length < 20) mismatches.push({ line: t.line, column: t.column, shipped: t.value, recovered: target.value });
      continue;
    }
    mapped++;
    if (t.kind === 'id') identifiersMapped++;
  }
  return {
    ok: mismatches.length === 0,
    tokens: tokens.length,
    mapped,
    coverage: tokens.length ? Math.round((mapped / tokens.length) * 10000) / 10000 : 0,
    identifiers,
    identifiers_mapped: identifiersMapped,
    identifier_coverage: identifiers ? Math.round((identifiersMapped / identifiers) * 10000) / 10000 : 0,
    unchecked_without_content: unchecked,
    mismatches,
  };
}

/** The `sourceMappingURL` comment of an asset, or null. */
export function findSourceMappingURL(code) {
  const matches = [...String(code ?? '').matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/gm)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

/**
 * Structural check of a map that shipped with an asset (generated file = the asset). Native maps
 * point at authored sources (TypeScript, JSX), so tokens are not compared; instead every segment
 * must fall inside the asset and inside its source's content, and the share of asset tokens that
 * fall under a mapping is reported.
 */
export function checkNativeMap(shipped, map, { minCoverage = 0.5 } = {}) {
  let trace;
  try {
    trace = new TraceMap(typeof map === 'string' ? JSON.parse(map) : map);
  } catch (error) {
    return { ok: false, error: `invalid_source_map: ${error.message}` };
  }
  const lines = String(shipped ?? '').split(/\r\n|\n|\r/);
  const contentLines = (trace.sourcesContent || []).map((c) => (c == null ? null : String(c).split(/\r\n|\n|\r/)));
  const decoded = decodedMappings(trace);
  let segments = 0;
  let outOfBounds = 0;
  const examples = [];
  decoded.forEach((line, li) => {
    for (const seg of line) {
      segments++;
      let bad = li >= lines.length || seg[0] > lines[li].length;
      if (!bad && seg.length >= 4) {
        const src = contentLines[seg[1]];
        bad = seg[1] >= trace.sources.length || (src != null && (seg[2] >= src.length || seg[3] > src[seg[2]].length));
      }
      if (bad) { outOfBounds++; if (examples.length < 5) examples.push({ line: li + 1, column: seg[0] }); }
    }
  });
  const tokens = lexJs(shipped) || [];
  const firstMapped = decoded.map((line) => line.reduce((min, seg) => (seg.length >= 4 && seg[0] < min ? seg[0] : min), Infinity));
  let covered = 0;
  for (const t of tokens) if (firstMapped[t.line - 1] <= t.column) covered++;
  const coverage = tokens.length ? Math.round((covered / tokens.length) * 10000) / 10000 : 0;
  const ok = segments > 0 && outOfBounds === 0 && coverage >= minCoverage;
  return {
    ok, segments, out_of_bounds: outOfBounds, out_of_bounds_examples: examples, tokens: tokens.length, coverage,
    sources: trace.sources.length, sources_with_content: contentLines.filter((c) => c != null).length,
    error: ok ? undefined : (segments === 0 ? 'empty_source_map' : outOfBounds ? 'segments_out_of_bounds' : 'low_coverage'),
  };
}

/**
 * Token positions of an index entry (`[token, line, column, ...]`) packed into a short string:
 * deltas as 32-bit integers, deflated, base64. An index holds millions of them; they are read only
 * for the entries a module is claimed from.
 */
export function packPos(pos) {
  if (typeof pos === 'string') return pos;
  if (!Array.isArray(pos) || !pos.length) return '';
  const out = new Int32Array(pos.length);
  let pi = 0, pl = 0, pc = 0;
  for (let i = 0; i + 2 < pos.length; i += 3) {
    const [ti, line, col] = [pos[i], pos[i + 1], pos[i + 2]];
    out[i] = ti - pi; out[i + 1] = line - pl; out[i + 2] = line === pl ? col - pc : col;
    pi = ti; pl = line; pc = col;
  }
  return zlib.deflateRawSync(Buffer.from(out.buffer)).toString('base64');
}

/** The positions `packPos` packed (arrays pass through). */
export function unpackPos(packed) {
  if (Array.isArray(packed)) return packed;
  if (typeof packed !== 'string' || !packed) return [];
  const raw = zlib.inflateRawSync(Buffer.from(packed, 'base64'));
  const d = new Int32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
  const out = new Array(d.length);
  let pi = 0, pl = 0, pc = 0;
  for (let i = 0; i + 2 < d.length; i += 3) {
    const ti = pi + d[i]; const line = pl + d[i + 1]; const col = d[i + 1] === 0 ? pc + d[i + 2] : d[i + 2];
    out[i] = ti; out[i + 1] = line; out[i + 2] = col;
    pi = ti; pl = line; pc = col;
  }
  return out;
}

/**
 * A map from a library file (generated: its own source) to the lifted asset (the single source),
 * for a module shown as the file it was matched to. `units`: `[{start, end, code, pos}]`, each a
 * span of `lifted` matched to index entry `code`, whose tokens `pos` places in the file
 * (`[token, line, column, ...]`). Pairs: unit token -> entry token (aligned; the two are
 * alpha-equivalent) -> file position.
 */
export function libraryModuleMap(source, lifted, units, { path = 'library.js', liftedPath = 'lifted.js' } = {}) {
  const gen = new GenMapping({ file: path });
  setSourceContent(gen, liftedPath, lifted);
  const starts = [0];
  for (let i = 0; i < lifted.length; i++) if (lifted.charCodeAt(i) === 10) starts.push(i + 1);
  const at = (offset) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= offset) lo = m; else hi = m - 1; } return { line: lo + 1, column: offset - starts[lo] }; };
  const seen = new Set();
  let mapped = 0;
  for (const u of units) {
    const unitTokens = lexJs(lifted.slice(u.start, u.end));
    const entryTokens = lexJs(u.code);
    const pos = unpackPos(u.pos);
    if (!unitTokens || !entryTokens || !pos.length) continue;
    const place = new Map();
    for (let i = 0; i + 2 < pos.length; i += 3) place.set(pos[i], { line: pos[i + 1], column: pos[i + 2] });
    for (const [ui, ei] of alignTokens(unitTokens, entryTokens)) {
      const p = place.get(ei);
      if (!p) continue;
      const k = `${p.line}:${p.column}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const tok = unitTokens[ui];
      addMapping(gen, { generated: p, source: liftedPath, original: at(u.start + tok.start) });
      mapped++;
    }
  }
  const map = toEncodedMap(gen);
  map.sourcesContent = [lifted];
  return { map, mapped };
}

/** The tokens inside `[start, end]` (`tokens` in order). */
function tokensWithin(tokens, start, end) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (tokens[mid].start < start) lo = mid + 1; else hi = mid; }
  let last = lo;
  while (last < tokens.length && tokens[last].end <= end) last++;
  return tokens.slice(lo, last);
}

/**
 * Exact map from one split output module (`modCode`) back to `displayCode`, given ordered slice
 * placements `[{ genStart, text, rawStart, rawEnd }]` covering regions of `displayCode`.
 * `displayTokens`: `lexJs(displayCode)`, when several modules are cut from it.
 * Lets `buildShippedMap` align reordered extracted units & entry glue accurately.
 */
export function buildDisplaySliceMap({ path = 'module.js', modCode, slices, displayCode, displayPath = 'display.js', displayTokens = null }) {
  const genTokens = lexJs(modCode);
  const dispTokens = displayTokens || lexJs(displayCode);
  if (!genTokens?.length || !dispTokens?.length) return null;
  const gen = new GenMapping({ file: path });
  setSourceContent(gen, displayPath, displayCode);
  const seen = new Set();
  for (const s of slices || []) {
    if (!s || s.rawEnd <= s.rawStart || !s.text) continue;
    const genEnd = s.genStart + s.text.length;
    const gt = tokensWithin(genTokens, s.genStart, genEnd);
    const rt = tokensWithin(dispTokens, s.rawStart, s.rawEnd);
    if (!gt.length || !rt.length) continue;
    const pairs = (gt.length === rt.length && s.text === displayCode.slice(s.rawStart, s.rawEnd))
      ? gt.map((_, i) => [i, i])
      : alignTokens(gt, rt);
    for (const [gi, ri] of pairs) {
      const gtok = gt[gi];
      const rtok = rt[ri];
      const k = `${gtok.line}:${gtok.column}`;
      if (seen.has(k)) continue;
      seen.add(k);
      addMapping(gen, {
        generated: { line: gtok.line, column: gtok.column },
        source: displayPath,
        original: { line: rtok.line, column: rtok.column },
      });
    }
  }
  const map = toEncodedMap(gen);
  map.sourcesContent = [displayCode];
  return map;
}
