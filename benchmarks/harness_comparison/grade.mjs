#!/usr/bin/env node
/**
 * Apples-to-apples Source Map v3 & grounded identifier recovery grader.
 *
 * Grades ANY harness's output Source Map v3 against:
 *   1. The exact shipped JavaScript bytes (strict token verification + structural bounds check).
 *   2. Syntax validity of all recovered `sourcesContent` files.
 *   3. Ground-truth authored sources & build source map (rename coverage, exact match, subtoken F1).
 */
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SERVICE_SRC = resolve(HERE, '../../service/src');
const SERVICE_PKG = resolve(HERE, '../../service/package.json');
const require = createRequire(SERVICE_PKG);

const { parse } = require('@babel/parser');
const traverseMod = require('@babel/traverse');
const traverse = traverseMod.default || traverseMod;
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

function extractBindings(code) {
  const ast = parse(code, { ...PARSE_OPTS, errorRecovery: true });
  const scopes = new Set();
  traverse(ast, {
    enter(p) {
      if (p.scope) scopes.add(p.scope);
    },
  });
  return [...scopes].flatMap((scope, index) =>
    Object.values(scope.bindings).map((binding) => ({
      id: `s${index}:${binding.identifier.name}`,
      name: binding.identifier.name,
      positions: [binding.identifier, ...binding.referencePaths.map((ref) => ref.node)]
        .filter((node) => node.type === 'Identifier' && node.loc)
        .map((node) => [node.loc.start.line - 1, node.loc.start.column]),
    })),
  );
}

function indexPositions(inventory) {
  const index = new Map();
  for (const binding of inventory) {
    for (const [line, col] of binding.positions) {
      const key = `${line}:${col}`;
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(binding);
    }
  }
  return index;
}

/** Build ground-truth oracle pairs (shipped binding -> authored identifier name) from buildMap. */
export function buildOracle(shippedCode, originalCode, buildMapObj) {
  const shipBindings = extractBindings(shippedCode);
  const origBindings = extractBindings(originalCode);
  const origIndex = indexPositions(origBindings);
  const trace = new TraceMap(buildMapObj);

  const labels = [];
  let aligned = 0;
  for (const binding of shipBindings) {
    const candidates = new Set();
    for (const [line, col] of binding.positions) {
      const seg = traceSegment(trace, line, col);
      if (seg && seg.length >= 4 && seg[0] === col && seg[1] === 0) {
        for (const orig of origIndex.get(`${seg[2]}:${seg[3]}`) ?? []) {
          candidates.add(orig);
        }
      }
    }
    if (candidates.size === 1) {
      aligned++;
      const target = [...candidates][0];
      if (binding.name !== target.name) {
        labels.push({
          id: binding.id,
          input: binding.name,
          reference: target.name,
          positions: binding.positions,
        });
      }
    }
  }
  return { inputBindings: shipBindings.length, aligned, labels };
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

/**
 * Grade a single produced Source Map v3 object against shippedCode + oracle.
 */
export function gradeMap({ shippedCode, oracle, outputMap }) {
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

  // Build exact token index per source file (0-indexed line:col -> identifier name)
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

  // Build exact-column segment lookup from outputMap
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

  let mapped_grounded = 0;
  let renamed = 0;
  let exact = 0;
  let f1Sum = 0;

  for (const label of oracle.labels) {
    const foundNames = new Map();
    for (const [line, col] of label.positions) {
      const seg = segByGen.get(`${line}:${col}`);
      if (!seg) continue;
      const srcIdx = seg[1];
      const recName = sourceIdMaps[srcIdx]?.get(`${seg[2]}:${seg[3]}`);
      if (recName) foundNames.set(recName, (foundNames.get(recName) || 0) + 1);
    }
    if (!foundNames.size) continue;
    // Majority recovered name if mapped across occurrences
    const bestName = [...foundNames.entries()].sort((a, b) => b[1] - a[1])[0][0];
    mapped_grounded++;
    const isRenamed = bestName !== label.input;
    if (isRenamed) {
      renamed++;
      if (bestName === label.reference) exact++;
      f1Sum += subtokenF1(bestName, label.reference);
    }
  }

  const grounded = oracle.labels.length;
  const strict_valid = Boolean(strict.ok && strict.mapped > 0 && (strict.unchecked_without_content || 0) === 0);
  const structural_valid = Boolean(structural.ok);
  const subtoken_f1 = grounded ? f1Sum / grounded : 0;
  const verified_subtoken_f1 = strict_valid && sources_parseable ? subtoken_f1 : 0;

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
    grounded,
    mapped_grounded,
    renamed,
    exact,
    rename_coverage: grounded ? renamed / grounded : 0,
    exact_match: grounded ? exact / grounded : 0,
    subtoken_f1,
    verified_subtoken_f1,
  };
}

// CLI mode: node grade.mjs <shipped.js> <original.js> <build.map> <output.map>
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const [shippedPath, origPath, buildMapPath, outMapPath] = process.argv.slice(2);
  if (!outMapPath) {
    console.error('Usage: node grade.mjs <shipped.js> <original.js> <build.map> <output.map>');
    process.exit(1);
  }
  const [shippedCode, originalCode, buildMapRaw, outMapRaw] = await Promise.all([
    readFile(shippedPath, 'utf8'),
    readFile(origPath, 'utf8'),
    readFile(buildMapPath, 'utf8'),
    readFile(outMapPath, 'utf8').catch(() => null),
  ]);
  const oracle = buildOracle(shippedCode, originalCode, JSON.parse(buildMapRaw));
  let outMap = null;
  try {
    if (outMapRaw) outMap = JSON.parse(outMapRaw);
  } catch {}
  const res = gradeMap({ shippedCode, oracle, outputMap: outMap });
  console.log(JSON.stringify(res, null, 2));
}
