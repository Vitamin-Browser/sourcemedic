import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
const traverse = traverseMod.default || traverseMod;
import { analyzeValueFlow } from './value_flow.mjs';
import { possibleTexts, possibleArgumentTexts, compiledReach, GLOBAL_OBJECT_NAMES } from './compiled_code.mjs';

const memo = new WeakMap();

/** Conservative local guards. External reflection remains an explicit verification assumption. */
export function protectedRenameBindings(ast) {
  if (!memo.has(ast)) memo.set(ast, computeProtectedBindings(ast));
  return memo.get(ast);
}

const aliasMemo = new WeakMap();

/**
 * Bindings that share their name with another variable of sloppy code, although Babel resolves the
 * two apart: a function declared in a block and the function-level variable it also assigns (Annex
 * B.3.3), a caught error and a `var` of its name in the handler, and names a `with` body uses.
 * Renaming one alone, or giving another variable such a name, changes what the code does.
 */
export function sloppyAliasedBindings(ast) {
  if (aliasMemo.has(ast)) return aliasMemo.get(ast);
  const aliased = new Set();
  const withBodies = new Set();
  aliasMemo.set(ast, aliased);
  const add = (binding) => { if (binding) aliased.add(binding); };
  traverse(ast, {
    FunctionDeclaration(p) {
      if (!p.node.id || p.isInStrictMode()) return;
      const inBlock = t.isSwitchCase(p.parent) || t.isIfStatement(p.parent) || t.isLabeledStatement(p.parent)
        || (t.isBlockStatement(p.parent) && !t.isFunction(p.parentPath.parent));
      if (!inBlock) return;
      const { name } = p.node.id;
      const inner = p.parentPath.scope.getOwnBinding(name);
      const home = p.parentPath.scope.getFunctionParent() || p.parentPath.scope.getProgramParent();
      if (!inner || inner.scope === home) return;
      add(inner);
      const outer = inner.scope.parent.getBinding(name);
      if (outer?.scope === home) add(outer);
    },
    VariableDeclaration(p) {
      if (p.node.kind !== 'var') return;
      for (let s = p.scope; s && !s.path.isFunction() && !s.path.isProgram(); s = s.parent) {
        if (!s.path.isCatchClause()) continue;
        for (const name of Object.keys(t.getBindingIdentifiers(p.node))) {
          const caught = s.getOwnBinding(name);
          if (!caught) continue;
          add(caught);
          add(s.parent.getBinding(name));
        }
      }
    },
    WithStatement(p) { withBodies.add(p.node.body); },
  });
  if (withBodies.size) {
    traverse(ast, {
      Identifier(p) {
        if (p.find((q) => withBodies.has(q.node))) add(p.scope.getBinding(p.node.name));
      },
    });
  }
  return aliased;
}

const BUILTIN_PROTOTYPE_CONSTRUCTORS = new Set([
  'String', 'Number', 'Boolean', 'Array', 'Object', 'RegExp', 'Function', 'Symbol', 'BigInt',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'Error', 'Promise', 'Int8Array', 'Uint8Array',
  'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
]);

function isBuiltinLiteralReceiver(node, scope) {
  if (!node) return false;
  if (t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node)
      || t.isBigIntLiteral(node) || t.isTemplateLiteral(node) || t.isRegExpLiteral(node)
      || t.isArrayExpression(node) || t.isObjectExpression(node)) {
    return true;
  }
  if ((t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) && !node.computed && t.isIdentifier(node.property)) {
    if (node.property.name === '__proto__') return isBuiltinLiteralReceiver(node.object, scope);
    if (node.property.name === 'prototype' && t.isIdentifier(node.object)
        && BUILTIN_PROTOTYPE_CONSTRUCTORS.has(node.object.name) && !scope?.getBinding(node.object.name)) {
      return true;
    }
  }
  return false;
}

function computeProtectedBindings(ast) {
  const bindings = new Set();
  const seenScopes = new Set();
  const inferredNameBindings = new Set();
  let nameReflection = false;
  let constructorNameReflection = false;
  const observedNames = new Set();
  let sourceReflection = false;
  const isScript = ast.program?.sourceType !== 'module';
  let programScope = null;
  const compiledSees = new Set(); // bindings code compiled from strings can name
  const compiledNames = new Set(); // names code compiled from strings uses (no binding may take one)
  // Top-level names of a script reached by global code or through the global object (null: all).
  let globalNames = new Set();
  const reachGlobals = (names) => { if (!names) globalNames = null; else if (globalNames) for (const n of names) globalNames.add(n); };
  traverse(ast, {
    Program(p) { programScope = p.scope; },
    enter(p) {
      if (p.scope && !seenScopes.has(p.scope)) {
        seenScopes.add(p.scope);
        for (const binding of Object.values(p.scope.bindings)) bindings.add(binding);
      }
      // Anonymous function/class names are inferred from assignment targets,
      // including defaults. Those targets need protection when names are read.
      if ((p.isAssignmentPattern() || p.isAssignmentExpression())
          && t.isIdentifier(p.node.left) && (t.isFunction(p.node.right) || t.isClass(p.node.right))
          && !p.node.right.id) {
        const binding=p.scope.getBinding(p.node.left.name);
        if(binding)inferredNameBindings.add(binding);
      }
      if (t.isMemberExpression(p.node) || t.isOptionalMemberExpression(p.node)) {
        const prop = p.node.computed ? p.node.property.value : p.node.property.name;
        // A function's name is observed when `.name` is read on that function (or an alias), on a
        // function or class expression, or through `.constructor`/`new.target`. Reads on values of
        // unknown type are treated as data (assumption: names are not observed through them).
        if (prop === 'name') {
          const object = p.node.object;
          if (t.isIdentifier(object) && object.name === 'arguments' && !p.scope.getBinding('arguments')) {
            nameReflection = constructorNameReflection = true;
          } else if (t.isMetaProperty(object)
              || ((t.isMemberExpression(object) || t.isOptionalMemberExpression(object)) && !object.computed
                && ['constructor', 'callee'].includes(object.property.name)
                && !(object.property.name === 'constructor' && isBuiltinLiteralReceiver(object.object, p.scope)))) {
            nameReflection = constructorNameReflection = true;
          }
        }
        // `window.x`, `this.x` at the top of a script: the top-level binding `x`.
        const object = p.get('object');
        if (isScript && ((object.isIdentifier() && GLOBAL_OBJECT_NAMES.has(object.node.name) && !p.scope.getBinding(object.node.name))
            || (object.isThisExpression() && !p.findParent((q) => (q.isFunction() && !q.isArrowFunctionExpression()) || q.isClass())))) {
          reachGlobals(p.node.computed ? possibleTexts(p.get('property')) : t.isIdentifier(p.node.property) ? [p.node.property.name] : null);
        }
        // `globalThis.eval(code)`, `window.Function(...)`: global code; read as a value, unknown code.
        if ((prop === 'eval' || prop === 'Function') && t.isIdentifier(p.node.object) && !p.scope.getBinding(p.node.object.name)) {
          const called = (p.parentPath.isCallExpression() || p.parentPath.isNewExpression()) && p.parent.callee === p.node;
          reachGlobals(called ? compiledText(p.parentPath, prop === 'eval' ? 'script' : 'function', compiledNames).globalReach : null);
        }
      }
      // Code compiled by `Function` (or an indirect `eval`) runs in the global scope: it sees only the
      // file's top-level bindings (globals of a script), and of them only the names its text uses. A
      // direct `eval` runs in its caller's scope and reaches the bindings its text names there
      // (every visible one when the text is unknown). See compiled_code.mjs.
      if (t.isIdentifier(p.node) && (p.node.name === 'Function' || p.node.name === 'eval') && t.isReferenced(p.node, p.parent)
          && !p.scope.getBinding(p.node.name)) {
        const called = (p.parentPath.isCallExpression() || p.parentPath.isNewExpression()) && p.parent.callee === p.node;
        const propName = p.parentPath.isMemberExpression({ object: p.node }) && !p.parent.computed ? p.parent.property.name : null;
        const harmless = (p.node.name === 'Function' && (propName === 'prototype' || propName === 'toString' || propName === 'length' || propName === 'name'))
          || p.parentPath.isBinaryExpression({ operator: 'instanceof', right: p.node }) || p.parentPath.isUnaryExpression({ operator: 'typeof' });
        if (called && p.node.name === 'eval' && t.isCallExpression(p.parent)) {
          const reach = compiledText(p.parentPath, 'eval', compiledNames).reach;
          for (let scope = p.scope; scope; scope = scope.parent) {
            for (const [name, b] of Object.entries(scope.bindings)) if (!reach.names || reach.names.has(name)) compiledSees.add(b);
          }
          if (!reach.globalNames) reachGlobals(null); else reachGlobals(reach.globalNames);
        } else if (called) {
          reachGlobals(compiledText(p.parentPath, 'function', compiledNames).globalReach);
        } else if (!harmless) reachGlobals(null);
      }
    },
  });
  // A script's top-level bindings named by global code or through the global object.
  if (isScript && programScope && (globalNames === null || globalNames.size)) {
    for (const [name, b] of Object.entries(programScope.bindings)) if (globalNames === null || globalNames.has(name)) compiledSees.add(b);
  }
  const callable = (binding) => t.isFunction(binding.path.node) || t.isClass(binding.path.node)
    || (t.isVariableDeclarator(binding.path.node)
      && (t.isFunction(binding.path.node.init) || t.isClass(binding.path.node.init)));
  const aliasesOf = (binding) => [...bindings].filter((b) => t.isVariableDeclarator(b.path.node) && t.isIdentifier(b.path.node.init)
    && b.path.scope.getBinding(b.path.node.init.name) === binding);
  // Which functions reach a `.name` read or a stringification, over the whole file.
  const flow = analyzeValueFlow(ast);
  const observedNodes = new Set(flow.nameObservedFunctions());
  // An analysis that did not finish saw only part of the flow: any name or text may be observed.
  if (flow.hazard === 'analysis_budget') sourceReflection = true;
  // Source text that is observed: every binding declared or named inside it keeps its name.
  const regions = flow.sourceRegions();
  const sourceObserved = new Set();
  if (regions.length) {
    const inRegion = (pos) => pos != null && regions.some(([a, b]) => pos >= a && pos < b);
    for (const b of bindings) {
      if (inRegion(b.identifier.start) || b.referencePaths.some((r) => inRegion(r.node.start))
          || b.constantViolations.some((v) => inRegion(v.node.start))) sourceObserved.add(b);
    }
  }
  if (observedNodes.size) {
    // The binding that names each observed function or class (its declaration, or the variable,
    // parameter default or assignment an anonymous one takes its name from).
    traverse(ast, {
      Function(p) { mark(p); },
      Class(p) { mark(p); },
    });
  }
  function mark(p) {
    if (!observedNodes.has(p.node)) return;
    let name = p.node.id?.name;
    let scope = p.parentPath.scope;
    const parent = p.parentPath;
    if (!name && parent.isVariableDeclarator() && t.isIdentifier(parent.node.id)) name = parent.node.id.name;
    if (!name && (parent.isAssignmentExpression() || parent.isAssignmentPattern()) && t.isIdentifier(parent.node.left)) name = parent.node.left.name;
    if (p.node.id && p.isExpression()) scope = p.scope; // a named function/class expression binds its own name
    const binding = name && scope.getBinding(name);
    if (binding) { observedNames.add(binding); nameReflection = true; }
  }
  // Follow aliases both ways: `var b = a; b.name` observes `a`'s name.
  for (let changed = true; changed;) {
    changed = false;
    for (const binding of [...observedNames]) {
      const source = t.isVariableDeclarator(binding.path.node) && t.isIdentifier(binding.path.node.init)
        ? binding.path.scope.getBinding(binding.path.node.init.name) : null;
      for (const next of [...aliasesOf(binding), source].filter(Boolean)) {
        if (!observedNames.has(next)) { observedNames.add(next); changed = true; }
      }
    }
  }
  const nameObserved = (binding) => observedNames.has(binding)
    || (constructorNameReflection && (callable(binding) || inferredNameBindings.has(binding)));
  const protectedBindings = new Set([...bindings].filter((binding) => sourceReflection || nameObserved(binding)
    || compiledSees.has(binding) || sourceObserved.has(binding)));
  // `sourceRegions`: the ranges whose text must stay as it is; `sourceSensitive`: there are some
  // (or, when the analysis did not finish, the whole file is).
  protectedBindings.sourceRegions = sourceReflection ? [[0, Infinity]] : regions;
  protectedBindings.sourceSensitive = sourceReflection || regions.length > 0;
  protectedBindings.sourceObserved = sourceObserved;
  protectedBindings.compiledNames = compiledNames;
  protectedBindings.nameSensitive = nameReflection;
  // Also answer by declaring identifier: an embedder whose scopes come from its own copy of
  // @babel/traverse (a linked or nested install) holds different Binding objects for the same AST.
  for (const set of [protectedBindings, sourceObserved]) {
    const ids = new Set([...set].map((b) => b.identifier));
    set.has = (binding) => Set.prototype.has.call(set, binding) || (binding != null && ids.has(binding.identifier));
  }
  return protectedBindings;
}

// The reach of the code a `Function`/`eval` call compiles: for a direct eval, `reach`; for global
// code, `globalReach` (the top-level names it may use, or null).
function compiledText(callPath, kind, names) {
  const args = callPath.get('arguments');
  const variants = kind === 'function' ? possibleArgumentTexts(args) : (() => { const x = args[0] ? possibleTexts(args[0]) : ['']; return x && x.map((s) => [s]); })();
  const reach = compiledReach(variants, kind);
  for (const n of [...(reach.names || []), ...(reach.globalNames || [])]) names.add(n);
  const globalReach = reach.names && reach.globalNames ? [...reach.names, ...reach.globalNames] : null;
  return { reach, globalReach };
}

/** Reflective keys and unresolved object access have no closed receiver proof. */
export function hasUnresolvedDynamicPropertyAccess(ast) {
  let unsafe = false;
  traverse(ast, {
    ForInStatement() { unsafe = true; },
    BinaryExpression(p) {
      if (p.node.operator === 'in' && !t.isStringLiteral(p.node.left) && !t.isNumericLiteral(p.node.left)) unsafe = true;
    },
    'MemberExpression|OptionalMemberExpression'(p) {
      const property = p.node.computed ? p.node.property.value : p.node.property.name;
      // Reading the method itself also catches aliases and destructured callers.
      if (t.isIdentifier(p.node.object, { name: 'Object' })
          && ['hasOwn', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getOwnPropertyNames',
            'getOwnPropertySymbols', 'keys', 'entries'].includes(property)) unsafe = true;
      if (t.isIdentifier(p.node.object, { name: 'Reflect' })
          && ['get', 'set', 'has', 'deleteProperty', 'defineProperty', 'getOwnPropertyDescriptor', 'ownKeys'].includes(property)) unsafe = true;
      if (t.isIdentifier(p.node.object, { name: 'JSON' }) && property === 'stringify') {
        const direct = p.parentPath.isCallExpression() && p.parent.callee === p.node && !p.node.computed;
        if (!direct) unsafe = true; // Aliases and computed/optional serialization need a conservative guard.
      }
      if (['hasOwnProperty', 'propertyIsEnumerable'].includes(property)) unsafe = true;
      if (!p.node.computed || t.isStringLiteral(p.node.property) || t.isNumericLiteral(p.node.property)) return;
      const object = p.node.object;
      if (t.isThisExpression(object) || (t.isIdentifier(object) && p.scope.getBinding(object.name)?.kind === 'param')) unsafe = true;
      if (t.isIdentifier(object)) {
        const binding = p.scope.getBinding(object.name);
        if (t.isVariableDeclarator(binding?.path.node) && t.isObjectExpression(binding.path.node.init)) unsafe = true;
      }
    },
    VariableDeclarator(p) {
      if (!t.isObjectPattern(p.node.id) || !t.isIdentifier(p.node.init)) return;
      const methods = p.node.init.name === 'Object'
        ? new Set(['hasOwn', 'keys', 'entries', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', 'getOwnPropertyNames', 'getOwnPropertySymbols'])
        : p.node.init.name === 'Reflect'
          ? new Set(['get', 'set', 'has', 'deleteProperty', 'defineProperty', 'getOwnPropertyDescriptor', 'ownKeys'])
          : p.node.init.name === 'JSON' ? new Set(['stringify']) : null;
      if (methods && p.node.id.properties.some(pr => t.isObjectProperty(pr)
          && methods.has(pr.key.name || pr.key.value))) unsafe = true;
    },
  });
  return unsafe;
}
