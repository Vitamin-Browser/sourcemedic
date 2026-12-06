/**
 * Deterministic string-array resolution for compiled units (obfuscator front-end).
 *
 * javascript-obfuscator replaces string literals with calls to a decoder (`_0x41fef4(0x1d9)`, usually through
 * const aliases of a decoder function) over a rotated, shuffled, base64-encoded string array. A language model cannot
 * run that machinery in its head, and the supplied helper units cost thousands of input tokens, so the literals of the
 * authored target are unrecoverable from the input as posed. This module evaluates the decoder inside the project's OS
 * sandbox (service/src/isolated_execution.mjs through executeInParitySandbox, the same `execute` boundary the unit
 * grader uses: bubblewrap, no network or filesystem, hard timeout), replaces every decoder call that has literal
 * arguments by the string it evaluates to, folds the `'a'+'b'` chains that string splitting produced, removes alias
 * declarations that are no longer referenced, and drops the string-array / rotation / decoder / alias helper units only
 * when no retained unit references them any more. Control-flow flattening is left alone (that is the model's job).
 *
 * Soundness stance (what is and is not proven):
 *   - every replaced call was evaluated twice in fresh sandbox processes, in opposite call order, with the rotation
 *     IIFE executed first; a call whose value is not a string, differs between the runs, throws, or sits in top-level
 *     code emitted before the rotation is left untouched and counted as unresolved;
 *   - a helper unit is dropped only after a scope-aware reference check over every retained unit (units that do not
 *     parse are treated as referencing everything they mention textually);
 *   - checkEquivalence() additionally runs the original and the rewritten row through the row-oracle layout on the
 *     SELECTION probe pools (11 and 97, never 4099) and compares return values, argument mutation and stub-call logs.
 *   That is verification on probes, not a proof for unexercised branches; the report keeps the two kinds apart.
 *
 * resolveStringArrays() is deterministic (no clock, randomness or iteration over unordered input) and idempotent.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {executeInParitySandbox} from '../../../service/src/runtime_parity_verifier.mjs';
import {ES_BUILTINS, BROWSER_GLOBALS, NODE_GLOBALS} from '../../context_graph.mjs';
import {withEffects} from '../oss_source/effectful_check.mjs';
import {buildReference, primaryStatement} from './unit_grade.mjs';
import {rowToOracle, supportFromUser, freeOutsideNames, STUB_PRELUDE, POOLS, exercise} from './row_cases.mjs';
import {probesV2} from './probes.mjs';
const traverse = traverseModule.default || traverseModule;

export const TOOL_NAME = 'string-array-resolution';
export const TOOL_VERSION = 1;

const HEX_NAME = /^_0x[0-9a-f]+$/i;
const DEFAULTS = {timeoutMs: 1500, batchSize: 250, fold: true, executionMode: 'sloppy', maxRounds: 3, execute: null};

/* ------------------------------------------------------------------------------------------------ text helpers */

/** Deterministic single-quoted JavaScript string literal; printable non-ASCII is kept readable, everything fragile is escaped. */
export function quoteString(value) {
  let out = "'";
  const s = String(value);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i), ch = s[i];
    if (ch === '\\') out += '\\\\';
    else if (ch === "'") out += "\\'";
    else if (c === 10) out += '\\n';
    else if (c === 13) out += '\\r';
    else if (c === 9) out += '\\t';
    else if (c === 8) out += '\\b';
    else if (c === 12) out += '\\f';
    else if (c === 11) out += '\\v';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) out += '\\x' + c.toString(16).padStart(2, '0');
    else if (c === 0x2028 || c === 0x2029 || c === 0xfeff) out += '\\u' + c.toString(16).padStart(4, '0');
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { out += ch + s[i + 1]; i++; } else out += '\\u' + c.toString(16);
    } else if (c >= 0xdc00 && c <= 0xdfff) out += '\\u' + c.toString(16);
    else out += ch;
  }
  return out + "'";
}

const terminated = code => /[;}]\s*$/.test(code) ? code : code + ';';
const unitStatement = u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : terminated(String(u.code));

function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '', at = 0;
  for (const e of sorted) {
    if (e.start < at) continue; // overlapping edits are dropped, never merged: the original text stays
    out += text.slice(at, e.start) + e.text; at = e.end;
  }
  return out + text.slice(at);
}

/* ------------------------------------------------------------------------------------------------ unit analysis */

function wrapCandidates(unit) {
  const code = String(unit.code ?? '');
  if (unit.kind === 'ImportDeclaration') return [{text: code, prefix: 0, suffix: 0, modules: true}];
  if (unit.kind === 'variable_declarator') { const head = `${unit.declaration_kind || 'var'} `; return [{text: head + code + ';', prefix: head.length, suffix: 1}]; }
  return [{text: code, prefix: 0, suffix: 0}, {text: `var ${code};`, prefix: 4, suffix: 1}, {text: `var __sr_c=(${code});`, prefix: 12, suffix: 2}];
}

function parseWrapped(wrap) {
  for (const sourceType of wrap.modules ? ['module'] : ['script', 'module']) {
    try { return parse(wrap.text, {sourceType, allowReturnOutsideFunction: true}); } catch { /* try the next reading */ }
  }
  return null;
}

function programScope(ast) {
  let scope = null;
  traverse(ast, {Program(p) { scope = p.scope; p.stop(); }});
  return scope;
}

function analyze(unit, index) {
  const a = {index, unit, imported: unit.kind === 'ImportDeclaration', parsed: false, ast: null, scope: null, wrap: null, names: new Set(), refs: null};
  for (const wrap of wrapCandidates(unit)) {
    const ast = parseWrapped(wrap);
    if (!ast) continue;
    a.ast = ast; a.wrap = wrap; a.parsed = true;
    if (a.imported) {
      for (const node of ast.program.body) if (node.type === 'ImportDeclaration') for (const s of node.specifiers) a.names.add(s.local.name);
    } else {
      a.scope = programScope(ast);
      for (const name of Object.keys(a.scope.bindings)) a.names.add(name);
    }
    break;
  }
  return a;
}

/** Names a unit references without binding them (outside names, ambient globals included). */
function freeRefs(a) {
  if (a.refs) return a.refs;
  const refs = new Set();
  if (a.parsed && !a.imported) {
    traverse(a.ast, {ReferencedIdentifier(p) { if (!p.scope.hasBinding(p.node.name, true)) refs.add(p.node.name); }});
  }
  return a.refs = refs;
}

/** Does unit text mention a name (conservative fallback for units that do not parse). */
const mentions = (unit, name) => String(unit.code ?? '').includes(name);

function* descend(node) {
  if (!node || typeof node.type !== 'string') return;
  yield node;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'extra' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) yield* descend(child);
    else if (value && typeof value.type === 'string') yield* descend(value);
  }
}
const isStringArrayNode = n => n?.type === 'ArrayExpression' && n.elements.length >= 2 && n.elements.every(e => e?.type === 'StringLiteral');
const containsStringArray = node => { for (const n of descend(node)) if (isStringArrayNode(n)) return true; return false; };
const isFn = n => n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');

function stringArrayBinding(binding) {
  const p = binding.path;
  if (p.isFunctionDeclaration()) return p.node.params.length === 0 && containsStringArray(p.node.body);
  if (p.isVariableDeclarator()) {
    const init = p.node.init;
    return isStringArrayNode(init) || (isFn(init) && init.params.length === 0 && containsStringArray(init.body));
  }
  return false;
}

/** The single top-level function a unit declares, if it declares exactly one: {name, params}. */
function singleFunction(a) {
  const body = a.ast.program.body;
  if (body.length !== 1) return null;
  const s = body[0];
  if (s.type === 'FunctionDeclaration' && s.id) return {name: s.id.name, params: s.params.length};
  if (s.type === 'VariableDeclaration' && s.declarations.length === 1) {
    const d = s.declarations[0];
    if (d.id.type === 'Identifier' && isFn(d.init)) return {name: d.id.name, params: d.init.params.length};
  }
  return null;
}

/**
 * Find the string-array machinery among analysed units:
 *   arrays     zero-parameter function (or variable) holding a literal string array
 *   decoders   one function, at least one parameter, that references an array
 *   rotations  unit made only of expression statements that reference an array (the rotation IIFE)
 *   aliases    top-level `const a = <decoder or alias>` units
 * The unit flagged primary is never machinery. Returns null when nothing looks like an obfuscator string array.
 */
function detectMachinery(analyses) {
  const candidates = analyses.filter(a => a.parsed && !a.imported && !a.unit.primary);
  const found = new Map();
  for (const a of candidates) for (const [name, binding] of Object.entries(a.scope.bindings)) if (stringArrayBinding(binding)) found.set(name, a.index);
  if (!found.size) return null;
  const isRotation = a => a.ast.program.body.length > 0 && a.ast.program.body.every(s => s.type === 'ExpressionStatement');
  const touches = (a, names) => { const refs = freeRefs(a); return [...names].some(n => refs.has(n)); };
  // An array counts as obfuscator machinery only when its name is hexadecimal (the obfuscator default) or a rotation IIFE takes it as
  // an argument: an authored constant array, or an authored array-and-lookup pair, is an ordinary unit and is never rewritten or dropped.
  const rotated = new Set();
  for (const a of candidates) if (isRotation(a)) for (const name of found.keys()) if (freeRefs(a).has(name)) rotated.add(name);
  const arrays = new Map([...found].filter(([name]) => HEX_NAME.test(name) || rotated.has(name)));
  if (!arrays.size) return null;
  const arrayUnits = new Set(arrays.values());
  const decoders = new Map(), rotations = [], aliasUnits = new Map();
  for (const a of candidates) {
    if (arrayUnits.has(a.index) || !touches(a, arrays.keys())) continue;
    const fn = singleFunction(a);
    if (fn && fn.params >= 1) decoders.set(fn.name, a.index);
    else if (isRotation(a)) rotations.push(a.index);
  }
  if (!decoders.size) return null;

  const owner = new Map(); // top-level name -> {analysis, binding}
  for (const a of analyses) if (a.parsed && !a.imported) for (const [name, binding] of Object.entries(a.scope.bindings)) if (!owner.has(name)) owner.set(name, {analysis: a, binding});
  const imported = new Set(analyses.filter(a => a.imported).flatMap(a => [...a.names]));
  const decoderNames = new Set(decoders.keys());

  function viaBinding(binding, name, depth) {
    if (depth > 8) return null;
    const p = binding.path;
    if (decoderNames.has(name) && binding.scope.path.isProgram() && (p.isFunctionDeclaration() || (p.isVariableDeclarator() && isFn(p.node.init)))) return name;
    if (p.isVariableDeclarator() && binding.constant && p.node.id.type === 'Identifier' && p.node.init?.type === 'Identifier') {
      return resolveName(p.node.init.name, p.scope, depth + 1);
    }
    return null;
  }
  function resolveName(name, scope, depth = 0) {
    const local = scope.getBinding(name);
    if (local) return viaBinding(local, name, depth);
    if (imported.has(name)) return null;
    const global = owner.get(name);
    return global ? viaBinding(global.binding, name, depth) : null;
  }

  // Alias units: a top-level declaration whose initializer resolves to a decoder, chains across units included.
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of candidates) {
      if (aliasUnits.has(a.index) || a.ast.program.body.length !== 1) continue;
      const s = a.ast.program.body[0];
      if (s.type !== 'VariableDeclaration' || s.declarations.length !== 1) continue;
      const d = s.declarations[0];
      if (d.id.type !== 'Identifier' || d.init?.type !== 'Identifier') continue;
      if (resolveName(d.init.name, a.scope) && !decoders.has(d.id.name)) { aliasUnits.set(a.index, d.id.name); grew = true; }
    }
  }
  const rotationOrder = rotations.map(i => analyses[i].unit.emission_order);
  const unitSet = new Set([...arrays.values(), ...decoders.values(), ...rotations, ...aliasUnits.keys()]);
  return {arrays, decoders, rotations, aliasUnits, unitSet, resolve: resolveName, imported,
    lastRotationOrder: rotationOrder.length ? Math.max(...rotationOrder) : -Infinity};
}

/**
 * Obfuscator-named free callees that look like decoders (`_0x1a2b(0x10)`, through local const aliases) but are defined by no unit
 * and no import: the decoder was left out of the row's context, so the literals cannot be recovered here.
 */
function missingDecoderCandidates(analyses) {
  const declared = new Set(), imported = new Set();
  for (const a of analyses) if (a.parsed) for (const name of a.names) (a.imported ? imported : declared).add(name);
  const found = new Set();
  for (const a of analyses) {
    if (!a.parsed || a.imported) continue;
    traverse(a.ast, {
      CallExpression(p) {
        const callee = p.node.callee, first = p.node.arguments[0];
        if (callee.type !== 'Identifier' || !first) return;
        if (!(first.type === 'NumericLiteral' || (first.type === 'UnaryExpression' && first.argument.type === 'NumericLiteral'))) return;
        let name = callee.name, scope = p.scope;
        for (let hops = 0; name; hops++) {
          const binding = scope.getBinding(name);
          if (!binding) break;
          if (hops > 6 || !(binding.path.isVariableDeclarator() && binding.constant && binding.path.node.init?.type === 'Identifier')) { name = null; break; }
          name = binding.path.node.init.name; scope = binding.path.scope;
        }
        if (name && HEX_NAME.test(name) && !declared.has(name) && !imported.has(name)) found.add(name);
      },
    });
  }
  return [...found].sort();
}

/* ------------------------------------------------------------------------------------------------ call collection */

function literalArgs(args) {
  if (!args.length) return null;
  const out = [];
  for (const arg of args) {
    if (arg.type === 'NumericLiteral' || arg.type === 'StringLiteral') out.push(arg.value);
    else if (arg.type === 'UnaryExpression' && (arg.operator === '-' || arg.operator === '+') && arg.argument.type === 'NumericLiteral') out.push(arg.operator === '-' ? -arg.argument.value : arg.argument.value);
    else return null;
  }
  return out;
}

/** True when the node runs while the module loads (not inside a deferred function); an IIFE counts as load time. */
function runsAtLoad(path) {
  for (let cur = path.parentPath; cur; cur = cur.parentPath) {
    if (cur.isFunction()) {
      const parent = cur.parentPath;
      if (parent?.isCallExpression() && parent.node.callee === cur.node) { cur = parent; continue; }
      return false;
    }
  }
  return true;
}

function collectCalls(analyses, mach) {
  const calls = [], escapes = [];
  for (const a of analyses) {
    if (!a.parsed || a.imported || mach.unitSet.has(a.index)) continue;
    traverse(a.ast, {
      CallExpression(p) {
        const callee = p.node.callee;
        if (callee.type !== 'Identifier') return;
        const decoder = mach.resolve(callee.name, p.scope);
        if (!decoder) return;
        const call = {unit: a.index, start: p.node.start, end: p.node.end, decoder, args: literalArgs(p.node.arguments), reason: null};
        if (!call.args) call.reason = 'non_literal_args';
        else if (p.parentPath.isExpressionStatement()) call.reason = 'statement_position';
        else if (runsAtLoad(p) && !(a.unit.primary || a.unit.emission_order > mach.lastRotationOrder)) call.reason = 'before_rotation';
        calls.push(call);
      },
      ReferencedIdentifier(p) {
        const parent = p.parentPath;
        if (parent.isCallExpression() && parent.node.callee === p.node) return;
        if (parent.isVariableDeclarator() && parent.node.init === p.node && parent.node.id.type === 'Identifier') return; // an alias definition
        if (mach.resolve(p.node.name, p.scope)) escapes.push({unit: a.index, name: p.node.name});
      },
    });
  }
  return {calls, escapes};
}

/* ------------------------------------------------------------------------------------------------ sandbox evaluation */

const classifyFailure = error => /timed out|ETIMEDOUT|SIGKILL|SIGTERM|status 1$/i.test(String(error)) ? 'sandbox_timeout' : 'sandbox_error:' + String(error).slice(0, 100);

const FACADE = `;var __sr_t=__SR_TABLE__;module.exports=function(__w,...__a){try{var __v=__sr_t[__w].apply(undefined,__a);return {ok:true,s:typeof __v==='string',v:typeof __v==='string'?__v:null,t:typeof __v}}catch(__e){return {ok:false,e:String(__e&&__e.name)}}};`;

/** Machinery program: array, decoder, rotation and alias units plus the ordinary units they depend on, in emission order. */
function machineryProgram(analyses, mach, options) {
  const include = new Set(mach.unitSet);
  const declared = new Map();
  for (const a of analyses) if (a.parsed && !a.imported && !a.unit.primary) for (const name of a.names) if (!declared.has(name)) declared.set(name, a.index);
  let grew = true, importDependency = null;
  while (grew) {
    grew = false;
    for (const i of [...include]) {
      for (const name of freeRefs(analyses[i])) {
        if (mach.imported.has(name) && !ES_BUILTINS.has(name) && !BROWSER_GLOBALS.has(name)) importDependency = name;
        const owner = declared.get(name);
        if (owner !== undefined && !include.has(owner)) { include.add(owner); grew = true; }
      }
    }
  }
  const ordered = [...include].sort((x, y) => (analyses[x].unit.emission_order - analyses[y].unit.emission_order) || (x - y));
  const names = [...mach.decoders.keys()].sort();
  const prelude = options.executionMode === 'strict' ? '"use strict";\n' : '';
  const program = prelude + ordered.map(i => unitStatement(analyses[i].unit)).join('\n') + FACADE.replace('__SR_TABLE__', '[' + names.join(',') + ']');
  return {program, names, importDependency, units: ordered};
}

function runBatch(execute, program, probes, options) {
  const run = execute(program, {functionProbes: probes, timeoutMs: options.timeoutMs});
  if (!run?.ok) return {ok: false, error: classifyFailure(run?.error ?? 'no_result')};
  const out = [];
  for (const row of run.functionResults) {
    const fields = row.value?.$type === 'object' ? Object.fromEntries(row.value.value) : {};
    out.push(fields);
  }
  return {ok: true, results: out};
}

/** Evaluate unique calls, forward then reversed in a fresh process; agreement is required. Returns Map key -> {ok, value|reason}. */
function evaluateCalls(analyses, mach, unique, options) {
  const verdict = new Map();
  if (!unique.length) return {verdict, runs: 0, error: null};
  const built = machineryProgram(analyses, mach, options);
  const execute = options.execute ?? executeInParitySandbox;
  if (built.importDependency) {
    for (const call of unique) verdict.set(call.key, {ok: false, reason: 'machinery_depends_on_import:' + built.importDependency});
    return {verdict, runs: 0, error: 'machinery_depends_on_import'};
  }
  let runs = 0, fatal = null;
  const probesFor = list => list.map(c => ({target: 'module.exports', args: [built.names.indexOf(c.decoder), ...c.args]}));
  const evalList = (list, order) => {
    const ordered = order === 'reverse' ? [...list].reverse() : list;
    runs++;
    // Each call is probed twice in the same process (second pass after the first), so a decoder whose value depends on how often
    // it was called shows up even for the call that sits in the same position in both orders.
    const result = runBatch(execute, built.program, [...probesFor(ordered), ...probesFor(ordered)], options);
    if (!result.ok) {
      // Every call is guarded inside the facade, so a failure of the whole batch is a load failure (same for every call) or an
      // oversized reply: only the latter is worth halving.
      if (ordered.length > 1 && /ENOBUFS|maxBuffer|invalid_response|too_large/.test(result.error)) {
        const half = Math.ceil(ordered.length / 2);
        return new Map([...evalList(ordered.slice(0, half), 'forward'), ...evalList(ordered.slice(half), 'forward')]);
      }
      return new Map(ordered.map(c => [c.key, {ok: false, reason: result.error}]));
    }
    return new Map(ordered.map((c, i) => [c.key, {ok: true, fields: result.results[i], again: result.results[i + ordered.length]}]));
  };
  for (let at = 0; at < unique.length; at += options.batchSize) {
    const chunk = unique.slice(at, at + options.batchSize);
    const forward = evalList(chunk, 'forward');
    // A sandbox failure of the whole machinery (timeout, exception while loading) is the same for the reverse run: do not repeat it.
    const failedAll = chunk.every(c => !forward.get(c.key).ok);
    const reverse = failedAll ? forward : evalList(chunk, 'reverse');
    if (failedAll) fatal = forward.get(chunk[0].key).reason;
    for (const call of chunk) {
      const f = forward.get(call.key), r = reverse.get(call.key);
      if (!f.ok) { verdict.set(call.key, {ok: false, reason: f.reason}); continue; }
      if (!r.ok) { verdict.set(call.key, {ok: false, reason: r.reason}); continue; }
      if (f.fields.ok !== true) { verdict.set(call.key, {ok: false, reason: 'decoder_threw:' + String(f.fields.e)}); continue; }
      if (f.fields.s !== true) { verdict.set(call.key, {ok: false, reason: 'non_string_result:' + String(f.fields.t)}); continue; }
      const unstable = x => x.again?.ok !== x.fields.ok || x.again?.v !== x.fields.v;
      if (unstable(f) || unstable(r) || r.fields.ok !== true || r.fields.s !== true || r.fields.v !== f.fields.v) { verdict.set(call.key, {ok: false, reason: 'nondeterministic'}); continue; }
      verdict.set(call.key, {ok: true, value: f.fields.v});
    }
  }
  return {verdict, runs, error: fatal};
}

/* ------------------------------------------------------------------------------------------------ rewriting passes */

/** `'a'+'b'` chains (string splitting) become one literal. Concatenation after a string operand is associative, so folding a run of adjacent plain literals is exact. */
function foldEdits(a) {
  const edits = [];
  if (!a.parsed || a.imported) return edits;
  const plain = n => n.type === 'StringLiteral' && !n.extra?.parenthesized;
  traverse(a.ast, {
    BinaryExpression(p) {
      const n = p.node;
      if (n.operator !== '+') return;
      if (p.key === 'left' && p.parentPath.isBinaryExpression({operator: '+'}) && !n.extra?.parenthesized) return; // a chain is handled from its root
      const operands = [];
      let cur = n;
      while (cur.type === 'BinaryExpression' && cur.operator === '+' && (cur === n || !cur.extra?.parenthesized)) { operands.push(cur.right); cur = cur.left; }
      operands.push(cur);
      operands.reverse();
      for (let i = 0; i < operands.length;) {
        if (!plain(operands[i])) { i++; continue; }
        let j = i;
        while (j + 1 < operands.length && plain(operands[j + 1])) j++;
        if (j > i) edits.push({start: operands[i].start, end: operands[j].end, text: quoteString(operands.slice(i, j + 1).map(o => o.value).join(''))});
        i = j + 1;
      }
    },
  });
  return edits;
}

/** Function-local `const a = <decoder alias>` declarators nobody references any more. */
function aliasRemovalEdits(a, mach) {
  const edits = [];
  if (!a.parsed || a.imported) return edits;
  traverse(a.ast, {
    VariableDeclaration(p) {
      const parent = p.parentPath;
      if (!(parent.isBlockStatement() || parent.isSwitchCase()) || p.scope.path.isProgram()) return;
      const decls = p.node.declarations;
      const dead = decls.map(d => {
        if (d.id.type !== 'Identifier' || d.init?.type !== 'Identifier') return false;
        const binding = p.scope.getBinding(d.id.name);
        return Boolean(binding && binding.path.node === d && binding.constant && binding.references === 0 && mach.resolve(d.init.name, p.scope));
      });
      if (!dead.some(Boolean)) return;
      if (dead.every(Boolean)) { edits.push({start: p.node.start, end: p.node.end, text: ''}); return; }
      const kept = decls.filter((_, i) => !dead[i]).map(d => a.wrap.text.slice(d.start, d.end));
      edits.push({start: decls[0].start, end: decls[decls.length - 1].end, text: kept.join(',')});
    },
  });
  return edits;
}

function rewriteUnit(a, edits) {
  if (!edits.length) return false;
  const text = applyEdits(a.wrap.text, edits);
  const code = text.slice(a.wrap.prefix, text.length - a.wrap.suffix);
  if (code === a.unit.code) return false;
  a.unit.code = code;
  return true;
}

/* ------------------------------------------------------------------------------------------------ main entry */

const sumChars = units => units.reduce((n, u) => n + String(u.code ?? '').length, 0);

/**
 * resolveStringArrays(compiledUnits, options) -> {units, report}
 *   units    new array of new unit objects (input untouched), same shape, emission_order renumbered by rank.
 *   report   {status, reason, decoders, arrays, rotations, aliases, calls:{total,resolved,unresolved,by_reason}, folded,
 *             aliases_removed, dropped:[{emission_order,kind,name}], dropped_names, kept_helpers, evaluation, chars_before, chars_after, changed}
 * status: no_machinery | none_resolved | partial | full
 * options: {timeoutMs, batchSize, fold, executionMode, maxRounds, execute}
 */
export function resolveStringArrays(compiledUnits, options = {}) {
  const opts = {...DEFAULTS, ...options};
  const input = Array.isArray(compiledUnits) ? compiledUnits : [];
  const report = {status: 'no_machinery', reason: 'no_string_array_machinery', decoders: [], arrays: [], rotations: 0, aliases: [],
    calls: {total: 0, resolved: 0, unresolved: 0, by_reason: {}}, folded: 0, aliases_removed: 0, dropped: [], dropped_names: [], kept_helpers: [],
    evaluation: {runs: 0, error: null}, chars_before: sumChars(input), chars_after: sumChars(input), changed: false};
  const units = input.map(u => ({...u}));
  const finish = () => {
    traverse.cache?.clear?.();
    report.chars_after = sumChars(units);
    report.changed = JSON.stringify(units) !== JSON.stringify(input);
    return {units, report};
  };

  let analyses = units.map(analyze);
  let mach = detectMachinery(analyses);
  report.missing_decoder_names = missingDecoderCandidates(analyses);
  if (!mach) {
    if (report.missing_decoder_names.length) report.reason = 'decoder_not_in_units';
    return finish();
  }
  report.decoders = [...mach.decoders.keys()].sort();
  report.arrays = [...mach.arrays.keys()].sort();
  report.rotations = mach.rotations.length;
  report.aliases = [...mach.aliasUnits.values()].sort();

  // Rounds: calls whose arguments were themselves decoder calls become literal after the first replacement.
  const memo = new Map();
  let resolvedTotal = 0;
  for (let round = 0; round < opts.maxRounds; round++) {
    const {calls} = collectCalls(analyses, mach);
    const open = calls.filter(c => !c.reason);
    const unique = [];
    for (const c of open) {
      c.key = c.decoder + '\u0000' + JSON.stringify(c.args);
      if (!memo.has(c.key) && !unique.some(u => u.key === c.key)) unique.push(c);
    }
    if (unique.length) {
      const {verdict, runs, error} = evaluateCalls(analyses, mach, unique, opts);
      report.evaluation.runs += runs; if (error) report.evaluation.error = error;
      for (const [key, v] of verdict) memo.set(key, v);
    }
    const byUnit = new Map();
    for (const c of open) {
      const v = memo.get(c.key);
      if (!v?.ok) continue;
      if (!byUnit.has(c.unit)) byUnit.set(c.unit, []);
      byUnit.get(c.unit).push({start: c.start, end: c.end, text: quoteString(v.value)});
      resolvedTotal++;
    }
    let touched = false;
    for (const [i, edits] of byUnit) touched = rewriteUnit(analyses[i], edits) || touched;
    if (!touched) break;
    analyses = units.map(analyze);
    mach = detectMachinery(analyses) ?? mach;
  }
  report.calls.resolved = resolvedTotal;

  // Folding runs only where this call changed something: a unit nobody touched is returned byte for byte.
  if (opts.fold && resolvedTotal > 0) {
    for (const a of analyses) {
      if (a.imported || mach.unitSet.has(a.index)) continue;
      const edits = foldEdits(a);
      if (edits.length && rewriteUnit(a, edits)) report.folded += edits.length;
    }
    analyses = units.map(analyze);
  }
  // Alias declarators that lost their last reference, to a fixed point (an alias of an alias).
  for (let pass = 0; pass < 8; pass++) {
    mach = detectMachinery(analyses) ?? mach;
    let removed = 0;
    for (const a of analyses) {
      if (a.imported || mach.unitSet.has(a.index)) continue;
      const edits = aliasRemovalEdits(a, mach);
      if (edits.length && rewriteUnit(a, edits)) removed += edits.length;
    }
    if (!removed) break;
    report.aliases_removed += removed;
    analyses = units.map(analyze);
  }
  mach = detectMachinery(analyses) ?? mach;

  // What is left: unresolved calls and helper units.
  const left = collectCalls(analyses, mach);
  for (const c of left.calls) {
    const reason = c.reason ?? (memo.get(c.decoder + '\u0000' + JSON.stringify(c.args))?.reason ?? 'unresolved');
    report.calls.by_reason[reason.split(':')[0]] = (report.calls.by_reason[reason.split(':')[0]] ?? 0) + 1;
  }
  if (left.escapes.length) report.calls.by_reason.decoder_reference_escapes = left.escapes.length;
  report.calls.unresolved = left.calls.length + left.escapes.length;
  report.calls.total = resolvedTotal + report.calls.unresolved;

  // Drop helper units no retained unit references (fixed point over the machinery's own references).
  const ordinary = analyses.filter(a => !mach.unitSet.has(a.index) && !a.imported);
  const machineryNames = new Map(); // name -> unit index
  for (const i of mach.unitSet) for (const name of analyses[i].names) machineryNames.set(name, i);
  const needed = new Set();
  const markNeeded = name => {
    const i = machineryNames.get(name);
    if (i === undefined || needed.has(i)) return;
    needed.add(i);
    for (const ref of freeRefs(analyses[i])) markNeeded(ref);
  };
  for (const a of ordinary) {
    if (a.parsed) { for (const ref of freeRefs(a)) markNeeded(ref); }
    else for (const name of machineryNames.keys()) if (mentions(a.unit, name)) markNeeded(name);
  }
  const arrayNames = new Set(mach.arrays.keys());
  for (const i of mach.rotations) if ([...freeRefs(analyses[i])].some(n => arrayNames.has(n) && needed.has(machineryNames.get(n)))) needed.add(i);
  // A needed rotation keeps what it references alive too.
  for (const i of mach.rotations) if (needed.has(i)) for (const ref of freeRefs(analyses[i])) markNeeded(ref);
  const drop = new Set([...mach.unitSet].filter(i => !needed.has(i)));
  for (const i of [...drop].sort((x, y) => x - y)) {
    const u = analyses[i].unit;
    report.dropped.push({emission_order: u.emission_order, kind: u.kind, name: [...analyses[i].names][0] ?? null});
    for (const name of analyses[i].names) report.dropped_names.push(name);
  }
  report.dropped_names.sort();
  for (const i of [...mach.unitSet].filter(i => needed.has(i))) report.kept_helpers.push({emission_order: analyses[i].unit.emission_order, kind: analyses[i].unit.kind, name: [...analyses[i].names][0] ?? null});

  // Retained units, emission_order renumbered by rank.
  const keep = units.map((u, i) => ({u, i})).filter(({i}) => !drop.has(i));
  const rank = [...keep].sort((x, y) => (x.u.emission_order - y.u.emission_order) || (x.i - y.i)).map(({i}) => i);
  const final = keep.map(({u, i}) => ({...u, emission_order: rank.indexOf(i)}));
  units.length = 0; units.push(...final);

  const noCalls = report.calls.total === 0;
  if (report.calls.resolved === 0 && !drop.size) {
    report.status = noCalls ? 'no_machinery' : 'none_resolved';
    report.reason = noCalls ? 'machinery_without_decoder_calls' : (Object.keys(report.calls.by_reason).sort()[0] ?? 'unresolved');
  } else if (report.calls.unresolved === 0) { report.status = 'full'; report.reason = null; }
  else { report.status = report.calls.resolved ? 'partial' : 'none_resolved'; report.reason = Object.keys(report.calls.by_reason).sort().join(','); }
  return finish();
}

/** Distinct string-literal values (and template-literal quasis) found in a list of units; units that do not parse contribute nothing. */
export function collectStringLiterals(compiledUnits) {
  const values = new Set();
  for (const unit of compiledUnits) {
    const a = analyze(unit, 0);
    if (!a.parsed || a.imported) continue;
    traverse(a.ast, {
      StringLiteral(p) { values.add(p.node.value); },
      TemplateElement(p) { if (typeof p.node.value.cooked === 'string') values.add(p.node.value.cooked); },
    });
  }
  traverse.cache?.clear?.();
  return values;
}

/* ------------------------------------------------------------------------------------------------ equivalence */

// withEffects() calls the entry synchronously; async units need their promise settled inside the same facade.
const SETTLE = 'async function __sm_settle(p){if(!p||typeof p.then!=="function")return p;var s=0,v,e;p.then(function(x){s=1;v=x},function(y){s=2;e=y});for(var i=0;i<64&&!s;i++)await null;if(s===1)return v;if(s===2)throw e;throw {name:"PendingTimeout"}}\n';
function withAsyncEffects(program) {
  const out = withEffects(program);
  const call = /const value=([$\w]+)\(\.\.\.args\);/.exec(out);
  if (!call || !out.includes('module.exports=function sourceUnit(...args){')) return null;
  return SETTLE + out.replace('module.exports=function sourceUnit(...args){', 'module.exports=async function sourceUnit(...args){').replace(call[0], `const value=await __sm_settle(${call[1]}(...args));`);
}

function oracleParts(user) {
  const primaryUnit = user.compiled_units.find(u => u.primary);
  if (!primaryUnit) return {error: 'no_primary_unit'};
  let primary;
  try { primary = primaryStatement(primaryUnit.code, {allowAnonymous: true}); } catch { return {error: 'named_primary_carrier_required'}; }
  const {support} = supportFromUser(user);
  return {primaryUnit, primary, support, free: freeOutsideNames(support, primary.js)};
}

const mergeProbes = (...lists) => {
  const seen = new Set(), out = [];
  for (const list of lists) for (const p of list) { const k = JSON.stringify(p.args); if (!seen.has(k)) { seen.add(k); out.push(p); } }
  return out;
};

/**
 * Behavior equivalence of an original learner input and its string-array-resolved form.
 * Both programs run in the row-oracle layout (support units, recording stubs for outside names, primary, effect facade) on
 * the selection pools only (11 and 97), with the union of the probes derived from either primary (probesV2).
 * Returns {ok, status, strength, reason, seeds}. ok is false only for a mismatch; a reference that cannot run is
 * 'unverifiable' (ok stays true, the label records that no dynamic evidence exists).
 */
export function checkEquivalence(original, resolved, {qualify = true} = {}) {
  const o = oracleParts(original), r = oracleParts(resolved);
  if (o.error || r.error) return {ok: false, status: 'mismatch', reason: o.error ?? r.error, strength: null, seeds: {}};
  if (o.primary.name !== r.primary.name || o.primary.arity !== r.primary.arity) return {ok: false, status: 'mismatch', reason: 'primary_interface_changed', strength: null, seeds: {}};
  const dangling = r.free.filter(n => !o.free.includes(n));
  if (dangling.length) return {ok: false, status: 'mismatch', reason: 'dangling_reference:' + dangling.slice(0, 4).join(','), strength: null, seeds: {}};
  if (o.primary.generator) return {ok: true, status: 'unverifiable', reason: 'generator', strength: null, seeds: {}};
  const executionMode = original.execution_mode ?? 'sloppy';
  const effects = o.primary.async ? (program => withAsyncEffects(program) ?? (() => { throw Error('async_facade_unavailable'); })()) : withEffects;
  const asUnit = code => ({unit_kind: 'function', compiled_units: [{code, primary: true}]});
  // Two gaps of the row-oracle stubs do not make a row unverifiable, because original and resolved run against the same stand-ins:
  //   - the recording stub is not iterable, so `const [a, b] = importedHook()` stops the reference: retry with an iterable recording stub;
  //   - a name that is only ever an assignment target (`DIRECTION ||= {}`, a TypeScript enum IIFE whose `var` is not in the row) is not
  //     a free reference to the oracle, so it is not stubbed and throws a ReferenceError: retry with `var NAME;` declared in the prelude.
  const iterable = STUB_PRELUDE.replace("if(k==='then'||typeof k==='symbol')return undefined;", "if(k===Symbol.iterator)return function(){var i=0;return {next:function(){return i<4?{value:__mkStub(name+'['+(i++)+']'),done:false}:{value:undefined,done:true}}}};if(k==='then'||typeof k==='symbol')return undefined;");
  let useIterable = false;
  const declared = [];
  let last = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const prelude = useIterable && iterable !== STUB_PRELUDE ? iterable : STUB_PRELUDE;
    const stubs = o.free.length || declared.length ? [{kind: 'stub_prelude', declaration_kind: null, code: prelude + '\n' + o.free.map(n => `var ${n}=__mkStub(${JSON.stringify(n)});`).join('\n') + declared.map(n => `\nvar ${n};`).join('')}] : [];
    const seeds = {};
    let exercised = true, excluded = null;
    for (const seed of POOLS) {
      const probes = mergeProbes(probesV2(asUnit(o.primaryUnit.code), o.primary.arity, seed), probesV2(asUnit(r.primaryUnit.code), r.primary.arity, seed));
      let ref, res;
      try {
        ref = buildReference({primaryCode: o.primaryUnit.code, closure: [...stubs, ...o.support], executionMode, probes, withEffects: effects, allowAnonymous: true});
        res = buildReference({primaryCode: r.primaryUnit.code, closure: [...stubs, ...r.support], executionMode, probes, withEffects: effects, allowAnonymous: true});
      } catch (error) { excluded = {ok: true, status: 'unverifiable', reason: 'harness:' + String(error.message).slice(0, 80), strength: null, seeds}; break; }
      if (!ref.run.ok) { excluded = {ok: true, status: 'unverifiable', reason: 'original_reference_excluded:' + String(ref.run.error ?? '').slice(0, 80), strength: null, seeds, error: String(ref.run.error ?? '')}; break; }
      if (!res.run.ok) return {ok: false, status: 'mismatch', reason: 'resolved_execution_failed:' + String(res.run.error ?? '').slice(0, 80), strength: null, seeds};
      const useful = exercise(ref.run, probes);
      const identical = ref.run._sig === res.run._sig;
      seeds[seed] = {probes: probes.length, useful: useful.length, distinct: new Set(useful).size, identical};
      if (!identical) return {ok: false, status: 'mismatch', reason: 'probe_results_differ', strength: null, seeds};
      if (useful.length < 3 || new Set(useful).size < 2) exercised = false;
    }
    if (excluded) {
      last = excluded;
      const missing = /ReferenceError: ([\w$]+) is not defined/.exec(excluded.error ?? '')?.[1];
      if (missing && !declared.includes(missing)) { declared.push(missing); continue; }
      if (!useIterable && /iterable/.test(excluded.error ?? '') && iterable !== STUB_PRELUDE) { useIterable = true; continue; }
      break;
    }
    const stub = (useIterable ? 'iterable_recording' : 'recording') + (declared.length ? '+declared' : '');
    if (!exercised) return {ok: true, status: 'identical', strength: 'unexercised', stub, reason: null, seeds};
    let qualified = false;
    if (qualify && !useIterable && !declared.length) { try { qualified = rowToOracle({user: original}).ok === true; } catch { qualified = false; } }
    return {ok: true, status: 'identical', strength: qualified ? 'oracle_qualified' : 'exercised', stub, reason: null, seeds};
  }
  if (last) delete last.error;
  return last;
}
