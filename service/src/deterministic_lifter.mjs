/**
 * Layer 1 — Deterministic Compiler-Inverse AST Lifter (canonical home: service/src/).
 *
 * Pure, semantics-preserving AST transforms that invert mechanical compiler/obfuscator patterns
 * BEFORE the LLM runs (0 model tokens, 0 reward-hacking surface):
 *   1. `simplifyAst`: constant folding (`numbersToExpressions`), `!0`/`!1`/`void 0`, opaque
 *      predicates (`1 === 1`, constant `if`/`?:`), and unreachable post-return dead statements.
 *   2. `normalizeControlFlow`: splits statement-level comma sequences (`a(), b()` / `return a(), b`),
 *      lifts statement-level short-circuit guards (`c && f()` -> `if (c) { f(); }`) and nested
 *      ternary statements/returns into explicit `if`/`else` blocks.
 *   3. `liftJsxCalls`: deterministically reconstructs JSX syntax (`<Tag ...>`) from automatic
 *      (`jsx`/`jsxs`/`jsxDEV`) and classic (`createElement`) runtime calls, AUTOMATICALLY aliasing
 *      minified lowercase component bindings (`const Fve = fve; <Fve ... />`) so JSX tags never
 *      compile as HTML intrinsic string literals.
 *
 * Callers in `research/` and `service/` should gate outputs with selection-pool equivalence checks
 * whenever executable probes are available, falling back cleanly on any mismatch.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import generateModule from '@babel/generator';

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;

const WRAPS = [
  code => ({wrapped: code, kind: 0}),
  code => ({wrapped: `var ${code};`, kind: 1}),
  code => ({wrapped: `var __sm_lift = (${code});`, kind: 2}),
];

function parseUnit(code, {jsx = true} = {}) {
  const plugins = jsx ? ['jsx', 'typescript'] : ['typescript'];
  for (const make of WRAPS) {
    const {wrapped, kind} = make(code);
    try {
      const ast = parse(wrapped, {sourceType: 'script', allowReturnOutsideFunction: true, plugins});
      return {ast, kind, wrapped};
    } catch {}
  }
  return null;
}

function unwrapUnit(ast, kind, {jsx = true} = {}) {
  const rendered = generate(ast, {comments: false}).code;
  const plugins = jsx ? ['jsx', 'typescript'] : ['typescript'];
  let outAst;
  try {
    outAst = parse(rendered, {sourceType: 'script', allowReturnOutsideFunction: true, plugins});
  } catch {
    return null;
  }
  const stmt = outAst.program.body[0];
  if (!stmt) return null;
  if (kind === 0) {
    let text = rendered.slice(stmt.start, stmt.end);
    if (stmt.type === 'ExpressionStatement') text = text.replace(/;\s*$/, '');
    return text;
  }
  if (stmt.type === 'VariableDeclaration' && stmt.declarations.length === 1) {
    const decl = stmt.declarations[0];
    return kind === 1 ? rendered.slice(decl.start, decl.end) : rendered.slice(decl.init.start, decl.init.end);
  }
  return null;
}

function normalizedSignature(code, kind) {
  const wrapped = WRAPS[kind](code).wrapped;
  try {
    const ast = parse(wrapped, {sourceType: 'script', allowReturnOutsideFunction: true, plugins: ['jsx', 'typescript']});
    return generate(ast, {compact: true, comments: false}).code;
  } catch {
    return null;
  }
}

function literalOf(value) {
  if (value === undefined) return t.identifier('undefined');
  if (value === null) return t.nullLiteral();
  if (typeof value === 'boolean') return t.booleanLiteral(value);
  if (typeof value === 'string') return t.stringLiteral(value);
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 0 ? t.unaryExpression('-', t.numericLiteral(-value)) : t.numericLiteral(value);
  }
  return null;
}

/** 1. Constant folding, `!0`/`!1`/`void 0`, opaque predicates, and post-return dead-code pruning. */
export function simplifyAst(code) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, edits: 0};
  const {ast, kind} = parsed;
  let edits = 0;
  for (let pass = 0; pass < 4; pass++) {
    let changed = 0;
    traverse(ast, {
      UnaryExpression: {
        exit(p) {
          const {operator, argument} = p.node;
          if (operator === 'void' && argument.type === 'NumericLiteral' && argument.value === 0) {
            p.replaceWith(t.identifier('undefined'));
            changed++;
            return;
          }
          const ev = p.evaluate();
          if (ev.confident && (typeof ev.value === 'boolean' || (typeof ev.value === 'number' && Number.isFinite(ev.value)))) {
            if (operator === '-' && argument.type === 'NumericLiteral' && argument.value >= 0) return;
            const node = literalOf(ev.value);
            if (node) { p.replaceWith(node); changed++; }
          }
        },
      },
      BinaryExpression: {
        exit(p) {
          const ev = p.evaluate();
          if (!ev.confident) return;
          if (typeof ev.value === 'boolean' || typeof ev.value === 'string' || (typeof ev.value === 'number' && Number.isFinite(ev.value))) {
            const node = literalOf(ev.value);
            if (node) { p.replaceWith(node); changed++; }
          }
        },
      },
      ConditionalExpression: {
        exit(p) {
          const ev = p.get('test').evaluate();
          if (!ev.confident) return;
          p.replaceWith(ev.value ? p.node.consequent : p.node.alternate);
          changed++;
        },
      },
      IfStatement: {
        exit(p) {
          const ev = p.get('test').evaluate();
          if (!ev.confident) return;
          if (ev.value) {
            if (p.node.consequent.type === 'BlockStatement' && p.parentPath.isBlockStatement()) p.replaceWithMultiple(p.node.consequent.body);
            else p.replaceWith(p.node.consequent);
            changed++;
          } else if (p.node.alternate) {
            if (p.node.alternate.type === 'BlockStatement' && p.parentPath.isBlockStatement()) p.replaceWithMultiple(p.node.alternate.body);
            else p.replaceWith(p.node.alternate);
            changed++;
          } else {
            p.remove();
            changed++;
          }
        },
      },
      BlockStatement: {
        exit(p) {
          const body = p.node.body;
          const idx = body.findIndex(s => s.type === 'ReturnStatement' || s.type === 'ThrowStatement');
          if (idx >= 0 && idx < body.length - 1) {
            const tail = body.slice(idx + 1);
            if (tail.every(s => s.type !== 'FunctionDeclaration' && s.type !== 'VariableDeclaration')) {
              p.node.body = body.slice(0, idx + 1);
              changed++;
            }
          }
        },
      },
    });
    traverse.cache?.clear?.();
    edits += changed;
    if (!changed) break;
  }
  if (!edits) return {ok: true, code, changed: false, edits: 0};
  const next = unwrapUnit(ast, kind);
  if (!next) return {ok: false, reason: 'simplify_output_unparseable', code, changed: false, edits};
  return {ok: true, code: next, changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind), edits};
}

/** 2. Safe statement-level control-flow normalization (comma splits, guard `if`, ternary-to-if). */
export function normalizeControlFlow(code) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, edits: 0};
  const {ast, kind} = parsed;
  let edits = 0;

  const isInBlock = p => p.parentPath && (p.parentPath.isBlockStatement() || p.parentPath.isProgram());
  const hasNestedTernary = node =>
    node.type === 'ConditionalExpression' &&
    (node.consequent.type === 'ConditionalExpression' || node.alternate.type === 'ConditionalExpression');

  for (let pass = 0; pass < 3; pass++) {
    let changed = 0;
    traverse(ast, {
      ExpressionStatement: {
        exit(p) {
          if (!isInBlock(p)) return;
          const expr = p.node.expression;
          if (expr.type === 'SequenceExpression' && expr.expressions.length > 1) {
            p.replaceWithMultiple(expr.expressions.map(e => t.expressionStatement(e)));
            changed++;
            return;
          }
          if (expr.type === 'LogicalExpression' && (expr.operator === '&&' || expr.operator === '||')) {
            const test = expr.operator === '&&' ? expr.left : t.unaryExpression('!', expr.left);
            p.replaceWith(t.ifStatement(test, t.blockStatement([t.expressionStatement(expr.right)])));
            changed++;
            return;
          }
          if (expr.type === 'ConditionalExpression') {
            p.replaceWith(t.ifStatement(
              expr.test,
              t.blockStatement([t.expressionStatement(expr.consequent)]),
              t.blockStatement([t.expressionStatement(expr.alternate)]),
            ));
            changed++;
          }
        },
      },
      ReturnStatement: {
        exit(p) {
          if (!isInBlock(p) || !p.node.argument) return;
          const arg = p.node.argument;
          if (arg.type === 'SequenceExpression' && arg.expressions.length > 1) {
            const init = arg.expressions.slice(0, -1).map(e => t.expressionStatement(e));
            const ret = t.returnStatement(arg.expressions[arg.expressions.length - 1]);
            p.replaceWithMultiple([...init, ret]);
            changed++;
            return;
          }
          if (hasNestedTernary(arg)) {
            p.replaceWithMultiple([
              t.ifStatement(arg.test, t.blockStatement([t.returnStatement(arg.consequent)])),
              t.returnStatement(arg.alternate),
            ]);
            changed++;
          }
        },
      },
      IfStatement: {
        exit(p) {
          if (p.node.consequent.type !== 'BlockStatement') {
            p.node.consequent = t.blockStatement([p.node.consequent]);
            changed++;
          }
          if (p.node.alternate && p.node.alternate.type !== 'BlockStatement' && p.node.alternate.type !== 'IfStatement') {
            p.node.alternate = t.blockStatement([p.node.alternate]);
            changed++;
          }
        },
      },
    });
    traverse.cache?.clear?.();
    edits += changed;
    if (!changed) break;
  }
  if (!edits) return {ok: true, code, changed: false, edits: 0};
  const next = unwrapUnit(ast, kind);
  if (!next) return {ok: false, reason: 'normalize_output_unparseable', code, changed: false, edits};
  return {ok: true, code: next, changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind), edits};
}

function calleeString(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) {
    const left = calleeString(node.object);
    if (left && node.property.type === 'Identifier') return `${left}.${node.property.name}`;
  }
  return null;
}

const DEFAULT_AUTO_RE = /(?:^|\.)(?:_?jsxs?|jsxDEV)$/;
const DEFAULT_CLASSIC_RE = /(?:^|\.)createElement$/;
const VALID_ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_:-]*$/;
const VALID_TAG_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * 3. Deterministic JSX Lifter (`jsx`/`jsxs`/`jsxDEV`/`createElement` -> `<Tag ...>` / `<>...</>`).
 *
 * Automatically creates a capitalized local alias (`const Fve = fve;`) at the top of the enclosing
 * function whenever a component tag is a lowercase identifier, preventing JSX from compiling it as
 * an HTML intrinsic string literal.
 */
export function liftJsxCalls(code, {jsxRuntime = null, jsxCallees = null, fragmentNames = null} = {}) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, lifted: 0, aliases: {}};
  const {ast, kind} = parsed;

  const autoSet = new Set();
  const classicSet = new Set();
  const fragSet = new Set(['Fragment', 'React.Fragment']);
  if (jsxRuntime?.status === 'modeled') {
    for (const c of jsxRuntime.callees || []) {
      if (jsxRuntime.style === 'classic') classicSet.add(c);
      else autoSet.add(c);
    }
    if (jsxRuntime.jsx) (jsxRuntime.style === 'classic' ? classicSet : autoSet).add(jsxRuntime.jsx);
    if (jsxRuntime.jsxs) autoSet.add(jsxRuntime.jsxs);
    if (jsxRuntime.fragment) fragSet.add(jsxRuntime.fragment);
  }
  if (Array.isArray(jsxCallees)) {
    for (const c of jsxCallees) {
      if (DEFAULT_CLASSIC_RE.test(c)) classicSet.add(c);
      else autoSet.add(c);
    }
  }
  if (Array.isArray(fragmentNames)) {
    for (const f of fragmentNames) fragSet.add(f);
  }

  const classifyCall = node => {
    if (node.type !== 'CallExpression') return null;
    const name = calleeString(node.callee);
    if (!name) return null;
    if (autoSet.size || classicSet.size) {
      if (autoSet.has(name)) return 'automatic';
      if (classicSet.has(name)) return 'classic';
      return null;
    }
    if (DEFAULT_AUTO_RE.test(name)) return 'automatic';
    if (DEFAULT_CLASSIC_RE.test(name)) return 'classic';
    return null;
  };

  // Collect all identifier names already used in the file so generated aliases never collide.
  const usedIds = new Set();
  traverse(ast, {
    Identifier(p) { usedIds.add(p.node.name); },
  });

  // Track lowercase component aliases per enclosing function path.
  const fnAliases = new Map(); // FunctionPath -> Map<rawName, CapName>
  const allAliases = {};

  function getOrCreateAlias(fnPath, rawName) {
    if (!fnPath) return null;
    let map = fnAliases.get(fnPath);
    if (!map) { map = new Map(); fnAliases.set(fnPath, map); }
    if (map.has(rawName)) return map.get(rawName);
    let base = rawName[0].toUpperCase() + rawName.slice(1);
    if (!/^[A-Z]/.test(base)) base = 'Comp_' + rawName;
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}${suffix++}`;
    }
    usedIds.add(candidate);
    map.set(rawName, candidate);
    allAliases[rawName] = candidate;
    return candidate;
  }

  function tagNameOf(typeNode, fnPath) {
    const cs = calleeString(typeNode);
    if (cs && (fragSet.has(cs) || /(?:^|\.)Fragment$/.test(cs))) {
      return {isFragment: true, jsxName: null};
    }
    if (typeNode.type === 'StringLiteral') {
      if (!/^[a-z][a-z0-9-]*$/.test(typeNode.value)) return null;
      return {isFragment: false, jsxName: t.jsxIdentifier(typeNode.value)};
    }
    if (typeNode.type === 'Identifier') {
      const name = typeNode.name;
      if (!VALID_TAG_IDENT.test(name)) return null;
      if (/^[A-Z]/.test(name)) return {isFragment: false, jsxName: t.jsxIdentifier(name)};
      const alias = getOrCreateAlias(fnPath, name);
      if (!alias) return null;
      return {isFragment: false, jsxName: t.jsxIdentifier(alias)};
    }
    if (typeNode.type === 'MemberExpression' && !typeNode.computed) {
      const parts = [];
      let cur = typeNode;
      while (cur.type === 'MemberExpression' && !cur.computed && cur.property.type === 'Identifier') {
        parts.unshift(cur.property.name);
        cur = cur.object;
      }
      if (cur.type !== 'Identifier') return null;
      // Member expressions like `Icons.Check` or `mod.Btn` are always evaluated as JS references in JSX!
      let expr = t.jsxIdentifier(cur.name);
      for (const part of parts) expr = t.jsxMemberExpression(expr, t.jsxIdentifier(part));
      return {isFragment: false, jsxName: expr};
    }
    return null;
  }

  function childToJsx(node) {
    if (!node) return [];
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') return [node];
    if (node.type === 'StringLiteral') {
      if (!node.value) return [];
      if (/[{}<>]/.test(node.value) || /^\s|\s$|\n/.test(node.value)) {
        return [t.jsxExpressionContainer(node)];
      }
      return [t.jsxText(node.value)];
    }
    if (node.type === 'ArrayExpression') {
      const out = [];
      for (const el of node.elements) {
        if (!el || el.type === 'SpreadElement') return [t.jsxExpressionContainer(node)];
        out.push(...childToJsx(el));
      }
      return out;
    }
    if (node.type === 'NullLiteral' || (node.type === 'Identifier' && node.name === 'undefined')) return [];
    return [t.jsxExpressionContainer(node)];
  }

  function buildAttr(keyName, valNode) {
    if (!VALID_ATTR_NAME.test(keyName)) return null;
    const attrName = keyName.includes(':')
      ? t.jsxNamespacedName(t.jsxIdentifier(keyName.split(':')[0]), t.jsxIdentifier(keyName.split(':')[1]))
      : t.jsxIdentifier(keyName);
    if (valNode.type === 'StringLiteral' && !/[\r\n"]/.test(valNode.value)) {
      return t.jsxAttribute(attrName, t.stringLiteral(valNode.value));
    }
    if (valNode.type === 'BooleanLiteral' && valNode.value === true) {
      return t.jsxAttribute(attrName, null);
    }
    return t.jsxAttribute(attrName, t.jsxExpressionContainer(valNode));
  }

  function buildJsxNode(callNode, style, fnPath) {
    const args = callNode.arguments;
    if (args.length < 2) return null;
    if (args.some(a => a.type === 'SpreadElement')) return null;
    const tag = tagNameOf(args[0], fnPath);
    if (!tag) return null;

    const propsArg = args[1];
    const attrs = [];
    let childrenNodes = [];

    if (propsArg.type === 'NullLiteral' || (propsArg.type === 'Identifier' && propsArg.name === 'undefined')) {
      // No props
    } else if (propsArg.type === 'ObjectExpression') {
      for (const prop of propsArg.properties) {
        if (prop.type === 'SpreadElement') {
          attrs.push(t.jsxSpreadAttribute(prop.argument));
          continue;
        }
        if (prop.type !== 'ObjectProperty' || prop.computed) return null;
        const keyName = prop.key.type === 'Identifier' ? prop.key.name
          : prop.key.type === 'StringLiteral' ? prop.key.value
          : null;
        if (!keyName) return null;
        if (keyName === 'children' && style === 'automatic') {
          childrenNodes.push(...childToJsx(prop.value));
          continue;
        }
        const attr = buildAttr(keyName, prop.value);
        if (!attr) return null;
        attrs.push(attr);
      }
    } else {
      // Dynamic props object: only safe to spread if no extra children/key issues
      attrs.push(t.jsxSpreadAttribute(propsArg));
    }

    if (style === 'automatic' && args.length >= 3 && args[2].type !== 'Identifier' || (style === 'automatic' && args.length >= 3 && args[2].name !== 'undefined')) {
      if (args.length >= 3 && !(args[2].type === 'Identifier' && args[2].name === 'undefined')) {
        const keyAttr = buildAttr('key', args[2]);
        if (!keyAttr) return null;
        attrs.push(keyAttr);
      }
    }
    if (style === 'classic' && args.length >= 3) {
      for (const ch of args.slice(2)) childrenNodes.push(...childToJsx(ch));
    }

    if (tag.isFragment) {
      if (attrs.length > 0) return null; // Fragment with key needs <Fragment key={...}> not <>
      return t.jsxFragment(t.jsxOpeningFragment(), t.jsxClosingFragment(), childrenNodes);
    }

    const selfClosing = childrenNodes.length === 0;
    const opening = t.jsxOpeningElement(tag.jsxName, attrs, selfClosing);
    const closing = selfClosing ? null : t.jsxClosingElement(t.cloneNode(tag.jsxName, true));
    return t.jsxElement(opening, closing, childrenNodes, selfClosing);
  }

  let lifted = 0;
  // Bottom-up exit visitor lifts inner jsx() calls first so they become JSXElement children of outer calls!
  traverse(ast, {
    CallExpression: {
      exit(p) {
        const style = classifyCall(p.node);
        if (!style) return;
        const fnPath = p.getFunctionParent();
        const jsxNode = buildJsxNode(p.node, style, fnPath);
        if (!jsxNode) return;
        p.replaceWith(jsxNode);
        lifted++;
      },
    },
  });

  if (!lifted) return {ok: true, code, changed: false, lifted: 0, aliases: {}};

  // Inject `const Cap = raw;` declarations at the top of each function that needed lowercase stub aliases.
  for (const [fnPath, map] of fnAliases.entries()) {
    if (!map.size) continue;
    const decls = [...map.entries()].map(([raw, cap]) =>
      t.variableDeclaration('const', [t.variableDeclarator(t.identifier(cap), t.identifier(raw))])
    );
    if (fnPath.node.body.type !== 'BlockStatement') {
      fnPath.node.body = t.blockStatement([...decls, t.returnStatement(fnPath.node.body)]);
    } else {
      fnPath.node.body.body.unshift(...decls);
    }
  }

  const next = unwrapUnit(ast, kind, {jsx: true});
  if (!next) return {ok: false, reason: 'jsx_lift_output_unparseable', code, changed: false, lifted, aliases: allAliases};
  return {
    ok: true,
    code: next,
    changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind),
    lifted,
    aliases: allAliases,
  };
}

/** Run the full Layer 1 deterministic lifting pipeline on a single function/unit string. */
export function liftDeterministic(code, {simplify = true, normalizeCf = false, liftJsx = false, jsxRuntime = null, jsxCallees = null} = {}) {
  let cur = code;
  const stages = [];
  let aliases = {};
  if (simplify) {
    const s = simplifyAst(cur);
    if (s.ok && s.changed) { cur = s.code; stages.push('simplify'); }
  }
  if (normalizeCf) {
    const n = normalizeControlFlow(cur);
    if (n.ok && n.changed) { cur = n.code; stages.push('normalize_cf'); }
  }
  if (liftJsx) {
    const j = liftJsxCalls(cur, {jsxRuntime, jsxCallees});
    if (j.ok && j.changed) { cur = j.code; stages.push('lift_jsx'); aliases = j.aliases; }
  }
  return {ok: true, code: cur, changed: cur !== code, stages, aliases};
}
