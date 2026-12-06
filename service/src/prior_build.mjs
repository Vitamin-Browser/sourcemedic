// Reuse a previous build's recovery for the units a new build did not change.
//
// Given the previous shipped code and the source map SourceMedic (or the site itself) produced
// for it, each unit of the new build is matched token by token to the previous build (a minifier
// renames identifiers between builds; everything else must line up exactly). The previous map
// says where the unit's first token came from; the outermost declaration, statement or function
// starting there in the previous recovered source is the unit's candidate. A candidate is only a
// proposal: the caller verifies it like a model answer, so a stale or mismatched one costs a check
// and nothing else.
import { parse } from '@babel/parser';
import traverseMod from '@babel/traverse';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { lexJs, alignTokens } from './source_map_tools.mjs';

const traverse = traverseMod.default || traverseMod;

const lineStarts = (text) => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
};
const positionOf = (starts, offset) => {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return { line: lo + 1, column: offset - starts[lo] };
};

function parseSource(text) {
  for (const sourceType of ['module', 'script']) {
    try {
      return parse(text, { sourceType, errorRecovery: true, allowReturnOutsideFunction: true, plugins: ['jsx'] });
    } catch { /* next */ }
  }
  return null;
}

// The outermost node of each kind that can be a unit, by start offset.
function unitNodesByStart(ast) {
  const byStart = new Map();
  traverse(ast, {
    enter(path) {
      const n = path.node;
      if (path.isProgram() || !(path.isStatement() || path.isFunction() || path.isClass() || path.isObjectProperty() || path.isObjectMethod())) return;
      if (path.isBlockStatement() && !path.parentPath.isProgram()) return;
      const prev = byStart.get(n.start);
      if (!prev || n.end > prev.end) byStart.set(n.start, n);
    },
  });
  return byStart;
}

/**
 * Candidates from a previous build, keyed by unit id.
 * @param {{shipped: string, unitSpans: Record<string, {shipped_start?: number, shipped_end?: number}>,
 *          priorCode: string, priorMap: object}} input
 * @returns {{candidates: Record<string, string>, matched: number, changed: number, unmapped: number}}
 */
export function priorCandidates({ shipped, unitSpans, priorCode, priorMap }) {
  const out = { candidates: {}, matched: 0, changed: 0, unmapped: 0 };
  const map = typeof priorMap === 'string' ? JSON.parse(priorMap) : priorMap;
  if (!map || !Array.isArray(map.sourcesContent) || typeof priorCode !== 'string') return out;
  const nt = lexJs(shipped);
  const pt = lexJs(priorCode);
  if (!nt || !pt) return out;
  const trace = new TraceMap(map);
  const priorStarts = lineStarts(priorCode);
  // Pairs sorted by new-token index; tokens of an unchanged unit pair one to one and contiguously.
  const pairs = alignTokens(nt, pt);
  const partner = new Map(pairs.map(([i, j]) => [i, j]));
  const tokenAt = (offset) => {
    let lo = 0, hi = nt.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (nt[mid].start < offset) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const sources = new Map();
  const sourceIndex = new Map((map.sources || []).map((s, i) => [s, i]));
  const recovered = (name) => {
    if (sources.has(name)) return sources.get(name);
    const idx = sourceIndex.has(name) ? sourceIndex.get(name) : trace.resolvedSources.indexOf(name);
    const text = idx >= 0 ? map.sourcesContent[idx] : null;
    const ast = typeof text === 'string' ? parseSource(text) : null;
    const entry = ast ? { text, starts: lineStarts(text), nodes: unitNodesByStart(ast) } : null;
    sources.set(name, entry);
    return entry;
  };

  for (const [uid, span] of Object.entries(unitSpans || {})) {
    if (!Number.isInteger(span?.shipped_start) || !Number.isInteger(span?.shipped_end)) continue;
    const a = tokenAt(span.shipped_start);
    let b = tokenAt(span.shipped_end) - 1;
    while (b >= a && nt[b].end > span.shipped_end) b--;
    if (b < a) continue;
    let unchanged = true;
    for (let i = a; i <= b && unchanged; i++) {
      const j = partner.get(i);
      if (j === undefined || (i > a && j !== partner.get(i - 1) + 1)) unchanged = false;
      else if (nt[i].kind !== pt[j].kind || (nt[i].kind !== 'id' && nt[i].value !== pt[j].value)) unchanged = false;
    }
    if (!unchanged) { out.changed++; continue; }
    const first = pt[partner.get(a)];
    const last = pt[partner.get(b)];
    const from = originalPositionFor(trace, positionOf(priorStarts, first.start));
    const to = originalPositionFor(trace, positionOf(priorStarts, last.start));
    const src = from.source !== null ? recovered(from.source) : null;
    if (!src || to.source !== from.source) { out.unmapped++; continue; }
    const startOffset = src.starts[from.line - 1] + from.column;
    const endOffset = src.starts[to.line - 1] + to.column;
    const node = src.nodes.get(startOffset);
    if (!node || endOffset < node.start || endOffset >= node.end) { out.unmapped++; continue; }
    out.candidates[uid] = src.text.slice(node.start, node.end);
    out.matched++;
  }
  return out;
}
