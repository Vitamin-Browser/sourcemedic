// Canonical form for equivalence checking. Every rule rewrites code to a form with the same
// observable behaviour, so `canon(a)` alpha-equivalent to `canon(b)` implies `a` equivalent to
// `b`. The rules cover what minifiers produce and what a model writes when it restores idiomatic
// source: `!0`/`true`, `void 0`/`undefined`, comma sequences, `&&` and ternaries used as
// statements, `return a ? b : c`, `else` after `return`, one declarator per statement, compound
// assignment, `a["b"]`/`a.b`, literal-first comparisons, `!!x` in tests, lowered optional
// chaining and nullish coalescing. Rules that would be unsound in general are restricted to the
// case where they are sound (identifiers that are bound, statement positions, no lexical
// declarations being moved across blocks).
import { parse as babelParse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;
const PARSE = {
  sourceType: 'unambiguous', allowReturnOutsideFunction: true, errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait',
    'decorators-legacy'],
};
/** Plain JavaScript first: with the TypeScript plugin `(a < b, c > (d))` reads as a generic call. */
export function parseJsFirst(code, options) {
  try {
    return babelParse(code, { ...options, plugins: options.plugins.filter((plugin) => plugin !== 'typescript') });
  } catch {
    return babelParse(code, options);
  }
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const TERMINATORS = new Set(['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement']);

const voidZero = () => t.unaryExpression('void', t.numericLiteral(0));
const isVoidZero = (n) => t.isUnaryExpression(n, { operator: 'void' }) && t.isNumericLiteral(n.argument, { value: 0 });
const isNull = (n) => t.isNullLiteral(n);
const isLiteralish = (n) => t.isLiteral(n) && !t.isTemplateLiteral(n) || isVoidZero(n)
  || (t.isUnaryExpression(n, { operator: '!' }) && t.isNumericLiteral(n.argument));
const block = (stmt) => (t.isBlockStatement(stmt) ? stmt : t.blockStatement([stmt]));
const hasLexicalDeclaration = (stmts) => stmts.some((s) => t.isClassDeclaration(s) || t.isFunctionDeclaration(s)
  || (t.isVariableDeclaration(s) && s.kind !== 'var'));
const endsInTerminator = (stmt) => {
  const last = t.isBlockStatement(stmt) ? stmt.body[stmt.body.length - 1] : stmt;
  return Boolean(last && TERMINATORS.has(last.type));
};

/** `X` when `node` tests `X == null` (also `X === null || X === void 0`) for a bound identifier X. */
function nullTestOf(node, path, negated) {
  const eq = negated ? '!=' : '==';
  const strict = negated ? '!==' : '===';
  const join = negated ? '&&' : '||';
  const sideOf = (bin, rhsTest) => {
    if (!t.isBinaryExpression(bin)) return null;
    if (t.isIdentifier(bin.left) && rhsTest(bin.right)) return bin.left.name;
    if (t.isIdentifier(bin.right) && rhsTest(bin.left)) return bin.right.name;
    return null;
  };
  const isNullSide = (bin) => isNull(bin.left) || isNull(bin.right);
  let name = null;
  if (t.isBinaryExpression(node, { operator: eq })) name = sideOf(node, isNull);
  else if (t.isLogicalExpression(node, { operator: join }) && t.isBinaryExpression(node.left, { operator: strict })
      && t.isBinaryExpression(node.right, { operator: strict })) {
    const a = sideOf(node.left, isNull) ?? sideOf(node.left, isVoidZero);
    const b = sideOf(node.right, isNull) ?? sideOf(node.right, isVoidZero);
    const kinds = new Set([isNullSide(node.left) ? 'null' : 'void', isNullSide(node.right) ? 'null' : 'void']);
    if (a && a === b && kinds.size === 2) name = a;
  }
  // A global could be an accessor and is read twice by the lowered form.
  return name && path.scope.getBinding(name) ? name : null;
}

/** Turn the chain `X.a.b(c)` whose innermost object is identifier `name` into `X?.a.b(c)`. */
function optionalChainFrom(node, name) {
  const chain = [];
  let cur = node;
  while (t.isMemberExpression(cur) || t.isCallExpression(cur)) {
    chain.push(cur);
    cur = t.isMemberExpression(cur) ? cur.object : cur.callee;
  }
  if (!t.isIdentifier(cur, { name }) || !chain.length) return null;
  let built = t.identifier(name);
  for (let i = chain.length - 1; i >= 0; i--) {
    const link = chain[i];
    const optional = i === chain.length - 1;
    built = t.isMemberExpression(link)
      ? t.optionalMemberExpression(built, link.property, link.computed, optional)
      : t.optionalCallExpression(built, link.arguments, optional);
  }
  return built;
}

function simplifyTest(path) {
  // In a test only truthiness matters: `!!x` is `x`, also inside `&&`/`||` operands.
  const node = path.node;
  if (t.isUnaryExpression(node, { operator: '!' }) && t.isUnaryExpression(node.argument, { operator: '!' })) {
    path.replaceWith(node.argument.argument);
    return true;
  }
  if (t.isLogicalExpression(node) && node.operator !== '??') {
    return simplifyTest(path.get('left')) | simplifyTest(path.get('right'));
  }
  return false;
}

function splitStatement(path) {
  const node = path.node;
  if (!path.inList) return false;
  if (t.isEmptyStatement(node)) { path.remove(); return true; }
  if (t.isExpressionStatement(node)) {
    const e = node.expression;
    if (t.isSequenceExpression(e)) { path.replaceWithMultiple(e.expressions.map((x) => t.expressionStatement(x))); return true; }
    if (t.isUnaryExpression(e) && (e.operator === 'void' || e.operator === '!') && !isVoidZero(e)) {
      path.replaceWith(t.expressionStatement(e.argument)); return true;
    }
    if (t.isLogicalExpression(e, { operator: '&&' })) {
      path.replaceWith(t.ifStatement(e.left, t.blockStatement([t.expressionStatement(e.right)]))); return true;
    }
    if (t.isLogicalExpression(e, { operator: '||' })) {
      path.replaceWith(t.ifStatement(t.unaryExpression('!', e.left), t.blockStatement([t.expressionStatement(e.right)]))); return true;
    }
    if (t.isLogicalExpression(e, { operator: '??' })) {
      path.replaceWith(t.ifStatement(t.binaryExpression('==', e.left, t.nullLiteral()), t.blockStatement([t.expressionStatement(e.right)])));
      return true;
    }
    if (t.isConditionalExpression(e)) {
      path.replaceWith(t.ifStatement(e.test, t.blockStatement([t.expressionStatement(e.consequent)]),
        t.blockStatement([t.expressionStatement(e.alternate)])));
      return true;
    }
  }
  if ((t.isReturnStatement(node) || t.isThrowStatement(node)) && t.isSequenceExpression(node.argument)) {
    const exprs = node.argument.expressions;
    const last = exprs[exprs.length - 1];
    path.replaceWithMultiple([...exprs.slice(0, -1).map((x) => t.expressionStatement(x)),
      t.isReturnStatement(node) ? t.returnStatement(last) : t.throwStatement(last)]);
    return true;
  }
  if (t.isReturnStatement(node) && t.isConditionalExpression(node.argument)) {
    const c = node.argument;
    path.replaceWith(t.ifStatement(c.test, t.blockStatement([t.returnStatement(c.consequent)]),
      t.blockStatement([t.returnStatement(c.alternate)])));
    return true;
  }
  if (t.isIfStatement(node) && t.isSequenceExpression(node.test)) {
    const exprs = node.test.expressions;
    path.replaceWithMultiple([...exprs.slice(0, -1).map((x) => t.expressionStatement(x)),
      t.ifStatement(exprs[exprs.length - 1], node.consequent, node.alternate)]);
    return true;
  }
  if (t.isVariableDeclaration(node) && node.declarations.length > 1 && !t.isExportNamedDeclaration(path.parent)) {
    path.replaceWithMultiple(node.declarations.map((d) => t.variableDeclaration(node.kind, [d])));
    return true;
  }
  // `if (a) { return x } else { Y }` is `if (a) { return x } Y` when Y declares nothing block-scoped.
  if (t.isIfStatement(node) && node.alternate && endsInTerminator(node.consequent)) {
    const rest = t.isBlockStatement(node.alternate) ? node.alternate.body : [node.alternate];
    if (!hasLexicalDeclaration(rest)) {
      path.replaceWithMultiple([t.ifStatement(node.test, node.consequent), ...rest]);
      return true;
    }
  }
  return false;
}

function pass(ast) {
  let changed = false;
  const mark = (did) => { if (did) changed = true; };
  traverse(ast, {
    BooleanLiteral(path) {
      if (t.isTSType(path.parent) || t.isTSLiteralType(path.parent)) return;
      path.replaceWith(t.unaryExpression('!', t.numericLiteral(path.node.value ? 0 : 1)));
      mark(true);
    },
    Identifier(path) {
      if (!path.isReferencedIdentifier() || path.scope.getBinding(path.node.name)) return;
      const name = path.node.name;
      if (name === 'undefined') { path.replaceWith(voidZero()); mark(true); }
      else if (name === 'Infinity') { path.replaceWith(t.binaryExpression('/', t.numericLiteral(1), t.numericLiteral(0))); mark(true); }
      else if (name === 'NaN') { path.replaceWith(t.binaryExpression('/', t.numericLiteral(0), t.numericLiteral(0))); mark(true); }
    },
    TemplateLiteral(path) {
      if (path.node.expressions.length || t.isTaggedTemplateExpression(path.parent)) return;
      const cooked = path.node.quasis[0]?.value?.cooked;
      if (typeof cooked !== 'string') return;
      path.replaceWith(t.stringLiteral(cooked));
      mark(true);
    },
    'MemberExpression|OptionalMemberExpression'(path) {
      const p = path.node.property;
      if (path.node.computed && t.isStringLiteral(p) && IDENT.test(p.value)) {
        path.node.computed = false;
        path.node.property = t.identifier(p.value);
        mark(true);
      }
    },
    'ObjectProperty|ObjectMethod|ClassMethod|ClassProperty'(path) {
      const k = path.node.key;
      if (!path.node.computed && t.isStringLiteral(k) && IDENT.test(k.value)) {
        path.node.key = t.identifier(k.value);
        if (t.isObjectProperty(path.node)) path.node.shorthand = false;
        mark(true);
      }
    },
    BinaryExpression(path) {
      const n = path.node;
      if (!['==', '!=', '===', '!=='].includes(n.operator)) return;
      if (isLiteralish(n.left) && !isLiteralish(n.right)) { [n.left, n.right] = [n.right, n.left]; mark(true); }
      const typeofString = (a, b) => t.isUnaryExpression(a, { operator: 'typeof' }) && t.isStringLiteral(b);
      if ((n.operator === '==' || n.operator === '!=') && (typeofString(n.left, n.right) || typeofString(n.right, n.left))) {
        n.operator = n.operator === '==' ? '===' : '!==';
        mark(true);
      }
    },
    // `++i` and `i++` differ only in their value, which nothing reads here.
    UpdateExpression(path) {
      const parent = path.parentPath;
      const unused = parent.isExpressionStatement() || (parent.isForStatement() && path.key === 'update')
        || (parent.isSequenceExpression() && path.key < parent.node.expressions.length - 1);
      if (path.node.prefix && unused) { path.node.prefix = false; mark(true); }
    },
    AssignmentExpression(path) {
      const n = path.node;
      if (n.operator === '=' || !t.isIdentifier(n.left)) return;
      const op = n.operator.slice(0, -1);
      if (op === '&&' || op === '||' || op === '??') {
        path.replaceWith(t.logicalExpression(op, t.identifier(n.left.name),
          t.assignmentExpression('=', t.identifier(n.left.name), n.right)));
      } else {
        path.replaceWith(t.assignmentExpression('=', n.left, t.binaryExpression(op, t.identifier(n.left.name), n.right)));
      }
      mark(true);
    },
    ConditionalExpression(path) {
      const n = path.node;
      mark(simplifyTest(path.get('test')));
      if (t.isUnaryExpression(n.test, { operator: '!' })) {
        path.replaceWith(t.conditionalExpression(n.test.argument, n.alternate, n.consequent));
        mark(true);
        return;
      }
      // `X == null ? void 0 : X.a.b` is `X?.a.b`; `X != null ? X.a : void 0` likewise.
      for (const [negated, whenNull, otherwise] of [[false, n.consequent, n.alternate], [true, n.alternate, n.consequent]]) {
        const name = nullTestOf(n.test, path, negated);
        if (!name) continue;
        // `(X == null ? void 0 : X.f)()` calls `f` without a receiver, `(X?.f)()` on X.
        const usedAsReference = path.key === 'callee' || path.key === 'tag' || path.parentPath.isUnaryExpression({ operator: 'delete' });
        if (isVoidZero(whenNull) && !usedAsReference) {
          const chain = optionalChainFrom(otherwise, name);
          if (chain) { path.replaceWith(chain); mark(true); return; }
        }
        // `X == null ? D : X` is `X ?? D`.
        if (t.isIdentifier(otherwise, { name })) {
          path.replaceWith(t.logicalExpression('??', t.identifier(name), whenNull));
          mark(true);
          return;
        }
      }
    },
    UnaryExpression(path) {
      if (path.node.operator === '!') mark(simplifyTest(path.get('argument')));
    },
    'IfStatement|WhileStatement|DoWhileStatement|ForStatement'(path) {
      if (path.node.test) mark(simplifyTest(path.get('test')));
    },
    Program: {
      // Exports are declarative: `export function f` is `function f` plus `export { f }`, and
      // local export lists can be merged and ordered.
      exit(path) {
        const specs = [];
        const body = [];
        let touched = false;
        for (const stmt of path.node.body) {
          if (t.isExportNamedDeclaration(stmt) && !stmt.source && stmt.exportKind !== 'type') {
            if (stmt.declaration) {
              body.push(stmt.declaration);
              const ids = t.getBindingIdentifiers(stmt.declaration, false);
              for (const name of Object.keys(ids)) specs.push(t.exportSpecifier(t.identifier(name), t.identifier(name)));
            }
            specs.push(...stmt.specifiers);
            touched = true;
          } else body.push(stmt);
        }
        if (!touched || (path.node.body.at(-1) === path.node.body.find((x) => t.isExportNamedDeclaration(x)) && !path.node.body.at(-1).declaration
            && path.node.body.filter((x) => t.isExportNamedDeclaration(x) && !x.source).length === 1
            && specs.every((sp, i, all) => i === 0 || (all[i - 1].exported.name || all[i - 1].exported.value) <= (sp.exported.name || sp.exported.value)))) return;
        specs.sort((x, y) => String(x.exported.name ?? x.exported.value).localeCompare(String(y.exported.name ?? y.exported.value)));
        path.node.body = [...body, t.exportNamedDeclaration(null, specs)];
        mark(true);
      },
    },
    Statement: {
      exit(path) {
        const n = path.node;
        if (t.isIfStatement(n)) {
          if (!t.isBlockStatement(n.consequent) && !t.isFunctionDeclaration(n.consequent)) { n.consequent = block(n.consequent); mark(true); }
          if (n.alternate && !t.isIfStatement(n.alternate) && !t.isBlockStatement(n.alternate) && !t.isFunctionDeclaration(n.alternate)) {
            n.alternate = block(n.alternate); mark(true);
          }
          if (n.alternate && t.isBlockStatement(n.alternate) && !n.alternate.body.length) { n.alternate = null; mark(true); }
          if (n.alternate && t.isUnaryExpression(n.test, { operator: '!' })) {
            path.replaceWith(t.ifStatement(n.test.argument, block(n.alternate), n.consequent));
            mark(true);
            return;
          }
        } else if (t.isLoop(n) && !t.isBlockStatement(n.body)) {
          n.body = block(n.body); mark(true);
        }
        mark(splitStatement(path));
      },
    },
  });
  return changed;
}

/**
 * A string on its own as a statement does nothing, but printed first in a body it would read back
 * as a directive: `("use strict"), f()` must not become strict code.
 */
function dropStringStatements(ast) {
  traverse(ast, {
    noScope: true,
    'Program|BlockStatement'(path) {
      const kept = path.node.body.filter((s) => !(t.isExpressionStatement(s) && t.isStringLiteral(s.expression)));
      if (kept.length !== path.node.body.length) path.node.body = kept;
    },
  });
}

/** `{ok, code}` with `code` in canonical form; `ok: false` when the code does not parse. */
export function canonicalizeJs(code, { maxPasses = 6 } = {}) {
  let text = String(code ?? '');
  for (let i = 0; i < maxPasses; i++) {
    let ast;
    try { ast = parseJsFirst(text, PARSE); } catch (error) { return { ok: false, error: `parse_error: ${error.message}`, code: text }; }
    let changed;
    try { changed = pass(ast); } catch (error) { return { ok: false, error: `canonicalize_error: ${error.message}`, code: text }; }
    dropStringStatements(ast);
    const next = generate(ast, { compact: false, retainLines: false }).code;
    if (!changed || next === text) return { ok: true, code: next };
    text = next;
  }
  return { ok: true, code: text };
}
