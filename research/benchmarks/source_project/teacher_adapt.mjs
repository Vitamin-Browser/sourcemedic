/**
 * Teacher adaptation for linked and local source targets (plan B3, review row R14).
 *
 * An authored function refers to bindings outside itself (imports, module-level
 * helpers and constants) by their authored spelling. The learner's input defines
 * those bindings under their emitted spelling, so a target that keeps the authored
 * spelling cannot link: the model would be taught names the input cannot support.
 * Adaptation rewrites exactly those references to the emitted spelling. It is a
 * scope-aware AST rewrite, not a text substitution:
 *
 *   - only free value references of the authored unit are rewritten (never members,
 *     keys, locals or type positions);
 *   - the authored -> emitted mapping comes from the build's private source map
 *     (the `names` entry at each emitted reference), so no spelling is guessed;
 *   - shorthand properties keep their key (`{cn}` -> `{cn: n}`);
 *   - a pair is DEFERRED, not approximated, when a free reference has no unique
 *     emitted counterpart (inlined constants, ambiguity), when the emitted name would
 *     collide with a local binding, or when a JSX tag would become an intrinsic element.
 *
 * Types the input cannot support (names declared elsewhere in the authored file or
 * in packages) are replaced by `any` at the innermost type reference, then the target
 * must typecheck for undeclared names: "deliberately conservative" per plan B3.
 *
 * A JSX tag that names an outside binding whose emitted spelling is lowercase (`<Cell/>` -> `ce`) would become an
 * intrinsic element. By default the pair is deferred (`jsx_tag_needs_capitalized_binding`). With `jsxAlias: true`
 * (opt-in; the default path and every target it produces are unchanged) the unit declares a capitalized local alias
 * at the top of its outermost function (`const Ce = ce;`) and the tag uses the alias: the target still refers to
 * supplied bindings only, plus that visible alias.
 *
 * The private source map and authored text never reach a learner input; only the
 * adapted source is a training target.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {createRequire} from 'node:module';
import {transformSync} from 'esbuild';
import {ES_BUILTINS, BROWSER_GLOBALS, NODE_GLOBALS} from '../../context_graph.mjs';
import {describeModule, typecheckUndeclared} from './unit_grade.mjs';
const traverse = traverseModule.default || traverseModule;
const require = createRequire(import.meta.url);

const syntaxOptions = language => ({sourceType: 'module', plugins: ['typescript', 'decorators-legacy', ...(['jsx', 'tsx'].includes(language) ? ['jsx'] : [])]});
const ambient = name => ES_BUILTINS.has(name) || BROWSER_GLOBALS.has(name) || NODE_GLOBALS.has(name) || name === 'undefined' || name === 'arguments';
const TYPE_CONTAINERS = new Set(['TSTypeAnnotation', 'TSTypeParameterInstantiation', 'TSTypeParameterDeclaration', 'TSInterfaceDeclaration', 'TSTypeAliasDeclaration',
  'TSTypeQuery', 'TSTypeReference', 'TSTypeLiteral', 'TSEnumDeclaration']);

/** Parse an authored unit: a single function/arrow expression (offset 1) or a module of statements. */
export function parseUnit(source, language) {
  try {
    const wrapped = parse(`(${source}\n)`, syntaxOptions(language));
    const body = wrapped.program.body;
    if (body.length === 1 && body[0].type === 'ExpressionStatement' && ['FunctionExpression', 'ArrowFunctionExpression'].includes(body[0].expression.type)) return {ast: wrapped, offset: 1};
  } catch { /* parse as statements */ }
  return {ast: parse(source, syntaxOptions(language)), offset: 0};
}

/** Free value references of an authored unit, plus every name it binds. */
export function authoredFreeReferences(source, language) {
  const {ast, offset} = parseUnit(source, language);
  const refs = [], bound = new Set();
  traverse(ast, {
    Scopable(path) { for (const name of Object.keys(path.scope.bindings)) bound.add(name); },
    ReferencedIdentifier(path) {
      const name = path.node.name;
      if (path.findParent(p => p.isTSType?.() || TYPE_CONTAINERS.has(p.node.type))) return;
      if (path.scope.hasBinding(name, true) || ambient(name)) return;
      const parent = path.parent;
      refs.push({name, start: path.node.start - offset, end: path.node.end - offset,
        shorthand: parent.type === 'ObjectProperty' && parent.shorthand === true && parent.value === path.node,
        jsxTag: path.node.type === 'JSXIdentifier' && ['JSXOpeningElement', 'JSXClosingElement'].includes(parent.type) && parent.name === path.node});
    },
  });
  return {refs, bound};
}

/**
 * Rewrite outside-binding references to their emitted spelling.
 *   outside: Map<emittedName, {names: Set<authoredName>, unnamed: number}>
 *   (names from the source map at the emitted references; unnamed counts references
 *   whose map entry carries no name, i.e. the compiler did not rename them.)
 */
export function adaptReferences(source, language, outside, {jsxAlias = false} = {}) {
  let analysis;
  try { analysis = authoredFreeReferences(source, language); } catch (error) { return {ok: false, reason: 'authored_unparseable'}; }
  const target = new Map(); // authored -> emitted
  for (const {name} of analysis.refs) {
    if (target.has(name)) continue;
    const candidates = [...outside].filter(([emitted, info]) => info.names.has(name) || (emitted === name && info.unnamed > 0)).map(([emitted]) => emitted);
    if (!candidates.length) return {ok: false, reason: 'unmapped_free_reference', name};
    if (candidates.length > 1) return {ok: false, reason: 'ambiguous_mapping', name};
    target.set(name, candidates[0]);
  }
  for (const [authored, emitted] of target) {
    if (authored !== emitted && analysis.bound.has(emitted)) return {ok: false, reason: 'emitted_name_collision', name: emitted};
  }
  let text = source, renamed = 0;
  const edits = analysis.refs.filter(r => target.get(r.name) !== r.name).sort((a, b) => b.start - a.start);
  // Lowercase emitted component bindings used as JSX tags: aliased (opt-in) or deferred.
  const aliases = new Map(); // emitted -> alias
  if (jsxAlias) {
    const taken = new Set([...analysis.bound, ...analysis.refs.map(r => r.name), ...target.values(), ...outside.keys(), ...(source.match(/[A-Za-z_$][\w$]*/g) ?? [])]);
    for (const ref of edits) {
      const emitted = target.get(ref.name);
      if (!ref.jsxTag || !/^[a-z]/.test(emitted) || aliases.has(emitted)) continue;
      let alias = emitted[0].toUpperCase() + emitted.slice(1), n = 1;
      while (taken.has(alias) || ambient(alias)) alias = emitted[0].toUpperCase() + emitted.slice(1) + (++n);
      taken.add(alias); aliases.set(emitted, alias);
    }
  }
  for (const ref of edits) {
    const emitted = target.get(ref.name);
    const needsAlias = ref.jsxTag && /^[a-z]/.test(emitted);
    if (needsAlias && !jsxAlias) return {ok: false, reason: 'jsx_tag_needs_capitalized_binding', name: emitted};
    const spelled = needsAlias ? aliases.get(emitted) : emitted;
    text = text.slice(0, ref.start) + (ref.shorthand ? `${ref.name}: ${spelled}` : spelled) + text.slice(ref.end);
    renamed++;
  }
  if (aliases.size) {
    const declared = declareJsxAliases(text, language, aliases);
    if (!declared.ok) return {ok: false, reason: declared.reason, name: [...aliases.keys()][0]};
    text = declared.source;
  }
  return {ok: true, source: text, renamedReferences: renamed, renamedBindings: [...target].filter(([a, e]) => a !== e).map(([a, e]) => [a, e]), mapped: target.size,
    ...(aliases.size ? {jsxAliases: [...aliases]} : {})};
}

/**
 * Declare `const Alias = emitted;` at the top of the outermost function containing a tag that uses the alias.
 * An expression-bodied arrow becomes a block body. Defers (never approximates) when a tag sits outside any function.
 */
export function declareJsxAliases(source, language, aliases) {
  let parsed;
  try { parsed = parseUnit(source, language); } catch { return {ok: false, reason: 'jsx_alias_unparseable'}; }
  const {ast, offset} = parsed, byAlias = new Map([...aliases].map(([emitted, alias]) => [alias, emitted]));
  const needed = new Map(); // function node -> Set<alias>
  let orphan = false;
  traverse(ast, {
    JSXIdentifier(path) {
      const parent = path.parent;
      if (!byAlias.has(path.node.name) || !['JSXOpeningElement', 'JSXClosingElement'].includes(parent.type) || parent.name !== path.node) return;
      let outermost = null;
      path.findParent(p => { if (p.isFunction()) outermost = p.node; return false; });
      if (!outermost) { orphan = true; return; }
      (needed.get(outermost) ?? needed.set(outermost, new Set()).get(outermost)).add(path.node.name);
    },
  });
  if (orphan) return {ok: false, reason: 'jsx_alias_outside_function'};
  let text = source;
  const edits = [];
  for (const [fn, names] of needed) {
    const declarations = [...names].sort().map(alias => `const ${alias} = ${byAlias.get(alias)};`);
    const start = fn.start - offset, end = fn.end - offset, lineStart = source.lastIndexOf('\n', start - 1) + 1, base = /^[ \t]*/.exec(source.slice(lineStart))[0];
    if (fn.body.type === 'BlockStatement') {
      const first = fn.body.body[0] ?? null, at = fn.body.start - offset + 1;
      const gap = first ? source.slice(at, first.start - offset) : '';
      if (first && gap.includes('\n') && /^\s*$/.test(gap)) { const indent = gap.slice(gap.lastIndexOf('\n') + 1); edits.push({start: at, end: at, text: declarations.map(d => `\n${indent}${d}`).join('')}); }
      else edits.push({start: at, end: at, text: ' ' + declarations.join(' ')});
    } else {
      const bodyStart = (fn.body.extra?.parenthesized ? fn.body.extra.parenStart : fn.body.start) - offset;
      edits.push({start: bodyStart, end, text: `{\n${base}  ${declarations.join(`\n${base}  `)}\n${base}  return ${source.slice(bodyStart, end)};\n${base}}`});
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  try { parseUnit(text, language); } catch { return {ok: false, reason: 'jsx_alias_unparseable'}; }
  return {ok: true, source: text};
}

/** Replace type references the input cannot support with `any`, at the innermost reference. */
export function conservativeTypes(source, language, interfaceNames = [], rounds = 8) {
  const ts = require('typescript');
  let text = source, replaced = 0;
  for (let round = 0; round < rounds; round++) {
    const check = typecheckUndeclared(text, language, interfaceNames);
    if (check.problems === null) return {ok: false, reason: 'typescript_unavailable'};
    if (!check.problems.length) return {ok: true, source: text, replacedTypes: replaced};
    const file = ts.createSourceFile(language === 'tsx' ? 'unit.tsx' : 'unit.ts', text, ts.ScriptTarget.ES2022, true, language === 'tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const ranges = [];
    for (const problem of check.problems) {
      let node = null;
      (function find(n) { if (problem.at >= n.getStart(file) && problem.at < n.getEnd()) { node = n; ts.forEachChild(n, find); } })(file);
      while (node && !(ts.isTypeReferenceNode(node) || ts.isTypeQueryNode(node) || ts.isExpressionWithTypeArguments(node))) node = node.parent;
      if (!node || ts.isExpressionWithTypeArguments(node)) return {ok: false, reason: 'undeclared_name_outside_type_position', detail: problem.message};
      ranges.push([node.getStart(file), node.getEnd()]);
    }
    // Keep outermost ranges only (an inner undeclared name is covered by its enclosing reference's replacement)...
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const kept = [];
    for (const range of ranges) if (!kept.length || range[0] >= kept.at(-1)[1]) kept.push(range);
    // ...but replace innermost-first reading: here the nearest TypeReference of each diagnostic already is the innermost one.
    for (const [start, end] of kept.reverse()) { text = text.slice(0, start) + 'any' + text.slice(end); replaced++; }
  }
  return {ok: false, reason: 'type_replacement_did_not_converge'};
}

/** Free names and top-level bindings of JSX-preserved transpiled code. */
function linkageOf(stripped, language) {
  const loader = {js: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx'}[language] ?? 'js';
  const js = transformSync(stripped, {loader, jsx: 'preserve', target: 'es2022', legalComments: 'none'}).code;
  const ast = parse(js, {sourceType: 'module', allowReturnOutsideFunction: true, plugins: ['jsx']});
  const free = new Set(), topLevel = new Set();
  traverse(ast, {
    Program(path) { for (const name of Object.keys(path.scope.bindings)) topLevel.add(name); },
    ReferencedIdentifier(path) { if (!path.scope.hasBinding(path.node.name, true)) free.add(path.node.name); },
  });
  return {free: [...free], topLevel: [...topLevel]};
}

/** Verification of an adapted target: syntax, linkage against the supplied names, typecheck. */
export function verifyTarget(source, language, externalNames) {
  const levels = {syntax: 'fail', linkage: 'not_run', typecheck: 'not_run'};
  let module;
  try { module = describeModule(source, language); } catch (error) { return {ok: false, levels, reason: 'syntax:' + String(error.message).split('\n')[0].slice(0, 100)}; }
  levels.syntax = 'pass';
  let names;
  try { names = linkageOf(module.stripped, language); } catch (error) { return {ok: false, levels, reason: 'transpile:' + String(error.message).split('\n')[0].slice(0, 100)}; }
  const allowed = new Set(externalNames);
  const unresolved = names.free.filter(n => !ambient(n) && !allowed.has(n));
  if (unresolved.length) { levels.linkage = 'fail'; return {ok: false, levels, reason: 'unresolved_dependency', names: unresolved.slice(0, 6)}; }
  const redefined = names.topLevel.filter(n => allowed.has(n));
  if (redefined.length) { levels.linkage = 'fail'; return {ok: false, levels, reason: 'redefines_supplied_binding', names: redefined.slice(0, 6)}; }
  levels.linkage = 'pass';
  if (['ts', 'tsx'].includes(language)) {
    const check = typecheckUndeclared(source, language, [...allowed]);
    if (check.problems === null) { levels.typecheck = 'unavailable'; return {ok: false, levels, reason: 'typescript_unavailable'}; }
    if (check.problems.length) { levels.typecheck = 'fail'; return {ok: false, levels, reason: 'undeclared_name_or_type', problems: check.problems.slice(0, 3)}; }
    levels.typecheck = 'pass';
  } else levels.typecheck = 'not_applicable';
  return {ok: true, levels, entry: [...module.functions.keys()]};
}

/** Full pipeline: rename outside references, make types conservative, verify. */
export function adaptTeacher({source, language, outside, externalNames, jsxAlias = false}) {
  const renamed = adaptReferences(source, language, outside, {jsxAlias});
  if (!renamed.ok) return {ok: false, stage: 'adapt_references', reason: renamed.reason, name: renamed.name};
  let text = renamed.source, replacedTypes = 0;
  if (['ts', 'tsx'].includes(language)) {
    const typed = conservativeTypes(text, language, externalNames);
    if (!typed.ok) return {ok: false, stage: 'conservative_types', reason: typed.reason, name: typed.detail};
    text = typed.source; replacedTypes = typed.replacedTypes;
  }
  const verified = verifyTarget(text, language, externalNames);
  if (!verified.ok) return {ok: false, stage: 'verify', reason: verified.reason, name: verified.names?.[0], levels: verified.levels};
  return {ok: true, source: text, renamedReferences: renamed.renamedReferences, renamedBindings: renamed.renamedBindings, replacedTypes, levels: verified.levels, changed: text !== source,
    ...(renamed.jsxAliases ? {jsxAliases: renamed.jsxAliases} : {})};
}
