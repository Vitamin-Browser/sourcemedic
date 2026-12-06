// Deterministic, behaviour-preserving readability rewrites of shipped JavaScript, with an exact
// map back to the input: the `normalized` map origin when no model is configured.
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import beautify from 'js-beautify';
import { protectedRenameBindings } from './rename_hazards.mjs';

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

function parseJsSafe(code) {
  const opts = {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    errorRecovery: false,
    plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
  };
  return parser.parse(code, opts);
}

/**
 * Stage 1: Deterministic structural JS normalization (100% behaviorally equivalent).
 * Expands !0 -> true, !1 -> false, void 0 -> undefined, obj["prop"] -> obj.prop,
 * statement-level `a && b()` -> `if (a) { b(); }`, `a ? b() : c()` -> `if (a) { b(); } else { c(); }`,
 * multi-declarator `var a = 1, b = 2;` splitting, 1e3 -> 1000, and comma sequences.
 * When `sourceMap: true`, emits an exact Stage-1 Source Map v3 for `@jridgewell/remapping` chaining!
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js' } = {}) {
  if (!code || !code.trim()) return { ok: true, code: code || '', sourcemap: null };
  try {
    const ast = parseJsSafe(code);
    if (protectedRenameBindings(ast).sourceSensitive) {
      return { ok: true, code, sourcemap: sourceMap
        ? new MagicString(code).generateMap({ source: sourceFileName, includeContent: true, hires: true }) : null };
    }
    traverse(ast, {
      UnaryExpression(path) {
        const { operator, argument } = path.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) {
            path.replaceWith(t.booleanLiteral(true));
          } else if (argument.value === 1) {
            path.replaceWith(t.booleanLiteral(false));
          }
        } else if (operator === 'void' && t.isNumericLiteral(argument, { value: 0 })) {
          if (!path.scope.hasBinding('undefined')) {
            path.replaceWith(t.identifier('undefined'));
          }
        }
      },
      MemberExpression(path) {
        // Safe `obj["foo"] -> obj.foo` when key is a valid non-reserved JS identifier!
        if (path.node.computed && t.isStringLiteral(path.node.property)) {
          const prop = path.node.property.value;
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(prop) && !RESERVED_AND_BUILTINS.has(prop)) {
            path.node.computed = false;
            path.node.property = t.identifier(prop);
          }
        }
      },
      VariableDeclaration(path) {
        // Split comma-chained `var a = 1, b = 2;` at block/program level (never inside `for (...)`!)
        if (
          path.node.declarations.length >= 2 &&
          (t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent))
        ) {
          path.replaceWithMultiple(
            path.node.declarations.map((d) => t.variableDeclaration(path.node.kind, [d])),
          );
        }
      },
      ExpressionStatement(path) {
        const inBlock = t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent);
        if (!inBlock) return;
        const expr = path.node.expression;
        if (t.isSequenceExpression(expr) && expr.expressions.length >= 2) {
          path.replaceWithMultiple(expr.expressions.map((e) => t.expressionStatement(e)));
        } else if (t.isLogicalExpression(expr) && expr.operator === '&&' && !t.isAssignmentExpression(expr.left)) {
          path.replaceWith(t.ifStatement(expr.left, t.blockStatement([t.expressionStatement(expr.right)])));
        } else if (t.isConditionalExpression(expr)) {
          path.replaceWith(
            t.ifStatement(
              expr.test,
              t.blockStatement([t.expressionStatement(expr.consequent)]),
              t.blockStatement([t.expressionStatement(expr.alternate)]),
            ),
          );
        }
      },
      ReturnStatement(path) {
        if (t.isSequenceExpression(path.node.argument)) {
          const exprs = path.node.argument.expressions;
          if (exprs.length >= 2 && (t.isBlockStatement(path.parent) || t.isSwitchCase(path.parent))) {
            const initStmts = exprs.slice(0, -1).map((e) => t.expressionStatement(e));
            const lastRet = t.returnStatement(exprs[exprs.length - 1]);
            path.replaceWithMultiple([...initStmts, lastRet]);
          }
        }
      },
      StringLiteral(path) {
        if (path.node.extra && typeof path.node.extra.raw === 'string' && /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/i.test(path.node.extra.raw)) {
          delete path.node.extra;
        }
      },
      NumericLiteral(path) {
        // Normalize hex (0x1a -> 26) and integer scientific notation (1e3 -> 1000)
        if (
          path.node.extra &&
          typeof path.node.extra.raw === 'string' &&
          (/^0x[0-9a-f]+$/i.test(path.node.extra.raw) || (/^\d+e\+?\d+$/i.test(path.node.extra.raw) && Number.isSafeInteger(path.node.value)))
        ) {
          delete path.node.extra;
        }
      },
    });
    const genRes = generate(ast, {
      comments: true,
      compact: false,
      concise: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
      jsescOption: { minimal: true },
    }, code);
    if (sourceMap && genRes.map) {
      // Keep Babel's exact line/column layout so Stage-1 Source Map v3 stays 100% coordinate-exact for chaining!
      return { ok: true, code: genRes.code, sourcemap: genRes.map };
    }
    const pretty = beautify.js(genRes.code, {
      indent_size: 2,
      e4x: true,
      space_in_empty_paren: false,
      preserve_newlines: true,
      max_preserve_newlines: 2,
      end_with_newline: false,
    });
    return { ok: true, code: pretty, sourcemap: null };
  } catch (err) {
    try {
      return {
        ok: false,
        error: String(err.message || err).slice(0, 140),
        code: beautify.js(code, { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 }),
        sourcemap: null,
      };
    } catch {
      return { ok: false, error: String(err.message || err).slice(0, 140), code, sourcemap: null };
    }
  }
}
