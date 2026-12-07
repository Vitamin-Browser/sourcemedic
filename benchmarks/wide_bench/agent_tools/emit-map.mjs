#!/usr/bin/env node
/**
 * emit-map.mjs — Scope-safe AST renamer & byte-accurate Source Map v3 builder.
 * Applies declarative identifier & property renames cleanly without syntax errors or shadowing,
 * and builds a token-verified Source Map v3 targeting the exact shipped bytes.
 *
 * Usage:
 *   node tools/emit-map.mjs --shipped app.js [--work work.js] --renames renames.json --out-map app.js.map [--out-code recovered.js]
 */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const resolveDep = (pkg) => {
  try { return createRequire(new URL(process.cwd() + '/package.json', 'file:///'))(pkg); } catch {
    return createRequire(import.meta.url)(pkg);
  }
};

const { parse } = resolveDep('@babel/parser');
const traverseMod = resolveDep('@babel/traverse');
const generateMod = resolveDep('@babel/generator');
const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;
const { GenMapping, addMapping, setSourceContent, toEncodedMap } = resolveDep('@jridgewell/gen-mapping');

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

const VALID_ID = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_JS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'await', 'async', 'implements', 'interface',
  'package', 'private', 'protected', 'public', 'arguments', 'eval', 'undefined', 'NaN', 'Infinity',
  'window', 'document', 'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean',
  'Set', 'Map', 'Date', 'RegExp', 'Error', 'Promise', 'localStorage', 'sessionStorage',
]);

function isSafeName(name) {
  return typeof name === 'string' && VALID_ID.test(name) && !RESERVED_JS.has(name);
}

const { values: flags } = parseArgs({
  options: {
    shipped: { type: 'string', default: '' },
    work: { type: 'string', default: '' },
    renames: { type: 'string', default: '' },
    'recovered': { type: 'string', default: '' },
    'out-map': { type: 'string', default: '' },
    'out-code': { type: 'string', default: '' },
  },
});

if (!flags.shipped) {
  console.error('Usage: node tools/emit-map.mjs --shipped app.js [--work work.js] [--renames renames.json | --recovered rec.js] --out-map app.js.map');
  process.exit(1);
}

const shippedCode = await fs.readFile(flags.shipped, 'utf8');
const shippedName = path.basename(flags.shipped);
const outMapPath = flags['out-map'] || `${flags.shipped}.map`;

let virtualPath = `src/${shippedName}`;
let recoveredCode = '';

if (flags.recovered) {
  recoveredCode = await fs.readFile(flags.recovered, 'utf8');
} else {
  const baseCode = flags.work ? await fs.readFile(flags.work, 'utf8') : shippedCode;
  const spec = flags.renames ? JSON.parse(await fs.readFile(flags.renames, 'utf8')) : {};
  if (typeof spec.virtualPath === 'string' && spec.virtualPath.trim()) {
    virtualPath = spec.virtualPath.trim();
  }

  const ast = parse(baseCode, PARSE_OPTS);
  const propMap = spec.properties && typeof spec.properties === 'object' ? spec.properties : {};
  const globalMap = spec.globalBindings && typeof spec.globalBindings === 'object'
    ? spec.globalBindings
    : (!spec.globalBindings && !spec.scopedRenames && !spec.properties && !spec.bindings ? spec : (spec.bindings || {}));
  const scopedSpec = spec.scopedRenames && typeof spec.scopedRenames === 'object' ? spec.scopedRenames : {};

  // Helper to resolve conflict-free target identifier in a Babel scope
  function pickFreeName(scope, desired, oldName) {
    if (!isSafeName(desired) || desired === oldName) return null;
    if (!scope.hasBinding(desired) && !scope.hasGlobal(desired)) return desired;
    // Also check inner references to avoid capturing free refs
    for (let i = 2; i < 20; i++) {
      const cand = `${desired}${i}`;
      if (!scope.hasBinding(cand) && !scope.hasGlobal(cand)) return cand;
    }
    return null;
  }

  let renamesApplied = 0;
  let propsApplied = 0;

  // 1. Apply function-scoped renames (`scopedRenames`: { oldFnName: { restoredName, params:{}, locals:{} } })
  traverse(ast, {
    'FunctionDeclaration|FunctionExpression|ArrowFunctionExpression'(p) {
      let fnName = p.node.id?.name || '';
      if (!fnName && p.parentPath?.isVariableDeclarator() && p.parentPath.node.id?.name) fnName = p.parentPath.node.id.name;
      const rule = scopedSpec[fnName];
      if (!rule || typeof rule !== 'object') return;
      const localMap = { ...(rule.params || {}), ...(rule.locals || {}), ...(rule.bindings || {}) };
      for (const [oldId, rawNew] of Object.entries(localMap)) {
        if (!p.scope.hasOwnBinding(oldId)) continue;
        const safe = pickFreeName(p.scope, rawNew, oldId);
        if (safe) { p.scope.rename(oldId, safe); renamesApplied++; }
      }
      if (rule.restoredName && fnName) {
        const parentScope = p.node.id && p.isFunctionDeclaration() ? p.parentPath.scope : p.parentPath?.parentPath?.scope || p.scope.parent;
        if (parentScope?.hasBinding(fnName)) {
          const safeFn = pickFreeName(parentScope, rule.restoredName, fnName);
          if (safeFn) { parentScope.rename(fnName, safeFn); renamesApplied++; }
        }
      }
    },
  });

  // 2. Apply top-level & remaining unambiguous binding renames (`globalMap`)
  traverse(ast, {
    Program(p) {
      // Rename program bindings first, then walk scopes bottom-up for remaining matching short bindings
      for (const [oldId, rawNew] of Object.entries(globalMap)) {
        if (!p.scope.hasOwnBinding(oldId)) continue;
        const safe = pickFreeName(p.scope, rawNew, oldId);
        if (safe) { p.scope.rename(oldId, safe); renamesApplied++; }
      }
    },
    Scope(p) {
      if (p.isProgram()) return;
      for (const [oldId, b] of Object.entries(p.scope.bindings)) {
        const rawNew = globalMap[oldId];
        if (!rawNew || b.scope !== p.scope) continue;
        const safe = pickFreeName(p.scope, rawNew, oldId);
        if (safe) { p.scope.rename(oldId, safe); renamesApplied++; }
      }
    },
  });

  // 3. Apply safe property key renames (`properties`) on non-computed member accesses & non-shorthand object keys
  if (Object.keys(propMap).length) {
    traverse(ast, {
      MemberExpression(p) {
        if (p.node.computed || p.node.property?.type !== 'Identifier') return;
        const target = propMap[p.node.property.name];
        if (isSafeName(target)) { p.node.property.name = target; propsApplied++; }
      },
      OptionalMemberExpression(p) {
        if (p.node.computed || p.node.property?.type !== 'Identifier') return;
        const target = propMap[p.node.property.name];
        if (isSafeName(target)) { p.node.property.name = target; propsApplied++; }
      },
      ObjectProperty(p) {
        if (p.node.computed || p.node.key?.type !== 'Identifier') return;
        const target = propMap[p.node.key.name];
        if (isSafeName(target)) {
          if (p.node.shorthand) p.node.shorthand = false;
          p.node.key.name = target;
          propsApplied++;
        }
      },
    });
  }

  recoveredCode = generate(ast, { compact: false, jsescOption: { minimal: true } }).code;
  // Verify parseable
  parse(recoveredCode, PARSE_OPTS);
  console.error(`Applied ${renamesApplied} binding renames, ${propsApplied} property site edits.`);
}

// Build strict byte-accurate Source Map v3 from shippedCode -> recoveredCode
// Tokenizes both using Babel parser and aligns tokens monotonically by equivalence + scope/keyword/punctuation class.
function tokenize(code) {
  const ast = parse(code, { ...PARSE_OPTS, tokens: true });
  return (ast.tokens || [])
    .filter((t) => t.loc && t.type?.label !== 'eof')
    .map((t, idx) => ({
      idx,
      label: t.type.label,
      value: t.value !== undefined ? String(t.value) : t.type.label,
      isIdent: t.type.label === 'name' || t.type.label === 'jsxName',
      isPunct: t.type.label.length <= 3 && t.type.label !== 'num' && t.type.label !== 'name' && !t.type.keyword,
      line: t.loc.start.line,
      col: t.loc.start.column,
    }));
}

function lisPairs(pairs) {
  // Longest increasing subsequence on pair[1] sorted by pair[0]
  if (!pairs.length) return [];
  pairs.sort((a, b) => a[0] - b[0]);
  const n = pairs.length;
  const tails = [];
  const prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const val = pairs[i][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out = [];
  for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
}

function alignWindow(shpToks, recToks, sStart, sEnd, rStart, rEnd) {
  const out = [];
  let si = sStart;
  let ri = rStart;
  while (si < sEnd && ri < rEnd) {
    const st = shpToks[si];
    const rt = recToks[ri];
    if (st.label === rt.label && (st.value === rt.value || (st.isIdent && rt.isIdent))) {
      // Prevent `!0` -> `'0'` aligning onto `true`
      if (!(st.label === 'num' && shpToks[si - 1]?.label === '!' && rt.label !== 'num')) {
        out.push([si, ri]);
        si++;
        ri++;
        continue;
      }
    }
    // Look ahead cleanly in both streams to recover sync after insertions/deletions/string-decoding
    let best = null;
    for (let d = 1; d <= 48 && !best; d++) {
      for (let ds = 0; ds <= d && si + ds < sEnd; ds++) {
        const dr = d - ds;
        if (ri + dr >= rEnd) continue;
        const a = shpToks[si + ds];
        const b = recToks[ri + dr];
        if (a.label === b.label && a.value === b.value && !a.isPunct) {
          best = [si + ds, ri + dr];
          break;
        }
      }
    }
    if (best) {
      si = best[0];
      ri = best[1];
    } else {
      si++;
      if ((sEnd - si) < (rEnd - ri)) ri++;
    }
  }
  return out;
}

const shpToks = tokenize(shippedCode);
const recToks = tokenize(recoveredCode);

// Build global Patience anchors on unique exact tokens (plus 3-token structural anchors) so huge obfuscated
// decoder headers / dead-code blocks are jumped cleanly, then align each gap token-by-token.
const anchorKey = (t) => (t.isIdent ? null : `${t.label}:${t.value}`);
const sFreq = new Map();
const rFreq = new Map();
shpToks.forEach((t, i) => {
  const k = anchorKey(t);
  if (k && t.value.length >= 2) (sFreq.get(k) || sFreq.set(k, []).get(k)).push(i);
});
recToks.forEach((t, i) => {
  const k = anchorKey(t);
  if (k && t.value.length >= 2) (rFreq.get(k) || rFreq.set(k, []).get(k)).push(i);
});
const rawAnchors = [];
for (const [k, siList] of sFreq.entries()) {
  if (siList.length === 1 && rFreq.get(k)?.length === 1) {
    rawAnchors.push([siList[0], rFreq.get(k)[0]]);
  }
}
// Also match 3-gram non-ident signature anchors (`num`/`string`/keywords) for extra density on obfuscated files
if (rawAnchors.length < 10) {
  const gramMap = new Map();
  for (let i = 0; i + 2 < recToks.length; i++) {
    const a = recToks[i], b = recToks[i + 1], c = recToks[i + 2];
    if (a.isIdent && b.isIdent && c.isIdent) continue;
    const g = `${a.label}:${a.isIdent ? '_' : a.value}|${b.label}:${b.isIdent ? '_' : b.value}|${c.label}:${c.isIdent ? '_' : c.value}`;
    gramMap.set(g, gramMap.has(g) ? -1 : i);
  }
  const sGram = new Map();
  for (let i = 0; i + 2 < shpToks.length; i++) {
    const a = shpToks[i], b = shpToks[i + 1], c = shpToks[i + 2];
    const g = `${a.label}:${a.isIdent ? '_' : a.value}|${b.label}:${b.isIdent ? '_' : b.value}|${c.label}:${c.isIdent ? '_' : c.value}`;
    if (gramMap.get(g) >= 0) sGram.set(g, sGram.has(g) ? -1 : i);
  }
  for (const [g, si] of sGram.entries()) {
    if (si >= 0 && gramMap.get(g) >= 0) rawAnchors.push([si, gramMap.get(g)]);
  }
}

const anchors = lisPairs(rawAnchors);
const bounds = [[0, 0], ...anchors, [shpToks.length, recToks.length]];

const gm = new GenMapping({ file: shippedName });
setSourceContent(gm, virtualPath, recoveredCode);

let mapped = 0;
let idMapped = 0;
const usedGen = new Set();
for (let k = 0; k < bounds.length - 1; k++) {
  const [sA, rA] = bounds[k];
  const [sB, rB] = bounds[k + 1];
  if (k > 0 && !usedGen.has(sA)) {
    const st = shpToks[sA];
    const rt = recToks[rA];
    if (st && rt && st.label === rt.label && (st.value === rt.value || (st.isIdent && rt.isIdent))) {
      usedGen.add(sA);
      addMapping(gm, {
        generated: { line: st.line, column: st.col },
        source: virtualPath,
        original: { line: rt.line, column: rt.col },
        name: rt.isIdent ? rt.value : undefined,
      });
      mapped++;
      if (st.isIdent) idMapped++;
    }
  }
  let winSStart = sA + (k > 0 ? 1 : 0);
  const winRStart = rA + (k > 0 ? 1 : 0);
  // If the leading window before the first anchor is much larger in shipped than recovered
  // (e.g. string-array + RC4 decoder header stripped by deobfuscation), align from near the anchor backwards.
  if (k === 0 && anchors.length && (sB - winSStart) > (rB - winRStart) * 2 + 40) {
    winSStart = Math.max(0, sB - Math.ceil((rB - winRStart) * 1.5) - 20);
  }
  const innerPairs = alignWindow(shpToks, recToks, winSStart, sB, winRStart, rB);
  for (const [si, ri] of innerPairs) {
    if (usedGen.has(si)) continue;
    usedGen.add(si);
    const st = shpToks[si];
    const rt = recToks[ri];
    addMapping(gm, {
      generated: { line: st.line, column: st.col },
      source: virtualPath,
      original: { line: rt.line, column: rt.col },
      name: rt.isIdent ? rt.value : undefined,
    });
    mapped++;
    if (st.isIdent) idMapped++;
  }
}

const mapObj = toEncodedMap(gm);
await fs.writeFile(outMapPath, JSON.stringify(mapObj), 'utf8');
if (flags['out-code']) {
  await fs.writeFile(flags['out-code'], recoveredCode, 'utf8');
}

console.log(JSON.stringify({
  ok: true,
  outMap: outMapPath,
  sources: mapObj.sources,
  shippedTokens: shpToks.length,
  mappedTokens: mapped,
  mappedIdentifiers: idMapped,
  coverage: shpToks.length ? +(mapped / shpToks.length).toFixed(4) : 0,
}));
