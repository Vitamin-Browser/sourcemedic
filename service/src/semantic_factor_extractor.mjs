/**
 * Layer 2 — Static Semantic Factor-Graph & Caller-Context Extractor (canonical home: service/src/).
 *
 * Extracts POSITIVE & RELATIONAL semantic constraints statically from JS/TS/JSX ASTs (compiled
 * evidence only — never authored source) to feed into the Z3 MaxSMT factor-graph solver:
 *   1. `agreement_edges`: cross-binding & cross-function name-agreement edges from:
 *        - direct pass-through assignments (`const t = e`)
 *        - cross-function call-site argument <-> parameter alignment (`fn(userId)` <-> `function fn(a)`)
 *        - shared destructuring property sources (`const { items: r } = x`, `const { items: s } = y`)
 *   2. `destructure_priors`: direct property-name hints (`const { items: r } = x` => `r` strongly prefers `items`)
 *   3. `role_priors`: usage-inferred semantic roles (`collection`, `boolean`, `callback`, `numeric`, `string`)
 *   4. `extractCallerContext`: compact compiled call-site snippets outside a primary function span.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;

const COLLECTION_METHODS = new Set(['map', 'filter', 'reduce', 'forEach', 'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'find', 'some', 'every', 'flatMap', 'concat', 'includes']);
const STRING_METHODS = new Set(['trim', 'split', 'replace', 'replaceAll', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'substring', 'padStart', 'padEnd', 'match']);

export function extractSemanticFactors(code, {language = 'tsx'} = {}) {
  let ast;
  try {
    ast = parse(code, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx', 'typescript']});
  } catch {
    return {ok: false, agreement_edges: [], role_priors: {}, destructure_priors: {}};
  }

  const roleScores = new Map(); // name -> {collection, boolean, callback, numeric, string}
  const addRole = (name, role, pts = 1) => {
    if (!name || typeof name !== 'string') return;
    let rec = roleScores.get(name);
    if (!rec) { rec = {collection: 0, boolean: 0, callback: 0, numeric: 0, string: 0}; roleScores.set(name, rec); }
    rec[role] += pts;
  };

  const fnParams = new Map(); // fnName -> [paramName0, paramName1, ...]
  const agreementEdges = [];
  const edgeSeen = new Set();
  const addEdge = (u, v, weight, reason) => {
    if (!u || !v || u === v) return;
    const key = u < v ? `${u}|${v}|${reason}` : `${v}|${u}|${reason}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    agreementEdges.push({u, v, weight, reason});
  };

  const destructurePriors = {};
  const destructureByProp = new Map(); // propName -> [localName, ...]

  const recordFn = (name, params) => {
    if (!name || !Array.isArray(params)) return;
    const names = params.map(p => (p.type === 'Identifier' ? p.name : p.type === 'AssignmentPattern' && p.left.type === 'Identifier' ? p.left.name : null));
    if (names.some(Boolean)) fnParams.set(name, names);
  };

  // Pass 1: collect function parameter inventories + destructuring + pass-through aliases + role usage.
  traverse(ast, {
    FunctionDeclaration(p) {
      if (p.node.id?.name) recordFn(p.node.id.name, p.node.params);
    },
    VariableDeclarator(p) {
      const {id, init} = p.node;
      if (id.type === 'Identifier' && init) {
        if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
          recordFn(id.name, init.params);
        } else if (init.type === 'Identifier') {
          addEdge(id.name, init.name, 0.65, 'passthrough_alias');
        }
      }
      if (id.type === 'ObjectPattern') {
        for (const prop of id.properties) {
          if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier' && prop.value.type === 'Identifier') {
            const propName = prop.key.name;
            const localName = prop.value.name;
            if (propName !== localName) {
              destructurePriors[localName] = propName;
            }
            const list = destructureByProp.get(propName) || [];
            list.push(localName);
            destructureByProp.set(propName, list);
          }
        }
      }
    },
    MemberExpression(p) {
      if (p.node.computed || p.node.object.type !== 'Identifier' || p.node.property.type !== 'Identifier') return;
      const obj = p.node.object.name;
      const prop = p.node.property.name;
      if (COLLECTION_METHODS.has(prop) || prop === 'length') addRole(obj, 'collection', prop === 'length' ? 1 : 2);
      if (STRING_METHODS.has(prop)) addRole(obj, 'string', 2);
    },
    ForOfStatement(p) {
      if (p.node.right.type === 'Identifier') addRole(p.node.right.name, 'collection', 2);
    },
    UnaryExpression(p) {
      if (p.node.operator === '!' && p.node.argument.type === 'Identifier') {
        addRole(p.node.argument.name, 'boolean', 1);
      } else if (p.node.operator === '!' && p.node.argument.type === 'UnaryExpression' && p.node.argument.operator === '!' && p.node.argument.argument.type === 'Identifier') {
        addRole(p.node.argument.argument.name, 'boolean', 3);
      }
    },
    BinaryExpression(p) {
      if (['-', '*', '/', '%', '<', '>', '<=', '>='].includes(p.node.operator)) {
        if (p.node.left.type === 'Identifier') addRole(p.node.left.name, 'numeric', 1);
        if (p.node.right.type === 'Identifier') addRole(p.node.right.name, 'numeric', 1);
      }
    },
    CallExpression(p) {
      if (p.node.callee.type === 'Identifier') {
        const binding = p.scope.getBinding(p.node.callee.name);
        if (binding?.kind === 'param') addRole(p.node.callee.name, 'callback', 3);
      }
    },
  });

  // Pass 2: cross-function call-site argument <-> parameter alignment!
  traverse(ast, {
    CallExpression(p) {
      if (p.node.callee.type !== 'Identifier') return;
      const params = fnParams.get(p.node.callee.name);
      if (!params) return;
      for (let i = 0; i < Math.min(params.length, p.node.arguments.length); i++) {
        const paramName = params[i];
        const arg = p.node.arguments[i];
        if (!paramName || !arg) continue;
        if (arg.type === 'Identifier') {
          addEdge(arg.name, paramName, 0.75, 'callsite_arg_param');
        } else if (arg.type === 'MemberExpression' && !arg.computed && arg.property.type === 'Identifier') {
          destructurePriors[paramName] = destructurePriors[paramName] || arg.property.name;
        }
      }
    },
  });

  // Shared destructuring property agreement across bindings
  for (const [propName, locals] of destructureByProp.entries()) {
    const uniq = [...new Set(locals)];
    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        addEdge(uniq[i], uniq[j], 0.8, `shared_destructure:${propName}`);
      }
    }
  }

  const rolePriors = {};
  for (const [name, scores] of roleScores.entries()) {
    const entries = Object.entries(scores).filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1]);
    if (entries.length) {
      rolePriors[name] = {kind: entries[0][0], score: entries[0][1]};
    }
  }

  return {ok: true, agreement_edges: agreementEdges, role_priors: rolePriors, destructure_priors: destructurePriors};
}

/** Extract compact compiled call-site snippets outside a primary function span. */
export function extractCallerContext(chunkCode, primaryName, primarySpan, {maxSnippets = 3, maxChars = 180} = {}) {
  if (!chunkCode || !primaryName || !primarySpan) return [];
  let ast;
  try { ast = parse(chunkCode, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx', 'typescript']}); } catch { return []; }
  const snippets = [];
  const seen = new Set();
  const clip = (start, end) => {
    const raw = chunkCode.slice(Math.max(0, start), Math.min(chunkCode.length, end)).replace(/\s+/g, ' ').trim();
    return raw.length <= maxChars ? raw : raw.slice(0, maxChars - 3) + '...';
  };
  traverse(ast, {
    ReferencedIdentifier(p) {
      if (snippets.length >= maxSnippets) return;
      if (p.node.name !== primaryName) return;
      const pos = p.node.start ?? -1;
      if (pos >= primarySpan.start && pos < primarySpan.end) return;
      let cur = p.parentPath;
      while (cur && !cur.isStatement() && !cur.isVariableDeclarator() && !cur.isObjectProperty()) {
        if (cur.isCallExpression() && cur.node.callee === p.node) {
          const parent = cur.parentPath;
          if (parent && (parent.isMemberExpression() || parent.isVariableDeclarator() || parent.isAssignmentExpression() || parent.isReturnStatement())) cur = parent;
          break;
        }
        cur = cur.parentPath;
      }
      if (!cur || cur.node.start == null || cur.node.end == null) return;
      if (cur.node.start <= primarySpan.start && cur.node.end >= primarySpan.end) return;
      const text = clip(cur.node.start, cur.node.end);
      if (text && !seen.has(text)) {
        seen.add(text);
        snippets.push(text);
      }
    },
  });
  return snippets;
}
