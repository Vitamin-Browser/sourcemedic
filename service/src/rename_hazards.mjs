import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
const traverse = traverseMod.default || traverseMod;
import { analyzeValueFlow } from './value_flow.mjs';

const memo = new WeakMap();

/** Conservative local guards. External reflection remains an explicit verification assumption. */
export function protectedRenameBindings(ast) {
  if (!memo.has(ast)) memo.set(ast, computeProtectedBindings(ast));
  return memo.get(ast);
}

function computeProtectedBindings(ast) {
  const bindings = new Set();
  const seenScopes = new Set();
  const inferredNameBindings = new Set();
  let nameReflection = false;
  let constructorNameReflection = false;
  const observedNames = new Set();
  let sourceReflection = false;
  const compiledSees = new Set(); // bindings code compiled from strings can name
  const globalCode = [];          // texts compiled in the global scope (null: unknown text)
  const isCallableBinding = (binding, seen = new Set()) => {
    if (!binding || seen.has(binding)) return false;
    if (inferredNameBindings.has(binding)) return true;
    seen.add(binding);
    const node = binding.path.node;
    if (t.isFunction(node) || t.isClass(node)) return true;
    if (!t.isVariableDeclarator(node)) return false;
    if (t.isFunction(node.init) || t.isClass(node.init)) return true;
    return t.isIdentifier(node.init) && isCallableBinding(binding.path.scope.getBinding(node.init.name), seen);
  };
  traverse(ast, {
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
        // `globalThis.eval`, `window.Function`: global code (an indirect eval sees only globals).
        if ((prop === 'eval' || prop === 'Function') && t.isIdentifier(p.node.object) && !p.scope.getBinding(p.node.object.name)) globalCode.push(null);
        // A function's name is observed when `.name` is read on that function (or an alias), on a
        // function or class expression, or through `.constructor`/`new.target`. Reads on values of
        // unknown type are treated as data (assumption: names are not observed through them).
        if (prop === 'name') {
          const object = p.node.object;
          if (t.isIdentifier(object) && object.name === 'arguments' && !p.scope.getBinding('arguments')) {
            nameReflection = constructorNameReflection = true;
          } else if (t.isMetaProperty(object)
              || ((t.isMemberExpression(object) || t.isOptionalMemberExpression(object)) && !object.computed
                && ['constructor', 'callee'].includes(object.property.name))) {
            nameReflection = constructorNameReflection = true;
          }
        }
        if (prop === 'toString') {
          const object = p.node.object;
          if ((t.isIdentifier(object) && isCallableBinding(p.scope.getBinding(object.name)))
              || t.isFunction(object) || t.isClass(object)
              || ((t.isMemberExpression(object) || t.isOptionalMemberExpression(object))
                && ((!object.computed && object.property.name === 'constructor')
                  || (!object.computed && object.property.name === 'prototype' && t.isIdentifier(object.object, { name: 'Function' }))))) sourceReflection = true;
        }
        if (p.node.computed && !t.isStringLiteral(p.node.property) && !t.isNumericLiteral(p.node.property)
            && t.isIdentifier(p.node.object)) {
          const target = p.scope.getBinding(p.node.object.name);
          if (isCallableBinding(target)) sourceReflection = true;
        }
      }
      // Code compiled by `Function` (or an indirect `eval`) runs in the global scope: it observes no
      // source text and sees only the file's top-level bindings (globals of a script). A direct
      // `eval` sees every binding visible where it is called.
      if (t.isIdentifier(p.node) && (p.node.name === 'Function' || p.node.name === 'eval') && t.isReferenced(p.node, p.parent)
          && !p.scope.getBinding(p.node.name)) {
        const called = (p.parentPath.isCallExpression() || p.parentPath.isNewExpression()) && p.parent.callee === p.node;
        const harmless = (p.parentPath.isMemberExpression({ object: p.node }) && !p.parent.computed && p.parent.property.name === 'prototype')
          || p.parentPath.isBinaryExpression({ operator: 'instanceof', right: p.node }) || p.parentPath.isUnaryExpression({ operator: 'typeof' });
        if (called && p.node.name === 'eval' && t.isCallExpression(p.parent)) {
          for (let scope = p.scope; scope; scope = scope.parent) for (const b of Object.values(scope.bindings)) compiledSees.add(b);
        } else if (!harmless) {
          const args = called ? p.parent.arguments : null;
          const literal = args && args.length && args.every((a) => t.isStringLiteral(a) || (t.isTemplateLiteral(a) && !a.expressions.length));
          const text = literal ? args.map((a) => (t.isStringLiteral(a) ? a.value : a.quasis[0].value.cooked)).join(' ') : null;
          globalCode.push(text);
        }
      }
    },
  });
  const callable = (binding) => t.isFunction(binding.path.node) || t.isClass(binding.path.node)
    || (t.isVariableDeclarator(binding.path.node)
      && (t.isFunction(binding.path.node.init) || t.isClass(binding.path.node.init)));
  const aliasesOf = (binding) => [...bindings].filter((b) => t.isVariableDeclarator(b.path.node) && t.isIdentifier(b.path.node.init)
    && b.path.scope.getBinding(b.path.node.init.name) === binding);
  // Which functions reach a `.name` read or a stringification, over the whole file.
  const flow = analyzeValueFlow(ast);
  const observedNodes = new Set([...flow.nameObservedFunctions(), ...flow.stringifiedFunctions()]);
  // An analysis cut short by its budget saw only part of the flow: any name may be observed.
  if (flow.hazard === 'analysis_budget') sourceReflection = true;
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
  if (globalCode.length && ast.program?.sourceType !== 'module') {
    const words = globalCode.includes(null) ? null : new Set(globalCode.flatMap((text) => text.match(/[A-Za-z_$][\w$]*/g) || []));
    for (const b of bindings) if (b.scope.path.isProgram() && (!words || words.has(b.identifier.name))) compiledSees.add(b);
  }
  const protectedBindings = new Set([...bindings].filter((binding) => sourceReflection || nameObserved(binding) || compiledSees.has(binding)));
  protectedBindings.sourceSensitive = sourceReflection;
  protectedBindings.nameSensitive = nameReflection;
  return protectedBindings;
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
