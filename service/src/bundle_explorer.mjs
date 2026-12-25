/**
 * Indexes compiled JavaScript (one file or several) for cluster restoration: units (named
 * functions, top level or inside bundle wrappers), the call graph and bottom-up order, call,
 * callback, listener and JSX sites with snippets, argument shapes, return-value property reads,
 * strings, imports and exports (seeded into the SharedSymbolTable), DOM triggers and semantic
 * factors. Compiled evidence only.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {extractSemanticFactors} from './semantic_factor_extractor.mjs';
import {SharedSymbolTable} from './shared_symbol_table.mjs';
import {DomEventGraph} from './dom_event_graph.mjs';

const traverse = traverseModule.default || traverseModule;


function clip(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length <= maxChars ? s : s.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function extractParamNames(params) {
  if (!Array.isArray(params)) return [];
  return params.map((p, idx) => {
    if (p.type === 'Identifier') return p.name;
    if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') return p.left.name;
    if (p.type === 'RestElement' && p.argument.type === 'Identifier') return '...' + p.argument.name;
    if (p.type === 'ObjectPattern') {
      const keys = p.properties
        .filter(pr => pr.type === 'ObjectProperty' && pr.key.type === 'Identifier')
        .map(pr => pr.key.name)
        .slice(0, 4);
      return `{${keys.join(', ')}}`;
    }
    return `arg${idx}`;
  });
}

function objectKeysOf(node) {
  if (!node || node.type !== 'ObjectExpression') return [];
  const keys = [];
  for (const prop of node.properties || []) {
    if (prop.type === 'ObjectProperty' && !prop.computed) {
      if (prop.key.type === 'Identifier') keys.push(prop.key.name);
      else if (prop.key.type === 'StringLiteral') keys.push(prop.key.value);
    }
  }
  return keys;
}

/** Tarjan's strongly connected components -> bottom-up topological order (callees before callers!). */
function tarjanBottomUp(unitIds, edgesOf) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = []; // Tarjan naturally emits SCCs in reverse topological (callees-first / bottom-up) order!

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of edgesOf(v)) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  for (const id of unitIds) {
    if (!indices.has(id)) strongConnect(id);
  }
  return sccs;
}

/**
 * The units of a parsed file: top-level functions, classes and variables (exported or not), and
 * the outermost named functions and classes inside anonymous bundle wrappers. Every consumer
 * (the context engine, fingerprinting, library indexes, previous builds) cuts units this way.
 * @returns {{units: {name: string, kind: string, node: object, fnNode: object|null}[], exports: [string, string][], imports: [string, {source: string, imported: string}][]}}
 */
// `(() => {...})()`, `!function(){...}()`, `(function(){...}).call(this)`: a bundle wrapper, whose
// inner functions are the units.
function isWrapperCall(node) {
  let n = node;
  while (n && (n.type === 'UnaryExpression' || n.type === 'ParenthesizedExpression' || n.type === 'SequenceExpression')) {
    n = n.type === 'SequenceExpression' ? n.expressions[n.expressions.length - 1] : (n.argument ?? n.expression);
  }
  if (!n || (n.type !== 'CallExpression' && n.type !== 'NewExpression')) return false;
  let callee = n.callee;
  if (callee?.type === 'MemberExpression' && !callee.computed && ['call', 'apply'].includes(callee.property.name)) callee = callee.object;
  while (callee?.type === 'ParenthesizedExpression') callee = callee.expression;
  return callee?.type === 'FunctionExpression' || callee?.type === 'ArrowFunctionExpression';
}

function hasObjectMethods(node, depth = 0) {
  if (!node || node.type !== 'ObjectExpression' || depth > 2) return false;
  for (const prop of node.properties || []) {
    if (prop.type === 'ObjectMethod') return true;
    if (prop.type === 'ObjectProperty') {
      const v = prop.value;
      if (v && (v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression')) return true;
      if (v && v.type === 'ObjectExpression' && hasObjectMethods(v, depth + 1)) return true;
    }
  }
  return false;
}

function isWebpackModuleTable(node) {
  if (!node || node.type !== 'ObjectExpression' || !node.properties?.length) return false;
  let modCount = 0;
  for (const pr of node.properties) {
    const isModKey = pr.key && (pr.key.type === 'NumericLiteral' || pr.key.type === 'StringLiteral');
    if (!isModKey) continue;
    if (pr.type === 'ObjectMethod' && pr.params?.length >= 2 && pr.params.length <= 3) modCount++;
    else if (pr.type === 'ObjectProperty'
        && (pr.value?.type === 'FunctionExpression' || pr.value?.type === 'ArrowFunctionExpression')
        && pr.value.params?.length >= 2 && pr.value.params.length <= 3) modCount++;
  }
  return modCount > 0 && modCount >= node.properties.length / 2;
}

const COLLECTION_ITERATION_METHODS = new Set([
  'map', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'reduce', 'reduceRight', 'flatMap', 'sort', 'toSorted', 'forEach',
]);

function isCollectionIterationCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const prop = callee.property?.type === 'Identifier' ? callee.property.name : null;
  if (!prop) return false;
  if (COLLECTION_ITERATION_METHODS.has(prop)) return true;
  if (prop === 'from' && callee.object?.type === 'Identifier' && callee.object.name === 'Array') return true;
  return false;
}

function isInsideAnonymousCallback(path) {
  let fn = path.getFunctionParent();
  while (fn) {
    const isAnon = fn.isArrowFunctionExpression() || (fn.isFunctionExpression() && !fn.node.id);
    if (isAnon) {
      let cur = fn;
      let parent = fn.parentPath;
      while (parent?.isParenthesizedExpression()) { cur = parent; parent = parent.parentPath; }
      if (parent && (parent.isCallExpression() || parent.isOptionalCallExpression() || parent.isNewExpression())) {
        const args = parent.node.arguments || [];
        if (args.includes(cur.node) && !isWrapperCall(parent.node)) return true;
      }
    }
    fn = fn.getFunctionParent();
  }
  return false;
}

function classifyDeclaratorInit(init) {
  if (!init) return { kind: 'Variable', fnNode: null, classNode: null, objNode: null };
  if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
    return { kind: 'FunctionExpression', fnNode: init, classNode: null, objNode: null };
  }
  if (init.type === 'ClassExpression') {
    return { kind: 'ClassExpression', fnNode: null, classNode: init, objNode: null };
  }
  if (init.type === 'NewExpression' && init.callee?.type === 'ClassExpression') {
    return { kind: 'ClassExpression', fnNode: null, classNode: init.callee, objNode: null };
  }
  if (init.type === 'ObjectExpression' && !isWebpackModuleTable(init) && hasObjectMethods(init)) {
    return { kind: 'ObjectModule', fnNode: null, classNode: null, objNode: init };
  }
  if (init.type === 'CallExpression' && !isWrapperCall(init) && !isCollectionIterationCall(init)) {
    for (const arg of init.arguments || []) {
      if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') {
        return { kind: 'ComponentExpression', fnNode: arg, classNode: null, objNode: null };
      }
      if (arg?.type === 'ClassExpression') {
        return { kind: 'ComponentExpression', fnNode: null, classNode: arg, objNode: null };
      }
      if (arg?.type === 'ObjectExpression' && hasObjectMethods(arg)) {
        return { kind: 'ComponentExpression', fnNode: null, classNode: null, objNode: arg };
      }
    }
  }
  return { kind: 'Variable', fnNode: null, classNode: null, objNode: null };
}

function keyNameOf(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  if (key.type === 'NumericLiteral') return String(key.value);
  return null;
}

function collectObjectMethodNodes(objNode, prefix = '', depth = 0, out = []) {
  if (!objNode || objNode.type !== 'ObjectExpression' || depth > 2) return out;
  for (const prop of objNode.properties || []) {
    if (prop.start == null || prop.end == null) continue;
    const k = keyNameOf(prop.key);
    const label = k ? (prefix ? `${prefix}_${k}` : k) : null;
    if (prop.type === 'ObjectMethod') {
      if ((prop.params?.length || prop.body?.body?.length) && (prop.end - prop.start) >= 24) {
        out.push({ name: label || 'method', node: prop, fnNode: prop });
      }
    } else if (prop.type === 'ObjectProperty') {
      const v = prop.value;
      if (v && (v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression')) {
        if ((v.params?.length || v.body?.body?.length || v.body) && (prop.end - prop.start) >= 24) {
          out.push({ name: label || 'fn', node: prop, fnNode: v });
        }
      } else if (v && v.type === 'ObjectExpression' && depth < 2) {
        collectObjectMethodNodes(v, label || prefix, depth + 1, out);
      }
    }
  }
  return out;
}

const DECOMPOSE_CONTAINER_CHARS = 2800;

export function discoverUnits(ast) {
  const units = [];
  const exports = [];
  const imports = [];
  const coveredNodes = [];
  const registerUnit = (name, kind, node, fnNode = null, extra = null) => {
    if (!name || node.start == null || node.end == null) return;
    units.push({name, kind, node, fnNode, ...(extra || {})});
  };
  const registerMaybeDecompose = (name, kind, node, fnNode, classNode, objNode) => {
    const size = (node.end ?? 0) - (node.start ?? 0);
    if (classNode && size >= DECOMPOSE_CONTAINER_CHARS) {
      const methods = (classNode.body?.body || []).filter(
        (m) => m.type === 'ClassMethod' && m.start != null && m.end != null && (m.end - m.start) >= 24 && (m.params?.length || m.body?.body?.length),
      );
      if (methods.length >= 2) {
        coveredNodes.push(node);
        for (const m of methods) {
          const mName = keyNameOf(m.key) || 'method';
          registerUnit(mName, 'ClassMethod', m, m, { wrapperKind: 'class_method', ownerName: name });
        }
        return;
      }
    }
    if (objNode && size >= DECOMPOSE_CONTAINER_CHARS) {
      const methods = collectObjectMethodNodes(objNode);
      if (methods.length >= 2) {
        coveredNodes.push(node);
        for (const m of methods) {
          registerUnit(m.name, 'ObjectMethod', m.node, m.fnNode, { wrapperKind: 'object_method', ownerName: name });
        }
        return;
      }
    }
    registerUnit(name, kind, node, fnNode);
  };
  const addExport = (local, exp) => exports.push([local, exp]);
  for (const stmt of ast.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      const src = stmt.source?.value || '';
      for (const spec of stmt.specifiers || []) {
        const local = spec.local?.name;
        if (!local) continue;
        const imported = spec.type === 'ImportDefaultSpecifier' ? 'default'
          : spec.type === 'ImportNamespaceSpecifier' ? '*'
          : (spec.imported?.name || spec.imported?.value || local);
        imports.push([local, {source: src, imported}]);
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        const d = stmt.declaration;
        if (d.type === 'FunctionDeclaration' && d.id?.name) {
          registerUnit(d.id.name, 'FunctionDeclaration', d, d);
          addExport(d.id.name, d.id.name);
        } else if (d.type === 'ClassDeclaration' && d.id?.name) {
          registerMaybeDecompose(d.id.name, 'ClassDeclaration', d, null, d, null);
          addExport(d.id.name, d.id.name);
        } else if (d.type === 'VariableDeclaration') {
          for (const decl of d.declarations) {
            if (decl.id?.type === 'Identifier' && decl.init && !isWrapperCall(decl.init)) {
              const info = classifyDeclaratorInit(decl.init);
              registerMaybeDecompose(decl.id.name, info.kind, decl, info.fnNode, info.classNode, info.objNode);
              addExport(decl.id.name, decl.id.name);
            }
          }
        }
      }
      for (const spec of stmt.specifiers || []) {
        const local = spec.local?.name;
        const exp = spec.exported?.name || spec.exported?.value;
        if (local && exp) addExport(local, exp);
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const d = stmt.declaration;
      if (d.type === 'Identifier') addExport(d.name, 'default');
      else if (d.type === 'FunctionDeclaration' && d.id?.name) {
        registerUnit(d.id.name, 'FunctionDeclaration', d, d);
        addExport(d.id.name, 'default');
      } else if (d.type === 'ClassDeclaration' && d.id?.name) {
        registerMaybeDecompose(d.id.name, 'ClassDeclaration', d, null, d, null);
        addExport(d.id.name, 'default');
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      registerUnit(stmt.id.name, 'FunctionDeclaration', stmt, stmt);
    } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
      registerMaybeDecompose(stmt.id.name, 'ClassDeclaration', stmt, null, stmt, null);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier' && decl.init && !isWrapperCall(decl.init)) {
          const info = classifyDeclaratorInit(decl.init);
          registerMaybeDecompose(decl.id.name, info.kind, decl, info.fnNode, info.classNode, info.objNode);
        }
      }
    } else if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression') {
      // CommonJS `exports.foo = bar` / `module.exports = ...`
      const {left, right} = stmt.expression;
      if (left.type === 'MemberExpression' && !left.computed && left.object.type === 'Identifier' && left.object.name === 'exports' && left.property.type === 'Identifier' && right.type === 'Identifier') {
        addExport(right.name, left.property.name);
      }
    }
  }

  // Bundles wrap their code (IIFEs, webpack/rollup module factories, UMD): the outermost named
  // functions, classes, and wrapped components inside anonymous wrappers are units too.
  const topLevel = [...units.map((u) => u.node), ...coveredNodes].sort((x, y) => x.start - y.start);
  const covered = (start) => {
    let lo = 0, hi = topLevel.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (start < topLevel[mid].start) hi = mid - 1;
      else if (start >= topLevel[mid].end) lo = mid + 1;
      else return true;
    }
    return false;
  };
  traverse(ast, {
    Function(p) {
      const n = p.node;
      if (n.start == null || covered(n.start)) { p.skip(); return; }
      if (p.isFunctionDeclaration() && n.id?.name) {
        registerUnit(n.id.name, 'FunctionDeclaration', n, n);
        p.skip();
      } else if (p.parentPath.isVariableDeclarator() && p.parent.id?.type === 'Identifier' && p.parent.init === n) {
        registerUnit(p.parent.id.name, 'FunctionExpression', p.parent, n);
        p.skip();
      }
    },
    Class(p) {
      const n = p.node;
      if (n.start == null || covered(n.start)) { p.skip(); return; }
      if (p.isClassDeclaration() && n.id?.name) {
        registerMaybeDecompose(n.id.name, 'ClassDeclaration', n, null, n, null);
        p.skip();
      } else if (p.parentPath.isVariableDeclarator() && p.parent.id?.type === 'Identifier' && p.parent.init === n) {
        registerMaybeDecompose(p.parent.id.name, 'ClassExpression', p.parent, null, n, null);
        p.skip();
      } else if (p.parentPath.isNewExpression() && p.parent.callee === n
          && p.parentPath.parentPath?.isVariableDeclarator() && p.parentPath.parent.id?.type === 'Identifier'
          && p.parentPath.parent.init === p.parent) {
        registerMaybeDecompose(p.parentPath.parent.id.name, 'ClassExpression', p.parentPath.parent, null, n, null);
        p.skip();
      }
    },
    VariableDeclarator(p) {
      const n = p.node;
      if (n.start == null || covered(n.start)) return;
      if (n.id?.type !== 'Identifier' || !n.init || isWrapperCall(n.init)) return;
      if (isInsideAnonymousCallback(p)) return;
      const info = classifyDeclaratorInit(n.init);
      if (info.kind === 'ComponentExpression' || info.kind === 'ObjectModule') {
        registerMaybeDecompose(n.id.name, info.kind, n, info.fnNode, info.classNode, info.objNode);
        p.skip();
      }
    },
  });

  units.sort((x, y) => x.node.start - y.node.start);
  return {units, exports, imports};
}

export function detectWebpackRuntimeRole(code) {
  const s = String(code || '');
  if (!s || s.length > 2600) return null;
  if (/exports\s*:\s*\{\s*\}/.test(s) && /\.exports\b/.test(s) && /\([a-zA-Z_$][\w$]*,\s*[a-zA-Z_$][\w$]*\.exports/.test(s)) {
    return 'webpack_require: loads and caches Webpack modules by numeric ID';
  }
  if (/Object\.defineProperty\s*\([^,]+,[^,]+,\s*\{\s*enumerable\s*:\s*(?:!0|true)\s*,\s*get\s*:/.test(s) && /for\s*\(\s*(?:var|let|const)\s+\w+\s+in\s+/.test(s)) {
    return 'webpack_define_exports: defines enumerable getter properties on module exports (o.d)';
  }
  if (/Object\.prototype\.hasOwnProperty\.call\s*\(/.test(s) && s.length < 220) {
    return 'webpack_has_own_prop: Object.prototype.hasOwnProperty wrapper (o.o)';
  }
  if (/Symbol\.toStringTag/.test(s) && /__esModule/.test(s)) {
    return 'webpack_make_namespace: marks exports object with __esModule (o.r)';
  }
  if (/\.O\s*=\s*\(/.test(s) && /\.splice\s*\(/.test(s) && /\.push\s*\(/.test(s)) {
    return 'webpack_deferred_chunks: executes deferred entry modules once async chunks load (o.O)';
  }
  if ((/webpackChunk/.test(s) && /splice|push|installedChunks|Array\.isArray/.test(s))
      || (/\.m\[[^\]]+\]\s*=/.test(s) && /\.O\s*\(/.test(s) && /\.some\s*\(/.test(s))) {
    return 'webpack_chunk_loader: JSONP async chunk registration & installation callback';
  }
  return null;
}

export class BundleContextEngine {
  /**
   * @param {string | Record<string, string>} input - single chunk string or `{filename: code}` bundle map
   * @param {object} [options]
   * @param {SharedSymbolTable} [options.symbolTable]
   */
  constructor(input, {
    symbolTable = null,
    domEventGraph = null,
    html = '',
    refDom = null,
    uiContext = null,
    screenshotPath = null,
    screenshotDataUrl = null,
  } = {}) {
    this.files = typeof input === 'string' ? {'bundle.js': input} : {...input};
    this.symbolTable = symbolTable || new SharedSymbolTable();
    /** @type {Map<string, object>} unitId -> unit record */
    this.units = new Map();
    /** @type {Map<string, string[]>} emittedName -> [unitId, ...] */
    this.byName = new Map();
    /** @type {Map<string, object[]>} emittedName -> call/callback/listener/JSX site records */
    this.callSites = new Map();
    /** @type {Map<string, object[]>} targetUnitId -> call/callback/listener/JSX site records */
    this.callSitesByUnit = new Map();
    /** @type {Map<string, Set<string>>} emittedName -> property names read/written on binding */
    this.propAccesses = new Map();
    /** @type {Map<string, Set<string>>} targetUnitId -> property names read/written on binding */
    this.propAccessesByUnit = new Map();
    /** @type {Map<string, Set<string>>} emittedName -> property names read on return value of `emittedName(...)` */
    this.returnProps = new Map();
    /** @type {Map<string, Set<string>>} targetUnitId -> property names read on return value of unit */
    this.returnPropsByUnit = new Map();
    /** @type {Map<string, Map<number, Set<string>>>} emittedName -> argIndex -> Set<objectKeys> */
    this.argObjectShapes = new Map();
    /** @type {Map<string, Map<number, Set<string>>>} targetUnitId -> argIndex -> Set<objectKeys> */
    this.argObjectShapesByUnit = new Map();
    /** @type {Map<string, {source: string, imported: string}>} */
    this.imports = new Map();
    /** @type {Map<string, Set<string>>} localName -> Set<exportedName> */
    this.exports = new Map();
    /** @type {Array<{file: string, unitId: string|null, value: string}>} */
    this.stringIndex = [];
    this.semanticFactorsByFile = new Map();
    /** @type {Map<string, Map<string, {name: string, snippet: string, start: number, end: number}>>} */
    this.enclosingBindings = new Map();
    /** @type {Map<string, string[]>} */
    this.entrySnippets = new Map();
    /** @type {Map<string, Map<string, {unitId: string, name: string}>>} webpackModuleId -> exportKey -> target */
    this.webpackExports = new Map();
    /** @type {Map<string, Map<string, {unitId: string, name: string}>>} file -> exportKey -> target */
    this.fileExports = new Map();
    /** @type {Array<object>} deferred cross-module call / reference sites resolved after all files are indexed */
    this._pendingModuleSites = [];
    /** @type {Array<object>} deferred cross-module return-prop / arg-shape records */
    this._pendingModuleMeta = [];

    for (const [file, code] of Object.entries(this.files)) {
      this._indexFile(file, String(code || ''));
    }
    this._resolveCrossModuleEdges();
    this.domEventGraph = domEventGraph || new DomEventGraph({
      html,
      refDom,
      uiContext,
      screenshotPath,
      screenshotDataUrl,
    });
    this.domEventGraph.indexFiles(this.files);
    this._seedAnchors();
    this._computeCallGraph();
  }

  _addToSetMap(map, key, val) {
    if (!key || !val) return;
    let s = map.get(key);
    if (!s) { s = new Set(); map.set(key, s); }
    s.add(val);
  }

  _indexFile(file, code) {
    let ast;
    try {
      ast = parse(code, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx', 'typescript']});
    } catch {
      return;
    }

    // Extract static semantic factors for this file (role priors, destructuring, call-site agreement edges)
    this.semanticFactorsByFile.set(file, extractSemanticFactors(code));

    // Step 1: Index top-level declarations, imports, and exports
    const fileUnits = [];
    const nodeToUnit = new Map();
    const registerUnit = (name, kind, node, fnNode = null, extra = null) => {
      if (!name || node.start == null || node.end == null) return;
      const wrapperKind = extra?.wrapperKind || null;
      const ownerName = extra?.ownerName || null;
      const qualified = ownerName ? `${ownerName}.${name}` : name;
      const unitId = `${file}::${qualified}@${node.start}`;
      const rawCode = code.slice(node.start, node.end);
      const unitCode = wrapperKind === 'class_method'
        ? `class __SM_Class__ extends __SM_Base__ {\n${rawCode}\n}`
        : wrapperKind === 'object_method'
          ? `({\n${rawCode}\n})`
          : rawCode;
      const isFn = Boolean(fnNode)
        || ['FunctionDeclaration', 'ClassDeclaration', 'ClassExpression', 'ClassMethod', 'ObjectMethod', 'ComponentExpression', 'ObjectModule'].includes(kind);
      const params = fnNode ? extractParamNames(fnNode.params) : [];
      const rec = {
        id: unitId,
        file,
        name,
        kind,
        isFunction: isFn,
        wrapperKind,
        ownerName,
        rawCode,
        async: Boolean(fnNode?.async),
        params,
        signature: fnNode ? `${fnNode?.async ? 'async ' : ''}${qualified}(${params.join(', ')})` : `${kind} ${qualified}`,
        start: node.start,
        end: node.end,
        code: unitCode,
        scopeKey: `${file}::0`,
        references: new Set(),
        callees: new Set(),
        calleeIds: new Set(),
        calleeExprById: new Map(),
        freeCallees: new Set(),
        callers: new Set(),
        strings: [],
        jsxTags: new Set(),
      };
      this.units.set(unitId, rec);
      fileUnits.push(rec);
      nodeToUnit.set(node, rec);
      const arr = this.byName.get(name) || [];
      arr.push(unitId);
      this.byName.set(name, arr);
    };

    const found = discoverUnits(ast);
    for (const [local, info] of found.imports) this.imports.set(local, info);
    for (const [local, exp] of found.exports) this._addToSetMap(this.exports, local, exp);
    for (const u of found.units) registerUnit(u.name, u.kind, u.node, u.fnNode, { wrapperKind: u.wrapperKind, ownerName: u.ownerName });

    // Map each registered unit's Babel binding so same-name units in separate closures/modules
    // (or local variables shadowing a unit name) never collide in the call graph or context packs.
    const bindingToUnit = new Map();
    traverse(ast, {
      'FunctionDeclaration|ClassDeclaration'(p) {
        const rec = nodeToUnit.get(p.node);
        if (!rec) return;
        const b = p.scope.parent?.getBinding(rec.name) ?? p.scope.getBinding(rec.name);
        if (b) {
          bindingToUnit.set(b, rec);
          rec.scopeKey = `${file}::${b.scope?.path?.node?.start ?? 0}`;
        }
      },
      VariableDeclarator(p) {
        const rec = nodeToUnit.get(p.node);
        if (!rec) return;
        const b = p.scope.getBinding(rec.name);
        if (b) {
          bindingToUnit.set(b, rec);
          rec.scopeKey = `${file}::${b.scope?.path?.node?.start ?? 0}`;
        }
      },
    });
    const resolveTarget = (path, name) => {
      const b = path.scope.getBinding(name);
      if (b) {
        const hit = bindingToUnit.get(b);
        return hit ? { targetId: hit.id, shadowed: false } : { targetId: null, shadowed: true };
      }
      return { targetId: null, shadowed: false };
    };

    // Index file-level ES/CJS exports for multi-file Vite/Rollup cross-module resolution.
    if (found.exports.length) {
      let fExp = this.fileExports.get(file);
      if (!fExp) { fExp = new Map(); this.fileExports.set(file, fExp); }
      const topUnitsByName = new Map();
      for (const u of fileUnits) {
        if (u.scopeKey === `${file}::0` && !topUnitsByName.has(u.name)) topUnitsByName.set(u.name, u);
      }
      for (const [local, exp] of found.exports) {
        const tu = topUnitsByName.get(local);
        if (tu && !fExp.has(exp)) fExp.set(exp, { unitId: tu.id, name: tu.name });
      }
    }

    // Index Webpack 4/5 module factories, export tables (`e.d`, `Object.defineProperty`, `m.exports`),
    // require functions (`function e(o) { ... t[o](u, u.exports, e) ... }`), module bindings (`var o = e(396)`),
    // CJS interop wrappers (`var od = e.n(o)`), and ESM namespace/named imports (`import * as ns from './mod.js'`).
    const requireBindings = new Set();
    const bindingToWebpackMod = new Map(); // Babel binding -> moduleId string
    const bindingToWebpackInterop = new Map(); // Babel binding (`e.n(o)`) -> moduleId string
    const bindingToEsmNamespace = new Map(); // Babel binding -> source specifier string
    const bindingToEsmNamed = new Map(); // Babel binding -> { source, imported }

    const propKeyName = (node, computed = false) => {
      if (!node) return null;
      if (!computed && node.type === 'Identifier') return node.name;
      if (node.type === 'StringLiteral') return node.value;
      if (node.type === 'NumericLiteral') return String(node.value);
      return null;
    };

    const unwrapReturnIdentPath = (fnPath) => {
      if (!fnPath || !fnPath.node) return null;
      const body = fnPath.get('body');
      if (body.isIdentifier()) return body;
      if (body.isBlockStatement()) {
        const stmts = body.get('body');
        if (stmts.length === 1 && stmts[0].isReturnStatement()) {
          const arg = stmts[0].get('argument');
          if (arg?.isIdentifier()) return arg;
        }
      }
      return null;
    };

    const registerWebpackExport = (modId, expKey, identPath) => {
      if (modId == null || !expKey || !identPath?.isIdentifier()) return;
      const res = resolveTarget(identPath, identPath.node.name);
      if (!res.targetId) return;
      const key = String(modId);
      let modMap = this.webpackExports.get(key);
      if (!modMap) { modMap = new Map(); this.webpackExports.set(key, modMap); }
      if (!modMap.has(expKey)) {
        modMap.set(expKey, { unitId: res.targetId, name: identPath.node.name });
      }
    };

    const inspectWebpackFactory = (modId, fnPath) => {
      const params = fnPath.node.params || [];
      if (params.length < 1 || params.length > 3 || !params.every(p => p.type === 'Identifier')) return;
      const modParam = params[0]?.name || null;
      const expParam = params[1]?.name || null;
      const reqParam = params[2]?.name || null;
      const modBinding = modParam ? fnPath.scope.getBinding(modParam) : null;
      const expBinding = expParam ? fnPath.scope.getBinding(expParam) : null;
      const reqBinding = reqParam ? fnPath.scope.getBinding(reqParam) : null;
      let sawExportOrReq = false;

      const isExpRef = (p) => {
        if (!p?.node) return false;
        if (expBinding && p.isIdentifier() && p.scope.getBinding(p.node.name) === expBinding) return true;
        if (modBinding && p.isMemberExpression() && !p.node.computed &&
            p.node.object.type === 'Identifier' && p.node.property.type === 'Identifier' &&
            p.node.property.name === 'exports' && p.scope.getBinding(p.node.object.name) === modBinding) {
          return true;
        }
        return false;
      };
      const isReqRef = (p) => Boolean(reqBinding && p?.isIdentifier() && p.scope.getBinding(p.node.name) === reqBinding);

      fnPath.traverse({
        CallExpression(cp) {
          const callee = cp.get('callee');
          const args = cp.get('arguments');
          // Webpack 5: `req.d(exports, { a: () => fn, b: () => fn2 })`
          // Webpack 4: `req.d(exports, "a", () => fn)`
          if (callee.isMemberExpression() && !callee.node.computed &&
              callee.node.property.type === 'Identifier' && callee.node.property.name === 'd' &&
              isReqRef(callee.get('object')) && args.length >= 2 && isExpRef(args[0])) {
            sawExportOrReq = true;
            if (args.length === 2 && args[1].isObjectExpression()) {
              for (const propPath of args[1].get('properties')) {
                if (propPath.isObjectProperty()) {
                  const ek = propKeyName(propPath.node.key, propPath.node.computed);
                  const valPath = propPath.get('value');
                  const idPath = valPath.isFunction() ? unwrapReturnIdentPath(valPath) : (valPath.isIdentifier() ? valPath : null);
                  if (ek && idPath) registerWebpackExport(modId, ek, idPath);
                } else if (propPath.isObjectMethod()) {
                  const ek = propKeyName(propPath.node.key, propPath.node.computed);
                  const idPath = unwrapReturnIdentPath(propPath);
                  if (ek && idPath) registerWebpackExport(modId, ek, idPath);
                }
              }
            } else if (args.length >= 3 && args[1].isStringLiteral()) {
              const ek = args[1].node.value;
              const idPath = args[2].isFunction() ? unwrapReturnIdentPath(args[2]) : (args[2].isIdentifier() ? args[2] : null);
              if (ek && idPath) registerWebpackExport(modId, ek, idPath);
            }
          }
          // `Object.defineProperty(exports, "a", { get: () => fn })`
          if (callee.isMemberExpression() && !callee.node.computed &&
              callee.node.object.type === 'Identifier' && callee.node.object.name === 'Object' &&
              callee.node.property.type === 'Identifier' && callee.node.property.name === 'defineProperty' &&
              args.length >= 3 && isExpRef(args[0]) && args[1].isStringLiteral() && args[2].isObjectExpression()) {
            const ek = args[1].node.value;
            for (const propPath of args[2].get('properties')) {
              const pk = propKeyName(propPath.node.key, propPath.node.computed);
              if (pk === 'get') {
                const fnP = propPath.isObjectMethod() ? propPath : propPath.get('value');
                const idPath = fnP.isFunction() ? unwrapReturnIdentPath(fnP) : null;
                if (idPath) { sawExportOrReq = true; registerWebpackExport(modId, ek, idPath); }
              } else if (pk === 'value' && propPath.isObjectProperty() && propPath.get('value').isIdentifier()) {
                sawExportOrReq = true;
                registerWebpackExport(modId, ek, propPath.get('value'));
              }
            }
          }
          // Direct `req(otherModId)` marks this factory as using webpack require
          if (isReqRef(callee) && args.length >= 1 && (args[0].isNumericLiteral() || args[0].isStringLiteral())) {
            sawExportOrReq = true;
          }
        },
        AssignmentExpression(ap) {
          const left = ap.get('left');
          const right = ap.get('right');
          // `module.exports = fn` or `module.exports = { a: fn, b }`
          if (isExpRef(left)) {
            sawExportOrReq = true;
            if (right.isIdentifier()) {
              registerWebpackExport(modId, 'default', right);
            } else if (right.isObjectExpression()) {
              for (const propPath of right.get('properties')) {
                if (propPath.isObjectProperty()) {
                  const ek = propKeyName(propPath.node.key, propPath.node.computed);
                  const vp = propPath.get('value');
                  if (ek && vp.isIdentifier()) registerWebpackExport(modId, ek, vp);
                }
              }
            }
          } else if (left.isMemberExpression() && isExpRef(left.get('object'))) {
            // `exports.a = fn` or `module.exports.a = fn`
            const ek = propKeyName(left.node.property, left.node.computed);
            if (ek && right.isIdentifier()) {
              sawExportOrReq = true;
              registerWebpackExport(modId, ek, right);
            }
          }
        },
      });
      if (sawExportOrReq && reqBinding) requireBindings.add(reqBinding);
    };

    traverse(ast, {
      ImportDeclaration(p) {
        const src = p.node.source?.value || '';
        if (!src) return;
        for (const spec of p.node.specifiers || []) {
          const local = spec.local?.name;
          if (!local) continue;
          const b = p.scope.getBinding(local);
          if (!b) continue;
          if (spec.type === 'ImportNamespaceSpecifier') {
            bindingToEsmNamespace.set(b, src);
          } else if (spec.type === 'ImportDefaultSpecifier') {
            bindingToEsmNamed.set(b, { source: src, imported: 'default' });
          } else if (spec.type === 'ImportSpecifier') {
            bindingToEsmNamed.set(b, { source: src, imported: spec.imported?.name || spec.imported?.value || local });
          }
        }
      },
      ObjectProperty(p) {
        const val = p.get('value');
        if (!val.isFunctionExpression() && !val.isArrowFunctionExpression()) return;
        const modId = propKeyName(p.node.key, p.node.computed);
        if (modId == null) return;
        inspectWebpackFactory(modId, val);
      },
      ObjectMethod(p) {
        const modId = propKeyName(p.node.key, p.node.computed);
        if (modId == null) return;
        inspectWebpackFactory(modId, p);
      },
      // Detect outer webpack runtime require function: `e.d = ...` / `e.o = ...` / `e.n = ...` / `e.r = ...`
      AssignmentExpression(p) {
        const l = p.node.left;
        if (l?.type === 'MemberExpression' && !l.computed && l.object?.type === 'Identifier' &&
            l.property?.type === 'Identifier' && ['d', 'o', 'n', 'r', 'm', 'c'].includes(l.property.name)) {
          const b = p.scope.getBinding(l.object.name);
          if (b && (b.path.isFunctionDeclaration() || b.path.isVariableDeclarator())) {
            requireBindings.add(b);
          }
        }
      },
      FunctionDeclaration(p) {
        if (!p.node.id?.name || p.node.params.length !== 1) return;
        const fnText = code.slice(p.node.start, Math.min(p.node.end, p.node.start + 320));
        if (fnText.includes('.exports') && /\[[^\]]+\]\([^)]*\.exports/.test(fnText)) {
          const b = p.scope.parent?.getBinding(p.node.id.name) ?? p.scope.getBinding(p.node.id.name);
          if (b) requireBindings.add(b);
        }
      },
    });

    // Second quick pass: map `const o = req(396)` and `const od = req.n(o)` bindings
    if (requireBindings.size > 0) {
      const isRequireCall = (callPath) => {
        if (!callPath?.isCallExpression()) return null;
        const callee = callPath.get('callee');
        if (!callee.isIdentifier()) return null;
        const b = callee.scope.getBinding(callee.node.name);
        if (!b || !requireBindings.has(b)) return null;
        const arg0 = callPath.node.arguments?.[0];
        if (arg0?.type === 'NumericLiteral') return String(arg0.value);
        if (arg0?.type === 'StringLiteral') return arg0.value;
        return null;
      };
      const isInteropCall = (callPath) => {
        if (!callPath?.isCallExpression()) return null;
        const callee = callPath.get('callee');
        if (!callee.isMemberExpression() || callee.node.computed ||
            callee.node.property.type !== 'Identifier' || callee.node.property.name !== 'n' ||
            callee.node.object.type !== 'Identifier') return null;
        const b = callee.scope.getBinding(callee.node.object.name);
        if (!b || !requireBindings.has(b)) return null;
        const arg0 = callPath.get('arguments.0');
        if (arg0?.isIdentifier()) {
          const mb = arg0.scope.getBinding(arg0.node.name);
          if (mb && bindingToWebpackMod.has(mb)) return bindingToWebpackMod.get(mb);
        }
        return null;
      };
      traverse(ast, {
        VariableDeclarator(p) {
          if (p.node.id?.type !== 'Identifier' || !p.node.init) return;
          const b = p.scope.getBinding(p.node.id.name);
          if (!b) return;
          const init = p.get('init');
          const modId = isRequireCall(init);
          if (modId != null) {
            bindingToWebpackMod.set(b, modId);
            return;
          }
          const interopModId = isInteropCall(init);
          if (interopModId != null) {
            bindingToWebpackInterop.set(b, interopModId);
          }
        },
        AssignmentExpression(p) {
          if (p.node.left?.type !== 'Identifier') return;
          const b = p.scope.getBinding(p.node.left.name);
          if (!b) return;
          const modId = isRequireCall(p.get('right'));
          if (modId != null && !bindingToWebpackMod.has(b)) {
            bindingToWebpackMod.set(b, modId);
          }
        },
      });
    }

    const extractModuleRef = (exprPath) => {
      if (!exprPath?.node) return null;
      // Unwrap `(0, o.b)` sequence expression emitted by Webpack/Babel
      let cur = exprPath;
      while (cur.isParenthesizedExpression()) cur = cur.get('expression');
      if (cur.isSequenceExpression()) {
        const exprs = cur.get('expressions');
        if (exprs.length) cur = exprs[exprs.length - 1];
      }
      while (cur.isParenthesizedExpression()) cur = cur.get('expression');

      // Case 1: MemberExpression `o.b`, `e(396).a`, `oDefault().a`, `ns.foo`
      if (cur.isMemberExpression()) {
        const ek = propKeyName(cur.node.property, cur.node.computed);
        if (!ek) return null;
        const obj = cur.get('object');
        if (obj.isIdentifier()) {
          const b = obj.scope.getBinding(obj.node.name);
          if (b && bindingToWebpackMod.has(b)) {
            return { kind: 'webpack', moduleId: bindingToWebpackMod.get(b), exportKey: ek, callExpr: `${obj.node.name}.${ek}` };
          }
          if (b && bindingToEsmNamespace.has(b)) {
            return { kind: 'esm', source: bindingToEsmNamespace.get(b), exportKey: ek, callExpr: `${obj.node.name}.${ek}` };
          }
        } else if (obj.isCallExpression()) {
          const oc = obj.get('callee');
          if (oc.isIdentifier()) {
            const b = oc.scope.getBinding(oc.node.name);
            if (b && requireBindings.has(b)) {
              const a0 = obj.node.arguments?.[0];
              const mid = a0?.type === 'NumericLiteral' ? String(a0.value) : (a0?.type === 'StringLiteral' ? a0.value : null);
              if (mid != null) {
                return { kind: 'webpack', moduleId: mid, exportKey: ek, callExpr: `${oc.node.name}(${mid}).${ek}` };
              }
            }
            if (b && bindingToWebpackInterop.has(b)) {
              return { kind: 'webpack', moduleId: bindingToWebpackInterop.get(b), exportKey: ek, callExpr: `${oc.node.name}().${ek}` };
            }
          }
        }
        return null;
      }

      // Case 2: Direct call on interop getter `oDefault()` or direct default-export variable / ESM named import
      if (cur.isCallExpression()) {
        const oc = cur.get('callee');
        if (oc.isIdentifier()) {
          const b = oc.scope.getBinding(oc.node.name);
          if (b && bindingToWebpackInterop.has(b)) {
            return { kind: 'webpack', moduleId: bindingToWebpackInterop.get(b), exportKey: 'default', callExpr: `${oc.node.name}()` };
          }
          if (b && requireBindings.has(b)) {
            const a0 = cur.node.arguments?.[0];
            const mid = a0?.type === 'NumericLiteral' ? String(a0.value) : (a0?.type === 'StringLiteral' ? a0.value : null);
            if (mid != null) {
              return { kind: 'webpack', moduleId: mid, exportKey: 'default', callExpr: `${oc.node.name}(${mid})` };
            }
          }
        }
      }

      if (cur.isIdentifier()) {
        const b = cur.scope.getBinding(cur.node.name);
        if (b && bindingToWebpackMod.has(b)) {
          return { kind: 'webpack', moduleId: bindingToWebpackMod.get(b), exportKey: 'default', callExpr: cur.node.name };
        }
        if (b && bindingToEsmNamed.has(b)) {
          const info = bindingToEsmNamed.get(b);
          return { kind: 'esm', source: info.source, exportKey: info.imported, callExpr: cur.node.name };
        }
      }
      return null;
    };

    // Helper to locate which unit owns a source offset
    fileUnits.sort((a, b) => a.start - b.start);
    const unitAt = pos => {
      if (pos == null) return null;
      let lo = 0, hi = fileUnits.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const u = fileUnits[mid];
        if (pos < u.start) hi = mid - 1;
        else if (pos >= u.end) lo = mid + 1;
        else return u;
      }
      return null;
    };

    // Capture non-unit top-level / wrapper state bindings (e.g. `const u = [{...}]`, `var o = e(396)`)
    // and compact bootstrap/DOM entry statements outside units so clusters see full state context.
    const self = this;
    const fileEntrySnippets = this.entrySnippets.get(file) || [];
    this.entrySnippets.set(file, fileEntrySnippets);
    traverse(ast, {
      VariableDeclarator(p) {
        const existingUnit = nodeToUnit.get(p.node);
        if ((existingUnit && (existingUnit.isFunction || existingUnit.kind === 'ClassDeclaration')) || p.node.id?.type !== 'Identifier') return;
        if (p.node.start == null || p.node.end == null) return;
        const owner = unitAt(p.node.start);
        if (owner && owner !== existingUnit) return;
        const name = p.node.id.name;
        const b = p.scope.getBinding(name);
        const sKey = b ? `${file}::${b.scope?.path?.node?.start ?? 0}` : `${file}::0`;
        let scopeMap = self.enclosingBindings.get(sKey);
        if (!scopeMap) { scopeMap = new Map(); self.enclosingBindings.set(sKey, scopeMap); }
        if (scopeMap.size < 40 && !scopeMap.has(name)) {
          const snippet = p.node.init
            ? clip(code.slice(p.node.start, p.node.end), 360)
            : `${p.parent?.kind || 'var'} ${name}`;
          scopeMap.set(name, { name, snippet, start: p.node.start, end: p.node.end });
        }
      },
      ExpressionStatement(p) {
        if (fileEntrySnippets.length >= 6) return;
        const { start, end } = p.node;
        if (start == null || end == null || end - start < 12 || end - start > 650 || unitAt(start)) return;
        // Skip trivial directive strings or webpack helper definitions (`e.d=...`, `e.o=...`)
        if (p.node.expression?.type === 'StringLiteral') return;
        const raw = code.slice(start, end);
        if (/^[a-zA-Z_$][\w$]*\.[do]\s*=/.test(raw) || /Object\.defineProperty\([^)]*enumerable/.test(raw)) return;
        const sn = clip(raw, 240);
        if (sn && !fileEntrySnippets.includes(sn)) fileEntrySnippets.push(sn);
      },
    });

    // Helper to record any invocation/callback/listener/JSX/handler site with compact snippet
    const recordSite = (targetName, p, extra = {}) => {
      if (!targetName) return;
      const targetId = extra.targetId || null;
      const owner = unitAt(p.node.start);
      if (owner && (targetId ? targetId !== owner.id : targetName !== owner.name) && (targetId || this.byName.has(targetName))) {
        owner.callees.add(targetName);
        if (targetId) owner.calleeIds.add(targetId);
        else owner.freeCallees.add(targetName);
      }
      let cur = p.parentPath;
      while (cur && !cur.isStatement() && !cur.isVariableDeclarator() && !cur.isObjectProperty() && !cur.isJSXElement()) {
        cur = cur.parentPath;
      }
      const spanNode = (cur && cur.node.start != null && cur.node.end != null && (cur.node.end - cur.node.start) < 260)
        ? cur.node : p.node;
      const snippet = clip(code.slice(spanNode.start, spanNode.end), 180);
      const rec = {
        file,
        kind: extra.kind || 'direct_call',
        callerId: owner?.id || null,
        callerName: owner?.name || null,
        snippet,
        ...extra,
      };
      const list = this.callSites.get(targetName) || [];
      if (list.length < 50) {
        list.push(rec);
        this.callSites.set(targetName, list);
      }
      if (targetId) {
        const ulist = this.callSitesByUnit.get(targetId) || [];
        if (ulist.length < 50) {
          ulist.push(rec);
          this.callSitesByUnit.set(targetId, ulist);
        }
      }
    };

    const recordPendingModuleSite = (modRef, p, extra = {}) => {
      if (!modRef) return;
      const owner = unitAt(p.node.start);
      let cur = p.parentPath;
      while (cur && !cur.isStatement() && !cur.isVariableDeclarator() && !cur.isObjectProperty() && !cur.isJSXElement()) {
        cur = cur.parentPath;
      }
      const spanNode = (cur && cur.node.start != null && cur.node.end != null && (cur.node.end - cur.node.start) < 260)
        ? cur.node : p.node;
      const snippet = clip(code.slice(spanNode.start, spanNode.end), 180);
      this._pendingModuleSites.push({
        modRef,
        file,
        ownerId: owner?.id || null,
        ownerName: owner?.name || null,
        snippet,
        extra,
      });
    };

    // Step 2: Walk AST once to index ALL references, direct calls, callbacks, listeners, JSX props, object handlers, arg shapes, return props, and strings!
    const engine = this;
    traverse(ast, {
      StringLiteral(p) {
        const val = p.node.value;
        if (!val || val.length < 3 || val.length > 140) return;
        const owner = unitAt(p.node.start);
        if (owner && owner.strings.length < 12 && !owner.strings.includes(val)) {
          owner.strings.push(val);
        }
        if (engine.stringIndex.length < 5000) {
          engine.stringIndex.push({file, unitId: owner?.id || null, unitName: owner?.name || null, value: val});
        }
      },
      JSXOpeningElement(p) {
        const owner = unitAt(p.node.start);
        const tagName = p.node.name.type === 'JSXIdentifier' ? p.node.name.name : null;
        if (owner && tagName) owner.jsxTags.add(tagName);
        for (const attr of p.node.attributes || []) {
          if (attr.type === 'JSXAttribute' && attr.name?.type === 'JSXIdentifier' && attr.value?.type === 'JSXExpressionContainer') {
            const expr = attr.value.expression;
            if (expr?.type === 'Identifier') {
              const res = resolveTarget(p, expr.name);
              if (!res.shadowed && (res.targetId || engine.byName.has(expr.name))) {
                recordSite(expr.name, p, {kind: 'jsx_prop', jsxTag: tagName, propKey: attr.name.name, ...(res.targetId ? {targetId: res.targetId} : {})});
              }
            }
          }
        }
      },
      ObjectProperty(p) {
        const propKey = p.node.key?.type === 'Identifier' ? p.node.key.name
          : (p.node.key?.type === 'StringLiteral' ? p.node.key.value : null);
        if (!propKey) return;
        const grand = p.parentPath?.parentPath?.node;
        const isCompiledJsx = grand?.type === 'CallExpression' && (
          (grand.callee?.type === 'Identifier' && /^(?:_?jsx|jsxs|jsxDEV|createElement|h)$/.test(grand.callee.name)) ||
          (grand.callee?.type === 'MemberExpression' && /^(?:_?jsx|jsxs|jsxDEV|createElement|h)$/.test(grand.callee.property?.name || ''))
        );
        const jsxTag = isCompiledJsx && grand.arguments?.[0]?.type === 'StringLiteral' ? grand.arguments[0].value : null;
        if (p.node.value?.type === 'Identifier') {
          const targetName = p.node.value.name;
          const res = resolveTarget(p.get('value'), targetName);
          if (!res.shadowed && (res.targetId || engine.byName.has(targetName))) {
            recordSite(targetName, p, {
              kind: isCompiledJsx ? 'jsx_prop' : 'object_handler',
              propKey,
              ...(jsxTag ? {jsxTag} : {}),
              ...(res.targetId ? {targetId: res.targetId} : {}),
            });
            return;
          }
        }
        const modRef = extractModuleRef(p.get('value'));
        if (modRef) {
          recordPendingModuleSite(modRef, p, {
            kind: isCompiledJsx ? 'jsx_prop' : 'object_handler',
            propKey,
            ...(jsxTag ? {jsxTag} : {}),
          });
        }
      },
      AssignmentExpression(p) {
        const l = p.node.left;
        if (l?.type === 'MemberExpression' && !l.computed && l.property?.type === 'Identifier' && /^on[a-z]{3,}$/.test(l.property.name)) {
          if (p.node.right?.type === 'Identifier') {
            const res = resolveTarget(p.get('right'), p.node.right.name);
            if (!res.shadowed && (res.targetId || engine.byName.has(p.node.right.name))) {
              recordSite(p.node.right.name, p, {kind: 'event_listener', propKey: l.property.name, ...(res.targetId ? {targetId: res.targetId} : {})});
              return;
            }
          }
          const modRef = extractModuleRef(p.get('right'));
          if (modRef) {
            recordPendingModuleSite(modRef, p, {kind: 'event_listener', propKey: l.property.name});
          }
        }
      },
      ReturnStatement(p) {
        if (p.node.argument?.type === 'Identifier') {
          const res = resolveTarget(p.get('argument'), p.node.argument.name);
          if (!res.shadowed && (res.targetId || engine.byName.has(p.node.argument.name))) {
            recordSite(p.node.argument.name, p, {kind: 'returned_fn', ...(res.targetId ? {targetId: res.targetId} : {})});
          }
        }
      },
      ReferencedIdentifier(p) {
        const owner = unitAt(p.node.start);
        if (!owner) return;
        const res = resolveTarget(p, p.node.name);
        if (res.shadowed) return;
        if (res.targetId ? res.targetId !== owner.id : p.node.name !== owner.name) {
          owner.references.add(p.node.name);
        }
      },
      MemberExpression(p) {
        if (p.node.computed || p.node.property.type !== 'Identifier') return;
        const propName = p.node.property.name;
        if (p.node.object.type === 'Identifier') {
          const res = resolveTarget(p.get('object'), p.node.object.name);
          if (!res.shadowed) {
            if (res.targetId) engine._addToSetMap(engine.propAccessesByUnit, res.targetId, propName);
            else engine._addToSetMap(engine.propAccesses, p.node.object.name, propName);
            if (res.targetId) engine._addToSetMap(engine.propAccesses, p.node.object.name, propName);
          }
        } else if (p.node.object.type === 'CallExpression') {
          if (p.node.object.callee.type === 'Identifier') {
            const res = resolveTarget(p.get('object.callee'), p.node.object.callee.name);
            if (!res.shadowed) {
              if (res.targetId) {
                engine._addToSetMap(engine.returnPropsByUnit, res.targetId, propName);
                engine._addToSetMap(engine.returnProps, p.node.object.callee.name, propName);
              } else {
                engine._addToSetMap(engine.returnProps, p.node.object.callee.name, propName);
                engine.symbolTable.recordReturnProps(p.node.object.callee.name, [propName]);
              }
            }
          }
          const modRef = extractModuleRef(p.get('object.callee'));
          if (modRef) {
            engine._pendingModuleMeta.push({ kind: 'return_prop', modRef, propName, file });
          }
        }
      },
      CallExpression(p) {
        const owner = unitAt(p.node.start);
        // 1. Capture callback / listener arguments passed to ANY call (`items.map(fn)`, `useEffect(fn)`, `btn.addEventListener('click', fn)`)
        const enclosingCall = p.node.callee.type === 'Identifier'
          ? p.node.callee.name
          : (p.node.callee.type === 'MemberExpression' && !p.node.callee.computed && p.node.callee.property?.type === 'Identifier'
              ? p.node.callee.property.name
              : null);
        for (let i = 0; i < p.node.arguments.length; i++) {
          const arg = p.node.arguments[i];
          const isListener = enclosingCall === 'addEventListener';
          const evName = isListener && p.node.arguments[0]?.type === 'StringLiteral' ? p.node.arguments[0].value : null;
          if (arg?.type === 'Identifier') {
            const res = resolveTarget(p.get(`arguments.${i}`), arg.name);
            if (!res.shadowed && (res.targetId || engine.byName.has(arg.name))) {
              recordSite(arg.name, p, {
                kind: isListener ? 'event_listener' : 'callback_arg',
                enclosingCall,
                argIndex: i,
                ...(evName ? {event: evName} : {}),
                ...(res.targetId ? {targetId: res.targetId} : {}),
              });
              continue;
            }
          }
          const argModRef = extractModuleRef(p.get(`arguments.${i}`));
          if (argModRef) {
            recordPendingModuleSite(argModRef, p, {
              kind: isListener ? 'event_listener' : 'callback_arg',
              enclosingCall,
              argIndex: i,
              ...(evName ? {event: evName} : {}),
            });
          }
        }

        const argShapes = [];
        for (let i = 0; i < p.node.arguments.length; i++) {
          const keys = objectKeysOf(p.node.arguments[i]);
          if (keys.length) argShapes.push({argIndex: i, keys});
        }
        let assignedTo = null;
        if (p.parentPath?.isVariableDeclarator() && p.parentPath.node.id?.type === 'Identifier') {
          assignedTo = p.parentPath.node.id.name;
        } else if (p.parentPath?.isAssignmentExpression() && p.parentPath.node.left?.type === 'Identifier') {
          assignedTo = p.parentPath.node.left.name;
        }

        // 2. Cross-module Webpack / ESM call (`o.b(...)`, `(0, o.b)(...)`, `e(396).a(...)`, `ns.foo(...)`, `importedFn(...)`)
        const modCallRef = extractModuleRef(p.get('callee'));
        if (modCallRef) {
          recordPendingModuleSite(modCallRef, p, { kind: 'direct_call', assignedTo, argShapes });
          for (const sh of argShapes) {
            engine._pendingModuleMeta.push({ kind: 'arg_shape', modRef: modCallRef, argIndex: sh.argIndex, keys: sh.keys, file });
          }
          return;
        }

        // 3. Direct call `calleeName(...)`
        if (p.node.callee.type !== 'Identifier') return;
        const calleeName = p.node.callee.name;
        const calleeRes = resolveTarget(p.get('callee'), calleeName);
        if (calleeRes.shadowed) return;
        if (owner && (calleeRes.targetId ? calleeRes.targetId !== owner.id : calleeName !== owner.name)) {
          owner.callees.add(calleeName);
          if (calleeRes.targetId) owner.calleeIds.add(calleeRes.targetId);
          else owner.freeCallees.add(calleeName);
        }
        // Record passed object-literal shapes per argument position!
        for (const {argIndex: i, keys} of argShapes) {
          const shapeTarget = calleeRes.targetId ? engine.argObjectShapesByUnit : engine.argObjectShapes;
          const shapeKey = calleeRes.targetId || calleeName;
          let m = shapeTarget.get(shapeKey);
          if (!m) { m = new Map(); shapeTarget.set(shapeKey, m); }
          let s = m.get(i);
          if (!s) { s = new Set(); m.set(i, s); }
          for (const k of keys) s.add(k);
          if (calleeRes.targetId) {
            let gm = engine.argObjectShapes.get(calleeName);
            if (!gm) { gm = new Map(); engine.argObjectShapes.set(calleeName, gm); }
            let gs = gm.get(i);
            if (!gs) { gs = new Set(); gm.set(i, gs); }
            for (const k of keys) gs.add(k);
          } else {
            engine.symbolTable.recordArgShape(calleeName, keys);
          }
        }
        recordSite(calleeName, p, {kind: 'direct_call', assignedTo, argShapes, ...(calleeRes.targetId ? {targetId: calleeRes.targetId} : {})});
      },
    });
  }

  _resolveEsmFile(fromFile, specifier) {
    if (!specifier || !specifier.startsWith('.')) return null;
    const baseDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
    const joined = (baseDir ? `${baseDir}/${specifier}` : specifier).replace(/\\/g, '/');
    const parts = [];
    for (const seg of joined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    const norm = parts.join('/');
    const cands = [norm, `${norm}.js`, `${norm}.mjs`, `${norm}.ts`, `${norm}.jsx`, `${norm}.tsx`, `${norm}/index.js`];
    for (const c of cands) {
      if (this.fileExports.has(c)) return c;
    }
    // Fallback basename match when bundle keys omit leading path segments
    const tail = norm.split('/').pop();
    if (tail) {
      for (const f of this.fileExports.keys()) {
        if (f === tail || f.endsWith(`/${tail}`) || f.endsWith(`/${tail}.js`)) return f;
      }
    }
    return null;
  }

  _resolveModuleRefTarget(modRef, fromFile) {
    if (!modRef) return null;
    if (modRef.kind === 'webpack') {
      return this.webpackExports.get(String(modRef.moduleId))?.get(modRef.exportKey) || null;
    }
    if (modRef.kind === 'esm') {
      const targetFile = this._resolveEsmFile(fromFile, modRef.source);
      if (!targetFile) return null;
      return this.fileExports.get(targetFile)?.get(modRef.exportKey) || null;
    }
    return null;
  }

  _resolveCrossModuleEdges() {
    for (const item of this._pendingModuleSites) {
      const target = this._resolveModuleRefTarget(item.modRef, item.file);
      if (!target) continue;
      const targetUnit = this.units.get(target.unitId);
      if (!targetUnit) continue;
      const owner = item.ownerId ? this.units.get(item.ownerId) : null;
      if (owner && targetUnit.id !== owner.id) {
        owner.callees.add(targetUnit.name);
        owner.calleeIds.add(targetUnit.id);
        if (item.modRef.callExpr && !owner.calleeExprById.has(targetUnit.id)) {
          owner.calleeExprById.set(targetUnit.id, item.modRef.callExpr);
        }
      }
      const rec = {
        file: item.file,
        kind: item.extra?.kind || 'direct_call',
        callerId: owner?.id || null,
        callerName: owner?.name || null,
        snippet: item.snippet,
        targetId: targetUnit.id,
        ...(item.modRef.callExpr ? {callExpr: item.modRef.callExpr} : {}),
        ...(item.extra || {}),
      };
      const list = this.callSites.get(targetUnit.name) || [];
      if (list.length < 50) {
        list.push(rec);
        this.callSites.set(targetUnit.name, list);
      }
      const ulist = this.callSitesByUnit.get(targetUnit.id) || [];
      if (ulist.length < 50) {
        ulist.push(rec);
        this.callSitesByUnit.set(targetUnit.id, ulist);
      }
    }

    for (const meta of this._pendingModuleMeta) {
      const target = this._resolveModuleRefTarget(meta.modRef, meta.file);
      if (!target) continue;
      const targetUnit = this.units.get(target.unitId);
      if (!targetUnit) continue;
      if (meta.kind === 'return_prop') {
        this._addToSetMap(this.returnPropsByUnit, targetUnit.id, meta.propName);
        this._addToSetMap(this.returnProps, targetUnit.name, meta.propName);
      } else if (meta.kind === 'arg_shape') {
        let m = this.argObjectShapesByUnit.get(targetUnit.id);
        if (!m) { m = new Map(); this.argObjectShapesByUnit.set(targetUnit.id, m); }
        let s = m.get(meta.argIndex);
        if (!s) { s = new Set(); m.set(meta.argIndex, s); }
        for (const k of meta.keys) s.add(k);
        let gm = this.argObjectShapes.get(targetUnit.name);
        if (!gm) { gm = new Map(); this.argObjectShapes.set(targetUnit.name, gm); }
        let gs = gm.get(meta.argIndex);
        if (!gs) { gs = new Set(); gm.set(meta.argIndex, gs); }
        for (const k of meta.keys) gs.add(k);
      }
    }
    this._pendingModuleSites = [];
    this._pendingModuleMeta = [];
  }

  _seedAnchors() {
    const isReadableAnchor = (name) =>
      typeof name === 'string' &&
      name.length >= 3 &&
      !/^[$_]?[a-zA-Z0-9]{1,2}$/.test(name) &&
      !/^_0x[0-9a-f]+$/i.test(name) &&
      /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);

    // Seed exact ground-truth names from readable imports (`import { useState as W } from "react"`).
    // NEVER seed minified 1-2 char Rollup/Vite chunk keys (`import { t as W } from "./UserActivity-CXCs0aS1.js"`).
    for (const [local, info] of this.imports.entries()) {
      if (info.imported && info.imported !== '*' && info.imported !== 'default' && isReadableAnchor(info.imported)) {
        this.symbolTable.seedAnchor(local, info.imported, {source: 'import', moduleSource: info.source});
      }
    }
    // Seed exact exported names when minified local differs from readable exported API name (`export { ct as produce }`)
    for (const [local, exps] of this.exports.entries()) {
      const named = [...exps].filter(e => e !== 'default' && isReadableAnchor(e));
      if (named.length === 1 && named[0] !== local) {
        this.symbolTable.seedAnchor(local, named[0], {source: 'export'});
      }
    }
    // Seed readable Webpack export keys (`r.d(t, { computeRate: () => n })`) when local unit name is unique
    for (const modMap of this.webpackExports.values()) {
      for (const [expKey, target] of modMap.entries()) {
        if (!isReadableAnchor(expKey) || !target?.name || target.name === expKey) continue;
        if ((this.byName.get(target.name) || []).length === 1 && !this.symbolTable.has(target.name)) {
          this.symbolTable.seedAnchor(target.name, expKey, {source: 'webpack_export'});
        }
      }
    }
  }

  _computeCallGraph() {
    for (const u of this.units.values()) {
      for (const freeName of u.freeCallees) {
        const cands = this.byName.get(freeName) || [];
        // Free references resolve to cross-file globals or unambiguous single units, not unrelated inner closures.
        for (const targetId of cands) {
          const t = this.units.get(targetId);
          if (!t || targetId === u.id) continue;
          if (t.file !== u.file || cands.length === 1) u.calleeIds.add(targetId);
        }
      }
      for (const targetId of u.calleeIds) {
        if (targetId !== u.id) {
          this.units.get(targetId)?.callers.add(u.id);
        }
      }
    }
    const allIds = [...this.units.keys()];
    this.sccs = tarjanBottomUp(allIds, id => {
      const u = this.units.get(id);
      return [...u.calleeIds].filter(tid => tid !== id);
    });
    this.bottomUpOrder = this.sccs.flat();
  }

  /** Return units in bottom-up topological order (leaves/callees first, callers/exports last). */
  getBottomUpUnits({functionsOnly = true} = {}) {
    const out = [];
    for (const id of this.bottomUpOrder) {
      const u = this.units.get(id);
      if (!functionsOnly || u.isFunction) out.push(u);
    }
    return out;
  }

  /**
   * Automatically assemble the richest useful compiled-only context pack for restoring `unitId`
   * (zero model tool calls required for the common 90% case!).
   */
  buildRichUnitContext(unitId, {maxCallers = 25, maxCallees = 12, maxCalleeChars = 240, includeAllCallers = false} = {}) {
    const u = this.units.get(unitId);
    if (!u) return null;

    const unambiguousSym = (name) => (this.byName.get(name) || []).length <= 1;
    const allRefs = [...new Set([...u.callees, ...u.references])];
    const connectedNames = this.symbolTable.lookupMany([u.name, ...allRefs].filter(unambiguousSym));

    // Enrich ALL invocation/callback/JSX/listener sites with already-established caller names when known
    const ambiguous = !unambiguousSym(u.name);
    const poolCallers = ambiguous ? (this.callSitesByUnit.get(u.id) || []) : (this.callSites.get(u.name) || []);
    const filteredCallers = poolCallers.filter(cs => cs.callerId !== u.id && (!cs.targetId || cs.targetId === u.id));
    const rawCallers = includeAllCallers ? filteredCallers : filteredCallers.slice(0, maxCallers);
    const callerSites = rawCallers.map(cs => {
      const callerRestored = cs.callerName && unambiguousSym(cs.callerName) ? this.symbolTable.get(cs.callerName)?.restoredName : null;
      return {
        kind: cs.kind || 'direct_call',
        caller: cs.callerName,
        ...(cs.callerId ? {caller_id: cs.callerId} : {}),
        ...(callerRestored ? {caller_restored_name: callerRestored} : {}),
        snippet: cs.snippet,
        ...(cs.assignedTo ? {assigned_to: cs.assignedTo} : {}),
        ...(cs.enclosingCall ? {enclosing_call: cs.enclosingCall} : {}),
        ...(cs.propKey ? {prop_key: cs.propKey} : {}),
        ...(cs.jsxTag ? {jsx_tag: cs.jsxTag} : {}),
        ...(cs.event ? {event: cs.event} : {}),
      };
    });

    // 2-hop consumer call context for leaf helpers whose direct callers are minified/short wrappers
    const callerContext2Hop = [];
    if (u.callers.size > 0 && callerSites.length <= 4) {
      const seen2 = new Set();
      for (const cid of u.callers) {
        const cu = this.units.get(cid);
        if (!cu) continue;
        const cStrings = (cu.strings || []).slice(0, 3);
        const gpSites = (this.callSitesByUnit.get(cu.id) || this.callSites.get(cu.name) || [])
          .filter(cs => cs.callerId !== cu.id && cs.callerId !== u.id)
          .slice(0, 2);
        if (cStrings.length || gpSites.length) {
          const recKey = `${cu.id}:${gpSites.map(g => g.snippet).join('|')}`;
          if (!seen2.has(recKey)) {
            seen2.add(recKey);
            callerContext2Hop.push({
              via_caller: cu.name,
              via_caller_id: cu.id,
              ...(cStrings.length ? {via_strings: cStrings} : {}),
              ...(gpSites.length ? {outer_calls: gpSites.map(g => g.snippet)} : {}),
            });
          }
        }
        if (callerContext2Hop.length >= 3) break;
      }
    }

    // Direct DOM/HTML/JSX event triggers + up to 2-hop inherited triggers from callers!
    const directDomTriggers = this.domEventGraph ? this.domEventGraph.triggersForSymbol(u.name) : [];
    const inheritedDomTriggers = [];
    if (this.domEventGraph) {
      const seenTrig = new Set();
      const visitedCallers = new Set([u.id]);
      const queue = [...u.callers].map(cid => ({ cid, depth: 1 }));
      while (queue.length && inheritedDomTriggers.length < 10) {
        const { cid, depth } = queue.shift();
        if (visitedCallers.has(cid)) continue;
        visitedCallers.add(cid);
        const cu = this.units.get(cid);
        if (!cu) continue;
        for (const trig of this.domEventGraph.triggersForSymbol(cu.name)) {
          const tkey = `${trig.event || ''}|${trig.selector || trig.element_id || ''}|${cu.name}`;
          if (seenTrig.has(tkey)) continue;
          seenTrig.add(tkey);
          inheritedDomTriggers.push({
            via_caller: cu.name,
            via_caller_restored: unambiguousSym(cu.name) ? (this.symbolTable.get(cu.name)?.restoredName || null) : null,
            ...trig,
          });
          if (inheritedDomTriggers.length >= 10) break;
        }
        if (depth < 2) {
          for (const gcid of cu.callers) {
            if (!visitedCallers.has(gcid)) queue.push({ cid: gcid, depth: depth + 1 });
          }
        }
      }
    }
    const appHeader = this.domEventGraph ? this.domEventGraph.getAppContextHeader() : null;

    // Argument object shapes observed across all callers of this unit
    const argShapes = {};
    const shapeMap = this.argObjectShapesByUnit.get(u.id) || (!ambiguous ? this.argObjectShapes.get(u.name) : null);
    if (shapeMap) {
      for (const [idx, keys] of shapeMap.entries()) {
        argShapes[`arg${idx}`] = [...keys].sort().slice(0, 12);
      }
    }

    // Property accesses performed on this unit's return value across callers
    const returnValueProps = [...((this.returnPropsByUnit.get(u.id) || (!ambiguous ? this.returnProps.get(u.name) : null)) || [])].sort().slice(0, 15);
    const ownPropReads = [...((this.propAccessesByUnit.get(u.id) || (!ambiguous ? this.propAccesses.get(u.name) : null)) || [])].sort().slice(0, 15);

    // Callee summaries / signatures (using lexically resolved target unit ids when available)
    const calleeContext = [];
    const seenCids = new Set();
    const targets = [...u.calleeIds].map(tid => this.units.get(tid)).filter(Boolean);
    for (const target of targets.slice(0, maxCallees)) {
      const callExpr = u.calleeExprById?.get(target.id) || target.name;
      seenCids.add(target.name);
      seenCids.add(callExpr);
      const sym = unambiguousSym(target.name) ? this.symbolTable.get(target.name) : null;
      const imp = this.imports.get(target.name);
      calleeContext.push({
        unit_id: target.id,
        emitted: callExpr,
        ...(sym ? {restored_name: sym.restoredName, summary: sym.summary, confidence: sym.confidence} : {}),
        ...(imp ? {imported_from: imp.source, imported_name: imp.imported} : {}),
        compiled_signature: target.signature,
        strings: target.strings.slice(0, 4),
        snippet: sym ? undefined : clip(target.code, maxCalleeChars),
      });
    }
    for (const cname of [...u.freeCallees].slice(0, Math.max(0, maxCallees - calleeContext.length))) {
      if (seenCids.has(cname)) continue;
      const sym = unambiguousSym(cname) ? this.symbolTable.get(cname) : null;
      const targetId = unambiguousSym(cname) ? (this.byName.get(cname) || [])[0] : null;
      const target = targetId ? this.units.get(targetId) : null;
      const imp = this.imports.get(cname);
      calleeContext.push({
        ...(target ? {unit_id: target.id} : {}),
        emitted: cname,
        ...(sym ? {restored_name: sym.restoredName, summary: sym.summary, confidence: sym.confidence} : {}),
        ...(imp ? {imported_from: imp.source, imported_name: imp.imported} : {}),
        ...(target ? {
          compiled_signature: target.signature,
          strings: target.strings.slice(0, 4),
          snippet: sym ? undefined : clip(target.code, maxCalleeChars),
        } : {}),
      });
    }

    const exportsOfUnit = [...(this.exports.get(u.name) || [])];
    const fileFactors = this.semanticFactorsByFile.get(u.file) || {};
    const relevantAgreementEdges = (fileFactors.agreement_edges || []).filter(e =>
      u.params.includes(e.u) || u.params.includes(e.v) || e.u === u.name || e.v === u.name
    ).slice(0, 12);

    // Enclosing non-unit state/module bindings referenced by this unit (same scope or file top-level),
    // plus Vite/Rollup hashed-chunk filename hints (`import { t as W } from "./UserActivity-CXCs0aS1.js"`).
    const enclosingBindings = {};
    const scopeMaps = [this.enclosingBindings.get(u.scopeKey), this.enclosingBindings.get(`${u.file}::0`)].filter(Boolean);
    for (const sm of scopeMaps) {
      for (const [bname, brec] of sm.entries()) {
        if (Object.keys(enclosingBindings).length >= 14) break;
        if (enclosingBindings[bname] || bname === u.name) continue;
        if (u.references.has(bname) || new RegExp(`\\b${bname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(u.code)) {
          enclosingBindings[bname] = brec.snippet;
        }
      }
    }
    const importCountBySource = new Map();
    for (const [, info] of this.imports.entries()) {
      if (info?.source) importCountBySource.set(info.source, (importCountBySource.get(info.source) || 0) + 1);
    }
    for (const [local, info] of this.imports.entries()) {
      if (Object.keys(enclosingBindings).length >= 18) break;
      if (enclosingBindings[local] || !info?.source) continue;
      if (!u.references.has(local) && !u.callees.has(local) && !new RegExp(`\\b${local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(u.code)) continue;
      if (info.imported && info.imported.length >= 3 && info.imported !== 'default' && info.imported !== '*') continue;
      const base = info.source.split('/').pop() || '';
      const cleanStem = base
        .replace(/\.[cm]?[jt]sx?$/i, '')
        .replace(/[-.][A-Za-z0-9_]{6,12}$/, '')
        .replace(/[^A-Za-z0-9_$]/g, '');
      const singleFromChunk = (importCountBySource.get(info.source) || 0) === 1;
      if (cleanStem.length >= 3 && !/^(?:index|chunk|vendor|web|main|app|common|shared)$/i.test(cleanStem)) {
        enclosingBindings[local] = singleFromChunk
          ? `import ${local} from "${info.source}" (chunk hint: ${cleanStem})`
          : `import { ${info.imported} as ${local} } from "${info.source}" (module: ${cleanStem})`;
      }
    }

    const wpRole = detectWebpackRuntimeRole(u.code);
    return {
      unit_id: u.id,
      file: u.file,
      emitted_name: u.name,
      compiled_signature: u.signature,
      ...(wpRole ? {webpack_runtime_role: wpRole} : {}),
      exports: exportsOfUnit,
      connected_names: connectedNames,
      ...(Object.keys(enclosingBindings).length ? {enclosing_bindings: enclosingBindings} : {}),
      caller_sites: callerSites,
      ...(callerContext2Hop.length ? {caller_context_2hop: callerContext2Hop} : {}),
      total_call_contexts: filteredCallers.length,
      caller_arg_shapes: argShapes,
      return_value_props: returnValueProps,
      binding_prop_accesses: ownPropReads,
      callees: calleeContext,
      strings_in_unit: u.strings.slice(0, 8),
      agreement_edges: relevantAgreementEdges,
      role_priors: fileFactors.role_priors || {},
      dom_event_triggers: directDomTriggers,
      inherited_dom_triggers: inheritedDomTriggers.slice(0, 10),
      ...(appHeader && (Object.keys(appHeader.ui_context || {}).length || appHeader.screenshot?.present)
        ? {app_context_header: appHeader}
        : {}),
    };
  }

  /**
   * Infer unambiguous compiled framework-runtime idiom hints + concise call-site samples for
   * mangled ESM import locals (`import { F as e, N as t } from "./web-B13YtLcN.js"`).
   * Purely syntactic over the file AST (SolidJS, Vue 3 SFC, React hooks, styled-components).
   */
  _inferImportIdiomHints(localSet) {
    const hints = new Map(); // local -> { idiom_hint, usage_sample }
    if (!localSet || !localSet.size) return hints;
    const HTML_TAGS = new Set([
      'div', 'span', 'p', 'a', 'img', 'button', 'input', 'textarea', 'select', 'option',
      'form', 'label', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
      'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'svg', 'path', 'canvas', 'video', 'audio', 'iframe', 'pre', 'code', 'strong', 'em', 'small', 'hr', 'br',
    ]);
    const DOM_EVENTS = new Set([
      'click', 'dblclick', 'input', 'change', 'submit', 'keydown', 'keyup', 'keypress',
      'mousedown', 'mouseup', 'mousemove', 'mouseenter', 'mouseleave', 'pointerdown', 'pointerup',
      'focusin', 'focusout', 'touchstart', 'touchend', 'contextmenu', 'wheel', 'scroll',
    ]);
    const recordHint = (local, hint, sample, rank = 1) => {
      const prev = hints.get(local) || { idiom_hint: null, idiom_rank: 0, usage_sample: null };
      if (hint && (!prev.idiom_hint || rank > prev.idiom_rank)) {
        prev.idiom_hint = hint;
        prev.idiom_rank = rank;
      }
      if (!prev.usage_sample && sample) prev.usage_sample = sample;
      hints.set(local, prev);
    };
    const isStringVal = (node) => {
      if (!node) return null;
      if (node.type === 'StringLiteral') return node.value;
      if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
        return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? '';
      }
      return null;
    };

    for (const [, code] of Object.entries(this.files || {})) {
      if (!code) continue;
      let ast;
      try {
        ast = parse(code, {
          sourceType: 'unambiguous',
          errorRecovery: true,
          plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'topLevelAwait', 'decorators-legacy'],
        });
      } catch {
        continue;
      }
      // Track identifiers that are invoked as 0-arg functions anywhere in the file (distinguishes
      // SolidJS `const [val, setVal] = createSignal(init)` where `val()` is called vs React `useState`).
      const zeroArgCalled = new Set();
      const anyCalled = new Set();
      const dotCurrentAccessed = new Set();
      traverse(ast, {
        CallExpression(p) {
          if (p.node.callee?.type === 'Identifier') {
            anyCalled.add(p.node.callee.name);
            if ((p.node.arguments || []).length === 0) zeroArgCalled.add(p.node.callee.name);
          }
        },
        MemberExpression(p) {
          if (!p.node.computed && p.node.object?.type === 'Identifier' && p.node.property?.name === 'current') {
            dotCurrentAccessed.add(p.node.object.name);
          }
        },
      });

      const snip = (node) => {
        if (!node || node.start == null || node.end == null) return null;
        const s = code.slice(node.start, Math.min(node.end, node.start + 90)).replace(/\s+/g, ' ').trim();
        return s.length > 88 ? s.slice(0, 85) + '...' : s;
      };

      traverse(ast, {
        CallExpression(p) {
          const callee = p.node.callee;
          if (callee?.type !== 'Identifier' || !localSet.has(callee.name)) return;
          const local = callee.name;
          const args = p.node.arguments || [];
          const sample = snip(p.node);

          // 1. SolidJS `_$template('<tag ...>')`
          if (args.length === 1) {
            const sv = isStringVal(args[0]);
            if (sv && /^<[a-z][a-z0-9-]*[\s/>]/i.test(sv.trim())) {
              recordHint(local, '_$template', sample);
              return;
            }
          }

          // 2. SolidJS `_$delegateEvents(["click", "input", ...])`
          if (args.length === 1 && args[0]?.type === 'ArrayExpression' && args[0].elements.length >= 1) {
            const vals = args[0].elements.map(isStringVal);
            if (vals.every((v) => v && DOM_EVENTS.has(v))) {
              recordHint(local, '_$delegateEvents', sample);
              return;
            }
          }

          // 3. SolidJS `_$createComponent(Comp, { get prop() { ... } })`
          if (args.length === 2 && args[1]?.type === 'ObjectExpression'
              && args[1].properties.some((pr) => pr?.type === 'ObjectMethod' && pr.kind === 'get')) {
            recordHint(local, '_$createComponent', sample);
            return;
          }

          // 4. Styled-components / Solid styled: `styled("div")`...`` or `styled(Comp)`...``
          if (args.length === 1 && p.parentPath?.node?.type === 'TaggedTemplateExpression'
              && p.parentPath.node.tag === p.node) {
            const sv = isStringVal(args[0]);
            if ((sv && HTML_TAGS.has(sv)) || args[0]?.type === 'Identifier') {
              recordHint(local, 'styled', snip(p.parentPath.node));
              return;
            }
          }

          // 5. Vue 3 `(openBlock(), createElementBlock("div", ...))` or `(openBlock(), createBlock(Comp, ...))`
          if (p.parentPath?.node?.type === 'SequenceExpression') {
            const exprs = p.parentPath.node.expressions || [];
            if (exprs.length === 2 && exprs[0]?.type === 'CallExpression' && exprs[1]?.type === 'CallExpression'
                && exprs[0].arguments.length === 0 && exprs[0].callee?.type === 'Identifier'
                && exprs[1].callee?.type === 'Identifier') {
              const firstName = exprs[0].callee.name;
              const secondName = exprs[1].callee.name;
              const tag0 = isStringVal(exprs[1].arguments?.[0]);
              if (tag0 && HTML_TAGS.has(tag0)) {
                if (localSet.has(firstName)) recordHint(firstName, '_openBlock', snip(p.parentPath.node));
                if (localSet.has(secondName)) recordHint(secondName, '_createElementBlock', snip(p.parentPath.node));
                return;
              }
              if (exprs[1].arguments?.[0]?.type === 'Identifier' && exprs[1].arguments.length >= 1) {
                if (localSet.has(firstName)) recordHint(firstName, '_openBlock', snip(p.parentPath.node));
                if (localSet.has(secondName)) recordHint(secondName, '_createBlock', snip(p.parentPath.node));
                return;
              }
            }
          }

          // 6. Reactive tuple destructuring: `const [g, s] = fn(init)` -> Solid `createSignal` vs React `useState`
          // Require 0-1 args (or 2nd arg ObjectExpression options like `{ equals: false }`) to avoid matching
          // 2-arg custom hooks like `useLocalStorage(key, defaultVal)`.
          if ((args.length <= 1 || (args.length === 2 && args[1]?.type === 'ObjectExpression'))
              && p.parentPath?.node?.type === 'VariableDeclarator'
              && p.parentPath.node.init === p.node && p.parentPath.node.id?.type === 'ArrayPattern'
              && p.parentPath.node.id.elements.length === 2) {
            const [e0, e1] = p.parentPath.node.id.elements;
            if (e0?.type === 'Identifier' && e1?.type === 'Identifier' && anyCalled.has(e1.name)) {
              const hint = zeroArgCalled.has(e0.name) ? 'createSignal' : 'useState';
              recordHint(local, hint, snip(p.parentPath.node));
              return;
            }
          }

          // 7. React `useRef(init)` (`const r = fn(null)` with `r.current`)
          if (args.length <= 1 && p.parentPath?.node?.type === 'VariableDeclarator'
              && p.parentPath.node.init === p.node && p.parentPath.node.id?.type === 'Identifier'
              && dotCurrentAccessed.has(p.parentPath.node.id.name)) {
            recordHint(local, 'useRef', snip(p.parentPath.node));
            return;
          }

          // 8. React `useEffect` / `useMemo` / `useCallback`: `fn(() => ..., [deps])`
          if (args.length === 2
              && (args[0]?.type === 'ArrowFunctionExpression' || args[0]?.type === 'FunctionExpression')
              && args[1]?.type === 'ArrayExpression') {
            if (p.parentPath?.node?.type === 'ExpressionStatement') {
              recordHint(local, 'useEffect', sample);
              return;
            }
            if (p.parentPath?.node?.type === 'VariableDeclarator') {
              const hint = (args[0].params || []).length > 0 ? 'useCallback' : 'useMemo';
              recordHint(local, hint, snip(p.parentPath.node));
              return;
            }
          }

          // 9. Vue 3 `_withModifiers(handler, ["prevent"|"stop"|...])`
          const VUE_MODS = new Set(['stop', 'prevent', 'self', 'ctrl', 'shift', 'alt', 'meta', 'left', 'middle', 'right', 'exact', 'enter', 'tab', 'delete', 'esc', 'space', 'up', 'down', 'capture', 'once', 'passive']);
          if (args.length === 2 && args[1]?.type === 'ArrayExpression' && args[1].elements.length >= 1) {
            const vals = args[1].elements.map(isStringVal);
            if (vals.every((v) => v && VUE_MODS.has(v))) {
              recordHint(local, '_withModifiers', sample);
              return;
            }
          }

          // 10. Vue 3 `_withDirectives(vnode, [[dir, val, arg, mods]])`
          if (args.length === 2 && args[1]?.type === 'ArrayExpression' && args[1].elements.length >= 1
              && args[1].elements.every((el) => el?.type === 'ArrayExpression' && el.elements.length >= 1)) {
            recordHint(local, '_withDirectives', sample);
            return;
          }

          // 11. Vue 3 `_createCommentVNode("", true)` or `_createCommentVNode("v-if", true)`
          if (args.length === 2 && args[1]?.type === 'BooleanLiteral' && args[1].value === true) {
            const sv0 = isStringVal(args[0]);
            if (sv0 === '' || sv0 === 'v-if') {
              recordHint(local, '_createCommentVNode', sample);
              return;
            }
          }

          // Always record at least a usage sample so the model sees how this mangled import is called
          recordHint(local, null, sample);
        },
      });

      // Deterministic exact aliases from decomposed component/options registration objects
      // (e.g. `components: { PercentageChart: y, ClipboardIcon: _ }`, `directives: { Tooltip: t }`):
      // record as rank-2 `idiom_hint` when all observed registration keys for `local` agree.
      const REG_CONTAINERS = new Set(['components', 'directives', 'icons']);
      const GENERIC_ALIAS_KEYS = new Set([
        'default', 'render', 'setup', 'value', 'type', 'data', 'props', 'class', 'style',
        'name', 'key', 'ref', 'component', 'components', 'mixins', 'methods', 'computed',
        'watch', 'directives', 'emits', 'template', 'target', 'source', 'handler', 'options',
      ]);
      const aliasKeysByLocal = new Map(); // local -> Set<propKey>
      const aliasSampleByLocal = new Map();
      traverse(ast, {
        ObjectProperty(p) {
          if (p.node.computed || p.node.shorthand) return;
          if (p.node.value?.type !== 'Identifier') return;
          const local = p.node.value.name;
          if (!localSet.has(local)) return;
          const keyNode = p.node.key;
          const keyName = keyNode?.type === 'Identifier'
            ? keyNode.name
            : (keyNode?.type === 'StringLiteral' ? keyNode.value : null);
          if (!keyName || keyName.length < 3 || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(keyName)) return;
          if (GENERIC_ALIAS_KEYS.has(keyName.toLowerCase())) return;
          const objPath = p.parentPath;
          if (!objPath || objPath.node?.type !== 'ObjectExpression') return;
          const ownerProp = objPath.parentPath;
          const ownerKey = ownerProp?.node?.type === 'ObjectProperty' && ownerProp.node.value === objPath.node
            ? (ownerProp.node.key?.type === 'Identifier'
              ? ownerProp.node.key.name
              : (ownerProp.node.key?.type === 'StringLiteral' ? ownerProp.node.key.value : null))
            : null;
          const inRegContainer = Boolean(ownerKey && REG_CONTAINERS.has(ownerKey));
          const isPascalComponentKey = /^[A-Z][a-zA-Z0-9_$]{2,}$/.test(keyName)
            && (inRegContainer || ownerProp?.node?.type === 'VariableDeclarator' || ownerProp?.node?.type === 'ObjectProperty');
          if (!inRegContainer && !isPascalComponentKey) return;
          if (!aliasKeysByLocal.has(local)) aliasKeysByLocal.set(local, new Set());
          aliasKeysByLocal.get(local).add(keyName);
          if (!aliasSampleByLocal.has(local)) aliasSampleByLocal.set(local, snip(p.node));
        },
      });
      for (const [local, keySet] of aliasKeysByLocal.entries()) {
        if (keySet.size === 1) {
          const [exactKey] = keySet;
          recordHint(local, exactKey, aliasSampleByLocal.get(local) || `${exactKey}: ${local}`, 2);
        }
      }

      // Pass 2 (framework-conditioned high-precision Vue 3 & SolidJS idioms)
      const knownHints = new Set([...hints.values()].map((h) => h.idiom_hint).filter(Boolean));
      const isVueFile = knownHints.has('_openBlock') || knownHints.has('_createElementBlock') || knownHints.has('_createBlock') || knownHints.has('_withDirectives');
      const isSolidFile = knownHints.has('_$template') || knownHints.has('_$createComponent') || knownHints.has('_$delegateEvents') || knownHints.has('createSignal');

      if (isVueFile || isSolidFile) {
        const localByHint = new Map();
        for (const [loc, h] of hints.entries()) {
          if (h.idiom_hint) localByHint.set(h.idiom_hint, loc);
        }
        const openBlockLocal = localByHint.get('_openBlock');
        const createCompLocal = localByHint.get('_$createComponent');
        const withDirLocal = localByHint.get('_withDirectives');
        const directiveVars = new Set();
        if (withDirLocal) {
          traverse(ast, {
            CallExpression(p) {
              if (p.node.callee?.type === 'Identifier' && p.node.callee.name === withDirLocal && p.node.arguments[1]?.type === 'ArrayExpression') {
                for (const el of p.node.arguments[1].elements) {
                  if (el?.type === 'ArrayExpression' && el.elements[0]?.type === 'Identifier') {
                    directiveVars.add(el.elements[0].name);
                  }
                }
              }
            },
          });
        }

        traverse(ast, {
          CallExpression(p) {
            const callee = p.node.callee;
            if (callee?.type !== 'Identifier' || !localSet.has(callee.name)) return;
            const local = callee.name;
            if (hints.get(local)?.idiom_hint) return;
            const args = p.node.arguments || [];
            const sample = snip(p.node);

            if (isVueFile) {
              // Vue `_resolveDirective("tooltip")` assigned to a var passed into `_withDirectives`
              if (args.length === 1 && isStringVal(args[0]) && p.parentPath?.node?.type === 'VariableDeclarator'
                  && p.parentPath.node.id?.type === 'Identifier' && directiveVars.has(p.parentPath.node.id.name)) {
                recordHint(local, '_resolveDirective', sample);
                return;
              }
              // Vue `_normalizeClass(...)` / `_normalizeStyle(...)` used as value of `{ class: fn(...) }` / `{ style: fn(...) }`
              if (args.length === 1 && p.parentPath?.node?.type === 'ObjectProperty' && p.parentPath.node.value === p.node) {
                const kName = p.parentPath.node.key?.name || p.parentPath.node.key?.value;
                if (kName === 'class') { recordHint(local, '_normalizeClass', sample); return; }
                if (kName === 'style') { recordHint(local, '_normalizeStyle', sample); return; }
              }
              // Vue `_renderList(items, (item) => (openBlock(), ...))`
              if (args.length === 2 && openBlockLocal
                  && (args[1]?.type === 'ArrowFunctionExpression' || args[1]?.type === 'FunctionExpression')) {
                const bodyCode = code.slice(args[1].start, args[1].end);
                if (new RegExp(`\\b${openBlockLocal}\\s*\\(\\s*\\)`).test(bodyCode)) {
                  recordHint(local, '_renderList', sample);
                  return;
                }
              }
              // Vue `_createElementVNode("div", ...)` (not inside `(openBlock(), ...)`)
              if (args.length >= 1 && args.length <= 5) {
                const tag0 = isStringVal(args[0]);
                if (tag0 && HTML_TAGS.has(tag0)) {
                  recordHint(local, '_createElementVNode', sample);
                  return;
                }
              }
              // Vue `_toDisplayString(expr)` used as 3rd arg of createElementVNode/Block or inside TemplateLiteral/BinaryExpression '+'
              if (args.length === 1 && !isStringVal(args[0])
                  && args[0]?.type !== 'ArrowFunctionExpression' && args[0]?.type !== 'FunctionExpression'
                  && (p.parentPath?.node?.type === 'TemplateLiteral'
                      || (p.parentPath?.node?.type === 'BinaryExpression' && p.parentPath.node.operator === '+')
                      || (p.parentPath?.node?.type === 'CallExpression' && p.parentPath.node.arguments[2] === p.node))) {
                recordHint(local, '_toDisplayString', sample);
                return;
              }
              // Vue `_withCtx(() => [...])` used as slot property value `{ default: fn(...) }`
              if (args.length === 1 && (args[0]?.type === 'ArrowFunctionExpression' || args[0]?.type === 'FunctionExpression')
                  && p.parentPath?.node?.type === 'ObjectProperty' && p.parentPath.node.value === p.node) {
                const kName = p.parentPath.node.key?.name || p.parentPath.node.key?.value;
                if (kName === 'default' || kName === 'header' || kName === 'footer' || kName === 'body') {
                  recordHint(local, '_withCtx', sample);
                  return;
                }
              }
              // Vue `_createVNode(Comp, { ... })`
              if (args.length >= 2 && args.length <= 5 && args[0]?.type === 'Identifier'
                  && (args[1]?.type === 'ObjectExpression' || args[1]?.type === 'NullLiteral')
                  && p.parentPath?.node?.type !== 'SequenceExpression') {
                recordHint(local, '_createVNode', sample);
                return;
              }
            }

            if (isSolidFile) {
              // SolidJS `_$insert(el, () => ...)` or `_$insert(el, _$createComponent(...))`
              if (args.length >= 2 && args.length <= 4 && args[0]?.type === 'Identifier'
                  && (args[1]?.type === 'ArrowFunctionExpression'
                      || (createCompLocal && args[1]?.type === 'CallExpression' && args[1].callee?.name === createCompLocal))) {
                recordHint(local, '_$insert', sample);
                return;
              }
              // SolidJS `_$setAttribute(el, "attr", val)`
              if (args.length === 3 && args[0]?.type === 'Identifier' && isStringVal(args[1])) {
                recordHint(local, '_$setAttribute', sample);
                return;
              }
              // SolidJS `createMemo(() => ...)` where returned binding is 0-arg called
              if (args.length >= 1 && args.length <= 2
                  && (args[0]?.type === 'ArrowFunctionExpression' || args[0]?.type === 'FunctionExpression')
                  && (args[0].params || []).length === 0
                  && p.parentPath?.node?.type === 'VariableDeclarator' && p.parentPath.node.id?.type === 'Identifier'
                  && zeroArgCalled.has(p.parentPath.node.id.name)) {
                recordHint(local, 'createMemo', sample);
                return;
              }
              // SolidJS `onMount(async () => ...)`
              if (args.length === 1 && (args[0]?.type === 'ArrowFunctionExpression' || args[0]?.type === 'FunctionExpression')
                  && args[0].async && p.parentPath?.node?.type === 'ExpressionStatement') {
                recordHint(local, 'onMount', sample);
                return;
              }
              // SolidJS `_$effect(() => ...)` (statement call with sync 0-arg arrow/fn)
              if (args.length === 1 && (args[0]?.type === 'ArrowFunctionExpression' || args[0]?.type === 'FunctionExpression')
                  && !args[0].async && p.parentPath?.node?.type === 'ExpressionStatement') {
                recordHint(local, '_$effect', sample);
                return;
              }
            }
          },
        });
      }
    }
    return hints;
  }

  /**
   * Return metadata for mangled local ESM import bindings (`import { t as y } from "./PercentageChart-BpId3ijo.js"`)
   * so the restorer can safely rename their local aliases via `callee_hints`, deterministic framework idiom hints,
   * or descriptive single-chunk stems while preserving the imported export key and module specifier verbatim.
   */
  getMangledImports() {
    const countBySource = new Map();
    for (const [, info] of this.imports.entries()) {
      if (info?.source) countBySource.set(info.source, (countBySource.get(info.source) || 0) + 1);
    }
    const candidates = [];
    const localSet = new Set();
    for (const [local, info] of this.imports.entries()) {
      if (!local || !info?.source) continue;
      if (local.length > 2 && !/^_[0-9a-zA-Z]$/.test(local)) continue;
      candidates.push([local, info]);
      localSet.add(local);
    }
    const idiomHints = this._inferImportIdiomHints(localSet);
    const usedIdiomHints = new Set();
    const out = [];
    for (const [local, info] of candidates) {
      const base = info.source.split('/').pop() || '';
      const rawStem = base
        .replace(/\.[cm]?[jt]sx?$/i, '')
        .replace(/[-.][A-Za-z0-9_]{6,12}$/, '');
      const stemParts = rawStem.split(/[^A-Za-z0-9_$]+/).filter(Boolean);
      const isUpperLocal = /^[A-Z]/.test(local);
      const cleanStem = stemParts
        .map((p, idx) => (idx === 0 && !isUpperLocal ? p : p[0].toUpperCase() + p.slice(1)))
        .join('');
      const genericStem = /^(?:index|chunk|vendor|web|main|app|common|shared|runtime|polyfill|helpers?|utils?|pluginvueexporthelper)$/i.test(cleanStem);
      const validStem = /^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(cleanStem) && !genericStem;
      const ih = idiomHints.get(local);
      let uniqueIdiom = null;
      let uniqueIdiomRank = 0;
      if (ih?.idiom_hint && !usedIdiomHints.has(ih.idiom_hint)) {
        uniqueIdiom = ih.idiom_hint;
        uniqueIdiomRank = ih.idiom_rank || 1;
        usedIdiomHints.add(uniqueIdiom);
      }
      out.push({
        local,
        imported: info.imported || 'default',
        source: info.source,
        clean_stem: validStem ? cleanStem : null,
        single_from_chunk: (countBySource.get(info.source) || 0) === 1,
        ...(uniqueIdiom ? { idiom_hint: uniqueIdiom } : {}),
        ...(uniqueIdiom && uniqueIdiomRank >= 2 ? { idiom_rank: uniqueIdiomRank } : {}),
        ...(ih?.usage_sample ? { usage_sample: ih.usage_sample } : {}),
      });
    }
    return out;
  }

  /** Detect compiled frontend framework idioms (Vue 3 SFC, SolidJS, React, Webpack 5 runtime). */
  detectFrameworkHints() {
    const hints = [];
    const allSources = [...this.imports.values()].map(i => String(i?.source || ''));
    const allCode = Object.values(this.files || {}).join('\n');
    const hasVueHelper = allSources.some(s => /vue|export-helper/i.test(s))
      || /\b(?:_createElementVNode|_createElementBlock|_openBlock|_toDisplayString|defineComponent)\b/.test(allCode)
      || (/\(\s*[a-zA-Z_$][\w$]*\(\)\s*,\s*[a-zA-Z_$][\w$]*\(\s*["'](?:div|span|section|button|form|ul|li|table)["']/.test(allCode)
        && /\b(?:mixins|components|computed|methods|props)\s*:/.test(allCode));
    if (hasVueHelper) {
      hints.push('Vue 3 compiled SFC/component: `(openBlock(), createElementBlock(tag, props, children))` renders VNodes, top-level `{ class/id/style }` objects are `_hoisted_*` static VNode props, and `toDisplayString(...)` interpolates template text.');
    }
    const hasSolid = allSources.some(s => /solid-js/i.test(s))
      || (/\b(?:createSignal|createMemo|createEffect|delegateEvents)\b/.test(allCode) && /\(\s*["']<[a-z]+[\s>]/i.test(allCode));
    if (hasSolid) {
      hints.push('SolidJS compiled component: `template("<html>")` clones static DOM nodes, reactive getters are invoked as `signal()`, and `insert`/`memo`/`effect` bind reactive DOM updates.');
    }
    if (/\bwebpackChunk/.test(allCode) || /\bObject\.prototype\.hasOwnProperty\.call\b/.test(allCode) && /\.d\s*=\s*\([^)]*\)\s*=>/.test(allCode)) {
      hints.push('Webpack 5 bundle/chunk: `o.d` defines ESM export getters, `o.o` is `hasOwnProperty`, `o.r` marks `__esModule`, `o.e` loads async chunks, and numbered properties `{ 123(module, exports, require) {} }` are Webpack module factories.');
    }
    return hints;
  }

  /** Summary metrics for the indexed bundle graph. */
  graphStats() {
    let fns = 0, withCallers = 0, withArgShapes = 0, withReturnProps = 0, withCallees = 0;
    for (const u of this.units.values()) {
      if (!u.isFunction) continue;
      fns++;
      if ((this.callSites.get(u.name) || []).some(cs => cs.callerId !== u.id)) withCallers++;
      if (this.argObjectShapes.has(u.name)) withArgShapes++;
      if (this.returnProps.has(u.name)) withReturnProps++;
      if (u.callees.size > 0) withCallees++;
    }
    const multiNodeSccs = this.sccs.filter(c => c.length > 1).length;
    return {
      files: Object.keys(this.files).length,
      total_units: this.units.size,
      functions: fns,
      sccs: this.sccs.length,
      cyclic_sccs: multiNodeSccs,
      imports_indexed: this.imports.size,
      exports_indexed: this.exports.size,
      seeded_anchors: this.symbolTable.stats().pinned,
      functions_with_callers: withCallers,
      functions_with_arg_shapes: withArgShapes,
      functions_with_return_props: withReturnProps,
      functions_with_callees: withCallees,
      dom_event_stats: this.domEventGraph ? this.domEventGraph.stats() : null,
    };
  }
}
