/**
 * Natural-form grading of one restored function unit, in explicit stages.
 *
 * Unlike the frozen callable grader, an ordinary authored layout is accepted:
 * local helper functions, named or default exports, shared top-level constants
 * and type declarations. The entry is chosen from the candidate's own declared
 * name and exports, never from the oracle. The unit executes together with the
 * compiled closure it links to, bound by emitted names, so a candidate that
 * misspells an outside binding fails the linkage stage instead of looking like
 * a behavior error.
 *
 * The frozen callable grader (research/benchmarks/oss_source/callable.mjs) is
 * not touched; historical results keep their meaning.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {transformSync} from 'esbuild';
import {createRequire} from 'node:module';
import {executeInParitySandbox} from '../../../service/src/runtime_parity_verifier.mjs';
import {ES_BUILTINS, BROWSER_GLOBALS} from '../../context_graph.mjs';
import {StageRecorder, classifyFraming, validateUnitSchema} from './schema.mjs';
import {measureRestoration, isRestored} from './restoration.mjs';
import {JSX_TRANSFORM_OPTIONS, JSX_HELPER_NAMES, normalizerSource} from './jsx_runtime.mjs';
const traverse = traverseModule.default || traverseModule;
const require = createRequire(import.meta.url);

export const LOADERS = {js: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx'};
const syntaxOptions = language => ({sourceType: 'module', plugins: ['typescript', 'decorators-legacy', ...(['jsx', 'tsx'].includes(language) ? ['jsx'] : [])]});

/** Top-level function-like declarations and how they are exported. */
export function describeModule(source, language) {
  // The requested output is "the complete function expression or declaration". A bare function or
  // arrow expression is therefore the primary natural form: its entry is the anonymous value itself.
  try {
    const expression = parse(`(${source}\n)`, syntaxOptions(language));
    const only = expression.program.body;
    if (only.length === 1 && only[0].type === 'ExpressionStatement' && ['FunctionExpression', 'ArrowFunctionExpression'].includes(only[0].expression.type)) {
      const functions = new Map([['__sm_default', only[0].expression]]);
      return {functions, exportedNames: new Set(['__sm_default']), defaultName: '__sm_default', stripped: `const __sm_default = (${source}\n);`, ast: expression};
    }
  } catch { /* not a single expression: parse as a module below */ }
  const ast = parse(source, syntaxOptions(language));
  const functions = new Map(), exportedNames = new Set(), edits = [];
  let defaultName = null;
  const isFn = node => ['FunctionExpression', 'ArrowFunctionExpression'].includes(node?.type);
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') throw Object.assign(Error('import_outside_interface'), {stage: 'linkage'});
    if (node.type === 'ExportAllDeclaration') throw Object.assign(Error('import_outside_interface'), {stage: 'linkage'});
    if (node.type === 'ExportNamedDeclaration') {
      if (node.source) throw Object.assign(Error('import_outside_interface'), {stage: 'linkage'});
      if (node.declaration) {
        edits.push({start: node.start, end: node.declaration.start, text: ''});
        const d = node.declaration;
        if (d.type === 'FunctionDeclaration' && d.id) { functions.set(d.id.name, d); exportedNames.add(d.id.name); }
        else if (d.type === 'VariableDeclaration') for (const x of d.declarations) if (x.id.type === 'Identifier') {
          if (isFn(x.init)) functions.set(x.id.name, x.init); exportedNames.add(x.id.name);
        }
      } else {
        edits.push({start: node.start, end: node.end, text: ''});
        for (const s of node.specifiers) if (s.local?.name) exportedNames.add(s.local.name);
      }
      continue;
    }
    if (node.type === 'ExportDefaultDeclaration') {
      const d = node.declaration;
      if (d.type === 'FunctionDeclaration' && d.id) { edits.push({start: node.start, end: d.start, text: ''}); functions.set(d.id.name, d); defaultName = d.id.name; exportedNames.add(d.id.name); }
      else if (d.type === 'Identifier') { edits.push({start: node.start, end: node.end, text: ''}); defaultName = d.name; exportedNames.add(d.name); }
      else if (isFn(d) || d.type === 'FunctionDeclaration') { edits.push({start: node.start, end: d.start, text: 'const __sm_default = '}); functions.set('__sm_default', d); defaultName = '__sm_default'; exportedNames.add('__sm_default'); }
      else edits.push({start: node.start, end: d.start, text: 'const __sm_default = '});
      continue;
    }
    if (node.type === 'FunctionDeclaration' && node.id) functions.set(node.id.name, node);
    else if (node.type === 'VariableDeclaration') for (const x of node.declarations) if (x.id.type === 'Identifier' && isFn(x.init)) functions.set(x.id.name, x.init);
  }
  // Apply edits from the end so offsets stay valid. `export default function` with a body
  // that is a declaration keeps the declaration; anonymous defaults become a const.
  let stripped = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) stripped = stripped.slice(0, edit.start) + edit.text + stripped.slice(edit.end);
  return {functions, exportedNames, defaultName, stripped, ast};
}

/** Entry binding from the candidate's own declaration, never from the oracle. */
export function chooseEntry(module, suggestedName) {
  const names = [...module.functions.keys()];
  if (typeof suggestedName === 'string' && module.functions.has(suggestedName)) return {entry: suggestedName};
  const exported = names.filter(n => module.exportedNames.has(n));
  if (exported.length === 1) return {entry: exported[0]};
  if (module.defaultName && module.functions.has(module.defaultName)) return {entry: module.defaultName};
  if (names.length === 1) return {entry: names[0]};
  return {entry: null, reason: names.length ? 'ambiguous_entry' : 'no_function_declared'};
}

/** Free names after transpiling away types: must be local, ambient or the supplied interface. */
export function freeNames(js) {
  const ast = parse(js, {sourceType: 'script', allowReturnOutsideFunction: true});
  const free = new Set(), topLevel = new Set();
  traverse(ast, {
    Program(path) { for (const name of Object.keys(path.scope.bindings)) topLevel.add(name); },
    ReferencedIdentifier(path) { if (!path.scope.hasBinding(path.node.name, true)) free.add(path.node.name); },
  });
  return {free: [...free], topLevel: [...topLevel]};
}

/** Names TypeScript reports as undeclared (2304-family), when the compiler is installed. */
const UNDECLARED_CODES = new Set([2304, 2552, 2503, 2694, 2724, 2583, 2584, 2580, 2581, 2582, 2663, 2686, 2792]);
let tsModule;
function typescript() {
  if (tsModule === undefined) { try { tsModule = require('typescript'); } catch { tsModule = null; } }
  return tsModule;
}
export function typecheckUndeclared(source, language, interfaceNames = []) {
  const ts = typescript();
  if (!ts) return {engine: 'unavailable', problems: null};
  const file = language === 'tsx' ? 'unit.tsx' : 'unit.ts';
  const header = interfaceNames.map(n => `declare const ${n}: any;`).join('\n') + (interfaceNames.length ? '\n' : '');
  const text = header + source, offset = header.length;
  const options = {noEmit: true, strict: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
    skipLibCheck: true, noResolve: true, types: [], lib: ['lib.es2022.d.ts', 'lib.dom.d.ts']};
  const host = ts.createCompilerHost(options, true);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) => name === file ? ts.createSourceFile(name, text, languageVersion, true) : original(name, languageVersion, ...rest);
  host.fileExists = name => name === file || ts.sys.fileExists(name);
  host.readFile = name => name === file ? text : ts.sys.readFile(name);
  const program = ts.createProgram([file], options, host);
  const diagnostics = program.getSyntacticDiagnostics(program.getSourceFile(file)).concat(program.getSemanticDiagnostics(program.getSourceFile(file)));
  const problems = diagnostics.filter(d => UNDECLARED_CODES.has(d.code)).map(d => ({
    code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n').slice(0, 160), at: Math.max(0, (d.start ?? 0) - offset)}));
  return {engine: 'typescript@' + ts.version, problems};
}

/** Program text for execution: closure units (emission order), then the candidate, then the facade. */
export function buildProgram({closure = [], candidateJs, entry, executionMode = 'sloppy', prelude = ''}) {
  const pieces = closure.map(u => u.kind === 'variable_declarator' ? `${u.declaration_kind || 'var'} ${u.code};` : u.code);
  const call = `value:${entry}(...args)`;
  const body = (executionMode === 'strict' ? '"use strict";\n' : '') + pieces.join('\n') + '\n' + prelude + candidateJs +
    `\nmodule.exports=function sourceUnit(...args){try{return {ok:true,${call}}}catch(e){return {ok:false,error:String(e.name)}}};`;
  return body;
}

export function execute(code, probes) { return executeInParitySandbox(code, {functionProbes: probes, timeoutMs: 600}); }

/**
 * Grade one raw model response.
 *
 *   raw      the model's unmodified response text
 *   spec     {unitKind, language, interfaceNames, closure, executionMode, referenceSignature,
 *             probes, withEffects, compiledPrimary, requestKeys, tokens, maxTokens, error,
 *             jsxRuntime (optional, opt-in: see jsx_runtime.mjs; absent keeps the classic React.createElement transform)}
 */
export function gradeUnit(raw, spec) {
  const rec = new StageRecorder();
  const out = {framing: null, entry: null, restoration: null};
  const framed = classifyFraming(raw, {tokens: spec.tokens ?? null, maxTokens: spec.maxTokens ?? null, error: spec.error ?? null, requestKeys: spec.requestKeys ?? []});
  out.framing = framed.framing;
  if (!framed.parsed) { rec.fail('framing', framed.framing); return finish(rec, out); }
  rec.pass('framing');
  const candidate = framed.parsed;
  const schemaProblem = validateUnitSchema(candidate, {unitKind: spec.unitKind ?? 'function', language: spec.language});
  if (schemaProblem) { rec.fail('schema', schemaProblem); return finish(rec, out); }
  rec.pass('schema');
  const language = candidate.language;
  let module;
  try { module = describeModule(candidate.source, language); }
  catch (error) {
    if (error.stage === 'linkage') { rec.pass('syntax'); rec.fail('linkage', error.message); return finish(rec, out); }
    rec.fail('syntax', String(error.message).split('\n')[0].slice(0, 160)); return finish(rec, out);
  }
  rec.pass('syntax');
  const chosen = chooseEntry(module, candidate.suggested_name);
  if (!chosen.entry) { rec.fail('linkage', chosen.reason); return finish(rec, out); }
  out.entry = chosen.entry;
  let js;
  try { js = transformSync(module.stripped, {loader: LOADERS[language] ?? 'js', target: 'es2022', legalComments: 'none', ...(spec.jsxRuntime ? JSX_TRANSFORM_OPTIONS : {})}).code; }
  catch (error) { rec.pass('linkage', {entry: chosen.entry, note: 'not_reached'}); rec.fail('typecheck', 'transpile_failed:' + String(error.message).split('\n')[0].slice(0, 120)); return finish(rec, out); }
  let names;
  try { names = freeNames(js); } catch (error) { rec.fail('linkage', 'unparseable_after_transpile'); return finish(rec, out); }
  const interfaceNames = new Set(spec.interfaceNames ?? []);
  // With a modeled JSX runtime the transform's own factory and fragment are grader-supplied; a source that names them itself is not.
  const helperNames = spec.jsxRuntime ? new Set(JSX_HELPER_NAMES) : new Set();
  const unresolved = names.free.filter(n => !ES_BUILTINS.has(n) && !BROWSER_GLOBALS.has(n) && !interfaceNames.has(n) && !(helperNames.has(n) && !candidate.source.includes('__sm_jsx')));
  const redefined = names.topLevel.filter(n => interfaceNames.has(n));
  if (unresolved.length) { rec.fail('linkage', 'unresolved_dependency', {names: unresolved.slice(0, 8)}); return finish(rec, out); }
  if (redefined.length) { rec.fail('linkage', 'redefines_supplied_binding', {names: redefined.slice(0, 8)}); return finish(rec, out); }
  // JSX in the candidate needs a factory to route into: report an unmodelable runtime by name instead of failing or passing silently.
  if (spec.jsxRuntime && names.free.some(n => helperNames.has(n)) && spec.jsxRuntime.status !== 'modeled') {
    rec.fail('linkage', 'jsx_runtime_unsupported:' + (spec.jsxRuntime.status === 'unsupported' ? spec.jsxRuntime.kind : 'no_factory_in_reference'), {names: names.free.filter(n => helperNames.has(n))}); return finish(rec, out);
  }
  rec.pass('linkage', {entry: chosen.entry, helpers: [...module.functions.keys()].filter(n => n !== chosen.entry).length});
  if (['ts', 'tsx'].includes(language)) {
    const check = typecheckUndeclared(candidate.source, language, [...interfaceNames]);
    if (check.problems === null) rec.pass('typecheck', {engine: check.engine, note: 'compiler unavailable; undeclared types not checked'});
    else if (check.problems.length) { rec.fail('typecheck', 'undeclared_name_or_type', {engine: check.engine, problems: check.problems.slice(0, 5)}); return finish(rec, out); }
    else rec.pass('typecheck', {engine: check.engine});
  } else rec.skip('typecheck', 'javascript');
  rec.pass('build');
  // Behavior: sealed probes against the shipped reference signature.
  const program = buildProgram({closure: spec.closure ?? [], candidateJs: js, entry: chosen.entry, executionMode: spec.executionMode, ...(spec.jsxRuntime ? {prelude: normalizerSource(spec.jsxRuntime)} : {})});
  const wrapEffects = spec.asyncMode ? withAsyncEffects : spec.withEffects;
  const result = execute(wrapEffects ? wrapEffects(program) : program, spec.probes);
  out.runtime = {ok: result.ok, error: result.error ?? null};
  const passed = result.ok && result._sig === spec.referenceSignature;
  if (!passed) {
    const feedback = result.ok && spec.referenceResults ? counterexamples(spec.referenceResults, result.functionResults) : [];
    const effects = result.ok && spec.referenceLogs ? logCounterexamples(spec.referenceLogs, result.logs) : [];
    rec.fail('behavior', result.ok ? 'value_or_side_effect_mismatch' : (result.error || 'runtime_excluded'), {
      counterexamples: feedback.slice(0, 2),
      ...(effects.length ? {effect_counterexamples: effects.slice(0, 3)} : {}),
    });
    return finish(rec, out);
  }
  rec.pass('behavior');
  out.restoration = measureRestoration(spec.compiledPrimary, candidate.source, {language, candidateEntry: chosen.entry});
  out.restored = isRestored({behaviorPassed: true, linkagePassed: true, restoration: out.restoration});
  rec.pass('restoration', {renameCoverage: out.restoration.renameCoverage, formattingOnly: out.restoration.formattingOnly});
  out.candidate = {path: candidate.path, suggested_name: candidate.suggested_name, language, entry: chosen.entry};
  return finish(rec, out);
}
function counterexamples(reference, actual) {
  return reference.flatMap((expected, i) => JSON.stringify(expected.value) === JSON.stringify(actual?.[i]?.value) ? [] :
    [{args: expected.args, expected: expected.value, actual: actual?.[i]?.value}]).filter(x => JSON.stringify(x).length < 3000);
}
function logCounterexamples(referenceLogs, actualLogs) {
  const ref = Array.isArray(referenceLogs) ? referenceLogs : [];
  const act = Array.isArray(actualLogs) ? actualLogs : [];
  const out = [];
  const limit = Math.max(ref.length, act.length);
  for (let i = 0; i < limit && out.length < 3; i++) {
    if (JSON.stringify(ref[i]) !== JSON.stringify(act[i])) {
      const entry = {call_index: i, expected: ref[i] ?? null, actual: act[i] ?? null};
      if (JSON.stringify(entry).length < 1500) out.push(entry);
    }
  }
  return out;
}
function finish(rec, out) {
  const {stages, failedAt} = rec.toJSON();
  return {...out, stages, failedAt, passed: failedAt === null && stages.behavior.status === 'pass'};
}

/**
 * Reference run of the shipped primary unit, in the same program layout a
 * candidate will occupy: closure units, then the unit, then the facade. The
 * emitted carrier may be a declaration, an expression, or a bare declarator.
 */
export function primaryStatement(code, {allowAnonymous = false} = {}) {
  for (const text of allowAnonymous ? [code, `var ${code};`, `var __compiled = (${code});`] : [code, `var ${code};`]) {
    try {
      const ast = parse(text, {sourceType: 'script', allowReturnOutsideFunction: true});
      const first = ast.program.body[0];
      if (ast.program.body.length === 1 && first.type === 'FunctionDeclaration' && first.id) return {name: first.id.name, js: text, arity: first.params.length, async: first.async, generator: first.generator, fnSource: text.slice(first.start, first.end)};
      if (ast.program.body.length === 1 && first.type === 'VariableDeclaration' && first.declarations.length === 1) {
        const d = first.declarations[0];
        if (d.id.type === 'Identifier' && ['FunctionExpression', 'ArrowFunctionExpression'].includes(d.init?.type)) return {name: d.id.name, js: text, arity: d.init.params.length, async: d.init.async, generator: d.init.generator, fnSource: text.slice(d.init.start, d.init.end)};
      }
    } catch {}
  }
  throw Error('named_primary_carrier_required');
}
export const ASYNC_SETTLE_PRELUDE = 'async function __sm_settle(p){if(!p||typeof p.then!=="function")return p;var s=0,v,e;p.then(function(x){s=1;v=x},function(y){s=2;e=y});for(var i=0;i<64&&!s;i++)await null;if(s===1)return v;if(s===2)throw e;throw {name:"PendingTimeout"}}\n';
/** Async effect-observing wrapper (opt-in via spec.asyncMode): settles returned promises deterministically inside the sandbox. */
export function withAsyncEffects(program) {
  const offset = program.lastIndexOf('module.exports=function sourceUnit');
  const name = [...program.matchAll(/value:([$\w]+)\(\.\.\.args\)/g)].at(-1)?.[1];
  if (!name || offset < 0) throw Error('missing_checked_callable_facade');
  return ASYNC_SETTLE_PRELUDE + program.slice(0, offset) + `module.exports=async function sourceUnit(...args){
  function snapshot(value,seen=new WeakSet(),depth=0){
   if(depth>8)return {$limit:true};
   if(value===null||typeof value!=='object')return value;
   if(seen.has(value))return {$cycle:true};seen.add(value);
   if(value instanceof Map)return {$container:'Map',entries:[...value].map(([k,v])=>[snapshot(k,seen,depth+1),snapshot(v,seen,depth+1)])};
   if(value instanceof Set)return {$container:'Set',values:[...value].map(v=>snapshot(v,seen,depth+1))};
   if(value instanceof Date)return {$container:'Date',time:value.getTime()};
   if(value instanceof RegExp)return {$container:'RegExp',source:value.source,flags:value.flags,lastIndex:value.lastIndex};
   if(ArrayBuffer.isView(value))return {$container:value.constructor.name,bytes:[...new Uint8Array(value.buffer,value.byteOffset,value.byteLength)]};
   if(Array.isArray(value))return value.map(v=>snapshot(v,seen,depth+1));
   return Object.fromEntries(Object.keys(value).sort().map(k=>[k,snapshot(value[k],seen,depth+1)]));
  }
  try{const value=await __sm_settle(${name}(...args));return {ok:true,value:snapshot(value),argsAfter:args.map(v=>snapshot(v)),
   returnedArgumentAliases:args.flatMap((v,i)=>v!==null&&typeof v==='object'&&Object.is(v,value)?[i]:[])};}
  catch(e){return {ok:false,error:String(e.name),argsAfter:args.map(v=>snapshot(v))};}
 };`;
}
export function buildReference({primaryCode, closure = [], executionMode = 'sloppy', probes, withEffects = null, allowAnonymous = false}) {
  const primary = primaryStatement(primaryCode, {allowAnonymous});
  const program = buildProgram({closure, candidateJs: primary.js, entry: primary.name, executionMode});
  const run = execute(withEffects ? withEffects(program) : program, probes);
  return {primary, program, run, signature: run._sig};
}
