#!/usr/bin/env node
/**
 * Static rename conformance checks and localized repair diagnostics.
 * Checks AST structure, lexical references, declared module surfaces, property groups,
 * and locally visible reflection/escape hazards. This is not a full JavaScript semantics
 * proof: external reflection and unmodeled execution environments remain assumptions.
 * `formally_equivalent` is retained as a compatibility field for passing these checks.
 */

import { parseJsFirst } from './js_canonicalizer.mjs';
import traverseMod from '@babel/traverse';
import * as t from '@babel/types';
import * as csstree from 'css-tree';
import fs from 'node:fs';
import { sloppyAliasedBindings, protectedRenameBindings, hasUnresolvedDynamicPropertyAccess } from './rename_hazards.mjs';
import { replaceElements, scanElements } from './html_scan.mjs';
import { analyzeClosureShapes, OBJECT_PROTO_HAZARD_PROPS, PROTO_AND_RUNTIME_PROPS } from './closure_shape_analyzer.mjs';

const traverse = traverseMod.default || traverseMod;

function parseSafe(code) {
  return parseJsFirst(code, {
    sourceType: 'unambiguous',
    errorRecovery: false,
    allowReturnOutsideFunction: true,
    plugins: [
      'jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
      'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'dynamicImport',
      'numericSeparator', 'objectRestSpread', 'decorators-legacy',
    ],
  });
}

/**
 * Classify whether a StringLiteral or TemplateElement is in a `prop_key`, `css`, or `plain` AST position.
 */
function classifyStringLiteralContext(p) {
  const n = p.node;
  const parent = p.parent;
  if (t.isStringLiteral(n)) {
    if (t.isMemberExpression(parent) && parent.computed && parent.property === n) return 'prop_key';
    if (t.isBinaryExpression(parent) && parent.operator === 'in' && parent.left === n) return 'prop_key';
    if ((t.isObjectProperty(parent) || t.isClassProperty(parent) || t.isClassMethod(parent)) && parent.key === n) return 'prop_key';
  }
  const val = t.isStringLiteral(n) ? String(n.value || '') : String(n.value?.raw ?? '');
  // Check enclosing JSX / DOM / CSS-in-JS context (walk up to 4 ancestors)
  let cur = p;
  for (let depth = 0; depth < 5 && cur && cur.parentPath; depth++) {
    const par = cur.parent;
    if (t.isJSXAttribute(par) && t.isJSXIdentifier(par.name)) {
      if (['className', 'class', 'id', 'htmlFor'].includes(par.name.name)) return 'css';
    }
    if (t.isTaggedTemplateExpression(par)) {
      return 'css';
    }
    if (t.isAssignmentExpression(par) && t.isMemberExpression(par.left) && !par.left.computed && t.isIdentifier(par.left.property)) {
      if (['className', 'id', 'innerHTML', 'outerHTML', 'cssText'].includes(par.left.property.name)) return 'css';
    }
    if (t.isCallExpression(par)) {
      const callee = par.callee;
      const mName = t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property)
        ? callee.property.name
        : (t.isIdentifier(callee) ? callee.name : '');
      const objName = t.isMemberExpression(callee) && t.isMemberExpression(callee.object) && !callee.object.computed && t.isIdentifier(callee.object.property)
        ? callee.object.property.name
        : (t.isMemberExpression(callee) && t.isIdentifier(callee.object) ? callee.object.name : '');
      if (
        objName === 'classList' ||
        [
          'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName',
          'closest', 'matches', 'setAttribute', 'getPropertyValue', 'setProperty', 'insertRule',
          'clsx', 'classNames', 'cx', 'cn',
        ].includes(mName)
      ) {
        return 'css';
      }
    }
    cur = cur.parentPath;
  }
  if (/<style\b/i.test(val) || /\bclass\s*=\s*["']/.test(val)) return 'css';
  return 'plain';
}

/**
 * Verify that `origVal -> renVal` is a valid directed old->new CSS token/prefix substitution
 * authorized by `allowedCssMap` (NEVER allowing swapping class A's name with class B's name!).
 */
function isAuthorizedCssStringRewrite(origVal, renVal, allowedCssMap) {
  if (!allowedCssMap || typeof allowedCssMap !== 'object') return false;
  const exactMap = new Map();
  for (const bucket of ['classes', 'ids', 'css_vars', 'keyframes']) {
    for (const [k, v] of Object.entries(allowedCssMap[bucket] || {})) {
      if (k && typeof v === 'string' && v) exactMap.set(k, v);
    }
  }
  const prefixPairs = [];
  for (const [k, v] of Object.entries(allowedCssMap.css_prefixes || {})) {
    if (k && typeof v === 'string' && v) prefixPairs.push([k, v]);
  }
  if (exactMap.size === 0 && prefixPairs.length === 0) return false;

  // Direct full-string match
  if (exactMap.get(origVal) === renVal) return true;
  for (const [oldPfx, newPfx] of prefixPairs) {
    if (origVal.startsWith(oldPfx) && renVal === newPfx + origVal.slice(oldPfx.length)) return true;
  }

  // Tokenize preserving exact delimiters so structure & every non-mapped token must match verbatim!
  const splitTokens = (s) => String(s).split(/([A-Za-z0-9_-]+)/);
  const oParts = splitTokens(origVal);
  const rParts = splitTokens(renVal);
  if (oParts.length !== rParts.length) return false;
  let changed = 0;
  for (let i = 0; i < oParts.length; i++) {
    const op = oParts[i];
    const rp = rParts[i];
    if (op === rp) continue;
    // Odd indices are identifier-like tokens; even indices are delimiters (must stay identical!)
    if (i % 2 === 0) return false;
    let okTok = exactMap.get(op) === rp;
    if (!okTok) {
      for (const [oldPfx, newPfx] of prefixPairs) {
        if (op.startsWith(oldPfx) && rp === newPfx + op.slice(oldPfx.length)) {
          okTok = true;
          break;
        }
      }
    }
    if (!okTok) return false;
    changed++;
  }
  return changed > 0;
}

/**
 * Assign deterministic De Bruijn coordinates `(scopeIdx, declIdx)` to every lexical binding
 * and collect an ordered list of ALL identifier binding edges `(kind, binderCoord | free:name, name, line)`.
 */
// Node fields that change behaviour but are neither children nor names.
const BEHAVIOUR_FLAGS = ['async', 'generator', 'static', 'computed', 'optional', 'await', 'delegate', 'prefix', 'phase'];

/**
 * How a node's children are arranged: which optional ones are present, how many each list holds and
 * where its holes are. The skeleton is a flat preorder walk, so without this `if (a) { f() } g()`
 * and `if (a) { f(); g() }` (or `f(g(a), b)` and `f(g(a, b))`) would read the same.
 */
function childShape(n) {
  let shape = '';
  for (const key of t.VISITOR_KEYS[n.type] || []) {
    const child = n[key];
    if (Array.isArray(child)) {
      if (!child.length) continue;
      shape += `,${key}${child.length}`;
      child.forEach((c, i) => { if (c == null) shape += `_${i}`; });
    } else if (child) shape += `,${key}`;
  }
  return shape;
}

/** What `p` does beyond its type and operator: modifiers, member kind, directive text, jump target. */
function behaviourSuffix(p) {
  const n = p.node;
  let out = '';
  for (const flag of BEHAVIOUR_FLAGS) if (n[flag]) out += `+${n[flag] === true ? flag : `${flag}:${n[flag]}`}`;
  if ((t.isObjectMethod(n) || t.isClassMethod(n) || t.isClassPrivateMethod(n)) && n.kind !== 'method') out += `+${n.kind}`;
  // `var`/`let`/`const` are compared by `changedDeclarationKinds`; `using` disposes its value.
  if (t.isVariableDeclaration(n) && !['var', 'let', 'const'].includes(n.kind)) out += `+${n.kind}`;
  if (t.isDirectiveLiteral(n)) out += `=${JSON.stringify(n.value)}`;
  // `{__proto__: x}` sets the prototype, the shorthand `{__proto__}` defines a property.
  if (t.isObjectProperty(n) && n.shorthand && t.isIdentifier(n.key, { name: '__proto__' })) out += '+shorthand';
  if ((t.isBreakStatement(n) || t.isContinueStatement(n)) && n.label) out += `^${labelDistance(p)}`;
  if (t.isPrivateName(n)) out += `=${privateNameCoord(p)}`;
  if (t.isJSXText(n)) out += `=${JSON.stringify(jsxTextValue(n.value))}`;
  if (t.isMetaProperty(n)) out += `=${n.meta.name}.${n.property.name}`;
  if (t.isImportAttribute(n)) out += `=${n.key.name ?? n.key.value}`;
  return out;
}

/** Labels are alpha-renamable: a jump is identified by how many labels out its target is. */
function labelDistance(p) {
  let distance = 0;
  for (let q = p.parentPath; q; q = q.parentPath) {
    if (!q.isLabeledStatement()) continue;
    if (q.node.label.name === p.node.label.name) return distance;
    distance++;
  }
  return p.node.label.name;
}

const privateNamesOf = new WeakMap(); // ClassBody -> its private names, in declaration order

/** Private names are alpha-renamable too: which enclosing class declares one, and its place there. */
function privateNameCoord(p) {
  let depth = 0;
  for (let q = p.parentPath; q; q = q.parentPath) {
    if (!q.isClassBody()) continue;
    let names = privateNamesOf.get(q.node);
    if (!names) {
      names = [...new Set(q.node.body.filter((m) => t.isPrivateName(m.key)).map((m) => m.key.id.name))];
      privateNamesOf.set(q.node, names);
    }
    const i = names.indexOf(p.node.id.name);
    if (i >= 0) return `c${depth}:${i}`;
    depth++;
  }
  return `free:${p.node.id.name}`;
}

/** The string a JSX text child renders: lines are trimmed and joined with one space. */
function jsxTextValue(raw) {
  const lines = raw.split(/\r\n|\n|\r/);
  return lines.map((line, i) => {
    let text = line.replace(/\t/g, ' ');
    if (i > 0) text = text.replace(/^ +/, '');
    if (i < lines.length - 1) text = text.trimEnd();
    return text;
  }).filter(Boolean).join(' ');
}

const variableDeclarations = (ast) => {
  const out = [];
  traverse(ast, { VariableDeclaration(p) { out.push(p); } });
  return out;
};

/**
 * May the variables `declarator` declares change from kind `from` to `to` unobserved? A local may
 * when nothing assigns it (a `const` would throw) and nothing can read it before it is initialized
 * (`var` gives undefined, the others throw). A program-level one may not: in a unit cut from a
 * file, the rest of the file may assign it.
 */
export function mayChangeKind(declarator, from, to) {
  return Object.keys(declarator.getBindingIdentifiers()).every((name) => {
    const b = declarator.scope.getBinding(name);
    if (!b || b.scope.path.isProgram()) return false;
    if ((from === 'const' || to === 'const') && b.constantViolations.length) return false;
    return (from !== 'var' && to !== 'var') || usedOnlyAfter(b, declarator);
  });
}

/** Declarations (paired in source order) whose `var`/`let`/`const` differ observably. */
function changedDeclarationKinds(origAst, renAst) {
  const o = variableDeclarations(origAst);
  const r = variableDeclarations(renAst);
  if (o.length !== r.length) return []; // the skeletons already differ
  const changed = [];
  for (let i = 0; i < o.length; i++) {
    const from = o[i].node.kind;
    const to = r[i].node.kind;
    if (from === to) continue;
    if (!o[i].get('declarations').every((d) => mayChangeKind(d, from, to))) changed.push({ from, to, name: Object.keys(o[i].getBindingIdentifiers())[0], line: o[i].node.loc?.start?.line || 0, ren_line: r[i].node.loc?.start?.line || 0 });
  }
  return changed;
}

/** Is every use of `binding` certain to run after its `declarator`? */
function usedOnlyAfter(binding, declarator) {
  const { start, end, init } = declarator.node;
  const seen = new Set();
  const after = (path) => {
    const at = path.node.start;
    // `const f = () => f()`: a function's body cannot run before the variable holding it is set.
    if (at < end && !(at >= start && t.isFunction(init) && at >= init.start)) return false;
    // A function declaration is callable from the top of its block, so its callers count as uses.
    for (let q = path; q && !q.isProgram() && q.node !== binding.scope.block; q = q.parentPath) {
      if (!q.isFunctionDeclaration() || seen.has(q.node)) continue;
      seen.add(q.node);
      const fn = q.node.id && q.parentPath.scope.getBinding(q.node.id.name);
      if (!fn || ![...fn.referencePaths, ...fn.constantViolations].every(after)) return false;
    }
    return true;
  };
  return [...binding.referencePaths, ...binding.constantViolations].every(after);
}

// `surfaceRenames` (key node start -> name): export and import names an authorized key rename
// changes, applied to this side's surface.
function extractDeBruijnGraph(ast, { ignoreImportSources = false, observableProgramBindings = false, hazards = true, surfaceRenames = null } = {}) {
  const scopeToIdx = new Map();
  let nextScope = 0;
  const bindingToCoord = new Map(); // BabelBinding -> "s{i}:d{j}"
  const coordToName = new Map(); // "s{i}:d{j}" -> binding name
  const bindingEntries = []; // { coord, name, scope, line }
  const unsafeScopes = new Set();
  const withTaintedNodes = new Set();
  traverse(ast, {
    enter(p) {
      if (p.scope && !scopeToIdx.has(p.scope)) {
        const sIdx = nextScope++;
        scopeToIdx.set(p.scope, sIdx);
        let dIdx = 0;
        for (const [bName, binding] of Object.entries(p.scope.bindings || {})) {
          const coord = `s${sIdx}:d${dIdx++}`;
          bindingToCoord.set(binding, coord);
          coordToName.set(coord, bName);
          bindingEntries.push({
            coord,
            name: bName,
            scope: p.scope,
            line: binding.identifier?.loc?.start?.line || 0,
          });
        }
      }
      // A direct `eval` reaches the bindings its (traced) text names, which `protectedRenameBindings`
      // protects; renaming another binding to a name the text uses is refused below.
      // `with (obj) ...`: taints its body AND ALL nested descendant scopes inside the body!
      if (t.isWithStatement(p.node)) {
        const bodyPath = p.get('body');
        if (bodyPath && bodyPath.node) {
          withTaintedNodes.add(bodyPath.node);
          if (bodyPath.scope && bodyPath.scope !== p.scope) {
            unsafeScopes.add(bodyPath.scope);
          }
          bodyPath.traverse({
            enter(sub) {
              withTaintedNodes.add(sub.node);
              if (sub.scope && sub.scope !== p.scope) {
                unsafeScopes.add(sub.scope);
              }
            },
          });
        }
      }
    },
  });

  // Babel scopes these apart from the variable they share a name with, so a rename of one would look
  // consistent (in either version: a rename may also create such a pair).
  const aliased = sloppyAliasedBindings(ast);
  // Only the original's reflection hazards are consulted; the candidate side skips the analysis.
  const protectedBindings = hazards ? protectedRenameBindings(ast) : new Set();
  // In a classic script, program-level bindings are also properties of the global object.
  const observable = (b) => observableProgramBindings && b.scope.path.isProgram() && ast.program.sourceType !== 'module';
  const hazardOf = (b) => {
    if (unsafeScopes.has(b.scope)) return 'unsafe_eval_or_with_rename';
    const binding = b.scope.getOwnBinding(b.name);
    if (protectedBindings.has(binding)) return 'unsafe_reflection_rename';
    if (aliased.has(binding)) return 'sloppy_block_function_rename';
    if (observable(b)) return 'global_object_binding_rename';
    return null;
  };
  const unsafeDecls = bindingEntries.map((b) => ({ ...b, hazard_kind: hazardOf(b) })).filter((b) => b.hazard_kind);

  const edges = []; // { role, edge, name, scopeIdx, inUnsafeScope, line }
  const declEdges = []; // the binding each declared or assigned name belongs to
  const exportedNames = [];
  const exportBindings = []; // `exported=edge` of each export of a local binding
  const importSurface = []; // { source, imported }
  const skeletonTokens = [];
  const shapeTokens = []; // the token with the arrangement of its children
  const skeletonLocs = [];
  // Alignment keys for locating divergences: like the skeleton, plus which binding each name uses.
  const diffKeys = [];
  const stringLiterals = []; // { kind: 'string'|'template', value, context, line }

  // Babel does not find the names of `catch ({ a: b })` from inside the pattern that declares them.
  const caughtBinding = (scope, name) => {
    for (let s = scope; s; s = s.parent) {
      if (s.path.isPattern() && s.path.parentPath?.isCatchClause()) return s.path.parentPath.scope.getOwnBinding(name);
      if (s.path.isFunction()) return null;
    }
    return null;
  };
  const getEdge = (scope, name) => {
    const b = caughtBinding(scope, name) || scope?.getBinding(name);
    if (!b) return `free:${name}`;
    return `bound:${bindingToCoord.get(b) || 'unknown'}`;
  };

  const isUnsafeUse = (node, scope, name) => {
    if (withTaintedNodes.has(node)) return true;
    if (unsafeScopes.has(scope)) return true;
    const b = scope?.getBinding(name);
    if (b && b.scope && unsafeScopes.has(b.scope)) return true;
    return false;
  };

  const walkLhs = (lhs, scope, role = 'write') => {
    if (!lhs) return;
    if (t.isIdentifier(lhs)) {
      edges.push({
        role,
        edge: getEdge(scope, lhs.name),
        name: lhs.name,
        scopeIdx: scopeToIdx.get(scope) ?? -1,
        inUnsafeScope: isUnsafeUse(lhs, scope, lhs.name),
        line: lhs.loc?.start?.line || 0,
      });
    } else if (t.isArrayPattern(lhs)) {
      lhs.elements.forEach((el) => walkLhs(el, scope, role));
    } else if (t.isObjectPattern(lhs)) {
      lhs.properties.forEach((pr) => walkLhs(t.isObjectProperty(pr) ? pr.value : pr.argument, scope, role));
    } else if (t.isAssignmentPattern(lhs)) {
      walkLhs(lhs.left, scope, role);
    } else if (t.isRestElement(lhs)) {
      walkLhs(lhs.argument, scope, role);
    }
  };

  traverse(ast, {
    enter(p) {
      const n = p.node;
      // Record canonical AST structural skeleton INCLUDING exact literal values (strings, templates, regexes, bigints, numbers, booleans)!
      if (!t.isIdentifier(n) && !t.isJSXIdentifier(n)) {
        let tok = n.type + (n.operator ? `:${n.operator}` : '');
        if (t.isNumericLiteral(n) || t.isBooleanLiteral(n) || t.isBigIntLiteral(n)) {
          tok += `=${String(n.value)}`;
        } else if (t.isRegExpLiteral(n)) {
          tok += `=/${n.pattern}/${n.flags || ''}`;
        } else if (t.isTemplateElement(n)) {
          // Untagged templates produce the cooked value; only tags (String.raw) can see the raw text.
          const tagged = t.isTaggedTemplateExpression(p.parentPath?.parent);
          const raw = String((tagged ? n.value?.raw : n.value?.cooked ?? n.value?.raw) ?? '');
          const litIdx = stringLiterals.length;
          stringLiterals.push({
            kind: 'template',
            value: raw,
            context: classifyStringLiteralContext(p),
            line: n.loc?.start?.line || 0,
          });
          tok += `=#tpl${litIdx}`;
        } else if (t.isStringLiteral(n)) {
          const isImportOrExportSrc = (t.isImportDeclaration(p.parent) || t.isExportNamedDeclaration(p.parent) || t.isExportAllDeclaration(p.parent)) && p.parent.source === n;
          if (isImportOrExportSrc) {
            tok += ignoreImportSources ? '=<import_src>' : `=src:${JSON.stringify(n.value)}`;
          } else {
            const litIdx = stringLiterals.length;
            stringLiterals.push({
              kind: 'string',
              start: n.start,
              value: String(n.value),
              context: classifyStringLiteralContext(p),
              line: n.loc?.start?.line || 0,
            });
            tok += `=#str${litIdx}`;
          }
        }
        tok += behaviourSuffix(p);
        skeletonTokens.push(tok);
        shapeTokens.push(tok + childShape(n));
        skeletonLocs.push(n.loc ? [n.loc.start.line, n.loc.start.column, n.loc.end.line, n.loc.end.column] : null);
      } else if (t.isIdentifier(n) || (t.isJSXIdentifier(n) && p.isReferencedIdentifier())) {
        // Names may change; where a name sits in the tree may not.
        // The binding a name refers to is part of the structure (by position, not by name).
        const ref = p.isReferencedIdentifier() || p.isBindingIdentifier();
        const edge = ref ? getEdge(p.scope, n.name) : '';
        skeletonTokens.push(ref ? 'Id' : 'Id:key');
        shapeTokens.push(ref ? 'Id' : 'Id:key');
        if (p.isBindingIdentifier() && !(p.key === 'exported' && p.parentPath.isExportSpecifier()) && !p.parentPath.isLabeledStatement()) {
          // A function or class declaration is bound outside its own scope.
          const outer = p.key === 'id' && (p.parentPath.isFunctionDeclaration() || p.parentPath.isClassDeclaration());
          declEdges.push({ edge: outer ? getEdge(p.parentPath.scope.parent, n.name) : edge, name: n.name, line: n.loc?.start?.line || 0 });
        }
        diffKeys[skeletonTokens.length - 1] = ref && !edge.startsWith('free:') ? `Id:${edge}` : undefined;
        skeletonLocs.push(n.loc ? [n.loc.start.line, n.loc.start.column, n.loc.end.line, n.loc.end.column] : null);
      } else if (t.isJSXIdentifier(n) && !p.isReferencedIdentifier()) {
        // Tag names, attribute names and member properties in JSX are behaviour, not bindings.
        skeletonTokens.push(`JSXName=${n.name}`);
        shapeTokens.push(`JSXName=${n.name}`);
        skeletonLocs.push(n.loc ? [n.loc.start.line, n.loc.start.column, n.loc.end.line, n.loc.end.column] : null);
      }
      // Track imported ESM surface (source module + imported binding names MUST remain invariant!)
      if (t.isImportDeclaration(n)) {
        const src = String(n.source?.value || '');
        for (const sp of n.specifiers || []) {
          if (t.isImportSpecifier(sp)) {
            const impName = surfaceRenames?.get(sp.imported.start) ?? (t.isIdentifier(sp.imported) ? sp.imported.name : sp.imported.value);
            importSurface.push({ source: src, imported: impName });
          } else if (t.isImportDefaultSpecifier(sp)) {
            importSurface.push({ source: src, imported: 'default' });
          } else if (t.isImportNamespaceSpecifier(sp)) {
            importSurface.push({ source: src, imported: '*' });
          }
        }
        if (!(n.specifiers || []).length) {
          importSurface.push({ source: src, imported: '<side-effect>' });
        }
      }
      // Track exported ESM surface names (MUST remain invariant!)
      if (t.isExportNamedDeclaration(n)) {
        if (n.source?.value) {
          importSurface.push({ source: String(n.source.value), imported: '<reexport>',
            names: (n.specifiers || []).filter((sp) => t.isExportSpecifier(sp))
              .map((sp) => surfaceRenames?.get(sp.local.start) ?? sp.local.name ?? sp.local.value) });
        }
        for (const sp of n.specifiers || []) {
          if (t.isExportSpecifier(sp)) {
            const expName = surfaceRenames?.get(sp.exported.start) ?? (t.isIdentifier(sp.exported) ? sp.exported.name : sp.exported.value);
            exportedNames.push(expName);
            if (!n.source) exportBindings.push(`${expName}=${getEdge(p.scope, sp.local.name)}`);
          } else if (t.isExportNamespaceSpecifier(sp)) exportedNames.push(sp.exported.name ?? sp.exported.value);
        }
        if (n.declaration) {
          for (const name of Object.keys(t.getBindingIdentifiers(n.declaration, false, true))) {
            exportedNames.push(name);
            exportBindings.push(`${name}=${getEdge(p.scope, name)}`);
          }
        }
      }
      if (t.isExportAllDeclaration(n) && n.source?.value) {
        importSurface.push({ source: String(n.source.value), imported: '*reexport*' });
      }
    },
    ReferencedIdentifier(p) {
      // Skip JSX intrinsic lowercase tags (`<div>`) and non-value property keys
      if (t.isJSXIdentifier(p.node) && /^[a-z]/.test(p.node.name)) return;
      const scopeIdx = scopeToIdx.get(p.scope) ?? -1;
      edges.push({
        role: 'ref',
        edge: getEdge(p.scope, p.node.name),
        name: p.node.name,
        scopeIdx,
        inUnsafeScope: isUnsafeUse(p.node, p.scope, p.node.name),
        line: p.node.loc?.start?.line || 0,
      });
    },
    AssignmentExpression(p) {
      walkLhs(p.node.left, p.scope, 'write');
    },
    ForInStatement(p) {
      if (!t.isVariableDeclaration(p.node.left)) {
        walkLhs(p.node.left, p.scope, 'for_in_lhs');
      }
    },
    ForOfStatement(p) {
      if (!t.isVariableDeclaration(p.node.left)) {
        walkLhs(p.node.left, p.scope, 'for_of_lhs');
      }
    },
    UpdateExpression(p) {
      if (t.isIdentifier(p.node.argument)) {
        edges.push({
          role: 'update',
          edge: getEdge(p.scope, p.node.argument.name),
          name: p.node.argument.name,
          scopeIdx: scopeToIdx.get(p.scope) ?? -1,
          inUnsafeScope: isUnsafeUse(p.node.argument, p.scope, p.node.argument.name),
          line: p.node.argument.loc?.start?.line || 0,
        });
      }
    },
  });

  return {
    edges,
    declEdges,
    exportedNames: exportedNames.sort(),
    exportBindings: exportBindings.sort(),
    importSurface,
    skeletonHash: shapeTokens.join('|'),
    skeletonTokens,
    skeletonLocs,
    diffKeys: skeletonTokens.map((tok, i) => diffKeys[i] ?? tok),
    shapeTokens,
    stringLiterals,
    coordToName,
    unsafeDecls,
    scopeCount: nextScope,
    declCount: bindingToCoord.size,
  };
}

/**
 * Static Closed-World Escape & Bijection Checker for Property Renames.
 */
function checkPropertyConformance(origAst, renAst, origCode, renCode, propRenames = {}, siteRenames = null) {
  const unsat = [];
  const escapeWarnings = [];
  const origShapes = analyzeClosureShapes(origAst, origCode, { forceClosureMode: true });
  const renShapes = analyzeClosureShapes(renAst, renCode, { forceClosureMode: true });

  const cleanOwnerLabel = (ownerStr) => String(ownerStr || '').replace(/^(?:class|cls|obj):/, '').replace(/[^A-Za-z0-9_$]/g, '_').slice(0, 24);

  // Pre-index related owners for every propGroup key + inheritance ancestors (`parentOwners`)
  const groupRelatedOwners = new Map();
  for (const grp of origShapes.propGroups || []) {
    groupRelatedOwners.set(grp.key, grp.relatedOwners || grp.owners || []);
  }
  const expandOwnersWithParents = (owners = []) => {
    const out = new Set();
    const queue = [...(owners || [])];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur || out.has(cur)) continue;
      out.add(cur);
      const pars = origShapes.parentOwners?.get(cur);
      if (pars) {
        for (const par of pars) {
          if (!out.has(par)) queue.push(par);
        }
      }
    }
    return out;
  };

  // Map Babel Binding -> Set<ownerId> so escaping an instance (`JSON.stringify(user)`) taints its owner shapes too!
  const bindingToOwners = new Map();
  const addBindingOwners = (binding, owners) => {
    if (!binding || !owners || !owners.length) return;
    let s = bindingToOwners.get(binding);
    if (!s) { s = new Set(); bindingToOwners.set(binding, s); }
    for (const o of owners) s.add(o);
  };
  for (const s of origShapes.sites || []) {
    if (!s.owners || !s.owners.length) continue;
    if ((s.kind === 'member' || s.kind === 'computed_str') && s.path?.node?.object && t.isIdentifier(s.path.node.object)) {
      const b = s.path.scope?.getBinding(s.path.node.object.name);
      if (b) addBindingOwners(b, s.owners);
    } else if (s.kind === 'obj_prop' || s.kind === 'obj_method') {
      const varDecl = s.path?.parentPath?.parent;
      if (t.isVariableDeclarator(varDecl) && t.isIdentifier(varDecl.id)) {
        const b = s.path.scope?.getBinding(varDecl.id.name);
        if (b) addBindingOwners(b, s.owners);
      }
    }
  }
  traverse(origAst, {
    VariableDeclarator(p) {
      if (!t.isIdentifier(p.node.id)) return;
      const b = p.scope?.getBinding(p.node.id.name);
      if (!b) return;
      if (t.isNewExpression(p.node.init) && t.isIdentifier(p.node.init.callee)) {
        addBindingOwners(b, [`class:${p.node.init.callee.name}`]);
      }
    },
  });

  // Detect static reflection/serialization escape points (`JSON.stringify`, `Object.keys/values/entries/assign`, `for..in`, dynamic `o[k]`)
  const escapedByBinding = new Map(); // BabelBinding -> Set<escapeKind>
  const escapedFreeNames = new Map(); // free binding name -> Set<escapeKind>
  const escapedObjects = new Map(); // ObjectExpression -> Set<escapeKind>
  const escapedOwners = new Map(); // ownerId -> Set<escapeKind>

  const addToSetMap = (map, key, val) => {
    if (!key) return;
    let s = map.get(key);
    if (!s) { s = new Set(); map.set(key, s); }
    s.add(val);
  };
  const recordEscapeNode = (node, scope, kind) => {
    if (!node) return;
    if (t.isIdentifier(node)) {
      const b = scope?.getBinding(node.name);
      if (b) {
        addToSetMap(escapedByBinding, b, kind);
        const owners = bindingToOwners.get(b);
        if (owners) {
          for (const o of expandOwnersWithParents([...owners])) {
            addToSetMap(escapedOwners, o, kind);
          }
        }
      } else {
        addToSetMap(escapedFreeNames, node.name, kind);
      }
    } else if (t.isObjectExpression(node)) {
      addToSetMap(escapedObjects, node, kind);
    }
  };
  traverse(origAst, {
    AssignmentExpression(p) {
      const left = p.node.left;
      if (t.isMemberExpression(left) && t.isIdentifier(left.object, { name: 'module' })
          && ((!left.computed && t.isIdentifier(left.property, { name: 'exports' }))
            || (left.computed && t.isStringLiteral(left.property, { value: 'exports' })))) {
        recordEscapeNode(p.node.right, p.scope, 'CommonJS_export');
      }
    },
    ExportDefaultDeclaration(p) {
      recordEscapeNode(p.node.declaration, p.scope, 'ESM_default_export');
    },
    CallExpression(p) {
      const c = p.node.callee;
      if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.object) && t.isIdentifier(c.property)) {
        if (c.object.name === 'JSON' && c.property.name === 'stringify' && p.node.arguments[0]) {
          recordEscapeNode(p.node.arguments[0], p.scope, 'JSON.stringify');
        }
        if (c.object.name === 'Object' && ['keys', 'values', 'entries', 'assign', 'getOwnPropertyNames'].includes(c.property.name)) {
          for (const arg of p.node.arguments) {
            recordEscapeNode(arg, p.scope, `Object.${c.property.name}`);
          }
        }
        if (c.object.name === 'Reflect' && p.node.arguments[0]) {
          recordEscapeNode(p.node.arguments[0], p.scope, `Reflect.${c.property.name}`);
        }
      }
    },
    ForInStatement(p) {
      recordEscapeNode(p.node.right, p.scope, 'for..in');
    },
    MemberExpression(p) {
      if (p.node.computed && !t.isStringLiteral(p.node.property) && !t.isNumericLiteral(p.node.property)) {
        recordEscapeNode(p.node.object, p.scope, 'dynamic_bracket_access');
      }
    },
  });

  // Compare aligned property sites between origAst & renAst!
  const dynamicPropertyHazard = hasUnresolvedDynamicPropertyAccess(origAst) || protectedRenameBindings(origAst).nameSensitive;
  const oSites = origShapes.sites;
  const rSites = renShapes.sites;
  let totalPropChecks = 0;
  let passedPropChecks = 0;

  if (oSites.length === rSites.length && oSites.length > 0) {
    // 1. Check split-brain: sites belonging to the SAME static equivalence group must map to the SAME renamed property!
    const groupTargets = new Map(); // origGroupKey -> Map<renPropName, count>
    // 2. Check per-owner bijection: two DISTINCT orig properties on the SAME owner must NEVER collapse to the same renPropName!
    const ownerTargetToOrig = new Map(); // `${owner}::${renPropName}` -> origPropName

    for (let i = 0; i < oSites.length; i++) {
      const os = oSites[i];
      const rs = rSites[i];
      const gKey = origShapes.siteToGroupKey.get(os) || os.propName;
      const renamed = os.propName !== rs.propName;
      if (renamed && dynamicPropertyHazard) unsat.push({ kind: "unresolved_dynamic_receiver", orig_prop: os.propName, ren_prop: rs.propName, line: os.line });
      // A rename authorized site by site (key families from the value flow) is held to exactly
      // those sites; families of one key may take different names.
      if (siteRenames) {
        const want = siteRenames.get(os.start);
        if (renamed ? want === rs.propName : want === undefined) { passedPropChecks++; totalPropChecks++; }
        else { totalPropChecks++; unsat.push({ kind: 'unauthorized_prop_mutation', orig_prop: os.propName, ren_prop: rs.propName, line: os.line }); }
        continue;
      }

      let tm = groupTargets.get(gKey);
      if (!tm) { tm = new Map(); groupTargets.set(gKey, tm); }
      tm.set(rs.propName, (tm.get(rs.propName) || 0) + 1);

      // Strict soundness check: ANY property access change `.x -> .y` MUST be explicitly authorized by `propRenames`
      // via exact group key, explicit bare `os.propName`, or exact owner/prototype-matched `Owner.propName` (NEVER wildcard!)
      if (renamed) {
        const authByGroup = Object.prototype.hasOwnProperty.call(propRenames || {}, gKey) && String(propRenames[gKey]) === rs.propName;
        const authByFlat = Object.prototype.hasOwnProperty.call(propRenames || {}, os.propName) && String(propRenames[os.propName]) === rs.propName;
        let authByOwner = false;
        if (!authByGroup && !authByFlat && os.owners && os.owners.length > 0) {
          const allOwners = expandOwnersWithParents([
            ...os.owners,
            ...(groupRelatedOwners.get(gKey) || []),
          ]);
          const allowedOwnerPrefixes = new Set();
          for (const ow of allOwners) {
            allowedOwnerPrefixes.add(ow);
            const clean = cleanOwnerLabel(ow);
            if (clean) allowedOwnerPrefixes.add(clean);
          }
          const suffix = `.${os.propName}`;
          authByOwner = Object.entries(propRenames || {}).some(([k, v]) => {
            if (String(v) !== rs.propName || !k.endsWith(suffix)) return false;
            const ownerPrefix = k.slice(0, -suffix.length);
            return allowedOwnerPrefixes.has(ownerPrefix);
          });
        }
        if (!authByGroup && !authByFlat && !authByOwner) {
          totalPropChecks++;
          unsat.push({
            kind: 'unauthorized_prop_mutation',
            orig_prop: os.propName,
            ren_prop: rs.propName,
            group: gKey,
            owners: os.owners,
            line: os.line,
          });
          continue;
        }
      }

      for (const owner of os.owners) {
        const pairKey = `${owner}::${rs.propName}`;
        const prevOrig = ownerTargetToOrig.get(pairKey);
        if (prevOrig && prevOrig !== os.propName) {
          totalPropChecks++;
          unsat.push({
            kind: 'prop_collision',
            owner,
            orig_props: [prevOrig, os.propName],
            colliding_name: rs.propName,
            line: os.line,
          });
        } else {
          ownerTargetToOrig.set(pairKey, os.propName);
          if (renamed) {
            totalPropChecks++;
            const isPlainObjOwner = typeof owner === 'string' && /^(?:obj|shape|anon):/.test(owner);
            const hazardProps = isPlainObjOwner ? OBJECT_PROTO_HAZARD_PROPS : PROTO_AND_RUNTIME_PROPS;
            if (hazardProps.has(rs.propName)) {
              unsat.push({
                kind: 'prop_proto_shadow',
                owner,
                orig_prop: os.propName,
                attempted_name: rs.propName,
                line: os.line,
              });
            } else {
              passedPropChecks++;
            }
          }
        }
      }

      // Check inbound external wire-protocol taint (`JSON.parse`, `res.json()`, `localStorage`, `event.data`)!
      if (renamed && os.wireTainted) {
        totalPropChecks++;
        unsat.push({
          kind: 'wire_protocol_prop_renamed',
          orig_prop: os.propName,
          ren_prop: rs.propName,
          line: os.line,
        });
      }

      // Check static outbound escapes (`JSON.stringify`, `Object.keys/entries/...`, `for..in`, dynamic `o[k]`) on renamed properties!
      // Any renamed property on an escaped object breaks external serialization/reflection -> real UNSAT clause!
      if (renamed) {
        const escKinds = new Set();
        let receiverName = '';
        if (os.path?.node?.object && t.isIdentifier(os.path.node.object)) {
          receiverName = os.path.node.object.name;
          const b = os.path.scope?.getBinding(receiverName);
          const esc = b ? escapedByBinding.get(b) : escapedFreeNames.get(receiverName);
          if (esc) for (const k of esc) escKinds.add(k);
        }
        if (os.path?.parent && t.isObjectExpression(os.path.parent)) {
          const objEsc = escapedObjects.get(os.path.parent);
          if (objEsc) for (const k of objEsc) escKinds.add(k);
          const vDecl = os.path.parentPath?.parent;
          if (t.isVariableDeclarator(vDecl) && t.isIdentifier(vDecl.id)) {
            receiverName = receiverName || vDecl.id.name;
            const b = os.path.scope?.getBinding(vDecl.id.name);
            const esc = b ? escapedByBinding.get(b) : null;
            if (esc) for (const k of esc) escKinds.add(k);
          }
        }
        for (const ow of os.owners || []) {
          const owEsc = escapedOwners.get(ow);
          if (owEsc) {
            receiverName = receiverName || cleanOwnerLabel(ow);
            for (const k of owEsc) escKinds.add(k);
          }
        }
        if (escKinds.size > 0) {
          const escapes = [...escKinds];
          escapeWarnings.push({
            kind: 'prop_escape_risk',
            receiver: receiverName || gKey,
            orig_prop: os.propName,
            ren_prop: rs.propName,
            escapes,
            line: os.line,
          });
          totalPropChecks++;
          unsat.push({
            kind: 'outbound_prop_escape',
            receiver: receiverName || gKey,
            orig_prop: os.propName,
            ren_prop: rs.propName,
            escapes,
            line: os.line,
          });
        }
      }
    }

    // Check split-brain across every equivalence group
    for (const [gKey, tm] of groupTargets.entries()) {
      if (tm.size > 1) {
        totalPropChecks++;
        unsat.push({
          kind: 'prop_split_brain',
          group: gKey,
          divergent_names: [...tm.keys()],
        });
      }
    }
  } else if (Object.keys(propRenames || {}).length > 0 && oSites.length !== rSites.length) {
    totalPropChecks++;
    unsat.push({ kind: 'prop_site_count_mismatch', orig_sites: oSites.length, ren_sites: rSites.length });
  }

  const propConformance = totalPropChecks === 0 ? 1.0 : Math.max(0, passedPropChecks / totalPropChecks);
  return {
    prop_conformance: Number(propConformance.toFixed(4)),
    total_prop_checks: totalPropChecks,
    passed_prop_checks: passedPropChecks,
    unsat_clauses: unsat.slice(0, 30),
    escape_warnings: escapeWarnings.slice(0, 20),
  };
}

/**
 * Theorem 1 + 2 + 3: Full Formal Static Equivalence Verification for a JS module!
 */
function lineOf(code, line) {
  if (!line) return '';
  const text = String(code).split('\n')[line - 1] ?? '';
  return text.trim().slice(0, 160);
}

function quote(code, locs, from, to) {
  const spans = locs.slice(from, to).filter(Boolean);
  if (!spans.length) return { line: 0, text: '' };
  const lines = String(code).split('\n');
  const [sl, sc] = spans[0];
  let [el, ec] = spans[0].slice(2);
  for (const sp of spans) if (sp[2] > el || (sp[2] === el && sp[3] > ec)) [el, ec] = [sp[2], sp[3]];
  let text;
  if (sl === el) text = (lines[sl - 1] || '').slice(sc, ec);
  else text = [(lines[sl - 1] || '').slice(sc), ...lines.slice(sl, el - 1), (lines[el - 1] || '').slice(0, ec)].join('\n');
  text = text.replace(/\s+/g, ' ').trim();
  return { line: sl, text: text.length > 160 ? text.slice(0, 157) + '...' : text };
}

/** Edit script between two token arrays (Myers), as `[aStart, aEnd, bStart, bEnd]` hunks. */
function diffHunks(a, b, maxD = 4000) {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length;
  let eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(lo, ea);
  const B = b.slice(lo, eb);
  const n = A.length;
  const m = B.length;
  if (!n && !m) return [];
  const max = n + m;
  const v = new Map([[1, 0]]);
  const trace = [];
  let found = false;
  for (let d = 0; d <= Math.min(max, maxD) && !found; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1))) ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  if (!found) return [[lo, ea, lo, eb]];
  // Backtrack to the list of matched pairs, then group the gaps into hunks.
  const matches = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && (vd.get(k - 1) ?? -1) < (vd.get(k + 1) ?? -1))) ? k + 1 : k - 1;
    const prevX = vd.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { matches.push([x - 1, y - 1]); x--; y--; }
    if (d > 0) { x = prevX; y = prevY; }
  }
  while (x > 0 && y > 0) { matches.push([x - 1, y - 1]); x--; y--; }
  matches.reverse();
  const hunks = [];
  let pa = 0;
  let pb = 0;
  for (const [i, j] of [...matches, [n, m]]) {
    if (i > pa || j > pb) hunks.push([lo + pa, lo + i, lo + pb, lo + j]);
    pa = i + 1;
    pb = j + 1;
  }
  return hunks;
}

/** Where two structures diverge, quoted from both sources (at most 6 places). */
function locateDivergences(gOrig, gRen, origCode, renCode) {
  let hunks = diffHunks(gOrig.diffKeys, gRen.diffKeys);
  // The same nodes in the same order, nested differently.
  if (!hunks.length) hunks = diffHunks(gOrig.shapeTokens, gRen.shapeTokens);
  return hunks.slice(0, 6).map(([a0, a1, b0, b1]) => {
    // A pure insertion or deletion is quoted with its neighbouring token for context.
    // An insertion point is reported after the preceding token (a leaf, so its line is exact).
    const point = (locs, i) => {
      const prev = locs[i - 1];
      return { line: prev ? prev[2] : (locs[i] || [0])[0], text: '(nothing here)' };
    };
    const o = a0 < a1 ? quote(origCode, gOrig.skeletonLocs, a0, a1) : point(gOrig.skeletonLocs, a0);
    const r = b0 < b1 ? quote(renCode, gRen.skeletonLocs, b0, b1) : point(gRen.skeletonLocs, b0);
    return {
      change: a0 === a1 ? 'added' : b0 === b1 ? 'removed' : 'changed',
      orig_line: o.line, orig: o.text, ren_line: r.line, ren: r.text,
      orig_context: lineOf(origCode, o.line), ren_context: lineOf(renCode, r.line),
    };
  }).concat(hunks.length > 6 ? [{ change: 'more', count: hunks.length - 6 }] : []);
}

function attachSnippets(unsat, origCode, renCode) {
  for (const u of unsat) {
    if (u.line && u.orig_snippet === undefined) u.orig_snippet = lineOf(origCode, u.line);
    if (u.ren_line && u.ren_snippet === undefined) u.ren_snippet = lineOf(renCode, u.ren_line);
  }
}

// Whether the text of any observed source region (a stringified function or class) differs. The
// two files are matched function by function, in source order.
function observedSourceChanged(origAst, renAst, origCode, renCode, regions) {
  if (regions.some(([, end]) => end === Infinity)) return true;
  const fns = (a) => { const out = []; traverse(a, { 'Function|Class'(p) { out.push(p.node); } }); return out; };
  const o = fns(origAst);
  const r = fns(renAst);
  if (o.length !== r.length) return true;
  const wanted = new Set(regions.map(([a, b]) => `${a}:${b}`));
  for (let i = 0; i < o.length; i++) {
    if (!wanted.has(`${o[i].start}:${o[i].end}`)) continue;
    if (origCode.slice(o[i].start, o[i].end) !== renCode.slice(r[i].start, r[i].end)) return true;
  }
  return false;
}

export function checkJsFormalEquivalence(origCode, renCode, { propRenames = {}, propSiteRenames = null, allowedGlobalBijection = null, allowedCssMap = null, ignoreImportSources = false, observableProgramBindings = false, bindingsOnly = false } = {}) {
  let origAst;
  let renAst;
  try {
    origAst = parseSafe(origCode);
  } catch (err) {
    return { ok: false, formally_equivalent: false, formal_score: 0, error: `orig_parse_error: ${err.message}`, unsat_clauses: [] };
  }
  try {
    renAst = parseSafe(renCode);
  } catch (err) {
    return {
      ok: true,
      formally_equivalent: false,
      formal_score: 0.0,
      alpha_conformance: 0.0,
      prop_conformance: 0.0,
      ast_isomorphic: false,
      error: `ren_parse_error: ${err.message}`,
      unsat_clauses: [{ kind: 'syntax_error', message: String(err.message).slice(0, 120) }],
      escape_warnings: [],
    };
  }

  // Directed `oldProp -> Set<newProp>` map for exact prop-key string literal correspondence (NEVER cross-swap!)
  const directedPropStrMap = new Map();
  for (const [k, v] of Object.entries(propRenames || {})) {
    const shortK = k.includes('.') ? k.split('.').pop() : k;
    if (shortK && typeof v === 'string' && v) {
      let s = directedPropStrMap.get(shortK);
      if (!s) { s = new Set(); directedPropStrMap.set(shortK, s); }
      s.add(v);
    }
  }

  let hazards;
  let gOrig;
  try {
    hazards = protectedRenameBindings(origAst);
    gOrig = extractDeBruijnGraph(origAst, { ignoreImportSources, observableProgramBindings, surfaceRenames: propSiteRenames });
  } catch (err) {
    return { ok: false, formally_equivalent: false, formal_score: 0, error: `orig_scope_error: ${err.message}`, unsat_clauses: [] };
  }
  let gRen;
  let sourceTextChanged = false;
  try {
    gRen = extractDeBruijnGraph(renAst, { ignoreImportSources, hazards: false });
    sourceTextChanged = origCode !== renCode && hazards.sourceSensitive && observedSourceChanged(origAst, renAst, origCode, renCode, hazards.sourceRegions);
  } catch (err) {
    return {
      ok: true,
      formally_equivalent: false,
      formal_score: 0.0,
      alpha_conformance: 0.0,
      prop_conformance: 0.0,
      ast_isomorphic: false,
      error: `ren_scope_error: ${err.message}`,
      unsat_clauses: [{ kind: 'syntax_error', message: String(err.message).slice(0, 120) }],
      escape_warnings: [],
    };
  }
  const unsat = [];
  if (sourceTextChanged) unsat.push({ kind: "observed_source_text_changed" });
  // No binding may take a name that code compiled from strings uses: the code would resolve to it.
  if (hazards.compiledNames?.size) {
    const declared = (a) => { const out = new Set(); traverse(a, { Scopable(p) { for (const n of Object.keys(p.scope.bindings)) out.add(n); } }); return out; };
    const before = declared(origAst);
    for (const n of declared(renAst)) if (hazards.compiledNames.has(n) && !before.has(n)) unsat.push({ kind: 'compiled_code_name_capture', name: n });
  }

  // Theorem 1: AST Skeleton & Directed String/Template Literal Isomorphism
  let astIsomorphic = (
    gOrig.skeletonHash === gRen.skeletonHash &&
    gOrig.edges.length === gRen.edges.length &&
    gOrig.stringLiterals.length === gRen.stringLiterals.length
  );
  if (!astIsomorphic) {
    unsat.push({
      kind: 'ast_structure_mismatch',
      orig_edges: gOrig.edges.length,
      ren_edges: gRen.edges.length,
      orig_scopes: gOrig.scopeCount,
      ren_scopes: gRen.scopeCount,
      divergences: locateDivergences(gOrig, gRen, origCode, renCode),
    });
  } else {
    for (let i = 0; i < gOrig.stringLiterals.length; i++) {
      const oLit = gOrig.stringLiterals[i];
      const rLit = gRen.stringLiterals[i];
      if (oLit.value === rLit.value) continue;
      let allowed = false;
      if (propSiteRenames && oLit.kind === 'string') {
        allowed = propSiteRenames.get(oLit.start) === rLit.value;
      } else if (oLit.kind === 'string' && oLit.context === 'prop_key') {
        const targets = directedPropStrMap.get(oLit.value);
        if (targets && targets.has(rLit.value)) allowed = true;
      } else if (allowedCssMap && oLit.context === 'css') {
        allowed = isAuthorizedCssStringRewrite(oLit.value, rLit.value, allowedCssMap);
      }
      if (!allowed) {
        astIsomorphic = false;
        if (unsat.length < 40) {
          unsat.push({
            kind: 'string_literal_mismatch',
            context: oLit.context,
            line: oLit.line,
            orig_value: oLit.value.slice(0, 80),
            ren_value: rLit.value.slice(0, 80),
          });
        }
      }
    }
  }

  if (astIsomorphic) {
    for (const c of changedDeclarationKinds(origAst, renAst)) {
      astIsomorphic = false;
      unsat.push({ kind: 'declaration_kind_changed', orig_name: c.name, orig_kind: c.from, ren_kind: c.to, line: c.line, ren_line: c.ren_line });
    }
  }

  // Import Target & Specifier Preservation
  if (!ignoreImportSources && JSON.stringify(gOrig.importSurface) !== JSON.stringify(gRen.importSurface)) {
    unsat.push({
      kind: 'import_target_changed',
      orig_imports: gOrig.importSurface,
      ren_imports: gRen.importSurface,
    });
  }

  // Export Surface Preservation
  if (JSON.stringify(gOrig.exportedNames) !== JSON.stringify(gRen.exportedNames)
      || (astIsomorphic && JSON.stringify(gOrig.exportBindings) !== JSON.stringify(gRen.exportBindings))) {
    unsat.push({
      kind: 'export_surface_changed',
      orig_exports: gOrig.exportedNames,
      ren_exports: gRen.exportedNames,
    });
  }

  // Theorem 2A: Declarations inside direct-eval / with-tainted scopes MUST NOT be renamed!
  for (const decl of gOrig.unsafeDecls || []) {
    const renName = gRen.coordToName?.get(decl.coord);
    if (renName !== undefined && renName !== decl.name && unsat.length < 40) {
      unsat.push({
        kind: decl.hazard_kind,
        line: decl.line,
        orig_name: decl.name,
        ren_name: renName,
        coord: decl.coord,
      });
    }
  }

  // A pair the rename created: `var a; { function b() {} }` with `a` renamed to `b`.
  for (const decl of gRen.unsafeDecls || []) {
    if (decl.hazard_kind !== 'sloppy_block_function_rename') continue;
    const origName = gOrig.coordToName?.get(decl.coord);
    if (origName !== undefined && origName !== decl.name && unsat.length < 40) {
      unsat.push({ kind: decl.hazard_kind, line: decl.line, orig_name: origName, ren_name: decl.name, coord: decl.coord });
    }
  }

  // Theorem 2B: Exact De Bruijn Alpha-Equivalence over EVERY identifier reference/assignment/for-in/for-of!
  const nEdges = Math.min(gOrig.edges.length, gRen.edges.length);
  let preservedEdges = 0;
  for (let i = 0; i < nEdges; i++) {
    const oe = gOrig.edges[i];
    const re = gRen.edges[i];
    let match = false;
    if (oe.inUnsafeScope && oe.name !== re.name) {
      if (unsat.length < 40) {
        unsat.push({ kind: 'unsafe_eval_or_with_rename', line: oe.line, orig_name: oe.name, ren_name: re.name });
      }
    } else if (oe.edge === re.edge) {
      match = true;
    } else if (
      allowedGlobalBijection &&
      oe.edge.startsWith('free:') &&
      re.edge.startsWith('free:') &&
      allowedGlobalBijection[oe.name] === re.name
    ) {
      match = true;
    } else {
      const kind = oe.edge.startsWith('free:') && re.edge.startsWith('bound:')
        ? 'free_global_captured'
        : oe.edge.startsWith('bound:') && re.edge.startsWith('free:')
          ? 'bound_escaped_to_free'
          : 'alpha_binder_capture';
      if (unsat.length < 40) {
        unsat.push({
          kind,
          line: oe.line,
          orig_name: oe.name,
          ren_name: re.name,
          expected_edge: oe.edge,
          actual_edge: re.edge,
          ren_line: re.line,
        });
      }
    }
    if (match) preservedEdges++;
  }

  // Declarations and assignment targets: `var a = 1, b; var a = 2` is not `var a = 1, b; var b = 2`,
  // though every reference may still line up.
  if (astIsomorphic && !unsat.length) {
    const i = gOrig.declEdges.findIndex((o, k) => {
      const r = gRen.declEdges[k];
      return o.edge !== r?.edge && !(allowedGlobalBijection && o.edge.startsWith('free:') && r?.edge.startsWith('free:')
        && allowedGlobalBijection[o.name] === r.name);
    });
    if (i >= 0) {
      const o = gOrig.declEdges[i];
      const r = gRen.declEdges[i];
      unsat.push({ kind: 'alpha_binder_capture', line: o.line, orig_name: o.name, ren_name: r?.name, expected_edge: o.edge, actual_edge: r?.edge, ren_line: r?.line });
    }
  }

  const totalEdges = Math.max(gOrig.edges.length, gRen.edges.length);
  const alphaConformance = totalEdges === 0 ? 1.0 : preservedEdges / totalEdges;

  // Theorem 3: Property Bijection & Escape Analysis
  // `bindingsOnly`: the caller only renamed bindings (property keys untouched by construction).
  const propRes = bindingsOnly ? { unsat_clauses: [], escape_warnings: [], prop_conformance: 1 }
    : checkPropertyConformance(origAst, renAst, origCode, renCode, propRenames, propSiteRenames);
  for (const u of propRes.unsat_clauses) {
    if (unsat.length < 50) unsat.push(u);
  }

  const hasStructOrExportErr = unsat.some((u) => (
    u.kind === 'ast_structure_mismatch' ||
    u.kind === 'string_literal_mismatch' ||
    u.kind === 'export_surface_changed' ||
    u.kind === 'import_target_changed'
  ));
  const formallyEquiv = astIsomorphic && unsat.length === 0;
  attachSnippets(unsat, origCode, renCode);
  const rawScore = (hasStructOrExportErr ? 0.5 : 1.0) * (0.65 * alphaConformance + 0.35 * propRes.prop_conformance);
  const formalScore = formallyEquiv ? rawScore : Math.min(rawScore, 0.95);

  return {
    ok: true,
    verification_scope: 'static_rename_checks',
    assumptions: ['No unmodeled name or source reflection through external code or dynamic aliases', 'Inputs and outputs use the statically analyzed module boundary'],
    formally_equivalent: formallyEquiv,
    formal_score: Number(formalScore.toFixed(4)),
    alpha_conformance: Number(alphaConformance.toFixed(4)),
    prop_conformance: propRes.prop_conformance,
    ast_isomorphic: astIsomorphic,
    total_edges: totalEdges,
    preserved_edges: preservedEdges,
    unsat_clauses: unsat,
    escape_warnings: propRes.escape_warnings,
  };
}

function extractPageScriptsAndStyles(html) {
  const scripts = [];
  const markup = String(html || '');
  for (const { attrs, body } of scanElements(markup, 'script')) {
    const isExt = /\bsrc\s*=/i.test(attrs);
    const typeM = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const isJs = !typeM || ['text/javascript', 'application/javascript', 'module'].includes(typeM[1].toLowerCase());
    if (!isExt && isJs && body.trim()) scripts.push(body);
  }
  const strippedScripts = replaceElements(markup, 'script');
  const styles = [...scanElements(strippedScripts, 'style')].map((el) => el.body);
  const htmlMarkup = replaceElements(strippedScripts, 'style');
  return { scripts, styles, htmlMarkup };
}

/**
 * W3C Selectors Level 4 CSS-Tree AST Extractor: computes exact per-rule selector specificity `(id, class/attr/pseudo, type)`
 * (`:where(...)` = [0,0,0]; `:is()/:not()/:has(...)` = max specificity of arguments without +1 pseudo-class!),
 * collects all selector class, ID, custom property tokens across CSS + Shadow `<style>`, AND surfaces parse errors!
 */
function analyzeCssAstWithCsstree(cssChunks) {
  const ruleSpecs = []; // [{ specificity: [a,b,c], classes: [...], ids: [...] }]
  const allClasses = new Set();
  const allIds = new Set();
  const allVars = new Set();
  const parseErrors = []; // { chunk_idx, message, fatal }

  const maxSpec = (s1, s2) => {
    for (let i = 0; i < 3; i++) {
      if (s1[i] !== s2[i]) return s1[i] > s2[i] ? s1 : s2;
    }
    return s1;
  };
  const addSpec = (s1, s2) => [s1[0] + s2[0], s1[1] + s2[1], s1[2] + s2[2]];

  const collectTokens = (node, cls, ids) => {
    csstree.walk(node, (n) => {
      if (n.type === 'IdSelector') { ids.push(n.name); allIds.add(n.name); }
      else if (n.type === 'ClassSelector') { cls.push(n.name); allClasses.add(n.name); }
    });
  };

  const specOfSelectorList = (selListNode, cls, ids) => {
    let best = [0, 0, 0];
    if (!selListNode || !selListNode.children) return best;
    selListNode.children.forEach((subSel) => {
      if (subSel.type === 'Selector') {
        best = maxSpec(best, specOfSelector(subSel, cls, ids));
      }
    });
    return best;
  };

  const specOfSelector = (selNode, cls, ids) => {
    let spec = [0, 0, 0];
    if (!selNode || !selNode.children) return spec;
    selNode.children.forEach((n) => {
      if (n.type === 'IdSelector') {
        spec[0]++; ids.push(n.name); allIds.add(n.name);
      } else if (n.type === 'ClassSelector') {
        spec[1]++; cls.push(n.name); allClasses.add(n.name);
      } else if (n.type === 'AttributeSelector') {
        spec[1]++;
      } else if (n.type === 'TypeSelector') {
        if (n.name !== '*' && !String(n.name || '').endsWith('|*')) spec[2]++;
      } else if (n.type === 'PseudoElementSelector') {
        spec[2]++;
      } else if (n.type === 'PseudoClassSelector') {
        const pname = String(n.name || '').toLowerCase();
        if (pname === 'where') {
          // W3C Selectors Level 4: :where(...) ALWAYS has 0 specificity, still collect tokens for conservation
          if (n.children) collectTokens(n, cls, ids);
        } else if (pname === 'is' || pname === 'not' || pname === 'has' || pname === 'matches' || pname === '-webkit-any' || pname === '-moz-any') {
          // W3C Selectors Level 4: max specificity of argument list, NO +1 pseudo-class!
          let best = [0, 0, 0];
          if (n.children) {
            n.children.forEach((arg) => {
              if (arg.type === 'SelectorList') {
                best = maxSpec(best, specOfSelectorList(arg, cls, ids));
              } else if (arg.type === 'Selector') {
                best = maxSpec(best, specOfSelector(arg, cls, ids));
              } else {
                collectTokens(arg, cls, ids);
              }
            });
          }
          spec = addSpec(spec, best);
        } else {
          // Standard pseudo-class (+1 b); if `:nth-child(An+B of S)`, also add max specificity of S
          spec[1]++;
          if (n.children) {
            let best = [0, 0, 0];
            n.children.forEach((arg) => {
              if (arg.type === 'SelectorList') {
                best = maxSpec(best, specOfSelectorList(arg, cls, ids));
              } else if (arg.type === 'Nth' && arg.selector && arg.selector.type === 'SelectorList') {
                best = maxSpec(best, specOfSelectorList(arg.selector, cls, ids));
              }
            });
            spec = addSpec(spec, best);
          }
        }
      }
    });
    return spec;
  };

  const computeSelectorSpec = (selNode) => {
    const cls = [];
    const ids = [];
    const specificity = specOfSelector(selNode, cls, ids);
    return { specificity, classes: cls, ids };
  };

  for (let cIdx = 0; cIdx < cssChunks.length; cIdx++) {
    const rawCss = cssChunks[cIdx];
    if (!rawCss || !rawCss.trim()) continue;
    try {
      const ast = csstree.parse(rawCss, {
        parseRulePrelude: true,
        parseValue: false,
        onParseError(err) {
          parseErrors.push({ chunk_idx: cIdx, message: String(err?.message || err).slice(0, 140), fatal: false });
        },
      });
      csstree.walk(ast, (node) => {
        if (node.type === 'Rule' && node.prelude && node.prelude.type === 'SelectorList' && node.prelude.children) {
          node.prelude.children.forEach((s) => {
            if (s.type === 'Selector') ruleSpecs.push(computeSelectorSpec(s));
          });
        } else if (node.type === 'Declaration' && String(node.property || '').startsWith('--')) {
          allVars.add(node.property);
        }
      });
    } catch (err) {
      parseErrors.push({ chunk_idx: cIdx, message: String(err?.message || err).slice(0, 140), fatal: true });
    }
  }
  return { ruleSpecs, allClasses, allIds, allVars, parseErrors };
}

function extractEmbeddedShadowStyles(scripts) {
  const out = [];
  for (const sc of scripts || []) {
    for (const m of String(sc || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      if (m[1]) out.push(m[1]);
    }
  }
  return out;
}

/**
 * Theorem 1 + 2 + 3 + 4 (W3C css-tree): Full-Page Static Formal Equivalence Verification!
 */
export function checkPageFormalEquivalence(origHtml, renHtml, manifest = {}) {
  const origParts = extractPageScriptsAndStyles(origHtml);
  const renParts = extractPageScriptsAndStyles(renHtml);
  const unsat = [];
  const escapeWarnings = [];

  // Check every inline script block formally!
  const nScripts = Math.min(origParts.scripts.length, renParts.scripts.length);
  if (origParts.scripts.length !== renParts.scripts.length) {
    unsat.push({ kind: 'script_count_mismatch', orig: origParts.scripts.length, ren: renParts.scripts.length });
  }
  const alphaScores = [];
  const propScores = [];
  for (let i = 0; i < nScripts; i++) {
    const r = checkJsFormalEquivalence(origParts.scripts[i], renParts.scripts[i], {
      propRenames: manifest.prop_renames || {},
      allowedCssMap: manifest,
    });
    alphaScores.push(r.alpha_conformance ?? 0);
    propScores.push(r.prop_conformance ?? 0);
    for (const u of r.unsat_clauses || []) unsat.push({ script_idx: i, ...u });
    for (const w of r.escape_warnings || []) escapeWarnings.push({ script_idx: i, ...w });
  }

  // Theorem 4 (W3C `css-tree` AST): Specificity invariance + Cross-Boundary Selector Conservation!
  const origCssAst = analyzeCssAstWithCsstree([...origParts.styles, ...extractEmbeddedShadowStyles(origParts.scripts)]);
  const renCssAst = analyzeCssAstWithCsstree([...renParts.styles, ...extractEmbeddedShadowStyles(renParts.scripts)]);

  let cssChecks = 0;
  let cssPassed = 0;

  // 4.0: Surface CSS parse failures as real `unsat_clauses` instead of swallowing!
  const origErrSigs = new Set((origCssAst.parseErrors || []).map((e) => `${e.chunk_idx}:${e.message}`));
  for (const err of renCssAst.parseErrors || []) {
    const sig = `${err.chunk_idx}:${err.message}`;
    if (err.fatal || !origErrSigs.has(sig)) {
      cssChecks++;
      unsat.push({ kind: 'css_parse_error', chunk_idx: err.chunk_idx, message: err.message });
    }
  }
  for (const err of origCssAst.parseErrors || []) {
    if (err.fatal) {
      cssChecks++;
      unsat.push({ kind: 'css_parse_error', chunk_idx: err.chunk_idx, message: `orig: ${err.message}` });
    }
  }

  // 4A: W3C Selector Specificity Invariance across EVERY parsed CSS rule (including `:is()/:where()/:not()/:has()`, `@media`, `@layer`!)
  if (origCssAst.ruleSpecs.length > 0) {
    const nRules = Math.min(origCssAst.ruleSpecs.length, renCssAst.ruleSpecs.length);
    if (origCssAst.ruleSpecs.length !== renCssAst.ruleSpecs.length) {
      cssChecks++;
      unsat.push({ kind: 'css_rule_count_changed', orig_rules: origCssAst.ruleSpecs.length, ren_rules: renCssAst.ruleSpecs.length });
    }
    for (let ri = 0; ri < nRules; ri++) {
      cssChecks++;
      const sO = origCssAst.ruleSpecs[ri].specificity;
      const sR = renCssAst.ruleSpecs[ri].specificity;
      if (sO[0] === sR[0] && sO[1] === sR[1] && sO[2] === sR[2]) {
        cssPassed++;
      } else {
        unsat.push({ kind: 'css_specificity_changed', rule_idx: ri, orig_spec: sO, ren_spec: sR });
      }
    }
  }

  // 4B: Class, ID, Var, & Dynamic Prefix Conservation across W3C CSS AST + HTML + JS
  const clsMap = manifest.classes || {};
  const pfxMap = manifest.css_prefixes || {};
  const fullRenPage = String(renHtml || '');

  for (const [oldCls, newCls] of Object.entries(clsMap)) {
    if (!oldCls || !newCls || oldCls === newCls) continue;
    if (origCssAst.allClasses.has(oldCls)) {
      cssChecks++;
      const hasNewRule = renCssAst.allClasses.has(newCls);
      const leakedOldRule = renCssAst.allClasses.has(oldCls);
      if (hasNewRule && !leakedOldRule) {
        cssPassed++;
      } else {
        unsat.push({ kind: 'css_selector_not_conserved', old_class: oldCls, new_class: newCls, has_new_rule: hasNewRule, leaked_old_rule: leakedOldRule });
      }
    }
  }
  for (const [oldPfx, newPfx] of Object.entries(pfxMap)) {
    if (!oldPfx || !newPfx || oldPfx === newPfx) continue;
    cssChecks++;
    const hasNew = [...renCssAst.allClasses].some((c) => c.startsWith(newPfx)) || fullRenPage.includes(newPfx);
    const leakedOld = [...renCssAst.allClasses].some((c) => c.startsWith(oldPfx)) || fullRenPage.includes(`"${oldPfx}`) || fullRenPage.includes(`'${oldPfx}`);
    if (hasNew && !leakedOld) {
      cssPassed++;
    } else {
      unsat.push({ kind: 'css_prefix_not_conserved', old_prefix: oldPfx, new_prefix: newPfx, has_new: hasNew, leaked_old: leakedOld });
    }
  }

  const alphaConf = alphaScores.length ? alphaScores.reduce((a, b) => a + b, 0) / alphaScores.length : 1.0;
  const propConf = propScores.length ? propScores.reduce((a, b) => a + b, 0) / propScores.length : 1.0;
  const cssConf = cssChecks === 0 ? 1.0 : cssPassed / cssChecks;
  const rawPageScore = 0.50 * alphaConf + 0.25 * propConf + 0.25 * cssConf;
  const formalScore = unsat.length === 0 ? rawPageScore : Math.min(rawPageScore, 0.95);

  return {
    ok: true,
    formally_equivalent: unsat.length === 0,
    formal_score: Number(formalScore.toFixed(4)),
    alpha_conformance: Number(alphaConf.toFixed(4)),
    prop_conformance: Number(propConf.toFixed(4)),
    css_conformance: Number(cssConf.toFixed(4)),
    css_rules_verified: origCssAst.ruleSpecs.length,
    unsat_clauses: unsat.slice(0, 40),
    escape_warnings: escapeWarnings.slice(0, 20),
  };
}

/**
 * Theorem 5: Cross-Chunk Multi-File Formal Equivalence Prover!
 * Verifies per-chunk De Bruijn alpha-equivalence + property bijection + global cross-chunk
 * invariants (zero top-level `s0` collisions across flat bundles, exact cross-chunk free-global
 * resolution, AND exact ESM `import { x } from "./dep"` -> `export` link resolution!).
 */
export function checkMultiChunkFormalEquivalence(modules = [], { bundler = 'rollup_vite_dag' } = {}) {
  const unsat = [];
  const modScores = [];
  const isFlat = bundler === 'rollup_vite_dag';

  const rootDeclsByMod = new Map();
  const globalRootOwners = new Map(); // declName -> modId
  const exportsByPath = new Map(); // normalized path -> Set<exportedName>
  const importsToVerify = []; // { modId, source, importedName }

  for (const m of modules || []) {
    const mid = String(m.id || m.virtualPath || '');
    const r = checkJsFormalEquivalence(m.orig_code || '', m.ren_code || '', {
      propRenames: m.prop_renames || {},
      allowedGlobalBijection: m.cross_chunk_global_renames || null,
    });
    modScores.push(r.formal_score ?? 0);
    for (const u of r.unsat_clauses || []) unsat.push({ module: mid, ...u });

    try {
      const renAst = parseSafe(m.ren_code || '');
      const rootDecls = new Set();
      const expSet = new Set();
      for (const st of renAst.program.body || []) {
        if ((t.isFunctionDeclaration(st) || t.isClassDeclaration(st)) && st.id?.name) rootDecls.add(st.id.name);
        else if (t.isVariableDeclaration(st)) {
          for (const d of st.declarations) if (t.isIdentifier(d.id)) rootDecls.add(d.id.name);
        } else if (t.isExportNamedDeclaration(st)) {
          for (const sp of st.specifiers || []) {
            expSet.add(t.isIdentifier(sp.exported) ? sp.exported.name : sp.exported.value);
          }
          if (st.declaration) {
            if ((t.isFunctionDeclaration(st.declaration) || t.isClassDeclaration(st.declaration)) && st.declaration.id?.name) {
              expSet.add(st.declaration.id.name);
            } else if (t.isVariableDeclaration(st.declaration)) {
              for (const d of st.declaration.declarations) if (t.isIdentifier(d.id)) expSet.add(d.id.name);
            }
          }
        } else if (t.isExportDefaultDeclaration(st)) {
          expSet.add('default');
        } else if (t.isImportDeclaration(st) && st.source?.value?.startsWith('.')) {
          for (const sp of st.specifiers || []) {
            if (t.isImportSpecifier(sp)) {
              importsToVerify.push({ module: mid, source: st.source.value, imported: t.isIdentifier(sp.imported) ? sp.imported.name : sp.imported.value });
            } else if (t.isImportDefaultSpecifier(sp)) {
              importsToVerify.push({ module: mid, source: st.source.value, imported: 'default' });
            }
          }
        }
      }
      rootDeclsByMod.set(mid, rootDecls);
      const vpKey = String(m.virtualPath || mid).replace(/^\.\//, '');
      exportsByPath.set(vpKey, expSet);
      exportsByPath.set(vpKey.split('/').pop(), expSet);

      if (isFlat) {
        for (const d of rootDecls) {
          if (globalRootOwners.has(d)) {
            unsat.push({
              kind: 'cross_chunk_root_collision',
              name: d,
              modules: [globalRootOwners.get(d), mid],
            });
          } else {
            globalRootOwners.set(d, mid);
          }
        }
      }
    } catch {}
  }

  // Verify ESM import -> export links across chunks (missing relative targets MUST FAIL!)
  let esmChecks = 0;
  let esmOk = 0;
  for (const imp of importsToVerify) {
    const base = imp.source.split('/').pop();
    const normSrc = imp.source.replace(/^\.\//, '');
    const targetExp = exportsByPath.get(normSrc) || exportsByPath.get(`${normSrc}.js`) || exportsByPath.get(base) || exportsByPath.get(`${base}.js`);
    esmChecks++;
    if (!targetExp) {
      unsat.push({ kind: 'cross_chunk_missing_import_target', module: imp.module, source: imp.source, imported: imp.imported });
    } else if (targetExp.has(imp.imported)) {
      esmOk++;
    } else {
      unsat.push({ kind: 'cross_chunk_broken_import', module: imp.module, source: imp.source, missing_export: imp.imported });
    }
  }

  const meanMod = modScores.length ? modScores.reduce((a, b) => a + b, 0) / modScores.length : 1.0;
  const esmScore = esmChecks === 0 ? 1.0 : esmOk / esmChecks;
  const flatPenalty = unsat.some((u) => u.kind === 'cross_chunk_root_collision') ? 0.25 : 0.0;
  const score = Math.max(0, 0.80 * meanMod + 0.20 * esmScore - flatPenalty);

  return {
    ok: true,
    formally_equivalent: unsat.length === 0,
    formal_score: Number(score.toFixed(4)),
    modules_checked: (modules || []).length,
    esm_links_verified: esmOk,
    esm_links_total: esmChecks,
    unsat_clauses: unsat.slice(0, 40),
  };
}

if (typeof process !== 'undefined' && process.argv?.[1] && process.argv[1].endsWith('formal_equivalence_checker.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  const res = req.mode === 'page'
    ? checkPageFormalEquivalence(req.orig_html || '', req.ren_html || '', req.manifest || {})
    : checkJsFormalEquivalence(req.orig_code || '', req.ren_code || '', {
        propRenames: req.prop_renames || {},
        allowedGlobalBijection: req.allowed_global_bijection || null,
      });
  process.stdout.write(JSON.stringify(res));
}
