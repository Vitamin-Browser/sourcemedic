/**
 * Restoration measured against the compiled input, never against the model's
 * own claims. Identity and formatter-only outputs receive zero rename coverage
 * by construction; formatting earns formatting credit only.
 *
 * These are mechanical measures of change. They do not judge whether a name is
 * semantically right; that needs blinded review (or, as a supporting diagnostic,
 * agreement with private authored names via nameAgreement()).
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {transformSync} from 'esbuild';
const traverse = traverseModule.default || traverseModule;

const PLACEHOLDER = /^(?:arg|args|param|params|p|var|v|val|temp|tmp|t|x|y|z|fn|func|f|obj|o|el|e|i|j|k|n|a|b|c|d|s|r|foo|bar|baz|qux|unused|unnamed|unknown|anon|anonymous|placeholder|_+)\d*$/i;

export function parseFor(code, language = 'js') {
  const plugins = ['typescript', 'decorators-legacy', 'importAttributes'];
  if (['jsx', 'tsx'].includes(language)) plugins.push('jsx');
  const base = {sourceType: 'unambiguous', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, errorRecovery: false};
  // Compiled carriers can be bare declarators (`u=function(){}`) or expressions.
  // The parsed text is kept on the AST because offsets refer to it.
  let first;
  for (const text of [code, `var ${code};`, `(${code});`]) {
    try { const ast = parse(text, {...base, plugins}); ast.parsedText = text; return ast; }
    catch (error) { first ??= error; }
  }
  throw first;
}

/** Compiler-generated or mangled spelling. */
export function isMangled(name) {
  return typeof name === 'string' && (name.length <= 2 || /^_0x[0-9a-f]+$/i.test(name) || /^[A-Za-z_$][0-9]+$/.test(name) ||
    /^\$+[A-Za-z0-9]{0,2}$/.test(name) || /^_[A-Za-z0-9]{1,2}$/.test(name));
}
/** A name that carries information: not mangled, not a generic placeholder. */
export function isDescriptive(name) {
  return typeof name === 'string' && name.length >= 3 && !isMangled(name) && !PLACEHOLDER.test(name);
}

/** Declared bindings of a program, with their kind and the function they parameterize. */
export function bindings(code, language = 'js') {
  const ast = parseFor(code, language), out = [];
  traverse(ast, {
    Scopable(path) {
      for (const [name, binding] of Object.entries(path.scope.bindings)) {
        if (binding.scope !== path.scope) continue;
        if (out.some(b => b.node === binding.identifier)) continue;
        out.push({name, kind: binding.kind, node: binding.identifier, start: binding.identifier.start ?? -1});
      }
    },
  });
  return out.sort((a, b) => a.start - b.start).map(({node, ...rest}) => rest);
}

/** The outermost function in a unit, its own name and its parameter names. */
export function primaryFunction(code, language = 'js', preferredName = null) {
  const ast = parseFor(code, language);
  const found = [];
  traverse(ast, {
    'FunctionDeclaration|FunctionExpression|ArrowFunctionExpression'(path) {
      const parentName = path.parentPath.isVariableDeclarator() && path.parent.id.type === 'Identifier' ? path.parent.id.name :
        path.parentPath.isAssignmentExpression() && path.parent.left.type === 'Identifier' ? path.parent.left.name : null;
      const name = path.node.id?.name || parentName;
      const params = path.node.params.map(p => p.type === 'Identifier' ? p.name : p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name :
        p.type === 'RestElement' && p.argument.type === 'Identifier' ? p.argument.name : null).filter(p => p !== 'this');
      found.push({name, params, depth: path.getAncestry().length, start: path.node.start});
      path.skip();
    },
  });
  if (!found.length) return null;
  return (preferredName && found.find(f => f.name === preferredName)) || found.sort((a, b) => a.depth - b.depth || a.start - b.start)[0];
}

/**
 * Canonical print of the outermost function (or the whole program): esbuild
 * reprints from its AST with whitespace minified but names and structure kept,
 * so quoting, semicolons, trailing commas and layout differences disappear.
 */
export function canonicalForm(code, language = 'js', entry = null) {
  const loader = ['ts', 'tsx', 'jsx'].includes(language) ? language : 'js';
  const print = text => { try { return transformSync(text, {loader, minifyWhitespace: true, target: 'esnext', jsx: 'preserve'}).code.trim(); } catch { return null; } };
  let fn = null, text = null;
  try {
    const ast = parseFor(code, language);
    text = ast.parsedText;
    traverse(ast, {'FunctionDeclaration|FunctionExpression|ArrowFunctionExpression'(path) {
      const name = path.node.id?.name || (path.parentPath.isVariableDeclarator() ? path.parent.id?.name : path.parentPath.isAssignmentExpression() ? path.parent.left?.name : null);
      if (!fn || (entry && name === entry && fn.name !== entry)) fn = {name, start: path.node.start, end: path.node.end};
      path.skip();
    }});
  } catch { return null; }
  if (!fn) return print(code);
  // Function declarations and expressions print identically as expressions.
  return print('(' + text.slice(fn.start, fn.end) + ');');
}

/**
 * Compare a candidate unit with the compiled unit it restores.
 * Alignment: the unit name by role, parameters by index, locals as a multiset.
 */
export function measureRestoration(compiledCode, candidateCode, {language = 'js', candidateEntry = null, compiledEntry = null} = {}) {
  const compiledBindings = bindings(compiledCode, 'js'), candidateBindings = bindings(candidateCode, language);
  const compiledFn = primaryFunction(compiledCode, 'js', compiledEntry), candidateFn = primaryFunction(candidateCode, language, candidateEntry);
  const compiledNames = new Set(compiledBindings.map(b => b.name));
  const slots = [];
  // Unit name.
  if (compiledFn?.name) slots.push({role: 'unit', compiled: compiledFn.name, candidate: candidateFn?.name ?? candidateEntry ?? null});
  // Parameters by index.
  (compiledFn?.params || []).forEach((name, index) => { if (name) slots.push({role: 'param', compiled: name, candidate: candidateFn?.params?.[index] ?? null}); });
  // Remaining locals as a multiset: a descriptive candidate local that is not a
  // compiled spelling counts as a rename for one mangled compiled local.
  const alignedCompiled = new Set(slots.map(s => s.compiled)), alignedCandidate = new Set(slots.map(s => s.candidate));
  const compiledLocals = compiledBindings.filter(b => !alignedCompiled.has(b.name) && b.kind !== 'module');
  const candidateLocals = candidateBindings.filter(b => !alignedCandidate.has(b.name) && b.kind !== 'module');
  const mangledLocals = compiledLocals.filter(b => isMangled(b.name)).length;
  const renamedLocals = Math.min(mangledLocals, candidateLocals.filter(b => isDescriptive(b.name) && !compiledNames.has(b.name)).length);
  const retainedMangledLocals = candidateLocals.filter(b => isMangled(b.name)).length;
  const resolvedLocals = Math.min(mangledLocals, Math.max(renamedLocals, mangledLocals - retainedMangledLocals));
  const mangledSlots = slots.filter(s => isMangled(s.compiled));
  const renamedSlots = mangledSlots.filter(s => isDescriptive(s.candidate) && s.candidate !== s.compiled);
  const mangled = mangledSlots.length + mangledLocals, renamed = renamedSlots.length + renamedLocals;
  const resolved = renamedSlots.length + resolvedLocals;
  const compiledCanonical = canonicalForm(compiledCode, 'js', compiledEntry), candidateCanonical = canonicalForm(candidateCode, language, candidateEntry);
  const formattingOnly = Boolean(compiledCanonical && candidateCanonical && compiledCanonical === candidateCanonical);
  const renameCoverage = formattingOnly ? 0 : mangled ? renamed / mangled : null;
  const eliminatedMangledCoverage = formattingOnly ? 0 : mangled ? resolved / mangled : null;
  return {
    mangledBindings: mangled, descriptiveRenames: formattingOnly ? 0 : renamed, renameCoverage,
    eliminatedMangledCoverage,
    retainedOpaqueFraction: renameCoverage === null ? null : 1 - renameCoverage,
    formattingOnly,
    slots: slots.map(s => ({role: s.role, compiledMangled: isMangled(s.compiled), candidateDescriptive: isDescriptive(s.candidate), changed: s.candidate !== s.compiled})),
    compiledBindings: compiledBindings.length, candidateBindings: candidateBindings.length,
    candidateDescriptiveFraction: candidateBindings.length ? candidateBindings.filter(b => isDescriptive(b.name)).length / candidateBindings.length : null,
  };
}

/** Restored unit: behavior and linkage pass, and at least half of the mangled bindings renamed. */
export function isRestored({behaviorPassed, linkagePassed, restoration}) {
  return Boolean(behaviorPassed && linkagePassed && restoration && !restoration.formattingOnly &&
    (restoration.renameCoverage === null ? false : restoration.renameCoverage >= 0.5));
}

/** Lower-case subtokens of an identifier: camelCase, snake_case, digits. */
export function subtokens(name) {
  if (typeof name !== 'string') return [];
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+|(?<=\D)(?=\d)|(?<=\d)(?=\D)/).filter(Boolean).map(s => s.toLowerCase()).filter(s => s.length > 1 || /\d/.test(s));
}
function f1(predicted, reference) {
  const pool = [...reference]; let hit = 0;
  for (const token of predicted) { const i = pool.indexOf(token); if (i >= 0) { hit++; pool.splice(i, 1); } }
  if (!predicted.length && !reference.length) return null;
  if (!hit) return 0;
  const p = hit / predicted.length, r = hit / reference.length; return 2 * p * r / (p + r);
}

const GENERIC_NAMES = new Set(['data', 'item', 'items', 'result', 'results', 'res', 'val', 'value', 'values', 'obj', 'object', 'arr', 'array', 'str', 'string', 'num', 'number', 'fn', 'func', 'callback', 'cb', 'handler', 'helper', 'process', 'handle', 'input', 'output', 'info', 'meta', 'elem', 'element', 'node', 'tmp', 'temp', 'ret', 'out', 'list', 'thing', 'stuff', 'arg', 'args', 'param', 'params']);

/** Fraction of a candidate's declared bindings whose name is a vague generic placeholder (0 when none). */
export function genericPlaceholderRate(code, language = 'js') {
  let decls;
  try { decls = bindings(code, language).filter(b => b.kind !== 'module'); } catch { return null; }
  if (!decls.length) return 0;
  const generic = decls.filter(b => GENERIC_NAMES.has(b.name.toLowerCase())).length;
  return Math.round((generic / decls.length) * 10000) / 10000;
}

/**
 * Supporting diagnostic only: agreement with PRIVATE authored names. Never
 * shown to contenders, never used for case selection or candidate selection.
 */
export function nameAgreement(candidateCode, authoredCode, {candidateLanguage = 'js', authoredLanguage = 'js', candidateEntry = null, authoredEntry = null} = {}) {
  let cand, auth;
  try { cand = primaryFunction(candidateCode, candidateLanguage, candidateEntry); auth = primaryFunction(authoredCode, authoredLanguage, authoredEntry); } catch { return null; }
  if (!cand || !auth) return null;
  const unitName = f1(subtokens(candidateEntry || cand.name), subtokens(authoredEntry || auth.name));
  const params = auth.params.map((name, i) => f1(subtokens(cand.params[i]), subtokens(name))).filter(v => v !== null);
  let declared = null;
  try {
    const c = bindings(candidateCode, candidateLanguage).flatMap(b => subtokens(b.name));
    const a = bindings(authoredCode, authoredLanguage).flatMap(b => subtokens(b.name));
    declared = f1(c, a);
  } catch {}
  return {unitNameF1: unitName, paramF1: params.length ? params.reduce((s, v) => s + v, 0) / params.length : null, declaredSubtokenF1: declared, genericRate: genericPlaceholderRate(candidateCode, candidateLanguage)};
}
