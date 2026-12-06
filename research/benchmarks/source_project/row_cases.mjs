/**
 * Behavior oracles for TRAINING rows (plan C3, B3 "behavior-verified teacher subset").
 *
 * A training row already carries everything the oracle needs in its learner input: the
 * primary carrier, its executable closure, and the contract. This module rebuilds the oracle
 * from the row alone (no authored text), qualifies it with the same bars as the development
 * cases (reference exercised, deterministic, primary-mutation sensitive) and checks any
 * candidate on the SELECTION pools (11 and 97). The sealed pool 4099 is never used here.
 *
 * Rows whose reference cannot run (imports, async/generator, receivers, unsolvable closures)
 * are `ineligible`, never counted as verified.
 */
import {withEffects} from '../oss_source/effectful_check.mjs';
import {usefulObservations, mutations} from '../oss_source/callable.mjs';
import {buildReference, buildProgram, execute, gradeUnit, primaryStatement, withAsyncEffects} from './unit_grade.mjs';
import {REQUEST_KEYS} from './grade_linked.mjs';
import {probesV2, probesV3} from './probes.mjs';
import {detectJsxRuntime, stubDeclarations, JSX_RECORDER} from './jsx_runtime.mjs';

import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {ES_BUILTINS, BROWSER_GLOBALS, NODE_GLOBALS} from '../../context_graph.mjs';
const traverse = traverseModule.default || traverseModule;

/** Names a program (closure units, then the primary) references without binding them, excluding ambient runtime names. */
export function freeOutsideNames(support, primaryJs) {
  const text = support.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : u.code).join('\n') + '\n' + primaryJs;
  const free = new Set();
  try {
    const ast = parse(text, {sourceType: 'script', allowReturnOutsideFunction: true});
    traverse(ast, {ReferencedIdentifier(p) { const n = p.node.name; if (!p.scope.hasBinding(n, true) && !ES_BUILTINS.has(n) && !BROWSER_GLOBALS.has(n) && !NODE_GLOBALS.has(n) && n !== 'undefined' && n !== 'arguments') free.add(n); }});
  } catch {}
  return [...free].sort();
}

/** Local binding names declared by import statements (units and public_imports). */
export function importLocals(user) {
  const names = new Set();
  const texts = [...(user.public_imports ?? []), ...user.compiled_units.filter(u => u.kind === 'ImportDeclaration').map(u => u.code)];
  for (const text of texts) {
    try { for (const node of parse(text, {sourceType: 'module'}).program.body) if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) names.add(spec.local.name); } catch {}
  }
  return names;
}

export const POOLS = [11, 97];
/** Deterministic recording stand-in for a binding defined outside the unit (an import, or an outside name with no executable definition). */
export const STUB_PRELUDE = `var __stubCache=new Map();function __mkStub(name){if(__stubCache.has(name))return __stubCache.get(name);var f=function(){};var q=new Proxy(f,{get:function(t,k){if(k===Symbol.toPrimitive)return function(){return 0};if(k==='then'||typeof k==='symbol')return undefined;if(k==='toJSON')return function(){return '[stub '+name+']'};return __mkStub(name+'.'+String(k))},apply:function(t,th,a){console.log('[stub-call]',name,JSON.stringify(a.map(function(x){return typeof x==='function'?'[fn]':x})));return __mkStub(name+'()')},construct:function(){return __mkStub('new '+name)},has:function(){return true}});__stubCache.set(name,q);return q}`;
const terminated = code => /[;}]\s*$/.test(code) ? code : code + ';';

/** Executable support units from a row's compiled units (everything but the primary; imports cannot run). */
export function supportFromUser(user) {
  const units = user.compiled_units.filter(u => !u.primary);
  const imports = units.filter(u => u.kind === 'ImportDeclaration');
  const support = units.filter(u => u.kind !== 'ImportDeclaration').sort((a, b) => a.emission_order - b.emission_order)
    .map(u => ({kind: u.kind, declaration_kind: u.declaration_kind ?? null, code: u.kind !== 'variable_declarator' ? terminated(u.code) : u.code}));
  return {support, imports: imports.length};
}

/**
 * Observations that show the reference doing something the probes can discriminate: returned values, plus (for
 * effect-only units) argument mutation and calls into stubbed outside bindings.
 */
const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const decode = v => v === null || typeof v !== 'object' ? v : v.$type === 'array' ? v.value.map(decode) : v.$type === 'object' ? Object.fromEntries(v.value.map(([k, x]) => [k, decode(x)])) : '[' + v.$type + ']';
export function exercise(run, probes) {
  const out = usefulObservations(run);
  (run.functionResults ?? []).forEach(row => {
    try {
      const fields = Object.fromEntries(row.value.value);
      const before = JSON.stringify(canon(row.args)), after = JSON.stringify(canon(decode(fields.argsAfter)));
      if (fields.ok === true && !before.includes('$type') && before !== after) out.push('mutates:' + after.slice(0, 200));
    } catch {}
  });
  for (const entry of run.logs ?? []) if (entry[0] === 'log' && entry[1] === '[stub-call]') out.push('stub:' + entry[2] + entry[3]);
  return out;
}

/**
 * Qualify a row as a behavior case. Returns {ok:false, reason} or {ok:true, oracle, strength}.
 *   options.jsx  (default true) model the unit's JSX runtime from its compiled evidence (jsx_runtime.mjs): factory calls of the
 *                reference are recorded canonically and candidate JSX is routed into the same factory. `{jsx: false}` reproduces the
 *                earlier oracle exactly (no `jsxRuntime` field; JSX candidates are then ineligible as `jsx_runtime_unmodeled`).
 *   options.decoderGate  'any' (default, the historical gate): any stubbed `_0x…` name makes the row unverifiable. 'call': only a stubbed `_0x…` name that is
 *                called with a numeric literal first argument (directly or through const aliases) does, i.e. a real string-array decoder; renamed
 *                imports of an obfuscated bundle no longer block a row. Opt-in: historical qualifications are unchanged.
 */
export function rowToOracle(row, {jsx = true, decoderGate = 'any', allowAsync = false, probePack = 'v2', modelCompilerCache = false} = {}) {
  const user = row.user ?? JSON.parse(row.messages[1].content);
  const primaryUnit = user.compiled_units.find(u => u.primary);
  if (!primaryUnit) return {ok: false, reason: 'no_primary_unit'};
  const {support, imports} = supportFromUser(user);
  let primary;
  try { primary = primaryStatement(primaryUnit.code, {allowAnonymous: true}); } catch { return {ok: false, reason: 'named_primary_carrier_required'}; }
  if (primary.generator || (primary.async && !allowAsync)) return {ok: false, reason: 'async_or_generator'};
  const asyncMode = Boolean(primary.async && allowAsync);
  const effects = asyncMode ? withAsyncEffects : withEffects;
  const probesFor = probePack === 'v3' ? probesV3 : probesV2;
  if (primary.arity > 6) return {ok: false, reason: 'arity_above_6'};
  // Outside names with no executable definition (imports, definitions the context could not include) are replaced by
  // recording stubs: reference and candidate then run against the same deterministic stand-ins, and every call into
  // them (name and arguments) is an observable effect that the candidate must reproduce. Only names the program
  // actually leaves free are stubbed, so a chunk-level import that the primary (or a closure unit) shadows is untouched.
  const stubbed = freeOutsideNames(support, primary.js);
  // An obfuscator's string-array decoder returns property names; a recording stub in its place makes the reference meaningless.
  if (decoderGate === 'call' ? decoderShapedStub(stubbed, support, primary.js) : stubbed.some(n => /^_0x[0-9a-f]+$/i.test(n))) return {ok: false, reason: 'stubbed_obfuscator_decoder'};
  const jsxRuntime = jsx ? detectJsxRuntime({supportText: support.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : u.code).join('\n'), primaryText: primary.js, modelCompilerCache}) : null;
  const recordsFactory = jsxRuntime?.status === 'modeled' && jsxRuntime.callees.some(text => stubbed.includes(text.split('.')[0]));
  if (stubbed.length) support.unshift({kind: 'stub_prelude', declaration_kind: null, code: STUB_PRELUDE + '\n' + (recordsFactory ? JSX_RECORDER + '\n' : '') + stubDeclarations(stubbed, jsxRuntime)});
  const executionMode = user.execution_mode ?? 'sloppy';
  const oracle = {primaryCode: primaryUnit.code, support, interfaceNames: [...(user.external_bindings ?? [])].sort(), executionMode, arity: primary.arity, imports,
    entryName: primary.name, stubbed, sealedSeed: 4099, selectionSeeds: POOLS,
    ...(asyncMode ? {asyncMode: true} : {}),
    ...(probePack !== 'v2' ? {probePack} : {}),
    ...(jsxRuntime ? {jsxRuntime: storedRuntime(jsxRuntime)} : {})};
  const unit = {unit_kind: 'function', compiled_units: [{code: primaryUnit.code, primary: true}]};
  const strength = {};
  for (const seed of POOLS) {
    const probes = probesFor(unit, primary.arity, seed);
    const reference = buildReference({primaryCode: primaryUnit.code, closure: support, executionMode, probes, withEffects: effects, allowAnonymous: true});
    if (!reference.run.ok) return {ok: false, reason: imports ? 'reference_needs_imports' : 'reference_execution_excluded', detail: reference.run.error ?? null};
    const useful = exercise(reference.run, probes);
    if (useful.length < 3 || new Set(useful).size < 2) return {ok: false, reason: 'reference_not_exercised'};
    const again = execute(effects(reference.program), probes);
    if (!again.ok || again._sig !== reference.signature) return {ok: false, reason: 'reference_nondeterministic'};
    strength[seed] = {probes: probes.length, useful: useful.length, distinct: new Set(useful).size};
  }
  // Primary-mutation sensitivity on pool 11: constant or insensitive probes earn no verification credit.
  let detected = false, tried = 0;
  const probes11 = probesFor(unit, primary.arity, POOLS[0]);
  const reference11 = buildReference({primaryCode: primaryUnit.code, closure: support, executionMode, probes: probes11, withEffects: effects, allowAnonymous: true});
  let mutants = [];
  try { mutants = mutations(primary.fnSource, 'js').slice(0, 10); } catch { mutants = []; }
  for (const m of mutants) {
    try {
      const js = primary.js.replace(primary.fnSource, () => m);
      const run = execute(effects(buildProgram({closure: support, candidateJs: js, entry: primary.name, executionMode})), probes11);
      tried++;
      if (run.ok && run._sig !== reference11.signature) { detected = true; break; }
    } catch {}
  }
  if (tried && !detected) return {ok: false, reason: 'probes_not_mutation_sensitive'};
  return {ok: true, oracle, strength: {...strength, mutationsTried: tried, primaryMutationDetected: detected}};
}

/** The runtime decision as stored in an oracle (evidence is dropped; it is recomputable from the closure). */
const storedRuntime = ({status, style, jsx, jsxs, callees, kind, basis, compilerCacheCallees}) => ({status, ...(kind ? {kind} : {}), ...(style ? {style, jsx, jsxs, callees, basis} : {}), ...(compilerCacheCallees ? {compilerCacheCallees} : {})});

/** Checker bound to one oracle; reference signatures per pool are computed once. */
export function makeChecker(oracle, language) {
  const unit = {unit_kind: 'function', compiled_units: [{code: oracle.primaryCode, primary: true}]};
  const compiledPrimary = primaryStatement(oracle.primaryCode, {allowAnonymous: true}).js;
  const effects = oracle.asyncMode ? withAsyncEffects : withEffects;
  const probesFor = oracle.probePack === 'v3' ? probesV3 : probesV2;
  const pools = {};
  for (const seed of POOLS) {
    const probes = probesFor(unit, oracle.arity, seed);
    const reference = buildReference({primaryCode: oracle.primaryCode, closure: oracle.support, executionMode: oracle.executionMode, probes, withEffects: effects, allowAnonymous: true});
    pools[seed] = {probes, signature: reference.signature, results: reference.run.functionResults, logs: reference.run.logs};
  }
  const spec = seed => ({unitKind: 'function', language, interfaceNames: oracle.interfaceNames, closure: oracle.support, executionMode: oracle.executionMode,
    referenceSignature: pools[seed].signature, referenceResults: pools[seed].results, referenceLogs: pools[seed].logs, probes: pools[seed].probes, withEffects: effects, compiledPrimary, requestKeys: REQUEST_KEYS,
    ...(oracle.asyncMode ? {asyncMode: true} : {}),
    ...(oracle.jsxRuntime ? {jsxRuntime: oracle.jsxRuntime} : {})});
  /** Judge one raw response on pool 11, then (if it passes) on the independent pool 97. */
  return function check(raw, {feedback = true, tokens = null, maxTokens = null} = {}) {
    const first = gradeUnit(raw, {...spec(11), tokens, maxTokens});
    let second = null;
    if (first.passed) second = gradeUnit(raw, spec(97));
    const accepted = Boolean(first.passed && second?.passed);
    // JSX candidates compile to the grader's default runtime (React.createElement), which the project's own factory
    // (e.g. an automatic-runtime `jsx` import) does not match: that is a grader gap, not a model fault, so it is
    // reported as unverifiable rather than as a linkage failure.
    const stage = first.stages?.linkage;
    // With a JSX runtime model, an unmodelable runtime is named (`jsx_runtime_unsupported:<kind>`), not folded into a linkage failure.
    if (!first.passed && first.failedAt === 'linkage' && typeof stage?.reason === 'string' && stage.reason.startsWith('jsx_runtime_unsupported:')) {
      return {accepted: false, ineligible: stage.reason, failedAt: null, framing: first.framing, restored: false, entry: first.entry};
    }
    if (!first.passed && first.failedAt === 'linkage' && stage?.reason === 'unresolved_dependency' && (stage.names ?? []).every(n => n === 'React')) {
      return {accepted: false, ineligible: 'jsx_runtime_unmodeled', failedAt: null, framing: first.framing, restored: false, entry: first.entry};
    }
    const failed = !first.passed ? first : second && !second.passed ? second : null;
    const out = {accepted, failedAt: failed?.failedAt ?? null, framing: first.framing, restored: Boolean(first.restored), restoration: first.restoration ?? null, entry: first.entry,
      pool: failed === second && second ? 97 : 11};
    if (failed && feedback) {
      const stage = failed.stages[failed.failedAt] ?? {};
      out.reason = stage.reason ?? null;
      out.feedback = {failed_stage: failed.failedAt, reason: stage.reason ?? null};
      if (stage.names) out.feedback.names = stage.names;
      if (stage.problems) out.feedback.problems = stage.problems.slice(0, 3);
      if (stage.counterexamples?.length) out.feedback.counterexamples = stage.counterexamples.slice(0, 3);
      if (stage.effect_counterexamples?.length) out.feedback.effect_counterexamples = stage.effect_counterexamples.slice(0, 3);
      if (failed.failedAt === 'linkage' && stage.reason === 'unresolved_dependency') out.feedback.hint = 'Reference outside bindings only by their exact emitted names listed in external_bindings.';
      else if (failed.failedAt === 'linkage' && stage.reason === 'no_function_declared') out.feedback.hint = 'Declare the primary function using function/const/let/var or export; bare assignments (name = (...) => ...) are not declarations.';
      else if (failed.failedAt === 'linkage' && stage.reason === 'redefines_supplied_binding') out.feedback.hint = 'Do not redeclare names already listed in external_bindings; reference them directly.';
      else if (failed.failedAt === 'linkage' && stage.reason === 'ambiguous_entry') out.feedback.hint = 'Export the primary function or set suggested_name to its exact declared identifier.';
    } else if (failed) out.reason = (failed.stages[failed.failedAt] ?? {}).reason ?? null;
    return out;
  };
}

/** Narrowed gate (`decoderGate: 'call'`): a stubbed outside name that is called with a numeric literal first argument, directly or through const aliases, looks like a decoder. */
function decoderShapedStub(stubbed, support, primaryJs) {
  const hex = new Set(stubbed.filter(n => /^_0x[0-9a-f]+$/i.test(n)));
  if (!hex.size) return false;
  const text = support.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : u.code).join('\n') + '\n' + primaryJs;
  let found = false;
  try {
    const ast = parse(text, {sourceType: 'script', allowReturnOutsideFunction: true});
    traverse(ast, {CallExpression(p) {
      if (found || p.node.callee.type !== 'Identifier') return;
      const first = p.node.arguments[0];
      if (!first || !(first.type === 'NumericLiteral' || (first.type === 'UnaryExpression' && first.argument.type === 'NumericLiteral'))) return;
      let name = p.node.callee.name, scope = p.scope;
      for (let i = 0; name && i < 8; i++) {
        const b = scope.getBinding(name);
        if (!b) break;
        if (b.path.isVariableDeclarator() && b.path.node.init?.type === 'Identifier') { name = b.path.node.init.name; scope = b.path.scope; } else { name = null; }
      }
      if (name && hex.has(name)) found = true;
    }});
  } catch { return true; }
  return found;
}
