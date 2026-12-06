// Where function values flow, over a whole file: which functions can have their name or source
// text observed at runtime. Flow-insensitive and field-based: values move through variables,
// destructuring, `obj.k` (one bucket per property name across all objects), array elements,
// arguments and returns of calls to known functions, conditionals, logical expressions and
// assignments. A function is observed when a value set containing it reaches a `.name` read or a
// stringification (`String(f)`, `f + ''`, template literals, `.toString()`). Values handed to code
// outside the file are not followed (assumption: external code does not read function names).
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';

const traverse = traverseMod.default || traverseMod;

export function observedFunctions(ast) {
  const ids = new Map();
  const key = (thing) => { if (!ids.has(thing)) ids.set(thing, ids.size); return ids.get(thing); };
  const pts = new Map();
  const edges = new Map();
  const add = (node, value) => {
    let set = pts.get(node);
    if (!set) pts.set(node, (set = new Set()));
    if (set.has(value)) return false;
    set.add(value);
    return true;
  };
  const edge = (from, to) => {
    if (from === to) return;
    let set = edges.get(from);
    if (!set) edges.set(from, (set = new Set()));
    set.add(to);
  };
  const prop = (name) => key(`prop:${name}`);
  const ELEM = key('elem');
  const ret = (binding) => key(binding).toString() + ':ret';
  const callSites = [];
  const sinks = [];
  const fnBinding = new Map(); // function node -> binding that names it

  // Expression -> graph nodes whose values it may take.
  const sources = (path) => {
    const n = path.node;
    if (!n) return [];
    if (t.isIdentifier(n)) { const b = path.scope.getBinding(n.name); return b ? [key(b)] : []; }
    if (t.isFunction(n) || t.isClass(n)) { const b = fnBinding.get(n); return b ? [key(b)] : []; }
    if ((t.isMemberExpression(n) || t.isOptionalMemberExpression(n))) {
      return n.computed ? (t.isStringLiteral(n.property) ? [prop(n.property.value)] : [ELEM]) : [prop(n.property.name)];
    }
    if (t.isConditionalExpression(n)) return [...sources(path.get('consequent')), ...sources(path.get('alternate'))];
    if (t.isLogicalExpression(n)) return [...sources(path.get('left')), ...sources(path.get('right'))];
    if (t.isAssignmentExpression(n)) return sources(path.get('right'));
    if (t.isSequenceExpression(n)) { const all = path.get('expressions'); return sources(all[all.length - 1]); }
    if (t.isAwaitExpression(n) || t.isParenthesizedExpression?.(n) || t.isTSAsExpression(n)) return sources(path.get(t.isAwaitExpression(n) ? 'argument' : 'expression'));
    if (t.isCallExpression(n) || t.isOptionalCallExpression(n)) {
      const node = key(n);
      callSites.push({ path, node });
      return [node];
    }
    return [];
  };
  const flowInto = (target, path) => { for (const s of sources(path)) edge(s, target); };
  const assignPattern = (pattern, from) => {
    if (!pattern) return;
    if (t.isIdentifier(pattern.node)) { const b = pattern.scope.getBinding(pattern.node.name); if (b) edge(from, key(b)); }
    else if (t.isMemberExpression(pattern.node) && !pattern.node.computed) edge(from, prop(pattern.node.property.name));
    else if (t.isObjectPattern(pattern.node)) {
      for (const p of pattern.get('properties')) {
        if (t.isRestElement(p.node)) continue;
        const k = p.node.computed ? null : (t.isIdentifier(p.node.key) ? p.node.key.name : p.node.key.value);
        assignPattern(p.get('value'), k ? prop(k) : ELEM);
      }
    } else if (t.isArrayPattern(pattern.node)) {
      for (const el of pattern.get('elements')) if (el.node) assignPattern(t.isRestElement(el.node) ? el.get('argument') : el, ELEM);
    } else if (t.isAssignmentPattern(pattern.node)) {
      assignPattern(pattern.get('left'), from);
      const target = key(pattern.node);
      edge(from, target);
    }
  };

  traverse(ast, {
    'FunctionDeclaration|ClassDeclaration'(path) {
      if (!path.node.id) return;
      const b = path.parentPath.scope.getBinding(path.node.id.name) || path.scope.getBinding(path.node.id.name);
      if (b) { fnBinding.set(path.node, b); add(key(b), b); }
    },
    VariableDeclarator(path) {
      const init = path.node.init;
      if (t.isIdentifier(path.node.id) && (t.isFunction(init) || t.isClass(init))) {
        const b = path.scope.getBinding(path.node.id.name);
        if (b) { fnBinding.set(init, b); add(key(b), b); }
      }
    },
    // Anonymous functions take their name from the binding they initialize: `a = () => 1` (a
    // default or an assignment) names the function `a`.
    'AssignmentPattern|AssignmentExpression'(path) {
      const left = path.node.left;
      const right = path.node.right;
      if (t.isIdentifier(left) && (t.isFunction(right) || t.isClass(right)) && !right.id) {
        const b = path.scope.getBinding(left.name);
        if (b) { fnBinding.set(right, b); add(key(b), b); }
      }
    },
  });
  traverse(ast, {
    VariableDeclarator(path) {
      if (!path.node.init) return;
      const tmp = key(path.node);
      flowInto(tmp, path.get('init'));
      assignPattern(path.get('id'), tmp);
    },
    AssignmentExpression(path) {
      const tmp = key(path.node);
      flowInto(tmp, path.get('right'));
      assignPattern(path.get('left'), tmp);
    },
    ObjectProperty(path) {
      if (!t.isObjectExpression(path.parent) || path.node.computed) return;
      const k = t.isIdentifier(path.node.key) ? path.node.key.name : path.node.key.value;
      flowInto(prop(k), path.get('value'));
    },
    ArrayExpression(path) { for (const el of path.get('elements')) if (el.node) flowInto(ELEM, t.isSpreadElement(el.node) ? el.get('argument') : el); },
    ReturnStatement(path) {
      const fn = path.getFunctionParent();
      const b = fn && fnBinding.get(fn.node);
      if (b && path.node.argument) flowInto(ret(b), path.get('argument'));
    },
    ArrowFunctionExpression(path) {
      const b = fnBinding.get(path.node);
      if (b && !t.isBlockStatement(path.node.body)) flowInto(ret(b), path.get('body'));
    },
    'CallExpression|OptionalCallExpression|NewExpression'(path) {
      sources(path); // registers the call site
      const callee = path.get('callee');
      // Stringification sinks: String(f), f.toString()
      if (t.isIdentifier(callee.node, { name: 'String' })) for (const a of path.get('arguments')) sinks.push({ path: a, kind: 'source' });
      if ((t.isMemberExpression(callee.node) || t.isOptionalMemberExpression(callee.node)) && !callee.node.computed
          && callee.node.property.name === 'toString') sinks.push({ path: callee.get('object'), kind: 'source' });
    },
    'MemberExpression|OptionalMemberExpression'(path) {
      const prop = path.node.computed ? (t.isStringLiteral(path.node.property) ? path.node.property.value : null) : path.node.property.name;
      if (prop === 'name') sinks.push({ path: path.get('object'), kind: 'name' });
      if (prop === 'toString' && t.isCallExpression(path.parent) && path.parent.callee === path.node) sinks.push({ path: path.get('object'), kind: 'source' });
    },
    BinaryExpression(path) {
      if (path.node.operator === '+') { sinks.push({ path: path.get('left'), kind: 'source' }); sinks.push({ path: path.get('right'), kind: 'source' }); }
    },
    TemplateLiteral(path) { for (const e of path.get('expressions')) sinks.push({ path: e, kind: 'source' }); },
  });

  // Propagate, wiring arguments to parameters and returns to call results as callees resolve.
  const wired = new Set();
  const propagate = () => {
    const work = [...pts.keys()];
    while (work.length) {
      const node = work.pop();
      const values = pts.get(node);
      for (const next of edges.get(node) || []) {
        let changed = false;
        for (const v of values) changed = add(next, v) || changed;
        if (changed) work.push(next);
      }
    }
  };
  for (let round = 0; round < 8; round++) {
    propagate();
    let more = false;
    for (const { path, node } of callSites) {
      for (const s of sources(path.get('callee'))) {
        for (const fb of pts.get(s) || []) {
          const tag = `${node}->${key(fb)}`;
          if (wired.has(tag)) continue;
          wired.add(tag);
          more = true;
          edge(ret(fb), node);
          const fnPath = fb.path.isVariableDeclarator() ? fb.path.get('init') : fb.path;
          if (!fnPath.isFunction?.()) continue;
          const params = fnPath.get('params');
          path.get('arguments').forEach((arg, i) => {
            if (!params[i] || t.isSpreadElement(arg.node)) return;
            const tmp = key(arg.node);
            flowInto(tmp, arg);
            assignPattern(t.isRestElement(params[i].node) ? params[i].get('argument') : params[i], tmp);
          });
        }
      }
    }
    if (!more) break;
  }
  propagate();

  const name = new Set();
  const source = new Set();
  for (const sink of sinks) {
    for (const s of sources(sink.path)) for (const b of pts.get(s) || []) (sink.kind === 'name' ? name : source).add(b);
  }
  return { name, source };
}
