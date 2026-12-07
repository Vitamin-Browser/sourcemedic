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
import vm from 'node:vm';

const require = createRequire(new URL('../../service/package.json', import.meta.url));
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

/**
 * Build ground-truth oracle pairs from shipped code, original authored source(s), and build Source Map v3.
 * Supports both single-source strings and multi-file maps via `buildMapObj.sourcesContent`.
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
    const srcText = sourceTexts[sIdx];
    if (typeof srcText !== 'string' || !srcText.trim()) {
      origTokenMaps.push(new Map());
      continue;
    }
    const { bindings } = extractBindingsAndProps(srcText);
    for (const b of bindings) {
      for (const [line, col] of b.positions) {
        const key = `${sIdx}:${line}:${col}`;
        if (!origPosIndex.has(key)) origPosIndex.set(key, new Set());
        origPosIndex.get(key).add({ ...b, srcIdx: sIdx });
      }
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
    for (const [line, col] of binding.positions) {
      const seg = traceSegment(trace, line, col);
      if (seg && seg.length >= 4 && seg[0] === col && seg[1] >= 0 && seg[1] < sourceTexts.length) {
        for (const orig of origPosIndex.get(`${seg[1]}:${seg[2]}:${seg[3]}`) ?? []) {
          candidates.add(orig);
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

/**
 * Lightweight browser-stubbed load check: tests whether recovered code throws a SyntaxError or ReferenceError at top-level load.
 */
export function checkLoadableInStubDom(code, isModule = false) {
  if (!code || !isStrictParseable(code)) return false;
  try {
    let testCode = code;
    if (/\b(?:import|export)\b/.test(code) || isModule) {
      // Syntax check only for ESM modules unless bundled
      return true;
    }
    const noop = () => {};
    const makeEl = () => {
      const el = {
        value: '',
        textContent: '',
        innerHTML: '',
        innerText: '',
        checked: false,
        disabled: false,
        style: { setProperty: noop, removeProperty: noop, getPropertyValue: () => '' },
        elements: [],
        rows: [],
        cells: [],
        options: [],
        classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
        dataset: {},
        children: [],
        childNodes: [],
        addEventListener: noop,
        removeEventListener: noop,
        setAttribute: noop,
        removeAttribute: noop,
        getAttribute: () => null,
        hasAttribute: () => false,
        add: noop,
        insertBefore: noop,
        appendChild: noop,
        append: noop,
        prepend: noop,
        replaceChildren: noop,
        remove: noop,
        closest: () => null,
        matches: () => false,
        focus: noop,
        blur: noop,
        click: noop,
        showModal: noop,
        close: noop,
        scrollTo: noop,
        scrollIntoView: noop,
        cloneNode: () => makeEl(),
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
        getElementsByTagName: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }),
        getContext: () => new Proxy({}, { get: () => noop, set: () => true }),
      };
      el.content = { cloneNode: () => makeEl(), firstElementChild: el, querySelector: () => makeEl(), querySelectorAll: () => [] };
      el.firstElementChild = el;
      el.lastElementChild = el;
      el.firstChild = el;
      el.lastChild = el;
      el.parentElement = el;
      el.parentNode = el;
      return el;
    };
    const fakeDoc = {
      getElementById: () => makeEl(),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
      createElement: () => makeEl(),
      createElementNS: () => makeEl(),
      createTextNode: () => ({}),
      createDocumentFragment: () => makeEl(),
      addEventListener: noop,
      body: makeEl(),
      documentElement: makeEl(),
      activeElement: makeEl(),
    };
    const sandbox = {
      console: { log: noop, warn: noop, error: noop, info: noop },
      document: fakeDoc,
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      location: { href: 'http://localhost/', search: '', hash: '' },
      history: { replaceState: noop, pushState: noop },
      navigator: { clipboard: { writeText: async () => {} } },
      URL,
      URLSearchParams,
      Option: class { constructor(text = '', value = '') { this.text = text; this.value = value; } },
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      Blob: class {},
      setTimeout: () => 0,
      clearTimeout: noop,
      setInterval: () => 0,
      clearInterval: noop,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: noop,
      CustomEvent: class {},
      Event: class {},
      addEventListener: noop,
      removeEventListener: noop,
      matchMedia: () => ({ matches: false, addEventListener: noop }),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(testCode, sandbox, { timeout: 150 });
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
    grounded_props: propLabels.length,
    mapped_props: 0,
    renamed_props: 0,
    exact_props: 0,
    prop_rename_coverage: 0,
    prop_exact_match: 0,
    prop_subtoken_f1: 0,
    verified_prop_subtoken_f1: 0,
    runtime_load_ok: false,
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

  const scoreGroup = (grp) => {
    let mapped = 0;
    let renamed = 0;
    let exact = 0;
    let f1Sum = 0;
    for (const label of grp) {
      const foundNames = new Map();
      for (const [line, col] of label.positions) {
        const seg = segByGen.get(`${line}:${col}`);
        if (!seg) continue;
        const recName = sourceIdMaps[seg[1]]?.get(`${seg[2]}:${seg[3]}`);
        if (recName) foundNames.set(recName, (foundNames.get(recName) || 0) + 1);
      }
      if (!foundNames.size) continue;
      const bestName = [...foundNames.entries()].sort((a, b) => b[1] - a[1])[0][0];
      mapped++;
      if (bestName !== label.input) {
        renamed++;
        if (bestName === label.reference) exact++;
        f1Sum += subtokenF1(bestName, label.reference);
      }
    }
    const n = grp.length;
    return {
      total: n,
      mapped,
      renamed,
      exact,
      rename_coverage: n ? renamed / n : 0,
      exact_match: n ? exact / n : 0,
      subtoken_f1: n ? f1Sum / n : 0,
    };
  };

  const bScore = scoreGroup(oracle.labels);
  const pScore = scoreGroup(propLabels);

  const strict_valid = Boolean(strict.ok && strict.mapped > 0 && (strict.unchecked_without_content || 0) === 0);
  const structural_valid = Boolean(structural.ok);
  const verifiedOk = strict_valid && sources_parseable;
  const runtime_load_ok = sources_parseable && (nonEmptyContents.length === 1
    ? checkLoadableInStubDom(nonEmptyContents[0])
    : nonEmptyContents.every((c) => isStrictParseable(c)));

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
    grounded_props: pScore.total,
    mapped_props: pScore.mapped,
    renamed_props: pScore.renamed,
    exact_props: pScore.exact,
    prop_rename_coverage: pScore.rename_coverage,
    prop_exact_match: pScore.exact_match,
    prop_subtoken_f1: pScore.subtoken_f1,
    verified_prop_subtoken_f1: verifiedOk ? pScore.subtoken_f1 : 0,
    runtime_load_ok,
  };
}
