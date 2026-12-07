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

export function discoverUnits(ast) {
  const units = [];
  const exports = [];
  const imports = [];
  const registerUnit = (name, kind, node, fnNode = null) => {
    if (!name || node.start == null || node.end == null) return;
    units.push({name, kind, node, fnNode});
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
          registerUnit(d.id.name, 'ClassDeclaration', d, null);
          addExport(d.id.name, d.id.name);
        } else if (d.type === 'VariableDeclaration') {
          for (const decl of d.declarations) {
            if (decl.id?.type === 'Identifier' && decl.init && !isWrapperCall(decl.init)) {
              const isFn = decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression';
              registerUnit(decl.id.name, isFn ? 'FunctionExpression' : 'Variable', decl, isFn ? decl.init : null);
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
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      registerUnit(stmt.id.name, 'FunctionDeclaration', stmt, stmt);
    } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name) {
      registerUnit(stmt.id.name, 'ClassDeclaration', stmt, null);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier' && decl.init && !isWrapperCall(decl.init)) {
          const isFn = decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression';
          registerUnit(decl.id.name, isFn ? 'FunctionExpression' : 'Variable', decl, isFn ? decl.init : null);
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
  // functions inside anonymous wrappers are units too, so a wrapped app is not one giant unit.
  const topLevel = units.map((u) => u.node).sort((x, y) => x.start - y.start);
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
      if (p.isClassDeclaration() && n.id?.name) { registerUnit(n.id.name, 'ClassDeclaration', n, null); p.skip(); }
    },
  });

  units.sort((x, y) => x.node.start - y.node.start);
  return {units, exports, imports};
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

    for (const [file, code] of Object.entries(this.files)) {
      this._indexFile(file, String(code || ''));
    }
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
    const registerUnit = (name, kind, node, fnNode = null) => {
      if (!name || node.start == null || node.end == null) return;
      const unitId = `${file}::${name}@${node.start}`;
      const unitCode = code.slice(node.start, node.end);
      const isFn = Boolean(fnNode) || kind === 'FunctionDeclaration';
      const params = fnNode ? extractParamNames(fnNode.params) : [];
      const rec = {
        id: unitId,
        file,
        name,
        kind,
        isFunction: isFn,
        async: Boolean(fnNode?.async),
        params,
        signature: isFn ? `${fnNode?.async ? 'async ' : ''}${name}(${params.join(', ')})` : `${kind} ${name}`,
        start: node.start,
        end: node.end,
        code: unitCode,
        scopeKey: `${file}::0`,
        references: new Set(),
        callees: new Set(),
        calleeIds: new Set(),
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
    for (const u of found.units) registerUnit(u.name, u.kind, u.node, u.fnNode);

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
        if (p.node.value?.type !== 'Identifier') return;
        const targetName = p.node.value.name;
        const res = resolveTarget(p.get('value'), targetName);
        if (res.shadowed || (!res.targetId && !engine.byName.has(targetName))) return;
        const propKey = p.node.key?.type === 'Identifier' ? p.node.key.name
          : (p.node.key?.type === 'StringLiteral' ? p.node.key.value : null);
        if (!propKey) return;
        // Detect compiled JSX factory props (`jsx("button", { onClick: fn })`) vs general object handler tables (`{ onSubmit: fn }`)
        const grand = p.parentPath?.parentPath?.node;
        const isCompiledJsx = grand?.type === 'CallExpression' && (
          (grand.callee?.type === 'Identifier' && /^(?:_?jsx|jsxs|jsxDEV|createElement|h)$/.test(grand.callee.name)) ||
          (grand.callee?.type === 'MemberExpression' && /^(?:_?jsx|jsxs|jsxDEV|createElement|h)$/.test(grand.callee.property?.name || ''))
        );
        const jsxTag = isCompiledJsx && grand.arguments?.[0]?.type === 'StringLiteral' ? grand.arguments[0].value : null;
        recordSite(targetName, p, {
          kind: isCompiledJsx ? 'jsx_prop' : 'object_handler',
          propKey,
          ...(jsxTag ? {jsxTag} : {}),
          ...(res.targetId ? {targetId: res.targetId} : {}),
        });
      },
      AssignmentExpression(p) {
        if (p.node.right?.type === 'Identifier') {
          const res = resolveTarget(p.get('right'), p.node.right.name);
          if (res.shadowed || (!res.targetId && !engine.byName.has(p.node.right.name))) return;
          const l = p.node.left;
          if (l?.type === 'MemberExpression' && !l.computed && l.property?.type === 'Identifier' && /^on[a-z]{3,}$/.test(l.property.name)) {
            recordSite(p.node.right.name, p, {kind: 'event_listener', propKey: l.property.name, ...(res.targetId ? {targetId: res.targetId} : {})});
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
        } else if (p.node.object.type === 'CallExpression' && p.node.object.callee.type === 'Identifier') {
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
          if (arg?.type === 'Identifier') {
            const res = resolveTarget(p.get(`arguments.${i}`), arg.name);
            if (res.shadowed || (!res.targetId && !engine.byName.has(arg.name))) continue;
            const isListener = enclosingCall === 'addEventListener';
            const evName = isListener && p.node.arguments[0]?.type === 'StringLiteral' ? p.node.arguments[0].value : null;
            recordSite(arg.name, p, {
              kind: isListener ? 'event_listener' : 'callback_arg',
              enclosingCall,
              argIndex: i,
              ...(evName ? {event: evName} : {}),
              ...(res.targetId ? {targetId: res.targetId} : {}),
            });
          }
        }

        // 2. Direct call `calleeName(...)`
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
        const argShapes = [];
        for (let i = 0; i < p.node.arguments.length; i++) {
          const keys = objectKeysOf(p.node.arguments[i]);
          if (keys.length) {
            argShapes.push({argIndex: i, keys});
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
        }
        let assignedTo = null;
        if (p.parentPath?.isVariableDeclarator() && p.parentPath.node.id?.type === 'Identifier') {
          assignedTo = p.parentPath.node.id.name;
        } else if (p.parentPath?.isAssignmentExpression() && p.parentPath.node.left?.type === 'Identifier') {
          assignedTo = p.parentPath.node.left.name;
        }
        recordSite(calleeName, p, {kind: 'direct_call', assignedTo, argShapes, ...(calleeRes.targetId ? {targetId: calleeRes.targetId} : {})});
      },
    });
  }

  _seedAnchors() {
    // Seed exact ground-truth names from imports (`import { useState as W } from "react"`)
    for (const [local, info] of this.imports.entries()) {
      if (info.imported && info.imported !== '*' && info.imported !== 'default') {
        this.symbolTable.seedAnchor(local, info.imported, {source: 'import', moduleSource: info.source});
      }
    }
    // Seed exact exported names when minified local differs from exported public API name (`export { ct as produce }`)
    for (const [local, exps] of this.exports.entries()) {
      const named = [...exps].filter(e => e !== 'default');
      if (named.length === 1 && named[0] !== local) {
        this.symbolTable.seedAnchor(local, named[0], {source: 'export'});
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
        ...(callerRestored ? {caller_restored_name: callerRestored} : {}),
        snippet: cs.snippet,
        ...(cs.assignedTo ? {assigned_to: cs.assignedTo} : {}),
        ...(cs.enclosingCall ? {enclosing_call: cs.enclosingCall} : {}),
        ...(cs.propKey ? {prop_key: cs.propKey} : {}),
        ...(cs.jsxTag ? {jsx_tag: cs.jsxTag} : {}),
        ...(cs.event ? {event: cs.event} : {}),
      };
    });

    // Direct DOM/HTML/JSX event triggers + 1-hop inherited triggers from callers!
    const directDomTriggers = this.domEventGraph ? this.domEventGraph.triggersForSymbol(u.name) : [];
    const inheritedDomTriggers = [];
    if (this.domEventGraph) {
      for (const cid of u.callers) {
        const cu = this.units.get(cid);
        if (!cu) continue;
        for (const trig of this.domEventGraph.triggersForSymbol(cu.name)) {
          inheritedDomTriggers.push({
            via_caller: cu.name,
            via_caller_restored: unambiguousSym(cu.name) ? (this.symbolTable.get(cu.name)?.restoredName || null) : null,
            ...trig,
          });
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
      seenCids.add(target.name);
      const sym = unambiguousSym(target.name) ? this.symbolTable.get(target.name) : null;
      const imp = this.imports.get(target.name);
      calleeContext.push({
        unit_id: target.id,
        emitted: target.name,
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

    // Enclosing non-unit state/module bindings referenced by this unit (same scope or file top-level)
    const enclosingBindings = {};
    const scopeMaps = [this.enclosingBindings.get(u.scopeKey), this.enclosingBindings.get(`${u.file}::0`)].filter(Boolean);
    for (const sm of scopeMaps) {
      for (const [bname, brec] of sm.entries()) {
        if (Object.keys(enclosingBindings).length >= 12) break;
        if (enclosingBindings[bname] || bname === u.name) continue;
        if (u.references.has(bname) || new RegExp(`\\b${bname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(u.code)) {
          enclosingBindings[bname] = brec.snippet;
        }
      }
    }

    return {
      unit_id: u.id,
      file: u.file,
      emitted_name: u.name,
      compiled_signature: u.signature,
      exports: exportsOfUnit,
      connected_names: connectedNames,
      ...(Object.keys(enclosingBindings).length ? {enclosing_bindings: enclosingBindings} : {}),
      caller_sites: callerSites,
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
