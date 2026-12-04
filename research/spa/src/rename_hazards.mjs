import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
const traverse = traverseMod.default || traverseMod;

/** Conservative local guards. External reflection remains an explicit verification assumption. */
export function protectedRenameBindings(ast) {
  const bindings = new Set();
  const seenScopes = new Set();
  const inferredNameBindings = new Set();
  let nameReflection = false;
  let sourceReflection = false;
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
        if (prop === 'name') nameReflection = true;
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
      if ((t.isCallExpression(p.node) || t.isNewExpression(p.node))
          && t.isIdentifier(p.node.callee, { name: 'Function' })) sourceReflection = true;
      if (t.isReferenced(p.node, p.parent) && t.isIdentifier(p.node, { name: 'eval' })) sourceReflection = true;
    },
  });
  const callable = (binding) => t.isFunction(binding.path.node) || t.isClass(binding.path.node)
    || (t.isVariableDeclarator(binding.path.node)
      && (t.isFunction(binding.path.node.init) || t.isClass(binding.path.node.init)));
  const protectedBindings = new Set([...bindings].filter((binding) => sourceReflection || (nameReflection && (callable(binding) || inferredNameBindings.has(binding)))));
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
