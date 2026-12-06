/**
 * Project-level restoration measures for whole deployed assets, built on the
 * unit definitions in restoration.mjs (isMangled / isDescriptive; R4):
 *
 * - mangledBindings: declared bindings of the compiled asset whose spelling is
 *   mangled or compiler-generated.
 * - descriptiveRenames: descriptive candidate bindings whose name is not any
 *   compiled spelling, capped at mangledBindings (locals aligned as a multiset,
 *   as in measureRestoration, because whole-asset positional alignment is not
 *   defined once a candidate re-splits files).
 * - formattingOnly: the candidate's token stream (comments and whitespace
 *   ignored), its esbuild canonical print or its Babel compact print equals the
 *   compiled asset's. A
 *   formatting-only candidate gets zero rename coverage by construction.
 * - verbatimStatements: candidate statements whose token stream occurs in the
 *   compiled asset (multiset), reported alongside the retained-opaque fraction.
 *
 * restoration.mjs bindings() deduplicates with an O(n^2) scan, which does not
 * finish on 1 MB bundles; declaredBindings() below keeps the same semantics
 * (bindings owned by each Scopable's own scope, each identifier once) with a Set.
 */
import {createHash} from 'node:crypto';
import path from 'node:path';
import traverseModule from '@babel/traverse';
import * as babelGenerator from '@babel/generator';
import {transformSync} from 'esbuild';
import {isMangled, isDescriptive} from './restoration.mjs';
import {parseSource} from './project_harness.mjs';

const traverse = traverseModule.default || traverseModule;
const generate = babelGenerator.generate || babelGenerator.default;
const hash = text => createHash('sha256').update(text).digest('hex');
const LOADERS = {'.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.jsx': 'jsx'};

export function declaredBindings(ast) {
  const seen = new Set(), out = [];
  traverse(ast, {
    Scopable(p) {
      for (const [name, binding] of Object.entries(p.scope.bindings)) {
        if (binding.scope !== p.scope || seen.has(binding.identifier)) continue;
        seen.add(binding.identifier);
        out.push({name, kind: binding.kind, start: binding.identifier.start ?? -1});
      }
    },
  });
  return out.sort((a, b) => a.start - b.start);
}

function tokenTexts(ast, code) {
  const tokens = [];
  for (const t of ast.tokens) {
    const type = typeof t.type === 'string' ? t.type : t.type?.label;
    if (type === 'CommentLine' || type === 'CommentBlock' || type === 'eof') continue;
    tokens.push({start: t.start, end: t.end, text: code.slice(t.start, t.end)});
  }
  return tokens;
}
function lowerBound(tokens, offset) {
  let lo = 0, hi = tokens.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (tokens[mid].start < offset) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Statement token-stream keys (excluding blocks), as a multiset. */
function statementKeys(ast, tokens) {
  const keys = new Map();
  let count = 0;
  traverse(ast, {
    Statement(p) {
      if (p.isBlockStatement() || p.isEmptyStatement()) return;
      const {start, end} = p.node;
      if (start == null || end == null) return;
      const from = lowerBound(tokens, start), to = lowerBound(tokens, end);
      let text = '';
      for (let i = from; i < to; i++) text += tokens[i].text + '\u0001';
      const key = hash(text);
      keys.set(key, (keys.get(key) || 0) + 1);
      count++;
    },
    noScope: true,
  });
  return {keys, count};
}

function canonical(code, file) {
  try { return transformSync(code, {loader: LOADERS[path.extname(file).toLowerCase()] || 'js', minifyWhitespace: true, target: 'esnext', jsx: 'preserve', legalComments: 'none'}).code; }
  catch { return null; }
}

/**
 * Second canonical printer: @babel/generator compact output without comments. esbuild keeps some
 * redundant parentheses (e.g. around an arrow function) and `new X` vs `new X()` spellings, while
 * Babel normalizes them, so a pure reprint is recognized whichever printer produced it.
 */
const babelCanonicalCache = new Map();
export function babelCanonicalHash(code, file = 'asset.js') {
  const key = path.extname(file) + ':' + hash(code);
  if (!babelCanonicalCache.has(key)) {
    let value = null;
    try { value = hash(generate(parseSource(code, file), {compact: true, comments: false, shouldPrintComment: () => false}).code); } catch {}
    if (babelCanonicalCache.size > 128) babelCanonicalCache.delete(babelCanonicalCache.keys().next().value);
    babelCanonicalCache.set(key, value);
  }
  return babelCanonicalCache.get(key);
}

const analysisCache = new Map();
/** Parse once per (file kind, content). Cached because identity/formatter controls share compiled inputs. */
export function analyze(code, file = 'asset.js') {
  const key = path.extname(file) + ':' + hash(code);
  if (analysisCache.has(key)) return analysisCache.get(key);
  const ast = parseSource(code, file, {tokens: true});
  const tokens = tokenTexts(ast, code);
  const result = {
    bindings: declaredBindings(ast),
    tokenHash: hash(tokens.map(t => t.text).join('\u0001')),
    statements: statementKeys(ast, tokens),
    canonicalHash: (() => { const c = canonical(code, file); return c === null ? null : hash(c); })(),
    bytes: Buffer.byteLength(code),
  };
  if (analysisCache.size > 64) analysisCache.delete(analysisCache.keys().next().value);
  analysisCache.set(key, result);
  return result;
}
export function clearAnalysisCache() { analysisCache.clear(); babelCanonicalCache.clear(); }

/** Restoration of one deployed asset by the candidate source files that build it. */
export function assetRestoration(compiledCode, sources, {asset = 'asset.js'} = {}) {
  const compiled = analyze(compiledCode, asset);
  const compiledNames = new Set(compiled.bindings.map(b => b.name));
  const mangled = compiled.bindings.filter(b => isMangled(b.name)).length;
  let candidateBindings = 0, descriptiveNew = 0, candidateDescriptive = 0, candidateStatements = 0, verbatim = 0;
  const remaining = new Map(compiled.statements.keys);
  const analyses = sources.map(s => ({file: s.file, ...analyze(s.code, s.file)}));
  for (const a of analyses) {
    candidateBindings += a.bindings.length;
    for (const b of a.bindings) {
      if (isDescriptive(b.name)) { candidateDescriptive++; if (!compiledNames.has(b.name)) descriptiveNew++; }
    }
    candidateStatements += a.statements.count;
    for (const [key, n] of a.statements.keys) {
      const available = remaining.get(key) || 0;
      const used = Math.min(available, n);
      verbatim += used;
      if (used) remaining.set(key, available - used);
    }
  }
  const single = analyses.length === 1 ? analyses[0] : null;
  const identical = Boolean(single && sources[0].code === compiledCode);
  const tokenEqual = Boolean(single && single.tokenHash === compiled.tokenHash);
  const canonicalEqual = Boolean(single && compiled.canonicalHash && single.canonicalHash === compiled.canonicalHash);
  let babelCanonicalEqual = false;
  if (single && !identical && !tokenEqual && !canonicalEqual) {
    const a = babelCanonicalHash(compiledCode, asset), b = babelCanonicalHash(sources[0].code, sources[0].file);
    babelCanonicalEqual = Boolean(a && a === b);
  }
  const formattingOnly = identical || tokenEqual || canonicalEqual || babelCanonicalEqual;
  const renamed = formattingOnly ? 0 : Math.min(mangled, descriptiveNew);
  const renameCoverage = formattingOnly ? 0 : mangled ? renamed / mangled : null;
  return {
    compiledBytes: compiled.bytes, candidateFiles: sources.length, candidateBytes: analyses.reduce((s, a) => s + a.bytes, 0),
    identical, tokenEqual, canonicalEqual, babelCanonicalEqual, formattingOnly,
    compiledBindings: compiled.bindings.length, mangledBindings: mangled, descriptiveRenames: renamed, renameCoverage,
    // Raw count before the formatting-only override, so a control's zero is not only by construction.
    descriptiveNewNames: descriptiveNew,
    retainedOpaqueFraction: renameCoverage === null ? null : 1 - renameCoverage,
    candidateBindings, candidateDescriptiveFraction: candidateBindings ? candidateDescriptive / candidateBindings : null,
    compiledStatements: compiled.statements.count, candidateStatements, verbatimStatements: verbatim,
    verbatimStatementFraction: candidateStatements ? verbatim / candidateStatements : null,
  };
}

/** Aggregate per ownership class. Vendor handling is reported, never pooled into first-party recovery. */
export function aggregateRestoration(rows) {
  const group = list => {
    const mangled = list.reduce((s, r) => s + r.mangledBindings, 0), renamed = list.reduce((s, r) => s + r.descriptiveRenames, 0);
    return {
      assets: list.length, compiledBytes: list.reduce((s, r) => s + r.compiledBytes, 0), mangledBindings: mangled, descriptiveRenames: renamed,
      descriptiveNewNames: list.reduce((s, r) => s + r.descriptiveNewNames, 0),
      renameCoverage: mangled ? renamed / mangled : null, formattingOnlyAssets: list.filter(r => r.formattingOnly).length,
      restoredAssets: list.filter(r => !r.formattingOnly && r.renameCoverage !== null && r.renameCoverage >= 0.5).length,
      verbatimStatements: list.reduce((s, r) => s + r.verbatimStatements, 0), candidateStatements: list.reduce((s, r) => s + r.candidateStatements, 0),
    };
  };
  const byOwnership = {};
  for (const label of ['first-party', 'mixed', 'vendor', 'unknown']) {
    const list = rows.filter(r => r.ownership === label);
    if (list.length) byOwnership[label] = group(list);
  }
  const all = group(rows);
  return {
    overall: all, byOwnership,
    formattingOnly: rows.length > 0 && rows.every(r => r.formattingOnly),
    claimsRestoration: rows.some(r => (r.renameCoverage ?? 0) > 0 || r.descriptiveRenames > 0),
  };
}
