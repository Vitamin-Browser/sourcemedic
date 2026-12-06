/**
 * Probe pack v2 for TRAINING-time verification and repair feedback (plan C3).
 *
 * The frozen development cases keep their original probe pools (comparability); this pack adds the
 * boundary values the T1 failures showed were under-exercised: undefined, NaN, -0, Infinity, numeric
 * strings, whitespace, sparse and nested containers, Dates and Maps, and repeated-identity arguments
 * (aliasing). It is a superset: every v1 probe is retained, so a candidate rejected by v1 probes is
 * rejected here too. Selection pools only (never the sealed seed).
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {contextualProbes} from '../oss_source/contextual_check.mjs';
const traverse = traverseModule.default || traverseModule;

// The sandbox carries probe arguments as JSON, so undefined/NaN/-0/Date/Map cannot be passed as values (they degrade to
// null/strings/{}); undefined is reachable only as a missing trailing argument. Boundary values are therefore JSON values.
const BOUNDARY = () => ['0', ' ', '  padded  ', 'NaN', 'null', 'undefined', '1e3', [[]], [null], [null, 1], [[1, [2, [3]]]], {a: {b: {c: 1}}}, {length: 2}, 2 ** 31, -(2 ** 31) - 1, 0.1 + 0.2, 1e21, -1e-7];

/** Literals and member keys of the compiled primary: the values its branches actually discriminate on. */
export function literalsOf(code) {
  const strings = new Set(), numbers = new Set(), keys = new Set();
  let ast;
  try { ast = parse('(' + code + ')', {sourceType: 'script'}); } catch { try { ast = parse('var ' + code + ';', {sourceType: 'script'}); } catch { return {strings: [], numbers: [], keys: []}; } }
  traverse(ast, {
    StringLiteral(p) { if (p.node.value.length >= 1 && p.node.value.length <= 40) strings.add(p.node.value); },
    TemplateElement(p) { const v = p.node.value.cooked; if (v && v.length >= 1 && v.length <= 40) strings.add(v); },
    NumericLiteral(p) { if (Number.isFinite(p.node.value) && Math.abs(p.node.value) < 1e9) numbers.add(p.node.value); },
    MemberExpression(p) { const n = p.node; if (!n.computed && n.property.type === 'Identifier' && n.property.name.length < 40) keys.add(n.property.name); },
    ObjectProperty(p) { if (!p.node.computed && p.node.key.type === 'Identifier') keys.add(p.node.key.name); },
  });
  return {strings: [...strings].slice(0, 24), numbers: [...numbers].slice(0, 12), keys: [...keys].filter(k => !['length', 'map', 'filter', 'push', 'join', 'then', 'prototype'].includes(k)).slice(0, 10)};
}

export function probesV2(unit, arity, seed) {
  const probes = contextualProbes(unit, arity, seed);
  const add = args => probes.push({target: 'module.exports', args});
  // Literal-guided probes: the constants a unit compares or switches on, as bare arguments and as property values.
  const primary = unit.compiled_units.find(u => u.primary !== false);
  const {strings, numbers, keys} = literalsOf(primary.code);
  const literals = [...strings, ...numbers];
  const slots = Math.max(1, arity);
  for (const literal of literals) {
    for (let at = 0; at < Math.min(slots, 3); at++) add(Array.from({length: slots}, (_, i) => i === at ? literal : (i === 0 ? {id: 'x', name: 'n'} : 'v')));
    for (const key of keys.slice(0, 6)) {
      add(Array.from({length: slots}, (_, i) => i === 0 ? {[key]: literal} : undefined));
      add(Array.from({length: slots}, (_, i) => i === 0 ? {[key]: literal, id: 'x', name: 'n', type: literal} : 'v'));
    }
  }
  if (literals.length > 1 && arity >= 2) for (let i = 0; i < Math.min(literals.length, 8); i++) add([literals[i], literals[(i + 1) % literals.length], ...Array(arity - 2).fill(null)]);
  const n = Math.max(1, arity);
  const values = BOUNDARY();
  for (const value of values) {
    add(Array.from({length: n}, () => value));
    if (arity > 1) add(Array.from({length: arity}, (_, i) => values[(values.indexOf(value) + i * 5) % values.length]));
  }
  // Aliasing: the same object in several positions, and the same array both searched and returned.
  const shared = {id: 'shared', name: 'Shared', children: [{id: 'inner', name: 'Inner', children: []}]};
  if (arity >= 1) add(Array.from({length: n}, () => shared));
  if (arity >= 2) add([[shared], shared.id, ...Array(arity - 2).fill([shared])]);
  // First argument empty/undefined with later arguments populated (optional-parameter handling).
  for (const first of [undefined, null, '', 0, false]) if (arity >= 2) add([first, ...Array.from({length: arity - 1}, (_, i) => ({id: 'k' + i, name: 'n' + i}))]);
  const seen = new Set();
  return probes.filter(p => { const key = JSON.stringify(p.args); if (seen.has(key)) return false; seen.add(key); return true; });
}

/**
 * AST-guided compiled probe pack v3 (opt-in, plan §16/Workstream C; never alters frozen probesV2 cases).
 * Extracts nested member chains (`a.b.c`), destructured parameter keys, array/string/number method usage,
 * and numeric comparison thresholds directly from the compiled primary AST (zero authored source).
 */
export function astHintsOf(code) {
  const paths = [], destructured = new Set(), arrayKeys = new Set(), stringKeys = new Set(), numThresholds = new Set();
  const ARRAY_METHODS = new Set(['map', 'filter', 'forEach', 'reduce', 'some', 'every', 'find', 'findIndex', 'flatMap', 'slice', 'push', 'includes', 'join']);
  const STRING_METHODS = new Set(['trim', 'split', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'replace', 'match', 'substring', 'padStart']);
  let ast;
  try { ast = parse('(' + code + ')', {sourceType: 'script'}); } catch { try { ast = parse('var ' + code + ';', {sourceType: 'script'}); } catch { return {paths: [], destructured: [], arrayKeys: [], stringKeys: [], numThresholds: []}; } }
  const chainOf = node => {
    const parts = [];
    let cur = node;
    while (cur && cur.type === 'MemberExpression' && !cur.computed && cur.property.type === 'Identifier') {
      parts.unshift(cur.property.name);
      cur = cur.object;
    }
    return {root: cur?.type === 'Identifier' ? cur.name : null, parts};
  };
  traverse(ast, {
    ObjectPattern(p) {
      for (const prop of p.node.properties) {
        if (prop.type === 'ObjectProperty' && !prop.computed && prop.key.type === 'Identifier') destructured.add(prop.key.name);
      }
    },
    MemberExpression(p) {
      if (p.parentPath.isMemberExpression() && p.parent.object === p.node) return;
      const {root, parts} = chainOf(p.node);
      const full = root && destructured.has(root) ? [root, ...parts] : parts;
      if (full.length >= 2 && full.length <= 4) {
        const last = full.at(-1);
        if (ARRAY_METHODS.has(last)) arrayKeys.add(full.at(-2));
        else if (STRING_METHODS.has(last)) stringKeys.add(full.at(-2));
        else paths.push(full);
      } else if (full.length === 1 && p.parentPath.isCallExpression() && p.parent.callee === p.node) {
        if (ARRAY_METHODS.has(full[0])) arrayKeys.add('__root__');
        if (STRING_METHODS.has(full[0])) stringKeys.add('__root__');
      } else if (parts.length === 1 && root && destructured.has(root) && p.parentPath.isCallExpression() && p.parent.callee === p.node) {
        if (ARRAY_METHODS.has(parts[0])) arrayKeys.add(root);
        if (STRING_METHODS.has(parts[0])) stringKeys.add(root);
      }
    },
    BinaryExpression(p) {
      if (!['<', '<=', '>', '>=', '===', '!==', '==', '!='].includes(p.node.operator)) return;
      for (const side of [p.node.left, p.node.right]) {
        if (side.type === 'NumericLiteral' && Number.isFinite(side.value) && Math.abs(side.value) < 1e7) numThresholds.add(side.value);
      }
    },
  });
  return {
    paths: paths.slice(0, 12),
    destructured: [...destructured].slice(0, 16),
    arrayKeys: [...arrayKeys].slice(0, 8),
    stringKeys: [...stringKeys].slice(0, 8),
    numThresholds: [...numThresholds].slice(0, 8),
  };
}

function setNested(obj, pathParts, leaf) {
  let cur = obj;
  for (let i = 0; i < pathParts.length - 1; i++) {
    const k = pathParts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  const last = pathParts.at(-1);
  if (!(last in cur)) cur[last] = leaf;
}

export function probesV3(unit, arity, seed) {
  const probes = probesV2(unit, arity, seed);
  const add = args => probes.push({target: 'module.exports', args});
  const primary = unit.compiled_units.find(u => u.primary !== false);
  const {strings, numbers, keys} = literalsOf(primary.code);
  const {paths, destructured, arrayKeys, stringKeys, numThresholds} = astHintsOf(primary.code);
  const slots = Math.max(1, arity);
  const allKeys = [...new Set([...destructured, ...keys])].slice(0, 16);

  // Build rich composite objects matching all destructured keys and nested member chains.
  const baseNum = numThresholds[0] ?? numbers[0] ?? 1;
  if (allKeys.length || paths.length) {
    for (let variant = 0; variant < 4; variant++) {
      const rich = {};
      for (let i = 0; i < allKeys.length; i++) {
        const k = allKeys[i];
        if (arrayKeys.includes(k)) rich[k] = variant === 0 ? [] : [{id: '1', name: strings[0] ?? 'a', value: baseNum - 1}, {id: '2', name: strings[1] ?? 'b', value: baseNum + 1}];
        else if (stringKeys.includes(k)) rich[k] = strings[(i + variant) % Math.max(1, strings.length)] ?? (variant % 2 ? 'sample-text' : '');
        else if (variant === 0) rich[k] = strings[i % Math.max(1, strings.length)] ?? 'v' + i;
        else if (variant === 1) rich[k] = numbers[i % Math.max(1, numbers.length)] ?? (i + 1);
        else if (variant === 2) rich[k] = i % 2 === 0;
        else rich[k] = null;
      }
      for (const p of paths) {
        const leaf = arrayKeys.includes(p.at(-1)) ? [strings[0] ?? 'x', baseNum + 1]
          : stringKeys.includes(p.at(-1)) ? (strings[variant % Math.max(1, strings.length)] ?? 'val')
          : (variant === 0 ? (strings[0] ?? 'val') : variant === 1 ? baseNum + 1 : variant === 2 ? baseNum - 1 : 0);
        setNested(rich, p, leaf);
      }
      add(Array.from({length: slots}, (_, idx) => idx === 0 ? rich : (idx === 1 ? (strings[variant % Math.max(1, strings.length)] ?? variant) : rich)));
      if (arrayKeys.includes('__root__')) add(Array.from({length: slots}, (_, idx) => idx === 0 ? [rich, {...rich, id: '2'}] : (strings[0] ?? 'k')));
    }
  }
  // Numeric threshold boundary probes (n - 1, n, n + 1, -n) for branch coverage and mutation sensitivity.
  for (const t of numThresholds) {
    for (const v of [t - 1, t, t + 1]) {
      add(Array.from({length: slots}, (_, i) => i === 0 ? v : (i === 1 ? t : 0)));
      if (allKeys.length) add(Array.from({length: slots}, (_, i) => i === 0 ? {[allKeys[0]]: v, id: 'x'} : v));
    }
  }
  const seen = new Set();
  return probes.filter(p => { const key = JSON.stringify(p.args); if (seen.has(key)) return false; seen.add(key); return true; });
}
