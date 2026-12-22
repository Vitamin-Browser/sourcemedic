// Cheap source-text hazards: which functions and classes a program may stringify, without
// whole-file value flow. Used by the fast/safe unminify modes for editing and sharing.
import * as t from '@babel/types';
import { traverse } from './parse.js';

const NOT_FUNCTION = new Set([
  'StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral', 'BigIntLiteral',
  'RegExpLiteral', 'TemplateLiteral', 'ArrayExpression', 'ObjectExpression',
]);

const BUILTIN_RECEIVERS = new Set([
  'Array', 'Object', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Date', 'RegExp',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Error', 'JSON', 'Math', 'Reflect',
  'Proxy', 'Intl',
]);

// `Ctor.prototype.toString` of these does not return function source. `Function` is the exception.
const NON_FUNCTION_PROTOTYPES = new Set([
  ...BUILTIN_RECEIVERS,
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
]);

const COERCE_CALLS = new Set(['Number', 'String', 'Boolean', 'BigInt', 'Symbol']);

function propName(node) {
  if (!node.computed && t.isIdentifier(node.property)) return node.property.name;
  if (node.computed && t.isStringLiteral(node.property)) return node.property.value;
  return null;
}

function isToStringMember(node) {
  return (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) && propName(node) === 'toString';
}

function isPrototypeOf(node, names) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) return false;
  if (propName(node) !== 'prototype') return false;
  return t.isIdentifier(node.object) && names.has(node.object.name);
}

function isFunctionPrototype(node) {
  return isPrototypeOf(node, new Set(['Function']));
}

function isNonFunctionPrototypeToString(node) {
  return isPrototypeOf(node.object, NON_FUNCTION_PROTOTYPES);
}

function literalNotFunction(node) {
  return node && NOT_FUNCTION.has(node.type);
}

function unboundBuiltin(node, scope, names = BUILTIN_RECEIVERS) {
  return t.isIdentifier(node) && names.has(node.name) && !scope.getBinding(node.name);
}

/** Values whose `toString` cannot be function source: numbers, dates, `Math.random()`, and the like. */
function valueNotFunction(node, scope) {
  if (!node) return false;
  if (literalNotFunction(node)) return true;
  if (t.isUnaryExpression(node) || t.isBinaryExpression(node) || t.isUpdateExpression(node)) return true;
  if (unboundBuiltin(node, scope)) return true;
  if (t.isNewExpression(node) && unboundBuiltin(node.callee, scope)) return true;
  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const callee = node.callee;
    if (unboundBuiltin(callee, scope, COERCE_CALLS)) return true;
    if ((t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) && t.isIdentifier(callee.object)
        && !scope.getBinding(callee.object.name)) {
      if (callee.object.name === 'Math') return true;
      if (callee.object.name === 'Date' && propName(callee) === 'now') return true;
      if (callee.object.name === 'Number' || callee.object.name === 'String' || callee.object.name === 'Boolean') return true;
    }
  }
  return false;
}

function bindingFunction(binding) {
  if (!binding) return null;
  const path = binding.path;
  if (path.isFunctionDeclaration() || path.isClassDeclaration()) return path.node;
  if (path.isVariableDeclarator()) {
    const init = path.node.init;
    if (t.isFunction(init) || t.isClass(init)) return init;
    if (t.isIdentifier(init)) {
      const next = path.scope.getBinding(init.name);
      if (next && next !== binding) return bindingFunction(next);
    }
  }
  return null;
}

function constantNonFunction(binding) {
  if (!binding?.constant || !binding.path.isVariableDeclarator()) return false;
  return valueNotFunction(binding.path.node.init, binding.path.scope);
}

function callOf(path) {
  const parent = path.parentPath;
  if ((parent.isCallExpression() || parent.isOptionalCallExpression()) && parent.node.callee === path.node) return parent;
  return null;
}

/**
 * Bindings whose source text the program may read (`f.toString()`, `Function.prototype.toString.call(f)`).
 * `sourceRegions` are the `[start, end]` of those functions and classes. `sourceSensitive` is true
 * when there is at least one such region, or when a `toString` receiver could not be resolved
 * (`sourceRegions` then includes `[0, Infinity]`).
 *
 * This is a linear AST walk. It does not replace `protectedRenameBindings` for renaming: it only
 * answers the source-text question `normalizeJs` needs, cheaply enough for interactive editing.
 *
 * Number formatting (`n.toString(16)`), `Object.prototype.toString.call(x)` and other builtin
 * `toString` methods are not function-source reads.
 */
export function sourceTextHazards(ast) {
  const regions = [];
  const seen = new Set();
  let unknown = false;

  const hold = (node) => {
    if (!node || node.start == null || node.end == null) {
      unknown = true;
      return;
    }
    const key = `${node.start}:${node.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    regions.push([node.start, node.end]);
  };

  const consider = (path, recv) => {
    if (!recv) {
      unknown = true;
      return;
    }
    if (valueNotFunction(recv, path.scope)) return;
    if (t.isFunction(recv) || t.isClass(recv)) {
      hold(recv);
      return;
    }
    if (t.isIdentifier(recv)) {
      const binding = path.scope.getBinding(recv.name);
      const fn = bindingFunction(binding);
      if (fn) {
        hold(fn);
        return;
      }
      if (constantNonFunction(binding)) return;
      unknown = true;
      return;
    }
    if ((t.isMemberExpression(recv) || t.isOptionalMemberExpression(recv)) && isFunctionPrototype(recv)) {
      unknown = true;
      return;
    }
    unknown = true;
  };

  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(path) {
      if (!isToStringMember(path.node)) return;
      // `Object.prototype.toString`, `Date.prototype.toString`: type tags and dates, not source text.
      if (isNonFunctionPrototypeToString(path.node) && !path.scope.getBinding(path.node.object.object?.name)) return;
      const recv = path.node.object;
      if (isFunctionPrototype(recv) && !path.scope.getBinding('Function')) {
        const parent = path.parentPath;
        if ((parent.isCallExpression() || parent.isOptionalCallExpression()) && parent.node.callee === path.node) {
          consider(path, parent.node.arguments[0]);
          return;
        }
        if (parent.isMemberExpression() && (propName(parent.node) === 'call' || propName(parent.node) === 'apply')) {
          const call = parent.parentPath;
          if ((call.isCallExpression() || call.isOptionalCallExpression()) && call.node.callee === parent.node) {
            const arg = call.node.arguments[0];
            if (propName(parent.node) === 'apply' && t.isArrayExpression(arg)) consider(path, arg.elements[0]);
            else consider(path, arg);
            return;
          }
        }
        unknown = true;
        return;
      }
      // `n.toString(16)` is radix formatting. `Function.prototype.toString` takes no arguments.
      const call = callOf(path);
      if (call && call.node.arguments.length) return;
      consider(path, recv);
    },
  });

  regions.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const hazards = {
    sourceSensitive: unknown || regions.length > 0,
    sourceRegions: unknown ? [[0, Infinity], ...regions] : regions,
    nameSensitive: false,
  };
  return hazards;
}

/** True when the source mentions `toString`, so a reprint might change function source text. */
export function mayReadFunctionSource(code) {
  return /\btoString\b/.test(String(code || ''));
}
