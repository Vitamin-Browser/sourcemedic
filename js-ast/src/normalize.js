// Structural normalization: minified JavaScript printed as readable, behaviour-identical code.
import * as t from '@babel/types';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { traverse, generate, parseJsSafe, identityMap, toJsLines, jsLineMapper, IDENT_RE, RESERVED_AND_BUILTINS } from './parse.js';
import { holdRegions, placeHeld, spliceHeld } from './held_source.js';

/**
 * The statements `normalizeJs` splits `stmt` into, in the statement list of `parent`; null to keep it.
 * `var a, b` and `a, b;` split in any statement list (never inside a `for (...)` head), `return a, b`
 * only inside a function body block or a switch case.
 */
function splitParts(stmt, parent) {
  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.length >= 2 && !stmt.declare ? stmt.declarations.map((d) => t.variableDeclaration(stmt.kind, [d])) : null;
  }
  if (t.isExpressionStatement(stmt)) {
    const expr = stmt.expression;
    return t.isSequenceExpression(expr) && expr.expressions.length >= 2 ? expr.expressions.map((e) => t.expressionStatement(e)) : null;
  }
  if (t.isReturnStatement(stmt) && t.isSequenceExpression(stmt.argument) && !t.isProgram(parent)) {
    const exprs = stmt.argument.expressions;
    if (exprs.length < 2) return null;
    return [...exprs.slice(0, -1).map((e) => t.expressionStatement(e)), t.returnStatement(exprs[exprs.length - 1])];
  }
  return null;
}

/**
 * Parenthesize the string statements that open the body `list`: printed bare they would read back as
 * directives, and `("use strict"), f()` would turn its function strict.
 */
function guardDirectives(list) {
  for (const stmt of list) {
    if (!t.isExpressionStatement(stmt)) return;
    if (t.isStringLiteral(stmt.expression)) stmt.expression = t.inherits(t.parenthesizedExpression(stmt.expression), stmt.expression);
    else if (!t.isParenthesizedExpression(stmt.expression)) return;
  }
}

/**
 * Append `stmt` to `out`, split as `splitParts` says and each part split again (`a, (b, c);`), with
 * comments passed on exactly as Babel's `replaceWithMultiple` does: leading ones to the first part,
 * trailing ones to the last.
 */
function pushSplit(stmt, parent, out) {
  const parts = splitParts(stmt, parent);
  if (!parts) {
    out.push(stmt);
    return;
  }
  t.inheritLeadingComments(parts[0], stmt);
  t.inheritTrailingComments(parts[parts.length - 1], stmt);
  for (const part of parts) pushSplit(part, parent, out);
}

/**
 * Normalize minified JavaScript into readable formatted code: `!0 -> true`, `obj["prop"] -> obj.prop`,
 * `var a=1,b=2` and comma sequences split into statements, statement-level `a && b()` /
 * `a ? b() : c()` expanded to `if`, `return a, b` split, `\x41`/`0x1f`/`1e3` literals written
 * plainly. The text never depends on `sourceMap`, so a map built later by normalizing the same input
 * again addresses exactly the code returned here.
 *
 * `hazards(ast)` may veto the rewrite: `sourceSensitive` means the program reads function source
 * text, which any reprint would change, so the input comes back as shipped. With
 * `holdSourceRegions: true` and the analyzer's `sourceRegions` (`[start, end]` offsets of the
 * functions and classes whose text is read), only those are printed exactly as shipped and the code
 * around them is still normalized; when a region cannot be held (it is a method, an exported
 * declaration, or unknown), the input again comes back as shipped.
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js', hazards = null, holdSourceRegions = false } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, sourcemap: null };
  const unchanged = () => ({ ok: true, code: src, sourcemap: sourceMap ? identityMap(src, sourceFileName) : null });
  try {
    const ast = parseJsSafe(src);
    const hz = hazards?.(ast);
    let held = [];
    if (hz?.sourceSensitive) {
      held = holdSourceRegions ? holdRegions(ast, src, hz.sourceRegions) : null;
      if (!held) return unchanged();
    }
    const heldNodes = held.length ? new Set(held.map((h) => h.node)) : null;
    const inStatementList = (parent) => t.isBlockStatement(parent) || t.isProgram(parent) || t.isSwitchCase(parent);
    // No rewrite here needs scope information, so the traversal skips Babel's scope analysis: on a
    // multi-megabyte bundle that crawl costs more time and heap than the rewrites themselves.
    // `void 0` is kept as written: the earlier `!scope.hasBinding('undefined')` guard never held,
    // because Babel counts `undefined` as a context variable bound in every scope.
    traverse(ast, {
      noScope: true,
      // A held function or class is printed as shipped, so nothing inside it is rewritten.
      ...(heldNodes && { enter(p) { if (heldNodes.has(p.node)) p.skip(); } }),
      UnaryExpression(p) {
        const { operator, argument } = p.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) p.replaceWith(t.booleanLiteral(true));
          else if (argument.value === 1) p.replaceWith(t.booleanLiteral(false));
        }
      },
      MemberExpression(p) {
        if (p.node.computed && t.isStringLiteral(p.node.property)) {
          const prop = p.node.property.value;
          if (IDENT_RE.test(prop) && !RESERVED_AND_BUILTINS.has(prop)) {
            p.node.computed = false;
            p.node.property = t.identifier(prop);
          }
        }
      },
      // Split statements (`var a, b`, `a, b;`, `return a, b`) are rebuilt a whole statement list at a
      // time. Babel's `replaceWithMultiple` renumbers every sibling path on each call, which made
      // a flat bundle with tens of thousands of top-level statements quadratic.
      'Program|BlockStatement|SwitchCase'(p) {
        const key = t.isSwitchCase(p.node) ? 'consequent' : 'body';
        const list = p.node[key];
        if (list.some((stmt) => splitParts(stmt, p.node))) {
          const out = [];
          for (const stmt of list) pushSplit(stmt, p.node, out);
          p.node[key] = out;
        }
        if (p.isProgram() || p.parentPath.isFunction()) guardDirectives(p.node[key]);
      },
      ExpressionStatement(p) {
        if (!inStatementList(p.parent)) return;
        const expr = p.node.expression;
        if (t.isLogicalExpression(expr) && expr.operator === '&&' && !t.isAssignmentExpression(expr.left)) {
          p.replaceWith(t.ifStatement(expr.left, t.blockStatement([t.expressionStatement(expr.right)])));
        } else if (t.isConditionalExpression(expr)) {
          p.replaceWith(t.ifStatement(
            expr.test,
            t.blockStatement([t.expressionStatement(expr.consequent)]),
            t.blockStatement([t.expressionStatement(expr.alternate)]),
          ));
        }
      },
      StringLiteral(p) {
        // Drop the raw text of escaped strings so the printer writes them plainly (JSX attribute
        // strings have no escapes, so their raw text is the value).
        if (t.isJSXAttribute(p.parent)) return;
        if (typeof p.node.extra?.raw === 'string' && /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/i.test(p.node.extra.raw)) {
          delete p.node.extra;
        }
      },
      NumericLiteral(p) {
        const raw = p.node.extra?.raw;
        if (typeof raw === 'string'
          && (/^0x[0-9a-f]+$/i.test(raw) || (/^\d+e\+?\d+$/i.test(raw) && Number.isSafeInteger(p.node.value)))) {
          delete p.node.extra;
        }
      },
    });
    if (held.length && !placeHeld(ast, held)) return unchanged();
    const out = generate(ast, {
      comments: true,
      compact: false,
      concise: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
      jsescOption: { minimal: true },
    }, src);
    if (!held.length) {
      const sourcemap = out.map || null;
      if (sourcemap && jsLineMapper(out.code)) sourcemap.mappings = encode(toJsLines(decode(sourcemap.mappings), out.code));
      return { ok: true, code: out.code, sourcemap };
    }
    const spliced = spliceHeld(out.code, sourceMap ? out.map : null, held);
    return spliced ? { ok: true, ...spliced } : unchanged();
  } catch (err) {
    return {
      ok: false,
      code: src,
      sourcemap: sourceMap ? identityMap(src, sourceFileName) : null,
      error: String(err?.message || err).slice(0, 140),
    };
  }
}
